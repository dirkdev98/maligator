import {
	ARRAY_ELEMENTS_OFFSET,
	BoundFunction,
	CACHE_KEY_OFFSET,
	CACHE_MISSING_EXACT,
	CACHE_MISSING_SHAPES_OFFSET,
	CACHE_MISSING_SHAPE_OFFSET,
	CACHE_MODE_INHERITED_VALUE,
	CACHE_MODE_MISSING,
	CACHE_MODE_OFFSET,
	CACHE_MODE_OWN_ACCESSOR_SLOT,
	CACHE_MODE_OWN_TABLE,
	CACHE_MODE_WATCHED_VALUE,
	CACHE_OBJECT_OFFSET,
	CACHE_OTHER_SHAPES,
	CACHE_OTHER_SHAPES_OFFSET,
	CACHE_OTHER_SLOTS_OFFSET,
	CACHE_POLY_COUNT_OFFSET,
	CACHE_PROTO_OFFSET,
	CACHE_RECEIVER_TYPE_OFFSET,
	CACHE_SHAPE_OFFSET,
	CACHE_SIZE,
	CACHE_SLOT_OFFSET,
	CACHE_TABLE_ROW_OFFSET,
	CACHE_VALUE_OFFSET,
	CACHE_WATCHED_EPOCH_OFFSET,
	CALLABLE_CLASS,
	CHAIN_ROWS_BITS,
	CHAIN_ROWS_SPREAD,
	DISPATCHED_ARGUMENTS,
	FUNCTION_ENVIRONMENT_OFFSET,
	FUNCTION_INDEX_OFFSET,
	HeapType,
	HEAP_TYPE_OFFSET,
	HELPERS,
	KEY_SIZE,
	NATIVE_DIRECT_ARGUMENTS,
	NATIVE_DIRECT_OFFSET,
	NATIVE_HAS_DIRECT_OFFSET,
	OBJECT_CLASS,
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_EXTERNAL_STORAGE,
	OBJECT_FLAGS_OFFSET,
	OBJECT_RECORDED_BIT,
	OBJECT_PROTOTYPE_OFFSET,
	OBJECT_SHAPE_OFFSET,
	OBJECT_STORAGE_OFFSET,
	OBJECT_STORAGE_RECORD,
	PlainIntrinsic,
	PlainVm,
	PLAIN_FUNCTION_ENTRY_OFFSET,
	RealmFunction,
	RealmHeapType,
	RealmIntrinsic,
	RealmNativeFunction,
	RealmVm,
	SEMANTIC_EPOCH_INITIAL,
	SHAPE_ACCESSOR_BIT,
	SHAPE_COUNT_OFFSET,
	SHAPE_PROPERTIES_OFFSET,
	SHAPE_PROPERTY_ATTRIBUTES_OFFSET,
	SHAPE_PROPERTY_SIZE,
	SHAPE_SPECIAL_ATTRIBUTES,
	SHAPE_WRITABLE_BIT,
	ShapeWord,
	SITE_CACHE_OFFSET,
	SITE_OWN_SHAPE_OFFSET,
	SITE_KEY_OFFSET,
	STORAGE_FIELDS_OFFSET,
	STORAGE_OVERFLOW_OFFSET,
	STORAGE_PROTOTYPE_OFFSET,
	SYMBOL_FLAGS_OFFSET,
	SYMBOL_HINT_SHIFT,
	SYMBOL_PRIVATE_SHAPE_OFFSET,
	TABLE_ACCESSOR_BIT,
	TABLE_COUNT_OFFSET,
	TABLE_KIND_BITS,
	TABLE_KIND_SHIFT,
	TABLE_OWNS_DATA_BIT,
	TABLE_ROWS_OFFSET,
	TABLE_ROW_SIZE,
	TABLE_ROW_VALUE_OFFSET,
	TABLE_STRING_KIND,
	TypedArrayKind,
	Value,
	VM_CALL_ENTRIES_OFFSET,
	VM_CALL_ENTRY_COUNT_OFFSET,
} from "./abi.ts";
import type { SHARED_CODE } from "./abi.ts";
import type { General, Label, Machine, Roles } from "./machine.ts";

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
	/** Whether it enters bound functions too, which changes the arguments and the callee. */
	readonly bound?: boolean;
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
	{ roles, realms }: SharedCodeTarget,
	{ enter, runtime, bound }: Dispatch,
): void {
	const { ARGS, CALLEE, ENTRY, T0, TAG, VM } = roles;
	const heapType = realms ? RealmHeapType : HeapType;
	const count = ARGS[3];
	const cell = ARGS[5];
	const builtin = asm.label();
	const other = asm.label();
	const exotic = bound ? asm.label() : other;
	const miss = asm.near(other);
	asm.branch64Constant("lo", CALLEE, Value.heapLow, TAG, miss);
	asm.payload(cell, CALLEE);
	asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
	asm.branch32Immediate("ne", TAG, heapType.function, asm.near(builtin));
	if (realms) {
		// Entering a function of another realm switches realms, which the runtime does.
		asm.load64(T0, cell, RealmFunction.realm);
		asm.loadFar64(TAG, VM, RealmVm.currentRealm);
		asm.branch64("ne", TAG, T0, miss);
		asm.load32(TAG, cell, FUNCTION_INDEX_OFFSET);
		asm.branch32At("hs", TAG, VM, VM_CALL_ENTRY_COUNT_OFFSET, T0, miss);
		asm.load64(T0, VM, VM_CALL_ENTRIES_OFFSET);
		asm.loadIndexed64(T0, T0, TAG, true);
		asm.branchZero64(T0, true, miss);
		asm.load64(cell, cell, FUNCTION_ENVIRONMENT_OFFSET);
	} else {
		asm.loadPair64(cell, T0, cell, FUNCTION_ENVIRONMENT_OFFSET);
		asm.negate64(T0, T0);
		asm.branchZero64(T0, true, miss);
	}
	enter();
	asm.bind(builtin);
	asm.branch32Immediate("ne", TAG, heapType.nativeFunction, asm.near(exotic));
	asm.branch32Immediate("lt", count, ~NATIVE_DIRECT_ARGUMENTS, miss);
	asm.branchByteAt(cell, NATIVE_HAS_DIRECT_OFFSET, false, miss);
	asm.load64(T0, cell, realms ? RealmNativeFunction.direct : NATIVE_DIRECT_OFFSET);
	enter();
	if (bound) {
		asm.bind(exotic);
		asm.branch32Immediate("ne", TAG, heapType.boundFunction, miss);
		boundDispatch(asm, { roles, realms }, enter);
	}
	asm.bind(other);
	// The register of the last argument need not be one that C passes anything in.
	asm.passArgument(7, ENTRY[DISPATCHED_ARGUMENTS - 1]!);
	runtime(HELPERS.callDispatched);
}

/**
 * A bound call may use the ordinary entry table after proving its target can use
 * that table and that its prefixed arguments fit in registers. Until then the
 * fallback still owns the original call's receiver, callee and arguments.
 */
function boundDispatch(
	asm: Machine,
	{
		roles: { ARGS, ENTRY, T0, TAG, VM },
		realms,
	}: Pick<SharedCodeTarget, "roles" | "realms">,
	enter: Dispatch["enter"],
): void {
	const [scratch, receiver, , count, , bound] = ARGS;
	const [first, second, third] = ENTRY;
	const missed = asm.label();
	const miss = asm.near(missed);
	const ready = asm.label();
	const merged = asm.label();
	const one = asm.label();
	const two = asm.label();
	const three = asm.label();

	// IsCallable was required by bind, so the target has a heap cell.
	asm.load64(TAG, bound, BoundFunction.target);
	asm.payload(TAG, TAG);
	asm.load8(scratch, TAG, HEAP_TYPE_OFFSET);
	asm.branch32Immediate(
		"ne",
		scratch,
		(realms ? RealmHeapType : HeapType).function,
		miss,
	);
	if (realms) {
		asm.load64(scratch, TAG, RealmFunction.realm);
		asm.loadFar64(T0, VM, RealmVm.currentRealm);
		asm.branch64("ne", scratch, T0, miss);
		asm.load32(scratch, TAG, FUNCTION_INDEX_OFFSET);
		asm.branch32At("hs", scratch, VM, VM_CALL_ENTRY_COUNT_OFFSET, T0, miss);
		asm.load64(T0, VM, VM_CALL_ENTRIES_OFFSET);
		asm.loadIndexed64(T0, T0, scratch, true);
	} else {
		asm.load64(T0, TAG, PLAIN_FUNCTION_ENTRY_OFFSET);
		asm.negate64(T0, T0);
	}
	asm.branchZero64(T0, true, miss);

	asm.load32(scratch, bound, BoundFunction.count);
	asm.branchZero32(scratch, true, asm.near(ready));
	asm.branch32Immediate("eq", scratch, 1, asm.near(one));
	asm.branch32Immediate("eq", scratch, 2, asm.near(two));
	asm.branch32Immediate("eq", scratch, 3, asm.near(three));
	asm.jump(missed);
	asm.bind(one);
	// A count stored in registers is complemented. An unsigned test also
	// excludes vector counts, which are nonnegative.
	asm.branch32Immediate("lo", count, ~2, miss);
	asm.move64(third, second);
	asm.move64(second, first);
	asm.load64(first, bound, BoundFunction.args);
	asm.jump(merged);
	asm.bind(two);
	asm.branch32Immediate("lo", count, ~1, miss);
	asm.move64(third, first);
	asm.load64(first, bound, BoundFunction.args);
	asm.load64(second, bound, BoundFunction.args + 8);
	asm.jump(merged);
	asm.bind(three);
	asm.branch32Immediate("ne", count, ~0, miss);
	asm.load64(first, bound, BoundFunction.args);
	asm.load64(second, bound, BoundFunction.args + 8);
	asm.load64(third, bound, BoundFunction.args + 16);
	asm.bind(merged);
	asm.sub32(count, count, scratch);
	asm.bind(ready);
	asm.load64(receiver, bound, BoundFunction.receiver);
	// On x64 the original callee is already in its stack word, and CALLEE
	// now holds the entry address. Use the VM argument to write the new callee.
	asm.load64(scratch, bound, BoundFunction.target);
	asm.passArgument(6, scratch);
	asm.payload(TAG, scratch);
	asm.load64(bound, TAG, FUNCTION_ENVIRONMENT_OFFSET);
	asm.move64(scratch, VM);
	enter();
	asm.bind(missed);
	asm.move64(scratch, VM);
}

/**
 * LOADED = the boxed element at LOADED from ELEMENTS, whose kind is in ROW, or `empty` when that
 * is no kind that gives a Number. One that isn't boxed as an int32 is in D0 as well. The argument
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
	const readInteger = (load: "i32" | "u16" | "i16" | "u8" | "i8") => {
		asm.loadInteger(load, LOADED, ELEMENTS, LOADED);
		asm.jump(boxed);
	};
	const past = asm.label();
	asm.branch32Immediate("hi", ROW, TypedArrayKind.int32, asm.near(past));
	const upTo = (kind: number, read: () => void) => {
		const next = asm.label();
		asm.branch32Immediate("hi", ROW, kind, asm.near(next));
		read();
		asm.bind(next);
	};
	upTo(TypedArrayKind.clamped, () => {
		upTo(TypedArrayKind.int8, () => readInteger("i8"));
		readInteger("u8");
	});
	upTo(TypedArrayKind.uint16, () => {
		upTo(TypedArrayKind.int16, () => readInteger("i16"));
		readInteger("u16");
	});
	readInteger("i32");
	asm.bind(past);
	const readFloat = (kind: number, bytes: 2 | 4 | 8) => {
		const next = asm.label();
		asm.branch32Immediate("ne", ROW, kind, asm.near(next));
		asm.loadFloat(bytes, D0, ELEMENTS, LOADED);
		asm.jump(unboxed);
		asm.bind(next);
	};
	readFloat(TypedArrayKind.float64, 8);
	upTo(TypedArrayKind.uint32, () => {
		asm.loadInteger("i32", LOADED, ELEMENTS, LOADED);
		// This half of uint32 cannot be represented by an int32 tag.
		asm.branchBit(LOADED, 31, true, asm.near(large));
		asm.jump(boxed);
	});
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
 * LOADED = the shape word in T0 without the state of its object. Makes the private name in ROW remember it when
 * its hint, which any instance may have set, is where that shape has it. Leaves CELL alone.
 */
function privateShape(
	asm: Machine,
	{ roles: { LOADED, ROW, T0, TAG, WORD } }: SharedCodeTarget,
): void {
	const done = asm.label();
	asm.and64Constant(LOADED, T0, ShapeWord.address);
	asm.load32(WORD, ROW, SYMBOL_FLAGS_OFFSET);
	asm.shiftRight64(WORD, WORD, SYMBOL_HINT_SHIFT);
	asm.sub32Immediate(WORD, WORD, 1);
	asm.load8(TAG, LOADED, SHAPE_COUNT_OFFSET);
	asm.branch32("hs", WORD, TAG, asm.near(done));
	asm.move32(TAG, WORD);
	asm.load64(WORD, LOADED, SHAPE_PROPERTIES_OFFSET);
	asm.add64Shifted(WORD, WORD, TAG, Math.log2(SHAPE_PROPERTY_SIZE));
	asm.load64(WORD, WORD, 0);
	asm.payload(WORD, WORD);
	asm.branch64("ne", WORD, ROW, asm.near(done));
	// Shapes live as long as the heap, so the collector need not know of this.
	asm.and64Constant(LOADED, T0, ShapeWord.layout);
	asm.store64(LOADED, ROW, SYMBOL_PRIVATE_SHAPE_OFFSET);
	asm.bind(done);
	asm.and64Constant(LOADED, T0, ShapeWord.layout);
}

/**
 * Moves CELL, an object with at least one field that aren't in the cell, and whose first word
 * is in LOADED, so that `OBJECT_COMPACT_FIELDS_OFFSET` from it reaches the first field. CELL
 * becomes zero for a type that isn't among the usual ones, since some have fields that only the
 * runtime can read. A shape with fields never sits on deferred storage, which leaves embedded
 * storage, whose record begins after the prefix, and external storage, which points at its
 * record there. Clobbers TAG.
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
	// Every callable, then `Array`, `Map` and `Set`. After those the buffers, their views and
	// promises. The runtime is held to both ranges.
	asm.sub32Immediate(TAG, TAG, heapType.function);
	asm.branch32Immediate("ls", TAG, heapType.set - heapType.function, asm.near(ordinary));
	asm.sub32Immediate(TAG, TAG, heapType.arrayBuffer - heapType.function);
	const span = heapType.promise - heapType.arrayBuffer;
	asm.branch32Immediate("ls", TAG, span, asm.near(ordinary));
	asm.sub32Immediate(TAG, TAG, heapType.date - heapType.arrayBuffer);
	asm.branchZero32(TAG, true, asm.near(ordinary));
	asm.branch32Immediate("ne", TAG, heapType.regexp - heapType.date, asm.near(none));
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
 * LOADED = the element read at ROW from the Array in CELL, or ELEMENTS = 0 when
 * the runtime has to answer. In: the dense count in LOADED. An absent index is
 * undefined for the realm's intrinsic Array prototype while its indexed lookup
 * protector holds. The direct prototype word also rules out dictionary elements.
 * Clobbers TAG and ROW.
 */
function sparseElement(
	asm: Machine,
	{ roles: { CELL, ELEMENTS, LOADED, ROW, TAG, VM }, realms }: SharedCodeTarget,
): void {
	const inside = asm.label();
	const absent = asm.label();
	const unknown = asm.label();
	const done = asm.label();
	asm.branch32("hi", LOADED, ROW, asm.near(inside));
	// Negative integers name ordinary properties outside the indexed lookup protector.
	asm.branchNegative32(ROW, asm.near(unknown));
	asm.jump(absent);
	asm.bind(inside);
	asm.load64(ELEMENTS, CELL, ARRAY_ELEMENTS_OFFSET);
	asm.loadIndexed64(LOADED, ELEMENTS, ROW);
	asm.branch64Constant("ne", LOADED, Value.hole, TAG, asm.near(done));
	asm.bind(absent);
	asm.loadFar64(TAG, VM, (realms ? RealmVm : PlainVm).arrayElementsEpoch);
	asm.branch64Immediate("ne", TAG, SEMANTIC_EPOCH_INITIAL, asm.near(unknown));
	if (realms) {
		asm.loadFar64(TAG, VM, RealmVm.intrinsics);
		asm.load64(TAG, TAG, RealmIntrinsic.arrayPrototype);
	} else asm.loadFar64(TAG, VM, PlainIntrinsic.arrayPrototype);
	asm.payload(TAG, TAG);
	asm.load64(ELEMENTS, CELL, OBJECT_PROTOTYPE_OFFSET);
	asm.branch64("ne", TAG, ELEMENTS, asm.near(unknown));
	asm.constant64(LOADED, Value.undefined);
	asm.jump(done);
	asm.bind(unknown);
	asm.zero(ELEMENTS);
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
> = {
	viewElement,
	privateShape,
	movedFields: (asm, target) => {
		const { CELL, LOADED, T0 } = target.roles;
		const inCell = asm.label();
		asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
		asm.branchBit(T0, OBJECT_RECORDED_BIT, false, asm.near(inCell));
		movedFields(asm, target);
		asm.bind(inCell);
	},
	sparseElement,
	siteSlot,
};

/**
 * `slot` = where the shape at `shape` has the name of the site at `site`, which remembers own
 * fields: a store's as one that it may write. `known` emits what follows then, and the code
 * goes on behind this without an answer. Clobbers `temp` and TAG.
 */
function rememberedSlot(
	asm: Machine,
	{ roles: { SPARE, TAG } }: SharedCodeTarget,
	{
		shape,
		site,
		slot,
		temp,
	}: Readonly<Record<"shape" | "site" | "slot" | "temp", General>>,
	writable: boolean,
	known: () => void,
): void {
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const none = asm.label();
	const others = asm.label();
	const found = asm.label();
	asm.load8(slot, site, cache(CACHE_SLOT_OFFSET));
	asm.branch64At("eq", shape, site, cache(CACHE_SHAPE_OFFSET), TAG, asm.near(found));
	// A shape that the site never met may well have the name where the first one has it.
	asm.load8(TAG, shape, SHAPE_COUNT_OFFSET);
	asm.branch32("hs", slot, TAG, asm.near(others));
	asm.load64(temp, shape, SHAPE_PROPERTIES_OFFSET);
	asm.add64Shifted(temp, temp, slot, Math.log2(SHAPE_PROPERTY_SIZE));
	asm.load64(TAG, temp, 0);
	asm.branch64At("ne", TAG, site, cache(CACHE_KEY_OFFSET), SPARE, asm.near(others));
	asm.load8(TAG, temp, SHAPE_PROPERTY_ATTRIBUTES_OFFSET);
	if (writable) {
		asm.branchTest32(TAG, SHAPE_SPECIAL_ATTRIBUTES, true, asm.near(none));
		asm.branchBit(TAG, SHAPE_WRITABLE_BIT, false, asm.near(none));
	} else asm.branchBit(TAG, SHAPE_ACCESSOR_BIT, true, asm.near(none));
	asm.bind(found);
	known();
	asm.bind(others);
	for (let other = 0; other < CACHE_OTHER_SHAPES; ++other) {
		asm.load8(TAG, site, cache(CACHE_POLY_COUNT_OFFSET));
		asm.branch32Immediate("ls", TAG, other, asm.near(none));
		asm.load8(slot, site, cache(CACHE_OTHER_SLOTS_OFFSET) + other);
		asm.branch64At(
			"eq",
			shape,
			site,
			cache(CACHE_OTHER_SHAPES_OFFSET) + other * KEY_SIZE,
			TAG,
			asm.near(found),
		);
	}
	asm.bind(none);
}

/**
 * ROW = the word, counted from where the fields of an object start, at which the shape at T0
 * has the name of the site at ROW, or zero when the site doesn't know. The site may be of a
 * store, so it only counts a field that can be written. Leaves CELL and T0 alone.
 */
function siteSlot(asm: Machine, target: SharedCodeTarget): void {
	const { LOADED, ROW, T0, T1 } = target.roles;
	const unknown = asm.label();
	const done = asm.label();
	const operands = { shape: T0, site: ROW, slot: LOADED, temp: T1 };
	// The mode of a row of own fields is zero.
	asm.branchByteAt(ROW, SITE_CACHE_OFFSET + CACHE_MODE_OFFSET, true, asm.near(unknown));
	rememberedSlot(asm, target, operands, true, () => {
		asm.add64Immediate(ROW, LOADED, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.jump(asm.near(done));
	});
	asm.bind(unknown);
	asm.zero(ROW);
	asm.bind(done);
}

/**
 * Answers a named read whose site has met other shapes than the last one, when one of them, or
 * the slot that the first has the name in, fits the receiver. The site then expects this shape
 * next. A receiver without such a field may still get its answer from a row for something else.
 * Everything that no row knows is the helper's, which has the same arguments still.
 */
function siteField(asm: Machine, target: SharedCodeTarget): void {
	const { ARGS, CELL, LOADED, RET, ROW, TAG } = target.roles;
	const site = ARGS[3];
	const missed = asm.label();
	const elsewhere = asm.label();
	const open = asm.label();
	const notOwn = asm.label();
	// The mode of a row of own fields is zero. Most sites that ask have another, so it's first.
	asm.load8(ROW, site, SITE_CACHE_OFFSET + CACHE_MODE_OFFSET);
	asm.branchZero32(ROW, false, asm.near(notOwn));
	asm.branch64Constant(
		"lo",
		RET,
		BigInt(Value.objectClass) << 48n,
		TAG,
		asm.near(missed),
	);
	asm.payload(CELL, RET);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.and64Constant(LOADED, LOADED, ShapeWord.address);
	const operands = { shape: LOADED, site, slot: ROW, temp: CELL };
	rememberedSlot(asm, target, operands, false, () => {
		asm.payload(CELL, RET);
		asm.add64Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
		asm.and64Constant(TAG, LOADED, ShapeWord.unrecorded);
		asm.storePair64(TAG, ROW, site, SITE_OWN_SHAPE_OFFSET);
		asm.branchBit(LOADED, OBJECT_RECORDED_BIT, true, asm.near(elsewhere));
		asm.bind(open);
		asm.loadIndexed64(RET, CELL, ROW, true);
		asm.returnFromShared();
		asm.bind(elsewhere);
		asm.load64(LOADED, CELL, 0);
		movedFields(asm, target);
		asm.branchZero64(CELL, false, asm.near(open));
		asm.jump(missed);
	});
	siteChain(asm, target, asm.near(missed));
	asm.bind(notOwn);
	siteRow(asm, target, asm.near(missed));
	asm.bind(missed);
}

/**
 * Answers a named read whose site has a row of the mode in ROW, not that of own fields: a name
 * of the prototype chain or one that isn't there, an entry in the table of an object with many
 * names, or a member of a built-in object. Each is the runtime's own test of such a row, and
 * the runtime clears a row or moves its epoch when anything that it depends on changes.
 */
function siteRow(asm: Machine, target: SharedCodeTarget, miss: Label): void {
	const { ARGS, CELL, LOADED, RET, ROW, SPARE, TAG, VM } = target.roles;
	const site = ARGS[3];
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const elsewhere = asm.label();
	const chain = asm.label();
	const watched = asm.label();
	const accessor = asm.label();
	const openObject = () => {
		asm.branch64Constant("lo", RET, BigInt(Value.objectClass) << 48n, TAG, miss);
		asm.payload(CELL, RET);
	};
	asm.branch32Immediate("eq", ROW, CACHE_MODE_INHERITED_VALUE, asm.near(chain));
	asm.branch32Immediate("ne", ROW, CACHE_MODE_MISSING, asm.near(elsewhere));
	asm.bind(chain);
	siteChain(asm, target, miss);

	asm.bind(elsewhere);
	asm.branch32Immediate("ne", ROW, CACHE_MODE_OWN_TABLE, asm.near(watched));
	openObject();
	siteTable(asm, target, miss);
	asm.load64(RET, CELL, TABLE_ROW_VALUE_OFFSET);
	asm.returnFromShared();

	asm.bind(watched);
	asm.branch32Immediate("ne", ROW, CACHE_MODE_WATCHED_VALUE, asm.near(accessor));
	openObject();
	asm.branch64At("ne", CELL, site, cache(CACHE_OBJECT_OFFSET), SPARE, miss);
	const { watchedMethodsEpoch } = target.realms ? RealmVm : PlainVm;
	asm.loadFar64(TAG, VM, watchedMethodsEpoch);
	asm.load32(LOADED, site, cache(CACHE_WATCHED_EPOCH_OFFSET));
	asm.branch64("ne", TAG, LOADED, miss);
	asm.load64(RET, site, cache(CACHE_VALUE_OFFSET));
	asm.returnFromShared();

	asm.bind(accessor);
	asm.branch32Immediate("ne", ROW, CACHE_MODE_OWN_ACCESSOR_SLOT, miss);
	openObject();
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.and64Constant(LOADED, LOADED, ShapeWord.state);
	asm.branch64At("ne", LOADED, site, cache(CACHE_SHAPE_OFFSET), SPARE, miss);
	asm.load8(ROW, site, cache(CACHE_SLOT_OFFSET));
	asm.add64Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
	// A bare undefined field is an accessor without either endpoint. Other
	// payloads go through the helper, where calls and throws have rooted operands.
	asm.constant64(TAG, Value.undefined);
	asm.loadIndexed64(LOADED, CELL, ROW, true);
	asm.branch64("ne", LOADED, TAG, miss);
	asm.move64(RET, LOADED);
	asm.returnFromShared();
}

/**
 * Answers a named read of an ordinary object that has all its properties in its shape, which
 * lacks the name: from the site's row for a name on the prototype chain, or else from the
 * VM's rows for all sites, since a site has room for only one such prototype. A row with a
 * value may come from an object of another type. It says what the chain has, which is what an
 * ordinary object of that shape and prototype gets. An empty site has no key and finds none.
 */
function siteChain(asm: Machine, target: SharedCodeTarget, miss: Label): void {
	const { ARGS, CELL, LOADED, RET, ROW, SPARE, TAG, VM } = target.roles;
	const site = ARGS[3];
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const recorded = asm.label();
	const opened = asm.label();
	const missing = asm.label();
	const absent = asm.label();
	const others = asm.label();
	const deferred = Math.log2(OBJECT_EXTERNAL_STORAGE) + 8 * OBJECT_FLAGS_OFFSET;
	// The count and the mode. A row has a count when a change to its chain clears it.
	const counted = (mode: number) => (mode << 8) | 1;

	asm.branchClass(RET, OBJECT_CLASS, false, miss);
	asm.payload(CELL, RET);
	asm.loadPair64(LOADED, ROW, CELL, 0);
	asm.add64Immediate(CELL, CELL, OBJECT_STORAGE_OFFSET);
	asm.branchBit(ROW, OBJECT_RECORDED_BIT, true, asm.near(recorded));
	// Only an ordinary object is compact, and another type may have the name in its own way.
	asm.branchBit(LOADED, deferred, true, miss);
	// The prototype is at the start of a record, or in its place.
	asm.bind(opened);
	asm.and64Constant(ROW, ROW, ShapeWord.address);
	asm.load64(LOADED, CELL, STORAGE_PROTOTYPE_OFFSET);
	asm.branch64At("ne", LOADED, site, cache(CACHE_PROTO_OFFSET), SPARE, asm.near(others));
	asm.load16(CELL, site, cache(CACHE_POLY_COUNT_OFFSET));
	asm.branch32Immediate(
		"ne",
		CELL,
		counted(CACHE_MODE_INHERITED_VALUE),
		asm.near(missing),
	);
	asm.branch64At("ne", ROW, site, cache(CACHE_SHAPE_OFFSET), SPARE, asm.near(others));
	asm.load64(RET, site, cache(CACHE_VALUE_OFFSET));
	asm.returnFromShared();
	asm.bind(missing);
	asm.branch32Immediate("ne", CELL, counted(CACHE_MODE_MISSING), asm.near(others));
	asm.load8(TAG, site, cache(CACHE_RECEIVER_TYPE_OFFSET));
	asm.branch32Immediate("ne", TAG, CACHE_MISSING_EXACT, asm.near(others));
	for (const offset of [
		CACHE_SHAPE_OFFSET,
		CACHE_MISSING_SHAPE_OFFSET,
		CACHE_MISSING_SHAPES_OFFSET,
		CACHE_MISSING_SHAPES_OFFSET + KEY_SIZE,
	])
		asm.branch64At("eq", ROW, site, cache(offset), SPARE, asm.near(absent));

	// The hash of `mal_inherited_stub_hash`.
	asm.bind(others);
	asm.xorRotated64(CELL, ROW, LOADED, 32);
	asm.load64(TAG, site, cache(CACHE_KEY_OFFSET));
	asm.xorRotated64(CELL, CELL, TAG, 48);
	asm.constant64(TAG, CHAIN_ROWS_SPREAD);
	asm.multiply64(CELL, CELL, TAG);
	asm.shiftRight64(CELL, CELL, 64 - CHAIN_ROWS_BITS);
	asm.add64Shifted(CELL, CELL, CELL, Math.log2(CACHE_SIZE / KEY_SIZE - 1));
	asm.load64(TAG, VM, (target.realms ? RealmVm : PlainVm).chainRows);
	asm.branchZero64(TAG, true, miss);
	asm.add64Shifted(CELL, TAG, CELL, Math.log2(KEY_SIZE));
	for (const last of [false, true]) {
		const other = asm.label();
		const next = last ? miss : asm.near(other);
		asm.branch64At("ne", ROW, CELL, CACHE_SHAPE_OFFSET, SPARE, next);
		asm.branch64At("ne", LOADED, CELL, CACHE_PROTO_OFFSET, SPARE, next);
		asm.load64(TAG, site, cache(CACHE_KEY_OFFSET));
		asm.branch64At("ne", TAG, CELL, CACHE_KEY_OFFSET, SPARE, next);
		const lacks = asm.label();
		asm.load16(TAG, CELL, CACHE_POLY_COUNT_OFFSET);
		asm.branch32Immediate(
			"ne",
			TAG,
			counted(CACHE_MODE_INHERITED_VALUE),
			asm.near(lacks),
		);
		asm.load64(RET, CELL, CACHE_VALUE_OFFSET);
		asm.returnFromShared();
		asm.bind(lacks);
		asm.branch32Immediate("ne", TAG, counted(CACHE_MODE_MISSING), miss);
		asm.load8(TAG, CELL, CACHE_RECEIVER_TYPE_OFFSET);
		asm.branch32Immediate("eq", TAG, CACHE_MISSING_EXACT, asm.near(absent));
		asm.jump(miss);
		if (last) break;
		asm.bind(other);
		asm.addOffset64(CELL, CELL, CACHE_SIZE << CHAIN_ROWS_BITS);
	}
	asm.bind(absent);
	asm.constant64(RET, Value.undefined);
	asm.returnFromShared();

	asm.bind(recorded);
	const heapType = target.realms ? RealmHeapType : HeapType;
	asm.lowBits32(TAG, LOADED, 8);
	asm.branch32Immediate("ne", TAG, heapType.object, miss);
	storageRecord(asm, target);
	asm.load64(TAG, CELL, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(TAG, false, miss);
	asm.jump(opened);
}

/**
 * CELL = the storage record of an object that has one, from CELL, which is where that begins
 * or a pointer to it is. LOADED = the object's first word.
 */
function storageRecord(
	asm: Machine,
	{ roles: { CELL, LOADED } }: SharedCodeTarget,
): void {
	const embedded = asm.label();
	const external = Math.log2(OBJECT_EXTERNAL_STORAGE) + 8 * OBJECT_FLAGS_OFFSET;
	asm.branchBit(LOADED, external, false, asm.near(embedded));
	asm.load64(CELL, CELL, 0);
	asm.bind(embedded);
}

/**
 * CELL = the row that the site remembers in the table of CELL, the object in RET, when that
 * still has the site's name there with a value. The name proves the row, whichever object
 * the site met before. Only the runtime can read the table of an object of another type.
 */
function siteTable(asm: Machine, target: SharedCodeTarget, miss: Label): void {
	const { ARGS, CELL, LOADED, RET, ROW, TAG } = target.roles;
	const heapType = target.realms ? RealmHeapType : HeapType;
	const site = ARGS[3];
	const ordinary = asm.label();
	asm.loadPair64(LOADED, ROW, CELL, 0);
	asm.and64Constant(ROW, ROW, ShapeWord.address);
	asm.branchClass(RET, CALLABLE_CLASS, true, asm.near(ordinary));
	asm.lowBits32(TAG, LOADED, 8);
	asm.branch32Immediate("ne", TAG, heapType.object, miss);
	asm.bind(ordinary);
	// The keys of a table don't repeat those of the shape only while that has none.
	asm.load8(TAG, ROW, SHAPE_COUNT_OFFSET);
	asm.branchZero32(TAG, false, miss);
	const record = Math.log2(OBJECT_STORAGE_RECORD) + 8 * OBJECT_FLAGS_OFFSET;
	asm.branchBit(LOADED, record, false, miss);
	asm.add64Immediate(CELL, CELL, OBJECT_STORAGE_OFFSET);
	storageRecord(asm, target);
	asm.load64(CELL, CELL, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(CELL, true, miss);
	asm.load32(ROW, site, SITE_CACHE_OFFSET + CACHE_TABLE_ROW_OFFSET);
	asm.sub32Immediate(ROW, ROW, 1);
	asm.load32(TAG, CELL, TABLE_COUNT_OFFSET);
	asm.branch32("hs", ROW, TAG, miss);
	asm.load64(CELL, CELL, TABLE_ROWS_OFFSET);
	asm.add64Shifted(CELL, CELL, ROW, Math.log2(TABLE_ROW_SIZE));
	asm.load64(ROW, CELL, 0);
	asm.payload(LOADED, ROW);
	asm.load64(TAG, site, SITE_CACHE_OFFSET + CACHE_KEY_OFFSET);
	asm.payload(TAG, TAG);
	asm.branch64("ne", LOADED, TAG, miss);
	asm.shiftRight64(ROW, ROW, TABLE_KIND_SHIFT);
	asm.branchTest32(ROW, 1 << (TABLE_ACCESSOR_BIT - TABLE_KIND_SHIFT), true, miss);
	asm.branchTest32(ROW, 1 << (TABLE_OWNS_DATA_BIT - TABLE_KIND_SHIFT), true, miss);
	asm.lowBits32(ROW, ROW, TABLE_KIND_BITS);
	asm.branch32Immediate("ne", ROW, TABLE_STRING_KIND, miss);
}

function fixedSymbolField(asm: Machine, target: SharedCodeTarget): void {
	const { ARGS, SPARE } = target.roles;
	const miss = asm.label();
	asm.branch64At("ne", ARGS[2], ARGS[3], SITE_KEY_OFFSET, SPARE, asm.near(miss));
	siteField(asm, target);
	asm.bind(miss);
}

/**
 * What the entry of a helper that keeps its caller's registers tries before it saves them. Each
 * returns with the answer in RET, or goes on with every operand where it was.
 */
export const KEPT_ANSWERS: ReadonlyMap<
	string,
	(asm: Machine, target: SharedCodeTarget) => void
> = new Map([
	[HELPERS.getNamed, siteField],
	[HELPERS.getFixedSymbol, fixedSymbolField],
]);
