import type { Diagnostic } from "./diagnostics.ts";
import { MODULE_BODY, resolveSpecifier } from "./graph.ts";
import { Op } from "./ir.ts";
import { foldBinary, foldUnary } from "./optimize.ts";
import type { ConstantValue } from "./optimize.ts";
import type { FamilySummary, ModuleConstant, ModuleOutline } from "./source.ts";

/**
 * Facts are what one family may assume about others: the symbol an imported
 * function links under, the value of a module constant, and the capture vector its
 * owner lays out. The coordinator derives them from module outlines, never from
 * bodies, and hands each family its inputs explicitly, so a family's record key
 * covers every byte its emission depends on.
 */

/** A compile-time value in a JSON-safe form; numbers keep -0, NaN and the infinities. */
export type EncodedConstant =
	| { readonly kind: "number"; readonly value: string }
	| { readonly kind: "boolean"; readonly value: boolean }
	| { readonly kind: "undefined" };

export function encodeConstant(value: ConstantValue): EncodedConstant {
	if (typeof value === "number")
		return { kind: "number", value: Object.is(value, -0) ? "-0" : String(value) };
	if (typeof value === "boolean") return { kind: "boolean", value };
	return { kind: "undefined" };
}

export function decodeConstant(constant: EncodedConstant): ConstantValue {
	switch (constant.kind) {
		case "number":
			return constant.value === "-0" ? -0 : Number(constant.value);
		case "boolean":
			return constant.value;
		case "undefined":
			return undefined;
	}
}

/** A module constant's initializer, reduced to what compile-time evaluation needs. */
export type ConstantExpression =
	| { readonly kind: "literal"; readonly value: EncodedConstant }
	/** A binding read; `specifier` is null for a constant of the same module. */
	| { readonly kind: "read"; readonly specifier: string | null; readonly name: string }
	| {
			readonly kind: "unary";
			readonly operator: "-" | "+" | "!";
			readonly argument: ConstantExpression;
	  }
	| {
			readonly kind: "binary";
			readonly operator: string;
			readonly left: ConstantExpression;
			readonly right: ConstantExpression;
	  }
	| {
			readonly kind: "conditional";
			readonly test: ConstantExpression;
			readonly then: ConstantExpression;
			readonly otherwise: ConstantExpression;
	  };

/**
 * A graph whose node values are the least fixed point of monotone transfer
 * functions. `transfer` must only read the values of `dependencies(node)`.
 */
export interface FactGraph<V> {
	readonly nodes: ReadonlyArray<string>;
	dependencies(node: string): ReadonlyArray<string>;
	transfer(node: string, value: (dependency: string) => V): V;
	readonly bottom: V;
	join(left: V, right: V): V;
	equal(left: V, right: V): boolean;
}

export interface FactSolution<V> {
	readonly values: ReadonlyMap<string, V>;
	/** Each node's strongly connected component in the graph it was solved on. */
	readonly groups: ReadonlyMap<string, ReadonlyArray<string>>;
}

export interface RefreshOptions {
	/**
	 * Recompute a recursive group from bottom. Without the reset a group starts from
	 * its previous values, which keeps a cycle's old answer alive after the seed that
	 * justified it is gone. Only the solver property test turns it off.
	 */
	readonly reset: boolean;
	/** The order nodes are visited in; any order yields the same solution. */
	readonly order?: ReadonlyArray<string>;
}

/** Solves every node: groups in dependency order, each recursive group from bottom. */
export function solveFacts<V>(graph: FactGraph<V>): FactSolution<V> {
	return refreshFacts(graph, undefined, new Set(graph.nodes), { reset: true });
}

/**
 * Updates a previous solution after the transfer functions or dependencies of the
 * `dirty` nodes changed. A dirty node dirties its whole previous group, because the
 * group's values justified each other. Groups of the new graph are then visited in
 * dependency order; a group is recomputed when it is dirty or a dependency's value
 * changed, and otherwise keeps its previous values.
 */
export function refreshFacts<V>(
	graph: FactGraph<V>,
	previous: FactSolution<V> | undefined,
	dirty: ReadonlySet<string>,
	options: RefreshOptions,
): FactSolution<V> {
	const groups = components(graph, options.order ?? graph.nodes);
	const stale = new Set<string>();
	for (const node of graph.nodes) {
		if (!previous?.values.has(node)) stale.add(node);
	}
	for (const node of dirty) {
		stale.add(node);
		for (const member of previous?.groups.get(node) ?? []) stale.add(member);
	}

	const values = new Map<string, V>();
	const changed = new Set<string>();
	const done = new Set<ReadonlyArray<string>>();
	const valueOf = (node: string) => values.get(node) ?? graph.bottom;
	const visit = (root: string) => {
		const group = groups.get(root)!;
		if (done.has(group)) return;
		done.add(group);
		const members = new Set(group);
		let recursive = group.length > 1;
		let dependencyChanged = false;
		for (const member of group) {
			for (const dependency of graph.dependencies(member)) {
				if (members.has(dependency)) {
					recursive = true;
					continue;
				}
				visit(dependency);
				if (changed.has(dependency)) dependencyChanged = true;
			}
		}
		if (!dependencyChanged && !group.some((member) => stale.has(member))) {
			for (const member of group) values.set(member, previous!.values.get(member)!);
			return;
		}
		for (const member of group) {
			const start =
				!options.reset && recursive ? previous?.values.get(member) : undefined;
			values.set(member, start ?? graph.bottom);
		}
		// Ascending iteration: every value only grows, so a finite lattice converges.
		for (let moving = true; moving;) {
			moving = false;
			for (const member of group) {
				const current = valueOf(member);
				const next = graph.join(current, graph.transfer(member, valueOf));
				if (!graph.equal(current, next)) {
					values.set(member, next);
					moving = recursive;
				}
			}
		}
		for (const member of group) {
			const old = previous?.values.get(member);
			if (old === undefined || !graph.equal(old, valueOf(member))) changed.add(member);
		}
	};
	for (const node of options.order ?? graph.nodes) visit(node);
	for (const node of graph.nodes) visit(node);
	return { values, groups };
}

/** Strongly connected components (Tarjan, iterative), keyed by member. */
function components<V>(
	graph: FactGraph<V>,
	order: ReadonlyArray<string>,
): Map<string, ReadonlyArray<string>> {
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: Array<string> = [];
	const result = new Map<string, ReadonlyArray<string>>();
	let counter = 0;
	const start = (root: string) => {
		const work: Array<{ node: string; next: number }> = [{ node: root, next: 0 }];
		index.set(root, counter);
		low.set(root, counter++);
		stack.push(root);
		onStack.add(root);
		while (work.length > 0) {
			const frame = work[work.length - 1]!;
			const dependencies = graph.dependencies(frame.node);
			if (frame.next < dependencies.length) {
				const dependency = dependencies[frame.next++]!;
				if (!index.has(dependency)) {
					index.set(dependency, counter);
					low.set(dependency, counter++);
					stack.push(dependency);
					onStack.add(dependency);
					work.push({ node: dependency, next: 0 });
				} else if (onStack.has(dependency)) {
					low.set(frame.node, Math.min(low.get(frame.node)!, index.get(dependency)!));
				}
				continue;
			}
			work.pop();
			const parent = work[work.length - 1];
			if (parent)
				low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
			if (low.get(frame.node) === index.get(frame.node)) {
				const group: Array<string> = [];
				let member: string;
				do {
					member = stack.pop()!;
					onStack.delete(member);
					group.push(member);
				} while (member !== frame.node);
				for (const entry of group) result.set(entry, group);
			}
		}
	};
	for (const node of order) if (!index.has(node)) start(node);
	for (const node of graph.nodes) if (!index.has(node)) start(node);
	return result;
}

/** The value of one module constant, or the binding whose initialization fails. */
export type ConstantFact =
	| {
			readonly kind: "value";
			readonly value: EncodedConstant;
			/**
			 * The binding the value was defined at, following plain aliases such as
			 * `export const B = A`, so a reader keyed by it notices a redirection to an
			 * equal value.
			 */
			readonly origin: string;
	  }
	| { readonly kind: "error"; readonly origin: string };

const UNKNOWN = { kind: "unknown" } as const;
type ConstantLattice = typeof UNKNOWN | ConstantFact;

export interface ProgramFacts {
	readonly entry: string;
	readonly outlines: ReadonlyMap<string, ModuleOutline>;
	/** Module evaluation order: dependencies before importers, the entry last. */
	readonly evaluation: ReadonlyMap<string, number>;
	readonly constants: FactSolution<ConstantLattice>;
	readonly diagnostics: ReadonlyArray<Diagnostic>;
	/** Transfer evaluations the solve ran, so a trace can tell a refresh from a full solve. */
	readonly visits: number;
}

export function bindingKey(moduleId: string, name: string): string {
	return `${moduleId}#${name}`;
}

/**
 * Solves the facts of a whole program from its outlines. With a previous solution
 * only the constants whose definition or evaluation position changed are
 * recomputed, together with whatever reads them.
 */
export function solveProgram(
	entry: string,
	outlines: ReadonlyMap<string, ModuleOutline>,
	previous?: ProgramFacts,
): ProgramFacts {
	const evaluation = evaluationOrder(entry, outlines);
	const definitions = new Map<
		string,
		{ module: ModuleOutline; constant: ModuleConstant }
	>();
	for (const module of outlines.values()) {
		for (const constant of module.constants)
			definitions.set(bindingKey(module.id, constant.name), { module, constant });
	}
	const diagnostics: Array<Diagnostic> = [];
	const causes = new Map<string, string>();
	let visits = 0;

	/** Where a read inside `module` lands: a constant node, a function or nothing. */
	const target = (module: ModuleOutline, specifier: string | null, name: string) => {
		const targetId =
			specifier === null ? module.id : resolveSpecifier(module.id, specifier);
		const outline = targetId === undefined ? undefined : outlines.get(targetId);
		const key = bindingKey(targetId ?? "", name);
		if (specifier === null) return { kind: "constant" as const, key, outline: module };
		const exported = outline?.exports.find((entry) => entry.name === name);
		if (!outline || !exported) return { kind: "missing" as const, key, outline };
		if (exported.interface.kind === "function")
			return { kind: "function" as const, key, outline };
		return { kind: "constant" as const, key, outline };
	};
	const readsOf = (
		expression: ConstantExpression,
	): Array<ConstantExpression & { kind: "read" }> => {
		switch (expression.kind) {
			case "literal":
				return [];
			case "read":
				return [expression];
			case "unary":
				return readsOf(expression.argument);
			case "binary":
				return [...readsOf(expression.left), ...readsOf(expression.right)];
			case "conditional":
				return [
					...readsOf(expression.test),
					...readsOf(expression.then),
					...readsOf(expression.otherwise),
				];
		}
	};
	const dependencies = new Map<string, Array<string>>();
	for (const [key, { module, constant }] of definitions) {
		const list: Array<string> = [];
		for (const read of readsOf(constant.expression)) {
			const resolved = target(module, read.specifier, read.name);
			if (resolved.kind === "constant" && definitions.has(resolved.key))
				list.push(resolved.key);
		}
		dependencies.set(key, list);
	}

	const graph: FactGraph<ConstantLattice> = {
		nodes: [...definitions.keys()],
		dependencies: (node) => dependencies.get(node) ?? [],
		bottom: UNKNOWN,
		join: (left, right) => {
			if (left.kind === "unknown") return right;
			if (right.kind === "unknown" || left.kind === "error") return left;
			if (right.kind === "error") return right;
			return sameFact(left, right) ? left : { kind: "error", origin: left.origin };
		},
		equal: sameFact,
		transfer: (node, value) => {
			visits++;
			const { module, constant } = definitions.get(node)!;
			const fail = (message: string): ConstantFact => {
				causes.set(node, message);
				return { kind: "error", origin: node };
			};
			const evaluate = (
				expression: ConstantExpression,
			): ConstantLattice | ConstantValue => {
				switch (expression.kind) {
					case "literal":
						return decodeConstant(expression.value);
					case "read": {
						const resolved = target(module, expression.specifier, expression.name);
						const shown =
							expression.specifier === null
								? ""
								: ` from ${JSON.stringify(expression.specifier)}`;
						if (resolved.kind === "missing")
							return fail(
								`${JSON.stringify(expression.specifier)} has no export \`${expression.name}\``,
							);
						if (resolved.kind === "function")
							return fail(
								`unsupported read of function \`${expression.name}\`${shown} as a constant`,
							);
						const read = definitions.get(resolved.key);
						if (!read)
							return fail(
								`unsupported read of \`${expression.name}\`${shown}: not a module constant`,
							);
						const before =
							read.module.id === module.id
								? read.constant.ordinal < constant.ordinal
								: (evaluation.get(read.module.id) ?? Infinity) <
									(evaluation.get(module.id) ?? -1);
						if (!before)
							return fail(
								`\`${constant.name}\` reads \`${expression.name}\`${shown} before it is initialized`,
							);
						const fact = value(resolved.key);
						if (fact.kind !== "value") return fact;
						return decodeConstant(fact.value);
					}
					case "unary": {
						const argument = evaluate(expression.argument);
						if (isLattice(argument)) return argument;
						const op =
							expression.operator === "-"
								? Op.Neg
								: expression.operator === "!"
									? Op.Not
									: Op.ToNumber;
						return foldUnary(op, argument);
					}
					case "binary": {
						const left = evaluate(expression.left);
						if (isLattice(left)) return left;
						const right = evaluate(expression.right);
						if (isLattice(right)) return right;
						return foldBinary(BINARY_OPS[expression.operator]!, left, right);
					}
					case "conditional": {
						const test = evaluate(expression.test);
						if (isLattice(test)) return test;
						return evaluate(test ? expression.then : expression.otherwise);
					}
				}
			};
			const expression = constant.expression;
			if (expression.kind === "read") {
				const resolved = target(module, expression.specifier, expression.name);
				const result = evaluate(expression);
				if (isLattice(result)) return result;
				const fact = value(resolved.key);
				return {
					kind: "value",
					value: encodeConstant(result),
					origin: fact.kind === "value" ? fact.origin : node,
				};
			}
			const result = evaluate(expression);
			if (isLattice(result)) return result;
			return { kind: "value", value: encodeConstant(result), origin: node };
		},
	};

	const dirty = new Set<string>();
	if (previous) {
		for (const node of graph.nodes) {
			const before = previousDefinition(previous, node);
			const { module: outline, constant } = definitions.get(node)!;
			if (
				before === undefined ||
				JSON.stringify(before.constant) !== JSON.stringify(constant) ||
				previous.evaluation.get(outline.id) !== evaluation.get(outline.id) ||
				JSON.stringify(before.module.exports) !== JSON.stringify(outline.exports) ||
				JSON.stringify(before.module.imports) !== JSON.stringify(outline.imports)
			)
				dirty.add(node);
		}
		// A read resolves through the exports of the module it names.
		for (const node of graph.nodes) {
			const { module, constant } = definitions.get(node)!;
			for (const read of readsOf(constant.expression)) {
				const resolved = target(module, read.specifier, read.name);
				const outline = resolved.outline;
				const before = outline && previous.outlines.get(outline.id);
				if (!before || JSON.stringify(before.exports) !== JSON.stringify(outline.exports))
					dirty.add(node);
			}
		}
	}
	const constants = previous
		? refreshFacts(graph, previous.constants, dirty, { reset: true })
		: solveFacts(graph);
	// A refresh skips the transfers of unchanged constants, so causes come from a
	// fresh evaluation of every failing constant.
	for (const [node, fact] of constants.values) {
		if (fact.kind === "error" && fact.origin === node && !causes.has(node))
			graph.transfer(node, (dependency) => constants.values.get(dependency) ?? UNKNOWN);
	}
	for (const [node, fact] of constants.values) {
		const { module, constant } = definitions.get(node)!;
		if (fact.kind === "unknown") {
			// Every cycle contains a read of a later binding, which fails first; this only
			// guards that argument.
			throw new Error(`constant ${node} did not resolve`);
		}
		if (fact.kind === "error" && fact.origin === node) {
			diagnostics.push({
				file: module.id,
				line: constant.line,
				column: constant.column,
				message: causes.get(node) ?? `\`${constant.name}\` cannot be initialized`,
			});
		}
	}
	for (const module of outlines.values()) {
		for (const record of module.imports) {
			for (const name of record.names) {
				if (target(module, record.specifier, name).kind === "missing") {
					diagnostics.push({
						file: module.id,
						line: record.line,
						column: record.column,
						message: `${JSON.stringify(record.specifier)} has no export \`${name}\``,
					});
				}
			}
		}
		for (const family of module.families)
			diagnostics.push(...familyDiagnostics(module, family));
	}
	return { entry, outlines, evaluation, constants, diagnostics, visits };

	function familyDiagnostics(
		module: ModuleOutline,
		family: FamilySummary,
	): Array<Diagnostic> {
		const record = (specifier: string) =>
			module.imports.find((entry) => entry.specifier === specifier);
		const at = (specifier: string | null) => {
			const found = specifier === null ? undefined : record(specifier);
			return { file: module.id, line: found?.line ?? 1, column: found?.column ?? 1 };
		};
		const found: Array<Diagnostic> = [];
		for (const consumed of family.consumes) {
			const resolved = target(module, consumed.specifier, consumed.imported);
			if (resolved.kind === "constant") {
				found.push({
					...at(consumed.specifier),
					message: `unsupported call of constant \`${consumed.imported}\` from ${JSON.stringify(consumed.specifier)}`,
				});
			}
		}
		for (const read of family.reads) {
			const resolved = target(module, read.specifier, read.name);
			if (resolved.kind === "function") {
				found.push({
					...at(read.specifier),
					message: `unsupported use of function \`${read.name}\` from ${JSON.stringify(read.specifier)} as a value`,
				});
			} else if (resolved.kind === "constant" && family.name !== MODULE_BODY) {
				const definition = definitions.get(resolved.key);
				if (definition && !definition.constant.early) {
					found.push({
						...at(read.specifier),
						message: `unsupported read of \`${read.name}\` in function \`${family.name}\`: the entry body may call it before \`${read.name}\` is initialized`,
					});
				}
			}
		}
		return found;
	}
}

function previousDefinition(
	previous: ProgramFacts,
	node: string,
): { module: ModuleOutline; constant: ModuleConstant } | undefined {
	const separator = node.lastIndexOf("#");
	const module = previous.outlines.get(node.slice(0, separator));
	const constant = module?.constants.find(
		(entry) => entry.name === node.slice(separator + 1),
	);
	return module && constant ? { module, constant } : undefined;
}

const BINARY_OPS: Readonly<Record<string, number>> = {
	"+": Op.Add,
	"-": Op.Sub,
	"*": Op.Mul,
	"/": Op.Div,
	"%": Op.Mod,
	"<": Op.Lt,
	"<=": Op.Le,
	">": Op.Gt,
	">=": Op.Ge,
	"==": Op.Eq,
	"!=": Op.Ne,
	"===": Op.StrictEq,
	"!==": Op.StrictNe,
};

function isLattice(value: ConstantLattice | ConstantValue): value is ConstantLattice {
	return typeof value === "object";
}

function sameFact(left: ConstantLattice, right: ConstantLattice): boolean {
	if (left.kind !== right.kind) return false;
	if (left.kind === "unknown" || right.kind === "unknown") return true;
	if (left.origin !== right.origin) return false;
	if (left.kind === "error" || right.kind === "error") return true;
	return JSON.stringify(left.value) === JSON.stringify(right.value);
}

/**
 * Module evaluation order: a depth-first post-order over imports in source order,
 * starting at the entry, which is what ECMAScript module evaluation does for a graph
 * without top-level await.
 */
export function evaluationOrder(
	entry: string,
	outlines: ReadonlyMap<string, ModuleOutline>,
): Map<string, number> {
	const order = new Map<string, number>();
	const visiting = new Set<string>();
	const visit = (id: string) => {
		if (order.has(id) || visiting.has(id)) return;
		visiting.add(id);
		for (const record of outlines.get(id)?.imports ?? []) {
			const imported = resolveSpecifier(id, record.specifier);
			if (imported !== undefined) visit(imported);
		}
		order.set(id, order.size);
	};
	visit(entry);
	return order;
}

/** A call into another module: the import binding and the symbol it links under. */
export interface CallInput {
	readonly specifier: string;
	readonly imported: string;
	readonly symbol: string;
}

/** A module constant a family reads, with its value and where that value was defined. */
export interface ConstantInput {
	readonly specifier: string | null;
	readonly name: string;
	readonly value: EncodedConstant;
	readonly origin: string;
}

/**
 * Every input that shapes a family's bytes besides its own body, module identity
 * and target. Emission reads nothing else, so a record key over these is complete.
 */
export interface FamilyInputs {
	readonly calls: ReadonlyArray<CallInput>;
	readonly constants: ReadonlyArray<ConstantInput>;
	/** In an owner: the binding in each capture vector slot. */
	readonly layout: ReadonlyArray<string>;
	/** In a closure: the slot of each owner binding it reads. */
	readonly slots: ReadonlyArray<readonly [binding: string, slot: number]>;
}

/** Whether a family's inputs need the program's facts, or follow from its own module. */
export function needsProgramFacts(summary: FamilySummary): boolean {
	return summary.consumes.length > 0 || summary.reads.length > 0;
}

/** The inputs that follow from a family's own module: its capture layout and slots. */
export function localInputs(
	outline: ModuleOutline,
	summary: FamilySummary,
): FamilyInputs {
	let slots: Array<readonly [string, number]> = [];
	if (summary.owner !== null) {
		const owner = outline.families.find((family) => family.name === summary.owner);
		if (!owner)
			throw new Error(`${outline.id}#${summary.name} has no owner ${summary.owner}`);
		slots = summary.captures.map((binding) => {
			const slot = owner.layout.indexOf(binding);
			if (slot < 0)
				throw new Error(`${outline.id}#${summary.owner} lays out no slot for ${binding}`);
			return [binding, slot] as const;
		});
	}
	return { calls: [], constants: [], layout: summary.layout, slots };
}

/**
 * A family's complete inputs. The program must be free of diagnostics: a failed
 * fact has no value to hand to emission.
 */
export function familyInputs(
	program: ProgramFacts,
	outline: ModuleOutline,
	summary: FamilySummary,
): FamilyInputs {
	const local = localInputs(outline, summary);
	const resolve = (specifier: string | null) => {
		const id = specifier === null ? outline.id : resolveSpecifier(outline.id, specifier);
		const module = id === undefined ? undefined : program.outlines.get(id);
		if (!module) throw new Error(`${outline.id} imports unknown module ${specifier}`);
		return module;
	};
	const calls = summary.consumes.map((consumed) => {
		const exported = resolve(consumed.specifier).exports.find(
			(entry) => entry.name === consumed.imported,
		);
		if (exported?.interface.kind !== "function")
			throw new Error(
				`${outline.id}#${summary.name} calls ${consumed.imported}, not a function`,
			);
		return { ...consumed, symbol: exported.interface.symbol };
	});
	const constants = summary.reads.map((read) => {
		const fact = program.constants.values.get(
			bindingKey(resolve(read.specifier).id, read.name),
		);
		if (fact?.kind !== "value")
			throw new Error(`${outline.id}#${summary.name} reads ${read.name} without a value`);
		return { ...read, value: fact.value, origin: fact.origin };
	});
	return { ...local, calls, constants };
}
