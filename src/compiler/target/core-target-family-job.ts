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
