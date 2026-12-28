import type {
	FamilySummary,
	ImportRecord,
	ModuleConstant,
	ModuleOutline,
} from "./analyzed-module.ts";
import {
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
import { changesImported, changesOwn, ObjectChanges } from "./constant-objects.ts";
import type { ConstantObject } from "./constant-objects.ts";
import { copyTerms, mayCopy } from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import { formatDiagnostic, NO_SOURCE_OBJECT } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { givenBy, satisfies } from "./entries.ts";
import type { PrivateEntry, TakenRecord } from "./entries.ts";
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
import type { ExportInterface, ImportResolver } from "./graph.ts";
import { BINARY_OPERATORS, cellSlot, numberText, Op, runtimeCell } from "./ir.ts";
import type { Signature } from "./ir.ts";
import type { LinkResolution, ModuleLinks, SealedGraph } from "./module-graph.ts";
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
	/** The modules that other code can reach before they have run. */
	readonly reachedEarly: ReadonlySet<string>;
	readonly changes: ObjectChanges;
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
	/** The outline of a module whose calls may be read; without it they stay unresolved. */
	outlineOf?(moduleId: string): ModuleOutline | undefined;
	/** Told of each question about a module before it is looked up, found or not. */
	read?(moduleId: string, key: ReadKey): void;
	/** Answers found before; see `ExportMemo` for which scopes may share one. */
	readonly memo?: ExportMemo;
};

/** What a walk along exports looks at, whether the modules are placed or not. */
export interface LinkScope {
	exportsOf(moduleId: string): ModuleLinks["exports"] | undefined;
	readonly resolve: ImportResolver;
}

/**
 * The answers of `resolveExport` and `exportedNames` for one revision of a graph. Scopes
 * share it only when their `exportsOf` and `resolve` agree on every module, and only once
 * the exports of every module are known, since an answer is never looked up again.
 *
 * An answer keeps the questions its walk asked. Each scope that gets the answer is told of
 * them, because an edit finds whom it affects by who asked.
 */
export class ExportMemo {
	readonly resolutions = new Map<
		string,
		Map<
			string,
			{
				readonly resolution: ExportResolution;
				readonly asked: ReadonlyArray<readonly [moduleId: string, key: ReadKey]>;
			}
		>
	>();
	readonly names = new Map<string, ReadonlyArray<string>>();
}

/**
 * One question about a module: a letter of `Question` and what it asks about. A head keeps
 * these for every module, so they are short.
 */
export type ReadKey = string;

/** The questions an answer rests on, by the module they are about. */
export type Reads = ReadonlyMap<string, ReadonlySet<ReadKey>>;

const Question = {
	/** What a module exports under a name. */
	export: "x",
	/** The solved fact of a module constant, which other modules decide too. */
	constant: "=",
	/** Whether it has a family of that name, and whether a call of it needs `new`. */
	family: "f",
	/** The initializer of a property of a constant object. */
	property: "@",
	/** Whether the program may change a constant object, which other modules decide too. */
	changes: "%",
	/** Asked by a module that may change the object a binding holds. No answer depends on it. */
	changedBy: "!",
	/** What is stored to a slot. */
	slot: "s",
	/** What is stored to a member, by the path to it. */
	member: "m",
	/** The parent of a class. */
	parent: "p",
	/** The instance stored under a member name. */
	instance: "i",
	/** What classes have as a method of a name. */
	method: "d",
	/** The private entry of a family. */
	entry: "e",
	/** Which calls can take a copy of a family's body. */
	terms: "t",
	copy: "c",
	/** The calls and classes that decide a family's result next to what it returns itself. */
	origins: "o",
	/** The kinds of what a family returns. */
	kinds: "k",
	/** The kinds of a field of what a family returns. */
	field: ".",
	/** Whether what a family returns has a field, whatever that holds. */
	hasField: "?",
	/** `field` and `hasField` of the instances a class makes. */
	made: "n",
	hasMade: "h",
} as const;

/** Whether a question is what a name of an export resolves to. */
export function asksExport(key: ReadKey): boolean {
	return key.startsWith(Question.export);
}

/** The key for the fact of a module's constant. */
export function constantKey(name: string): ReadKey {
	return Question.constant + name;
}

/** The key for whether the program may change a constant object of a module. */
export function changesKey(name: string): ReadKey {
	return Question.changes + name;
}

/** The key by which a module tells that it may change the object of another one. */
export function changedByKey(name: string): ReadKey {
	return Question.changedBy + name;
}

/** The name in a `changedByKey`, undefined for any other question. */
export function changedName(key: ReadKey): string | undefined {
	return key.startsWith(Question.changedBy) ? key.slice(1) : undefined;
}

/** The part of an export that whoever resolves through it can see. */
export function exportShape({
	interface: entry,
}: ModuleOutline["exports"][number]): string {
	return entry.kind === "constant"
		? JSON.stringify([entry.kind, entry.local])
		: entry.kind === "state"
			? JSON.stringify([
					entry.kind,
					entry.symbol,
					entry.slot,
					entry.local,
					entry.binding,
					entry.definitions !== undefined,
					entry.object === true,
				])
			: JSON.stringify(entry);
}

/**
 * Looks things of a list up by name, of several the first. The first question about a list
 * goes through it once for all that follow, so the list can't change from then on.
 */
export function byName<List extends object, Entry>(
	entriesOf: (list: List) => ReadonlyArray<Entry>,
	nameOf: (entry: Entry) => string | undefined,
): (list: List, name: string) => Entry | undefined {
	const indexes = new WeakMap<List, ReadonlyMap<string, Entry>>();
	return (list, name) => {
		let index = indexes.get(list);
		if (index === undefined) {
			const first = new Map<string, Entry>();
			for (const entry of entriesOf(list)) {
				const key = nameOf(entry);
				if (key !== undefined && !first.has(key)) first.set(key, entry);
			}
			indexes.set(list, (index = first));
		}
		return index.get(name);
	};
}

const explicitExport = byName(
	(entries: ModuleOutline["exports"]) => entries,
	(entry) => (entry.interface.kind === "star" ? undefined : entry.name),
);

const constantNamed = byName(
	({ constants }: ModuleOutline) => constants,
	({ name }) => name,
);

/** The family of a module with a symbol. */
const familyWith = byName(
	({ families }: ModuleOutline) => families,
	({ symbol }) => symbol,
);

function starTarget(
	scope: LinkScope,
	module: string,
	specifier: string,
): string | undefined {
	return (
		scope.resolve(module, specifier) ??
		(hostImportSlot(specifier, "default") >= 0 ? specifier : undefined)
	);
}

/** The names a namespace of `module` could have, before ambiguous ones drop out. */
export function exportedNames(
	scope: LinkScope & Pick<ExportScope, "memo">,
	module: string,
): ReadonlyArray<string> {
	const known = scope.memo?.names.get(module);
	if (known !== undefined) return known;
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
	const sorted = [...names].sort();
	scope.memo?.names.set(module, sorted);
	return sorted;
}

type ResolvedLink = Exclude<LinkResolution, "ambiguous" | undefined>;

/** What a module calls the binding behind one of its exports. */
function bindingName({ exported, interface: entry }: ResolvedLink): string {
	if (entry.kind === "function") return entry.symbol;
	return ("local" in entry ? entry.local : undefined) ?? exported;
}

/** Whether two exports are one binding, not two that share the cell of a value. */
function isSameBinding(one: ResolvedLink, other: ResolvedLink): boolean {
	if (one.module !== other.module) return false;
	// Before its placement a module doesn't tell which of its exports share a binding. Taking
	// them for one is right for every program that links, and placement reports the others.
	if (one.interface.kind === "local" && other.interface.kind === "local") return true;
	const bindingOf = (link: ResolvedLink) =>
		("binding" in link.interface ? link.interface.binding : undefined) ??
		bindingName(link);
	return bindingOf(one) === bindingOf(other);
}

/** ResolveExport follows aliases and star edges to the binding that owns the export. */
export function walkExport(
	scope: LinkScope,
	module: string,
	name: string,
	read?: (moduleId: string, key: ReadKey) => void,
): LinkResolution {
	const visited = new Map<string, Set<string>>();
	const visit = (id: string, exported: string): LinkResolution => {
		const seen = visited.get(id) ?? new Set<string>();
		if (seen.has(exported)) return undefined;
		seen.add(exported);
		visited.set(id, seen);
		if (hostImportSlot(id, "default") >= 0) {
			const slot = hostImportSlot(id, exported);
			if (slot >= 0 && exported !== NODE_HOST_NAMESPACE)
				return { module: id, exported, interface: { kind: "host", slot } };
		}
		read?.(id, Question.export + exported);
		const entries = scope.exportsOf(id);
		// The index goes by the name and by which exports are stars, which links tell as well.
		const entry: ModuleLinks["exports"][number]["interface"] | undefined =
			entries && explicitExport(entries as ModuleOutline["exports"], exported)?.interface;
		if (entry?.kind === "reexport") {
			const target = scope.resolve(id, entry.specifier);
			return target === undefined ? undefined : visit(target, entry.name);
		}
		if (entry?.kind === "namespace") {
			const target = scope.resolve(id, entry.specifier);
			return target === undefined
				? undefined
				: { module: target, exported: "", interface: entry };
		}
		if (entry?.kind === "host") {
			const binding = HOST_IMPORTS[entry.slot]!;
			return { module: binding.specifier, exported: binding.imported, interface: entry };
		}
		if (entry !== undefined && entry.kind !== "star" && entry.kind !== "missing")
			return { module: id, exported, interface: entry };
		if (exported === "default") return undefined;
		let found: LinkResolution;
		for (const { interface: star } of entries ?? []) {
			if (star.kind !== "star") continue;
			const target = starTarget(scope, id, star.specifier);
			if (target === undefined) continue;
			const next = visit(target, exported);
			if (next === undefined) continue;
			if (next === "ambiguous") return next;
			if (found && found !== "ambiguous" && !isSameBinding(found, next))
				return "ambiguous";
			found = next;
		}
		return found;
	};
	return visit(module, name);
}

/** The binding of an export among placed modules, by the name its module gives it. */
export function resolveExport(
	scope: ExportScope,
	module: string,
	name: string,
): ExportResolution {
	const { memo } = scope;
	let resolutions = memo?.resolutions.get(module);
	const known = resolutions?.get(name);
	if (known !== undefined) {
		if (scope.read !== undefined)
			for (const [id, key] of known.asked) scope.read(id, key);
		return known.resolution;
	}
	const asked: Array<readonly [moduleId: string, key: ReadKey]> = [];
	const found = walkExport(scope, module, name, (id, key) => {
		if (memo !== undefined) asked.push([id, key]);
		scope.read?.(id, key);
	});
	let resolution: ExportResolution;
	if (found === undefined || found === "ambiguous") resolution = found;
	else {
		const { interface: entry } = found;
		if (entry.kind === "local") throw new Error(`${found.module} is not placed yet`);
		resolution = { module: found.module, name: bindingName(found), interface: entry };
	}
	if (memo !== undefined) {
		if (resolutions === undefined) {
			resolutions = new Map();
			memo.resolutions.set(module, resolutions);
		}
		resolutions.set(name, { resolution, asked });
	}
	return resolution;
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
 * modules, and `memo` one for their exports, when the caller has them.
 */
export function solveProgram(
	entry: string,
	outlines: ReadonlyMap<string, ModuleOutline>,
	resolve: ImportResolver,
	previous?: ProgramFacts,
	importErrors: ReadonlyMap<string, string> = new Map(),
	graph?: SealedGraph,
	memo: ExportMemo = new ExportMemo(),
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
	const scope: ProgramScope & ExportScope = {
		evaluation,
		exportsOf: (id) => outlines.get(id)?.exports,
		resolve,
		memo,
	};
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
		changes: objectChanges(scope, outlines),
		resolve,
		constants,
		dependencies: problem.dependencies,
		diagnostics,
		visits: problem.visits(),
	};
}

function objectChanges(
	scope: Pick<ProgramScope, "exportsOf" | "resolve">,
	outlines: ReadonlyMap<string, ModuleOutline>,
): ObjectChanges {
	const changes = new ObjectChanges();
	for (const { objects } of outlines.values()) {
		if (objects === undefined) continue;
		for (const [id, outline] of outlines)
			changes.set(id, changesImported(scope, outline));
		break;
	}
	return changes;
}

/** The modules of a graph that other code can reach before they have run. */
export function modulesReachedEarly(
	entry: string,
	outlines: ReadonlyMap<string, ModuleOutline>,
	resolve: ImportResolver,
): ReadonlySet<string> {
	const dynamic = [...outlines.values()].some(({ imports }) =>
		imports.some((record) => record.dynamic),
	);
	const evaluation = evaluationOrder(entry, outlines, resolve, true, true);
	return reachedEarly({ outlines, evaluation, dynamic, resolve });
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
	readonly outlines: ReadonlyMap<string, ModuleLinks>;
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
	outlines: ReadonlyMap<string, Pick<ModuleLinks, "imports" | "topLevelAwait">>,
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
	/** What the prototypes of functions hold, by member name. */
	readonly methods: ReadonlyMap<string, Found>;
	/** Requests answered from the module alone, by its own resolver. */
	readonly answers: Map<CallRequest, LocalAnswer>;
	readonly local: Resolver;
}

/** What a module knows about a request, final unless following it `leaves` the module. */
interface LocalAnswer {
	readonly leaves: boolean;
	readonly target: ResolvedTarget | undefined;
}

const indexedFamilies = new WeakMap<ModuleOutline, ReadonlyMap<string, FamilySummary>>();

/** The declaration of a module with a name. A bundle asks for each of its thousands. */
export function familyNamed(
	outline: ModuleOutline,
	name: string,
): FamilySummary | undefined {
	let families = indexedFamilies.get(outline);
	if (families === undefined) {
		families = new Map(outline.families.map((family) => [family.name, family]));
		indexedFamilies.set(outline, families);
	}
	return families.get(name);
}

const indexedEntries = new WeakMap<ModuleOutline, ReadonlyMap<string, PrivateEntry>>();

/** The private entry of a module with a symbol. */
export function entryWith(
	outline: ModuleOutline,
	symbol: string,
): PrivateEntry | undefined {
	let entries = indexedEntries.get(outline);
	if (entries === undefined) {
		entries = new Map(
			outline.families.flatMap((family) =>
				family.entry === undefined ? [] : [[family.symbol, family.entry] as const],
			),
		);
		indexedEntries.set(outline, entries);
	}
	return entries.get(symbol);
}

/** The last step to the prototype of a function. */
const PROTOTYPE = stepOf("", ".prototype");

const indexedCalls = new WeakMap<ModuleOutline, ModuleCalls>();

function moduleCalls(outline: ModuleOutline): ModuleCalls {
	const known = indexedCalls.get(outline);
	if (known !== undefined) return known;
	const slots = new Map<number, { value: Found; exact: boolean }>();
	const members = new Map<Origin, Found>();
	const parents = new Map<string, Origin>();
	const instances = new Map<string, Found>();
	const methods = new Map<string, Found>();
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
			if (object.endsWith(PROTOTYPE)) store(methods, name, value);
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
		methods,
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

/**
 * How a module answers each question but the one for a constant's fact. Resolution looks
 * nothing up in another module but through these, so a module that answers what was asked
 * of its previous revision the same can take its place. What else resolution uses of one,
 * its role and what its imports load, holds for as long as the module graph does.
 *
 * A subject that is a field names its family first; a family that calls are resolved to
 * has no line break in its name.
 */
const ANSWERS = {
	[Question.export]: ({ outline }: ModuleCalls, name: string) => {
		const found = explicitExport(outline.exports, name);
		if (found === undefined)
			return outline.exports.filter((entry) => entry.interface.kind === "star");
		const entry = found.interface;
		return [
			exportShape(found),
			entry.kind === "function" && familyWith(outline, entry.symbol) !== undefined,
		];
	},
	[Question.family]: ({ families }: ModuleCalls, name: string) => {
		const family = families.get(name);
		return family && { needsNew: family.calls?.needsNew === true };
	},
	[Question.slot]: ({ slots }: ModuleCalls, slot: string) => slots.get(Number(slot)),
	[Question.member]: ({ members }: ModuleCalls, place: string) => members.get(place),
	[Question.parent]: ({ parents }: ModuleCalls, name: string) => parents.get(name),
	[Question.instance]: ({ instances }: ModuleCalls, name: string) => instances.get(name),
	[Question.method]: ({ methods }: ModuleCalls, name: string) => methods.get(name),
	[Question.entry]: ({ entries }: ModuleCalls, name: string) => {
		const found = entries.get(name);
		return found && { symbol: found.symbol, ...found.entry! };
	},
	[Question.terms]: (module: ModuleCalls, name: string) =>
		copyTerms(callsOf(module, name)?.copy),
	[Question.copy]: (module: ModuleCalls, name: string) => callsOf(module, name)?.copy,
	[Question.origins]: (module: ModuleCalls, name: string) => {
		const { kinds, calls, constructs }: FamilyResult =
			callsOf(module, name)?.result ?? UNKNOWN_RESULT;
		return { nothing: kinds === 0, calls, constructs };
	},
	[Question.kinds]: (module: ModuleCalls, name: string) =>
		(callsOf(module, name)?.result ?? UNKNOWN_RESULT).kinds,
	[Question.field]: (module: ModuleCalls, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.result?.fields),
	[Question.hasField]: (module: ModuleCalls, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.result?.fields) !== undefined,
	[Question.property]: ({ outline }: ModuleCalls, subject: string) => {
		const end = subject.indexOf("\n");
		const object = objectNamed(outline, subject.slice(0, end));
		const value = object && propertyNamed(object, subject.slice(end + 1))?.[1];
		return value && [value, object.early, object.frozen, object.table, object.late];
	},
	[Question.changes]: ({ outline }: ModuleCalls, name: string) =>
		changesOwn(outline).has(name),
	[Question.changedBy]: () => undefined,
	[Question.made]: (module: ModuleCalls, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.instance),
	[Question.hasMade]: (module: ModuleCalls, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.instance) !== undefined,
};
type Answers = typeof ANSWERS;

const objectNamed = byName(
	({ objects = [] }: ModuleOutline) => objects,
	({ name }) => name,
);
const propertyNamed = byName(
	({ fields }: ConstantObject) => fields,
	([name]) => name,
);

function callsOf({ families }: ModuleCalls, name: string): FamilyCalls | undefined {
	return families.get(name)?.calls;
}

function ofField(
	subject: string,
	fieldsOf: (family: string) => Readonly<Record<string, number>> | undefined,
): number | undefined {
	const end = subject.indexOf("\n");
	const fields = fieldsOf(subject.slice(0, end));
	const name = subject.slice(end + 1);
	return fields && Object.hasOwn(fields, name) ? fields[name] : undefined;
}

/** What names of an edited module other modules may have asked about, and what changed. */
export interface AnswerChanges {
	/** The questions that the module now answers another way. */
	readonly changed: ReadonlyArray<ReadKey>;
	/** How many questions had their answers compared. */
	readonly checked: number;
	/** How many names the module declares, before the edit or after it. */
	readonly names: number;
}

/**
 * Finds which of the `asked` questions a module answers another way after an edit. They
 * are looked up by the names whose declaration changed, so what others asked about the
 * rest of the module takes no work. The fact of a constant isn't told from here, since an
 * edit of another module can change it as well.
 */
export function changedAnswers(
	before: ModuleOutline,
	after: ModuleOutline,
	asked: ReadonlyMap<ReadKey, unknown>,
): AnswerChanges {
	const [old, current] = [moduleCalls(before), moduleCalls(after)];
	const edited = new Set<ReadKey>();
	let names = 0;
	/** Calls `ask` for each name that `find` tells something else about after the edit. */
	const compare = <Name, Value>(
		find: (module: ModuleCalls) => ReadonlyMap<Name, Value>,
		ask: (name: Name, had: Value | undefined, has: Value | undefined) => void,
		shape: (value: Value) => unknown = (value) => value,
	) => {
		const [had, has] = [find(old), find(current)];
		const print = (value: Value | undefined) =>
			value === undefined ? undefined : JSON.stringify(shape(value));
		names += has.size;
		for (const [name, value] of has)
			if (print(had.get(name)) !== print(value)) ask(name, had.get(name), value);
		for (const [name, value] of had) {
			if (has.has(name)) continue;
			names++;
			ask(name, value, undefined);
		}
	};
	const about =
		(...questions: ReadonlyArray<ReadKey>) =>
		(name: string | number) => {
			for (const question of questions) edited.add(question + name);
		};
	const aboutFields =
		(...questions: ReadonlyArray<ReadKey>) =>
		(name: string, ...of: ReadonlyArray<object | undefined>) => {
			for (const fields of of)
				for (const field of Object.keys(fields ?? {}))
					about(...questions)(`${name}\n${field}`);
		};

	compare(explicitExports, about(Question.export), ({ entry, called }) => [
		exportShape(entry),
		called,
	]);
	compare(
		({ families }) => families,
		(name, had, has) => {
			const { family, terms, copy, origins, kinds } = Question;
			about(family, terms, copy, origins, kinds)(name);
			const { field, hasField, made, hasMade } = Question;
			const [before, after] = [had?.calls, has?.calls];
			aboutFields(field, hasField)(name, before?.result?.fields, after?.result?.fields);
			aboutFields(made, hasMade)(name, before?.instance, after?.instance);
		},
		({ calls }) => [calls?.needsNew, calls?.copy, calls?.result, calls?.instance],
	);
	compare(
		({ entries }) => entries,
		about(Question.entry),
		({ symbol, entry }) => [symbol, entry],
	);
	compare(({ slots }) => slots, about(Question.slot));
	compare(({ members }) => members, about(Question.member));
	compare(({ parents }) => parents, about(Question.parent));
	compare(({ instances }) => instances, about(Question.instance));
	compare(({ methods }) => methods, about(Question.method));
	compare(
		({ outline }) => new Map(outline.objects?.map((object) => [object.name, object])),
		(name, had, has) => {
			const fieldsOf = (object: ConstantObject | undefined) =>
				Object.fromEntries(object?.fields ?? []);
			aboutFields(Question.property)(name, fieldsOf(had), fieldsOf(has));
		},
	);
	compare(
		({ outline }) => new Map([...changesOwn(outline)].map((name) => [name, true])),
		about(Question.changes),
	);

	const starsOf = ({ exports }: ModuleOutline) =>
		JSON.stringify(exports.filter((entry) => entry.interface.kind === "star"));
	// A name that isn't exported by itself may come from any `export *`.
	if (starsOf(before) !== starsOf(after))
		for (const key of asked.keys()) if (asksExport(key)) edited.add(key);

	const checked = [...edited].filter((key) => asked.has(key));
	const changed = checked.filter((key) => {
		const answer = ANSWERS[key[0] as keyof Answers];
		const subject = key.slice(1);
		return (
			JSON.stringify(answer(old, subject)) !== JSON.stringify(answer(current, subject))
		);
	});
	return { changed, checked: checked.length, names };
}

/** The exports of a module that name what they export, with whether that is a function it has. */
function explicitExports({ outline }: ModuleCalls) {
	return new Map(
		outline.exports.flatMap((entry) => {
			const { name, interface: exported } = entry;
			if (exported.kind === "star") return [];
			const called =
				exported.kind === "function" &&
				familyWith(outline, exported.symbol) !== undefined;
			return [[name, { entry, called }] as const];
		}),
	);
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

/** Follows origins through the modules of a program, telling its scope what it asks of them. */
class Resolver {
	readonly #scope: ExportScope;
	/** Set by an answer that rests on what the scope says about other modules. */
	leaves = false;
	/** The stores whose values it is following. */
	readonly #walking: Array<Found> = [];
	#steps = 0;

	constructor(scope: ExportScope) {
		this.#scope = scope;
	}

	/** Asks a module something. */
	ask<Kind extends keyof Answers>(
		module: ModuleCalls,
		question: Kind,
		subject: string,
	): ReturnType<Answers[Kind]> {
		this.#scope.read?.(module.outline.id, question + subject);
		return ANSWERS[question](module, subject) as ReturnType<Answers[Kind]>;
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
		return place && this.#calleeAt(place.module, place.origin);
	}

	/**
	 * The functions that the classes of a module have as a method of the name that is all it
	 * knows of a value, or none when one of them holds what is known to be something else.
	 */
	methodsOf(module: ModuleCalls, origins: ReadonlyArray<Origin>): Array<Callee> {
		const [origin] = origins;
		if (origin?.startsWith(Root.method) !== true) return [];
		const stored = this.ask(module, Question.method, origin.slice(1)) ?? [];
		if (stored === SEVERAL) return [];
		const found = new Map<string, Callee>();
		for (const one of stored) {
			const callee = this.functionOf(module, [one]);
			if (callee === undefined) return [];
			found.set(`${callee.module.outline.id}#${callee.family}`, callee);
		}
		return [...found.values()];
	}

	/** The function an exact origin holds, which every store on the way has to guarantee. */
	exactFunctionOf(module: ModuleCalls, root: Origin): Callee | undefined {
		if (root.startsWith(Root.function)) return this.#calleeAt(module, root);
		if (root.startsWith(Root.slot)) return this.#exactSlot(module, root.slice(1));
		if (!root.startsWith(Root.import)) return undefined;
		const found = this.#export(module, root);
		return found === undefined || "family" in found
			? found
			: this.#exactSlot(found.module, String(found.slot));
	}

	/** The family a path names when it is a function root and nothing more. */
	#calleeAt(module: ModuleCalls, origin: Origin): Callee | undefined {
		if (!origin.startsWith(Root.function)) return undefined;
		const family = origin.slice(1);
		return this.ask(module, Question.family, family) && { module, family };
	}

	#exactSlot(module: ModuleCalls, slot: string): Callee | undefined {
		const stored = this.ask(module, Question.slot, slot);
		if (stored?.exact !== true || stored.value === SEVERAL) return undefined;
		const [origin] = stored.value;
		return origin === undefined ? undefined : this.#calleeAt(module, rootOf(origin));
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
				return this.#walk(
					module,
					this.ask(module, Question.slot, root.slice(1))?.value ?? [],
				);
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
		const stored = this.ask(module, Question.member, path);
		if (stored !== undefined) return this.#walk(module, stored);
		if (origin === Root.module && next === ".exports") return { module, origin: EXPORTS };
		if (next === ".prototype") return { module, origin: path };
		const root = rootOf(origin);
		const isInstance = origin === stepOf(root, "new");
		if (root.startsWith(Root.function) && (isInstance || origin === root)) {
			const method =
				isInstance &&
				this.ask(module, Question.member, stepOf(stepOf(root, ".prototype"), next));
			if (method) return this.#walk(module, method);
			const parent = this.ask(module, Question.parent, root.slice(1));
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
		return this.#walk(module, this.ask(module, Question.instance, next.slice(1)) ?? []);
	}

	#required(module: ModuleCalls, specifier: string): ModuleCalls | undefined {
		const record = module.outline.imports.find(
			(entry) =>
				(entry.written ?? entry.require) === specifier &&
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
		if (entry.kind === "state") return { module: target, slot: cellSlot(entry.slot) };
		const family = familyWith(target.outline, entry.symbol);
		return family && { module: target, family: family.name };
	}

	#module(id: string): ModuleCalls | undefined {
		const outline = this.#scope.outlineOf?.(id);
		return outline && moduleCalls(outline);
	}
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
		/** The names of the object that some path of the caller makes from them, in order. */
		readonly whole?: ReadonlyArray<string>;
		/** The records that the call passes by their fields. */
		readonly takes?: ReadonlyArray<TakenRecord>;
		readonly signature?: Signature;
	};
	/** The callee's body, when it offers one that a call of the family can take. */
	readonly copy?: CopyableBody;
	/**
	 * The other functions that the module has under the name of a method, when nothing tells
	 * which one a call reaches. All of them offer a body, and only copies of all are of use.
	 */
	readonly alternatives?: ReadonlyArray<Alternative>;
}

export interface Alternative {
	readonly symbol: string;
	readonly copy: CopyableBody;
}

/** A family's request, resolved. The receiver and arguments stay each call's own operands. */
export interface ResolvedCall extends ResolvedTarget {
	/** Its place among the requests of the family. */
	readonly request: number;
}

/**
 * Resolves the calls of a family. With `keepCalls` the product copies no body, so its
 * families don't ask for any.
 */
export function resolveCalls(
	scope: ExportScope,
	outline: ModuleOutline,
	calls: FamilyCalls | undefined,
	keepCalls = false,
): Array<ResolvedCall> {
	const resolved: Array<ResolvedCall> = [];
	if (calls?.requests === undefined) return resolved;
	const module = moduleCalls(outline);
	let resolver: Resolver | undefined;
	for (const [index, request] of calls.requests.entries()) {
		const local = localAnswer(module, request, calls.requests);
		if (local.leaves) {
			resolver ??= new Resolver(scope);
			const target = resolveRequest(resolver, module, request, calls.requests, keepCalls);
			if (target !== undefined) resolved.push({ request: index, ...target });
			continue;
		}
		if (local.target === undefined) continue;
		const { copy, ...others } = local.target;
		if (copy === undefined || !keepCalls)
			resolved.push({ request: index, ...local.target });
		else if (
			others.alternatives === undefined &&
			(others.guarded || others.result !== undefined || others.entry !== undefined)
		)
			resolved.push({ request: index, ...others });
	}
	return resolved;
}

/** Whether resolving a family's calls asks for another module. */
function leavesModule(outline: ModuleOutline, calls: FamilyCalls | undefined): boolean {
	if (calls?.requests === undefined) return false;
	const module = moduleCalls(outline);
	const { requests } = calls;
	return requests.some((request) => localAnswer(module, request, requests).leaves);
}

/** Holds for every product, so a copy that some of them don't take is part of it. */
function localAnswer(
	module: ModuleCalls,
	request: CallRequest,
	others: ReadonlyArray<CallRequest>,
): LocalAnswer {
	let answer = module.answers.get(request);
	if (answer === undefined) {
		const resolver = module.local;
		resolver.leaves = false;
		const target = resolveRequest(resolver, module, request, others, false);
		answer = { leaves: resolver.leaves, target };
		module.answers.set(request, answer);
	}
	return answer;
}

function resolveRequest(
	resolver: Resolver,
	module: ModuleCalls,
	request: CallRequest,
	/** Those of its family, whose results it may pass. */
	others: ReadonlyArray<CallRequest>,
	keepCalls: boolean,
): ResolvedTarget | undefined {
	const { callee, exact, constructs, consumes, kept, varying = 0 } = request;
	const target = exact
		? resolver.exactFunctionOf(module, callee[0]!)
		: resolver.functionOf(module, callee);
	if (target === undefined)
		return exact || constructs || kept || keepCalls
			? undefined
			: severalTargets(resolver, module, callee, varying);
	const { module: at, family } = target;
	if (constructs) {
		const copy = keepCalls ? undefined : offeredCopy(resolver, target, varying);
		if (copy?.constructs !== true) return undefined;
		return { symbol: at.families.get(family)!.symbol, guarded: true, copy };
	}
	if (resolver.ask(at, Question.family, family)!.needsNew) return undefined;
	const copy = kept || keepCalls ? undefined : offeredCopy(resolver, target, varying);
	const entry = entryFor(resolver, target, request, (made) => {
		const maker = resolver.exactFunctionOf(module, others[made]!.callee[0]!);
		const found = maker && resolver.ask(maker.module, Question.entry, maker.family);
		return found === undefined ? [] : givenBy(found);
	});
	const result =
		consumes === undefined || !(consumes.kinds || consumes.fields)
			? undefined
			: consumes.kinds && givesNumber(entry)
				? { kinds: Type.number }
				: consumedPart(resultFacts(resolver, target, consumes), consumes);
	if (exact && result === undefined && entry === undefined && copy === undefined)
		return undefined;
	return {
		// Its name and the module's role make up the symbol.
		symbol: at.families.get(family)!.symbol,
		guarded: exact !== true,
		...(result === undefined ? {} : { result }),
		...(entry === undefined ? {} : { entry }),
		...(copy === undefined ? {} : { copy }),
	};
}

/**
 * Whether the function itself also gives a Number for the arguments of a call that its entry
 * suits. What an entry with the fields of a record gives rests on those fields, and a call
 * that has to pass the object instead can find anything in them.
 */
function givesNumber(entry: ResolvedTarget["entry"]): boolean {
	return entry?.signature?.returns === Type.number && entry.takes === undefined;
}

/** The functions that a method can be, when each offers a body that the call can take. */
function severalTargets(
	resolver: Resolver,
	module: ModuleCalls,
	callee: ReadonlyArray<Origin>,
	varying: number,
): ResolvedTarget | undefined {
	const offers: Array<Alternative> = [];
	for (const target of resolver.methodsOf(module, callee)) {
		if (resolver.ask(target.module, Question.family, target.family)!.needsNew)
			return undefined;
		const copy = offeredCopy(resolver, target, varying);
		if (copy === undefined) return undefined;
		offers.push({ symbol: target.module.families.get(target.family)!.symbol, copy });
	}
	const [first, ...alternatives] = offers;
	return first && { ...first, guarded: true, alternatives };
}

/** The body a function offers a call, which asks for the body only when it can take it. */
function offeredCopy(
	resolver: Resolver,
	{ module, family }: Callee,
	varying: number,
): CopyableBody | undefined {
	const terms = resolver.ask(module, Question.terms, family);
	return terms !== undefined && mayCopy(terms, varying)
		? resolver.ask(module, Question.copy, family)
		: undefined;
}

/** The private entry of a function when it takes what a request passes and gives what it asks. */
function entryFor(
	resolver: Resolver,
	{ module, family }: Callee,
	request: CallRequest,
	fieldsGiven: (request: number) => ReadonlyArray<string>,
): ResolvedTarget["entry"] {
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
	if (found === undefined) return undefined;
	if (!satisfies(request, found, fieldsGiven)) return undefined;
	const { symbol, fields, signature, takes } = found;
	const shared = {
		symbol,
		...(signature === undefined ? {} : { signature }),
		...(takes === undefined ? {} : { takes }),
	};
	if (fields.length === 0) return { ...shared, fields: [] };
	const given = givenBy(found);
	if (consumes?.demand?.every((name) => given.includes(name)) !== true) return undefined;
	if (consumes.whole && found.whole === undefined) return undefined;
	return {
		...shared,
		...(consumes.whole ? { whole: found.whole! } : {}),
		fields: fields.map((name, at) => [name, found.kinds![at]!] as const),
	};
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

/**
 * What a request can use of what a family returns: the least fixed point over the calls
 * whose results it passes on, so that a recursion adds nothing of its own. Nothing is
 * known of a result that comes from further away than `RESULT_STEPS` functions.
 */
function resultFacts(
	resolver: Resolver,
	{ module, family }: Callee,
	consumes: ConsumedResult,
): ResultFact {
	interface Node {
		readonly own: ResultFact;
		readonly calls: ReadonlyArray<string>;
	}
	const { fields: converted = [], others = [] } = consumes;
	/** Of an object, the fields the request reads. One of `others` only has to be there. */
	const fieldsOf = (
		at: ModuleCalls,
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
	const keyed = (at: ModuleCalls, name: string) => `${at.outline.id}#${name}`;
	const pending = [{ module, family }];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { module: at, family: name } = next;
		const key = keyed(at, name);
		if (nodes.has(key)) continue;
		if (nodes.size === RESULT_STEPS) return UNKNOWN_RESULT;
		const origins = resolver.ask(at, Question.origins, name);
		let own: ResultFact = origins.nothing
			? NOTHING
			: {
					kinds: consumes.kinds ? resolver.ask(at, Question.kinds, name) : ANY,
					fields: fieldsOf(at, name, Question.field, Question.hasField),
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
	/** The symbol of its entry that a builtin calls with Numbers, which its row names. */
	readonly numbers?: string;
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
export interface InputScope extends Pick<ExportScope, "exportsOf" | "resolve"> {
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
export function programScope(program: ProgramFacts): InputScope {
	const { reachedEarly, resolve } = program;
	const outlineOf = (id: string) => program.outlines.get(id);
	const factOf = (binding: string) => {
		const fact = program.constants.values.get(binding);
		return fact?.kind === "unknown" ? undefined : fact;
	};
	return {
		exportsOf: (id) => outlineOf(id)?.exports,
		resolve,
		solved: {
			reachedEarly,
			outlineOf,
			moduleOf: outlineOf,
			factOf,
			isChanged: (id, name) =>
				// Such an import gives the namespace of any module.
				program.computedImports || program.changes.includes(id, name),
			hasFamily: (id, name) => {
				const module = outlineOf(id);
				const family = module && familyNamed(module, name);
				return (
					family !== undefined &&
					!omitInitializer(module!, family, reachedEarly.has(id), factOf)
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
	if (
		solved === undefined &&
		// Whether an initializer has code, and the names a thread starts a module by.
		(summary.optionalInitializer ||
			startsThread(outline.role) ||
			summary.requires ||
			summary.createdRequires ||
			// It starts whatever the program loads, which is just the entry without imports.
			summary.initializesImports ||
			(isLauncher && (outline.computedImports || outline.imports.length > 0)) ||
			leavesModule(outline, summary.calls))
	)
		return undefined;
	if (summary.importMeta && scope === undefined) return undefined;
	const imported = importedInputs(outline, summary, scope && { ...scope, read });
	if (imported === undefined) return undefined;

	const objects = objectInputs(outline, summary, scope && { ...scope, read });
	if (objects === undefined) return undefined;

	const calls = resolveCalls(
		scope === undefined || solved === undefined
			? LOCAL_SCOPE
			: { ...scope, outlineOf: solved.outlineOf, read },
		outline,
		summary.calls,
		keepCalls,
	);
	const second = keepCalls ? undefined : moduleCalls(outline).entries.get(summary.name);
	const aliases =
		summary.name === MODULE_BODY ? (solved?.aliasesOf?.(outline.id) ?? []) : [];
	const inputs: FamilyInputs = {
		...imported,
		...(objects.length === 0 ? {} : { objects }),
		...(calls.length === 0 ? {} : { targets: calls }),
		...(second?.entry!.callback ? { numbers: second.symbol } : {}),
		...(summary.importMeta && scope?.importMeta
			? { importMeta: scope.importMeta(outline) }
			: {}),
		...(solved !== undefined && (summary.requires || summary.createdRequires)
			? commonJSInputs(outline, scope!.resolve, solved.moduleOf)
			: {}),
		...(aliases.length === 0 ? {} : { workerAliases: aliases }),
		...(solved === undefined ? {} : launcherInputs(outline, summary, solved)),
	};
	return { inputs, reads };
}

/** For the family that prepares the program's modules before the entry runs. */
function launcherInputs(
	outline: ModuleOutline,
	summary: FamilySummary,
	{ factOf, hasFamily, importConditions, programPackages, startup }: SolvedProgram,
): Partial<FamilyInputs> {
	const { program } = startup;
	if (program === undefined)
		return summary.initializesImports
			? { initializers: moduleInitializers(startup.order(), outline.id, hasFamily) }
			: {};
	if (!initializesImports(program, summary)) return {};
	return {
		...namespaceInputs(program, factOf),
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
		if (!record.namespace) continue;
		const target = scope.target(module.id, record);
		if (target !== undefined)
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
	readonly outlines: ReadonlyMap<string, ModuleLinks>;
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
	const launched = launchScope(program);
	for (const outline of program.outlines.values()) {
		if (computedDefer) request(outline.id, true);
		if (program.computedImports) request(outline.id, false);
		for (const { module, deferred } of namespaceRequests(launched, outline))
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
				const source = program.outlines.get(found.module)!;
				const body = familyNamed(source, MODULE_BODY);
				const omitted =
					body !== undefined &&
					omitInitializer(source, body, program.reachedEarly.has(source.id), factOf);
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
	{ members = [] }: FamilySummary,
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
			guarded = changesOwn(owner).has(name) || solved.isChanged(id, name);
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
 * What a family reads of module constants and through its imports, or undefined when that
 * takes something the scope doesn't know yet.
 */
function importedInputs(
	outline: ModuleOutline,
	summary: FamilySummary,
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
	for (const { specifier, name, namespace, deferred, dynamic } of summary.reads) {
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
				...(deferred ? { deferred } : {}),
			});
			continue;
		}
		const found = target === undefined ? undefined : resolveExport(scope, target, name);
		if (!found || found === "ambiguous")
			throw new Error(
				`${outline.id}#${summary.name}: unresolved import ${name} from ${specifier}`,
			);
		const entry = found.interface;
		switch (entry.kind) {
			case "function":
				calls.push({ specifier, imported: name, symbol: entry.symbol });
				break;
			case "host":
				hostReads.push({ specifier, name, slot: entry.slot });
				break;
			case "namespace":
				namespaceReads.push({
					specifier,
					name,
					module: found.module,
					...(entry.deferred ? { deferred: true } : {}),
				});
				break;
			case "state": {
				let fact: ReturnType<typeof factOf>;
				if (entry.definitions !== undefined) {
					if (solved === undefined) return undefined;
					if (!solved.reachedEarly.has(found.module))
						fact = factOf(found.module, found.name);
				}
				if (fact !== undefined)
					constants.push({ specifier, name, value: fact.value, origin: fact.origin });
				else
					moduleReads.push({ specifier, name, symbol: entry.symbol, slot: entry.slot });
				break;
			}
			case "constant": {
				if (solved === undefined) return undefined;
				const fact = factOf(found.module, found.name);
				if (fact === undefined)
					throw new Error(`${outline.id}#${summary.name} reads ${name} without a value`);
				constants.push({ specifier, name, value: fact.value, origin: fact.origin });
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
