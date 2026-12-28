/** What lowering did, to see how much of the work the facts of the HIR save. */
export interface FamilyWork {
	families: number;
	/** Reads of a binding that found its only value, without a search through the blocks. */
	directReads: number;
	/** Reads of a variable, which the builder looks up. */
	builderReads: number;
	/** Functions whose locals were searched for those that have a value from the start. */
	hoistSearches: number;
	/** Functions whose locals can't have any of those. */
	skippedHoistSearches: number;
}

export function newWork(): FamilyWork {
	return {
		families: 0,
		directReads: 0,
		builderReads: 0,
		hoistSearches: 0,
		skippedHoistSearches: 0,
	};
}

export function addWork(to: FamilyWork, work: Readonly<FamilyWork>): void {
	to.families += work.families;
	to.directReads += work.directReads;
	to.builderReads += work.builderReads;
	to.hoistSearches += work.hoistSearches;
	to.skippedHoistSearches += work.skippedHoistSearches;
}

/** What came of the families that an earlier build of the session had, or that a caller asks for. */
export interface FamilyReuseWork {
	summaryHits: number;
	ssaReused: number;
	positionRebases: number;
	ssaBuilds: number;
	reconstructed: number;
	declarationsReused: number;
	evictions: number;
	retainedBytes: number;
	/** By what differs from the earlier family of the same name, if there is one. */
	readonly misses: Record<
		"missing" | "body" | "dependencies" | "optimization" | "placement",
		number
	>;
}

export function newReuseWork(): FamilyReuseWork {
	return {
		summaryHits: 0,
		ssaReused: 0,
		positionRebases: 0,
		ssaBuilds: 0,
		reconstructed: 0,
		declarationsReused: 0,
		evictions: 0,
		retainedBytes: 0,
		misses: { missing: 0, body: 0, dependencies: 0, optimization: 0, placement: 0 },
	};
}

export function addReuseWork(to: FamilyReuseWork, work: Readonly<FamilyReuseWork>): void {
	const { misses, ...counts } = work;
	for (const key of Object.keys(counts) as Array<keyof typeof counts>)
		to[key] += counts[key];
	for (const reason of Object.keys(misses) as Array<keyof typeof misses>)
		to.misses[reason] += misses[reason];
}
