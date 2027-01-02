import { BufferNumberAccess, DATA_VIEW_CALLBACKS, TypedArrayKind } from "./abi.ts";
import { STRING_BUILTINS } from "./builtins.ts";
import {
	ARRAY_VIEW,
	callsMethod,
	cellSlot,
	cellView,
	ENCODER_VIEW,
	Op,
	receiverOf,
	STRING_VIEW,
	ViewTest,
} from "./ir.ts";
import type { FamilyIr, PhiIndex, UseIndex } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { numberAt } from "./turns.ts";
import { Type } from "./value-types.ts";

/**
 * What code that reads and writes binary data expects of it. Everything here is a guess
 * from how the source names things: machine code checks the object at every access, and
 * leaves for the generic version when a read gives something else.
 */

const CONSTRUCT = runtime("construct");
const CHAR_CODE_AT = runtime("stringCharCodeAtCall");
const UNIT_BUILTIN = STRING_BUILTINS.get("charCodeAt")!;
const READ_CONTEXT = runtime("readContext");

const KINDS: Readonly<Record<string, number>> = {
	Int8Array: TypedArrayKind.int8,
	Uint8Array: TypedArrayKind.uint8,
	Uint8ClampedArray: TypedArrayKind.clamped,
	Int16Array: TypedArrayKind.int16,
	Uint16Array: TypedArrayKind.uint16,
	Int32Array: TypedArrayKind.int32,
	Uint32Array: TypedArrayKind.uint32,
	Float32Array: TypedArrayKind.float32,
	Float64Array: TypedArrayKind.float64,
};

/** Methods whose name alone says that they make bytes. */
const MAKE_BYTES: ReadonlySet<string> = new Set([
	"alloc",
	"allocUnsafe",
	"allocUnsafeSlow",
	"fromBase64",
	"fromHex",
	"randomBytes",
]);

/** Methods that make bytes of whatever they get, when `Buffer` has them. */
const BUFFER_MAKERS: ReadonlySet<string> = new Set(["concat", "from", "of"]);

/** The `TypedArrayKind` of the arrays that the global constructor `name` makes, or -1. */
export function viewNamed(name: string): number {
	return Object.hasOwn(KINDS, name) ? KINDS[name]! : -1;
}

/** The kinds whose exact integer element bytes a prepared view can carry. */
export function preparedViewKind(name: string): number {
	const kind = viewNamed(name);
	return kind >= TypedArrayKind.int8 && kind <= TypedArrayKind.uint32 ? kind : -1;
}

/** Whether a typed array constructor makes an array of its kind with its method `name`. */
export function makesView(name: string): boolean {
	return name === "from" || name === "of";
}

/** Methods of a typed array that give one of the same kind. */
const SAME_KIND: ReadonlySet<string> = new Set([
	"copyWithin",
	"fill",
	"filter",
	"map",
	"reverse",
	"slice",
	"sort",
	"subarray",
	"toReversed",
	"toSorted",
	"with",
]);

/** How the name of a place begins that other functions may put a typed array in. */
export const ViewPlace = {
	parameter: "p",
	/** A variable of the family that makes this one. */
	capture: "c",
	member: ".",
	/** A binding of the module, by its cell. */
	cell: "s",
	/** A variable of a context that the family captures: the binding of that, and its slot. */
	context: "v",
} as const;

/**
 * The place that a value is read from, as far as a family can name it: its own parameter, a
 * variable that it captures, a cell of its module, or whatever object has the property.
 */
export function placeOf(ir: FamilyIr, value: number): string | undefined {
	const a = ir.a[value]!;
	switch (ir.op[value]) {
		case Op.Param:
			return `${ViewPlace.parameter}${a}`;
		case Op.CaptureRead:
			return ViewPlace.capture + ir.bindings[a]!;
		case Op.ModuleRead:
			return ir.callees[a]!.kind === "local"
				? `${ViewPlace.cell}${cellSlot(ir.c[value]!)}`
				: undefined;
		case Op.GetNamed:
		case Op.ProvenRead: {
			const name = ir.names[ir.b[value]!]!;
			return name === "length" ? undefined : ViewPlace.member + name;
		}
		case Op.Runtime: {
			if (a !== READ_CONTEXT) return undefined;
			const [context, slot] = ir.operands.subarray(ir.b[value]);
			return ir.op[context!] === Op.CaptureRead
				? `${ViewPlace.context}${numberAt(ir, slot!)}@${ir.bindings[ir.a[context!]!]!}`
				: undefined;
		}
		default:
			return undefined;
	}
}

/** Whether a place is the same one for every function of the module. */
export function isPlaceOfModule(place: string): boolean {
	return place.startsWith(ViewPlace.member) || place.startsWith(ViewPlace.cell);
}

/** The typed array that a method call gives another one of the same kind for, if it is one. */
export function keepsKind(ir: FamilyIr, call: number): number | undefined {
	if (ir.op[call] !== Op.CallMethod) return undefined;
	const method = ir.a[call]!;
	return ir.op[method] === Op.GetNamed && SAME_KIND.has(ir.names[ir.b[method]!]!)
		? receiverOf(ir, ir.a[method]!)
		: undefined;
}

/** The `TypedArrayKind` of the array that a value most likely is, or -1. */
export function expectedView(ir: FamilyIr, value: number): number {
	const kind = madeView(ir, value);
	if (kind >= 0 || ir.views === undefined) return kind;
	const place = placeOf(ir, value);
	return place === undefined ? -1 : (ir.views.get(place) ?? -1);
}

/**
 * `expectedView` for a value that may join others, such as what a copied function made and
 * the result of the call for any other one. An input that nothing is known of says nothing.
 */
export function joinedView(ir: FamilyIr, phis: PhiIndex, value: number): number {
	if (ir.op[value] !== Op.Phi) return expectedView(ir, value);
	let joined = -1;
	for (let entry = phis.phiStart[value]!; entry < phis.phiStart[value + 1]!; entry++) {
		const kind = expectedView(ir, phis.phiValues[entry]!);
		if (kind < 0 || kind === joined) continue;
		if (joined >= 0) return -1;
		joined = kind;
	}
	return joined;
}

/**
 * Whether an expected kind rests on the place alone, where any other object can be as well. It
 * only says what to try first then: what a value is taken for doesn't follow from it.
 */
export function expectsByPlace(ir: FamilyIr, value: number): boolean {
	if (ir.views === undefined) return false;
	const kept = keepsKind(ir, value);
	if (kept !== undefined) return expectsByPlace(ir, kept);
	return madeView(ir, value) < 0 && placeOf(ir, value) !== undefined;
}

/** `expectedView` as far as the operation that gives the value tells. */
function madeView(ir: FamilyIr, value: number): number {
	const op = ir.op[value];
	const made = (constructor: number) =>
		ir.op[constructor] === Op.Global ? viewNamed(ir.names[ir.a[constructor]!]!) : -1;
	if (op === Op.Runtime)
		return ir.a[value] === CONSTRUCT ? made(ir.operands[ir.b[value]!]!) : -1;
	if (op === Op.ModuleRead) {
		const held = cellView(ir.c[value]!);
		return held === ENCODER_VIEW ? -1 : held;
	}
	if (op === Op.Call || op === Op.GuardedCallValue) return returnedView(ir, value);
	if (op === Op.GuardedCallMethod) {
		const kind = returnedView(ir, value);
		return kind < 0 && makesBytes(ir, value, ir.operands[ir.b[value]!]!, 2)
			? TypedArrayKind.uint8
			: kind;
	}
	if (op !== Op.CallMethod) return -1;
	const method = ir.a[value]!;
	if (ir.op[method] !== Op.GetNamed) return -1;
	if (makesBytes(ir, value, method, 1)) return TypedArrayKind.uint8;
	if (makesView(ir.names[ir.b[method]!]!)) return made(receiverOf(ir, ir.a[method]!));
	const kept = keepsKind(ir, value);
	return kept === undefined ? -1 : expectedView(ir, kept);
}

/** What the source calls a value: a global, a variable of a function around it, or a property. */
function nameOf(ir: FamilyIr, value: number): string | undefined {
	switch (ir.op[value]) {
		case Op.Global:
			return ir.names[ir.a[value]!];
		case Op.CaptureRead:
			return ir.bindings[ir.a[value]!];
		case Op.ModuleRead:
			return cellView(ir.c[value]!) === ENCODER_VIEW ? "TextEncoder" : undefined;
		case Op.GetNamed:
		case Op.ProvenRead:
			return ir.names[ir.b[value]!];
		case Op.Runtime:
			return ir.a[value] === CONSTRUCT
				? nameOf(ir, ir.operands[ir.b[value]!]!)
				: undefined;
		default:
			return undefined;
	}
}

/**
 * Whether a call of `method` most likely gives bytes, by what the source names. Its
 * arguments start `before` operands in.
 */
function makesBytes(ir: FamilyIr, call: number, method: number, before: number): boolean {
	if (ir.op[method] !== Op.GetNamed) return false;
	const name = ir.names[ir.b[method]!]!;
	if (MAKE_BYTES.has(name)) return true;
	const count = ir.c[call]! - before;
	// Without an encoding these give the bytes themselves.
	if (name === "digest") return count === 0;
	if (name === "readFileSync") return count === 1;
	const owner = nameOf(ir, receiverOf(ir, ir.a[method]!));
	if (name === "encode") return owner !== undefined && /encoder$/i.test(owner);
	if (BUFFER_MAKERS.has(name) && owner === "Buffer") return true;
	// Only the bytes of a text take an encoding, where `Array.from` has a function.
	return (
		name === "from" &&
		count > 1 &&
		ir.op[ir.operands[ir.b[call]! + before + 1]!] === Op.String
	);
}

/** The `TypedArrayKind` that a call of a known function most likely returns, or -1. */
export function returnedView(ir: FamilyIr, value: number): number {
	const op = ir.op[value];
	if (op !== Op.Call && op !== Op.GuardedCallValue && op !== Op.GuardedCallMethod)
		return -1;
	const callee = ir.callees[ir.a[value]!];
	return callee?.kind === "symbol" ? (callee.view ?? -1) : -1;
}

export interface DataViewAccess {
	readonly callback: string;
	/** The kind of typed array whose elements have the same bytes. */
	readonly kind: number;
	readonly writes: boolean;
	/** The order of the bytes, or the boolean that says whether it is little-endian. */
	readonly order: "big" | "little" | number;
}

const ACCESSES: ReadonlyMap<string, Omit<DataViewAccess, "order">> = new Map(
	Object.entries(DATA_VIEW_CALLBACKS).map(([name, callback]) => [
		name,
		{ callback, kind: KINDS[`${name.slice(3)}Array`]!, writes: name.startsWith("set") },
	]),
);

/** The symbol of the code of the `DataView` accessor `name`, if it is one of a Number. */
export function dataViewMethod(name: string): string | undefined {
	return ACCESSES.get(name)?.callback;
}

/** What the `DataView` accessor that a call names reads or writes. */
export function namedAccess(ir: FamilyIr, call: number) {
	const op = ir.op[call];
	if (op !== Op.CallMethod && op !== Op.AccessorCall) return undefined;
	const method = ir.a[call]!;
	return ir.op[method] === Op.GetNamed || ir.op[method] === Op.AccessorRead
		? ACCESSES.get(ir.names[ir.b[method]!]!)
		: undefined;
}

export interface BufferIntegerRead {
	readonly kind: number;
	readonly order: "big" | "little";
	readonly descriptor: number;
}

const bufferIntegerReads = new Map<string, BufferIntegerRead>();
for (const [width, signed, unsigned] of [
	[1, TypedArrayKind.int8, TypedArrayKind.uint8],
	[2, TypedArrayKind.int16, TypedArrayKind.uint16],
	[4, TypedArrayKind.int32, TypedArrayKind.uint32],
] as const) {
	for (const [name, kind, signedFlag] of [
		["Int", signed, BufferNumberAccess.signed],
		["UInt", unsigned, BufferNumberAccess.unsigned],
	] as const) {
		for (const order of width === 1
			? (["little"] as const)
			: (["big", "little"] as const)) {
			const little = order === "little";
			const suffix = width === 1 ? "" : little ? "LE" : "BE";
			const entry = {
				kind,
				order,
				descriptor:
					(width << BufferNumberAccess.widthShift) |
					signedFlag |
					(little ? BufferNumberAccess.littleEndian : 0),
			};
			bufferIntegerReads.set(`read${name}${width * 8}${suffix}`, entry);
			if (signedFlag === BufferNumberAccess.unsigned)
				bufferIntegerReads.set(`readUint${width * 8}${suffix}`, entry);
		}
	}
}

/** Fixed-width Buffer reads whose resolved native callback and descriptor can be checked. */
export function bufferIntegerRead(name: string | undefined) {
	return name === undefined ? undefined : bufferIntegerReads.get(name);
}

/** How many operands a call of a method has, with its receiver. */
export function passedTo(ir: FamilyIr, call: number): number {
	return ir.c[call]! - (ir.op[call] === Op.AccessorCall ? 2 : 0);
}

/**
 * Whether `read` gives a `DataView` accessor that only calls on the same object use, where
 * the program can't put another in its place: a view that has it from the prototype is all
 * that the calls depend on.
 */
export function readsAccessor(
	ir: FamilyIr,
	{ users, userStart }: UseIndex,
	read: number,
): boolean {
	if (ir.op[read] === Op.AccessorRead) return true;
	if (!ir.fixedBuiltins || ir.op[read] !== Op.GetNamed) return false;
	if (!ACCESSES.has(ir.names[ir.b[read]!]!)) return false;
	const uses = users.subarray(userStart[read], userStart[read + 1]);
	return uses.length > 0 && uses.every((use) => callsMethod(ir, use, read));
}

/** Whether an operation is the call of a method that is likely `charCodeAt` of a string. */
export function callsCharCodeAt(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === CHAR_CODE_AT;
}

/**
 * Whether an operation calls the built-in `charCodeAt` with a place, which the program reached
 * in another way than by a read from the string, such as with `charCodeAt.call(text, at)`.
 */
export function callsUnitBuiltin(ir: FamilyIr, index: number): boolean {
	return (
		ir.op[index] === Op.BuiltinCall && ir.a[index] === UNIT_BUILTIN && ir.c[index] === 2
	);
}

/** The place of the unit that a call of `charCodeAt` in either form is about, or -1. */
export function unitPlace(ir: FamilyIr, index: number): number {
	if (callsCharCodeAt(ir, index)) return ir.operands[ir.b[index]! + 2]!;
	return callsUnitBuiltin(ir, index) ? ir.operands[ir.b[index]! + 1]! : -1;
}

/** The same as `callsMethod` for a call of `charCodeAt`, which has an operation of its own. */
export function callsForUnit(ir: FamilyIr, use: number, read: number): boolean {
	const operands = ir.operands.subarray(ir.b[use], ir.b[use]! + ir.c[use]!);
	return (
		callsCharCodeAt(ir, use) &&
		operands[0] === read &&
		operands[1] === receiverOf(ir, ir.a[read]!) &&
		operands[2] !== read
	);
}

/** A primitive string receiver is enough to identify this call under locked builtins. */
export function canLoadCharCodeAt(ir: FamilyIr, index: number): boolean {
	if (!ir.fixedBuiltins || !callsCharCodeAt(ir, index)) return false;
	const read = ir.operands[ir.b[index]!]!;
	return (
		ir.op[read] === Op.GetNamed &&
		ir.names[ir.b[read]!] === "charCodeAt" &&
		callsForUnit(ir, index, read)
	);
}

/** Whether a call gives a unit of a string wherever its receiver is one with that place. */
export function givesUnit(ir: FamilyIr, index: number): boolean {
	return canLoadCharCodeAt(ir, index) || callsUnitBuiltin(ir, index);
}

/**
 * Whether `read` gives a method that only calls for a unit of the same value use, where the
 * program can't put another in the place of `charCodeAt`. For a string they need no read.
 */
export function readsCharCodeAt(
	ir: FamilyIr,
	{ users, userStart }: UseIndex,
	read: number,
): boolean {
	if (!ir.fixedBuiltins || ir.op[read] !== Op.GetNamed) return false;
	const uses = users.subarray(userStart[read], userStart[read + 1]);
	return uses.length > 0 && uses.every((use) => callsForUnit(ir, use, read));
}

/**
 * The `DataView` accessor that a call names, when it has an offset and, for a
 * write, a value, and `types` say how it orders bytes. Without the first two the builtin
 * converts `undefined`, and any value but a boolean converts to the third.
 */
export function dataViewAccess(
	ir: FamilyIr,
	call: number,
	types: Uint8Array,
): DataViewAccess | undefined {
	const access = namedAccess(ir, call);
	if (access === undefined) return undefined;
	const flag = access.writes ? 3 : 2;
	const count = passedTo(ir, call);
	if (count === flag) return { ...access, order: "big" };
	if (count !== flag + 1) return undefined;
	const order = ir.operands[ir.b[call]! + flag]!;
	switch (ir.op[order]) {
		case Op.Boolean:
			return { ...access, order: ir.a[order] === 1 ? "little" : "big" };
		case Op.Undefined:
			return { ...access, order: "big" };
		default:
			return types[order] === Type.boolean ? { ...access, order } : undefined;
	}
}

/** The object that an operation reads or writes an element or a property of. */
export function accessedObject(ir: FamilyIr, index: number): number {
	const op = ir.op[index];
	return op === Op.ViewRead || op === Op.ViewWrite
		? ir.operands[ir.b[index]!]!
		: ir.a[index]!;
}

/** Whether a `ViewBase` or `ViewLength` is one that ends by itself. */
export function endsItself(ir: Pick<FamilyIr, "c">, look: number): boolean {
	return ir.c[look] === (ViewTest.asks | ViewTest.ends);
}

/** Whether an operation is an access at a `ViewBase` that ends by itself. */
export function outlivesLook(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index];
	if (op !== Op.ViewRead && op !== Op.ViewWrite) return false;
	const base = ir.operands[ir.b[index]! + (op === Op.ViewWrite ? 3 : 2)]!;
	return ir.op[base] === Op.ViewBase && endsItself(ir, base);
}

/**
 * Whether a `ViewRead` or `ViewWrite` only counts on the place of its array for the kind, and
 * looks for the element itself where the `ViewBase` found something else. One that shares its
 * comparison with others leaves the code that guesses instead.
 */
export function looksElsewhere(ir: FamilyIr, index: number): boolean {
	if (outlivesLook(ir, index)) return true;
	const hints = ir.b[index]! + (ir.op[index] === Op.ViewWrite ? 3 : 2);
	return (
		ir.c[ir.operands[hints]!] === ViewTest.asks &&
		ir.b[index]! + ir.c[index]! === hints + 2 &&
		expectsByPlace(ir, accessedObject(ir, index))
	);
}

/** The earlier read that supplies this Array element while the loop guard holds, or -1. */
export function keptElement(ir: FamilyIr, index: number): number {
	if (ir.op[index] !== Op.ViewRead || ir.a[index] !== ARRAY_VIEW || ir.c[index] !== 3)
		return -1;
	const base = ir.operands[ir.b[index]! + 2]!;
	return ir.op[base] === Op.ViewRead ? base : -1;
}

/** The `TypedArrayKind` of the element that an operation is expected to read, or -1. */
export function expectedElement(ir: FamilyIr, index: number): number {
	const op = ir.op[index];
	if (op === Op.GetElement)
		return expectsByPlace(ir, ir.a[index]!) ? -1 : expectedView(ir, ir.a[index]!);
	if (op === Op.ViewRead) {
		if (looksElsewhere(ir, index)) return -1;
		return ir.a[index] === STRING_VIEW ? TypedArrayKind.uint16 : ir.a[index]!;
	}
	const access = namedAccess(ir, index);
	return access === undefined || access.writes ? -1 : access.kind;
}

/**
 * The `TypedArrayKind` of the array that an access to an element or a length most likely
 * finds in the place of its object, or -1.
 */
export function likelyView(ir: FamilyIr, index: number): number {
	const object = accessedObject(ir, index);
	return expectsByPlace(ir, object) ? expectedView(ir, object) : -1;
}

export function elementBytes(kind: number): 1 | 2 | 4 | 8 {
	switch (kind) {
		case TypedArrayKind.int8:
		case TypedArrayKind.uint8:
		case TypedArrayKind.clamped:
			return 1;
		case TypedArrayKind.int16:
		case TypedArrayKind.uint16:
			return 2;
		case TypedArrayKind.float64:
			return 8;
		default:
			return 4;
	}
}

type Range = readonly [number, number];

/** Whether an operation reads the length of what is expected to be a typed array. */
export function readsViewLength(ir: FamilyIr, index: number): boolean {
	return (
		ir.op[index] === Op.GetNamed &&
		ir.names[ir.b[index]!] === "length" &&
		expectedView(ir, ir.a[index]!) >= 0 &&
		!expectsByPlace(ir, ir.a[index]!)
	);
}

/**
 * Whether an operation reads a unit of a string that a field had before the loop. Code
 * without guesses reads the field again, and calls the `charCodeAt` of whatever is there.
 */
export function readsKeptString(
	ir: Pick<FamilyIr, "op" | "a" | "b" | "operands">,
	index: number,
): boolean {
	return (
		ir.op[index] === Op.ViewRead &&
		ir.a[index] === STRING_VIEW &&
		ir.op[ir.operands[ir.b[index]!]!] === Op.KeptRead
	);
}

/**
 * Whether an operation reads a unit of a string that may have none there, which gives NaN. A
 * scan often finds the end that way, so this is no wrong guess.
 */
export function mayReadPastEnd(ir: FamilyIr, index: number): boolean {
	// The length comes after the base where the access has to compare with it.
	return ir.op[index] === Op.ViewRead && ir.a[index] === STRING_VIEW && ir.c[index]! > 3;
}

/**
 * The least and the largest Number that a read of binary data is expected to give, or
 * undefined for any other operation. An element that need not be an integer has no bounds.
 */
export function expectedRange(ir: FamilyIr, index: number): Range | undefined {
	const op = ir.op[index];
	if (givesUnit(ir, index)) return [0, 0xffff];
	if (
		readsViewLength(ir, index) ||
		op === Op.ViewLength ||
		op === Op.LengthRead ||
		op === Op.FieldSlot
	)
		return LENGTHS;
	if (readsTextLength(ir, index)) return LENGTHS;
	if (op === Op.KeptRead) {
		const found = ir.op[ir.c[index]!];
		return found === Op.Int32Of
			? RANGES[TypedArrayKind.int32]
			: found === Op.ToNumber
				? REALS
				: undefined;
	}
	const kind = expectedElement(ir, index);
	if (kind < 0) return undefined;
	return mayReadPastEnd(ir, index) ? REALS : (RANGES[kind] ?? REALS);
}

/** Whether an operation reads the length of what a guess took for a string. */
function readsTextLength(ir: FamilyIr, index: number): boolean {
	return (
		ir.op[index] === Op.GetNamed &&
		// A negative hint is the constant that it gives instead.
		ir.c[index]! >= 0 &&
		ir.op[ir.a[index]!] === Op.GuessString &&
		ir.names[ir.b[index]!] === "length"
	);
}

/**
 * The value that an operation is expected to store as an element of `kind`, or undefined for
 * an operation that stores none or uses the value for something else as well.
 */
export function expectedStore(
	ir: FamilyIr,
	index: number,
): { readonly value: number; readonly kind: number } | undefined {
	const op = ir.op[index];
	if (op === Op.SetElement || op === Op.SetElementSloppy) {
		const kind = expectedView(ir, ir.a[index]!);
		const value = ir.c[index]!;
		return kind < 0 || value === ir.a[index] || value === ir.b[index]
			? undefined
			: { value, kind };
	}
	if (op === Op.ViewWrite && ir.a[index]! >= 0) {
		const first = ir.b[index]!;
		const value = ir.operands[first + 2]!;
		return value === ir.operands[first] || value === ir.operands[first + 1]
			? undefined
			: { value, kind: ir.a[index]! };
	}
	const access = namedAccess(ir, index);
	if (access?.writes !== true || passedTo(ir, index) < 3) return undefined;
	const given = ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!);
	const value = given[2]!;
	return given.indexOf(value) === 2 && given.lastIndexOf(value) === 2
		? { value, kind: access.kind }
		: undefined;
}

/** Whether `kind` keeps the low bits of ToInt32 of what is stored. */
export function storesBits(kind: number): boolean {
	return RANGES[kind] !== undefined && kind !== TypedArrayKind.clamped;
}

const LENGTHS: Range = [0, 2 ** 31 - 1];
const REALS: Range = [-Infinity, Infinity];
const RANGES: ReadonlyArray<Range | undefined> = (() => {
	const ranges: Array<Range | undefined> = [];
	const signed = (bits: number) => [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1] as const;
	const unsigned = (bits: number) => [0, 2 ** bits - 1] as const;
	ranges[TypedArrayKind.int8] = signed(8);
	ranges[TypedArrayKind.uint8] = unsigned(8);
	ranges[TypedArrayKind.clamped] = unsigned(8);
	ranges[TypedArrayKind.int16] = signed(16);
	ranges[TypedArrayKind.uint16] = unsigned(16);
	ranges[TypedArrayKind.int32] = signed(32);
	ranges[TypedArrayKind.uint32] = unsigned(32);
	return ranges;
})();
