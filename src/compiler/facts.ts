import {
	cell,
	EXPORTS,
	importOf,
	join,
	joinResults,
	NOTHING,
	Root,
	rootOf,
	SEVERAL,
	stepOf,
	UNKNOWN_RESULT,
} from "./calls.ts";
import type {
	CallRequest,
	ConsumedResult,
	FamilyCalls,
	FamilyResult,
	Found,
	Origin,
	ResultFact,
	Step,
} from "./calls.ts";
import { copyTerms, mayCopy } from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import { formatDiagnostic } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { satisfies } from "./entries.ts";
import type { PrivateEntry } from "./entries.ts";
import {
	COMMONJS_WRAPPER,
	ENTRY_LAUNCHER,
	familySymbol,
	loadedFile,
	MODULE_BODY,
	MODULE_INSTANTIATE,
	withoutDataType,
} from "./graph.ts";
import type { ExportInterface, ImportResolver } from "./graph.ts";
import { BINARY_OPERATORS, numberText, Op } from "./ir.ts";
import type { Signature } from "./ir.ts";
import {
	canonicalHostSpecifier,
	HOST_IMPORTS,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
	sourceBuiltinNames,
	sourceNodeModule,
} from "./node-host.ts";
import { foldBinary, foldUnary } from "./optimize.ts";
import type { ConstantValue } from "./optimize.ts";
import type {
	FamilySummary,
	ImportRecord,
	ModuleConstant,
	ModuleOutline,
} from "./source.ts";
import { ANY, Type } from "./value-types.ts";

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
	| { readonly kind: "string"; readonly value: string }
	| { readonly kind: "null" }
	| { readonly kind: "undefined" };

export function encodeConstant(value: ConstantValue): EncodedConstant {
	if (typeof value === "number") return { kind: "number", value: numberText(value) };
	if (typeof value === "boolean") return { kind: "boolean", value };
	if (typeof value === "string") return { kind: "string", value };
	if (value === null) return { kind: "null" };
	return { kind: "undefined" };
}

export function decodeConstant(constant: EncodedConstant): ConstantValue {
	switch (constant.kind) {
		case "number":
			return constant.value === "-0" ? -0 : Number(constant.value);
		case "boolean":
		case "string":
			return constant.value;
		case "null":
			return null;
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
			readonly operator: "-" | "+" | "!" | "~";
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
	graph: Pick<FactGraph<V>, "dependencies" | "nodes">,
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
	/** Static dependencies precede importers, including subgraphs reached on demand. */
	readonly evaluation: ReadonlyMap<string, number>;
	readonly commonJS: boolean;
	readonly dynamic: boolean;
	readonly computedImports: boolean;
	/**
	 * For each module that failed to load or link, how an import of it rejects (see
	 * `importRejection`). Its outline is empty: it is never instantiated or evaluated.
	 */
	readonly importErrors: ReadonlyMap<string, string>;
	readonly workers: boolean;
	readonly cyclic: ReadonlySet<string>;
	readonly resolve: ImportResolver;
	readonly constants: FactSolution<ConstantLattice>;
	/** The module constants each constant's initializer reads, by binding. */
	readonly dependencies: ReadonlyMap<string, ReadonlyArray<string>>;
	readonly diagnostics: ReadonlyArray<Diagnostic>;
	/** Transfer evaluations the solve ran, so a trace can tell a refresh from a full solve. */
	readonly visits: number;
}

/**
 * The error a dynamic import rejects with, as an image holds it: the constructor and the
 * code Node.js gives it, then the message from the second line. The runtime's
 * `mal_poc_throw_import_failure` reads it.
 */
export function importRejection(diagnostic: Diagnostic): string {
	const { name, code = "" } = diagnostic.earlyError!;
	return `${name} ${code}\n${formatDiagnostic({ ...diagnostic, file: loadedFile(diagnostic.file) })}`;
}

export function bindingKey(moduleId: string, name: string): string {
	return `${moduleId}#${name}`;
}

/** The module of a binding key; names are identifiers, so the last `#` separates them. */
export function bindingModule(binding: string): string {
	return binding.slice(0, binding.lastIndexOf("#"));
}

/**
 * What solving the constants of some modules needs from the whole program: where
 * each module evaluates, what it exports and which module each import loads.
 */
export interface ProgramScope {
	readonly evaluation: ReadonlyMap<string, number>;
	/** The exports of a module of the program; undefined for any other id. */
	exportsOf(moduleId: string): ModuleOutline["exports"] | undefined;
	readonly resolve: ImportResolver;
}

/** A module constant as solved, kept so that a later build re-solves only what an edit reaches. */
export interface SolvedConstant {
	readonly fact: ConstantFact;
	/** Bindings of the module constants its initializer reads, in any module. */
	readonly dependencies: ReadonlyArray<string>;
}

type ResolvedExport = Exclude<ExportInterface, { kind: "reexport" | "star" | "missing" }>;
type ExportResolution =
	| { readonly module: string; readonly name: string; readonly interface: ResolvedExport }
	| "ambiguous"
	| undefined;

export type ExportScope = Pick<ProgramScope, "exportsOf" | "resolve"> & {
	readonly cyclic?: ReadonlySet<string>;
	/** The outline of a module whose calls may be read; without it they stay unresolved. */
	outlineOf?(moduleId: string): ModuleOutline | undefined;
};

function starTarget(
	scope: ExportScope,
	module: string,
	specifier: string,
): string | undefined {
	if (hostImportSlot(specifier, "default") >= 0) return specifier;
	return scope.resolve(module, specifier);
}

/** ResolveExport follows aliases and star edges to the binding that owns the export. */
export function resolveExport(
	scope: ExportScope,
	module: string,
	name: string,
): ExportResolution {
	const visited = new Map<string, Set<string>>();
	const visit = (id: string, exported: string): ExportResolution => {
		const seen = visited.get(id) ?? new Set<string>();
		if (seen.has(exported)) return undefined;
		seen.add(exported);
		visited.set(id, seen);
		if (hostImportSlot(id, "default") >= 0) {
			const slot = hostImportSlot(id, exported);
			if (slot >= 0 && exported !== NODE_HOST_NAMESPACE)
				return { module: id, name: exported, interface: { kind: "host", slot } };
		}
		const entries = scope.exportsOf(id);
		const explicit = entries?.find(
			(entry) => entry.interface.kind !== "star" && entry.name === exported,
		);
		const entry = explicit?.interface;
		if (entry?.kind === "reexport") {
			const target = scope.resolve(id, entry.specifier);
			return target === undefined ? undefined : visit(target, entry.name);
		}
		if (entry?.kind === "namespace") {
			const target = scope.resolve(id, entry.specifier);
			return target === undefined
				? undefined
				: { module: target, name: "", interface: entry };
		}
		if (entry?.kind === "host") {
			const binding = HOST_IMPORTS[entry.slot]!;
			return { module: binding.specifier, name: binding.imported, interface: entry };
		}
		if (entry !== undefined && entry.kind !== "star" && entry.kind !== "missing")
			return {
				module: id,
				name: entry.kind === "function" ? entry.symbol : (entry.local ?? exported),
				interface: entry,
			};
		if (exported === "default") return undefined;
		let found: ExportResolution;
		for (const { interface: star } of entries ?? []) {
			if (star.kind !== "star") continue;
			const target = starTarget(scope, id, star.specifier);
			if (target === undefined) continue;
			const next = visit(target, exported);
			if (next === undefined) continue;
			if (next === "ambiguous") return next;
			if (
				found &&
				found !== "ambiguous" &&
				(found.module !== next.module || found.name !== next.name)
			)
				return "ambiguous";
			found = next;
		}
		return found;
	};
	return visit(module, name);
}

/** Where a read inside a module lands, after resolving reexports. */
interface ReadTarget {
	readonly kind:
		| "constant"
		| "host"
		| "function"
		| "state"
		| "namespace"
		| "missing"
		| "ambiguous";
	readonly key: string;
	readonly module: string | undefined;
}

function readTarget(
	scope: ExportScope,
	module: ModuleOutline,
	specifier: string | null,
	name: string,
): ReadTarget {
	if (specifier === null)
		return { kind: "constant", key: bindingKey(module.id, name), module: module.id };
	const target = scope.resolve(module.id, specifier);
	const resolution =
		target === undefined ? undefined : resolveExport(scope, target, name);
	if (resolution === undefined || resolution === "ambiguous")
		return {
			kind: resolution ?? "missing",
			key: bindingKey(target ?? "", name),
			module: target,
		};
	return {
		kind:
			resolution.interface.kind === "state" &&
			resolution.interface.definitions !== undefined
				? "constant"
				: resolution.interface.kind,
		key: bindingKey(resolution.module, resolution.name),
		module: resolution.module,
	};
}

function readsOf(
	expression: ConstantExpression,
): Array<ConstantExpression & { kind: "read" }> {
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
}

interface ConstantProblem {
	/** One node per constant of the open modules. */
	readonly graph: FactGraph<ConstantLattice>;
	readonly definitions: ReadonlyMap<
		string,
		{ readonly module: ModuleOutline; readonly constant: ModuleConstant }
	>;
	/** For each open constant, every constant binding it reads, open or fixed. */
	readonly dependencies: ReadonlyMap<string, ReadonlyArray<string>>;
	/** Adds the constants of a module whose facts were fixed so far. */
	open(module: ModuleOutline): void;
	visits(): number;
	/** The diagnostics of solved constants: one per constant whose own initializer fails. */
	diagnose(facts: ReadonlyMap<string, ConstantLattice>): Array<Diagnostic>;
}

/**
 * The constants of the `open` modules as a fact graph. A read of a constant of any
 * other module takes the fixed fact `fixed` gives it, so a solve over a few modules
 * agrees with a solve over the program as long as those facts are current.
 */
function constantProblem(
	scope: ProgramScope,
	open: Iterable<ModuleOutline>,
	fixed: (binding: string) => ConstantFact | undefined,
): ConstantProblem {
	const { evaluation } = scope;
	const definitions = new Map<
		string,
		{ module: ModuleOutline; constant: ModuleConstant }
	>();
	const nodes: Array<string> = [];
	const causes = new Map<string, string>();
	let visits = 0;
	const target = (module: ModuleOutline, specifier: string | null, name: string) =>
		readTarget(scope, module, specifier, name);

	const graphDependencies = new Map<string, Array<string>>();
	const dependencies = new Map<string, ReadonlyArray<string>>();
	const add = (modules: Iterable<ModuleOutline>) => {
		const known = nodes.length;
		for (const module of modules) {
			for (const constant of module.constants) {
				const key = bindingKey(module.id, constant.name);
				definitions.set(key, { module, constant });
				nodes.push(key);
			}
		}
		for (const key of nodes.slice(known)) {
			const { module, constant } = definitions.get(key)!;
			const inGraph: Array<string> = [];
			const all = new Set<string>();
			for (const read of readsOf(constant.expression)) {
				const resolved = target(module, read.specifier, read.name);
				if (resolved.kind !== "constant") continue;
				if (definitions.has(resolved.key)) {
					inGraph.push(resolved.key);
					all.add(resolved.key);
				} else if (fixed(resolved.key) !== undefined) all.add(resolved.key);
			}
			graphDependencies.set(key, inGraph);
			dependencies.set(key, [...all]);
		}
	};
	add(open);

	const graph: FactGraph<ConstantLattice> = {
		nodes,
		dependencies: (node) => graphDependencies.get(node) ?? [],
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
			const factOf = (key: string): ConstantLattice =>
				definitions.has(key) ? value(key) : (fixed(key) ?? UNKNOWN);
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
						if (resolved.kind === "missing" || resolved.kind === "ambiguous")
							return fail(
								`${JSON.stringify(expression.specifier)} has no export \`${expression.name}\``,
							);
						if (resolved.kind !== "constant")
							return fail(
								`unsupported read of function \`${expression.name}\`${shown} as a constant`,
							);
						const read = definitions.get(resolved.key);
						if (!read && fixed(resolved.key) === undefined)
							return fail(
								`unsupported read of \`${expression.name}\`${shown}: not a module constant`,
							);
						const before =
							resolved.module === module.id
								? read !== undefined && read.constant.ordinal < constant.ordinal
								: (evaluation.get(resolved.module!) ?? Infinity) <
									(evaluation.get(module.id) ?? -1);
						if (!before)
							return fail(
								`\`${constant.name}\` reads \`${expression.name}\`${shown} before it is initialized`,
							);
						const fact = factOf(resolved.key);
						if (fact.kind !== "value") return fact;
						return decodeConstant(fact.value);
					}
					case "unary": {
						const argument = evaluate(expression.argument);
						if (isLattice(argument)) return argument;
						const op = {
							"-": Op.Neg,
							"+": Op.ToNumber,
							"!": Op.Not,
							"~": Op.BitNot,
						}[expression.operator];
						return foldUnary(op, argument);
					}
					case "binary": {
						const left = evaluate(expression.left);
						if (isLattice(left)) return left;
						const right = evaluate(expression.right);
						if (isLattice(right)) return right;
						return foldBinary(BINARY_OPERATORS[expression.operator]!, left, right);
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
				const fact = factOf(resolved.key);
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

	const diagnose = (facts: ReadonlyMap<string, ConstantLattice>): Array<Diagnostic> => {
		// A refresh skips the transfers of unchanged constants, so causes come from a
		// fresh evaluation of every failing constant.
		for (const [node, fact] of facts) {
			if (fact.kind === "error" && fact.origin === node && !causes.has(node))
				graph.transfer(node, (dependency) => facts.get(dependency) ?? UNKNOWN);
		}
		const diagnostics: Array<Diagnostic> = [];
		for (const [node, fact] of facts) {
			const { module, constant } = definitions.get(node)!;
			if (fact.kind === "unknown") {
				// Every cycle contains a read of a later binding, which fails first; this only
				// guards that argument.
				throw new Error(`constant ${node} did not resolve`);
			}
			if (fact.kind === "error" && fact.origin === node && !constant.cell) {
				diagnostics.push({
					file: module.id,
					line: constant.line,
					column: constant.column,
					message: causes.get(node) ?? `\`${constant.name}\` cannot be initialized`,
				});
			}
		}
		return diagnostics;
	};

	return {
		graph,
		definitions,
		dependencies,
		open: (module) => add([module]),
		visits: () => visits,
		diagnose,
	};
}

/** Named imports and indirect exports must identify one binding before evaluation. */
export function moduleLinkDiagnostics(
	scope: ExportScope,
	module: ModuleOutline,
): Array<Diagnostic> {
	const diagnostics: Array<Diagnostic> = [];
	for (const record of module.imports) {
		const requested = JSON.stringify(withoutDataType(record.specifier));
		for (const name of record.names) {
			const { kind } = readTarget(scope, module, record.specifier, name);
			if (kind === "missing" || kind === "ambiguous") {
				diagnostics.push({
					file: module.id,
					line: record.line,
					column: record.column,
					earlyError: { phase: "resolution", name: "SyntaxError" },
					message:
						kind === "ambiguous"
							? `${requested} has conflicting star exports for \`${name}\``
							: `${requested} has no export \`${name}\``,
				});
			}
		}
	}
	return diagnostics;
}

/**
 * Solves the facts of a whole program from its outlines. With a previous solution
 * only the constants whose definition or evaluation position changed are
 * recomputed, together with whatever reads them.
 */
export function solveProgram(
	entry: string,
	outlines: ReadonlyMap<string, ModuleOutline>,
	resolve: ImportResolver,
	previous?: ProgramFacts,
	importErrors: ReadonlyMap<string, string> = new Map(),
): ProgramFacts {
	const evaluation = evaluationOrder(entry, outlines, resolve, true, true);
	let commonJS = false;
	let dynamic = false;
	let computedImports = false;
	let workers = false;
	for (const module of outlines.values()) {
		commonJS ||= module.commonJS === true;
		workers ||=
			module.role === "worker" ||
			module.role === "entry-worker" ||
			module.role === "pool";
		dynamic ||= module.imports.some((record) => record.dynamic);
		computedImports ||= module.computedImports === true;
	}
	const edges = new Map(
		[...evaluation.keys()].map((id) => [
			id,
			(outlines.get(id)?.imports ?? []).flatMap((record) => {
				if (record.resolveOnly || record.dynamicOnly || record.require !== undefined)
					return [];
				const target = resolve(id, record.specifier);
				return target === undefined ? [] : [target];
			}),
		]),
	);
	const nodes = [...evaluation.keys()];
	const groups = components({ nodes, dependencies: (id) => edges.get(id) ?? [] }, nodes);
	const cyclic = new Set(
		nodes.filter((id) => groups.get(id)!.length > 1 || edges.get(id)!.includes(id)),
	);
	const scope: ProgramScope = {
		evaluation,
		exportsOf: (id) => outlines.get(id)?.exports,
		resolve,
	};
	const problem = constantProblem(scope, outlines.values(), () => undefined);
	const { graph, definitions } = problem;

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
				const resolved = readTarget(scope, module, read.specifier, read.name);
				const outline =
					resolved.module === undefined ? undefined : outlines.get(resolved.module);
				const before = outline && previous.outlines.get(outline.id);
				if (!before || JSON.stringify(before.exports) !== JSON.stringify(outline.exports))
					dirty.add(node);
			}
		}
	}
	const constants = previous
		? refreshFacts(graph, previous.constants, dirty, { reset: true })
		: solveFacts(graph);
	const diagnostics = problem.diagnose(constants.values);
	for (const module of outlines.values()) {
		diagnostics.push(...moduleLinkDiagnostics(scope, module));
		for (const family of module.families)
			diagnostics.push(...familyDiagnostics(scope, module, family));
	}
	return {
		entry,
		outlines,
		evaluation,
		commonJS,
		dynamic,
		computedImports,
		importErrors,
		workers,
		cyclic,
		resolve,
		constants,
		dependencies: problem.dependencies,
		diagnostics,
		visits: problem.visits(),
	};
}

/** The program around the constants a refresh solves again. */
export interface ConstantProgram extends ProgramScope {
	/** The fact last solved for a constant; undefined once no module defines it. */
	solved(binding: string): SolvedConstant | undefined;
	record(binding: string, solved: SolvedConstant): void;
	/** The constants whose initializers read `binding`, as of the previous solution. */
	readersOf(binding: string): Iterable<string>;
	outlineOf(moduleId: string): ModuleOutline | undefined;
}

/**
 * Solves the `dirty` constants of a solved program again, and every constant that reads
 * one whose fact changes, which opens only the modules that define them. `dirty` holds
 * each constant of the `edited` modules with a new definition, and each constant of any
 * module that read one that is gone or whose reads resolve differently. Returns undefined
 * when it reaches a module without an outline.
 *
 * A read yields a value only when its constant initializes first and fails whatever the
 * value is otherwise, so facts only flow forward in initialization order, also around an
 * import cycle. Solving in that order therefore gives each constant its final fact at
 * once, the one the ascending iteration of `solveFacts` ends at.
 */
export function refreshConstants(
	program: ConstantProgram,
	edited: ReadonlyArray<ModuleOutline>,
	dirty: Iterable<string>,
):
	| {
			/** The solved bindings whose facts differ from the previous ones. */
			readonly changed: ReadonlyArray<string>;
			readonly diagnostics: ReadonlyArray<Diagnostic>;
			readonly visits: number;
			/** How many constants the opened modules define. */
			readonly indexed: number;
	  }
	| undefined {
	const problem = constantProblem(
		program,
		edited,
		(binding) => program.solved(binding)?.fact,
	);
	const opened = new Set(edited.map(({ id }) => id));
	const order = (binding: string): readonly [number, number] => {
		const { module, constant } = problem.definitions.get(binding)!;
		return [program.evaluation.get(module.id) ?? -1, constant.ordinal];
	};
	/** Last to initialize first, so the next constant to solve comes off the end. */
	const waiting: Array<string> = [];
	const reach = (binding: string): boolean => {
		const id = bindingModule(binding);
		if (!opened.has(id)) {
			const outline = program.outlineOf(id);
			if (outline === undefined) return false;
			opened.add(id);
			problem.open(outline);
		}
		// An edited module may no longer define a constant that read the changed one.
		if (!problem.definitions.has(binding)) return true;
		const [module, ordinal] = order(binding);
		let low = 0;
		let high = waiting.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			const [otherModule, otherOrdinal] = order(waiting[middle]!);
			if (otherModule > module || (otherModule === module && otherOrdinal > ordinal))
				low = middle + 1;
			else high = middle;
		}
		if (waiting[low] !== binding) waiting.splice(low, 0, binding);
		return true;
	};
	for (const binding of dirty) if (!reach(binding)) return undefined;
	const changed: Array<string> = [];
	const facts = new Map<string, ConstantLattice>();
	while (waiting.length > 0) {
		const binding = waiting.pop()!;
		const before = program.solved(binding)?.fact;
		const fact = problem.graph.transfer(
			binding,
			(dependency) => program.solved(dependency)?.fact ?? UNKNOWN,
		);
		facts.set(binding, fact);
		// The reads may differ even when the answer doesn't.
		program.record(binding, {
			fact: fact as ConstantFact,
			dependencies: problem.dependencies.get(binding)!,
		});
		if (before !== undefined && sameFact(before, fact)) continue;
		changed.push(binding);
		for (const reader of program.readersOf(binding)) if (!reach(reader)) return undefined;
	}
	return {
		changed,
		diagnostics: problem.diagnose(facts),
		visits: problem.visits(),
		indexed: problem.definitions.size,
	};
}

/**
 * Finds reads a function could make before the entry body initializes the constant.
 */
export function familyDiagnostics(
	scope: Pick<ProgramScope, "exportsOf" | "resolve">,
	module: ModuleOutline,
	family: FamilySummary,
): Array<Diagnostic> {
	const at = (specifier: string | null) => {
		const found =
			specifier === null
				? undefined
				: module.imports.find(
						(entry) => !entry.resolveOnly && entry.specifier === specifier,
					);
		return { file: module.id, line: found?.line ?? 1, column: found?.column ?? 1 };
	};
	const found: Array<Diagnostic> = [];
	// A private entry reads what the family it belongs to reads.
	if (family.entry !== undefined) return found;
	for (const read of family.reads) {
		const resolved = readTarget(scope, module, read.specifier, read.name);
		if (
			resolved.kind === "constant" &&
			family.name !== MODULE_BODY &&
			// Only entry constants can initialize late, and no module imports the entry.
			read.specifier === null &&
			module.constants.some((constant) => constant.name === read.name && !constant.early)
		) {
			found.push({
				...at(read.specifier),
				message: `unsupported read of \`${read.name}\` in function \`${family.name}\`: the entry body may call it before \`${read.name}\` is initialized`,
			});
		}
	}
	return found;
}

/**
 * The constants a constant's initializer reads. A binding keeps its key when an edit
 * turns it into a constant or back, so a read of anything else is left out.
 */
export function constantReads(
	scope: Pick<ProgramScope, "exportsOf" | "resolve">,
	module: ModuleOutline,
	constant: ModuleConstant,
): Array<string> {
	return readsOf(constant.expression)
		.map((read) => readTarget(scope, module, read.specifier, read.name))
		.filter(({ kind }) => kind === "constant")
		.map(({ key }) => key);
}

/**
 * Whether two revisions of a constant solve alike given equal facts for what they
 * read: the same initializer at the same place in declaration order. Source
 * positions only place diagnostics.
 */
export function sameDefinition(left: ModuleConstant, right: ModuleConstant): boolean {
	const { line: _line, column: _column, ...before } = left;
	const { line: _otherLine, column: _otherColumn, ...after } = right;
	return JSON.stringify(before) === JSON.stringify(after);
}

function previousDefinition(
	previous: ProgramFacts,
	node: string,
): { module: ModuleOutline; constant: ModuleConstant } | undefined {
	const module = previous.outlines.get(bindingModule(node));
	const constant = module?.constants.find(
		(entry) => entry.name === node.slice(node.lastIndexOf("#") + 1),
	);
	return module && constant ? { module, constant } : undefined;
}

function isLattice(value: ConstantLattice | ConstantValue): value is ConstantLattice {
	return typeof value === "object" && value !== null;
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
 * without top-level await. An `import defer` evaluates only the modules with
 * top-level await its module reaches; the module itself follows once read.
 */
export function evaluationOrder(
	entry: string,
	outlines: ReadonlyMap<string, ModuleOutline>,
	resolve: ImportResolver,
	staticOnly = false,
	includeLazyRoots = false,
): Map<string, number> {
	const order = new Map<string, number>();
	const visiting = new Set<string>();
	const visit = (id: string) => {
		if (order.has(id) || visiting.has(id)) return;
		visiting.add(id);
		for (const record of outlines.get(id)?.imports ?? []) {
			if (
				record.resolveOnly ||
				(staticOnly && (record.dynamicOnly || record.require !== undefined))
			)
				continue;
			const imported = resolve(id, record.specifier);
			if (imported === undefined) continue;
			if (staticOnly && record.phase === "defer") gather(imported, new Set());
			else visit(imported);
		}
		order.set(id, order.size);
	};
	// GatherAsynchronousTransitiveDependencies. A module the walk has ordered or is
	// visiting already evaluates, so only modules with top-level await are left.
	const gather = (id: string, seen: Set<string>) => {
		if (seen.has(id) || order.has(id) || visiting.has(id)) return;
		seen.add(id);
		if (outlines.get(id)?.topLevelAwait) return visit(id);
		for (const record of outlines.get(id)?.imports ?? []) {
			if (record.resolveOnly || record.dynamicOnly || record.require !== undefined)
				continue;
			const imported = resolve(id, record.specifier);
			if (imported !== undefined) gather(imported, seen);
		}
	};
	visit(entry);
	if (includeLazyRoots && order.size !== outlines.size)
		for (const id of [...outlines.keys()].sort()) visit(id);
	return order;
}

/** A module's families and stores, indexed for resolution. */
interface ModuleCalls {
	readonly outline: ModuleOutline;
	readonly families: Map<string, FamilySummary>;
	/** By the function they belong to. */
	readonly entries: Map<string, FamilySummary>;
	readonly slots: ReadonlyMap<number, { readonly value: Found; readonly exact: boolean }>;
	/** By the path to the member. */
	readonly members: ReadonlyMap<Origin, Found>;
	readonly parents: ReadonlyMap<string, Origin>;
	readonly instances: ReadonlyMap<string, Found>;
	/** Requests answered from the module alone, by its own resolver. */
	readonly answers: Map<CallRequest, LocalAnswer>;
	readonly local: Resolver;
}

/** What a module knows about a request, final unless following it `leaves` the module. */
interface LocalAnswer {
	readonly leaves: boolean;
	readonly target: ResolvedTarget | undefined;
}

const indexedCalls = new WeakMap<ModuleOutline, ModuleCalls>();

function moduleCalls(outline: ModuleOutline): ModuleCalls {
	const known = indexedCalls.get(outline);
	if (known !== undefined) return known;
	const slots = new Map<number, { value: Found; exact: boolean }>();
	const members = new Map<Origin, Found>();
	const parents = new Map<string, Origin>();
	const instances = new Map<string, Found>();
	const families = new Map<string, FamilySummary>();
	const entries = new Map<string, FamilySummary>();
	const evaluates = outline.families.some(({ calls }) => calls?.evaluates === true);
	// Declarations of one module may store to the same place.
	const store = <Key>(map: Map<Key, Found>, key: Key, value: Found) =>
		map.set(key, join(map.get(key) ?? [], value));
	// `module.exports.read = read` names the object by the path to it.
	const paths: Array<readonly [object: Origin, name: string, value: Found]> = [];
	for (const family of outline.families) {
		families.set(family.name, family);
		if (family.entry !== undefined) entries.set(family.entry.family, family);
		const { calls } = family;
		if (calls?.definitions === undefined) continue;
		for (const [slot, value, exact] of calls.definitions.slots) {
			const before = slots.get(slot);
			slots.set(slot, {
				value: join(before?.value ?? [], value),
				exact: exact && before === undefined && !evaluates,
			});
		}
		for (const member of calls.definitions.members) {
			const [object, name, value] = member;
			store(members, stepOf(object, `.${name}`), value);
			if (rootOf(object) !== object) paths.push(member);
		}
		for (const [child, parent] of calls.definitions.parents) parents.set(child, parent);
		for (const [name, value] of calls.definitions.instances)
			store(instances, name, value);
	}
	const calls: ModuleCalls = {
		outline,
		families,
		entries,
		slots,
		members,
		parents,
		instances,
		answers: new Map(),
		local: new Resolver(LOCAL_SCOPE),
	};
	indexedCalls.set(outline, calls);
	for (const [object, name, value] of paths) {
		const place = calls.local.placeOf(calls, object);
		if (place !== undefined && place !== object)
			store(members, stepOf(place, `.${name}`), value);
	}
	return calls;
}

/** Names the function of a module that a request most likely reaches, for `privateEntries`. */
export function calleesWithin(
	outline: ModuleOutline,
): (request: CallRequest) => string | undefined {
	const module = moduleCalls(outline);
	return ({ callee, exact }) =>
		(exact
			? module.local.exactFunctionOf(module, callee[0]!)
			: module.local.functionOf(module, callee)
		)?.family;
}

/** Adds a private entry to an outline, whose calls may be indexed by now. */
export function addEntry(
	outline: ModuleOutline & { readonly families: Array<FamilySummary> },
	summary: FamilySummary & { readonly entry: PrivateEntry },
): void {
	outline.families.push(summary);
	const indexed = indexedCalls.get(outline);
	indexed?.families.set(summary.name, summary);
	indexed?.entries.set(summary.entry.family, summary);
}

/** A place in one module, after every binding on the way to it was followed. */
interface Place {
	readonly module: ModuleCalls;
	readonly origin: Origin;
}

/** A family of a module. */
interface Callee {
	readonly module: ModuleCalls;
	readonly family: string;
}

/** A module on its own, for what follows from it whatever the program holds. */
const LOCAL_SCOPE: ExportScope = {
	exportsOf: () => undefined,
	resolve: () => undefined,
};

/**
 * How many bindings and members one resolution may follow. Stores can name each other,
 * and names that lead to the same function on two paths double the paths at every level.
 */
const RESOLUTION_STEPS = 64;

/** How many functions that pass on each other's results one request follows. */
const RESULT_STEPS = 16;

/** Follows origins through the modules of a program and notes what its answers rest on. */
class Resolver {
	readonly #scope: ExportScope;
	/** The modules it read, whose stores decide its answers. */
	readonly modules = new Set<string>();
	/** Set by an answer that rests on what the scope says about other modules. */
	leaves = false;
	/** The stores whose values it is following. */
	readonly #walking: Array<Found> = [];
	#steps = 0;

	constructor(scope: ExportScope) {
		this.#scope = scope;
	}

	/** The object an origin leads to in its own module, by the shortest path to it. */
	placeOf(module: ModuleCalls, origin: Origin): Origin | undefined {
		this.#steps = 0;
		const place = this.#walk(module, [origin]);
		return place?.module === module ? place.origin : undefined;
	}

	/** The function a value most likely is: the only one its known origins lead to. */
	functionOf(module: ModuleCalls, origins: ReadonlyArray<Origin>): Callee | undefined {
		this.#steps = 0;
		const place = this.#walk(module, origins);
		return place && calleeAt(place.module, place.origin);
	}

	/** The function an exact origin holds, which every store on the way has to guarantee. */
	exactFunctionOf(module: ModuleCalls, root: Origin): Callee | undefined {
		if (root.startsWith(Root.function)) return calleeAt(module, root);
		if (root.startsWith(Root.slot)) return exactSlot(module, Number(root.slice(1)));
		if (!root.startsWith(Root.import)) return undefined;
		const found = this.#export(module, root);
		return found === undefined || "family" in found
			? found
			: exactSlot(found.module, found.slot);
	}

	/** The one place all origins of a value lead to that lead anywhere. */
	#walk(module: ModuleCalls, origins: Found): Place | undefined {
		if (origins === SEVERAL || origins.length === 0) return undefined;
		// A store can name itself, such as `this.lexer = this.lexer || new Lexer()`.
		if (this.#walking.includes(origins) || ++this.#steps > RESOLUTION_STEPS)
			return undefined;
		this.#walking.push(origins);
		const found = this.#onlyPlace(module, origins);
		this.#walking.pop();
		return found;
	}

	#onlyPlace(module: ModuleCalls, origins: ReadonlyArray<Origin>): Place | undefined {
		let found: Place | undefined;
		for (const origin of origins) {
			let end = origin.indexOf("\n");
			let place = this.#root(module, end < 0 ? origin : origin.slice(0, end));
			while (end >= 0) {
				const start = end + 1;
				end = origin.indexOf("\n", start);
				const next = origin.slice(start, end < 0 ? undefined : end) as Step;
				place = place ? this.#step(place, next) : this.#instanceUnder(module, next);
			}
			if (place === undefined) continue;
			if (
				found !== undefined &&
				(found.module !== place.module || found.origin !== place.origin)
			)
				return undefined;
			found = place;
		}
		return found;
	}

	#root(module: ModuleCalls, root: Origin): Place | undefined {
		switch (root[0]) {
			case Root.member:
				return this.#instanceUnder(module, `.${root.slice(1)}`);
			case Root.slot:
				return this.#walk(module, module.slots.get(Number(root.slice(1)))?.value ?? []);
			case Root.require: {
				const target = this.#required(module, root.slice(1));
				return target?.outline.commonJS === true
					? this.#step({ module: target, origin: Root.module }, ".exports")
					: undefined;
			}
			case Root.import: {
				const found = this.#export(module, root);
				if (found === undefined) return undefined;
				return "family" in found
					? { module: found.module, origin: `${Root.function}${found.family}` }
					: this.#root(found.module, `${Root.slot}${found.slot}`);
			}
			default:
				return { module, origin: root };
		}
	}

	#step({ module, origin }: Place, next: Step): Place | undefined {
		if (++this.#steps > RESOLUTION_STEPS) return undefined;
		if (origin.startsWith(Root.namespace))
			return next === "new"
				? undefined
				: this.#root(module, `${Root.import}${next.slice(1)}\t${origin.slice(1)}`);
		const path = stepOf(origin, next);
		if (next === "new") return { module, origin: path };
		const stored = module.members.get(path);
		if (stored !== undefined) return this.#walk(module, stored);
		if (origin === Root.module && next === ".exports") return { module, origin: EXPORTS };
		if (next === ".prototype") return { module, origin: path };
		const root = rootOf(origin);
		const isInstance = origin === stepOf(root, "new");
		if (root.startsWith(Root.function) && (isInstance || origin === root)) {
			const method =
				isInstance && module.members.get(stepOf(stepOf(root, ".prototype"), next));
			if (method) return this.#walk(module, method);
			const parent = module.parents.get(root.slice(1));
			const base = parent === undefined ? undefined : this.#walk(module, [parent]);
			if (base !== undefined)
				return this.#step(
					isInstance ? { ...base, origin: stepOf(base.origin, "new") } : base,
					next,
				);
		}
		return this.#instanceUnder(module, next);
	}

	/** The instance a module stores under a member name, whatever object has the member. */
	#instanceUnder(module: ModuleCalls, next: Step): Place | undefined {
		return this.#walk(module, module.instances.get(next.slice(1)) ?? []);
	}

	#required(module: ModuleCalls, specifier: string): ModuleCalls | undefined {
		const record = module.outline.imports.find(
			(entry) =>
				entry.require === specifier &&
				!entry.resolveOnly &&
				entry.createdRequireBase === undefined,
		);
		if (record === undefined) return undefined;
		this.leaves = true;
		const id = this.#scope.resolve(module.outline.id, record.specifier);
		return id === undefined ? undefined : this.#module(id);
	}

	#export(
		module: ModuleCalls,
		root: Origin,
	): Callee | { readonly module: ModuleCalls; readonly slot: number } | undefined {
		this.leaves = true;
		const [name, specifier] = importOf(root);
		const id = this.#scope.resolve(module.outline.id, specifier);
		const found = id === undefined ? undefined : resolveExport(this.#scope, id, name);
		if (found === undefined || found === "ambiguous") return undefined;
		const entry = found.interface;
		if (entry.kind !== "function" && entry.kind !== "state") return undefined;
		const target = this.#module(found.module);
		if (target === undefined) return undefined;
		if (entry.kind === "state") return { module: target, slot: cell(entry.slot) };
		const family = target.outline.families.find(({ symbol }) => symbol === entry.symbol);
		return family && { module: target, family: family.name };
	}

	#module(id: string): ModuleCalls | undefined {
		this.modules.add(id);
		const outline = this.#scope.outlineOf?.(id);
		return outline && moduleCalls(outline);
	}
}

/** The family a path names when it is a function root and nothing more. */
function calleeAt(module: ModuleCalls, origin: Origin): Callee | undefined {
	const family = origin.slice(1);
	return origin.startsWith(Root.function) && module.families.has(family)
		? { module, family }
		: undefined;
}

function exactSlot(module: ModuleCalls, slot: number): Callee | undefined {
	const stored = module.slots.get(slot);
	if (stored?.exact !== true || stored.value === SEVERAL) return undefined;
	const [origin] = stored.value;
	return origin === undefined ? undefined : calleeAt(module, rootOf(origin));
}

/** The callee a request most likely reaches, and what its result is when it does. */
interface ResolvedTarget {
	/** The callee's symbol. */
	readonly symbol: string;
	/** Whether code has to compare the function it loaded with the callee. */
	readonly guarded: boolean;
	/** The part of the result the family uses, when it is known. */
	readonly result?: ResultFact;
	/** The private entry that gives all the family asks for. */
	readonly entry?: {
		readonly symbol: string;
		/** Per field it returns in place of the object, in order: its kinds as `Type` bits. */
		readonly fields: ReadonlyArray<readonly [name: string, kinds: number]>;
		readonly signature?: Signature;
	};
	/** The callee's body, when it offers one that a call of the family can take. */
	readonly copy?: CopyableBody;
}

/** A family's request, resolved. The receiver and arguments stay each call's own operands. */
export interface ResolvedCall extends ResolvedTarget {
	/** Its place among the requests of the family. */
	readonly request: number;
}

/** The binding readers of a module's stores are filed under in a dependency index. */
export function storesBinding(moduleId: string): string {
	return `${moduleId}#<calls>`;
}

/**
 * The binding of one part of what a call of a family can rely on: the kinds of its
 * result, a field, `from`, the calls and classes that decide the rest of it and whether
 * it also returns something itself, `entry`, its private entry, `copy`, the body it
 * offers, or `terms`, which calls can take that. Next to a result it passes on, a value
 * of its own leaves only the fields both have, so `from` matters to a reader of any field.
 */
function resultBinding(moduleId: string, family: string, part: string): string {
	return `${moduleId}#<result ${family} ${part}>`;
}

/**
 * Resolves the calls of a family. `dependencies` receives a binding for every part of
 * another module the answers rest on, so that a build knows whom an edit reaches. With
 * `keepCalls` the product copies no body, so its families depend on none.
 */
export function resolveCalls(
	scope: ExportScope,
	outline: ModuleOutline,
	calls: FamilyCalls | undefined,
	dependencies?: Set<string>,
	keepCalls = false,
): Array<ResolvedCall> {
	const resolved: Array<ResolvedCall> = [];
	if (calls?.requests === undefined) return resolved;
	const module = moduleCalls(outline);
	let resolver: Resolver | undefined;
	for (const [index, request] of calls.requests.entries()) {
		const local = localAnswer(module, request);
		const target = local.leaves
			? resolveRequest((resolver ??= new Resolver(scope)), module, request, dependencies)
			: local.target;
		if (target === undefined) continue;
		const { copy, ...others } = target;
		if (copy === undefined || !keepCalls) resolved.push({ request: index, ...target });
		else if (target.guarded || target.result !== undefined || target.entry !== undefined)
			resolved.push({ request: index, ...others });
	}
	for (const read of resolver?.modules ?? [])
		if (read !== outline.id) dependencies?.add(storesBinding(read));
	return resolved;
}

/** Whether resolving a family's calls asks for another module. */
export function leavesModule(
	outline: ModuleOutline,
	calls: FamilyCalls | undefined,
): boolean {
	if (calls?.requests === undefined) return false;
	const module = moduleCalls(outline);
	return calls.requests.some((request) => localAnswer(module, request).leaves);
}

function localAnswer(module: ModuleCalls, request: CallRequest): LocalAnswer {
	let answer = module.answers.get(request);
	if (answer === undefined) {
		const resolver = module.local;
		resolver.leaves = false;
		const target = resolveRequest(resolver, module, request);
		answer = { leaves: resolver.leaves, target };
		module.answers.set(request, answer);
	}
	return answer;
}

function resolveRequest(
	resolver: Resolver,
	module: ModuleCalls,
	request: CallRequest,
	dependencies?: Set<string>,
): ResolvedTarget | undefined {
	const { callee, exact, consumes, numbers, kept, varying = 0 } = request;
	const target = exact
		? resolver.exactFunctionOf(module, callee[0]!)
		: resolver.functionOf(module, callee);
	if (target === undefined) return undefined;
	const { calls, symbol } = target.module.families.get(target.family)!;
	if (calls?.needsNew === true) return undefined;
	const offered = kept ? undefined : calls?.copy;
	const copy = offered !== undefined && mayCopy(offered, varying) ? offered : undefined;
	if (target.module !== module && !kept)
		dependencies?.add(
			resultBinding(
				target.module.outline.id,
				target.family,
				copy === undefined ? "terms" : "copy",
			),
		);
	const entry = entryFor(target.module, target.family, request);
	if (
		target.module !== module &&
		(numbers !== undefined || consumes?.kinds === true) &&
		dependencies !== undefined
	)
		dependencies.add(resultBinding(target.module.outline.id, target.family, "entry"));
	const result =
		consumes === undefined
			? undefined
			: consumes.kinds && entry?.signature?.returns === Type.number
				? { kinds: Type.number }
				: consumedPart(
						resultFacts(resolver, target, consumes, (read, family) => {
							if (dependencies === undefined || read === module.outline.id) return;
							for (const part of consumedParts(consumes))
								dependencies.add(resultBinding(read, family, part));
						}),
						consumes,
					);
	if (exact && result === undefined && entry === undefined && copy === undefined)
		return undefined;
	return {
		symbol,
		guarded: exact !== true,
		...(result === undefined ? {} : { result }),
		...(entry === undefined ? {} : { entry }),
		...(copy === undefined ? {} : { copy }),
	};
}

/** The private entry of a function when it takes what a request passes and gives what it asks. */
function entryFor(
	module: ModuleCalls,
	family: string,
	request: CallRequest,
): ResolvedTarget["entry"] {
	const found = module.entries.get(family);
	if (found?.entry === undefined) return undefined;
	const { fields, signature } = found.entry;
	if (signature !== undefined && !satisfies(request, signature)) return undefined;
	const shared = {
		symbol: found.symbol,
		...(signature === undefined ? {} : { signature }),
	};
	if (fields.length === 0) return { ...shared, fields: [] };
	const kinds = module.families.get(family)?.calls?.result?.fields;
	const demand = request.consumes?.demand;
	if (kinds === undefined || demand?.every((name) => fields.includes(name)) !== true)
		return undefined;
	return { ...shared, fields: fields.map((name) => [name, kinds[name]!] as const) };
}

function consumedParts({
	kinds,
	fields = [],
	others = [],
}: ConsumedResult): Array<string> {
	return [
		"from",
		...(kinds ? ["kinds"] : []),
		...fields.map((name) => `.${name}`),
		...others.map((name) => `has ${name}`),
	];
}

function consumedPart(
	fact: ResultFact,
	{ kinds: asksKinds, fields: converted = [], others = [] }: ConsumedResult,
): ResultFact | undefined {
	const kinds = asksKinds ? fact.kinds : ANY;
	const defined = fact.fields ?? {};
	const defines = (name: string) => Object.hasOwn(defined, name);
	const known = [...converted, ...others].every(defines)
		? converted.filter((name) => defined[name] !== ANY)
		: [];
	if (kinds === ANY && known.length === 0) return undefined;
	return {
		kinds,
		...(known.length === 0
			? {}
			: { fields: Object.fromEntries(known.map((name) => [name, defined[name]!])) }),
	};
}

/** What a request can use of a result, which leaves out all other fields. */
function restrict(
	{ kinds, fields }: ResultFact,
	{ fields: converted = [], others = [] }: ConsumedResult,
): ResultFact {
	if (fields === undefined) return { kinds };
	const known = [...converted, ...others].filter((name) => Object.hasOwn(fields, name));
	return {
		kinds,
		fields: Object.fromEntries(known.map((name) => [name, fields[name]!])),
	};
}

/**
 * What a request can use of what a family returns: the least fixed point over the calls
 * whose results it passes on, so that a recursion adds nothing of its own. Nothing is
 * known of a result that comes from further away than `RESULT_STEPS` functions.
 */
function resultFacts(
	resolver: Resolver,
	{ module, family }: Callee,
	consumes: ConsumedResult,
	visit: (moduleId: string, family: string) => void,
): ResultFact {
	interface Node {
		readonly own: ResultFact;
		readonly calls: ReadonlyArray<string>;
	}
	const nodes = new Map<string, Node>();
	const keyed = (at: ModuleCalls, name: string) => `${at.outline.id}#${name}`;
	const pending = [{ module, family }];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { module: at, family: name } = next;
		const key = keyed(at, name);
		if (nodes.has(key)) continue;
		if (nodes.size === RESULT_STEPS) return UNKNOWN_RESULT;
		visit(at.outline.id, name);
		const result = at.families.get(name)?.calls?.result;
		let own = result === undefined ? UNKNOWN_RESULT : restrict(result, consumes);
		const calls: Array<string> = [];
		for (const origin of result?.constructs ?? []) {
			const target = resolver.exactFunctionOf(at, origin);
			if (target !== undefined) visit(target.module.outline.id, target.family);
			const fields = target?.module.families.get(target.family)?.calls?.instance;
			own = joinResults(
				own,
				restrict(
					{ kinds: Type.object, ...(fields === undefined ? {} : { fields }) },
					consumes,
				),
			);
		}
		for (const origin of result?.calls ?? []) {
			const target = resolver.exactFunctionOf(at, origin);
			if (target === undefined) {
				own = UNKNOWN_RESULT;
				continue;
			}
			calls.push(keyed(target.module, target.family));
			pending.push(target);
		}
		nodes.set(key, { own, calls });
	}
	const only = nodes.size === 1 ? nodes.get(keyed(module, family))! : undefined;
	if (only?.calls.length === 0) return only.own.kinds === 0 ? UNKNOWN_RESULT : only.own;
	const solution = solveFacts<ResultFact>({
		nodes: [...nodes.keys()],
		dependencies: (node) => nodes.get(node)!.calls,
		transfer: (node, value) =>
			nodes
				.get(node)!
				.calls.reduce(
					(fact, call) => joinResults(fact, value(call)),
					nodes.get(node)!.own,
				),
		bottom: NOTHING,
		join: joinResults,
		equal: (left, right) => JSON.stringify(left) === JSON.stringify(right),
	});
	const { kinds, fields } = solution.values.get(keyed(module, family))!;
	// Nothing returned means the call never does, which says nothing about a value.
	return kinds === 0
		? UNKNOWN_RESULT
		: { kinds, ...(fields === undefined ? {} : { fields }) };
}

/** The bindings of `resolveCalls` whose answer an edit from `before` to `after` can change. */
export function changedCalls(before: ModuleOutline, after: ModuleOutline): Set<string> {
	const { id } = before;
	const changed = new Set<string>();
	const stores = ({ exports, families }: ModuleOutline) =>
		JSON.stringify([
			exports.map(({ name, interface: entry }) => [
				name,
				entry.kind,
				...(entry.kind === "function"
					? [entry.symbol]
					: entry.kind === "state"
						? [entry.slot]
						: []),
			]),
			families.map(({ name, calls }) => [
				name,
				calls?.needsNew,
				calls?.evaluates,
				calls?.definitions,
			]),
		]);
	if (stores(before) !== stores(after)) changed.add(storesBinding(id));
	const results = ({ families }: ModuleOutline) =>
		new Map(families.map(({ name, calls }) => [name, calls]));
	const old = results(before);
	const current = results(after);
	const entries = ({ families }: ModuleOutline) =>
		new Map(
			families.flatMap(({ symbol, entry }) =>
				entry === undefined ? [] : [[entry.family, JSON.stringify([symbol, entry])]],
			),
		);
	const oldEntries = entries(before);
	const currentEntries = entries(after);
	for (const family of new Set([...oldEntries.keys(), ...currentEntries.keys()]))
		if (oldEntries.get(family) !== currentEntries.get(family))
			changed.add(resultBinding(id, family, "entry"));
	const unknown: FamilyResult = UNKNOWN_RESULT;
	for (const family of new Set([...old.keys(), ...current.keys()])) {
		const left = old.get(family);
		const right = current.get(family);
		const [was, is] = [left?.result ?? unknown, right?.result ?? unknown];
		if (
			JSON.stringify([was.kinds === 0, was.calls, was.constructs]) !==
			JSON.stringify([is.kinds === 0, is.calls, is.constructs])
		)
			changed.add(resultBinding(id, family, "from"));
		if (JSON.stringify(left?.copy) !== JSON.stringify(right?.copy))
			changed.add(resultBinding(id, family, "copy"));
		const [termsBefore, termsAfter] = [copyTerms(left?.copy), copyTerms(right?.copy)];
		if (JSON.stringify(termsBefore) !== JSON.stringify(termsAfter))
			changed.add(resultBinding(id, family, "terms"));
		if (was.kinds !== is.kinds) changed.add(resultBinding(id, family, "kinds"));
		const fieldsBefore = left?.instance ?? was.fields ?? {};
		const fieldsAfter = right?.instance ?? is.fields ?? {};
		for (const name of Object.keys({ ...fieldsBefore, ...fieldsAfter })) {
			if (fieldsBefore[name] !== fieldsAfter[name])
				changed.add(resultBinding(id, family, `.${name}`));
			if (Object.hasOwn(fieldsBefore, name) !== Object.hasOwn(fieldsAfter, name))
				changed.add(resultBinding(id, family, `has ${name}`));
		}
	}
	return changed;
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

export interface ModuleReadInput {
	readonly specifier: string;
	readonly name: string;
	readonly symbol: string;
	readonly slot: number;
}

interface NamespaceRead {
	readonly specifier: string;
	readonly name: string;
	readonly namespace?: true;
	readonly module: string;
	/** The module's deferred namespace, which an `import defer` binds. */
	readonly deferred?: true;
}

type NamespaceBinding =
	| { readonly kind: "host"; readonly slot: number }
	| { readonly kind: "constant"; readonly value: EncodedConstant }
	| { readonly kind: "function"; readonly symbol: string }
	| { readonly kind: "state"; readonly symbol: string; readonly slot: number }
	| { readonly kind: "namespace"; readonly module: string; readonly deferred?: true };

export interface NamespaceDefinition {
	readonly module: string;
	/** The deferred namespace: the same exports, read after evaluating the module. */
	readonly deferred?: true;
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly binding: NamespaceBinding;
	}>;
}

export interface ImportMetaResolution {
	readonly table: ReadonlyArray<readonly [string, string | undefined]>;
	readonly manifest?: string;
	readonly scope?: string;
	readonly patterns: ReadonlyArray<readonly [string, string | undefined]>;
}

/**
 * Every input that shapes a family's bytes besides its own body, module identity
 * and target. Emission reads nothing else, so a record key over these is complete.
 */
export interface FamilyInputs {
	readonly calls: ReadonlyArray<CallInput>;
	/** Its calls whose callee or result is known, in the order of its requests. */
	readonly targets?: ReadonlyArray<ResolvedCall>;
	/** The symbol of its entry that a builtin calls with Numbers, which its row names. */
	readonly numbers?: string;
	readonly constants: ReadonlyArray<ConstantInput>;
	readonly moduleReads?: ReadonlyArray<ModuleReadInput>;
	readonly hostReads?: ReadonlyArray<{
		readonly specifier: string;
		readonly name: string;
		readonly slot: number;
	}>;
	readonly namespaceReads?: ReadonlyArray<NamespaceRead>;
	readonly namespaces?: ReadonlyArray<NamespaceDefinition>;
	readonly dynamicImports?: ReadonlyArray<{
		readonly specifier: string;
		readonly module?: string;
		readonly error?: string;
		readonly initializers: ReadonlyArray<string>;
	}>;
	readonly trackedEvaluation?: ReadonlyArray<string>;
	readonly workerAliases?: ReadonlyArray<string>;
	readonly importMeta?: ImportMetaResolution;
	readonly requires?: ReadonlyArray<
		{ readonly specifier: string; readonly base?: string } & (
			| { readonly kind: "commonjs"; readonly symbol: string }
			| { readonly kind: "esm"; readonly module: string }
			| { readonly kind: "resolve"; readonly module: string }
			| { readonly kind: "host"; readonly slot: number }
		)
	>;
	/** Dependency bodies, in evaluation order before the entry body. */
	readonly initializers?: ReadonlyArray<string>;
	/**
	 * In a program with top-level await, workers or `import defer`: the modules that
	 * evaluate through module records, the entry first. The launcher hands them to the
	 * module evaluation order, which resumes importers once their async imports settle
	 * and evaluates a deferred module when its namespace is read, instead of calling
	 * the bodies itself. A worker evaluates its entry's record in its own VM.
	 */
	readonly moduleGraph?: ReadonlyArray<ModuleGraphEntry>;
	readonly importConditions?: ReadonlyArray<string>;
	/** In an owner: the binding in each capture vector slot. */
	readonly layout: ReadonlyArray<string>;
	/** In a closure: the slot of each owner binding it reads. */
	readonly slots: ReadonlyArray<readonly [binding: string, slot: number]>;
}

/** Whether a family's inputs need the program's facts, or follow from its own module. */
export function needsProgramFacts(
	outline: ModuleOutline,
	summary: FamilySummary,
): boolean {
	return (
		summary.initializesImports === true ||
		summary.importMeta === true ||
		summary.optionalInitializer === true ||
		summary.requires === true ||
		summary.createdRequires === true ||
		summary.consumes.length > 0 ||
		summary.reads.length > 0 ||
		leavesModule(outline, summary.calls)
	);
}

/** The inputs that follow from a family's own module: its capture layout, slots and calls. */
export function localInputs(
	outline: ModuleOutline,
	summary: FamilySummary,
	scope: ExportScope = LOCAL_SCOPE,
	dependencies?: Set<string>,
	keepCalls?: boolean,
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
	const targets = resolveCalls(scope, outline, summary.calls, dependencies, keepCalls);
	const second = keepCalls ? undefined : moduleCalls(outline).entries.get(summary.name);
	return {
		calls: [],
		...(targets.length === 0 ? {} : { targets }),
		...(second?.entry!.callback ? { numbers: second.symbol } : {}),
		constants: [],
		layout: summary.layout,
		slots,
	};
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
	const scope: ExportScope = {
		exportsOf: (id) => program.outlines.get(id)?.exports,
		resolve: program.resolve,
		cyclic: program.cyclic,
		outlineOf: (id) => program.outlines.get(id),
	};
	const inputs = resolvedInputs(scope, outline, summary, (binding) => {
		const fact = program.constants.values.get(binding);
		return fact?.kind === "unknown" ? undefined : fact;
	});
	const factOf = (binding: string) => {
		const fact = program.constants.values.get(binding);
		return fact?.kind === "unknown" ? undefined : fact;
	};
	const hasFamily = (id: string, name: string) => {
		const module = program.outlines.get(id);
		const family = module?.families.find((entry) => entry.name === name);
		return (
			family !== undefined &&
			!omitInitializer(module!, family, program.cyclic.has(id), factOf)
		);
	};
	const dynamic = dynamicImportInputs(program, outline, summary, (id) =>
		hasFamily(id, MODULE_BODY),
	);
	const required =
		summary.requires || summary.createdRequires
			? commonJSInputs(outline, program.resolve, (id) => program.outlines.get(id))
			: {};
	if (!initializesImports(program, summary))
		return { ...inputs, ...dynamic, ...required };
	return {
		...inputs,
		...dynamic,
		...required,
		...namespaceInputs(program, factOf),
		...evaluationInputs(program, hasFamily),
	};
}

/** A module that evaluates through its own module record. */
export interface ModuleGraphEntry {
	/** The module's body, absent when the module runs no code of its own. */
	readonly symbol?: string;
	/**
	 * Its static module requests in source order, by index in the graph: an imported
	 * module, or the bitwise complement of one an `import defer` loads.
	 */
	readonly requests: ReadonlyArray<number>;
	/** The id of a module a dynamic import or `require` loads, whose namespace finds its record. */
	readonly namespace?: string;
	readonly builtinNames?: ReadonlyArray<string>;
	readonly filename?: string;
	readonly importAliases?: ReadonlyArray<readonly [specifier: string, target: string]>;
	readonly importError?: string;
	/** The id of a module an `import defer` loads, whose deferred namespace evaluates its record. */
	readonly deferredNamespace?: string;
}

/** Whether a module of the program awaits at top level. */
export function usesTopLevelAwait(program: ProgramFacts): boolean {
	for (const outline of program.outlines.values()) if (outline.topLevelAwait) return true;
	return false;
}

/**
 * Whether a family is the launcher that prepares the program's modules before the
 * entry runs: for the entry's own imports, and for an ES module some `require`
 * loads, whose record and namespace a `createRequire` in an entry without other
 * imports needs too.
 */
export function initializesImports(
	program: ProgramFacts,
	summary: FamilySummary,
): boolean {
	return (
		summary.initializesImports === true ||
		(summary.name === ENTRY_LAUNCHER &&
			(program.computedImports || requiresModules(program)))
	);
}

/** Whether some `require` of the program loads an ES module. */
export function requiresModules(program: ProgramFacts): boolean {
	for (const outline of program.outlines.values())
		for (const record of outline.imports)
			if (requiredESModule(program, outline.id, record) !== undefined) return true;
	return false;
}

/**
 * Whether the program evaluates through module records: top-level await suspends
 * importers, a worker starts from its entry's record, an `import defer` evaluates
 * its module whenever it is first read, and `require` evaluates an ES module
 * synchronously the first time it loads it, as Node's EvaluateModuleSync does. A
 * cycle a dynamic import can load again needs them too: when one of its modules
 * throws, the others fail with the same error, also those that never ran.
 */
export function usesModuleRecords(program: ProgramFacts): boolean {
	if (program.workers || program.computedImports) return true;
	if (program.dynamic && program.cyclic.size > 0) return true;
	for (const outline of program.outlines.values())
		if (
			outline.topLevelAwait ||
			outline.imports.some(
				(record) =>
					record.phase === "defer" ||
					(record.dynamic && sourceNodeModule(record.specifier) !== undefined) ||
					requiredESModule(program, outline.id, record) !== undefined,
			)
		)
			return true;
	return false;
}

/**
 * The module graph of a program that evaluates through module records, the entry
 * first. A module without a body keeps a record too: a cycle that returns to it
 * while it evaluates stops there, so whether its importers wait for its later
 * imports depends on the path that reached it, which no expansion into those
 * imports can know. A module that reaches no code at all is left out, since nothing
 * could observe its record, unless a namespace evaluates it.
 */
export function moduleGraph(
	program: ProgramFacts,
	hasBody: (id: string) => boolean,
): Array<ModuleGraphEntry> {
	const imports = new Map<string, Array<{ target: string; defer: boolean }>>();
	const importers = new Map<string, Array<string>>();
	const loaded = new Set<string>();
	const deferred = new Set<string>();
	const computedDefer = [...program.outlines.values()].some(
		(outline) => outline.computedDefer,
	);
	for (const id of program.evaluation.keys()) {
		const role = program.outlines.get(id)?.role;
		if (computedDefer) deferred.add(id);
		if (
			program.computedImports ||
			role === "worker" ||
			role === "entry-worker" ||
			role === "pool" ||
			program.outlines.get(id)?.sourceBuiltin !== undefined
		)
			loaded.add(id);
		const requests: Array<{ target: string; defer: boolean }> = [];
		for (const record of program.outlines.get(id)?.imports ?? []) {
			if (record.resolveOnly) continue;
			const target = program.resolve(id, record.specifier);
			if (target === undefined || !program.evaluation.has(target)) continue;
			const defer = record.phase === "defer";
			if (record.dynamic || requiredESModule(program, id, record) !== undefined)
				loaded.add(target);
			if (defer) deferred.add(target);
			if (
				record.dynamicOnly ||
				record.require !== undefined ||
				requests.some((request) => request.target === target && request.defer === defer)
			)
				continue;
			requests.push({ target, defer });
			// An `import defer` still evaluates the module's asynchronous dependencies
			// with the importer, which needs a record when they reach code.
			let sources = importers.get(target);
			if (sources === undefined) importers.set(target, (sources = []));
			sources.push(id);
		}
		imports.set(id, requests);
	}
	const reaching = new Set([...imports.keys()].filter(hasBody));
	for (const id of reaching)
		for (const importer of importers.get(id) ?? []) reaching.add(importer);
	const modules = [
		program.entry,
		...[...imports.keys()].filter(
			(id) =>
				id !== program.entry && (reaching.has(id) || loaded.has(id) || deferred.has(id)),
		),
	];
	const index = new Map(modules.map((id, at) => [id, at]));
	const importAliases = (id: string) => {
		const outline = program.outlines.get(id);
		if (!outline?.computedImports) return [];
		const aliases = new Map<string, string>();
		for (const record of outline.imports) {
			if (
				record.require !== undefined ||
				record.resolveOnly ||
				(!record.dynamic &&
					/^(?:[./\0]|[^/]+:)/u.test(record.specifier) &&
					!record.specifier.startsWith("\0data:"))
			)
				continue;
			const target = program.resolve(id, record.specifier);
			if (target !== undefined && index.has(target))
				aliases.set(record.specifier, target);
		}
		return [...aliases];
	};
	return modules.map((id) => ({
		...(hasBody(id)
			? {
					symbol: familySymbol(
						id,
						id === program.entry ? "entry" : "dependency",
						MODULE_BODY,
					),
				}
			: {}),
		requests: imports.get(id)!.flatMap(({ target, defer }) => {
			const at = index.get(target);
			return at === undefined ? [] : [defer ? ~at : at];
		}),
		...(loaded.has(id) ? { namespace: id } : {}),
		...(program.computedImports
			? {
					filename: id,
					importAliases: importAliases(id),
					importError: program.importErrors.get(id),
				}
			: {}),
		...(program.outlines.get(id)?.sourceBuiltin === undefined
			? {}
			: { builtinNames: sourceBuiltinNames(program.outlines.get(id)!.sourceBuiltin!) }),
		...(deferred.has(id) ? { deferredNamespace: id } : {}),
	}));
}

export function evaluationInputs(
	program: ProgramFacts,
	hasFamily: (id: string, name: string) => boolean,
): Pick<FamilyInputs, "initializers" | "trackedEvaluation" | "moduleGraph"> {
	if (usesModuleRecords(program))
		return {
			initializers: moduleInitializers(
				program.evaluation.keys(),
				program.entry,
				(id, name) => name === MODULE_INSTANTIATE && hasFamily(id, name),
			),
			moduleGraph: moduleGraph(program, (id) => hasFamily(id, MODULE_BODY)),
		};
	if (!program.commonJS && !program.dynamic)
		return {
			initializers: moduleInitializers(
				program.evaluation.keys(),
				program.entry,
				hasFamily,
			),
		};
	const eager = evaluationOrder(program.entry, program.outlines, program.resolve, true);
	if (!program.dynamic)
		return { initializers: moduleInitializers(eager.keys(), program.entry, hasFamily) };
	return {
		initializers: moduleInitializers(
			program.evaluation.keys(),
			program.entry,
			(id, name) => name === MODULE_INSTANTIATE && hasFamily(id, name),
		),
		trackedEvaluation: moduleInitializers(
			eager.keys(),
			program.entry,
			(id, name) => name === MODULE_BODY && hasFamily(id, name),
		),
	};
}

function requiredESModule(
	program: ProgramFacts,
	importer: string,
	record: ImportRecord,
): string | undefined {
	if (record.require === undefined) return undefined;
	const id = program.resolve(importer, record.specifier);
	if (id === undefined) return undefined;
	const target = program.outlines.get(id);
	return target !== undefined && !target.commonJS ? id : undefined;
}

export function commonJSInputs(
	outline: ModuleOutline,
	resolve: ImportResolver,
	moduleOf: (id: string) => Pick<ModuleOutline, "id" | "role" | "commonJS"> | undefined,
): Pick<FamilyInputs, "requires"> {
	const requires: Array<NonNullable<FamilyInputs["requires"]>[number]> = [];
	for (const record of outline.imports) {
		if (record.resolveOnly) {
			const { specifier } = record;
			const module = resolve(outline.id, specifier, record.resolveOnly);
			if (module !== undefined) requires.push({ specifier, kind: "resolve", module });
			continue;
		}
		const specifier = record.require;
		if (specifier === undefined || sourceNodeModule(specifier) !== undefined) continue;
		const slot = hostImportSlot(canonicalHostSpecifier(specifier), "default");
		if (slot >= 0) {
			if (record.createdRequireBase === undefined)
				requires.push({ specifier, kind: "host", slot });
			continue;
		}
		const id = resolve(outline.id, record.specifier);
		const target = id === undefined ? undefined : moduleOf(id);
		if (target !== undefined)
			requires.push({
				specifier,
				...(record.createdRequireBase === undefined
					? {}
					: { base: record.createdRequireBase }),
				...(target.commonJS
					? ({
							kind: "commonjs",
							symbol: familySymbol(target.id, target.role, COMMONJS_WRAPPER),
						} as const)
					: ({ kind: "esm", module: target.id } as const)),
			});
	}
	return { requires };
}

export function dynamicImportInputs(
	program: ProgramFacts,
	node: ModuleOutline,
	summary: FamilySummary,
	hasBody: (id: string) => boolean,
): Pick<FamilyInputs, "dynamicImports"> {
	if (!program.dynamic) return {};
	const dynamicImports = summary.reads.flatMap<
		NonNullable<FamilyInputs["dynamicImports"]>[number]
	>(({ specifier, dynamic }) => {
		if (!dynamic || specifier === null) return [];
		const id = program.resolve(node.id, specifier);
		if (id === undefined) return [{ specifier, initializers: [] }];
		const error = program.importErrors.get(id);
		if (error !== undefined) return [{ specifier, error, initializers: [] }];
		// Through module records, the import evaluates the record that its module's
		// namespace finds in the launcher's module graph, instead of running bodies.
		if (usesModuleRecords(program)) return [{ specifier, module: id, initializers: [] }];
		const initializers = [
			...evaluationOrder(id, program.outlines, program.resolve, true).keys(),
		]
			.filter((target) => target !== program.entry && hasBody(target))
			.map((target) => familySymbol(target, "dependency", MODULE_BODY));
		return [{ specifier, module: id, initializers }];
	});
	return dynamicImports.length > 0 ? { dynamicImports } : {};
}

/**
 * Each requested namespace gets one object for its module's unambiguous exports,
 * and each deferred namespace another one.
 */
export function namespaceInputs(
	program: ProgramFacts,
	factOf: (binding: string) => ConstantFact | undefined,
): Pick<FamilyInputs, "namespaces"> {
	const scope: ExportScope = {
		exportsOf: (id) => program.outlines.get(id)?.exports,
		resolve: program.resolve,
	};
	const requested = new Map<string, { module: string; deferred: boolean }>();
	const request = (module: string, deferred: boolean) => {
		if (program.importErrors.has(module)) return;
		const key = `${deferred ? "defer" : "evaluation"}:${module}`;
		if (!requested.has(key)) requested.set(key, { module, deferred });
	};
	const computedDefer = [...program.outlines.values()].some(
		(outline) => outline.computedDefer,
	);
	for (const outline of program.outlines.values()) {
		if (computedDefer) request(outline.id, true);
		if (
			program.computedImports ||
			outline.role === "worker" ||
			outline.role === "entry-worker" ||
			outline.role === "pool" ||
			outline.sourceBuiltin !== undefined
		)
			request(outline.id, false);
		for (const record of outline.imports) {
			const required = requiredESModule(program, outline.id, record);
			if (required !== undefined) request(required, false);
			if (!record.namespace) continue;
			const module = scope.resolve(outline.id, record.specifier);
			if (module !== undefined) request(module, record.phase === "defer");
		}
	}
	if (requested.size === 0) return {};
	const namespaces: Array<NamespaceDefinition> = [];
	// A namespace export adds the namespace it holds, which this loop then visits.
	for (const { module, deferred } of requested.values()) {
		const names = new Set<string>();
		const visited = new Set<string>();
		const collect = (id: string) => {
			if (visited.has(id)) return;
			visited.add(id);
			if (hostImportSlot(id, "default") >= 0)
				for (const host of HOST_IMPORTS)
					if (
						host.specifier === id &&
						host.imported !== "default" &&
						host.imported !== NODE_HOST_NAMESPACE
					)
						names.add(host.imported);
			for (const { name, interface: entry } of scope.exportsOf(id) ?? []) {
				if (entry.kind === "star") {
					const target = starTarget(scope, id, entry.specifier);
					if (target !== undefined) collect(target);
				} else if (id === module || name !== "default") names.add(name);
			}
		};
		collect(module);
		const exports: Array<NamespaceDefinition["exports"][number]> = [];
		for (const name of [...names].sort()) {
			const found = resolveExport(scope, module, name);
			if (found === undefined || found === "ambiguous") continue;
			const entry = found.interface;
			let binding: NamespaceBinding;
			if (entry.kind === "namespace") {
				request(found.module, entry.deferred === true);
				binding = {
					kind: "namespace",
					module: found.module,
					...(entry.deferred ? { deferred: true } : {}),
				};
			} else if (entry.kind === "function" || entry.kind === "host") {
				binding = entry;
			} else {
				const source = program.outlines.get(found.module)!;
				const body = source.families.find((family) => family.name === MODULE_BODY);
				const omitted =
					body !== undefined &&
					omitInitializer(source, body, program.cyclic.has(source.id), factOf);
				if (entry.kind === "state" && !omitted) {
					binding = { kind: "state", symbol: entry.symbol, slot: entry.slot };
				} else {
					const fact = factOf(bindingKey(found.module, found.name));
					if (fact?.kind !== "value")
						throw new Error(`${module}: namespace export ${name} has no value`);
					binding = { kind: "constant", value: fact.value };
				}
			}
			exports.push({ name, binding });
		}
		namespaces.push({ module, ...(deferred ? { deferred: true } : {}), exports });
	}
	return {
		namespaces: namespaces.sort((a, b) =>
			a.module !== b.module
				? a.module < b.module
					? -1
					: 1
				: Number(!!a.deferred) - Number(!!b.deferred),
		),
	};
}

/** Static constants can keep their folded representation when no cycle exposes their storage. */
export function omitInitializer(
	outline: ModuleOutline,
	family: FamilySummary,
	cyclic: boolean,
	factOf: (binding: string) => ConstantFact | undefined,
): boolean {
	return (
		family.optionalInitializer === true &&
		!cyclic &&
		outline.constants.every(
			(constant) => factOf(bindingKey(outline.id, constant.name))?.kind === "value",
		)
	);
}

export function moduleInitializers(
	order: Iterable<string>,
	entry: string,
	hasFamily: (id: string, family: string) => boolean,
): Array<string> {
	const instantiation: Array<string> = [];
	const evaluation: Array<string> = [];
	for (const id of order) {
		const role = id === entry ? "entry" : "dependency";
		if (hasFamily(id, MODULE_INSTANTIATE))
			instantiation.push(familySymbol(id, role, MODULE_INSTANTIATE));
		if (role === "dependency" && hasFamily(id, MODULE_BODY))
			evaluation.push(familySymbol(id, role, MODULE_BODY));
	}
	return [...instantiation, ...evaluation];
}

export function resolvedInputs(
	scope: ExportScope,
	outline: ModuleOutline,
	summary: FamilySummary,
	factOf: (binding: string) => ConstantFact | undefined,
	callDependencies?: Set<string>,
	keepCalls?: boolean,
): FamilyInputs {
	const local = localInputs(outline, summary, scope, callDependencies, keepCalls);
	const resolutionOf = (specifier: string, name: string) => {
		const id = scope.resolve(outline.id, specifier);
		const found = id === undefined ? undefined : resolveExport(scope, id, name);
		if (!found || found === "ambiguous")
			throw new Error(
				`${outline.id}#${summary.name}: unresolved import ${name} from ${specifier}`,
			);
		return found;
	};
	const calls: Array<CallInput> = [];
	const constants: Array<ConstantInput> = [];
	const moduleReads: Array<ModuleReadInput> = [];
	const namespaceReads: Array<NamespaceRead> = [];
	const hostReads: Array<NonNullable<FamilyInputs["hostReads"]>[number]> = [];
	for (const { specifier, name, namespace, deferred, dynamic } of summary.reads) {
		if (dynamic) continue;
		if (namespace && specifier !== null) {
			const module = scope.resolve(outline.id, specifier);
			if (module === undefined)
				throw new Error(`${outline.id}: unresolved namespace ${specifier}`);
			namespaceReads.push({
				specifier,
				name,
				namespace,
				module,
				...(deferred ? { deferred } : {}),
			});
			continue;
		}
		const found = specifier === null ? undefined : resolutionOf(specifier, name);
		const entry = found?.interface;
		if (specifier !== null && entry?.kind === "function")
			calls.push({ specifier, imported: name, symbol: entry.symbol });
		else if (specifier !== null && entry?.kind === "host")
			hostReads.push({ specifier, name, slot: entry.slot });
		else if (specifier !== null && entry?.kind === "namespace")
			namespaceReads.push({
				specifier,
				name,
				module: found!.module,
				...(entry.deferred ? { deferred: true } : {}),
			});
		else if (specifier !== null && entry?.kind === "state") {
			const fact =
				entry.definitions !== undefined && !scope.cyclic?.has(found!.module)
					? factOf(bindingKey(found!.module, found!.name))
					: undefined;
			if (fact?.kind === "value")
				constants.push({ specifier, name, value: fact.value, origin: fact.origin });
			else moduleReads.push({ specifier, name, symbol: entry.symbol, slot: entry.slot });
		} else {
			const fact = factOf(bindingKey(found?.module ?? outline.id, found?.name ?? name));
			if (fact?.kind !== "value")
				throw new Error(`${outline.id}#${summary.name} reads ${name} without a value`);
			constants.push({ specifier, name, value: fact.value, origin: fact.origin });
		}
	}

	return {
		...local,
		calls,
		constants,
		...(moduleReads.length === 0 ? {} : { moduleReads }),
		...(namespaceReads.length === 0 ? {} : { namespaceReads }),
		...(hostReads.length === 0 ? {} : { hostReads }),
	};
}
