/**
 * What a build may spend on optimizing a function. Every limit is a share of the function
 * as it was lowered or of the calls that ask, so the same source gets the same code
 * whatever else is compiled, in whatever order, and wherever its parts come from.
 */
export interface LimitsProfile {
	/** The looks that a function's optional passes share, by its operations. */
	readonly revisits: Share;
	/** What copies of other functions and guards may add to a function together. */
	readonly growth: Share;
	/**
	 * The largest body that a call gets a copy of, in operations that leave code. A direct
	 * call costs as much as ten: moving the arguments, both frame records, the entry check
	 * and unwinding. A copy saves that whatever its size, so a longer one gains less for the
	 * code it takes, and keeps a call from an entry that would do without its records.
	 */
	readonly copy: number;
	/** The size of an entry for Numbers, in operations of the usual size, per call that asks for it. */
	readonly entry: number;
	/** The same for an entry that returns fields, each call of which makes one small object less. */
	readonly record: number;
	/** The largest callback of an array method that gets a loop at its call, in operations of the usual size. */
	readonly callback: number;
}

interface Share {
	readonly percent: number;
	/** What a small function gets instead. */
	readonly least: number;
	/** What one with a loop gets, which may run what it saves many times. */
	readonly looping: number;
}

export const LIMITS = {
	standard: {
		revisits: { percent: 25, least: 8, looping: 48 },
		growth: { percent: 10, least: 48, looping: 224 },
		copy: 20,
		entry: 8,
		record: 64,
		callback: 24,
	},
	/** Twice as much of everything, to see what a program would gain before `standard` changes. */
	wide: {
		revisits: { percent: 50, least: 16, looping: 96 },
		growth: { percent: 20, least: 96, looping: 448 },
		copy: 40,
		entry: 16,
		record: 128,
		callback: 48,
	},
} as const satisfies Record<string, LimitsProfile>;

export type LimitsName = keyof typeof LIMITS;

export function shareOf(
	{ percent, least, looping }: Share,
	size: number,
	hasLoop = false,
): number {
	return Math.max(hasLoop ? looping : least, Math.floor((size * percent) / 100));
}

/** Operations, operand occurrences and revisits a family contract may examine. */
export const CONTRACT_WORK = 32_768;
/** A checked contract can examine the same edges in the opposite direction. */
export const CONTRACT_CHECK_WORK = CONTRACT_WORK * 8;
/** Context values visited to connect one access to its allocations. */
export const CONTEXT_ROOT_WORK = 64;
/** Work for solving context kinds across one declaration. */
export const CONTEXT_KIND_WORK = 32_768;
