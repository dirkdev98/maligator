import type { ModuleOutline } from "./analyzed-module.ts";
import type { ExportInterface, ImportResolver } from "./graph.ts";
import type { LinkResolution, ModuleLinks } from "./module-graph.ts";
import { HOST_IMPORTS, hostImportSlot, NODE_HOST_NAMESPACE } from "./node-host.ts";
import type { ProgramWork } from "./program-work.ts";

export function bindingKey(moduleId: string, name: string): string {
	return `${moduleId}#${name}`;
}

type ResolvedExport = Exclude<ExportInterface, { kind: "reexport" | "star" | "missing" }>;
export type ExportResolution =
	| { readonly module: string; readonly name: string; readonly interface: ResolvedExport }
	| "ambiguous"
	| undefined;

export type ExportScope = {
	/** The exports of a module of the program; undefined for any other id. */
	exportsOf(moduleId: string): ModuleOutline["exports"] | undefined;
	readonly resolve: ImportResolver;
	/** The outline of a module whose calls may be read; without it they stay unresolved. */
	outlineOf?(moduleId: string): ModuleOutline | undefined;
	/** The modules that store a function under a member name, in an order of their own. */
	storing?(name: string): ReadonlyArray<string>;
	/** Told of each question about a module before it is looked up, found or not. */
	read?(moduleId: string, key: ReadKey): void;
	/** Answers found before; see `ExportMemo` for which scopes may share one. */
	readonly memo?: ExportMemo;
	/** Counts what is done for whoever asks through this scope. */
	readonly work?: ProgramWork;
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
	/** With the modules whose export lists the names come from. */
	readonly names = new Map<
		string,
		{ readonly names: ReadonlyArray<string>; readonly listed: ReadonlyArray<string> }
	>();
}

/**
 * One question about a module: a letter of `Question` and what it asks about. A head keeps
 * these for every module, so they are short.
 */
export type ReadKey = string;

export const Question = {
	/** What a module exports under a name. */
	export: "x",
	/** The descriptor and cell a CommonJS wrapper can certify for a named read. */
	commonJSExport: "C",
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
	/** The functions stored under a member name, whatever object has the member. */
	method: "d",
	/** Where what a call of a function gives comes from. */
	returned: "r",
	/** Which modules store any under a member name, or arrays. It is asked of the `memberId`. */
	storing: "a",
	/** Asked by a module that does, of the same id. No answer depends on it. */
	stores: "b",
	/** What a store or a result can be besides what is known of it, by the path to it. */
	gap: "g",
	/** The private entry of a family. */
	entry: "e",
	/** Which calls can take a copy of a family's body. */
	terms: "t",
	copy: "c",
	/** The parameters of a family that its body for the calls which make a function runs. */
	runs: "u",
	/** That body. */
	runner: "w",
	/** The slots that the objects which it makes keep for names. */
	placements: "l",
	/** The kept layout that a family most likely gets its `this` with. */
	receives: "y",
	/** The calls and classes that decide a family's result next to what it returns itself. */
	origins: "o",
	/** The kinds of what a family returns. */
	kinds: "k",
	/** The kind of the typed array a family most likely returns. */
	view: "v",
	/** What it says of the typed arrays in a place, by the name of that. */
	arrays: "A",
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

/** What questions about a member name of all objects of the program have for a module id. */
export function memberId(name: string): string {
	return `*${name}`;
}

/** The name for `memberId` that stands for typed arrays in a property, by the place of it. */
export function arraysName(place: string): string {
	return `\t${place}`;
}

/** The member name that `id` stands for, unless it is that of a module. */
export function memberName(id: string): string | undefined {
	return id.startsWith("*") ? id.slice(1) : undefined;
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

/** The export that a module lists under a name, which no star is. */
export const explicitExport = byName(
	(entries: ModuleOutline["exports"]) => entries,
	(entry) => (entry.interface.kind === "star" ? undefined : entry.name),
);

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
					entry.ignoresReceiver === true,
				])
			: JSON.stringify(entry);
}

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

/**
 * The names a namespace of `module` could have, before ambiguous ones drop out.
 *
 * No question stands for a list of names, since a star passes on what any module behind it
 * exports. Whoever keeps an answer that rests on the list takes the modules whose exports
 * it lists through `listed`: a module that exports nothing yet is one of them.
 */
export function exportedNames(
	scope: LinkScope & Pick<ExportScope, "memo">,
	module: string,
	listed?: (moduleId: string) => void,
): ReadonlyArray<string> {
	let known = scope.memo?.names.get(module);
	if (known === undefined) {
		const names = new Set<string>();
		const visited = new Set<string>();
		const modules: Array<string> = [];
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
			const entries = scope.exportsOf(id);
			if (entries === undefined) return;
			modules.push(id);
			for (const { name, interface: entry } of entries) {
				if (entry.kind === "star") {
					const target = starTarget(scope, id, entry.specifier);
					if (target !== undefined) collect(target);
				} else if (id === module || name !== "default") names.add(name);
			}
		};
		collect(module);
		known = { names: [...names].sort(), listed: modules };
		scope.memo?.names.set(module, known);
	}
	if (listed !== undefined) for (const id of known.listed) listed(id);
	return known.names;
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
	scope.work?.exportAsked(module, name, known !== undefined);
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
