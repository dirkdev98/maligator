import {
	ADDITION_CHILD_OFFSET,
	ADDITION_EPOCH_OFFSET,
	ADDITION_KEY_OFFSET,
	ADDITION_KEY_SPREAD,
	ADDITION_PROTOTYPE_OFFSET,
	ADDITION_ROWS_BITS,
	ADDITION_ROW_SIZE,
	ADDITION_SHAPE_OFFSET,
	ADDITION_SLOT_OFFSET,
	ANCESTRY_ROWS_BITS,
	ANCESTRY_ROW_SHIFT,
	ATOM_ROWS_BITS,
	ATOM_ROWS_SHIFT,
	ATOM_ROW_ATOM_OFFSET,
	ATOM_ROW_EPOCH_OFFSET,
	ATOM_ROW_SIZE,
	CACHE_KEY_OFFSET,
	CACHE_SHAPE_OFFSET,
	CACHE_SIZE,
	CACHE_VALUE_OFFSET,
	CALLABLE_CLASS,
	CELL_UNIT_SHIFT,
	CHAIN_ROWS_BITS,
	HEAP_DIRTY_OFFSET,
	HEAP_MARK_OFFSET,
	HEAP_OLD,
	HEAP_REMEMBERED,
	HEAP_TYPE_OFFSET,
	HeapType,
	INSTANCE_RECORDS,
	ISOLATE_ADDITIONS_OFFSET,
	ISOLATE_PROTOTYPE_EPOCH_OFFSET,
	KEY_SIZE,
	MISSING_EPOCH_OFFSET,
	MISSING_KEY_OFFSET,
	MISSING_PROTOTYPE_OFFSET,
	MISSING_ROWS_BITS,
	MISSING_ROW_SIZE,
	OBJECT_CLASS,
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_EXTENSIBLE_FLAG,
	OBJECT_EXTERNAL_STORAGE,
	OBJECT_FLAGS_OFFSET,
	OBJECT_OBSERVED_BIT,
	OBJECT_PROTOTYPE_OFFSET,
	OBJECT_RECORDED_BIT,
	OBJECT_SHAPE_OFFSET,
	OBJECT_SLOT_CAPACITY_OFFSET,
	OBJECT_STORAGE_OFFSET,
	OBJECT_STORAGE_RECORD,
	PROPERTY_ROWS_BITS,
	PROPERTY_ROWS_SPREAD,
	PROPERTY_ROW_ABSENT,
	PROPERTY_ROW_FUNCTION_CHAIN_OFFSET,
	PROPERTY_ROW_INHERITED,
	PROPERTY_ROW_KEY_OFFSET,
	PROPERTY_ROW_PROTOTYPE_OFFSET,
	PROPERTY_ROW_SIZE,
	PROPERTY_ROW_SLOT_OFFSET,
	PROPERTY_ROW_STORABLE_OFFSET,
	PlainIntrinsic,
	PlainVm,
	RealmHeapType,
	RealmIntrinsic,
	RealmVm,
	SEMANTIC_EPOCH_INITIAL,
	SHAPE_ADDRESS_SHIFT,
	SITE_OWN_FIELD_OFFSET,
	STORAGE_OVERFLOW_OFFSET,
	STORAGE_PROTOTYPE_OFFSET,
	STRING_ATOM_BIT,
	STRING_CLASS,
	STRING_FLAGS_OFFSET,
	STRING_INLINE_LATIN1,
	STRING_KIND_BITS,
	STRING_LENGTH_OFFSET,
	STRING_UNITS_OFFSET,
	SYMBOL_CLASS,
	ShapeWord,
	TABLE_COUNT_OFFSET,
	TABLE_ENTRY_CAPACITY_OFFSET,
	TABLE_FLAGS_OFFSET,
	TABLE_INDEX_ORDER_OFFSET,
	TABLE_KEYS_OFFSET,
	TABLE_KIND_SHIFT,
	TABLE_NAMES,
	TABLE_ORDINAL_INDICES,
	TABLE_PLAIN_NUMBER,
	TABLE_ROWS_OFFSET,
	TABLE_ROW_SIZE,
	TABLE_ROW_STATE_BITS,
	TABLE_ROW_VALUE_OFFSET,
	TABLE_SIZE_OFFSET,
	TABLE_SLOT_CAPACITY_OFFSET,
	TABLE_SMALL_MIN_CAPACITY,
	TABLE_STORE_FLAGS,
	TABLE_SYMBOLS,
	VM_ANCESTRY_HEADS_OFFSET,
	VM_ISOLATE_OFFSET,
	VM_MARKING_OFFSET,
	Value,
} from "./abi.ts";
import type { General, Label, Machine } from "./machine.ts";
import type { SharedCodeTarget } from "./shared-code.ts";

/** Another type may have the name in its own way, also when its fields are in its cell. */
export function requireOrdinary(
	asm: Machine,
	{ roles: { CELL, TAG }, realms }: SharedCodeTarget,
	unknown: Label,
): void {
	asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
	const { object } = realms ? RealmHeapType : HeapType;
	asm.branch32Immediate("ne", TAG, object, unknown);
}

/**
 * ROW = the one row that the VM can have for `key` in the shape at LOADED, which may be of
 * another shape or name.
 */
export function findPropertyRow(
	asm: Machine,
	{ roles: { LOADED, ROW, TAG, VM }, realms }: SharedCodeTarget,
	key: General,
	unknown: Label,
): void {
	// The hash of `mal_stub_hash`.
	asm.constant64(TAG, PROPERTY_ROWS_SPREAD);
	asm.multiply32(ROW, key, TAG);
	asm.shiftRight64(ROW, ROW, 32 - PROPERTY_ROWS_BITS);
	asm.shiftRight64(TAG, LOADED, SHAPE_ADDRESS_SHIFT);
	asm.xor32(ROW, ROW, TAG);
	asm.lowBits32(ROW, ROW, PROPERTY_ROWS_BITS);
	asm.load64(TAG, VM, (realms ? RealmVm : PlainVm).propertyRows);
	asm.branchZero64(TAG, true, unknown);
	asm.add64Shifted(ROW, TAG, ROW, Math.log2(PROPERTY_ROW_SIZE));
}

/**
 * Puts the atom of the string in `key` in its place and goes to `again`, when the VM has it for
 * that string. The rows are under atoms, where a program may have cut its names from a text.
 * Goes to `unknown` with a symbol or an atom, and with any string that the VM doesn't have. Clobbers ROW.
 */
export function takeAtom(
	asm: Machine,
	{ roles: { ROW, SPARE, TAG, VM }, realms }: SharedCodeTarget,
	key: General,
	again: Label,
	unknown: Label,
): void {
	const words = realms ? RealmVm : PlainVm;
	asm.branchClass(key, STRING_CLASS, false, unknown);
	asm.and64Constant(ROW, key, ShapeWord.address);
	asm.load64(TAG, ROW, STRING_FLAGS_OFFSET);
	asm.branchBit(TAG, STRING_ATOM_BIT, true, unknown);
	// The hash of `mal_vm_atom_memo_slot`.
	asm.shiftRight64(TAG, ROW, ATOM_ROWS_SHIFT);
	asm.xor64(TAG, TAG, ROW);
	asm.bits64(TAG, TAG, ATOM_ROWS_SHIFT, ATOM_ROWS_BITS);
	asm.add64Shifted(TAG, TAG, TAG, 1);
	asm.add64Shifted(TAG, VM, TAG, Math.log2(ATOM_ROW_SIZE / 3));
	asm.addOffset64(TAG, TAG, words.atomRows);
	asm.branch64At("ne", ROW, TAG, 0, SPARE, unknown);
	asm.addOffset64(ROW, VM, words.heapEpoch);
	asm.load32(ROW, ROW, 0);
	asm.branch32At("ne", ROW, TAG, ATOM_ROW_EPOCH_OFFSET, SPARE, unknown);
	asm.load64(ROW, TAG, ATOM_ROW_ATOM_OFFSET);
	asm.branchZero64(ROW, true, unknown);
	asm.boxPointer(key, ROW, Value.heapLow);
	asm.jump(again);
}

/**
 * Goes to `unknown` unless what the row at ROW says of the prototype chain of the object in
 * CELL still holds. That of an object with a record is in the one at `storage`. Clobbers LOADED
 * and TAG.
 */
export function requireChainOfRow(
	asm: Machine,
	{ roles: { CELL, LOADED, ROW, SPARE, TAG, VM } }: SharedCodeTarget,
	unknown: Label,
	storage?: General,
): void {
	if (storage === undefined) asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
	else asm.load64(TAG, storage, STORAGE_PROTOTYPE_OFFSET);
	asm.branch64At("ne", TAG, ROW, PROPERTY_ROW_PROTOTYPE_OFFSET, SPARE, unknown);
	asm.load32(LOADED, ROW, PROPERTY_ROW_SLOT_OFFSET);
	asm.load64(TAG, VM, VM_ISOLATE_OFFSET);
	asm.load64(TAG, TAG, ISOLATE_PROTOTYPE_EPOCH_OFFSET);
	asm.branch64("ne", TAG, LOADED, unknown);
}

/** Goes to `unknown` with a key that no row is for. Where the key of a row is asked for, that says it. */
function requireName(asm: Machine, key: General, unknown: Label): void {
	const named = asm.label();
	asm.branchClass(key, STRING_CLASS, true, named);
	asm.branchClass(key, SYMBOL_CLASS, false, unknown);
	asm.bind(named);
}

/**
 * LOADED = the shape of the object in CELL, whose fields are all in its cell. Goes to `recorded`
 * with the shape word of an ordinary object that has a record, and to `unknown` with any other
 * object, and with `stores` also where other code has to know of a store.
 */
function openShape(
	asm: Machine,
	target: SharedCodeTarget,
	stores: boolean,
	unknown: Label,
	recorded = unknown,
): void {
	const { CELL, LOADED } = target.roles;
	requireOrdinary(asm, target, unknown);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.branchBit(LOADED, OBJECT_RECORDED_BIT, true, recorded);
	if (stores) asm.branchBit(LOADED, OBJECT_OBSERVED_BIT, true, unknown);
	asm.and64Constant(LOADED, LOADED, ShapeWord.address);
}

/** ROW = the record of the ordinary object in CELL, which has one. */
function openNumberedRecord(
	asm: Machine,
	{ roles: { CELL, LOADED, ROW } }: SharedCodeTarget,
): void {
	const outside = asm.label();
	const done = asm.label();
	const external = Math.log2(OBJECT_EXTERNAL_STORAGE);
	asm.load8(LOADED, CELL, OBJECT_FLAGS_OFFSET + (external >>> 3));
	asm.branchBit(LOADED, external & 7, true, asm.near(outside));
	asm.add64Immediate(ROW, CELL, OBJECT_STORAGE_OFFSET);
	asm.jump(asm.near(done));
	asm.bind(outside);
	asm.load64(ROW, CELL, OBJECT_STORAGE_OFFSET);
	asm.bind(done);
}

/**
 * ROW = the plain numbered row at `key` for the recorded object in CELL. Consecutive
 * indices in their own order address a row directly. Other consecutive keys can be found
 * by their distance from the first row. If neither locates a row, `outside` receives the
 * row count in TAG and the base of the rows in ROW.
 */
export function requireNumberedRow(
	asm: Machine,
	target: SharedCodeTarget,
	key: General,
	stores: boolean,
	unknown: Label,
	outside = unknown,
	notIndex = unknown,
): void {
	const { LOADED, ROW, TAG } = target.roles;
	// Negative numbers name strings, even if their low bits match an indexed row.
	asm.branchUnlessIndex(key, notIndex);
	openNumberedRecord(asm, target);
	asm.load64(ROW, ROW, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(ROW, true, unknown);
	asm.load32(LOADED, ROW, TABLE_FLAGS_OFFSET);
	if (stores) asm.branchTest32(LOADED, TABLE_STORE_FLAGS, true, unknown);
	asm.load32(TAG, ROW, TABLE_COUNT_OFFSET);
	asm.load64(ROW, ROW, TABLE_ROWS_OFFSET);
	const ordinal = asm.label();
	const attributes = asm.label();
	const ordinalBit =
		8 * (TABLE_KEYS_OFFSET - TABLE_FLAGS_OFFSET) + Math.log2(TABLE_ORDINAL_INDICES);
	asm.branchBit(LOADED, ordinalBit, true, asm.near(ordinal));
	asm.branchZero32(TAG, true, unknown);
	asm.load32(LOADED, ROW, 0);
	asm.sub32(LOADED, key, LOADED);
	const within = asm.label();
	asm.branch32("lo", LOADED, TAG, asm.near(within));
	asm.negate32(LOADED, LOADED);
	asm.branch32("hs", LOADED, TAG, outside);
	asm.bind(within);
	asm.add64Shifted(ROW, ROW, LOADED, Math.log2(TABLE_ROW_SIZE));
	asm.load64(TAG, ROW, 0);
	asm.branch32("ne", TAG, key, unknown);
	asm.jump(asm.near(attributes));
	asm.bind(ordinal);
	asm.branch32("hs", key, TAG, outside);
	asm.add64Index(ROW, ROW, key, Math.log2(TABLE_ROW_SIZE));
	asm.load64(TAG, ROW, 0);
	asm.bind(attributes);
	asm.bits64(TAG, TAG, TABLE_KIND_SHIFT, TABLE_ROW_STATE_BITS);
	asm.branch32Immediate("ne", TAG, TABLE_PLAIN_NUMBER, unknown);
}

/**
 * ROW = the plain numbered row at `key`, a text of one digit, for the recorded object in CELL,
 * which it takes. The last row of a consecutive tail tells where to check for the digit in either order.
 */
export function requireDigitRow(
	asm: Machine,
	target: SharedCodeTarget,
	key: General,
	unknown: Label,
	stores = false,
): void {
	const { CELL, LOADED, ROW, TAG } = target.roles;
	asm.takeClass(ROW, key, STRING_CLASS, unknown);
	asm.load32(TAG, ROW, STRING_LENGTH_OFFSET);
	asm.branch32Immediate("ne", TAG, 1, unknown);
	asm.load32(TAG, ROW, STRING_FLAGS_OFFSET);
	asm.lowBits32(TAG, TAG, STRING_KIND_BITS);
	asm.branch32Immediate("ne", TAG, STRING_INLINE_LATIN1, unknown);
	asm.load8(TAG, ROW, STRING_UNITS_OFFSET);
	asm.sub32Immediate(TAG, TAG, 48);
	asm.branch32Immediate("hi", TAG, 9, unknown);

	openNumberedRecord(asm, target);
	asm.load64(ROW, ROW, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(ROW, true, unknown);
	if (stores) {
		asm.load32(LOADED, ROW, TABLE_FLAGS_OFFSET);
		asm.branchTest32(LOADED, TABLE_STORE_FLAGS, true, unknown);
	}
	asm.load32(LOADED, ROW, TABLE_COUNT_OFFSET);
	asm.branchZero32(LOADED, true, unknown);
	asm.load64(ROW, ROW, TABLE_ROWS_OFFSET);
	asm.sub32Immediate(LOADED, LOADED, 1);
	asm.add64Shifted(CELL, ROW, LOADED, Math.log2(TABLE_ROW_SIZE));
	asm.load32(CELL, CELL, 0);
	asm.sub32(CELL, CELL, TAG);
	const within = asm.label();
	asm.branch32("ls", CELL, LOADED, asm.near(within));
	asm.negate32(CELL, CELL);
	asm.branch32("hi", CELL, LOADED, unknown);
	asm.bind(within);
	asm.sub32(LOADED, LOADED, CELL);
	asm.add64Shifted(ROW, ROW, LOADED, Math.log2(TABLE_ROW_SIZE));
	asm.load64(LOADED, ROW, 0);
	asm.branch32("ne", LOADED, TAG, unknown);
	asm.shiftRight64(TAG, LOADED, TABLE_KIND_SHIFT);
	asm.lowBits32(TAG, TAG, TABLE_ROW_STATE_BITS);
	asm.branch32Immediate("ne", TAG, TABLE_PLAIN_NUMBER, unknown);
}

/** Goes to `unknown` when the record in ROW can inherit an indexed property. */
function requireUnindexedPrototype(
	asm: Machine,
	{ realms, roles: { LOADED, ROW, TAG, VM } }: SharedCodeTarget,
	unknown: Label,
): void {
	const absent = asm.label();
	asm.load64(LOADED, ROW, STORAGE_PROTOTYPE_OFFSET);
	asm.branchZero64(LOADED, true, asm.near(absent));
	asm.loadFar64(TAG, VM, (realms ? RealmVm : PlainVm).arrayElementsEpoch);
	asm.branch64Immediate("ne", TAG, SEMANTIC_EPOCH_INITIAL, unknown);
	if (realms) {
		asm.loadFar64(TAG, VM, RealmVm.intrinsics);
		asm.load64(TAG, TAG, RealmIntrinsic.objectPrototype);
	} else asm.loadFar64(TAG, VM, PlainIntrinsic.objectPrototype);
	asm.payload(TAG, TAG);
	asm.branch64("ne", TAG, LOADED, unknown);
	asm.bind(absent);
}

/** Returns undefined for a number outside a consecutive table when no prototype can supply it. */
export function emitNumberedAbsence(
	asm: Machine,
	target: SharedCodeTarget,
	unknown: Label,
): void {
	const { LOADED, RET, ROW, TAG } = target.roles;
	asm.branch32Immediate("ls", TAG, TABLE_SMALL_MIN_CAPACITY, unknown);
	openNumberedRecord(asm, target);
	asm.load64(LOADED, ROW, STORAGE_OVERFLOW_OFFSET);
	asm.load32(TAG, LOADED, TABLE_SLOT_CAPACITY_OFFSET);
	asm.branchZero32(TAG, false, unknown);
	requireUnindexedPrototype(asm, target, unknown);
	asm.constant64(RET, Value.undefined);
	asm.returnFromShared();
}

/** Extends the consecutive range in ROW only when the table can keep its current storage. */
function emitNumberedAppend(
	asm: Machine,
	target: SharedCodeTarget,
	key: General,
	value: General,
	unknown: Label,
): void {
	const { CELL, LOADED, ROW, T0, TAG, VM } = target.roles;
	const descending = asm.label();
	const next = asm.label();
	asm.branch32Immediate("ls", TAG, TABLE_SMALL_MIN_CAPACITY, unknown);
	asm.load32(LOADED, ROW, 0);
	asm.load32(T0, ROW, TABLE_ROW_SIZE);
	asm.branch32("lo", T0, LOADED, asm.near(descending));
	asm.add32(TAG, LOADED, TAG);
	asm.jump(asm.near(next));
	asm.bind(descending);
	asm.sub32(TAG, LOADED, TAG);
	asm.bind(next);
	asm.branch32("ne", TAG, key, unknown);
	asm.load64(TAG, CELL, HEAP_TYPE_OFFSET);
	const extensible = Math.log2(OBJECT_EXTENSIBLE_FLAG) + 8 * OBJECT_FLAGS_OFFSET;
	asm.branchBit(TAG, extensible, false, unknown);
	asm.branchTest32(TAG, HEAP_OLD << (8 * HEAP_MARK_OFFSET), true, unknown);
	asm.load8(TAG, VM, VM_MARKING_OFFSET);
	asm.branchZero32(TAG, false, unknown);
	openNumberedRecord(asm, target);
	requireUnindexedPrototype(asm, target, unknown);
	asm.load64(ROW, ROW, STORAGE_OVERFLOW_OFFSET);
	asm.load32(TAG, ROW, TABLE_SLOT_CAPACITY_OFFSET);
	asm.branchZero32(TAG, false, unknown);
	asm.load64(TAG, ROW, TABLE_INDEX_ORDER_OFFSET);
	asm.branchZero64(TAG, false, unknown);
	asm.load32(LOADED, ROW, TABLE_COUNT_OFFSET);
	asm.branch32At("ne", LOADED, ROW, TABLE_SIZE_OFFSET, TAG, unknown);
	asm.branch32At("hs", LOADED, ROW, TABLE_ENTRY_CAPACITY_OFFSET, TAG, unknown);
	asm.load64(T0, ROW, TABLE_ROWS_OFFSET);
	asm.add64Shifted(T0, T0, LOADED, Math.log2(TABLE_ROW_SIZE));
	asm.constant64(CELL, BigInt(TABLE_PLAIN_NUMBER) << BigInt(TABLE_KIND_SHIFT));
	asm.add64Index(TAG, CELL, key);
	// Extending the same sequence preserves ordinal addressing and needs no hash fingerprint.
	asm.storePair64(TAG, value, T0, 0);
	asm.add32Immediate(LOADED, LOADED, 1);
	asm.store32(LOADED, ROW, TABLE_COUNT_OFFSET);
	asm.store32(LOADED, ROW, TABLE_SIZE_OFFSET);
	asm.returnFromShared();
}

/** Marking still needs the old edge when a primitive replaces a reference. */
function requireUnbarrieredStore(
	asm: Machine,
	{ roles: { CELL, TAG, VM } }: SharedCodeTarget,
	value: General,
	miss: Label,
): void {
	const plain = asm.label();
	asm.load8(TAG, VM, VM_MARKING_OFFSET);
	asm.branchZero32(TAG, false, miss);
	asm.branch64Constant("lo", value, Value.heapLow, TAG, asm.near(plain));
	asm.load8(TAG, CELL, HEAP_MARK_OFFSET);
	asm.branchTest32(TAG, HEAP_OLD, false, asm.near(plain));
	asm.load8(TAG, CELL, HEAP_DIRTY_OFFSET);
	asm.branch32Immediate("ne", TAG, HEAP_REMEMBERED, miss);
	asm.bind(plain);
}

/** A verified own numbered overwrite needs only the caller's scratch registers. */
export function emitKeptNumberedStore(asm: Machine, target: SharedCodeTarget): void {
	const { ARGS, CELL, LOADED, RET, ROW } = target.roles;
	const [, , key, value] = ARGS;
	const done = asm.label();
	const miss = asm.near(done);
	asm.takeClass(CELL, RET, OBJECT_CLASS, miss);
	requireOrdinary(asm, target, miss);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.branchBit(LOADED, OBJECT_RECORDED_BIT, false, miss);
	asm.branchBit(LOADED, OBJECT_OBSERVED_BIT, true, miss);
	requireNumberedRow(asm, target, key, true, miss);
	requireUnbarrieredStore(asm, target, value, miss);
	asm.store64(value, ROW, TABLE_ROW_VALUE_OFFSET);
	asm.returnFromShared();
	asm.bind(done);
}

/**
 * `object[key] = value` for an ordinary object, and then it returns: a field in its cell that
 * the VM's rows have, one that the isolate saw such objects get, or a number that the object
 * has already. Goes on behind this with the operands where they were when only the runtime can
 * do it.
 */
export function emitElementStore(
	asm: Machine,
	target: SharedCodeTarget,
	object: General,
): void {
	if (target.leavesReads === true) return;
	const { ARGS, CELL, LOADED, ROW, SPARE, TAG } = target.roles;
	const [, , key, value] = ARGS;
	const other = asm.label();
	const miss = asm.near(other);
	const unlisted = asm.label();
	const added = asm.label();
	const recorded = asm.label();
	asm.takeClass(CELL, object, OBJECT_CLASS, miss);
	openShape(asm, target, true, miss, asm.near(recorded));
	const find = asm.label();
	asm.bind(find);
	findPropertyRow(asm, target, key, miss);
	asm.branch64At("ne", LOADED, ROW, 0, SPARE, asm.near(unlisted));
	asm.branch64At("ne", key, ROW, PROPERTY_ROW_KEY_OFFSET, SPARE, asm.near(unlisted));
	asm.branchByteAt(ROW, PROPERTY_ROW_STORABLE_OFFSET, false, miss);
	requireUnbarrieredStore(asm, target, value, miss);
	asm.load32(ROW, ROW, PROPERTY_ROW_SLOT_OFFSET);
	asm.add64Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
	asm.storeIndexed64(value, CELL, ROW, true);
	asm.returnFromShared();

	asm.bind(unlisted);
	takeAtom(asm, target, key, find, asm.near(added));
	asm.bind(added);
	requireName(asm, key, miss);
	findAddition(asm, target, key, miss);
	asm.load64(TAG, CELL, HEAP_TYPE_OFFSET);
	requireRoom(asm, target, { header: TAG, slot: ROW, temp: TAG }, miss);
	asm.add64Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
	// The field is there before the shape that makes the collector look at it.
	asm.storeIndexed64(value, CELL, ROW, true);
	asm.store64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.returnFromShared();

	asm.bind(recorded);
	const outside = asm.label();
	const digit = asm.label();
	const numbered = asm.label();
	asm.branchBit(LOADED, OBJECT_OBSERVED_BIT, true, miss);
	requireNumberedRow(asm, target, key, true, miss, asm.near(outside), asm.near(digit));
	asm.bind(numbered);
	requireUnbarrieredStore(asm, target, value, miss);
	asm.store64(value, ROW, TABLE_ROW_VALUE_OFFSET);
	asm.returnFromShared();
	asm.bind(outside);
	emitNumberedAppend(asm, target, key, value, miss);
	asm.bind(digit);
	requireDigitRow(asm, target, key, miss, true);
	asm.payload(CELL, object);
	asm.jump(asm.near(numbered));
	asm.bind(other);
}

/**
 * ROW = the slot of the field that an object like the one in CELL, with the shape at LOADED,
 * got under `key`, and LOADED = its shape word then. Goes to `unknown` when the isolate has no
 * such addition, or a prototype changed since.
 */
function findAddition(
	asm: Machine,
	{ roles: { CELL, LOADED, ROW, SPARE, TAG, VM } }: SharedCodeTarget,
	key: General,
	unknown: Label,
): void {
	// The hash of `mal_object_set_entry`.
	asm.shiftRight64(ROW, key, 3);
	asm.constant64(TAG, ADDITION_KEY_SPREAD);
	asm.multiply64(ROW, ROW, TAG);
	asm.xorRotated64(ROW, ROW, LOADED, 4);
	asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
	asm.xorRotated64(ROW, ROW, TAG, 3);
	asm.xorRotated64(ROW, ROW, ROW, ADDITION_ROWS_BITS);
	asm.lowBits32(ROW, ROW, ADDITION_ROWS_BITS);
	asm.add64Shifted(ROW, ROW, ROW, 1);
	asm.load64(TAG, VM, VM_ISOLATE_OFFSET);
	asm.load64(TAG, TAG, ISOLATE_ADDITIONS_OFFSET);
	asm.branchZero64(TAG, true, unknown);
	asm.add64Shifted(ROW, TAG, ROW, Math.log2(ADDITION_ROW_SIZE / 3));
	asm.branch64At("ne", LOADED, ROW, ADDITION_SHAPE_OFFSET, SPARE, unknown);
	asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
	asm.branch64At("ne", TAG, ROW, ADDITION_PROTOTYPE_OFFSET, SPARE, unknown);
	asm.branch64At("ne", key, ROW, ADDITION_KEY_OFFSET, SPARE, unknown);
	asm.load64(TAG, VM, VM_ISOLATE_OFFSET);
	asm.load64(TAG, TAG, ISOLATE_PROTOTYPE_EPOCH_OFFSET);
	asm.branchZero64(TAG, true, unknown);
	asm.branch64At("ne", TAG, ROW, ADDITION_EPOCH_OFFSET, SPARE, unknown);
	asm.load64(LOADED, ROW, ADDITION_CHILD_OFFSET);
	asm.branchZero64(LOADED, true, unknown);
	asm.load32(ROW, ROW, ADDITION_SLOT_OFFSET);
}

/**
 * Goes to `unknown` when a field in `slot` doesn't fit in the cell of the object in CELL, whose
 * first word is in `header`, or when that object is old, since a store into it needs a barrier.
 * Clobbers `temp`, which may be `header`.
 */
export function requireRoom(
	asm: Machine,
	{ roles: { CELL } }: SharedCodeTarget,
	{ header, slot, temp }: Readonly<Record<"header" | "slot" | "temp", General>>,
	unknown: Label,
): void {
	asm.branchTest32(header, HEAP_OLD << (8 * HEAP_MARK_OFFSET), true, unknown);
	const extensible = Math.log2(OBJECT_EXTENSIBLE_FLAG) + 8 * OBJECT_FLAGS_OFFSET;
	asm.branchBit(header, extensible, false, unknown);
	asm.load8(temp, CELL, OBJECT_SLOT_CAPACITY_OFFSET);
	asm.branch32("hs", slot, temp, unknown);
}

/**
 * Goes to `unknown` unless the VM knows that neither the built-in prototype at `prototype` nor
 * anything above it has the name in `key`. Clobbers LOADED, which may be `key`, T0 and TAG.
 */
export function requireMissing(
	asm: Machine,
	{
		roles: { LOADED, SPARE, T0, TAG, VM },
		realms,
	}: Pick<SharedCodeTarget, "roles" | "realms">,
	prototype: General,
	key: General,
	unknown: Label,
): void {
	const words = realms ? RealmVm : PlainVm;
	// The hash of `mal_vm_builtin_missing_hash`.
	asm.xorRotated64(T0, key, prototype, 1);
	asm.xorRotated64(T0, T0, T0, 29);
	asm.shiftRight64(T0, T0, 4);
	asm.lowBits32(T0, T0, MISSING_ROWS_BITS);
	asm.add64Shifted(T0, T0, T0, Math.log2(MISSING_ROW_SIZE / KEY_SIZE - 1));
	asm.loadFar64(TAG, VM, words.missingRows);
	asm.branchZero64(TAG, true, unknown);
	asm.add64Shifted(T0, TAG, T0, Math.log2(KEY_SIZE));
	asm.branch64At("ne", key, T0, MISSING_KEY_OFFSET, SPARE, unknown);
	asm.branch64At("ne", prototype, T0, MISSING_PROTOTYPE_OFFSET, SPARE, unknown);
	asm.loadFar64(TAG, VM, words.watchedObjectsEpoch);
	asm.load32(LOADED, T0, MISSING_EPOCH_OFFSET);
	asm.branch64("ne", TAG, LOADED, unknown);
}

/**
 * RET = whether the ordinary object or function in `object` has the name in `key`, itself or
 * with `chain` also from a prototype, and then it returns. Goes on behind this with the operands
 * where they were when only the runtime can tell.
 */
export function emitPresence(
	asm: Machine,
	target: SharedCodeTarget,
	{ object, key }: Readonly<Record<"object" | "key", General>>,
	chain: boolean,
): void {
	if (target.leavesReads === true) return;
	const { CELL, LOADED, RET, ROW, SPARE, TAG } = target.roles;
	const { object: ordinary } = target.realms ? RealmHeapType : HeapType;
	const other = asm.label();
	const miss = asm.near(other);
	const callable = asm.label();
	const unlisted = asm.label();
	const unnamed = asm.label();
	const absent = asm.label();
	const recorded = asm.label();
	// Without a row of its own, a built-in prototype can still be known to lack the name.
	const unknown = chain ? asm.near(unnamed) : miss;
	const answer = (value: bigint) => {
		asm.constant64(RET, value);
		asm.returnFromShared();
	};
	/** LOADED = the storage record of a recorded object, with its heap type in the low byte of TAG. */
	const takeStorage = () => {
		const embedded = asm.label();
		asm.load64(TAG, CELL, HEAP_TYPE_OFFSET);
		asm.add64Immediate(LOADED, CELL, OBJECT_STORAGE_OFFSET);
		asm.branchBit(
			TAG,
			Math.log2(OBJECT_EXTERNAL_STORAGE) + 8 * OBJECT_FLAGS_OFFSET,
			false,
			asm.near(embedded),
		);
		asm.load64(LOADED, LOADED, 0);
		asm.bind(embedded);
	};
	const find = asm.label();
	const again = asm.label();
	const filed = asm.label();
	asm.takeClass(CELL, object, OBJECT_CLASS, asm.near(callable));
	requireOrdinary(asm, target, miss);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.branchBit(LOADED, OBJECT_RECORDED_BIT, true, asm.near(filed));
	asm.bind(find);
	asm.and64Constant(LOADED, LOADED, ShapeWord.address);
	asm.bind(again);
	findPropertyRow(asm, target, key, miss);
	const unshaped = asm.label();
	asm.branch64At("ne", LOADED, ROW, 0, SPARE, asm.near(unshaped));
	asm.load64(TAG, ROW, PROPERTY_ROW_KEY_OFFSET);
	asm.branch64("ne", TAG, key, asm.near(unlisted));
	answer(Value.true);
	// The other answers are about the shape, next to which an object can have a table.
	const requireNoRecord = () => {
		asm.load64(TAG, CELL, OBJECT_SHAPE_OFFSET);
		asm.branchBit(TAG, OBJECT_RECORDED_BIT, true, asm.near(recorded));
	};
	asm.bind(unlisted);
	asm.sub64(TAG, TAG, key);
	asm.branch64Immediate("eq", TAG, PROPERTY_ROW_ABSENT, asm.near(absent));
	asm.branch64Immediate("ne", TAG, PROPERTY_ROW_INHERITED, asm.near(unshaped));
	if (chain) {
		requireNoRecord();
		requireChainOfRow(asm, target, miss);
		answer(Value.true);
	}
	asm.bind(absent);
	requireNoRecord();
	// Either row says that the shape lacks the name, whatever became of the prototypes.
	if (chain) requireChainOfRow(asm, target, miss);
	answer(Value.false);

	asm.bind(unshaped);
	takeAtom(asm, target, key, again, unknown);
	// No row says what is in a table, so the many questions about a dictionary end here.
	asm.bind(filed);
	takeStorage();
	asm.load64(TAG, LOADED, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(TAG, false, unknown);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.jump(asm.near(find));
	asm.bind(callable);
	asm.takeClass(CELL, object, CALLABLE_CLASS, miss);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.jump(asm.near(find));

	asm.bind(recorded);
	const proven = asm.label();
	takeStorage();
	// A function can get a property when something asks for it, which only a row of one rules out.
	asm.lowBits32(TAG, TAG, 8);
	asm.branch32Immediate("eq", TAG, ordinary, asm.near(proven));
	asm.branchByteAt(ROW, PROPERTY_ROW_FUNCTION_CHAIN_OFFSET, false, miss);
	asm.load64(TAG, LOADED, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(TAG, true, asm.near(proven));
	asm.load8(TAG, TAG, TABLE_KEYS_OFFSET);
	asm.branchTest32(TAG, TABLE_NAMES, true, unknown);
	asm.branchTest32(TAG, TABLE_SYMBOLS, true, unknown);
	asm.bind(proven);
	if (chain) {
		requireChainOfRow(asm, target, miss, LOADED);
		asm.load64(TAG, ROW, PROPERTY_ROW_KEY_OFFSET);
		asm.sub64(TAG, TAG, key);
		asm.booleanImmediate(RET, "eq", 64, TAG, PROPERTY_ROW_INHERITED, LOADED);
		asm.returnFromShared();
		asm.bind(unnamed);
		requireMissing(asm, target, CELL, key, miss);
	}
	answer(Value.false);
	asm.bind(other);
}

/**
 * CELL = the prototype of the object there, or null. Goes to `proxy` for a Proxy. `later` puts
 * what follows a label out of the way. Clobbers LOADED and TAG.
 */
export function takePrototype(
	asm: Machine,
	{ roles: { CELL, LOADED, TAG }, realms }: Pick<SharedCodeTarget, "roles" | "realms">,
	proxy: Label,
	later: (at: Label, emit: () => void) => void,
): void {
	const taken = asm.label();
	const unusual = asm.label();
	const inline = asm.label();
	asm.load16(TAG, CELL, OBJECT_FLAGS_OFFSET);
	// Compact and embedded objects keep the ordinary prototype in the cell.
	// Proxies are deferred, so checking their tag belongs with external storage.
	asm.branchBit(TAG, Math.log2(OBJECT_EXTERNAL_STORAGE), false, asm.near(inline));
	asm.jump(unusual);
	asm.bind(inline);
	asm.load64(CELL, CELL, OBJECT_STORAGE_OFFSET);
	asm.bind(taken);
	later(unusual, () => {
		asm.load8(LOADED, CELL, HEAP_TYPE_OFFSET);
		asm.branch32Immediate("eq", LOADED, (realms ? RealmHeapType : HeapType).proxy, proxy);
		asm.load64(CELL, CELL, OBJECT_STORAGE_OFFSET);
		asm.branchTest32(TAG, OBJECT_STORAGE_RECORD, false, taken);
		asm.load64(CELL, CELL, 0);
		asm.jump(taken);
	});
}

/**
 * RET = whether the prototype of the constructor in `constructor` is among those of the value in
 * `value`, and then it returns. That is for a site that no longer records constructors of its
 * own, where the VM has a row for this one. Goes on behind this with the operands where they were
 * when only the runtime can tell.
 */
export function emitInstanceTest(
	asm: Machine,
	target: SharedCodeTarget,
	{
		value,
		constructor,
		site,
	}: Readonly<Record<"value" | "constructor" | "site", General>>,
): void {
	if (target.leavesReads === true) return;
	const { CELL, LOADED, RET, ROW, SPARE, T0, TAG, VM } = target.roles;
	const miss = asm.label();
	const known = asm.label();
	const found = asm.label();
	const no = asm.label();
	const deferred: Array<() => void> = [];
	asm.load64(TAG, site, SITE_OWN_FIELD_OFFSET);
	asm.branch64Immediate("lo", TAG, INSTANCE_RECORDS, miss);
	// The same rows are under names, which aren't callable.
	asm.branchClass(constructor, CALLABLE_CLASS, false, miss);
	asm.load64(TAG, VM, (target.realms ? RealmVm : PlainVm).chainRows);
	asm.branchZero64(TAG, true, miss);
	asm.bits64(ROW, constructor, CELL_UNIT_SHIFT, CHAIN_ROWS_BITS);
	asm.add64Shifted(ROW, ROW, ROW, Math.log2(CACHE_SIZE / KEY_SIZE - 1));
	asm.add64Shifted(ROW, TAG, ROW, Math.log2(KEY_SIZE));
	asm.branch64At("eq", constructor, ROW, CACHE_KEY_OFFSET, SPARE, asm.near(known));
	asm.addOffset64(ROW, ROW, CACHE_SIZE << CHAIN_ROWS_BITS);
	asm.branch64At("ne", constructor, ROW, CACHE_KEY_OFFSET, SPARE, miss);
	asm.bind(known);
	asm.branch64Constant("lo", value, BigInt(Value.objectClass) << 48n, TAG, asm.near(no));
	asm.payload(CELL, value);
	takePrototype(asm, target, miss, (at, emit) =>
		deferred.push(() => {
			asm.bind(at);
			emit();
		}),
	);
	asm.branch64At("eq", CELL, ROW, CACHE_SHAPE_OFFSET, SPARE, asm.near(found));
	// Without a prototype CELL is null, and so is the word of the first row, which has none.
	const listed = asm.label();
	asm.bits64(LOADED, CELL, CELL_UNIT_SHIFT, ANCESTRY_ROWS_BITS);
	asm.add64Shifted(T0, VM, LOADED, Math.log2(KEY_SIZE));
	asm.branch64At("eq", CELL, T0, VM_ANCESTRY_HEADS_OFFSET, SPARE, asm.near(listed));
	asm.branch64At("ne", CELL, T0, VM_ANCESTRY_HEADS_OFFSET + KEY_SIZE, SPARE, miss);
	asm.add32Immediate(LOADED, LOADED, 1);
	asm.bind(listed);
	asm.add64Shifted(T0, VM, LOADED, ANCESTRY_ROW_SHIFT);
	asm.load32(LOADED, ROW, CACHE_VALUE_OFFSET);
	asm.loadIndexed64(LOADED, T0, LOADED, true);
	asm.branch64At("eq", LOADED, ROW, CACHE_SHAPE_OFFSET, SPARE, asm.near(found));
	asm.bind(no);
	asm.constant64(RET, Value.false);
	asm.returnFromShared();
	asm.bind(found);
	asm.constant64(RET, Value.true);
	asm.returnFromShared();
	for (const emit of deferred) emit();
	asm.bind(miss);
}
