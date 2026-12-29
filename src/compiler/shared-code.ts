import {
	ARRAY_ELEMENTS_OFFSET,
	DISPATCHED_ARGUMENTS,
	FUNCTION_ENVIRONMENT_OFFSET,
	FUNCTION_INDEX_OFFSET,
	HEAP_TYPE_OFFSET,
	HELPERS,
	HeapType,
	NATIVE_DIRECT_ARGUMENTS,
	NATIVE_DIRECT_OFFSET,
	NATIVE_HAS_DIRECT_OFFSET,
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_EXTERNAL_STORAGE,
	OBJECT_FLAGS_OFFSET,
	OBJECT_PROTOTYPE_OFFSET,
	OBJECT_STORAGE_OFFSET,
	RealmFunction,
	RealmHeapType,
	RealmNativeFunction,
	RealmVm,
	SEMANTIC_EPOCH_INITIAL,
	SHAPE_COUNT_OFFSET,
	SHAPE_PROPERTIES_OFFSET,
	SHAPE_PROPERTY_SIZE,
	STORAGE_FIELDS_OFFSET,
	SYMBOL_FLAGS_OFFSET,
	SYMBOL_HINT_SHIFT,
	SYMBOL_PRIVATE_SHAPE_OFFSET,
	TypedArrayKind,
	Value,
	VM_ARRAY_ELEMENTS_EPOCH_OFFSET,
	VM_ARRAY_PROTOTYPE_OFFSET,
	VM_CALL_ENTRIES_OFFSET,
	VM_CALL_ENTRY_COUNT_OFFSET,
} from "./abi.ts";
import type { SHARED_CODE } from "./abi.ts";
import type { Machine, Roles } from "./machine.ts";

export type SharedCode = keyof typeof SHARED_CODE;

export interface SharedCodeTarget {
	readonly roles: Roles;
	/** The machine loads half-precision floats. */
	readonly float16: boolean;
	readonly realms: boolean;
}

/** How `dispatch` goes on in what the call enters. */
export interface Dispatch {
	/** At the address in T0. */
	readonly enter: () => void;
	/** At a helper. */
	readonly runtime: (symbol: string) => void;
}

/**
 * Enters the function in CALLEE: its own code, whose captures go in ARG5, a built-in one that
 * answers without a safepoint, or the runtime for anything else. The site passed all other
 * arguments already, and only code that this compiler made takes all of those in registers.
 */
export function emitDispatch(
	asm: Machine,
	{ roles: { ARGS, CALLEE, ENTRY, T0, TAG, VM }, realms }: SharedCodeTarget,
	{ enter, runtime }: Dispatch,
): void {
	const heapType = realms ? RealmHeapType : HeapType;
	const count = ARGS[3];
	const cell = ARGS[5];
	const builtin = asm.label();
	const other = asm.label();
	const miss = asm.near(other);
	asm.constant64(TAG, Value.heapLow);
	asm.branch64("lo", CALLEE, TAG, miss);
	asm.payload(cell, CALLEE);
	asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
	asm.branch32Immediate("ne", TAG, heapType.function, asm.near(builtin));
	if (realms) {
		// Entering a function of another realm switches realms, which the runtime does.
		asm.load64(T0, cell, RealmFunction.realm);
		asm.loadFar64(TAG, VM, RealmVm.currentRealm);
		asm.branch64("ne", TAG, T0, miss);
	}
	asm.load32(TAG, cell, FUNCTION_INDEX_OFFSET);
	asm.load32(T0, VM, VM_CALL_ENTRY_COUNT_OFFSET);
	asm.branch32("hs", TAG, T0, miss);
	asm.load64(T0, VM, VM_CALL_ENTRIES_OFFSET);
	asm.loadIndexed64(T0, T0, TAG);
	asm.branchZero64(T0, true, miss);
	asm.load64(cell, cell, FUNCTION_ENVIRONMENT_OFFSET);
	enter();
	asm.bind(builtin);
	asm.branch32Immediate("ne", TAG, heapType.nativeFunction, miss);
	asm.branch32Immediate("lt", count, ~NATIVE_DIRECT_ARGUMENTS, miss);
	asm.load8(TAG, cell, NATIVE_HAS_DIRECT_OFFSET);
	asm.branchZero32(TAG, true, miss);
	asm.load64(T0, cell, realms ? RealmNativeFunction.direct : NATIVE_DIRECT_OFFSET);
	enter();
	asm.bind(other);
	// The register of the last argument need not be one that C passes anything in.
	asm.passArgument(7, ENTRY[DISPATCHED_ARGUMENTS - 1]!);
	runtime(HELPERS.callDispatched);
}

/**
 * LOADED = the boxed element at LOADED from ELEMENTS, whose kind is in ROW, or `empty` when that
 * is no kind that gives a Number. Sites read the most common kinds themselves. The argument
 * registers stay as they are, since a miss still passes the operands there.
 */
function viewElement(
	asm: Machine,
	{ roles: { D0, ELEMENTS, LOADED, ROW }, float16 }: SharedCodeTarget,
): void {
	const boxed = asm.label();
	const done = asm.label();
	const unboxed = asm.label();
	const large = asm.label();
	const integers = [
		[TypedArrayKind.uint32, "i32"],
		[TypedArrayKind.uint16, "u16"],
		[TypedArrayKind.int16, "i16"],
		[TypedArrayKind.clamped, "u8"],
		[TypedArrayKind.int8, "i8"],
	] as const;
	const readFloat = (kind: number, bytes: 2 | 4 | 8) => {
		const next = asm.label();
		asm.branch32Immediate("ne", ROW, kind, asm.near(next));
		asm.loadFloat(bytes, D0, ELEMENTS, LOADED);
		asm.jump(unboxed);
		asm.bind(next);
	};
	readFloat(TypedArrayKind.float64, 8);
	for (const [kind, load] of integers) {
		const next = asm.label();
		asm.branch32Immediate("ne", ROW, kind, asm.near(next));
		asm.loadInteger(load, LOADED, ELEMENTS, LOADED);
		// This half of uint32 cannot be represented by an int32 tag.
		if (kind === TypedArrayKind.uint32) asm.branchBit(LOADED, 31, true, asm.near(large));
		asm.jump(boxed);
		asm.bind(next);
	}
	readFloat(TypedArrayKind.float32, 4);
	if (float16) readFloat(TypedArrayKind.float16, 2);
	asm.constant64(LOADED, Value.empty);
	asm.jump(done);
	asm.bind(large);
	asm.uint32ToDouble(D0, LOADED);
	asm.doubleToBits(LOADED, D0);
	asm.jump(done);
	asm.bind(unboxed);
	asm.box(LOADED, D0);
	asm.jump(done);
	asm.bind(boxed);
	asm.tagInt32(LOADED);
	asm.bind(done);
}

/**
 * Makes the private name in ROW remember the shape in T0 when its hint, which any instance
 * may have set, is where that shape has it. Leaves CELL and LOADED alone.
 */
function privateShape(
	asm: Machine,
	{ roles: { ROW, T0, TAG, WORD } }: SharedCodeTarget,
): void {
	const done = asm.label();
	asm.load32(WORD, ROW, SYMBOL_FLAGS_OFFSET);
	asm.shiftRight64(WORD, WORD, SYMBOL_HINT_SHIFT);
	asm.sub32Immediate(WORD, WORD, 1);
	asm.load16(TAG, T0, SHAPE_COUNT_OFFSET);
	asm.branch32("hs", WORD, TAG, asm.near(done));
	asm.move32(TAG, WORD);
	asm.load64(WORD, T0, SHAPE_PROPERTIES_OFFSET);
	asm.add64Shifted(WORD, WORD, TAG, Math.log2(SHAPE_PROPERTY_SIZE));
	asm.load64(WORD, WORD, 0);
	asm.payload(WORD, WORD);
	asm.branch64("ne", WORD, ROW, asm.near(done));
	// Shapes live as long as the heap, so the collector need not know of this.
	asm.store64(T0, ROW, SYMBOL_PRIVATE_SHAPE_OFFSET);
	asm.bind(done);
}

/**
 * Moves CELL, an object with at least one field that aren't in the cell, and whose first word
 * is in LOADED, so that `OBJECT_COMPACT_FIELDS_OFFSET` from it reaches the first field. CELL
 * becomes zero for an exotic object, some of whose fields only the runtime can read. A shape
 * with fields never sits on deferred storage, which leaves embedded storage, whose record
 * begins after the prefix, and external storage, which points at its record there.
 * Clobbers TAG.
 */
function movedFields(
	asm: Machine,
	{ roles: { CELL, LOADED, TAG }, realms }: SharedCodeTarget,
): void {
	const heapType = realms ? RealmHeapType : HeapType;
	const ordinary = asm.label();
	const none = asm.label();
	const record = asm.label();
	const done = asm.label();
	asm.lowBits32(TAG, LOADED, 8);
	asm.branch32Immediate("eq", TAG, heapType.object, asm.near(ordinary));
	asm.branch32Immediate("ne", TAG, heapType.function, asm.near(none));
	asm.bind(ordinary);
	asm.shiftRight64(TAG, LOADED, 8 * OBJECT_FLAGS_OFFSET);
	asm.add64Immediate(CELL, CELL, OBJECT_STORAGE_OFFSET);
	asm.branchBit(TAG, Math.log2(OBJECT_EXTERNAL_STORAGE), false, asm.near(record));
	asm.load64(CELL, CELL, 0);
	asm.bind(record);
	asm.load64(CELL, CELL, STORAGE_FIELDS_OFFSET);
	asm.sub64Immediate(CELL, CELL, OBJECT_COMPACT_FIELDS_OFFSET);
	asm.jump(done);
	asm.bind(none);
	asm.zero(CELL);
	asm.bind(done);
}

/**
 * LOADED = what a read finds at the index in ROW of the Array in CELL, whose count word is in
 * LOADED, or ELEMENTS = 0 when only the runtime can say. A hole inside the dense elements is an
 * absent property, which the prototypes answer for: the Array has the realm's prototype, and
 * neither that one nor `Object.prototype` got an element or another prototype.
 * Clobbers TAG and ROW.
 */
function sparseElement(
	asm: Machine,
	{ roles: { CELL, ELEMENTS, LOADED, ROW, TAG, VM }, realms }: SharedCodeTarget,
): void {
	const inside = asm.label();
	const unknown = asm.label();
	const done = asm.label();
	asm.branch32("hi", LOADED, ROW, asm.near(inside));
	asm.bind(unknown);
	asm.zero(ELEMENTS);
	asm.jump(done);
	asm.bind(inside);
	asm.load64(ELEMENTS, CELL, ARRAY_ELEMENTS_OFFSET);
	asm.loadIndexed64(LOADED, ELEMENTS, ROW);
	asm.branch64Constant("ne", LOADED, Value.hole, TAG, asm.near(done));
	asm.loadFar64(
		TAG,
		VM,
		realms ? RealmVm.arrayElementsEpoch : VM_ARRAY_ELEMENTS_EPOCH_OFFSET,
	);
	asm.branch64Immediate("ne", TAG, SEMANTIC_EPOCH_INITIAL, asm.near(unknown));
	if (realms) {
		asm.loadFar64(TAG, VM, RealmVm.intrinsics);
		asm.load64(TAG, TAG, RealmVm.arrayPrototype);
	} else asm.loadFar64(TAG, VM, VM_ARRAY_PROTOTYPE_OFFSET);
	asm.payload(TAG, TAG);
	asm.load64(ROW, CELL, OBJECT_PROTOTYPE_OFFSET);
	asm.branch64("ne", TAG, ROW, asm.near(unknown));
	asm.constant64(LOADED, Value.undefined);
	asm.bind(done);
}

/**
 * Code that sites of every function have in common, up to where it goes on behind the site. It
 * runs on the frame of its caller and changes only registers that hold no allocated value,
 * and a site may count on the rest of those as each says.
 */
export const SHARED_BODIES: Readonly<
	Record<
		Exclude<SharedCode, "dispatch">,
		(asm: Machine, target: SharedCodeTarget) => void
	>
> = { viewElement, privateShape, movedFields, sparseElement };
