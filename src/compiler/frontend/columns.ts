/** A copy of `column` with room for at least `length` entries, so that appending stays linear. */
export function grown(column: Int32Array, length: number): Int32Array<ArrayBuffer> {
	const larger = new Int32Array(Math.max(length, 2 * column.length));
	larger.set(column);
	return larger;
}

/**
 * The state that open guesses of the parser may have to go back to. Whoever has such state
 * pushes it as integers when a guess starts and pops it in reverse when the guess fails, so
 * guesses nest. One that holds sets `length` back to what it was before.
 */
export class Checkpoints {
	#slots = new Int32Array(64);
	length = 0;

	push(value: number): void {
		if (this.length === this.#slots.length)
			this.#slots = grown(this.#slots, this.length + 1);
		this.#slots[this.length++] = value;
	}

	pop(): number {
		return this.#slots[--this.length]!;
	}
}
