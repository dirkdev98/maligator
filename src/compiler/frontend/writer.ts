import { grown, lastOf, newIntegers, popFrom, pushTo } from "./columns.ts";
import type { BodyRoom, Integers } from "./columns.ts";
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
import { fixedName } from "./names.ts";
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
const EMPTY = fixedName("");

const PAGE_BITS = 8;
const PAGE_MASK = (1 << PAGE_BITS) - 1;
/** Stands for each page of a table that a writer had no name of yet. */
const NO_PAGE = new Int32Array(PAGE_MASK + 1);

/** How many operations a writer has room for at first. */
const FIRST_OPERATIONS = 256;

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
 * What collects the HIR of one function at a time. Its buffers are reused from one function to the
 * next and only grow, so all that a function keeps is the exact range `sealBody` copies out. It is
 * a plain object with functions, as a native build calls those directly and has its fields in it.
 * Only this file writes to those.
 */
export interface BodyWriter {
	table: NameTable;
	room: BodyRoom | undefined;
	/** By index, each operation with its operand. */
	words: Int32Array<ArrayBuffer>;
	/** Where each of them is, from `start` on. */
	positions: Int32Array<ArrayBuffer>;
	/** The operands that don't fit a word, by the index of their operation. */
	wide: Map<number, number> | undefined;
	/** How many operations the body has so far. */
	length: number;
	/** How many it has room for. */
	size: number;
	/** Where the function starts, as an offset in the module. */
	start: number;
	locals: Int32Array<ArrayBuffer>;
	localsLength: number;
	/** The names from outside the function, and after them those that it only mentions. */
	outers: Int32Array<ArrayBuffer>;
	outersLength: number;
	mentions: number;
	plan: ReadonlyArray<number>;
	/** Per name of the body: its number in the table, above whether an identifier spells it. */
	names: Int32Array<ArrayBuffer>;
	namesLength: number;
	/**
	 * By the number of a name in the table: its index in the body, from `firstIndex` on. What is
	 * below that is of an earlier body, so that a next one has nothing to clear. It is in pages,
	 * as each function around another has a writer of its own, and few use most of a large table.
	 */
	readonly nameIndexes: Array<Int32Array>;
	firstIndex: number;
	readonly constants: Array<number>;
	/** The operations that started the open regions, innermost last. */
	readonly regions: Integers;
	/** The operation that started the region that ended last. */
	endedRegion: number;
	/** The start of a pattern, indexed by its source marker or its closing operation. */
	patternStarts: Map<number, number> | undefined;
}

export function newWriter(table: NameTable): BodyWriter {
	return {
		table,
		room: undefined,
		words: new Int32Array(FIRST_OPERATIONS),
		positions: new Int32Array(FIRST_OPERATIONS),
		wide: undefined,
		length: 0,
		size: FIRST_OPERATIONS,
		start: 0,
		locals: new Int32Array(32),
		localsLength: 0,
		outers: new Int32Array(32),
		outersLength: 0,
		mentions: 0,
		plan: NO_PLAN,
		names: new Int32Array(32),
		namesLength: 0,
		nameIndexes: [],
		firstIndex: 1,
		constants: [],
		regions: newIntegers(),
		endedRegion: 0,
		patternStarts: undefined,
	};
}

/** Has the bodies from here on have their names in `table`, and be in `room` if there is one. */
export function attachWriter(
	writer: BodyWriter,
	table: NameTable,
	room?: BodyRoom,
): void {
	writer.table = table;
	writer.room = room;
}

/** Starts the body of the function `name` at offset `start` of the module. */
export function beginBody(writer: BodyWriter, name: number, start: number): void {
	writer.firstIndex += writer.namesLength;
	if (writer.firstIndex > 2 ** 30) {
		writer.nameIndexes.length = 0;
		writer.firstIndex = 1;
	}
	writer.namesLength = 0;
	writer.start = start;
	writer.length = 0;
	writer.wide = undefined;
	writer.localsLength = 0;
	writer.outersLength = 0;
	writer.mentions = 0;
	writer.plan = NO_PLAN;
	if (writer.constants.length > 0) writer.constants.length = 0;
	writer.regions.length = 0;
	// Clearing makes another table, also if there is nothing in this one.
	if (writer.patternStarts !== undefined && writer.patternStarts.size > 0)
		writer.patternStarts.clear();
	// Nothing spells the name of a function that has none.
	if (name === EMPTY) textIndex(writer, name, start);
	else nameIndex(writer, name, start);
}

/** Starts a region with an operation at offset `position` of the module. */
export function openRegion(writer: BodyWriter, op: HirOp, position: number): void {
	pushTo(writer.regions, writer.length);
	emit(writer, op, 0, position);
}

/** Ends the innermost region, by default at the position where it started. */
export function closeRegion(
	writer: BodyWriter,
	op: HirOp,
	position = regionPosition(writer),
	operand = 0,
): void {
	const start = popFrom(writer.regions);
	const span = writer.length - start;
	settle(writer, start, span);
	writer.endedRegion = start;
	if (op === HirOp.PatternSource)
		(writer.patternStarts ??= new Map()).set(writer.length, start);
	else if (op === HirOp.EndPattern)
		writer.patternStarts!.set(writer.length, writer.patternStarts!.get(start)!);
	emit(writer, op, operand, position);
}

/** Ends the innermost region with the start of another one. */
export function turnRegion(writer: BodyWriter, op: HirOp, position?: number): void {
	closeRegion(writer, op, position);
	pushTo(writer.regions, writer.length - 1);
}

/** Takes back the last operation, which ended a region, to end that in another way. */
export function reopenRegion(writer: BodyWriter): void {
	takeBack(writer);
	pushTo(writer.regions, writer.endedRegion);
}

function regionPosition(writer: BodyWriter): number {
	return positionAt(writer, lastOf(writer.regions));
}

/**
 * Makes the last operation `op` with the same operand, once the source after it or around
 * it turns out to use what it reads in another way.
 */
export function flipLast(writer: BodyWriter, op: HirOp, position: number): void {
	const operand = takeBack(writer);
	emit(writer, op, operand, position);
}

/**
 * Takes the last operation off again, and returns its operand. For a reference that isn't
 * read, where the operation that stores to it says all that there is to say.
 */
export function takeBack(writer: BodyWriter): number {
	const at = --writer.length;
	const operand = operandAt(writer, at);
	writer.wide?.delete(at);
	return operand;
}

/** The first of the operations that give the one at index `at` its value, or that itself. */
export function startOf(writer: BodyWriter, at: number): number {
	if (opAt(writer, at) === HirOp.EndPattern) return writer.patternStarts!.get(at)!;
	let first = at;
	for (let missing = popsAt(writer, first, opAt(writer, first)); missing > 0;) {
		const op = opAt(writer, --first);
		missing = Math.max(missing - OPERATIONS[op]!.pushes, 0);
		if (op === HirOp.EndPattern) first = writer.patternStarts!.get(first)!;
		else missing += popsAt(writer, first, op);
	}
	while (first > 0) {
		const before = opAt(writer, first - 1);
		if (before !== HirOp.Link && before !== HirOp.RequireName) break;
		first--;
	}
	return first;
}

function popsAt(writer: BodyWriter, at: number, op: number): number {
	const { pops } = OPERATIONS[op]!;
	return pops + (ARGUMENTS[op]! & operandAt(writer, at));
}

export function movePosition(writer: BodyWriter, at: number, position: number): void {
	writer.positions[at] = position - writer.start;
}

/** Gives the operation at index `at` another operand, and returns the one it had. */
export function settle(writer: BodyWriter, at: number, operand: number): number {
	const previous = operandAt(writer, at);
	writer.wide?.delete(at);
	writeWord(writer, at, opAt(writer, at) as HirOp, operand);
	return previous;
}

/** Specializes an operation after its consumer is known, preserving its stack effect. */
export function changeOperation(writer: BodyWriter, at: number, op: HirOp): void {
	const operand = operandAt(writer, at);
	if (stackChange(op, operand) !== stackChange(opAt(writer, at), operand))
		throw new Error("Cannot change an operation's stack effect after emission");
	writer.words[at] = encode(op, operand);
}

/** The index in the body of the name of an identifier at `position`. */
export function nameIndex(writer: BodyWriter, name: number, position: number): number {
	const index = textIndex(writer, name, position);
	writer.names[index]! |= 1;
	return index;
}

/** Whether an identifier in the body spells `name`. */
export function spellsIdentifier(writer: BodyWriter, name: number): boolean {
	const index = indexOf(writer, name);
	return index >= 0 && (writer.names[index]! & 1) !== 0;
}

/** Says that no identifier spells `name`, though something has a slot with it. */
export function hideName(writer: BodyWriter, name: number): void {
	const index = indexOf(writer, name);
	if (index >= 0) writer.names[index]! &= ~1;
}

/** The index in the body of what the table calls `name`, for a text at `position`. */
export function textIndex(writer: BodyWriter, name: number, position: number): number {
	const known = indexOf(writer, name);
	return known < 0 ? addName(writer, name, position) : known;
}

function addName(writer: BodyWriter, name: number, position: number): number {
	const index = writer.namesLength++;
	if (index >= MAX_OPERAND) tooMany("names", position);
	if (name > MAX_OPERAND >>> 1)
		tooMany("module names", position, (MAX_OPERAND >>> 1) + 1);
	const pages = writer.nameIndexes;
	const at = name >>> PAGE_BITS;
	while (pages.length <= at) pages.push(NO_PAGE);
	if (pages[at] === NO_PAGE) pages[at] = new Int32Array(PAGE_MASK + 1);
	if (index === writer.names.length) writer.names = grown(writer.names, index + 1);
	writer.names[index] = name << 1;
	pages[at]![name & PAGE_MASK] = writer.firstIndex + index;
	return index;
}

export function nameText(writer: BodyWriter, index: number): string {
	return writer.table.text(tableName(writer, index));
}

/** What the table calls the name that is at `index` in the body. */
export function tableName(writer: BodyWriter, index: number): number {
	return writer.names[index]! >> 1;
}

/**
 * Adds a local of the block that starts at `scope`, or of the function itself without one,
 * and returns its slot. The parameters have to come first, and the name that a function
 * expression has for itself last.
 */
export function addLocal(
	writer: BodyWriter,
	name: number,
	kind: LocalKind,
	position: number,
	scope?: number,
): number {
	const at = writer.localsLength;
	const slot = at / LOCAL_LENGTH;
	limit(slot + 1, "bindings", position);
	writer.localsLength += LOCAL_LENGTH;
	if (writer.localsLength > writer.locals.length)
		writer.locals = grown(writer.locals, writer.localsLength);
	const localName = nameIndex(writer, name, position);
	limit(localName + 1, "names before a local", position, (MAX_OPERAND >>> 5) + 1);
	writer.locals[at + Local.name] = encodeLocalName(localName, kind);
	writer.locals[at + Local.position] = position - writer.start;
	writer.locals[at + Local.scope] = scope === undefined ? -1 : scope - writer.start;
	return slot;
}

export function kindOfLocal(writer: BodyWriter, slot: number): number {
	return localKindOf(writer.locals[slot * LOCAL_LENGTH + Local.name]!);
}

/** Where a local is declared, as an offset in the module. */
export function positionOfLocal(writer: BodyWriter, slot: number): number {
	return writer.locals[slot * LOCAL_LENGTH + Local.position]! + writer.start;
}

/** Says that something other than its declaration assigns the local. */
export function assignLocal(writer: BodyWriter, slot: number): void {
	writer.locals[slot * LOCAL_LENGTH + Local.name]! |= ASSIGNED_LOCAL;
}

/** Makes the function that has the local a `var` too, which is at `position`. */
export function becomeVariable(writer: BodyWriter, slot: number, position: number): void {
	const at = slot * LOCAL_LENGTH;
	const name = writer.locals[at + Local.name]!;
	writer.locals[at + Local.name] = name - localKindOf(name) + LocalKind.variable;
	writer.locals[at + Local.position] = position - writer.start;
}

/**
 * Adds a slot for a name from outside the function, used at `position`. Returns the operand
 * of the operations on it.
 */
export function addOuter(writer: BodyWriter, name: number, position: number): number {
	const at = writer.outersLength;
	const slot = at / OUTER_LENGTH;
	limit(slot + 1, "outer names", position);
	writer.outersLength += OUTER_LENGTH;
	if (writer.outersLength > writer.outers.length)
		writer.outers = grown(writer.outers, writer.outersLength);
	const outerName = nameIndex(writer, name, position);
	limit(
		outerName + 1,
		"names before an outer binding",
		position,
		(MAX_OPERAND >>> 3) + 1,
	);
	writer.outers[at + Outer.name] = outerName << 3;
	return ~slot;
}

/** Says what the function does with an outer name, by `OuterFlag` bits, from `first` on. */
export function describeOuter(
	writer: BodyWriter,
	operand: number,
	first: number,
	flags: number,
): void {
	const at = ~operand * OUTER_LENGTH;
	writer.outers[at + Outer.name]! |= flags;
	writer.outers[at + Outer.position] = first - writer.start;
}

/** Adds a name that has no slot but counts as used. All slots have to come first. */
export function mentionOuter(writer: BodyWriter, name: number, flags: number): void {
	const slot = addOuter(writer, name, writer.start);
	describeOuter(writer, slot, writer.start, flags);
	writer.mentions++;
}

/** Gives the body its `ClosurePlan`, as `sealPlan` has it. */
export function planBody(writer: BodyWriter, words: ReadonlyArray<number>): void {
	writer.plan = words;
}

/** Adds a number that doesn't fit an operand and returns its index. */
export function addConstant(writer: BodyWriter, value: number, position: number): number {
	limit(writer.constants.length + 1, "constants", position);
	return writer.constants.push(value) - 1;
}

/** Copies the operations to `body` and returns how many values they have on the stack at most. */
function copyOperations(writer: BodyWriter, body: Int32Array): number {
	const words = writer.words;
	const positions = writer.positions;
	const operations = writer.length;
	let height = 0;
	let highest = 0;
	for (let at = 0; at < operations; at++) {
		const word = words[at]!;
		body[HEADER_LENGTH + at] = word;
		body[HEADER_LENGTH + operations + at] = positions[at]!;
		const op = word & 0xff;
		height += fixedChange[op]!;
		if (ARGUMENTS[op] !== 0) height -= operandAt(writer, at);
		if (height > highest) highest = height;
	}
	return highest;
}

export function sealBody(
	writer: BodyWriter,
	{ flags, parameters, entry, end, functions }: BodyFacts,
): SealedBody {
	const operations = writer.length;
	const constants = writer.constants.length;
	const wide = writer.wide;
	const length =
		HEADER_LENGTH +
		2 * operations +
		writer.localsLength +
		writer.outersLength +
		writer.namesLength +
		2 * constants +
		writer.plan.length +
		2 * (wide?.size ?? 0);
	const body = writer.room?.take(length) ?? new Int32Array(length);
	body[Header.table] = writer.table.id;
	body[Header.flags] = flags;
	// `beginBody` adds the function's own name before any other.
	body[Header.name] = 0;
	body[Header.parameters] = parameters;
	body[Header.entry] = entry - writer.start;
	body[Header.length] = end - writer.start;
	body[Header.stack] = copyOperations(writer, body);
	body[Header.operations] = operations;
	body[Header.locals] = writer.localsLength / LOCAL_LENGTH;
	body[Header.outers] = writer.outersLength / OUTER_LENGTH - writer.mentions;
	body[Header.mentions] = writer.mentions;
	body[Header.plan] = writer.plan.length;
	body[Header.names] = writer.namesLength;
	body[Header.constants] = constants;
	body[Header.functions] = functions;
	let at = HEADER_LENGTH + 2 * operations;
	at = append(body, at, writer.locals, writer.localsLength);
	at = append(body, at, writer.outers, writer.outersLength);
	at = append(body, at, writer.names, writer.namesLength);
	for (const constant of writer.constants) {
		writeConstant(body, at, constant);
		at += 2;
	}
	for (const word of writer.plan) body[at++] = word;
	if (wide?.size) {
		for (const pc of Int32Array.from(wide.keys()).sort()) {
			body[at++] = pc;
			body[at++] = wide.get(pc)!;
		}
	}
	return body;
}

/** Adds an operation at offset `position` of the module. */
export function emit(
	writer: BodyWriter,
	op: HirOp,
	operand: number,
	position: number,
): void {
	const at = writer.length;
	if (at === writer.size) makeRoom(writer);
	writeWord(writer, at, op, operand);
	writer.positions[at] = position - writer.start;
	writer.length = at + 1;
}

function makeRoom(writer: BodyWriter): void {
	writer.words = grown(writer.words, writer.length + 1);
	writer.positions = grown(writer.positions, writer.length + 1);
	writer.size = writer.words.length;
}

function writeWord(writer: BodyWriter, at: number, op: HirOp, operand: number): void {
	const word = encode(op, operand);
	if (word >> 8 !== operand) {
		if ((operand | 0) !== operand) throw new RangeError(`no operand can be ${operand}`);
		(writer.wide ??= new Map()).set(at, operand);
	}
	writer.words[at] = word;
}

/** The `HirOp` at index `at`. */
export function opAt(writer: BodyWriter, at: number): number {
	return writer.words[at]! & 0xff;
}

/** The operand of the operation at index `at`. */
export function operandAt(writer: BodyWriter, at: number): number {
	const { wide } = writer;
	const operand = wide === undefined ? undefined : wide.get(at);
	return operand ?? writer.words[at]! >> 8;
}

/** Where the operation at index `at` is, as an offset in the module. */
export function positionAt(writer: BodyWriter, at: number): number {
	return writer.positions[at]! + writer.start;
}

/** The index in the body of what the table calls `name`, or a negative number without one. */
function indexOf(writer: BodyWriter, name: number): number {
	const page = name >>> PAGE_BITS;
	const { nameIndexes } = writer;
	return page < nameIndexes.length
		? nameIndexes[page]![name & PAGE_MASK]! - writer.firstIndex
		: -1;
}

/** Rejects a count that cannot fit the table that represents it. */
export function limit(
	count: number,
	what: string,
	position: number,
	maximum = MAX_OPERAND,
): void {
	if (count > maximum) tooMany(what, position, maximum);
}

export function tooMany(what: string, position: number, maximum = MAX_OPERAND): never {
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
