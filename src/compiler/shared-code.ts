import {
	ARRAY_ELEMENTS_OFFSET,
	BoundFunction,
	CACHE_KEY_OFFSET,
	CACHE_MODE_OFFSET,
	CACHE_OTHER_SHAPES,
	CACHE_OTHER_SHAPES_OFFSET,
	CACHE_OTHER_SLOTS_OFFSET,
	CACHE_POLY_COUNT_OFFSET,
	CACHE_SHAPE_OFFSET,
	CACHE_SLOT_OFFSET,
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
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_EXTERNAL_STORAGE,
	OBJECT_FLAGS_OFFSET,
	OBJECT_PROTOTYPE_OFFSET,
	OBJECT_SHAPE_OFFSET,
	OBJECT_STORAGE_MASK,
	OBJECT_STORAGE_OFFSET,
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
	SITE_CACHE_OFFSET,
	SITE_OWN_SHAPE_OFFSET,
	STORAGE_FIELDS_OFFSET,
	SYMBOL_FLAGS_OFFSET,
	SYMBOL_HINT_SHIFT,
	SYMBOL_PRIVATE_SHAPE_OFFSET,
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
		asm.load32(TAG, cell, FUNCTION_INDEX_OFFSET);
		asm.branch32At("hs", TAG, VM, VM_CALL_ENTRY_COUNT_OFFSET, T0, miss);
		asm.load64(T0, VM, VM_CALL_ENTRIES_OFFSET);
		asm.loadIndexed64(T0, T0, TAG, true);
		asm.branchZero64(T0, true, miss);
		asm.load64(cell, cell, FUNCTION_ENVIRONMENT_OFFSET);
	} else {
		asm.loadPair64(cell, T0, cell, FUNCTION_ENVIRONMENT_OFFSET);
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
	} else asm.load64(T0, TAG, PLAIN_FUNCTION_ENTRY_OFFSET);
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
> = { viewElement, privateShape, movedFields, sparseElement, siteSlot };

/**
 * Branches to `miss` unless the site at `site` remembers own fields, whose mode is zero. Most
 * sites that ask a helper don't, so this comes before anything else.
 */
function requireOwnFields(asm: Machine, site: General, miss: Label): void {
	asm.branchByteAt(site, SITE_CACHE_OFFSET + CACHE_MODE_OFFSET, true, asm.near(miss));
}

/**
 * `slot` = where the shape in `shape` has the name of the site at `site`, which remembers own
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
	asm.load16(TAG, shape, SHAPE_COUNT_OFFSET);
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
 * ROW = the word, counted from where the fields of an object start, at which the shape in T0
 * has the name of the site at ROW, or zero when the site doesn't know. The site may be of a
 * store, so it only counts a field that can be written. Leaves CELL and T0 alone.
 */
function siteSlot(asm: Machine, target: SharedCodeTarget): void {
	const { LOADED, ROW, T0, T1 } = target.roles;
	const unknown = asm.label();
	const done = asm.label();
	const operands = { shape: T0, site: ROW, slot: LOADED, temp: T1 };
	requireOwnFields(asm, ROW, unknown);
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
 * next. Everything that it doesn't know is the helper's, which has the same arguments still.
 */
function siteField(asm: Machine, target: SharedCodeTarget): void {
	const { ARGS, CELL, LOADED, RET, ROW, TAG } = target.roles;
	const site = ARGS[3];
	const missed = asm.label();
	const elsewhere = asm.label();
	const open = asm.label();
	requireOwnFields(asm, site, missed);
	asm.constant64(TAG, BigInt(Value.objectClass) << 48n);
	asm.branch64("lo", RET, TAG, asm.near(missed));
	asm.payload(CELL, RET);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	const operands = { shape: LOADED, site, slot: ROW, temp: CELL };
	rememberedSlot(asm, target, operands, false, () => {
		asm.payload(CELL, RET);
		asm.add64Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.storePair64(LOADED, ROW, site, SITE_OWN_SHAPE_OFFSET);
		asm.load16(TAG, CELL, OBJECT_FLAGS_OFFSET);
		asm.branchTest32(TAG, OBJECT_STORAGE_MASK, true, asm.near(elsewhere));
		asm.bind(open);
		asm.loadIndexed64(RET, CELL, ROW, true);
		asm.returnFromShared();
		asm.bind(elsewhere);
		asm.load64(LOADED, CELL, 0);
		movedFields(asm, target);
		asm.branchZero64(CELL, false, asm.near(open));
		asm.jump(missed);
	});
	asm.bind(missed);
}

/**
 * What the entry of a helper that keeps its caller's registers tries before it saves them. Each
 * returns with the answer in RET, or goes on with every operand where it was.
 */
export const KEPT_ANSWERS: ReadonlyMap<
	string,
	(asm: Machine, target: SharedCodeTarget) => void
> = new Map([[HELPERS.getNamed, siteField]]);
