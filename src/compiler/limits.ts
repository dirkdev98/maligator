/**
 * What a build may spend on optimizing a function. Every limit is a share of the function
 * as it was lowered or of the calls that ask, so the same source gets the same code
 * whatever else is compiled, in whatever order, and wherever its parts come from.
 */
export interface LimitsProfile {
	/** The looks that a function's optional passes share, by its operations. */
	readonly revisits: Share;
	/**
	 * The looks that the objects which only some paths need get. Few functions have any, and
	 * each of those stops making one that a loop or a caller may ask for many times.
	 */
	readonly late: Share;
	/** What copies of other functions and guards may add to a function together. */
	readonly growth: Share;
	/**
	 * How much of that the versions of loops with guards in front of them may take. A copied body
	 * saves its call wherever it is, but a version replaces a loop that had its integers in
	 * registers, and a larger one loses more by that than its guards save.
	 */
	readonly versions: Share;
	/**
	 * The largest body that a call which a loop repeats gets a copy of, in operations that
	 * leave code. A copy saves the same whatever its size, so a longer one gains less for the
	 * code it takes, and keeps a call from an entry that would do without its records.
	 */
	readonly copy: number;
	/**
	 * The same for any other call. A direct call costs as much as ten operations: moving the
	 * arguments, the frame, the entry check and unwinding.
	 */
	readonly copyOnce: number;
	/**
	 * How many bytes such a copy may add when it computes with values that can be anything.
	 * Each of those steps converts its operands on a path of its own, and enough of them get
	 * their function a second version for when the values are Numbers.
	 */
	readonly copyConverting: number;
	/**
	 * How many bytes a copy that lacks paths of its function may add where a loop repeats the
	 * call. The call stays next to it, so such a copy never makes its caller shorter.
	 */
	readonly copyPartial: number;
	/** The same for any other call. */
	readonly copyPartialOnce: number;
	/**
	 * The largest body with calls of its own that any call gets a copy of, in operations that
	 * leave code. Those calls cost the same in either place, so it only saves the one that it
	 * replaces.
	 */
	readonly calling: number;
	/**
	 * The same for a constructor whose object a loop works on. The fields of the object can only
	 * be values in the loop when it is made in the function that has the loop.
	 */
	readonly filling: number;
	/**
	 * The longest copy of such a loop that has the fields as values, in operations. Each access
	 * in it costs next to nothing, but the loop as it was stays for what needs the object.
	 */
	readonly keepingFields: number;
	/**
	 * The same for a body that can return without those calls, where a loop repeats the call
	 * of it. It then saves most of what it takes, like one that makes none.
	 */
	readonly callingSeldom: number;
	/** The same for any other call of such a body. */
	readonly callingSeldomOnce: number;
	/** The size of an entry for Numbers, in operations of the usual size, per call that asks for it. */
	readonly entry: number;
	/** The same for an entry that returns fields, each call of which makes one small object less. */
	readonly record: number;
	/**
	 * The largest function that runs in a call which passes it a function of its own to run, in
	 * operations that leave code. The caller then makes no object for that, nor for what it
	 * captures when its body runs there as well.
	 */
	readonly running: number;
	/**
	 * What such functions and those that they run may add to a function together, in operations.
	 * It is the same for a function of any size: more of them add code without a gain in speed.
	 */
	readonly runningGrowth: number;
	/**
	 * The largest function of a declaration that runs in the ones that call it, in operations
	 * of the usual size. A certain call takes few itself, and most calls run too seldom to
	 * give back what compiling a longer body once more costs.
	 */
	readonly placed: number;
	/** The same for a call that a loop repeats. */
	readonly repeated: number;
	/** The same for the callback of an array method, which gets the loop with it. */
	readonly callback: number;
	/** The same, in all operations, for a function that has one call and no other use. */
	readonly moved: number;
}

export interface Share {
	readonly percent: number;
	/** What a small function gets instead. */
	readonly least: number;
	/** What one with a loop gets, which may run what it saves many times. */
	readonly looping: number;
}

const STANDARD: LimitsProfile = {
	revisits: { percent: 25, least: 8, looping: 64 },
	late: { percent: 400, least: 192, looping: 1024 },
	growth: { percent: 10, least: 96, looping: 896 },
	versions: { percent: 10, least: 48, looping: 224 },
	copy: 60,
	copyOnce: 10,
	copyConverting: 650,
	copyPartial: 1300,
	copyPartialOnce: 580,
	calling: 3,
	filling: 12,
	keepingFields: 640,
	callingSeldom: 32,
	callingSeldomOnce: 12,
	entry: 8,
	record: 64,
	running: 24,
	runningGrowth: 48,
	placed: 8,
	repeated: 32,
	callback: 48,
	moved: 400,
};

export const LIMITS = {
	standard: STANDARD,
	/** Every function runs where a call reaches it, to look at calls and at what placing gains. */
	apart: { ...STANDARD, placed: 0, repeated: 0, callback: 0, moved: 0 },
	/** Twice as much of everything, to see what a program would gain before `standard` changes. */
	wide: {
		revisits: { percent: 50, least: 16, looping: 128 },
		late: { percent: 800, least: 384, looping: 2048 },
		growth: { percent: 20, least: 192, looping: 1792 },
		versions: { percent: 20, least: 96, looping: 448 },
		copy: 120,
		copyOnce: 20,
		copyConverting: 1300,
		copyPartial: 2600,
		copyPartialOnce: 1160,
		calling: 6,
		filling: 24,
		keepingFields: 1280,
		callingSeldom: 64,
		callingSeldomOnce: 24,
		entry: 16,
		record: 128,
		running: 48,
		runningGrowth: 96,
		placed: 16,
		repeated: 64,
		callback: 96,
		moved: 800,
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

/**
 * How many bodies deep the calls in copied bodies get copies themselves. Functions that call
 * each other have no last one.
 */
export const CALLING_DEPTH = 1;
/** The same for the getters that a read runs, whose bodies read others of the object. */
export const GETTER_DEPTH = 2;

/** Operations, operand occurrences and revisits a family contract may examine. */
export const CONTRACT_WORK = 32_768;
/** A checked contract can examine the same edges in the opposite direction. */
export const CONTRACT_CHECK_WORK = CONTRACT_WORK * 8;
/** Context values visited to connect one access to its allocations. */
export const CONTEXT_ROOT_WORK = 64;
/** Work for solving context kinds across one declaration. */
export const CONTEXT_KIND_WORK = 32_768;
