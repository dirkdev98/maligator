import type { ImportRecord, ModuleOutline } from "./analyzed-module.ts";
import { byName, exportedNames, walkExport } from "./exports.ts";
import { evaluationOrder, reachedEarly } from "./facts.ts";
import { startsThread } from "./graph.ts";
import type { ExportInterface, ImportResolver } from "./graph.ts";

/**
 * An export as far as the graph goes: whether another module supplies it. What a binding of
 * the module itself becomes, a constant, a function or a cell, follows from the module's
 * placement, and that waits for the graph.
 */
export type LinkExport =
	| Extract<
			ExportInterface,
			{ readonly kind: "host" | "reexport" | "namespace" | "star" | "missing" }
	  >
	| { readonly kind: "local"; readonly ignoresReceiver?: true };

const LOCAL: LinkExport = { kind: "local" };

/** What the graph reads of an export that a module has placed. */
export function linkExport(entry: ExportInterface): LinkExport {
	return entry.kind === "constant" || entry.kind === "function" || entry.kind === "state"
		? "ignoresReceiver" in entry && entry.ignoresReceiver
			? { kind: "local", ignoresReceiver: true }
			: LOCAL
		: entry;
}

/** What some code of a module mentions that only runs when something asks for it. */
export interface ReachUse {
	/** Units of the module itself, as indexes into `ModuleReach.units`. */
	readonly units?: ReadonlyArray<number>;
	/** Imported bindings: the index of the request among the module's imports, and the name. */
	readonly imports?: ReadonlyArray<readonly [request: number, name: string]>;
}

/** A declaration that a module can do without when nothing mentions it. */
export interface ReachUnit extends ReachUse {
	/** The declaration, as its family summaries name it. */
	readonly name: string;
}

/**
 * Which declarations of a module run only when other code mentions them, and what each of
 * them mentions in turn. A module without one keeps every declaration, and counts as
 * mentioning every name that its imports list.
 */
export interface ModuleReach {
	/** What the code mentions that runs whenever the module does. */
	readonly root: ReachUse;
	readonly units: ReadonlyArray<ReachUnit>;
	/** The exports that name a unit: the exported name and the unit's index. */
	readonly exports: ReadonlyArray<readonly [name: string, unit: number]>;
	/**
	 * The unit that evaluates a CommonJS module as an ES module and fills its namespace.
	 * `require` runs the wrapper itself, so only an import mentions it.
	 */
	readonly evaluation?: number;
}

/**
 * What a module tells of the graph before it is placed: the modules it asks for, the names
 * it passes on, and what decides how the graph evaluates. An outline tells the same of a
 * module that was placed already.
 */
export interface ModuleLinks extends Pick<
	ModuleOutline,
	| "imports"
	| "commonJS"
	| "topLevelAwait"
	| "computedImports"
	| "computedDefer"
	| "workerRequests"
	| "nodeWorkers"
	| "reach"
	| "sourceBuiltin"
> {
	/** Without one, the module counts as one that a thread may start. */
	readonly role?: ModuleOutline["role"];
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly interface: LinkExport | ExportInterface;
	}>;
}

/**
 * What of a module decides which declarations of a program no code mentions. Where its
 * requests were written doesn't count.
 */
export interface ReachLinks extends Pick<
	ModuleLinks,
	"role" | "sourceBuiltin" | "reach" | "computedImports" | "computedDefer" | "exports"
> {
	readonly imports: ReadonlyArray<Omit<ImportRecord, "line" | "column">>;
}

/**
 * What sealing a graph reads of a module. It leaves out where the module's requests were
 * written, so that a build can seal a graph from what it kept of modules it doesn't open.
 */
export interface GraphLinks
	extends ReachLinks, Pick<ModuleLinks, "commonJS" | "topLevelAwait"> {}

/** What the sealed graph says of one module, which its placement follows from. */
export interface ModuleGraphFacts {
	/** Whether other code can reach the module before its body has run. */
	readonly reachedEarly: boolean;
	/** The units that nothing mentions, as sorted indexes into `ModuleReach.units`. */
	readonly unreached?: ReadonlyArray<number>;
}

/**
 * Whether the graph reads the same of a module as of the revision before it, as far as that
 * decides which declarations of any module no code mentions. While it does, what the graph
 * said of each module with `before` still holds with `after` in its place. How the module
 * places what it exports doesn't count.
 */
export function mentionsAlike(before: ReachLinks, after: ReachLinks): boolean {
	const told = ({
		imports,
		exports,
		reach,
		computedImports,
		computedDefer,
	}: ReachLinks) =>
		JSON.stringify([
			imports.map((record) => [
				record.specifier,
				// A module with a `reach` says there which of these names its code mentions.
				reach === undefined ? [record.names, record.members] : [],
				record.namespace,
				record.methods,
				record.require !== undefined,
				record.resolveOnly,
				record.dynamic,
				record.phase,
			]),
			exports
				.map(({ name, interface: entry }) => [
					name,
					entry.kind === "local" ? entry : linkExport(entry),
				])
				.sort(([left], [right]) => (left! < right! ? -1 : left! > right! ? 1 : 0)),
			reach,
			computedImports,
			computedDefer,
		]);
	return told(before) === told(after);
}

/** The binding an export leads to; `"ambiguous"` when stars lead to several. */
export type LinkResolution =
	| {
			/** The module that owns the binding, and what that module exports it as. */
			readonly module: string;
			/** Empty for a namespace, which stands for all that `module` exports. */
			readonly exported: string;
			readonly interface: Exclude<
				LinkExport | ExportInterface,
				{ kind: "reexport" | "star" | "missing" }
			>;
	  }
	| "ambiguous"
	| undefined;

/** What follows from the links of a graph's modules alone, found once for one revision. */
export interface SealedGraph {
	readonly entry: string;
	/** Static dependencies precede importers, including subgraphs reached on demand. */
	readonly evaluation: ReadonlyMap<string, number>;
	/** The modules that other code can reach before they have run. */
	readonly reachedEarly: ReadonlySet<string>;
	/** Absence bits, so a consumer skips an analysis that has nothing to find. */
	readonly dynamic: boolean;
	readonly computedImports: boolean;
	readonly commonJS: boolean;
	readonly topLevelAwait: boolean;
	/** Whether static imports form a cycle, which a module that imports itself does too. */
	readonly cyclic: boolean;
	/** The resolver the graph was sealed with, which looks each request up once. */
	readonly resolve: ImportResolver;
	/**
	 * The binding an export names, through re-exports and stars. Each (module, name) is
	 * walked once. Modules that aren't placed don't tell which of their exports share a
	 * binding, so two names of one such module count as the same one.
	 */
	resolveExport(module: string, name: string): LinkResolution;
	/** What the placement of a module follows from. */
	facts(id: string): ModuleGraphFacts;
}

/**
 * Settles a graph whose modules are all known. `keepAll` is for a program that can reach
 * its declarations in ways the links don't tell, so that none of them counts as unreached.
 */
export function sealGraph(
	entry: string,
	modules: ReadonlyMap<string, GraphLinks>,
	resolve: ImportResolver,
	{ keepAll = false }: { readonly keepAll?: boolean } = {},
): SealedGraph {
	const resolveOnce = rememberTargets(resolve);
	let dynamic = false;
	let computedImports = false;
	let commonJS = false;
	let topLevelAwait = false;
	let computedDefer = false;
	for (const module of modules.values()) {
		dynamic ||= module.imports.some((record) => record.dynamic);
		computedImports ||= module.computedImports === true;
		commonJS ||= module.commonJS === true;
		topLevelAwait ||= module.topLevelAwait === true;
		computedDefer ||= module.computedDefer === true;
	}
	const evaluation = evaluationOrder(entry, modules, resolveOnce, true, true);
	const early = reachedEarly({
		outlines: modules,
		evaluation,
		dynamic,
		resolve: resolveOnce,
	});

	const exported = exportWalk(modules, resolveOnce);
	// Such code can name any module of the program, and gets its whole namespace.
	const keepsAll = keepAll || computedImports || computedDefer;
	let unreached: ReadonlyMap<string, ReadonlyArray<number>> | undefined;
	return {
		entry,
		evaluation,
		reachedEarly: early,
		dynamic,
		computedImports,
		commonJS,
		topLevelAwait,
		// Every module of a cycle is reached early, and nothing is without one.
		cyclic: early.size > 0,
		resolve: resolveOnce,
		resolveExport: exported.resolveExport,
		facts(id) {
			unreached ??= keepsAll ? new Map() : unmentioned(modules, resolveOnce, exported);
			const units = unreached.get(id);
			return {
				reachedEarly: early.has(id),
				...(units === undefined ? {} : { unreached: units }),
			};
		},
	};
}

/**
 * Per module the units that no code of the program mentions, of modules that have any. For
 * a graph that is sealed already, of which some modules mention other names than they did:
 * `facts` of a sealed graph says the same of the graph it was sealed with.
 */
export function unreachedUnits(
	modules: ReadonlyMap<string, ReachLinks>,
	resolve: ImportResolver,
	{ keepAll = false }: { readonly keepAll?: boolean } = {},
): ReadonlyMap<string, ReadonlyArray<number>> {
	if (keepAll) return new Map();
	for (const { computedImports, computedDefer } of modules.values())
		if (computedImports || computedDefer) return new Map();
	return unmentioned(modules, resolve, exportWalk(modules, resolve));
}

interface ExportWalk {
	/** Each (module, name) is walked once. */
	readonly resolveExport: SealedGraph["resolveExport"];
	/** Every name that a module exports, those that stars pass on included. */
	readonly namesOf: (module: string) => ReadonlyArray<string>;
}

function exportWalk(
	modules: ReadonlyMap<string, Pick<ModuleLinks, "exports">>,
	resolve: ImportResolver,
): ExportWalk {
	// A build has some modules placed already and others not. Which of them are must not show in
	// what stars lead to, so a placed export counts as one that isn't.
	const linked = new Map<string, ModuleLinks["exports"]>();
	const exportsOf = (id: string) => {
		let exports = linked.get(id);
		if (exports === undefined) {
			exports = modules.get(id)?.exports.map(({ name, interface: entry }) => ({
				name,
				interface: entry.kind === "local" ? entry : linkExport(entry),
			}));
			if (exports !== undefined) linked.set(id, exports);
		}
		return exports;
	};
	const scope = { exportsOf, resolve };
	const resolutions = new Map<string, Map<string, LinkResolution>>();
	return {
		resolveExport(module, name) {
			let known = resolutions.get(module);
			if (known === undefined) {
				known = new Map();
				resolutions.set(module, known);
			}
			if (known.has(name)) return known.get(name);
			const resolution = walkExport(scope, module, name);
			known.set(name, resolution);
			return resolution;
		},
		namesOf: (module) => exportedNames(scope, module),
	};
}

function rememberTargets(resolve: ImportResolver): ImportResolver {
	const targets = new Map<string, Map<string, string | undefined>>();
	return (importer, specifier, resolveOnly) => {
		// These look for a file as `require` does, so the same specifier can lead elsewhere.
		if (resolveOnly) return resolve(importer, specifier, resolveOnly);
		let known = targets.get(importer);
		if (known === undefined) {
			known = new Map();
			targets.set(importer, known);
		}
		if (known.has(specifier)) return known.get(specifier);
		const target = resolve(importer, specifier);
		known.set(specifier, target);
		return target;
	};
}

const exportedUnit = byName(
	({ exports }: ModuleReach) => exports,
	([name]) => name,
);

/** Whether the resolved export has no use for a receiver at the call site. */
export function ignoresNamespaceReceiver(
	found:
		| Pick<NonNullable<Exclude<LinkResolution, "ambiguous">>, "interface">
		| "ambiguous"
		| undefined,
): boolean {
	return (
		found !== undefined &&
		found !== "ambiguous" &&
		"ignoresReceiver" in found.interface &&
		found.interface.ignoresReceiver === true
	);
}

/** Finds what a module exports under a name. */
export type MemberResolver = (
	module: string,
	name: string,
) => Parameters<typeof ignoresNamespaceReceiver>[0];

export function namespaceRequired(
	record: Pick<ImportRecord, "namespace" | "methods">,
	module: string,
	resolveExport: MemberResolver,
): boolean {
	return (
		record.namespace === true ||
		record.methods?.some(
			(name) => !ignoresNamespaceReceiver(resolveExport(module, name)),
		) === true
	);
}

/** The modules whose exports code can get at without naming them. */
function wholeModules(
	modules: ReadonlyMap<string, ReachLinks>,
	resolve: ImportResolver,
	resolveExport: ExportWalk["resolveExport"],
): Set<string> {
	const whole = new Set<string>();
	for (const [id, { role, sourceBuiltin, imports, exports }] of modules) {
		// A thread and `process.getBuiltinModule` find the namespace by the module's name.
		if (role === undefined || startsThread(role) || sourceBuiltin !== undefined)
			whole.add(id);
		for (const record of imports) {
			if (record.resolveOnly) continue;
			const target = resolve(id, record.specifier);
			if (target === undefined) continue;
			if (
				namespaceRequired(record, target, resolveExport) ||
				record.dynamic ||
				record.phase === "defer" ||
				(record.require !== undefined &&
					modules.get(target)?.reach?.evaluation === undefined)
			)
				whole.add(target);
		}
		for (const { interface: entry } of exports) {
			if (entry.kind !== "namespace") continue;
			const target = resolve(id, entry.specifier);
			if (target !== undefined) whole.add(target);
		}
	}
	return whole;
}

function unmentioned(
	modules: ReadonlyMap<string, ReachLinks>,
	resolve: ImportResolver,
	{ resolveExport, namesOf }: ExportWalk,
): ReadonlyMap<string, ReadonlyArray<number>> {
	const reached = new Map<string, Set<number>>();
	const uses: Array<readonly [module: string, use: ReachUse]> = [];
	const reachUnit = (id: string, unit: number) => {
		let units = reached.get(id);
		if (units === undefined) reached.set(id, (units = new Set()));
		if (units.has(unit)) return;
		units.add(unit);
		uses.push([id, modules.get(id)!.reach!.units[unit]!]);
	};
	const reachExport = (module: string, name: string) => {
		const found = resolveExport(module, name);
		// A namespace that an export holds keeps its module whole from the start.
		if (found === undefined || found === "ambiguous") return;
		const reach = modules.get(found.module)?.reach;
		const unit = reach && exportedUnit(reach, found.exported)?.[1];
		if (unit !== undefined) reachUnit(found.module, unit);
	};

	for (const [id, { reach, imports }] of modules) {
		if (reach !== undefined) uses.push([id, reach.root]);
		for (const record of imports) {
			if (record.resolveOnly) continue;
			const target = resolve(id, record.specifier);
			if (target === undefined) continue;
			const evaluation =
				record.require === undefined ? modules.get(target)?.reach?.evaluation : undefined;
			if (evaluation !== undefined) reachUnit(target, evaluation);
			if (reach === undefined) {
				for (const name of record.names) reachExport(target, name);
				for (const name of record.members ?? []) reachExport(target, name);
			}
		}
	}
	for (const id of wholeModules(modules, resolve, resolveExport)) {
		for (const unit of modules.get(id)?.reach?.units.keys() ?? []) reachUnit(id, unit);
		// What it passes on from other modules is part of its namespace too.
		for (const name of namesOf(id)) reachExport(id, name);
	}
	for (const [id, { units = [], imports = [] }] of uses) {
		for (const unit of units) reachUnit(id, unit);
		for (const [request, name] of imports) {
			const target = resolve(id, modules.get(id)!.imports[request]!.specifier);
			if (target !== undefined) reachExport(target, name);
		}
	}

	const unreached = new Map<string, ReadonlyArray<number>>();
	for (const [id, { reach }] of modules) {
		const units = reached.get(id);
		const left = [...(reach?.units.keys() ?? [])].filter((unit) => !units?.has(unit));
		if (left.length > 0) unreached.set(id, left);
	}
	return unreached;
}
