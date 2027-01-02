import type { CommonJSExportPrediction } from "./analyzed-module.ts";
import type {
	FamilySummary,
	ImportRecord,
	ModuleConstant,
	ModuleOutline,
} from "./analyzed-module.ts";
import { builtinIdentity } from "./builtins.ts";
import { joinResults, NOTHING, Root, UNKNOWN_RESULT } from "./calls.ts";
import type { CallRequest, ConsumedResult, FamilyCalls, ResultFact } from "./calls.ts";
import { objectNamed, propertyNamed } from "./constant-objects.ts";
import { givesNumber, mayCopy } from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import { formatDiagnostic, NO_SOURCE_OBJECT } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { DirectEntry } from "./direct-entry.ts";
import { gives, givenBy, makesObject, satisfies } from "./entries.ts";
import type { TakenRecord } from "./entries.ts";
import {
	bindingKey,
	byName,
	changesKey,
	constantKey,
	exportedNames,
	ExportMemo,
	Question,
	resolveExport,
} from "./exports.ts";
import type { ExportResolution, ExportScope, ReadKey } from "./exports.ts";
import { foldBinary, foldUnary } from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import {
	COMMONJS_WRAPPER,
	ENTRY_LAUNCHER,
	familySymbol,
	isTypeScript,
	loadedFile,
	MODULE_BODY,
	MODULE_INSTANTIATE,
	startsThread,
	withoutDataType,
} from "./graph.ts";
import type { ImportResolver } from "./graph.ts";
import { BINARY_OPERATORS, numberText, Op, runtimeCell } from "./ir.ts";
import type { Signature } from "./ir.ts";
import type { KindEntry } from "./kind-entry.ts";
import { placementsIn } from "./layouts.ts";
import type { ExpectedLayout, Placement } from "./layouts.ts";
import { CALLING_DEPTH, GETTER_DEPTH } from "./limits.ts";
import { ignoresNamespaceReceiver, namespaceRequired } from "./module-graph.ts";
import type { GraphLinks, MemberResolver, SealedGraph } from "./module-graph.ts";
import {
	canonicalHostSpecifier,
	hostImportSlot,
	sourceBuiltinNames,
	sourceNodeModule,
} from "./node-host.ts";
import { commonJSExportEntries } from "./program-index.ts";
import { LOCAL_SCOPE, ProgramIndex, Resolver, viewOf } from "./program-index.ts";
import type { Callee, ModuleView } from "./program-index.ts";
import type { ProgramWork } from "./program-work.ts";
import type { SolvedInputs } from "./solver/answers.ts";
import { ANY, Type } from "./value-types.ts";
import { preparedViewKind } from "./views.ts";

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
	/** The modules that other code can reach before they have run. */
	readonly reachedEarly: ReadonlySet<string>;
	readonly index: ProgramIndex;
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

/** The module of a binding key; names are identifiers, so the last `#` separates them. */
export function bindingModule(binding: string): string {
	return binding.slice(0, binding.lastIndexOf("#"));
}

/**
 * What solving the constants of some modules needs from the whole program: where
 * each module evaluates, what it exports and which module each import loads.
 */
export interface ProgramScope extends Pick<ExportScope, "exportsOf" | "resolve"> {
	readonly evaluation: ReadonlyMap<string, number>;
}

/** A module constant as solved, kept so that a later build re-solves only what an edit reaches. */
export interface SolvedConstant {
	readonly fact: ConstantFact;
	/** Bindings of the module constants its initializer reads, in any module. */
	readonly dependencies: ReadonlyArray<string>;
}

/** The questions an answer rests on, by the module they are about. */
export type Reads = ReadonlyMap<string, ReadonlySet<ReadKey>>;

const constantNamed = byName(
	({ constants }: ModuleOutline) => constants,
	({ name }) => name,
);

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

export function readsOf(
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

/**
 * The value of an initializer, given that of each binding it reads, or else the first thing
 * that `read` gives in the place of a value.
 */
function evaluateConstant<Other extends { readonly kind: string }>(
	expression: ConstantExpression,
	read: (expression: ConstantExpression & { kind: "read" }) => ConstantValue | Other,
): ConstantValue | Other {
	const isOther = (value: ConstantValue | Other): value is Other =>
		typeof value === "object" && value !== null;
	switch (expression.kind) {
		case "literal":
			return decodeConstant(expression.value);
		case "read":
			return read(expression);
		case "unary": {
			const argument = evaluateConstant(expression.argument, read);
			if (isOther(argument)) return argument;
			const op = {
				"-": Op.Neg,
				"+": Op.ToNumber,
				"!": Op.Not,
				"~": Op.BitNot,
			}[expression.operator];
			return foldUnary(op, argument);
		}
		case "binary": {
			const left = evaluateConstant(expression.left, read);
			if (isOther(left)) return left;
			const right = evaluateConstant(expression.right, read);
			if (isOther(right)) return right;
			return foldBinary(BINARY_OPERATORS[expression.operator]!, left, right);
		}
		case "conditional": {
			const test = evaluateConstant(expression.test, read);
			if (isOther(test)) return test;
			return evaluateConstant(test ? expression.then : expression.otherwise, read);
		}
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
			for (const read of constantReads(scope, module, constant)) {
				if (definitions.has(read)) {
					inGraph.push(read);
					all.add(read);
				} else if (fixed(read) !== undefined) all.add(read);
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
			const read = ({
				specifier,
				name,
			}: ConstantExpression & { kind: "read" }): ConstantLattice | ConstantValue => {
				const resolved = target(module, specifier, name);
				const shown = specifier === null ? "" : ` from ${JSON.stringify(specifier)}`;
				if (resolved.kind === "missing" || resolved.kind === "ambiguous")
					return fail(`${JSON.stringify(specifier)} has no export \`${name}\``);
				if (resolved.kind !== "constant")
					return fail(`unsupported read of function \`${name}\`${shown} as a constant`);
				const definition = definitions.get(resolved.key);
				if (!definition && fixed(resolved.key) === undefined)
					return fail(`unsupported read of \`${name}\`${shown}: not a module constant`);
				const before =
					resolved.module === module.id
						? definition !== undefined && definition.constant.ordinal < constant.ordinal
						: (evaluation.get(resolved.module!) ?? Infinity) <
							(evaluation.get(module.id) ?? -1);
				if (!before)
					return fail(
						`\`${constant.name}\` reads \`${name}\`${shown} before it is initialized`,
					);
				const fact = factOf(resolved.key);
				return fact.kind === "value" ? decodeConstant(fact.value) : fact;
			};
			const expression = constant.expression;
			if (expression.kind === "read") {
				const resolved = target(module, expression.specifier, expression.name);
				const result = read(expression);
				if (isLattice(result)) return result;
				const fact = factOf(resolved.key);
				return {
					kind: "value",
					value: encodeConstant(result),
					origin: fact.kind === "value" ? fact.origin : node,
				};
			}
			const result = evaluateConstant(expression, read);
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
		if (record.phase === "source")
			diagnostics.push({
				file: module.id,
				line: record.line,
				column: record.column,
				earlyError: { phase: "resolution", name: "SyntaxError" },
				message: NO_SOURCE_OBJECT,
			});
		if (record.names.length === 0) continue;
		const requested = JSON.stringify(withoutDataType(record.specifier));
		const target = scope.resolve(module.id, record.specifier);
		for (const name of record.names) {
			const found = target === undefined ? undefined : resolveExport(scope, target, name);
			if (found === undefined || found === "ambiguous") {
				diagnostics.push({
					file: module.id,
					line: record.line,
					column: record.column,
					earlyError: { phase: "resolution", name: "SyntaxError" },
					message:
						found === "ambiguous"
							? `${requested} has conflicting star exports for \`${name}\``
							: `${requested} has no export \`${name}\`${isTypeScript(module.id) && isTypeScript(record.specifier) ? "; if it is a type, import it with `import type`" : ""}`,
				});
			}
		}
	}
	return diagnostics;
}

/**
 * Solves the facts of a whole program from its outlines. With a previous solution
 * only the constants whose definition or evaluation position changed are
 * recomputed, together with whatever reads them. `graph` is the sealed graph of the same
 * modules, and `memo` one for their exports, when the caller has them. `work` counts what
 * the solve does.
 */
export function solveProgram(
	entry: string,
	outlines: ReadonlyMap<string, ModuleOutline>,
	resolve: ImportResolver,
	previous?: ProgramFacts,
	importErrors: ReadonlyMap<string, string> = new Map(),
	graph?: SealedGraph,
	memo: ExportMemo = new ExportMemo(),
	work?: ProgramWork,
): ProgramFacts {
	const evaluation =
		graph?.evaluation ?? evaluationOrder(entry, outlines, resolve, true, true);
	let commonJS = false;
	let dynamic = false;
	let computedImports = false;
	for (const module of outlines.values()) {
		commonJS ||= module.commonJS === true;
		dynamic ||= module.imports.some((record) => record.dynamic);
		computedImports ||= module.computedImports === true;
	}
	const index = new ProgramIndex(
		{
			evaluation,
			exportsOf: (id) => outlines.get(id)?.exports,
			outlineOf: (id) => outlines.get(id),
			resolve,
			work,
		},
		memo,
	);
	const { scope } = index;
	const problem = constantProblem(scope, outlines.values(), () => undefined);
	const { graph: constantGraph, definitions } = problem;

	const dirty = new Set<string>();
	if (previous) {
		for (const node of constantGraph.nodes) {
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
		for (const node of constantGraph.nodes) {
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
		? refreshFacts(constantGraph, previous.constants, dirty, { reset: true })
		: solveFacts(constantGraph);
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
		reachedEarly:
			graph?.reachedEarly ?? reachedEarly({ outlines, evaluation, dynamic, resolve }),
		index,
		resolve,
		constants,
		dependencies: problem.dependencies,
		diagnostics,
		visits: problem.visits(),
	};
}

/**
 * The modules in an import cycle, and those that such a cycle imports unless they evaluate
 * before the first of its modules. A module that waits for another one or runs on demand
 * leaves open what is first.
 */
export function reachedEarly({
	outlines,
	evaluation,
	dynamic,
	resolve,
}: Pick<ProgramFacts, "evaluation" | "dynamic" | "resolve"> & {
	readonly outlines: ReadonlyMap<string, GraphLinks>;
}): ReadonlySet<string> {
	const early = new Set<string>();
	const nodes = [...evaluation.keys()];
	const edges = new Map(
		nodes.map((id) => [
			id,
			(outlines.get(id)?.imports ?? []).flatMap((record) => {
				if (record.resolveOnly || record.dynamicOnly || record.require !== undefined)
					return [];
				const target = resolve(id, record.specifier);
				return target === undefined ? [] : [target];
			}),
		]),
	);
	const groups = components({ nodes, dependencies: (id) => edges.get(id) ?? [] }, nodes);
	const cyclic = nodes.filter(
		(id) => groups.get(id)!.length > 1 || edges.get(id)!.includes(id),
	);
	if (cyclic.length === 0) return early;
	const inOrder = !dynamic && !hasAskingModule({ outlines, resolve });
	// In evaluation order, so the cycle that starts first decides for all that it imports.
	const seen = new Set<string>();
	for (const start of cyclic) {
		if (seen.has(start)) continue;
		const first = inOrder ? evaluation.get(start)! : -1;
		for (const member of groups.get(start)!) early.add(member);
		const reached = new Set([start]);
		for (const id of reached) {
			if (seen.has(id)) continue;
			seen.add(id);
			if (evaluation.get(id)! >= first) early.add(id);
			for (const imported of edges.get(id)!) reached.add(imported);
		}
	}
	return early;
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

interface PendingConstant {
	readonly binding: string;
	readonly module: number;
	readonly ordinal: number;
	readonly arrival: number;
}

function initializesFirst(left: PendingConstant, right: PendingConstant): boolean {
	if (left.module !== right.module) return left.module < right.module;
	if (left.ordinal !== right.ordinal) return left.ordinal < right.ordinal;
	// Unordered modules can share a position. Keep the order in which they were reached.
	return left.arrival < right.arrival;
}

class ConstantQueue {
	readonly #heap: Array<PendingConstant> = [];
	readonly #pending = new Set<string>();
	#arrival = 0;

	push(binding: string, module: number, ordinal: number): void {
		if (this.#pending.has(binding)) return;
		this.#pending.add(binding);
		const entry = { binding, module, ordinal, arrival: this.#arrival++ };
		const heap = this.#heap;
		let at = heap.length;
		while (at > 0) {
			const parent = (at - 1) >> 1;
			const earlier = heap[parent]!;
			if (initializesFirst(earlier, entry)) break;
			heap[at] = earlier;
			at = parent;
		}
		heap[at] = entry;
	}

	pop(): string | undefined {
		const heap = this.#heap;
		const first = heap[0];
		if (first === undefined) return undefined;
		const last = heap.pop()!;
		this.#pending.delete(first.binding);
		if (heap.length > 0) {
			let at = 0;
			for (let child = 1; child < heap.length; child = 2 * at + 1) {
				const right = heap[child + 1];
				if (right !== undefined && initializesFirst(right, heap[child]!)) child++;
				const earlier = heap[child]!;
				if (initializesFirst(last, earlier)) break;
				heap[at] = earlier;
				at = child;
			}
			heap[at] = last;
		}
		return first.binding;
	}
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
	const waiting = new ConstantQueue();
	const reach = (binding: string): boolean => {
		const id = bindingModule(binding);
		if (!opened.has(id)) {
			const outline = program.outlineOf(id);
			if (outline === undefined) return false;
			opened.add(id);
			problem.open(outline);
		}
		// An edited module may no longer define a constant that read the changed one.
		const definition = problem.definitions.get(binding);
		if (definition !== undefined)
			waiting.push(
				binding,
				program.evaluation.get(id) ?? -1,
				definition.constant.ordinal,
			);
		return true;
	};
	for (const binding of dirty) if (!reach(binding)) return undefined;
	const changed: Array<string> = [];
	const facts = new Map<string, ConstantLattice>();
	for (let binding = waiting.pop(); binding !== undefined; binding = waiting.pop()) {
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
	scope: Pick<ExportScope, "exportsOf" | "resolve" | "work">,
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
	const counts = scope.work?.counts;
	for (const read of family.reads) {
		if (counts !== undefined) {
			counts.checkedReads++;
			if (read.specifier === null) counts.checkedOwnReads++;
		}
		const resolved = readTarget(scope, module, read.specifier, read.name);
		if (
			resolved.kind === "constant" &&
			family.name !== MODULE_BODY &&
			// Only entry constants can initialize late, and no module imports the entry.
			read.specifier === null &&
			!(constantNamed(module, read.name)?.early ?? true)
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
	const constant = module && constantNamed(module, node.slice(node.lastIndexOf("#") + 1));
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
	outlines: ReadonlyMap<string, Pick<GraphLinks, "imports" | "topLevelAwait">>,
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

/** What a module knows about a request, final unless following it `leaves` the module. */
interface LocalAnswer {
	readonly leaves: boolean;
	readonly found: ResolvedTargets | undefined;
}

/**
 * By the view and not by the request alone, since an edited module shares the requests of
 * the declarations that it kept with its earlier outline.
 */
const localAnswers = new WeakMap<ModuleView, Map<CallRequest, LocalAnswer>>();

/** How many functions that pass on each other's results one request follows. */
const RESULT_STEPS = 16;

/** A receiver guess can justify a small inline read without duplicating method bodies. */
const MAX_RECEIVER_COPY = 8;

/** A function that a call can reach, and what the family gets when it does. */
export interface CallTarget {
	/** The callee's symbol. */
	readonly symbol: string;
	readonly version?: KindEntry;
	readonly syncGenerator?: true;
	readonly direct?: DirectEntry;
	/** A call most likely reads it from the object that it calls it on. */
	readonly own?: true;
	/** The part of the result the family uses, when it is known. */
	readonly result?: ResultFact;
	/** The private entry that gives all the family asks for. */
	readonly entry?: {
		readonly symbol: string;
		/** Per field it returns in place of the object, in order: its kinds as `Type` bits. */
		readonly fields: ReadonlyArray<readonly [name: string, kinds: number]>;
		/** The names of the object that some path of the caller makes from them, in order. */
		readonly whole?: ReadonlyArray<string>;
		/** One more result tells whether it returned the fields, or a value as the first. */
		readonly partial?: true;
		/** The call makes the object of the fields, as `SplitCall` in `copies.ts` describes. */
		readonly split?: true;
		/** The records that the call passes by their fields. */
		readonly takes?: ReadonlyArray<TakenRecord>;
		readonly signature?: Signature;
	};
	/** The callee's body, when it offers one that a call of the family can take. */
	readonly copy?: CopyableBody;
}

/** What the calls of a request reach. */
export interface ResolvedTargets {
	readonly builtin?: number;
	/**
	 * Every function that something points at, the most likely one first. A call that code has to
	 * guard can also reach another one.
	 */
	readonly targets: ReadonlyArray<CallTarget>;
	/** Whether code has to compare the function it loaded with a target. */
	readonly guarded: boolean;
	/** The value that it loads can be no other function, whose environment it still supplies. */
	readonly certain?: true;
	/**
	 * For a `new`: the callee can be called with a new object as its receiver, which is what
	 * the `new` then gives. A stack trace knows a class constructor by itself.
	 */
	readonly fills?: "class" | "function";
	/** They are the getters that a read may run. */
	readonly reads?: true;
	/** The functions of the family that a body in `targets` runs, by the name of each. */
	readonly made?: ReadonlyArray<readonly [family: string, target: CallTarget]>;
}

/** A family's request, resolved. The receiver and arguments stay each call's own operands. */
export interface ResolvedCall extends ResolvedTargets {
	/** Its place among the requests of the family. */
	readonly request: number;
}

/** Where calls are resolved. Without `solved` no constant has a value yet. */
type CallScope = ExportScope & Pick<InputScope, "solved">;

/**
 * Resolves the calls of a family. With `keepCalls` the product copies no body, so its
 * families don't ask for any.
 */
export function resolveCalls(
	scope: CallScope,
	outline: ModuleOutline,
	calls: FamilyCalls | undefined,
	keepCalls = false,
	/** Whether a builtin calls the family from its own loop, which repeats all of its calls. */
	isCallback = false,
): Array<ResolvedCall> {
	const resolved: Array<ResolvedCall> = [];
	if (calls?.requests === undefined) return resolved;
	const { work } = scope;
	const module = viewOf(outline, work);
	const { requests } = calls;
	let asking: Asking | undefined;
	for (const [index, request] of requests.entries()) {
		const local = localAnswer(module, request, requests, isCallback, work);
		if (local.leaves) {
			const resolver = asking?.resolver ?? new Resolver(scope);
			asking ??= { resolver, module, requests, keepCalls, isCallback, work, scope };
			const found = resolveRequest(asking, request);
			if (found !== undefined) resolved.push({ request: index, ...found });
			continue;
		}
		const found = keepCalls && local.found ? withoutBodies(local.found) : local.found;
		if (found !== undefined) resolved.push({ request: index, ...found });
	}
	return resolved;
}

/** What a product that copies no body does with an answer: it makes one call in place of one. */
function withoutBodies(offered: ResolvedTargets): ResolvedTargets | undefined {
	if (offered.builtin !== undefined) return offered;
	const { made: _made, ...found } = offered;
	const [{ copy: _, direct: _direct, version: _version, ...target }, ...others] =
		found.targets as [CallTarget];
	if (others.length > 0 || found.fills !== undefined) return undefined;
	return found.guarded || target.result !== undefined || target.entry !== undefined
		? { ...found, targets: [target] }
		: undefined;
}

/** Whether resolving a family's calls asks for another module. */
function leavesModule(
	outline: ModuleOutline,
	calls: FamilyCalls | undefined,
	isCallback: boolean,
	work: ProgramWork | undefined,
): boolean {
	if (calls?.requests === undefined) return false;
	const module = viewOf(outline, work);
	const { requests } = calls;
	return requests.some(
		(request) => localAnswer(module, request, requests, isCallback, work).leaves,
	);
}

/** Holds for every product, so a copy that some of them don't take is part of it. */
function localAnswer(
	module: ModuleView,
	request: CallRequest,
	requests: ReadonlyArray<CallRequest>,
	isCallback: boolean,
	work: ProgramWork | undefined,
): LocalAnswer {
	let answers = localAnswers.get(module);
	if (answers === undefined)
		localAnswers.set(module, (answers = new Map<CallRequest, LocalAnswer>()));
	let answer = answers.get(request);
	if (answer === undefined) {
		const resolver = new Resolver(LOCAL_SCOPE);
		const found = resolveRequest(
			{
				resolver,
				module,
				requests,
				keepCalls: false,
				isCallback,
				work,
				scope: LOCAL_SCOPE,
			},
			request,
		);
		answer = { leaves: resolver.leaves, found };
		answers.set(request, answer);
	}
	return answer;
}

/** Who asks what its calls reach, and where the answers come from. */
interface Asking {
	readonly resolver: Resolver;
	readonly module: ModuleView;
	/** Those of the family, whose results a call may pass. */
	readonly requests: ReadonlyArray<CallRequest>;
	readonly keepCalls: boolean;
	readonly isCallback: boolean;
	readonly work: ProgramWork | undefined;
	readonly scope: CallScope;
	/** How many bodies that make calls the request is in, when it is one of their calls. */
	readonly depth?: number;
}

function resolveRequest(
	asking: Asking,
	request: CallRequest,
): ResolvedTargets | undefined {
	const { resolver, module, keepCalls } = asking;
	const { callee, exact, certain, constructs } = request;
	if (constructs) return resolveConstruct(asking, request);
	if (request.reads) return resolveGetters(asking, request);
	if (certain && callee[0]?.startsWith(Root.builtin)) {
		const builtin = builtinIdentity(callee[0].slice(1));
		return builtin === undefined ? undefined : { targets: [], guarded: false, builtin };
	}
	if (exact || certain) {
		const callable = resolver.exactFunctionOf(module, callee[0]!);
		const target = callable && targetAt(asking, request, callable);
		if (target === undefined) return undefined;
		const { copy, direct, entry, result, version, syncGenerator } = target;
		if (
			exact &&
			(copy ?? direct ?? entry ?? result ?? version ?? syncGenerator) === undefined
		)
			return undefined;
		return {
			targets: [target],
			guarded: exact !== true,
			...(certain ? { certain } : {}),
			...madeFor(asking, request, [target]),
		};
	}
	const { scripts, builtin } = resolver.callTargets(module, callee);
	if (builtin !== undefined) {
		const index = builtinIdentity(builtin);
		if (index !== undefined) return { targets: [], guarded: true, builtin: index };
	}
	const found = scripts.length > 0 ? scripts : resolver.methodsOf(module, callee);
	if (keepCalls && found.length > 1) return undefined;
	const targets = found.flatMap((each) => targetAt(asking, request, each) ?? []);
	return targets.length === 0
		? undefined
		: { targets, guarded: true, ...madeFor(asking, request, targets) };
}

/** What a body that runs a function of the calling family asks of it. */
const RUN: CallRequest = { callee: [], varying: -1, repeated: true };

function madeFor(
	asking: Asking,
	{ makes = [] }: CallRequest,
	targets: ReadonlyArray<CallTarget>,
): Pick<ResolvedTargets, "made"> {
	const runs = targets.reduce((all, { copy }) => all | (copy?.runs ?? 0), 0);
	const { module } = asking;
	const made = makes.flatMap(([parameter, family]) => {
		if ((runs & (1 << parameter)) === 0) return [];
		const target = targetAt(asking, RUN, { module, family });
		return target === undefined ? [] : [[family, target] as const];
	});
	return made.length === 0 ? {} : { made };
}

/** The getters that a read may run and that offer a body. The read itself runs any other one. */
function resolveGetters(
	asking: Asking,
	request: CallRequest,
): ResolvedTargets | undefined {
	const { resolver, module, keepCalls } = asking;
	if (keepCalls || (asking.depth ?? 0) >= GETTER_DEPTH) return undefined;
	const known = resolver.functionsOf(module, request.callee);
	const found = known.length > 0 ? known : resolver.methodsOf(module, request.callee);
	const targets = found.flatMap((getter) => {
		const copy = offeredCopy(asking, request, getter);
		return copy === undefined ? [] : [{ symbol: symbolOf(getter), copy }];
	});
	return targets.length === 0 ? undefined : { targets, guarded: true, reads: true };
}

/** The function that a `new` can call with an object that machine code made. */
function resolveConstruct(
	asking: Asking,
	request: CallRequest,
): ResolvedTargets | undefined {
	const { resolver, module, keepCalls } = asking;
	const { callee, certain } = request;
	const target = certain
		? resolver.exactFunctionOf(module, callee[0]!)
		: resolver.functionOf(module, callee);
	if (target === undefined) return undefined;
	const { needsNew, fills } = resolver.ask(
		target.module,
		Question.family,
		target.family,
	)!;
	if (!fills || keepCalls) return undefined;
	const copy = offeredCopy(asking, request, target);
	return {
		targets: [{ symbol: symbolOf(target), ...(copy === undefined ? {} : { copy }) }],
		guarded: true,
		fills: needsNew ? "class" : "function",
		...(certain ? { certain } : {}),
	};
}

/** What a request gets from one function that its calls can reach, unless that needs a `new`. */
function targetAt(
	asking: Asking,
	request: CallRequest,
	target: Callee,
): CallTarget | undefined {
	const { resolver, module, requests, keepCalls, work } = asking;
	const family = resolver.ask(target.module, Question.family, target.family)!;
	if (family.needsNew) return undefined;
	const receives =
		family.direct?.receiver === true && !keepCalls
			? resolver.ask(target.module, Question.receives, target.family)
			: undefined;
	const direct = keepCalls
		? undefined
		: family.direct && {
				...family.direct,
				...(receives === undefined ? {} : { receives }),
			};
	const { consumes, kept } = request;
	// Without a store that says so: methods of a prototype read `this`.
	const isOwn =
		family.place === undefined ? direct?.receiver === false : family.place === "receiver";
	const copy = kept || keepCalls ? undefined : offeredCopy(asking, request, target);
	const entry = entryFor(resolver, target, request, (made) => {
		const maker = resolver.exactFunctionOf(module, requests[made]!.callee[0]!);
		const found = maker && resolver.ask(maker.module, Question.entry, maker.family);
		return found === undefined ? [] : givenBy(found);
	});
	const alternate =
		direct !== undefined && (request.repeated || request.numbers !== undefined)
			? resolver.ask(target.module, Question.entry, target.family)
			: undefined;
	const version = alternate?.kindVersion
		? { symbol: alternate.symbol, signature: alternate.signature! }
		: undefined;
	const result =
		consumes === undefined || !(consumes.kinds || consumes.fields || consumes.view)
			? undefined
			: consumes.kinds && givesNumber(entry)
				? { kinds: Type.number }
				: consumedPart(resultFacts(resolver, target, consumes, work), consumes);
	return {
		symbol: symbolOf(target),
		...(family.syncGenerator ? { syncGenerator: true } : {}),
		...(version === undefined ? {} : { version }),
		...(direct === undefined ? {} : { direct }),
		...(isOwn ? { own: true } : {}),
		...(result === undefined ? {} : { result }),
		...(entry === undefined ? {} : { entry }),
		...(copy === undefined ? {} : { copy }),
	};
}

/** Its name and the module's role make up the symbol. */
function symbolOf({ module, family }: Callee): string {
	return module.families.get(family)!.symbol;
}

/** The body a function offers a request, which asks for the body only when it can take it. */
function offeredCopy(
	asking: Asking,
	request: CallRequest,
	{ module, family }: Callee,
): CopyableBody | undefined {
	const { resolver, isCallback } = asking;
	const { varying = 0, repeated, makes = [] } = request;
	const terms = resolver.ask(module, Question.terms, family);
	if (request.receiverGuess && terms !== "always") return undefined;
	const runs = makes.length === 0 ? 0 : resolver.ask(module, Question.runs, family);
	const runner = makes.some(([parameter]) => (runs & (1 << parameter)) !== 0);
	const isShort =
		terms !== undefined && mayCopy(terms, varying, isCallback || repeated === true);
	if (!runner && !isShort && request !== RUN) {
		if ((asking.depth ?? 0) >= CALLING_DEPTH) return undefined;
		const calling = resolver.ask(module, Question.runner, family);
		return calling?.calling && (calling.short !== "repeated" || isCallback || repeated)
			? withInputs(asking, calling, module, family, isCallback || repeated)
			: undefined;
	}
	const body = resolver.ask(
		module,
		runner || !isShort ? Question.runner : Question.copy,
		family,
	);
	if (body === undefined || (request.receiverGuess && body.op.length > MAX_RECEIVER_COPY))
		return undefined;
	return withInputs(asking, body, module, family);
}

/** A body with what its function gets for the reads and calls in it, unless that isn't known. */
function withInputs(
	asking: Asking,
	body: CopyableBody,
	module: ModuleView,
	family: string,
	/** Whether the call that asks for it runs many times, which repeats all of its calls. */
	isRepeated = false,
): CopyableBody | undefined {
	const { resolver, scope } = asking;
	const { refs = [], members = [], asks = [] } = body;
	const placements = placementsIn(
		body,
		resolver.ask(module, Question.placements, family),
	);
	const placed = placements === undefined ? {} : { placements };
	if (refs.length === 0 && members.length === 0 && asks.length === 0)
		return placements === undefined ? body : { ...body, inputs: placed };
	const { outline } = module;
	const from = {
		...asking,
		module,
		requests: [],
		isCallback: isRepeated,
		depth: (asking.depth ?? 0) + 1,
	};
	const targets = asks.flatMap(({ calls: _calls, ...asked }, request) => {
		const found = resolveRequest(from, body.calling ? asked : { ...asked, kept: true });
		return found === undefined ? [] : [{ request, ...found }];
	});
	const calling = targets.length === 0 ? {} : { targets };
	// Only a caller in the same module is asked again when a constant object appears there.
	for (const { specifier, name, fields } of members)
		if (specifier === null)
			for (const field of fields)
				resolver.ask(module, Question.property, `${name}\n${field}`);
	if (
		refs.length === 0 &&
		members.every(({ name }) => objectNamed(outline, name) === undefined)
	)
		return { ...body, inputs: { ...placed, ...calling } };
	// Its constants can follow from those of any module.
	resolver.leaves = true;
	const { solved } = scope;
	if (solved === undefined) return undefined;
	const reading = {
		...scope,
		solved,
		read: (id: string, key: ReadKey) => scope.read?.(id, key),
	};
	// An incremental build can get here before the module reports what it doesn't link.
	if (!importsResolve(outline, refs, reading)) return undefined;
	const reader = { name: family, reads: refs, members };
	const imported = importedInputs(outline, reader, reading);
	const objects = objectInputs(outline, reader, reading);
	if (imported === undefined || imported.namespaceReads || imported.hostReads)
		return undefined;
	const { calls, constants, moduleReads } = imported;
	return {
		...body,
		inputs: {
			...calling,
			...placed,
			...(calls.length === 0 ? {} : { calls }),
			...(constants.length === 0 ? {} : { constants }),
			...(moduleReads === undefined ? {} : { moduleReads }),
			...(objects === undefined || objects.length === 0 ? {} : { objects }),
		},
	};
}

function importsResolve(
	outline: ModuleOutline,
	reads: FamilySummary["reads"],
	scope: ExportScope,
): boolean {
	return reads.every(({ specifier, name, namespace, optional }) => {
		if (specifier === null || optional) return true;
		const target = scope.resolve(outline.id, specifier);
		if (target === undefined || namespace) return target !== undefined;
		const found = resolveExport(scope, target, name);
		return found !== undefined && found !== "ambiguous";
	});
}

/** The private entry of a function when it takes what a request passes and gives what it asks. */
function entryFor(
	resolver: Resolver,
	{ module, family }: Callee,
	request: CallRequest,
	fieldsGiven: (request: number) => ReadonlyArray<string>,
): CallTarget["entry"] {
	const { numbers, consumes, records } = request;
	// An entry takes Numbers, gives one, or does without a record of its callers.
	if (
		numbers === undefined &&
		records === undefined &&
		!consumes?.kinds &&
		consumes?.demand === undefined
	)
		return undefined;
	const found = resolver.ask(module, Question.entry, family);
	if (found === undefined || found.kindVersion) return undefined;
	if (!satisfies(request, found, fieldsGiven)) return undefined;
	const { symbol, fields, signature, takes } = found;
	const shared = {
		symbol,
		...(signature === undefined ? {} : { signature }),
		...(takes === undefined ? {} : { takes }),
	};
	if (fields.length === 0) {
		const isSplit = takes !== undefined && (found.split || request.exact !== true);
		return { ...shared, ...(isSplit ? { split: true } : {}), fields: [] };
	}
	if (consumes?.demand === undefined) return undefined;
	const split = found.split === true || makesObject(request);
	const given = givenBy(found);
	if (!consumes.demand.every((name) => given.includes(name)))
		if (!split || !gives(found, consumes)) return undefined;
	const isWhole = split || consumes.whole === true;
	if (isWhole && found.whole === undefined) return undefined;
	if (split && consumes.hands !== undefined) return undefined;
	return {
		...shared,
		...(isWhole ? { whole: found.whole! } : {}),
		...(found.partial ? { partial: true } : {}),
		...(split ? { split } : {}),
		fields: fields.map((name, at) => [name, found.kinds![at]!] as const),
	};
}

function consumedPart(
	fact: ResultFact,
	{
		kinds: asksKinds,
		view: asksView,
		fields: converted = [],
		others = [],
	}: ConsumedResult,
): ResultFact | undefined {
	const kinds = asksKinds ? fact.kinds : ANY;
	const view = asksView ? fact.view : undefined;
	const defined = fact.fields ?? {};
	const defines = (name: string) => Object.hasOwn(defined, name);
	const known = [...converted, ...others].every(defines)
		? converted.filter((name) => defined[name] !== ANY)
		: [];
	if (kinds === ANY && known.length === 0 && view === undefined) return undefined;
	return {
		kinds,
		...(view === undefined ? {} : { view }),
		...(known.length === 0
			? {}
			: { fields: Object.fromEntries(known.map((name) => [name, defined[name]!])) }),
	};
}

/**
 * What a request can use of what a family returns: the least fixed point over the calls
 * whose results it returns, so that a recursion adds nothing of its own. Nothing is
 * known of a result that comes from further away than `RESULT_STEPS` functions.
 */
function resultFacts(
	resolver: Resolver,
	{ module, family }: Callee,
	consumes: ConsumedResult,
	work: ProgramWork | undefined,
): ResultFact {
	work?.resultFollowed(module.outline.id, family, consumes);
	interface Node {
		readonly own: ResultFact;
		readonly calls: ReadonlyArray<string>;
		/** Only the first `unread` edges carry field facts. */
		readonly unread: number;
	}
	const { fields: converted = [], others = [] } = consumes;
	/** Of an object, the fields the request reads. One of `others` only has to be there. */
	const fieldsOf = (
		at: ModuleView,
		name: string,
		kinds: typeof Question.field | typeof Question.made,
		has: typeof Question.hasField | typeof Question.hasMade,
	): Record<string, number> => {
		const known: Record<string, number> = {};
		for (const field of others)
			if (resolver.ask(at, has, `${name}\n${field}`)) known[field] = ANY;
		for (const field of converted) {
			const kind = resolver.ask(at, kinds, `${name}\n${field}`);
			if (kind !== undefined) known[field] = kind;
		}
		return known;
	};
	const nodes = new Map<string, Node>();
	const keyed = (at: ModuleView, name: string) => `${at.outline.id}#${name}`;
	const pending = [{ module, family }];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { module: at, family: name } = next;
		const key = keyed(at, name);
		if (nodes.has(key)) continue;
		if (nodes.size === RESULT_STEPS) return UNKNOWN_RESULT;
		const origins = resolver.ask(at, Question.origins, name);
		const view = consumes.view ? resolver.ask(at, Question.view, name) : undefined;
		let own: ResultFact = origins.nothing
			? NOTHING
			: {
					kinds: consumes.kinds ? resolver.ask(at, Question.kinds, name) : ANY,
					fields: fieldsOf(at, name, Question.field, Question.hasField),
					...(view === undefined ? {} : { view }),
				};
		const calls: Array<string> = [];
		for (const origin of origins.constructs ?? []) {
			const target = resolver.exactFunctionOf(at, origin);
			own = joinResults(own, {
				kinds: Type.object,
				fields:
					target === undefined
						? {}
						: fieldsOf(target.module, target.family, Question.made, Question.hasMade),
			});
		}
		for (const origin of origins.calls ?? []) {
			const target = resolver.exactFunctionOf(at, origin);
			if (target === undefined) {
				own = UNKNOWN_RESULT;
				continue;
			}
			calls.push(keyed(target.module, target.family));
			pending.push(target);
		}
		const unread = calls.length;
		if (origins.reads !== undefined)
			for (const origin of origins.reads) {
				const target = resolver.exactFunctionOf(at, origin);
				if (target === undefined) {
					own = UNKNOWN_RESULT;
					continue;
				}
				calls.push(keyed(target.module, target.family));
				pending.push(target);
			}
		nodes.set(key, { own, calls, unread });
	}
	const only = nodes.size === 1 ? nodes.get(keyed(module, family))! : undefined;
	if (only?.calls.length === 0) return only.own.kinds === 0 ? UNKNOWN_RESULT : only.own;
	const solution = solveFacts<ResultFact>({
		nodes: [...nodes.keys()],
		dependencies: (node) => nodes.get(node)!.calls,
		transfer: (node, value) => {
			const { own, calls, unread } = nodes.get(node)!;
			return calls.reduce((fact, call, index) => {
				const result = value(call);
				return joinResults(fact, index < unread ? result : { kinds: result.kinds });
			}, own);
		},
		bottom: NOTHING,
		join: joinResults,
		equal: (left, right) => JSON.stringify(left) === JSON.stringify(right),
	});
	const { kinds, fields, view } = solution.values.get(keyed(module, family))!;
	// Nothing returned means the call never does, which says nothing about a value.
	return kinds === 0
		? UNKNOWN_RESULT
		: {
				kinds,
				...(fields === undefined ? {} : { fields }),
				...(view === undefined ? {} : { view }),
			};
}

/** A call into another module: the import binding and the symbol it links under. */
export interface CallInput {
	readonly specifier: string;
	readonly imported: string;
	readonly symbol: string;
	readonly ignoresReceiver?: true;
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

/** The constants a family reads as properties of the object that a binding holds. */
export interface ObjectInput {
	/** Null for a cell of the same module. */
	readonly specifier: string | null;
	readonly name: string;
	/** Whether the object exists whenever the family runs, so that a read can't fail. */
	readonly made: boolean;
	/** Whether a read has to check that the object is as its literal made it. */
	readonly guarded?: true;
	readonly fields: ReadonlyArray<readonly [name: string, value: EncodedConstant]>;
}

interface NamespaceRead {
	readonly specifier: string;
	readonly name: string;
	readonly namespace?: true;
	readonly receiver?: true;
	readonly ignored?: true;
	readonly module: string;
	readonly members?: ReadonlyArray<NamespaceMemberInput>;
	/** The module's deferred namespace, which an `import defer` binds. */
	readonly deferred?: true;
}

type NamespaceBinding =
	| { readonly kind: "host"; readonly slot: number }
	| { readonly kind: "constant"; readonly value: EncodedConstant }
	| { readonly kind: "function"; readonly symbol: string }
	| { readonly kind: "state"; readonly symbol: string; readonly slot: number }
	| { readonly kind: "namespace"; readonly module: string; readonly deferred?: true };

export type NamespaceMemberInput = {
	readonly name: string;
	readonly binding:
		| Exclude<NamespaceBinding, { kind: "namespace" | "function" }>
		| {
				readonly kind: "function";
				readonly symbol: string;
				readonly ignoresReceiver?: true;
		  }
		| {
				readonly kind: "namespace";
				readonly module: string;
				readonly deferred?: true;
				readonly members?: ReadonlyArray<NamespaceMemberInput>;
		  };
};

export interface NamespaceDefinition {
	readonly module: string;
	/** The deferred namespace: the same exports, read after evaluating the module. */
	readonly deferred?: true;
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly binding: NamespaceBinding;
	}>;
}

/** What `import.meta.resolve` knows, with every file as a URL relative to the module. */
export interface ImportMetaResolution {
	readonly table: ReadonlyArray<readonly [string, string | undefined]>;
	/** The package.json that governs the module. */
	readonly scope?: string;
	readonly patterns: ReadonlyArray<readonly [string, string | undefined]>;
}

interface DynamicImport {
	readonly specifier: string;
	readonly module?: string;
	readonly error?: string;
	/** The module that asks the running program for one the build did not find. */
	readonly importer?: string;
	readonly initializers: ReadonlyArray<string>;
}

/**
 * Every input that shapes a family's bytes besides its own body, module identity
 * and target. Emission reads nothing else, so a record key over these is complete.
 */
export interface FamilyInputs {
	readonly calls: ReadonlyArray<CallInput>;
	/** Its calls whose callee or result is known, in the order of its requests. */
	readonly targets?: ReadonlyArray<ResolvedCall>;
	/** A builtin candidate by call request, resolved with the same dependencies as script targets. */
	readonly builtinCalls?: ReadonlyArray<
		readonly [request: number, builtin: number, guarded: boolean]
	>;
	/** The symbol of its entry that a builtin calls with Numbers, which its row names. */
	readonly numbers?: string;
	/** The symbol of its entry that an iterator step calls for `done` and `value`, which its row names. */
	readonly iteratorNext?: string;
	/** The `TypedArrayKind` its module expects in places it takes elements from, by `placeOf`. */
	readonly views?: ReadonlyArray<readonly [place: string, kind: number]>;
	readonly preparedViewCallbacks?: ReadonlyArray<readonly [string, CopyableBody]>;
	/** The revisions of local bodies the module initializer may execute as part of its graph. */
	readonly initializerCallbackRevisions?: ReadonlyArray<
		readonly [name: string, revision: string]
	>;
	/** Where the objects that it gets most likely have their fields. */
	readonly layouts?: ReadonlyArray<ExpectedLayout>;
	readonly inheritedReads?: ReadonlyArray<string>;
	/** Script targets reached by guessing the receiver from its callers. */
	readonly receiverMethods?: ReadonlyArray<string>;
	/**
	 * What the solver of the whole program says about its operations and those of the bodies it
	 * can copy. Left out by a build that solves nothing, which reads as unknown.
	 */
	readonly solved?: SolvedInputs;
	/** The slots that the objects which it makes keep for names. */
	readonly placements?: ReadonlyArray<Placement>;
	readonly constants: ReadonlyArray<ConstantInput>;
	readonly objects?: ReadonlyArray<ObjectInput>;
	readonly moduleReads?: ReadonlyArray<ModuleReadInput>;
	readonly hostReads?: ReadonlyArray<{
		readonly specifier: string;
		readonly name: string;
		readonly slot: number;
	}>;
	readonly namespaceReads?: ReadonlyArray<NamespaceRead>;
	readonly namespaces?: ReadonlyArray<NamespaceDefinition>;
	readonly dynamicImports?: ReadonlyArray<DynamicImport>;
	readonly trackedEvaluation?: ReadonlyArray<string>;
	readonly workerAliases?: ReadonlyArray<string>;
	readonly importMeta?: ImportMetaResolution;
	readonly commonJSVerification?: {
		readonly wrapper: string;
		readonly body: string;
		readonly guard: number;
		readonly entries: ReadonlyArray<
			readonly [name: string, prediction: CommonJSExportPrediction]
		>;
	};
	readonly requiredMembers?: ReadonlyArray<{
		readonly site: number;
		readonly name: string;
		readonly body: string;
		readonly guard: number;
		readonly prediction: CommonJSExportPrediction;
		readonly outer?: { readonly site: number; readonly name: string };
	}>;
	readonly requires?: ReadonlyArray<
		{ readonly specifier: string; readonly base?: string } & (
			| { readonly kind: "commonjs"; readonly symbol: string }
			| { readonly kind: "esm"; readonly module: string }
			| { readonly kind: "resolve"; readonly module: string }
			| { readonly kind: "host"; readonly slot: number }
			/** For a request that is an alias, as the runtime finds a built-in by its own name. */
			| { readonly kind: "builtin"; readonly name: string }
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
	readonly programPackages?: ProgramPackages;
}

/**
 * The packages a program's modules come from, three fields each: the id of the package.json,
 * a `ProgramPackage` as JSON, and the id under which the entry finds it when that goes
 * through a link. The last three are the id of the entry, its `sourceFingerprint` and
 * undefined. The program's module loader recognises files on the disk with them.
 */
export type ProgramPackages = ReadonlyArray<string | undefined>;

/** What a program tells about the families of its modules, as far as a build knows it. */
export interface InputScope extends Pick<
	ExportScope,
	"exportsOf" | "resolve" | "memo" | "work"
> {
	/** Undefined while only the interfaces of the modules a family imports are known. */
	readonly solved?: SolvedProgram;
	/** What `import.meta` of a module finds. */
	readonly importMeta?: (outline: ModuleOutline) => ImportMetaResolution;
}

export interface SolvedProgram {
	/** The modules that other code can reach before they have run. */
	readonly reachedEarly: ReadonlySet<string>;
	readonly outlineOf: (moduleId: string) => ModuleOutline | undefined;
	/** The part of an outline that every build has, whatever it analyzed. */
	readonly moduleOf: (
		moduleId: string,
	) => Pick<ModuleOutline, "id" | "role" | "commonJS"> | undefined;
	/** The fact of a module constant, undefined for any other binding. */
	readonly factOf: (binding: string) => ConstantFact | undefined;
	/** Whether a module other than its own may change a constant object. */
	readonly isChanged: (moduleId: string, name: string) => boolean;
	/** The modules that store a function under a member name. */
	readonly storing: (name: string) => ReadonlyArray<string>;
	/** Whether a module has code for a family, which an omitted initializer doesn't. */
	readonly hasFamily: (moduleId: string, name: string) => boolean;
	/** The other names under which threads start a module. */
	readonly aliasesOf?: (moduleId: string) => ReadonlyArray<string>;
	readonly importConditions?: ReadonlyArray<string>;
	/** Set for a program that loads modules from the disk while it runs. */
	readonly programPackages?: () => ProgramPackages;
	/**
	 * What a launcher starts. An edit on the graph of an earlier build has just the
	 * evaluation order, which is all it takes unless modules evaluate through records.
	 */
	readonly startup:
		| { readonly program: ProgramFacts }
		| { readonly program?: never; readonly order: () => Iterable<string> };
}

/** The scope of a program that was solved as a whole. */
export function programScope(program: ProgramFacts, work?: ProgramWork): InputScope {
	const { index, reachedEarly } = program;
	const { exportsOf, memo, outlineOf, resolve } = index.scope;
	const factOf = (binding: string) => {
		const fact = program.constants.values.get(binding);
		return fact?.kind === "unknown" ? undefined : fact;
	};
	return {
		exportsOf,
		resolve,
		memo,
		work,
		solved: {
			reachedEarly,
			outlineOf,
			moduleOf: outlineOf,
			factOf,
			isChanged: (id, name) =>
				// Such an import gives the namespace of any module.
				program.computedImports || index.isChanged(id, name),
			storing: (name) => index.storing(name),
			hasFamily: (id, name) => {
				const module = index.view(id, work);
				const family = module?.families.get(name);
				return (
					family !== undefined &&
					!omitInitializer(module!.outline, family, reachedEarly.has(id), factOf)
				);
			},
			startup: { program },
		},
	};
}

/** The inputs of a family, and what they follow from in other modules. */
export interface Answer {
	readonly inputs: FamilyInputs;
	readonly reads: Reads;
}

/**
 * A family's complete inputs, or undefined when they take something `scope` doesn't know
 * yet: nothing outside the module without one. The job that compiles a module and the
 * coordinator that keys its families both get them here.
 *
 * `reads` holds each question about another module before its answer is looked up, so that
 * an edit that makes one appear is found as well. What a launcher starts isn't among them.
 * It takes in the whole program, whose graph a build compares by itself.
 *
 * The program must be free of diagnostics: a failed fact has no value to hand to emission.
 */
export function familyInputs(
	outline: ModuleOutline,
	summary: FamilySummary,
	keepCalls: boolean,
	scope?: InputScope,
): Answer | undefined {
	const solved = scope?.solved;
	const work = scope?.work;
	const reads = new Map<string, Set<ReadKey>>();
	const read = (moduleId: string, key: ReadKey) => {
		// An edit of the module itself asks everything again, but others can change its facts.
		if (
			moduleId === outline.id &&
			!key.startsWith(Question.constant) &&
			!key.startsWith(Question.changes)
		)
			return;
		const keys = reads.get(moduleId);
		if (keys === undefined) reads.set(moduleId, new Set([key]));
		else keys.add(key);
	};

	const isLauncher = summary.name === ENTRY_LAUNCHER;
	const module = viewOf(outline, work);
	const second = module.entries.get(summary.name);
	const isCallback = (summary.entry ?? second?.entry)?.callback === true;
	// An entry has the body of its function, which describes it for both.
	const described = module.families.get(summary.entry?.family ?? summary.name)!;
	if (
		solved === undefined &&
		// Whether an initializer has code, and the names a thread starts a module by.
		(summary.optionalInitializer ||
			startsThread(outline.role) ||
			summary.requires ||
			summary.createdRequires ||
			summary.requiredMembers !== undefined ||
			// It starts whatever the program loads, which is just the entry without imports.
			summary.initializesImports ||
			(isLauncher && (outline.computedImports || outline.imports.length > 0)) ||
			leavesModule(outline, summary.calls, isCallback, work) ||
			module.asksViews(described))
	)
		return undefined;
	if (summary.importMeta && scope === undefined) return undefined;
	const imported = importedInputs(outline, summary, scope && { ...scope, read });
	if (imported === undefined) return undefined;

	const objects = objectInputs(outline, summary, scope && { ...scope, read });
	if (objects === undefined) return undefined;

	const callScope =
		scope === undefined || solved === undefined
			? work === undefined
				? LOCAL_SCOPE
				: { ...LOCAL_SCOPE, work }
			: { ...scope, outlineOf: solved.outlineOf, storing: solved.storing, read };
	const calls = resolveCalls(callScope, outline, summary.calls, keepCalls, isCallback);
	const receiverMethods = calls.flatMap(({ request, targets }) =>
		summary.calls?.requests?.[request]?.receiverGuess
			? targets.map(({ symbol }) => symbol)
			: [],
	);
	const views = module.viewsOf(
		described,
		solved === undefined ? undefined : new Resolver(callScope),
	);
	const layouts = module.layoutsOf(described);
	const inheritedReads = described.calls?.inheritedReads;
	const placements = module.placementsOf(described.name);
	const aliases =
		summary.name === MODULE_BODY ? (solved?.aliasesOf?.(outline.id) ?? []) : [];
	const viewCallbacks =
		(summary.name === MODULE_BODY || summary.name === COMMONJS_WRAPPER) &&
		summary.globals.some(({ name }) => preparedViewKind(name) >= 0)
			? preparedViewCallbacks(summary, module)
			: undefined;
	const initializerCallbackRevisions = summary.initializerCallbacks?.flatMap((name) => {
		const callback = module.families.get(name);
		return callback === undefined || callback.operations > 128
			? []
			: [[name, callback.body] as const];
	});
	const builtinCalls = calls.flatMap(({ request, builtin, guarded }) =>
		builtin === undefined ? [] : [[request, builtin, guarded] as const],
	);
	const scriptCalls =
		builtinCalls.length === 0
			? calls
			: calls.filter(({ builtin }) => builtin === undefined);
	const inputs: FamilyInputs = {
		...imported,
		...commonJSBindingInputs(outline, summary, solved, scope, read),
		...(objects.length === 0 ? {} : { objects }),
		...(scriptCalls.length === 0 ? {} : { targets: scriptCalls }),
		...(builtinCalls.length === 0 ? {} : { builtinCalls }),
		...(!keepCalls && second?.entry!.callback ? { numbers: second.symbol } : {}),
		...(second?.entry!.iteratorNext ? { iteratorNext: second.symbol } : {}),
		...(views.length === 0 ? {} : { views }),
		...(viewCallbacks === undefined ? {} : { preparedViewCallbacks: viewCallbacks }),
		...(!initializerCallbackRevisions?.length ? {} : { initializerCallbackRevisions }),
		...(layouts.length === 0 ? {} : { layouts }),
		...(inheritedReads === undefined ? {} : { inheritedReads }),
		...(receiverMethods.length === 0 ? {} : { receiverMethods }),
		...(placements === undefined ? {} : { placements }),
		...(summary.importMeta && scope?.importMeta
			? { importMeta: scope.importMeta(outline) }
			: {}),
		...(solved !== undefined && (summary.requires || summary.createdRequires)
			? commonJSInputs(outline, scope!.resolve, solved.moduleOf)
			: {}),
		...(aliases.length === 0 ? {} : { workerAliases: aliases }),
		...(solved === undefined ? {} : launcherInputs(outline, summary, solved, work)),
	};
	return { inputs, reads };
}

function preparedViewCallbacks(
	summary: FamilySummary,
	module: ModuleView,
): ReadonlyArray<readonly [string, CopyableBody]> {
	const callbacks: Array<readonly [string, CopyableBody]> = [];
	for (const name of summary.closures) {
		const body = module.families.get(name)?.calls?.copy;
		if (
			body !== undefined &&
			body.leaves === undefined &&
			body.captures === undefined &&
			body.arguments === undefined &&
			body.op.length <= 128
		)
			callbacks.push([name, body]);
	}
	return callbacks;
}

/** For the family that prepares the program's modules before the entry runs. */
function launcherInputs(
	outline: ModuleOutline,
	summary: FamilySummary,
	{ factOf, hasFamily, importConditions, programPackages, startup }: SolvedProgram,
	work: ProgramWork | undefined,
): Partial<FamilyInputs> {
	const { program } = startup;
	if (program === undefined)
		return summary.initializesImports
			? { initializers: moduleInitializers(startup.order(), outline.id, hasFamily) }
			: {};
	if (!initializesImports(program, summary)) return {};
	return {
		...namespaceInputs(program, factOf, work),
		...(program.computedImports && importConditions ? { importConditions } : {}),
		...(program.computedImports && programPackages
			? { programPackages: programPackages() }
			: {}),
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

/**
 * Whether a family is the launcher that prepares the program's modules before the
 * entry runs: for the entry's own imports, and for an ES module some `require`
 * loads, whose record and namespace a `createRequire` in an entry without other
 * imports needs too.
 */
function initializesImports(program: ProgramFacts, summary: FamilySummary): boolean {
	return (
		summary.initializesImports === true ||
		(summary.name === ENTRY_LAUNCHER &&
			(program.computedImports || requiresModules(program)))
	);
}

/** Whether some `require` of the program loads an ES module. */
function requiresModules(program: ProgramFacts): boolean {
	const scope = launchScope(program);
	for (const outline of program.outlines.values())
		for (const record of outline.imports)
			if (requiredESModule(scope, outline.id, record) !== undefined) return true;
	return false;
}

type Request = Omit<ImportRecord, "line" | "column">;

/** A module as far as the launcher goes by it: its outline, or what a build kept of that. */
export interface LaunchedModule<R extends Request = Request> extends Pick<
	ModuleOutline,
	"id" | "role" | "topLevelAwait" | "computedImports" | "sourceBuiltin"
> {
	readonly imports: ReadonlyArray<R>;
}

/** Where the requests of a program's modules lead. */
export interface LaunchScope<R extends Request = Request> {
	readonly target: (importer: string, record: R) => string | undefined;
	readonly moduleOf: (moduleId: string) => Pick<ModuleOutline, "commonJS"> | undefined;
}

/** The ES module a `require` loads, or undefined for any other request. */
function requiredESModule<R extends Request>(
	scope: LaunchScope<R>,
	importer: string,
	record: R,
): string | undefined {
	if (record.require === undefined) return undefined;
	const id = scope.target(importer, record);
	const module = id === undefined ? undefined : scope.moduleOf(id);
	return module !== undefined && !module.commonJS ? id : undefined;
}

/**
 * Whether a module makes its program evaluate through module records: top-level await
 * suspends importers, a worker starts from its entry's record, code compiled at run time
 * can import any module, an `import defer` evaluates its module whenever it is first read,
 * and `require` evaluates an ES module synchronously the first time it loads it, as Node's
 * EvaluateModuleSync does. A built-in with a JavaScript body is such a module too, found by
 * its name.
 */
export function needsModuleRecords<R extends Request>(
	scope: LaunchScope<R>,
	module: LaunchedModule<R>,
): boolean {
	const commonJS = scope.moduleOf(module.id)?.commonJS;
	return (
		module.topLevelAwait === true ||
		module.computedImports === true ||
		startsThread(module.role) ||
		module.imports.some(
			(record) =>
				record.phase === "defer" ||
				((record.dynamic || commonJS) &&
					!record.resolveOnly &&
					sourceNodeModule(record.specifier) !== undefined) ||
				requiredESModule(scope, module.id, record) !== undefined,
		)
	);
}

/**
 * The namespace objects that a module makes the launcher fill: its own when a thread, code
 * compiled at run time or a built-in's loader can ask for it by name, and those of the
 * modules it requests one of.
 */
export function namespaceRequests<R extends Request>(
	scope: LaunchScope<R>,
	module: LaunchedModule<R>,
	resolveMember?: MemberResolver,
): Array<{ readonly module: string; readonly deferred: boolean }> {
	const requests: Array<{ module: string; deferred: boolean }> = [];
	if (
		module.computedImports ||
		startsThread(module.role) ||
		module.sourceBuiltin !== undefined
	)
		requests.push({ module: module.id, deferred: false });
	for (const record of module.imports) {
		const required = requiredESModule(scope, module.id, record);
		if (required !== undefined) requests.push({ module: required, deferred: false });
		if (!record.namespace && record.methods === undefined) continue;
		const target = scope.target(module.id, record);
		if (
			target !== undefined &&
			(resolveMember === undefined || namespaceRequired(record, target, resolveMember))
		)
			requests.push({ module: target, deferred: record.phase === "defer" });
	}
	return requests;
}

function launchScope({
	outlines,
	resolve,
}: Pick<ProgramFacts, "outlines" | "resolve">): LaunchScope {
	return {
		target: (importer, { specifier }) => resolve(importer, specifier),
		moduleOf: (id) => outlines.get(id),
	};
}

/**
 * Whether the program evaluates through module records. Besides what a single module asks
 * for, a cycle that a dynamic import can load again needs them: when one of its modules
 * throws, the others fail with the same error, also those that never ran.
 */
export function usesModuleRecords(program: ProgramFacts): boolean {
	return (program.dynamic && program.reachedEarly.size > 0) || hasAskingModule(program);
}

function hasAskingModule({
	outlines,
	resolve,
}: Pick<ProgramFacts, "resolve"> & {
	readonly outlines: ReadonlyMap<string, GraphLinks>;
}): boolean {
	const scope: LaunchScope = {
		target: (importer, { specifier }) => resolve(importer, specifier),
		moduleOf: (id) => outlines.get(id),
	};
	return [...outlines].some(
		([id, { role, imports, topLevelAwait, computedImports }]) =>
			role === undefined ||
			needsModuleRecords(scope, { id, role, imports, topLevelAwait, computedImports }),
	);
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
	const scope = launchScope(program);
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
			(role !== undefined && startsThread(role)) ||
			program.outlines.get(id)?.sourceBuiltin !== undefined
		)
			loaded.add(id);
		const requests: Array<{ target: string; defer: boolean }> = [];
		for (const record of program.outlines.get(id)?.imports ?? []) {
			if (record.resolveOnly) continue;
			const target = program.resolve(id, record.specifier);
			if (target === undefined || !program.evaluation.has(target)) continue;
			const defer = record.phase === "defer";
			if (record.dynamic || requiredESModule(scope, id, record) !== undefined)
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

function evaluationInputs(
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

function commonJSBindingInputs(
	outline: ModuleOutline,
	summary: FamilySummary,
	solved: SolvedProgram | undefined,
	scope: InputScope | undefined,
	read: (id: string, key: ReadKey) => void,
): Pick<FamilyInputs, "commonJSVerification" | "requiredMembers"> {
	if (
		summary.requiredMembers === undefined &&
		(summary.name !== COMMONJS_WRAPPER || outline.commonJSGuard === undefined)
	)
		return {};

	let verification: FamilyInputs["commonJSVerification"];
	if (summary.name === COMMONJS_WRAPPER && outline.commonJSGuard !== undefined) {
		const entries = commonJSExportEntries(viewOf(outline, scope?.work));
		if (entries.size > 0)
			verification = {
				wrapper: summary.symbol,
				body: familySymbol(outline.id, outline.role, MODULE_BODY),
				guard: outline.commonJSGuard,
				entries: [...entries].map(([name, { prediction }]) => [name, prediction]),
			};
	}
	const members: Array<NonNullable<FamilyInputs["requiredMembers"]>[number]> = [];
	for (const { request, site, name, outer } of summary.requiredMembers ?? []) {
		const record = outline.imports.find(
			(entry) =>
				(entry.written ?? entry.require) === request &&
				!entry.resolveOnly &&
				entry.createdRequireBase === undefined,
		);
		const id =
			record === undefined ? undefined : scope?.resolve(outline.id, record.specifier);
		if (id === undefined) continue;
		const asked = outer?.name ?? name;
		read(id, Question.commonJSExport + asked);
		const target = solved?.outlineOf(id);
		if (target?.commonJSGuard === undefined) continue;
		const entry = commonJSExportEntries(viewOf(target, scope?.work)).get(asked);
		if (entry === undefined) continue;
		if (outer === undefined) {
			if (entry.prediction.kind !== "constant") continue;
		} else if (
			entry.prediction.kind !== "object" ||
			!entry.prediction.fields.some(([key]) => key === name)
		)
			continue;
		members.push({
			...entry,
			body: familySymbol(id, target.role, MODULE_BODY),
			name,
			site,
			...(outer === undefined ? {} : { outer }),
		});
	}
	return {
		...(verification === undefined ? {} : { commonJSVerification: verification }),
		...(members.length === 0 ? {} : { requiredMembers: members }),
	};
}

function commonJSInputs(
	outline: ModuleOutline,
	resolve: ImportResolver,
	moduleOf: (id: string) => Pick<ModuleOutline, "id" | "role" | "commonJS"> | undefined,
): Pick<FamilyInputs, "requires"> {
	const requires: Array<NonNullable<FamilyInputs["requires"]>[number]> = [];
	for (const record of outline.imports) {
		const { written } = record;
		const base =
			record.createdRequireBase === undefined ? {} : { base: record.createdRequireBase };
		if (record.resolveOnly) {
			const { specifier } = record;
			const module = resolve(outline.id, specifier, record.resolveOnly);
			if (module !== undefined)
				requires.push({
					specifier: written ?? record.require ?? specifier,
					...base,
					kind: "resolve",
					module,
				});
			continue;
		}
		const request = record.require;
		if (request === undefined) continue;
		const specifier = written ?? request;
		const slot = hostImportSlot(canonicalHostSpecifier(request), "default");
		if (slot >= 0 || sourceNodeModule(request) !== undefined) {
			if (written !== undefined)
				requires.push({ specifier, ...base, kind: "builtin", name: request });
			else if (slot >= 0 && record.createdRequireBase === undefined)
				requires.push({ specifier, kind: "host", slot });
			continue;
		}
		const id = resolve(outline.id, record.specifier);
		const target = id === undefined ? undefined : moduleOf(id);
		if (target !== undefined)
			requires.push({
				specifier,
				...base,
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

function dynamicImport(
	program: ProgramFacts,
	specifier: string,
	id: string,
	hasBody: (id: string) => boolean,
): DynamicImport {
	const error = program.importErrors.get(id);
	if (error !== undefined) return { specifier, error, initializers: [] };
	// Through module records, the import evaluates the record that its module's
	// namespace finds in the launcher's module graph, instead of running bodies.
	if (usesModuleRecords(program)) return { specifier, module: id, initializers: [] };
	const initializers = [
		...evaluationOrder(id, program.outlines, program.resolve, true).keys(),
	]
		.filter((target) => target !== program.entry && hasBody(target))
		.map((target) => familySymbol(target, "dependency", MODULE_BODY));
	return { specifier, module: id, initializers };
}

/**
 * Each requested namespace gets one object for its module's unambiguous exports,
 * and each deferred namespace another one.
 */
function namespaceInputs(
	program: ProgramFacts,
	factOf: (binding: string) => ConstantFact | undefined,
	work: ProgramWork | undefined,
): Pick<FamilyInputs, "namespaces"> {
	const { index } = program;
	const scope: ExportScope = { ...index.scope, work };
	const requested = new Map<string, { module: string; deferred: boolean }>();
	const request = (module: string, deferred: boolean) => {
		if (program.importErrors.has(module)) return;
		const key = `${deferred ? "defer" : "evaluation"}:${module}`;
		if (!requested.has(key)) requested.set(key, { module, deferred });
	};
	const computedDefer = [...program.outlines.values()].some(
		(outline) => outline.computedDefer,
	);
	const launched = launchScope(program);
	for (const outline of program.outlines.values()) {
		if (computedDefer) request(outline.id, true);
		if (program.computedImports) request(outline.id, false);
		for (const { module, deferred } of namespaceRequests(launched, outline, (id, name) =>
			resolveExport(scope, id, name),
		))
			request(module, deferred);
	}
	if (requested.size === 0) return {};
	const namespaces: Array<NamespaceDefinition> = [];
	// A namespace export adds the namespace it holds, which this loop then visits.
	for (const { module, deferred } of requested.values()) {
		const exports: Array<NamespaceDefinition["exports"][number]> = [];
		for (const name of exportedNames(scope, module)) {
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
				const source = index.view(found.module, work)!;
				const body = source.families.get(MODULE_BODY);
				const omitted =
					body !== undefined &&
					omitInitializer(
						source.outline,
						body,
						program.reachedEarly.has(found.module),
						factOf,
					);
				if (entry.kind === "state" && !omitted) {
					binding = {
						kind: "state",
						symbol: entry.symbol,
						slot: runtimeCell(entry.slot),
					};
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

/** Static constants can keep their folded representation when nothing reads them early. */
export function omitInitializer(
	outline: ModuleOutline,
	family: FamilySummary,
	reachedEarly: boolean,
	factOf: (binding: string) => ConstantFact | undefined,
): boolean {
	return (
		family.optionalInitializer === true &&
		!reachedEarly &&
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

/**
 * The constants among the properties that a family reads by name, or undefined when that
 * takes something the scope doesn't know yet.
 */
function objectInputs(
	outline: ModuleOutline,
	{ members = [] }: Pick<FamilySummary, "members">,
	scope: (InputScope & Required<Pick<ExportScope, "read">>) | undefined,
): Array<ObjectInput> | undefined {
	const inputs: Array<ObjectInput> = [];
	for (const { specifier, name: imported, fields } of members) {
		let id = outline.id;
		let name = imported;
		if (specifier !== null) {
			if (scope === undefined) return undefined;
			const target = scope.resolve(outline.id, specifier);
			const found = target === undefined ? undefined : resolveExport(scope, target, name);
			if (found === undefined || found === "ambiguous") continue;
			if (found.interface.kind !== "state" || !found.interface.object) continue;
			id = found.module;
			name = found.name;
		} else if (objectNamed(outline, name) === undefined) continue;
		const solved = scope?.solved;
		if (solved === undefined) return undefined;
		const owner = id === outline.id ? outline : solved.outlineOf(id)!;
		const object = objectNamed(owner, name)!;
		const known: Array<ObjectInput["fields"][number]> = [];
		for (const field of fields) {
			scope!.read(id, `${Question.property}${name}\n${field}`);
			const expression = propertyNamed(object, field)?.[1];
			if (expression === undefined) continue;
			const value = evaluateConstant(expression, (read) => {
				const { kind, key, module } = readTarget(
					scope!,
					owner,
					read.specifier,
					read.name,
				);
				if (kind !== "constant") return UNKNOWN;
				scope!.read(module!, constantKey(key.slice(module!.length + 1)));
				const fact = solved.factOf(key);
				return fact?.kind === "value" ? decodeConstant(fact.value) : UNKNOWN;
			});
			if (!isLattice(value)) known.push([field, encodeConstant(value)]);
		}
		if (known.length === 0) continue;
		let guarded = object.late === true;
		if (!object.frozen && !guarded) {
			scope!.read(id, changesKey(name));
			guarded =
				viewOf(owner, scope!.work).changed.has(name) || solved.isChanged(id, name);
		}
		if (guarded && !object.table) continue;
		const made =
			!solved.reachedEarly.has(id) && (id !== outline.id || object.early === true);
		inputs.push({
			specifier,
			name: imported,
			made,
			...(guarded ? { guarded } : {}),
			fields: known,
		});
	}
	return inputs;
}

/**
 * The value of an export that is a constant, and that no code can see before it holds it. A
 * constant without a cell always has one, or its reader would have nothing to read.
 */
function constantExport(
	scope: ExportScope,
	{ module, name, interface: entry }: Extract<ExportResolution, object>,
	{ factOf, reachedEarly }: Pick<SolvedProgram, "factOf" | "reachedEarly">,
): Extract<ConstantFact, { kind: "value" }> | undefined {
	if (
		entry.kind !== "constant" &&
		(entry.kind !== "state" ||
			entry.definitions === undefined ||
			reachedEarly.has(module))
	)
		return undefined;
	scope.read?.(module, constantKey(name));
	const fact = factOf(bindingKey(module, name));
	if (fact?.kind === "value") return fact;
	if (entry.kind === "constant") throw new Error(`${module}: ${name} has no value`);
	return undefined;
}

function namespaceMemberInputs(
	scope: ExportScope,
	module: string,
	paths: ReadonlyArray<ReadonlyArray<string>>,
	solved: SolvedProgram,
): ReadonlyArray<NamespaceMemberInput> {
	const fields = Map.groupBy(paths, ([name]) => name!);
	const result: Array<NamespaceMemberInput> = [];
	for (const [name, group] of fields) {
		const found = resolveExport(scope, module, name);
		if (found === undefined || found === "ambiguous") {
			result.push({
				name,
				binding: { kind: "constant", value: encodeConstant(undefined) },
			});
			continue;
		}
		const entry = found.interface;
		if (entry.kind === "namespace") {
			const deeper = group.filter((path) => path.length > 1).map((path) => path.slice(1));
			const members =
				!entry.deferred && deeper.length > 0
					? namespaceMemberInputs(scope, found.module, deeper, solved)
					: undefined;
			result.push({
				name,
				binding: {
					kind: "namespace",
					module: found.module,
					...(entry.deferred ? { deferred: true } : {}),
					...(members === undefined ? {} : { members }),
				},
			});
		} else if (entry.kind === "state" || entry.kind === "constant") {
			const constant = constantExport(scope, found, solved);
			if (constant !== undefined)
				result.push({ name, binding: { kind: "constant", value: constant.value } });
			else if (entry.kind === "state")
				result.push({
					name,
					binding: { kind: "state", slot: entry.slot, symbol: entry.symbol },
				});
		} else result.push({ name, binding: entry });
	}
	return result;
}

/**
 * What a family reads of module constants and through its imports, or undefined when that
 * takes something the scope doesn't know yet.
 */
function importedInputs(
	outline: ModuleOutline,
	summary: Pick<FamilySummary, "name" | "reads" | "members">,
	scope: (InputScope & Required<Pick<ExportScope, "read">>) | undefined,
):
	| Pick<
			FamilyInputs,
			| "calls"
			| "constants"
			| "moduleReads"
			| "namespaceReads"
			| "hostReads"
			| "dynamicImports"
	  >
	| undefined {
	if (summary.reads.length === 0) return { calls: [], constants: [] };
	if (scope === undefined) return undefined;
	const { solved } = scope;
	const calls: Array<CallInput> = [];
	const constants: Array<ConstantInput> = [];
	const moduleReads: Array<ModuleReadInput> = [];
	const namespaceReads: Array<NamespaceRead> = [];
	const hostReads: Array<NonNullable<FamilyInputs["hostReads"]>[number]> = [];
	const dynamicImports: Array<DynamicImport> = [];
	const factOf = (module: string, name: string) => {
		scope.read(module, constantKey(name));
		const fact = solved!.factOf(bindingKey(module, name));
		return fact?.kind === "value" ? fact : undefined;
	};
	for (const {
		specifier,
		name,
		namespace,
		deferred,
		dynamic,
		optional,
		receiver,
	} of summary.reads) {
		if (dynamic) {
			if (specifier === null) continue;
			const target = scope.resolve(outline.id, specifier);
			if (target === undefined) {
				if (solved === undefined) return undefined;
				dynamicImports.push({
					specifier,
					importer: outline.id,
					initializers: [],
				});
				continue;
			}
			// Which modules the import evaluates follows from the whole program.
			const program = solved?.startup.program;
			if (program === undefined) return undefined;
			dynamicImports.push(
				dynamicImport(program, specifier, target, (id) =>
					solved!.hasFamily(id, MODULE_BODY),
				),
			);
			continue;
		}
		if (specifier === null) {
			if (solved === undefined) return undefined;
			const fact = factOf(outline.id, name);
			if (fact === undefined)
				throw new Error(`${outline.id}#${summary.name} reads ${name} without a value`);
			constants.push({ specifier, name, value: fact.value, origin: fact.origin });
			continue;
		}
		const target = scope.resolve(outline.id, specifier);
		if (namespace) {
			if (target === undefined)
				throw new Error(`${outline.id}: unresolved namespace ${specifier}`);
			namespaceReads.push({
				specifier,
				name,
				namespace,
				module: target,
				...(receiver
					? {
							receiver,
							...(ignoresNamespaceReceiver(resolveExport(scope, target, name))
								? { ignored: true as const }
								: {}),
						}
					: {}),
				...(deferred ? { deferred } : {}),
			});
			continue;
		}
		const found = target === undefined ? undefined : resolveExport(scope, target, name);
		if (found === undefined || found === "ambiguous") {
			if (!optional)
				throw new Error(
					`${outline.id}#${summary.name}: unresolved import ${name} from ${specifier}`,
				);
			constants.push({
				specifier,
				name,
				value: encodeConstant(undefined),
				origin: outline.id,
			});
			continue;
		}
		const entry = found.interface;
		switch (entry.kind) {
			case "function":
				calls.push({
					specifier,
					imported: name,
					symbol: entry.symbol,
					...(entry.ignoresReceiver ? { ignoresReceiver: true } : {}),
				});
				break;
			case "host":
				hostReads.push({ specifier, name, slot: entry.slot });
				break;
			case "namespace": {
				const selected = entry.deferred
					? undefined
					: summary.members?.find(
							(read) => read.specifier === specifier && read.name === name,
						);
				if (selected !== undefined && solved === undefined) return undefined;
				const members =
					selected === undefined
						? undefined
						: namespaceMemberInputs(
								scope,
								found.module,
								[...selected.fields.map((field) => [field]), ...(selected.paths ?? [])],
								solved!,
							);
				namespaceReads.push({
					specifier,
					name,
					module: found.module,
					...(entry.deferred ? { deferred: true } : {}),
					...(members === undefined ? {} : { members }),
				});
				break;
			}
			case "state": {
				if (entry.definitions !== undefined && solved === undefined) return undefined;
				const fact = solved && constantExport(scope, found, solved);
				if (fact !== undefined)
					constants.push({ specifier, name, value: fact.value, origin: fact.origin });
				else
					moduleReads.push({ specifier, name, symbol: entry.symbol, slot: entry.slot });
				break;
			}
			case "constant": {
				if (solved === undefined) return undefined;
				const { value, origin } = constantExport(scope, found, solved)!;
				constants.push({ specifier, name, value, origin });
			}
		}
	}
	return {
		calls,
		constants,
		...(moduleReads.length === 0 ? {} : { moduleReads }),
		...(namespaceReads.length === 0 ? {} : { namespaceReads }),
		...(hostReads.length === 0 ? {} : { hostReads }),
		...(dynamicImports.length === 0 ? {} : { dynamicImports }),
	};
}
