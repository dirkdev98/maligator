import { DATA_VIEW_CALLBACKS, TypedArrayKind } from "./abi.ts";
import { cellView, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { Type } from "./value-types.ts";

/**
 * What code that reads and writes binary data expects of it. Everything here is a guess
 * from how the source names things: machine code checks the object at every access, and
 * leaves for the generic version when a read gives something else.
 */

const CONSTRUCT = runtime("construct");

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

/** The `TypedArrayKind` of the arrays that the global constructor `name` makes, or -1. */
export function viewNamed(name: string): number {
	return Object.hasOwn(KINDS, name) ? KINDS[name]! : -1;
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

/** The `TypedArrayKind` of the array that a value most likely is, or -1. */
export function expectedView(ir: FamilyIr, value: number): number {
	const op = ir.op[value];
	const made = (constructor: number) =>
		ir.op[constructor] === Op.Global ? viewNamed(ir.names[ir.a[constructor]!]!) : -1;
	if (op === Op.Runtime)
		return ir.a[value] === CONSTRUCT ? made(ir.operands[ir.b[value]!]!) : -1;
	if (op === Op.ModuleRead) return cellView(ir.c[value]!);
	if (op !== Op.CallMethod) return -1;
	const method = ir.a[value]!;
	if (ir.op[method] !== Op.GetNamed) return -1;
	const name = ir.names[ir.b[method]!]!;
	const receiver = ir.a[method]!;
	if (makesView(name)) return made(receiver);
	return SAME_KIND.has(name) ? expectedView(ir, receiver) : -1;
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

export function isDataViewMethod(name: string): boolean {
	return ACCESSES.has(name);
}

/** What the `DataView` accessor that a `CallMethod` names reads or writes. */
function namedAccess(ir: FamilyIr, call: number) {
	const method = ir.a[call]!;
	return ir.op[method] === Op.GetNamed
		? ACCESSES.get(ir.names[ir.b[method]!]!)
		: undefined;
}

/**
 * The `DataView` accessor that a `CallMethod` names, when it has an offset and, for a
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
	const count = ir.c[call]!;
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

/** The `TypedArrayKind` of the element that an operation is expected to read, or -1. */
export function expectedElement(ir: FamilyIr, index: number): number {
	const op = ir.op[index];
	if (op === Op.GetElement) return expectedView(ir, ir.a[index]!);
	if (op === Op.ViewRead) return ir.a[index]!;
	if (op !== Op.CallMethod) return -1;
	const access = namedAccess(ir, index);
	return access === undefined || access.writes ? -1 : access.kind;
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
		expectedView(ir, ir.a[index]!) >= 0 &&
		ir.names[ir.b[index]!] === "length"
	);
}

/**
 * The least and the largest Number that a read of binary data is expected to give, or
 * undefined for any other operation. An element that need not be an integer has no bounds.
 */
export function expectedRange(ir: FamilyIr, index: number): Range | undefined {
	const op = ir.op[index];
	if (
		readsViewLength(ir, index) ||
		op === Op.ViewLength ||
		op === Op.LengthRead ||
		op === Op.FieldSlot
	)
		return LENGTHS;
	const kind = expectedElement(ir, index);
	return kind < 0 ? undefined : (RANGES[kind] ?? REALS);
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
	if (op !== Op.CallMethod) return undefined;
	const access = namedAccess(ir, index);
	const given = ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!);
	if (access?.writes !== true || given.length < 3) return undefined;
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
