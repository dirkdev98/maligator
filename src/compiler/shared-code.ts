import {
	ACCESSORS_GETTER_OFFSET,
	ACCESSORS_KIND_OFFSET,
	ACCESSORS_SHAPE_WORD_OFFSET,
	ACCESSORS_SLOT_OFFSET,
	AccessorKind,
	ADDITION_CHILD_OFFSET,
	ADDITION_EPOCH_OFFSET,
	ADDITION_KEY_OFFSET,
	ADDITION_KEY_SPREAD,
	ADDITION_PROTOTYPE_OFFSET,
	ADDITION_ROWS_BITS,
	ADDITION_ROW_SIZE,
	ADDITION_SHAPE_OFFSET,
	ADDITION_SLOT_OFFSET,
	ARRAY_BUFFER_DATA_OFFSET,
	ARRAY_CLASS,
	ARRAY_ELEMENTS_OFFSET,
	BoundFunction,
	CACHE_MODE_PRIMITIVE_VALUE,
	CALLABLE_CLASS,
	CACHE_ACCESSOR_ROWS,
	CACHE_ANSWERED_SHAPE_OFFSET,
	CACHE_CHILD_OFFSET,
	CACHE_KEY_OFFSET,
	CACHE_MISSING_SHAPES_OFFSET,
	CACHE_MODE_INHERITED_GETTER,
	CACHE_MODE_INHERITED_SETTER,
	CACHE_MODE_INHERITED_VALUE,
	CACHE_MODE_MISSING,
	CACHE_MODE_OFFSET,
	CACHE_MODE_OWN_ACCESSOR_SLOT,
	CACHE_MODE_OWN_TABLE,
	CACHE_MODE_TRANSITION,
	CACHE_MODE_TYPED_TRANSITION,
	CACHE_TYPE_COUNT_OFFSET,
	CACHE_TYPE_FIRST_OFFSET,
	CACHE_TYPE_OPTIONAL_OFFSET,
	CACHE_MODE_TYPED_ARRAY_LENGTH,
	CACHE_MODE_WATCHED_VALUE,
	CACHE_NO_SLOT,
	CACHE_OBJECT_OFFSET,
	CACHE_OTHER_ACCESSOR_OFFSET,
	CACHE_OTHER_ACCESSOR_SHAPE_OFFSET,
	CACHE_OTHER_SHAPES,
	CACHE_OTHER_SHAPES_OFFSET,
	CACHE_OTHER_SLOTS_OFFSET,
	CACHE_POLY_COUNT_OFFSET,
	CACHE_PROTOTYPES_OFFSET,
	CACHE_PROTO_OFFSET,
	CACHE_RECEIVER_TYPE_OFFSET,
	CACHE_SHAPE_OFFSET,
	CACHE_SIZE,
	CACHE_SLOT_OFFSET,
	CACHE_TABLE_ROW_OFFSET,
	CACHE_VALUE_OFFSET,
	CACHE_WATCHED_EPOCH_OFFSET,
	CALLABLE_LOW,
	CalledName,
	CELL_CURSOR_ADDRESS_OFFSET,
	CHAIN_ROWS_BITS,
	CHAIN_ROWS_SPREAD,
	COUNT_HIGH,
	CONSTRUCTION_ADDRESS_SHIFT,
	CONSTRUCTION_CODE_OFFSET,
	CONSTRUCTION_ROWS_BITS,
	CONSTRUCTION_ROW_SHIFT,
	DEFINITION_CODE_OFFSET,
	DEFINITION_DERIVED_OFFSET,
	DEFINITION_HAS_PROTOTYPE_OFFSET,
	DEFINITION_KIND_NORMAL,
	DEFINITION_KIND_OFFSET,
	DEFINITION_SIZE,
	DISPATCHED_ARGUMENTS,
	FUNCTION_ENVIRONMENT_OFFSET,
	FUNCTION_INDEX_OFFSET,
	FUNCTION_SETTLED_OFFSET,
	FUNCTION_WINDOW_OFFSET,
	HEAP_TYPE_OFFSET,
	HELPERS,
	HeapType,
	IMAGE_FUNCTIONS_OFFSET,
	IMAGE_FUNCTION_COUNT_OFFSET,
	ISOLATE_ADDITIONS_OFFSET,
	ISOLATE_PROTOTYPE_EPOCH_OFFSET,
	KEY_SIZE,
	LAYOUT_CONSTRUCTOR_OFFSET,
	LAYOUT_CURSOR_OFFSET,
	LAYOUT_HEADER_OFFSET,
	LAYOUT_PROTOTYPE_OFFSET,
	LAYOUT_PROTOTYPE_SLOT_OFFSET,
	LAYOUT_SERVED_OFFSET,
	LAYOUT_SETTLED_OFFSET,
	LAYOUT_SPARE_START_OFFSET,
	LITERAL_ROOMY_CURSOR_OFFSET,
	LITERAL_ROOMY_HEADER_OFFSET,
	LITERAL_ROOMY_SIZE_OFFSET,
	LITERAL_ROOM_SLOTS_OFFSET,
	NATIVE_DIRECT_ARGUMENTS,
	NATIVE_DIRECT_OFFSET,
	NATIVE_HAS_DIRECT_OFFSET,
	OBJECT_CLASS,
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_EXTERNAL_STORAGE,
	OBJECT_FLAGS_OFFSET,
	OBJECT_LAYOUT_OFFSET,
	OBJECT_OBSERVED_BIT,
	OBJECT_PROTOTYPE_OFFSET,
	OBJECT_FIELDS_BESIDE_BIT,
	OBJECT_HOLDS_FIELDS_BIT,
	OBJECT_RECORDED_BIT,
	OBJECT_SHAPE_OFFSET,
	OBJECT_SLOT_CAPACITY_OFFSET,
	OBJECT_STORAGE_OFFSET,
	OBJECT_STORAGE_RECORD,
	PLAIN_FUNCTION_ENTRY_OFFSET,
	PlainIntrinsic,
	PlainVm,
	RUNTIME_HALVES,
	RealmFunction,
	RealmHeapType,
	RealmIntrinsic,
	RealmNativeFunction,
	RealmVm,
	SEMANTIC_EPOCH_INITIAL,
	SHAPE_ACCESSOR_BIT,
	SHAPE_COUNT_OFFSET,
	SHAPE_PROPERTY_TYPED_OFFSET,
	SHAPE_BY_SLOT_OFFSET,
	SHAPE_PROPERTY_ATTRIBUTES_OFFSET,
	SHAPE_PROPERTY_SIZE,
	SHAPE_PROPERTY_PLACE_OFFSET,
	SHAPE_SLOT_END_OFFSET,
	SHAPE_SPECIAL_ATTRIBUTES,
	SHAPE_WRITABLE_BIT,
	SHARED_CODE,
	SITE_CACHE_OFFSET,
	SITE_FIXED_OBJECTS,
	SITE_OWN_FIELD_OFFSET,
	SITE_SIZE,
	SITE_OWN_SHAPE_OFFSET,
	STATIC_CLASS_HIGH,
	STORAGE_FIELDS_OFFSET,
	STORAGE_OVERFLOW_OFFSET,
	STORAGE_PROTOTYPE_OFFSET,
	SYMBOL_FLAGS_OFFSET,
	SYMBOL_HINT_SHIFT,
	SYMBOL_PRIVATE_SHAPE_OFFSET,
	ShapeWord,
	TABLE_ACCESSOR_BIT,
	STRING_FLAGS_OFFSET,
	STRING_NO_INDEX_BIT,
	TABLE_COUNT_OFFSET,
	TABLE_KEYS_OFFSET,
	TABLE_NAMES,
	TABLE_KIND_BITS,
	TABLE_KIND_SHIFT,
	TABLE_OWNS_DATA_BIT,
	TABLE_ROWS_OFFSET,
	TABLE_ROW_SIZE,
	TABLE_ROW_VALUE_OFFSET,
	TABLE_STRING_KIND,
	TYPED_ARRAY_BUFFER_OFFSET,
	TYPED_ARRAY_FIXED_BOUNDS_OFFSET,
	TYPED_ARRAY_LENGTH_OFFSET,
	TypedArrayKind,
	VM_CALL_ENTRIES_OFFSET,
	VM_CALL_ENTRY_COUNT_OFFSET,
	VM_ENTRY_STACK_LIMIT_OFFSET,
	VM_ISOLATE_OFFSET,
	VM_RUNTIME_IMAGE_OFFSET,
	Value,
	PROPERTY_ROW_ABSENT,
	PROPERTY_ROW_ACCESSOR,
	PROPERTY_ROW_KEY_OFFSET,
	PROPERTY_ROW_SLOT_OFFSET,
	SITE_KEY_OFFSET,
	STRING_CLASS,
	SYMBOL_CLASS,
} from "./abi.ts";
import type { Intrinsic } from "./abi.ts";
import { EntryArgument } from "./machine.ts";
import type { General, Label, Machine, Roles } from "./machine.ts";
import {
	emitNumberedAbsence,
	findPropertyRow,
	requireChainOfRow,
	requireDigitRow,
	requireMissing,
	requireNumberedRow,
	requireOrdinary,
	requireRoom,
	takeAtom,
} from "./shared-rows.ts";
import { emitUnitOfText, textUnit } from "./shared-text.ts";

export type SharedCode = keyof typeof SHARED_CODE;

export interface SharedCodeTarget {
	readonly roles: Roles;
	/** The machine loads half-precision floats. */
	readonly float16: boolean;
	readonly realms: boolean;
	/** The pack counts what its helpers do, or checks each call of one, so they give every answer. */
	readonly leavesReads?: boolean;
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
 * Enters the function in CALLEE: its own code, which gets its captures, a built-in one that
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
	const count = ARGS[EntryArgument.count];
	const cell = ARGS[EntryArgument.captures];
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
	}
	enter();
	asm.bind(builtin);
	asm.branch32Immediate("ne", TAG, heapType.nativeFunction, asm.near(exotic));
	// Its caller counts on a poll per call, and only code of the program has its own.
	asm.branchStackBelow(VM_ENTRY_STACK_LIMIT_OFFSET, miss);
	asm.branchByteAt(cell, NATIVE_HAS_DIRECT_OFFSET, false, miss);
	asm.branch32Immediate("lt", count, ~NATIVE_DIRECT_ARGUMENTS, miss);
	if (realms) {
		// What it makes gets the prototypes of the current realm.
		asm.load64(T0, cell, RealmNativeFunction.realm);
		asm.loadFar64(TAG, VM, RealmVm.currentRealm);
		asm.branch64("ne", TAG, T0, miss);
	}
	asm.load64(T0, cell, realms ? RealmNativeFunction.direct : NATIVE_DIRECT_OFFSET);
	enter();
	if (bound) {
		asm.bind(exotic);
		asm.branch32Immediate("ne", TAG, heapType.boundFunction, miss);
		boundDispatch(asm, { roles, realms }, enter);
	}
	asm.bind(other);
	passLastArgument(asm, ENTRY);
	runtime(HELPERS.callDispatched);
}

/** The register of the last argument need not be one that C passes anything in. */
function passLastArgument(asm: Machine, entry: Roles["ENTRY"]): void {
	asm.passArgument(EntryArgument.third, entry[DISPATCHED_ARGUMENTS - 1]!);
}

/** Enters the callable in CALLEE, where no pack has realms, and goes to `other` for anything else. */
function enterCallable(asm: Machine, { roles }: SharedCodeTarget, other: Label): void {
	const { ARGS, CALLEE, T0 } = roles;
	const cell = ARGS[EntryArgument.captures];
	asm.takeClass(cell, CALLEE, CALLABLE_CLASS, other);
	asm.loadPair64(cell, T0, cell, FUNCTION_ENVIRONMENT_OFFSET);
	asm.negate64(T0, T0);
	asm.continueAtRegister(T0);
}

/** CELL = the object that the call is on; goes to `other` for a receiver that isn't one. */
function openReceiver(asm: Machine, { roles }: SharedCodeTarget, other: Label): void {
	const { ARGS, CELL, TAG } = roles;
	const receiver = ARGS[EntryArgument.receiver];
	asm.branch64Constant("lo", receiver, BigInt(Value.objectClass) << 48n, TAG, other);
	asm.payload(CELL, receiver);
}

/** A built-in collection with a method, and what the pack runs for that. */
interface Collection {
	readonly type: "map" | "set";
	/** Gets what the site passed, and the collection in place of the captures. */
	readonly symbol: string;
}

const MAP_GET = { type: "map", symbol: "_mal_builtin_map_get_known" } as const;
const MAP_HAS = { type: "map", symbol: "_mal_builtin_map_has_known" } as const;
const MAP_SET = { type: "map", symbol: "_mal_builtin_map_set_known" } as const;
const MAP_DELETE = { type: "map", symbol: "_mal_builtin_map_delete_known" } as const;
const SET_HAS = { type: "set", symbol: "_mal_builtin_set_has_known" } as const;
const SET_ADD = { type: "set", symbol: "_mal_builtin_set_add_known" } as const;
const SET_DELETE = { type: "set", symbol: "_mal_builtin_set_delete_known" } as const;

/** Goes to `other` unless the collection in CELL has the prototype of its `type` in this realm. */
function requireCollectionPrototype(
	asm: Machine,
	{ roles: { CELL, LOADED, T1, VM }, realms }: SharedCodeTarget,
	type: Collection["type"],
	other: Label,
	temp = T1,
): void {
	if (realms) {
		asm.loadFar64(temp, VM, RealmVm.intrinsics);
		asm.load64(temp, temp, RealmIntrinsic[`${type}Prototype`]);
	} else asm.loadFar64(temp, VM, PlainIntrinsic[`${type}Prototype`]);
	asm.payload(temp, temp);
	asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
	asm.branch64("ne", temp, LOADED, other);
}

/**
 * LOADED = the value in the row of the site at ROW when that is for the name on the prototype
 * chain of the object in CELL, and otherwise goes to `other`. T0 = the shape word of the object.
 */
function inheritedValue(
	asm: Machine,
	{ roles: { CELL, LOADED, ROW, T0, TAG } }: SharedCodeTarget,
	to: General,
	other: Label,
): void {
	const row = SITE_CACHE_OFFSET + CACHE_ANSWERED_SHAPE_OFFSET;
	asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
	asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
	asm.branchUnlessPairAt(
		"negated",
		T0,
		TAG,
		ROW,
		row,
		OBJECT_OBSERVED_BIT,
		LOADED,
		other,
	);
	asm.load64(to, ROW, SITE_CACHE_OFFSET + CACHE_VALUE_OFFSET);
}

/**
 * Calls the method `name` of the receiver with `passed` arguments, for a site that leaves the
 * read of it to this code, as nothing can run between the two. The site has passed them and the
 * receiver, and CALLEE is its row.
 *
 * Programs that reach this can't change a built-in prototype, and an object that has its
 * prototype in its cell has no property by a name of its own, nor can a subclass or another
 * realm have that one. So a `Collection` with the realm's prototype has the built-in method,
 * which answers without a safepoint and never throws. Any other receiver has the method read
 * the usual way, for which the row of a name on the prototype chain is the most likely.
 */
function callMethod(
	name: keyof typeof CalledName,
	passed: number,
	collections: ReadonlyArray<Collection>,
): (asm: Machine, target: SharedCodeTarget) => void {
	return (asm, target) => {
		const { ARGS, CALLEE, CELL, ROW, T0, TAG } = target.roles;
		const count = ARGS[EntryArgument.count];
		const heapType = target.realms ? RealmHeapType : HeapType;
		const unread = asm.label();
		if (target.leavesReads !== true) {
			const inherits = asm.label();
			openReceiver(asm, target, asm.near(unread));
			asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
			for (const [at, { type, symbol }] of collections.entries()) {
				const next = at === collections.length - 1 ? inherits : asm.label();
				asm.branch32Immediate("ne", TAG, heapType[type], asm.near(next));
				requireCollectionPrototype(asm, target, type, asm.near(inherits), T0);
				// Its caller counts on a poll per call, and only code of the program has its own.
				asm.branchStackBelow(VM_ENTRY_STACK_LIMIT_OFFSET, asm.near(inherits));
				asm.continueAt(symbol);
				if (next !== inherits) asm.bind(next);
			}
			asm.bind(inherits);
			const own = asm.label();
			const read = asm.label();
			inheritedValue(asm, target, CALLEE, asm.near(own));
			asm.bind(read);
			asm.constant32(count, ~passed);
			if (target.realms) asm.continueAt(SHARED_CODE.dispatch);
			else {
				const other = asm.label();
				enterCallable(asm, target, asm.near(other));
				asm.bind(other);
				callInRuntime(asm, target);
			}
			asm.bind(own);
			// No row has the shape word of an object with a record, whose fields may be elsewhere.
			asm.branch64At("ne", T0, ROW, SITE_OWN_SHAPE_OFFSET, TAG, asm.near(unread));
			asm.load32(T0, ROW, SITE_OWN_FIELD_OFFSET);
			asm.loadIndexed64(CALLEE, CELL, T0, true);
			asm.jump(asm.near(read));
		}
		asm.bind(unread);
		asm.constant64(count, (BigInt(CalledName[name]) << 32n) | BigInt(~passed >>> 0));
		asm.continueAt(SHARED_CODE.callNamed);
	};
}

/**
 * Calls the method `name` that the site has read from the receiver, with `passed` arguments.
 * CALLEE is the method, or `Value.empty` when `readMethod` found one of the `collections` with
 * the built-in one. A receiver stays what it is, whatever the program did to it since then.
 */
function callFound(
	name: keyof typeof CalledName,
	passed: number,
	collections: ReadonlyArray<Collection>,
): (asm: Machine, target: SharedCodeTarget) => void {
	return (asm, target) => {
		const { ARGS, CALLEE, CELL, TAG } = target.roles;
		const count = ARGS[EntryArgument.count];
		const heapType = target.realms ? RealmHeapType : HeapType;
		const other = asm.label();
		const waits = asm.label();
		asm.branch64Constant("ne", CALLEE, Value.empty, TAG, asm.near(other));
		asm.branchStackBelow(VM_ENTRY_STACK_LIMIT_OFFSET, asm.near(waits));
		asm.payload(CELL, ARGS[EntryArgument.receiver]);
		const [{ type, symbol }, second] = collections as [
			Collection,
			Collection | undefined,
		];
		if (second !== undefined) {
			const first = asm.label();
			asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
			asm.branch32Immediate("eq", TAG, heapType[type], asm.near(first));
			asm.continueAt(second.symbol);
			asm.bind(first);
		}
		asm.continueAt(symbol);

		asm.bind(other);
		asm.constant32(count, ~passed);
		if (target.realms) asm.continueAt(SHARED_CODE.dispatch);
		else {
			const miss = asm.label();
			enterCallable(asm, target, asm.near(miss));
			asm.bind(miss);
			callInRuntime(asm, target);
		}
		asm.bind(waits);
		asm.constant32(count, ~passed);
		asm.constant32(ARGS[EntryArgument.captures], CalledName[name]);
		asm.continueAt("_mal_poc_call_found");
	};
}

/**
 * LOADED = the method that the site at ROW reads from the value in CELL, which `callFound` is
 * to call: `Value.empty` for one of the `types` with the realm's prototype, and for another
 * object what `siteValue` gives, if anything.
 */
function readMethod(types: ReadonlyArray<Collection["type"]>) {
	return (
		asm: Machine,
		target: SharedCodeTarget,
		leave = () => asm.returnFromShared(),
	) => {
		const { CELL, LOADED, ROW, T0, TAG } = target.roles;
		const heapType = target.realms ? RealmHeapType : HeapType;
		const unknown = asm.label();
		const inherits = asm.label();
		const other = asm.label();
		asm.branch64Constant(
			"lo",
			CELL,
			BigInt(Value.objectClass) << 48n,
			TAG,
			asm.near(unknown),
		);
		asm.payload(CELL, CELL);
		if (target.leavesReads !== true) {
			asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
			for (const [at, type] of types.entries()) {
				const next = at === types.length - 1 ? inherits : asm.label();
				asm.branch32Immediate("ne", TAG, heapType[type], asm.near(next));
				requireCollectionPrototype(asm, target, type, asm.near(inherits));
				asm.constant64(LOADED, Value.empty);
				leave();
				if (next !== inherits) asm.bind(next);
			}
			asm.bind(inherits);
			inheritedValue(asm, target, LOADED, asm.near(other));
			leave();
		}
		asm.bind(other);
		asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
		asm.continueAt(SHARED_CODE.siteValue);
		asm.bind(unknown);
		asm.zero(ROW);
	};
}

function callInRuntime(asm: Machine, { roles }: SharedCodeTarget): void {
	passLastArgument(asm, roles.ENTRY);
	asm.continueAt(HELPERS.callDispatched);
}

/**
 * Shared code that doesn't return to the site, as it goes on in what the site calls. Without
 * realms every callable but a Proxy has a word with what to enter for it, so `dispatch` takes
 * no look at what it calls. The others are in the words of callables without code of their
 * own, get what an entry of the program gets, and keep the rest as `emitDispatch` does.
 */
export const SHARED_ENTRIES = {
	dispatch: (asm, target) => {
		if (target.realms) {
			const enter = () => asm.continueAtRegister(target.roles.T0);
			const runtime = (symbol: string) => asm.continueAt(symbol);
			emitDispatch(asm, target, { enter, runtime, bound: true });
			return;
		}
		const other = asm.label();
		enterCallable(asm, target, asm.near(other));
		asm.bind(other);
		callInRuntime(asm, target);
	},
	callGet: callMethod("get", 1, [MAP_GET]),
	callHas: callMethod("has", 1, [SET_HAS, MAP_HAS]),
	callSet: callMethod("set", 2, [MAP_SET]),
	callAdd: callMethod("add", 1, [SET_ADD]),
	callDelete: callMethod("delete", 1, [MAP_DELETE, SET_DELETE]),
	callFoundGet: callFound("get", 1, [MAP_GET]),
	callFoundHas: callFound("has", 1, [SET_HAS, MAP_HAS]),
	callFoundSet: callFound("set", 2, [MAP_SET]),
	callFoundAdd: callFound("add", 1, [SET_ADD]),
	callFoundDelete: callFound("delete", 1, [MAP_DELETE, SET_DELETE]),
	// Where the row of the prototype chain has no answer. COUNT has the `CalledName` above it.
	callNamed: (asm, target) => {
		const { ARGS, CALLEE, CELL, D0, D1, D2, D3, LOADED, ROW, T0, T1, T2, TAG } =
			target.roles;
		const [, count, first, second] = ARGS;
		const taken: ReadonlyArray<General> = [CELL, LOADED, ROW, T0, T1, T2, TAG];
		const other = asm.label();
		if (target.leavesReads !== true) {
			// What looks at the row needs more registers than the arguments leave, and calls nothing.
			const kept = (
				[
					[first, D1],
					[second, D2],
				] as const
			).filter(([argument]) => taken.includes(argument));
			const unknown = asm.label();
			openReceiver(asm, target, asm.near(other));
			asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
			asm.bitsToDouble(D0, ROW);
			for (const [argument, home] of kept) asm.bitsToDouble(home, argument);
			asm.callFromEntry(SHARED_CODE.siteValue, D3);
			for (const [argument, home] of kept) asm.doubleToBits(argument, home);
			asm.branchZero64(ROW, true, asm.near(unknown));
			asm.move64(CALLEE, LOADED);
			asm.move32(count, count);
			asm.continueAt(SHARED_CODE.dispatch);
			asm.bind(unknown);
			asm.doubleToBits(ROW, D0);
		}
		asm.bind(other);
		asm.shiftRight64(ARGS[EntryArgument.captures], count, 32);
		asm.continueAt("_mal_poc_call_named");
	},
	unresolvedCall: callInRuntime,
	nativeDirectCall: (asm, target) => {
		const { ARGS, CALLEE, T0 } = target.roles;
		const cell = ARGS[EntryArgument.captures];
		const other = asm.label();
		const miss = asm.near(other);
		asm.branchStackBelow(VM_ENTRY_STACK_LIMIT_OFFSET, miss);
		asm.branch32Immediate(
			"lt",
			ARGS[EntryArgument.count],
			~NATIVE_DIRECT_ARGUMENTS,
			miss,
		);
		asm.payload(cell, CALLEE);
		asm.load64(
			T0,
			cell,
			target.realms ? RealmNativeFunction.direct : NATIVE_DIRECT_OFFSET,
		);
		asm.continueAtRegister(T0);
		asm.bind(other);
		callInRuntime(asm, target);
	},
	nativeCall: (asm, target) => {
		// The counts of a pack that has them are made where the runtime dispatches.
		if (target.leavesReads !== true) {
			const other = asm.label();
			asm.branchStackBelow(VM_ENTRY_STACK_LIMIT_OFFSET, asm.near(other));
			passLastArgument(asm, target.roles.ENTRY);
			asm.continueAt("_mal_vm_call_native_declined");
			asm.bind(other);
		}
		callInRuntime(asm, target);
	},
	// Enters what `Function.prototype.call` is called on, as neither shows in a stack trace.
	forwardedCall: (asm, target) => {
		if (!target.realms && target.leavesReads !== true) {
			const { ARGS, CALLEE, ENTRY, T0 } = target.roles;
			const cell = ARGS[EntryArgument.captures];
			const count = ARGS[EntryArgument.count];
			const receiver = ARGS[EntryArgument.receiver];
			const [first, second, third] = ENTRY;
			const other = asm.label();
			const miss = asm.near(other);
			// A complemented count of at least one, which vectors have not.
			asm.branch32Immediate("gt", count, ~1, miss);
			asm.takeClass(cell, receiver, CALLABLE_CLASS, miss);
			asm.loadPair64(cell, T0, cell, FUNCTION_ENVIRONMENT_OFFSET);
			asm.negate64(T0, T0);
			asm.move64(CALLEE, receiver);
			asm.move64(receiver, first);
			asm.move64(first, second);
			asm.move64(second, third);
			asm.add32Immediate(count, count, 1);
			asm.continueAtRegister(T0);
			asm.bind(other);
		}
		callInRuntime(asm, target);
	},
	boundCall: (asm, target) => {
		const { ARGS, CALLEE, T0 } = target.roles;
		asm.payload(ARGS[EntryArgument.captures], CALLEE);
		boundDispatch(asm, target, () => asm.continueAtRegister(T0));
		callInRuntime(asm, target);
	},
} satisfies Partial<Record<SharedCode, (asm: Machine, target: SharedCodeTarget) => void>>;

export type NamedHelper = Extract<
	keyof typeof RUNTIME_HALVES,
	"getNamed" | "setNamed" | "setNamedSloppy"
>;

/**
 * `object[key]` in RET for an ordinary object that has its fields in its cell, and then it
 * returns: a name that the VM's rows have, also one that the object lacks, or the one symbol
 * that the site at `ARGS[3]` is for. Also a number of an object that got its numbers in order,
 * or the text of one digit.
 * The helper entry can also read a text position or dispatch an own getter. The kept entry
 * has to save its caller's registers before it can call a getter. Leaves the operands in place
 * on a miss.
 */
export function emitElementRead(
	asm: Machine,
	target: SharedCodeTarget,
	object: General,
	atHelperEntry: boolean,
): void {
	if (target.leavesReads === true) return;
	const { roles } = target;
	const { ARGS, CALLEE, CELL, LOADED, RET, ROW, SPARE, T0, T1, T2, TAG } = roles;
	const [, , key, site] = ARGS;
	const other = asm.label();
	const miss = asm.near(other);
	const find = asm.label();
	const unlisted = asm.label();
	const unnamed = asm.label();
	const differs = atHelperEntry ? asm.label() : unnamed;
	const accessor = asm.label();
	const symbol = asm.label();
	// Some bodies need these registers, and the runtime the operands that they may hold.
	const operands = [object, key, site];
	const temporaries = ![T0, T1, T2].some((register) => operands.includes(register));
	const text = asm.label();
	const recorded = asm.label();
	asm.takeClass(CELL, object, OBJECT_CLASS, atHelperEntry ? asm.near(text) : miss);
	requireOrdinary(asm, target, miss);
	asm.load64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	asm.branchBit(LOADED, OBJECT_RECORDED_BIT, true, asm.near(recorded));
	asm.and64Constant(LOADED, LOADED, ShapeWord.address);
	asm.bind(find);
	findPropertyRow(asm, target, key, miss);
	asm.branch64At("ne", LOADED, ROW, 0, SPARE, asm.near(unnamed));
	asm.load64(TAG, ROW, PROPERTY_ROW_KEY_OFFSET);
	asm.branch64("ne", TAG, key, asm.near(unlisted));
	asm.load32(TAG, ROW, PROPERTY_ROW_SLOT_OFFSET);
	asm.add64Immediate(TAG, TAG, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
	asm.loadIndexed64(RET, CELL, TAG, true);
	asm.returnFromShared();

	asm.bind(unlisted);
	asm.sub64(TAG, TAG, key);
	asm.branch64Immediate("ne", TAG, PROPERTY_ROW_ABSENT, asm.near(differs));
	requireChainOfRow(asm, target, miss);
	asm.constant64(RET, Value.undefined);
	asm.returnFromShared();

	if (atHelperEntry) {
		asm.bind(differs);
		asm.branch64Immediate("eq", TAG, PROPERTY_ROW_ACCESSOR, asm.near(accessor));
	}
	asm.bind(unnamed);
	// Only strings and symbols have rows, so that the key is one takes no test before this.
	asm.branchClass(key, STRING_CLASS, false, asm.near(symbol));
	const inherited = asm.label();
	if (temporaries) {
		takeAtom(asm, target, key, find, asm.near(inherited));
		asm.bind(inherited);
		asm.move64(T2, LOADED);
		asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
		const answer = () => {
			asm.move64(RET, LOADED);
			asm.returnFromShared();
		};
		sharedChain(asm, target, (to) => asm.move64(to, key), answer, miss);
	} else takeAtom(asm, target, key, find, miss);

	asm.bind(symbol);
	asm.branchClass(key, SYMBOL_CLASS, false, miss);
	if (temporaries) {
		asm.branch64At("ne", key, site, SITE_KEY_OFFSET, SPARE, asm.near(inherited));
		asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
		asm.move64(ROW, site);
		siteValue(asm, target, () => {
			asm.move64(RET, LOADED);
			asm.returnFromShared();
		});
	} else asm.jump(miss);

	asm.bind(recorded);
	const outside = asm.label();
	const digit = asm.label();
	requireNumberedRow(asm, target, key, false, miss, asm.near(outside), asm.near(digit));
	asm.load64(RET, ROW, TABLE_ROW_VALUE_OFFSET);
	asm.returnFromShared();
	asm.bind(outside);
	emitNumberedAbsence(asm, target, miss);
	asm.bind(digit);
	requireDigitRow(asm, target, key, miss);
	asm.load64(RET, ROW, TABLE_ROW_VALUE_OFFSET);
	asm.returnFromShared();

	if (atHelperEntry) {
		asm.bind(accessor);
		const callable = asm.label();
		asm.load32(TAG, ROW, PROPERTY_ROW_SLOT_OFFSET);
		asm.add64Immediate(TAG, TAG, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.loadIndexed64(CALLEE, CELL, TAG, true);
		requireAccessorCallee(asm, target, CELL, true, asm.near(callable), miss);
		asm.bind(callable);
		dispatchAccessor(asm, target, object);
		asm.bind(text);
		emitUnitOfText(asm, target, { text: object, key }, miss);
	}
	asm.bind(other);
}

/**
 * CALLEE holds the accessor's field. A getter can occupy the field directly;
 * a pair stores the getter and setter separately.
 */
function requireAccessorCallee(
	asm: Machine,
	{ roles: { CALLEE, LOADED, RET, SPARE, T0, TAG }, realms }: SharedCodeTarget,
	cell: General,
	reads: boolean,
	known: Label,
	unknown: Label,
): void {
	if (reads) asm.branch64Constant("hs", CALLEE, CALLABLE_LOW, TAG, known);
	asm.branchClass(CALLEE, OBJECT_CLASS, false, unknown);
	asm.payload(cell, CALLEE);
	asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
	asm.branch32Immediate(
		"ne",
		TAG,
		(realms ? RealmHeapType : HeapType).accessors,
		unknown,
	);
	asm.load8(TAG, cell, ACCESSORS_KIND_OFFSET);
	if (reads) {
		const ordinary = asm.label();
		const live = asm.label();
		asm.branchZero32(TAG, true, asm.near(ordinary));
		asm.branch32Immediate("eq", TAG, AccessorKind.slot, asm.near(live));
		asm.load64(RET, cell, ACCESSORS_GETTER_OFFSET + KEY_SIZE);
		asm.returnFromShared();

		asm.bind(live);
		asm.load64(LOADED, cell, ACCESSORS_GETTER_OFFSET + KEY_SIZE);
		asm.payload(LOADED, LOADED);
		asm.load64(TAG, LOADED, OBJECT_SHAPE_OFFSET);
		asm.and64Constant(T0, TAG, ~(1n << BigInt(OBJECT_OBSERVED_BIT)));
		asm.branch64At(
			"ne",
			T0,
			cell,
			ACCESSORS_SHAPE_WORD_OFFSET,
			SPARE,
			asm.near(ordinary),
		);
		asm.load8(TAG, cell, ACCESSORS_SLOT_OFFSET);
		asm.add64Immediate(TAG, TAG, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.loadIndexed64(LOADED, LOADED, TAG, true);
		asm.branch64Constant("eq", LOADED, Value.lazyArray, TAG, asm.near(ordinary));
		asm.move64(RET, LOADED);
		asm.returnFromShared();
		asm.bind(ordinary);
	} else asm.branchZero32(TAG, false, unknown);
	asm.load64(CALLEE, cell, ACCESSORS_GETTER_OFFSET + (reads ? 0 : KEY_SIZE));
	asm.branch64Constant("lo", CALLEE, CALLABLE_LOW, TAG, unknown);
}

function dispatchAccessor(
	asm: Machine,
	{ roles: { ARGS } }: SharedCodeTarget,
	receiver: General,
	value?: General,
): void {
	if (value !== undefined) asm.move64(ARGS[EntryArgument.first], value);
	asm.move64(ARGS[EntryArgument.receiver], receiver);
	asm.constant32(ARGS[EntryArgument.count], value === undefined ? ~0 : ~1);
	asm.continueAtLikeSite(SHARED_CODE.dispatch);
}

/**
 * The helper of a named read or store that its site has no answer for. Where the site's row
 * has the getter or setter of an ordinary object, this enters it like a call of the site, and
 * it returns there. All else is for the C function with the same arguments.
 */
export function emitNamedHelper(
	asm: Machine,
	target: SharedCodeTarget,
	name: NamedHelper,
): void {
	const { roles, realms, leavesReads } = target;
	const { ARGS, CALLEE, LOADED, ROW: cell, SPARE, T0, TAG } = roles;
	const [, object, , site, value] = ARGS;
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const reads = name === "getNamed";
	const heapType = realms ? RealmHeapType : HeapType;
	const other = asm.label();
	const miss = asm.near(other);
	const second = asm.label();
	const own = asm.label();
	const known = asm.label();
	const view = asm.label();
	if (leavesReads !== true) {
		asm.load8(TAG, site, cache(CACHE_MODE_OFFSET));
		asm.branch32Immediate("eq", TAG, CACHE_MODE_OWN_ACCESSOR_SLOT, asm.near(own));
		asm.branch32Immediate(
			"ne",
			TAG,
			reads ? CACHE_MODE_INHERITED_GETTER : CACHE_MODE_INHERITED_SETTER,
			reads ? asm.near(view) : miss,
		);
		const openOrdinary = () => {
			asm.takeClass(cell, object, OBJECT_CLASS, miss);
			asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
			asm.branch32Immediate("ne", TAG, heapType.object, miss);
			asm.load64(T0, cell, OBJECT_SHAPE_OFFSET);
			asm.branchBit(T0, OBJECT_RECORDED_BIT, true, miss);
		};
		openOrdinary();
		asm.and64Constant(T0, T0, ShapeWord.address);
		asm.load64(LOADED, cell, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64At("ne", T0, site, cache(CACHE_SHAPE_OFFSET), SPARE, asm.near(second));
		asm.branch64At(
			"ne",
			LOADED,
			site,
			cache(CACHE_PROTO_OFFSET),
			SPARE,
			asm.near(second),
		);
		if (reads) {
			// The runtime reads the field of a private getter that does nothing else.
			asm.load8(TAG, site, cache(CACHE_SLOT_OFFSET));
			asm.branch32Immediate("ne", TAG, CACHE_NO_SLOT, miss);
		}
		asm.load64(CALLEE, site, cache(CACHE_VALUE_OFFSET));
		asm.jump(asm.near(known));

		asm.bind(second);
		asm.load8(TAG, site, cache(CACHE_POLY_COUNT_OFFSET));
		asm.branch32Immediate("ne", TAG, CACHE_ACCESSOR_ROWS, miss);
		asm.branch64At("ne", T0, site, cache(CACHE_OTHER_ACCESSOR_SHAPE_OFFSET), SPARE, miss);
		asm.branch64At(
			"ne",
			LOADED,
			site,
			cache(CACHE_PROTO_OFFSET) + 2 * KEY_SIZE,
			SPARE,
			miss,
		);
		asm.load64(CALLEE, site, cache(CACHE_OTHER_ACCESSOR_OFFSET));
		asm.jump(asm.near(known));

		asm.bind(own);
		const field = asm.label();
		openOrdinary();
		// The runtime refuses a store into one of its own objects that a program can't change.
		if (!reads) asm.branchBit(T0, OBJECT_OBSERVED_BIT, true, miss);
		asm.and64Constant(T0, T0, ShapeWord.address);
		asm.load8(LOADED, site, cache(CACHE_SLOT_OFFSET));
		asm.branch64At("eq", T0, site, cache(CACHE_SHAPE_OFFSET), SPARE, asm.near(field));
		otherShapes(asm, { shape: T0, site, slot: LOADED, temp: TAG }, asm.near(field), miss);
		asm.jump(miss);
		asm.bind(field);
		asm.add64Immediate(TAG, LOADED, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.loadIndexed64(CALLEE, cell, TAG, true);
		requireAccessorCallee(asm, target, cell, reads, asm.near(known), miss);
		asm.bind(known);
		dispatchAccessor(asm, target, object, reads ? undefined : value);

		if (reads) {
			// The length of a typed array whose prototype chain has the row's intrinsic getter.
			asm.bind(view);
			const count = asm.label();
			asm.branch32Immediate("ne", TAG, CACHE_MODE_TYPED_ARRAY_LENGTH, asm.near(count));
			asm.takeClass(cell, object, OBJECT_CLASS, miss);
			asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
			asm.branch32Immediate("ne", TAG, heapType.typedArray, miss);
			asm.load64(T0, cell, OBJECT_SHAPE_OFFSET);
			asm.and64Constant(T0, T0, ShapeWord.address);
			asm.branch64At("ne", T0, site, cache(CACHE_SHAPE_OFFSET), SPARE, miss);
			asm.load64(LOADED, cell, OBJECT_PROTOTYPE_OFFSET);
			asm.branch64At("ne", LOADED, site, cache(CACHE_PROTO_OFFSET), SPARE, miss);
			// Properties past the shape's sit in external storage or in the overflow.
			asm.load16(TAG, cell, OBJECT_FLAGS_OFFSET);
			asm.branchTest32(TAG, OBJECT_EXTERNAL_STORAGE, true, miss);
			asm.load64(TAG, cell, OBJECT_PROTOTYPE_OFFSET + STORAGE_OVERFLOW_OFFSET);
			asm.branchZero64(TAG, false, miss);
			asm.load8(TAG, cell, TYPED_ARRAY_FIXED_BOUNDS_OFFSET);
			asm.branchZero32(TAG, true, miss);
			// A detached buffer makes the length zero, and has no data.
			asm.load64(LOADED, cell, TYPED_ARRAY_BUFFER_OFFSET);
			asm.load64(LOADED, LOADED, ARRAY_BUFFER_DATA_OFFSET);
			asm.branchZero64(LOADED, true, miss);
			asm.load32(LOADED, cell, TYPED_ARRAY_LENGTH_OFFSET);
			asm.branchBit(LOADED, 31, true, miss);
			asm.boxInt32(roles.RET, LOADED);
			asm.returnFromShared();

			// A name that is read from a count is its length, and no site keeps anything for one.
			asm.bind(count);
			const lacking = asm.label();
			asm.shiftRight64(TAG, object, 32);
			asm.constant32(LOADED, COUNT_HIGH | 0);
			asm.branch32("ne", TAG, LOADED, asm.near(lacking));
			asm.boxInt32(roles.RET, object);
			asm.returnFromShared();
			asm.bind(lacking);
			emitBuiltinRead(asm, { roles, realms }, { object, site }, miss);
		}
	}
	asm.bind(other);
	asm.continueAt(RUNTIME_HALVES[name]);
}

/**
 * Returns what a string, a number or an array inherits under the name of a read, when the site
 * keeps the method of such a primitive, or when the VM knows that nothing on the chain has the
 * name. Neither holds a name that one of these has of its own, as `length`. What the site or the
 * VM knows is for one prototype, which is of one realm and of one kind of primitive.
 */
function emitBuiltinRead(
	asm: Machine,
	{ roles, realms }: Pick<SharedCodeTarget, "roles" | "realms">,
	{ object, site }: Readonly<Record<"object" | "site", General>>,
	miss: Label,
): void {
	const { LOADED, RET, ROW: prototype, SPARE, T0, TAG, VM } = roles;
	const vm = realms ? RealmVm : PlainVm;
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const notText = asm.label();
	const array = asm.label();
	const primitive = asm.label();
	const absent = asm.label();
	const intrinsic = (name: Intrinsic) => {
		if (realms) {
			asm.loadFar64(prototype, VM, RealmVm.intrinsics);
			asm.load64(prototype, prototype, RealmIntrinsic[name]);
		} else asm.loadFar64(prototype, VM, PlainIntrinsic[name]);
	};
	asm.branchClass(object, OBJECT_CLASS, true, miss);
	asm.branchClass(object, STRING_CLASS, false, asm.near(notText));
	intrinsic("stringPrototype");
	asm.jump(asm.near(primitive));
	asm.bind(notText);
	const numbersEnd = BigInt(STATIC_CLASS_HIGH) << 48n;
	asm.branch64Constant("hs", object, numbersEnd, TAG, asm.near(array));
	intrinsic("numberPrototype");

	asm.bind(primitive);
	asm.payload(prototype, prototype);
	asm.load8(TAG, site, cache(CACHE_MODE_OFFSET));
	asm.branch32Immediate("ne", TAG, CACHE_MODE_PRIMITIVE_VALUE, asm.near(absent));
	asm.branch64At(
		"ne",
		prototype,
		site,
		cache(CACHE_SHAPE_OFFSET),
		SPARE,
		asm.near(absent),
	);
	asm.loadFar64(TAG, VM, vm.watchedMethodsEpoch);
	asm.load32(LOADED, site, cache(CACHE_WATCHED_EPOCH_OFFSET));
	asm.branch64("ne", TAG, LOADED, miss);
	asm.load64(RET, site, cache(CACHE_VALUE_OFFSET));
	asm.returnFromShared();

	asm.bind(array);
	asm.branchClass(object, ARRAY_CLASS, false, miss);
	asm.payload(LOADED, object);
	asm.load64(T0, LOADED, OBJECT_SHAPE_OFFSET);
	// An array without a record has no names of its own but its length, which the VM can know to be
	// missing from any prototype but the one of arrays.
	asm.branchBit(T0, OBJECT_RECORDED_BIT, true, miss);
	intrinsic("arrayPrototype");
	asm.payload(prototype, prototype);
	asm.branch64At("ne", prototype, LOADED, OBJECT_PROTOTYPE_OFFSET, SPARE, miss);

	asm.bind(absent);
	asm.load64(LOADED, site, SITE_KEY_OFFSET);
	requireMissing(asm, { roles, realms }, prototype, LOADED, miss);
	asm.constant64(RET, Value.undefined);
	asm.returnFromShared();
}

/**
 * The helper of a read whose site keeps the one object that it reads. A site that met too many
 * is one like any other, and all else is for the C function with the same arguments.
 */
export function emitFixedHelper(
	asm: Machine,
	{ roles, leavesReads }: SharedCodeTarget,
): void {
	const { ARGS, T0 } = roles;
	const [, , , site] = ARGS;
	const keeps = asm.label();
	if (leavesReads !== true) {
		asm.load64(T0, site, SITE_SIZE + SITE_OWN_FIELD_OFFSET);
		asm.branch64Immediate("lo", T0, SITE_FIXED_OBJECTS, asm.near(keeps));
		asm.continueAt(HELPERS.getNamed);
	}
	asm.bind(keeps);
	asm.continueAt(RUNTIME_HALVES.getFixed);
}

/**
 * The helper that makes the object of a literal when its site can't. Once the first objects
 * needed more slots than the compiler gave them, the others begin with as many here. Until
 * then, and without a free cell, it is for the C function with the same arguments.
 */
export function emitObjectHelper(
	asm: Machine,
	{ roles, realms, leavesReads }: SharedCodeTarget,
): void {
	const { ARGS, LOADED, RET, ROW, T0, TAG } = roles;
	const [vm, literal, state, values, count] = ARGS;
	const { freshMark } = realms ? RealmVm : PlainVm;
	const other = asm.label();
	const miss = asm.near(other);
	const loadFromVm = (load: "load32" | "load64", offset: number) => {
		asm.addOffset64(LOADED, vm, offset & ~0xfff);
		asm[load](LOADED, LOADED, offset & 0xfff);
	};
	if (leavesReads !== true) {
		asm.load64(T0, state, LITERAL_ROOMY_HEADER_OFFSET);
		asm.branchZero64(T0, true, miss);
		// One of the first objects can still ask for more.
		asm.load8(TAG, state, LITERAL_ROOM_SLOTS_OFFSET);
		asm.load8(LOADED, state, LITERAL_ROOMY_HEADER_OFFSET + OBJECT_SLOT_CAPACITY_OFFSET);
		asm.branch32("ne", TAG, LOADED, miss);
		loadFromVm("load32", freshMark);
		asm.branchZero32(LOADED, true, miss);
		asm.load32(ROW, state, LITERAL_ROOMY_CURSOR_OFFSET);
		asm.add64(ROW, vm, ROW);
		asm.load64(LOADED, ROW, 0);
		asm.branchZero64(LOADED, true, miss);

		const cell = literal;
		asm.takeLowestBit64(cell, LOADED);
		asm.store64(LOADED, ROW, 0);
		asm.load64(ROW, ROW, CELL_CURSOR_ADDRESS_OFFSET);
		asm.load32(LOADED, state, LITERAL_ROOMY_SIZE_OFFSET);
		asm.multiplyAdd64(cell, ROW, cell, LOADED);
		asm.add64(LOADED, cell, LOADED);
		// The prototype and the fields fill what comes before these pairs.
		asm.add64Immediate(ROW, count, 1);
		asm.shiftRight64(ROW, ROW, 1);
		asm.add64Shifted(ROW, cell, ROW, 4);
		asm.add64Immediate(ROW, ROW, OBJECT_PROTOTYPE_OFFSET);
		asm.clearPairs(ROW, LOADED);
		loadFromVm("load32", freshMark);
		asm.add64(T0, T0, LOADED);
		if (realms) {
			loadFromVm("load64", RealmVm.intrinsics);
			asm.load64(LOADED, LOADED, RealmIntrinsic.objectPrototype);
		} else loadFromVm("load64", PlainIntrinsic.objectPrototype);
		asm.payload(LOADED, LOADED);
		asm.load64(ROW, state, 0);
		asm.storePair64(ROW, LOADED, cell, OBJECT_SHAPE_OFFSET);

		const even = asm.label();
		const filled = asm.label();
		const more = asm.label();
		const end = state;
		asm.add64Immediate(ROW, cell, OBJECT_COMPACT_FIELDS_OFFSET);
		asm.add64Shifted(end, values, count, 3);
		asm.branchBit(count, 0, false, asm.near(even));
		asm.load64(LOADED, values, 0);
		asm.store64(LOADED, ROW, 0);
		asm.add64Immediate(values, values, KEY_SIZE);
		asm.add64Immediate(ROW, ROW, KEY_SIZE);
		asm.bind(even);
		asm.branch64("hs", values, end, asm.near(filled));
		asm.bind(more);
		asm.loadPair64(LOADED, TAG, values, 0);
		asm.storePair64(LOADED, TAG, ROW, 0);
		asm.add64Immediate(values, values, 2 * KEY_SIZE);
		asm.add64Immediate(ROW, ROW, 2 * KEY_SIZE);
		asm.branch64("lo", values, end, asm.near(more));
		asm.bind(filled);
		asm.storeRelease64(T0, cell, 0);
		asm.boxPointer(RET, cell, BigInt.asUintN(64, BigInt(OBJECT_CLASS) << 48n));
		asm.returnFromShared();
	}
	asm.bind(other);
	asm.continueAt(RUNTIME_HALVES.object);
}

/**
 * A bound call may use the ordinary entry table after proving its target can use
 * that table and that its prefixed arguments fit in registers. Until then the
 * fallback still owns the original call's receiver, callee and arguments.
 */
function boundDispatch(
	asm: Machine,
	{
		roles: { ARGS, CALLEE, ENTRY, T0, TAG, VM },
		realms,
	}: Pick<SharedCodeTarget, "roles" | "realms">,
	enter: Dispatch["enter"],
): void {
	const count = ARGS[EntryArgument.count];
	const bound = ARGS[EntryArgument.captures];
	const [first, second, third] = ENTRY;
	const missed = asm.label();
	const miss = asm.near(missed);
	const ready = asm.label();
	const merged = asm.label();
	const one = asm.label();
	const two = asm.label();
	const three = asm.label();

	// IsCallable was required by bind, so the target has a heap cell.
	asm.load64(T0, bound, BoundFunction.target);
	if (realms) {
		asm.payload(TAG, T0);
		asm.load8(T0, TAG, HEAP_TYPE_OFFSET);
		asm.branch32Immediate("ne", T0, RealmHeapType.function, miss);
		// Every other register has an argument, and the bound function is in CALLEE as well.
		asm.load64(bound, TAG, RealmFunction.realm);
		asm.loadFar64(T0, VM, RealmVm.currentRealm);
		asm.branch64("ne", bound, T0, miss);
		asm.load32(bound, TAG, FUNCTION_INDEX_OFFSET);
		asm.branch32At("hs", bound, VM, VM_CALL_ENTRY_COUNT_OFFSET, T0, miss);
		asm.load64(T0, VM, VM_CALL_ENTRIES_OFFSET);
		asm.loadIndexed64(T0, T0, bound, true);
		asm.payload(bound, CALLEE);
		asm.branchZero64(T0, true, miss);
	} else {
		asm.branchClass(T0, CALLABLE_CLASS, false, miss);
		asm.payload(TAG, T0);
		asm.load64(T0, TAG, PLAIN_FUNCTION_ENTRY_OFFSET);
		asm.negate64(T0, T0);
	}

	asm.load32(TAG, bound, BoundFunction.count);
	asm.branchZero32(TAG, true, asm.near(ready));
	asm.branch32Immediate("eq", TAG, 1, asm.near(one));
	asm.branch32Immediate("eq", TAG, 2, asm.near(two));
	asm.branch32Immediate("eq", TAG, 3, asm.near(three));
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
	asm.sub32(count, count, TAG);
	asm.bind(ready);
	asm.load64(ARGS[EntryArgument.receiver], bound, BoundFunction.receiver);
	asm.load64(CALLEE, bound, BoundFunction.target);
	asm.payload(TAG, CALLEE);
	asm.load64(bound, TAG, FUNCTION_ENVIRONMENT_OFFSET);
	enter();
	asm.bind(missed);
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
	asm.load8(TAG, LOADED, SHAPE_SLOT_END_OFFSET);
	asm.branch32("hs", WORD, TAG, asm.near(done));
	asm.load64(TAG, LOADED, SHAPE_BY_SLOT_OFFSET);
	asm.add64Shifted(WORD, TAG, WORD, Math.log2(SHAPE_PROPERTY_SIZE));
	asm.load64(TAG, WORD, 0);
	asm.payload(TAG, TAG);
	asm.branch64("ne", TAG, ROW, asm.near(done));
	asm.load32(WORD, WORD, SHAPE_PROPERTY_PLACE_OFFSET);
	asm.load8(TAG, LOADED, SHAPE_COUNT_OFFSET);
	asm.branch32("hs", WORD, TAG, asm.near(done));
	// Shapes live as long as the heap, so the collector need not know of this.
	asm.and64Constant(LOADED, T0, ShapeWord.layout);
	asm.store64(LOADED, ROW, SYMBOL_PRIVATE_SHAPE_OFFSET);
	asm.bind(done);
	asm.and64Constant(LOADED, T0, ShapeWord.layout);
}

/**
 * `to` = where `OBJECT_COMPACT_FIELDS_OFFSET` from it reaches the first field of the object in
 * CELL with its shape word in T0, which has a record and at least one field. Branches to `none`
 * for a type that isn't among the usual ones, since some have fields that only the runtime can
 * read. A shape with fields never sits on deferred storage, which leaves embedded storage, whose
 * record begins after the prefix, and external storage, which points at its record there.
 * Clobbers LOADED and TAG.
 */
function movedFields(
	asm: Machine,
	target: SharedCodeTarget,
	to: General,
	none: Label,
): void {
	const { CELL, T0 } = target.roles;
	const anywhere = asm.label();
	const found = asm.label();
	asm.branchBit(T0, OBJECT_FIELDS_BESIDE_BIT, false, asm.near(anywhere));
	asm.load64(to, CELL, OBJECT_STORAGE_OFFSET + STORAGE_FIELDS_OFFSET);
	asm.jump(asm.near(found));
	asm.bind(anywhere);
	loadRecordedFields(asm, target, to, none);
	asm.bind(found);
	asm.sub64Immediate(to, to, OBJECT_COMPACT_FIELDS_OFFSET);
}

/** Loads the first slot when the storage record's location or heap type still needs checking. */
function loadRecordedFields(
	asm: Machine,
	{ roles: { CELL, LOADED, TAG }, realms }: SharedCodeTarget,
	to: General,
	none: Label,
): void {
	const heapType = realms ? RealmHeapType : HeapType;
	const ordinary = asm.label();
	const record = asm.label();
	asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
	asm.lowBits32(TAG, LOADED, 8);
	asm.branch32Immediate("eq", TAG, heapType.object, asm.near(ordinary));
	// Every callable, then `Array`, `Map` and `Set`. After those the buffers, their views and
	// promises. The runtime is held to both ranges.
	asm.sub32Immediate(TAG, TAG, heapType.function);
	asm.branch32Immediate("ls", TAG, heapType.set - heapType.function, asm.near(ordinary));
	asm.sub32Immediate(TAG, TAG, heapType.arrayBuffer - heapType.function);
	const span = heapType.promise - heapType.arrayBuffer;
	asm.branch32Immediate("ls", TAG, span, asm.near(ordinary));
	asm.branch32Immediate("ne", TAG, heapType.date - heapType.arrayBuffer, none);
	asm.bind(ordinary);
	const external = Math.log2(OBJECT_EXTERNAL_STORAGE) + 8 * OBJECT_FLAGS_OFFSET;
	asm.add64Immediate(to, CELL, OBJECT_STORAGE_OFFSET);
	asm.branchBit(LOADED, external, false, asm.near(record));
	asm.load64(to, to, 0);
	asm.bind(record);
	asm.load64(to, to, STORAGE_FIELDS_OFFSET);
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
 * and a site may count on the rest of those as each says. One with several ends may `leave` at
 * each of them, where nothing comes behind it.
 */
export const SHARED_BODIES: Readonly<
	Record<
		Exclude<SharedCode, keyof typeof SHARED_ENTRIES>,
		(asm: Machine, target: SharedCodeTarget, leave?: () => void) => void
	>
> = {
	viewElement,
	privateShape,
	movedFields: (asm, target) => {
		const { CELL, LOADED, T0 } = target.roles;
		const done = asm.label();
		const none = asm.label();
		asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
		asm.branchBit(T0, OBJECT_RECORDED_BIT, false, asm.near(done));
		asm.branchBit(T0, OBJECT_HOLDS_FIELDS_BIT, true, asm.near(done));
		movedFields(asm, target, CELL, asm.near(none));
		asm.jump(done);
		asm.bind(none);
		asm.zero(CELL);
		asm.bind(done);
	},
	sparseElement,
	textUnit,
	siteSlot,
	siteValue,
	siteStore,
	mapMethod: readMethod(["map"]),
	setMethod: readMethod(["set"]),
	collectionMethod: readMethod(["set", "map"]),
	checkedMethod,
	newObject,
	construct,
	constructOwn,
};

/**
 * Remembers in the row of the site at ROW that its value is the function that the site calls,
 * if it is the one in LOADED, which the site has just compared. A hit then needs no other
 * test. The row keeps that until the runtime fills or clears it. A value may be in `WORD`.
 */
function checkedMethod(asm: Machine, target: SharedCodeTarget): void {
	const { LOADED, ROW, SPARE, TAG } = target.roles;
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const done = asm.label();
	const other = asm.near(done);
	asm.branch64At("ne", LOADED, ROW, cache(CACHE_VALUE_OFFSET), SPARE, other);
	branchUnlessAnswers(asm, target, ROW, cache(0), other);
	asm.branchBit(TAG, 0, true, other);
	asm.sub64Immediate(TAG, TAG, 1);
	asm.store64(TAG, ROW, cache(CACHE_ANSWERED_SHAPE_OFFSET));
	asm.bind(done);
}

/**
 * CELL = the object that `new` of the function in LOADED starts with, and RET = that as a
 * value, where the `MalPocLayout` at ROW is for the function's prototype and for how many
 * fields its objects get. Zero in CELL otherwise, and when the runtime has to take the cell.
 * The fields that the layout begins with are for the caller to fill, before anything can
 * collect. Leaves ROW.
 */
function newObject(asm: Machine, target: SharedCodeTarget): void {
	const { CELL, LOADED, ROW, T0, T1, TAG } = target.roles;
	const other = asm.label();
	const miss = asm.near(other);
	const done = asm.label();
	const served = asm.label();
	asm.loadPair64(TAG, T0, ROW, LAYOUT_SERVED_OFFSET);
	asm.branch64("eq", TAG, LOADED, asm.near(served));
	asm.payload(CELL, LOADED);
	// The shape says in which field a function has `prototype`, but not what is there now.
	asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
	asm.branch64At("ne", T0, ROW, LAYOUT_CONSTRUCTOR_OFFSET, TAG, miss);
	asm.load64(T0, CELL, OBJECT_STORAGE_OFFSET);
	asm.load64(T0, T0, STORAGE_FIELDS_OFFSET);
	asm.load32(T1, ROW, LAYOUT_PROTOTYPE_SLOT_OFFSET);
	asm.loadIndexed64(T0, T0, T1, true);
	asm.branch64At("ne", T0, ROW, LAYOUT_PROTOTYPE_OFFSET, TAG, miss);
	asm.load32(T1, CELL, FUNCTION_SETTLED_OFFSET);
	asm.branch32At("ne", T1, ROW, LAYOUT_SETTLED_OFFSET, TAG, miss);
	asm.payload(T0, T0);
	asm.bind(served);
	takeObject(asm, target, miss);
	asm.jump(asm.near(done));
	asm.bind(other);
	asm.zero(CELL);
	asm.bind(done);
}

/**
 * CELL and RET = a new object with the prototype at T0 that begins as the `MalPocLayout` at ROW
 * says, or nothing happened at `miss`. Clobbers LOADED, WORD, T1, T2 and TAG.
 */
function takeObject(
	asm: Machine,
	{ roles, realms }: SharedCodeTarget,
	miss: Label,
): void {
	const { CELL, LOADED, RET, ROW, T0, T1, T2, VM, WORD } = roles;
	const { freshMark } = realms ? RealmVm : PlainVm;
	asm.addOffset64(WORD, VM, freshMark & ~0xfff);
	asm.load32(WORD, WORD, freshMark & 0xfff);
	asm.branchZero32(WORD, true, miss);
	asm.loadPair32(T1, T2, ROW, LAYOUT_CURSOR_OFFSET);
	asm.add64(T1, VM, T1);
	asm.load64(LOADED, T1, 0);
	asm.branchZero64(LOADED, true, miss);
	asm.takeLowestBit64(CELL, LOADED);
	asm.store64(LOADED, T1, 0);
	asm.load64(T1, T1, CELL_CURSOR_ADDRESS_OFFSET);
	asm.multiplyAdd64(CELL, T1, CELL, T2);
	// What the constructor doesn't fill right away must not hold what an earlier cell left.
	asm.loadPair32(T1, T2, ROW, LAYOUT_SPARE_START_OFFSET);
	asm.add64(T1, CELL, T1);
	asm.add64(T2, CELL, T2);
	asm.clearPairs(T1, T2);
	asm.loadPair64(T1, T2, ROW, LAYOUT_HEADER_OFFSET);
	asm.add64(WORD, WORD, T1);
	asm.storePair64(T2, T0, CELL, OBJECT_SHAPE_OFFSET);
	asm.storeRelease64(WORD, CELL, 0);
	asm.boxPointer(RET, CELL, BigInt.asUintN(64, BigInt(OBJECT_CLASS) << 48n));
}

/** ROW = the row of `VM.constructions` for the function in LOADED, as a value or an address. */
function constructionRow(asm: Machine, { roles }: SharedCodeTarget): void {
	const { LOADED, ROW, VM, WORD } = roles;
	asm.xorRotated64(WORD, LOADED, LOADED, CONSTRUCTION_ROWS_BITS);
	asm.bits64(WORD, WORD, CONSTRUCTION_ADDRESS_SHIFT, CONSTRUCTION_ROWS_BITS);
	asm.addOffset64(ROW, VM, PlainVm.constructions);
	asm.add64Shifted(ROW, ROW, WORD, CONSTRUCTION_ROW_SHIFT);
}

/** What `construct` does, for a constructor in LOADED that is new.target as well. */
function constructOwn(asm: Machine, target: SharedCodeTarget): void {
	const { ARGS, LOADED, RET, ROW, T0, T1, TAG } = target.roles;
	const constructor = ARGS[EntryArgument.count];
	const other = asm.label();
	const miss = asm.near(other);
	const done = asm.label();
	if (!target.realms) {
		constructionRow(asm, target);
		asm.loadPair64(TAG, T0, ROW, LAYOUT_SERVED_OFFSET);
		asm.branch64("ne", TAG, LOADED, miss);
		asm.load64(T1, ROW, CONSTRUCTION_CODE_OFFSET);
		asm.branchZero64(T1, true, miss);
		asm.payload(constructor, LOADED);
		takeObject(asm, target, miss);
		asm.move64(ARGS[EntryArgument.receiver], RET);
		asm.load64(T0, ROW, CONSTRUCTION_CODE_OFFSET);
		asm.load64(ARGS[EntryArgument.captures], constructor, FUNCTION_ENVIRONMENT_OFFSET);
		asm.jump(done);
	}
	asm.bind(other);
	asm.move64(constructor, LOADED);
	construct(asm, target);
	asm.bind(done);
}

/**
 * Gets a construction ready: T0 = the code of the constructor in COUNT, CAPTURES = its
 * environment and RECEIVER = its `this`, which is empty for a class that gets that from the
 * one it extends. LOADED has new.target, whose row says how its objects begin. Zero in T0
 * where only the runtime can do it, and then nothing has happened. Leaves the address of the
 * constructor in COUNT.
 */
function construct(asm: Machine, target: SharedCodeTarget): void {
	const { ARGS, CELL, LOADED, RET, T0, T1, TAG, VM } = target.roles;
	const constructor = ARGS[EntryArgument.count];
	const receiver = ARGS[EntryArgument.receiver];
	const { function: functionType } = target.realms ? RealmHeapType : HeapType;
	const missed = asm.label();
	const miss = asm.near(missed);
	const derived = asm.label();
	const ready = asm.label();
	const done = asm.label();
	const openFunction = (to: General, value: General) => {
		asm.branch64Constant("lo", value, Value.heapLow, TAG, miss);
		asm.payload(to, value);
		asm.load8(TAG, to, HEAP_TYPE_OFFSET);
		asm.branch32Immediate("ne", TAG, functionType, miss);
	};
	/** T0 = the definition of the constructor. */
	const loadDefinition = () => {
		asm.load32(T1, constructor, FUNCTION_INDEX_OFFSET);
		asm.load64(T0, VM, VM_RUNTIME_IMAGE_OFFSET);
		// The functions of evaluated code have their definitions elsewhere.
		asm.branch32At("hs", T1, T0, IMAGE_FUNCTION_COUNT_OFFSET, TAG, miss);
		asm.load64(T0, T0, IMAGE_FUNCTIONS_OFFSET);
		asm.add64Shifted(T0, T0, T1, Math.log2(DEFINITION_SIZE));
	};
	openFunction(constructor, constructor);
	openFunction(CELL, LOADED);
	asm.load8(TAG, CELL, FUNCTION_WINDOW_OFFSET);
	asm.branchZero32(TAG, false, miss);
	loadDefinition();
	asm.load32(TAG, T0, DEFINITION_KIND_OFFSET);
	asm.branch32Immediate("ne", TAG, DEFINITION_KIND_NORMAL, miss);
	asm.branchByteAt(T0, DEFINITION_HAS_PROTOTYPE_OFFSET, false, miss);
	asm.branchByteAt(T0, DEFINITION_DERIVED_OFFSET, true, asm.near(derived));
	// Only a pack without realms has rows, those of `mal_poc_learn_construction`.
	if (target.realms) asm.jump(miss);
	else {
		constructionRow(asm, target);
		newObject(asm, target);
		asm.branchZero64(CELL, true, miss);
		asm.move64(receiver, RET);
		asm.jump(asm.near(ready));
	}
	asm.bind(derived);
	asm.constant64(receiver, Value.empty);
	asm.bind(ready);
	loadDefinition();
	asm.load64(T0, T0, DEFINITION_CODE_OFFSET);
	asm.load64(ARGS[EntryArgument.captures], constructor, FUNCTION_ENVIRONMENT_OFFSET);
	asm.jump(asm.near(done));
	asm.bind(missed);
	asm.zero(T0);
	asm.bind(done);
}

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
	const beyond = asm.label();
	const named = asm.label();
	asm.load8(slot, site, cache(CACHE_SLOT_OFFSET));
	asm.branch64At("eq", shape, site, cache(CACHE_SHAPE_OFFSET), TAG, asm.near(found));
	// A shape that the site never met may well have the name where the first one has it.
	asm.load8(TAG, shape, SHAPE_COUNT_OFFSET);
	asm.load64(temp, shape, SHAPE_BY_SLOT_OFFSET);
	asm.branch32("hs", slot, TAG, asm.near(beyond));
	asm.add64Shifted(temp, temp, slot, Math.log2(SHAPE_PROPERTY_SIZE));
	asm.bind(named);
	asm.load64(TAG, temp, 0);
	asm.branch64At("ne", TAG, site, cache(CACHE_KEY_OFFSET), SPARE, asm.near(others));
	if (writable) {
		// What a field with a type gets is for the runtime to look at.
		asm.load16(TAG, temp, SHAPE_PROPERTY_ATTRIBUTES_OFFSET);
		const typed =
			0xff << (8 * (SHAPE_PROPERTY_TYPED_OFFSET - SHAPE_PROPERTY_ATTRIBUTES_OFFSET));
		asm.branchTest32(TAG, SHAPE_SPECIAL_ATTRIBUTES | typed, true, asm.near(none));
		asm.branchBit(TAG, SHAPE_WRITABLE_BIT, false, asm.near(none));
	} else {
		asm.load8(TAG, temp, SHAPE_PROPERTY_ATTRIBUTES_OFFSET);
		asm.branchBit(TAG, SHAPE_ACCESSOR_BIT, true, asm.near(none));
	}
	asm.bind(found);
	known();
	// Behind a slot that is still kept, a row may be of a shape that goes on with this one.
	asm.bind(beyond);
	asm.load8(TAG, shape, SHAPE_SLOT_END_OFFSET);
	asm.branch32("hs", slot, TAG, asm.near(others));
	asm.add64Shifted(temp, temp, slot, Math.log2(SHAPE_PROPERTY_SIZE));
	asm.load8(TAG, shape, SHAPE_COUNT_OFFSET);
	asm.branch32At("hi", TAG, temp, SHAPE_PROPERTY_PLACE_OFFSET, SPARE, asm.near(named));
	asm.bind(others);
	otherShapes(asm, { shape, site, slot, temp: TAG }, asm.near(found), asm.near(none));
	asm.bind(none);
}

/**
 * Goes to `found` with the slot that the row of the site at `site` has for the shape at
 * `shape`, when that is one of the shapes after the first. Otherwise it ends at `none` or
 * goes on behind this.
 */
function otherShapes(
	asm: Machine,
	{
		shape,
		site,
		slot,
		temp,
	}: Readonly<Record<"shape" | "site" | "slot" | "temp", General>>,
	found: Label,
	none: Label,
): void {
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	for (let other = 0; other < CACHE_OTHER_SHAPES; ++other) {
		asm.load8(temp, site, cache(CACHE_POLY_COUNT_OFFSET));
		asm.branch32Immediate("ls", temp, other, none);
		asm.load8(slot, site, cache(CACHE_OTHER_SLOTS_OFFSET) + other);
		const at = cache(CACHE_OTHER_SHAPES_OFFSET) + other * KEY_SIZE;
		asm.branch64At("eq", shape, site, at, temp, found);
	}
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
 * Goes to `miss` with an object that the field added by a row of `CACHE_MODE_TYPED_TRANSITION`
 * leaves out. The row is `offset` bytes from `row`.
 */
function objectFits(
	asm: Machine,
	value: General,
	row: General,
	offset: number,
	{ scratch, tag }: { scratch: General; tag: General },
	miss: Label,
): void {
	asm.payload(scratch, value);
	asm.load16(tag, scratch, OBJECT_LAYOUT_OFFSET);
	asm.load16(scratch, row, offset + CACHE_TYPE_FIRST_OFFSET);
	asm.sub32(tag, tag, scratch);
	asm.load16(scratch, row, offset + CACHE_TYPE_COUNT_OFFSET);
	asm.branch32("hs", tag, scratch, miss);
}

/**
 * ROW = the word, counted from CELL, that a named store of the value in the fourth argument
 * writes, or zero when neither the site at ROW nor the isolate knows. An object that lacks the
 * field has it with the value then. In: CELL = the object. Like `movedFields`, this moves it
 * for an object whose fields aren't in its cell. T0 = the shape word, as it came in or with
 * that field, and LOADED = the first word of the object. The registers of the first three
 * arguments keep what they have.
 */
function siteStore(asm: Machine, target: SharedCodeTarget): void {
	const { ARGS, CELL, LOADED, ROW, SPARE, T0, TAG, VM, WORD } = target.roles;
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	if (target.leavesReads === true) {
		asm.zero(ROW);
		return;
	}
	const missed = asm.label();
	const unknown = asm.near(missed);
	const adds = asm.label();
	const others = asm.label();
	const proven = asm.label();
	const added = asm.label();
	const recorded = asm.label();
	const done = asm.label();
	// `NO_SHAPE`, which stands for a value that isn't an object, has this bit as well.
	asm.branchBit(T0, OBJECT_OBSERVED_BIT, true, unknown);
	asm.load8(TAG, ROW, cache(CACHE_MODE_OFFSET));
	asm.branchBit(T0, OBJECT_RECORDED_BIT, true, asm.near(recorded));
	asm.and64Constant(T0, T0, ShapeWord.address);
	// The mode of a row of own fields is zero.
	asm.branchZero32(TAG, false, asm.near(adds));
	const operands = { shape: T0, site: ROW, slot: LOADED, temp: WORD };
	rememberedSlot(asm, target, operands, true, () => {
		asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
		asm.add64Immediate(LOADED, LOADED, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.storePair64(T0, LOADED, ROW, SITE_OWN_SHAPE_OFFSET);
		asm.move64(ROW, LOADED);
		asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
		asm.jump(asm.near(done));
	});

	asm.bind(others);
	requireOrdinary(asm, target, unknown);
	// The hash of `mal_object_set_entry`.
	asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
	asm.load64(WORD, ROW, cache(CACHE_KEY_OFFSET));
	asm.shiftRight64(WORD, WORD, 3);
	asm.constant64(TAG, ADDITION_KEY_SPREAD);
	asm.multiply64(WORD, WORD, TAG);
	asm.xorRotated64(WORD, WORD, T0, 4);
	asm.xorRotated64(WORD, WORD, LOADED, 3);
	asm.xorRotated64(WORD, WORD, WORD, ADDITION_ROWS_BITS);
	asm.lowBits32(WORD, WORD, ADDITION_ROWS_BITS);
	asm.add64Shifted(WORD, WORD, WORD, 1);
	asm.load64(TAG, VM, VM_ISOLATE_OFFSET);
	asm.load64(TAG, TAG, ISOLATE_ADDITIONS_OFFSET);
	asm.branchZero64(TAG, true, unknown);
	asm.add64Shifted(WORD, TAG, WORD, Math.log2(ADDITION_ROW_SIZE / 3));
	asm.branch64At("ne", T0, WORD, ADDITION_SHAPE_OFFSET, SPARE, unknown);
	asm.branch64At("ne", LOADED, WORD, ADDITION_PROTOTYPE_OFFSET, SPARE, unknown);
	asm.load64(LOADED, ROW, cache(CACHE_KEY_OFFSET));
	asm.branch64At("ne", LOADED, WORD, ADDITION_KEY_OFFSET, SPARE, unknown);
	asm.load64(LOADED, VM, VM_ISOLATE_OFFSET);
	asm.load64(LOADED, LOADED, ISOLATE_PROTOTYPE_EPOCH_OFFSET);
	asm.branchZero64(LOADED, true, unknown);
	asm.branch64At("ne", LOADED, WORD, ADDITION_EPOCH_OFFSET, SPARE, unknown);
	asm.load64(T0, WORD, ADDITION_CHILD_OFFSET);
	asm.branchZero64(T0, true, unknown);
	asm.load32(ROW, WORD, ADDITION_SLOT_OFFSET);
	asm.jump(asm.near(added));

	// What the runtime tests for a site that adds a field, whose row it clears when one of the
	// prototypes changes. A setter or a table is for the helper that follows.
	asm.bind(adds);
	const typed = asm.label();
	const fits = asm.label();
	asm.branch32Immediate("ne", TAG, CACHE_MODE_TRANSITION, asm.near(typed));
	asm.bind(fits);
	asm.branch64At("ne", T0, ROW, cache(CACHE_SHAPE_OFFSET), SPARE, asm.near(others));
	asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
	for (const offset of [CACHE_OBJECT_OFFSET, CACHE_PROTOTYPES_OFFSET])
		asm.branch64At("eq", TAG, ROW, cache(offset), SPARE, asm.near(proven));
	const last = CACHE_PROTOTYPES_OFFSET + KEY_SIZE;
	asm.branch64At("ne", TAG, ROW, cache(last), SPARE, asm.near(others));
	asm.bind(proven);
	asm.load64(T0, ROW, cache(CACHE_CHILD_OFFSET));
	asm.load8(ROW, ROW, cache(CACHE_SLOT_OFFSET));

	// The object has to be young, so that no store into it needs a barrier, and to have room.
	asm.bind(added);
	asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
	requireRoom(asm, target, { header: LOADED, slot: ROW, temp: TAG }, unknown);
	asm.add64Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
	// The field is there before the shape that makes the collector look at it.
	asm.storeIndexed64(ARGS[3], CELL, ROW, true);
	asm.store64(T0, CELL, OBJECT_SHAPE_OFFSET);
	asm.jump(asm.near(done));

	// Only the runtime adds a field outside the cell.
	asm.bind(recorded);
	asm.branchZero32(TAG, false, unknown);
	asm.and64Constant(T0, T0, ShapeWord.address);
	rememberedSlot(asm, target, operands, true, () => {
		const held = asm.label();
		asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
		asm.add64Immediate(LOADED, LOADED, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.branchBit(T0, OBJECT_HOLDS_FIELDS_BIT, true, asm.near(held));
		asm.and64Constant(TAG, T0, ShapeWord.layout);
		asm.storePair64(TAG, LOADED, ROW, SITE_OWN_SHAPE_OFFSET);
		asm.move64(ROW, LOADED);
		asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
		movedFields(asm, target, CELL, unknown);
		asm.jump(asm.near(done));
		asm.bind(held);
		asm.storePair64(T0, LOADED, ROW, SITE_OWN_SHAPE_OFFSET);
		asm.move64(ROW, LOADED);
		asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
		asm.jump(asm.near(done));
	});
	asm.jump(unknown);

	asm.bind(typed);
	asm.branch32Immediate("ne", TAG, CACHE_MODE_TYPED_TRANSITION, unknown);
	const other = asm.label();
	asm.branch64Constant(
		"lo",
		ARGS[3],
		BigInt(Value.objectClass) << 48n,
		TAG,
		asm.near(other),
	);
	objectFits(asm, ARGS[3], ROW, SITE_CACHE_OFFSET, { scratch: WORD, tag: TAG }, unknown);
	asm.jump(asm.near(fits));
	asm.bind(other);
	asm.load8(TAG, ROW, cache(CACHE_TYPE_OPTIONAL_OFFSET));
	asm.branchZero32(TAG, false, asm.near(fits));
	asm.bind(missed);
	asm.zero(ROW);
	asm.bind(done);
}

/**
 * LOADED = what a named read of the object in CELL gives, whose shape word is in T0, when the
 * site at ROW or the VM's rows for all sites know: an own field, a name of the prototype
 * chain, one that isn't there, or a row of a table. Otherwise ROW = 0. The site expects an own
 * field where it is in this shape next. Leaves CELL and T0 alone.
 *
 * Most objects have no record, and those have everything in their cell. An access that shares
 * its open object with others may be on a value that isn't one, whose word is `NO_SHAPE`. That
 * has the bit of a record as well, so only the way of those has to look for it.
 */
function siteValue(asm: Machine, target: SharedCodeTarget, leave?: () => void): void {
	const { CELL, LOADED, ROW, T0, T1, T2, TAG } = target.roles;
	const end = asm.label();
	const answer = leave ?? (() => asm.jump(asm.near(end)));
	const elsewhere = asm.label();
	const missed = asm.label();
	const unknown = asm.near(missed);
	const readsAll = target.leavesReads !== true;
	const recorded = asm.label();
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const readMoved = () => {
		const indirect = asm.label();
		// Use the slot index relative to the fields so it is ready while their pointer loads.
		asm.sub32Immediate(T2, T2, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		asm.branchBit(T0, OBJECT_FIELDS_BESIDE_BIT, false, asm.near(indirect));
		asm.load64(T1, CELL, OBJECT_STORAGE_OFFSET + STORAGE_FIELDS_OFFSET);
		asm.loadIndexed64(LOADED, T1, T2, true);
		answer();
		asm.bind(indirect);
		loadRecordedFields(asm, target, T1, unknown);
		asm.loadIndexed64(LOADED, T1, T2, true);
		answer();
	};
	if (readsAll) {
		const own = asm.label();
		const other = asm.label();
		const others = asm.label();
		const shared = asm.label();
		const missing = asm.label();
		const known = asm.label();
		const exotic = asm.label();
		const unlike = asm.label();
		const otherType = asm.label();
		const otherPrototype = asm.label();
		asm.branchBit(T0, OBJECT_RECORDED_BIT, true, asm.near(recorded));
		asm.load8(TAG, ROW, cache(CACHE_MODE_OFFSET));
		// The mode of a row of own fields is zero.
		asm.branchZero32(TAG, true, asm.near(own));
		// The negated shape of the row and its prototype.
		asm.loadPair64(LOADED, T1, ROW, cache(CACHE_ANSWERED_SHAPE_OFFSET));
		asm.add64(T2, LOADED, T0);
		asm.branchZero64(T2, false, asm.near(unlike));
		asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64("ne", LOADED, T1, asm.near(otherPrototype));
		requireOrdinary(asm, target, asm.near(otherType));
		asm.load64(LOADED, ROW, cache(CACHE_VALUE_OFFSET));
		answer();

		asm.bind(otherType);
		asm.and64Constant(T2, T0, ShapeWord.address);
		asm.jump(asm.near(exotic));

		// Another shape, one that other code depends on, or a row that says more or nothing.
		asm.bind(unlike);
		asm.and64Constant(T2, T0, ShapeWord.address);
		asm.branchBit(LOADED, 63, false, asm.near(other));
		asm.branch64At("ne", T2, ROW, cache(CACHE_SHAPE_OFFSET), LOADED, asm.near(others));
		requireOrdinary(asm, target, asm.near(exotic));
		asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64("ne", LOADED, T1, asm.near(shared));
		asm.bind(known);
		asm.load64(LOADED, ROW, cache(CACHE_VALUE_OFFSET));
		answer();

		asm.bind(own);
		asm.and64Constant(T2, T0, ShapeWord.address);
		const inherits = asm.label();
		siteSlots(asm, target, asm.near(inherits), () => {
			asm.storePair64(T0, T2, ROW, SITE_OWN_SHAPE_OFFSET);
			asm.loadIndexed64(LOADED, CELL, T2, true);
			answer();
		});
		asm.bind(other);
		siteRow(asm, target, asm.near(inherits), answer, unknown);
		asm.bind(otherPrototype);
		asm.and64Constant(T2, T0, ShapeWord.address);
		asm.bind(inherits);
		requireOrdinary(asm, target, asm.near(exotic));
		asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.jump(asm.near(shared));

		asm.bind(others);
		requireOrdinary(asm, target, unknown);
		asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64("ne", LOADED, T1, asm.near(shared));
		asm.bind(missing);
		siteMissing(asm, target, asm.near(known));
		asm.bind(shared);
		const key = SITE_CACHE_OFFSET + CACHE_KEY_OFFSET;
		sharedChain(asm, target, (to) => asm.load64(to, ROW, key), answer, unknown);

		asm.bind(recorded);
		const different = asm.label();
		const expectedInCell = asm.label();
		const held = asm.label();
		const inherited = asm.label();
		const chain = asm.label();
		branchUnlessExpectedLayout(asm, target, asm.near(different));
		asm.branchBit(T0, OBJECT_HOLDS_FIELDS_BIT, true, asm.near(expectedInCell));
		asm.bind(elsewhere);
		readMoved();

		asm.bind(different);
		requireShape(asm, target, unknown);
		asm.and64Constant(T2, T0, ShapeWord.address);
		asm.load8(TAG, ROW, cache(CACHE_MODE_OFFSET));
		asm.branch32Immediate("eq", TAG, CACHE_MODE_INHERITED_VALUE, asm.near(inherited));
		const otherOwn = asm.label();
		asm.branchZero32(TAG, false, asm.near(otherOwn));
		siteSlots(asm, target, asm.near(chain), () => {
			asm.branchBit(T0, OBJECT_HOLDS_FIELDS_BIT, true, asm.near(held));
			asm.and64Constant(TAG, T0, ShapeWord.layout);
			asm.storePair64(TAG, T2, ROW, SITE_OWN_SHAPE_OFFSET);
			asm.jump(asm.near(elsewhere));
		});
		asm.bind(otherOwn);
		siteRow(asm, target, asm.near(chain), answer, unknown);
		asm.bind(expectedInCell);
		const learned = asm.label();
		// With a row for other objects, one without a record would leave the site for the runtime.
		asm.load8(TAG, ROW, cache(CACHE_MODE_OFFSET));
		asm.branchZero32(TAG, false, asm.near(learned));
		asm.bind(held);
		asm.storePair64(T0, T2, ROW, SITE_OWN_SHAPE_OFFSET);
		asm.bind(learned);
		asm.loadIndexed64(LOADED, CELL, T2, true);
		answer();

		asm.bind(inherited);
		asm.load8(T1, ROW, cache(CACHE_RECEIVER_TYPE_OFFSET));
		asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
		asm.branch32("ne", TAG, T1, asm.near(chain));
		asm.branch64At("ne", T2, ROW, cache(CACHE_SHAPE_OFFSET), T1, asm.near(chain));
		recordedPrototype(asm, target, unknown);
		rowPrototype(asm, target, asm.near(known), asm.near(chain));

		asm.bind(chain);
		requireOrdinary(asm, target, unknown);
		recordedPrototype(asm, target, unknown);
		asm.branch64At("ne", LOADED, ROW, cache(CACHE_PROTO_OFFSET), T1, asm.near(shared));
		branchUnlessAnswers(asm, target, ROW, cache(0), asm.near(shared));
		asm.branch64At("eq", T2, ROW, cache(CACHE_SHAPE_OFFSET), T1, asm.near(known));
		asm.jump(asm.near(missing));

		asm.bind(exotic);
		siteExotic(asm, target, asm.near(known), unknown);
	} else {
		branchUnlessExpectedLayout(asm, target, unknown);
		asm.branchBit(T0, OBJECT_RECORDED_BIT, true, asm.near(elsewhere));
		asm.loadIndexed64(LOADED, CELL, T2, true);
		answer();
		asm.bind(elsewhere);
		readMoved();
	}

	asm.bind(missed);
	asm.zero(ROW);
	asm.bind(end);
}

/**
 * T2 is the field that the site at ROW expects for the layout in T0. The comparison ignores
 * where the object keeps the fields of that layout.
 */
function branchUnlessExpectedLayout(
	asm: Machine,
	{ roles: { LOADED, ROW, T0, T2, TAG } }: SharedCodeTarget,
	other: Label,
): void {
	asm.loadPair64(LOADED, T2, ROW, SITE_OWN_SHAPE_OFFSET);
	asm.xor64(TAG, T0, LOADED);
	asm.and64Constant(LOADED, TAG, ShapeWord.layout);
	asm.branchZero64(LOADED, false, other);
}

/** Loads the cached slot for an own data field. */
function siteSlots(
	asm: Machine,
	target: SharedCodeTarget,
	chain: Label,
	found: () => void,
): void {
	const { LOADED, ROW, T1, T2 } = target.roles;
	const operands = { shape: T2, site: ROW, slot: LOADED, temp: T1 };
	rememberedSlot(asm, target, operands, false, () => {
		asm.add64Immediate(T2, LOADED, OBJECT_COMPACT_FIELDS_OFFSET / KEY_SIZE);
		found();
	});
	asm.jump(chain);
}

/**
 * `siteValue` for a site with a row of the mode in TAG, not that of own fields. T2 = the shape.
 * Each is the runtime's own test of such a row, and the runtime clears a row or moves its epoch
 * when anything that it depends on changes. One for the prototype chain is what follows `chain`.
 */
function siteRow(
	asm: Machine,
	target: SharedCodeTarget,
	chain: Label,
	answer: () => void,
	unknown: Label,
): void {
	const { CELL, LOADED, ROW, SPARE, TAG, VM } = target.roles;
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const watched = asm.label();
	// The fallback resolves accessors with the receiver rooted, including absent getters.
	asm.branch32Immediate("eq", TAG, CACHE_MODE_INHERITED_GETTER, unknown);
	asm.branch32Immediate("eq", TAG, CACHE_MODE_INHERITED_VALUE, chain);
	asm.branch32Immediate("eq", TAG, CACHE_MODE_MISSING, chain);
	asm.branch32Immediate("ne", TAG, CACHE_MODE_OWN_TABLE, asm.near(watched));
	siteTable(asm, target, unknown);
	answer();

	asm.bind(watched);
	asm.branch32Immediate("ne", TAG, CACHE_MODE_WATCHED_VALUE, unknown);
	asm.branch64At("ne", CELL, ROW, cache(CACHE_OBJECT_OFFSET), SPARE, unknown);
	const { watchedMethodsEpoch } = target.realms ? RealmVm : PlainVm;
	asm.loadFar64(TAG, VM, watchedMethodsEpoch);
	asm.load32(LOADED, ROW, cache(CACHE_WATCHED_EPOCH_OFFSET));
	asm.branch64("ne", TAG, LOADED, unknown);
	asm.load64(LOADED, ROW, cache(CACHE_VALUE_OFFSET));
	answer();
}

/**
 * LOADED = the prototype of the object in CELL, whose record holds it, unless its table may have
 * the name of the site at ROW. One that only ever had number keys has none but their texts.
 */
function recordedPrototype(asm: Machine, target: SharedCodeTarget, unknown: Label): void {
	const { CELL, LOADED, ROW, T1, TAG } = target.roles;
	const nameless = asm.label();
	asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
	storageRecord(asm, target);
	asm.load64(LOADED, T1, STORAGE_PROTOTYPE_OFFSET);
	asm.load64(T1, T1, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(T1, true, asm.near(nameless));
	asm.load8(TAG, T1, TABLE_KEYS_OFFSET);
	asm.branchTest32(TAG, TABLE_NAMES, true, unknown);
	asm.load64(T1, ROW, SITE_CACHE_OFFSET + CACHE_KEY_OFFSET);
	asm.branchClass(T1, STRING_CLASS, false, unknown);
	asm.payload(T1, T1);
	asm.load64(T1, T1, STRING_FLAGS_OFFSET);
	asm.branchBit(T1, STRING_NO_INDEX_BIT, false, unknown);
	asm.bind(nameless);
}

/**
 * `siteValue` for an object of another type than an ordinary one, in TAG, with the shape in T2.
 * Goes to `known` when the site's row has the value that such an object inherits. The runtime
 * makes that row only when the type has the name in no way of its own.
 */
function siteExotic(
	asm: Machine,
	target: SharedCodeTarget,
	known: Label,
	unknown: Label,
): void {
	const { CELL, LOADED, ROW, SPARE, T0, T1, T2, TAG } = target.roles;
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	asm.load8(T1, ROW, cache(CACHE_RECEIVER_TYPE_OFFSET));
	asm.branch32("ne", TAG, T1, unknown);
	asm.load8(TAG, ROW, cache(CACHE_MODE_OFFSET));
	asm.branch32Immediate("ne", TAG, CACHE_MODE_INHERITED_VALUE, unknown);
	asm.branch64At("ne", T2, ROW, cache(CACHE_SHAPE_OFFSET), SPARE, unknown);
	asm.branchBit(T0, OBJECT_RECORDED_BIT, true, unknown);
	asm.load64(LOADED, CELL, OBJECT_PROTOTYPE_OFFSET);
	rowPrototype(asm, target, known, unknown);
}

/** Leaves for `known` if the site's row of an inherited value is for the prototype in LOADED. */
function rowPrototype(
	asm: Machine,
	target: SharedCodeTarget,
	known: Label,
	other: Label,
): void {
	const { LOADED, ROW, SPARE, TAG, VM } = target.roles;
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const guarded = asm.label();
	asm.load8(TAG, ROW, cache(CACHE_POLY_COUNT_OFFSET));
	asm.branchZero32(TAG, true, asm.near(guarded));
	asm.branch64At("eq", LOADED, ROW, cache(CACHE_PROTO_OFFSET), SPARE, known);
	asm.jump(other);
	// A row without prototypes of its own holds as long as no built-in method changed.
	asm.bind(guarded);
	asm.branch64At("ne", LOADED, ROW, cache(CACHE_OBJECT_OFFSET), SPARE, other);
	asm.loadFar64(TAG, VM, (target.realms ? RealmVm : PlainVm).watchedMethodsEpoch);
	asm.load32(LOADED, ROW, cache(CACHE_WATCHED_EPOCH_OFFSET));
	asm.branch64("eq", TAG, LOADED, known);
	asm.jump(other);
}

/**
 * Goes to `known` when the site's row is for a name that isn't there and T2 is one of the
 * further shapes with its prototype that lack the name. The row has the prototype already.
 */
function siteMissing(
	asm: Machine,
	{ roles: { ROW, SPARE, T2, TAG } }: SharedCodeTarget,
	known: Label,
): void {
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	const none = asm.label();
	asm.load8(TAG, ROW, cache(CACHE_MODE_OFFSET));
	asm.branch32Immediate("ne", TAG, CACHE_MODE_MISSING, asm.near(none));
	for (const offset of [0, KEY_SIZE])
		asm.branch64At(
			"eq",
			T2,
			ROW,
			cache(CACHE_MISSING_SHAPES_OFFSET) + offset,
			SPARE,
			known,
		);
	asm.bind(none);
}

/**
 * `siteValue` for an ordinary object that has all its properties in its shape, in T2, which
 * lacks the name, from the VM's rows for all sites, since a site has room for only one
 * prototype. LOADED = the prototype. A row with a value may come from an object of another
 * type. It says what the chain has, which is what an ordinary object of that shape and
 * prototype gets. An empty site has no key and finds none.
 */
function sharedChain(
	asm: Machine,
	target: SharedCodeTarget,
	loadKey: (to: General) => void,
	answer: () => void,
	unknown: Label,
): void {
	const { LOADED, SPARE, T1, T2, TAG, VM } = target.roles;
	// The hash of `mal_inherited_stub_hash`.
	asm.xorRotated64(T1, T2, LOADED, 32);
	loadKey(TAG);
	asm.xorRotated64(T1, T1, TAG, 48);
	asm.constant64(TAG, CHAIN_ROWS_SPREAD);
	asm.multiply64(T1, T1, TAG);
	asm.shiftRight64(T1, T1, 64 - CHAIN_ROWS_BITS);
	asm.add64Shifted(T1, T1, T1, Math.log2(CACHE_SIZE / KEY_SIZE - 1));
	asm.load64(TAG, VM, (target.realms ? RealmVm : PlainVm).chainRows);
	asm.branchZero64(TAG, true, unknown);
	asm.add64Shifted(T1, TAG, T1, Math.log2(KEY_SIZE));
	for (const last of [false, true]) {
		const other = asm.label();
		const next = last ? unknown : asm.near(other);
		asm.branch64At("ne", T2, T1, CACHE_SHAPE_OFFSET, SPARE, next);
		asm.branch64At("ne", LOADED, T1, CACHE_PROTO_OFFSET, SPARE, next);
		loadKey(TAG);
		asm.branch64At("ne", TAG, T1, CACHE_KEY_OFFSET, SPARE, next);
		branchUnlessAnswers(asm, target, T1, 0, unknown);
		asm.load64(LOADED, T1, CACHE_VALUE_OFFSET);
		answer();
		if (last) break;
		asm.bind(other);
		asm.addOffset64(T1, T1, CACHE_SIZE << CHAIN_ROWS_BITS);
	}
}

/**
 * Goes to `other` unless the value of the row at `offset` from `base` answers for its shape and
 * prototype. Only a shape word that is negated or complemented has the highest bit.
 */
function branchUnlessAnswers(
	asm: Machine,
	{ roles: { TAG } }: SharedCodeTarget,
	base: General,
	offset: number,
	other: Label,
): void {
	asm.load64(TAG, base, offset + CACHE_ANSWERED_SHAPE_OFFSET);
	asm.branchBit(TAG, 63, false, other);
}

/**
 * An access that shares its open object with others may be on a value that isn't one. Its shape
 * word is `NO_SHAPE` then, the only one that is no multiple of four, and CELL has no object.
 */
function requireShape(
	asm: Machine,
	{ roles: { T0 } }: SharedCodeTarget,
	unknown: Label,
): void {
	asm.branchBit(T0, 1, true, unknown);
}

/** T1 = the storage record of the object in CELL, which has one. LOADED = its first word. */
function storageRecord(
	asm: Machine,
	{ roles: { CELL, LOADED, T1 } }: SharedCodeTarget,
): void {
	const embedded = asm.label();
	const external = Math.log2(OBJECT_EXTERNAL_STORAGE) + 8 * OBJECT_FLAGS_OFFSET;
	asm.add64Immediate(T1, CELL, OBJECT_STORAGE_OFFSET);
	asm.branchBit(LOADED, external, false, asm.near(embedded));
	asm.load64(T1, T1, 0);
	asm.bind(embedded);
}

/**
 * LOADED = the value in the row that the site remembers in the table of the object in CELL,
 * when that still has the site's name there with a value. The name proves the row, whichever
 * object the site met before. Only the runtime can read the table of an object of another type.
 * T2 = the shape.
 */
function siteTable(asm: Machine, target: SharedCodeTarget, unknown: Label): void {
	const { CELL, LOADED, ROW, T1, T2, TAG } = target.roles;
	const heapType = target.realms ? RealmHeapType : HeapType;
	const ordinary = asm.label();
	const cache = (offset: number) => SITE_CACHE_OFFSET + offset;
	// The keys of a table don't repeat those of the shape only while that has none.
	asm.load16(TAG, T2, SHAPE_COUNT_OFFSET);
	asm.branchZero32(TAG, false, unknown);
	asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
	asm.lowBits32(TAG, LOADED, 8);
	asm.branch32Immediate("eq", TAG, heapType.object, asm.near(ordinary));
	asm.sub32Immediate(TAG, TAG, heapType.function);
	asm.branch32Immediate("hi", TAG, heapType.boundFunction - heapType.function, unknown);
	asm.bind(ordinary);
	const record = Math.log2(OBJECT_STORAGE_RECORD) + 8 * OBJECT_FLAGS_OFFSET;
	asm.branchBit(LOADED, record, false, unknown);
	storageRecord(asm, target);
	asm.load64(T1, T1, STORAGE_OVERFLOW_OFFSET);
	asm.branchZero64(T1, true, unknown);
	asm.load32(T2, ROW, cache(CACHE_TABLE_ROW_OFFSET));
	asm.sub32Immediate(T2, T2, 1);
	asm.load32(TAG, T1, TABLE_COUNT_OFFSET);
	asm.branch32("hs", T2, TAG, unknown);
	asm.load64(T1, T1, TABLE_ROWS_OFFSET);
	asm.add64Shifted(T1, T1, T2, Math.log2(TABLE_ROW_SIZE));
	asm.load64(T2, T1, 0);
	asm.payload(LOADED, T2);
	asm.load64(TAG, ROW, cache(CACHE_KEY_OFFSET));
	asm.payload(TAG, TAG);
	asm.branch64("ne", LOADED, TAG, unknown);
	asm.shiftRight64(T2, T2, TABLE_KIND_SHIFT);
	asm.branchTest32(T2, 1 << (TABLE_ACCESSOR_BIT - TABLE_KIND_SHIFT), true, unknown);
	asm.branchTest32(T2, 1 << (TABLE_OWNS_DATA_BIT - TABLE_KIND_SHIFT), true, unknown);
	asm.lowBits32(T2, T2, TABLE_KIND_BITS);
	asm.branch32Immediate("ne", T2, TABLE_STRING_KIND, unknown);
	asm.load64(LOADED, T1, TABLE_ROW_VALUE_OFFSET);
}
