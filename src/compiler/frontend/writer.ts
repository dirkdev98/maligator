import { grown } from "./columns.ts";
import {
	encode,
	encodeLocalName,
	Header,
	HEADER_LENGTH,
	HirOp,
	Local,
	LOCAL_LENGTH,
	LocalKind,
	localKindOf,
	MAX_OPERAND,
	OPERATIONS,
	popsOf,
	writeConstant,
} from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";

const fixedChange = Int8Array.from(OPERATIONS, (operation) =>
	operation === undefined ? 0 : operation.pushes - operation.pops,
);
const takesArguments = OPERATIONS.map(
	(operation) => operation !== undefined && popsOf(operation, 1) !== operation.pops,
);

/** By how much an operation makes the operand stack higher. */
function stackChange(op: number, operand: number): number {
	return takesArguments[op]! ? fixedChange[op]! - operand : fixedChange[op]!;
}

function popsAt(word: number): number {
	return popsOf(OPERATIONS[word & 0xff]!, word >> 8);
}

/** What only the parser knows of a body it finishes. Positions are offsets in the module. */
export interface BodyFacts {
	readonly flags: number;
	readonly parameters: number;
	readonly entry: number;
	readonly end: number;
	/** How many functions are written in it. */
	readonly functions: number;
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
	/** By outer slot: the index in the body of its name. */
	#outers = new Int32Array(32);
	#outersLength = 0;
	/** The names of the body, by the numbers of the table. */
	#names = new Int32Array(32);
	#namesLength = 0;
	/** By the number of a name in the table: one more than its index in the body, or 0. */
	#nameIndexes = new Int32Array(256);
	readonly #constants: Array<number> = [];
	/** The operations that started the open regions, innermost last. */
	readonly #regions: Array<number> = [];
	/** The operation that started the region that ended last. */
	#endedRegion = 0;
	#start = 0;
	#height = 0;
	#highest = 0;
	/** The operation that made the stack as high as `#highest`, unless that was taken back. */
	#highestAt = -1;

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
		this.#outersLength = 0;
		this.#constants.length = 0;
		this.#regions.length = 0;
		this.#height = 0;
		this.#highest = 0;
		this.#highestAt = -1;
		this.name(name, start);
	}

	/** Where the function starts, as an offset in the module. */
	get start(): number {
		return this.#start;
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
		this.#height += stackChange(op, operand);
		if (this.#height > this.#highest) {
			this.#highest = this.#height;
			this.#highestAt = at;
		}
	}

	/** Starts a region with an operation at offset `position` of the module. */
	open(op: HirOp, position: number): void {
		this.#regions.push(this.#length);
		this.emit(op, 0, position);
	}

	/** Ends the innermost region, by default at the position where it started. */
	close(op: HirOp, position = this.#regionPosition(), operand = 0): void {
		const start = this.#regions.pop()!;
		const span = this.#length - start;
		limit(span, "operations", position);
		this.settle(start, span);
		this.#endedRegion = start;
		this.emit(op, operand, position);
	}

	/** Ends the innermost region with the start of another one at the same position. */
	turn(op: HirOp): void {
		this.close(op);
		this.#regions.push(this.#length - 1);
	}

	/** Takes back the last operation, which ended a region, to end that in another way. */
	reopen(): void {
		this.takeBack();
		this.#regions.push(this.#endedRegion);
	}

	#regionPosition(): number {
		return this.position(this.#regions.at(-1)!);
	}

	/**
	 * Makes the last operation `op` with the same operand, once the source after it or around
	 * it turns out to use what it reads in another way.
	 */
	flip(op: HirOp, position: number): void {
		const operand = this.takeBack();
		this.emit(op, operand, position);
	}

	/**
	 * Takes the last operation off again, and returns its operand. For a reference that isn't
	 * read, where the operation that stores to it says all that there is to say.
	 */
	takeBack(): number {
		const word = this.#words[--this.#length]!;
		if (this.#length === this.#highestAt) {
			// No operation adds more than one value.
			this.#highest--;
			this.#highestAt = -1;
		}
		this.#height -= stackChange(word & 0xff, word >> 8);
		return word >> 8;
	}

	/** The first of the operations that give the one at index `at` its value, or that itself. */
	startOf(at: number): number {
		let first = at;
		for (let missing = popsAt(this.#words[first]!); missing > 0;) {
			const word = this.#words[--first]!;
			missing = Math.max(missing - OPERATIONS[word & 0xff]!.pushes, 0) + popsAt(word);
		}
		while (first > 0 && this.op(first - 1) === HirOp.Link) first--;
		return first;
	}

	op(at: number): number {
		return this.#words[at]! & 0xff;
	}

	/** The operand of the operation at index `at`. */
	operand(at: number): number {
		return this.#words[at]! >> 8;
	}

	/** Where the operation at index `at` is, as an offset in the module. */
	position(at: number): number {
		return this.#positions[at]! + this.#start;
	}

	/** Gives the operation at index `at` another operand, and returns the one it had. */
	settle(at: number, operand: number): number {
		const word = this.#words[at]!;
		this.#words[at] = encode((word & 0xff) as HirOp, operand);
		return word >> 8;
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

	/**
	 * Adds a local of the scope that starts at `scope` and returns its slot. The parameters have
	 * to come first, and the name that a function expression has for itself last.
	 */
	local(name: number, kind: LocalKind, position: number, scope: number): number {
		const at = this.#localsLength;
		const slot = at / LOCAL_LENGTH;
		limit(slot, "bindings", position);
		this.#localsLength += LOCAL_LENGTH;
		if (this.#localsLength > this.#locals.length)
			this.#locals = grown(this.#locals, this.#localsLength);
		this.#locals[at + Local.name] = encodeLocalName(this.name(name, position), kind);
		this.#locals[at + Local.position] = position - this.#start;
		this.#locals[at + Local.scope] = scope - this.#start;
		return slot;
	}

	localKind(slot: number): number {
		return localKindOf(this.#locals[slot * LOCAL_LENGTH + Local.name]!);
	}

	/** Makes the function that has the local a `var` too, which is at `position`. */
	becomeVariable(slot: number, position: number): void {
		const at = slot * LOCAL_LENGTH;
		const name = this.#locals[at + Local.name]!;
		this.#locals[at + Local.name] = name - localKindOf(name) + LocalKind.variable;
		this.#locals[at + Local.position] = position - this.#start;
	}

	/**
	 * Adds a slot for a name from outside the function, used at `position`. Returns the operand
	 * of the operations on it.
	 */
	outer(name: number, position: number): number {
		const slot = this.#outersLength++;
		limit(slot, "outer names", position);
		if (slot === this.#outers.length) this.#outers = grown(this.#outers, slot + 1);
		this.#outers[slot] = this.name(name, position);
		return ~slot;
	}

	/** Adds a number that doesn't fit an operand and returns its index. */
	constant(value: number, position: number): number {
		const index = this.#constants.push(value) - 1;
		limit(index, "constants", position);
		return index;
	}

	seal({ flags, parameters, entry, end, functions }: BodyFacts): SealedBody {
		const operations = this.#length;
		const constants = this.#constants.length;
		const body = new Int32Array(
			HEADER_LENGTH +
				2 * operations +
				this.#localsLength +
				this.#outersLength +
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
		body[Header.outers] = this.#outersLength;
		body[Header.names] = this.#namesLength;
		body[Header.constants] = constants;
		body[Header.functions] = functions;
		let at = HEADER_LENGTH;
		at = append(body, at, this.#words, operations);
		at = append(body, at, this.#positions, operations);
		at = append(body, at, this.#locals, this.#localsLength);
		at = append(body, at, this.#outers, this.#outersLength);
		at = append(body, at, this.#names, this.#namesLength);
		for (const constant of this.#constants) {
			writeConstant(body, at, constant);
			at += 2;
		}
		return body;
	}
}

/** Rejects a function with so many of something that `index`, its last, fits no operand. */
export function limit(index: number, what: string, position: number): void {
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
