/**
 * Pass/fail rules of the early workload checks. Every limit restates a budget or
 * requirement (`source`) from the new-compiler requirements; change it there first.
 */

export type Bound = "max" | "min" | "equal";

export interface Criterion {
	readonly workload: string;
	readonly id: string;
	readonly source: string;
	readonly rule: string;
	readonly limit: number;
	readonly bound: Bound;
	readonly unit: string;
}

export interface Verdict extends Criterion {
	readonly value: number;
	readonly pass: boolean;
	readonly detail?: Readonly<Record<string, unknown>>;
}

export const LIMITS = {
	/** B1: two functions, normal dispatch, from command start. */
	tinyThroughRecordsMs: 25,
	tinyThroughPublicationMs: 100,
	/** B4: four slots against one on the wide graph, through records. */
	wideSpeedupAt4: 2.8,
	/** B4: compiler CPU at four slots against one. */
	cpuRatioAt4: 1.15,
	/** B4: exclusive coordinator work at four slots. */
	coordinatorMs: 200,
	/** B4: copy and codec CPU as a share of compiler CPU at four slots. */
	transportShare: 0.05,
	/** B4: a 4x increase in independent work, after the empty process. */
	growthFactor: 5,
	/** B4: what default scheduling may add to tiny or skewed programs. */
	schedulingShare: 0.05,
	schedulingMs: 2,
} as const;

export function judge(
	criterion: Criterion,
	value: number,
	detail?: Readonly<Record<string, unknown>>,
): Verdict {
	const pass =
		Number.isFinite(value) &&
		(criterion.bound === "max"
			? value <= criterion.limit
			: criterion.bound === "min"
				? value >= criterion.limit
				: value === criterion.limit);
	return { ...criterion, value, pass, ...(detail === undefined ? {} : { detail }) };
}

/** B4: default scheduling may add 5% or 2 ms over in-process execution, whichever is larger. */
export function schedulingAllowanceMs(inProcessMs: number): number {
	return Math.max(LIMITS.schedulingMs, LIMITS.schedulingShare * inProcessMs);
}

/**
 * Cost growth between two sizes of the same workload once the fixed cost of an
 * empty program is removed from both, so startup cannot hide superlinear work.
 */
export function growthRatio(small: number, large: number, empty: number): number {
	return (large - empty) / (small - empty);
}
