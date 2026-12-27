import { grown } from "./columns.ts";
import {
	encode,
	Header,
	HEADER_LENGTH,
	Local,
	LOCAL_LENGTH,
	MAX_OPERAND,
	OPERATIONS,
	writeConstant,
} from "./hir.ts";
import type { HirOp, SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";

const stackChange = Int8Array.from(OPERATIONS, (operation) =>
	operation === undefined ? 0 : operation.pushes - operation.pops,
);

/** What only the parser knows of a body it finishes. Positions are offsets in the module. */
export interface BodyFacts {
	readonly flags: number;
	readonly parameters: number;
	readonly entry: number;
	readonly end: number;
}

/**
 * Collects the HIR of one function at a time. Its buffers are reused from one function to the
 * next and only grow, so all that a function keeps is the exact range `seal` copies out.
 */
export class BodyWriter {
	readonly #table: NameTable;
	#words = new Int32Array(256);
	#positions = new Int32Array(256);
	#length = 0;
	#locals = new Int32Array(32);
	#localsLength = 0;
	/** The names of the body, by the numbers of the table. */
	#names = new Int32Array(32);
	#namesLength = 0;
	/** By the number of a name in the table: one more than its index in the body, or 0. */
	#nameIndexes = new Int32Array(256);
	readonly #constants: Array<number> = [];
	#start = 0;
	#height = 0;
	#highest = 0;

	constructor(table: NameTable) {
		this.#table = table;
	}

	/** Starts the body of the function `name` at offset `start` of the module. */
	begin(name: number, start: number): void {
		for (let index = 0; index < this.#namesLength; index++)
			this.#nameIndexes[this.#names[index]!] = 0;
		this.#namesLength = 0;
		this.#start = start;
		this.#length = 0;
		this.#localsLength = 0;
		this.#constants.length = 0;
		this.#height = 0;
		this.#highest = 0;
		this.name(name, start);
	}

	/** How many operations the body has so far. */
	get length(): number {
		return this.#length;
	}

	/** Adds an operation at offset `position` of the module. */
	emit(op: HirOp, operand: number, position: number): void {
		const at = this.#length++;
		if (at === this.#words.length) {
			this.#words = grown(this.#words, at + 1);
			this.#positions = grown(this.#positions, at + 1);
		}
		this.#words[at] = encode(op, operand);
		this.#positions[at] = position - this.#start;
		this.#height += stackChange[op]!;
		if (this.#height > this.#highest) this.#highest = this.#height;
	}

	/**
	 * Makes the last operation `op`, once the source after it or around it turns out to use
	 * what it reads in another way. Both leave as much on the stack.
	 */
	flip(op: HirOp, position: number): void {
		const at = this.#length - 1;
		this.#words[at] = encode(op, this.#words[at]! >> 8);
		this.#positions[at] = position - this.#start;
	}

	/** The index in the body of what the table calls `name`, used at `position`. */
	name(name: number, position: number): number {
		if (name >= this.#nameIndexes.length)
			this.#nameIndexes = grown(this.#nameIndexes, name + 1);
		const known = this.#nameIndexes[name]!;
		if (known !== 0) return known - 1;
		const index = this.#namesLength++;
		limit(index, "names", position);
		if (index === this.#names.length) this.#names = grown(this.#names, index + 1);
		this.#names[index] = name;
		this.#nameIndexes[name] = index + 1;
		return index;
	}

	/** Adds a local and returns its slot. */
	local(name: number, position: number): number {
		const at = this.#localsLength;
		const slot = at / LOCAL_LENGTH;
		limit(slot, "bindings", position);
		this.#localsLength += LOCAL_LENGTH;
		if (this.#localsLength > this.#locals.length)
			this.#locals = grown(this.#locals, this.#localsLength);
		this.#locals[at + Local.name] = this.name(name, position);
		this.#locals[at + Local.position] = position - this.#start;
		return slot;
	}

	/** Adds a number that doesn't fit an operand and returns its index. */
	constant(value: number, position: number): number {
		const index = this.#constants.push(value) - 1;
		limit(index, "constants", position);
		return index;
	}

	seal({ flags, parameters, entry, end }: BodyFacts): SealedBody {
		const operations = this.#length;
		const constants = this.#constants.length;
		const body = new Int32Array(
			HEADER_LENGTH +
				2 * operations +
				this.#localsLength +
				this.#namesLength +
				2 * constants,
		);
		body[Header.table] = this.#table.id;
		body[Header.flags] = flags;
		// `begin` adds the function's own name before any other.
		body[Header.name] = 0;
		body[Header.parameters] = parameters;
		body[Header.entry] = entry - this.#start;
		body[Header.length] = end - this.#start;
		body[Header.stack] = this.#highest;
		body[Header.operations] = operations;
		body[Header.locals] = this.#localsLength / LOCAL_LENGTH;
		body[Header.names] = this.#namesLength;
		body[Header.constants] = constants;
		let at = HEADER_LENGTH;
		at = append(body, at, this.#words, operations);
		at = append(body, at, this.#positions, operations);
		at = append(body, at, this.#locals, this.#localsLength);
		at = append(body, at, this.#names, this.#namesLength);
		for (const constant of this.#constants) {
			writeConstant(body, at, constant);
			at += 2;
		}
		return body;
	}
}

/** Rejects a function with so many of something that `index`, its last, fits no operand. */
function limit(index: number, what: string, position: number): void {
	if (index > MAX_OPERAND)
		throw new Rejection(
			"limit",
			`A function can have at most ${MAX_OPERAND + 1} ${what}`,
			position,
			position,
		);
}

/** Copies without the view of `from` that `set` would need. */
function append(to: Int32Array, at: number, from: Int32Array, length: number): number {
	for (let index = 0; index < length; index++) to[at + index] = from[index]!;
	return at + length;
}
