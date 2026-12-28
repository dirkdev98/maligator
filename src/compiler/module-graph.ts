import type { ModuleOutline } from "./analyzed-module.ts";
import type { ExportInterface } from "./graph.ts";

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
	| { readonly kind: "local" };

const LOCAL: LinkExport = { kind: "local" };

/** What the graph reads of an export that a module has placed. */
export function linkExport(entry: ExportInterface): LinkExport {
	return entry.kind === "constant" || entry.kind === "function" || entry.kind === "state"
		? LOCAL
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
> {
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly interface: LinkExport | ExportInterface;
	}>;
}

/** What the sealed graph says of one module, which its placement follows from. */
export interface ModuleGraphFacts {
	/** Whether other code can reach the module before its body has run. */
	readonly reachedEarly: boolean;
	/** The units that nothing mentions, as sorted indexes into `ModuleReach.units`. */
	readonly unreached?: ReadonlyArray<number>;
}
