import type { ConsumedResult } from "./calls.ts";

/**
 * How often the program level does its work. A number about distinct things next to one about
 * all of them tells what an index or a memo for the whole program could save.
 */
export interface ProgramCounts {
	/** Times that the result of a callee was followed for a request. */
	resultFacts: number;
	/** Those with another callee, or for another part of its result, than any before. */
	distinctResultFacts: number;
	/** Times that an export of a placed module was asked for. */
	exportQuestions: number;
	/** Those that no `ExportMemo` answered. */
	exportWalks: number;
	/** The exports asked for, by module and name. */
	distinctExports: number;
	/** Outlines that got a view, each one once per thread. */
	outlineIndexes: number;
	/** The families of those outlines. */
	indexedFamilies: number;
	/** Families that searches for the global object read. */
	reachFamilies: number;
	/** Those that recorded a flow. */
	reachFlows: number;
	/** Private entries among those with a flow, which repeats that of their function. */
	reachEntryFlows: number;
	/** Reads resolved to find those that come before their constant. */
	checkedReads: number;
	/** Those of a constant of the same module, which no other read can come before. */
	checkedOwnReads: number;
}

/**
 * Counts for a traced build. Whoever does the work gets one from its scope or its caller, and
 * goes without when there is none.
 */
export class ProgramWork {
	readonly counts: ProgramCounts = {
		resultFacts: 0,
		distinctResultFacts: 0,
		exportQuestions: 0,
		exportWalks: 0,
		distinctExports: 0,
		outlineIndexes: 0,
		indexedFamilies: 0,
		reachFamilies: 0,
		reachFlows: 0,
		reachEntryFlows: 0,
		checkedReads: 0,
		checkedOwnReads: 0,
	};
	readonly #results = new Set<string>();
	readonly #exports = new Set<string>();

	resultFollowed(
		module: string,
		family: string,
		{ kinds, fields, others }: ConsumedResult,
	): void {
		this.counts.resultFacts++;
		this.#results.add(JSON.stringify([module, family, kinds, fields, others]));
		this.counts.distinctResultFacts = this.#results.size;
	}

	exportAsked(module: string, name: string, isKnown: boolean): void {
		this.counts.exportQuestions++;
		if (!isKnown) this.counts.exportWalks++;
		this.#exports.add(`${module}\n${name}`);
		this.counts.distinctExports = this.#exports.size;
	}

	indexed(families: number): void {
		this.counts.outlineIndexes++;
		this.counts.indexedFamilies += families;
	}
}
