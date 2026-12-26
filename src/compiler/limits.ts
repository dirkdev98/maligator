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
		growth: { percent: 10, least: 24, looping: 56 },
		entry: 8,
		record: 64,
		callback: 12,
	},
	/** Twice as much of everything, to see what a program would gain before `standard` changes. */
	wide: {
		revisits: { percent: 50, least: 16, looping: 96 },
		growth: { percent: 20, least: 48, looping: 112 },
		entry: 16,
		record: 128,
		callback: 24,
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
