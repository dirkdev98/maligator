/** A copy of `column` with room for at least `length` entries, so that appending stays linear. */
export function grown(column: Int32Array, length: number): Int32Array<ArrayBuffer> {
	const larger = new Int32Array(Math.max(length, 2 * column.length));
	larger.set(column);
	return larger;
}

/**
 * A list of integers that keeps its room when it gets shorter. An array gives that back, by a call
 * that costs more than all the rest of what the short lists of a parse are for.
 */
export class Integers {
	/** What is there from `length` on is left over. */
	values: Int32Array<ArrayBuffer> = new Int32Array(16);
	length = 0;

	push(value: number): void {
		const at = this.length++;
		if (at === this.values.length) this.values = grown(this.values, at + 1);
		this.values[at] = value;
	}

	/** Makes room for `count` more and returns where the first one goes. */
	extend(count: number): number {
		const at = this.length;
		this.length = at + count;
		if (this.length > this.values.length) this.values = grown(this.values, this.length);
		return at;
	}

	pop(): number {
		return this.values[--this.length]!;
	}

	/** Takes the last `count` off and returns where they are, which holds until the next `push`. */
	drop(count: number): number {
		return (this.length -= count);
	}

	/** A copy of what is in it. */
	copy(): Int32Array<ArrayBuffer> {
		return this.values.slice(0, this.length);
	}

	/** The entry that is `offset` before the end, which there has to be. */
	last(offset = 1): number {
		return this.values[this.length - offset]!;
	}
}

/**
 * The state that open guesses of the parser may have to go back to. Whoever has such state
 * pushes it as integers when a guess starts and pops it in reverse when the guess fails, so
 * guesses nest. One that holds sets `length` back to what it was before.
 */
export class Checkpoints extends Integers {}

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
