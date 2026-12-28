/** A copy of `column` with room for at least `length` entries, so that appending stays linear. */
export function grown(column: Int32Array, length: number): Int32Array<ArrayBuffer> {
	const larger = new Int32Array(Math.max(length, 2 * column.length));
	larger.set(column);
	return larger;
}

/**
 * A list of integers that keeps its room when it gets shorter. An array gives that back, by a call
 * that costs more than all the rest of what the short lists of a parse are for. It is a plain
 * object with functions, as a native build calls those directly and has its fields in it.
 */
export interface Integers {
	/** What is there from `length` on is left over. */
	values: Int32Array<ArrayBuffer>;
	length: number;
	/** How many entries `values` can have. */
	room: number;
}

/** How many entries `pushTo` adds at most. */
const PUSHED = 4;
const FIRST_ROOM = 16;

export function newIntegers(): Integers {
	return { values: new Int32Array(FIRST_ROOM), length: 0, room: FIRST_ROOM };
}

export function pushTo(
	list: Integers,
	first: number,
	second?: number,
	third?: number,
	fourth?: number,
): void {
	const at = list.length;
	if (at + PUSHED > list.room) makeRoom(list, at + PUSHED);
	const { values } = list;
	values[at] = first;
	list.length = at + 1;
	if (second === undefined) return;
	values[at + 1] = second;
	list.length = at + 2;
	if (third === undefined) return;
	values[at + 2] = third;
	list.length = at + 3;
	if (fourth === undefined) return;
	values[at + 3] = fourth;
	list.length = at + 4;
}

function makeRoom(list: Integers, length: number): void {
	list.values = grown(list.values, length);
	list.room = list.values.length;
}

/** Makes room for `count` more and returns where the first one goes. */
export function extend(list: Integers, count: number): number {
	const at = list.length;
	const length = at + count;
	if (length > list.room) makeRoom(list, length);
	list.length = length;
	return at;
}

export function popFrom(list: Integers): number {
	const at = list.length - 1;
	list.length = at;
	return list.values[at]!;
}

/** Takes the last `count` off and returns where they are, which holds until the next `pushTo`. */
export function dropFrom(list: Integers, count: number): number {
	const at = list.length - count;
	list.length = at;
	return at;
}

/** A copy of what is in it. */
export function copyOf(list: Integers): Int32Array<ArrayBuffer> {
	return list.values.slice(0, list.length);
}

/** The entry that is `offset` before the end, which there has to be. */
export function lastOf(list: Integers, offset = 1): number {
	return list.values[list.length - offset]!;
}

/**
 * The state that open guesses of the parser may have to go back to. Whoever has such state
 * pushes it as integers when a guess starts and pops it in reverse when the guess fails, so
 * guesses nest. One that holds sets `length` back to what it was before.
 */
export type Checkpoints = Integers;

/** How many words the first room of a parse has at least, and any room at most, but for one body. */
const SMALL_ROOM = 256;
const LARGE_ROOM = 1 << 15;

/**
 * Has the bodies of one parse next to each other in memory, as an array with memory of its own
 * costs more to make than what most bodies have in them.
 */
export class BodyRoom {
	#words = NO_WORDS;
	#used = 0;
	#size: number;

	/** `expected` is how many words there will be, as far as anyone can tell. */
	constructor(expected: number) {
		this.#size = Math.min(Math.max(expected, SMALL_ROOM), LARGE_ROOM);
	}

	/** An array of `length`, all of which the caller writes. */
	take(length: number): Int32Array<ArrayBuffer> {
		let at = this.#used;
		if (at + length > this.#words.length) {
			this.#words = new Int32Array(Math.max(length, this.#size));
			this.#size = Math.min(2 * this.#size, LARGE_ROOM);
			at = 0;
		}
		this.#used = at + length;
		return new Int32Array(this.#words.buffer, at * Int32Array.BYTES_PER_ELEMENT, length);
	}

	/** Takes back the last array of `length`, which nothing goes on to use. */
	giveBack(length: number): void {
		this.#used -= length;
	}
}

const NO_WORDS = new Int32Array(0);
