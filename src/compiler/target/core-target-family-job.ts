/**
 * Runs one job per function family: preparing its Core function for both targets, or
 * lowering it to one. A job reads only its family's inputs and the frozen shared tables
 * and writes nothing another job reads, and the owner joins results by function index, so
 * a schedule changes cost and never output.
 */
export interface CoreTargetFamilySchedule {
	/** Runs `job` once for every function index below `count`; results align with indices. */
	run<T>(count: number, job: (functionIndex: number) => T): Array<T>;
}

/** Runs family jobs in function order on the owner. */
export const serialCoreTargetFamilySchedule: CoreTargetFamilySchedule = {
	run<T>(count: number, job: (functionIndex: number) => T): Array<T> {
		const results = new Array<T>(count);
		for (let index = 0; index < count; index++) results[index] = job(index);
		return results;
	},
};

/**
 * Runs family jobs in the order `permutation` gives and joins them in function order.
 * Tests use it to prove that the join, not execution order, decides the output.
 */
export function permutedCoreTargetFamilySchedule(
	permutation: (count: number) => ReadonlyArray<number>,
): CoreTargetFamilySchedule {
	return {
		run<T>(count: number, job: (functionIndex: number) => T): Array<T> {
			const order = permutation(count);
			if (
				order.length !== count ||
				new Set(order).size !== count ||
				order.some((index) => !Number.isInteger(index) || index < 0 || index >= count)
			)
				throw new Error("Core target family schedule must run every family once");
			const results = new Array<T>(count);
			for (const index of order) results[index] = job(index);
			return results;
		},
	};
}

/** A seeded Fisher-Yates permutation of the families. */
export function shuffledCoreTargetFamilySchedule(seed: number): CoreTargetFamilySchedule {
	return permutedCoreTargetFamilySchedule((count) => {
		const order = Array.from({ length: count }, (_, index) => index);
		let state = seed >>> 0 || 1;
		for (let index = count - 1; index > 0; index--) {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			state >>>= 0;
			const other = state % (index + 1);
			[order[index], order[other]] = [order[other]!, order[index]!];
		}
		return order;
	});
}
