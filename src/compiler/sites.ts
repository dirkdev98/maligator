import {
	ARRAY_STATE_SIZE,
	ASSIGN_STATE_SIZE,
	CLOSURE_STATE_SIZE,
	COPY_STATE_SIZE,
	KEY_SIZE,
	LITERAL_ENTRY_SIZE,
	LITERAL_HEADER_SIZE,
	LITERAL_STATE_SIZE,
	LiteralKind,
	MAX_SHAPED_FIELDS,
	NAME_HASH_LENGTH_BITS,
	PRIVATE_NAME_FLAG,
	NAME_SIZE,
	PLACEMENT_HEADER_SIZE,
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_PROTOTYPE_OFFSET,
	OBJECT_SHAPE_OFFSET,
	SITE_SIZE,
	SMALL_CELL_LIMIT,
} from "./abi.ts";
import type { FamilyAnalysis } from "./analysis.ts";
import { BUILTINS } from "./builtins.ts";
import { readsFixedObject } from "./fixed-reads.ts";
import {
	FieldAccess,
	FieldsTest,
	inheritedPart,
	isClosedLayout,
	isAddress,
	layoutNames,
	Op,
	receiverOf,
	STRING_VIEW,
	isConstantPrivateName,
} from "./ir.ts";
import type { FamilyIr, LiteralProperty } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { preparedNameLength } from "./string-name-hash.ts";
import { fixedSymbolKey } from "./symbol-access.ts";
import { Fate } from "./value-answers.ts";
import type { ValueFates } from "./value-answers.ts";

const DEFINE_FIELD = runtime("defineField");
const LITERAL_DEFINE = runtime("literalDefine");
const CLONE_OBJECT = runtime("cloneObject");
const ASSIGN_LITERAL = runtime("assignLiteral");
const ENUMERATED_READ = runtime("enumeratedRead");
const RESULT_CALL = runtime("builtinResultCall");
const RESULT_READ = runtime("builtinResultRead");
const RESULT_DISCARD = runtime("builtinResultDiscard");
/** How much a literal can have for fields that not every path adds. */
const MAX_ROOM = 8;
/**
 * How much an empty literal has. Code that starts with one mostly adds fields under names
 * that only the run knows, or hands it to a function that does.
 */
const EMPTY_ROOM = 5;
const INSTANCE_OF = runtime("instanceOf");
const NEW_RECEIVER = runtime("newReceiver");
const KEEP_SLOTS = runtime("keepSlots");
const SLOPPY_THIS = runtime("sloppyThis");
/** What gives the code of a constructor the instance that it makes, besides `this`. */
const INSTANCES: ReadonlySet<number> = new Set([
	runtime("superConstruct"),
	runtime("superConstructIterable"),
	runtime("superConstructSpread"),
	runtime("requireThis"),
]);
/** Per call: the operand that its first argument is. */
export const FIRST_ARGUMENT: ReadonlyMap<number, number> = new Map([
	[Op.Call, 0],
	[Op.CallValue, 0],
	[Op.CallMethod, 1],
	[Op.GuardedCallValue, 1],
	[Op.GuardedCallMethod, 2],
]);
const DEFINE_PRIVATE = runtime("definePrivate");

const NO_ROOMS: ReadonlyMap<number, number> = new Map();

interface SiteNameText {
	readonly bytes: Uint8Array;
	readonly encodedLength: number;
}

const siteNameEncoder = new TextEncoder();
const siteNameTexts = new Map<string, SiteNameText>();
const HASHABLE_NAME_BYTES = 1 << NAME_HASH_LENGTH_BITS;
const MAX_SITE_NAME_TEXTS = 8_192;

/** Short names repeat across site tables. The offsets still belong to each table. */
function siteNameText(name: string): SiteNameText {
	const known = name.length < HASHABLE_NAME_BYTES ? siteNameTexts.get(name) : undefined;
	if (known !== undefined) return known;
	const isPrivate = isConstantPrivateName(name);
	const bytes = siteNameEncoder.encode(name);
	const text = {
		bytes,
		encodedLength: isPrivate
			? bytes.length | PRIVATE_NAME_FLAG
			: preparedNameLength(bytes, name.length),
	};
	if (bytes.length < HASHABLE_NAME_BYTES && siteNameTexts.size < MAX_SITE_NAME_TEXTS)
		siteNameTexts.set(name, text);
	return text;
}

/** Whether an operation is a `super()`, which returns the instance that a constructor fills in. */
export const returnsInstance = ({ op, a }: FamilyIr, index: number): boolean =>
	op[index] === Op.Runtime && INSTANCES.has(a[index]!);

/** Whether an access of a constructor's own code is on the instance that it makes. */
export function isOnInstance(ir: FamilyIr, operand: number): boolean {
	const { op, a, b, operands } = ir;
	let value = receiverOf(ir, operand);
	if (op[value] === Op.Runtime && a[value] === SLOPPY_THIS) value = operands[b[value]!]!;
	return op[value] === Op.This || returnsInstance(ir, value);
}

/**
 * The name that a call gets right after the instance, or -1: tools that rewrite class fields
 * leave `defineProperty(this, "name", value)`.
 */
export function nameAfterInstance(ir: FamilyIr, call: number): number {
	const { op, a, b, c, operands } = ir;
	const argument = FIRST_ARGUMENT.get(op[call]!);
	if (argument === undefined) return -1;
	const end = b[call]! + c[call]!;
	for (let at = b[call]! + argument + 1; at < end; at++)
		if (op[operands[at]!] === Op.String && isOnInstance(ir, operands[at - 1]!))
			return a[operands[at]!]!;
	return -1;
}

/**
 * How many fields the code of a constructor gives its instances, by names of its own and
 * those that it keeps slots for. One that only some of them get counts too, and so does a
 * name that a call gets right after the instance.
 */
export function namedFieldsOf(ir: FamilyIr): number {
	const { op, a, b, operands, names } = ir;
	const fields = new Set<string | number>();
	for (let index = 0; index < ir.length; index++) {
		const code = op[index]!;
		if (code === Op.SetNamed || code === Op.SetNamedSloppy) {
			if (isOnInstance(ir, a[index]!)) fields.add(names[b[index]!]!);
		} else if (code === Op.Runtime) {
			// The functions that it calls add some of these, and an object without room for all
			// of them keeps slots for none.
			if (keepsSlots(ir, index))
				for (const name of namesKeptBy(ir, index)) fields.add(name);
			if (a[index] !== DEFINE_FIELD && a[index] !== DEFINE_PRIVATE) continue;
			const [object, key] = [operands[b[index]!]!, operands[b[index]! + 1]!];
			if (!isOnInstance(ir, object)) continue;
			fields.add(op[key] === Op.String ? names[a[key]!]! : index);
		} else {
			const name = nameAfterInstance(ir, index);
			if (name >= 0) fields.add(names[name]!);
		}
	}
	return Math.min(fields.size, MAX_SHAPED_FIELDS);
}

/** Whether an operation defines plain data under a constant name, which `HELPERS.define` caches. */
export function definesConstantName(ir: FamilyIr, index: number): boolean {
	if (ir.op[index] !== Op.Runtime) return false;
	const code = ir.a[index];
	if (code !== DEFINE_FIELD && code !== LITERAL_DEFINE) return false;
	const start = ir.b[index]!;
	if (ir.op[ir.operands[start + 1]!] !== Op.String) return false;
	if (code === DEFINE_FIELD) return true;
	const kind = ir.operands[start + 3]!;
	return ir.op[kind] === Op.Number && ir.constants[ir.a[kind]!] === 0;
}

/** Whether an operation is the copy that an object literal starts with. */
export function isObjectCopy(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === CLONE_OBJECT;
}

/** Whether the call takes the values of a private trailing source. */
export function isLiteralAssign(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === ASSIGN_LITERAL;
}

/** How many arguments precede the keys and values of the last source. */
export function assignPrefix(ir: FamilyIr, index: number): number {
	return ir.constants[ir.a[ir.operands[ir.b[index]!]!]!]!;
}

/** The operand of an object copy that its first name is. The value of each name follows it. */
export const COPY_NAMES = 2;

/** Whether `user` only takes the string `value` for its text, so that no code makes it. */
export function takesText(ir: FamilyIr, user: number, value: number): boolean {
	const start = ir.b[user]!;
	if (ir.op[user] === Op.ModuleAssign) return ir.operands[start + 2] !== value;
	if (keepsSlots(ir, user)) return true;
	let firstName: number;
	if (isObjectCopy(ir, user)) firstName = COPY_NAMES;
	else if (isLiteralAssign(ir, user)) firstName = assignPrefix(ir, user) + 1;
	else return false;
	for (let at = 0; at < ir.c[user]!; at++)
		if (
			ir.operands[start + at] === value &&
			(at < firstName || (at - firstName) % 2 !== 0)
		)
			return false;
	return true;
}

/** The name that a read of a field of a result has a site for, or -1. */
function projectedName(ir: FamilyIr, index: number): number {
	if (ir.op[index] !== Op.Runtime || ir.a[index] !== RESULT_READ) return -1;
	const key = ir.operands[ir.b[index]! + 3]!;
	return ir.op[key] === Op.String ? ir.a[key]! : -1;
}

/** Whether an operation has the names that a constructor's object keeps slots for. */
export function keepsSlots(ir: FamilyIr, index: number): boolean {
	return (
		ir.op[index] === Op.Runtime &&
		(ir.a[index] === KEEP_SLOTS || ir.a[index] === NEW_RECEIVER) &&
		ir.c[index] === 2
	);
}

/** The names that a constructor's object keeps slots for, by slot, with those of its parents. */
export const namesKeptBy = (ir: FamilyIr, index: number): ReadonlyArray<string> =>
	layoutNames(keptTextOf(ir, index));

/** How many of those the object already keeps slots for when the constructor gets it. */
export function inheritedBy(ir: FamilyIr, index: number): number {
	const inherited = inheritedPart(keptTextOf(ir, index));
	return inherited === "" ? 0 : layoutNames(inherited).length;
}

/** The same as a `Placement` has them, with the types of the fields. */
export const keptTextOf = (ir: FamilyIr, index: number): string =>
	ir.names[ir.a[ir.operands[ir.b[index]! + 1]!]!]!;

/** Where the object of a literal has its fields, when that isn't the order of its definitions. */
export interface PlacedLiteral {
	/** Per value of the literal. */
	readonly slots: ReadonlyArray<number>;
	/** How many slots it keeps for names from the start. */
	readonly kept: number;
	/** Those that the literal gives no value, by slot. */
	readonly absent: ReadonlyMap<number, string>;
	/** One past the last slot that has a value or that is kept for one. */
	readonly end: number;
	/** What the layout of the object says of the types of its fields, or empty. */
	readonly closing: string;
}

const closingOf = (kept: string) =>
	isClosedLayout(kept) ? kept.slice(kept.lastIndexOf(",") + 1) : "";

function placedLiteral(ir: FamilyIr, index: number): PlacedLiteral | undefined {
	const names = ir.op[index] === Op.Object ? ir.kept?.get(ir.a[index]!) : undefined;
	if (names === undefined) return undefined;
	const absent = new Map(layoutNames(names).entries());
	const kept = absent.size;
	const places = new Map([...absent].map(([slot, name]) => [name, slot]));
	let end = kept;
	const slots = ir.literals[ir.a[index]!]!.map(({ name }) => {
		const slot = places.get(name) ?? end++;
		absent.delete(slot);
		return slot;
	});
	return { slots, kept, absent, end, closing: closingOf(names) };
}

/** What an object literal defines, after the copy that it may start with. */
function definitionsOf(ir: FamilyIr, index: number): ReadonlyArray<LiteralProperty> {
	if (ir.op[index] === Op.Object) return ir.literals[ir.a[index]!]!;
	const properties: Array<LiteralProperty> = [];
	for (let at = COPY_NAMES; at < ir.c[index]!; at += 2) {
		const name = ir.operands[ir.b[index]! + at]!;
		properties.push({ kind: "data", name: ir.names[ir.a[name]!]! });
	}
	return properties;
}

/** What a section has for the cell that is no object's: all that an access reads of one. */
const NO_OBJECT_SIZE = OBJECT_PROTOTYPE_OFFSET + 8;
/** A shape word that no object has and that doesn't say that one is guarded. */
export const NO_SHAPE = -2n;

/** A family's names and literals, and where its state lives in each isolate's block. */
export interface SiteLayout {
	/**
	 * The family's site section, in the layout of `mal_poc.h`: one `MalPocName` per
	 * named access, two per `MathCall` for its fallback's reads of `Math` and the
	 * member, one `MalPocLiteral` per object literal, one `MalPocName` per distinct
	 * string, then each distinct name's UTF-8 bytes once. A name row points at its
	 * bytes by an offset from itself, so the section needs no relocations, and nothing
	 * writes it at run time.
	 */
	readonly bytes: Uint8Array;
	/** The section offset of the first row of each operation that has one. */
	readonly offsets: ReadonlyMap<number, number>;
	/**
	 * The state block offset of each such operation's first site or key: the sites of
	 * named accesses, whose n-th belongs to the section's n-th row, the other sites, then
	 * allocation state, closure state and interned string keys.
	 */
	readonly state: ReadonlyMap<number, number>;
	/**
	 * Per operation that has an object keep slots, the state block offset of the site for what the
	 * stores after it lead to. Those of the definitions among them follow it.
	 */
	readonly fields: ReadonlyMap<number, number>;
	/** Per read of what most likely is one object: the state block offset of the row for that. */
	readonly fixed: ReadonlyMap<number, number>;
	/**
	 * The section offset of the cell that is no object's, for a family with a `Cell`: a first
	 * word without a flag and a shape that no site remembers. Otherwise -1.
	 */
	readonly noObject: number;
	/** The slots that a literal has besides those of its own fields, if any. */
	readonly rooms: ReadonlyMap<number, number>;
	/** The literals whose objects keep slots for names. */
	readonly placed: ReadonlyMap<number, PlacedLiteral>;
	/** Per `SiteTurn`: the word that counts how often the function came there. */
	readonly turns: ReadonlyMap<number, number>;
	/** The row and key of the first distinct string. The n-th has the n-th after them. */
	readonly strings: { readonly offset: number; readonly state: number };
	/** The `MalPocSite` rows and literal state words of the family's state block. */
	readonly siteCount: number;
	readonly keyCount: number;
}

/** Which calls can carry allocation state after the runtime checks the callee. */
function objectCreateSite(ir: FamilyIr, index: number): boolean {
	const { op, a, b, c, names, operands } = ir;
	if (c[index] !== 2 || op[operands[b[index]! + 1]!] === Op.Null) return false;
	const method = a[index]!;
	const receiver = operands[b[index]!]!;
	return (
		op[method] === Op.GetNamed &&
		a[method] === receiver &&
		names[b[method]!] === "create" &&
		op[receiver] === Op.Global &&
		names[a[receiver]!] === "Object"
	);
}

/** Sites learn when code could fill more than the default small cell holds. */
function mayFillCreatedObject(ir: FamilyIr, fates: ValueFates, index: number): boolean {
	const names = new Set<string>();
	const values = new Set([index]);
	for (const value of values) {
		for (const { flags, name, site } of fates.of(value)) {
			if ((flags & Fate.handoff) !== 0) return true;
			if ((flags & Fate.write) !== 0) {
				if (name === undefined) return true;
				names.add(name);
			}
			if (isAddress(ir.op[site]!)) values.add(site);
		}
		for (const taker of fates.takers(value)) values.add(taker);
	}
	return names.size > EMPTY_ROOM;
}

/** The name that an operation on a module cell gives when that is empty, or -1. */
function cellName(ir: FamilyIr, index: number): number {
	const op = ir.op[index];
	if (op === Op.ModuleRead) return ir.c[index]! < 0 ? -1 : ir.b[index]!;
	return op === Op.ModuleAssign ? ir.a[ir.operands[ir.b[index]! + 1]!]! : -1;
}

const NO_BORROWED: ReadonlyMap<number, number> = new Map();

/** Whether an operation gives what the site of a read of a name remembers. */
function asksSite(op: number): boolean {
	return (
		op === Op.SiteShape ||
		op === Op.FieldSlot ||
		op === Op.SiteMethod ||
		op === Op.SiteGetter ||
		op === Op.SiteTurn ||
		op === Op.SiteKept
	);
}

/**
 * Per `SiteShape` that a `Fields` may take on `several` shapes in: the `FieldSlot`s of it that
 * some access reads behind that.
 */
export function slotsOfSeveral(ir: FamilyIr): ReadonlyMap<number, ReadonlyArray<number>> {
	const slots = new Map<number, Array<number>>();
	const { op } = ir;
	for (let at = op.indexOf(Op.Fields); at >= 0; at = op.indexOf(Op.Fields, at + 1))
		if ((ir.c[at]! & FieldsTest.several) !== 0) slots.set(ir.b[at]!, []);
	if (slots.size === 0) return slots;
	for (let index = 0; index < ir.length; index++) {
		const isRead = op[index] === Op.FieldRead;
		if (!isRead && op[index] !== Op.FieldWrite) continue;
		const slot = isRead ? ir.c[index]! : ir.operands[ir.b[index]! + 1]!;
		const known = slots.get(ir.a[slot]!);
		if (known !== undefined && !known.includes(slot)) known.push(slot);
	}
	return slots;
}

/**
 * Per operation that asks what a site remembers: the `GetNamed` or `SetNamed` whose site it
 * asks. That is the access at its position with its name, which a fast version of a loop
 * copied: the site learns where the loop runs as it was, and what it learned answers for the
 * copy. A `SiteGetter` asks that of the read which runs what no copy has. A shape has a name at
 * the same slot whichever site remembers it, so any read of the name would do. One without such
 * an access has a site of its own, which nothing teaches.
 */
export function borrowedSites(ir: FamilyIr): ReadonlyMap<number, number> {
	if (
		!ir.op.includes(Op.SiteShape) &&
		!ir.op.includes(Op.SiteGetter) &&
		!ir.op.includes(Op.SiteTurn)
	)
		return NO_BORROWED;
	const reads = new Map<number, number>();
	const stores = new Map<number, number>();
	const key = (index: number) => ir.position[index]! * ir.names.length + ir.b[index]!;
	for (let index = ir.length - 1; index >= 0; index--) {
		const op = ir.op[index];
		if (op === Op.GetNamed) reads.set(key(index), index);
		else if (op === Op.SetNamed || op === Op.SetNamedSloppy)
			stores.set(key(index), index);
	}
	// The access that a copy teaches its own site with stands for the one that it was copied from.
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.SiteTurn)
			(ir.c[index] === FieldAccess.reads ? reads : stores).set(key(index), index + 1);
	const borrowed = new Map<number, number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (!asksSite(op)) continue;
		const isRead =
			op === Op.SiteMethod ||
			op === Op.SiteGetter ||
			ir.c[op === Op.SiteKept ? ir.c[index]! : index] === FieldAccess.reads;
		const access = (isRead ? reads : stores).get(key(index));
		if (access !== undefined) borrowed.set(index, access);
	}
	return borrowed;
}

/**
 * The read of `length` whose site tells the guard `test` what the runtime found, or -1. That is
 * one of the same value or, where the guard makes its own read of a variable or a field that
 * the loop reads on every turn, the one that the guard has the position of.
 */
export function lengthRead(ir: FamilyIr, test: number): number {
	const find = (isOf: (read: number) => boolean) =>
		ir.op.findIndex(
			(op, read) =>
				op === Op.GetNamed && ir.names[ir.b[read]!] === "length" && isOf(read),
		);
	const same = find((read) => ir.a[read] === ir.a[test]);
	return same >= 0 ? same : find((read) => ir.position[read] === ir.position[test]);
}

/**
 * Lays out a family's immutable site section and its per-isolate state block side by
 * side, so the code addresses a name through the section and its interned key and
 * inline cache through the block of the isolate it runs in. `cellNames` are the strings
 * that the code never makes a value of, and `once` marks the operations that run once at
 * most, whose closures need no state.
 */
export function layoutSites(
	analysis: FamilyAnalysis,
	cellNames: ReadonlySet<number>,
	once: Uint8Array | undefined,
): SiteLayout {
	const { ir } = analysis;
	const offsets = new Map<number, number>();
	const state = new Map<number, number>();
	const names: Array<{ row: number; name: string }> = [];
	let size = 0;
	let siteCount = 0;
	// The state of each kind follows that of the one before it, so these wait their turn.
	const elements: Array<number> = [];
	const objects: Array<number> = [];
	const assigns: Array<number> = [];
	const closures: Array<number> = [];
	const emptyArrays: Array<number> = [];
	const creates: Array<number> = [];
	const keeping: Array<number> = [];
	const texts: Array<number> = [];
	const reads: Array<number> = [];
	const borrowed = borrowedSites(ir);
	const fixed = new Map<number, number>();
	const addSite = (index: number, name: number) => {
		offsets.set(index, size);
		state.set(index, siteCount * SITE_SIZE);
		names.push({ row: size, name: ir.names[name]! });
		size += NAME_SIZE;
		siteCount++;
	};
	for (let index = 0; index < ir.length; index++)
		switch (ir.op[index]) {
			case Op.GetNamed:
				addSite(index, ir.b[index]!);
				if (once?.[index] !== 1 && readsFixedObject(ir, index)) {
					fixed.set(index, siteCount * SITE_SIZE);
					// The rows of the section and those of the state go together.
					names.push({ row: size, name: ir.names[ir.b[index]!]! });
					size += NAME_SIZE;
					siteCount++;
				}
				break;
			case Op.LengthRead:
			case Op.KeptRead:
			case Op.AccessorRead:
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				addSite(index, ir.b[index]!);
				break;
			case Op.SiteShape:
			case Op.FieldSlot:
			case Op.SiteMethod:
			case Op.SiteGetter:
			case Op.SiteTurn:
			case Op.SiteKept:
				if (!borrowed.has(index)) addSite(index, ir.b[index]!);
				break;
			case Op.Global:
			case Op.SetGlobal:
				addSite(index, ir.a[index]!);
				break;
			case Op.CallMethod:
				if (
					objectCreateSite(ir, index) &&
					mayFillCreatedObject(ir, analysis.fates, index)
				)
					creates.push(index);
				break;
			case Op.GetElement:
			case Op.UnitElement:
				elements.push(index);
				break;
			case Op.SetElement:
			case Op.SetElementSloppy:
				if (fixedSymbolKey(ir, ir.b[index]!)) elements.push(index);
				break;
			case Op.ViewRead:
				if (ir.a[index] !== STRING_VIEW) elements.push(index);
				break;
			case Op.Runtime:
				if (keepsSlots(ir, index)) keeping.push(index);
				if (ir.a[index] === KEEP_SLOTS) elements.push(index);
				if (ir.a[index] === CLONE_OBJECT) objects.push(index);
				else if (ir.a[index] === ASSIGN_LITERAL) assigns.push(index);
				else if (projectedName(ir, index) >= 0) addSite(index, projectedName(ir, index));
				else if (
					ir.a[index] === INSTANCE_OF ||
					ir.a[index] === NEW_RECEIVER ||
					ir.a[index] === ENUMERATED_READ ||
					ir.a[index] === RESULT_CALL ||
					ir.a[index] === RESULT_READ ||
					ir.a[index] === RESULT_DISCARD ||
					definesConstantName(ir, index)
				)
					elements.push(index);
				break;
			case Op.Object:
				objects.push(index);
				break;
			case Op.Closure:
				if (once?.[index] !== 1) closures.push(index);
				break;
			case Op.Array:
				if (ir.c[index] === 0 && once?.[index] !== 1) emptyArrays.push(index);
				break;
			case Op.String:
				if (!cellNames.has(index)) texts.push(index);
				break;
			// Compiled code passes the name of an empty cell to the runtime, which caches no key.
			case Op.ModuleRead:
			case Op.ModuleAssign:
				if (cellName(ir, index) >= 0) reads.push(index);
				break;
			case Op.MathCall:
				offsets.set(index, size);
				state.set(index, siteCount * SITE_SIZE);
				names.push(
					{ row: size, name: "Math" },
					{ row: size + NAME_SIZE, name: BUILTINS[ir.a[index]!]!.name },
				);
				size += 2 * NAME_SIZE;
				siteCount += 2;
		}
	const fields = new Map<number, number>();
	for (const index of elements) {
		const isStart = ir.op[index] === Op.Runtime && ir.a[index] === KEEP_SLOTS;
		(isStart ? fields : state).set(index, siteCount++ * SITE_SIZE);
	}
	for (const [index, read] of borrowed) {
		offsets.set(index, offsets.get(read)!);
		state.set(index, state.get(read)!);
	}
	const keyBase = siteCount * SITE_SIZE;
	let keyCount = 0;
	const literals: Array<{ row: number; index: number }> = [];
	const placed = new Map<number, PlacedLiteral>();
	for (const index of objects) {
		offsets.set(index, size);
		state.set(index, keyBase + keyCount * KEY_SIZE);
		literals.push({ row: size, index });
		const literal = definitionsOf(ir, index);
		literal.forEach((property, entry) => {
			if (property.kind !== "prototype")
				names.push({
					row: size + LITERAL_HEADER_SIZE + entry * LITERAL_ENTRY_SIZE,
					name: property.name,
				});
		});
		size += LITERAL_HEADER_SIZE + literal.length * LITERAL_ENTRY_SIZE;
		const places = placedLiteral(ir, index);
		if (places !== undefined) {
			placed.set(index, places);
			for (const name of [...places.absent.values(), places.closing]) {
				names.push({ row: size, name });
				size += LITERAL_ENTRY_SIZE;
			}
		}
		const words = isObjectCopy(ir, index) ? COPY_STATE_SIZE : LITERAL_STATE_SIZE;
		keyCount += words / KEY_SIZE + literal.length;
	}
	for (const index of closures) {
		state.set(index, keyBase + keyCount * KEY_SIZE);
		keyCount += CLOSURE_STATE_SIZE / KEY_SIZE;
	}
	for (const index of emptyArrays) {
		state.set(index, keyBase + keyCount * KEY_SIZE);
		keyCount += ARRAY_STATE_SIZE / KEY_SIZE;
	}
	for (const index of creates) state.set(index, keyBase + keyCount++ * KEY_SIZE);
	const turns = new Map<number, number>();
	if (borrowed !== NO_BORROWED)
		for (let index = 0; index < ir.length; index++)
			if (ir.op[index] === Op.SiteTurn) turns.set(index, keyBase + keyCount++ * KEY_SIZE);
	const placements: Array<{ row: number; count: number }> = [];
	const placeNames = (index: number, keys: ReadonlyArray<string>) => {
		offsets.set(index, size);
		placements.push({ row: size, count: keys.length });
		size += PLACEMENT_HEADER_SIZE;
		for (const name of keys) {
			names.push({ row: size, name });
			size += NAME_SIZE;
		}
	};
	for (const index of assigns) {
		const keys: Array<string> = [];
		for (let at = assignPrefix(ir, index) + 1; at < ir.c[index]!; at += 2) {
			const key = ir.operands[ir.b[index]! + at]!;
			keys.push(
				ir.op[key] === Op.Number
					? String(ir.constants[ir.a[key]!])
					: ir.names[ir.a[key]!]!,
			);
		}
		state.set(index, keyBase + keyCount * KEY_SIZE);
		keyCount += ASSIGN_STATE_SIZE / KEY_SIZE + keys.length;
		placeNames(index, keys);
	}
	for (const index of keeping) {
		const closing = closingOf(keptTextOf(ir, index));
		const inherited = inheritedBy(ir, index);
		const kept = [
			...namesKeptBy(ir, index).slice(inherited),
			...(closing === "" ? [] : [closing]),
		];
		// A receiver that the code makes itself has it in its `MalPocLayout`.
		if (ir.a[index] === KEEP_SLOTS) {
			state.set(index, keyBase + keyCount * KEY_SIZE);
			keyCount += inherited > 0 ? 2 : 1;
		}
		placeNames(index, kept);
	}
	// One row and key per distinct string: the key caches the interned string, which
	// every operation producing that text may share.
	const strings = new Map<string, { row: number; key: number }>();
	const firstString = { offset: size, state: keyBase + keyCount * KEY_SIZE };
	for (const index of texts) {
		const text = ir.names[ir.a[index]!]!;
		let string = strings.get(text);
		if (string === undefined) {
			string = { row: size, key: keyBase + keyCount * KEY_SIZE };
			strings.set(text, string);
			names.push({ row: size, name: text });
			size += NAME_SIZE;
			keyCount++;
		}
		offsets.set(index, string.row);
		state.set(index, string.key);
	}
	const cells = new Map<string, number>();
	for (const index of reads) {
		const name = ir.names[cellName(ir, index)]!;
		let row = strings.get(name)?.row ?? cells.get(name);
		if (row === undefined) {
			row = size;
			cells.set(name, row);
			names.push({ row, name });
			size += NAME_SIZE;
		}
		offsets.set(index, row);
	}
	const hasCell = ir.op.includes(Op.Cell);
	if (size === 0 && !hasCell)
		return {
			bytes: new Uint8Array(0),
			offsets,
			state,
			fields,
			turns,
			fixed,
			noObject: -1,
			rooms: NO_ROOMS,
			placed,
			strings: firstString,
			siteCount,
			keyCount,
		};

	const pool = new Map<string, { at: number; text: SiteNameText }>();
	let poolSize = size;
	const pooled = names.map(({ name }) => {
		let entry = pool.get(name);
		if (entry === undefined) {
			entry = { at: poolSize, text: siteNameText(name) };
			pool.set(name, entry);
			poolSize += entry.text.bytes.length;
		}
		return entry;
	});
	const noObject = hasCell ? Math.ceil(poolSize / 8) * 8 : -1;
	const bytes = new Uint8Array(
		Math.ceil(poolSize / 8) * 8 + (hasCell ? NO_OBJECT_SIZE : 0),
	);
	const rooms = objects.length === 0 ? NO_ROOMS : roomsOf(ir, placed);
	const rows = rowsOf(ir, objects, once);
	const view = new DataView(bytes.buffer);
	if (hasCell) view.setBigInt64(noObject + OBJECT_SHAPE_OFFSET, NO_SHAPE, true);
	for (const { at, text } of pool.values()) bytes.set(text.bytes, at);
	for (const [index, { at, text }] of pooled.entries()) {
		const { row } = names[index]!;
		view.setInt32(row, at - row, true);
		view.setInt32(row + 4, text.encodedLength, true);
	}
	for (const { row, index } of literals) {
		const literal = definitionsOf(ir, index);
		view.setInt32(row, literal.length, true);
		view.setInt16(row + 4, rooms.get(index) ?? 0, true);
		const places = placed.get(index);
		view.setUint8(row + 6, rows.has(index) ? 1 : 0);
		view.setUint8(row + 7, places?.kept ?? 0);
		const setEntry = (entry: number, kind: number, slot: number) => {
			const at = row + LITERAL_HEADER_SIZE + entry * LITERAL_ENTRY_SIZE + NAME_SIZE;
			view.setInt32(at, kind, true);
			view.setInt32(at + 4, slot, true);
		};
		for (const [entry, { kind }] of literal.entries())
			setEntry(entry, LiteralKind[kind], places?.slots[entry] ?? 0);
		for (const [entry, slot] of [...(places?.absent.keys() ?? [])].entries())
			setEntry(literal.length + entry, LiteralKind.kept, slot);
		if (places !== undefined)
			setEntry(literal.length + places.absent.size, LiteralKind.kept, places.kept);
	}
	for (const { row, count } of placements) view.setInt32(row, count, true);
	return {
		bytes,
		offsets,
		state,
		fields,
		turns,
		fixed,
		noObject,
		rooms,
		placed,
		strings: firstString,
		siteCount,
		keyCount,
	};
}

/** The object literals that run once at most and give another literal a value: rows of a table. */
function rowsOf(
	{ op, b, c, operands }: FamilyIr,
	objects: ReadonlyArray<number>,
	once: Uint8Array | undefined,
): ReadonlySet<number> {
	const rows = new Set<number>();
	if (once === undefined || objects.length === 0) return rows;
	for (let index = 0; index < op.length; index++) {
		if (op[index] !== Op.Array && op[index] !== Op.Object) continue;
		for (const value of operands.subarray(b[index], b[index]! + c[index]!))
			if (op[value] === Op.Object && once[value] === 1) rows.add(value);
	}
	return rows;
}

/**
 * How many slots literals need for the fields that the function adds to them: all that every
 * run adds and a few of the others. One that is full moves its fields into storage of its own
 * for the next, which costs more than ten fields that have a slot.
 */
function roomsOf(
	ir: FamilyIr,
	placed: ReadonlyMap<number, PlacedLiteral>,
): ReadonlyMap<number, number> {
	const { op, a, b, operands, names, literals } = ir;
	const rooms = new Map<number, number>();
	const added = new Map<number, { always: number; names: Set<string | number> }>();
	let block = 0;
	const add = (object: number, name: string | number) => {
		if (op[object] !== Op.Object) return;
		if (literals[a[object]!]!.some((property) => property.name === name)) return;
		let others = added.get(object);
		if (others === undefined)
			added.set(object, (others = { always: 0, names: new Set() }));
		if (others.names.has(name)) return;
		others.names.add(name);
		if (object >= ir.blockStart[block]!) others.always++;
	};
	for (let index = 0; index < ir.length; index++) {
		if (index === ir.blockStart[block + 1]) block++;
		const code = op[index];
		if (code === Op.Object && literals[a[index]!]!.length === 0)
			rooms.set(index, EMPTY_ROOM);
		else if (code === Op.SetNamed || code === Op.SetNamedSloppy)
			add(receiverOf(ir, a[index]!), names[b[index]!]!);
		else if (code === Op.Runtime && a[index] === CLONE_OBJECT) {
			const defined = ir.constants[a[operands[b[index]! + 1]!]!]!;
			const others = defined - (ir.c[index]! - COPY_NAMES) / 2;
			rooms.set(index, Math.min(Math.max(0, others), MAX_SHAPED_FIELDS));
		} else if (code === Op.Runtime && a[index] === LITERAL_DEFINE) {
			const key = operands[b[index]! + 1]!;
			add(operands[b[index]!]!, op[key] === Op.String ? names[a[key]!]! : key);
		}
	}
	for (const [object, { always, names }] of added) {
		const own = literals[a[object]!]!.length;
		const slots = (SMALL_CELL_LIMIT - OBJECT_COMPACT_FIELDS_OFFSET) / 8;
		const room = Math.max(
			Math.min(always, MAX_SHAPED_FIELDS - own),
			Math.min(names.size, MAX_ROOM, slots - own),
		);
		if (room > (rooms.get(object) ?? 0)) rooms.set(object, room);
	}
	for (const [object, { slots, end }] of placed)
		rooms.set(object, Math.max(rooms.get(object) ?? 0, end - slots.length));
	return rooms;
}
