import { grown, Integers } from "./columns.ts";
import type { BodyRoom } from "./columns.ts";
import {
	ASSIGNED_LOCAL,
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
	Outer,
	OUTER_LENGTH,
	popsOf,
	writeConstant,
} from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";

const fixedChange = Int8Array.from(OPERATIONS, (operation) =>
	operation === undefined ? 0 : operation.pushes - operation.pops,
);
/** All bits of the operand of an operation that pops as many values as that says, or none. */
const ARGUMENTS = Int8Array.from(OPERATIONS, (operation) =>
	operation !== undefined && popsOf(operation, 1) !== operation.pops ? -1 : 0,
);

/** By how much an operation makes the operand stack higher. */
function stackChange(op: number, operand: number): number {
	return fixedChange[op]! - (ARGUMENTS[op]! & operand);
}

const NO_PLAN: ReadonlyArray<number> = [];

/** What only the parser knows of a body it finishes. Positions are offsets in the module. */
interface BodyFacts {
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
	#table: NameTable;
	#room: BodyRoom | undefined;
	#words = new Int32Array(256);
	#positions = new Int32Array(256);
	#wide: Map<number, number> | undefined;
	#length = 0;
	#locals = new Int32Array(32);
	#localsLength = 0;
	/** The names from outside the function, and after them those that it only mentions. */
	#outers = new Int32Array(32);
	#outersLength = 0;
	#mentions = 0;
	#plan: ReadonlyArray<number> = NO_PLAN;
	/** Per name of the body: its number in the table, above whether an identifier spells it. */
	#names = new Int32Array(32);
	#namesLength = 0;
	/** By hash of the table name: one more than its index in the body, or 0. */
	#nameIndexes = new Int32Array(64);
	/** Per name of the body: where that index is. */
	#nameSlots = new Int32Array(32);
	readonly #constants: Array<number> = [];
	/** The operations that started the open regions, innermost last. */
	readonly #regions = new Integers();
	/** The operation that started the region that ended last. */
	#endedRegion = 0;
	/** The start of a pattern, indexed by its source marker or its closing operation. */
	#patternStarts: Map<number, number> | undefined;
	#start = 0;
	#height = 0;
	#highest = 0;
	/** Operation and previous height for each increase of the maximum. */
	readonly #peaks = new Integers();

	constructor(table: NameTable) {
		this.#table = table;
	}

	/** Has the bodies from here on have their names in `table`, and be in `room` if there is one. */
	attach(table: NameTable, room?: BodyRoom): void {
		this.#table = table;
		this.#room = room;
	}

	/** How many operations it has room for. */
	get size(): number {
		return this.#words.length;
	}

	/** Starts the body of the function `name` at offset `start` of the module. */
	begin(name: number, start: number): void {
		if (this.#nameIndexes.length > 256) this.#nameIndexes = new Int32Array(64);
		else
			for (let index = 0; index < this.#namesLength; index++)
				this.#nameIndexes[this.#nameSlots[index]!] = 0;
		this.#namesLength = 0;
		this.#start = start;
		this.#length = 0;
		this.#wide = undefined;
		this.#localsLength = 0;
		this.#outersLength = 0;
		this.#mentions = 0;
		this.#plan = NO_PLAN;
		if (this.#constants.length > 0) this.#constants.length = 0;
		this.#regions.length = 0;
		// Clearing makes another table, also if there is nothing in this one.
		if (this.#patternStarts !== undefined && this.#patternStarts.size > 0)
			this.#patternStarts.clear();
		this.#height = 0;
		this.#highest = 0;
		this.#peaks.length = 0;
		// Nothing spells the name of a function that has none.
		if (this.#table.text(name) === "") this.text(name, start);
		else this.name(name, start);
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
		this.#writeWord(at, op, operand);
		this.#positions[at] = position - this.#start;
		this.#height += stackChange(op, operand);
		if (this.#height > this.#highest) {
			this.#peaks.push(this.#highest);
			this.#peaks.push(at);
			this.#highest = this.#height;
		}
	}

	/** Starts a region with an operation at offset `position` of the module. */
	open(op: HirOp, position: number): void {
		this.#regions.push(this.#length);
		this.emit(op, 0, position);
	}

	/** Ends the innermost region, by default at the position where it started. */
	close(op: HirOp, position = this.#regionPosition(), operand = 0): void {
		const start = this.#regions.pop();
		const span = this.#length - start;
		this.settle(start, span);
		this.#endedRegion = start;
		if (op === HirOp.PatternSource)
			(this.#patternStarts ??= new Map()).set(this.#length, start);
		else if (op === HirOp.EndPattern)
			this.#patternStarts!.set(this.#length, this.#patternStarts!.get(start)!);
		this.emit(op, operand, position);
	}

	/** Ends the innermost region with the start of another one. */
	turn(op: HirOp, position?: number): void {
		this.close(op, position);
		this.#regions.push(this.#length - 1);
	}

	/** Takes back the last operation, which ended a region, to end that in another way. */
	reopen(): void {
		this.takeBack();
		this.#regions.push(this.#endedRegion);
	}

	#regionPosition(): number {
		return this.position(this.#regions.last());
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
		const at = --this.#length;
		const operand = this.operand(at);
		this.#wide?.delete(at);
		if (this.#peaks.length > 0 && this.#peaks.last() === at) {
			this.#peaks.pop();
			this.#highest = this.#peaks.pop();
		}
		this.#height -= stackChange(this.op(at), operand);
		return operand;
	}

	/** The first of the operations that give the one at index `at` its value, or that itself. */
	startOf(at: number): number {
		if (this.op(at) === HirOp.EndPattern) return this.#patternStarts!.get(at)!;
		let first = at;
		for (let missing = this.#popsAt(first, this.op(first)); missing > 0;) {
			const op = this.op(--first);
			missing = Math.max(missing - OPERATIONS[op]!.pushes, 0);
			if (op === HirOp.EndPattern) first = this.#patternStarts!.get(first)!;
			else missing += this.#popsAt(first, op);
		}
		while (first > 0) {
			const before = this.op(first - 1);
			if (before !== HirOp.Link && before !== HirOp.RequireName) break;
			first--;
		}
		return first;
	}

	#popsAt(at: number, op: number): number {
		const { pops } = OPERATIONS[op]!;
		return pops + (ARGUMENTS[op]! & this.operand(at));
	}

	op(at: number): number {
		return this.#words[at]! & 0xff;
	}

	/** The operand of the operation at index `at`. */
	operand(at: number): number {
		return this.#wide?.get(at) ?? this.#words[at]! >> 8;
	}

	/** Where the operation at index `at` is, as an offset in the module. */
	position(at: number): number {
		return this.#positions[at]! + this.#start;
	}

	movePosition(at: number, position: number): void {
		this.#positions[at] = position - this.#start;
	}

	/** Gives the operation at index `at` another operand, and returns the one it had. */
	settle(at: number, operand: number): number {
		const previous = this.operand(at);
		this.#wide?.delete(at);
		this.#writeWord(at, this.op(at) as HirOp, operand);
		return previous;
	}

	#writeWord(at: number, op: HirOp, operand: number): void {
		const word = encode(op, operand);
		if (word >> 8 !== operand) {
			if ((operand | 0) !== operand) throw new RangeError(`no operand can be ${operand}`);
			(this.#wide ??= new Map()).set(at, operand);
		}
		this.#words[at] = word;
	}

	/** Specializes an operation after its consumer is known, preserving its stack effect. */
	changeOperation(at: number, op: HirOp): void {
		const operand = this.operand(at);
		if (stackChange(op, operand) !== stackChange(this.op(at), operand))
			throw new Error("Cannot change an operation's stack effect after emission");
		this.#words[at] = encode(op, operand);
	}

	/** The index in the body of the name of an identifier at `position`. */
	name(name: number, position: number): number {
		const index = this.text(name, position);
		this.#names[index]! |= 1;
		return index;
	}

	/** Whether an identifier in the body spells `name`. */
	isIdentifier(name: number): boolean {
		const index = this.#nameIndexes[this.#nameSlot(name)]! - 1;
		return index >= 0 && (this.#names[index]! & 1) !== 0;
	}

	/** Says that no identifier spells `name`, though something has a slot with it. */
	hideName(name: number): void {
		const index = this.#nameIndexes[this.#nameSlot(name)]! - 1;
		if (index >= 0) this.#names[index]! &= ~1;
	}

	/** The index in the body of what the table calls `name`, for a text at `position`. */
	text(name: number, position: number): number {
		let slot = this.#nameSlot(name);
		const known = this.#nameIndexes[slot]!;
		if (known !== 0) return known - 1;
		const index = this.#namesLength;
		limit(index + 1, "names", position);
		limit(name + 1, "module names", position, (MAX_OPERAND >>> 1) + 1);
		if (index * 2 === this.#nameIndexes.length) {
			this.#nameIndexes = new Int32Array(index * 4);
			for (let previous = 0; previous < index; previous++) {
				slot = this.#nameSlot(this.#names[previous]! >> 1);
				this.#nameIndexes[slot] = previous + 1;
				this.#nameSlots[previous] = slot;
			}
			slot = this.#nameSlot(name);
		}
		this.#namesLength++;
		if (index === this.#names.length) {
			this.#names = grown(this.#names, index + 1);
			this.#nameSlots = grown(this.#nameSlots, index + 1);
		}
		this.#names[index] = name << 1;
		this.#nameSlots[index] = slot;
		this.#nameIndexes[slot] = index + 1;
		return index;
	}

	#nameSlot(name: number): number {
		const indexes = this.#nameIndexes;
		const mask = indexes.length - 1;
		const hash = Math.imul(name ^ (name >>> 16), 0x45d9f3b);
		let slot = (hash ^ (hash >>> 16)) & mask;
		for (;;) {
			const index = indexes[slot]!;
			if (index === 0 || this.#names[index - 1]! >> 1 === name) return slot;
			slot = (slot + 1) & mask;
		}
	}

	nameText(index: number): string {
		return this.#table.text(this.tableName(index));
	}

	/** What the table calls the name that is at `index` in the body. */
	tableName(index: number): number {
		return this.#names[index]! >> 1;
	}

	/**
	 * Adds a local of the block that starts at `scope`, or of the function itself without one,
	 * and returns its slot. The parameters have to come first, and the name that a function
	 * expression has for itself last.
	 */
	local(name: number, kind: LocalKind, position: number, scope?: number): number {
		const at = this.#localsLength;
		const slot = at / LOCAL_LENGTH;
		limit(slot + 1, "bindings", position);
		this.#localsLength += LOCAL_LENGTH;
		if (this.#localsLength > this.#locals.length)
			this.#locals = grown(this.#locals, this.#localsLength);
		const localName = this.name(name, position);
		limit(localName + 1, "names before a local", position, (MAX_OPERAND >>> 5) + 1);
		this.#locals[at + Local.name] = encodeLocalName(localName, kind);
		this.#locals[at + Local.position] = position - this.#start;
		this.#locals[at + Local.scope] = scope === undefined ? -1 : scope - this.#start;
		return slot;
	}

	localKind(slot: number): number {
		return localKindOf(this.#locals[slot * LOCAL_LENGTH + Local.name]!);
	}

	/** Where a local is declared, as an offset in the module. */
	localPosition(slot: number): number {
		return this.#locals[slot * LOCAL_LENGTH + Local.position]! + this.#start;
	}

	/** Says that something other than its declaration assigns the local. */
	assign(slot: number): void {
		this.#locals[slot * LOCAL_LENGTH + Local.name]! |= ASSIGNED_LOCAL;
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
		const at = this.#outersLength;
		const slot = at / OUTER_LENGTH;
		limit(slot + 1, "outer names", position);
		this.#outersLength += OUTER_LENGTH;
		if (this.#outersLength > this.#outers.length)
			this.#outers = grown(this.#outers, this.#outersLength);
		const outerName = this.name(name, position);
		limit(
			outerName + 1,
			"names before an outer binding",
			position,
			(MAX_OPERAND >>> 3) + 1,
		);
		this.#outers[at + Outer.name] = outerName << 3;
		return ~slot;
	}

	/** Says what the function does with an outer name, by `OuterFlag` bits, from `first` on. */
	describeOuter(operand: number, first: number, flags: number): void {
		const at = ~operand * OUTER_LENGTH;
		this.#outers[at + Outer.name]! |= flags;
		this.#outers[at + Outer.position] = first - this.#start;
	}

	/** Adds a name that has no slot but counts as used. All slots have to come first. */
	mentionOuter(name: number, flags: number): void {
		const slot = this.outer(name, this.#start);
		this.describeOuter(slot, this.#start, flags);
		this.#mentions++;
	}

	/** Gives the body its `ClosurePlan`, as `sealPlan` has it. */
	plan(words: ReadonlyArray<number>): void {
		this.#plan = words;
	}

	/** Adds a number that doesn't fit an operand and returns its index. */
	constant(value: number, position: number): number {
		limit(this.#constants.length + 1, "constants", position);
		return this.#constants.push(value) - 1;
	}

	seal({ flags, parameters, entry, end, functions }: BodyFacts): SealedBody {
		const operations = this.#length;
		const constants = this.#constants.length;
		const wide = this.#wide;
		const length =
			HEADER_LENGTH +
			2 * operations +
			this.#localsLength +
			this.#outersLength +
			this.#namesLength +
			2 * constants +
			this.#plan.length +
			2 * (wide?.size ?? 0);
		const body = this.#room?.take(length) ?? new Int32Array(length);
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
		body[Header.outers] = this.#outersLength / OUTER_LENGTH - this.#mentions;
		body[Header.mentions] = this.#mentions;
		body[Header.plan] = this.#plan.length;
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
		for (const word of this.#plan) body[at++] = word;
		if (wide?.size) {
			for (const pc of Int32Array.from(wide.keys()).sort()) {
				body[at++] = pc;
				body[at++] = wide.get(pc)!;
			}
		}
		return body;
	}
}

/** Rejects a count that cannot fit the table that represents it. */
export function limit(
	count: number,
	what: string,
	position: number,
	maximum = MAX_OPERAND,
): void {
	if (count > maximum)
		throw new Rejection(
			"limit",
			`A function can have at most ${maximum} ${what}`,
			position,
			position,
		);
}

/** Copies without the view of `from` that `set` would need. */
function append(to: Int32Array, at: number, from: Int32Array, length: number): number {
	for (let index = 0; index < length; index++) to[at + index] = from[index]!;
	return at + length;
}
