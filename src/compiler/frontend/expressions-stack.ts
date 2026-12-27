import { grown } from "./columns.ts";

export const ExpressionMode = {
	assignment: 0,
	comma: 1,
	parenthesized: 3,
	constructor: 4,
	heritage: 8,
} as const;

export const ExpressionStage = {
	operand: 0,
	suffix: 1,
	reduce: 2,
	array: 3,
	arguments: 4,
	object: 5,
	template: 6,
} as const;

export const ExpressionResume = {
	group: 1,
	element: 2,
	argument: 3,
	consequent: 4,
	constructor: 5,
	array: 6,
	objectKey: 7,
	objectValue: 8,
	template: 9,
} as const;

/** Reused across nested expressions and across functions in the same parser. */
export class ExpressionStack {
	#words: Int32Array | undefined;
	length = 0;

	at(offset: number): number {
		return this.#words![this.length + offset]!;
	}

	pop(): number {
		return this.#words![--this.length]!;
	}

	push(first: number, second?: number, third?: number, fourth?: number): void {
		const at = this.length;
		const words = this.#reserve(at + 4);
		words[at] = first;
		if (second !== undefined) words[at + 1] = second;
		if (third !== undefined) words[at + 2] = third;
		if (fourth !== undefined) words[at + 3] = fourth;
		this.length =
			at +
			(fourth !== undefined ? 4 : third !== undefined ? 3 : second !== undefined ? 2 : 1);
	}

	#reserve(length: number): Int32Array {
		const words = (this.#words ??= new Int32Array(64));
		return length <= words.length ? words : (this.#words = grown(words, length));
	}
}
