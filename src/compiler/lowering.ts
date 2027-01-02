import {
	BUILTIN_RESULT_WORDS,
	CACHE_KEY_OFFSET,
	CACHE_VALUE_OFFSET,
	CACHE_OBJECT_OFFSET,
	CACHE_ANSWERED_SHAPE_OFFSET,
	CACHE_PROTO_OFFSET,
	CACHE_WATCHED_EPOCH_OFFSET,
	CACHE_POLY_COUNT_OFFSET,
	CACHE_RECEIVER_TYPE_OFFSET,
	CACHE_MODE_INHERITED_GETTER,
	CACHE_MODE_INHERITED_VALUE,
	CACHE_MODE_WATCHED_VALUE,
	CACHE_MODE_TYPED_ARRAY_LENGTH,
	ARRAY_INLINE_CAPACITY_SHIFT,
	ARRAY_INLINE_ELEMENTS_OFFSET,
	ARRAY_LEAST_INLINE_CAPACITY,
	CAPTURE_COUNT_OFFSET,
	CAPTURE_PARENT_OFFSET,
	CELL_CURSOR_ADDRESS_OFFSET,
	CELL_CURSOR_SIZE,
	FUNCTION_SIZE,
	CELL_UNIT_SHIFT,
	CODE_UNIT_STRINGS,
	SMALL_CELL_LIMIT,
	OBJECT_OBSERVED_BIT,
	OBJECT_PROTOTYPE_OFFSET,
	ARRAY_LENGTH_OFFSET,
	OBJECT_EXTENSIBLE_FLAG,
	OBJECT_BORROWS,
	OBJECT_BORROWS_OFFSET,
	OBJECT_EXTERNAL_STORAGE,
	TABLE_KEYS_OFFSET,
	TABLE_NAMES,
	STORAGE_OVERFLOW_OFFSET,
	TABLE_AS_MADE_OFFSET,
	MATH_CALLBACKS,
	MATH_ENTRIES,
	FUNCTION_ENVIRONMENT_OFFSET,
	FUNCTION_INDEX_OFFSET,
	PLAIN_FUNCTION_ENTRY_OFFSET,
	FUNCTION_SETTLED_OFFSET,
	FUNCTION_WINDOW_OFFSET,
	BufferNumberAccess,
	BUFFER_READ_CALLBACK,
	NATIVE_HAS_DIRECT_OFFSET,
	NATIVE_SLOTS_OFFSET,
	NATIVE_CALLBACK_OFFSET,
	ARRAY_LENGTH_WRITABLE_FLAG,
	ARRAY_DEOPTED_FLAG,
	ARRAY_CONFIGURABLE_FLAG,
	ARRAY_SHIFTED_FLAG,
	ARRAY_BUFFER_DATA_OFFSET,
	ARRAY_BUFFER_STATE_OFFSET,
	DATA_VIEW_BUFFER_OFFSET,
	DATA_VIEW_BYTE_OFFSET,
	DATA_VIEW_LENGTH_OFFSET,
	AwaitWord,
	CoroutineFrame,
	ARRAY_DENSE_COUNT_OFFSET,
	ARRAY_ELEMENTS_OFFSET,
	ARRAY_FLAGS_OFFSET,
	ARRAY_WRITABLE_FLAG,
	ARRAY_POINTER_FREE_BIT,
	ARRAY_SCAN_START_SHIFT,
	BinaryCode,
	boxNumber,
	CACHE_MODE_OFFSET,
	CACHE_MODE_TRANSITION,
	CACHE_MODE_TYPED_TRANSITION,
	CACHE_CHILD_OFFSET,
	CACHE_PROTOTYPES_OFFSET,
	OBJECT_SLOT_CAPACITY_OFFSET,
	CACHE_SHAPE_OFFSET,
	CACHE_SLOT_OFFSET,
	CAPTURE_SLOTS_OFFSET,
	HEAP_DIRTY_OFFSET,
	HEAP_MARK_OFFSET,
	HEAP_OLD,
	HEAP_REMEMBERED,
	HEAP_REMEMBERED_RANGE,
	ANCESTRY_ROWS_BITS,
	ANCESTRY_ROW_SHIFT,
	VM_ANCESTRY_HEADS_OFFSET,
	VM_MARKING_OFFSET,
	DefinitionField,
	EXHAUSTED_ARRAY_CURSOR,
	HEAP_TYPE_OFFSET,
	HeapType,
	HELPERS,
	KEEP_DOUBLE,
	KEEP_GENERAL,
	keptEntry,
	INT32_CLASS,
	KEY_SIZE,
	ITERATOR_RECORD_WORDS,
	int32Of,
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_FLAGS_OFFSET,
	OBJECT_LAYOUT_SHIFT,
	OBJECT_RECORDED,
	OBJECT_RECORDED_BIT,
	OBJECT_PROTOTYPE_FLAG,
	OBJECT_SHAPE_OFFSET,
	SHAPE_LAYOUT_OFFSET,
	SHAPE_COUNT_OFFSET,
	SHAPE_PROPERTIES_OFFSET,
	SHAPE_PROPERTY_SIZE,
	SHAPE_PROPERTY_PLACE_OFFSET,
	SHAPE_PROPERTY_ATTRIBUTES_OFFSET,
	SHAPE_ACCESSOR_BIT,
	ENUMERATION_MISS_LIMIT,
	ShapeWord,
	SHARED_CODE,
	SHAPE_FOR_IN_KEYS_OFFSET,
	SYMBOL_FLAGS_OFFSET,
	SYMBOL_HINT_SHIFT,
	SYMBOL_PRIVATE_SHAPE_OFFSET,
	OBJECT_STORAGE_MASK,
	OBJECT_STORAGE_RECORD,
	STORAGE_PROTOTYPE_OFFSET,
	OBJECT_STORAGE_OFFSET,
	SEMANTIC_EPOCH_INITIAL,
	NAME_SIZE,
	FIELDS_BEHIND_PARENT,
	INSTANCE_KEEPS_SLOTS,
	LAYOUT_ATTEMPTS,
	SITE_CACHE_OFFSET,
	SITE_CONSTANT_OFFSET,
	SITE_OWN_FIELD_OFFSET,
	SITE_OWN_SHAPE_OFFSET,
	SITE_KEY_OFFSET,
	SITE_SIZE,
	UnaryCode,
	SITE_SYMBOL,
	STATIC_CLASS_HIGH,
	STRING_CLASS,
	SYMBOL_CLASS,
	ARRAY_CLASS,
	ARRAY_HOLEY_FLAG,
	ENTRY_APART,
	ENTRY_CURSOR,
	ENTRY_PARTS,
	FRAME_TEXT_WORDS,
	CALLABLE_CLASS,
	CALLABLE_LOW,
	BIGINT_CLASS,
	OBJECT_CLASS,
	PROXY_CALLABLE_OFFSET,
	STRING_ATOM_BIT,
	STRING_FLAGS_OFFSET,
	STRING_INDIRECT_STORAGE,
	STRING_PARENT_OFFSET,
	STRING_ROPE_STORAGE,
	STRING_SLICE_START_OFFSET,
	STRING_INLINE_LATIN1,
	STRING_INLINE_STORAGE,
	STRING_KIND_BITS,
	STRING_LATIN1_BIT,
	STRING_LENGTH_OFFSET,
	STRING_UNITS_OFFSET,
	TYPED_ARRAY_BUFFER_OFFSET,
	TYPED_ARRAY_BYTE_OFFSET,
	TYPED_ARRAY_FIXED_BOUNDS_OFFSET,
	TYPED_ARRAY_INLINE_KIND_OFFSET,
	TYPED_ARRAY_LENGTH_OFFSET,
	TypedArrayKind,
	Value,
	VM_ROOT_FRAME_HEAD_OFFSET,
	RootFrame,
	VM_COMPLETION_KIND_OFFSET,
	VM_ENTRY_STACK_LIMIT_OFFSET,
	VM_LOOP_BOUNDARY_OFFSET,
	RealmFunction,
	RealmNativeFunction,
	PlainIntrinsic,
	PlainVm,
	RealmIntrinsic,
	RealmVm,
	RealmHeapType,
	VM_STACK_LIMIT_OFFSET,
} from "./abi.ts";
import type { Intrinsic } from "./abi.ts";
import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import {
	BUILTIN_CALLBACK_SYMBOLS,
	BUILTINS,
	builtinHasReceiver,
	builtinIndex,
	FORWARD_CALL,
	FORWARD_APPLY,
	forwardsBuiltin,
	GLOBAL_FUNCTIONS,
	nativeIdentity,
	STRING_BUILTINS,
} from "./builtins.ts";
import type { BuiltinName } from "./builtins.ts";
import { REGEXP_CALLS, regexpCallBehind } from "./cells.ts";
import { orderChains } from "./chain-order.ts";
import { ARM64_DIRECT_ENTRY, X64_DIRECT_ENTRY } from "./direct-entry.ts";
import type { DirectEntry } from "./direct-entry.ts";
import { dominates } from "./dominators.ts";
import {
	effectsOf,
	isBrief,
	mayCollect,
	mayReenter,
	OBSERVABLE,
	pollingReturns,
} from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import {
	describeExitRoots,
	exitIsShared,
	exitOf,
	exitRead,
	nativeCall,
	publishesRoots,
} from "./exits.ts";
import type { Exit, ExitSite, TakenExit } from "./exits.ts";
import { firstStoresOf } from "./first-stores.ts";
import type { FirstStores } from "./first-stores.ts";
import { LEAVING, mapFrame } from "./frame-maps.ts";
import type { FrameCall, FrameStores } from "./frame-maps.ts";
import { blocksOfOtherAnswers, blocksWithoutGuesses } from "./granted-tests.ts";
import { COMMONJS_WRAPPER, ENTRY_LAUNCHER } from "./graph.ts";
import { clearHalves } from "./int-halves.ts";
import {
	isArrayIndex,
	isConstant,
	argumentVectors,
	CalleeTest,
	FieldAccess,
	FieldsTest,
	GuessedNumber,
	IN_REGISTERS,
	parametersLead,
	parametersOf,
	passesInRegisters,
	readsRegistersAlone,
	REGISTER_ARGUMENTS,
	calledSignature,
	definesValue,
	cellSlot,
	equalityImmediate,
	FamilyFlag,
	forEachValueOperand,
	isFilledCell,
	fixedCount,
	spreadOperand,
	GlobalRead,
	GlobalWrite,
	guardedPrefix,
	hasFamilyFlag,
	heldMethods,
	hasLoop,
	keepsBigInt,
	LAST_OP,
	isBinary,
	isBitwise,
	isComparison,
	isGuardedCall,
	leavesFields,
	isModuleBinding,
	literalCodeUnit,
	literalLength,
	mayThrow,
	Op,
	outputRegionWords,
	OP_NAMES,
	POLLED_TURNS,
	furtherFields,
	returnedFields,
	SIGNATURE_REGISTERS,
	Suspension,
	isAddress,
	fieldTypes,
	isKeptLayout,
	layoutId,
	isReceivedLayout,
	keptBy,
	knowsLayout,
	positionRow,
	receivedBy,
	receiverOf,
	slotIn,
	successors,
	takenLayout,
	takesCaptures,
	takesCell,
	takesReceiver,
	ARRAY_VIEW,
	callsMethod,
	DATA_VIEW,
	ViewTest,
	STRING_VIEW,
	writesBy,
} from "./ir.ts";
import type {
	ArgumentVectors,
	ArgumentsObject,
	FamilyIr,
	PositionTable,
	Signature,
	UseIndex,
} from "./ir.ts";
import type { FieldType } from "./ir.ts";
import type { KindEntry } from "./kind-entry.ts";
import { layoutSymbols, typeSymbols } from "./layout-symbols.ts";
import { likelyStrings } from "./likely-strings.ts";
import { forEachLiveIn, liveAfter, markedLiveIn, RegClass } from "./liveness.ts";
import type { Liveness } from "./liveness.ts";
import { loopHomes, REGION_BARRIER } from "./loop-homes.ts";
import type { LoopHomes } from "./loop-homes.ts";
import { NO_LOOP_CHECKS, operationsRunOnce, proofOfAccess } from "./loops.ts";
import { BranchRange, EntryArgument, FIXED_ELEMENTS, Reach } from "./machine.ts";
import type {
	Double,
	DoubleRelation,
	ElementIndex,
	General,
	IntegerKind,
	Label,
	Logical,
	Relation,
	RowShape,
	Shift,
} from "./machine.ts";
import { goesOverNumber } from "./overwritten.ts";
import { encodePositions } from "./positions.ts";
import {
	allocate,
	assignSlots,
	DOUBLE_BASE,
	IN_SLOT,
	lostInCalls,
	CallClass,
	NO_LOCATION,
} from "./regalloc.ts";
import type { AllocationMode, RegisterFile } from "./regalloc.ts";
import { RUNTIME, runtime } from "./runtime-operations.ts";
import type { Allocator } from "./scratch.ts";
import { emitDispatch, SHARED_BODIES } from "./shared-code.ts";
import { takePrototype } from "./shared-rows.ts";
import {
	assignPrefix,
	COPY_NAMES,
	definesConstantName,
	isLiteralAssign,
	isObjectCopy,
	isOnInstance,
	inheritedBy,
	keepsSlots,
	layoutSites,
	lengthRead,
	keptTextOf,
	namesKeptBy,
	NO_SHAPE,
	slotsOfSeveral,
	takesText,
} from "./sites.ts";
import { leavesKept, placeWithState, usesOfState } from "./state-home.ts";
import { allowsFirstGeneratorRun } from "./suspend.ts";
import { fixedSymbolKey, likelySymbolKey } from "./symbol-access.ts";
import type { MachineFunction, Target } from "./target.ts";
import {
	certainInt32,
	Hazard,
	guessUsesBits,
	Integer,
	isCounterStep,
	isInt32Operator,
	kindsAt,
	leastCounts,
	markNarrowed,
	truncatingDivisionShift,
	mayGiveBigInt,
	speculatesResult,
} from "./types.ts";
import type { CountFact } from "./types.ts";
import {
	NO_INT32,
	NULLISH,
	PRIMITIVE,
	Type,
	TYPEOF_ANSWERS,
	UNTRACED,
} from "./value-types.ts";
import {
	bufferIntegerRead,
	dataViewAccess,
	elementBytes,
	accessedObject,
	expectedElement,
	expectedRange,
	mayReadPastEnd,
	expectedStore,
	expectedView,
	expectsByPlace,
	endsItself,
	looksElsewhere,
	outlivesLook,
	likelyView,
	callsForUnit,
	callsUnitBuiltin,
	canLoadCharCodeAt,
	dataViewMethod,
	passedTo,
	readsAccessor,
	keptElement,
	readsViewLength,
	returnedView,
} from "./views.ts";
import type { BufferIntegerRead, DataViewAccess } from "./views.ts";

/**
 * Lowers one family to the code of any machine, for the runtime's `MalCompiledFunction`
 * ABI, whose arguments are those of `EntryArgument`. A throw is reported through the
 * runtime's pending exception, tested after every helper that can throw. The entry body is
 * `mal_app_main(vm)` and reads only the VM.
 *
 * A pending exception leaves through the block's `Check` edge into its handler, or else out of
 * the function. A call that enters another function has no test: the callee returns to the
 * handler that `returns` lists for it, by `HELPERS.leaveThrown`, and so does this one.
 *
 * Every entry compares the stack pointer with the VM's entry limit once the frame is
 * allocated: below it, the runtime throws a stack overflow or services a collection or
 * termination that waits for the next entry. Inner loops and returns after an allocation
 * share the entry limit. Outermost loops compare the frame record with a separate limit
 * so they can also run a collection that waited for the end of a turn. The runtime polls before it calls
 * a function that isn't compiled, and after the calls it makes for an
 * operation, such as a getter's, so between two safepoints runs at most one path
 * through one body, however deep the recursion it unwinds. Only a loop with a
 * `CountsBelow` can do up to `POLLED_TURNS` turns in between, none of which calls code or
 * makes garbage.
 *
 * Values inferred to be Numbers live unboxed in double registers; every other value
 * keeps the runtime's NaN-boxed word. Registers come from linear scan, with each
 * value's frame slot as its home when none is free. Arithmetic, comparisons and
 * `Math` builtins run inline on Numbers and leave every other operand to the
 * runtime's generic helper on an out-of-line path.
 *
 * A `MathCall` is typed Number, and a guarded call what its callee is known to return.
 * When `Math` was modified and the call it then makes returns something else, or the
 * guard fails, the code exits to a generic version of the same family,
 * emitted after it in the same function: every value is boxed there, so the exit boxes
 * the live values, moves them to their places and continues at the next operation.
 */

interface CodegenInputs {
	readonly inheritedReads?: ReadonlyArray<string> | undefined;
	readonly receiverMethods?: ReadonlyArray<string> | undefined;
	readonly direct?: DirectEntry;
	/** The family's own definition row, whose function index finds its state. */
	readonly row: string;
	/** The family's position table, whose rows its calls name for a stack trace. */
	readonly positions: PositionTable;
	/** The symbol each `callees` entry links to. */
	readonly callee: (index: number) => string;
	readonly version: (symbol: string) => string;
	/** The symbol of the ordinary entry of each. */
	readonly entry: (index: number) => string;
	/** The definition row symbol of each `closures` entry. */
	readonly definition: (index: number) => string;
	/** The definition row symbol of each `callees` entry, which names its function object. */
	readonly calleeRow: (index: number) => string;
	/** How many runtime calls may get a guarded hit in front of them. */
	readonly guards: () => number;
	/** How many `OptionalRevisits` the plan of the family left. */
	readonly revisits: number;
	readonly frameTextCount?: number;
}

export interface CodegenOptions {
	/** `linear-scan` unless set. */
	readonly allocation?: AllocationMode;
	readonly preciseRoots?: true;
	readonly realms?: true;
	/** Each call of an unknown function goes through the shared code, where a test can count it. */
	readonly sharesDispatch?: true;
}

export class CodegenLimit extends Error {
	readonly position: number;

	constructor(message: string, position: number) {
		super(message);
		this.position = position;
	}
}

/** Where the frame ends that every machine can address; a larger one is rejected. */
const MAX_FRAME = 4095 * 4096;
/**
 * The runtime keeps 512 KiB of stack below its limit for one frame and the helpers
 * it calls before the next entry check. A larger frame checks that it fits before
 * its probes walk down toward the guard page.
 */
const UNCHECKED_FRAME = 64 * 1024;
/** The longest array pattern whose elements an Array hands over without a call. */
const MAX_INLINE_PATTERN = 8;
/** The longest String literal whose length fits a compare instruction. */
const MAX_COMPARED_LENGTH = 4095;
/** From how many sites on a function's code out of line shares a body. */
const SHARED_SITES = 4;
/** What a program mostly calls a method on, for those that keep a storage record. */
const USUAL_RECEIVERS: ReadonlyMap<string, "function" | "regexp"> = new Map([
	["apply", "function"],
	["bind", "function"],
	["call", "function"],
	["exec", "regexp"],
	["test", "regexp"],
]);
const LOAD_PRIVATE = runtime("loadPrivate");
const REQUIRE_PRIVATE = runtime("requirePrivate");
const STORE_PRIVATE = runtime("storePrivate");
const CHAR_CODE_AT = STRING_BUILTINS.get("charCodeAt")!;
const CHAR_AT = STRING_BUILTINS.get("charAt")!;
const CODE_POINT_AT = STRING_BUILTINS.get("codePointAt")!;
/** The first of the 1024 code units that start a surrogate pair. */
const HIGH_SURROGATE = 0xd800;
/** Set in the `ViewBase` of a string whose units take two bytes each: no address has it. */
const WIDE_UNITS_BIT = 63;
/** Where the flags of an Array are in the word that starts with its count of elements. */
const ARRAY_FLAGS_SHIFT = 8 * (ARRAY_FLAGS_OFFSET - ARRAY_DENSE_COUNT_OFFSET);
const ARRAY_LENGTH_WRITABLE_BIT = 31 - Math.clz32(ARRAY_LENGTH_WRITABLE_FLAG);
const HAS_OWN_PROPERTY = builtinIndex("Object.prototype.hasOwnProperty")!;
/** By name, the methods that add or remove the last element of an Array. */
const ARRAY_MUTATORS: ReadonlyMap<string, Intrinsic> = new Map([
	["push", "arrayPush"],
	["pop", "arrayPop"],
]);
/** The accesses of a private name that compare the object's shape in line when they get a guard. */
const PRIVATE_ACCESSES = new Uint8Array(RUNTIME.length);
for (const code of [runtime("hasPrivate"), LOAD_PRIVATE, REQUIRE_PRIVATE, STORE_PRIVATE])
	PRIVATE_ACCESSES[code] = 1;
const GET_ITERATOR = runtime("getIterator");
const ITERATOR_GENERATOR_CALL = runtime("iteratorGeneratorCall");
/** The runtime operations that call their first operand. */
const APPLY_LIST = runtime("applyList");
const BUILTIN_RESULT_CALL = runtime("builtinResultCall");
const CALLS_FIRST: ReadonlySet<number> = new Set([
	APPLY_LIST,
	runtime("callIterable"),
	runtime("callSpread"),
	BUILTIN_RESULT_CALL,
	runtime("regexpExecCall"),
	runtime("regexpTestCall"),
]);
const ITERATOR_STEP = runtime("iteratorStep");
const NEW_CONTEXT = runtime("newContext");
const NEW_RECEIVER = runtime("newReceiver");

/** What one construction takes off the word at `FUNCTION_SETTLED_OFFSET` until the function settled. */
const SETTLING_STEP = 2 ** (8 * (FUNCTION_WINDOW_OFFSET - FUNCTION_SETTLED_OFFSET));
const SUPER_SPREAD = runtime("superConstructSpread");
const GET_PROTOTYPE = runtime("getPrototype");
/** Per operation that constructs: the operand that is new.target, and how many come before the arguments. */
const CONSTRUCTIONS: ReadonlyMap<number, readonly [target: number, prefix: number]> =
	new Map([
		[runtime("construct"), [0, 2]],
		[runtime("superConstruct"), [1, 3]],
	]);
/** The same for those that pass on the arguments that the function around them got. */
const FORWARDING_CONSTRUCTIONS: ReadonlyMap<
	number,
	readonly [target: number, prefix: number]
> = new Map([
	[runtime("constructIterable"), [0, 2]],
	[runtime("superConstructIterable"), [1, 3]],
	[SUPER_SPREAD, [1, 3]],
]);
const KEEP_SLOTS = runtime("keepSlots");
/** Where accesses find every slot vacant, for an object that lacks the layout they look for. */
const VACANT_OBJECT = "_mal_poc_vacant_object";
const INSTANCE_OF = runtime("instanceOf");
const REQUIRE_DESTRUCTURABLE = runtime("requireDestructurable");
const TEMPLATE_LENGTH = runtime("templateLength");
const HAS_PROPERTY = runtime("hasProperty");
const ENUMERATED_READ = runtime("enumeratedRead");
const COPY_CONTEXT = runtime("copyContext");
/** The operations on an iterator record that take its address in the frame as well. */
const ITERATOR_STEPS: ReadonlySet<number> = new Set(
	(
		[
			"iteratorStep",
			"iteratorSkip",
			"iteratorRest",
			"iteratorClose",
			"iteratorCloseQuietly",
		] as const
	).map((name) => runtime(name)),
);
/**
 * Where a private entry takes the vector that it leaves its further fields in. It takes no count,
 * and the address of a vector is no value either.
 */
const ENTRY_VECTOR = EntryArgument.count;

const BOXED = 0;
const DOUBLE = 1;
/** An int32 in the low half of a general register or slot; the high half is unspecified. */
const INT32 = 2;
/** An integer that a double holds exactly and that isn't -0, as an int64. */
const WIDE = 3;

const SHIFTS: Readonly<Record<number, Shift | undefined>> = {
	[Op.ShiftLeft]: "left",
	[Op.ShiftRight]: "right",
	[Op.ShiftRightUnsigned]: "rightUnsigned",
};

const LOGICAL: Readonly<Record<number, Logical | undefined>> = {
	[Op.BitAnd]: "and",
	[Op.BitOr]: "or",
	[Op.BitXor]: "xor",
};

const INT32_MAX = 2 ** 31 - 1;

/** How to load the elements of each integer `TypedArrayKind`. */
const INTEGER_KINDS: ReadonlyArray<IntegerKind | undefined> = (() => {
	const kinds: Array<IntegerKind | undefined> = [];
	kinds[TypedArrayKind.int8] = "i8";
	kinds[TypedArrayKind.uint8] = "u8";
	kinds[TypedArrayKind.clamped] = "u8";
	kinds[TypedArrayKind.int16] = "i16";
	kinds[TypedArrayKind.uint16] = "u16";
	kinds[TypedArrayKind.int32] = "i32";
	kinds[TypedArrayKind.uint32] = "i32";
	return kinds;
})();

const BINARY_CODES: Readonly<Record<number, number>> = {
	[Op.Add]: BinaryCode.add,
	[Op.Sub]: BinaryCode.sub,
	[Op.Mul]: BinaryCode.mul,
	[Op.Div]: BinaryCode.div,
	[Op.Mod]: BinaryCode.mod,
	[Op.Pow]: BinaryCode.pow,
	[Op.BitAnd]: BinaryCode.bitAnd,
	[Op.BitOr]: BinaryCode.bitOr,
	[Op.BitXor]: BinaryCode.bitXor,
	[Op.ShiftLeft]: BinaryCode.shiftLeft,
	[Op.ShiftRight]: BinaryCode.shiftRight,
	[Op.ShiftRightUnsigned]: BinaryCode.shiftRightUnsigned,
	[Op.Lt]: BinaryCode.lt,
	[Op.Le]: BinaryCode.le,
	[Op.Gt]: BinaryCode.gt,
	[Op.Ge]: BinaryCode.ge,
	[Op.Eq]: BinaryCode.eq,
	[Op.Ne]: BinaryCode.ne,
	[Op.StrictEq]: BinaryCode.strictEq,
	[Op.StrictNe]: BinaryCode.strictNe,
	[Op.CountsBelow]: BinaryCode.lt,
};

/** The answers of `typeof` that go with one value class. */
const CLASS_OF_ANSWER: Readonly<Record<string, number>> = {
	string: STRING_CLASS,
	symbol: SYMBOL_CLASS,
	bigint: BIGINT_CLASS,
};

/** Comparisons of int32 values, signed, and of doubles. */
const RELATIONS: Readonly<Record<number, DoubleRelation>> = {
	[Op.Lt]: "lt",
	[Op.Le]: "le",
	[Op.Gt]: "gt",
	[Op.Ge]: "ge",
	[Op.Eq]: "eq",
	[Op.Ne]: "ne",
	[Op.StrictEq]: "eq",
	[Op.StrictNe]: "ne",
	[Op.CountsBelow]: "lt",
};

/** The relation of integers that holds exactly when the key's does not. */
const INVERSE: Readonly<Record<Relation, Relation>> = {
	eq: "ne",
	ne: "eq",
	lt: "ge",
	le: "gt",
	gt: "le",
	ge: "lt",
	lo: "hs",
	ls: "hi",
	hi: "ls",
	hs: "lo",
};

const SWAPPED: Readonly<Record<Relation, Relation>> = {
	eq: "eq",
	ne: "ne",
	lt: "gt",
	le: "ge",
	gt: "lt",
	ge: "le",
	lo: "hi",
	ls: "hs",
	hi: "lo",
	hs: "ls",
};

/** The comparison `test` of a length with the integer `other`. */
interface LengthTest {
	readonly test: number;
	readonly other: number;
}

interface BranchTargets {
	readonly truthy: number;
	readonly falsy: number;
	/** The label of the block emitted right after the branch, if any. */
	readonly next: number | undefined;
}

/** Where a site keeps something: `at` bytes from the register `row`. */
interface SiteRow {
	readonly row: number;
	readonly at: number;
}

/** An object that a named access opened, while the registers with its parts keep them. */
interface Opened {
	readonly object: number;
	/** Where the code is as long as nothing followed. */
	at: number;
	/** Whether another access relies on it, so that every way there has to open the object. */
	used: boolean;
	/** What the block before had open, and that block. */
	readonly before?: Opened | undefined;
	readonly from?: number;
}

/** How one version of the body represents and places each value. */
interface Plan {
	/**
	 * Results are taken to be what `speculatesResult` expects; the code exits when one
	 * is not.
	 */
	readonly guesses: boolean;
	readonly types: Uint8Array;
	/**
	 * How `Integer` has each value: speculated to stay int32, where the code exits when one
	 * does not, or wide.
	 */
	readonly integers: Uint8Array;
	/** The `Hazard` exits each int32 operation needs. */
	readonly hazards: Uint8Array;
	/** Int32 values that are never negative. */
	readonly nonNegative: Uint8Array;
	/** `Int32Facts.wrapped`, or all zero. */
	readonly wrapped: Uint8Array;
	/** When only the low bits of a division are read, the shift of its exact dividend. */
	readonly quotientShifts?: Uint8Array;
	/** By a logical operation, the shift that it does as well. */
	readonly folds?: ReadonlyMap<number, Fold>;
	/** What `orderChains` gives. */
	readonly chains?: ReadonlyMap<number, ReadonlyArray<number>>;
	readonly loop?: { readonly homes: LoopHomes; readonly cold: Plan };
	/** `INT32` or `WIDE` for an integer, `DOUBLE` for another unboxed Number, else `BOXED`. */
	readonly rep: Uint8Array;
	/** Per value: a general register, `DOUBLE_BASE` + a double register, or a sentinel. */
	readonly location: Int16Array;
	/** Volatile register classes still live when an operation calls out. */
	readonly volatileAcross: Uint8Array;
	/**
	 * Per block: 1 when a value is live into it that the first version speculates on or knows
	 * more about, so that a version which found otherwise needs code of its own there.
	 */
	readonly apart?: Uint8Array;
}

/**
 * Whether a bitwise operator converts every operand inline: constants, speculated
 * int32 values and Numbers convert without running code, anything else through
 * the runtime's helper.
 */
function int32OperandsInline(
	ir: FamilyIr,
	operands: ReadonlyArray<number>,
	kindsOf: (value: number) => number,
	integers: Uint8Array,
): boolean {
	return operands.every(
		(value) =>
			isConstant(ir.op[value]!) ||
			integers[value] !== Integer.none ||
			kindsOf(value) === Type.number,
	);
}

/** What the versions of one body share, since none of it depends on representations. */
/** A branch that only decides which value a phi gets. */
interface Choice {
	readonly phi: number;
	readonly yes: number;
	readonly no: number;
	/** The blocks behind it, which take no code, and the one with the phi. */
	readonly truthy: number;
	readonly falsy: number;
	readonly target: number;
}

interface Body {
	readonly numericUse: Uint8Array;
	/** A comparison emitted as part of the branch that follows it. */
	readonly fused: Uint8Array;
	/** `RegClass.general` for each value that needs a location, else `RegClass.none`. */
	readonly located: Uint8Array;
	/** Per block: not 0 when code that guesses never gets there. Undefined without such blocks. */
	readonly unguessed: Int32Array | undefined;
	/** The private reads, in runs that are each in the order of the source, as blocks mostly are. */
	readonly privateAccesses: ReadonlyArray<ReadonlyArray<number>>;
	/**
	 * The operations whose iterator record is in the frame. No operation that steps or
	 * closes a record keeps it, so only one that is live across a suspension, which a
	 * resumption reads back, or handed to another operation needs a cell.
	 */
	readonly iterators: ReadonlySet<number>;
	/** By iterator step, the operation of the array pattern that alone reads its value. */
	readonly entries: ReadonlyMap<number, number>;
	/** The strings that only name a cell in the error that assigning it may throw. */
	readonly cellNames: ReadonlySet<number>;
	/** The strings that only the error of a destructuring names, which the path to it makes. */
	readonly messageNames: ReadonlySet<number>;
	/** By the operation that joins the halves of a rotated value, which leaves those without code. */
	readonly rotations: ReadonlyMap<number, Rotation>;
	/** Those halves. */
	readonly halves: ReadonlySet<number>;
	readonly analysis: FamilyAnalysis;
}

/** The lowest 32 bits of the pair of `high` and `low`, which is one value in most, shifted. */
interface Rotation {
	readonly high: number;
	readonly low: number;
	/** By how many bits to the right, 1 to 31. */
	readonly by: number;
}

/**
 * What `index` rotates when it joins `x << n` and `y >>> 32 - n`, which only it reads. No
 * operation is in between, so `x` and `y` are still where those shifts would read them.
 */
function rotationOf(analysis: FamilyAnalysis, index: number): Rotation | undefined {
	const { ir } = analysis;
	const [a, b] = [ir.a[index]!, ir.b[index]!];
	const left = ir.op[a] === Op.ShiftLeft ? a : b;
	const right = left === a ? b : a;
	if (ir.op[left] !== Op.ShiftLeft || ir.op[right] !== Op.ShiftRightUnsigned)
		return undefined;
	const [high, low] = [ir.a[left]!, ir.a[right]!];
	const [up, by] = [ir.b[left]!, ir.b[right]!];
	if (ir.op[up] !== Op.Number || ir.op[by] !== Op.Number) return undefined;
	const count = ir.constants[ir.a[by]!]! & 31;
	if (count === 0 || (((ir.constants[ir.a[up]!]! | 0) + count) & 31) !== 0)
		return undefined;
	const { userStart } = analysis.uses;
	if ([left, right].some((shift) => userStart[shift + 1]! - userStart[shift]! !== 1))
		return undefined;
	for (let between = index - 1; between > Math.min(left, right); between--)
		if (between !== left && between !== right && !isConstant(ir.op[between]!))
			return undefined;
	return { high, low, by: count };
}

/** Whether an operation is a call of a built-in that a branch can take the answer of. */
function isBuiltinTest(ir: FamilyIr, index: number): boolean {
	if (ir.op[index] !== Op.BuiltinCall) return false;
	const { owner } = BUILTINS[ir.a[index]!]!;
	return owner === "Array" || owner === "Number";
}

/** The Number that is exactly 1 / `value`, which a power of 2 has, unless that is subnormal. */
function exactInverse(value = 0): number | undefined {
	const exponent = Math.round(Math.log2(Math.abs(value)));
	return Math.abs(exponent) <= 1022 && Math.abs(value) === 2 ** exponent
		? 1 / value
		: undefined;
}

/** What the pack has for a method of the built-in collections. */
interface CollectionMethod {
	/** How many arguments the method takes. */
	readonly passed: number;
	/** Calls the method of a receiver from which nothing has read it yet. */
	readonly call: "callGet" | "callHas" | "callSet" | "callAdd" | "callDelete";
	/** Reads it, where other code comes before the call. */
	readonly read: "mapMethod" | "setMethod" | "collectionMethod";
	/** Calls what that found. */
	readonly callFound:
		| "callFoundGet"
		| "callFoundHas"
		| "callFoundSet"
		| "callFoundAdd"
		| "callFoundDelete";
}

const COLLECTION_METHODS: ReadonlyMap<string, CollectionMethod> = new Map([
	["get", { passed: 1, call: "callGet", read: "mapMethod", callFound: "callFoundGet" }],
	[
		"has",
		{ passed: 1, call: "callHas", read: "collectionMethod", callFound: "callFoundHas" },
	],
	["set", { passed: 2, call: "callSet", read: "mapMethod", callFound: "callFoundSet" }],
	["add", { passed: 1, call: "callAdd", read: "setMethod", callFound: "callFoundAdd" }],
	[
		"delete",
		{
			passed: 1,
			call: "callDelete",
			read: "collectionMethod",
			callFound: "callFoundDelete",
		},
	],
]);

/** Whether an operation gives a power of 2, which for a Number is that times itself. */
function isSquare(ir: FamilyIr, index: number): boolean {
	const exponent =
		ir.op[index] === Op.Pow ? ir.b[index]! : ir.operands[ir.b[index]! + 1]!;
	return ir.op[exponent] === Op.Number && ir.constants[ir.a[exponent]!] === 2;
}

/** Whether a call of a function of `Math` calls the runtime for Numbers too. */
function callsMath(ir: FamilyIr, index: number): boolean {
	const { name, called = false } = BUILTINS[ir.a[index]!]!;
	return called && !(name === "pow" && isSquare(ir, index));
}

/**
 * The reads of a method that only calls of it on the same object use, where a string, an
 * Array or a `DataView` has it from its prototype and the program can't put another in its
 * place. By their index, the method: where `BUILTINS` or the realm has it, or its symbol.
 * The read tells the call that it found that method: it gives a string back itself, which
 * takes no constant, and `Value.empty` for the others.
 *
 * The methods of collections are in the pack, and so is the code that finds and calls them. That
 * code also reads and calls the method of any other receiver, so the site needs none for those.
 */
function knownMethods(
	ir: FamilyIr,
	uses: UseIndex,
	{ of: vectors }: ArgumentVectors,
	{ sharedCode }: Target,
) {
	const { users, userStart } = uses;
	const ofStrings = new Map<number, number>();
	const ofArrays = new Map<number, Intrinsic>();
	const ofViews = new Map<number, string>();
	const ofCollections = new Map<number, CollectionMethod>();
	const methods = { ofStrings, ofArrays, ofViews, ofCollections };
	if (
		!ir.fixedBuiltins ||
		!ir.names.some(
			(name) =>
				STRING_BUILTINS.has(name) ||
				ARRAY_MUTATORS.has(name) ||
				COLLECTION_METHODS.has(name) ||
				dataViewMethod(name) !== undefined,
		)
	)
		return methods;
	for (let read = 0; read < ir.length; read++) {
		if (readsAccessor(ir, uses, read))
			ofViews.set(read, dataViewMethod(ir.names[ir.b[read]!]!)!);
		if (ir.op[read] !== Op.GetNamed) continue;
		const name = ir.names[ir.b[read]!]!;
		const used = users.subarray(userStart[read], userStart[read + 1]);
		const ofArray = ARRAY_MUTATORS.get(name);
		if (
			ofArray !== undefined &&
			used.length > 0 &&
			used.every((use) => callsMethod(ir, use, read))
		)
			ofArrays.set(read, ofArray);
		const ofCollection = COLLECTION_METHODS.get(name);
		const receiver = receiverOf(ir, ir.a[read]!);
		if (
			ofCollection !== undefined &&
			sharedCode &&
			used.length > 0 &&
			used.every(
				(use) =>
					callsMethod(ir, use, read) && passedTo(ir, use) === ofCollection.passed + 1,
			) &&
			// These have reads of their own.
			ir.c[read]! >= 0 &&
			ir.op[ir.a[read]!] !== Op.Layout &&
			ir.op[receiver] !== Op.Global &&
			!vectors.has(receiver)
		)
			ofCollections.set(read, ofCollection);
		const builtin = STRING_BUILTINS.get(name);
		if (builtin === undefined) continue;
		if (
			used.length > 0 &&
			used.every((use) => callsMethod(ir, use, read) || callsForUnit(ir, use, read))
		)
			ofStrings.set(read, builtin);
	}
	return methods;
}

/**
 * Whether an operation is a test that only the guard before a fast loop does. What it finds is
 * of no use without guesses, so code without them takes the loop as it was.
 */
function asksForGuard(ir: FamilyIr, test: number): boolean {
	const op = ir.op[test];
	return (
		op === Op.IsView ||
		op === Op.IsCursor ||
		op === Op.FieldSlot ||
		op === Op.SiteMethod ||
		op === Op.Fields
	);
}

/** Whether a `UnitElement` is only compared, which takes its `CodeUnit` where that is a unit. */
function onlyComparesUnit(
	ir: FamilyIr,
	index: number,
	{ userStart, users }: UseIndex,
): boolean {
	return users
		.subarray(userStart[index], userStart[index + 1])
		.every(
			(use) =>
				ir.op[use] === Op.UnitEq ||
				ir.op[use] === Op.UnitNe ||
				ir.op[use] === Op.OnlyUnit,
		);
}

/**
 * Whether the length of a template so far is only checked against the limit, as are those that
 * count on from it. It may leave out the few units of a Number then, since joining the parts
 * counts them all.
 */
function onlyChecksLength(ir: FamilyIr, index: number, uses: UseIndex): boolean {
	const { userStart, users } = uses;
	return users
		.subarray(userStart[index], userStart[index + 1])
		.every(
			(use) =>
				ir.op[use] === Op.Runtime &&
				ir.a[use] === TEMPLATE_LENGTH &&
				ir.operands[ir.b[use]!] === index &&
				onlyChecksLength(ir, use, uses),
		);
}

/** Whether a string only names something, such as the module cells that get assigned. */
function isOnlyText(
	ir: FamilyIr,
	index: number,
	{ userStart, users }: UseIndex,
): boolean {
	let use = userStart[index]!;
	const end = userStart[index + 1]!;
	if (ir.op[index] !== Op.String || use === end) return false;
	while (use < end) {
		if (!takesText(ir, users[use++]!, index)) return false;
	}
	return true;
}

/** Whether a string is only in the message of the error that a destructuring may throw. */
function isOnlyInMessage(
	ir: FamilyIr,
	index: number,
	{ userStart, users }: UseIndex,
): boolean {
	const end = userStart[index + 1]!;
	if (ir.op[index] !== Op.String || userStart[index] === end) return false;
	for (let use = userStart[index]!; use < end; use++) {
		const user = users[use]!;
		if (ir.op[user] !== Op.Runtime || ir.a[user] !== REQUIRE_DESTRUCTURABLE) return false;
		if (ir.operands[ir.b[user]!] === index) return false;
	}
	return true;
}

/** Whether an operation only reads or moves the record of an iteration, which then needs no object. */
function stepsIterator(ir: FamilyIr, index: number): boolean {
	return (
		ir.op[index] === Op.IsCursor ||
		(ir.op[index] === Op.Runtime &&
			(ITERATOR_STEPS.has(ir.a[index]!) || ir.a[index] === ENUMERATED_READ))
	);
}

const NUMERIC_USER = new Uint8Array(LAST_OP + 1);
NUMERIC_USER.fill(1, Op.Add, Op.StrictNe + 1);
for (const op of [
	Op.CountsBelow,
	Op.Neg,
	Op.BitNot,
	Op.ToNumber,
	Op.Not,
	Op.Branch,
	Op.MathCall,
	Op.BuiltinCall,
	Op.Jump,
])
	NUMERIC_USER[op] = 1;

/** What gives a value as it is kept in an object, a variable or the frame of a caller. */
const GIVES_BOXED: ReadonlySet<number> = new Set<number>([
	Op.ToNumber,
	Op.GetNamed,
	Op.GetElement,
	Op.CaptureRead,
	Op.ClosureRead,
	Op.ModuleRead,
	Op.FieldRead,
	Op.ProvenRead,
	Op.Runtime,
]);

/**
 * Whether an operation counts up or down from a value that comes boxed. That is an int32 in
 * nearly every program, for which the sum takes less code than a double does, unless what
 * reads the sum wants it as one.
 */
function stepsBoxed(ir: FamilyIr, index: number): boolean {
	return isCounterStep(ir, index) && GIVES_BOXED.has(ir.op[ir.a[index]!]!);
}

function analyzeBody(ir: FamilyIr, analysis: FamilyAnalysis): Body {
	const { uses, speculativeTypes: types } = analysis;
	const { userStart, users } = uses;
	const alloc = analysis.scratch;
	const numericUse = alloc.uint8(ir.length);
	const fused = alloc.uint8(ir.length);
	const located = alloc.uint8(ir.length);
	const privateAccesses: Array<Array<number>> = [];
	const iterators = new Set<number>();
	const patterns: Array<number> = [];
	const steps: Array<number> = [];
	const cellNames = new Set<number>();
	const messageNames = new Set<number>();
	const rotations = new Map<number, Rotation>();
	const halves = new Set<number>();
	const markNumeric = (value: number) => {
		numericUse[value] = 1;
	};
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const reads = userStart[index + 1]! - userStart[index]!;
		if (stepsBoxed(ir, index)) steps.push(index);
		else if (op === Op.StrictEq || op === Op.StrictNe) {
			// Next to a value of any kind, a Number is compared as it was kept.
			const [left, right] = [ir.a[index]!, ir.b[index]!];
			if (types[right] === Type.number) markNumeric(left);
			if (types[left] === Type.number) markNumeric(right);
		} else if (NUMERIC_USER[op] !== 0) forEachValueOperand(ir, index, markNumeric);
		if (
			(isComparison(op) ||
				(op === Op.Runtime &&
					(ir.a[index] === INSTANCE_OF || ir.a[index] === HAS_PROPERTY)) ||
				isBuiltinTest(ir, index) ||
				op === Op.UnitEq ||
				op === Op.UnitNe ||
				op === Op.IsCallee ||
				op === Op.IsBuiltin ||
				op === Op.IsEmpty ||
				op === Op.IsNullish ||
				op === Op.Resuming ||
				op === Op.TypeofIs ||
				op === Op.TryCopyBytes ||
				op === Op.IsView ||
				op === Op.IsCursor ||
				op === Op.CountsBelow) &&
			reads === 1 &&
			ir.op[index + 1] === Op.Branch &&
			ir.a[index + 1] === index
		)
			fused[index] = 1;
		if (
			op === Op.SiteGetter &&
			reads === 1 &&
			ir.op[index + 1] === Op.IsCallee &&
			ir.b[index + 1] === index
		)
			fused[index] = 1;
		if (
			op === Op.Not &&
			reads === 1 &&
			ir.op[index + 1] === Op.Not &&
			ir.a[index + 1] === index &&
			fused[ir.a[index]!] === 0
		)
			fused[index] = 1;
		located[index] =
			!definesValue(op) ||
			reads === 0 ||
			isConstant(op) ||
			fused[index] === 1 ||
			op === Op.Destructure
				? RegClass.none
				: RegClass.general;
		if (isOnlyText(ir, index, uses)) {
			cellNames.add(index);
			located[index] = RegClass.none;
		}
		if (isOnlyInMessage(ir, index, uses)) {
			messageNames.add(index);
			located[index] = RegClass.none;
		}
		if (op === Op.Runtime && ir.a[index] === ITERATOR_GENERATOR_CALL) {
			iterators.add(index);
			located[index] = RegClass.none;
		}
		if (op === Op.Runtime && ir.a[index] === GET_ITERATOR) {
			let use = userStart[index]!;
			while (use < userStart[index + 1]! && stepsIterator(ir, users[use]!)) use++;
			if (use === userStart[index + 1]!) {
				iterators.add(index);
				patterns.push(index);
				located[index] = RegClass.none;
			}
		}
		if (op === Op.BitOr || op === Op.BitXor) {
			const rotation = rotationOf(analysis, index);
			if (rotation !== undefined) {
				rotations.set(index, rotation);
				for (const half of [ir.a[index]!, ir.b[index]!]) {
					halves.add(half);
					located[half] = RegClass.none;
				}
			}
		}
		if (op === Op.This && !takesReceiver(ir, index)) {
			let use = userStart[index]!;
			while (use < userStart[index + 1]! && isReceivedLayout(ir, users[use]!)) use++;
			// Only what finds nothing that the caller said reads it, from the frame.
			if (use === userStart[index + 1]!) located[index] = RegClass.none;
		}
		if (op === Op.Destructure) patterns.push(index);
		if (op === Op.Runtime && PRIVATE_ACCESSES[ir.a[index]!] === 1) {
			const run = privateAccesses.at(-1);
			if (run !== undefined && ir.position[run.at(-1)!]! <= ir.position[index]!)
				run.push(index);
			else privateAccesses.push([index]);
		}
		const store = expectedStore(ir, index);
		if (store !== undefined) numericUse[store.value] = 1;
		// A typed array takes a Number as it is, and an Array has it boxed just as well later.
		if (op === Op.SetElement || op === Op.SetElementSloppy) {
			const stored = ir.c[index]!;
			if (userStart[stored + 1]! - userStart[stored]! === 1) numericUse[stored] = 1;
		}
	}
	// What reads a step comes after it, unless that is a phi, which a jump passes it to.
	for (const step of steps.reverse())
		if (numericUse[step] === 1) markNumeric(ir.a[step]!);
	const entries = new Map<number, number>();
	for (const pattern of patterns) {
		const step = iterators.has(pattern) ? ir.operands[ir.b[pattern]!]! : ir.a[pattern]!;
		if (takesEntryApart(ir, step, pattern, analysis)) entries.set(step, pattern);
	}
	// An entry takes and gives its Numbers unboxed.
	const unboxes =
		ir.signature !== undefined ||
		ir.callees.some((callee) => callee.kind === "symbol" && callee.entry !== undefined);
	for (let index = 0; unboxes && index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.Return && ir.signature?.returns === Type.number)
			numericUse[ir.a[index]!] = 1;
		if (op === Op.Return)
			ir.signature?.further?.forEach((kinds, at) => {
				if (kinds === Type.number) numericUse[ir.operands[ir.b[index]! + at]!] = 1;
			});
		if (op !== Op.Call && !isGuardedCall(op)) continue;
		const first = ir.b[index]! + (op === Op.Call ? 0 : guardedPrefix(op));
		calledSignature(ir, index)?.parameters.forEach((kinds, at) => {
			if (kinds === Type.number) numericUse[ir.operands[first + at]!] = 1;
		});
	}
	return {
		numericUse,
		fused,
		located,
		unguessed: blocksWithoutGuesses(ir, analysis),
		privateAccesses,
		iterators,
		entries,
		cellNames,
		messageNames,
		rotations,
		halves,
		analysis,
	};
}

/**
 * Whether the array pattern at `pattern` is all that reads the value of `step`, before
 * anything else runs. Nobody then sees an Array that the step would make for it.
 */
function takesEntryApart(
	ir: FamilyIr,
	step: number,
	pattern: number,
	{
		uses: { userStart, users },
		predecessors: { predecessorStart },
		blockOf,
	}: FamilyAnalysis,
): boolean {
	const start = userStart[step]!;
	if (
		ir.op[step] !== Op.Runtime ||
		ir.a[step] !== ITERATOR_STEP ||
		userStart[step + 1]! - start !== 2
	)
		return false;
	const test = users[start]!;
	const branch = users[userStart[test]!]!;
	if (ir.op[test] !== Op.IsEmpty || ir.op[branch] !== Op.Branch) return false;
	if (ir.a[branch] !== test) return false;
	const target = blockOf[pattern]!;
	for (let block = ir.c[branch]!; ;) {
		if (predecessorStart[block + 1]! - predecessorStart[block]! !== 1) return false;
		const end = block === target ? pattern : ir.blockStart[block + 1]! - 1;
		for (let index = ir.blockStart[block]!; index < end; index++)
			if (mayReenter(ir, index) || mayCollect(ir, index)) return false;
		if (block === target) return true;
		// A pattern in a loop with a protected body begins a block of its own.
		if (ir.op[end] !== Op.Jump || ir.a[end]! <= block) return false;
		block = ir.a[end]!;
	}
}

/** Whether some arguments of an entry come in a vector of its caller. */
function usesVector({ parameters }: Signature): boolean {
	return parameters.length > SIGNATURE_REGISTERS;
}

/** Where and how a body resumes: always a boxed int32, which only comparisons read. */
function isResumeCode(ir: FamilyIr, value: number): boolean {
	return ir.op[value] === Op.Resume || ir.op[value] === Op.ResumeMode;
}

/** `DOUBLE` for a Number worth keeping unboxed, else `BOXED`. */
function unboxedRep(ir: FamilyIr, body: Body, types: Uint8Array, value: number): number {
	return types[value] === Type.number &&
		!isResumeCode(ir, value) &&
		(ir.op[value] === Op.Phi || body.numericUse[value] === 1)
		? DOUBLE
		: BOXED;
}

function registerClasses(
	body: Body,
	rep: Uint8Array,
	guesses: boolean,
	alloc: Allocator,
): Uint8Array {
	const { ir } = body.analysis;
	const classes = alloc.uint8(rep.length);
	for (let value = 0; value < rep.length; value++) {
		if (body.located[value] === RegClass.none) continue;
		// Code that guesses has it where it has the method that the guard found.
		if (guesses && ir.op[value] === Op.MethodRead) continue;
		classes[value] = rep[value] === DOUBLE ? RegClass.double : RegClass.general;
	}
	return classes;
}

/** Whether an operation on integers only computes: it needs no exit, call or other register. */
function onlyComputes(
	ir: FamilyIr,
	index: number,
	integers: Uint8Array,
	hazards: Uint8Array,
): boolean {
	if (integers[index] === Integer.none || hazards[index] !== 0) return false;
	const op = ir.op[index]!;
	const isInteger = (value: number) => integers[value] !== Integer.none;
	if (op === Op.BitNot) return isInteger(ir.a[index]!);
	if (op === Op.Div) return isInteger(ir.a[index]!);
	return (
		(op === Op.Add || op === Op.Sub || op === Op.Mul || isBitwise(op)) &&
		isInteger(ir.a[index]!) &&
		isInteger(ir.b[index]!)
	);
}

/**
 * The integers that only the next operation reads, with that operation. Each stays in a
 * temporary in between, so that a chain of them takes no register from what lives longer
 * and never goes through the frame.
 */
function handedOn(
	{ analysis, rotations, halves }: Body,
	integers: Uint8Array,
	hazards: Uint8Array,
	folds?: ReadonlyMap<number, Fold>,
): ReadonlyMap<number, number> {
	const { ir } = analysis;
	const { userStart, users } = analysis.uses;
	const handed = new Map<number, number>();
	for (let block = 0; block < ir.blocks; block++) {
		let last = -1;
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			if (isConstant(ir.op[index]!) || halves.has(index)) continue;
			// A shift that its reader does itself is no code between that and what comes before.
			if (folds !== undefined && SHIFTS[ir.op[index]!] !== undefined) {
				const reader = users[userStart[index]!]!;
				if (folds.get(reader)?.shift === index) {
					handed.set(index, reader);
					continue;
				}
			}
			const rotation = rotations.get(index);
			const fold = folds?.get(index);
			const operands =
				fold !== undefined
					? [fold.other, fold.shifted]
					: rotation !== undefined
						? [rotation.high, rotation.low]
						: [ir.a[index], ir.b[index]];
			if (
				!onlyComputes(ir, index, integers, hazards) ||
				(rotation !== undefined &&
					operands.some((value) => integers[value!] === Integer.none))
			) {
				last = -1;
				continue;
			}
			// Both halves of a rotation of one value read that, and so do both sides of a fold.
			const reads =
				(rotation ?? fold) !== undefined && operands[0] === operands[1] ? 2 : 1;
			if (
				last >= 0 &&
				operands.includes(last) &&
				userStart[last + 1]! - userStart[last]! === reads
			)
				handed.set(last, index);
			last = index;
		}
	}
	return handed;
}

/** What a logical operation shifts itself on its way to the other operand. */
interface Fold {
	readonly shift: number;
	readonly shifted: number;
	readonly kind: Shift;
	/** By 1 to 31, or 0 when it only takes `bits`. */
	readonly by: number;
	readonly other: number;
	/** How many of the lowest bits it takes, when the other operand is a mask of those. */
	readonly bits: number | undefined;
	/** The bits that it puts above those. */
	readonly above?: number;
}

/**
 * The shifts by a constant that are handed on to a logical operation, by that. It reads what
 * they shift, which nothing in between can change, and leaves them without code.
 */
function foldShifts(
	ir: FamilyIr,
	{ rotations }: Body,
	handed: ReadonlyMap<number, number>,
): ReadonlyMap<number, Fold> {
	const folds = new Map<number, Fold>();
	for (const [shift, reader] of handed) {
		const kind = SHIFTS[ir.op[shift]!];
		const count = ir.b[shift]!;
		if (kind === undefined || LOGICAL[ir.op[reader]!] === undefined) continue;
		if (ir.op[count] !== Op.Number || rotations.has(reader)) continue;
		const by = ir.constants[ir.a[count]!]! & 31;
		if (by === 0) continue;
		const other = ir.a[reader] === shift ? ir.b[reader]! : ir.a[reader]!;
		let bits: number | undefined;
		if (isConstant(ir.op[other]!)) {
			if (ir.op[reader] !== Op.BitAnd || ir.op[other] !== Op.Number) continue;
			bits = Math.log2(ir.constants[ir.a[other]!]! + 1);
			// A mask that reaches past what the shift leaves would take copies of the sign.
			if (!Number.isInteger(bits) || bits < 1 || kind === "left" || by + bits > 32)
				continue;
		}
		folds.set(reader, { shift, shifted: ir.a[shift]!, kind, by, other, bits });
	}
	return folds;
}

/**
 * Adds to `folds` each `|` of a literal and a field of an integer that is handed on to it, as in
 * the index `256 | (x >> 8 & 255)` of one of several tables in a row. It takes the field itself.
 */
function foldFields(
	ir: FamilyIr,
	folds: ReadonlyMap<number, Fold>,
	handed: ReadonlyMap<number, number>,
): ReadonlyMap<number, Fold> {
	const all = new Map(folds);
	const literal = (value: number) =>
		ir.op[value] === Op.Number ? ir.constants[ir.a[value]!]! : undefined;
	for (const [field, reader] of handed) {
		if (ir.op[field] !== Op.BitAnd || ir.op[reader] !== Op.BitOr) continue;
		const other = ir.a[reader] === field ? ir.b[reader]! : ir.a[reader]!;
		const above = literal(other);
		const fold = folds.get(field);
		const [a, b] = [ir.a[field]!, ir.b[field]!];
		const shifted = fold?.shifted ?? (literal(b) === undefined ? b : a);
		const bits =
			fold === undefined ? Math.log2((literal(b) ?? literal(a) ?? 0) + 1) : fold.bits;
		if (above === undefined || bits === undefined || literal(shifted) !== undefined)
			continue;
		if (!Number.isInteger(bits) || bits < 1 || bits > 15) continue;
		if (!Number.isInteger(above) || above % 2 ** bits !== 0) continue;
		if (above <= 0 || above > 0xffff) continue;
		const { kind, by } = fold ?? { kind: "right", by: 0 };
		all.set(reader, { shift: field, shifted, kind, by, other, bits, above });
	}
	return all;
}

/** Whether a call of `push` or `pop` has the one form that needs no call. */
function mutatesArray(ir: FamilyIr, index: number): boolean {
	const { name, owner } = BUILTINS[ir.a[index]!]!;
	return owner === "Array.prototype" && ir.c[index] === (name === "push" ? 2 : 1);
}

/** Whether an operation uses the word role, in every body version and on misses. */
function reservesWord(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	return WORD_RESERVED.has(op) || (op === Op.BuiltinCall && mutatesArray(ir, index));
}

/** Which version has the poll of a loop header where a turn ends, when the header has none. */
const Rotated = { here: 1, elsewhere: 2 } as const;

/** The operations that take the object of a property first, or find the cell of it. */
const PROPERTY_ACCESSES: ReadonlySet<number> = new Set<number>([
	Op.Cell,
	Op.GetElement,
	Op.GetNamed,
	Op.Layout,
	Op.SetElement,
	Op.SetElementSloppy,
	Op.SetNamed,
	Op.SetNamedSloppy,
]);

const WORD_RESERVED: ReadonlySet<number> = new Set([
	Op.Array,
	Op.Branch,
	Op.AccessorCall,
	Op.CallMethod,
	Op.Captures,
	Op.Closure,
	Op.CodeUnit,
	Op.Destructure,
	Op.FieldRead,
	Op.FieldSlot,
	Op.FieldWrite,
	Op.Fields,
	Op.Object,
	Op.PropertyKey,
	Op.Runtime,
	Op.SetNamed,
	Op.SetNamedSloppy,
	Op.SiteShape,
	Op.ViewBase,
]);

/** The operations that call nothing, whatever their operands are. */
const CALLS_NOTHING = new Uint8Array(LAST_OP + 1);
for (const op of [
	Op.Phi,
	Op.Number,
	Op.Boolean,
	Op.Undefined,
	Op.Null,
	Op.Param,
	Op.Element,
	Op.This,
	Op.OwnCaptures,
	Op.Invocation,
	Op.CaptureRead,
	Op.ClosureRead,
	Op.Jump,
	Op.Check,
	Op.IsEmpty,
	Op.IsNullish,
	Op.TypeofIs,
	Op.Int32Of,
	Op.GuessNumber,
	Op.GuessString,
	Op.IsCallee,
	Op.IsBuiltin,
	Op.Not,
	Op.Branch,
	Op.Resuming,
	Op.Restore,
	Op.IsView,
	Op.IsCursor,
	Op.ViewBase,
	Op.ViewLength,
	Op.SiteShape,
	Op.FieldSlot,
	Op.Fields,
	Op.SiteMethod,
	Op.SiteGetter,
	Op.SiteTurn,
	Op.SiteKept,
	Op.MethodHeld,
	Op.HeldMethod,
	Op.MethodHome,
	Op.ModuleInitialize,
	Op.NextPoll,
	Op.Cell,
	Op.Layout,
	Op.ProvenRead,
])
	CALLS_NOTHING[op] = 1;

function callClasses(
	{ analysis, rotations }: Body,
	types: Uint8Array,
	int32: Uint8Array,
	guesses: boolean,
	skipped: Int32Array | undefined,
	alloc: Allocator,
): Uint8Array {
	const { ir, blockOf } = analysis;
	const classes = alloc.uint8(ir.length);
	let index = 0;
	const kindsOf = (value: number) => kindsAt(analysis, types, value, index);
	for (; index < ir.length; index++) {
		if (CALLS_NOTHING[ir.op[index]!] !== 0) continue;
		if (skipped !== undefined && skipped[blockOf[index]!] !== 0) continue;
		const rotation = rotations.get(index);
		classes[index] = callClassAt(ir, index, kindsOf, int32, guesses, rotation);
	}
	return classes;
}

/** The inline path's fixed general registers. A call or an unaudited path ends a region. */
function regionalRegisters(
	body: Body,
	plan: Plan,
	target: Target,
	index: number,
	call: CallClass,
): number {
	const { ir } = body.analysis;
	const op = ir.op[index]!;
	const { RET, ARGS, CELL, ROW, LOADED } = target.roles;
	if (call === CallClass.call) return REGION_BARRIER;
	if (isConstant(op) || op === Op.Phi || body.halves.has(index)) return 0;
	if (isBitwise(op) || op === Op.BitNot)
		return call === CallClass.none ? 1 << RET : REGION_BARRIER;
	switch (op) {
		case Op.Add:
		case Op.Sub:
		case Op.Mul:
		case Op.Div:
		case Op.Neg:
		case Op.Lt:
		case Op.Le:
		case Op.Gt:
		case Op.Ge:
		case Op.Eq:
		case Op.Ne:
		case Op.StrictEq:
		case Op.StrictNe:
		case Op.CountsBelow:
			return call === CallClass.none ? 1 << RET : REGION_BARRIER;
		case Op.Branch: {
			const test = ir.a[index]!;
			const compares = isComparison(ir.op[test]!) || ir.op[test] === Op.CountsBelow;
			if (body.fused[test] === 1 && compares) return 0;
			return plan.integers[test] !== Integer.none ? 1 << RET : REGION_BARRIER;
		}
		case Op.Jump: {
			const header = ir.a[index]!;
			const checks = body.analysis.loopChecks;
			if (
				checks.header.subarray(0, checks.count).includes(header) &&
				!dominates(body.analysis.dominators, header, body.analysis.blockOf[index]!)
			)
				return (1 << ARGS[2]) | (1 << CELL) | (1 << ROW) | (1 << LOADED);
			return 0;
		}
		case Op.GuessNumber:
		case Op.GuessString:
			return 1 << RET;
		case Op.ViewBase:
		case Op.ViewLength:
			return INTEGER_KINDS[ir.b[index]!] === undefined ? REGION_BARRIER : 0;
		case Op.ViewRead:
		case Op.ViewWrite:
			return regionalView(ir, index) ? 0 : REGION_BARRIER;
		case Op.GetElement:
			return regionalElement(ir, index) >= 0 ? 1 << RET : REGION_BARRIER;
		case Op.ModuleRead:
			return ir.c[index]! < 0 && plan.rep[index] === BOXED ? 0 : REGION_BARRIER;
		default:
			return REGION_BARRIER;
	}
}

function regionalView(ir: FamilyIr, index: number): boolean {
	return INTEGER_KINDS[ir.a[index]!] !== undefined;
}

function regionalElement(ir: FamilyIr, index: number): number {
	if (ir.op[ir.a[index]!] === Op.Param) return -1;
	const kind = expectedElement(ir, index);
	const suited = kind >= 0 ? kind : likelyView(ir, index);
	return INTEGER_KINDS[suited] !== undefined ? suited : -1;
}

/** Sweep the crossings in the final homes, independently of the call classification. */
function volatileAcross(
	live: Liveness,
	location: Int16Array,
	registers: RegisterFile,
	alloc: Allocator,
): Uint8Array {
	const count = location.length;
	const kept = alloc.uint8(count);
	// How many more are live from an operation on: in general registers, plus as many times
	// `double` in the others. There are fewer registers of either than that.
	const more = alloc.int32(count + 1);
	const double = 1 << 16;
	const { rangeIndex, ranges } = live;
	for (let value = 0; value < count; value++) {
		const at = location[value]!;
		if (!lostInCalls(registers, at)) continue;
		const one = at >= DOUBLE_BASE ? double : 1;
		for (let range = rangeIndex[value]!; range < rangeIndex[value + 1]!; range += 2) {
			more[(ranges[range]! + 1) >>> 1]! += one;
			more[(ranges[range + 1]! + 1) >>> 1]! -= one;
		}
	}
	let crossing = 0;
	for (let index = 0; index < count; index++) {
		crossing += more[index]!;
		if (crossing === 0) continue;
		kept[index] =
			((crossing & (double - 1)) !== 0 ? KEEP_GENERAL : 0) |
			(crossing >= double ? KEEP_DOUBLE : 0);
	}
	return kept;
}

/**
 * The versions of one body, as `encode` describes them, and how each places its
 * values. The int32 and doubles versions differ only in the representation of the
 * speculated int32 values, so they share one allocation in which each such value
 * also gets a place for its double: every other value has the same place in both,
 * and an exit moves only the speculated values. A version can rejoin the first one
 * wherever no value is live that they disagree on.
 */
interface Versions {
	readonly bitGuesses: Uint8Array | undefined;
	readonly first: Plan;
	readonly doubles: Plan | undefined;
	readonly generic: Plan | undefined;
	/** The steps of counters that are an int32 in both, and leave for the version without guesses. */
	readonly overflows: Uint8Array;
	/** What `sumsOfIndexes` finds. */
	readonly fromIndex?: Uint8Array;
	readonly live: Liveness;
	/** The register that has the address of the function's site state, if one does. */
	readonly stateHome: number | undefined;
	/** Whether only code that misses asks for that address, which then finds it itself. */
	readonly findsState: boolean;
	readonly savedGeneral: ReadonlyArray<number>;
	readonly savedDouble: ReadonlyArray<number>;
	readonly regional?: ReadonlyArray<Plan | undefined>;
	readonly regionalSlots?: Uint8Array;
}

/**
 * Per value: 1 for an index that `GuessedNumber.index` guesses about and the integers that are
 * computed from one. An int32 is all that those are expected to be, so they have no use for a
 * version with doubles: what leaves goes on without guesses. Undefined without such an index.
 */
function sumsOfIndexes(
	ir: FamilyIr,
	{ phis }: FamilyAnalysis,
	integers: Uint8Array,
	alloc: Allocator,
): Uint8Array | undefined {
	let found: Uint8Array | undefined;
	for (let value = 0; value < ir.length; value++) {
		const op = ir.op[value]!;
		if (op === Op.GuessNumber) {
			if (ir.b[value] === GuessedNumber.index)
				(found ??= alloc.uint8(ir.length))[value] = 1;
			continue;
		}
		if (found === undefined || integers[value] === Integer.none) continue;
		if (op === Op.Phi) {
			for (let entry = phis.phiStart[value]!; entry < phis.phiStart[value + 1]!; entry++)
				found[value]! |= found[phis.phiValues[entry]!]!;
		} else if (isBinary(op)) found[value] = found[ir.a[value]!]! | found[ir.b[value]!]!;
	}
	return found;
}

function planVersions(
	ir: FamilyIr,
	body: Body,
	target: Target,
	mode: AllocationMode,
	inMemory: (value: number) => boolean,
	stateUses: number,
	optional: OptionalRevisits,
	alloc: Allocator,
): Versions {
	const count = ir.length;
	const { wordRegister } = target;
	const { analysis } = body;
	const types = analysis.speculativeTypes;
	const kept = analysis.int32(optional);
	const ranges = analysis.ranges(optional);
	const { hazards: exits, nonNegative, wrapped, wide } = ranges;
	const integers = alloc.uint8(count);
	// The range answer is shared with the other consumers.
	const hazards = alloc.uint8(count);
	hazards.set(exits);
	const firstRep = alloc.uint8(count);
	const doublesRep = alloc.uint8(count);
	let bitGuesses: Uint8Array | undefined;
	let quotientShifts: Uint8Array | undefined;
	for (let value = 0; value < count; value++) {
		const op = ir.op[value]!;
		const keep = kept[value]!;
		if (keep !== Integer.none) {
			// What could be past an int32 but isn't by its bounds takes one.
			const isWide = isConstant(op) ? keep === Integer.wide : wide[value] === 1;
			integers[value] = isWide ? Integer.wide : Integer.int32;
		}
		if (op === Op.Div) {
			const dividend = ir.a[value]!;
			if (
				integers[dividend] !== Integer.none &&
				(nonNegative[dividend] === 1 || integers[dividend] === Integer.wide) &&
				wrapped[dividend] === 0
			) {
				const shift = truncatingDivisionShift(ir, analysis, value);
				if (shift !== 0 && (nonNegative[dividend] === 1 || shift <= 32)) {
					quotientShifts ??= alloc.uint8(count);
					quotientShifts[value] = shift;
					integers[value] = Integer.int32;
				}
			}
		}
		const usesBits =
			op === Op.GuessNumber &&
			ir.b[value] !== GuessedNumber.index &&
			guessUsesBits(ir, analysis, value);
		if (usesBits) {
			bitGuesses ??= alloc.uint8(count);
			bitGuesses[value] = 1;
			integers[value] = Integer.int32;
			hazards[value] = 0;
		}
		const integer = integers[value];
		// A bitwise operation only asks about earlier definitions, whose forms are settled.
		if (
			integer !== Integer.none &&
			isInt32Operator(op) &&
			mayGiveBigInt(analysis, types, integers, value)
		)
			hazards[value]! |= Hazard.bigint;
		const double =
			usesBits ||
			op === Op.NextPoll ||
			(op === Op.ViewLength && (ir.c[value]! & ViewTest.asks) !== 0)
				? INT32
				: unboxedRep(ir, body, types, value);
		doublesRep[value] = double;
		firstRep[value] =
			integer === Integer.none ? double : integer === Integer.wide ? WIDE : INT32;
	}
	const none = alloc.uint8(count);
	let overflows = none;
	const fromIndex = sumsOfIndexes(ir, analysis, integers, alloc);
	// Only an integer operation with a hazard exits; without one, no doubles version.
	const exitsToDoubles = () =>
		hazards.some(
			(hazard, value) =>
				hazard !== 0 &&
				overflows[value] === 0 &&
				integers[value] !== Integer.none &&
				body.located[value] !== RegClass.none &&
				fromIndex?.[value] !== 1,
		);
	let speculates = exitsToDoubles();
	const certain =
		speculates && hasLoop(ir)
			? certainInt32(
					ir,
					analysis,
					integers,
					hazards,
					types,
					optional,
					analysis.guessesResults,
					alloc,
				)
			: undefined;
	if (certain !== undefined) {
		overflows = certain.overflows;
		// What is an int32 for certain has one place and one form in both versions. It needs
		// no exit in the first, except for a counter, which leaves both when it overflows.
		for (let value = 0; value < count; value++) {
			if (certain.values[value] === Integer.none) continue;
			doublesRep[value] = INT32;
			if (overflows[value] === 0) hazards[value] = 0;
		}
		speculates = exitsToDoubles();
	}
	let shadowClass: Uint8Array | undefined;
	let marked: Uint8Array | undefined;
	if (speculates) {
		shadowClass = alloc.uint8(count);
		marked = alloc.uint8(count);
		for (let value = 0; value < count; value++) {
			if (
				integers[value] === Integer.none ||
				body.located[value] === RegClass.none ||
				doublesRep[value] === INT32
			)
				continue;
			marked[value] = 1;
			if (doublesRep[value] === DOUBLE) shadowClass[value] = RegClass.double;
		}
		if (certain !== undefined)
			markNarrowed(ir, analysis, kept, ranges, certain, marked, alloc);
	}
	const inFrame =
		mode === "spill-only" || mode === "narrow-spill-only" || mode === "loop-homes";
	const shifts = inFrame ? undefined : handedOn(body, integers, hazards);
	const shiftFolds = shifts === undefined ? undefined : foldShifts(ir, body, shifts);
	const handed =
		shiftFolds === undefined || shiftFolds.size === 0
			? shifts
			: handedOn(body, integers, hazards, shiftFolds);
	const folds =
		shiftFolds === undefined || handed === undefined
			? shiftFolds
			: foldFields(ir, shiftFolds, handed);
	const chains =
		handed === undefined || handed.size === 0
			? undefined
			: orderChains(
					analysis,
					handed,
					(index) => folds?.has(index) === true || body.rotations.has(index),
				);
	const live = analysis.liveness;
	const liveInto = (marks: Uint8Array) =>
		markedLiveIn(ir, live, analysis.blockOf, marks, alloc);
	// The first two versions share homes for values whose representation agrees.
	// Constrain those homes for the more demanding version.
	const calls = callClasses(
		body,
		types,
		speculates ? (certain?.values ?? none) : integers,
		true,
		body.unguessed,
		alloc,
	);
	const reservedGeneral =
		wordRegister === undefined
			? undefined
			: {
					register: wordRegister,
					before: alloc.int32(count + 1),
				};
	if (reservedGeneral !== undefined) {
		const before = reservedGeneral.before;
		for (let index = 0; index < count; index++)
			before[index + 1] = before[index]! + Number(reservesWord(ir, index));
	}
	const crossing = (location: Int16Array) =>
		volatileAcross(live, location, target.registers, alloc);
	const classes = registerClasses(body, firstRep, true, alloc);
	for (const value of handed?.keys() ?? []) {
		classes[value] = RegClass.none;
		if (shadowClass !== undefined)
			shadowClass[value] =
				doublesRep[value] === DOUBLE ? RegClass.double : RegClass.general;
	}
	const placed = placeWithState(
		(registers) =>
			allocate(
				ir,
				live,
				classes,
				calls,
				registers,
				{
					shadowClass,
					inMemory,
					mode: mode === "loop-homes" ? "spill-only" : mode,
					reservedGeneral,
				},
				alloc,
			),
		target.registers,
		live,
		inFrame ? 0 : stateUses,
	);
	const { allocation } = placed;
	let { registers, stateHome } = placed;
	const { T0, T1 } = target.roles;
	// From the last on, since `x | 0` needs no code when `x` is where its result goes.
	const handoffs = [...(handed ?? [])].reverse();
	const placeHandoffs = (locations: Int16Array) => {
		for (const [value, reader] of handoffs) {
			const home = locations[reader]!;
			const rotation = body.rotations.get(reader);
			// A fold loads what it shifts into T0 first.
			const other = folds?.get(reader)?.other ?? rotation?.low ?? ir.b[reader]!;
			const isSame =
				rotation === undefined &&
				folds?.has(reader) !== true &&
				ir.op[reader] === Op.BitOr &&
				ir.op[other] === Op.Number &&
				(ir.constants[ir.a[other]!]! | 0) === 0;
			locations[value] = isSame && home >= 0 ? home : other === value ? T1 : T0;
		}
	};
	placeHandoffs(allocation.location);
	const first: Plan = {
		guesses: true,
		types,
		integers,
		hazards,
		nonNegative,
		wrapped,
		...(quotientShifts !== undefined ? { quotientShifts } : {}),
		rep: firstRep,
		location: allocation.location,
		volatileAcross: crossing(allocation.location),
		...(folds !== undefined && folds.size > 0 ? { folds } : {}),
		...(chains !== undefined ? { chains } : {}),
	};
	let doubles: Plan | undefined;
	if (shadowClass && marked) {
		const location = alloc.int16(count);
		location.set(allocation.location);
		for (let value = 0; value < count; value++)
			if (shadowClass[value] !== RegClass.none)
				location[value] = allocation.shadow[value]!;
		let doubleIntegers = certain?.values ?? none;
		if (bitGuesses !== undefined) {
			doubleIntegers = alloc.uint8(count);
			doubleIntegers.set(certain?.values ?? none);
			for (let value = 0; value < count; value++)
				if (bitGuesses[value] === 1) doubleIntegers[value] = Integer.int32;
		}
		doubles = {
			guesses: true,
			types,
			integers: doubleIntegers,
			hazards: overflows,
			nonNegative: certain?.nonNegative ?? none,
			wrapped: none,
			rep: doublesRep,
			location,
			volatileAcross: crossing(location),
			apart: liveInto(marked),
		};
	}
	const savedGeneral = new Set(allocation.savedGeneral);
	const savedDouble = new Set(allocation.savedDouble);
	let regional: Array<Plan | undefined> | undefined;
	let regionalSlots: Uint8Array | undefined;
	if (
		(mode === "linear-scan" || mode === "loop-homes") &&
		hasLoop(ir) &&
		!target.narrowEntries &&
		(mode === "loop-homes" || allocation.location.includes(IN_SLOT))
	) {
		let guessCalls = speculates ? undefined : calls;
		const homesIn = (registers: RegisterFile) =>
			loopHomes(analysis, allocation.location, {
				registers,
				extra: target.name === "arm64" ? 0xff : 0,
				mask: (index) =>
					(body.unguessed?.[analysis.blockOf[index]!] ?? 0) !== 0
						? REGION_BARRIER
						: regionalRegisters(
								body,
								first,
								target,
								index,
								(guessCalls ??= callClasses(
									body,
									types,
									integers,
									true,
									body.unguessed,
									alloc,
								))[index]! as CallClass,
							) |
							(wordRegister !== undefined && reservesWord(ir, index)
								? 1 << wordRegister
								: 0),
				fixed: (value) => firstRep[value] === DOUBLE || inMemory(value),
				handed,
				hand: placeHandoffs,
				forced: mode === "loop-homes",
			});
		let homes = homesIn(registers);
		if (stateHome !== undefined && !leavesKept(registers, homes, allocation)) {
			const wider = homesIn(target.registers);
			if ((wider?.gain ?? 0) - (homes?.gain ?? 0) >= stateUses) {
				homes = wider;
				registers = target.registers;
				stateHome = undefined;
			}
		}
		if (homes !== undefined) {
			regionalSlots = homes.needsSlot;
			const byHomes = new Map<LoopHomes, Plan>();
			regional = homes.blocks.map((home) => {
				if (home === undefined) return undefined;
				let planned = byHomes.get(home);
				if (planned === undefined) {
					const volatile = crossing(home.location);
					const cold = { ...first, location: home.cold, volatileAcross: volatile };
					planned = {
						...first,
						location: home.location,
						volatileAcross: volatile,
						loop: { homes: home, cold },
					};
					byHomes.set(home, planned);
				}
				return planned;
			});
			for (const reg of registers.general.kept)
				if ((homes.saved & (1 << reg)) !== 0) savedGeneral.add(reg);
		}
	}
	if (stateHome !== undefined) savedGeneral.add(stateHome);
	let generic: Plan | undefined;
	if (analysis.guessesResults) {
		const genericTypes = analysis.types;
		const rep = alloc.uint8(count);
		const guessed = alloc.uint8(count);
		for (let value = 0; value < count; value++) {
			const isLook =
				(ir.op[value] === Op.ViewBase || ir.op[value] === Op.ViewLength) &&
				endsItself(ir, value);
			rep[value] =
				ir.op[value] === Op.NextPoll || (isLook && ir.op[value] === Op.ViewLength)
					? INT32
					: unboxedRep(ir, body, genericTypes, value);
			// What a guard found of an array may have ended by what ran without guesses.
			if (
				integers[value] !== Integer.none ||
				types[value] !== genericTypes[value] ||
				(ir.op[value] === Op.ViewBase && !isLook) ||
				(ir.op[value] === Op.ViewLength && !isLook) ||
				ir.op[value] === Op.MethodHome ||
				// It may have read another function than the guard found.
				ir.op[value] === Op.MethodRead ||
				// The version without guesses has none where it got past the test of a shape.
				ir.op[value] === Op.Fields
			)
				guessed[value] = 1;
		}
		const apart = liveInto(guessed);
		body.unguessed?.forEach((test, block) => {
			if (test !== 0) apart[block] = 1;
		});
		const ownCalls = callClasses(body, genericTypes, none, false, undefined, alloc);
		const own = allocate(
			ir,
			live,
			registerClasses(body, rep, false, alloc),
			ownCalls,
			registers,
			{ preferred: (doubles ?? first).location, inMemory, mode, reservedGeneral },
			alloc,
		);
		for (const register of own.savedGeneral) savedGeneral.add(register);
		for (const register of own.savedDouble) savedDouble.add(register);
		generic = {
			guesses: false,
			types: genericTypes,
			integers: none,
			hazards: none,
			nonNegative: none,
			wrapped: none,
			rep,
			location: own.location,
			volatileAcross: crossing(own.location),
			apart,
		};
	}
	return {
		bitGuesses,
		first,
		doubles,
		generic,
		overflows,
		...(fromIndex === undefined ? {} : { fromIndex }),
		live,
		stateHome,
		findsState: stateHome === undefined && stateUses === 0,
		savedGeneral: [...savedGeneral].sort((left, right) => left - right),
		savedDouble: [...savedDouble].sort((left, right) => left - right),
		...(regional === undefined ? {} : { regional, regionalSlots }),
	};
}

/** Whether two values of these types are strictly equal exactly when their words are. */
function comparesWords(left: number, right: number): boolean {
	return (left & right & (Type.number | Type.string | Type.bigint)) === 0;
}

/** The operand of `<`, `<=`, `>` or `>=` that is a literal of one character, which a byte has. */
function orderedUnit(ir: FamilyIr, index: number): number | undefined {
	const op = ir.op[index];
	if (op !== Op.Lt && op !== Op.Le && op !== Op.Gt && op !== Op.Ge) return undefined;
	return [ir.b[index]!, ir.a[index]!].find(
		(value) => (literalCodeUnit(ir, value) ?? 0x100) <= 0xff,
	);
}

function elementCall(object: number, key: number): CallClass {
	return (object & Type.object) !== 0 && (key & Type.number) !== 0
		? CallClass.miss
		: CallClass.call;
}

function conversionCall(kinds: number, inline: number): CallClass {
	return kinds === inline
		? CallClass.none
		: (kinds & inline) !== 0
			? CallClass.miss
			: CallClass.call;
}

/**
 * How the code of an operation calls helpers, in a version that guesses or in the one that
 * doesn't. A miss is worth its preserving entry only where the inline path is the expected
 * one. Unknown code counts as a call.
 */
function callClassAt(
	ir: FamilyIr,
	index: number,
	kindsOf: (value: number) => number,
	integers: Uint8Array,
	guesses: boolean,
	rotation?: Rotation,
): CallClass {
	const { none, miss, call } = CallClass;
	const op = ir.op[index]!;
	const a = rotation?.high ?? ir.a[index]!;
	const b = op === Op.BitNot ? a : (rotation?.low ?? ir.b[index]!);
	if (isInt32Operator(op)) {
		if (int32OperandsInline(ir, [a, b], kindsOf, integers)) return none;
		if (
			!isConstant(ir.op[a]!) &&
			integers[a] === Integer.none &&
			(kindsOf(a) & Type.number) === 0
		)
			return call;
		return isConstant(ir.op[b]!) ||
			integers[b] !== Integer.none ||
			(kindsOf(b) & Type.number) !== 0
			? miss
			: call;
	}
	switch (op) {
		case Op.ViewRead:
		case Op.ViewWrite:
		case Op.PresentRead:
			if (!guesses && op === Op.ViewRead && a === STRING_VIEW) return call;
			return guesses
				? keptElement(ir, index) >= 0
					? none
					: miss
				: elementCall(kindsOf(ir.operands[b]!), kindsOf(ir.operands[b + 1]!));
		case Op.TryCopyBytes:
			return none;
		case Op.GetElement:
		case Op.SetElement:
		case Op.SetElementSloppy:
			return elementCall(kindsOf(a), kindsOf(b));
		case Op.FieldRead:
		case Op.KeptRead:
		case Op.LengthRead:
		case Op.AccessorRead:
			if (guesses) return none;
			return (kindsOf(a) & Type.object) !== 0 ? miss : call;
		case Op.MethodRead:
			return (kindsOf(a) & Type.object) !== 0 ? miss : call;
		case Op.GetNamed: {
			const receiver = kindsOf(receiverOf(ir, a));
			const inline = ir.names[b] === "length" ? Type.object | Type.string : Type.object;
			return (receiver & inline) !== 0 ? miss : call;
		}
		case Op.SetNamed:
		case Op.SetNamedSloppy:
			return (kindsOf(receiverOf(ir, a)) & Type.object) !== 0 ? miss : call;
		case Op.FieldWrite:
			return guesses || (kindsOf(a) & Type.object) !== 0 ? miss : call;
		case Op.AccessorCall:
			return guesses ? miss : call;
		case Op.CallMethod:
		case Op.Runtime:
			return call;
	}
	if (integers[index] !== Integer.none && op !== Op.BuiltinCall && op !== Op.OnlyUnit)
		return none;
	switch (op) {
		// An empty cell throws. Only a handler still needs a value after that call.
		case Op.ModuleAssign:
			return ir.constants[ir.a[ir.operands[b]!]!]! >= 0 && ir.op[index + 1] === Op.Check
				? call
				: none;
		case Op.ModuleRead:
			return ir.c[index]! >= 0 && ir.op[index + 1] === Op.Check ? call : none;
		case Op.String:
		case Op.UnitEq:
		case Op.UnitNe:
		case Op.OnlyUnit:
			return miss;
		case Op.CodeUnit:
			return (kindsOf(a) & Type.string) !== 0 && (kindsOf(b) & Type.number) !== 0
				? miss
				: call;
		case Op.PresentElement:
		case Op.UnitElement:
			return elementCall(kindsOf(a), kindsOf(b));
		case Op.PropertyKey:
			return (kindsOf(b) & Type.number) !== 0 &&
				(kindsOf(a) & ~(Type.null | Type.undefined)) !== 0
				? miss
				: call;
		case Op.ToString:
			return conversionCall(kindsOf(a), Type.string);
		case Op.Add:
		case Op.Sub:
		case Op.Mul:
		case Op.Div:
		case Op.Lt:
		case Op.CountsBelow:
		case Op.Le:
		case Op.Gt:
		case Op.Ge:
		case Op.Eq:
		case Op.Ne: {
			const left = kindsOf(a);
			const right = kindsOf(b);
			if (left === Type.number && right === Type.number) return none;
			if (orderedUnit(ir, index) !== undefined) return miss;
			if (
				(op === Op.Eq || op === Op.Ne) &&
				(equalityImmediate(ir.op[a]!, false) || equalityImmediate(ir.op[b]!, false))
			)
				return none;
			return (left & right & Type.number) !== 0 ? miss : call;
		}
		case Op.Mod:
			return (kindsOf(a) & kindsOf(b) & Type.number) !== 0 ? miss : call;
		case Op.StrictEq:
		case Op.StrictNe: {
			const left = kindsOf(a);
			const right = kindsOf(b);
			if (
				left === Type.number ||
				right === Type.number ||
				equalityImmediate(ir.op[a]!, true) ||
				equalityImmediate(ir.op[b]!, true) ||
				comparesWords(left, right)
			)
				return none;
			return left === Type.bigint && right === Type.bigint ? call : miss;
		}
		case Op.Pow:
			return isSquare(ir, index) ? conversionCall(kindsOf(a), Type.number) : call;
		case Op.Neg:
		case Op.ToNumber:
			return conversionCall(kindsOf(a), Type.number);
		case Op.BuiltinCall: {
			const first = ir.operands[b]!;
			if (builtinHasReceiver(a)) return call;
			switch (BUILTINS[a]!.owner) {
				case "Array":
				case "Object":
					return call;
				case "Number":
					return none;
				case GLOBAL_FUNCTIONS:
					return conversionCall(kindsOf(first), Type.string);
				default: {
					if (callsMath(ir, index)) return call;
					let ready: CallClass = none;
					for (let operand = b; operand < b + ir.c[index]!; operand++) {
						const type = kindsOf(ir.operands[operand]!);
						if ((type & Type.number) === 0) return call;
						if (type !== Type.number) ready = miss;
					}
					return ready;
				}
			}
		}
		default:
			return call;
	}
}

/**
 * The private reads of `runs` that get one of `count` guards: the first in the source, so
 * that the order of the blocks doesn't decide. Those of copied bodies have their positions
 * behind all others, so they only get what the function itself leaves. The next one is at the
 * head of some run, and `revisits` pay for the look at each head. When they run out, the other
 * reads get none.
 */
function firstPrivateAccesses(
	runs: Body["privateAccesses"],
	position: Int32Array,
	count: number,
	revisits: OptionalRevisits,
): ReadonlySet<number> {
	if (runs.reduce((sum, run) => sum + run.length, 0) <= count)
		return new Set(runs.flat());
	const chosen = new Set<number>();
	const heads = runs.map(() => 0);
	while (chosen.size < count && revisits.spend(runs.length)) {
		let first = -1;
		runs.forEach((run, at) => {
			const read = run[heads[at]!];
			if (read === undefined) return;
			if (first < 0 || position[read]! < position[runs[first]![heads[first]!]!]!)
				first = at;
		});
		chosen.add(runs[first]![heads[first]!++]!);
	}
	return chosen;
}

export function generate<Relocation>(
	ir: FamilyIr,
	inputs: CodegenInputs,
	target: Target<Relocation>,
	options: CodegenOptions = {},
): MachineFunction<Relocation> {
	const analysis = FamilyAnalysis.begin(ir, target.name);
	const plan = planFunction(ir, analysis, inputs, target, options);
	const encoded = (reach: Reach): MachineFunction<Relocation> => {
		try {
			return encode(ir, analysis, plan, inputs, target, reach, options);
		} catch (error) {
			if (!(error instanceof BranchRange) || reach === Reach.any) throw error;
			return encoded(reach === Reach.short ? Reach.usual : Reach.any);
		}
	};
	const machine = encoded(ir.length > LONG_BODY ? Reach.usual : Reach.short);
	analysis.finish();
	return machine;
}

/** Operations from which on the code is rarely short enough for `Reach.short`. */
const LONG_BODY = 1_500;

interface ExitRequest {
	readonly target: Plan;
	/** The operation after which the target version continues. */
	readonly after: number;
	readonly label: number;
}

/** A synchronous yield writes directly to the snapshot it already owns. */
function writesSnapshot(ir: FamilyIr, suspend: number): boolean {
	return (
		ir.generator === true &&
		!ir.async &&
		(ir.a[suspend]! & ((1 << Suspension.kindBits) - 1)) !== Suspension.start
	);
}

/**
 * Everything the code of a function follows from except how far its branches reach: the
 * versions of the body, and where the frame that they share keeps what. Encoding only
 * reads it, so a function that needs far branches is encoded again from the same plan.
 */
type FunctionPlan = ReturnType<typeof planFunction>;

/**
 * Whether the code of a `new` or `super()` enters the constructor. With realms that can switch
 * to another one, and a collector that has every root listed doesn't look for the new object
 * where such code keeps it meanwhile.
 */
function entersConstructors(target: Target, options: CodegenOptions): boolean {
	return target.sharedCode && !options.realms && !options.preciseRoots;
}

function planFunction(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	inputs: CodegenInputs,
	target: Target,
	options: CodegenOptions,
) {
	const { scratch } = analysis;
	const body = analyzeBody(ir, analysis);
	const countFacts = new Map<number, ReadonlyArray<CountFact>>();
	const argumentsIn = argumentVectors(ir, analysis.uses, (lengths, read, count) =>
		lengths.some((length) => {
			let facts = countFacts.get(length);
			if (facts === undefined)
				countFacts.set(length, (facts = leastCounts(ir, analysis, length)));
			return facts.some(
				(fact) =>
					fact.count >= count &&
					dominates(analysis.dominators, fact.block, analysis.blockOf[read]!),
			);
		}),
	);
	const methodsKnown = knownMethods(ir, analysis.uses, argumentsIn, target);
	const builtInPlace = (value: number) => argumentsIn.of.get(value)?.built === true;
	const optional = new OptionalRevisits(inputs.revisits);
	const runsOnce = ir.kind === "module" || ir.name === COMMONJS_WRAPPER;
	const once = runsOnce ? operationsRunOnce(analysis, scratch) : undefined;
	const sites = layoutSites(analysis, body.cellNames, once);
	const stateful = sites.siteCount + sites.keyCount > 0;
	const versions = planVersions(
		ir,
		body,
		target,
		options.allocation ?? "linear-scan",
		builtInPlace,
		stateful
			? usesOfState(analysis, sites, [
					methodsKnown.ofStrings,
					methodsKnown.ofArrays,
					methodsKnown.ofViews,
				])
			: 0,
		optional,
		scratch,
	);
	const { bitGuesses, first, doubles, generic, overflows, fromIndex, live } = versions;

	// Frame, from its lowest address up: the stack arguments of compiled calls, local text buffers,
	// the vector of arguments a call or helper reads from memory, the saved entry registers, two words a
	// `MathCall` fallback keeps its receiver and method in, the isolate's state block
	// of the family when it has one, destructuring outputs and iterator records, the address of
	// a module's cells between two accesses, the callee-saved registers, a word per loop
	// proof, the slots of values, then the frame
	// record right below the frame pointer.
	const firstGeneratorRun = allowsFirstGeneratorRun(ir);
	let vectorBytes = 0;
	let callsCompiled = false;
	const regions = new Map<number, number>();
	let regionBytes = 0;
	/** Per operation that an object without fields comes from: the stores done at once. */
	const instances = new Map<number, FirstStores>();
	/** The named reads whose value a call calls. */
	const calledMembers = new Set<number>();
	const constructs = entersConstructors(target, options);
	/** Accesses of a module's cells that another access of them follows in the block. */
	const cellsAgain = new Set<number>();
	let access = -1;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const callsFirst =
			op === Op.GuardedCallMethod || (op === Op.Runtime && CALLS_FIRST.has(ir.a[index]!));
		if (op === Op.CallMethod || callsFirst) {
			const callee = callsFirst ? ir.operands[ir.b[index]!]! : ir.a[index]!;
			if (ir.op[callee] === Op.GetNamed || ir.op[callee] === Op.MethodRead)
				calledMembers.add(callee);
		}
		if (isModuleBinding(op)) {
			if (
				access >= 0 &&
				ir.a[access] === ir.a[index] &&
				analysis.blockOf[access] === analysis.blockOf[index]
			)
				cellsAgain.add(access);
			access = index;
		}
		const dispatched =
			op === Op.CallValue ||
			op === Op.CallMethod ||
			op === Op.AccessorCall ||
			(op === Op.Runtime && ir.a[index] === BUILTIN_RESULT_CALL) ||
			(constructs &&
				op === Op.Runtime &&
				(CONSTRUCTIONS.has(ir.a[index]!) || argumentsIn.calls.has(index))) ||
			isGuardedCall(op);
		if (op === Op.Call || dispatched) callsCompiled = true;
		if (op === Op.Runtime) {
			const stores = firstStoresOf(ir, index, analysis.predecessors.predecessorStart);
			if (stores !== undefined) instances.set(index, stores);
		}
		if (
			op === Op.Call ||
			op === Op.Array ||
			op === Op.Object ||
			op === Op.MathCall ||
			op === Op.BuiltinCall ||
			op === Op.Runtime
		)
			vectorBytes = Math.max(
				vectorBytes,
				ir.c[index]! * 8,
				op === Op.Call ? furtherFields(ir, index) * 8 : 0,
				(sites.placed.get(index)?.end ?? 0) * 8,
			);
		else if (op === Op.CallValue) vectorBytes = Math.max(vectorBytes, ir.c[index]! * 8);
		else if (op === Op.AccessorCall)
			vectorBytes = Math.max(vectorBytes, (passedTo(ir, index) - 1) * 8);
		// What an object converts to for the first shift, and that object for the second.
		else if (
			body.rotations.has(index) &&
			[body.rotations.get(index)!.high, body.rotations.get(index)!.low].some(
				(value) => analysis.types[value] !== Type.number,
			)
		)
			vectorBytes = Math.max(vectorBytes, 16);
		// The key, for a `charCodeAt` that the runtime answers.
		else if (op === Op.ViewRead && ir.a[index] === STRING_VIEW)
			vectorBytes = Math.max(vectorBytes, 8);
		else if (op === Op.CallMethod)
			// One that forwards the incoming arguments passes the object's callee behind them.
			vectorBytes = Math.max(
				vectorBytes,
				(ir.c[index]! - (argumentsIn.calls.has(index) ? 0 : 1)) * 8,
			);
		else if (isGuardedCall(op))
			vectorBytes = Math.max(
				vectorBytes,
				(ir.c[index]! - guardedPrefix(op)) * 8,
				furtherFields(ir, index) * 8,
			);
		else if (op === Op.Suspend && (!writesSnapshot(ir, index) || firstGeneratorRun))
			vectorBytes = Math.max(vectorBytes, (AwaitWord.operands + ir.c[index]!) * 8);
		const outputs = outputRegionWords(ir, index);
		if (outputs !== undefined) {
			regions.set(index, regionBytes);
			regionBytes +=
				(op === Op.Destructure ? Math.max(outputs, ENTRY_PARTS) : outputs) * 8;
		}
		if (body.iterators.has(index)) {
			regions.set(index, regionBytes);
			regionBytes += ITERATOR_RECORD_WORDS * 8;
		}
	}
	const { stateHome, findsState, savedGeneral, savedDouble } = versions;
	const keepsState = stateful && stateHome === undefined && !findsState;
	const saveBytes = (savedGeneral.length + savedDouble.length) * 8;
	// When callees take no stack arguments, saving the first registers at SP can reserve the frame.
	const savesAtBase = target.stackArguments === 0;
	const frameTextBase = savesAtBase
		? saveBytes
		: callsCompiled
			? target.stackArguments
			: 0;
	// Frame verification may overwrite any dead mapped word. Text is below the mapped slots.
	const vectorBase = frameTextBase + (inputs.frameTextCount ?? 0) * FRAME_TEXT_WORDS * 8;
	const argsSlot = vectorBase + vectorBytes;
	const argcSlot = argsSlot + 8;
	const envSlot = argsSlot + 16;
	const thisSlot = argsSlot + 24;
	const receiverSlot = argsSlot + 32;
	const methodSlot = argsSlot + 40;
	const stateSlot = argsSlot + 48;
	const receives = inputs.direct?.receives;
	/**
	 * What the caller said of the receiver, or the `Layout` of it found out since: its address when
	 * it has the layout that this function `receives`, that of a vacant object when it hasn't, and
	 * something negative while nobody looked.
	 */
	const receivedSlot = stateSlot + (keepsState ? 8 : 0);
	const invocationSlot = receivedSlot + (receives === undefined ? 0 : 8);
	// A resumable family keeps new.target, the callee and the entry state: a
	// resumption receives its mode, sent value and activation in their registers.
	const resumable = ir.op[0] === Op.Resuming;
	const invocation = hasFamilyFlag(ir, FamilyFlag.invocation);
	const takes =
		ir.signature ??
		(inputs.direct !== undefined || readsRegistersAlone(ir) ? IN_REGISTERS : undefined);
	/** Where a function that needs a vector writes the arguments it gets in registers. */
	const passedSlot = invocationSlot + (resumable ? 24 : invocation ? 16 : 0);
	const takesVector = takes === undefined && (ir.kind !== "module" || resumable);
	const regionBase = passedSlot + (takesVector ? REGISTER_ARGUMENTS * 8 : 0);
	const capacity = resumable ? ir.a[ir.op.indexOf(Op.Resume)]! : 0;
	// A loop that calls nothing still needs a poll, either at its header or at a
	// counted checkpoint. In reverse postorder, a back edge identifies a loop header.
	const loopHeader = scratch.uint8(ir.blocks);
	const looping = hasLoop(ir);
	for (let block = 0; looping && block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		const op = ir.op[last];
		if (op === Op.Jump && ir.a[last]! <= block) loopHeader[ir.a[last]!] = 1;
		else if (op === Op.Branch || op === Op.Check) {
			if (ir.b[last]! <= block) loopHeader[ir.b[last]!] = 1;
			if (ir.c[last]! <= block) loopHeader[ir.c[last]!] = 1;
		}
	}
	const cellsSlot = regionBase + regionBytes;
	const cellsEnd = cellsSlot + (cellsAgain.size > 0 ? 8 : 0);
	const saveBase = savesAtBase ? 0 : cellsEnd;
	const proofBase = cellsEnd + (savesAtBase ? 0 : saveBytes);
	const loopChecks = looping ? analysis.loopChecks : NO_LOOP_CHECKS;
	const slotBase = proofBase + loopChecks.count * 8;
	const ownCaptures = takesCaptures(ir);
	/** What comes in a register and is put in its slot where the entry needs the register. */
	const ownReceiver = takesReceiver(ir, Number(ownCaptures)) ? Number(ownCaptures) : -1;
	const ownLayout = takenLayout(ir);
	const incoming = [
		...(ownCaptures ? [0] : []),
		...(ownReceiver >= 0 ? [ownReceiver] : []),
		...(ownLayout >= 0 ? [ownLayout] : []),
		...(takes === undefined ? [] : parametersOf(ir)),
	];
	const slots = assignSlots(
		live,
		(value) =>
			first.location[value] === IN_SLOT ||
			doubles?.location[value] === IN_SLOT ||
			generic?.location[value] === IN_SLOT ||
			versions.regionalSlots?.[value] === 1,
		incoming,
		scratch,
	);
	const slot = (value: number) => {
		const at = slots.of[value]!;
		if (at < 0) throw new Error(`${ir.name}: v${value} has no frame slot`);
		return slotBase + at * 8;
	};
	// The end of a function that returns a double puts it in the first slot.
	const rootBase = slotBase + Math.max(slots.count, 1) * 8;
	/** The regions by the values they are live with, which for a step's parts is what it gives. */
	const valueRegions = new Map<number, readonly [from: number, to: number]>();
	let regionEnd = regionBase + regionBytes;
	for (const [producer, at] of [...regions].reverse()) {
		valueRegions.set(producer, [regionBase + at, regionEnd]);
		regionEnd = regionBase + at;
	}
	for (const [step, pattern] of body.entries)
		valueRegions.set(step, valueRegions.get(pattern)!);
	const enterStateSlot = invocationSlot + 16;
	const exitRoots = options.preciseRoots
		? describeExitRoots(
				analysis,
				body.located,
				live,
				{
					args: takesVector ? argsSlot : undefined,
					env: envSlot,
					thisValue: thisSlot,
					newTarget: invocationSlot,
					callee: invocationSlot + 8,
					entryState: enterStateSlot,
					region: (producer) => regionBase + regions.get(producer)!,
					iterators: body.iterators,
				},
				argumentsIn,
			)
		: undefined;
	// The guarded Math path owns its argument vector and up to two temporary values, and the
	// entry check what came in registers.
	const rootCapacity =
		exitRoots === undefined
			? 0
			: exitRoots.capacity + vectorBytes / 8 + REGISTER_ARGUMENTS;
	const rootBytes = exitRoots === undefined ? 0 : RootFrame.values + 8 * rootCapacity;
	const frameSize = Math.ceil((rootBase + rootBytes) / 16) * 16;
	if (frameSize > MAX_FRAME) {
		throw new CodegenLimit(
			`unsupported function size: ${ir.length} operations need a ${frameSize}-byte frame (limit ${MAX_FRAME})`,
			ir.position[0] ?? 0,
		);
	}
	return {
		/** How many `OptionalRevisits` are left, for each attempt to encode the function. */
		revisits: optional.left,
		body,
		argumentsIn,
		methodsKnown,
		bitGuesses,
		first,
		doubles,
		generic,
		overflows,
		fromIndex,
		live,
		sites,
		once,
		firstGeneratorRun,
		regions,
		instances,
		calledMembers,
		callsCompiled,
		vectorBase,
		frameTextBase,
		argsSlot,
		argcSlot,
		envSlot,
		thisSlot,
		receiverSlot,
		methodSlot,
		stateSlot,
		keepsState,
		receives,
		receivedSlot,
		stateHome,
		invocationSlot,
		resumable,
		invocation,
		takes,
		passedSlot,
		takesVector,
		regionBase,
		capacity,
		savedGeneral,
		savedDouble,
		regional: versions.regional,
		loopHeader,
		cellsAgain,
		cellsSlot,
		saveBase,
		loopChecks,
		proofBase,
		slots,
		slotBase,
		slot,
		rootBase,
		enterStateSlot,
		exitRoots,
		rootCapacity,
		valueRegions,
		ownCaptures,
		ownReceiver,
		ownLayout,
		incoming,
		frameSize,
		leavePolls: pollingReturns(ir, (generic ?? first).types),
	};
}

/**
 * Up to three versions of the body share one frame: the first speculates int32
 * values and call results, the second only call results, the third nothing. A failed
 * int32 speculation exits to the second, a call that may have returned something else
 * to the third, so each exit lands in a version whose assumptions still hold. A
 * version is emitted only when an exit targets it.
 *
 * The second and third hold only the blocks that an exit reaches while a value is live
 * that turned out to be something else than the first version takes it for, or that it
 * could have found so. Their edges into any other block rejoin the first version there,
 * after moving what the third has in another place. A loop counter that may overflow, or a
 * read in a loop that may give no Number, thus costs a second copy of its loop, not of the
 * function.
 */
function encode<Relocation>(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	plan: FunctionPlan,
	inputs: CodegenInputs,
	target: Target<Relocation>,
	reach: Reach,
	options: CodegenOptions,
): MachineFunction<Relocation> {
	const {
		ARGS,
		RET,
		ENTRY,
		CELL,
		ROW,
		WORD,
		LOADED,
		ELEMENTS,
		CALLEE,
		T0,
		T1,
		T2,
		DIVIDEND,
		TAG,
		HELD,
		SPARE,
		VM,
		FP,
		D0,
		D1,
		D2,
		D3,
		SLOT_DOUBLE,
		CYCLE_DOUBLE,
	} = target.roles;
	const [ARG0, ARG1, ARG2, ARG3, ARG4, ARG5] = ARGS;
	const RECEIVER = ARGS[EntryArgument.receiver];
	const COUNT = ARGS[EntryArgument.count];
	const FIRST = ARGS[EntryArgument.first];
	const SECOND = ARGS[EntryArgument.second];
	const CAPTURES = ARGS[EntryArgument.captures];
	const realms = options.realms === true;
	const constructs = entersConstructors(target, options);
	const heapType = realms ? RealmHeapType : HeapType;
	const vm = realms ? RealmVm : PlainVm;
	const { scratch } = analysis;
	const optional = new OptionalRevisits(plan.revisits);
	const {
		body,
		argumentsIn,
		methodsKnown: {
			ofStrings: stringReads,
			ofArrays: arrayReads,
			ofViews: viewReads,
			ofCollections: collectionReads,
		},
		bitGuesses,
		first,
		doubles,
		generic,
		overflows,
		fromIndex,
		live,
		sites,
		once,
		firstGeneratorRun,
		regions,
		instances,
		calledMembers,
		callsCompiled,
		vectorBase,
		frameTextBase,
		argsSlot,
		argcSlot,
		envSlot,
		thisSlot,
		receiverSlot,
		methodSlot,
		stateSlot,
		keepsState,
		receives,
		receivedSlot,
		stateHome,
		invocationSlot,
		resumable,
		invocation,
		takes,
		passedSlot,
		takesVector,
		regionBase,
		capacity,
		savedGeneral,
		savedDouble,
		loopHeader,
		cellsAgain,
		cellsSlot,
		saveBase,
		loopChecks,
		proofBase,
		slots,
		slotBase,
		slot,
		rootBase,
		enterStateSlot,
		exitRoots,
		rootCapacity,
		regional,
		valueRegions,
		ownCaptures,
		ownReceiver,
		ownLayout,
		incoming,
		frameSize,
		leavePolls,
	} = plan;

	const asm = target.machine(reach);
	const exceptionExit = asm.label();
	/** Where the function leaves with an exception that nothing in it answers any more. */
	const thrown = ir.generator ? asm.label() : exceptionExit;
	/** Where the returns that poll go while a collection waits. */
	const leavePoll = leavePolls.size > 0 ? asm.label() : -1;
	const returnsDouble = ir.signature?.returns === Type.number;
	const audits =
		process.env.MAL_VERIFY_LOOP_HOMES === "1" &&
		asm.generalWritesSince !== undefined &&
		(regional !== undefined || target.wordRegister !== undefined);
	let current = first;
	let currentVersion = first;
	const planAt = (block: number) =>
		(currentVersion === first ? regional?.[block] : undefined) ?? currentVersion;
	/** A fallthrough from strict equality already proved the kind of every unboxed argument. */
	const hasKindEntries = ir.callees.some(
		(callee) => callee.kind === "symbol" && callee.version !== undefined,
	);
	const comparedEntries = new Map<number, Label>();
	/**
	 * The guarded call that the code goes on with when a read hit a row that has its callee.
	 * With any other value the read goes to `unchecked`, or to `remembers` when the site at ROW
	 * gave it.
	 */
	let checkedCall: { call: number; unchecked: Label; remembers: Label } | undefined;
	/** The read of a RegExp's method that is left to the call of it: see `readsInRegExpCall`. */
	let readByRegExpCall = -1;
	/**
	 * The call that adds or removes the last element of the Array that the read before it found
	 * to have the realm's prototype. The read goes to `unchecked` with any other object, before
	 * the `texts` that the call takes are there. At `end`, where its code ends, CELL has the
	 * Array.
	 */
	let checkedMutation:
		| { end: number; unchecked: Label; texts: ReadonlyArray<number> }
		| undefined;
	/** The read of a method that is left to the call of it: see `readsInCall`. */
	let readByCall = -1;
	/** The same for the test before a copied body, which the code goes on with. */
	let checkedTest: { test: number; unchecked: Label; remembers: Label } | undefined;
	/** Per block: one more than the test for a function that only another one gets past, or 0. */
	let otherFunctions: Int32Array | undefined;
	/** The next operation behind which code of another version comes in. */
	let enteredAfter = Infinity;
	/** The branch that an operation before it already took. */
	let decided = -1;
	/** Marks the blocks that the current version has, when it doesn't have all of them. */
	let emittedBlocks: Uint8Array | undefined;
	/** The guards left for the operations after this one, once something asks for any. */
	let guards: number | undefined;
	/** The private reads of the current version that get one. */
	let guarded: ReadonlySet<number> | undefined;
	/** Whether the private read at `index` gets a guard. A version gets what earlier ones left. */
	const takesGuard = (index: number): boolean => {
		guards ??= Math.max(0, inputs.guards());
		guarded ??= firstPrivateAccesses(
			emittedBlocks === undefined
				? body.privateAccesses
				: body.privateAccesses.map((run) =>
						run.filter((read) => emittedBlocks![analysis.blockOf[read]!] === 1),
					),
			ir.position,
			guards,
			optional,
		);
		if (guards === 0 || !guarded.has(index)) return false;
		guards--;
		return true;
	};
	let blockLabels: Array<number> = [];
	/** The block emitted after the current one in the current version, or -1. */
	let following = -1;
	/** Where the loops of the current version have their poll and test, by header. */
	let rotated: Uint8Array | undefined;
	/** The loops of the current version that only poll at a `NextPoll`, by header. */
	let counted: Uint8Array | undefined;
	/** The branches of the current version that only choose between two values. */
	let choices = new Map<number, Choice>();
	let deferred: Array<{
		readonly handler: Label;
		readonly site: number;
		readonly label: Label | undefined;
		readonly code: () => void;
		readonly plan: Plan;
	}> = [];
	const exits: Array<ExitRequest> = [];
	/** Where an exception pending after the current block's helper calls goes. */
	let handler = exceptionExit;
	/** The operation whose code is being emitted. */
	let site = 0;
	let isLikelyString: ((value: number) => boolean) | undefined;
	/**
	 * The vector or context allocated by the last operation of the block that can collect,
	 * or -1. A store into it needs no barrier: it holds nothing yet, and no value is
	 * younger than it.
	 */
	let fresh = -1;
	let initializedCapturesEnd = -1;
	/** The module cells that this block found to have a value, or gave one. None loses it. */
	const initialized = new Set<number>();
	/** The module whose cells `cellsSlot` points at, or -1. */
	let cellsOf = -1;
	/** The last operation in the block that `readParameters` has taken care of. */
	let lastParameterRead = -1;
	const several = slotsOfSeveral(ir);
	/**
	 * What a named access left in CELL and T0 for the next one on the same object:
	 * see `openObject`. It lasts until some instruction follows that isn't known to keep them.
	 */
	let opened: Opened | undefined;
	/** Where code goes on that gave an instance its first fields: behind the `last` store. */
	let instance: { readonly last: number; readonly made: Label } | undefined;
	/** The update whose guarded store rejoins after its generic write. */
	let keptUpdate:
		| { readonly store: number; readonly delta: number; readonly done: Label }
		| undefined;
	/** The same per block that is only entered from a branch right after an access. */
	const openedIn = new Map<number, Opened>();

	/** The address of a row in the site section. */
	const siteAddress = (to: General, offset: number) => {
		asm.symbolAddress(to, SITE_SYMBOL);
		asm.addOffset64(to, to, offset);
	};
	/** The address of a site or key in the running isolate's state block. */
	const stateAddress = (to: General, offset: number) => {
		asm.addOffset64(to, stateBlock(to), offset);
	};
	/** The register with the address of the state block, which is `to` if none keeps it. */
	const stateBlock = (to: General): General => {
		if (stateHome !== undefined) return stateHome;
		if (keepsState) asm.loadFrame(to, stateSlot);
		else asm.addressFromVm(to, inputs.row, DefinitionField.state);
		return to;
	};
	/** The row of the last position that a call named, where the search for the next starts. */
	let shownRow = 0;
	const launcher = ir.name === ENTRY_LAUNCHER;
	const shownAt = (offset: number, constructs = false) => {
		shownRow = positionRow(inputs.positions, offset, Math.max(0, shownRow));
		return { entry: shownRow + 1, constructs };
	};
	const returns: Array<
		Pick<TakenExit, "shown" | "handler"> & {
			readonly dropsException: boolean;
		} & FrameCall & { readonly label: Label; readonly inLoop: boolean }
	> = [];
	/** What maps of the frame need besides the values, unless exact roots do without them. */
	const frameStores: FrameStores | undefined = options.preciseRoots
		? undefined
		: { offsets: [], sites: [] };
	const storedInFrame = (offset: number) => {
		if (frameStores === undefined || offset < vectorBase || offset >= slotBase) return;
		if (offset >= regionBase && offset < cellsSlot) return;
		frameStores.offsets.push(offset);
		frameStores.sites.push(site);
	};
	asm.onFrameStore = storedInFrame;
	/** The labels that only the position table may name, as where an exception returns to. */
	const landed = new Set<Label>();
	/**
	 * For the call of an exit, whose return address then tells a trace the position, and what it
	 * enters where to go with an exception.
	 */
	const returnOf = (
		{ shown, read, handler: to }: Pick<TakenExit, "shown" | "read" | "handler">,
		dropsException = false,
	): Label | undefined => {
		if (shown === undefined && (read === undefined || frameStores === undefined))
			return undefined;
		const label = asm.label();
		const inLoop =
			read !== undefined &&
			read >= 0 &&
			(analysis.loops?.innermost[analysis.blockOf[read >>> 1]!] ?? 0) !== 0;
		returns.push({
			shown,
			read,
			locations: current.location,
			site,
			handler: to,
			dropsException,
			label,
			inLoop,
		});
		return label;
	};
	/**
	 * Publishes the allocation's live values before the callee can collect.
	 * The copy area is private to the collector. No allocator home can be cleared
	 * by the shadow-stack walker or by a callee's register spills.
	 */
	const publishRoots = (read: number, site: ExitSite = {}) => {
		if (exitRoots === undefined) return;
		const { references, args, env } = exitRoots.at(read, site);
		let count = 0;
		const homes = new Set<number>();
		const copy = (reg: General) => {
			if (count >= rootCapacity)
				throw new Error(`${ir.name}: root map exceeds its frame`);
			asm.storeFrame(reg, rootBase + RootFrame.values + 8 * count++);
		};
		for (const { value, word, raw } of references) {
			let from: General = TAG;
			if (value < 0) asm.loadFrame(TAG, word);
			else {
				if (current.rep[value] !== BOXED) continue;
				// The value that it is of keeps the object, which doesn't move.
				if (isAddress(ir.op[value]!)) continue;
				// Its `SiteMethod` is live for as long, and has the same word.
				if (current.guesses && ir.op[value] === Op.MethodRead) continue;
				const at = current.location[value]!;
				const key = at === IN_SLOT ? slot(value) : -1 - at;
				if ((at < 0 && at !== IN_SLOT) || at >= DOUBLE_BASE || homes.has(key))
					throw new Error(`${ir.name}: v${value} has no unique tagged home at ${read}`);
				homes.add(key);
				if (at === IN_SLOT) asm.loadFrame(TAG, slot(value));
				else from = at;
			}
			if (raw) asm.boxPointerOrZero(TAG, from);
			copy(raw ? TAG : from);
		}
		if (args) {
			// The site may hold the arguments of its call in any other register.
			const none = asm.label();
			asm.loadFrame(TAG, argsSlot);
			asm.storeFrame(TAG, rootBase + RootFrame.args);
			asm.branchZero64(TAG, true, asm.near(none));
			asm.loadFrame(TAG, argcSlot);
			asm.bind(none);
			asm.storeFrame(TAG, rootBase + RootFrame.argc);
		} else asm.storeFrameZero(rootBase + RootFrame.argc);
		if (env) {
			asm.loadFrame(TAG, envSlot);
			asm.storeFrame(TAG, rootBase + RootFrame.env);
		} else asm.storeFrameZero(rootBase + RootFrame.env);
		asm.constant64(TAG, BigInt(count) << 32n);
		asm.storeFrame(TAG, rootBase + RootFrame.descriptorOffset);
		asm.frameAddress(TAG, rootBase);
		asm.store64(TAG, VM, VM_ROOT_FRAME_HEAD_OFFSET);
	};
	const unpublishRoots = () => {
		if (exitRoots === undefined) return;
		asm.loadFrame(TAG, rootBase + RootFrame.prev);
		asm.store64(TAG, VM, VM_ROOT_FRAME_HEAD_OFFSET);
	};
	const atPosition = (value: number, position: number): boolean => {
		const { rangeIndex, ranges } = live;
		for (let at = rangeIndex[value]!; at < rangeIndex[value + 1]!; at += 2) {
			if (ranges[at]! > position) return false;
			if (ranges[at + 1]! >= position) return true;
		}
		return false;
	};
	/** A miss can use the argument registers only after their live contents have slots. */
	const withMissHomes = (
		before: number,
		after: number,
		emit: (resume: () => void) => void,
	) => {
		const hot = current;
		const loop = hot.loop;
		if (loop === undefined) {
			emit(() => {});
			return;
		}
		for (const value of loop.homes.extraValues)
			if (atPosition(value, before)) asm.storeFrame(hot.location[value]!, slot(value));
		current = loop.cold;
		emit(() => {
			for (const value of loop.homes.extraValues)
				if (atPosition(value, after)) asm.loadFrame(hot.location[value]!, slot(value));
			current = hot;
		});
		current = hot;
	};
	/** The last helper or function called whose exception the code after it has yet to answer. */
	let unanswered: TakenExit | undefined;
	const requireAnswered = () => {
		if (unanswered !== undefined)
			throw new Error(
				`${ir.name}: v${site} ignores an exception of ${unanswered.symbol}`,
			);
	};
	/** Refuses code that answers an exception in another way than its exit describes. */
	const answer = (as: Exit["answer"]) => {
		if (unanswered === undefined || unanswered.exit.answer !== as)
			throw new Error(`${ir.name}: v${site} has no exception to ${as}`);
		unanswered = undefined;
	};
	const needsKept = (exit: Exit) =>
		exit.answer !== "leave" || ir.op[site + 1] === Op.Check
			? current.volatileAcross[site]!
			: 0;
	const requireEntry = (symbol: string, kept: number, preserving: boolean) => {
		if (kept === 0) return symbol;
		const entry = preserving ? keptEntry(symbol, kept, target.narrowEntries) : undefined;
		if (entry === undefined)
			throw new Error(
				`${ir.name}: v${site} (${OP_NAMES[ir.op[site]!]}) calls ${symbol} with live volatile registers`,
			);
		return entry;
	};
	/** What a trace shows of this function that is taken during the call of an exit. */
	const shownDuring = (
		{ traces }: Exit,
		{ taker, constructs, position }: ExitSite,
	): TakenExit["shown"] => {
		if (!traces || launcher || taker === "end") return undefined;
		return shownAt(
			position ?? (taker === "entry" ? ir.entry : ir.position[site]!),
			constructs,
		);
	};
	/** What an exit asks before the call of `symbol`. */
	const beginExit = (
		symbol: string,
		from: ExitSite = {},
		preserving = false,
		reused = 0,
	): TakenExit => {
		requireAnswered();
		if (current.loop !== undefined)
			throw new Error(`${ir.name}: regional v${site} calls ${symbol} outside a miss`);
		const exit = exitOf(symbol, { ir, index: site });
		const kept = from.kept ?? (from.taker === undefined ? needsKept(exit) : 0);
		const entry = requireEntry(symbol, kept | reused, preserving);
		const read = exitRead(ir, from.taker ?? site, symbol, exit);
		if (publishesRoots(exit)) publishRoots(read, from);
		const shown = shownDuring(exit, from);
		return {
			symbol: entry,
			exit,
			shown,
			read: exit.collects ? (from.taker === "end" ? LEAVING : read) : undefined,
			handler: from.enters === true && shown !== undefined ? landingOf(exit) : undefined,
		};
	};
	/** The current handler, for a callee that returns there instead of behind the exit. */
	const landingOf = (exit: Exit): Label => {
		if (exitRoots === undefined || !publishesRoots(exit)) {
			landed.add(handler);
			return handler;
		}
		const landing = asm.label();
		later(() => {
			asm.bind(landing);
			unpublishRoots();
			asm.jump(handler);
		});
		return landing;
	};
	const proofs: Array<number> = [];
	// A layout predicts an ordinary receiver. Keyed helpers also handle borrowed calls.
	let layoutReceiver = -1;
	if (hasFamilyFlag(ir, FamilyFlag.layouts)) {
		for (let index = 0; index < ir.length; index++) {
			if (ir.op[index] !== Op.Layout) continue;
			const receiver = ir.a[index]!;
			if (ir.op[receiver] === Op.This) layoutReceiver = receiver;
			if (!isKeptLayout(ir.names[ir.b[index]!]!)) proofs.push(index);
		}
	}
	const looks: Array<number> = [];
	if (ir.views !== undefined)
		for (let index = 0; index < ir.length; index++)
			if (ir.op[index] === Op.ViewLength && endsItself(ir, index)) looks.push(index);
	const isHeld = heldMethods(ir);
	const held = Array.from(isHeld ?? [], (is, value) => (is === 1 ? value : -1)).filter(
		(value) => value >= 0,
	);
	/** Has what still reads a `Layout`, a `MethodHeld` or a `ViewLength` go without it. */
	const endProof = (proof: number) => {
		const at = current.location[proof]!;
		if (at === NO_LOCATION || !liveAfter(live, proof, 2 * site)) return;
		if (at === IN_SLOT) asm.storeFrameZero(slot(proof));
		else asm.zero(at);
	};
	/**
	 * Takes away each `Layout` that is still to be read after a call that may have given an
	 * object other fields or put them elsewhere, and each look at a typed array, which that
	 * call may have taken the memory of.
	 */
	const endProofs = ({ symbol, exit }: TakenExit) => {
		if (exit.answer === "leave" || (!exit.reenters && !exit.writes)) return;
		// A store that leaves an object its layout can still change what others inherit.
		for (const value of held) endProof(value);
		for (const length of looks) endProof(length);
		if (symbol === HELPERS.storeField) return;
		for (const proof of proofs) endProof(proof);
	};
	/**
	 * The `Layout` right before the access at hand, whose look at the object is the one of that
	 * access too: where it fails, code goes to `failed`, and else `cell` has the object.
	 */
	let looked: { proof: number; failed: Label; cell: General } | undefined;
	/** The read whose `Layout` comes next, which it goes to `other` for with what no type covers. */
	let typedRead: { value: number; other: Label; isObject: boolean } | undefined;
	/**
	 * The last look for a `value` that no test of a class passes: zero, which a slot has while
	 * it is vacant, or null and undefined. The code from `offset` to `end` goes to `found` for
	 * that, which has nothing to go on with or goes on at `offset`.
	 */
	let ruledOut:
		| { value: number; offset: number; end: number; found: Label; isNullish: boolean }
		| undefined;
	/** Goes to `found` if `from` has null or undefined. Clobbers TAG. */
	const branchNullish = (from: General, found: Label) => {
		asm.constant64(TAG, Value.null);
		asm.sub64(TAG, from, TAG);
		asm.branch64Immediate("ls", TAG, 1, found);
	};
	/**
	 * Where a test for a class of `value`, which is in `from`, goes to for `miss`. What was
	 * ruled out right before fails it as well, so this is the only test unless it fails. With
	 * `losesTag` what is at `miss` has no use for TAG.
	 */
	const failing = (
		value: number,
		from: General,
		miss: Label,
		losesTag = false,
	): Label => {
		const last = ruledOut;
		if (
			last?.value !== value ||
			last.end !== asm.offset ||
			(last.isNullish && !losesTag) ||
			!asm.takeBack(last.offset)
		)
			return miss;
		ruledOut = undefined;
		const failed = asm.label();
		laterAt(failed, () => {
			if (last.isNullish) branchNullish(from, last.found);
			else asm.branchZero64(from, true, last.found);
			asm.jump(miss);
		});
		return failed;
	};
	/** What it asks after the call, for the site itself or for code that several share. */
	const endExit = (taken: TakenExit, isShared = false) => {
		if (publishesRoots(taken.exit)) unpublishRoots();
		if (!isShared) endProofs(taken);
		if (taken.exit.answer !== "none") unanswered = taken;
	};
	type FirstArgument = (to: General) => void;
	/**
	 * The last that a site does before it calls a helper, as both registers may be homes of
	 * values that other arguments still read. A preserving entry gets the first argument in RET
	 * and knows where the VM is, which leaves those homes to save.
	 */
	const writeCallArguments = (emit: FirstArgument | undefined, preserving = false) => {
		emit?.(preserving ? RET : ARG1);
		if (!preserving) asm.move64(ARG0, VM);
	};
	const callHelper = (
		symbol: string,
		firstArg?: FirstArgument,
		from?: ExitSite,
		reused = 0,
	) => {
		const taken = beginExit(symbol, from, true, reused);
		writeCallArguments(firstArg, symbol !== taken.symbol);
		asm.call(taken.symbol, returnOf(taken));
		endExit(taken);
	};
	/** Leaves the block after a call that always throws. */
	const leaveWithException = (to: number) => {
		answer("leave");
		asm.jump(to);
	};
	/** Branches to `to` when an exception is pending. Clobbers TAG. */
	const branchIfPending = (to: Label) =>
		asm.branchByteAt(VM, VM_COMPLETION_KIND_OFFSET, true, to);
	/** Leaves for the handler when an exception is pending and nobody went there. Clobbers TAG. */
	const checkException = () => {
		// Lowering ends a protected block only after operations that may throw, so an
		// exception it does not expect would skip the handler.
		if (!mayThrow(ir.op[site]!))
			throw new Error(`${ir.name}: v${site} tests for an exception it cannot throw`);
		const landed = unanswered?.handler !== undefined;
		answer("test");
		if (!landed) branchIfPending(handler);
	};
	/** Ends the function past its handlers unless the flag that a helper returned says that it goes on. */
	const leaveUnlessEntered = () => {
		answer("flag");
		asm.branchByte(RET, false, exceptionExit);
	};
	/**
	 * Code out of line that is the same at every site of its kind, emitted once behind
	 * the function's blocks and entered by a local call. A site passes what differs in
	 * registers that hold no allocated value, and goes on where the body returns, if it
	 * does.
	 *
	 * `named`, `element` and `string` call the runtime for a miss, where `exitIsShared` lets
	 * the site: it passes its row, position and operands and gets the result in RET. The
	 * first two leave for the exception exit themselves. A hit never gets here.
	 */
	const sharedBody = (helper: string) => ({
		helper,
		label: asm.label(),
		sites: 0,
		used: false,
		kept: 0,
	});
	const shared = {
		named: sharedBody(HELPERS.getNamed),
		element: sharedBody(HELPERS.getElement),
		string: sharedBody(HELPERS.string),
		uninitialized: sharedBody(HELPERS.throwUninitialized),
	};
	type SharedBody = typeof shared.named;
	/** Whether enough sites came before this code, which runs behind the blocks. */
	const isShared = ({ helper, sites }: SharedBody) =>
		sites >= SHARED_SITES &&
		exitIsShared(helper, {
			leavesFunction: handler === exceptionExit,
			preciseRoots: exitRoots !== undefined,
		});
	const callShared = (body: SharedBody, firstArg: FirstArgument | undefined) => {
		requireAnswered();
		if (current.loop !== undefined)
			throw new Error(`${ir.name}: regional v${site} calls a shared body outside a miss`);
		body.used = true;
		const exit = exitOf(body.helper);
		const kept = needsKept(exit);
		requireEntry(body.helper, kept, true);
		body.kept |= kept;
		const read = exitRead(ir, site, body.helper, exit);
		// The body's final entry depends on the union of its sites' live registers.
		firstArg?.(RET);
		asm.callLocal(
			body.label,
			returnOf({
				shown: shownDuring(exit, {}),
				handler: undefined,
				read: exit.collects ? read : undefined,
			}),
		);
		endProofs({ symbol: body.helper, exit, shown: undefined, handler: undefined });
	};
	/** A shared call of `helper`, during which a trace finds the site by where the body returns. */
	const emitSharedCall = (
		{ label, helper, kept }: SharedBody,
		passOperands: (first: General) => void,
	) => {
		requireAnswered();
		asm.bind(label);
		const exit = exitOf(helper);
		const entry = requireEntry(helper, kept, true);
		const preserving = entry !== helper;
		asm.beginShared();
		passOperands(RET);
		if (!preserving) writeCallArguments((to) => asm.move64(to, RET));
		asm.callFromShared(entry);
		endExit({ symbol: helper, exit, shown: undefined, handler: undefined }, true);
		if (exit.answer === "leave") {
			answer("leave");
			asm.leaveShared(exceptionExit);
			return;
		}
		if (exit.answer !== "none") {
			answer("test");
			// The exit follows the shared bodies, whatever the size of the function.
			asm.leaveSharedUnlessZero(VM_COMPLETION_KIND_OFFSET, asm.near(exceptionExit));
		}
		asm.returnFromShared();
	};
	/** Runs a body that the sites of every function share, and goes on here. */
	const callBody = (name: keyof typeof SHARED_BODIES) => {
		if (current.loop !== undefined)
			throw new Error(`${ir.name}: regional v${site} calls ${name} outside a miss`);
		if (target.sharedCode) asm.call(SHARED_CODE[name]);
		else SHARED_BODIES[name](asm, { ...target, realms });
	};
	const emitSharedBodies = () => {
		if (shared.named.used)
			// In: RET the receiver, ARG2 the row of the name and its site.
			emitSharedCall(shared.named, () => {
				const block = stateBlock(TAG);
				asm.constant32(ARG3, SITE_SIZE);
				asm.multiply32(ARG3, ARG2, ARG3);
				asm.add64(ARG3, block, ARG3);
				siteAddress(TAG, 0);
				asm.add64Shifted(ARG2, TAG, ARG2, Math.log2(NAME_SIZE));
			});
		if (shared.element.used)
			// In: RET the receiver, ARG2 the key, ARG4 where the state of the site is.
			emitSharedCall(shared.element, () => {
				asm.add64(ARG3, stateBlock(ARG3), ARG4);
			});
		if (shared.string.used)
			// In: RET which of the distinct strings.
			emitSharedCall(shared.string, (first) => {
				stateAddress(ARG2, sites.strings.state);
				siteAddress(TAG, sites.strings.offset);
				asm.add64Shifted(ARG2, ARG2, first, Math.log2(KEY_SIZE));
				asm.add64Shifted(first, TAG, first, Math.log2(NAME_SIZE));
			});
		if (shared.uninitialized.used)
			// In: RET the name.
			emitSharedCall(shared.uninitialized, () => {});
	};
	/** Emits `code` after the current version's blocks, for the same operation and handler. */
	const later = (code: () => void) => {
		deferred.push({ handler, site, label: undefined, code, plan: current });
	};
	/**
	 * The same for the code at `label`, unless nothing goes there. Another label that it binds
	 * has to be one that only this code goes to.
	 */
	const laterAt = (label: Label, code: () => void) => {
		deferred.push({ handler, site, label, code, plan: current });
	};
	/**
	 * Emits the operation at `index` as part of another one. What a call saves and shows
	 * follows from the operation, and the method of a call is only live until that call.
	 */
	const emitAt = (index: number, emit: (index: number) => void) => {
		const own = site;
		site = index;
		asm.reserveWordScratch?.(reservesWord(ir, site));
		emit(index);
		site = own;
		asm.reserveWordScratch?.(reservesWord(ir, site));
	};
	const emitDeferred = () => {
		for (let emitted = true; emitted;) {
			emitted = false;
			const pending = deferred;
			deferred = [];
			for (const entry of pending) {
				if (entry.label !== undefined) {
					// What is still to come may go there.
					if (!asm.isUsed(entry.label) && !landed.has(entry.label)) {
						deferred.push(entry);
						continue;
					}
					asm.bind(entry.label);
				}
				emitted = true;
				({ handler, site } = entry);
				current = entry.plan;
				asm.reserveWordScratch?.(reservesWord(ir, site));
				entry.code();
				requireAnswered();
			}
		}
		deferred = [];
		current = currentVersion;
	};

	const constantBoxed = (index: number): bigint => {
		switch (ir.op[index]) {
			case Op.Number:
				return boxNumber(ir.constants[ir.a[index]!]!);
			case Op.Boolean:
				return ir.a[index] === 1 ? Value.true : Value.false;
			case Op.Null:
				return Value.null;
			default:
				return Value.undefined;
		}
	};
	const constantNumber = (index: number): number => {
		switch (ir.op[index]) {
			case Op.Number:
				return ir.constants[ir.a[index]!]!;
			case Op.Boolean:
				return ir.a[index] === 1 ? 1 : 0;
			case Op.Null:
				return 0;
			default:
				return Number.NaN;
		}
	};

	const locationOf = (value: number) => current.location[value]!;
	/** What a value can be where the operation being emitted reads it. */
	const kindsHere = (value: number) => kindsAt(analysis, current.types, value, site);
	/** Whether a read tells the calls that they have a method that nothing can replace. */
	const findsKnownMethod = (read: number): boolean =>
		stringReads.has(read) ||
		arrayReads.has(read) ||
		viewReads.has(read) ||
		collectionReads.has(read);
	/** Kinds can describe JavaScript results even when a template carries an internal word. */
	const boxedKindsHere = (value: number): number => {
		if (current.rep[value] !== BOXED) return 0;
		switch (ir.op[value]) {
			case Op.Phi:
			case Op.Restore:
			case Op.CaptureRead:
			case Op.ClosureRead:
			case Op.Captures:
			case Op.OwnCaptures:
			case Op.Invocation:
			case Op.FieldSlot:
			case Op.Fields:
			case Op.SiteShape:
			case Op.MethodHome:
			case Op.ViewBase:
			case Op.ViewLength:
			case Op.Cell:
			case Op.Layout:
				return 0;
			case Op.AccessorRead:
				return 0;
			case Op.GetNamed:
				if (ir.c[value]! < 0 || findsKnownMethod(value)) return 0;
				break;
			case Op.Runtime: {
				const name = RUNTIME[ir.a[value]!]!.name;
				if (
					name === "rawContext" ||
					name === "derivedReturn" ||
					name === "newContext" ||
					name === "forInKeys" ||
					ITERATOR_STEPS.has(ir.a[value]!) ||
					body.iterators.has(value)
				)
					return 0;
				break;
			}
		}
		return argumentsIn.of.has(value) ? 0 : kindsHere(value);
	};
	const alreadyHeap = (value: number) => {
		const kinds = boxedKindsHere(value);
		return (
			kinds !== 0 &&
			(kinds & ~(Type.object | Type.string | Type.bigint | Type.symbol)) === 0
		);
	};
	const alreadyInt32Word = (value: number) =>
		(current.rep[value] === INT32 && current.wrapped[value] !== 1) ||
		literalInt32(value) !== undefined ||
		isResumeCode(ir, value) ||
		ir.op[value] === Op.CodeUnit ||
		ir.op[value] === Op.OnlyUnit ||
		ir.op[value] === Op.Int32Of;
	const requireInt32Word = (value: number, from: General, miss: Label) => {
		if (!alreadyInt32Word(value))
			asm.branchInt32(from, false, failing(value, from, miss));
	};
	/** `cell` = the cell of the string `value`, which is in `from`. Clobbers TAG. */
	const openString = (cell: General, value: number, from: General, miss: Label) => {
		if (boxedKindsHere(value) !== Type.string) {
			const other = failing(value, from, miss);
			// Where an argument register is a temporary as well, both can be the same.
			if (cell !== from) {
				asm.takeClass(cell, from, STRING_CLASS, other);
				return;
			}
			asm.branchClass(from, STRING_CLASS, false, other);
		}
		asm.payload(cell, from);
	};
	const requireNumber = (value: number, from: General, miss: Label) => {
		if (boxedKindsHere(value) !== Type.number) asm.branchUnlessNumber(from, miss);
	};

	const isNumber = (value: number) => kindsHere(value) === Type.number;
	/**
	 * Whether the value is a Number here but may be something else elsewhere, for which it is
	 * boxed.
	 */
	const isNumberOnlyHere = (value: number) =>
		current.types[value] !== Type.number && isNumber(value);
	/** `isNumber`, or whether the operation can't run because the value would have no kind left. */
	const isNumberOrNone = (value: number) => (kindsHere(value) & ~Type.number) === 0;
	/** Whether the value is an int32 in this version: a speculated one or a constant. */
	const isInt32 = (value: number) => current.integers[value] === Integer.int32;
	/** Whether the value is an integer in a general register, or a constant that can be. */
	const isInteger = (value: number) => current.integers[value] !== Integer.none;
	/** Whether the value is an integer that may be past an int32. */
	const isWide = (value: number) => current.integers[value] === Integer.wide;
	/** The register whose low half holds that of a value `isInteger` accepts. */
	const readInt = (value: number, temp: General): General => {
		if (ir.op[value] === Op.Number) {
			asm.constant32(temp, constantNumber(value) | 0);
			return temp;
		}
		const at = locationOf(value);
		if (at >= 0) return at;
		if (current.rep[value] === INT32) asm.loadFrame32(temp, slot(value));
		else asm.loadFrame(temp, slot(value));
		return temp;
	};
	/** The register with an int64 for a value that `isInteger` accepts. */
	const readWide = (value: number, temp: General): General => {
		if (ir.op[value] === Op.Number) {
			asm.constant64(temp, BigInt(constantNumber(value)));
			return temp;
		}
		const from = readInt(value, temp);
		if (current.rep[value] === WIDE) return from;
		if (current.wrapped[value] === 1) asm.move32(temp, from);
		else asm.signExtend64(temp, from);
		return temp;
	};
	const intToDouble = (to: Double, value: number, from: General) => {
		if (current.rep[value] === WIDE) asm.int64ToDouble(to, from);
		else if (current.wrapped[value] === 1) asm.uint32ToDouble(to, from);
		else asm.int32ToDouble(to, from);
	};
	/** What `clearHalves` says of the version with these representations. */
	let clear: { readonly rep: Uint8Array; readonly halves: Uint8Array } | undefined;
	const hasClearHalf = (value: number): boolean => {
		const { rep } = current;
		if (clear?.rep !== rep) {
			const holds = {
				boxed: (value: number) => rep[value] === BOXED,
				int32: (value: number) => rep[value] === INT32,
			};
			clear = { rep, halves: clearHalves(ir, holds, analysis.phis) };
		}
		return clear.halves[value] === 1;
	};
	/** `to` = the box of an integer held in `from`. Clobbers TAG, and D3 when it may be past an int32. */
	const boxInt = (to: General, value: number, from: General, temp = D3) => {
		if (current.rep[value] === INT32 && current.wrapped[value] !== 1) {
			if (hasClearHalf(value)) asm.tagInt32(to, from);
			else asm.boxInt32(to, from);
		} else {
			intToDouble(temp, value, from);
			asm.box(to, temp);
		}
	};
	/** The register holding the boxed value, `temp` when it is not already in one. */
	const readBoxed = (value: number, temp: General, doubleTemp = D3): General => {
		if (isConstant(ir.op[value]!)) {
			asm.constant64(temp, constantBoxed(value));
			return temp;
		}
		const at = locationOf(value);
		if (current.rep[value] === BOXED) {
			if (at >= 0) return at;
			asm.loadFrame(temp, slot(value));
			return temp;
		}
		if (current.rep[value] !== DOUBLE) {
			boxInt(temp, value, readInt(value, temp), doubleTemp);
			return temp;
		}
		let from: Double;
		if (at >= DOUBLE_BASE) from = at - DOUBLE_BASE;
		else {
			asm.loadFrameDouble(SLOT_DOUBLE, slot(value));
			from = SLOT_DOUBLE;
		}
		asm.box(temp, from);
		return temp;
	};
	/** The double register holding a value known to be a Number. */
	const readDouble = (value: number, temp: Double, general = T1): Double => {
		if (isConstant(ir.op[value]!)) {
			asm.constantDouble(temp, constantNumber(value));
			return temp;
		}
		const at = locationOf(value);
		if (current.rep[value] === DOUBLE) {
			if (at >= DOUBLE_BASE) return at - DOUBLE_BASE;
			asm.loadFrameDouble(temp, slot(value));
			return temp;
		}
		if (current.rep[value] !== BOXED) {
			intToDouble(temp, value, readInt(value, general));
			return temp;
		}
		asm.unbox(temp, readBoxed(value, general));
		return temp;
	};
	/** As `readDouble` when the value is a Number; otherwise branches to `notNumber`. */
	const readNumber = (
		value: number,
		temp: Double,
		notNumber: number,
		general: General,
	): Double => {
		if (isNumber(value)) return readDouble(value, temp, general);
		const from = readBoxed(value, general);
		asm.unbox(temp, from, notNumber);
		return temp;
	};

	/**
	 * The register holding a `CodeUnit`, the unit or -1. Nothing reads one as a Number, so it
	 * is never kept as a double, and a boxed int32's low word is the int32 itself.
	 */
	const readUnit = (value: number, temp: General): General => {
		if (current.rep[value] === DOUBLE)
			throw new Error(`${ir.name}: v${value} is a double`);
		return current.rep[value] === INT32 ? readInt(value, temp) : readBoxed(value, temp);
	};
	/** The register a general result is computed in, before `commitGeneral`. */
	const defGeneral = (value: number): General => {
		const at = locationOf(value);
		return at >= 0 && at < DOUBLE_BASE ? at : T0;
	};
	const commitGeneral = (value: number, reg: General) => {
		const at = locationOf(value);
		if (at === IN_SLOT) asm.storeFrame(reg, slot(value));
		else if (at >= 0) asm.move64(at, reg);
	};
	const defDouble = (value: number): Double => {
		const at = locationOf(value);
		return at >= DOUBLE_BASE ? at - DOUBLE_BASE : D0;
	};
	const commitDouble = (value: number, reg: Double) => {
		const at = locationOf(value);
		if (at === IN_SLOT) asm.storeFrameDouble(reg, slot(value));
		else if (at >= DOUBLE_BASE) asm.moveDouble(at - DOUBLE_BASE, reg);
	};
	/** Stores a boxed result; a Number held unboxed is unboxed on the way. */
	const resultBoxed = (value: number, from: General) => {
		if (locationOf(value) === NO_LOCATION) return;
		if (isInteger(value)) throw new Error(`${ir.name}: v${value} is an integer`);
		if (current.rep[value] === DOUBLE) {
			const to = defDouble(value);
			asm.unbox(to, from);
			commitDouble(value, to);
		} else commitGeneral(value, from);
	};
	/** Loads a boxed result, into its own register when it has one. */
	const loadResult = (value: number, base: General, offset: number) => {
		const at = locationOf(value);
		const own = current.rep[value] !== DOUBLE && at >= 0 && at < DOUBLE_BASE;
		const to = own ? at : LOADED;
		asm.load64(to, base, offset);
		resultBoxed(value, to);
	};
	const resultDouble = (value: number, from: Double) => {
		if (locationOf(value) === NO_LOCATION) return;
		if (isInteger(value)) throw new Error(`${ir.name}: v${value} is an integer`);
		if (current.rep[value] === DOUBLE) commitDouble(value, from);
		else {
			const to = defGeneral(value);
			asm.box(to, from);
			commitGeneral(value, to);
		}
	};
	const emitStringConversion = (index: number, input: number, keepNumber: boolean) => {
		const from = readBoxed(input, T0);
		const type = kindsHere(input);
		if (
			type === Type.string ||
			(keepNumber && (type & ~(Type.string | Type.number)) === 0)
		) {
			resultBoxed(index, from);
			return;
		}
		const slow = asm.label();
		const done = asm.label();
		if (keepNumber) {
			const ready = asm.label();
			asm.branchClass(from, STRING_CLASS, true, ready);
			asm.branchUnlessNumber(from, slow);
			asm.bind(ready);
		} else asm.branchClass(from, STRING_CLASS, false, slow);
		resultBoxed(index, from);
		asm.bind(done);
		laterAt(slow, () => {
			callHelper(HELPERS.toString, (to) => asm.move64(to, from));
			resultBoxed(index, RET);
			checkException();
			asm.jump(done);
		});
	};
	/** The frame offset of an entry of the vector that a call or helper reads from memory. */
	const vectorWord = (entry: number) => vectorBase + entry * 8;
	/** For the map of the next call: its callee may collect once it stored these fields. */
	const keepFurtherFields = (count: number) => {
		for (let entry = 0; entry < count; entry++) storedInFrame(vectorWord(entry));
	};
	/** Puts a boxed value in a register that the caller names, such as an argument's. */
	const readInto = (to: General, value: number, doubleTemp = D3) =>
		asm.move64(to, readBoxed(value, to, doubleTemp));
	/** RET = the string at `index`, which its site doesn't have yet. */
	const internString = (index: number) => {
		const offset = sites.offsets.get(index)!;
		if (isShared(shared.string)) {
			callShared(shared.string, (to) =>
				asm.constant32(to, (offset - sites.strings.offset) / NAME_SIZE),
			);
			return;
		}
		stateAddress(ARG2, sites.state.get(index)!);
		callHelper(HELPERS.string, (to) => siteAddress(to, offset));
	};
	/** The string of a literal, which the state of its site keeps from the first time on. */
	const emitText = (index: number) => {
		if (body.messageNames.has(index)) return;
		const key = sites.state.get(index)!;
		const slow = asm.label();
		const done = asm.label();
		const to = defGeneral(index);
		if (key <= target.reach.word) {
			asm.load64(to, stateBlock(T1), key);
		} else {
			stateAddress(T1, key);
			asm.load64(to, T1, 0);
		}
		asm.branch64Immediate("eq", to, 0, slow);
		commitGeneral(index, to);
		asm.bind(done);
		shared.string.sites++;
		laterAt(slow, () => {
			internString(index);
			resultBoxed(index, RET);
			asm.jump(done);
		});
	};
	const storeArguments = (start: number, count: number) => {
		for (let entry = 0; entry < count; entry++)
			asm.storeFrame(readBoxed(ir.operands[start + entry]!, T0), vectorWord(entry));
	};

	/** The frame offset of a word of an iterator record that is in the frame. */
	const recordWord = (record: number, word: number) =>
		regionBase + regions.get(record)! + word * 8;
	/** Where the elements of each value are, in the fast versions of the loops over it. */
	let elementsOf: Map<number, Array<number>> | undefined;
	/**
	 * What the frame still has of the iterable of a record once the operation at `index`, the
	 * last that could need it, is done: that value and where its elements are, unless something
	 * else took its home since. The fast version of a loop reads both all along.
	 */
	const leftBehind = (record: number, index: number): ReadonlyArray<number> => {
		const iterable = ir.operands[ir.b[record]!]!;
		if (elementsOf === undefined) {
			elementsOf = new Map();
			for (let base = 0; base < ir.length; base++) {
				if (ir.op[base] !== Op.ViewBase) continue;
				const known = elementsOf.get(ir.a[base]!);
				if (known === undefined) elementsOf.set(ir.a[base]!, [base]);
				else known.push(base);
			}
		}
		const after = liveAcross(2 * index + 1);
		const isLeft = (value: number) => {
			const at = locationOf(value);
			if (at === NO_LOCATION || at >= DOUBLE_BASE) return false;
			const isHome = (other: number) =>
				locationOf(other) === at && (at !== IN_SLOT || slot(other) === slot(value));
			return !after.some(isHome);
		};
		const left = (elementsOf.get(iterable) ?? []).filter(isLeft);
		if (live.end[iterable]! > 2 * record && isLeft(iterable)) left.push(iterable);
		return left;
	};
	/**
	 * A loop that ended lets go of what it went over. A callee saves the registers of its
	 * callers without a look at what they still need, so what was `left` behind in one would
	 * keep the iterable alive for as long as the frame.
	 */
	const forgetIterable = (left: ReadonlyArray<number>) => {
		const kept = left.filter((value) => locationOf(value) >= 0);
		if (kept.length > 0) asm.constant64(WORD, Value.undefined);
		for (const value of kept) commitGeneral(value, WORD);
	};
	const recordAddress = (to: General, record: number) =>
		asm.frameAddress(to, recordWord(record, 0));
	/** With `leaves` the result goes to the version that takes any, as the one of a failed guess. */
	const callRuntime = (
		index: number,
		code: number,
		start: number,
		count: number,
		leaves = false,
		isStored = false,
		readsMethod = false,
	) => {
		const { symbol, passes } = nativeCall(code);
		const pass = (to: General, argument: number) => {
			const value = ir.operands[start + argument]!;
			if (readsMethod && argument === 0) asm.constant64(to, Value.empty);
			else if (body.iterators.has(value)) recordAddress(to, value);
			else readInto(to, value);
		};
		let firstArg: FirstArgument | undefined;
		if (passes === "arguments") {
			if (count > 0) firstArg = (to) => pass(to, 0);
			for (let argument = 1; argument < count; argument++)
				pass(ARGS[argument + 1]!, argument);
		} else {
			if (!isStored) storeArguments(start, count);
			firstArg = (to) => asm.constant32(to, code);
			asm.frameAddress(ARG2, vectorBase);
			asm.constant32(ARG3, count);
		}
		if (code === ENUMERATED_READ) {
			if (count === 3) asm.constant64(ARG4, Value.undefined);
			stateAddress(ARG5, sites.state.get(index)!);
		}
		callHelper(symbol, firstArg);
		if (leaves) {
			checkException();
			exitTo(generic, index, RET);
			return;
		}
		// The low word of a boxed int32 is the int32.
		if (current.rep[index] === INT32) commitGeneral(index, RET);
		else resultBoxed(index, RET);
		if (unanswered !== undefined) checkException();
	};

	/** Where capture `slot` is in its vector. */
	const captureOffset = (slot: number) => {
		const offset = CAPTURE_SLOTS_OFFSET + slot * 8;
		if (offset <= target.reach.word) return offset;
		throw new CodegenLimit(
			`unsupported capture vector of ${slot + 1} slots`,
			ir.position[0] ?? 0,
		);
	};

	// Both scope contexts and capture vectors have atomic MalEnv slots. The mutator
	// owns the SATB flag, so no collection can start between this check and the store.
	// Other threads read a slot only while the collector marks, so the store has nothing to order.
	// `remembers` says whether the value may be a reference, which an old owner has to tell of.
	const storeCapture = (
		owner: General,
		value: General,
		slot: number,
		slow: number,
		remembers: boolean,
	) => {
		const store = asm.label();
		requireNoMarking(slow);
		if (remembers) {
			asm.load8(TAG, owner, HEAP_MARK_OFFSET);
			asm.branchTest32(TAG, HEAP_OLD, false, store);
			asm.load8(TAG, owner, HEAP_DIRTY_OFFSET);
			asm.branch32Immediate("eq", TAG, HEAP_REMEMBERED, store);
			asm.branch64Constant("lo", value, Value.heapLow, TAG, store);
			asm.payload(TAG, value);
			asm.load8(TAG, TAG, HEAP_MARK_OFFSET);
			asm.branchTest32(TAG, HEAP_OLD, false, slow);
		}
		asm.bind(store);
		asm.store64(value, owner, captureOffset(slot));
	};

	const slowCaptureStore = (
		owner: number,
		value: number,
		slot: number,
		boxed: boolean,
	) => {
		readInto(ARG3, value);
		asm.constant32(ARG2, slot);
		callHelper(HELPERS.captureStore, (to) => {
			const env = readBoxed(owner, to);
			if (boxed) asm.payload(to, env);
			else asm.move64(to, env);
		});
	};

	/** Stores into `slot` of the vector or context `env`, which `owner` points at. */
	const storeEnvironment = (
		env: number,
		owner: General,
		value: number,
		slot: number,
		boxed: boolean,
	) => {
		const item = readBoxed(value, T2);
		if (env === fresh) {
			asm.storeRelease64(item, owner, captureOffset(slot));
			return;
		}
		const slow = asm.label();
		const done = asm.label();
		storeCapture(owner, item, slot, slow, mayBeHeap(value));
		asm.bind(done);
		laterAt(slow, () => {
			slowCaptureStore(env, value, slot, boxed);
			asm.jump(done);
		});
	};

	/**
	 * Goes to one of two blocks. `branch` leaves for a label when the test holds or when it
	 * doesn't, and falls through otherwise, into the block that follows if that is a target.
	 */
	const decide = (
		{ truthy, falsy, next }: BranchTargets,
		branch: (holds: boolean, to: Label) => void,
	) => {
		if (truthy === next) branch(false, falsy);
		else {
			branch(true, truthy);
			if (falsy !== next) asm.jump(falsy);
		}
	};

	const branchTargets = (branch: number): BranchTargets => ({
		truthy: edgeLabel(ir.b[branch]!),
		falsy: edgeLabel(ir.c[branch]!),
		next: following >= 0 ? blockLabels[following] : undefined,
	});

	/** The helper's result is a boxed boolean once its exception check passes. */
	const branchOnBoolean = (targets: BranchTargets) =>
		decide(targets, (holds, to) => asm.branchTest32(RET, 1, holds, to));

	/**
	 * The comparison with an integer that is all the length that `index` reads is for, when
	 * the branch on it is next, as for the test of most loops. Undefined for any other use.
	 */
	const comparisonOfLength = (index: number): LengthTest | undefined => {
		const { userStart } = analysis.uses;
		if (userStart[index + 1]! - userStart[index]! !== 1) return undefined;
		// A constant takes no code where it is.
		let test = index + 1;
		while (ir.op[test] === Op.Number) test++;
		const compares = isComparison(ir.op[test]!) || ir.op[test] === Op.CountsBelow;
		if (body.fused[test] !== 1 || !compares) return undefined;
		const [a, b] = [ir.a[test]!, ir.b[test]!];
		const other = a === index ? b : b === index ? a : -1;
		return other >= 0 && isInt32(other) ? { test, other } : undefined;
	};

	/** Whether a length is only the limit of a count, which asks the guard's when it needs it. */
	const isOnlyLimit = (index: number): boolean => {
		const { userStart, users } = analysis.uses;
		const test = users[userStart[index]!]!;
		return userStart[index + 1]! - userStart[index]! === 1 && countsToPoll(test);
	};

	/** Branches on an already proved length in place of the branch on its comparison. */
	const branchOnLength = (
		{ test, other }: LengthTest,
		targets: BranchTargets,
		length?: number,
	) => {
		const relation = RELATIONS[ir.op[test]!]!;
		const constant = ir.op[other] === Op.Number ? constantNumber(other) : -1;
		const inFrame = length !== undefined && locationOf(length) === IN_SLOT;
		const lengthRegister =
			length === undefined || (inFrame && asm.branchFrame !== undefined)
				? LOADED
				: readInt(length, LOADED);
		decide(targets, (holds, to) => {
			const wanted = holds ? relation : INVERSE[relation];
			if (inFrame && asm.branchFrame !== undefined) {
				const relation = ir.a[test] === other ? wanted : SWAPPED[wanted];
				asm.branchFrame(relation, 32, readInt(other, T0), slot(length), to);
			} else if (ir.a[test] === other)
				asm.branch32(wanted, readInt(other, T0), lengthRegister, to);
			else if (constant >= 0 && constant <= target.immediates)
				asm.branch32Immediate(wanted, lengthRegister, constant, to);
			else asm.branch32(wanted, lengthRegister, readInt(other, T0), to);
		});
		decided = test + 1;
	};

	/** Whether the program reads or writes a property of `value`, so that it expects an object. */
	const isUsedAsObject = (value: number) => {
		const { userStart, users } = analysis.uses;
		for (let use = userStart[value]!; use < userStart[value + 1]!; use++) {
			const user = users[use]!;
			if (PROPERTY_ACCESSES.has(ir.op[user]!) && ir.a[user] === value) return true;
		}
		return false;
	};
	/** Branches on ToBoolean of a value, which takes a test per type that it may have. */
	const truthiness = (value: number, targets: BranchTargets) => {
		if (ir.op[value] === Op.Fields) {
			const fields = readBoxed(value, T0);
			decide(targets, (holds, to) => asm.branchZero64(fields, !holds, to));
			return;
		}
		const { truthy, falsy, next } = targets;
		const jumpTruthy = () => {
			if (truthy !== next) asm.jump(truthy);
		};
		if (current.rep[value] === INT32) {
			const from = readInt(value, T0);
			decide(targets, (holds, to) =>
				asm.branch32Immediate(holds ? "ne" : "eq", from, 0, to),
			);
			return;
		}
		if (current.rep[value] === WIDE) {
			const from = readInt(value, T0);
			decide(targets, (holds, to) => asm.branchZero64(from, !holds, to));
			return;
		}
		if (current.rep[value] === DOUBLE || (isNumber(value) && !isNumberOnlyHere(value))) {
			asm.branchDoubleFalsy(readDouble(value, D0), falsy);
			jumpTruthy();
			return;
		}
		const from = readBoxed(value, T0);
		/** The types that no test has ruled out yet. */
		let types = kindsHere(value);
		const least = BigInt(Value.objectClass) << 48n;
		if (
			types !== Type.object &&
			(types & Type.object) !== 0 &&
			(types & ~(Type.object | NULLISH)) === 0
		) {
			// Objects have the highest words.
			decide(targets, (holds, to) =>
				asm.branch64Constant(holds ? "hs" : "lo", from, least, TAG, to),
			);
			return;
		}
		let left = types & ~(NULLISH | Type.boolean);
		if (types === Type.boolean) {
			decide(targets, (holds, to) => asm.branchTest32(from, 1, holds, to));
			return;
		}
		if (
			(types & Type.object) !== 0 &&
			(left & ~(Type.symbol | Type.object)) !== 0 &&
			isUsedAsObject(value)
		) {
			asm.branch64Constant("hs", from, least, TAG, truthy);
			types &= ~Type.object;
			left &= ~Type.object;
		}
		if (left !== types) {
			// Null, undefined and false are next to each other, and most values that a program
			// asks this about are one of them or true.
			asm.constant64(TAG, Value.null);
			asm.sub64(T1, from, TAG);
			const hasBoolean = (types & Type.boolean) !== 0;
			const last = Number((hasBoolean ? Value.false : Value.undefined) - Value.null);
			if ((left & ~(Type.symbol | Type.object)) === 0) {
				decide(targets, (holds, to) =>
					asm.branch64Immediate(holds ? "hi" : "ls", T1, last, to),
				);
				return;
			}
			asm.branch64Immediate("ls", T1, last, falsy);
			// True needs its own branch when a later test would inspect it as a different type.
			if (hasBoolean)
				asm.branch64Immediate("eq", T1, Number(Value.true - Value.null), truthy);
		}
		if ((left & Type.object) !== 0 && left !== Type.object)
			asm.branch64Constant("hs", from, least, TAG, truthy);
		left &= ~Type.object;
		if ((left & Type.number) !== 0) {
			left &= ~Type.number;
			const notInt32 = asm.label();
			// What is left may be told apart by the class that this leaves in TAG.
			if (left === 0) asm.branchInt32(from, false, notInt32);
			else asm.branchClass(from, INT32_CLASS, false, notInt32);
			asm.branch32Immediate("eq", from, 0, falsy);
			asm.jump(truthy);
			asm.bind(notInt32);
			const heap = asm.label();
			if (left !== 0) asm.branch32Immediate("hs", TAG, STRING_CLASS, heap);
			// The int32 arm already branched away, so the remaining Number is in IEEE bits.
			asm.bitsToDouble(D0, from);
			asm.branchDoubleFalsy(D0, falsy);
			if (left === 0) {
				jumpTruthy();
				return;
			}
			asm.jump(truthy);
			asm.bind(heap);
		}
		if ((left & Type.symbol) !== 0) {
			left &= ~Type.symbol;
			if (left !== 0) {
				// The heap edge of the numeric dispatch already carries this word's class.
				if ((types & Type.number) !== 0) asm.branchOtherClass(SYMBOL_CLASS, true, truthy);
				else asm.branchClass(from, SYMBOL_CLASS, true, truthy);
			}
		}
		if (left === 0) {
			jumpTruthy();
			return;
		}
		// The length of a string and the sign of a BigInt are the same word of their cells.
		asm.payload(T1, from);
		asm.load32(T1, T1, STRING_LENGTH_OFFSET);
		decide(targets, (holds, to) => asm.branch32Immediate(holds ? "ne" : "eq", T1, 0, to));
	};

	/**
	 * The out-of-line path every binary operator shares: box both operands, apply
	 * the operator with the complete language semantics and continue at `done`.
	 */
	const binarySlowPath = (index: number, slow: number, done: number) => {
		laterAt(slow, () => {
			readInto(ARG2, ir.a[index]!);
			if (keepsBigInt(ir, index)) {
				const code = ir.c[index] === 1 ? UnaryCode.increment : UnaryCode.decrement;
				callHelper(HELPERS.unary, (to) => asm.constant32(to, code));
			} else {
				readInto(ARG3, ir.b[index]!);
				callHelper(HELPERS.binary, (to) =>
					asm.constant32(to, BINARY_CODES[ir.op[index]!]!),
				);
			}
			checkException();
			resultBoxed(index, RET);
			asm.jump(done);
		});
	};

	/** A Number literal that can be used without coercion or a class test. */
	const numericLiteral = (value: number) =>
		ir.op[value] === Op.Number ? constantNumber(value) : undefined;
	const literalInt32 = (value: number) => {
		const literal = numericLiteral(value);
		return literal !== undefined && (literal | 0) === literal && !Object.is(literal, -0)
			? literal
			: undefined;
	};
	const int32Immediate = (value: number, op: number) => {
		const literal = literalInt32(value);
		if (literal === undefined) return undefined;
		if (op === Op.Mul)
			return Math.abs(literal) <= target.int32Immediates.factor ? literal : undefined;
		return literal >= target.int32Immediates.min && literal <= target.immediates
			? literal
			: undefined;
	};
	/** Prefer a constant on the right, reversing the comparison when its operands swap. */
	const int32Right = (a: number, b: number, op: number) =>
		op !== Op.Sub &&
		op !== Op.Mod &&
		int32Immediate(b, op) === undefined &&
		int32Immediate(a, op) !== undefined
			? a
			: b;
	const readInt32Operand = (value: number, temp: General, notInt32?: Label): General => {
		if (
			notInt32 === undefined ||
			current.rep[value] === INT32 ||
			literalInt32(value) !== undefined
		)
			return readInt(value, temp);
		const reg = readBoxed(value, temp);
		requireInt32Word(value, reg, notInt32);
		return reg;
	};
	const mayBeInt32 = (value: number) =>
		isConstant(ir.op[value]!)
			? literalInt32(value) !== undefined
			: current.rep[value] === INT32 ||
				(current.rep[value] === BOXED && (kindsHere(value) & Type.number) !== 0);

	/** The frame offset of an unboxed integer in a slot, where the machine can take it from there. */
	const intFrameOperand = (value: number, rep: number) =>
		asm.arithmeticFrame !== undefined &&
		current.rep[value] === rep &&
		locationOf(value) === IN_SLOT
			? slot(value)
			: undefined;
	const remainderImmediate = (value: number): number | undefined => {
		const literal = numericLiteral(value);
		return literal && Number.isSafeInteger(literal) ? literal : undefined;
	};
	/** Dispatches the selected form while the checked operation still owns its operands. */
	const addOrSubtract32 = (
		op: number,
		to: General,
		left: General,
		right: General,
		immediate: number | undefined,
		frame: number | undefined,
		overflow?: Label,
	) => {
		if (frame !== undefined)
			asm.arithmeticFrame!(op === Op.Add ? "add" : "sub", 32, to, left, frame, overflow);
		else if (op === Op.Add) {
			if (immediate === undefined) asm.add32(to, left, right, overflow);
			else asm.add32Immediate(to, left, immediate, overflow);
		} else if (immediate === undefined) asm.sub32(to, left, right, overflow);
		else asm.sub32Immediate(to, left, immediate, overflow);
	};

	/**
	 * Number % Number on int64 integers: both operands integral doubles in range, else
	 * `slow`. The divisor is in `right`, or an immediate from the source.
	 */
	const remainder = (
		index: number,
		left: Double,
		right: Double | undefined,
		constant: number | undefined,
		slow: number,
	) => {
		asm.toInt64Exact(T0, left, slow);
		if (constant === undefined) {
			asm.toInt64Exact(T1, right ?? D1, slow);
			asm.branch64Immediate("eq", T1, 0, slow);
			// INT64_MIN % -1 is 0 here, the -0 the sign test below produces.
			asm.remainder64(T2, T0, T1);
		} else {
			// The remainder's sign follows the dividend's alone, so x % -d is x % d.
			asm.remainder64Constant(T2, T0, BigInt(Math.abs(constant)));
		}
		// A zero remainder takes the dividend's sign. The result may reuse the
		// dividend's register, so the sign is read first.
		asm.doubleToBits(TAG, left);
		const done = asm.label();
		if (
			current.rep[index] === BOXED &&
			constant !== undefined &&
			Math.abs(constant) <= 2 ** 31
		) {
			// |remainder| < |divisor|, so a nonzero remainder is an int32.
			const zero = asm.label();
			const to = defGeneral(index);
			asm.branchZero64(T2, true, asm.near(zero));
			asm.boxInt32(to, T2);
			asm.jump(done);
			asm.bind(zero);
			asm.constant64(to, Value.int32Tag);
			asm.branchBit(TAG, 63, false, asm.near(done));
			asm.constant64(to, 0x8000_0000_0000_0000n);
			asm.bind(done);
			commitGeneral(index, to);
			return;
		}
		const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
		asm.int64ToDouble(to, T2);
		asm.branchZero64(T2, false, asm.near(done));
		asm.branchBit(TAG, 63, false, asm.near(done));
		asm.negateDouble(to, to);
		asm.bind(done);
		resultDouble(index, to);
	};

	/**
	 * The exit of a speculated int32 operation whose result is not an int32:
	 * `result` boxes the right Number into RET, from the operands or from what wrapped around
	 * in the place of one, and the doubles version continues, or for a counter that is an int32
	 * there as well the one without guesses.
	 */
	const int32Exit = (index: number, result: () => void): number => {
		const label = asm.label();
		laterAt(label, () => {
			result();
			exitFromInt32(index, RET);
		});
		return label;
	};
	const exitWith = (value: number) => () => asm.constant64(RET, boxNumber(value));

	/** `+`, `-`, `*`, `%` and negation of int32 values, kept int32, exiting or wrapped around. */
	const emitInt32Arithmetic = (index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const additive = op === Op.Add || op === Op.Sub;
		const rhs = additive || op === Op.Mul ? int32Right(a, b, op) : b;
		const left = readInt(rhs === b ? a : b, op === Op.Mod ? DIVIDEND : T0);
		const immediate =
			op === Op.Mod
				? remainderImmediate(b)
				: op === Op.Neg
					? undefined
					: int32Immediate(rhs, op);
		const frame =
			additive && immediate === undefined ? intFrameOperand(rhs, INT32) : undefined;
		const right =
			op === Op.Neg || immediate !== undefined || frame !== undefined
				? T1
				: readInt(rhs, T1);
		const hazard = (bit: number) => (current.hazards[index]! & bit) !== 0;
		// The result goes straight to its register, which may hold an operand. An exit
		// works a sum back to the operand that it replaced, but no other result.
		const dest = defGeneral(index);
		const replaced = dest === T0 || dest === left || dest === right;
		const isUndone =
			additive && dest !== T0 && left !== right && (op === Op.Add || dest !== right);
		const rereads =
			op === Op.Mul || (additive && !isUndone)
				? current.hazards[index] !== 0
				: op === Op.Mod && hazard(Hazard.negativeZero);
		const out = replaced && rereads ? T2 : dest;
		const restoreOperand = () => {
			if (!additive || (out !== left && out !== right)) return;
			const inverse = op === Op.Add ? Op.Sub : Op.Add;
			if (out === left) addOrSubtract32(inverse, left, left, right, immediate, frame);
			else asm.sub32(right, right, left);
		};
		/** Where the operation goes when it overflows: `combine` puts the double result in D2. */
		const overflow = (combine: (left: Double, right: Double) => void) =>
			hazard(Hazard.overflow)
				? int32Exit(index, () => {
						restoreOperand();
						combine(readDouble(a, D0, T0), readDouble(b, D1, T1));
						asm.box(RET, D2);
					})
				: undefined;
		// For `%`, the -0 hazard means a dividend that can be negative.
		const signedDividend = hazard(Hazard.negativeZero);
		// The sign test is out of line, so the usual nonzero result branches nowhere.
		const negativeZeroUnless = (nonzero: General, sign: General) => {
			const check = asm.label();
			const back = asm.label();
			asm.branchZero32(nonzero, true, check);
			asm.bind(back);
			laterAt(check, () => {
				asm.branchNegative32(sign, int32Exit(index, exitWith(-0)));
				asm.jump(back);
			});
		};
		switch (op) {
			case Op.Neg:
				if (hazard(Hazard.negativeZero)) {
					asm.branch32Immediate("eq", left, 0, int32Exit(index, exitWith(-0)));
				}
				asm.negate32(
					out,
					left,
					hazard(Hazard.overflow) ? int32Exit(index, exitWith(2 ** 31)) : undefined,
				);
				break;
			case Op.Add:
			case Op.Sub:
				addOrSubtract32(
					op,
					out,
					left,
					right,
					immediate,
					frame,
					overflow(
						op === Op.Add
							? (l, r) => asm.addDouble(D2, l, r)
							: (l, r) => asm.subDouble(D2, l, r),
					),
				);
				break;
			case Op.Mul: {
				const exit = overflow((l, r) => asm.multiplyDouble(D2, l, r));
				if (immediate === undefined) asm.multiply32(out, left, right, exit);
				else asm.multiply32Immediate(out, left, immediate, exit);
				if (hazard(Hazard.negativeZero)) {
					if (immediate === undefined) {
						asm.or32(TAG, left, right);
						negativeZeroUnless(out, TAG);
					} else if (immediate === 0)
						asm.branchNegative32(left, int32Exit(index, exitWith(-0)));
					else if (immediate < 0)
						asm.branchZero32(left, true, int32Exit(index, exitWith(-0)));
				}
				break;
			}
			default:
				if (immediate !== undefined) {
					// The sign follows the dividend alone, so x % -d is x % d.
					asm.remainder32Constant(out, left, Math.abs(immediate), signedDividend);
				} else {
					if (hazard(Hazard.zeroDivisor)) {
						asm.branch32Immediate("eq", right, 0, int32Exit(index, exitWith(Number.NaN)));
					}
					// INT32_MIN % -1 is 0 here, which the dividend's sign turns into -0.
					asm.remainder32(out, left, right);
				}
				if (signedDividend) negativeZeroUnless(out, left);
		}
		commitGeneral(index, out);
	};

	/**
	 * `+`, `-`, `*` and `%` of integers of which one or the result may be past an int32. The
	 * bounds keep the result exact, so only a -0 or a NaN exits.
	 */
	const emitWideArithmetic = (index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		if ((current.hazards[index]! & Hazard.overflow) !== 0)
			throw new Error(`${ir.name}: v${index} can overflow`);
		const negativeZero = (current.hazards[index]! & Hazard.negativeZero) !== 0;
		/** Exits for a zero result when an operand in `signs` is negative. */
		const unlessNegativeZero = (result: General, signs: ReadonlyArray<General>) => {
			if (!negativeZero) return;
			const check = asm.label();
			const back = asm.label();
			asm.branchZero64(result, true, check);
			asm.bind(back);
			laterAt(check, () => {
				const exit = int32Exit(index, () => asm.constant64(RET, boxNumber(-0)));
				for (const sign of signs) asm.branch64Immediate("lt", sign, 0, exit);
				asm.jump(back);
			});
		};
		if (op === Op.Mod) {
			const left = readWide(a, DIVIDEND);
			const constant = remainderImmediate(b);
			if (constant !== undefined)
				// The sign follows the dividend alone, so x % -d is x % d.
				asm.remainder64Constant(T2, left, BigInt(Math.abs(constant)));
			else {
				const right = readWide(b, T1);
				if ((current.hazards[index]! & Hazard.zeroDivisor) !== 0)
					asm.branchZero64(
						right,
						true,
						int32Exit(index, () => asm.constant64(RET, boxNumber(Number.NaN))),
					);
				asm.remainder64(T2, left, right);
			}
			unlessNegativeZero(T2, [left]);
			commitGeneral(index, T2);
			return;
		}
		if (op !== Op.Mul) {
			const isHalf = (value: number) =>
				current.rep[value] === INT32 && ir.op[value] !== Op.Number;
			const swaps = op === Op.Add && !isHalf(b) && isHalf(a);
			const [whole, half] = swaps ? [b, a] : [a, b];
			if (isHalf(half)) {
				// An operation that handed on an operand left it in the register of its side.
				const left = readWide(whole, swaps ? T1 : T0);
				const right = readInt(half, swaps ? T0 : T1);
				const dest = defGeneral(index);
				const isSigned = current.wrapped[half] !== 1;
				const name = op === Op.Add ? "add" : "sub";
				asm.arithmeticExtended64(name, dest, left, right, isSigned);
				commitGeneral(index, dest);
				return;
			}
		}
		const left = readWide(a, T0);
		const literal = numericLiteral(b);
		const immediate =
			op !== Op.Mul &&
			literal !== undefined &&
			literal >= 0 &&
			literal <= target.immediates
				? literal
				: undefined;
		const frame =
			op !== Op.Mul && immediate === undefined ? intFrameOperand(b, WIDE) : undefined;
		const right = immediate !== undefined || frame !== undefined ? T1 : readWide(b, T1);
		const dest = defGeneral(index);
		const out = negativeZero && (dest === left || dest === right) ? T2 : dest;
		if (op === Op.Mul) {
			asm.multiply64(out, left, right);
			unlessNegativeZero(out, [left, right]);
		} else if (frame !== undefined)
			asm.arithmeticFrame!(op === Op.Add ? "add" : "sub", 64, out, left, frame);
		else if (op === Op.Add) {
			if (immediate !== undefined) asm.add64Immediate(out, left, immediate);
			else asm.add64(out, left, right);
		} else if (immediate !== undefined) asm.sub64Immediate(out, left, immediate);
		else asm.sub64(out, left, right);
		commitGeneral(index, out);
	};

	const emitArithmetic = (index: number) => {
		const shift = current.quotientShifts?.[index] ?? 0;
		if (shift !== 0) {
			const dividend = ir.a[index]!;
			const to = defGeneral(index);
			const from = readWide(dividend, T0);
			const signed = current.nonNegative[dividend] === 0;
			const negative = signed ? asm.label() : -1;
			const done = signed ? asm.label() : -1;
			if (signed) asm.branch64Immediate("lt", from, 0, negative);
			asm.shiftRight64(to, from, shift);
			commitGeneral(index, to);
			if (signed) {
				asm.bind(done);
				laterAt(negative, () => {
					// Bias to truncate toward zero. At shifts up to 32, the sign
					// fill of an arithmetic shift is above the bits the readers take.
					const bias = from === T1 ? T2 : T1;
					asm.constant64(bias, (1n << BigInt(shift)) - 1n);
					asm.add64(bias, from, bias);
					asm.shiftRight64(to, bias, shift);
					commitGeneral(index, to);
					asm.jump(done);
				});
			}
			return;
		}
		if (isInteger(index)) {
			// What wraps around takes the low halves of its operands, however wide those are.
			const isExact = current.wrapped[index] !== 1;
			if (isExact && [index, ir.a[index]!, ir.b[index]!].some((value) => isWide(value)))
				emitWideArithmetic(index);
			else emitInt32Arithmetic(index);
			return;
		}
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const slow = asm.label();
		const done = asm.label();
		// The product with the inverse of a power of 2 is the same Number, in a fraction of the time.
		const inverse = op === Op.Div ? exactInverse(numericLiteral(b)) : undefined;
		const inverseIn = (temp: Double) => {
			asm.constantDouble(temp, inverse!);
			return temp;
		};
		const doubleOp = (to: Double, left: Double, right: Double) => {
			switch (inverse === undefined ? op : Op.Mul) {
				case Op.Add:
					asm.addDouble(to, left, right);
					break;
				case Op.Sub:
					asm.subDouble(to, left, right);
					break;
				case Op.Mul:
					asm.multiplyDouble(to, left, right);
					break;
				default:
					asm.divideDouble(to, left, right);
			}
		};
		const doublePath = () => {
			const left = readNumber(a, D0, slow, T0);
			if (op === Op.Mod) {
				const immediate = remainderImmediate(b);
				const right = immediate === undefined ? readNumber(b, D1, slow, T1) : undefined;
				remainder(index, left, right, immediate, slow);
			} else {
				const right = inverse === undefined ? readNumber(b, D1, slow, T1) : inverseIn(D1);
				const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
				doubleOp(to, left, right);
				resultDouble(index, to);
			}
		};
		// Most Numbers that are boxed are int32s. Doubles would take a count to one and back.
		const triesInt32 =
			op !== Op.Div && current.rep[index] === BOXED && mayBeInt32(a) && mayBeInt32(b);
		const computesInline = isNumber(a) && isNumber(b) && op !== Op.Mod;
		if (computesInline && !triesInt32) {
			const left = readDouble(a, D0);
			const right = inverse === undefined ? readDouble(b, D1) : inverseIn(D1);
			const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
			doubleOp(to, left, right);
			resultDouble(index, to);
			return;
		}
		const numbers =
			(kindsHere(a) & Type.number) !== 0 && (kindsHere(b) & Type.number) !== 0;
		if (numbers && triesInt32) {
			// Boxed int32 operands stay int32 unless the result leaves the range or is -0.
			const notInt32 = asm.label();
			const rhs = int32Right(a, b, op);
			const left = readInt32Operand(rhs === b ? a : b, T0, notInt32);
			const immediate = op === Op.Mod ? undefined : int32Immediate(rhs, op);
			const frame =
				(op === Op.Add || op === Op.Sub) && immediate === undefined
					? intFrameOperand(rhs, INT32)
					: undefined;
			const right =
				immediate !== undefined || frame !== undefined
					? T1
					: readInt32Operand(rhs, T1, notInt32);
			// The doubles still need the operands when the result is no int32.
			const dest = defGeneral(index);
			const out = dest === T0 || dest === left || dest === right ? T2 : dest;
			if (op === Op.Add || op === Op.Sub) {
				addOrSubtract32(op, out, left, right, immediate, frame, notInt32);
			} else if (op === Op.Mul) {
				// A zero product with a negative factor is -0, which only a double holds.
				if (immediate === undefined) {
					const nonzero = asm.label();
					asm.multiply32(out, left, right, notInt32);
					asm.branchZero32(out, false, asm.near(nonzero));
					asm.or32(TAG, left, right);
					asm.branchNegative32(TAG, notInt32);
					asm.bind(nonzero);
				} else {
					asm.multiply32Immediate(out, left, immediate, notInt32);
					if (immediate === 0) asm.branchNegative32(left, notInt32);
					else if (immediate < 0) asm.branchZero32(left, true, notInt32);
				}
			} else {
				// A non-negative dividend keeps the result's sign and never meets INT32_MIN / -1.
				asm.branchNegative32(left, notInt32);
				asm.branch32Immediate("eq", right, 0, notInt32);
				asm.remainder32(out, left, right);
			}
			// Only the multiply of two registers may leave something in the upper half.
			const boxed = dest === T0 ? out : dest;
			if (op === Op.Mul && immediate === undefined) asm.boxInt32(boxed, out);
			else asm.tagInt32(boxed, out);
			resultBoxed(index, boxed);
			asm.bind(done);
			laterAt(notInt32, () => {
				doublePath();
				asm.jump(done);
			});
			if (!computesInline) binarySlowPath(index, slow, done);
			return;
		}
		if (numbers) doublePath();
		else asm.jump(slow);
		asm.bind(done);
		binarySlowPath(index, slow, done);
	};

	/**
	 * Goes to `yes` or `no` by whether `typeof` gives "function" for `from`, or "object". What
	 * it leaves out goes to `no` for the first and to `yes` for the other: a plain object.
	 */
	const testObject = (from: General, isFunction: boolean, yes: Label, no: Label) => {
		const elsewhere = asm.label();
		const proxy = asm.label();
		// The classes of objects, arrays and functions are the last three, in this order.
		asm.constant64(T1, BigInt(Value.objectClass) << 48n);
		asm.sub64(T1, from, T1);
		asm.shiftRight64(T1, T1, 48);
		if (isFunction) asm.branch64Immediate("eq", T1, 2, yes);
		asm.branch64Immediate("ne", T1, 0, isFunction ? no : elsewhere);
		// A Proxy that can be called isn't in the class of functions.
		asm.payload(T2, from);
		asm.load8(TAG, T2, HEAP_TYPE_OFFSET);
		asm.branch32Immediate("eq", TAG, heapType.proxy, proxy);
		laterAt(proxy, () => {
			asm.load8(TAG, T2, PROXY_CALLABLE_OFFSET);
			asm.branch32Immediate(isFunction ? "ne" : "eq", TAG, 0, yes);
			asm.jump(no);
			if (isFunction) return;
			asm.bind(elsewhere);
			asm.branch64Immediate("eq", T1, 1, yes);
			asm.branch64Constant("eq", from, Value.null, TAG, yes);
			asm.jump(no);
		});
	};

	/** A raw array hole may reach the next test only when the non-nullish edge guards every other use. */
	const holeFeedsNullish = (read: number): boolean => {
		const test = read + 1;
		if (
			!current.guesses ||
			ir.op[read] !== Op.ViewRead ||
			ir.a[read] !== ARRAY_VIEW ||
			current.rep[read] !== BOXED ||
			ir.op[test] !== Op.IsNullish ||
			ir.a[test] !== read ||
			body.fused[test] !== 1
		)
			return false;
		const base = ir.operands[ir.b[read]! + 2]!;
		if ((ir.c[base]! & ViewTest.holes) === 0) return false;
		const branch = test + 1;
		const asksOther = ir.c[test] === 1;
		const nonNullish = (asksOther ? ir.b : ir.c)[branch]!;
		const { predecessorStart } = analysis.predecessors;
		if (
			analysis.blockOf[read] !== analysis.blockOf[branch] ||
			(asksOther ? ir.c : ir.b)[branch] === nonNullish ||
			predecessorStart[nonNullish + 1]! - predecessorStart[nonNullish]! !== 1
		)
			return false;
		const { userStart, users } = analysis.uses;
		for (let use = userStart[read]!; use < userStart[read + 1]!; use++) {
			const user = users[use]!;
			if (
				user !== test &&
				!dominates(analysis.dominators, nonNullish, analysis.blockOf[user]!)
			)
				return false;
		}
		return true;
	};

	/**
	 * The unequal arm of boxed strict equality checks both tags before it falls
	 * through. A call at that edge can consume the proof while the other paths
	 * to the same block still enter the ordinary call.
	 */
	const comparedEntry = (
		branch: number,
		comparison: number,
		targets: BranchTargets,
		otherwise: Label,
	): Label | undefined => {
		if (!hasKindEntries || branch < 0 || targets.next !== otherwise) return undefined;
		const block = ir.op[comparison] === Op.StrictNe ? ir.b[branch]! : ir.c[branch]!;
		if (loopHeader[block] !== 0) return undefined;
		let call = ir.blockStart[block]!;
		while (isConstant(ir.op[call]!)) call++;
		const op = ir.op[call]!;
		if (!isGuardedCall(op) && op !== Op.Call) return undefined;
		const callee = ir.callees[ir.a[call]!]!;
		if (
			callee.kind !== "symbol" ||
			callee.direct === undefined ||
			callee.version === undefined ||
			callee.entry !== undefined ||
			(op !== Op.Call && !callee.certain)
		)
			return undefined;
		const start = ir.b[call]! + (op === Op.Call ? 0 : guardedPrefix(op));
		const end = ir.b[call]! + ir.c[call]!;
		const left = ir.a[comparison]!;
		const right = ir.b[comparison]!;
		if (
			!callee.version.signature.parameters.every((kinds, at) => {
				if (kinds !== Type.number) return true;
				const arg = ir.operands[start + at];
				return start + at < end && (arg === left || arg === right);
			})
		)
			return undefined;
		const known = comparedEntries.get(call);
		if (known !== undefined) return known;
		guards ??= Math.max(0, inputs.guards());
		if (guards === 0) return undefined;
		guards--;
		const entry = asm.label();
		comparedEntries.set(call, entry);
		return entry;
	};

	/**
	 * A comparison, as a branch when `targets` is given and as a boolean otherwise.
	 * Numbers compare inline; boxed operands try int32, then Numbers, then the helper.
	 */
	const emitComparison = (index: number, targets?: BranchTargets, branch = -1) => {
		if (
			targets !== undefined &&
			countsToPoll(index) &&
			ir.op[ir.c[index]!] === Op.NextPoll
		) {
			branchOnCount(index, targets);
			return;
		}
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		if (op === Op.TryCopyBytes) {
			emitByteCopy(a, b, targets!);
			return;
		}
		const done = asm.label();
		/** Where code goes that made a call before it knew the answer. */
		const afterCall = (holds: boolean): Label => {
			const { truthy, falsy } = targets!;
			if (branch < 0) return holds ? truthy : falsy;
			return reopenedAt(holds ? ir.b[branch]! : ir.c[branch]!);
		};
		/**
		 * Uses a comparison: `branch` leaves for a label when it holds or when it doesn't, and
		 * `value` boxes the answer. `last` marks code the next block follows directly, which
		 * may fall through.
		 */
		const finish = (
			branch: (holds: boolean, to: Label) => void,
			value: (to: General) => void,
			last: boolean,
		) => {
			if (targets) decide(last ? targets : { ...targets, next: undefined }, branch);
			else {
				const to = defGeneral(index);
				value(to);
				commitGeneral(index, to);
			}
		};
		const finishIntegers = (
			relation: Relation,
			bits: 32 | 64,
			left: General,
			right: General,
			last = false,
		) => {
			finish(
				(holds, to) => {
					const wanted = holds ? relation : INVERSE[relation];
					if (bits === 32) asm.branch32(wanted, left, right, to);
					else asm.branch64(wanted, left, right, to);
				},
				(to) => asm.boolean(to, relation, bits, left, right, TAG),
				last,
			);
		};
		const finishFrame = (
			relation: Relation,
			bits: 32 | 64,
			left: General,
			offset: number,
		) => {
			finish(
				(holds, to) =>
					asm.branchFrame!(holds ? relation : INVERSE[relation], bits, left, offset, to),
				(to) => asm.booleanFrame!(to, relation, bits, left, offset),
				true,
			);
		};
		const finishImmediate = (
			relation: Relation,
			bits: 32 | 64,
			left: General,
			immediate: number,
			last = false,
		) => {
			finish(
				(holds, to) => {
					const wanted = holds ? relation : INVERSE[relation];
					if (bits === 32) asm.branch32Immediate(wanted, left, immediate, to);
					else asm.branch64Immediate(wanted, left, immediate, to);
				},
				(to) => asm.booleanImmediate(to, relation, bits, left, immediate, TAG),
				last,
			);
		};
		if (op === Op.Resuming) {
			asm.loadFrame(T0, invocationSlot + 16);
			finishImmediate("ne", 64, T0, 0, true);
			return;
		}
		/** Answers a test from code that goes elsewhere unless it holds. */
		const finishUnless = (unless: (no: Label) => void) =>
			finish(
				(holds, to) => {
					if (!holds) {
						unless(to);
						return;
					}
					const no = asm.label();
					unless(no);
					asm.jump(to);
					asm.bind(no);
				},
				(to) => {
					const no = asm.label();
					const answered = asm.label();
					unless(no);
					asm.constant64(to, Value.true);
					asm.jump(answered);
					asm.bind(no);
					asm.constant64(to, Value.false);
					asm.bind(answered);
				},
				true,
			);
		if (op === Op.IsCursor) {
			// Opening an iteration leaves a zero for the flags only in the record of an Array
			// that iterates plainly. A record that is an object has no flags to ask.
			finishUnless((no) => {
				if (body.iterators.has(a)) {
					asm.loadFrame(TAG, recordWord(a, 2));
					asm.branchZero64(TAG, false, no);
				} else asm.jump(no);
			});
			return;
		}
		if (op === Op.IsView) {
			const from = readBoxed(a, T0);
			const reads = b >= 0 && (ir.c[index]! & ViewTest.length) !== 0;
			const state = reads ? sites.state.get(lengthRead(ir, index)) : undefined;
			/** Goes to `no` unless the operand is such an array. */
			const unlessView = (no: Label) => {
				if (b === DATA_VIEW) {
					requireCell(CELL, from, heapType.dataView, no, a);
					requirePrototype("dataViewPrototype", no);
					asm.load64(ROW, CELL, DATA_VIEW_BUFFER_OFFSET);
					asm.load32(TAG, ROW, ARRAY_BUFFER_STATE_OFFSET);
					asm.branch32Immediate("ne", TAG, 0, no);
					asm.load32(LOADED, CELL, DATA_VIEW_LENGTH_OFFSET);
					asm.branchBit(LOADED, 31, true, no);
					return;
				}
				if (b === STRING_VIEW) {
					openString(CELL, a, from, no);
					asm.load32(TAG, CELL, STRING_FLAGS_OFFSET);
					const flat = asm.label();
					asm.branchTest32(TAG, STRING_INDIRECT_STORAGE, false, asm.near(flat));
					asm.branchTest32(TAG, STRING_ROPE_STORAGE, true, no);
					asm.bind(flat);
					return;
				}
				if (b === ARRAY_VIEW) {
					// An Array that left its dense store counts none, and one that never made
					// it or has room past the last element counts fewer than its length.
					asm.takeClass(CELL, from, ARRAY_CLASS, no);
					asm.load32(TAG, CELL, ARRAY_FLAGS_OFFSET);
					if ((ir.c[index]! & ViewTest.holes) === 0)
						asm.branchTest32(TAG, ARRAY_HOLEY_FLAG, true, no);
					else {
						// Only a missing element asks the prototypes, so an Array without one
						// may have any, and named properties, which take the word for it.
						const whole = asm.label();
						asm.branchTest32(TAG, ARRAY_HOLEY_FLAG, false, whole);
						requireArrayPrototype(no);
						asm.bind(whole);
					}
					if ((ir.c[index]! & ViewTest.stores) !== 0)
						asm.branchTest32(TAG, ARRAY_WRITABLE_FLAG, false, no);
					asm.load32(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
					asm.load32(TAG, CELL, ARRAY_LENGTH_OFFSET);
					asm.branch32("ne", LOADED, TAG, no);
					asm.branchBit(LOADED, 31, true, no);
					return;
				}
				if (reads && state === undefined) {
					asm.jump(no);
					return;
				}
				if (state === undefined) {
					requireView(from, a, b, no);
					return;
				}
				requireCell(CELL, from, heapType.typedArray, no, a);
				asm.load8(TAG, CELL, TYPED_ARRAY_INLINE_KIND_OFFSET);
				asm.branch32Immediate("ne", TAG, b, no);
				cachedViewLength(state, no);
			};
			finishUnless(unlessView);
			return;
		}

		const finishDoubles = (left: Double, right: Double, last = false) => {
			const relation = RELATIONS[op]!;
			finish(
				(holds, to) => asm.branchDouble({ relation, negated: !holds }, left, right, to),
				(to) => asm.booleanDouble(to, { relation, negated: false }, left, right, TAG),
				last,
			);
		};
		const constantResult = (value: boolean) => {
			if (targets) asm.jump(value ? targets.truthy : targets.falsy);
			else {
				const to = defGeneral(index);
				asm.constant64(to, value ? Value.true : Value.false);
				commitGeneral(index, to);
			}
		};
		/** Has the runtime compare, out of line. */
		const compareInRuntime = () => {
			readInto(ARG2, ir.a[index]!);
			readInto(ARG3, ir.b[index]!);
			callHelper(HELPERS.binary, (to) => asm.constant32(to, BINARY_CODES[op]!));
			checkException();
			if (targets) {
				asm.branch64Constant("eq", RET, Value.true, T0, afterCall(true));
				asm.jump(afterCall(false));
			} else {
				commitGeneral(index, RET);
				asm.jump(done);
			}
		};
		/**
		 * Compares the only unit of the string at T2, unless that is not in its own cell as
		 * the characters of a text mostly are. Then it goes on, with T2 as it was.
		 */
		const branchOnOwnUnit = (unit: number, equal: Label, unequal: Label) => {
			if (unit > 0xff) return;
			const elsewhere = asm.label();
			asm.load32(TAG, T2, STRING_FLAGS_OFFSET);
			asm.lowBits32(T1, TAG, STRING_KIND_BITS);
			asm.branch32Immediate("ne", T1, STRING_INLINE_LATIN1, elsewhere);
			asm.load8(TAG, T2, STRING_UNITS_OFFSET);
			asm.branch32Immediate("eq", TAG, unit, equal);
			asm.jump(unequal);
			asm.bind(elsewhere);
		};
		/**
		 * Equality with a literal. That is an atom, which no other atom is equal to and, when
		 * strict, no other kind of value either, so only a string that isn't one has to be
		 * compared.
		 */
		const equalsLiteral = (value: number, literal: number) => {
			const unequal = op === Op.StrictNe || op === Op.Ne;
			const converts = op === Op.Eq || op === Op.Ne;
			const yes = targets ? (unequal ? targets.falsy : targets.truthy) : asm.label();
			const no = targets ? (unequal ? targets.truthy : targets.falsy) : asm.label();
			const slow = asm.label();
			const from = readBoxed(value, T0);
			const unit = literalCodeUnit(ir, literal);
			if (unit === undefined) asm.branch64("eq", from, readBoxed(literal, T1), yes);
			if (kindsHere(value) === Type.string) asm.payload(T2, from);
			else {
				const other = converts ? asm.label() : no;
				asm.takeClass(T2, from, STRING_CLASS, other);
				if (converts)
					laterAt(other, () => {
						compareInRuntime();
					});
			}
			if (unit === undefined) {
				asm.load32(TAG, T2, STRING_FLAGS_OFFSET);
				asm.branchTest32(TAG, 1 << STRING_ATOM_BIT, false, slow);
			} else {
				asm.load32(TAG, T2, STRING_LENGTH_OFFSET);
				asm.branch32Immediate("eq", TAG, 1, slow);
			}
			if (!targets) {
				asm.bind(no);
				constantResult(unequal);
				asm.jump(done);
				asm.bind(yes);
				constantResult(!unequal);
				asm.bind(done);
			} else if (targets.next !== no) asm.jump(no);
			laterAt(slow, () => {
				const firstArg: FirstArgument = (to) => readInto(to, value);
				if (unit === undefined) {
					const length = literalLength(ir, literal);
					if (length !== undefined && length <= MAX_COMPARED_LENGTH) {
						asm.load32(TAG, T2, STRING_LENGTH_OFFSET);
						asm.branch32Immediate("ne", TAG, length, no);
					}
					readInto(ARG2, literal);
					callHelper(HELPERS.strictEquals, firstArg);
					asm.branchByte(RET, true, targets ? afterCall(!unequal) : yes);
				} else {
					branchOnOwnUnit(unit, yes, no);
					asm.constant32(ARG2, unit);
					callHelper(HELPERS.stringEqualsCodeUnit, firstArg);
					const equal = targets ? afterCall(!unequal) : yes;
					asm.branch64Constant("eq", RET, Value.true, T0, equal);
				}
				asm.jump(targets ? afterCall(unequal) : no);
			});
		};
		/**
		 * Strict equality of two boxed values. Equal words are equal unless they are NaN. Two
		 * different ones can only be equal as Numbers, as BigInts, or as strings of which one
		 * isn't an atom, and the types leave out some of those.
		 */
		const equalsWord = () => {
			const unequal = op === Op.StrictNe;
			const yes = targets ? (unequal ? targets.falsy : targets.truthy) : asm.label();
			const no = targets ? (unequal ? targets.truthy : targets.falsy) : asm.label();
			const same = asm.label();
			const others = asm.label();
			const number = asm.label();
			const slow = asm.label();
			/** Two strings of which one may be equal to another string without being the same. */
			const texts = asm.label();
			const fewer = (kindsHere(a) & ~kindsHere(b)) === 0 ? a : b;
			const kinds = kindsHere(fewer);
			const left = readBoxed(fewer, T0);
			const otherValue = fewer === a ? b : a;
			const right = readBoxed(otherValue, T1);
			const shared = kindsHere(a) & kindsHere(b);
			const mayShare = (kind: number) => (shared & kind) !== 0;
			/** Goes on when the string whose cell is in T2 is an atom. */
			const requireAtom = () => {
				asm.load32(TAG, T2, STRING_FLAGS_OFFSET);
				asm.branchTest32(TAG, 1 << STRING_ATOM_BIT, false, texts);
			};
			/** What `left` needs to be a string, with its cell in T2 after that. */
			const compareStrings = (isString: boolean) => {
				if (isString) asm.payload(T2, left);
				else asm.takeClass(T2, left, STRING_CLASS, no);
				if (kindsHere(otherValue) !== Type.string)
					asm.branchClass(right, STRING_CLASS, false, no);
				requireAtom();
				asm.payload(T2, right);
				requireAtom();
				laterAt(texts, () => {
					asm.payload(T2, left);
					asm.load32(TAG, T2, STRING_LENGTH_OFFSET);
					asm.payload(T2, right);
					asm.branch32At("eq", TAG, T2, STRING_LENGTH_OFFSET, T2, slow);
					asm.jump(no);
				});
			};
			asm.branch64("eq", left, right, mayShare(Type.number) ? same : yes);
			let compared: Label | undefined;
			const onlyStrings = !mayShare(Type.number | Type.bigint);
			if (onlyStrings) {
				compareStrings(kindsHere(fewer) === Type.string);
			} else if (mayShare(Type.number)) {
				requireInt32Word(fewer, left, others);
				requireInt32Word(otherValue, right, number);
				if (targets !== undefined) compared = comparedEntry(branch, index, targets, no);
			} else asm.jump(others);
			if (!targets) {
				asm.bind(no);
				constantResult(unequal);
				asm.jump(done);
				asm.bind(yes);
				constantResult(!unequal);
				asm.bind(done);
			} else if (compared !== undefined) asm.jump(compared);
			else if (targets.next !== no) asm.jump(no);
			later(() => {
				if (mayShare(Type.number)) {
					asm.bind(same);
					asm.branch64Constant("eq", left, Value.nan, TAG, no);
					asm.jump(yes);
				}
				if (!onlyStrings) {
					asm.bind(others);
					const strings = asm.label();
					if ((kinds & Type.object) !== 0) {
						asm.branch64Constant("hs", left, BigInt(Value.objectClass) << 48n, TAG, no);
					}
					if (mayShare(Type.string)) asm.branchClass(left, STRING_CLASS, true, strings);
					if (mayShare(Type.bigint)) {
						if (mayShare(Type.string)) asm.branchOtherClass(BIGINT_CLASS, true, slow);
						else asm.branchClass(left, BIGINT_CLASS, true, slow);
					}
					if (mayShare(Type.number)) {
						asm.bind(number);
						finishDoubles(readNumber(a, D0, no, T0), readNumber(b, D1, no, T1));
						if (!targets) asm.jump(done);
					} else asm.jump(no);
					if (mayShare(Type.string)) {
						asm.bind(strings);
						compareStrings(true);
						asm.jump(no);
					}
				}
			});
			laterAt(slow, () => {
				readInto(ARG2, b);
				callHelper(HELPERS.strictEquals, (to) => readInto(to, a));
				asm.branchByte(RET, true, targets ? afterCall(!unequal) : yes);
				asm.jump(targets ? afterCall(unequal) : no);
			});
		};
		if (op === Op.IsEmpty) {
			if (b === 1 && targets !== undefined && current.guesses) {
				if (targets.falsy !== targets.next) asm.jump(targets.falsy);
				return;
			}
			const from = readBoxed(a, T0);
			finish(
				(holds, to) =>
					asm.branch64Constant(holds ? "eq" : "ne", from, Value.empty, TAG, to),
				(to) => {
					asm.constant64(TAG, Value.empty);
					asm.boolean(to, "eq", 64, from, TAG, SPARE);
				},
				true,
			);
			return;
		}
		if (op === Op.IsNullish) {
			// undefined is one above null, so the difference is at most one, unsigned, for
			// exactly those two.
			const from = readBoxed(a, T0);
			asm.constant64(TAG, Value.null);
			asm.sub64(T1, from, TAG);
			if (targets !== undefined && a === index - 1 && holeFeedsNullish(a)) {
				// This merges the hole with null. The other aliased word is the TDZ sentinel,
				// which cannot occur in a dense elements vector.
				asm.and64Immediate(T1, T1, ~Number(Value.hole - Value.null));
			}
			finishImmediate(ir.c[index] === 1 ? "hi" : "ls", 64, T1, 1, true);
			return;
		}
		if (op === Op.TypeofIs) {
			const { answer } = TYPEOF_ANSWERS[b]!;
			const other = ir.c[index] === 1;
			if (current.rep[a] !== BOXED) {
				const holds = (answer === "number") !== other;
				if (targets === undefined) constantResult(holds);
				else if ((holds ? targets.truthy : targets.falsy) !== targets.next)
					asm.jump(holds ? targets.truthy : targets.falsy);
				return;
			}
			const from = readBoxed(a, T0);
			if (answer === "undefined") {
				asm.constant64(T1, Value.undefined);
				finishIntegers(other ? "ne" : "eq", 64, from, T1, true);
				return;
			}
			if (answer === "boolean") {
				asm.constant64(T1, Value.false);
				asm.sub64(T1, from, T1);
				finishImmediate(other ? "hi" : "ls", 64, T1, 1, true);
				return;
			}
			if (answer === "number") {
				asm.constant64(T1, BigInt(STATIC_CLASS_HIGH) << 48n);
				finishIntegers(other ? "hs" : "lo", 64, from, T1, true);
				return;
			}
			const valueClass = CLASS_OF_ANSWER[answer];
			if (valueClass !== undefined) {
				finish(
					(holds, to) => asm.branchClass(from, valueClass, holds !== other, to),
					(to) => {
						asm.constant64(T1, BigInt.asUintN(64, BigInt(valueClass) << 48n));
						asm.sub64(T1, from, T1);
						asm.shiftRight64(T1, T1, 48);
						asm.booleanImmediate(to, other ? "ne" : "eq", 64, T1, 0, TAG);
					},
					true,
				);
				return;
			}
			const isFunction = answer === "function";
			const yes = targets ? (other ? targets.falsy : targets.truthy) : asm.label();
			const no = targets ? (other ? targets.truthy : targets.falsy) : asm.label();
			testObject(from, isFunction, yes, no);
			if (targets) {
				if (targets.next !== (isFunction ? no : yes)) asm.jump(isFunction ? no : yes);
				return;
			}
			asm.bind(isFunction ? no : yes);
			constantResult(isFunction === other);
			asm.jump(done);
			asm.bind(isFunction ? yes : no);
			constantResult(isFunction !== other);
			asm.bind(done);
			return;
		}
		if (op === Op.BuiltinCall && BUILTINS[a]!.owner === "Number") {
			const { name } = BUILTINS[a]!;
			const no = targets?.falsy ?? asm.label();
			const x = readNumber(ir.operands[b]!, D0, no, T0);
			let left: Double = D1;
			let right: Double = D1;
			// What a Number leaves of itself is 0, except that infinities and NaN leave NaN.
			switch (name) {
				case "isNaN":
					left = right = x;
					break;
				case "isFinite":
					asm.subDouble(D1, x, x);
					break;
				case "isSafeInteger":
					asm.absDouble(D1, x);
					asm.constantDouble(D2, Number.MAX_SAFE_INTEGER);
					asm.branchDouble({ relation: "gt", negated: false }, D1, D2, no);
				// falls through
				default:
					asm.round("trunc", D1, x);
					asm.subDouble(D1, x, D1);
					asm.constantDouble(D2, 0);
					right = D2;
			}
			const negated = name === "isNaN";
			finish(
				(holds, to) =>
					asm.branchDouble(
						{ relation: "eq", negated: holds === negated },
						left,
						right,
						to,
					),
				(to) => asm.booleanDouble(to, { relation: "eq", negated }, left, right, TAG),
				true,
			);
			if (targets || (isNumber(ir.operands[b]!) && name !== "isSafeInteger")) return;
			asm.bind(done);
			laterAt(no, () => {
				constantResult(false);
				asm.jump(done);
			});
			return;
		}
		if (op === Op.BuiltinCall) {
			// `Array.isArray`. An Array has a value class of its own, and only a Proxy needs more.
			const yes = targets?.truthy ?? asm.label();
			const no = targets?.falsy ?? asm.label();
			const proxy = asm.label();
			const from = readBoxed(ir.operands[b]!, T0);
			asm.branchClass(from, ARRAY_CLASS, true, yes);
			asm.branchOtherClass(OBJECT_CLASS, false, no);
			asm.payload(T2, from);
			asm.load8(TAG, T2, HEAP_TYPE_OFFSET);
			asm.branch32Immediate("eq", TAG, heapType.proxy, proxy);
			if (targets === undefined) {
				asm.bind(no);
				constantResult(false);
				asm.jump(done);
				asm.bind(yes);
				constantResult(true);
				asm.bind(done);
			} else if (targets.next !== no) asm.jump(no);
			laterAt(proxy, () => {
				callBuiltin(index);
				asm.branch64Constant("eq", RET, Value.true, T0, yes);
				asm.jump(no);
			});
			return;
		}
		if (op === Op.IsBuiltin) {
			finishUnless((miss) => {
				const callee = readBoxed(b, T1);
				if (a === FORWARD_CALL || a === FORWARD_APPLY) {
					loadIntrinsic(TAG, a === FORWARD_CALL ? "functionCall" : "functionApply");
					asm.branch64("ne", callee, TAG, miss);
					asm.branchClass(readBoxed(ir.c[index]!, T1), CALLABLE_CLASS, false, miss);
					return;
				}
				requireCell(CELL, callee, heapType.nativeFunction, miss, b);
				if (realms) {
					asm.load64(WORD, CELL, RealmNativeFunction.realm);
					loadVmWord(TAG, RealmVm.currentRealm);
					asm.branch64("ne", WORD, TAG, miss);
				}
				if (forwardsBuiltin(a)) asm.symbolAddress(WORD, "_mal_reflect_apply");
				else {
					asm.symbolAddress(WORD, `_${nativeIdentity(BUILTIN_CALLBACK_SYMBOLS[a]!)}`);
					asm.load64(WORD, WORD, 0);
				}
				asm.load64(TAG, CELL, NATIVE_CALLBACK_OFFSET);
				asm.branch64("ne", TAG, WORD, miss);
				if (forwardsBuiltin(a))
					asm.branchClass(readBoxed(ir.c[index]!, T1), CALLABLE_CLASS, false, miss);
			});
			return;
		}
		if (op === Op.IsCallee) {
			// The planner puts the branch right behind it, so no caller needs the value.
			if (targets === undefined)
				throw new Error(`${ir.name}: v${index} compares a callee without a branch`);
			if (ir.c[index] === CalleeTest.found && current.guesses) {
				if (targets.truthy !== targets.next) asm.jump(targets.truthy);
				return;
			}
			if (ir.c[index] === CalleeTest.held) {
				finishImmediate("ne", 64, readBoxed(b, T0), 0, true);
				return;
			}
			if (ir.c[index] === CalleeTest.settled) {
				asm.payload(T1, readBoxed(b, T1));
				asm.load8(TAG, T1, FUNCTION_WINDOW_OFFSET);
				finishImmediate("eq", 32, TAG, 0, true);
				return;
			}
			if (checkedTest?.test === index) {
				const { unchecked, remembers } = checkedTest;
				checkedTest = undefined;
				if (targets.truthy !== targets.next) asm.jump(targets.truthy);
				laterAt(unchecked, () =>
					checkMethod(b, a, remembers, targets.falsy, targets.truthy),
				);
				return;
			}
			// A class has no entry for an ordinary call, and with realms no function has one.
			const asksSite = ir.op[b] === Op.SiteGetter && body.fused[b] === 1;
			if (asksSite) loadGetter(b, targets.falsy);
			const settling = ir.c[index] === CalleeTest.settling;
			const constructs = settling || ir.c[index] === CalleeTest.constructs;
			if (!realms && !constructs) {
				if (asksSite) asm.payload(T1, LOADED);
				else openCallable(T1, readBoxed(b, T0), targets.falsy);
				asm.load64(TAG, T1, PLAIN_FUNCTION_ENTRY_OFFSET);
				asm.symbolAddress(T2, inputs.entry(a));
				decide(targets, (holds, to) => asm.branchNegation64(TAG, T2, holds, to));
				return;
			}
			openCallee(asksSite ? LOADED : readBoxed(b, T0), a, targets.falsy, b);
			if (constructs || realms) asm.branch32("ne", TAG, T2, targets.falsy);
			if (realms) {
				// Entering a function of another realm switches realms, which the runtime does.
				asm.load64(T2, T1, RealmFunction.realm);
				loadVmWord(TAG, RealmVm.currentRealm);
				if (!constructs) {
					finishIntegers("eq", 64, TAG, T2, true);
					return;
				}
				asm.branch64("ne", TAG, T2, targets.falsy);
			}
			asm.load8(TAG, T1, FUNCTION_WINDOW_OFFSET);
			if (settling) {
				const learns = asm.label();
				asm.branchZero32(TAG, false, learns);
				if (targets.truthy !== targets.next) asm.jump(targets.truthy);
				laterAt(learns, () => {
					asm.load32(TAG, T1, FUNCTION_SETTLED_OFFSET);
					asm.constant32(T2, SETTLING_STEP);
					asm.sub32(TAG, TAG, T2);
					asm.store32(TAG, T1, FUNCTION_SETTLED_OFFSET);
					asm.jump(targets.truthy);
				});
				return;
			}
			finishImmediate("eq", 32, TAG, 0, true);
			return;
		}
		if (op === Op.UnitEq || op === Op.UnitNe) {
			const relation = op === Op.UnitEq ? "eq" : "ne";
			const unit = ir.c[index]!;
			const element = asm.label();
			const read = readUnit(a, T0);
			asm.branchNegative32(read, element);
			if (unit <= target.immediates) finishImmediate(relation, 32, read, unit, true);
			else {
				asm.constant32(T1, unit);
				finishIntegers(relation, 32, read, T1, true);
			}
			asm.bind(done);
			laterAt(element, () => {
				if (targets) {
					const [equal, unequal] =
						op === Op.UnitEq
							? [targets.truthy, targets.falsy]
							: [targets.falsy, targets.truthy];
					asm.takeClass(T2, readBoxed(b, T0), STRING_CLASS, unequal);
					asm.load32(TAG, T2, STRING_LENGTH_OFFSET);
					asm.branch32Immediate("ne", TAG, 1, unequal);
					branchOnOwnUnit(unit, equal, unequal);
				}
				asm.constant32(ARG2, unit);
				callHelper(HELPERS.stringEqualsCodeUnit, (to) => readInto(to, b));
				asm.constant64(TAG, Value.true);
				finishIntegers(relation, 64, RET, TAG);
				if (!targets) asm.jump(done);
			});
			return;
		}
		/** A provided left register already holds the low word of an internal value. */
		const finishInt32 = (a: number, b: number, miss?: Label, loaded?: General) => {
			const rhs = loaded === undefined ? int32Right(a, b, op) : b;
			const swapped = rhs === a && a !== b;
			const relation = swapped ? SWAPPED[RELATIONS[op]!] : RELATIONS[op]!;
			const left = loaded ?? readInt32Operand(swapped ? b : a, T0, miss);
			const immediate = int32Immediate(rhs, op);
			if (immediate !== undefined) finishImmediate(relation, 32, left, immediate, true);
			else {
				const frame = intFrameOperand(rhs, INT32);
				if (frame !== undefined) finishFrame(relation, 32, left, frame);
				else finishIntegers(relation, 32, left, readInt32Operand(rhs, T1, miss), true);
			}
		};
		if (isInt32(a) && isInt32(b)) {
			finishInt32(a, b);
			return;
		}
		if (isResumeCode(ir, a)) {
			finishInt32(a, b, undefined, readBoxed(a, T0));
			return;
		}
		if (isInteger(a) && isInteger(b)) {
			const left = readWide(a, T0);
			const frame = intFrameOperand(b, WIDE);
			if (frame !== undefined) finishFrame(RELATIONS[op]!, 64, left, frame);
			else finishIntegers(RELATIONS[op]!, 64, left, readWide(b, T1), true);
			return;
		}
		if (isNumber(a) && isNumber(b)) {
			const triesInt32 = mayBeInt32(a) && mayBeInt32(b);
			if (!triesInt32) {
				finishDoubles(readDouble(a, D0), readDouble(b, D1), true);
				return;
			}
			const notInt32 = asm.label();
			finishInt32(a, b, notInt32);
			asm.bind(done);
			laterAt(notInt32, () => {
				finishDoubles(readDouble(a, D0), readDouble(b, D1));
				if (!targets) asm.jump(done);
			});
			return;
		}
		const strict = op === Op.StrictEq || op === Op.StrictNe;
		const equality = strict || op === Op.Eq || op === Op.Ne;
		const unequal = op === Op.StrictNe || op === Op.Ne;
		if (equality) {
			const immediate = equalityImmediate(ir.op[a]!, strict) ? a : b;
			if (equalityImmediate(ir.op[immediate]!, strict)) {
				const other = readBoxed(immediate === a ? b : a, T0);
				if (strict) {
					const constant = readBoxed(immediate, T1);
					finishIntegers(unequal ? "ne" : "eq", 64, other, constant, true);
				} else {
					asm.constant64(TAG, Value.null);
					asm.sub64(TAG, other, TAG);
					finishImmediate(unequal ? "hi" : "ls", 64, TAG, 1, true);
				}
				return;
			}
		}
		const literal = ir.op[a] === Op.Number ? a : b;
		const compared = literal === a ? b : a;
		if (
			strict &&
			ir.op[literal] === Op.Number &&
			isInt32(literal) &&
			current.rep[compared] === BOXED &&
			mayBeInt32(compared)
		) {
			// Integers are mostly int32s, although the runtime also boxes one as a double.
			const notInt32 = asm.label();
			const from = readBoxed(compared, T0);
			requireInt32Word(compared, from, notInt32);
			finishInt32(compared, literal, undefined, from);
			asm.bind(done);
			laterAt(notInt32, () => {
				const notNumber = asm.label();
				finishDoubles(readNumber(compared, D0, notNumber, T0), readDouble(literal, D1));
				if (!targets) asm.jump(done);
				asm.bind(notNumber);
				constantResult(unequal);
				if (!targets) asm.jump(done);
			});
			return;
		}
		if (strict && (isNumber(a) || isNumber(b))) {
			// A Number is strictly equal only to a Number.
			const notNumber = asm.label();
			const doubles = () => {
				const left = readNumber(a, D0, notNumber, T0);
				const right = readNumber(b, D1, notNumber, T1);
				finishDoubles(left, right);
				if (!targets) asm.jump(done);
				asm.bind(notNumber);
				constantResult(op === Op.StrictNe);
			};
			const isWord = (value: number) =>
				isInt32(value) || (current.rep[value] === BOXED && mayBeInt32(value));
			if (isWord(a) && isWord(b)) {
				const notInt32 = asm.label();
				finishInt32(a, b, notInt32);
				asm.bind(done);
				laterAt(notInt32, () => {
					doubles();
					if (!targets) asm.jump(done);
				});
				return;
			}
			doubles();
			asm.bind(done);
			return;
		}
		if (equality && (ir.op[a] === Op.String || ir.op[b] === Op.String)) {
			const value = ir.op[a] === Op.String ? b : a;
			const mayBeString = (kindsHere(value) & Type.string) !== 0;
			if (mayBeString || strict) {
				if (mayBeString) equalsLiteral(value, value === a ? b : a);
				else constantResult(unequal);
				return;
			}
		}
		if (strict) {
			if (comparesWords(kindsHere(a), kindsHere(b)))
				finishIntegers(
					unequal ? "ne" : "eq",
					64,
					readBoxed(a, T0),
					readBoxed(b, T1),
					true,
				);
			else equalsWord();
			return;
		}
		const slow = asm.label();
		const unitAt = orderedUnit(ir, index);
		if (unitAt !== undefined) {
			// Most texts that code compares with a character are one themselves.
			const value = unitAt === a ? b : a;
			openString(T2, value, readBoxed(value, T0), slow);
			asm.load32(TAG, T2, STRING_LENGTH_OFFSET);
			asm.branch32Immediate("ne", TAG, 1, slow);
			asm.load32(TAG, T2, STRING_FLAGS_OFFSET);
			asm.lowBits32(T1, TAG, STRING_KIND_BITS);
			asm.branch32Immediate("ne", T1, STRING_INLINE_LATIN1, slow);
			asm.load8(TAG, T2, STRING_UNITS_OFFSET);
			const relation = RELATIONS[op]!;
			finishImmediate(
				unitAt === a ? SWAPPED[relation] : relation,
				32,
				TAG,
				literalCodeUnit(ir, unitAt)!,
				true,
			);
			asm.bind(done);
			laterAt(slow, compareInRuntime);
			return;
		}
		const notInt32 = asm.label();
		const numbers =
			(kindsHere(a) & Type.number) !== 0 && (kindsHere(b) & Type.number) !== 0;
		if (numbers && mayBeInt32(a) && mayBeInt32(b)) {
			finishInt32(a, b, notInt32);
			if (!targets) asm.jump(done);
		} else asm.jump(notInt32);
		laterAt(notInt32, () => {
			if (numbers && !equality) {
				finishDoubles(readNumber(a, D0, slow, T0), readNumber(b, D1, slow, T1));
				if (!targets) asm.jump(done);
			} else asm.jump(slow);
			asm.bind(slow);
			compareInRuntime();
		});
		asm.bind(done);
	};

	/**
	 * Where a read of an element that gave the guess after it a Number itself goes on. With
	 * `boxed` the code after the read is for that alone, and what gave a boxed value goes there.
	 */
	let guessed:
		| { readonly guess: number; readonly label: number; readonly boxed?: number }
		| undefined;
	/** The boxed word passed directly by a proved array read to its following guess. */
	let loadedForGuess = -1;
	const emitGuessNumber = (index: number) => {
		const a = ir.a[index]!;
		const given = guessed?.guess === index ? guessed : undefined;
		guessed = undefined;
		if (!current.guesses) {
			move(placeIn(current, a), placeIn(current, index));
			return;
		}
		if (locationOf(index) === NO_LOCATION) return;
		const boxed = given?.boxed;
		const { rep, wrapped } = current;
		if (
			rep[a] !== BOXED &&
			(rep[index] === DOUBLE ||
				(rep[index] === INT32 &&
					rep[a] === INT32 &&
					(wrapped[a] !== 1 || bitGuesses?.[index] === 1)))
		) {
			move(placeIn(current, a), placeIn(current, index));
			return;
		}
		if (given === undefined) checkGuess(index);
		else if (boxed === undefined) {
			checkGuess(index);
			asm.bind(given.label);
		} else {
			asm.bind(given.label);
			laterAt(boxed, () => {
				checkGuess(index);
				asm.jump(given.label);
			});
		}
	};
	const emitGuessString = (index: number) => {
		const a = ir.a[index]!;
		if (!current.guesses) {
			move(placeIn(current, a), placeIn(current, index));
			return;
		}
		if (locationOf(index) === NO_LOCATION) return;
		const from = readBoxed(a, T0);
		if (boxedKindsHere(a) !== Type.string) {
			const other = asm.label();
			asm.branchClass(from, STRING_CLASS, false, other);
			laterAt(other, () => {
				asm.move64(RET, from);
				exitTo(generic, index, RET);
			});
		}
		commitGeneral(index, from);
	};
	/** Checks the boxed operand of the `GuessNumber` at `index`, and leaves when it is no such Number. */
	const checkGuess = (index: number) => {
		const a = ir.a[index]!;
		const from = loadedForGuess === index ? LOADED : readBoxed(a, T0);
		loadedForGuess = -1;
		const other = asm.label();
		const done = asm.label();
		if (current.rep[index] === WIDE) {
			const to = defGeneral(index);
			requireInt32Word(a, from, other);
			asm.signExtend64(to, from);
			commitGeneral(index, to);
			asm.bind(done);
			laterAt(other, () => {
				const noNumber = asm.label();
				const noUint32 = asm.label();
				asm.move64(RET, from);
				requireNumber(a, RET, noNumber);
				asm.bitsToDouble(D2, RET);
				asm.toInt32(T2, D2);
				asm.uint32ToDouble(D3, T2);
				asm.branchDouble({ relation: "eq", negated: true }, D3, D2, noUint32);
				asm.branchZero32(T2, true, noUint32);
				asm.move32(T2, T2);
				commitGeneral(index, T2);
				asm.jump(done);
				asm.bind(noUint32);
				exitFromInt32(index, RET);
				asm.bind(noNumber);
				exitTo(generic, index, RET);
			});
			return;
		}
		if (current.rep[index] !== INT32) {
			if (current.rep[index] === DOUBLE) {
				const to = defDouble(index);
				const read = ir.op[a];
				asm.unbox(
					to,
					from,
					boxedKindsHere(a) === Type.number ? undefined : other,
					(read === Op.ViewRead &&
						(ir.a[a] !== ARRAY_VIEW || ir.b[index] !== GuessedNumber.double)) ||
						read === Op.PresentRead ||
						read === Op.FieldRead
						? later
						: undefined,
				);
				commitDouble(index, to);
			} else {
				requireNumber(a, from, other);
				commitGeneral(index, from);
			}
			laterAt(other, () => {
				asm.move64(RET, from);
				exitTo(generic, index, RET);
			});
			return;
		}
		requireInt32Word(a, from, other);
		commitGeneral(index, from);
		if (ir.b[index] === GuessedNumber.index) {
			laterAt(other, () => {
				asm.move64(RET, from);
				exitTo(generic, index, RET);
			});
			return;
		}
		asm.bind(done);
		laterAt(other, () => {
			const noNumber = asm.label();
			const noInt32 = asm.label();
			asm.move64(RET, from);
			// Beyond the int32 tag, a Number has the form of a double.
			requireNumber(a, RET, noNumber);
			if (bitGuesses?.[index] === 1) {
				asm.bitsToDouble(D3, RET);
				asm.toInt32(T2, D3);
				commitGeneral(index, T2);
				asm.jump(done);
				asm.bind(noNumber);
				exitTo(generic, index, RET);
				return;
			}
			asm.bitsToDouble(D0, RET);
			asm.truncateToInt32(T2, D0);
			asm.int32ToDouble(D3, T2);
			asm.branchDouble({ relation: "eq", negated: true }, D3, D0, noInt32);
			asm.branchZero32(T2, true, noInt32);
			commitGeneral(index, T2);
			asm.jump(done);
			asm.bind(noInt32);
			exitFromInt32(index, RET);
			asm.bind(noNumber);
			exitTo(generic, index, RET);
		});
	};

	const emitOnlyUnit = (index: number) => {
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const isInt = current.rep[index] === INT32;
		const to = isInt ? defGeneral(index) : T2;
		const none = asm.label();
		const done = asm.label();
		const ask = () => {
			const elsewhere = asm.label();
			openString(T2, a, readBoxed(a, T0), none);
			asm.load32(TAG, T2, STRING_LENGTH_OFFSET);
			asm.branch32Immediate("ne", TAG, 1, none);
			asm.load32(TAG, T2, STRING_FLAGS_OFFSET);
			asm.lowBits32(T1, TAG, STRING_KIND_BITS);
			asm.branch32Immediate("ne", T1, STRING_INLINE_LATIN1, elsewhere);
			asm.load8(to, T2, STRING_UNITS_OFFSET);
			laterAt(elsewhere, () => {
				asm.constant64(ARG2, boxNumber(0));
				callHelper(HELPERS.codeUnit, (first) => readInto(first, a));
				asm.move32(to, RET);
				asm.jump(done);
			});
		};
		if (a === b) ask();
		else {
			const element = asm.label();
			const unit = readUnit(b, T1);
			asm.branchNegative32(unit, element);
			asm.move32(to, unit);
			laterAt(element, () => {
				ask();
				asm.jump(done);
			});
		}
		asm.bind(done);
		if (isInt) commitGeneral(index, to);
		else {
			asm.int32ToDouble(D0, to);
			resultDouble(index, D0);
		}
		laterAt(none, () => {
			asm.constant32(to, -1);
			asm.jump(done);
		});
	};

	const emitInt32Of = (index: number) => {
		const a = ir.a[index]!;
		const other = asm.label();
		const done = asm.label();
		const to = current.rep[index] === INT32 ? defGeneral(index) : T2;
		/** A NaN and what isn't an int32 come back different. */
		const narrow = (from: Double) => {
			asm.truncateToInt32(to, from);
			asm.int32ToDouble(D3, to);
			asm.branchDouble({ relation: "eq", negated: true }, D3, from, other);
			if (ir.b[index] === 1) asm.branchZero32(to, true, other);
		};
		if (current.rep[a] === INT32) asm.move32(to, readInt(a, T0));
		else if (current.rep[a] === DOUBLE) narrow(readDouble(a, D0));
		else {
			const from = readBoxed(a, T0);
			const notInt32 = asm.label();
			requireInt32Word(a, from, notInt32);
			asm.move32(to, from);
			laterAt(notInt32, () => {
				requireNumber(a, from, other);
				asm.bitsToDouble(D0, from);
				narrow(D0);
				asm.jump(done);
			});
		}
		asm.bind(done);
		if (current.rep[index] === INT32) commitGeneral(index, to);
		else {
			asm.int32ToDouble(D0, to);
			resultDouble(index, D0);
		}
		laterAt(other, () => {
			asm.constant32(to, NO_INT32);
			asm.jump(done);
		});
	};

	const emitNegate = (index: number) => {
		if (current.rep[index] === INT32) {
			emitInt32Arithmetic(index);
			return;
		}
		const a = ir.a[index]!;
		const slow = asm.label();
		const done = asm.label();
		const triesInt32 = current.rep[index] === BOXED && mayBeInt32(a);
		if (isNumber(a) && !triesInt32) {
			const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
			asm.negateDouble(to, readDouble(a, D0));
			resultDouble(index, to);
			return;
		}
		if (triesInt32) {
			const notInt32 = asm.label();
			const from = readBoxed(a, T0);
			requireInt32Word(a, from, notInt32);
			// -0 and -INT32_MIN are doubles.
			asm.branch32Immediate("eq", from, 0, notInt32);
			asm.negate32(T2, from, notInt32);
			integerResult(index, TypedArrayKind.int32, T2);
			asm.jump(done);
			asm.bind(notInt32);
		}
		if ((kindsHere(a) & Type.number) !== 0) {
			const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
			asm.negateDouble(to, readNumber(a, D0, slow, T0));
			resultDouble(index, to);
		} else asm.jump(slow);
		asm.bind(done);
		if (isNumber(a)) return;
		laterAt(slow, () => {
			callHelper(HELPERS.negate, (to) => readInto(to, a));
			checkException();
			resultBoxed(index, RET);
			asm.jump(done);
		});
	};

	const emitToNumber = (index: number) => {
		const a = ir.a[index]!;
		if (current.rep[index] === INT32) {
			commitGeneral(index, readInt(a, T0));
			return;
		}
		if (isNumber(a)) {
			if (current.rep[index] === BOXED && current.rep[a] === BOXED)
				commitGeneral(index, readBoxed(a, T0));
			else resultDouble(index, readDouble(a, D0));
			return;
		}
		const slow = asm.label();
		const done = asm.label();
		const from = readBoxed(a, T0);
		asm.branchUnlessNumber(from, slow);
		resultBoxed(index, from);
		asm.bind(done);
		laterAt(slow, () => {
			if (keepsBigInt(ir, index)) {
				asm.move64(ARG2, from);
				callHelper(HELPERS.unary, (to) => asm.constant32(to, UnaryCode.toNumeric));
			} else
				callHelper(ir.b[index] === 1 ? HELPERS.number : HELPERS.toNumber, (to) =>
					asm.move64(to, from),
				);
			checkException();
			resultBoxed(index, RET);
			asm.jump(done);
		});
	};

	/**
	 * The register holding ToInt32 of a constant, a speculated int32 or a value that may be a
	 * Number; anything else branches to `slow`.
	 */
	const toInt32 = (value: number, temp: General, slow: number): General => {
		if (isConstant(ir.op[value]!)) {
			asm.constant32(temp, constantNumber(value) | 0);
			return temp;
		}
		if (isInteger(value)) return readInt(value, temp);
		if (current.rep[value] === DOUBLE) {
			asm.toInt32(temp, readDouble(value, D3, temp));
			return temp;
		}
		const boxed = readBoxed(value, temp);
		const notInt32 = asm.label();
		const done = asm.label();
		requireInt32Word(value, boxed, notInt32);
		asm.move32(temp, boxed);
		asm.bind(done);
		laterAt(notInt32, () => {
			if (!isNumber(value)) asm.branchUnlessNumber(boxed, slow);
			asm.unbox(D3, boxed);
			asm.toInt32(temp, D3);
			asm.jump(done);
		});
		return temp;
	};

	const bitwise = (op: number, to: General, left: General, right: General) => {
		switch (op) {
			case Op.BitAnd:
				asm.and32(to, left, right);
				return;
			case Op.BitOr:
				asm.or32(to, left, right);
				return;
			case Op.BitXor:
				asm.xor32(to, left, right);
				return;
			default:
				asm.shift32(SHIFTS[op]!, to, left, right);
		}
	};
	/** The bitwise immediate is the literal after ToInt32. */
	const emitBitwiseImmediate = (
		index: number,
		to: General,
		left: General,
		literal: number,
	) => {
		const op = ir.op[index]!;
		const bits = literal | 0;
		const shift = SHIFTS[op];
		if (shift !== undefined ? (bits & 31) === 0 : op !== Op.BitAnd && bits === 0) {
			// What gets a tag needs a clear upper half, which an instruction gives.
			if (
				to !== left ||
				!isInteger(index) ||
				(current.loop !== undefined && isWide(index))
			)
				asm.move32(to, left);
		} else if (shift !== undefined) asm.shift32Immediate(shift, to, left, bits & 31);
		else if (op === Op.BitAnd && bits === 0) asm.zero(to);
		else if (op === Op.BitXor && bits === -1) asm.not32(to, left);
		else return asm.logical32Immediate(LOGICAL[op]!, to, left, bits);
		return true;
	};

	/**
	 * The rotation at `index` by the two shifts and in their order: an object gives each a
	 * Number of its own, and a BigInt throws in the first that has one.
	 */
	const rotateSlowly = (index: number, to: General) => {
		const [object, first] = [vectorWord(0), vectorWord(1)];
		const early = Math.min(ir.a[index]!, ir.b[index]!);
		const late = Math.max(ir.a[index]!, ir.b[index]!);
		const shift = (half: number) => {
			readInto(ARG3, ir.b[half]!);
			callHelper(HELPERS.binary, (to) => asm.constant32(to, BINARY_CODES[ir.op[half]!]!));
			checkException();
		};
		// The map of a call has the words that were stored for its own operation.
		site = early;
		readInto(ARG2, ir.a[late]!);
		asm.storeFrame(ARG2, object);
		if (ir.a[early] !== ir.a[late]) readInto(ARG2, ir.a[early]!);
		shift(early);
		site = late;
		asm.storeFrame(RET, first);
		asm.loadFrame(ARG2, object);
		shift(late);
		asm.unbox(D3, RET);
		asm.toInt32(T2, D3);
		asm.loadFrame(T0, first);
		asm.unbox(D3, T0);
		asm.toInt32(T0, D3);
		asm.or32(to, T0, T2);
	};

	/** Applies the operator of `index`, the last of its run, to all `operands` of that. */
	const emitChain = (index: number, operands: ReadonlyArray<number>) => {
		if (operands.length === 0) return;
		const op = ir.op[index]!;
		const to = defGeneral(index);
		let left = readInt(operands[0]!, T0);
		for (let at = 1; at < operands.length; at++) {
			const result = at === operands.length - 1 ? to : T0;
			const right = readInt(operands[at]!, T1);
			bitwise(op, result, left, right);
			left = result;
		}
		commitGeneral(index, to);
	};

	/**
	 * `&`, `|`, `^`, the shifts and `~`. Number operands convert inline and the result
	 * is an int32, or for `>>>` a uint32; any other operand takes the helper, whose
	 * result may be a BigInt. A speculated int32 result exits when `>>>` leaves the
	 * int32 range or the helper's result is not an int32.
	 */
	const emitBitwise = (index: number) => {
		const op = ir.op[index]!;
		const chain = current.chains?.get(index);
		if (chain !== undefined) {
			emitChain(index, chain);
			return;
		}
		const rotation = body.rotations.get(index);
		const fold = current.folds?.get(index);
		const a = fold?.other ?? rotation?.high ?? ir.a[index]!;
		const b = op === Op.BitNot ? a : (fold?.shifted ?? rotation?.low ?? ir.b[index]!);
		const slow = asm.label();
		const back = asm.label();
		const done = asm.label();
		const isKept = isInteger(index);
		const located = locationOf(index) !== NO_LOCATION;
		const exits = isKept && located && current.hazards[index] !== 0;
		const dest = current.rep[index] === DOUBLE ? T2 : defGeneral(index);
		const inline = (value: number) =>
			isConstant(ir.op[value]!) ||
			current.rep[value] !== BOXED ||
			(kindsHere(value) & Type.number) !== 0;
		// The encoder knows less past a label, so one that nothing jumps to isn't bound.
		const helps = !int32OperandsInline(ir, [a, b], kindsHere, current.integers);
		if (fold !== undefined) {
			const { kind, by, bits, above } = fold;
			const from = readInt(b, T0);
			if (above !== undefined) asm.placeBits32(dest, from, by, bits!, above);
			else if (bits !== undefined) asm.extractBits32(dest, from, by, bits);
			else {
				const other = readInt(a, from === T0 ? T1 : T0);
				asm.logicalShifted32(LOGICAL[op]!, dest, other, from, kind, by);
			}
		} else if (inline(a) && inline(b)) {
			const left = toInt32(a, T0, slow);
			const literal = op === Op.BitNot ? undefined : numericLiteral(b);
			if (rotation !== undefined)
				asm.rotateRight32(dest, left, a === b ? left : toInt32(b, T1, slow), rotation.by);
			else if (op === Op.BitNot) asm.not32(dest, left);
			else if (literal === undefined || !emitBitwiseImmediate(index, dest, left, literal))
				bitwise(op, dest, left, toInt32(b, T1, slow));
			if (exits && (current.hazards[index]! & Hazard.overflow) !== 0) {
				asm.branchNegative32(
					dest,
					int32Exit(index, () => {
						asm.uint32ToDouble(D2, dest);
						asm.box(RET, D2);
					}),
				);
			}
		} else asm.jump(slow);
		if (helps) asm.bind(back);
		if (isWide(index) && current.loop === undefined) asm.move32(dest, dest);
		if (isKept) commitGeneral(index, dest);
		else if (located && op === Op.ShiftRightUnsigned) {
			asm.uint32ToDouble(D2, dest);
			resultDouble(index, D2);
		} else if (located && current.rep[index] === DOUBLE) {
			const to = defDouble(index);
			asm.int32ToDouble(to, dest);
			commitDouble(index, to);
		} else if (located) {
			const to = defGeneral(index);
			asm.tagInt32(to, dest);
			commitGeneral(index, to);
		}
		if (!helps) return;
		asm.bind(done);
		laterAt(slow, () => {
			if (rotation !== undefined) {
				rotateSlowly(index, dest);
				asm.jump(back);
				return;
			}
			readInto(ARG2, a);
			if (op === Op.BitNot) {
				callHelper(HELPERS.unary, (to) => asm.constant32(to, UnaryCode.bitNot));
			} else {
				readInto(ARG3, b);
				callHelper(HELPERS.binary, (to) => asm.constant32(to, BINARY_CODES[op]!));
			}
			checkException();
			if (!isKept) {
				resultBoxed(index, RET);
				asm.jump(done);
				return;
			}
			if (exits) {
				const notInt32 = asm.label();
				asm.branchInt32(RET, false, notInt32);
				asm.move32(dest, RET);
				asm.jump(back);
				asm.bind(notInt32);
				exitFromInt32(index, RET);
				return;
			}
			// The types rule out a BigInt and the bounds a uint32 above the int32 range that
			// isn't read as its bits. The helper may still have boxed an int32 as a double.
			if (located) {
				asm.unbox(D3, RET);
				if (current.wrapped[index] === 1 || isWide(index)) asm.toInt32(dest, D3);
				else asm.truncateToInt32(dest, D3);
			}
			asm.jump(back);
		});
	};

	/** `**`, which always takes the helper. */
	const emitPow = (index: number) => {
		const value = ir.a[index]!;
		if (isSquare(ir, index) && (kindsHere(value) & Type.number) !== 0) {
			const slow = asm.label();
			const done = asm.label();
			const x = readNumber(value, D0, slow, T0);
			const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
			asm.multiplyDouble(to, x, x);
			resultDouble(index, to);
			if (isNumber(value)) return;
			asm.bind(done);
			binarySlowPath(index, slow, done);
			return;
		}
		readInto(ARG2, value);
		readInto(ARG3, ir.b[index]!);
		callHelper(HELPERS.binary, (to) => asm.constant32(to, BinaryCode.pow));
		checkException();
		resultBoxed(index, RET);
	};

	/** Computes a `Math` function here when all arguments are Numbers, or goes to `fallback`. */
	const computeMath = (index: number, name: BuiltinName, fallback: Label) => {
		const start = ir.b[index]!;
		const count = ir.c[index]!;
		if (name === "imul" || name === "clz32") {
			const left = toInt32(ir.operands[start]!, T0, fallback);
			const compute = (to: General) => {
				if (name === "clz32") asm.leadingZeros32(to, left);
				else {
					const right = toInt32(ir.operands[start + 1]!, T1, fallback);
					asm.multiply32(to, left, right);
				}
			};
			if (isInteger(index)) {
				const to = defGeneral(index);
				compute(to);
				commitGeneral(index, to);
				return;
			}
			compute(T2);
			if (current.rep[index] === DOUBLE) {
				const to = defDouble(index);
				asm.int32ToDouble(to, T2);
				commitDouble(index, to);
			} else {
				const to = defGeneral(index);
				asm.boxInt32(to, T2);
				commitGeneral(index, to);
			}
			return;
		}
		const argument = (entry: number, temp: Double) =>
			readNumber(ir.operands[start + entry]!, temp, fallback, T0);
		const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
		if (name === "max" || name === "min") {
			if (count === 0) {
				asm.constantDouble(to, name === "max" ? -Infinity : Infinity);
			} else {
				let accumulator = argument(0, D0);
				for (let entry = 1; entry < count; entry++) {
					const next = argument(entry, D1);
					if (name === "max") asm.maxDouble(D0, accumulator, next);
					else asm.minDouble(D0, accumulator, next);
					accumulator = D0;
				}
				asm.moveDouble(to, accumulator);
			}
			resultDouble(index, to);
			return;
		}
		const x = argument(0, D0);
		switch (name) {
			case "sqrt":
				asm.sqrtDouble(to, x);
				break;
			case "floor":
			case "ceil":
			case "trunc":
			case "round":
				asm.round(name, to, x);
				break;
			case "abs":
				asm.absDouble(to, x);
				break;
			case "fround":
				asm.roundToSingle(to, x);
				break;
			case "pow":
				asm.multiplyDouble(to, x, x);
				break;
			case "sign": {
				// NaN and both zeros are their own sign. The others need no branch, which would
				// go wrong half of the time for mixed signs.
				const same = asm.label();
				asm.moveDouble(D2, x);
				asm.branchDoubleFalsy(D2, asm.near(same));
				asm.doubleToBits(T0, D2);
				asm.constant32(T1, 1);
				asm.constant32(T2, -1);
				asm.select64Immediate(T0, "lt", 64, T0, 0, T2, T1);
				asm.int32ToDouble(D2, T0);
				asm.bind(same);
				asm.moveDouble(to, D2);
				break;
			}
			default:
				throw new Error(`${ir.name}: no code for ${name}`);
		}
		resultDouble(index, to);
	};

	/**
	 * `Math.<name>(...)`: while the runtime's primordial-binding epoch is still the
	 * initial one, `Math` and its members are the realm's own, so reading them runs
	 * no code and the builtin can be computed here on Number arguments. Otherwise the
	 * fallback reads both and calls the member, as the source does.
	 */
	const emitMathCall = (index: number) => {
		const { name } = BUILTINS[ir.a[index]!]!;
		const start = ir.b[index]!;
		const count = ir.c[index]!;
		const fallback = asm.label();
		const done = asm.label();
		loadVmWord(TAG, vm.primordialEpoch);
		asm.branch64Immediate("ne", TAG, SEMANTIC_EPOCH_INITIAL, fallback);
		if (callsMath(ir, index)) {
			callBuiltin(index);
			resultBoxed(index, RET);
		} else computeMath(index, name, fallback);
		asm.bind(done);
		const offset = sites.offsets.get(index)!;
		const state = sites.state.get(index)!;
		const speculative = current.guesses;
		laterAt(fallback, () => {
			storeArguments(start, count);
			stateAddress(ARG2, state);
			const argumentsOnStack = Array.from({ length: count }, (_, entry) =>
				vectorWord(entry),
			);
			callHelper(HELPERS.global, (to) => siteAddress(to, offset));
			checkException();
			asm.storeFrame(RET, receiverSlot);
			siteAddress(ARG2, offset + NAME_SIZE);
			stateAddress(ARG3, state + SITE_SIZE);
			callHelper(HELPERS.getNamed, (to) => asm.move64(to, RET), {
				words: [...argumentsOnStack, receiverSlot],
				usedOperands: true,
			});
			checkException();
			asm.storeFrame(RET, methodSlot);
			asm.move64(ARG4, RET);
			asm.frameAddress(ARG2, vectorBase);
			asm.constant32(ARG3, count);
			callHelper(HELPERS.callMethod, (to) => asm.loadFrame(to, receiverSlot), {
				words: [...argumentsOnStack, receiverSlot, methodSlot],
				usedOperands: true,
			});
			checkException();
			if (!speculative) {
				resultBoxed(index, RET);
				asm.jump(done);
				return;
			}
			const exit = asm.label();
			asm.branchUnlessNumber(RET, exit);
			resultBoxed(index, RET);
			asm.jump(done);
			asm.bind(exit);
			exitTo(generic, index, RET);
		});
	};

	/** CELL = the prototype of the object there, or null. Goes to `proxy` for a Proxy. */
	const stepToPrototype = (proxy: number) =>
		takePrototype(asm, { roles: target.roles, realms }, proxy, laterAt);

	/** `Object.getPrototypeOf(...)`, where `call` has the runtime answer for a Proxy or a primitive. */
	const emitPrototypeOf = (index: number, call: () => void) => {
		const value = ir.operands[ir.b[index]!]!;
		const slow = asm.label();
		const none = asm.label();
		const special = asm.label();
		const array = asm.label();
		const boxed = asm.label();
		const done = asm.label();
		const box = (valueClass: number) =>
			asm.boxPointer(LOADED, CELL, BigInt.asUintN(64, BigInt(valueClass) << 48n));
		const object = readBoxed(value, T0);
		requireObject(object, slow, value);
		asm.payload(CELL, object);
		stepToPrototype(slow);
		asm.branchZero64(CELL, true, none);
		asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
		// The types of functions and then that of an Array lie next to each other.
		asm.sub32Immediate(TAG, TAG, heapType.function);
		asm.branch32Immediate("ls", TAG, heapType.array - heapType.function, special);
		box(OBJECT_CLASS);
		asm.bind(boxed);
		resultBoxed(index, LOADED);
		asm.bind(done);
		laterAt(special, () => {
			asm.branch32Immediate("eq", TAG, heapType.array - heapType.function, array);
			box(CALLABLE_CLASS);
			asm.jump(boxed);
			asm.bind(array);
			box(ARRAY_CLASS);
			asm.jump(boxed);
		});
		laterAt(none, () => {
			asm.constant64(LOADED, Value.null);
			asm.jump(boxed);
		});
		laterAt(slow, () => {
			call();
			asm.jump(done);
		});
	};

	/** A call of a built-in function that nothing can replace. */
	const emitBuiltinCall = (index: number) => {
		const { name, owner } = BUILTINS[ir.a[index]!]!;
		if (isBuiltinTest(ir, index)) {
			if (body.fused[index] === 0) emitComparison(index);
			return;
		}
		if (mutatesArray(ir, index)) {
			const miss = asm.label();
			const done = asm.label();
			const start = ir.b[index]!;
			emitArrayMutation(
				index,
				ir.operands[start]!,
				undefined,
				name === "push" ? ir.operands[start + 1]! : undefined,
				miss,
			);
			asm.bind(done);
			laterAt(miss, () => {
				callBuiltin(index);
				resultBoxed(index, RET);
				asm.jump(done);
			});
			return;
		}
		const call = () => {
			callBuiltin(index);
			resultBoxed(index, RET);
		};
		if (callsUnitBuiltin(ir, index)) {
			const [text, key] = ir.operands.subarray(ir.b[index]);
			const other = () => {
				callBuiltin(index);
				if (current.guesses) exitTo(generic, index, RET);
				else resultBoxed(index, RET);
			};
			emitCodeUnit(index, text!, key!, other, current.guesses);
			return;
		}
		if (name === "getPrototypeOf") {
			emitPrototypeOf(index, call);
			return;
		}
		const first = ir.operands[ir.b[index]!]!;
		const makesUnit =
			owner === "String" && ir.c[index] === 1 && (kindsHere(first) & Type.number) !== 0;
		if (
			owner === "Object" ||
			(owner === "String" && !makesUnit) ||
			builtinHasReceiver(ir.a[index]!) ||
			callsMath(ir, index)
		) {
			call();
			return;
		}
		const slow = asm.label();
		const done = asm.label();
		if (makesUnit) {
			// The VM has the strings of the units that most texts consist of.
			const unboxed = current.rep[first] === INT32;
			const unit = unboxed ? readInt(first, T0) : readBoxed(first, T0);
			if (!unboxed) requireInt32Word(first, unit, slow);
			loadUnitString(unit, slow);
			resultBoxed(index, LOADED);
			asm.bind(done);
			laterAt(slow, () => {
				call();
				asm.jump(done);
			});
			return;
		}
		if (name === "String") {
			const value = ir.operands[ir.b[index]!]!;
			const from = readBoxed(value, T0);
			const isString = kindsHere(value) === Type.string;
			if (!isString) asm.branchClass(from, STRING_CLASS, false, slow);
			resultBoxed(index, from);
			if (isString) return;
		} else {
			computeMath(index, name, slow);
			const start = ir.b[index]!;
			if (ir.operands.subarray(start, start + ir.c[index]!).every(isNumber)) return;
		}
		asm.bind(done);
		laterAt(slow, () => {
			callBuiltin(index);
			if (isInteger(index)) {
				asm.unbox(D3, RET);
				const to = defGeneral(index);
				asm.truncateToInt32(to, D3);
				commitGeneral(index, to);
			} else resultBoxed(index, RET);
			asm.jump(done);
		});
	};
	/** Has the runtime perform a `BuiltinCall`, whose result is in RET. */
	const callBuiltin = (index: number) => {
		const start = ir.b[index]!;
		const receiver = builtinHasReceiver(ir.a[index]!);
		const count = ir.c[index]! - Number(receiver);
		if (ir.a[index] === HAS_OWN_PROPERTY && count > 0) {
			readInto(ARG2, ir.operands[start + 1]!);
			callHelper(HELPERS.ownPropertyTest, (to) => readInto(to, ir.operands[start]!));
			checkException();
			return;
		}
		storeArguments(start + Number(receiver), count);
		if (receiver) readInto(ARG2, ir.operands[start]!);
		else asm.constant64(ARG2, Value.undefined);
		asm.frameAddress(ARG3, vectorBase);
		asm.constant32(ARG4, count);
		const { name, called } = BUILTINS[ir.a[index]!]!;
		if (called)
			callHelper(HELPERS.native, (to) => asm.symbolAddress(to, MATH_ENTRIES.get(name)!));
		else callHelper(HELPERS.builtin, (to) => asm.constant32(to, ir.a[index]!));
		checkException();
	};

	const passBoxed = (value: number, at: number) => {
		const to = ENTRY[at]!;
		readInto(to, value);
	};
	/** Puts the arguments of a call where a private entry with this signature takes them. */
	const passArguments = (
		{ parameters }: Signature,
		start: number,
		count: number,
		checked = false,
		int32 = false,
	) => {
		// Those in memory go first, since a register for one can be that of an argument.
		const places = [...parameters.keys()];
		const inMemory = places.splice(SIGNATURE_REGISTERS);
		for (const at of [...inMemory, ...places]) {
			const kinds = parameters[at];
			const value = at < count ? ir.operands[start + at]! : undefined;
			const isUnboxed = kinds === Type.number;
			if (isUnboxed && !checked && (value === undefined || !isNumberOrNone(value)))
				throw new Error(`${ir.name}: v${site} passes no Number as argument ${at}`);
			if (at >= SIGNATURE_REGISTERS) {
				const to = vectorWord(at - SIGNATURE_REGISTERS);
				if (isUnboxed) asm.storeFrameDouble(readDouble(value!, D0), to);
				else if (value !== undefined) asm.storeFrame(readBoxed(value, T0), to);
				else {
					asm.constant64(T0, Value.undefined);
					asm.storeFrame(T0, to);
				}
				continue;
			}
			if (isUnboxed) {
				if (int32) asm.int32ToDouble(at, readBoxed(value!, T0));
				// Reading one from the frame takes a register, and T1 can be that of an argument.
				else asm.moveDouble(at, readDouble(value!, at, T0));
				continue;
			}
			if (value === undefined) asm.constant64(ENTRY[at]!, Value.undefined);
			else passBoxed(value, at);
		}
	};
	const passDirect = ({ parameters }: DirectEntry, start: number, count: number) => {
		for (let at = 0; at < REGISTER_ARGUMENTS; at++) {
			if ((parameters & (1 << at)) === 0) continue;
			if (at < count) passBoxed(ir.operands[start + at]!, at);
			else asm.constant64(ENTRY[at]!, Value.undefined);
		}
	};
	/** Tells a function that is entered directly what this one knows of its receiver. */
	const passReceived = (direct: DirectEntry, receiver = -1) => {
		if (direct.receives === undefined) return;
		if (ir.op[receiver] === Op.Layout) readInto(CALLEE, receiver);
		else if (
			receives !== undefined &&
			ir.op[receiver] === Op.This &&
			knowsLayout(receives, direct.receives)
		)
			asm.loadFrame(CALLEE, receivedSlot);
		else asm.constant64(CALLEE, -1n);
	};
	const directOffset = target.name === "arm64" ? ARM64_DIRECT_ENTRY : X64_DIRECT_ENTRY;
	const callDirect = (index: number, direct: DirectEntry, taken: TakenExit) =>
		asm.call(
			inputs.callee(index),
			returnOf(taken),
			direct.parameters === 0 ? 0 : directOffset,
		);
	/**
	 * Selects an entry with Number arguments after their producer and callee have
	 * been chosen. Each path commits the result from its own return register.
	 */
	const callKindEntry = (
		version: KindEntry | undefined,
		taken: TakenExit,
		start: number,
		count: number,
		receiver: () => void,
		ordinary: () => void,
		finish: (signature: Signature | undefined) => void,
		integers: boolean,
		checkedByComparison: boolean,
	) => {
		if (version === undefined) {
			ordinary();
			finish(undefined);
			return;
		}
		const { signature } = version;
		const readings = signature.parameters.flatMap((kinds, at) =>
			kinds === Type.number ? [at] : [],
		);
		if (
			!integers &&
			readings.some(
				(at) => at >= count || (kindsHere(ir.operands[start + at]!) & Type.number) === 0,
			)
		) {
			ordinary();
			finish(undefined);
			return;
		}
		const missing = integers
			? []
			: readings.filter((at) => !isNumberOrNone(ir.operands[start + at]!));
		if (missing.length > 0) {
			guards ??= Math.max(0, inputs.guards());
			if (checkedByComparison || guards === 0) {
				ordinary();
				finish(undefined);
				return;
			}
			guards--;
		}
		const miss = asm.label();
		const done = asm.label();
		for (const at of missing) {
			const value = ir.operands[start + at]!;
			requireNumber(value, readBoxed(value, T0), miss);
		}
		passArguments(signature, start, count, true, integers);
		receiver();
		asm.call(inputs.version(version.symbol), returnOf(taken));
		finish(signature);
		asm.bind(done);
		laterAt(miss, () => {
			ordinary();
			finish(undefined);
			asm.jump(done);
		});
	};
	/** Takes the result of a call that a private entry with this signature answered. */
	const takeResult = (index: number, { returns }: Signature) => {
		if (returns === Type.number) resultDouble(index, D0);
		else resultBoxed(index, RET);
		checkException();
	};
	/**
	 * The parameters that come in registers. They stay there when the body reads them all
	 * before anything else. Otherwise the prologue spills them.
	 */
	const parameters = takes === undefined ? [] : parametersOf(ir);
	const inRegisters = parametersLead(ir);
	const spillParameters = () => {
		for (const index of parameters) {
			const at = ir.a[index]!;
			if (at >= SIGNATURE_REGISTERS) continue;
			if (takes!.parameters[at] === Type.number) asm.storeFrameDouble(at, slot(index));
			else asm.storeFrame(ENTRY[at]!, slot(index));
		}
	};
	const takeParameter = (index: number, kinds: number) => {
		const at = ir.a[index]!;
		if (at >= SIGNATURE_REGISTERS) {
			// The caller keeps its vector until the function returns, which writes to it last.
			const offset = (at - SIGNATURE_REGISTERS) * 8;
			asm.loadFrame(T0, argsSlot);
			if (kinds === Type.number) {
				asm.loadDouble(D0, T0, offset);
				resultDouble(index, D0);
			} else {
				asm.load64(T0, T0, offset);
				resultBoxed(index, T0);
			}
			return;
		}
		if (kinds === Type.number) {
			if (!inRegisters) asm.loadFrameDouble(D0, slot(index));
			resultDouble(index, inRegisters ? at : D0);
		} else {
			if (!inRegisters) asm.loadFrame(T0, slot(index));
			resultBoxed(index, inRegisters ? ENTRY[at]! : T0);
		}
	};

	/**
	 * Takes all parameters of a body that starts with them, at the first one that it needs. One
	 * in memory goes through a register that can be the one of another parameter, so it waits.
	 */
	const takeParameters = (first: number) => {
		const needed = parameters.filter((index) => locationOf(index) !== NO_LOCATION);
		if (needed[0] !== first) return;
		const isInMemory = (index: number) => ir.a[index]! >= SIGNATURE_REGISTERS;
		for (const memory of [false, true])
			for (const index of needed)
				if (isInMemory(index) === memory)
					takeParameter(index, takes!.parameters[ir.a[index]!]!);
	};

	/**
	 * Reads the parameter at `first`, and those that follow it before anything else, from the
	 * vector after one look at its length.
	 */
	const readParameters = (block: number, first: number) => {
		const read: Array<number> = [];
		for (let at = first; at < ir.blockStart[block + 1]!; at++) {
			if (ir.op[at] !== Op.Param && !isConstant(ir.op[at]!)) break;
			if (ir.op[at] === Op.Param && locationOf(at) !== NO_LOCATION) read.push(at);
			lastParameterRead = at;
		}
		const load = (index: number) => {
			const offset = ir.a[index]! * 8;
			if (offset <= target.reach.word) asm.load64(defGeneral(index), T1, offset);
			else asm.loadFar64(defGeneral(index), T1, offset);
		};
		const branchWithout = (position: number, to: number) => {
			if (position <= target.immediates) asm.branch32Immediate("le", TAG, position, to);
			else {
				asm.constant32(T2, position);
				asm.branch32("le", TAG, T2, to);
			}
		};
		const last = Math.max(...read.map((index) => ir.a[index]!));
		const incomplete = asm.label();
		const taken = asm.label();
		asm.loadFrame(T1, argsSlot);
		asm.loadFrame(TAG, argcSlot);
		branchWithout(last, incomplete);
		for (let at = 0; at < read.length; at++) {
			const index = read[at]!;
			const next = read[at + 1];
			if (
				next !== undefined &&
				ir.a[next] === ir.a[index]! + 1 &&
				locationOf(index) >= 0 &&
				locationOf(next) >= 0 &&
				ir.a[next] * 8 <= target.reach.word
			) {
				asm.loadPair64(defGeneral(index), defGeneral(next), T1, ir.a[index]! * 8);
				at++;
				continue;
			}
			load(index);
			commitGeneral(index, defGeneral(index));
		}
		asm.bind(taken);
		laterAt(incomplete, () => {
			for (const index of read) {
				const missing = asm.label();
				asm.constant64(defGeneral(index), Value.undefined);
				if (ir.a[index] !== last) {
					branchWithout(ir.a[index]!, asm.near(missing));
					load(index);
				}
				asm.bind(missing);
				commitGeneral(index, defGeneral(index));
			}
			asm.jump(taken);
		});
	};

	/** Gets the parameters of an ordinary call into the registers its body reads. */
	const supplyParameters = (read: ReadonlyArray<number>, taken: Label) => {
		const vector = asm.label();
		asm.constant64(T0, Value.undefined);
		asm.branchBit(COUNT, 31, false, asm.near(vector));
		for (const at of read) {
			const to = ENTRY[at]!;
			asm.select64Immediate(to, "le", 32, COUNT, -(at + 2), to, T0);
		}
		asm.jump(taken);
		asm.bind(vector);
		asm.move64(T0, FIRST);
		for (const at of read) {
			const missing = asm.label();
			asm.constant64(ENTRY[at]!, Value.undefined);
			asm.branch32Immediate("le", COUNT, at, asm.near(missing));
			asm.load64(ENTRY[at]!, T0, at * 8);
			asm.bind(missing);
		}
		asm.jump(taken);
	};

	/** Normalizes arguments inside the frame for bodies that offer only the checked entry. */
	const loadParameters = () => {
		const incomplete = asm.label();
		const taken = asm.label();
		const read = [...new Set(parameters.map((index) => ir.a[index]!))];
		asm.branch32Immediate("gt", COUNT, -(Math.max(...read) + 2), incomplete);
		asm.bind(taken);
		laterAt(incomplete, () => supplyParameters(read, taken));
	};
	/** Writes arguments that came in registers to a vector of the function's own. */
	const buildVector = () => {
		const passed = asm.label();
		const built = asm.label();
		asm.branchNegative32(COUNT, passed);
		asm.bind(built);
		laterAt(passed, () => {
			for (let at = 0; at < REGISTER_ARGUMENTS; at++)
				asm.storeFrame(ENTRY[at]!, passedSlot + at * 8);
			asm.frameAddress(FIRST, passedSlot);
			asm.not32(COUNT, COUNT);
			asm.replaceIncomingArgument(EntryArgument.second, Value.undefined);
			asm.replaceIncomingArgument(EntryArgument.third, 0n);
			asm.jump(built);
		});
	};

	/**
	 * Passes `count` operands from `start` as an ordinary call does, or in a vector if they don't
	 * fit in registers or if that is asked for. `passCounted` passes the rest.
	 */
	const passOrdinary = (
		start: number,
		count: number,
		inRegisters = passesInRegisters(count),
	): number => {
		if (inRegisters) {
			for (let at = 0; at < count; at++) passBoxed(ir.operands[start + at]!, at);
			return ~count;
		}
		if (!callsCompiled) throw new Error(`${ir.name}: the frame has no stack arguments`);
		storeArguments(start, count);
		asm.frameAddress(FIRST, vectorBase);
		asm.constant64(SECOND, Value.undefined);
		asm.passArgumentConstant(EntryArgument.third, 0n);
		return count;
	};
	const passUndefined: FirstArgument = (to) => asm.constant64(to, Value.undefined);
	/**
	 * The last that a site does before it enters a function, as both registers may be homes of
	 * values that other arguments still read.
	 */
	const passCounted = (receiver: FirstArgument, count: number) => {
		receiver(RECEIVER);
		asm.constant32(COUNT, count);
	};
	/** Calls the value in CALLEE, whatever it is, with everything passed but its captures. */
	const callDispatched = (taken: TakenExit, dropsException = false) => {
		const entered = asm.label();
		if (target.sharedCode) {
			if (realms || options.sharesDispatch || once?.[site] === 1) {
				asm.call(SHARED_CODE.dispatch, returnOf(taken, dropsException));
				return;
			}
			// Each call has its own jump: a processor is bad at predicting one that they all share.
			const other = asm.label();
			asm.takeClass(CAPTURES, CALLEE, CALLABLE_CLASS, other);
			asm.loadPair64(CAPTURES, T0, CAPTURES, FUNCTION_ENVIRONMENT_OFFSET);
			asm.negate64(T0, T0);
			asm.bind(entered);
			asm.callRegister(T0, returnOf(taken, dropsException));
			laterAt(other, () => {
				asm.symbolAddress(T0, SHARED_CODE.dispatch);
				asm.jump(entered);
			});
			return;
		}
		emitDispatch(
			asm,
			{ ...target, realms },
			{
				enter: () => asm.jump(entered),
				runtime: (symbol) => asm.symbolAddress(T0, symbol),
			},
		);
		asm.bind(entered);
		asm.callRegister(T0, returnOf(taken, dropsException));
	};
	/** A finally that propagates the exception still uses its landing's value. */
	const dropsExceptionAt = (index: number): boolean => {
		const check = ir.blockStart[analysis.blockOf[index]! + 1]! - 1;
		if (ir.op[check] !== Op.Check) return false;
		const landing = ir.c[check]!;
		const end = ir.blockStart[landing + 1]!;
		let exception = ir.blockStart[landing]!;
		while (exception < end && ir.op[exception] === Op.Phi) exception++;
		const { userStart } = analysis.uses;
		return (
			exception < end &&
			ir.op[exception] === Op.Exception &&
			userStart[exception] === userStart[exception + 1]
		);
	};
	/** Calls a value that this function knows nothing of. */
	const emitDispatchedCall = (
		index: number,
		callee: number,
		receiver: number | undefined,
		start: number,
		count: number,
	) => {
		const taken = beginExit(HELPERS.callMethod, { enters: true });
		const counted = passOrdinary(start, count);
		readInto(CALLEE, callee);
		passCounted(
			receiver === undefined ? passUndefined : (to) => readInto(to, receiver),
			counted,
		);
		callDispatched(taken, taken.handler !== undefined && dropsExceptionAt(index));
		endExit(taken);
		guessedResult(index);
	};

	/**
	 * Goes to `checked` when the method that was read is the callee that code expects, and
	 * otherwise to `miss`. From `remembers` on, the site at ROW keeps that it is.
	 */
	const checkMethod = (
		read: number,
		expected: number,
		remembers: Label,
		miss: Label,
		checked: Label,
	) => {
		asm.zero(ROW);
		asm.bind(remembers);
		const callee = readBoxed(read, T1);
		openCallable(LOADED, callee, miss);
		asm.load64(T0, LOADED, PLAIN_FUNCTION_ENTRY_OFFSET);
		asm.symbolAddress(TAG, inputs.entry(expected));
		asm.branchNegation64(T0, TAG, false, miss);
		asm.branchZero64(ROW, true, checked);
		// A row that has it already goes for another shape than this one.
		asm.load64(TAG, ROW, SITE_CACHE_OFFSET + CACHE_ANSWERED_SHAPE_OFFSET);
		asm.branchTest32(TAG, 1, true, checked);
		asm.move64(LOADED, callee);
		callBody("checkedMethod");
		asm.jump(checked);
	};

	/**
	 * Calls the loaded function directly when its code is the callee's. The property or
	 * binding read that loaded it already ran, so the comparison also covers a replaced
	 * method, an override, a getter and a borrowed receiver.
	 */
	const emitGuardedCall = (index: number, integers: boolean) => {
		const op = ir.op[index]!;
		const start = ir.b[index]!;
		const prefix = guardedPrefix(op);
		const count = ir.c[index]! - prefix;
		const target = ir.callees[ir.a[index]!]!;
		const certain = target.kind === "symbol" && target.certain === true;
		const environment = target.kind === "symbol" && target.environment === true;
		const returned = asm.label();
		const speculative = current.guesses && speculatesResult(ir, index);
		const callLoaded = (exit = taken) => {
			callDispatched(exit);
			if (!speculative) return;
			endExit(exit);
			checkException();
			exitTo(generic, index, RET);
		};
		const signature = calledSignature(ir, index);
		const direct =
			signature === undefined && target.kind === "symbol" ? target.direct : undefined;
		const version = target.kind === "symbol" ? target.version : undefined;
		const constructs = target.kind === "symbol" && target.constructs === true;
		const { unchecked, remembers } = checkedCall?.call === index ? checkedCall : {};
		checkedCall = undefined;
		const checked = asm.label();
		if (unchecked !== undefined) asm.bind(checked);
		const taken = beginExit(HELPERS.callMethod, { constructs, enters: true });
		const further = furtherFields(ir, index);
		// A signature is the callee's own, so a miss passes them the ordinary way first.
		const counted =
			signature === undefined && direct === undefined
				? passOrdinary(start + prefix, count, further === 0 && passesInRegisters(count))
				: 0;
		// The read of a checked callee leaves out what only its captures need.
		const needsCallee = unchecked === undefined || direct?.environment !== false;
		if (environment) {
			if (direct === undefined) asm.constant64(CALLEE, Value.undefined);
		} else if (needsCallee) readInto(CALLEE, ir.operands[start]!);
		const passReceiver: FirstArgument = (to) => {
			if (op === Op.GuardedCallMethod) {
				// Late receiver boxing must leave all four signature arguments intact.
				readInto(to, receiverOf(ir, ir.operands[start + 1]!), SLOT_DOUBLE);
			} else passUndefined(to);
		};
		const miss = asm.label();
		// The function that made this one, in this realm, made a certain callee as well.
		if (environment) {
			if (direct?.environment !== false) readInto(CAPTURES, ir.operands[start]!);
		} else if (certain || unchecked !== undefined) {
			if (needsCallee) asm.payload(CAPTURES, CALLEE);
		} else if (realms) {
			requireCell(CAPTURES, CALLEE, heapType.function, miss, ir.operands[start]);
			asm.symbolAddress(T0, inputs.calleeRow(ir.a[index]!));
			asm.load32(T0, T0, DefinitionField.function);
			asm.load32(TAG, CAPTURES, FUNCTION_INDEX_OFFSET);
			asm.branch32("ne", TAG, T0, miss);
			// Entering a function of another realm switches realms, which the runtime does.
			asm.load64(T0, CAPTURES, RealmFunction.realm);
			loadVmWord(TAG, RealmVm.currentRealm);
			asm.branch64("ne", TAG, T0, miss);
		} else {
			openCallable(CAPTURES, CALLEE, miss);
			if (direct?.environment === false)
				asm.load64(T0, CAPTURES, PLAIN_FUNCTION_ENTRY_OFFSET);
			else asm.loadPair64(CAPTURES, T0, CAPTURES, FUNCTION_ENVIRONMENT_OFFSET);
			asm.symbolAddress(TAG, inputs.entry(ir.a[index]!));
			asm.branchNegation64(T0, TAG, false, miss);
		}
		if (
			!environment &&
			(certain || realms || unchecked !== undefined) &&
			direct?.environment !== false
		)
			asm.load64(CAPTURES, CAPTURES, FUNCTION_ENVIRONMENT_OFFSET);
		if (direct !== undefined) {
			const receiver = () => {
				if (direct.receiver) passReceiver(RECEIVER);
			};
			const ordinary = () => {
				passDirect(direct, start + prefix, count);
				const known = op === Op.GuardedCallMethod ? ir.operands[start + 1]! : -1;
				// Its register can be the one that takes the receiver.
				const moved = ir.op[known] === Op.Layout && locationOf(known) === RECEIVER;
				if (moved) asm.move64(T0, RECEIVER);
				receiver();
				if (moved) asm.move64(CALLEE, T0);
				else passReceived(direct, known);
				callDirect(ir.a[index]!, direct, taken);
			};
			if (version === undefined) ordinary();
			else
				callKindEntry(
					version,
					taken,
					start + prefix,
					count,
					receiver,
					ordinary,
					(signature) => {
						endExit(taken);
						if (signature !== undefined) takeResult(index, signature);
						else {
							resultBoxed(index, RET);
							checkException();
						}
					},
					integers,
					comparedEntries.has(index),
				);
		} else {
			if (signature === undefined) passCounted(passReceiver, counted);
			else {
				passArguments(signature, start + prefix, count);
				passReceiver(RECEIVER);
				if (further > 0 || usesVector(signature))
					asm.frameAddress(ARGS[ENTRY_VECTOR], vectorBase);
				keepFurtherFields(further);
			}
			asm.call(inputs.callee(ir.a[index]!), returnOf(taken));
		}
		const unboxed = signature?.returns === Type.number;
		const separate = (direct !== undefined && version !== undefined) || unboxed;
		if (unboxed) {
			endExit(taken);
			takeResult(index, signature);
		}
		if (separate) asm.bind(returned);
		if (unchecked !== undefined)
			laterAt(unchecked, () =>
				checkMethod(ir.operands[start]!, ir.a[index]!, remembers!, miss, checked),
			);
		if (!certain)
			laterAt(miss, () => {
				const passed = signature === undefined && direct === undefined;
				let missed = taken;
				if (unchecked === undefined)
					passCounted(
						passReceiver,
						passed ? counted : passOrdinary(start + prefix, count),
					);
				else {
					// Nothing of the call came before the test of a read's value.
					missed = beginExit(HELPERS.callMethod, { constructs, enters: true });
					const all = passOrdinary(start + prefix, count);
					readInto(CALLEE, ir.operands[start]!);
					passCounted(passReceiver, all);
				}
				callLoaded(missed);
				if (speculative) return;
				if (separate) {
					endExit(missed);
					resultBoxed(index, RET);
					checkException();
				}
				asm.jump(returned);
			});
		if (separate) return;
		asm.bind(returned);
		endExit(taken);
		resultBoxed(index, RET);
		checkException();
	};

	/**
	 * Leaves the current version after `index`, whose boxed result is in `result`,
	 * for `target`: every value live past `index` moves to its place there, converted
	 * to that version's representation, and `target` continues with the next
	 * operation. Exits run no helper, so caller-saved registers still hold their
	 * values here.
	 */
	const exitTo = (target: Plan | undefined, index: number, result: General) => {
		if (!target) throw new Error(`${ir.name}: exit from v${index} without a target`);
		const label = asm.label();
		exits.push({ target, after: index, label });
		const pending: Array<{ from: Place; to: Place }> = [];
		if (target.location[index] !== NO_LOCATION)
			pending.push({
				from: { value: index, at: result, rep: BOXED },
				to: placeIn(target, index),
			});
		const here = current.location;
		const there = target.location;
		for (const value of liveAcross(2 * index + 1)) {
			if (value === index) continue;
			if (here[value] === there[value] && current.rep[value] === target.rep[value])
				continue;
			pending.push({ from: placeIn(current, value), to: placeIn(target, value) });
		}
		parallelMove(pending);
		asm.jump(label);
	};

	/**
	 * Leaves after an operation that was to give an int32 and gave another Number: for the
	 * doubles version, unless that counts on an int32 there as well or wasn't made for it.
	 */
	const exitFromInt32 = (index: number, result: General) => {
		const takesDoubles = overflows[index] === 0 && fromIndex?.[index] !== 1;
		exitTo(takesDoubles ? doubles : generic, index, result);
	};

	/**
	 * The located values live across `position`, from a sweep over values in the
	 * order their ranges start, then without the values in a hole there, whose
	 * registers other values may hold. Every version locates the same values. Exits
	 * ask in nearly increasing order, so the sweep restarts only when a position goes
	 * backwards.
	 */
	let sweepPosition = -1;
	let sweepNext = 0;
	let sweepActive: Array<number> = [];
	const liveAcross = (position: number): ReadonlyArray<number> => {
		if (position < sweepPosition) {
			sweepNext = 0;
			sweepActive = [];
		}
		for (; sweepNext < ir.length && 2 * sweepNext + 1 <= position; sweepNext++)
			if (body.located[sweepNext] !== RegClass.none) sweepActive.push(sweepNext);
		sweepActive = sweepActive.filter((value) => live.end[value]! > position);
		sweepPosition = position;
		return sweepActive.filter((value) => liveAfter(live, value, position));
	};

	interface Place {
		readonly value: number;
		readonly at: number;
		readonly rep: number;
	}
	const placeIn = (version: Plan, given: number): Place => {
		const value = version.guesses ? foundMethod(given) : given;
		return { value, at: version.location[value]!, rep: version.rep[value]! };
	};
	/** The guarded call that alone reads the method at `index`, or -1. */
	const guardedCallOf = (index: number): number => {
		const { userStart, users } = analysis.uses;
		if (userStart[index + 1]! - userStart[index]! !== 1) return -1;
		const call = users[userStart[index]!]!;
		return ir.op[call] === Op.GuardedCallMethod && ir.operands[ir.b[call]!] === index
			? call
			: -1;
	};
	/** The script method for which a call checks this read's result. */
	const expectedMethod = (index: number) => {
		const { userStart, users } = analysis.uses;
		for (let use = userStart[index]!; use < userStart[index + 1]!; use++) {
			const user = users[use]!;
			const isGuard =
				(ir.op[user] === Op.IsCallee && ir.b[user] === index) ||
				(ir.op[user] === Op.GuardedCallMethod && ir.operands[ir.b[user]!] === index);
			if (!isGuard) continue;
			const callee = ir.callees[ir.a[user]!]!;
			if (callee.kind === "symbol") return callee;
		}
		return undefined;
	};
	/**
	 * The guarded call that comes right behind the method read at `index`, if that alone reads
	 * the method, or -1. Nothing can then run between the test of the row and the call.
	 */
	const callBehind = (index: number): number => {
		const call = guardedCallOf(index);
		if (
			call < 0 ||
			realms ||
			analysis.blockOf[call] !== analysis.blockOf[index] ||
			comparedEntries.has(call) ||
			enteredAfter < call
		)
			return -1;
		const callee = ir.callees[ir.a[call]!]!;
		if (callee.kind !== "symbol" || callee.certain || callee.environment) return -1;
		for (let between = index + 1; between < call; between++)
			if (!isConstant(ir.op[between]!)) return -1;
		return call;
	};
	/**
	 * The literals between the method read at `index` and the only call with that method, when
	 * the call adds or removes one element and comes right behind. Until then nothing can run
	 * that changes the Array, and nothing asks for the method.
	 */
	const textsBeforeMutation = (index: number): Array<number> | undefined => {
		const { userStart, users } = analysis.uses;
		if (!arrayReads.has(index) || userStart[index + 1]! - userStart[index]! !== 1) return;
		const call = users[userStart[index]!]!;
		if (
			analysis.blockOf[call] !== analysis.blockOf[index] ||
			enteredAfter < call ||
			passedTo(ir, call) !== (ir.names[ir.b[index]!] === "push" ? 2 : 1)
		)
			return;
		const texts = [];
		for (let between = index + 1; between < call; between++) {
			if (ir.op[between] === Op.String) texts.push(between);
			else if (!isConstant(ir.op[between]!)) return;
		}
		return texts;
	};
	/**
	 * Whether the call of the collection method or the `charCodeAt` read at `index` can do that
	 * read as well, as nothing between the two does anything that the read might see.
	 */
	const readsInCall = (index: number): boolean => {
		const { userStart, users } = analysis.uses;
		if (userStart[index + 1]! - userStart[index]! !== 1) return false;
		const call = users[userStart[index]!]!;
		if (
			!collectionReads.has(index) &&
			!(canLoadCharCodeAt(ir, call) && ir.operands[ir.b[call]!] === index)
		)
			return false;
		if (analysis.blockOf[call] !== analysis.blockOf[index] || enteredAfter < call)
			return false;
		for (let between = index + 1; between < call; between++)
			if (ir.op[between] !== Op.String && !isConstant(ir.op[between]!)) return false;
		return true;
	};
	/** Calls the collection method that `read` found, or leaves to find it. */
	const emitCollectionCall = (index: number, read: number, reads: boolean) => {
		const { passed, call, callFound } = collectionReads.get(read)!;
		const start = ir.b[index]!;
		const taken = beginExit(HELPERS.callMethod, { enters: true });
		passOrdinary(start + 1, passed);
		if (reads) stateAddress(ROW, sites.state.get(read)!);
		else readInto(CALLEE, read);
		readInto(RECEIVER, ir.operands[start]!);
		asm.call(SHARED_CODE[reads ? call : callFound], returnOf(taken));
		endExit(taken);
		guessedResult(index);
	};
	/**
	 * Whether the call of the RegExp method read at `index` can do that read as well, as
	 * nothing between the two does anything that the read might see.
	 */
	const readsInRegExpCall = (index: number): boolean => {
		const { userStart } = analysis.uses;
		const call = regexpCallBehind(ir, index);
		return (
			call >= 0 && userStart[index + 1]! - userStart[index]! === 1 && enteredAfter >= call
		);
	};
	/** Calls the method `read` of a RegExp, which nothing has read yet. */
	const emitRegExpCall = (index: number, read: number) => {
		const start = ir.b[index]!;
		readInto(ARG2, ir.operands[start + 2]!);
		siteAddress(ARG3, sites.offsets.get(read)!);
		stateAddress(ARG4, sites.state.get(read)!);
		callHelper(REGEXP_CALLS.get(ir.a[index]!)!, (to) =>
			readInto(to, ir.operands[start + 1]!),
		);
		resultBoxed(index, RET);
		if (unanswered !== undefined) checkException();
	};
	/**
	 * The test that ends the block of the method read at `index`, when that comes right behind
	 * the read and asks whether it gave the function whose body follows, or -1.
	 */
	const testBehind = (index: number): number => {
		const last = ir.blockStart[analysis.blockOf[index]! + 1]! - 1;
		if (realms || ir.op[last] !== Op.Branch || enteredAfter < last) return -1;
		const test = ir.a[last]!;
		if (
			ir.op[test] !== Op.IsCallee ||
			ir.b[test] !== index ||
			ir.c[test] !== CalleeTest.calls ||
			test < index ||
			body.fused[test] !== 1
		)
			return -1;
		for (let between = index + 1; between < last; between++)
			if (between !== test && !isConstant(ir.op[between]!)) return -1;
		return test;
	};
	/** Whether only `test`, and code for another function than it asks for, needs the method. */
	const onlyOthersRead = (index: number, test: number): boolean => {
		otherFunctions ??=
			blocksOfOtherAnswers(ir, analysis, (each) => ir.op[each] === Op.IsCallee) ??
			new Int32Array(ir.blocks);
		const { userStart, users } = analysis.uses;
		for (let use = userStart[index]!; use < userStart[index + 1]!; use++) {
			const user = users[use]!;
			if (user !== test && otherFunctions[analysis.blockOf[user]!] !== test + 1)
				return false;
		}
		return true;
	};
	/** The `SiteMethod` that a `MethodRead` gives in code that guesses, or the value itself. */
	const foundMethod = (value: number) =>
		ir.op[value] === Op.MethodRead ? ir.operands[ir.b[value]! + 2]! : value;
	/** One move between places, converting the representation on the way. */
	const move = (from: Place, to: Place) => {
		if (
			from.at === to.at &&
			from.rep === to.rep &&
			(from.at >= 0 || slots.of[from.value] === slots.of[to.value])
		)
			return;
		if (to.at === IN_SLOT && from.at >= 0 && from.rep === to.rep) {
			if (from.at >= DOUBLE_BASE)
				asm.storeFrameDouble(from.at - DOUBLE_BASE, slot(to.value));
			else asm.storeFrame(from.at, slot(to.value));
			return;
		}
		const constant = from.at === NO_LOCATION && isConstant(ir.op[from.value]!);
		if (to.rep === DOUBLE) {
			const target = to.at >= DOUBLE_BASE ? to.at - DOUBLE_BASE : SLOT_DOUBLE;
			if (constant) asm.constantDouble(target, constantNumber(from.value));
			else if (from.rep === DOUBLE) {
				if (from.at >= DOUBLE_BASE) {
					if (from.at - DOUBLE_BASE !== target)
						asm.moveDouble(target, from.at - DOUBLE_BASE);
				} else asm.loadFrameDouble(target, slot(from.value));
			} else {
				const reg = from.at >= 0 ? from.at : T1;
				if (from.at < 0) asm.loadFrame(T1, slot(from.value));
				if (from.rep !== BOXED) intToDouble(target, from.value, reg);
				else asm.unbox(target, reg);
			}
			if (to.at === IN_SLOT) asm.storeFrameDouble(target, slot(to.value));
			return;
		}
		const target = to.at >= 0 ? to.at : T1;
		if (to.rep === WIDE) {
			if (constant) asm.constant64(target, BigInt(constantNumber(from.value)));
			else {
				const reg = from.at >= 0 ? from.at : target;
				if (from.at < 0) asm.loadFrame(target, slot(from.value));
				if (from.rep === WIDE) {
					if (reg !== target) asm.move64(target, reg);
				} else if (from.rep !== INT32)
					throw new Error(`${ir.name}: v${from.value} moves into integer v${to.value}`);
				else if (current.wrapped[from.value] === 1) asm.move32(target, reg);
				else asm.signExtend64(target, reg);
			}
		} else if (to.rep === INT32) {
			// Only int32 values and constants flow into an int32 phi.
			if (constant) asm.constant32(target, constantNumber(from.value));
			else if (from.rep !== INT32)
				throw new Error(`${ir.name}: v${from.value} moves into int32 v${to.value}`);
			else if (from.at >= 0) {
				if (from.at !== target) asm.move64(target, from.at);
			} else asm.loadFrame(target, slot(from.value));
		} else if (constant) asm.constant64(target, constantBoxed(from.value));
		else if (from.rep === BOXED) {
			if (from.at >= 0) {
				if (from.at !== target) asm.move64(target, from.at);
			} else asm.loadFrame(target, slot(from.value));
		} else if (from.rep !== DOUBLE) {
			const reg = from.at >= 0 ? from.at : T1;
			if (from.at < 0) asm.loadFrame(T1, slot(from.value));
			boxInt(target, from.value, reg);
		} else {
			let source: Double;
			if (from.at >= DOUBLE_BASE) source = from.at - DOUBLE_BASE;
			else {
				asm.loadFrameDouble(SLOT_DOUBLE, slot(from.value));
				source = SLOT_DOUBLE;
			}
			asm.box(target, source);
		}
		if (to.at === IN_SLOT) asm.storeFrame(target, slot(to.value));
	};

	// Scratch for `parallelMove`, indexed by place key; every call leaves it reset.
	const pendingReads = scratch.int32(64 + slots.count);
	const writerOf = scratch.int32(64 + slots.count).fill(-1);
	const firstReader = scratch.int32(64 + slots.count).fill(-1);
	// And indexed by move, grown to the largest move so far: every jump that passes
	// phi arguments makes a move, too many to allocate for each.
	let moveSource: Int32Array = new Int32Array(8);
	let moveDestination: Int32Array = new Int32Array(8);
	let moveNextReader: Int32Array = new Int32Array(8);
	let moveDone: Uint8Array = new Uint8Array(8);
	// Registers are numbered below 64 and slots above; -1 is no place, such as a
	// constant source, and never blocks a move.
	const placeKey = (place: Place) =>
		place.at >= 0 ? place.at : place.at === IN_SLOT ? 64 + slots.of[place.value]! : -1;

	/**
	 * Performs moves as if all at once: a move waits while another still reads its
	 * destination, and a cycle parks one source in a register no move writes.
	 *
	 * Exits of wide functions move hundreds of values, so readiness is tracked with
	 * reader counts per place instead of rescanning the pending moves. Every place
	 * has at most one writer, so once no move is ready the rest form disjoint simple
	 * cycles; parking one source lets its whole cycle drain before the next park
	 * reuses the cycle register.
	 */
	const parallelMove = (moves: ReadonlyArray<{ from: Place; to: Place }>) => {
		const count = moves.length;
		if (count <= 1) {
			if (count === 1) move(moves[0]!.from, moves[0]!.to);
			return;
		}
		const from = moves.map((entry) => entry.from);
		if (count > moveSource.length) {
			moveSource = scratch.int32(2 * count);
			moveDestination = scratch.int32(2 * count);
			moveNextReader = scratch.int32(2 * count);
			moveDone = scratch.uint8(2 * count);
		}
		const source = moveSource;
		const destination = moveDestination;
		const nextReader = moveNextReader;
		const done = moveDone.fill(0, 0, count);
		for (let index = 0; index < count; index++) {
			const read = placeKey(from[index]!);
			const write = placeKey(moves[index]!.to);
			source[index] = read;
			destination[index] = write;
			if (read >= 0) {
				pendingReads[read] = pendingReads[read]! + 1;
				nextReader[index] = firstReader[read]!;
				firstReader[read] = index;
			}
			if (write >= 0) {
				// A second writer would never become ready, and the cycle breaking would spin.
				if (writerOf[write]! >= 0)
					throw new Error(
						`${ir.name}: two moves write v${moves[index]!.to.value}'s place`,
					);
				writerOf[write] = index;
			}
		}
		const isReady = (index: number) => {
			const place = destination[index]!;
			return place < 0 || pendingReads[place]! - (source[index] === place ? 1 : 0) === 0;
		};
		const ready: Array<number> = [];
		for (let index = 0; index < count; index++) if (isReady(index)) ready.push(index);
		const release = (place: number) => {
			const freed = writerOf[place]!;
			if (freed >= 0 && !done[freed] && isReady(freed)) ready.push(freed);
		};
		let remaining = count;
		let scan = 0;
		while (remaining > 0) {
			const index = ready.pop();
			if (index === undefined) {
				while (done[scan]) scan++;
				const parkedFrom = from[scan]!;
				const parked: Place =
					parkedFrom.rep === DOUBLE
						? { value: parkedFrom.value, at: DOUBLE_BASE + CYCLE_DOUBLE, rep: DOUBLE }
						: { value: parkedFrom.value, at: T2, rep: parkedFrom.rep };
				move(parkedFrom, parked);
				const place = source[scan]!;
				for (
					let reader = firstReader[place]!;
					reader >= 0;
					reader = nextReader[reader]!
				) {
					if (done[reader]) continue;
					from[reader] = parked;
					source[reader] = -1;
				}
				pendingReads[place] = 0;
				release(place);
				continue;
			}
			if (done[index]) continue;
			done[index] = 1;
			remaining--;
			move(from[index]!, moves[index]!.to);
			const place = source[index]!;
			if (place < 0) continue;
			pendingReads[place] = pendingReads[place]! - 1;
			release(place);
		}
		for (const { from: read, to: write } of moves) {
			const readKey = placeKey(read);
			const writeKey = placeKey(write);
			if (readKey >= 0) {
				pendingReads[readKey] = 0;
				firstReader[readKey] = -1;
			}
			if (writeKey >= 0) writerOf[writeKey] = -1;
		}
	};

	/** Values a control-flow edge carries besides the destination's phis. */
	const liveIns = new Map<number, ReadonlyArray<number>>();
	const liveIntoBlock = (block: number): ReadonlyArray<number> => {
		let known = liveIns.get(block);
		if (known !== undefined) return known;
		const first = ir.blockStart[block]!;
		const here: Array<number> = [];
		for (let value = 0; value < first; value++)
			if (body.located[value] !== RegClass.none && atPosition(value, 2 * first))
				here.push(value);
		liveIns.set(block, (known = here));
		return known;
	};
	const includeEdgeMoves = (
		from: Plan,
		to: Plan,
		block: number,
		moves: Array<{ from: Place; to: Place }>,
	) => {
		if (from === to) return;
		for (const value of liveIntoBlock(block)) {
			const source = placeIn(from, value);
			const destination = placeIn(to, value);
			if (
				destination.at !== NO_LOCATION &&
				(source.at !== destination.at || source.rep !== destination.rep)
			)
				moves.push({ from: source, to: destination });
		}
	};
	let edgeLabels = new Map<Plan, Map<number, Label>>();
	const edgeLabel = (block: number): Label => {
		const to = planAt(block);
		const label = blockLabels[block]!;
		if (regional === undefined || currentVersion !== first || current === to)
			return label;
		let edges = edgeLabels.get(current);
		if (edges === undefined) edgeLabels.set(current, (edges = new Map<number, Label>()));
		const found = edges.get(block);
		if (found !== undefined) return found;
		const moves: Array<{ from: Place; to: Place }> = [];
		includeEdgeMoves(current, to, block, moves);
		if (moves.length === 0) return label;
		const entry = asm.label();
		edges.set(block, entry);
		laterAt(entry, () => {
			parallelMove(moves);
			asm.jump(label);
		});
		return entry;
	};
	/** Continues at a block, which takes no jump when its code is next. */
	const goTo = (block: number) => {
		const label = blockLabels[block]!;
		if (following < 0 || label !== blockLabels[following]) asm.jump(label);
	};
	/**
	 * Finds the blocks of the current version that take no code where they are, as they only
	 * jump, and marks them. Whatever goes to one that moves nothing goes to its target instead.
	 * The moves on the way out of a loop or to a handler come after the body, so that the code
	 * that goes on has no jump over them. A loop header has its poll.
	 */
	const placeJumps = (region?: Uint8Array): Uint8Array | undefined => {
		choices = findChoices(region);
		const loopOf = analysis.loops?.innermost;
		/** Whether a block is where the one before it leaves a loop or goes when it throws. */
		const leavesFor = (block: number) => {
			const last = ir.blockStart[block]! - 1;
			return ir.op[last] === Op.Check
				? ir.c[last] === block
				: ir.op[last] === Op.Branch &&
						(ir.b[last] === block || ir.c[last] === block) &&
						loopOf !== undefined &&
						loopOf[block] !== loopOf[block - 1];
		};
		const chosen = new Set(
			[...choices.values()].flatMap(({ truthy, falsy }) => [truthy, falsy]),
		);
		if (region === undefined) firstChosen = chosen;
		let placed: Uint8Array | undefined;
		for (let block = ir.blocks - 1; block > 0; block--) {
			const jump = ir.blockStart[block]!;
			if (chosen.has(block)) {
				placed ??= scratch.uint8(ir.blocks);
				placed[block] = 1;
				continue;
			}
			if (
				ir.op[jump] !== Op.Jump ||
				ir.blockStart[block + 1] !== jump + 1 ||
				loopHeader[block] === 1 ||
				(region !== undefined && region[block] !== 1)
			)
				continue;
			const target = ir.a[jump]!;
			if (
				currentVersion === first &&
				(planAt(block) !== first || planAt(target) !== first)
			)
				continue;
			if (target <= block && rotated !== undefined && rotated[target] !== 0) continue;
			const guards = loopChecks.header.subarray(0, loopChecks.count).includes(target);
			if (!guards && staysPut(jump)) blockLabels[block] = blockLabels[target]!;
			else if (leavesFor(block))
				later(() => {
					asm.bind(blockLabels[block]!);
					emitControl(block, jump);
				});
			else continue;
			placed ??= scratch.uint8(ir.blocks);
			placed[block] = 1;
		}
		return placed;
	};
	/**
	 * The branches on a comparison of int32 values after which both ways only jump to one
	 * block, and give it values that are the same or in place but for one: `if (a > b) a = b`.
	 * The comparison then selects that value, which a processor can't mispredict.
	 */
	const findChoices = (region?: Uint8Array): Map<number, Choice> => {
		const found = new Map<number, Choice>();
		const { predecessorStart } = analysis.predecessors;
		// A literal that the jump passes stands in front of it.
		const onlyJumps = (block: number) => {
			const jump = ir.blockStart[block + 1]! - 1;
			return (
				ir.op[jump] === Op.Jump &&
				ir.op.subarray(ir.blockStart[block], jump).every((op) => op === Op.Number) &&
				predecessorStart[block + 1]! - predecessorStart[block]! === 1
			);
		};
		const outer = current;
		for (let block = 0; block < ir.blocks; block++) {
			if (region !== undefined && region[block] !== 1) continue;
			const branch = ir.blockStart[block + 1]! - 1;
			const [test, truthy, falsy] = [ir.a[branch]!, ir.b[branch]!, ir.c[branch]!];
			if (
				ir.op[branch] !== Op.Branch ||
				!onlyJumps(truthy) ||
				!onlyJumps(falsy) ||
				body.fused[test] !== 1 ||
				!isComparison(ir.op[test]!)
			)
				continue;
			const [one, other] = [
				ir.blockStart[truthy + 1]! - 1,
				ir.blockStart[falsy + 1]! - 1,
			];
			const target = ir.a[one]!;
			const plan = planAt(block);
			if (
				target !== ir.a[other] ||
				loopHeader[target] === 1 ||
				[truthy, falsy, target].some((to) => planAt(to) !== plan)
			)
				continue;
			current = plan;
			const phi = chosenBy(one, other, target);
			if (phi >= 0 && comparesInt32s(test) && !isOfLength(test)) {
				const place = phi - ir.blockStart[target]!;
				const [yes, no] = [one, other].map((jump) => ir.operands[ir.b[jump]! + place]!);
				found.set(branch, { phi, yes: yes!, no: no!, truthy, falsy, target });
			}
		}
		current = outer;
		return found;
	};
	/**
	 * Whether a comparison is one of two int32s, or a strict one of an int32 with what likely is
	 * one, which finds out on the way without running code.
	 */
	const comparesInt32s = (test: number): boolean => {
		const op = ir.op[test]!;
		const operands = [ir.a[test]!, ir.b[test]!];
		const others = operands.filter((value) => !isInt32(value));
		return (
			others.length === 0 ||
			(others.length === 1 &&
				(op === Op.StrictEq || op === Op.StrictNe) &&
				current.rep[others[0]!] === BOXED &&
				mayBeInt32(others[0]!))
		);
	};
	/** Whether the read of a length takes the branch on this comparison of it itself. */
	const isOfLength = (test: number) =>
		[ir.a[test]!, ir.b[test]!].some(
			(value) =>
				(ir.op[value] === Op.LengthRead ||
					(ir.op[value] === Op.GetNamed && ir.names[ir.b[value]!] === "length")) &&
				comparisonOfLength(value)?.test === test,
		);
	/** Whether one of two values is the literal 1 and the other the literal 0. */
	const areFlags = (one: number, other: number): boolean => {
		const literals = [literalInt32(one), literalInt32(other)];
		return literals.includes(0) && literals.includes(1);
	};
	/** The only phi of `target` that gets different values from two jumps, or -1. */
	const chosenBy = (one: number, other: number, target: number): number => {
		let chosen = -1;
		for (let entry = 0; entry < ir.c[one]!; entry++) {
			const phi = ir.blockStart[target]! + entry;
			const at = locationOf(phi);
			if (at === NO_LOCATION) continue;
			const [left, right] = [one, other].map((jump) => ir.operands[ir.b[jump]! + entry]!);
			if (left === right && locationOf(left!) === at && !isConstant(ir.op[left!]!)) {
				if (current.rep[left!] !== current.rep[phi]) return -1;
				continue;
			}
			if (chosen >= 0 || at < 0 || at >= DOUBLE_BASE) return -1;
			if (isInteger(phi) && areFlags(left!, right!)) {
				chosen = phi;
				continue;
			}
			for (const value of [left!, right!]) {
				const from = locationOf(value);
				if (
					isConstant(ir.op[value]!) ||
					from < 0 ||
					current.rep[value] !== current.rep[phi]
				)
					return -1;
			}
			chosen = phi;
		}
		return chosen;
	};
	const emitChoice = (test: number, { phi, yes, no }: Choice) => {
		const op = ir.op[test]!;
		const [a, b] = [ir.a[test]!, ir.b[test]!];
		const right = int32Right(a, b, op);
		const isSwapped = right === a && a !== b;
		const relation = isSwapped ? SWAPPED[RELATIONS[op]!] : RELATIONS[op]!;
		const other = isInt32(a) && isInt32(b) ? undefined : asm.label();
		const left = readInt32Operand(isSwapped ? b : a, T0, other);
		const immediate = int32Immediate(right, op);
		const compared = immediate ?? readInt32Operand(right, T1, other);
		const [to, whenTrue, whenFalse] = [phi, yes, no].map(locationOf);
		const isFlag = areFlags(yes, no);
		if (isFlag) {
			const wanted = literalInt32(yes) === 1 ? relation : INVERSE[relation];
			if (immediate !== undefined) asm.flag32Immediate(to!, wanted, left, immediate);
			else asm.flag32(to!, wanted, left, compared);
		} else if (immediate !== undefined)
			asm.select64Immediate(to!, relation, 32, left, immediate, whenTrue!, whenFalse!);
		else asm.select64(to!, relation, 32, left, compared, whenTrue!, whenFalse!);
		if (other === undefined) return;
		const done = asm.label();
		asm.bind(done);
		site = test;
		laterAt(other, () => {
			const [truthy, falsy] = [asm.label(), asm.label()];
			emitComparison(test, { truthy, falsy, next: undefined });
			for (const [way, value] of [
				[truthy, yes],
				[falsy, no],
			] as const) {
				asm.bind(way);
				if (isFlag) asm.constant32(to!, literalInt32(value)!);
				else move(placeIn(current, value), placeIn(current, phi));
				asm.jump(done);
			}
		});
	};
	/** Whether every value that a jump passes is where the block it goes to has it. */
	const staysPut = (jump: number): boolean => {
		const target = ir.a[jump]!;
		for (let entry = 0; entry < ir.c[jump]!; entry++) {
			const phi = ir.blockStart[target]! + entry;
			if (locationOf(phi) === NO_LOCATION) continue;
			const value = ir.operands[ir.b[jump]! + entry]!;
			const from = placeKey({ value, at: locationOf(value), rep: current.rep[value]! });
			if (
				isConstant(ir.op[value]!) ||
				from < 0 ||
				current.rep[value] !== current.rep[phi] ||
				from !== placeKey({ value: phi, at: locationOf(phi), rep: current.rep[phi]! })
			)
				return false;
		}
		return true;
	};
	/** Moves the arguments of a jump into its target's phis. */
	const jumpMoves = (index: number) => {
		const target = ir.a[index]!;
		const destination = planAt(target);
		const pending: Array<{ from: Place; to: Place }> = [];
		if (regional !== undefined && currentVersion === first)
			includeEdgeMoves(current, destination, target, pending);
		for (let entry = 0; entry < ir.c[index]!; entry++) {
			const phi = ir.blockStart[target]! + entry;
			if (destination.location[phi] === NO_LOCATION) continue;
			const value = ir.operands[ir.b[index]! + entry]!;
			pending.push({
				from: { value, at: locationOf(value), rep: current.rep[value]! },
				to: { value: phi, at: destination.location[phi]!, rep: destination.rep[phi]! },
			});
		}
		parallelMove(pending);
	};

	/**
	 * Per allocation the values in registers that calls change, and for each the last position
	 * that it or one before it lives to. Most live so shortly that the search for those at a
	 * position ends at once, which matters as a large function has a poll per loop.
	 */
	const lostInCallsOf = new Map<
		Int16Array,
		{ values: Array<number>; reach: Array<number> }
	>();
	const lostInCallsAt = (position: number): Array<number> => {
		const { location } = current;
		let known = lostInCallsOf.get(location);
		if (known === undefined) {
			known = { values: [], reach: [] };
			let furthest = -1;
			for (let value = 0; value < location.length; value++) {
				if (!lostInCalls(target.registers, location[value]!)) continue;
				furthest = Math.max(furthest, live.end[value]!);
				known.values.push(value);
				known.reach.push(furthest);
			}
			lostInCallsOf.set(location, known);
		}
		const { values, reach } = known;
		let low = 0;
		let high = values.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (2 * values[middle]! < position) low = middle + 1;
			else high = middle;
		}
		const found: Array<number> = [];
		for (let at = low - 1; at >= 0 && reach[at]! >= position; at--)
			if (atPosition(values[at]!, position)) found.push(values[at]!);
		return found;
	};

	/**
	 * What a poll at `position` has its helper keep. With any of it the helper puts every
	 * general register that calls change on the stack, where the collector finds what the last
	 * call left in the others. That can be all that the last turn of a loop made, so a `boundary`
	 * clears those.
	 */
	const keepOverPoll = (position: number, boundary: boolean): number => {
		const { general } = target.registers;
		let live = 0;
		let kept = 0;
		for (const value of lostInCallsAt(2 * position)) {
			const at = locationOf(value);
			if (at >= DOUBLE_BASE) kept |= KEEP_DOUBLE;
			else {
				kept |= KEEP_GENERAL;
				live |= 1 << at;
			}
		}
		if (boundary && kept !== 0)
			for (const reg of general.all)
				if (((general.keptMask | live) & (1 << reg)) === 0) asm.zero(reg);
		return kept;
	};

	/**
	 * Services a safepoint between iterations. A boundary poll can also settle a minor that waited.
	 * The stack pointer is the one the entry check passed, so the helper cannot throw a stack
	 * overflow here; what it leaves pending is a termination, which leaves past
	 * every handler, as `Op.Exception` sends it.
	 */
	const poll = (block: number, at?: number) => {
		const slow = asm.label();
		const resume = asm.label();
		const loops = analysis.loops;
		const boundary = loops?.innermost[block] === block + 1 && loops.parent[block] === 0;
		if (boundary) asm.branchFrameAtOrAbove(VM_LOOP_BOUNDARY_OFFSET, slow);
		else asm.branchStackBelow(VM_ENTRY_STACK_LIMIT_OFFSET, slow);
		asm.bind(resume);
		laterAt(slow, () => {
			let position = at === undefined ? ir.blockStart[block]! : at;
			while (ir.op[position] === Op.Phi) position++;
			withMissHomes(2 * position, 2 * position, (restore) => {
				const from = { taker: { poll: block }, kept: keepOverPoll(position, boundary) };
				if (boundary) callHelper(HELPERS.loopBoundary, (to) => asm.move64(to, FP), from);
				else callHelper(HELPERS.enter, undefined, from);
				leaveUnlessEntered();
				restore();
				asm.jump(resume);
			});
		});
	};

	/** The limit of a `CountsBelow`, which for a length is what the guard found. */
	const limitOfCount = (test: number): number => {
		const limit = ir.b[test]!;
		const isRead = ir.op[limit] === Op.LengthRead;
		return isRead && analysis.blockOf[limit] === analysis.blockOf[test]
			? ir.c[limit]!
			: limit;
	};
	/** Whether a value has the low half of a register for its int32. */
	const countsAsInt32 = (value: number) => isInt32(value) && current.wrapped[value] !== 1;
	/** Whether the current version only asks for the limit of a `CountsBelow` where it polls. */
	const countsToPoll = (test: number): boolean =>
		ir.op[test] === Op.CountsBelow && counted?.[analysis.blockOf[test]!] === 1;
	/** Moves a `NextPoll` to `POLLED_TURNS` past `from`, or to `limit` when that is less. */
	const moveNextPoll = (next: number, from: number, limit: number) => {
		const to = defGeneral(next);
		const start = literalInt32(from);
		const end = literalInt32(limit);
		if (start !== undefined && end !== undefined)
			asm.constant32(to, Math.min(start + POLLED_TURNS, end));
		else {
			// Past an int32, the sum is still above any limit.
			asm.add64Immediate(T0, readWide(from, T0), POLLED_TURNS);
			const last = readWide(limit, T1);
			asm.select64(to, "lt", 64, T0, last, T0, last);
		}
		commitGeneral(next, to);
	};
	/**
	 * The same for a `limit` that can be any other Number. When `from` isn't below it, that is
	 * no more than `from` unless both the limit is NaN and `from` is negative.
	 */
	const moveNextPollBelow = (next: number, from: number, limit: number) => {
		const start = literalInt32(from);
		if (start !== undefined)
			asm.constantDouble(D0, Math.min(start + POLLED_TURNS, INT32_MAX));
		else {
			asm.int32ToDouble(D0, readInt(from, T0));
			asm.constantDouble(D1, POLLED_TURNS);
			asm.addDouble(D0, D0, D1);
			asm.constantDouble(D1, INT32_MAX);
			asm.minDouble(D0, D0, D1);
		}
		asm.minDouble(D0, D0, readDouble(limit, D2));
		asm.round("ceil", D0, D0);
		const to = defGeneral(next);
		asm.truncateToInt32(to, D0);
		commitGeneral(next, to);
	};
	const emitNextPoll = (index: number) => {
		const [from, limit] = [ir.a[index]!, ir.b[index]!];
		const test = analysis.uses.users[analysis.uses.userStart[index]!]!;
		const counts = countsToPoll(test) && countsAsInt32(from);
		if (counts && countsAsInt32(limit)) {
			moveNextPoll(index, from, limit);
			return;
		}
		if (counts && (literalInt32(from) ?? -1) >= 0) {
			moveNextPollBelow(index, from, limit);
			return;
		}
		// The loop looks at the limit before its first turn. One that polls at every turn has no
		// use for this, but another version that it rejoins has.
		const to = defGeneral(index);
		asm.constant32(to, -(2 ** 31));
		commitGeneral(index, to);
		if (!counts) return;
		const none = asm.label();
		asm.int32ToDouble(D0, readInt(from, T0));
		const last = readDouble(limit, D1);
		asm.branchDouble({ relation: "lt", negated: true }, D0, last, none);
		moveNextPollBelow(index, from, limit);
		asm.bind(none);
	};
	/** Where the current version goes from each `CountsBelow` when its loop has to poll or ends. */
	let duePolls = new Map<number, Label>();
	/** Branches on a `CountsBelow` whose loop polls where the count gets to the `NextPoll`. */
	const branchOnCount = (test: number, targets: BranchTargets) => {
		const [count, next] = [ir.a[test]!, ir.c[test]!];
		const known = duePolls.get(test);
		const due = known ?? asm.label();
		const frame = intFrameOperand(next, INT32);
		const from = readInt(count, T0);
		decide({ ...targets, falsy: due }, (holds, to) => {
			const relation = holds ? "lt" : "ge";
			if (frame !== undefined) asm.branchFrame!(relation, 32, from, frame, to);
			else asm.branch32(relation, from, readInt(next, T1), to);
		});
		if (known !== undefined) return;
		duePolls.set(test, due);
		laterAt(due, () => {
			const limit = limitOfCount(test);
			const from = readInt(count, T0);
			const immediate = int32Immediate(limit, Op.Lt);
			const isInt = countsAsInt32(limit);
			if (immediate !== undefined)
				asm.branch32Immediate("ge", from, immediate, targets.falsy);
			else if (isInt) asm.branch32("ge", from, readInt(limit, T1), targets.falsy);
			else {
				asm.int32ToDouble(D0, from);
				const last = readDouble(limit, D1);
				asm.branchDouble({ relation: "lt", negated: true }, D0, last, targets.falsy);
			}
			poll(analysis.blockOf[test]!, test);
			if (isInt) moveNextPoll(next, count, limit);
			else moveNextPollBelow(next, count, limit);
			// The turn begins whatever that gave, so a count can't stay where it is.
			asm.jump(targets.truthy);
		});
	};

	/**
	 * Emits `version`, entered at the top or through the exits that target it. With
	 * `region`, only its blocks: a branch or jump to any other block rejoins the first
	 * version there.
	 */
	let firstLabels: Array<number> = [];
	/** The blocks that the first version has no code for, as it chooses between two values. */
	let firstChosen: ReadonlySet<number> = new Set();
	let firstRotated: Uint8Array | undefined;
	let firstCounted: Uint8Array | undefined;
	/** Whether `version` never gets to a block, so that it has no code for it. */
	const isSkipped = (version: Plan, block: number) =>
		version.guesses && body.unguessed !== undefined && body.unguessed[block] !== 0;
	/** What the first version has open at the start of its blocks. */
	let firstOpened: ReadonlyMap<number, Opened> = new Map();
	const forget = () => {
		fresh = -1;
		initializedCapturesEnd = -1;
		if (initialized.size > 0) initialized.clear();
		cellsOf = -1;
		lastParameterRead = -1;
	};
	/**
	 * Marks the headers of the loops whose turns end with a copy of the header's poll and
	 * test, so that a turn takes one jump instead of two. That is for one that only compares
	 * Numbers, with one way back to it. The header itself then has no poll, and neither has one
	 * that counts to the next, which the code of another version that goes back to it makes
	 * up for.
	 */
	const rotatedLoops = (version: Plan, region?: Uint8Array): Uint8Array | undefined => {
		if (analysis.loops === undefined) return undefined;
		const { predecessorStart, predecessors } = analysis.predecessors;
		const found = scratch.uint8(ir.blocks);
		for (let header = 0; header < ir.blocks; header++) {
			if (loopHeader[header] !== 1 || isSkipped(version, header)) continue;
			if (region !== undefined && region[header] !== 1) {
				if (firstRotated?.[header] === Rotated.here || firstCounted?.[header] === 1)
					found[header] = Rotated.elsewhere;
				continue;
			}
			let back = 0;
			for (
				let edge = predecessorStart[header]!;
				edge < predecessorStart[header + 1]!;
				edge++
			) {
				const from = predecessors[edge]!;
				if (from >= header)
					back += ir.op[ir.blockStart[from + 1]! - 1] === Op.Jump ? 1 : 2;
			}
			if (back === 1 && onlyComparesNumbers(header)) found[header] = Rotated.here;
		}
		return found;
	};
	/**
	 * Marks the headers of the loops that poll where their count gets to a `NextPoll`, or never
	 * for so few turns. The kinds of the values say whether a turn does no more than it may.
	 */
	const countedLoops = (version: Plan, region?: Uint8Array): Uint8Array | undefined => {
		const innermost = analysis.loops?.innermost;
		if (innermost === undefined || !version.guesses || !ir.op.includes(Op.CountsBelow))
			return undefined;
		const found = scratch.uint8(ir.blocks);
		for (let block = 0; block < ir.blocks; block++) {
			if (isSkipped(version, block)) continue;
			const end = ir.blockStart[block + 1]!;
			const test = end - 2;
			// The loop needs the branch to be on the comparison itself.
			if (ir.op[test] === Op.CountsBelow && ir.a[end - 1] === test)
				found[block] =
					body.fused[test] === 1 &&
					(region === undefined || region[block] === 1) &&
					countsAsInt32(ir.a[test]!) &&
					kindsAt(analysis, version.types, limitOfCount(test), test) === Type.number
						? 1
						: 0;
			const header = innermost[block]! - 1;
			if (header < 0 || found[header] === 0) continue;
			for (let index = ir.blockStart[block]!; index < end; index++)
				if (!isBrief(ir, index, (value) => version.types[value]!)) found[header] = 0;
		}
		return found;
	};
	const onlyComparesNumbers = (block: number): boolean => {
		const last = ir.blockStart[block + 1]! - 1;
		const test = last - 1;
		if (ir.op[last] !== Op.Branch || ir.a[last] !== test || body.fused[test] !== 1)
			return false;
		if (!isComparison(ir.op[test]!) && ir.op[test] !== Op.CountsBelow) return false;
		if (!isNumber(ir.a[test]!) || !isNumber(ir.b[test]!)) return false;
		for (let index = ir.blockStart[block]!; index < test; index++) {
			const op = ir.op[index]!;
			if (
				op !== Op.Phi &&
				op !== Op.Number &&
				(op !== Op.LengthRead || !current.guesses || current.rep[ir.c[index]!] !== INT32)
			)
				return false;
		}
		return true;
	};
	/**
	 * Refuses an operation that writes the word scratch without reserving it, as a value that it
	 * needs, or that lives on, may be there. One that calls gives up that register anyway, and
	 * nothing lives on behind a return.
	 */
	const requireWordKept = (
		{ types, integers, guesses }: Plan,
		index: number,
		offset: number,
		results: number,
	) => {
		const { wordRegister } = target;
		const op = ir.op[index]!;
		if (wordRegister === undefined || op === Op.Return || reservesWord(ir, index)) return;
		if ((asm.generalWritesSince!(offset) & ~results & (1 << wordRegister)) === 0) return;
		const kindsOf = (value: number) => kindsAt(analysis, types, value, index);
		const rotation = body.rotations.get(index);
		if (
			CALLS_NOTHING[op] !== 0 ||
			callClassAt(ir, index, kindsOf, integers, guesses, rotation) !== CallClass.call
		)
			throw new Error(
				`${ir.name}: v${index} ${OP_NAMES[op]} writes the word scratch, where a value may live`,
			);
	};
	/** Checks the inline template against the same register declaration used by the allocator. */
	const emitInline = (block: number, index: number) => {
		const version = current;
		const op = ir.op[index]!;
		const offset = asm.offset;
		emitOperation(block, index);
		if (op === Op.Jump) return;
		const destination = (value: number) => {
			const home = version.location[value]!;
			return home >= 0 && home < DOUBLE_BASE ? 1 << home : 0;
		};
		if (version.loop === undefined) {
			let results = destination(index) | destination(index + 1);
			// One load may bring in two parameters.
			if (op === Op.Param)
				for (const value of parametersOf(ir)) results |= destination(value);
			requireWordKept(version, index, offset, results);
			return;
		}
		let declared = regionalRegisters(body, version, target, index, CallClass.none);
		declared |= destination(index);
		if (op === Op.ViewBase || guessed?.guess === index + 1)
			declared |= destination(index + 1);
		const extras = target.name === "arm64" ? 0xff : 0;
		const unexpected = (asm.generalWritesSince?.(offset) ?? 0) & extras & ~declared;
		if (unexpected !== 0)
			throw new Error(
				`${ir.name}: regional v${index} ${OP_NAMES[op]} writes registers 0x${unexpected.toString(16)}`,
			);
	};
	/** Emits the test of a loop where a turn of it ends. */
	const testAgain = (header: number) => {
		forget();
		const emit = audits ? emitInline : emitOperation;
		for (
			let index = ir.blockStart[header]!;
			index < ir.blockStart[header + 1]!;
			index++
		) {
			asm.reserveWordScratch?.(reservesWord(ir, index));
			emit(header, index);
		}
	};
	const emitVersion = (version: Plan, region?: Uint8Array) => {
		comparedEntries.clear();
		current = currentVersion = version;
		emittedBlocks = region;
		guarded = undefined;
		blockLabels = [];
		for (let block = 0; block < ir.blocks; block++)
			blockLabels.push(
				region === undefined || region[block] === 1 ? asm.label() : firstLabels[block]!,
			);
		if (region !== undefined) rejoin(version, region);
		rotated = rotatedLoops(version, region);
		counted = countedLoops(version, region);
		duePolls = new Map();
		edgeLabels = new Map();
		if (region === undefined) {
			firstRotated = rotated;
			firstCounted = counted;
		}
		const elsewhere = placeJumps(region);
		openedIn.clear();
		const entries = exits
			.filter((exit) => exit.target === version)
			.sort((left, right) => left.after - right.after);
		let entry = 0;
		const isEmitted = (block: number) =>
			(region === undefined || region[block] === 1) &&
			!isSkipped(version, block) &&
			elsewhere?.[block] !== 1;
		const nextBlock = (block: number) => {
			let next = block + 1;
			while (next < ir.blocks && !isEmitted(next)) next++;
			return next < ir.blocks ? next : -1;
		};
		// Apart from the loop over the blocks: an engine that optimizes the one inside it while
		// that runs has to leave that code again after every block.
		/**
		 * Emits one operation. The switch goes on in `emitProperty` and `emitControl`: a compiler
		 * optimizes a function as a whole, and a JIT throws all of it away when a case turns up
		 * that it hadn't seen.
		 */
		const emit = audits ? emitInline : emitOperation;
		const emitOperations = (block: number) => {
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				while (entry < entries.length && entries[entry]!.after + 1 === index) {
					asm.bind(entries[entry++]!.label);
					opened = undefined;
					// The version that this comes from may have had no use for an access.
					cellsOf = -1;
				}
				enteredAfter = entry < entries.length ? entries[entry]!.after : Infinity;
				asm.reserveWordScratch?.(reservesWord(ir, index));
				emit(block, index);
				requireAnswered();
				if (keptUpdate?.store === index) {
					asm.bind(keptUpdate.done);
					opened = undefined;
					ruledOut = undefined;
					keptUpdate = undefined;
				}
				if (instance?.last === index) {
					asm.bind(instance.made);
					opened = undefined;
					instance = undefined;
				}
				if (mayCollect(ir, index)) {
					const code = ir.op[index] === Op.Runtime ? ir.a[index] : -1;
					const environment =
						ir.op[index] === Op.Captures || code === NEW_CONTEXT || code === COPY_CONTEXT;
					fresh = environment ? index : -1;
				}
			}
		};
		for (let block = nextBlock(-1); block >= 0; block = following) {
			following = nextBlock(block);
			current = planAt(block);
			asm.enterCode?.((analysis.loops?.innermost[block] ?? 0) !== 0);
			asm.bind(blockLabels[block]!);
			opened = openedIn.get(block);
			if (opened !== undefined) opened.at = asm.offset;
			const last = ir.blockStart[block + 1]! - 1;
			handler = ir.op[last] === Op.Check ? blockLabels[ir.c[last]!]! : exceptionExit;
			if (
				loopHeader[block] === 1 &&
				rotated?.[block] !== Rotated.here &&
				counted?.[block] !== 1
			)
				poll(block);
			forget();
			emitOperations(block);
		}
		asm.enterCode?.(false);
		emitDeferred();
	};

	/** The blocks that `version` goes on to from the end of `block`. */
	const waysFrom = (version: Plan, block: number): Iterable<number> => {
		const last = ir.blockStart[block + 1]! - 1;
		return !version.guesses && ir.op[last] === Op.Branch && asksForGuard(ir, ir.a[last]!)
			? [ir.c[last]!]
			: successors(ir, block);
	};
	/**
	 * The blocks that `version` has code of its own for: those an exit to it lands in, and
	 * every block they reach before one where it can rejoin the first version.
	 */
	const regionOf = (version: Plan): Uint8Array => {
		const region = scratch.uint8(ir.blocks);
		const canRejoin = (block: number) =>
			version.apart![block] === 0 && !firstChosen.has(block);
		const stack: Array<number> = [];
		for (const exit of exits) {
			if (exit.target !== version) continue;
			const block = analysis.blockOf[exit.after + 1]!;
			if (region[block] === 1) continue;
			region[block] = 1;
			stack.push(block);
		}
		while (stack.length > 0) {
			for (const next of waysFrom(version, stack.pop()!)) {
				if (region[next] === 1 || canRejoin(next) || isSkipped(version, next)) continue;
				region[next] = 1;
				stack.push(next);
			}
		}
		return region;
	};
	/**
	 * Labels the blocks outside `region` that it leads to with code that brings about what
	 * the first version has there: its places for the values live into the block, and the
	 * object that it left open for it.
	 */
	const rejoin = (version: Plan, region: Uint8Array) => {
		const joined = new Map<number, Array<{ from: Place; to: Place }>>();
		for (let block = 0; block < ir.blocks; block++)
			if (region[block] === 1)
				for (const next of waysFrom(version, block))
					if (region[next] === 0 && !isSkipped(version, next)) joined.set(next, []);
		for (let value = 0; value < ir.length; value++) {
			if (first.location[value] === NO_LOCATION) continue;
			if (
				regional === undefined &&
				version.location[value] === first.location[value] &&
				version.rep[value] === first.rep[value]
			)
				continue;
			const from = placeIn(version, value);
			const carry = (block: number) => {
				const moves = joined.get(block);
				if (moves === undefined) return;
				const to = placeIn(regional?.[block] ?? first, value);
				if (from.at !== to.at || from.rep !== to.rep) moves.push({ from, to });
			};
			const home = analysis.blockOf[value]!;
			if (ir.op[value] === Op.Phi) carry(home);
			forEachLiveIn(ir, live, value, home, carry);
		}
		for (const [block, moves] of joined) {
			const to = firstLabels[block]!;
			const expected = firstOpened.get(block);
			const reopens = expected?.used === true && region[expected.from!] === 1;
			if (moves.length === 0 && !reopens) continue;
			const label = (blockLabels[block] = asm.label());
			laterAt(label, () => {
				parallelMove(moves);
				if (!reopens) {
					asm.jump(to);
					return;
				}
				// The object is where the first version has it.
				current = regional?.[block] ?? first;
				reopen(expected.object, to);
				current = version;
			});
		}
	};

	const mayBeString = (value: number) =>
		current.rep[value] === BOXED && (kindsHere(value) & Type.string) !== 0;
	/** Values that may be a heap reference, which a store hit can't take without a barrier. */
	const mayBeHeap = (value: number) =>
		current.rep[value] === BOXED &&
		!isConstant(ir.op[value]!) &&
		(kindsHere(value) & (Type.string | Type.object | Type.bigint | Type.symbol)) !== 0;
	/** `cell` = what `word` references when that is an object of heap type `type`; else branches to `miss`. */
	const requireCell = (
		cell: General,
		word: General,
		type: number,
		miss: number,
		value?: number,
	) => {
		if (value !== undefined && alreadyHeap(value)) asm.payload(cell, word);
		else {
			const isFunction = type === heapType.function || type === heapType.nativeFunction;
			const valueClass = isFunction ? CALLABLE_CLASS : OBJECT_CLASS;
			asm.takeClass(
				cell,
				word,
				valueClass,
				value === undefined ? miss : failing(value, word, miss, true),
			);
		}
		asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
		asm.branch32Immediate("ne", TAG, type, miss);
	};
	/** `cell` = the cell of `word` if that is callable; else branches to `miss`. */
	const openCallable = (cell: General, word: General, miss: Label) => {
		asm.takeClass(cell, word, CALLABLE_CLASS, miss);
	};
	/**
	 * T1 = the function in `word`, TAG = the number of its definition and T2 = that of
	 * `callee`; branches to `miss` for anything but a function.
	 */
	const openCallee = (word: General, callee: number, miss: Label, value?: number) => {
		requireCell(T1, word, heapType.function, miss, value);
		asm.symbolAddress(T2, inputs.calleeRow(callee));
		asm.load32(T2, T2, DefinitionField.function);
		asm.load32(TAG, T1, FUNCTION_INDEX_OFFSET);
	};
	/** LOADED = what a `SiteGetter` gives; branches to `none` where it gives undefined. */
	const loadGetter = (index: number, none: Label) => {
		const value = ir.a[index]!;
		requireCell(CELL, readBoxed(value, T1), heapType.object, none, value);
		// Any change to the prototypes that a row of this mode passed clears the row.
		const { row, at } = siteRow(
			sites.state.get(index)! + SITE_CACHE_OFFSET,
			CACHE_MODE_OFFSET,
		);
		asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
		const isMethod = ir.c[index] === 1;
		const mode = isMethod ? CACHE_MODE_INHERITED_VALUE : CACHE_MODE_INHERITED_GETTER;
		asm.branch32Immediate("ne", TAG, mode, none);
		if (isMethod) {
			asm.load8(TAG, row, at + CACHE_POLY_COUNT_OFFSET);
			asm.branchZero32(TAG, true, none);
		}
		asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
		// A site has no such bit, so an object with a record differs from every one.
		asm.and64Constant(T0, T0, ShapeWord.address | OBJECT_RECORDED);
		asm.branch64At("ne", T0, row, at + CACHE_SHAPE_OFFSET, TAG, none);
		asm.load64(T0, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64At("ne", T0, row, at + CACHE_PROTO_OFFSET, TAG, none);
		asm.load64(LOADED, row, at + CACHE_VALUE_OFFSET);
		if (isMethod) requireObject(LOADED, none);
	};
	const requireObject = (object: General, miss: Label, value?: number) => {
		if (value !== undefined && boxedKindsHere(value) === Type.object) return;
		const failed = value === undefined ? miss : failing(value, object, miss, true);
		asm.branch64Constant("lo", object, BigInt(Value.objectClass) << 48n, TAG, failed);
	};
	/** CELL = the object in `object` and T0 its shape word; otherwise branches to `miss`. */
	const openObject = (object: General, miss: Label, value?: number) => {
		requireObject(object, miss, value);
		asm.payload(CELL, object);
		asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
	};
	/**
	 * T0 as `openObject` leaves it, for what `cell` is the `Cell` of. Returns the register that
	 * has the cell: its own, or CELL for one in the frame.
	 */
	const openCell = (cell: number): General => {
		const from = readBoxed(cell, CELL);
		asm.load64(T0, from, OBJECT_SHAPE_OFFSET);
		return from;
	};
	/**
	 * As `openCell`, unless the access right before left it open. That one also left a cell
	 * from the frame in CELL.
	 */
	const openCellUnless = (held: Opened | undefined, cell: number): General => {
		for (let open = held; open !== undefined && !open.used; open = open.before)
			open.used = true;
		if (held === undefined) return openCell(cell);
		const at = locationOf(cell);
		return at >= 0 ? at : CELL;
	};
	/**
	 * The register with the boxed value that an access is on, `temp` when it is in none. The
	 * frame has `this`, and a `Cell` keeps any other value where it is.
	 */
	const readReceiver = (operand: number, temp: General): General => {
		const value = isAddress(ir.op[operand]!) ? keptBy(ir, operand) : operand;
		if (value >= 0) return readBoxed(value, temp);
		asm.loadFrame(temp, thisSlot);
		return temp;
	};
	const readReceiverInto = (to: General, operand: number) =>
		asm.move64(to, readReceiver(operand, to));
	/** Where code goes that has to open `object` before it continues at `to`. */
	const reopened = (object: number, to: number): number => {
		const from = asm.label();
		laterAt(from, () => {
			reopen(object, to);
		});
		return from;
	};
	/**
	 * Leaves a shape that no access knows, for a value that isn't an object. An access can read
	 * the prototype before it has compared the shape, which any memory will do for.
	 */
	const openNothing = () => {
		asm.constant64(T0, NO_SHAPE);
		asm.move64(CELL, VM);
	};
	/** Opens `object` for the accesses at `to`. */
	const reopen = (object: number, to: number) => {
		if (ir.op[object] === Op.Cell) {
			openCell(object);
			asm.jump(to);
			return;
		}
		const other = asm.label();
		openObject(readBoxed(object, T1), other);
		asm.jump(to);
		asm.bind(other);
		openNothing();
		asm.jump(to);
	};
	/** Opens the object of a named access, unless the access right before it left it open. */
	const openUnless = (
		held: Opened | undefined,
		object: General,
		miss: number,
		value: number,
	) => {
		if (held === undefined) openObject(object, miss, value);
		for (let open = held; open !== undefined && !open.used; open = open.before)
			open.used = true;
	};
	/** Whether the next operation that takes code is a named access of `object`. */
	const accessesNext = (index: number, object: number) => {
		let next = index + 1;
		while (isConstant(ir.op[next]!) || ir.op[next] === Op.Check) next++;
		const op = ir.op[next]!;
		return (
			(op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy) &&
			ir.a[next] === object
		);
	};
	/** What is still open where the code is now. */
	const stillOpen = () => (opened?.at === asm.offset ? opened : undefined);
	/** Hands `held` to `block`, when nothing but the end of `from` gets there. */
	const passOn = (held: Opened | undefined, from: number, block: number) => {
		const { predecessorStart } = analysis.predecessors;
		if (
			held === undefined ||
			planAt(from) !== planAt(block) ||
			predecessorStart[block + 1]! - predecessorStart[block]! > 1
		)
			return;
		openedIn.set(block, {
			object: held.object,
			at: -1,
			used: false,
			before: held,
			from,
		});
	};
	/** Where code that lost what was open goes instead of to `block`. */
	const reopenedAt = (block: number): number => {
		const expected = openedIn.get(block);
		return expected?.used === true
			? reopened(expected.object, blockLabels[block]!)
			: edgeLabel(block);
	};
	/**
	 * Whether a test that is fused with a branch leaves T0 to the shape that is open: it does
	 * for operands in registers, unless it has to box one. The bits of a double can be those
	 * of any shape. Without targets of its own, code that calls loses the rest.
	 */
	const keepsOpened = (test: number): boolean => {
		const op = ir.op[test]!;
		const [a, b] = [ir.a[test]!, ir.b[test]!];
		if (op !== Op.IsNullish && op !== Op.TypeofIs && !isBinary(op)) return false;
		if (locationOf(a) < 0) return false;
		if (!isBinary(op)) return current.rep[a] === BOXED;
		const immediate = isConstant(ir.op[b]!) || ir.op[b] === Op.String;
		if (!immediate && locationOf(b) < 0) return false;
		return (
			(isNumber(a) && isNumber(b)) ||
			(current.rep[a] === BOXED && (immediate || current.rep[b] === BOXED))
		);
	};
	/** To `miss` unless the object keeps its properties in a table that still is as a literal made it. */
	const branchUnlessAsMade = (value: number, object: General, miss: number) => {
		requireObject(object, miss, value);
		asm.payload(CELL, object);
		asm.load16(LOADED, CELL, OBJECT_FLAGS_OFFSET);
		// Both bits, the highest ones, say that the record is outside the cell.
		asm.constant32(TAG, OBJECT_STORAGE_MASK);
		asm.branch32("lo", LOADED, TAG, miss);
		asm.load64(CELL, CELL, OBJECT_STORAGE_OFFSET);
		asm.load64(CELL, CELL, STORAGE_OVERFLOW_OFFSET);
		asm.branchZero64(CELL, true, miss);
		asm.load8(TAG, CELL, TABLE_AS_MADE_OFFSET);
		asm.branchZero32(TAG, true, miss);
	};
	/**
	 * Where `offset` into the state block is, up to `last` bytes behind it: `at` bytes from the
	 * register `row`, which is ROW unless another one keeps the address of the block.
	 */
	const siteRow = (offset: number, last: number): SiteRow => {
		if (offset + last <= target.reach.byte) return { row: stateBlock(ROW), at: offset };
		const at = asm.loadDisplacement?.(offset, last) ?? 0;
		stateAddress(ROW, offset - at);
		return { row: ROW, at };
	};
	/**
	 * Branches to `differ` unless the shape word in T0 says that the object in CELL has the
	 * `shape`, which may say that it is observed for a load, and moves CELL for an object
	 * whose fields aren't in it, so that a field is where its index says. A store, for which
	 * `stores` is set, goes to `observed` when other code depends on the object, and an access
	 * that only the runtime can do goes to `miss`. LOADED = the first word of the object when `flags`
	 * asks for that.
	 *
	 * The half that moves CELL is out of line and ends in `moved` if that returns true.
	 */
	const fieldsInCell = (
		shape: General | SiteRow,
		stores: boolean,
		miss: number,
		differ = miss,
		moved = () => false,
		flags = false,
		observed = miss,
	) => {
		const unlike = asm.label();
		const found = asm.label();
		if (typeof shape === "number") asm.branch64("ne", T0, shape, unlike);
		else {
			asm.branch64At("ne", T0, shape.row, shape.at, WORD, unlike);
			asm.load32(ROW, shape.row, shape.at + 8);
		}
		if (flags) asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
		asm.bind(found);
		laterAt(unlike, () => {
			if (typeof shape === "number") asm.xor64(TAG, T0, shape);
			else {
				asm.loadPair64(LOADED, ROW, shape.row, shape.at);
				asm.xor64(TAG, T0, LOADED);
			}
			asm.and64Constant(LOADED, TAG, ShapeWord.layout);
			asm.branchZero64(LOADED, false, differ);
			if (stores) asm.branchBit(TAG, OBJECT_OBSERVED_BIT, true, observed);
			callBody("movedFields");
			asm.branchZero64(CELL, true, miss);
			if (!moved()) asm.jump(found);
		});
	};
	/**
	 * ROW = the index, in words from CELL, of the own data field that a named read's site
	 * expects in the shape of the object that `openObject` opened; otherwise branches to
	 * `unlike`. The object has it in its cell, as the shape word says.
	 */
	const expectedField = (stateOffset: number, unlike: number) => {
		const { row, at } = siteRow(stateOffset + SITE_OWN_SHAPE_OFFSET, 8);
		if (target.comparesMemory) {
			asm.branch64At("ne", T0, row, at, WORD, unlike);
			asm.load32(ROW, row, at + 8);
			return;
		}
		asm.loadPair64(LOADED, ROW, row, at);
		asm.branch64("ne", T0, LOADED, unlike);
	};
	/**
	 * Ends the named read at `index` of an object that isn't as its site expects, with what the
	 * site knows of other objects, or goes to `miss`. What `openObject` opened stays open.
	 */
	const readOtherShape = (
		index: number,
		stateOffset: number,
		miss: number,
		done: number,
	) => {
		stateAddress(ROW, stateOffset);
		callBody("siteValue");
		asm.branchZero64(ROW, true, miss);
		resultBoxed(index, LOADED);
		asm.jump(done);
	};
	/**
	 * ROW = the index, in words from CELL, of the own data field that a named store's site
	 * keeps for the shape of the object that `openObject` opened; otherwise branches to
	 * `miss`. A shape says all about its fields but where an object has them, and only
	 * ordinary objects and callables without special fields keep them in their cell. Nothing
	 * else may have to know of a write to the object.
	 *
	 * An object that outgrew its cell keeps its fields behind a storage record. Exotic
	 * objects always do, and `movedFields` knows which of them have fields that only the
	 * runtime can read. The fields that a closure shares with the others of its definition are
	 * all read-only, so no store finds one here. The out-of-line half moves CELL so that the
	 * index holds, and ends in `moved` if that returns true. Another shape and an object
	 * that other code depends on go to `differ`, where CELL and T0 are what they were.
	 */
	const ownField = (
		stateOffset: number,
		miss: number,
		differ: number,
		moved: () => boolean,
		stateInRow: boolean,
		flags: boolean,
	) => {
		const offset = stateOffset + SITE_OWN_SHAPE_OFFSET;
		const at = stateInRow ? { row: stateHome ?? ROW, at: offset } : siteRow(offset, 8);
		if (!target.comparesMemory) asm.loadPair64(LOADED, ROW, at.row, at.at);
		const shape = target.comparesMemory ? at : LOADED;
		fieldsInCell(shape, true, miss, differ, moved, flags, differ);
	};
	/**
	 * What the store of `value`, which is in `from`, in a field of `object` owes the collector:
	 * all of it at `barrier`, and at `old`, for an old object, only what that finds needed.
	 * Goes on where it ends or at `done`. The field is at `row` from `cell`. With `opened`,
	 * the address of the object, `object` isn't read.
	 */
	const rememberStore = (
		object: General,
		from: General,
		value: number,
		receiver: number,
		barrier: number,
		old: number,
		done: number,
		cell = CELL,
		row: General | { readonly offset: number } = ROW,
		opened?: number,
	) => {
		if (mayBeHeap(value)) {
			asm.bind(old);
			asm.branch64Constant("lo", from, Value.heapLow, TAG, done);
			asm.payload(TAG, from);
			asm.load8(TAG, TAG, HEAP_MARK_OFFSET);
			asm.branchTest32(TAG, HEAP_OLD, true, done);
			if (opened === undefined) {
				asm.payload(TAG, object);
				asm.load8(TAG, TAG, HEAP_DIRTY_OFFSET);
			} else asm.load8(TAG, readBoxed(opened, TAG), HEAP_DIRTY_OFFSET);
			asm.branch32Immediate("eq", TAG, HEAP_REMEMBERED, done);
		}
		asm.bind(barrier);
		if (typeof row === "number") asm.add64Shifted(ARG2, cell, row, 3);
		else asm.addOffset64(ARG2, cell, row.offset);
		asm.move64(ARG3, from);
		callHelper(HELPERS.storeField, (to) => readReceiverInto(to, receiver));
	};
	/**
	 * Branches to `miss` unless the row of a named read's site has the shape, in this `form`,
	 * and the prototype of the object that `openObject` opened. Returns where the row is
	 * from ROW.
	 */
	const rowOfPrototype = (
		form: RowShape,
		stateOffset: number,
		miss: number,
		cell: General,
		records = false,
	): SiteRow => {
		const { row, at } = siteRow(stateOffset + SITE_CACHE_OFFSET, CACHE_MODE_OFFSET);
		const pair = at + CACHE_ANSWERED_SHAPE_OFFSET;
		const recorded = records ? asm.label() : undefined;
		if (recorded !== undefined) asm.branchBit(T0, OBJECT_RECORDED_BIT, true, recorded);
		asm.load64(TAG, cell, OBJECT_PROTOTYPE_OFFSET);
		asm.branchUnlessPairAt(form, T0, TAG, row, pair, OBJECT_OBSERVED_BIT, LOADED, miss);
		if (recorded !== undefined) {
			const seen = asm.label();
			asm.bind(seen);
			laterAt(recorded, () => {
				asm.load64(LOADED, cell, HEAP_TYPE_OFFSET);
				asm.lowBits32(TAG, LOADED, 8);
				asm.branch32Immediate("ne", TAG, heapType.object, miss);
				const embedded = asm.label();
				const external = Math.log2(OBJECT_EXTERNAL_STORAGE) + 8 * OBJECT_FLAGS_OFFSET;
				asm.add64Immediate(T1, cell, OBJECT_STORAGE_OFFSET);
				asm.branchBit(LOADED, external, false, embedded);
				asm.load64(T1, T1, 0);
				asm.bind(embedded);
				// This key is a name, so a table of indices cannot shadow the prototype row.
				const nameless = asm.label();
				asm.load64(TAG, T1, STORAGE_OVERFLOW_OFFSET);
				asm.branchZero64(TAG, true, nameless);
				asm.load8(TAG, TAG, TABLE_KEYS_OFFSET);
				asm.branchTest32(TAG, TABLE_NAMES, true, miss);
				asm.bind(nameless);
				asm.load64(TAG, T1, STORAGE_PROTOTYPE_OFFSET);
				asm.and64Constant(T2, T0, ShapeWord.layout);
				asm.branchUnlessPairAt(
					form,
					T2,
					TAG,
					row,
					pair,
					OBJECT_OBSERVED_BIT,
					LOADED,
					miss,
				);
				asm.jump(seen);
			});
		}
		return { row, at };
	};
	/**
	 * The result of the named read at `index`, when its site keeps the value for a name on the
	 * prototype chain of the object that `openObject` opened; otherwise branches to `miss` with
	 * what that left intact. This is the runtime's hit on a row that a change to the chain
	 * clears: the shape lacks the name, and an object without a storage record has no
	 * properties outside its shape that get here. Functions borrow the record of their
	 * definition, which has none outside it either, and that of a RegExp says so.
	 */
	const inheritedResult = (
		index: number,
		stateOffset: number,
		miss: number,
		receiver?: "function" | "regexp",
		cell: General = CELL,
	) => {
		if (receiver === undefined) {
			const { row, at } = rowOfPrototype("negated", stateOffset, miss, cell);
			loadResult(index, row, at + CACHE_VALUE_OFFSET);
			return;
		}
		const { row, at } = siteRow(stateOffset + SITE_CACHE_OFFSET, CACHE_PROTO_OFFSET);
		// Both have a storage record.
		asm.and64Constant(LOADED, T0, ShapeWord.layout);
		asm.load64(TAG, row, at + CACHE_ANSWERED_SHAPE_OFFSET);
		asm.add64(LOADED, LOADED, TAG);
		asm.branchZero64(LOADED, false, miss);
		if (receiver === "regexp") {
			asm.load16(TAG, cell, OBJECT_FLAGS_OFFSET);
			asm.branchTest32(TAG, OBJECT_EXTERNAL_STORAGE, true, miss);
			asm.branchTest32(TAG, OBJECT_STORAGE_RECORD, false, miss);
			asm.load64(TAG, cell, OBJECT_STORAGE_OFFSET + STORAGE_OVERFLOW_OFFSET);
			asm.branchZero64(TAG, false, miss);
			asm.load64(TAG, cell, OBJECT_STORAGE_OFFSET + STORAGE_PROTOTYPE_OFFSET);
		} else if (receiver === "function") {
			asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
			asm.branch32Immediate("ne", TAG, heapType.function, miss);
			asm.load8(TAG, cell, OBJECT_BORROWS_OFFSET);
			asm.branch32Immediate("ne", TAG, OBJECT_BORROWS, miss);
			asm.load64(TAG, cell, OBJECT_STORAGE_OFFSET);
			asm.load64(TAG, TAG, STORAGE_PROTOTYPE_OFFSET);
		}
		asm.branch64At("ne", TAG, row, at + CACHE_PROTO_OFFSET, WORD, miss);
		loadResult(index, row, at + CACHE_VALUE_OFFSET);
	};
	/**
	 * Gives the object that `openObject` opened its next field, as the runtime does for a
	 * site that adds one: the row says which shape and prototypes that goes for, and the
	 * runtime clears it when the prototypes change. The object has to be young, so that no
	 * store into it needs a barrier, and to have room. A field with a type has another kind of
	 * row, which code that all sites share looks at.
	 */
	const addField = (value: General, stateOffset: number, miss: number) => {
		const { row, at } = siteRow(stateOffset + SITE_CACHE_OFFSET, CACHE_MODE_OFFSET);
		asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
		asm.branch32Immediate("ne", TAG, CACHE_MODE_TRANSITION, miss);
		asm.and64Constant(LOADED, T0, ShapeWord.state);
		asm.branch64At("ne", LOADED, row, at + CACHE_SHAPE_OFFSET, WORD, miss);
		asm.load64(LOADED, CELL, HEAP_TYPE_OFFSET);
		asm.branchTest32(LOADED, HEAP_OLD << (8 * HEAP_MARK_OFFSET), true, miss);
		const extensible = Math.log2(OBJECT_EXTENSIBLE_FLAG) + 8 * OBJECT_FLAGS_OFFSET;
		asm.branchBit(LOADED, extensible, false, asm.near(miss));
		const proven = asm.label();
		asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64At("eq", TAG, row, at + CACHE_OBJECT_OFFSET, WORD, proven);
		asm.branch64At("eq", TAG, row, at + CACHE_PROTOTYPES_OFFSET, WORD, proven);
		asm.branch64At("ne", TAG, row, at + CACHE_PROTOTYPES_OFFSET + 8, WORD, miss);
		asm.bind(proven);
		// The row stays what `miss` goes on with.
		asm.load8(TAG, row, at + CACHE_SLOT_OFFSET);
		asm.load8(WORD, CELL, OBJECT_SLOT_CAPACITY_OFFSET);
		asm.branch32("hs", TAG, WORD, miss);
		asm.load64(LOADED, row, at + CACHE_CHILD_OFFSET);
		asm.add64Shifted(WORD, CELL, TAG, 3);
		// The field is there before the shape that makes the collector look at it.
		asm.store64(value, WORD, OBJECT_COMPACT_FIELDS_OFFSET);
		asm.store64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
	};
	/**
	 * Finds the own field of a private name, which remembers where it is in the shape that it
	 * was last found in. Branches to `miss` for an object that may not have it. With `access`
	 * ROW = the index of the field in words from CELL, as `ownField` leaves it, and with
	 * `flags` LOADED = the first word of the object.
	 */
	const privateField = (
		object: General,
		value: number,
		name: number,
		miss: number,
		access: boolean,
		flags: boolean,
	) => {
		const again = asm.label();
		const differ = asm.label();
		openObject(object, miss, value);
		if (!access) asm.and64Constant(T0, T0, ShapeWord.layout);
		asm.bind(again);
		asm.payload(ROW, readBoxed(name, ROW));
		asm.loadPair64(WORD, ROW, ROW, 0);
		if (access) {
			fieldsInCell(ROW, false, miss, differ, undefined, flags);
			asm.shiftRight64(ROW, WORD, 8 * SYMBOL_FLAGS_OFFSET + SYMBOL_HINT_SHIFT);
			// The hint counts from one.
			asm.add32Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / 8 - 1);
		} else asm.branch64("ne", T0, ROW, differ);
		laterAt(differ, () => {
			asm.payload(ROW, readBoxed(name, ROW));
			if (target.wordRegister !== undefined && !reservesWord(ir, site))
				throw new Error(`${ir.name}: private shape lookup requires the word scratch`);
			callBody("privateShape");
			asm.branch64At("eq", LOADED, ROW, SYMBOL_PRIVATE_SHAPE_OFFSET, WORD, again);
			asm.jump(miss);
		});
	};
	/**
	 * A register whose low word holds an element access's key, when that is an int32;
	 * otherwise branches to `miss`. `boxed` says whether the register holds the boxed key,
	 * which the miss path passes on. No vector of elements reaches 2^31, so an unsigned
	 * comparison with its count finds a negative key out of bounds. Only code without such a
	 * comparison needs a `checked` one, which isn't negative.
	 */
	const elementIndex = (
		key: number,
		miss: number,
		checked = false,
		temp = ARG2,
	): { reg: General; boxed: boolean } => {
		if (ir.op[key] === Op.Number && (int32Of(constantNumber(key)) ?? -1) >= 0) {
			asm.constant32(temp, constantNumber(key));
			return { reg: temp, boxed: false };
		}
		if (current.rep[key] === INT32) {
			const reg = readInt(key, temp);
			if (checked && current.nonNegative[key] !== 1) asm.branchNegative32(reg, miss);
			return { reg, boxed: false };
		}
		const reg = readBoxed(key, temp);
		if (checked) asm.branchUnlessIndex(reg, miss);
		else requireInt32Word(key, reg, miss);
		return { reg, boxed: true };
	};
	/** The key of an element that an instruction can name without a register, or -1. */
	const fixedElement = (key: number): number => {
		const index = ir.op[key] === Op.Number ? int32Of(constantNumber(key)) : undefined;
		return index !== undefined && index >= 0 && index < FIXED_ELEMENTS ? index : -1;
	};
	/** ARG2 = the boxed key `elementIndex` read. */
	const boxedKey = (key: { reg: General; boxed: boolean } | { fixed: number }) => {
		if ("fixed" in key) asm.constant64(ARG2, boxNumber(key.fixed));
		else if (!key.boxed) asm.boxInt32(ARG2, key.reg);
		else asm.move64(ARG2, key.reg);
	};
	/**
	 * ELEMENTS = the dense elements of the Array in CELL when they hold a present element at the
	 * index in `index`; otherwise branches to `outside` when it is past them and to `miss` for
	 * a hole. An Array without them has a count of zero, and one that never had a hole needs
	 * no look at the element. With `writes` the elements have to be writable as well, and a
	 * hole that a write may fill does for an element.
	 */
	const requireElement = (
		index: General,
		miss: number,
		outside = miss,
		writes = false,
	) => {
		const other = asm.label();
		const present = asm.label();
		const writable = writes ? ARRAY_WRITABLE_FLAG : 0;
		asm.load64(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
		asm.branchUnlessCounted(LOADED, index, writable, ARRAY_HOLEY_FLAG, other);
		asm.load64(ELEMENTS, CELL, ARRAY_ELEMENTS_OFFSET);
		asm.bind(present);
		laterAt(other, () => {
			if (writes) asm.branchUnlessCounted(LOADED, index, writable, 0, outside);
			else asm.branch32("ls", LOADED, index, outside);
			asm.load64(ELEMENTS, CELL, ARRAY_ELEMENTS_OFFSET);
			asm.loadIndexed64(LOADED, ELEMENTS, index);
			asm.branch64Constant("ne", LOADED, Value.hole, TAG, present);
			if (writes) {
				requireFillable(miss);
				asm.jump(present);
			} else asm.jump(miss);
		});
	};
	/** `requireElement`, and `to` = the element. */
	const denseElement = (
		index: General,
		miss: number,
		outside = miss,
		to: General = LOADED,
	) => {
		requireElement(index, miss, outside);
		asm.loadIndexed64(to, ELEMENTS, index);
	};

	/**
	 * `to` = the element at `index` of the Array in CELL as a read finds it, with a hole
	 * answered by the prototypes; otherwise branches to `outside` when the index
	 * is past the dense elements and to `miss` when it isn't. Nothing that either reads is
	 * overwritten before the branch.
	 */
	const readElement = (
		index: General,
		miss: number,
		to: General = LOADED,
		outside = miss,
	) => {
		const other = asm.label();
		const read = asm.label();
		asm.load64(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
		asm.branchUnlessCounted(LOADED, index, 0, ARRAY_HOLEY_FLAG, other);
		asm.load64(ELEMENTS, CELL, ARRAY_ELEMENTS_OFFSET);
		asm.loadIndexed64(to, ELEMENTS, index);
		asm.bind(read);
		laterAt(other, () => {
			if (outside !== miss) asm.branch32("ls", LOADED, index, outside);
			asm.move32(ROW, index);
			callBody("sparseElement");
			asm.branchZero64(ELEMENTS, true, miss);
			asm.move64(to, LOADED);
			asm.jump(read);
		});
	};

	/** Leaves for `miss` while the collector marks, when an overwritten reference is its business. */
	const requireNoMarking = (miss: number) => {
		asm.load8(TAG, VM, VM_MARKING_OFFSET);
		asm.branchZero32(TAG, false, miss);
	};
	/**
	 * Leaves for `miss` when storing `value` at `at` in the Array in CELL changes what the
	 * collector knows of the array. This is `mal_array_object_card`: an array without
	 * references says so, and an old one that gets a younger value has to be remembered,
	 * whole or from the element on that its scan starts at. `word` has the count of the
	 * elements with the flags, which the caller stores: it stops saying so there.
	 */
	const requireCarded = (value: General, at: General, miss: number, word?: General) => {
		const carded = asm.label();
		const old = asm.label();
		asm.branch64Constant("lo", value, Value.heapLow, TAG, carded);
		if (word === undefined) {
			asm.load32(TAG, CELL, ARRAY_FLAGS_OFFSET);
			asm.branchBit(TAG, ARRAY_POINTER_FREE_BIT, true, miss);
		} else
			asm.and64Constant(
				word,
				word,
				(1n << BigInt(ARRAY_FLAGS_SHIFT + ARRAY_POINTER_FREE_BIT)) - 1n,
			);
		asm.load8(TAG, CELL, HEAP_MARK_OFFSET);
		asm.branchTest32(TAG, HEAP_OLD, true, old);
		asm.bind(carded);
		laterAt(old, () => {
			asm.load8(TAG, CELL, HEAP_DIRTY_OFFSET);
			asm.branch32Immediate("eq", TAG, HEAP_REMEMBERED, carded);
			const unlisted = asm.label();
			asm.branch32Immediate("ne", TAG, HEAP_REMEMBERED_RANGE, unlisted);
			// The bit above the start is the one that says the array holds no reference.
			asm.load32(TAG, CELL, ARRAY_FLAGS_OFFSET);
			asm.shiftRight64(TAG, TAG, ARRAY_SCAN_START_SHIFT);
			asm.branch32("hs", at, TAG, carded);
			asm.bind(unlisted);
			asm.payload(TAG, value);
			asm.load8(TAG, TAG, HEAP_MARK_OFFSET);
			asm.branchTest32(TAG, HEAP_OLD, true, carded);
			asm.jump(miss);
		});
	};

	const mayBeTypedArray = (object: number, key: number) =>
		(kindsHere(object) & Type.object) !== 0 &&
		(kindsHere(key) & Type.number) !== 0 &&
		ir.op[object] !== Op.Array &&
		ir.op[object] !== Op.Object;

	/** Branches to `miss` once the program changed what iterates an Array. Clobbers TAG. */
	const requireArrayIteration = (miss: number) => {
		loadVmWord(TAG, vm.arrayIterationEpoch);
		asm.branch64Immediate("ne", TAG, SEMANTIC_EPOCH_INITIAL, miss);
	};
	/**
	 * CELL = the Array in `from` when iterating it runs no code of the program and gives its
	 * elements: it has no named properties, is on the prototype it was made with, and the
	 * iteration protocol is intact. Otherwise branches to `miss`. Clobbers TAG and ROW.
	 */
	const requirePlainIteration = (iterable: number, from: General, miss: number) => {
		arrayReceiver(iterable, from, miss);
		requireArrayIteration(miss);
		// Named properties replace the prototype word by a pointer to their storage.
		requireArrayPrototype(miss);
	};

	/** GetIterator into the frame. An Array that iterates plainly needs only its cursor. */
	const emitIteratorOpen = (index: number, iterable: number) => {
		const miss = asm.label();
		const done = asm.label();
		const from = readBoxed(iterable, T0);
		requirePlainIteration(iterable, from, miss);
		asm.storeFrame(from, recordWord(index, 0));
		asm.constant64(TAG, Value.int32Tag);
		asm.storeFrame(TAG, recordWord(index, 1));
		asm.storeFrameZero(recordWord(index, 2));
		asm.bind(done);
		laterAt(miss, () => {
			if (body.entries.get(iterable) === index) {
				// The step left the parts in the record.
				const whole = asm.label();
				asm.branch64Constant("ne", from, ENTRY_APART, TAG, whole);
				asm.constant64(TAG, BigInt(ENTRY_CURSOR));
				asm.storeFrame(TAG, recordWord(index, 2));
				asm.jump(done);
				asm.bind(whole);
			}
			recordAddress(ARG2, index);
			callHelper(HELPERS.openIterator, (to) => readInto(to, iterable));
			checkException();
			asm.jump(done);
		});
	};

	/**
	 * The active Array record remembers the intrinsic next from acquisition. Re-read
	 * length and elements on each step because the loop can mutate either. Clobbers T0,
	 * which holds the vector of a record that isn't in the frame.
	 */
	const emitIteratorStep = (
		index: number,
		code: number,
		start: number,
		count: number,
	) => {
		const other = asm.label();
		const outside = asm.label();
		const miss = asm.label();
		const done = asm.label();
		const record = ir.operands[start]!;
		const inFrame = body.iterators.has(record);
		const cell = T1;
		const left = inFrame ? leftBehind(record, index) : [];
		const loadWord = (to: General, word: number) =>
			inFrame
				? asm.loadFrame(to, recordWord(record, word))
				: asm.load64(to, cell, CAPTURE_SLOTS_OFFSET + word * 8);
		const storeWord = (from: General, word: number) =>
			inFrame
				? asm.storeFrame(from, recordWord(record, word))
				: asm.store64(from, cell, CAPTURE_SLOTS_OFFSET + word * 8);
		if (!inFrame) asm.payload(cell, readBoxed(record, cell));
		// Where a loop goes at its end. A step that gives an element goes on without a test.
		const branch = index + 2;
		const end =
			ir.op[index + 1] === Op.IsEmpty &&
			ir.a[index + 1] === index &&
			body.fused[index + 1] === 1
				? edgeLabel(ir.b[branch]!)
				: undefined;
		if (end !== undefined) decided = branch;
		loadWord(WORD, 2);
		asm.branchZero64(WORD, false, other);
		loadWord(CELL, 0);
		loadWord(T2, 1);
		asm.payload(CELL, CELL);
		readElement(T2, miss, LOADED, outside);
		// The unsigned index stays in range because it was below a u32 length.
		// Both cursor writes store immediates, so tracing needs no release store.
		asm.add64Immediate(T2, T2, 1);
		storeWord(T2, 1);
		resultBoxed(index, LOADED);
		asm.bind(done);
		if (end !== undefined) goTo(ir.c[branch]!);
		later(() => {
			const step = () => {
				const pattern = body.entries.get(index);
				if (pattern === undefined) callRuntime(index, code, start, count);
				else {
					asm.frameAddress(ARG2, regionBase + regions.get(pattern)!);
					callHelper(HELPERS.iteratorStepEntry, (to) => {
						if (inFrame) recordAddress(to, record);
						else readInto(to, record);
					});
					resultBoxed(index, RET);
					checkException();
				}
				if (end !== undefined)
					asm.branch64Constant("eq", readBoxed(index, T0), Value.empty, TAG, end);
				asm.jump(done);
			};
			asm.bind(outside);
			asm.load32(WORD, CELL, ARRAY_LENGTH_OFFSET);
			asm.branch32("lo", T2, WORD, miss);
			asm.constant64(WORD, BigInt(EXHAUSTED_ARRAY_CURSOR));
			storeWord(WORD, 2);
			if (inFrame) forgetIterable(left);
			asm.constant64(LOADED, Value.empty);
			resultBoxed(index, LOADED);
			asm.jump(end ?? done);
			asm.bind(other);
			if (inFrame && body.entries.get(ir.operands[ir.b[record]!]!) === record) {
				asm.sub64Immediate(T2, WORD, ENTRY_CURSOR);
				asm.branch64Immediate("hs", T2, ENTRY_PARTS, miss);
				asm.add64Immediate(WORD, WORD, 1);
				storeWord(WORD, 2);
				recordAddress(CELL, record);
				asm.loadIndexed64(LOADED, CELL, T2);
				resultBoxed(index, LOADED);
				asm.jump(done);
			}
			asm.bind(miss);
			step();
		});
	};
	/** IteratorClose, which finds no method while nothing gave the iterators of Arrays one. */
	const emitIteratorClose = (
		index: number,
		code: number,
		start: number,
		count: number,
	) => {
		const miss = asm.label();
		const done = asm.label();
		asm.loadFrame(WORD, recordWord(ir.operands[start]!, 2));
		asm.branch64Immediate("hi", WORD, ENTRY_CURSOR + ENTRY_PARTS, miss);
		requireArrayIteration(miss);
		if (locationOf(index) !== NO_LOCATION) {
			asm.constant64(LOADED, Value.undefined);
			resultBoxed(index, LOADED);
		}
		asm.bind(done);
		laterAt(miss, () => {
			callRuntime(index, code, start, count);
			asm.jump(done);
		});
	};

	/** ELEMENTS = the current base of the view in CELL when it has an element at `index`. */
	const elementBase = (index: ElementIndex, miss: number) => {
		asm.load32(TAG, CELL, TYPED_ARRAY_LENGTH_OFFSET);
		if (typeof index === "number") asm.branch32("hs", index, TAG, miss);
		else asm.branch32Immediate("ls", TAG, index.fixed, miss);
		viewBase(miss);
	};
	/** ELEMENTS = the current base of the view in CELL, which has at least one element. */
	const viewBase = (miss: number) => {
		asm.load64(ELEMENTS, CELL, TYPED_ARRAY_BUFFER_OFFSET);
		asm.load32(LOADED, CELL, TYPED_ARRAY_BYTE_OFFSET);
		// Detach clears data, including for buffers backed by their own inline bytes.
		asm.load64(ELEMENTS, ELEMENTS, ARRAY_BUFFER_DATA_OFFSET);
		asm.branchZero64(ELEMENTS, true, miss);
		asm.add64Index(ELEMENTS, ELEMENTS, LOADED);
	};
	/**
	 * ELEMENTS = the current base of the view in CELL, with its heap type in TAG, and ROW = the
	 * kind of its elements, which is `none` when code may not access them. Keep the boxed
	 * receiver in its original location for the slow path. Only leaf instructions may run
	 * between checking and using the bytes.
	 */
	const fixedTypedElement = (index: General, miss: number) => {
		asm.branch32Immediate("ne", TAG, heapType.typedArray, miss);
		elementBase(index, miss);
		asm.load8(ROW, CELL, TYPED_ARRAY_INLINE_KIND_OFFSET);
	};

	const emitByteCopy = (
		size: number,
		start: number,
		{ truthy, falsy: miss, next }: BranchTargets,
	) => {
		const address = (to: General, at: number) => {
			const base = ir.operands[at]!;
			const length = ir.operands[at + 1]!;
			const index = ir.operands[at + 2]!;
			const fixed = fixedElement(index);
			if (fixed >= 0) {
				asm.branch32Immediate("ls", lengthWord(length, LOADED), fixed + size - 1, miss);
				asm.add64Immediate(to, readBoxed(base, to), fixed);
				return;
			}
			const { reg } = elementIndex(index, miss, true, T2);
			asm.add32Immediate(ROW, reg, size - 1);
			asm.branch32("hs", ROW, lengthWord(length, LOADED), miss);
			asm.add64Index(to, readBoxed(base, to), reg);
		};
		address(CELL, start);
		address(ELEMENTS, start + 3);
		// If a write overlaps a subsequent read, the original code can read that write.
		asm.sub64(LOADED, CELL, ELEMENTS);
		asm.add64Immediate(LOADED, LOADED, size - 1);
		asm.branch64Immediate("lo", LOADED, 2 * size - 1, miss);
		if (size === 16 || size === 8) {
			asm.load64(LOADED, CELL, 0);
			asm.store64(LOADED, ELEMENTS, 0);
			if (size === 16) {
				asm.load64(LOADED, CELL, 8);
				asm.store64(LOADED, ELEMENTS, 8);
			}
		} else if (size === 4) {
			asm.load32(LOADED, CELL, 0);
			asm.store32(LOADED, ELEMENTS, 0);
		} else {
			asm.loadInteger("u16", LOADED, CELL, { fixed: 0 });
			asm.storeInteger(2, LOADED, ELEMENTS, { fixed: 0 });
		}
		if (truthy !== next) asm.jump(truthy);
	};

	/**
	 * Evaluates the loop proofs that hold in the loop at `header`, on an edge into it.
	 * A proof's word is the kind of the view it is about, or negative when it failed,
	 * and stays that until the loop is entered again: `LoopChecks` says why nothing the
	 * loop does can end one. A guard only looks, so an access under a failed proof has
	 * nothing to undo.
	 */
	const guardLoop = (header: number) => {
		for (let leader = 0; leader < loopChecks.count; leader++) {
			if (loopChecks.header[leader] !== header) continue;
			const receiver = loopChecks.receiver[leader]!;
			const isSame = (proof: number) =>
				loopChecks.header[proof] === header && loopChecks.receiver[proof] === receiver;
			let earlier = 0;
			while (!isSame(earlier)) earlier++;
			if (earlier < leader) continue;
			const failed = asm.label();
			const done = asm.label();
			requireCell(CELL, readBoxed(receiver, T1), heapType.typedArray, failed, receiver);
			asm.load8(ROW, CELL, TYPED_ARRAY_INLINE_KIND_OFFSET);
			asm.branch32Immediate("eq", ROW, TypedArrayKind.none, failed);
			for (let proof = leader; proof < loopChecks.count; proof++) {
				if (!isSame(proof)) continue;
				const word = proofBase + proof * 8;
				if (loopChecks.limit[proof]! < 0) asm.storeFrame(ROW, word);
				else {
					const unbounded = asm.label();
					asm.constant32(T0, -1);
					const { reg } = elementIndex(loopChecks.limit[proof]!, unbounded, true);
					// The sum of two 32-bit words fits the 64-bit comparison.
					asm.move32(ARG2, reg);
					asm.add64Immediate(ARG2, ARG2, loopChecks.extra[proof]!);
					asm.load32(LOADED, CELL, TYPED_ARRAY_LENGTH_OFFSET);
					asm.select64(T0, "hs", 64, LOADED, ARG2, ROW, T0);
					asm.bind(unbounded);
					asm.storeFrame(T0, word);
				}
			}
			asm.bind(done);
			laterAt(failed, () => {
				asm.constant32(T0, -1);
				for (let proof = leader; proof < loopChecks.count; proof++)
					if (isSame(proof)) asm.storeFrame(T0, proofBase + proof * 8);
				asm.jump(done);
			});
		}
	};
	/** Whether an access may do without a look at the length, for a key that isn't negative. */
	const inBounds = (access: number) => {
		const proof = proofOfAccess(loopChecks, access);
		return proof >= 0 && loopChecks.limit[proof]! >= 0;
	};
	/** ELEMENTS = the current base of the view in CELL, about which the loop's proof holds. */
	const provenElement = (access: number, index: ElementIndex, miss: number) => {
		if (!inBounds(access)) elementBase(index, miss);
		else viewBase(miss);
	};
	/**
	 * `fixedTypedElement` for the access at `access`, right after a look for the class of an
	 * Array, or with `isMissed` a `takeClass` of one. It leaves out what a proof of its loop
	 * holds. A detach can still have taken the memory since the guard, or since the last
	 * access, so the data pointer is loaded and tested here every time.
	 */
	const typedElement = (
		access: number,
		object: General,
		index: General,
		miss: number,
		isMissed = false,
	) => {
		const check = (isClassInTag = false) => {
			if (!isClassInTag) asm.takeClass(CELL, object, OBJECT_CLASS, miss);
			else {
				if (isMissed) asm.branchMissedClass(ARRAY_CLASS, OBJECT_CLASS, false, miss);
				else asm.branchOtherClass(OBJECT_CLASS, false, miss);
				asm.payload(CELL, object);
			}
			asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
			fixedTypedElement(index, miss);
		};
		const proof = proofOfAccess(loopChecks, access);
		if (proof < 0) {
			check(true);
			return;
		}
		const unproven = asm.label();
		const ready = asm.label();
		asm.loadFrame(ROW, proofBase + proof * 8);
		asm.branchNegative32(ROW, unproven);
		asm.payload(CELL, object);
		provenElement(access, index, miss);
		asm.bind(ready);
		laterAt(unproven, () => {
			check();
			asm.jump(ready);
		});
	};

	/**
	 * CELL = the typed array of `kind` in `object`, the boxed `value`, over a buffer that has
	 * its memory and with fewer than 2^31 elements, and TAG = that memory. Anything else goes
	 * to `miss`. Clobbers LOADED.
	 */
	const requireView = (
		object: General,
		value: number,
		kind: number,
		miss: Label,
		cell = CELL,
		length = LOADED,
	) => {
		requireCell(cell, object, heapType.typedArray, miss, value);
		asm.load8(TAG, cell, TYPED_ARRAY_INLINE_KIND_OFFSET);
		asm.branch32Immediate("ne", TAG, kind, miss);
		asm.load32(length, cell, TYPED_ARRAY_LENGTH_OFFSET);
		asm.branchBit(length, 31, true, miss);
		asm.load64(TAG, cell, TYPED_ARRAY_BUFFER_OFFSET);
		asm.load64(TAG, TAG, ARRAY_BUFFER_DATA_OFFSET);
		asm.branchZero64(TAG, true, miss);
	};
	/**
	 * `typedElement` for a view that is expected to have elements of `kind`, from its boxed
	 * value in `object`. Anything else branches to `miss`.
	 */
	const expectedTypedElement = (
		access: number,
		object: General,
		index: ElementIndex,
		kind: number,
		miss: number,
	) => {
		const proof = proofOfAccess(loopChecks, access);
		const check = () => {
			requireCell(CELL, object, heapType.typedArray, miss, ir.a[access]);
			elementBase(index, miss);
			asm.load8(ROW, CELL, TYPED_ARRAY_INLINE_KIND_OFFSET);
			asm.branch32Immediate("ne", ROW, kind, miss);
		};
		if (proof < 0) {
			check();
			return;
		}
		const unproven = asm.label();
		const ready = asm.label();
		asm.loadFrame(ROW, proofBase + proof * 8);
		asm.branch32Immediate("ne", ROW, kind, unproven);
		asm.payload(CELL, object);
		provenElement(access, index, miss);
		asm.bind(ready);
		laterAt(unproven, () => {
			check();
			asm.jump(ready);
		});
	};

	/**
	 * CELL = the Array `value`, which is in `object`. Only those have its class. With `missed`
	 * a `takeClass` found that it hasn't that one. Clobbers TAG, which has the class for
	 * `branchMissedClass` at `miss`.
	 */
	const arrayReceiver = (
		value: number,
		object: General,
		miss: Label,
		missed?: number,
	) => {
		if (missed === undefined && ir.op[value] !== Op.Array) {
			asm.takeClass(CELL, object, ARRAY_CLASS, failing(value, object, miss));
			return;
		}
		if (missed !== undefined) asm.branchMissedClass(missed, ARRAY_CLASS, false, miss);
		asm.payload(CELL, object);
	};

	/**
	 * Branches to `miss` unless the object in CELL keeps an intrinsic of the running realm in
	 * the word for its prototype. A storage record takes the place of that word in an object
	 * with more state than a plain one, so one that passes has no property by a name of its
	 * own but the `length` of an Array. Clobbers TAG and ROW.
	 */
	const requirePrototype = (prototype: Intrinsic, miss: number) => {
		loadIntrinsic(TAG, prototype);
		asm.payload(TAG, TAG);
		asm.load64(ROW, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64("ne", TAG, ROW, miss);
	};
	const requireArrayPrototype = (miss: number) =>
		requirePrototype("arrayPrototype", miss);
	/**
	 * Branches to `miss` unless the Array in CELL inherits no element: it has the realm's
	 * prototype, and neither that one nor `Object.prototype` got an element or another
	 * prototype, which the program can't do while the built-ins are fixed. Clobbers TAG and ROW.
	 */
	const requireNoInheritedElements = (miss: number) => {
		if (!ir.fixedBuiltins) {
			loadVmWord(TAG, vm.arrayElementsEpoch);
			asm.branch64Immediate("ne", TAG, SEMANTIC_EPOCH_INITIAL, miss);
		}
		requireArrayPrototype(miss);
	};
	/**
	 * Branches to `miss` unless the Array in CELL can get another element and isn't the
	 * prototype of an object. Clobbers TAG.
	 */
	const requireExtensible = (miss: number) => {
		asm.load16(TAG, CELL, OBJECT_FLAGS_OFFSET);
		asm.branchTest32(TAG, OBJECT_EXTENSIBLE_FLAG, false, miss);
		asm.branchTest32(TAG, OBJECT_PROTOTYPE_FLAG, true, miss);
	};
	/**
	 * Branches to `miss` unless a write may turn a hole of the Array in CELL into an element.
	 * Clobbers TAG and ROW.
	 */
	const requireFillable = (miss: number) => {
		requireExtensible(miss);
		requireNoInheritedElements(miss);
	};
	/** Branches to `miss` unless the Array whose count of elements and flags `word` has may get longer. */
	const requireWritableLength = (word: General, miss: number) =>
		asm.branchBit(word, ARRAY_FLAGS_SHIFT + ARRAY_LENGTH_WRITABLE_BIT, false, miss);
	/**
	 * Adds a hole at `index`, the count of the elements of the Array in CELL, for the write
	 * that follows to fill, inline or in the runtime; branches to `miss` when the Array can't
	 * get one there without more memory. An Array that keeps its elements in its table has no
	 * room. In: LOADED = the count with the flags. Out: ELEMENTS = the elements. Clobbers TAG,
	 * ROW and LOADED.
	 */
	const addHole = (index: General, miss: number) => {
		const room = asm.label();
		const inside = asm.label();
		requireFillable(miss);
		asm.loadPair32(ELEMENTS, ROW, CELL, ARRAY_LENGTH_OFFSET);
		asm.branch32("hs", index, ROW, miss);
		// `new Array(length)` has its room before the length.
		asm.branch32("hi", ELEMENTS, index, asm.near(room));
		requireWritableLength(LOADED, miss);
		asm.bind(room);
		asm.add32Immediate(ROW, index, 1);
		asm.branch32("hi", ELEMENTS, index, asm.near(inside));
		asm.store32(ROW, CELL, ARRAY_LENGTH_OFFSET);
		asm.bind(inside);
		asm.load64(ELEMENTS, CELL, ARRAY_ELEMENTS_OFFSET);
		asm.constant64(LOADED, Value.hole);
		asm.storeIndexed64(LOADED, ELEMENTS, index);
		// The collector looks at an element once the count has it.
		asm.store32(ROW, CELL, ARRAY_DENSE_COUNT_OFFSET);
	};
	/** `value instanceof target`: looks among the prototypes when the site knows the constructor. */
	const emitInstanceOf = (
		index: number,
		value: number,
		target: number,
		targets?: BranchTargets,
	) => {
		const state = sites.state.get(index)!;
		const miss = asm.label();
		const done = asm.label();
		const right = readBoxed(target, T1);
		stateAddress(T2, state);
		asm.branch64At("ne", right, T2, SITE_CACHE_OFFSET + CACHE_KEY_OFFSET, WORD, miss);
		asm.load64(ROW, T2, SITE_CACHE_OFFSET + CACHE_SHAPE_OFFSET);
		asm.branchZero64(ROW, true, miss);
		const left = readBoxed(value, T0);
		const found = targets?.truthy ?? asm.label();
		const no = targets?.falsy ?? asm.label();
		requireObject(left, targets === undefined ? asm.near(no) : no, value);
		asm.payload(CELL, left);
		stepToPrototype(miss);
		asm.branch64("eq", CELL, ROW, targets === undefined ? asm.near(found) : found);
		// Without a prototype CELL is null, and so is the word of the first row, which has none.
		const next = asm.label();
		const row = asm.label();
		asm.bits64(LOADED, CELL, CELL_UNIT_SHIFT, ANCESTRY_ROWS_BITS);
		asm.add64Shifted(WORD, VM, LOADED, 3);
		asm.branch64At("ne", CELL, WORD, VM_ANCESTRY_HEADS_OFFSET, TAG, next);
		asm.bind(row);
		asm.load32(T1, T2, SITE_CACHE_OFFSET + CACHE_VALUE_OFFSET);
		asm.add64Shifted(WORD, VM, LOADED, ANCESTRY_ROW_SHIFT);
		asm.loadIndexed64(LOADED, WORD, T1, true);
		asm.branch64("eq", LOADED, ROW, targets === undefined ? asm.near(found) : found);
		laterAt(next, () => {
			asm.branch64At("ne", CELL, WORD, VM_ANCESTRY_HEADS_OFFSET + 8, TAG, miss);
			asm.add32Immediate(LOADED, LOADED, 1);
			asm.jump(row);
		});
		if (targets === undefined) {
			const answered = asm.label();
			asm.bind(no);
			asm.constant64(LOADED, Value.false);
			asm.jump(asm.near(answered));
			asm.bind(found);
			asm.constant64(LOADED, Value.true);
			asm.bind(answered);
			resultBoxed(index, LOADED);
		} else if (targets.falsy !== targets.next) asm.jump(no);
		asm.bind(done);
		laterAt(miss, () => {
			readInto(ARG2, target);
			stateAddress(ARG3, state);
			callHelper(HELPERS.instanceOf, (to) => readInto(to, value));
			if (targets === undefined) {
				resultBoxed(index, RET);
				checkException();
				asm.jump(done);
			} else {
				checkException();
				branchOnBoolean({ ...targets, next: undefined });
			}
		});
	};
	const loadVmWord = (to: General, offset: number) => asm.loadFar64(to, VM, offset);
	/** `to` = an intrinsic of the running realm, boxed. */
	const loadIntrinsic = (to: General, name: Intrinsic) => {
		if (realms) {
			loadVmWord(to, RealmVm.intrinsics);
			asm.load64(to, to, RealmIntrinsic[name]);
		} else loadVmWord(to, PlainIntrinsic[name]);
	};
	const checkWatchedMethod = (cache: General, at: number, miss: number) => {
		loadVmWord(TAG, vm.watchedMethodsEpoch);
		asm.load32(LOADED, cache, at + CACHE_WATCHED_EPOCH_OFFSET);
		asm.branch64("ne", TAG, LOADED, miss);
	};
	/** A view's matching shape answers for named properties when there is no other storage. */
	const embeddedViewShape = (row: General, at: number, miss: number) => {
		asm.load64(TAG, CELL, OBJECT_SHAPE_OFFSET);
		asm.and64Constant(TAG, TAG, ShapeWord.address);
		asm.branch64At("ne", TAG, row, at + CACHE_SHAPE_OFFSET, WORD, miss);
		asm.load16(TAG, CELL, OBJECT_FLAGS_OFFSET);
		asm.branchTest32(TAG, OBJECT_EXTERNAL_STORAGE, true, miss);
		asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET + STORAGE_OVERFLOW_OFFSET);
		asm.branchZero64(TAG, false, miss);
	};
	/** A watched prototype row answers for the view only until a watched prototype mutates. */
	const emitCachedViewMethod = (
		value: number,
		object: General,
		state: number,
		miss: number,
	) => {
		requireCell(CELL, object, heapType.typedArray, miss, value);
		const { row, at } = siteRow(state + SITE_CACHE_OFFSET, CACHE_RECEIVER_TYPE_OFFSET);
		asm.load16(TAG, row, at + CACHE_POLY_COUNT_OFFSET);
		asm.branch32Immediate("ne", TAG, CACHE_MODE_INHERITED_VALUE << 8, miss);
		asm.load8(TAG, row, at + CACHE_RECEIVER_TYPE_OFFSET);
		asm.branch32Immediate("ne", TAG, heapType.typedArray, miss);
		embeddedViewShape(row, at, miss);
		checkWatchedMethod(row, at, miss);
		asm.load64(TAG, row, at + CACHE_OBJECT_OFFSET);
		asm.branch64At("ne", TAG, CELL, OBJECT_PROTOTYPE_OFFSET, WORD, miss);
		asm.load64(LOADED, row, at + CACHE_VALUE_OFFSET);
	};
	/** LOADED = the method that a receiver of heap type `type` inherits, as its site remembers it. */
	const emitCachedMethod = (
		value: number,
		object: General,
		type: number,
		state: number,
		miss: number,
	) => {
		requireCell(CELL, object, type, miss, value);
		const { row, at } = siteRow(state + SITE_CACHE_OFFSET, CACHE_MODE_OFFSET);
		asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
		asm.branch32Immediate("ne", TAG, CACHE_MODE_INHERITED_VALUE, miss);
		asm.load8(TAG, row, at + CACHE_RECEIVER_TYPE_OFFSET);
		asm.branch32Immediate("ne", TAG, type, miss);
		// Without a storage record it has no properties beside the shape's.
		asm.load64(TAG, CELL, OBJECT_SHAPE_OFFSET);
		asm.branch64At("ne", TAG, row, at + CACHE_SHAPE_OFFSET, WORD, miss);
		const watched = asm.label();
		const compare = asm.label();
		asm.load8(TAG, row, at + CACHE_POLY_COUNT_OFFSET);
		asm.branchZero32(TAG, true, asm.near(watched));
		asm.load64(TAG, row, at + CACHE_PROTO_OFFSET);
		asm.jump(compare);
		asm.bind(watched);
		checkWatchedMethod(row, at, miss);
		asm.load64(TAG, row, at + CACHE_OBJECT_OFFSET);
		asm.bind(compare);
		asm.branch64At("ne", TAG, CELL, OBJECT_PROTOTYPE_OFFSET, WORD, miss);
		asm.load64(LOADED, row, at + CACHE_VALUE_OFFSET);
	};
	/**
	 * LOADED = the method that the Array `value`, which is in `object`, inherits, as its site
	 * remembers it. An Array has no property by a name but `length` until it gets a storage
	 * record, which takes the place of its prototype. So only that word counts, whatever kind
	 * of object the site saw first.
	 */
	const emitCachedArrayMethod = (
		value: number,
		object: General,
		state: number,
		miss: number,
	) => {
		const registered = asm.label();
		const compare = asm.label();
		arrayReceiver(value, object, miss);
		const { row, at } = siteRow(state + SITE_CACHE_OFFSET, CACHE_MODE_OFFSET);
		asm.load16(TAG, row, at + CACHE_POLY_COUNT_OFFSET);
		asm.branch32Immediate("ne", TAG, CACHE_MODE_INHERITED_VALUE << 8, registered);
		checkWatchedMethod(row, at, miss);
		asm.load64(TAG, row, at + CACHE_OBJECT_OFFSET);
		asm.bind(compare);
		asm.branch64At("ne", TAG, CELL, OBJECT_PROTOTYPE_OFFSET, WORD, miss);
		asm.load64(LOADED, row, at + CACHE_VALUE_OFFSET);
		laterAt(registered, () => {
			asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
			asm.branch32Immediate("ne", TAG, CACHE_MODE_INHERITED_VALUE, miss);
			asm.load64(TAG, row, at + CACHE_PROTO_OFFSET);
			asm.jump(compare);
		});
	};
	/**
	 * LOADED = the length of the typed array in `object`, when the site remembers that a
	 * receiver like it finds the intrinsic getter.
	 */
	const emitCachedViewLength = (
		access: number,
		object: General,
		state: number,
		miss: number,
	) => {
		const proof = proofOfAccess(loopChecks, access);
		const check = () => {
			requireCell(CELL, object, heapType.typedArray, miss, ir.a[access]);
			asm.load8(TAG, CELL, TYPED_ARRAY_FIXED_BOUNDS_OFFSET);
			asm.branch32Immediate("eq", TAG, 0, miss);
		};
		if (proof < 0) check();
		else {
			const unproven = asm.label();
			const ready = asm.label();
			asm.loadFrame(ROW, proofBase + proof * 8);
			asm.branchNegative32(ROW, unproven);
			asm.payload(CELL, object);
			asm.bind(ready);
			laterAt(unproven, () => {
				check();
				asm.jump(ready);
			});
		}
		cachedViewLength(state, miss);
	};
	/**
	 * LOADED = the length of the typed array in CELL, whose bounds are fixed, when the site
	 * at `state` remembers that a receiver like it finds the intrinsic getter and the buffer
	 * has its memory. Runs no code.
	 */
	const cachedViewLength = (state: number, miss: number) => {
		const { row, at } = siteRow(state + SITE_CACHE_OFFSET, CACHE_MODE_OFFSET);
		asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
		asm.branch32Immediate("ne", TAG, CACHE_MODE_TYPED_ARRAY_LENGTH, miss);
		embeddedViewShape(row, at, miss);
		asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64At("ne", TAG, row, at + CACHE_PROTO_OFFSET, WORD, miss);
		// A detached buffer makes the length zero, and has no data.
		asm.load64(ELEMENTS, CELL, TYPED_ARRAY_BUFFER_OFFSET);
		asm.load64(ELEMENTS, ELEMENTS, ARRAY_BUFFER_DATA_OFFSET);
		asm.branchZero64(ELEMENTS, true, miss);
		asm.load32(LOADED, CELL, TYPED_ARRAY_LENGTH_OFFSET);
		asm.branchBit(LOADED, 31, true, miss);
	};
	/** LOADED = the member of a built-in object that the site keeps while no built-in changed. */
	const emitCachedBuiltinMember = (
		value: number,
		object: General,
		state: number,
		miss: number,
	) => {
		requireObject(object, miss, value);
		asm.payload(CELL, object);
		const { row, at } = siteRow(state + SITE_CACHE_OFFSET, CACHE_MODE_OFFSET);
		asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
		asm.branch32Immediate("ne", TAG, CACHE_MODE_WATCHED_VALUE, miss);
		asm.branch64At("ne", CELL, row, at + CACHE_OBJECT_OFFSET, WORD, miss);
		checkWatchedMethod(row, at, miss);
		asm.load64(LOADED, row, at + CACHE_VALUE_OFFSET);
	};
	const emitMathMethod = (
		index: number,
		callee: number,
		start: number,
		name: keyof typeof MATH_CALLBACKS,
		miss: number,
	) => {
		// The callee was resolved before argument evaluation. Its identity survives
		// any effects in those arguments, including a replacement of Math itself.
		requireCell(CELL, readBoxed(callee, T1), heapType.nativeFunction, miss, callee);
		asm.symbolAddress(WORD, MATH_CALLBACKS[name]);
		asm.load64(TAG, CELL, NATIVE_CALLBACK_OFFSET);
		asm.branch64("ne", TAG, WORD, miss);
		const left = readNumber(ir.operands[start]!, D0, miss, T0);
		if (name === "trunc") asm.round("trunc", D2, left);
		else {
			const right = readNumber(ir.operands[start + 1]!, D1, miss, T1);
			if (name === "max") asm.maxDouble(D2, left, right);
			else asm.minDouble(D2, left, right);
		}
		resultDouble(index, D2);
	};
	/**
	 * `receiver.push(argument)`, or `receiver.pop()` without one, where the Array has the
	 * memory and nothing else can see the difference. `callee` is the method that was read, if
	 * the program could have put another in its place, and `checked` says that the read right
	 * before found an Array with the realm's prototype, which is in CELL when it is `open`.
	 */
	const emitArrayMutation = (
		index: number,
		receiver: number,
		callee: number | undefined,
		argument: number | undefined,
		miss: number,
		checked?: { open: boolean },
	) => {
		const push = argument !== undefined;
		if (checked !== undefined) {
			if (!checked.open) asm.payload(CELL, readBoxed(receiver, ARG2));
		} else if (callee !== undefined && arrayReads.has(callee)) {
			asm.branch64Constant("ne", readBoxed(callee, T1), Value.empty, TAG, miss);
			asm.payload(CELL, readBoxed(receiver, ARG2));
		} else {
			if (callee !== undefined) {
				const method = readBoxed(callee, T1);
				loadIntrinsic(TAG, push ? "arrayPush" : "arrayPop");
				asm.branch64("ne", method, TAG, miss);
			}
			arrayReceiver(receiver, readBoxed(receiver, ARG2), miss);
		}
		if (push) {
			if (checked === undefined) requireFillable(miss);
			else requireExtensible(miss);
			asm.loadPair32(T2, ROW, CELL, ARRAY_LENGTH_OFFSET);
			asm.load64(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
			// The capacity: an Array that keeps its elements in its table has no room.
			asm.branch32("hs", T2, ROW, miss);
			asm.branch32("ne", T2, LOADED, miss);
			requireWritableLength(LOADED, miss);
			const value = readBoxed(argument, T0);
			if (mayBeHeap(argument)) requireCarded(value, T2, miss, LOADED);
			asm.load64(WORD, CELL, ARRAY_ELEMENTS_OFFSET);
			asm.storeIndexed64(value, WORD, T2);
			// The count is the lower half, and below the capacity.
			asm.add64Immediate(LOADED, LOADED, 1);
			// The collector looks at an element once the count has it.
			asm.store64(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
			asm.store32(LOADED, CELL, ARRAY_LENGTH_OFFSET);
			if (locationOf(index) !== NO_LOCATION) asm.boxInt32(LOADED, LOADED);
		} else {
			asm.load16(ROW, CELL, OBJECT_FLAGS_OFFSET);
			asm.branchTest32(ROW, OBJECT_PROTOTYPE_FLAG, true, miss);
			// The length with the capacity above it, then the count of elements with the flags.
			asm.loadPair64(T2, WORD, CELL, ARRAY_LENGTH_OFFSET);
			asm.branch32("ne", T2, WORD, miss);
			const required = ARRAY_LENGTH_WRITABLE_FLAG | ARRAY_CONFIGURABLE_FLAG;
			asm.shiftRight64(WORD, WORD, 8 * (ARRAY_FLAGS_OFFSET - ARRAY_DENSE_COUNT_OFFSET));
			asm.constant32(TAG, required | ARRAY_DEOPTED_FLAG | ARRAY_SHIFTED_FLAG);
			asm.and32(WORD, WORD, TAG);
			asm.branch32Immediate("ne", WORD, required, miss);
			asm.sub32UnlessBorrow(T2, T2, 1, miss);
			asm.load64(WORD, CELL, ARRAY_ELEMENTS_OFFSET);
			asm.loadIndexed64(LOADED, WORD, T2);
			asm.constant64(ROW, Value.hole);
			asm.branch64("eq", LOADED, ROW, miss);
			// Removing a present own tail doesn't consult the prototype, and only marking
			// asks for the reference that goes.
			requireNoMarking(miss);
			asm.storeIndexed64(ROW, WORD, T2);
			asm.store32(T2, CELL, ARRAY_DENSE_COUNT_OFFSET);
			asm.store32(T2, CELL, ARRAY_LENGTH_OFFSET);
		}
		resultBoxed(index, LOADED);
	};

	/** The helper's result, in RET, of an operation that a version with guesses may read a Number from. */
	const guessedResult = (index: number) => {
		checkException();
		speculatedResult(index);
	};
	/** `guessedResult` once nothing is pending. */
	const speculatedResult = (index: number) => {
		if (!current.guesses || !speculatesResult(ir, index)) {
			resultBoxed(index, RET);
			return;
		}
		if (locationOf(index) === NO_LOCATION) return;
		const other = asm.label();
		if (isInteger(index)) {
			const [min, max] = expectedRange(ir, index)!;
			if (max !== INT32_MAX) {
				// The bounds that follow from the expected kind may not hold for this result.
				exitTo(generic, index, RET);
				return;
			}
			asm.branchInt32(RET, false, other);
			if (min === 0) asm.branchNegative32(RET, other);
			commitGeneral(index, RET);
		} else {
			asm.branchUnlessNumber(RET, other);
			resultBoxed(index, RET);
		}
		laterAt(other, () => {
			exitTo(generic, index, RET);
		});
	};
	/** `from` holds the element extended to 32 bits as its integer `kind` says. */
	const integerResult = (index: number, kind: number, from: General = LOADED) => {
		if (current.rep[index] === INT32) {
			commitGeneral(index, from);
			return;
		}
		if (locationOf(index) === NO_LOCATION) return;
		if (current.rep[index] === WIDE) {
			const to = defGeneral(index);
			asm.move32(to, from);
			commitGeneral(index, to);
			return;
		}
		if (current.rep[index] === DOUBLE) {
			const to = defDouble(index);
			if (kind === TypedArrayKind.uint32) asm.uint32ToDouble(to, from);
			else asm.int32ToDouble(to, from);
			commitDouble(index, to);
			return;
		}
		const own = defGeneral(index);
		const to = own === T0 ? from : own;
		if (kind !== TypedArrayKind.uint32) {
			// The cached slot is loaded as part of a pair of full words.
			if (ir.op[index] === Op.FieldSlot) asm.boxInt32(to, from);
			else asm.tagInt32(to, from);
			commitGeneral(index, to);
			return;
		}
		const large = asm.label();
		const done = asm.label();
		asm.branchBit(from, 31, true, large);
		asm.tagInt32(to, from);
		commitGeneral(index, to);
		asm.bind(done);
		laterAt(large, () => {
			// This half of uint32 cannot be represented by an int32 tag.
			asm.uint32ToDouble(D0, from);
			asm.doubleToBits(to, D0);
			commitGeneral(index, to);
			asm.jump(done);
		});
	};
	/** Reads the element of `kind` at `at` from `base`. */
	const loadElementOf = (index: number, kind: number, at: ElementIndex, base = WORD) => {
		if (kind === TypedArrayKind.float32 || kind === TypedArrayKind.float64) {
			const to = defDouble(index);
			asm.loadFloat(kind === TypedArrayKind.float64 ? 8 : 4, to, base, at);
			resultDouble(index, to);
			return;
		}
		if (locationOf(index) === NO_LOCATION) return;
		// Nothing after the load can miss, so it may overwrite an operand.
		const own = defGeneral(index);
		const to = own === T0 && current.loop === undefined ? LOADED : own;
		asm.loadInteger(INTEGER_KINDS[kind]!, to, base, at);
		// Unsigned 32-bit loads already clear the upper word.
		if (
			current.loop !== undefined &&
			current.rep[index] === WIDE &&
			kind === TypedArrayKind.uint32
		)
			commitGeneral(index, to);
		else integerResult(index, kind, to);
	};
	/** Writes `value` as an element of `kind` at `at` from `base`. */
	const storeElementOf = (
		kind: number,
		value: number,
		at: ElementIndex,
		miss: number,
		base = WORD,
	) => {
		// A loop with homes of its own may have a value in LOADED.
		const word = current.loop === undefined ? LOADED : T0;
		if (kind === TypedArrayKind.float32 || kind === TypedArrayKind.float64) {
			const from = readNumber(value, D3, miss, word);
			asm.storeFloat(kind === TypedArrayKind.float64 ? 8 : 4, from, base, at);
		} else if (kind === TypedArrayKind.clamped) {
			asm.clampToUint8(word, readNumber(value, D3, miss, word));
			asm.storeInteger(1, word, base, at);
		} else {
			const from = toInt32(value, word, miss);
			asm.storeInteger(elementBytes(kind) as 1 | 2 | 4, from, base, at);
		}
	};
	/** Reads a unit at a `ViewBase` of a string, which says itself how wide its units are. */
	const loadViewedUnit = (index: number, at: ElementIndex, base: General) => {
		if (locationOf(index) === NO_LOCATION) return;
		const own = defGeneral(index);
		const to = own === T0 && current.loop === undefined ? LOADED : own;
		const narrow = asm.label();
		const loaded = asm.label();
		asm.branchBit(base, WIDE_UNITS_BIT, false, asm.near(narrow));
		const units = current.loop === undefined ? LOADED : T0;
		asm.and64Constant(units, base, (1n << BigInt(WIDE_UNITS_BIT)) - 1n);
		asm.loadInteger("u16", to, units, at);
		asm.jump(asm.near(loaded));
		asm.bind(narrow);
		asm.loadInteger("u8", to, base, at);
		asm.bind(loaded);
		integerResult(index, TypedArrayKind.uint16, to);
	};
	/** The register whose low word holds a `ViewLength`, which is an int32 in any form. */
	const lengthWord = (length: number, temp: General): General => {
		if (current.rep[length] === DOUBLE) {
			asm.toInt32(temp, readDouble(length, D3, temp));
			return temp;
		}
		return current.rep[length] === INT32
			? readInt(length, temp)
			: readBoxed(length, temp);
	};
	/**
	 * A `ViewRead`, `ViewWrite` or `PresentRead`. Code that guesses came past the `IsView` of
	 * the array and ran nothing since that could take the elements or move them, so an index
	 * below the length has an element at the base. Any other access goes through the pack,
	 * which may run code, so the version without guesses goes on after it.
	 */
	const emitViewAccess = (index: number, kind: number, start: number, count: number) => {
		const writes = ir.op[index] === Op.ViewWrite;
		const [view, key] = [ir.operands[start]!, ir.operands[start + 1]!];
		const value = writes ? ir.operands[start + 2]! : -1;
		const hints = start + (writes ? 3 : 2);
		const base = ir.operands[hints]!;
		// How many elements are known to be present comes last, for a base that allows for holes.
		const last = start + count - 1;
		const present = (ir.c[base]! & ViewTest.holes) !== 0 ? ir.operands[last]! : -1;
		const length = last - (present < 0 ? 0 : 1) > hints ? ir.operands[hints + 1]! : -1;
		// What comes behind the length: the key again, or an index that stands in for it.
		const bounded = present < 0 && last > hints + 1;
		const standIn = bounded && ir.operands[last] !== key ? ir.operands[last]! : -1;
		if (outlivesLook(ir, index)) {
			const found = { kind, base, length };
			if (writes) emitElementWrite(index, true, view, key, value, found);
			else emitElementRead(index, view, key, found);
			return;
		}
		if (!current.guesses) {
			if (writes) emitElementWrite(index, true, view, key, value);
			else if (ir.op[index] === Op.PresentRead)
				emitPresentElement(index, view, key, ir.a[index]!);
			else if (kind === STRING_VIEW)
				emitCodeUnit(index, view, key, () => {
					// A field may give something else than the string that the guard found.
					readInto(ARG2, view);
					readInto(ARG3, key);
					callHelper(HELPERS.stringCharCodeAtCall, (to) =>
						asm.constant64(to, Value.empty),
					);
					checkException();
					resultBoxed(index, RET);
				});
			else emitElementRead(index, view, key);
			return;
		}
		if (keptElement(ir, index) >= 0) {
			if (locationOf(index) !== NO_LOCATION)
				move(
					{ value: base, at: locationOf(base), rep: current.rep[base]! },
					{ value: index, at: locationOf(index), rep: current.rep[index]! },
				);
			return;
		}
		const asks = ir.c[base] === ViewTest.asks;
		const pooled = current.loop !== undefined;
		const elsewhere = looksElsewhere(ir, index);
		if (elsewhere && !pooled) {
			const found = { kind, base, length };
			if (writes) emitElementWrite(index, true, view, key, value, found);
			else emitElementRead(index, view, key, found);
			return;
		}
		const miss = asm.label();
		const done = asm.label();
		const guessedRead = pooled && !writes ? regionalReadGuess(index, kind) : undefined;
		const fixed = kind === ARRAY_VIEW && writes ? -1 : fixedElement(key);
		const register =
			fixed < 0 ? elementIndex(key, miss, length < 0, pooled ? T2 : ARG2) : undefined;
		const at: ElementIndex = register?.reg ?? { fixed };
		const boxKey = () => {
			if (pooled) readInto(ARG2, key);
			else if (register !== undefined) boxedKey(register);
			else asm.constant64(ARG2, boxNumber(fixed));
		};
		/** Goes `to` unless there are more elements than `count` says there have to be. */
		const requireCounted = (count: number, to: Label) => {
			const counted = lengthWord(count, pooled ? T0 : LOADED);
			if (standIn >= 0) asm.branch32Immediate("ls", counted, constantNumber(standIn), to);
			else if (typeof at === "number") asm.branch32("hs", at, counted, to);
			else asm.branch32Immediate("ls", counted, fixed, to);
		};
		const missAccess = (restore: () => void) => {
			if (kind === STRING_VIEW) {
				if (register?.boxed) {
					callStringMethod(CHAR_CODE_AT, start, 2);
					checkException();
				} else asm.constant64(RET, Value.nan);
				if (mayReadPastEnd(ir, index)) {
					resultBoxed(index, RET);
					asm.jump(done);
				} else exitTo(generic, index, RET);
				return;
			}
			boxKey();
			const firstArg: FirstArgument = (to) => readInto(to, view);
			if (writes) {
				readInto(ARG3, value);
				callHelper(HELPERS.setElement, firstArg);
			} else if (ir.op[index] === Op.PresentRead) {
				asm.constant32(ARG3, ir.a[index]!);
				callHelper(HELPERS.presentElement, firstArg);
			} else {
				stateAddress(ARG3, sites.state.get(index)!);
				callHelper(HELPERS.getElement, firstArg);
			}
			checkException();
			if (pooled && elsewhere && !leavesAfter(view)) {
				if (!writes) resultBoxed(index, RET);
				restore();
				asm.jump(guessedRead?.boxed ?? done);
			} else exitTo(generic, index, RET);
		};
		laterAt(miss, () => withMissHomes(2 * index, 2 * index + 1, missAccess));
		if (kind === ARRAY_VIEW) {
			const sparse = present >= 0 && !holeFeedsNullish(index) ? asm.label() : -1;
			if (sparse >= 0) requireCounted(present, sparse);
			else if (length >= 0) requireCounted(length, miss);
			if (!writes) {
				const from = readBoxed(base, ELEMENTS);
				// Nothing after the load can miss, so it may overwrite an operand.
				const guess = locationOf(index) === IN_SLOT ? guessOf(index) : undefined;
				const to = guess === undefined ? defGeneral(index) : LOADED;
				asm.loadIndexed64(to, from, at);
				asm.bind(done);
				if (guess === undefined) commitGeneral(index, to);
				else loadedForGuess = guess;
				if (sparse >= 0)
					laterAt(sparse, () => {
						if (length >= 0) requireCounted(length, miss);
						asm.loadIndexed64(to, readBoxed(base, ELEMENTS), at);
						asm.branch64Constant("ne", to, Value.hole, TAG, done);
						// The guard found the prototypes that answer for a missing element.
						asm.constant64(to, Value.undefined);
						asm.jump(done);
					});
				return;
			}
			const barrier = asm.label();
			const stored = readBoxed(value, ARG3);
			const kindsOf = (value: number) => current.types[value]!;
			const isTested = (guess: number) => locationOf(guess) !== NO_LOCATION;
			if (
				!current.guesses ||
				!goesOverNumber(analysis, index, kindsOf, mayBeHeap, isTested)
			)
				requireNoMarking(barrier);
			if (mayBeHeap(value)) {
				asm.payload(CELL, readBoxed(view, T0));
				requireCarded(stored, register!.reg, barrier);
			}
			asm.storeIndexed64(stored, readBoxed(base, ELEMENTS), at);
			asm.bind(done);
			laterAt(barrier, () => {
				// The store that the collector has to hear of is one over an element that is
				// there and can be written, which runs no code and leaves the elements in place.
				boxKey();
				readInto(ARG3, value);
				callHelper(HELPERS.setElement, (to) => readInto(to, view));
				checkException();
				asm.jump(done);
			});
			return;
		}
		// A read past the end gives `undefined`. A store there only converts its value, which
		// does nothing for a Number. For a base that asks it may be another object, though.
		if (length >= 0) {
			const ignored = writes && current.rep[value] !== BOXED && !asks;
			requireCounted(length, ignored && !bounded ? done : miss);
		}
		const from = readBoxed(base, pooled ? T1 : ELEMENTS);
		if (writes) storeElementOf(kind, value, at, miss, from);
		else if (kind === STRING_VIEW) loadViewedUnit(index, at, from);
		else loadElementOf(guessedRead?.guess ?? index, kind, at, from);
		asm.bind(done);
		if (guessedRead !== undefined) guessed = guessedRead;
	};
	/**
	 * RET = what the method of strings at `builtin` in `BUILTINS` gives, for a string and its
	 * arguments from `start` on.
	 */
	const callStringMethod = (builtin: number, start: number, count: number) => {
		storeArguments(start + 1, count - 1);
		readInto(ARG2, ir.operands[start]!);
		asm.frameAddress(ARG3, vectorBase);
		asm.constant32(ARG4, count - 1);
		callHelper(HELPERS.builtin, (to) => asm.constant32(to, builtin));
	};
	/** A fixed-width Buffer read may use the bytes of a private unsigned-byte view. */
	const emitBufferIntegerRead = (
		index: number,
		callee: number,
		start: number,
		{ kind, order, descriptor }: BufferIntegerRead,
		miss: number,
	) => {
		// Argument evaluation can replace the method. Check the function the read captured.
		requireCell(CELL, readBoxed(callee, T1), heapType.nativeFunction, miss, callee);
		asm.load8(TAG, CELL, NATIVE_HAS_DIRECT_OFFSET);
		asm.branch32Immediate("eq", TAG, 0, miss);
		asm.symbolAddress(WORD, BUFFER_READ_CALLBACK);
		asm.branch64At("ne", WORD, CELL, NATIVE_CALLBACK_OFFSET, TAG, miss);
		asm.load64(WORD, CELL, NATIVE_SLOTS_OFFSET);
		asm.load32(TAG, WORD, BufferNumberAccess.slot * 8);
		asm.branch32Immediate("ne", TAG, descriptor, miss);
		const receiver = ir.operands[start]!;
		requireCell(CELL, readBoxed(receiver, T1), heapType.typedArray, miss, receiver);
		asm.load8(TAG, CELL, TYPED_ARRAY_INLINE_KIND_OFFSET);
		asm.branch32Immediate("ne", TAG, TypedArrayKind.uint8, miss);
		const { reg } = elementIndex(ir.operands[start + 1]!, miss, true);
		asm.add32Immediate(TAG, reg, elementBytes(kind));
		asm.load32(LOADED, CELL, TYPED_ARRAY_LENGTH_OFFSET);
		asm.branch32("hi", TAG, LOADED, miss);
		viewBase(miss);
		asm.add64Index(WORD, ELEMENTS, reg);
		const at = { fixed: 0 };
		if (order === "big") loadBigEndianInteger(index, kind, at);
		else loadElementOf(index, kind, at);
	};
	/**
	 * A `DataView` accessor on an attached, writable buffer of one size that no other thread
	 * sees. The offset and the value are Numbers already, so nothing runs between the
	 * checks and the access.
	 */
	const emitDataViewAccess = (
		index: number,
		callee: number,
		start: number,
		access: DataViewAccess,
		miss: number,
	) => {
		const { callback, kind } = access;
		// The callee was resolved before argument evaluation, so its identity decides.
		const receiver = ir.operands[start]!;
		if (viewReads.has(callee)) {
			asm.branch64Constant("ne", readBoxed(callee, T1), Value.empty, TAG, miss);
			asm.payload(CELL, readBoxed(receiver, T1));
		} else {
			requireCell(CELL, readBoxed(callee, T1), heapType.nativeFunction, miss, callee);
			asm.symbolAddress(WORD, callback);
			asm.load64(TAG, CELL, NATIVE_CALLBACK_OFFSET);
			asm.branch64("ne", TAG, WORD, miss);
			requireCell(CELL, readBoxed(receiver, T1), heapType.dataView, miss, receiver);
		}
		asm.load64(ROW, CELL, DATA_VIEW_BUFFER_OFFSET);
		asm.load32(TAG, ROW, ARRAY_BUFFER_STATE_OFFSET);
		asm.branch32Immediate("ne", TAG, 0, miss);
		const { reg } = elementIndex(ir.operands[start + 1]!, miss, true);
		asm.load32(LOADED, CELL, DATA_VIEW_LENGTH_OFFSET);
		asm.sub32UnlessBorrow(LOADED, LOADED, elementBytes(kind), miss);
		asm.branch32("hi", reg, LOADED, miss);
		asm.load64(WORD, ROW, ARRAY_BUFFER_DATA_OFFSET);
		asm.load32(LOADED, CELL, DATA_VIEW_BYTE_OFFSET);
		asm.add64Index(WORD, WORD, LOADED);
		asm.add64Index(WORD, WORD, reg);
		accessBytes(index, start, access, miss);
	};
	/**
	 * An `AccessorCall` in code that guesses, which came past the `IsView` of the view and ran
	 * nothing since that could take its bytes or move them.
	 */
	const emitAccessorCall = (index: number) => {
		const start = ir.b[index]!;
		const count = passedTo(ir, index);
		const [base, length] = ir.operands.subarray(start + count);
		const access = dataViewAccess(ir, index, current.types);
		const miss = asm.label();
		laterAt(miss, () => {
			callKnownMethod(viewReads.get(ir.a[index]!)!, start, count);
			checkException();
			exitTo(generic, index, RET);
		});
		if (access === undefined) {
			asm.jump(miss);
			return;
		}
		const { reg } = elementIndex(ir.operands[start + 1]!, miss);
		const bytes = elementBytes(access.kind);
		asm.sub32UnlessBorrow(LOADED, lengthWord(length!, LOADED), bytes, miss);
		asm.branch32("hi", reg, LOADED, miss);
		asm.add64Index(WORD, readBoxed(base!, WORD), reg);
		accessBytes(index, start, access, miss);
	};
	/** Calls the built-in function with the code `code`, which leaves its result in RET. */
	const callKnownMethod = (code: string, start: number, count: number) => {
		storeArguments(start + 1, count - 1);
		readInto(ARG2, ir.operands[start]!);
		asm.frameAddress(ARG3, vectorBase);
		asm.constant32(ARG4, count - 1);
		callHelper(HELPERS.native, (to) => asm.symbolAddress(to, code));
	};
	const loadBigEndianInteger = (index: number, kind: number, at: ElementIndex) => {
		const integerKind = INTEGER_KINDS[kind]!;
		asm.loadInteger(integerKind, LOADED, WORD, at);
		asm.swapBytes(
			integerKind === "i16" || integerKind === "u16" ? integerKind : "i32",
			LOADED,
			LOADED,
		);
		integerResult(index, kind);
	};
	/** Reads or writes the bytes at WORD as the accessor that a call at `start` names does. */
	const accessBytes = (
		index: number,
		start: number,
		{ kind, writes, order }: DataViewAccess,
		miss: number,
	) => {
		const bytes = elementBytes(kind);
		const first = ROW;
		asm.zero(first);
		const float = kind === TypedArrayKind.float32 || kind === TypedArrayKind.float64;
		const swapped = bytes === 2 ? (INTEGER_KINDS[kind] as "i16" | "u16") : "i32";
		const little = () => {
			if (writes) storeElementOf(kind, ir.operands[start + 2]!, first, miss);
			else loadElementOf(index, kind, first);
		};
		const big = () => {
			if (writes) {
				const value = ir.operands[start + 2]!;
				if (!float) {
					asm.swapBytes(swapped, LOADED, toInt32(value, LOADED, miss));
					asm.storeInteger(bytes as 2 | 4, LOADED, WORD, first);
				} else if (bytes === 4) {
					asm.doubleToSingleBits(LOADED, readNumber(value, D3, miss, LOADED));
					asm.swapBytes("i32", LOADED, LOADED);
					asm.storeInteger(4, LOADED, WORD, first);
				} else {
					asm.doubleToBits(LOADED, readNumber(value, D3, miss, LOADED));
					asm.swapBytes("i64", LOADED, LOADED);
					asm.storeIndexed64(LOADED, WORD, first);
				}
				return;
			}
			if (!float) {
				loadBigEndianInteger(index, kind, first);
				return;
			}
			const to = defDouble(index);
			if (bytes === 4) {
				asm.loadInteger("i32", LOADED, WORD, first);
				asm.swapBytes("i32", LOADED, LOADED);
				asm.singleBitsToDouble(to, LOADED);
			} else {
				asm.loadIndexed64(LOADED, WORD, first);
				asm.swapBytes("i64", LOADED, LOADED);
				asm.bitsToDouble(to, LOADED);
			}
			resultDouble(index, to);
		};
		if (bytes === 1 || order === "little") little();
		else if (order === "big") big();
		else {
			const isBig = asm.label();
			const done = asm.label();
			asm.branch64Constant("ne", readBoxed(order, T1), Value.true, TAG, isBig);
			little();
			asm.bind(done);
			laterAt(isBig, () => {
				big();
				asm.jump(done);
			});
		}
		if (writes && locationOf(index) !== NO_LOCATION) {
			asm.constant64(LOADED, Value.undefined);
			resultBoxed(index, LOADED);
		}
	};

	/**
	 * The guess right after the read at `index` when nothing else needs what that read. What a
	 * built-in's result lacks is read after the code of that guess, so it can't come in there.
	 */
	const guessOf = (index: number): number | undefined => {
		const { userStart } = body.analysis.uses;
		return ir.op[index] !== Op.Runtime &&
			ir.op[index + 1] === Op.GuessNumber &&
			ir.a[index + 1] === index &&
			userStart[index + 1]! - userStart[index]! === 1 &&
			locationOf(index + 1) !== NO_LOCATION
			? index + 1
			: undefined;
	};
	/**
	 * Reads the element at `key` from WORD, whose kind is in ROW, into the place of `guess`
	 * and goes to `landing`. A less common kind falls through.
	 */
	const loadGuessedByKind = (guess: number, key: General, landing: number) => {
		const form = current.rep[guess];
		if (form !== INT32 && form !== DOUBLE) return;
		const when = (kind: number, read: () => void) => {
			const next = asm.label();
			asm.branch32Immediate("ne", ROW, kind, asm.near(next));
			read();
			asm.bind(next);
		};
		const integers = () => {
			for (const kind of [TypedArrayKind.uint8, TypedArrayKind.int32])
				when(kind, () => {
					const word = form === INT32 ? defGeneral(guess) : LOADED;
					asm.loadInteger(INTEGER_KINDS[kind]!, word, ELEMENTS, key);
					if (form === INT32) commitGeneral(guess, word);
					else {
						const to = defDouble(guess);
						asm.int32ToDouble(to, word);
						commitDouble(guess, to);
					}
					asm.jump(landing);
				});
		};
		const floats = () => {
			for (const [kind, bytes] of [
				[TypedArrayKind.float64, 8],
				[TypedArrayKind.float32, 4],
			] as const)
				when(kind, () => {
					if (form === DOUBLE) {
						const to = defDouble(guess);
						asm.loadFloat(bytes, to, ELEMENTS, key);
						commitDouble(guess, to);
						asm.jump(landing);
						return;
					}
					if (bitGuesses?.[guess] === 1) {
						asm.loadFloat(bytes, D3, ELEMENTS, key);
						asm.toInt32(T2, D3);
						commitGeneral(guess, T2);
						asm.jump(landing);
						return;
					}
					const fraction = asm.label();
					asm.loadFloat(bytes, D0, ELEMENTS, key);
					asm.truncateToInt32(T2, D0);
					asm.int32ToDouble(D3, T2);
					asm.branchDouble({ relation: "eq", negated: true }, D3, D0, fraction);
					asm.branchZero32(T2, true, fraction);
					commitGeneral(guess, T2);
					asm.jump(landing);
					asm.bind(fraction);
					asm.box(RET, D0);
					exitFromInt32(guess, RET);
				});
		};
		if (form === INT32) {
			integers();
			floats();
		} else {
			floats();
			integers();
		}
	};
	/** Reads an element of a typed array of any kind, and with `guess` that as well if it can. */
	const loadTypedElement = (
		access: number,
		object: General,
		key: General,
		miss: number,
		done: number,
		guess?: { readonly guess: number; readonly label: number },
	) => {
		typedElement(access, object, key, miss, true);
		// Nothing after the load can miss, so it may overwrite an operand.
		const to = defGeneral(access);
		const integers = [
			{ kind: TypedArrayKind.uint8, label: asm.label() },
			{ kind: TypedArrayKind.int32, label: asm.label() },
		];
		const float64 = asm.label();
		// A result that has to be boxed takes too much code for a place of its own.
		const unboxed = current.rep[access] === DOUBLE;
		const isGuessed = guess !== undefined && current.rep[guess.guess] !== BOXED;
		if (isGuessed) loadGuessedByKind(guess.guess, key, guess.label);
		else
			for (const { kind, label } of integers)
				asm.branch32Immediate("eq", ROW, kind, asm.near(label));
		if (unboxed)
			asm.branch32Immediate("eq", ROW, TypedArrayKind.float64, asm.near(float64));
		asm.move32(LOADED, key);
		callBody("viewElement");
		asm.branch64Constant("eq", LOADED, Value.empty, TAG, miss);
		commitGeneral(access, LOADED);
		asm.jump(done);
		if (!isGuessed)
			for (const { kind, label } of integers) {
				asm.bind(label);
				asm.loadInteger(INTEGER_KINDS[kind]!, to, ELEMENTS, key);
				asm.tagInt32(to);
				commitGeneral(access, to);
				asm.jump(done);
			}
		if (!unboxed) return;
		asm.bind(float64);
		asm.loadFloat(8, D0, ELEMENTS, key);
		resultDouble(access, D0);
		asm.jump(done);
	};

	/** Writes an element of the typed array that `typedElement` found, of any kind. */
	const storeTypedElement = (value: number, key: General, miss: number, done: number) => {
		const clamped = asm.label();
		const float64 = asm.label();
		const float32 = asm.label();
		const float16 = target.float16 ? asm.label() : undefined;
		const integer = asm.label();
		asm.branch32Immediate("ls", ROW, TypedArrayKind.uint32, asm.near(integer));
		asm.branch32Immediate("eq", ROW, TypedArrayKind.float64, asm.near(float64));
		asm.branch32Immediate("eq", ROW, TypedArrayKind.float32, asm.near(float32));
		if (float16 !== undefined) {
			asm.branch32Immediate("eq", ROW, TypedArrayKind.float16, asm.near(float16));
		}
		asm.jump(miss);
		asm.bind(integer);
		asm.branch32Immediate("eq", ROW, TypedArrayKind.clamped, asm.near(clamped));
		const converted = toInt32(value, LOADED, miss);
		const byte = asm.label();
		const half = asm.label();
		asm.branch32Immediate("lo", ROW, TypedArrayKind.clamped, asm.near(byte));
		asm.branch32Immediate("lo", ROW, TypedArrayKind.int32, asm.near(half));
		asm.storeInteger(4, converted, ELEMENTS, key);
		asm.jump(done);
		asm.bind(half);
		asm.storeInteger(2, converted, ELEMENTS, key);
		asm.jump(done);
		asm.bind(byte);
		asm.storeInteger(1, converted, ELEMENTS, key);
		asm.jump(done);
		asm.bind(clamped);
		asm.clampToUint8(LOADED, readNumber(value, D3, miss, LOADED));
		asm.storeInteger(1, LOADED, ELEMENTS, key);
		asm.jump(done);
		asm.bind(float64);
		asm.storeFloat(8, readNumber(value, D3, miss, LOADED), ELEMENTS, key);
		asm.jump(done);
		asm.bind(float32);
		asm.storeFloat(4, readNumber(value, D3, miss, LOADED), ELEMENTS, key);
		asm.jump(done);
		if (float16 !== undefined) {
			asm.bind(float16);
			asm.storeFloat(2, readNumber(value, D3, miss, LOADED), ELEMENTS, key);
			asm.jump(done);
		}
	};

	/** Whether `value` is an arguments object that no use needs, however many arguments come in. */
	const isNeverBuilt = (value: number) => {
		const vector = argumentsIn.of.get(value);
		return vector?.object !== undefined && !vector.built && vector.minimum === 0;
	};
	/** The `callee` of the function's arguments object, or undefined when it has none. */
	const argumentsCallee = ({ sloppy }: ArgumentsObject, to: General) => {
		if (sloppy) asm.loadFrame(to, invocationSlot + 8);
		else asm.constant64(to, Value.undefined);
	};
	/**
	 * `arguments[key]` from the incoming vector as long as the object isn't built. A computed
	 * key that finds no argument there builds it, as the key can name any property and the
	 * prototype may have the index.
	 */
	const emitArgumentRead = (
		index: number,
		value: number,
		key: number,
		object: ArgumentsObject,
		built: boolean,
	) => {
		if (isNeverBuilt(value)) {
			asm.loadFrame(CELL, argsSlot);
			asm.load64(LOADED, CELL, constantNumber(key) * 8);
			commitGeneral(index, LOADED);
			return;
		}
		const miss = asm.label();
		const done = asm.label();
		const from = readBoxed(value, T1);
		asm.branch64Constant("ne", from, Value.undefined, TAG, miss);
		if (fixedCount(ir, key, 0) !== undefined) {
			asm.loadFrame(CELL, argsSlot);
			asm.load64(LOADED, CELL, constantNumber(key) * 8);
		} else {
			const { reg } = elementIndex(key, miss);
			asm.loadFrame(CELL, argcSlot);
			asm.branch32("ls", CELL, reg, miss);
			asm.loadFrame(CELL, argsSlot);
			asm.loadIndexed64(LOADED, CELL, reg);
		}
		commitGeneral(index, LOADED);
		asm.bind(done);
		laterAt(miss, () => {
			readInto(ARG2, key);
			if (built) {
				asm.frameAddress(ARG3, argsSlot);
				argumentsCallee(object, ARG4);
				stateAddress(ARG5, sites.state.get(index)!);
				callHelper(HELPERS.argumentsElement, (to) => asm.frameAddress(to, slot(value)));
			} else {
				stateAddress(ARG3, sites.state.get(index)!);
				callHelper(HELPERS.getElement, (to) => readInto(to, value));
			}
			resultBoxed(index, RET);
			checkException();
			asm.jump(done);
		});
	};
	/** Keeps the object that a call may have built in its `operand`, also one that threw. */
	const afterArgumentsCall = (index: number, value: number, operand: number) => {
		asm.loadFrame(TAG, vectorWord(operand));
		asm.storeFrame(TAG, slot(value));
		resultBoxed(index, RET);
		checkException();
	};
	/** `f.apply(x, arguments)` and `f.call(arguments)`, which find the object or array unbuilt or not. */
	const emitArgumentsCall = (index: number, value: number) => {
		const method = ir.a[index]!;
		const start = ir.b[index]!;
		const known = ir.op[index] === Op.Runtime;
		const count = known ? 2 : ir.c[index]! - 1;
		const applies = known || ir.names[ir.b[method]!] === "apply";
		const { object } = argumentsIn.of.get(value)!;
		storeArguments(start + 1, count);
		if (object !== undefined) {
			argumentsCallee(object, T0);
			asm.storeFrame(T0, vectorWord(count));
		}
		// For an arguments object or rest array, both apply variants have the same list
		// semantics. The SSA hit has already checked the originally loaded method.
		const firstArg: FirstArgument = known
			? (to) => loadIntrinsic(to, "functionApply")
			: (to) => readInto(to, method);
		readInto(ARG2, ir.operands[start]!);
		asm.frameAddress(ARG3, vectorBase);
		asm.frameAddress(ARG4, argsSlot);
		if (object === undefined) {
			asm.constant32(ARG5, ir.a[value]!);
			callHelper(HELPERS.applyRest, firstArg);
		} else if (applies) callHelper(HELPERS.applyArguments, firstArg);
		else {
			asm.constant32(ARG5, count);
			callHelper(HELPERS.callWithArguments, firstArg);
		}
		afterArgumentsCall(index, value, applies ? 1 : 0);
	};
	/** `f(...rest)`, `new C(...rest)` and `super(...rest)`, which find the array unbuilt or not. */
	const emitRestCall = (index: number, value: number) => {
		storeArguments(ir.b[index]!, ir.c[index]!);
		callWithRest(index, value);
	};
	const callWithRest = (index: number, value: number) => {
		asm.frameAddress(ARG2, vectorBase);
		asm.constant32(ARG3, ir.c[index]!);
		asm.frameAddress(ARG4, argsSlot);
		asm.constant32(ARG5, ir.a[value]!);
		callHelper(HELPERS.spreadRest, (to) => asm.constant32(to, ir.a[index]!));
		afterArgumentsCall(index, value, spreadOperand(ir, index));
	};

	/** What a loop reads for a callback: an Array's element inline, anything else through the pack. */
	const emitPresentElement = (index: number, a: number, b: number, c: number) => {
		const object = readBoxed(a, T1);
		const miss = asm.label();
		const done = asm.label();
		const key = elementIndex(b, miss);
		asm.payload(CELL, object);
		denseElement(key.reg, miss);
		commitGeneral(index, LOADED);
		asm.bind(done);
		laterAt(miss, () => {
			boxedKey(key);
			asm.constant32(ARG3, c);
			callHelper(HELPERS.presentElement, (to) => readInto(to, a));
			resultBoxed(index, RET);
			checkException();
			asm.jump(done);
		});
	};
	/** What a `ViewBase` with `ViewTest.asks` and its `ViewLength` say of an array. */
	interface FoundView {
		readonly kind: number;
		readonly base: number;
		readonly length: number;
	}
	/** Whether a `ViewBase` asks for several accesses what the array is. */
	const sharesViews = ir.op.some(
		(op, index) => op === Op.ViewBase && ir.c[index] === ViewTest.asks,
	);
	/**
	 * Whether an access to an element of `object` leaves once the runtime made it. That may
	 * have run code, and other accesses still count on what a `ViewBase` found before it.
	 */
	const leavesAfter = (object: number): boolean =>
		sharesViews && current.guesses && expectedView(ir, object) >= 0;
	/**
	 * `object[key] = value`: Array and typed-array elements inline, anything else through the
	 * pack. With `found` a typed array of the likely kind has its elements there.
	 */
	const emitElementWrite = (
		index: number,
		strict: boolean,
		a: number,
		b: number,
		c: number,
		found?: FoundView,
	) => {
		if (fixedSymbolKey(ir, b) && !leavesAfter(a)) {
			readInto(ARG2, b);
			readInto(ARG3, c);
			stateAddress(ARG4, sites.state.get(index)!);
			asm.constant32(ARG5, strict ? 1 : 0);
			callHelper(HELPERS.setFixedSymbol, (to) => readInto(to, a));
			checkException();
			return;
		}
		// With `found` it is read where its elements turn out to be elsewhere.
		const object = found === undefined ? readBoxed(a, T1) : T1;
		const miss = asm.label();
		const done = asm.label();
		const store = (
			key: ReturnType<typeof elementIndex> | { fixed: number },
			rejoin = true,
		) => {
			boxedKey(key);
			readInto(ARG3, c);
			callHelper(strict ? HELPERS.setElement : HELPERS.setElementSloppy, (to) =>
				readInto(to, a),
			);
			checkException();
			if (leavesAfter(a)) exitTo(generic, index, RET);
			else if (rejoin) asm.jump(done);
		};
		const expected =
			current.guesses && !expectsByPlace(ir, a)
				? expectedView(ir, a)
				: returnedView(ir, a);
		if (expected >= 0) {
			const fixed = fixedElement(b);
			const key = fixed >= 0 ? { fixed } : elementIndex(b, miss, inBounds(index));
			const at = "fixed" in key ? key : key.reg;
			expectedTypedElement(index, object, at, expected, miss);
			storeElementOf(expected, c, at, miss, ELEMENTS);
			asm.bind(done);
			laterAt(miss, () => store(key));
			return;
		}
		if (a === layoutReceiver && found === undefined) {
			store({ reg: readBoxed(b, ARG2), boxed: true }, false);
			return;
		}
		const key = elementIndex(b, miss, inBounds(index));
		const typed = found !== undefined || mayBeTypedArray(a, b) ? asm.label() : miss;
		const outside = asm.label();
		const writable = asm.label();
		const storeInArray = () => {
			requireElement(key.reg, miss, outside, true);
			asm.bind(writable);
			const value = readBoxed(c, ARG3);
			requireNoMarking(miss);
			if (mayBeHeap(c)) requireCarded(value, key.reg, miss);
			asm.storeIndexed64(value, ELEMENTS, key.reg);
		};
		const guessedKind = typed !== miss && current.guesses ? likelyKind(index) : -1;
		const likely = found?.kind ?? guessedKind;
		const array = asm.label();
		const unknown = asm.label();
		const look = (from: General) => {
			asm.branchClass(from, ARRAY_CLASS, true, array);
			typedElement(index, from, key.reg, miss);
		};
		if (likely < 0) {
			arrayReceiver(a, object, typed);
			storeInArray();
		} else if (found === undefined) {
			look(object);
			asm.branch32Immediate("ne", ROW, likely, typed);
			storeElementOf(likely, c, key.reg, miss, ELEMENTS);
		} else {
			asm.branch32("hs", key.reg, lengthWord(found.length, LOADED), unknown);
			storeElementOf(likely, c, key.reg, miss, readBoxed(found.base, ELEMENTS));
		}
		asm.bind(done);
		later(() => {
			let from = object;
			if (found !== undefined) {
				asm.bind(unknown);
				from = readBoxed(a, T1);
				look(from);
			}
			if (typed !== miss) {
				asm.bind(typed);
				if (likely < 0) typedElement(index, object, key.reg, miss, true);
				storeTypedElement(c, key.reg, miss, done);
			}
			if (likely >= 0) {
				asm.bind(array);
				asm.payload(CELL, from);
				storeInArray();
				asm.jump(done);
			}
		});
		laterAt(outside, () => {
			asm.branch32("ne", LOADED, key.reg, miss);
			addHole(key.reg, miss);
			asm.jump(writable);
		});
		laterAt(miss, () => store(key));
	};
	/** RET = `object[key]` from the runtime, for the access at `index`. Nothing is pending then. */
	const getElement = (
		index: number,
		receiver: number,
		key: ReturnType<typeof elementIndex> | { fixed: number },
	) => {
		const state = sites.state.get(index)!;
		const firstArg: FirstArgument = (to) => readInto(to, receiver);
		boxedKey(key);
		if (isShared(shared.element)) {
			asm.constant32(ARG4, state);
			callShared(shared.element, firstArg);
			return;
		}
		stateAddress(ARG3, state);
		callHelper(HELPERS.getElement, firstArg);
		checkException();
	};
	/**
	 * A read of an element whose place tells that it most likely comes from a typed array of
	 * `kind`, into the place of the guess at `guess`. Whatever else is there gives that a boxed
	 * value to look at. With `found` such an array has its elements there.
	 */
	const emitLikelyRead = (
		index: number,
		a: number,
		object: General,
		key: ReturnType<typeof elementIndex>,
		kind: number,
		guess: number,
		miss: number,
		found?: FoundView,
	) => {
		const array = asm.label();
		const other = asm.label();
		const boxed = asm.label();
		const unknown = asm.label();
		const look = (from: General) => {
			asm.branchClass(from, ARRAY_CLASS, true, array);
			typedElement(index, from, key.reg, miss);
		};
		if (found === undefined) {
			look(object);
			asm.branch32Immediate("ne", ROW, kind, other);
			loadElementOf(guess, kind, key.reg, ELEMENTS);
		} else {
			asm.branch32("hs", key.reg, lengthWord(found.length, LOADED), unknown);
			loadElementOf(guess, kind, key.reg, readBoxed(found.base, ELEMENTS));
		}
		const landing = asm.label();
		guessed = { guess, label: landing, boxed };
		later(() => {
			let from = object;
			if (found !== undefined) {
				asm.bind(unknown);
				from = readBoxed(a, T1);
				look(from);
			}
			asm.bind(other);
			const rare = asm.label();
			// A guess that is a double by now met a fraction before.
			const { float64, int32, uint8 } = TypedArrayKind;
			const others = current.rep[guess] === DOUBLE ? [float64, int32] : [uint8, int32];
			const common = others.find((other) => other !== kind)!;
			asm.branch32Immediate("ne", ROW, common, rare);
			loadElementOf(guess, common, key.reg, ELEMENTS);
			asm.jump(landing);
			asm.bind(rare);
			asm.move32(LOADED, key.reg);
			callBody("viewElement");
			asm.branch64Constant("eq", LOADED, Value.empty, TAG, miss);
			if (current.rep[guess] === INT32) {
				const double = asm.label();
				asm.branchInt32(LOADED, false, double);
				commitGeneral(guess, LOADED);
				asm.jump(landing);
				asm.bind(double);
				if (bitGuesses?.[guess] === 1) {
					asm.moveDouble(D3, D0);
					asm.toInt32(T2, D3);
					commitGeneral(guess, T2);
					asm.jump(landing);
				}
			}
			if (bitGuesses?.[guess] !== 1) {
				commitGeneral(index, LOADED);
				asm.jump(boxed);
			}
			asm.bind(array);
			asm.payload(CELL, from);
			const to = defGeneral(index);
			readElement(key.reg, miss, to);
			commitGeneral(index, to);
			asm.jump(boxed);
		});
		laterAt(miss, () => {
			getElement(index, a, key);
			if (leavesAfter(a)) {
				exitTo(generic, index, RET);
				return;
			}
			resultBoxed(index, RET);
			asm.jump(boxed);
		});
	};
	/** `emitLikelyRead` for a value that nothing takes for a Number, also without guesses. */
	const emitLikelyBoxed = (
		index: number,
		a: number,
		object: General,
		key: ReturnType<typeof elementIndex>,
		kind: number,
		miss: number,
		found?: FoundView,
	) => {
		const array = asm.label();
		const other = asm.label();
		const done = asm.label();
		const unknown = asm.label();
		const look = (from: General) => {
			asm.branchClass(from, ARRAY_CLASS, true, array);
			typedElement(index, from, key.reg, miss);
		};
		let from = object;
		if (found === undefined) {
			look(object);
			asm.branch32Immediate("ne", ROW, kind, other);
			loadElementOf(index, kind, key.reg, ELEMENTS);
		} else {
			asm.branch32("hs", key.reg, lengthWord(found.length, LOADED), unknown);
			loadElementOf(index, kind, key.reg, readBoxed(found.base, ELEMENTS));
		}
		asm.bind(done);
		later(() => {
			if (found !== undefined) {
				asm.bind(unknown);
				from = readBoxed(a, T1);
				look(from);
			}
			asm.bind(other);
			asm.move32(LOADED, key.reg);
			callBody("viewElement");
			asm.branch64Constant("eq", LOADED, Value.empty, TAG, miss);
			commitGeneral(index, LOADED);
			asm.jump(done);
		});
		laterAt(array, () => {
			asm.payload(CELL, from);
			const to = defGeneral(index);
			readElement(key.reg, miss, to);
			commitGeneral(index, to);
			asm.jump(done);
		});
		laterAt(miss, () => {
			getElement(index, a, key);
			if (leavesAfter(a)) {
				exitTo(generic, index, RET);
				return;
			}
			resultBoxed(index, RET);
			asm.jump(done);
		});
	};
	/** Whether a family counts on elements of what its places tell to be typed arrays. */
	let guessesElements = false;
	/** The tests of the guards before its fast loops. */
	const viewTests: Array<number> = [];
	if (ir.views !== undefined)
		for (let index = 0; index < ir.length; index++) {
			const op = ir.op[index]!;
			if (op === Op.IsView) viewTests.push(index);
			else if (op === Op.GuessNumber) {
				const read = ir.a[index]!;
				if (ir.op[read] === Op.GetElement || ir.op[read] === Op.ViewRead)
					guessesElements ||= likelyView(ir, read) >= 0;
			}
		}
	/**
	 * The kind of typed array to look for first at an access to an element, or -1. In a loop as
	 * it was, behind the guard that asked for that kind, it was something else.
	 */
	const likelyKind = (index: number): number => {
		// What a store finds decides nothing after it, so that one can always count on the place.
		const kind =
			guessesElements || ir.op[index] !== Op.GetElement ? likelyView(ir, index) : -1;
		const loops = analysis.loops?.innermost;
		if (kind < 0 || loops === undefined) return kind;
		const { blockOf } = analysis;
		const object = accessedObject(ir, index);
		const isBehind = (test: number) =>
			test < index &&
			ir.a[test] === object &&
			ir.b[test] === kind &&
			loops[blockOf[test]!] !== loops[blockOf[index]!];
		return viewTests.some(isBehind) ? -1 : kind;
	};
	/** Whether the guess at `guess` can have an element of `kind` as it is loaded. */
	const takesElement = (guess: number, kind: number) => {
		if (current.rep[guess] !== INT32) return true;
		return kind === TypedArrayKind.uint32
			? bitGuesses?.[guess] === 1
			: kind !== TypedArrayKind.float32 && kind !== TypedArrayKind.float64;
	};
	/** A typed hit can define the unboxed guess directly. The miss checks its boxed result. */
	const regionalReadGuess = (index: number, kind: number) => {
		if (current.rep[index] !== BOXED) return undefined;
		const guess = guessOf(index);
		if (guess === undefined || !takesElement(guess, kind)) return undefined;
		if (current.rep[guess] === WIDE && kind !== TypedArrayKind.uint32) return undefined;
		return { guess, label: asm.label(), boxed: asm.label() };
	};

	const emitRegionalElement = (
		index: number,
		object: number,
		key: number,
		kind: number,
	) => {
		const miss = asm.label();
		const done = asm.label();
		const guessedRead = regionalReadGuess(index, kind);
		const fixed = fixedElement(key);
		const at = fixed >= 0 ? { fixed } : elementIndex(key, miss, true, T2).reg;
		requireCell(T0, readBoxed(object, T1), heapType.typedArray, miss, object);
		asm.load8(TAG, T0, TYPED_ARRAY_INLINE_KIND_OFFSET);
		asm.branch32Immediate("ne", TAG, kind, miss);
		asm.load32(TAG, T0, TYPED_ARRAY_LENGTH_OFFSET);
		if (typeof at === "number") asm.branch32("hs", at, TAG, miss);
		else asm.branch32Immediate("ls", TAG, at.fixed, miss);
		asm.load64(T1, T0, TYPED_ARRAY_BUFFER_OFFSET);
		asm.load32(T0, T0, TYPED_ARRAY_BYTE_OFFSET);
		asm.load64(T1, T1, ARRAY_BUFFER_DATA_OFFSET);
		asm.branchZero64(T1, true, miss);
		asm.add64Index(T1, T1, T0);
		loadElementOf(guessedRead?.guess ?? index, kind, at, T1);
		asm.bind(done);
		if (guessedRead !== undefined) guessed = guessedRead;
		laterAt(miss, () => {
			withMissHomes(2 * index, 2 * index + 1, (restore) => {
				readInto(ARG2, key);
				getElement(index, object, { reg: ARG2, boxed: true });
				if (leavesAfter(object)) {
					exitTo(generic, index, RET);
					return;
				}
				if (expectedElement(ir, index) >= 0) speculatedResult(index);
				else resultBoxed(index, RET);
				restore();
				asm.jump(guessedRead?.boxed ?? done);
			});
		});
	};
	const canTestStringElement = (index: number) => {
		if (ir.op[index] !== Op.GetElement || current.loop !== undefined) return false;
		const receiver = ir.a[index]!;
		const { userStart } = analysis.uses;
		return (
			(current.types[receiver]! & ~NULLISH) === Type.string &&
			!leavesAfter(receiver) &&
			userStart[index + 1]! - userStart[index]! === 1 &&
			ir.op[index + 1] === Op.Branch &&
			ir.a[index + 1] === index &&
			ir.b[index + 1] !== ir.c[index + 1]
		);
	};
	/** A String's own indexed unit is always truthy, regardless of how its text is stored. */
	const testStringElement = (index: number, a: number, b: number) => {
		const other = asm.label();
		openString(ARG3, a, readBoxed(a, T1), other);
		const key = elementIndex(b, other).reg;
		asm.load32(LOADED, ARG3, STRING_LENGTH_OFFSET);
		asm.branch32("lo", key, LOADED, edgeLabel(ir.b[index + 1]!));
		asm.bind(other);
	};
	/** `object[key]`: Array and typed-array elements inline, anything else through the pack. */
	const emitElementRead = (index: number, a: number, b: number, found?: FoundView) => {
		if (current.loop !== undefined && ir.op[index] === Op.GetElement) {
			shared.element.sites++;
			emitRegionalElement(index, a, b, regionalElement(ir, index));
			return;
		}
		const vector = argumentsIn.of.get(a);
		if (vector?.object !== undefined) {
			emitArgumentRead(index, a, b, vector.object, vector.built);
			return;
		}
		if (likelySymbolKey(ir, a, b) && !leavesAfter(a)) {
			const state = sites.state.get(index)!;
			const read = () => {
				readInto(ARG2, b);
				stateAddress(ARG3, state);
				callHelper(HELPERS.getElement, (to) => readInto(to, a));
				helperResult();
			};
			const miss = asm.label();
			const done = asm.label();
			const unlike = asm.label();
			const key = readBoxed(b, T2);
			const { row, at } = siteRow(state + SITE_KEY_OFFSET, 8);
			asm.branch64At("ne", key, row, at, WORD, miss);
			openObject(readBoxed(a, T1), miss, a);
			expectedField(state, unlike);
			asm.loadIndexed64(LOADED, CELL, ROW, true);
			resultBoxed(index, LOADED);
			asm.bind(done);
			laterAt(unlike, () => readOtherShape(index, state, miss, done));
			laterAt(miss, () => {
				read();
				asm.jump(done);
			});
			return;
		}
		// With `found` it is read where its elements turn out to be elsewhere.
		const object = found === undefined ? readBoxed(a, T1) : T1;
		const miss = asm.label();
		const done = asm.label();
		const guessedKind = current.guesses
			? expectedElement(ir, index)
			: returnedView(ir, a);
		const expected = found === undefined ? guessedKind : -1;
		shared.element.sites++;
		if (expected >= 0) {
			const fixed = fixedElement(b);
			const key = fixed >= 0 ? { fixed } : elementIndex(b, miss, inBounds(index));
			const at = "fixed" in key ? key : key.reg;
			expectedTypedElement(index, object, at, expected, miss);
			loadElementOf(index, expected, at, ELEMENTS);
			asm.bind(done);
			laterAt(miss, () => {
				getElement(index, a, key);
				if (leavesAfter(a)) {
					exitTo(generic, index, RET);
					return;
				}
				speculatedResult(index);
				asm.jump(done);
			});
			return;
		}
		if (a === layoutReceiver && found === undefined) {
			getElement(index, a, { reg: readBoxed(b, ARG2), boxed: true });
			if (leavesAfter(a)) exitTo(generic, index, RET);
			else resultBoxed(index, RET);
			return;
		}
		if (vector !== undefined) {
			const materialized = asm.label();
			asm.branch64Constant("ne", object, Value.undefined, TAG, materialized);
			asm.loadFrame(CELL, argsSlot);
			asm.load64(LOADED, CELL, (ir.a[a]! + constantNumber(b)) * 8);
			commitGeneral(index, LOADED);
			asm.jump(done);
			asm.bind(materialized);
		}
		const key = elementIndex(b, miss, inBounds(index));
		const typed = mayBeTypedArray(a, b) ? asm.label() : miss;
		const guess = current.guesses && typed !== miss ? guessOf(index) : undefined;
		const likely =
			guess === undefined
				? -1
				: outlivesLook(ir, index)
					? found!.kind
					: likelyKind(index);
		if (guess !== undefined && likely >= 0 && takesElement(guess, likely)) {
			emitLikelyRead(index, a, object, key, likely, guess, miss, found);
			return;
		}
		if (guess === undefined && found !== undefined) {
			emitLikelyBoxed(index, a, object, key, found.kind, miss, found);
			return;
		}
		if (guess === undefined && typed !== miss && current.guesses) {
			const kind = likelyView(ir, index);
			if (kind >= 0) {
				emitLikelyBoxed(index, a, object, key, kind, miss);
				return;
			}
		}
		if (found !== undefined) readInto(T1, a);
		arrayReceiver(a, object, typed);
		const landing = guess === undefined ? undefined : { guess, label: asm.label() };
		guessed = landing;
		// Nothing after the load can miss, so it may overwrite an operand.
		const to = defGeneral(index);
		readElement(key.reg, miss, to);
		commitGeneral(index, to);
		asm.bind(done);
		if (typed !== miss)
			laterAt(typed, () => loadTypedElement(index, object, key.reg, miss, done, landing));
		laterAt(miss, () => {
			getElement(index, a, key);
			if (leavesAfter(a)) {
				exitTo(generic, index, RET);
				return;
			}
			resultBoxed(index, RET);
			asm.jump(done);
		});
	};

	/**
	 * Loads the unit of the string `a` at `b` into `to`, or goes to `miss` when `a` is no
	 * string, and to `outside` when it has no unit there. Clobbers the argument registers and RET.
	 *
	 * Texts mostly have their units of one byte in the cell, or else in a buffer of their own, so
	 * the first takes no jump, the other a short way, and only what is rare leaves the function.
	 */
	const loadCodeUnit = (
		a: number,
		b: number,
		miss: Label,
		to: General,
		outside = miss,
	) => {
		const object = readBoxed(a, T1);
		const elsewhere = asm.label();
		const found = asm.label();
		const loaded = asm.label();
		// A boxed int32's low word is the int32, so the bounds check and the
		// indexed load take either form.
		const unboxed = current.rep[b] === INT32;
		const testsBoth =
			!alreadyInt32Word(b) && boxedKindsHere(a) !== Type.string && object !== ARG3;
		const other = testsBoth ? failing(a, object, miss) : miss;
		if (!testsBoth) openString(ARG3, a, object, miss);
		const key = unboxed ? readInt(b, ARG2) : readBoxed(b, ARG2);
		if (testsBoth) asm.takeStringAt(ARG3, object, key, other);
		else if (!unboxed) requireInt32Word(b, key, miss);
		asm.loadPair32(CELL, ROW, ARG3, STRING_LENGTH_OFFSET);
		asm.lowBits32(LOADED, ROW, STRING_KIND_BITS);
		asm.branch32UnlessBelowAnd(key, CELL, LOADED, STRING_INLINE_LATIN1, elsewhere);
		asm.addOffset64(T1, ARG3, STRING_UNITS_OFFSET);
		asm.bind(found);
		asm.loadInteger("u8", to, T1, key);
		asm.bind(loaded);
		laterAt(elsewhere, () => {
			const indirect = asm.label();
			const narrow = asm.label();
			const wide = asm.label();
			const rare = asm.label();
			const rope = asm.label();
			asm.branch32("hs", key, CELL, outside);
			asm.branchBit(ROW, STRING_LATIN1_BIT, false, wide);
			asm.branchTest32(ROW, STRING_INDIRECT_STORAGE, true, indirect);
			asm.load64(T1, ARG3, STRING_UNITS_OFFSET);
			asm.jump(found);
			asm.bind(indirect);
			asm.branchTest32(ROW, STRING_ROPE_STORAGE, true, rope);
			asm.load32(LOADED, ARG3, STRING_SLICE_START_OFFSET);
			asm.load64(ARG3, ARG3, STRING_PARENT_OFFSET);
			asm.load32(ROW, ARG3, STRING_FLAGS_OFFSET);
			asm.branchBit(ROW, STRING_LATIN1_BIT, true, asm.near(narrow));
			asm.add32(ARG2, key, LOADED);
			asm.jump(asm.near(rare));
			asm.bind(narrow);
			asm.lowBits32(ROW, ROW, 3);
			asm.embeddedOrPointer(
				T1,
				ARG3,
				STRING_UNITS_OFFSET,
				ROW,
				STRING_INLINE_STORAGE,
				CELL,
			);
			asm.add64(T1, T1, LOADED);
			asm.jump(found);
			asm.bind(wide);
			asm.move32(ARG2, key);
			asm.bind(rare);
			callBody("textUnit");
			asm.branchNegative32(LOADED, rope);
			asm.move32(to, LOADED);
			asm.jump(loaded);
			asm.bind(rope);
			readInto(ARG2, b);
			callHelper(HELPERS.codeUnit, (first) => readInto(first, a));
			asm.move32(to, RET);
			asm.jump(loaded);
		});
	};

	/** LOADED = the string of one code unit, or goes to `miss` where none is held for it. */
	const loadUnitString = (unit: General, miss: Label) => {
		// Past them is a unit of -1 too, as an unsigned word.
		asm.branch32Immediate("hs", unit, CODE_UNIT_STRINGS, miss);
		asm.constant32(LOADED, vm.codeUnitStrings / 8);
		asm.add32(LOADED, LOADED, unit);
		asm.loadIndexed64(LOADED, VM, LOADED);
		asm.branchZero64(LOADED, true, miss);
		asm.boxPointer(LOADED, LOADED, Value.heapLow);
	};

	/**
	 * What `charAt` or `codePointAt`, as `builtin` tells, gives for one unit of a string, or goes
	 * to `miss`: also for no such unit, and for one that can start a pair.
	 */
	const emitUnitMethod = (
		index: number,
		builtin: number,
		text: number,
		key: number,
		miss: Label,
	) => {
		loadCodeUnit(text, key, miss, RET);
		if (builtin === CHAR_AT) {
			loadUnitString(RET, miss);
			resultBoxed(index, LOADED);
			return;
		}
		asm.extractBits32(TAG, RET, 10, 6);
		asm.branch32Immediate("eq", TAG, HIGH_SURROGATE >> 10, miss);
		asm.tagInt32(RET);
		resultBoxed(index, RET);
	};

	/**
	 * The unit of `text` at `key`, where `other` answers for what is no string or no such key.
	 * With `leaves` that answer and the NaN of a string that ends before `key` go to the version
	 * that takes any, so that the result is an int32 here.
	 */
	const emitCodeUnit = (
		index: number,
		text: number,
		key: number,
		other: () => void,
		leaves = false,
	) => {
		const slow = asm.label();
		const outside = asm.label();
		const done = asm.label();
		const own = current.rep[index] === DOUBLE ? T0 : defGeneral(index);
		const to = own === T0 ? RET : own;
		loadCodeUnit(text, key, slow, to, outside);
		if (current.rep[index] === INT32) commitGeneral(index, to);
		else {
			asm.tagInt32(to);
			resultBoxed(index, to);
		}
		asm.bind(done);
		laterAt(slow, () => {
			other();
			if (!leaves) asm.jump(done);
		});
		laterAt(outside, () => {
			asm.constant64(RET, Value.nan);
			if (leaves) exitTo(generic, index, RET);
			else {
				resultBoxed(index, RET);
				asm.jump(done);
			}
		});
	};

	/**
	 * Points T1 at the cells of a module, or at `cell` when it is out of reach from there.
	 * The address is kept for the next access in the block.
	 */
	const moduleCells = (index: number, cell: number) => {
		const module = ir.a[index]!;
		if (cellsOf === module) asm.loadFrame(T1, cellsSlot);
		else {
			asm.addressFromVm(T1, inputs.calleeRow(module), DefinitionField.cells);
			if (cellsAgain.has(index)) {
				asm.storeFrame(T1, cellsSlot);
				cellsOf = module;
			}
		}
		const offset = cellSlot(cell) * 8;
		if (offset <= target.reach.word) return { offset };
		asm.addOffset64(T1, T1, offset);
		return { offset: 0 };
	};
	const cellKey = (module: number, cell: number) => module * 2 ** 32 + cellSlot(cell);
	const hasValue = (module: number, cell: number) =>
		initialized.has(cellKey(module, cell));
	/** Code for a cell that `empty` is taken for, which always throws and never comes back. */
	const throwEmptyCell = (index: number, module: number, cell: number, empty: number) => {
		if (handler !== exceptionExit && ir.op[index + 1] !== Op.Check)
			throw new Error(`${ir.name}: v${index} may throw inside its block`);
		laterAt(empty, () => {
			siteAddress(ARG2, sites.offsets.get(index)!);
			asm.constant32(ARG3, cellSlot(cell));
			callHelper(HELPERS.moduleRead, (to) =>
				asm.symbolAddress(to, inputs.calleeRow(module)),
			);
			leaveWithException(handler);
		});
	};

	let ownData: ReadonlySet<number> | undefined;
	/** What is known of an operand in the version being emitted, and of an access in any. */
	const versionFacts: EffectFacts = {
		// A speculated int32 value is one, or its operation has left this version.
		isPrimitive: (value) => isInteger(value) || (kindsHere(value) & ~PRIMITIVE) === 0,
		mayBeString: (value) => (kindsHere(value) & Type.string) !== 0,
		// A store runs whatever it reaches, so only a read is worth asking about.
		isOwnData: (index) =>
			ir.op[index] === Op.GetNamed && (ownData ??= new Set(analysis.ownData)).has(index),
	};
	/**
	 * CELL = a new cell of `bytes`, at most `SMALL_CELL_LIMIT`, and WORD = the header it gets,
	 * without its type. The cell holds what an earlier one left, so all of it has to be
	 * written before anything can collect. `heapAddress` stays a base for `heapWord`. Goes to `miss`
	 * without a cell when the class has none at hand, when the runtime has to see the
	 * allocation, and for one that has to be `young` while cells are born old. Clobbers
	 * LOADED, T1, T2 and TAG.
	 */
	const takeCell = (bytes: number, miss: Label, young = false) => {
		const cellUnits = Math.ceil(bytes / 2 ** CELL_UNIT_SHIFT);
		const cellSize = cellUnits * 2 ** CELL_UNIT_SHIFT;
		const cursor = vm.cellCursors + (cellUnits - 1) * CELL_CURSOR_SIZE;
		if (heapBase !== 0) asm.addOffset64(heapAddress, VM, heapBase);
		asm.load64(LOADED, heapAddress, heapWord(cursor));
		asm.branchZero64(LOADED, true, miss);
		asm.load32(WORD, heapAddress, heapWord(vm.freshMark));
		asm.branchZero32(WORD, true, miss);
		if (young) asm.branchTest32(WORD, HEAP_OLD << (8 * HEAP_MARK_OFFSET), true, miss);
		asm.takeLowestBit64(T1, LOADED);
		asm.store64(LOADED, heapAddress, heapWord(cursor));
		asm.load64(CELL, heapAddress, heapWord(cursor + CELL_CURSOR_ADDRESS_OFFSET));
		if (target.name === "x64") {
			asm.multiply32Immediate(T1, T1, cellSize);
			asm.add64(CELL, CELL, T1);
			return;
		}
		// Most sizes are a power of two, or the sum of two, which shifted additions multiply by.
		const lowest = cellUnits & -cellUnits;
		const step = Math.log2(cellUnits / lowest - 1);
		const shift = CELL_UNIT_SHIFT + Math.log2(lowest);
		if (cellUnits === lowest) asm.add64Shifted(CELL, CELL, T1, shift);
		else if (Number.isInteger(step)) {
			asm.add64Shifted(T1, T1, T1, step);
			asm.add64Shifted(CELL, CELL, T1, shift);
		} else {
			asm.constant32(T2, cellSize);
			asm.multiply32(T1, T1, T2);
			asm.add64(CELL, CELL, T1);
		}
	};
	/** A round distance into the VM for targets with short memory displacements. */
	const heapBase = target.name === "x64" ? 0 : vm.cellCursors & ~0xfff;
	const heapAddress = heapBase === 0 ? VM : ROW;
	const heapWord = (offset: number) => offset - heapBase;
	/** `to` = the prototype of a new object. */
	const loadPrototype = (to: General, prototype: Intrinsic) => {
		if (realms) {
			asm.load64(to, heapAddress, heapWord(RealmVm.intrinsics));
			asm.load64(to, to, RealmIntrinsic[prototype]);
		} else asm.load64(to, heapAddress, heapWord(PlainIntrinsic[prototype]));
		asm.payload(to, to);
	};
	/** Stores operands from `start` on in the cell in CELL, from `offset` on. Clobbers T0, T1 and TAG. */
	const storeInCell = (
		start: number,
		count: number,
		offset: number,
		operands: ArrayLike<number> = ir.operands,
	) => {
		let entry = 0;
		for (; entry + 1 < count; entry += 2)
			asm.storePair64(
				readBoxed(operands[start + entry]!, T0),
				readBoxed(operands[start + entry + 1]!, T1),
				CELL,
				offset + entry * 8,
			);
		if (entry < count)
			asm.store64(readBoxed(operands[start + entry]!, T0), CELL, offset + entry * 8);
	};
	/** Stores a value per slot into the new object in CELL, where -1 is a name without one yet. */
	const storeFields = (values: ArrayLike<number>, from = 0) => {
		const at = (slot: number, temp: General) =>
			values[slot] === -1 ? TAG : readBoxed(values[slot]!, temp);
		for (let slot = 0; slot < values.length; slot += 2) {
			const offset = OBJECT_COMPACT_FIELDS_OFFSET + (from + slot) * 8;
			const paired = slot + 1 < values.length;
			const first = at(slot, T0);
			const second = paired ? at(slot + 1, T1) : undefined;
			// Boxing a double writes TAG, so the marker comes after the other value of a pair.
			if (first === TAG || second === TAG) asm.zero(TAG);
			if (second === undefined) asm.store64(first, CELL, offset);
			else asm.storePair64(first, second, CELL, offset);
		}
	};
	/** The current operation's value is the object in CELL, whose header WORD goes in last. */
	const finishCell = (valueClass: number) => {
		asm.storeRelease64(WORD, CELL, 0);
		asm.boxPointer(RET, CELL, BigInt.asUintN(64, BigInt(valueClass) << 48n));
		resultBoxed(site, RET);
	};
	const emitClosure = (index: number, definition: number, captures: number) => {
		const state = sites.state.get(index);
		const call = () => {
			readInto(ARG2, captures);
			if (state === undefined) asm.constant64(ARG3, 0n);
			else stateAddress(ARG3, state);
			callHelper(HELPERS.closure, (to) =>
				asm.symbolAddress(to, inputs.definition(definition)),
			);
			helperResult();
		};
		// A realm has closures of its own, which the state of a site can't tell apart.
		if (state === undefined || realms) {
			call();
			return;
		}
		const miss = asm.label();
		const done = asm.label();
		const record = HELD ?? T2;
		stateAddress(record, state);
		asm.load64(T0, record, 0);
		asm.branchZero64(T0, true, miss);
		takeCell(FUNCTION_SIZE, miss);
		asm.add64(WORD, WORD, T0);
		if (HELD === undefined) stateAddress(record, state);
		asm.loadPair64(T0, T1, record, 8);
		asm.storePair64(T0, T1, CELL, 8);
		asm.loadPair64(T0, LOADED, record, 24);
		asm.store64(T0, CELL, 24);
		asm.storePair64(readBoxed(captures, T1), LOADED, CELL, FUNCTION_ENVIRONMENT_OFFSET);
		finishCell(CALLABLE_CLASS);
		asm.bind(done);
		laterAt(miss, () => {
			call();
			asm.jump(done);
		});
	};
	const emitObject = (index: number, start: number, count: number) => {
		const placed = sites.placed.get(index);
		/** The value of each slot, where -1 is a name without one yet. */
		let values: ArrayLike<number> = ir.operands.subarray(start, start + count);
		if (placed !== undefined) {
			const bySlot = new Int32Array(placed.end).fill(-1);
			for (const [entry, slot] of placed.slots.entries()) bySlot[slot] = values[entry]!;
			values = bySlot;
		}
		const call = () => {
			for (let slot = 0; slot < values.length; slot++) {
				const value = values[slot]!;
				if (value === -1) asm.zero(T0);
				asm.storeFrame(value === -1 ? T0 : readBoxed(value, T0), vectorWord(slot));
			}
			stateAddress(ARG2, sites.state.get(index)!);
			asm.frameAddress(ARG3, vectorBase);
			asm.constant32(ARG4, values.length);
			callHelper(HELPERS.object, (to) => siteAddress(to, sites.offsets.get(index)!));
			helperResult();
		};
		const slots = count + (sites.rooms.get(index) ?? 0);
		const bytes = OBJECT_COMPACT_FIELDS_OFFSET + slots * 8;
		if (bytes > SMALL_CELL_LIMIT || once?.[index] === 1) {
			call();
			return;
		}
		const miss = asm.label();
		const done = asm.label();
		if (placed !== undefined) {
			const layout = ir.kept!.get(ir.a[index]!)!;
			for (const [entry, { name }] of ir.literals[ir.a[index]!]!.entries())
				requireType(layout, name, ir.operands[start + entry]!, miss);
		}
		// A literal with entries that its shape doesn't hold never gets a header.
		stateAddress(LOADED, sites.state.get(index)!);
		const shape = HELD ?? T1;
		if (HELD === undefined) asm.load64(T0, LOADED, 8);
		else asm.loadPair64(shape, T0, LOADED, 0);
		asm.branchZero64(T0, true, miss);
		takeCell(bytes, miss);
		asm.add64(WORD, WORD, T0);
		loadPrototype(LOADED, "objectPrototype");
		if (HELD === undefined) {
			stateAddress(shape, sites.state.get(index)!);
			asm.load64(shape, shape, 0);
		}
		asm.storePair64(shape, LOADED, CELL, OBJECT_SHAPE_OFFSET);
		storeFields(values);
		if (slots > values.length) asm.constant64(T0, Value.undefined);
		for (let slot = values.length; slot < slots; slot++)
			asm.store64(T0, CELL, OBJECT_COMPACT_FIELDS_OFFSET + slot * 8);
		finishCell(OBJECT_CLASS);
		asm.bind(done);
		laterAt(miss, () => {
			call();
			asm.jump(done);
		});
	};
	const emitArray = (index: number, start: number, count: number) => {
		const state = sites.state.get(index);
		const call = () => {
			if (state !== undefined) {
				callHelper(HELPERS.emptyArray, (to) => stateAddress(to, state));
				helperResult();
				return;
			}
			storeArguments(start, count);
			asm.constant32(ARG2, count);
			callHelper(HELPERS.array, (to) => asm.frameAddress(to, vectorBase));
			helperResult();
		};
		const room = Math.max(ARRAY_LEAST_INLINE_CAPACITY, count + (count & 1));
		const bytes = ARRAY_INLINE_ELEMENTS_OFFSET + room * 8;
		if (bytes > SMALL_CELL_LIMIT || once?.[index] === 1) {
			call();
			return;
		}
		let references = false;
		for (let entry = 0; entry < count; entry++)
			references ||= mayBeHeap(ir.operands[start + entry]!);
		const miss = asm.label();
		const done = asm.label();
		// Until the site knows that its arrays need no more room.
		if (state !== undefined) {
			stateAddress(LOADED, state);
			asm.load64(T0, LOADED, 0);
			asm.branchZero64(T0, true, miss);
		}
		// An old Array with a young element has to be remembered.
		takeCell(bytes, miss, references);
		const header =
			(BigInt(OBJECT_EXTENSIBLE_FLAG | OBJECT_EXTERNAL_STORAGE) << 32n) |
			BigInt(heapType.array);
		if (state === undefined) asm.constant64(T0, header);
		asm.add64(WORD, WORD, T0);
		asm.load64(T0, heapAddress, heapWord(vm.shapeRoot));
		loadPrototype(LOADED, "arrayPrototype");
		asm.storePair64(T0, LOADED, CELL, OBJECT_SHAPE_OFFSET);
		// Also without an element, so that code can add the first ones where it stores them.
		asm.add64Immediate(T0, CELL, ARRAY_INLINE_ELEMENTS_OFFSET);
		// The length, then the capacity.
		asm.constant64(T1, BigInt(count) | (BigInt(room) << 32n));
		asm.storePair64(T0, T1, CELL, ARRAY_ELEMENTS_OFFSET);
		const flags =
			ARRAY_LENGTH_WRITABLE_FLAG |
			ARRAY_WRITABLE_FLAG |
			ARRAY_CONFIGURABLE_FLAG |
			(room << ARRAY_INLINE_CAPACITY_SHIFT) |
			(references ? 0 : 1 << ARRAY_POINTER_FREE_BIT);
		asm.constant64(T0, BigInt(count) | (BigInt(flags >>> 0) << 32n));
		asm.store64(T0, CELL, ARRAY_DENSE_COUNT_OFFSET);
		storeInCell(start, count, ARRAY_INLINE_ELEMENTS_OFFSET);
		// A helper thread may read the spare ones.
		for (let entry = count; entry < room; entry++)
			asm.storeZero64(CELL, ARRAY_INLINE_ELEMENTS_OFFSET + entry * 8);
		finishCell(ARRAY_CLASS);
		asm.bind(done);
		laterAt(miss, () => {
			call();
			asm.jump(done);
		});
	};
	/** Consecutive first stores cover a fresh vector before it can escape. Their operands
	 * must already be available at the allocation. */
	const initialCaptureValues = (
		block: number,
		index: number,
		vector: ReadonlyArray<string>,
	) => {
		const end = index + vector.length;
		if (end >= ir.blockStart[block + 1]!) return;
		const values = new Array<number>(vector.length).fill(-1);
		for (let store = index + 1; store <= end; store++) {
			if (
				ir.op[store] !== Op.CaptureStore ||
				ir.c[store] !== index ||
				ir.b[store]! >= index
			)
				return;
			const slot = vector.indexOf(ir.bindings[ir.a[store]!]!);
			if (slot < 0 || values[slot] !== -1) return;
			values[slot] = ir.b[store]!;
		}
		return values;
	};
	const emitCaptures = (block: number, index: number, vector: ReadonlyArray<string>) => {
		const slots = vector.length;
		const bytes = CAPTURE_SLOTS_OFFSET + slots * 8;
		const inline = bytes <= SMALL_CELL_LIMIT && once?.[index] !== 1;
		const values = inline ? initialCaptureValues(block, index, vector) : undefined;
		const call = () => {
			callHelper(HELPERS.captures, (to) => asm.constant32(to, slots));
			helperResult();
			if (values !== undefined) {
				readInto(CELL, index);
				for (const [slot, value] of values.entries())
					asm.storeRelease64(readBoxed(value, T2), CELL, captureOffset(slot));
			}
		};
		if (!inline) {
			call();
			return;
		}
		const miss = asm.label();
		const done = asm.label();
		takeEnvironment(slots, miss);
		if (values === undefined) fillEnvironment(slots, Value.undefined);
		else {
			storeInCell(0, slots, CAPTURE_SLOTS_OFFSET, values);
			initializedCapturesEnd = index + slots;
		}
		asm.storeRelease64(WORD, CELL, 0);
		resultBoxed(index, CELL);
		asm.bind(done);
		laterAt(miss, () => {
			call();
			asm.jump(done);
		});
	};
	/** CELL = a cell for `slots` values that no function owns, WORD = the header that goes in last. */
	const takeEnvironment = (slots: number, miss: Label) => {
		takeCell(CAPTURE_SLOTS_OFFSET + slots * 8, miss);
		asm.storeZero64(CELL, CAPTURE_PARENT_OFFSET);
		asm.constant64(T0, (BigInt(slots) << 32n) | 0xffff_ffffn);
		asm.store64(T0, CELL, CAPTURE_COUNT_OFFSET);
		asm.add64Immediate(WORD, WORD, heapType.env);
	};
	const fillEnvironment = (slots: number, value: bigint) => {
		asm.constant64(T0, value);
		for (let entry = 0; entry < slots; entry += 2) {
			const offset = CAPTURE_SLOTS_OFFSET + entry * 8;
			if (entry + 1 < slots) asm.storePair64(T0, T0, CELL, offset);
			else asm.store64(T0, CELL, offset);
		}
	};
	/** The context of the variables that a turn of a loop or a class has for itself. */
	const emitContext = (index: number, a: number, b: number, c: number) => {
		const slots = literalInt32(ir.operands[b]!) ?? 0;
		const inline =
			slots > 0 &&
			CAPTURE_SLOTS_OFFSET + slots * 8 <= SMALL_CELL_LIMIT &&
			once?.[index] !== 1;
		if (!inline) {
			callRuntime(index, a, b, c);
			return;
		}
		const miss = asm.label();
		const done = asm.label();
		takeEnvironment(slots, miss);
		fillEnvironment(slots, Value.empty);
		finishCell(OBJECT_CLASS);
		asm.bind(done);
		laterAt(miss, () => {
			callRuntime(index, a, b, c);
			asm.jump(done);
		});
	};
	/** Takes what a helper returned as the value of the current operation. */
	const helperResult = () => {
		resultBoxed(site, RET);
		checkException();
	};
	/**
	 * CELL and RET = the object that the `newReceiver` at `index` answers, as the layout at
	 * `layout` has it. Goes to `miss` when that or the cells at hand don't serve it.
	 */
	const takeReceiver = (constructor: number, layout: number, miss: Label) => {
		readInto(LOADED, constructor);
		stateAddress(ROW, layout);
		callBody("newObject");
		asm.branchZero64(CELL, true, miss);
	};
	/**
	 * Lets the object of `value` keep the slots that operation `index` names, if it is a new one
	 * that has room for them. `start` is where the isolate has the shape word that it gets.
	 */
	const emitKeptSlots = (index: number, value: number, start: number) => {
		const count = namesKeptBy(ir, index).length;
		const call = asm.label();
		const done = asm.label();
		openObject(readBoxed(value, T1), done, value);
		stateAddress(LOADED, start);
		asm.load64(LOADED, LOADED, 0);
		asm.branchZero64(LOADED, true, call);
		if (heapBase !== 0) asm.addOffset64(heapAddress, VM, heapBase);
		asm.load64(TAG, heapAddress, heapWord(vm.shapeRoot));
		asm.branch64("ne", T0, TAG, done);
		asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
		asm.branch32Immediate("ne", TAG, heapType.object, done);
		asm.load8(TAG, CELL, OBJECT_SLOT_CAPACITY_OFFSET);
		asm.branch32Immediate("lo", TAG, count, call);
		storeFields(new Int32Array(count).fill(-1));
		asm.store64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
		asm.bind(done);
		laterAt(call, () => {
			siteAddress(ARG2, sites.offsets.get(index)!);
			stateAddress(ARG3, start);
			callHelper(HELPERS.keepSlots, (to) => readInto(to, value));
			asm.jump(done);
		});
	};
	/**
	 * Lets the object that `super()` returned keep more slots behind those that it has from the
	 * parent. The state has the shape word that the last one came with and the one that it got.
	 */
	const emitMoreKeptSlots = (index: number, value: number, state: number) => {
		const count = namesKeptBy(ir, index).length;
		const first = inheritedBy(ir, index);
		const call = asm.label();
		const done = asm.label();
		openObject(readBoxed(value, T1), done, value);
		stateAddress(ROW, state);
		asm.loadPair64(TAG, LOADED, ROW, 0);
		asm.branch64("ne", T0, TAG, call);
		asm.branchZero64(LOADED, true, done);
		asm.load64(TAG, CELL, HEAP_TYPE_OFFSET);
		asm.branchTest32(TAG, HEAP_OLD << (8 * HEAP_MARK_OFFSET), true, call);
		asm.load8(TAG, CELL, OBJECT_SLOT_CAPACITY_OFFSET);
		asm.branch32Immediate("lo", TAG, count, call);
		storeFields(new Int32Array(count - first).fill(-1), first);
		asm.store64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
		asm.bind(done);
		laterAt(call, () => {
			siteAddress(ARG2, sites.offsets.get(index)!);
			stateAddress(ARG3, state);
			callHelper(HELPERS.keepMoreSlots, (to) => readInto(to, value));
			asm.jump(done);
		});
	};
	/**
	 * Gives the object that operation `index` has keep slots its first fields along with those,
	 * and goes on behind the last of the stores. While the sites of these don't know what they
	 * lead to, the code from here on does all of it one by one.
	 */
	const emitFirstFields = (index: number, value: number, stores: FirstStores) => {
		const { defined, assigned, fields, last } = stores;
		const kept = keptTextOf(ir, index);
		const names = namesKeptBy(ir, index);
		const first = inheritedBy(ir, index);
		const site = sites.fields.get(index)!;
		const again = asm.label();
		const miss = asm.label();
		const proven = asm.label();
		const separate = asm.label();
		const made = asm.label();
		asm.bind(again);
		for (const [name, stored] of fields) requireType(kept, name, stored, separate);
		openObject(readBoxed(value, T1), separate, value);
		const { row, at } = siteRow(site + SITE_CACHE_OFFSET, CACHE_PROTOTYPES_OFFSET + 8);
		asm.and64Constant(LOADED, T0, ShapeWord.state);
		asm.branch64At("ne", LOADED, row, at + CACHE_SHAPE_OFFSET, WORD, miss);
		// What `addField` asks, of an ordinary object with room for all that it keeps.
		asm.load8(TAG, CELL, HEAP_MARK_OFFSET);
		asm.branchTest32(TAG, HEAP_OLD, true, miss);
		asm.load16(TAG, CELL, OBJECT_FLAGS_OFFSET);
		asm.branchTest32(TAG, OBJECT_EXTENSIBLE_FLAG, false, miss);
		if (first === 0) {
			asm.load8(TAG, CELL, HEAP_TYPE_OFFSET);
			asm.branch32Immediate("ne", TAG, heapType.object, miss);
		}
		asm.load8(TAG, CELL, OBJECT_SLOT_CAPACITY_OFFSET);
		asm.branch32Immediate("lo", TAG, names.length, miss);
		asm.load64(TAG, CELL, OBJECT_PROTOTYPE_OFFSET);
		asm.branch64At("eq", TAG, row, at + CACHE_OBJECT_OFFSET, WORD, proven);
		asm.branch64At("eq", TAG, row, at + CACHE_PROTOTYPES_OFFSET, WORD, proven);
		asm.branch64At("ne", TAG, row, at + CACHE_PROTOTYPES_OFFSET + 8, WORD, miss);
		asm.bind(proven);
		asm.load64(LOADED, row, at + CACHE_CHILD_OFFSET);
		storeFields(
			names.slice(first).map((name) => fields.get(name) ?? -1),
			first,
		);
		// The fields are there before the shape that makes the collector look at them.
		asm.store64(LOADED, CELL, OBJECT_SHAPE_OFFSET);
		asm.jump(made);
		asm.bind(separate);
		laterAt(miss, () => {
			stateAddress(ARG2, site);
			// It counts there how often it was asked.
			asm.load32(TAG, ARG2, SITE_OWN_FIELD_OFFSET);
			asm.branch32Immediate("eq", TAG, LAYOUT_ATTEMPTS, separate);
			stateAddress(ARG3, sites.state.get(index)!);
			stateAddress(ARG4, sites.state.get(assigned[0] ?? last)!);
			const behind = first > 0 ? FIELDS_BEHIND_PARENT : 0;
			asm.constant32(ARG5, defined.length * 2 ** 16 + behind + assigned.length);
			// Nothing after the operation may need the object from the register that it is in.
			const at = locationOf(value);
			callHelper(
				HELPERS.learnFields,
				(to) => readInto(to, value),
				undefined,
				lostInCalls(target.registers, at) ? KEEP_GENERAL : 0,
			);
			asm.branchZero32(RET, false, again);
			asm.jump(separate);
		});
		instance = { last, made };
	};
	/**
	 * Makes the receiver of a copied constructor with the fields that its first stores give it,
	 * and goes on behind the last of them. While their sites don't know those fields, the code
	 * from here on makes the receiver and stores them one by one.
	 */
	const emitInstance = (index: number, stores: FirstStores) => {
		const { defined, assigned, fields, last } = stores;
		const miss = asm.label();
		const taken = asm.label();
		const separate = asm.label();
		const made = asm.label();
		const constructor = ir.operands[ir.b[index]!]!;
		const layout = sites.state.get(index)!;
		if (keepsSlots(ir, index))
			for (const [name, value] of fields)
				requireType(keptTextOf(ir, index), name, value, separate);
		takeReceiver(constructor, layout, miss);
		asm.bind(taken);
		// A value may pass through the register that has the result.
		resultBoxed(index, RET);
		// Nothing can collect before all fields are there.
		const names = keepsSlots(ir, index) ? namesKeptBy(ir, index) : [];
		const values = names.map((name) => fields.get(name) ?? -1);
		for (const [name, value] of fields) if (!names.includes(name)) values.push(value);
		storeFields(values);
		asm.jump(made);
		asm.bind(separate);
		laterAt(miss, () => {
			// If the helper doesn't produce a receiver, the ordinary allocation still reads the
			// constructor, even when it has no other use in the IR.
			const kept = lostInCalls(target.registers, current.location[constructor]!)
				? KEEP_GENERAL
				: 0;
			const firstArg: FirstArgument = (to) => readInto(to, constructor);
			stateAddress(ARG2, layout);
			stateAddress(ARG3, sites.state.get(defined[0] ?? last)!);
			stateAddress(ARG4, sites.state.get(assigned[0] ?? last)!);
			const keeps = names.length > 0 ? INSTANCE_KEEPS_SLOTS : 0;
			asm.constant32(ARG5, defined.length * 2 ** 16 + keeps + assigned.length);
			callHelper(HELPERS.newInstance, firstArg, undefined, kept);
			asm.payload(CELL, RET);
			asm.branch64Constant("ne", RET, Value.empty, TAG, taken);
			asm.jump(separate);
		});
		instance = { last, made };
	};
	const emitReceiver = (index: number) => {
		const constructor = ir.operands[ir.b[index]!]!;
		const layout = sites.state.get(index)!;
		const count = keepsSlots(ir, index) ? namesKeptBy(ir, index).length : 0;
		const call = (remembers: boolean) => {
			const firstArg: FirstArgument = (to) => readInto(to, constructor);
			if (count > 0 && locationOf(index) !== NO_LOCATION) {
				stateAddress(ARG2, layout);
				siteAddress(ARG3, sites.offsets.get(index)!);
				asm.constant32(ARG4, Number(remembers));
				callHelper(HELPERS.newKeptReceiver, firstArg);
			} else {
				if (remembers) stateAddress(ARG2, layout);
				else asm.constant64(ARG2, 0n);
				callHelper(HELPERS.newReceiver, firstArg);
			}
			helperResult();
		};
		if (locationOf(index) === NO_LOCATION) {
			call(false);
			return;
		}
		const stores = instances.get(index);
		if (stores !== undefined) {
			// Where this version leaves before the last store, a layout with fields is no use.
			if (emittedBlocks?.[analysis.blockOf[stores.last]!] !== 0)
				emitInstance(index, stores);
			call(false);
			return;
		}
		if (once?.[index] === 1) {
			call(false);
			return;
		}
		const miss = asm.label();
		const done = asm.label();
		takeReceiver(constructor, layout, miss);
		storeFields(new Int32Array(count).fill(-1));
		resultBoxed(index, RET);
		asm.bind(done);
		laterAt(miss, () => {
			call(true);
			asm.jump(done);
		});
	};
	/** The class that the class of the running constructor extends, which the program can change. */
	const emitParent = (index: number) => {
		const miss = asm.label();
		const done = asm.label();
		const constructor = ir.operands[ir.b[index]!]!;
		asm.payload(CELL, readBoxed(constructor, T0));
		asm.load16(TAG, CELL, OBJECT_FLAGS_OFFSET);
		for (const flag of [OBJECT_STORAGE_RECORD, OBJECT_EXTERNAL_STORAGE])
			asm.branchTest32(TAG, flag, false, miss);
		asm.load64(T0, CELL, OBJECT_STORAGE_OFFSET);
		asm.load64(LOADED, T0, STORAGE_PROTOTYPE_OFFSET);
		asm.branchZero64(LOADED, true, miss);
		asm.load8(TAG, LOADED, HEAP_TYPE_OFFSET);
		asm.branch32Immediate("ne", TAG, heapType.function, miss);
		asm.boxPointer(LOADED, LOADED, CALLABLE_LOW);
		commitGeneral(index, LOADED);
		asm.bind(done);
		laterAt(miss, () => {
			callHelper(HELPERS.getPrototype, (to) => readInto(to, constructor));
			resultBoxed(index, RET);
			asm.jump(done);
		});
	};
	/**
	 * Enters the constructor of a `new` or a `super()` with the object that it starts with, or
	 * has the runtime do all of it. The operands stay in the frame, where the first word then
	 * keeps that object until the constructor returned. `rest` is the rest array that it passes
	 * on, as long as nothing built that.
	 */
	const emitConstruction = (
		index: number,
		[targetOperand, prefix]: readonly [target: number, prefix: number],
		rest?: number,
	) => {
		const code = ir.a[index]!;
		const start = ir.b[index]!;
		const count = ir.c[index]!;
		const { symbol } = nativeCall(code);
		const miss = asm.label();
		const other = asm.label();
		const made = asm.label();
		const done = asm.label();
		storeArguments(start, count);
		if (prefix > 2) {
			// The runtime throws for a `this` that is bound already, once it constructed.
			asm.loadFrame(TAG, vectorWord(2));
			asm.branch64Constant("ne", TAG, Value.empty, T0, miss);
		}
		if (rest !== undefined) {
			asm.loadFrame(TAG, vectorWord(prefix));
			asm.branch64Constant("ne", TAG, Value.undefined, T0, miss);
			// A default constructor passes on what it got without iterating it.
			if (code !== SUPER_SPREAD) requireArrayIteration(miss);
		}
		asm.loadFrame(LOADED, vectorWord(targetOperand));
		if (targetOperand === 0) callBody("constructOwn");
		else {
			asm.loadFrame(COUNT, vectorWord(0));
			callBody("construct");
		}
		asm.branchZero64(T0, true, miss);
		const taken = beginExit(symbol, { constructs: true, enters: true });
		asm.loadFrame(CALLEE, vectorWord(0));
		asm.loadFrame(SECOND, vectorWord(targetOperand));
		asm.storeFrame(RECEIVER, vectorWord(0));
		asm.passArgumentConstant(EntryArgument.third, 0n);
		if (rest === undefined) {
			asm.frameAddress(FIRST, vectorWord(prefix));
			asm.constant32(COUNT, count - prefix);
		} else {
			const named = ir.a[rest]!;
			asm.loadFrame(FIRST, argsSlot);
			asm.loadFrame(COUNT, argcSlot);
			if (named > 0) {
				asm.add64Immediate(FIRST, FIRST, named * 8);
				asm.constant32(TAG, named);
				asm.sub32OrZero(COUNT, COUNT, TAG);
			}
		}
		asm.callRegister(T0, returnOf(taken));
		endExit(taken);
		checkException();
		const objects = BigInt(Value.objectClass) << 48n;
		asm.branch64Constant("lo", RET, objects, TAG, other);
		asm.bind(made);
		resultBoxed(index, RET);
		laterAt(other, () => {
			asm.move64(T1, RET);
			asm.loadFrame(RET, vectorWord(0));
			asm.branch64Constant("ne", RET, Value.empty, TAG, made);
			callHelper(HELPERS.constructed, (to) => asm.move64(to, T1));
			checkException();
			asm.jump(made);
		});
		asm.bind(done);
		laterAt(miss, () => {
			if (rest !== undefined) {
				callWithRest(index, rest);
				asm.jump(done);
				return;
			}
			asm.frameAddress(ARG2, vectorBase);
			asm.constant32(ARG3, count);
			callHelper(symbol, (to) => asm.constant32(to, code));
			checkException();
			asm.jump(made);
		});
	};
	const emitExactCall = (index: number, integers: boolean) => {
		const { a, b, c } = ir;
		const [targetIndex, start, count] = [a[index]!, b[index]!, c[index]!];
		const signature = calledSignature(ir, index);
		if (signature !== undefined) {
			const callee = inputs.callee(targetIndex);
			const taken = beginExit(callee, { enters: true });
			passArguments(signature, start, count);
			asm.constant64(CAPTURES, 0n);
			passUndefined(RECEIVER);
			const further = furtherFields(ir, index);
			if (further > 0 || usesVector(signature))
				asm.frameAddress(ARGS[ENTRY_VECTOR], vectorBase);
			keepFurtherFields(further);
			asm.call(callee, returnOf(taken));
			endExit(taken);
			takeResult(index, signature);
			return;
		}
		const target = ir.callees[targetIndex]!;
		const direct = target.kind === "symbol" ? target.direct : undefined;
		if (direct !== undefined) {
			const taken = beginExit(inputs.callee(targetIndex), { enters: true });
			if (direct.environment) asm.constant64(CAPTURES, 0n);
			const receiver = () => {
				if (direct.receiver) passUndefined(RECEIVER);
			};
			callKindEntry(
				target.kind === "symbol" ? target.version : undefined,
				taken,
				start,
				count,
				receiver,
				() => {
					passDirect(direct, start, count);
					receiver();
					passReceived(direct);
					callDirect(targetIndex, direct, taken);
				},
				(signature) => {
					endExit(taken);
					if (signature !== undefined) takeResult(index, signature);
					else helperResult();
				},
				integers,
				comparedEntries.has(index),
			);
			return;
		}
		const inRegisters = passesInRegisters(count) && furtherFields(ir, index) === 0;
		const callee = inputs.callee(targetIndex);
		const taken = beginExit(callee, { enters: true });
		const counted = passOrdinary(start, count, inRegisters);
		asm.constant64(CAPTURES, 0n);
		asm.constant64(CALLEE, Value.undefined);
		passCounted(passUndefined, counted);
		asm.call(callee, returnOf(taken));
		endExit(taken);
		helperResult();
	};

	const emitComparedCall = (
		index: number,
		call: (index: number, integers: boolean) => void,
	) => {
		const entry = comparedEntries.get(index);
		if (entry === undefined) {
			call(index, false);
			return;
		}
		const joined = asm.label();
		call(index, false);
		asm.bind(joined);
		laterAt(entry, () => {
			call(index, true);
			asm.jump(joined);
		});
	};

	/** Whether nothing reads a value, or its readers compute it where they need it. */
	const isUnneeded = (index: number): boolean =>
		locationOf(index) === NO_LOCATION &&
		(effectsOf(ir, index, versionFacts) & OBSERVABLE) === 0;
	/** Whether the operation that alone reads a shift does that itself. */
	const isFolded = (index: number): boolean => {
		if (SHIFTS[ir.op[index]!] === undefined && ir.op[index] !== Op.BitAnd) return false;
		const { userStart, users } = analysis.uses;
		return current.folds!.get(users[userStart[index]!]!)?.shift === index;
	};
	const emitOperation = (block: number, index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		site = index;
		if (body.halves.has(index) || isUnneeded(index)) return;
		if (current.folds !== undefined && isFolded(index)) return;
		switch (op) {
			case Op.Phi:
			case Op.Number:
			case Op.Boolean:
			case Op.Undefined:
			case Op.Null:
				return;
			case Op.Param: {
				if (takes !== undefined) {
					if (inRegisters) takeParameters(index);
					else takeParameter(index, takes.parameters[a]!);
					return;
				}
				if (index > lastParameterRead) readParameters(block, index);
				return;
			}
			case Op.Add:
			case Op.Sub:
			case Op.Mul:
			case Op.Div:
			case Op.Mod:
				emitArithmetic(index);
				return;
			case Op.Pow:
				emitPow(index);
				return;
			case Op.BitAnd:
			case Op.BitOr:
			case Op.BitXor:
			case Op.ShiftLeft:
			case Op.ShiftRight:
			case Op.ShiftRightUnsigned:
			case Op.BitNot:
				emitBitwise(index);
				return;
			case Op.TypeOf: {
				callHelper(HELPERS.typeof, (to) => readInto(to, a));
				resultBoxed(index, RET);
				return;
			}
			case Op.Lt:
			case Op.CountsBelow:
			case Op.Le:
			case Op.Gt:
			case Op.Ge:
			case Op.Eq:
			case Op.Ne:
			case Op.StrictEq:
			case Op.StrictNe:
			case Op.UnitEq:
			case Op.UnitNe:
			case Op.IsCallee:
			case Op.IsBuiltin:
			case Op.IsEmpty:
			case Op.IsNullish:
			case Op.TypeofIs:
			case Op.IsView:
			case Op.IsCursor:
				if (body.fused[index] === 0) emitComparison(index);
				return;
			case Op.Int32Of:
				emitInt32Of(index);
				return;
			case Op.OnlyUnit:
				emitOnlyUnit(index);
				return;
			case Op.NextPoll:
				emitNextPoll(index);
				return;
			case Op.GuessNumber:
				emitGuessNumber(index);
				return;
			case Op.GuessString:
				emitGuessString(index);
				return;
			case Op.Neg:
				emitNegate(index);
				return;
			case Op.Not: {
				// The one behind it, which makes a boolean of any value, asks for the value itself.
				if (body.fused[index] === 1) return;
				const twice = ir.op[a] === Op.Not && body.fused[a] === 1;
				const truthy = asm.label();
				const falsy = asm.label();
				const done = asm.label();
				const to = defGeneral(index);
				truthiness(twice ? ir.a[a]! : a, { truthy, falsy, next: truthy });
				asm.bind(truthy);
				asm.constant64(to, twice ? Value.true : Value.false);
				asm.jump(done);
				asm.bind(falsy);
				asm.constant64(to, twice ? Value.false : Value.true);
				asm.bind(done);
				commitGeneral(index, to);
				return;
			}
			case Op.ToNumber:
				emitToNumber(index);
				return;
			case Op.MathCall:
				emitMathCall(index);
				return;
			case Op.BuiltinCall:
				emitBuiltinCall(index);
				return;
			case Op.Call:
				emitComparedCall(index, emitExactCall);
				return;
			case Op.CallValue:
				emitDispatchedCall(index, a, undefined, b, c);
				return;
			case Op.Captures: {
				// Closures that capture nothing get no vector.
				const vector = ir.vectors[a]!;
				if (vector.length === 0) {
					const at = locationOf(index);
					if (at === IN_SLOT) asm.storeFrameZero(slot(index));
					else if (at >= 0) asm.zero(at);
					return;
				}
				emitCaptures(block, index, vector);
				return;
			}
			case Op.Closure: {
				emitClosure(index, a, b);
				return;
			}
			case Op.CaptureRead: {
				const to = defGeneral(index);
				let vector: General = T1;
				if (ownCaptures) vector = readBoxed(0, T1);
				else asm.loadFrame(T1, envSlot);
				asm.load64(to, vector, captureOffset(b));
				resultBoxed(index, to);
				return;
			}
			case Op.ClosureRead: {
				const to = defGeneral(index);
				const closure = current.guesses ? foundMethod(a) : a;
				asm.payload(T1, readBoxed(closure, T1));
				asm.load64(T1, T1, FUNCTION_ENVIRONMENT_OFFSET);
				asm.load64(to, T1, captureOffset(b));
				resultBoxed(index, to);
				return;
			}
			case Op.CaptureStore: {
				if (index <= initializedCapturesEnd) return;
				const captures = ir.c[index]!;
				const vector = ir.vectors[ir.a[captures]!]!.indexOf(ir.bindings[a]!);
				if (vector < 0) return;
				storeEnvironment(captures, readBoxed(captures, T1), b, vector, false);
				return;
			}
			case Op.ConstantRead:
				throw new Error(
					`${ir.name}: constant read v${index} reached code generation unresolved`,
				);
			case Op.Array:
				emitArray(index, b, c);
				return;
			case Op.Destructure: {
				const region = regionBase + regions.get(index)!;
				const miss = asm.label();
				const done = asm.label();
				const inline = c > 0 && c <= MAX_INLINE_PATTERN;
				if (inline) {
					requirePlainIteration(a, readBoxed(a, T0), miss);
					asm.load64(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
					asm.constant32(WORD, c - 1);
					// A hole that the pattern skips counts as well, as its prototype may see it.
					asm.branchUnlessCounted(LOADED, WORD, 0, ARRAY_HOLEY_FLAG, miss);
					asm.load64(WORD, CELL, ARRAY_ELEMENTS_OFFSET);
					for (let element = 0; element < c; element++) {
						if (element < 31 && ((b >>> element) & 1) !== 0) continue;
						asm.load64(LOADED, WORD, element * 8);
						asm.storeFrame(LOADED, region + element * 8);
					}
					asm.bind(done);
				}
				const call = () => {
					if (body.entries.get(a) === index) {
						const whole = asm.label();
						asm.branch64Constant("ne", readBoxed(a, T0), ENTRY_APART, TAG, whole);
						// The step left the parts in the first words.
						if (c > ENTRY_PARTS) asm.constant64(TAG, Value.undefined);
						for (let element = ENTRY_PARTS; element < c; element++)
							asm.storeFrame(TAG, region + element * 8);
						asm.jump(done);
						asm.bind(whole);
					}
					asm.frameAddress(ARG2, region);
					asm.constant32(ARG3, c);
					if (b !== 0) asm.constant32(ARG4, b);
					callHelper(b === 0 ? HELPERS.destructure : HELPERS.destructureSkipping, (to) =>
						readInto(to, a),
					);
					checkException();
				};
				if (inline) {
					laterAt(miss, () => {
						call();
						asm.jump(done);
					});
				} else {
					call();
					asm.bind(done);
				}
				return;
			}
			case Op.Element: {
				if (
					leavesFields(ir.op[a]!) &&
					calledSignature(ir, a)?.further?.[b - 1] === Type.number
				) {
					asm.loadFrameDouble(D0, vectorWord(b - 1));
					resultDouble(index, D0);
					return;
				}
				const to = defGeneral(index);
				asm.loadFrame(
					to,
					leavesFields(ir.op[a]!)
						? vectorWord(b - 1)
						: regionBase + regions.get(a)! + b * 8,
				);
				resultBoxed(index, to);
				return;
			}
			case Op.Invocation: {
				const to = defGeneral(index);
				asm.loadFrame(to, invocationSlot + a * 8);
				commitGeneral(index, to);
				return;
			}
			case Op.OwnCaptures:
				// The captures may go to the register that the receiver comes in, not the other way
				// around: nothing lives in theirs.
				if (ownReceiver >= 0) resultBoxed(ownReceiver, RECEIVER);
				resultBoxed(index, CAPTURES);
				return;
			case Op.This: {
				if (index === ownReceiver) {
					if (!ownCaptures) resultBoxed(index, RECEIVER);
					return;
				}
				const to = defGeneral(index);
				asm.loadFrame(to, thisSlot);
				commitGeneral(index, to);
				return;
			}
			case Op.Cell: {
				const at = locationOf(index);
				const to = at >= 0 && at < DOUBLE_BASE ? at : CELL;
				const value = readBoxed(a, T1);
				const done = asm.label();
				if (boxedKindsHere(a) !== Type.object) {
					const other = asm.label();
					requireObject(value, other, a);
					laterAt(other, () => {
						siteAddress(to, sites.noObject);
						asm.jump(done);
					});
				}
				asm.payload(to, value);
				asm.bind(done);
				commitGeneral(index, to);
				return;
			}
			case Op.Layout: {
				if (isKeptLayout(ir.names[b]!)) {
					emitKeptLayout(index);
					return;
				}
				const at = locationOf(index);
				const to = at >= 0 && at < DOUBLE_BASE ? at : CELL;
				const failed = asm.label();
				let object = to;
				if (ir.op[a] === Op.Cell) object = readBoxed(a, to);
				else {
					const value = readBoxed(a, T1);
					requireObject(value, failed, a);
					asm.payload(to, value);
				}
				asm.branchUnlessLayout(object, layoutSymbols(ir.names[ir.b[index]!]!), failed);
				asm.move64(to, object);
				if (isAccessBy(index, index + 1)) {
					commitGeneral(index, to);
					looked = { proof: index, failed, cell: to };
					return;
				}
				const done = asm.label();
				asm.bind(done);
				commitGeneral(index, to);
				laterAt(failed, () => {
					asm.zero(to);
					asm.jump(done);
				});
				return;
			}
			case Op.String:
				emitText(index);
				return;
			case Op.ToString:
				emitStringConversion(index, a, false);
				return;
			case Op.ModuleRead: {
				const to = defGeneral(index);
				asm.load64(to, T1, moduleCells(index, c).offset);
				if (c < 0) {
					if (!isFilledCell(c)) asm.replaceConstant64(to, Value.empty, Value.undefined);
					resultBoxed(index, to);
					return;
				}
				if (!hasValue(a, c)) {
					const empty = asm.label();
					asm.branch64Constant("eq", to, Value.empty, TAG, empty);
					throwEmptyCell(index, a, c, empty);
				}
				resultBoxed(index, to);
				initialized.add(cellKey(a, c));
				return;
			}
			case Op.ModuleInitialize:
			case Op.ModuleAssign: {
				const cell = constantNumber(ir.operands[b]!);
				// The cells are roots that every collection reads again at its end, so a store
				// into one needs no barrier.
				const value = readBoxed(ir.operands[b + c - 1]!, T2);
				const { offset } = moduleCells(index, cell);
				if (op === Op.ModuleAssign && cell >= 0 && !hasValue(a, cell)) {
					const empty = asm.label();
					asm.load64(LOADED, T1, offset);
					asm.branch64Constant("eq", LOADED, Value.empty, TAG, empty);
					throwEmptyCell(index, a, cell, empty);
				}
				asm.store64(value, T1, offset);
				initialized.add(cellKey(a, cell));
				if (locationOf(index) !== NO_LOCATION) {
					asm.constant64(LOADED, Value.undefined);
					resultBoxed(index, LOADED);
				}
				return;
			}
			case Op.Runtime: {
				const name = RUNTIME[a]!.name;
				if (canLoadCharCodeAt(ir, index)) {
					const reads = readByCall === ir.operands[b];
					readByCall = -1;
					emitCodeUnit(
						index,
						ir.operands[b + 1]!,
						ir.operands[b + 2]!,
						() => callRuntime(index, a, b, c, current.guesses, false, reads),
						current.guesses,
					);
					return;
				}
				if (readByRegExpCall >= 0 && readByRegExpCall === ir.operands[b]) {
					emitRegExpCall(index, readByRegExpCall);
					readByRegExpCall = -1;
					return;
				}
				if (a === KEEP_SLOTS) {
					const object = ir.operands[b]!;
					const stores = instances.get(index);
					// Where this version leaves before the last store, there is nowhere to go on.
					if (
						stores !== undefined &&
						emittedBlocks?.[analysis.blockOf[stores.last]!] !== 0
					)
						emitFirstFields(index, object, stores);
					const keepSlots =
						inheritedBy(ir, index) > 0 ? emitMoreKeptSlots : emitKeptSlots;
					keepSlots(index, object, sites.state.get(index)!);
					return;
				}
				if (a === NEW_RECEIVER) {
					emitReceiver(index);
					return;
				}
				if (a === GET_PROTOTYPE && ir.op[ir.operands[b]!] === Op.Invocation) {
					emitParent(index);
					return;
				}
				const construction = constructs ? CONSTRUCTIONS.get(a) : undefined;
				if (construction !== undefined) {
					emitConstruction(index, construction);
					return;
				}
				const spread = argumentsIn.calls.get(index);
				if (spread !== undefined) {
					const forwarding = constructs ? FORWARDING_CONSTRUCTIONS.get(a) : undefined;
					if (forwarding !== undefined && c === forwarding[1] + 1)
						emitConstruction(index, forwarding, spread);
					else if (a === APPLY_LIST) emitArgumentsCall(index, spread);
					else emitRestCall(index, spread);
					return;
				}
				const vector = argumentsIn.of.get(index);
				if (vector !== undefined) {
					if (vector.minimum === 0) {
						asm.constant64(TAG, Value.undefined);
						commitGeneral(index, TAG);
						return;
					}
					const actual = readBoxed(ir.operands[b]!, T0);
					const materialized = asm.label();
					const done = asm.label();
					asm.constant64(TAG, Value.undefined);
					asm.branch64("ne", actual, TAG, materialized);
					commitGeneral(index, TAG);
					asm.bind(done);
					laterAt(materialized, () => {
						callRuntime(index, a, b, c);
						asm.jump(done);
					});
					return;
				}
				if (name === "enumeratedRead" || name === "enumeratedTest") {
					const reads = name === "enumeratedRead";
					const mode = reads && c === 4 ? ir.operands[b + 3]! : -1;
					const fixedMode = ir.op[mode] === Op.Boolean;
					if (fixedMode && ir.a[mode] === 1) {
						callRuntime(index, a, b, c);
						return;
					}
					// A for-in snapshot already supplies its ordinal, so a failed shape hint can use the keyed read.
					const ordinalOnly = fixedMode && ir.a[mode] === 0;
					const done = asm.label();
					const generic = asm.label();
					const miss = reads && !ordinalOnly ? asm.label() : generic;
					const object = ir.operands[b]!;
					if (reads && !ordinalOnly) {
						const { row, at } = siteRow(
							sites.state.get(index)! + SITE_OWN_SHAPE_OFFSET,
							4,
						);
						asm.load32(WORD, row, at);
						asm.branch32Immediate("hs", WORD, ENUMERATION_MISS_LIMIT, generic);
					}
					requireCell(CELL, readBoxed(object, T1), heapType.object, miss, object);
					asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
					if (reads) asm.branch64Immediate("lt", T0, 0, miss);
					asm.and64Constant(T0, T0, ShapeWord.address);
					const ordinal = readInt32Operand(ir.operands[b + 2]!, T2, miss);
					asm.load8(WORD, T0, SHAPE_COUNT_OFFSET);
					asm.branch32("hs", ordinal, WORD, miss);
					asm.load64(ROW, T0, SHAPE_PROPERTIES_OFFSET);
					asm.shift32Immediate("left", T2, ordinal, Math.log2(SHAPE_PROPERTY_SIZE));
					asm.add64(ROW, ROW, T2);
					const key = readBoxed(ir.operands[b + 1]!, T1);
					asm.branch64At("ne", key, ROW, 0, TAG, miss);
					if (reads) {
						asm.load8(TAG, ROW, SHAPE_PROPERTY_ATTRIBUTES_OFFSET);
						asm.branchTest32(TAG, 1 << SHAPE_ACCESSOR_BIT, true, miss);
						asm.load32(ROW, ROW, SHAPE_PROPERTY_PLACE_OFFSET);
						asm.add32Immediate(ROW, ROW, OBJECT_COMPACT_FIELDS_OFFSET / 8);
						asm.loadIndexed64(LOADED, CELL, ROW, true);
						asm.branch64Constant("eq", LOADED, Value.lazyArray, TAG, miss);
					} else asm.constant64(LOADED, Value.true);
					resultBoxed(index, LOADED);
					asm.bind(done);
					if (!ordinalOnly) {
						laterAt(miss, () => {
							callRuntime(index, a, b, c);
							asm.jump(done);
						});
					}
					if (reads)
						laterAt(generic, () => {
							readInto(ARG2, ir.operands[b + 1]!);
							stateAddress(ARG3, sites.state.get(index)!);
							callHelper(HELPERS.getElement, (to) => readInto(to, object));
							helperResult();
							asm.jump(done);
						});
					return;
				}
				if (name === "forInHas") {
					// While the object has the shape whose own names the loop goes over, all of
					// them are there. The runtime hands those out for plain objects only, so
					// this needs no test of what else has a shape.
					const missing = asm.label();
					const done = asm.label();
					openObject(readBoxed(ir.operands[b]!, T1), missing, ir.operands[b]);
					asm.and64Constant(T0, T0, ShapeWord.address);
					asm.load64(WORD, T0, SHAPE_FOR_IN_KEYS_OFFSET);
					asm.payload(TAG, readBoxed(ir.operands[b + 1]!, ARG2));
					asm.branch64("ne", WORD, TAG, missing);
					const to = defGeneral(index);
					asm.constant64(to, Value.true);
					commitGeneral(index, to);
					asm.bind(done);
					laterAt(missing, () => {
						callRuntime(index, a, b, c);
						asm.jump(done);
					});
					return;
				}
				if (name === "frameTextAppend" || name === "frameTextFinish") {
					const append = name === "frameTextAppend";
					const slot = ir.operands[b + c - 1]!;
					const buffer = ir.constants[ir.a[slot]!]!;
					if (append) readInto(ARG2, ir.operands[b + 1]!);
					asm.frameAddress(
						append ? ARG3 : ARG2,
						frameTextBase + buffer * FRAME_TEXT_WORDS * 8,
					);
					callHelper(HELPERS[name], (to) => readInto(to, ir.operands[b]!));
					resultBoxed(index, RET);
					if (unanswered !== undefined) checkException();
					return;
				}
				if (name === "joinAroundNumber") {
					const position = constantNumber(ir.operands[b + 4]!);
					readInto(ARG2, ir.operands[b + 1]!);
					readInto(ARG3, ir.operands[b + 2]!);
					asm.constant32(ARG4, constantNumber(ir.operands[b + 3]!));
					callHelper(HELPERS[name], (to) => readInto(to, ir.operands[b]!), { position });
					checkException();
					const overflow = asm.label();
					asm.branch64Constant("eq", RET, Value.empty, TAG, overflow);
					resultBoxed(index, RET);
					laterAt(overflow, () => {
						callHelper(HELPERS.stringLengthError);
						leaveWithException(handler);
					});
					return;
				}
				if (name === "templatePart") {
					emitStringConversion(index, ir.operands[b]!, true);
					return;
				}
				if (
					name === "templateLength" &&
					(boxedKindsHere(ir.operands[b + 1]!) === Type.string ||
						onlyChecksLength(ir, index, analysis.uses))
				) {
					const slow = asm.label();
					const done = asm.label();
					const part = ir.operands[b + 1]!;
					if (ir.op[part] === Op.String) {
						asm.constant32(T0, ir.names[ir.a[part]!]!.length);
					} else {
						const from = readBoxed(part, T1);
						const counted = asm.label();
						if (boxedKindsHere(part) !== Type.string) {
							asm.constant32(T0, 0);
							asm.branchClass(from, STRING_CLASS, false, counted);
						}
						asm.payload(T0, from);
						asm.load32(T0, T0, STRING_LENGTH_OFFSET);
						asm.bind(counted);
					}
					// All lengths are nonnegative. Signed overflow picks up the
					// original RangeError before any following substitution runs.
					for (const length of [ir.operands[b]!, ir.operands[b + 2]!]) {
						const immediate = int32Immediate(length, Op.Add);
						if (immediate === 0) continue;
						if (immediate !== undefined) asm.add32Immediate(T0, T0, immediate, slow);
						else asm.add32(T0, T0, readInt32Operand(length, T1, slow), slow);
					}
					integerResult(index, TypedArrayKind.int32, T0);
					asm.bind(done);
					laterAt(slow, () => {
						callRuntime(index, a, b, c);
						asm.jump(done);
					});
					return;
				}
				if (name === "arrayAppend" && c === 2) {
					readInto(ARG2, ir.operands[b + 1]!);
					callHelper(HELPERS.arrayAppend, (to) => readInto(to, ir.operands[b]!));
					helperResult();
					return;
				}
				if (name === "toNumeric" || name === "numericUpdate") {
					const unit = ir.operands[b + 1]!;
					const delta = ir.op[unit] === Op.Number ? constantNumber(unit) : 0;
					if (name === "toNumeric" || delta === 1 || delta === -1) {
						const miss = asm.label();
						const done = asm.label();
						const operand = ir.operands[b]!;
						const input = readBoxed(operand, T0);
						if (name === "toNumeric") {
							requireNumber(operand, input, miss);
							resultBoxed(index, input);
						} else {
							requireInt32Word(operand, input, miss);
							if (delta === 1) asm.add32Immediate(LOADED, input, 1, miss);
							else asm.sub32Immediate(LOADED, input, 1, miss);
							integerResult(index, TypedArrayKind.int32);
						}
						asm.bind(done);
						laterAt(miss, () => {
							callRuntime(index, a, b, c);
							asm.jump(done);
						});
						return;
					}
				}
				if (name === "requireDestructurable") {
					const nullish = asm.label();
					const done = asm.label();
					const value = ir.operands[b]!;
					const from = readBoxed(value, T0);
					const { offset } = asm;
					asm.bind(done);
					branchNullish(from, nullish);
					ruledOut = { value, offset, end: asm.offset, found: nullish, isNullish: true };
					for (const text of ir.operands.subarray(b + 1, b + c))
						if (body.messageNames.has(text)) shared.string.sites++;
					laterAt(nullish, () => {
						// A call for one of the names may take the registers that have the others.
						const operands = ir.operands.subarray(b, b + c);
						for (const [entry, operand] of operands.entries())
							if (!body.messageNames.has(operand))
								asm.storeFrame(readBoxed(operand, T0), vectorWord(entry));
						for (const [entry, operand] of operands.entries()) {
							if (!body.messageNames.has(operand)) continue;
							internString(operand);
							asm.storeFrame(RET, vectorWord(entry));
						}
						callRuntime(index, a, b, c, false, true);
						asm.jump(done);
					});
					return;
				}
				if (name === "sloppyThis") {
					const value = ir.operands[b]!;
					const other = asm.label();
					const done = asm.label();
					const from = readBoxed(value, T0);
					requireObject(from, other, value);
					resultBoxed(index, from);
					asm.bind(done);
					laterAt(other, () => {
						callRuntime(index, a, b, c);
						asm.jump(done);
					});
					return;
				}
				if (PRIVATE_ACCESSES[a] === 1 && takesGuard(index)) {
					const miss = asm.label();
					const done = asm.label();
					const stored = a === STORE_PRIVATE ? ir.operands[b + 2]! : -1;
					const receiver = ir.operands[b]!;
					const object = readBoxed(receiver, T2);
					const value = stored < 0 ? ARG3 : readBoxed(stored, ARG3);
					const access = a === LOAD_PRIVATE || a === STORE_PRIVATE;
					const flags = stored >= 0 && mayBeHeap(stored);
					privateField(object, receiver, ir.operands[b + 1]!, miss, access, flags);
					if (stored >= 0) {
						// Only the mutator changes the marking flag and the generation of a cell,
						// and only inside a call.
						const barrier = asm.label();
						const old = asm.label();
						requireNoMarking(barrier);
						asm.storeIndexed64(value, CELL, ROW, true);
						if (flags)
							asm.branchTest32(LOADED, HEAP_OLD << (8 * HEAP_MARK_OFFSET), true, old);
						later(() => {
							rememberStore(object, value, stored, receiver, barrier, old, done);
							asm.jump(done);
						});
					}
					if (a === LOAD_PRIVATE) {
						asm.loadIndexed64(LOADED, CELL, ROW, true);
						resultBoxed(index, LOADED);
					} else if (locationOf(index) !== NO_LOCATION) {
						asm.constant64(LOADED, name === "hasPrivate" ? Value.true : Value.undefined);
						resultBoxed(index, LOADED);
					}
					asm.bind(done);
					laterAt(miss, () => {
						callRuntime(index, a, b, c);
						asm.jump(done);
					});
					return;
				}
				if (a === INSTANCE_OF || a === HAS_PROPERTY) {
					const targets = body.fused[index] === 1 ? branchTargets(index + 1) : undefined;
					if (targets !== undefined) decided = index + 1;
					if (a === INSTANCE_OF) {
						emitInstanceOf(index, ir.operands[b]!, ir.operands[b + 1]!, targets);
					} else {
						callRuntime(index, a, b, c);
						if (targets !== undefined) branchOnBoolean(targets);
					}
					return;
				}
				if (isLiteralAssign(ir, index)) {
					const prefix = assignPrefix(ir, index);
					storeArguments(b + 1, prefix);
					for (let at = prefix + 2, out = prefix; at < c; at += 2, out++)
						asm.storeFrame(readBoxed(ir.operands[b + at]!, T0), vectorWord(out));
					stateAddress(ARG2, sites.state.get(index)!);
					asm.frameAddress(ARG3, vectorBase);
					asm.constant32(ARG4, prefix);
					callHelper(HELPERS.assignLiteral, (to) =>
						siteAddress(to, sites.offsets.get(index)!),
					);
					helperResult();
					return;
				}
				if (isObjectCopy(ir, index)) {
					for (let at = COPY_NAMES + 1; at < c; at += 2)
						asm.storeFrame(
							readBoxed(ir.operands[b + at]!, T0),
							vectorWord((at - COPY_NAMES) >> 1),
						);
					siteAddress(ARG2, sites.offsets.get(index)!);
					stateAddress(ARG3, sites.state.get(index)!);
					if (c > COPY_NAMES) asm.frameAddress(ARG4, vectorBase);
					callHelper(HELPERS.cloneObject, (to) => readInto(to, ir.operands[b]!));
					helperResult();
					return;
				}
				if (definesConstantName(ir, index)) {
					readInto(ARG2, ir.operands[b + 1]!);
					readInto(ARG3, ir.operands[b + 2]!);
					stateAddress(ARG4, sites.state.get(index)!);
					callHelper(HELPERS.define, (to) => readInto(to, ir.operands[b]!));
					helperResult();
					return;
				}
				if (name === "generatorFirstRun") {
					const ordinary = asm.label();
					const done = asm.label();
					asm.loadFrame(T0, invocationSlot);
					asm.branch64Constant("eq", T0, Value.undefined, TAG, ordinary);
					callHelper(HELPERS.generatorFirstRun, (to) =>
						asm.loadFrame(to, invocationSlot),
					);
					asm.jump(done);
					asm.bind(ordinary);
					asm.constant64(RET, Value.false);
					asm.bind(done);
					resultBoxed(index, RET);
					return;
				}
				if (name === "delegateStart") {
					asm.frameAddress(ARG2, regionBase + regions.get(index)!);
					callHelper(HELPERS.delegateStart, (to) => readInto(to, ir.operands[b]!));
					helperResult();
					return;
				}
				if (
					name === "delegateCall" ||
					name === "spreadGeneratorCall" ||
					name === "iteratorGeneratorCall" ||
					name === "destructureGeneratorCall" ||
					name === "arrayFromGeneratorCall"
				) {
					for (let entry = 0; entry < c; entry++) {
						if (entry === 2) continue;
						asm.storeFrame(
							readBoxed(ir.operands[b + entry]!, T0),
							vectorWord(entry < 2 ? entry : entry - 1),
						);
					}
					asm.constant32(ARG2, c - 1);
					const hasOutputs =
						name !== "spreadGeneratorCall" && name !== "arrayFromGeneratorCall";
					if (hasOutputs) asm.frameAddress(ARG3, regionBase + regions.get(index)!);
					asm.constant32(
						hasOutputs ? ARG4 : ARG3,
						positionRow(inputs.positions, constantNumber(ir.operands[b + 2]!)) + 1,
					);
					callHelper(HELPERS[name], (to) => asm.frameAddress(to, vectorBase));
					helperResult();
					return;
				}
				if (name === "builtinResultRead") {
					const miss = asm.label();
					const done = asm.label();
					asm.branch64Constant(
						"ne",
						readBoxed(ir.operands[b]!, T0),
						Value.empty,
						TAG,
						miss,
					);
					resultBoxed(index, readBoxed(ir.operands[b + 1]!, T0));
					asm.bind(done);
					const receiver = ir.operands[b + 2]!;
					const key = ir.operands[b + 3]!;
					openNothing();
					laterAt(miss, () => {
						if (ir.op[key] === Op.Undefined) resultBoxed(index, readBoxed(receiver, T0));
						else if (ir.op[key] === Op.String)
							emitProperty(block, index, true, { receiver, name: ir.a[key]! });
						else emitElementRead(index, receiver, key);
						asm.jump(done);
					});
					return;
				}
				if (name === "builtinResultCall") {
					const state = sites.state.get(index)!;
					const fields = regionBase + regions.get(index)!;
					const ordinary = asm.label();
					const done = asm.label();
					const { row, at } = siteRow(state, 8);
					asm.load64(WORD, row, at);
					asm.branchZero64(WORD, false, ordinary);
					storeArguments(b, c);
					asm.frameAddress(ARG2, fields);
					stateAddress(ARG3, state);
					callHelper(HELPERS.builtinResultCall, (to) => asm.frameAddress(to, vectorBase));
					helperResult();
					asm.bind(done);
					laterAt(ordinary, () => {
						// A site can be disabled by an earlier invocation with a different frame.
						for (let word = 0; word < BUILTIN_RESULT_WORDS; word++)
							asm.storeFrameZero(fields + word * 8);
						emitDispatchedCall(index, ir.operands[b]!, ir.operands[b + 1], b + 2, 1);
						asm.jump(done);
					});
					return;
				}
				if (name === "builtinResultDiscard") {
					readInto(ARG2, ir.operands[b + 1]!);
					readInto(ARG3, ir.operands[b + 2]!);
					readInto(ARG4, ir.operands[b + 3]!);
					stateAddress(ARG5, sites.state.get(index)!);
					callHelper(HELPERS.builtinResultDiscard, (to) => readInto(to, ir.operands[b]!));
					helperResult();
					return;
				}
				if (name === "iteratorDelegate") {
					readInto(ARG2, ir.operands[b + 1]!);
					readInto(ARG3, ir.operands[b + 2]!);
					asm.frameAddress(ARG4, regionBase + regions.get(index)!);
					callHelper(HELPERS.iteratorDelegate, (to) => readInto(to, ir.operands[b]!));
					helperResult();
					return;
				}
				if (body.iterators.has(index)) {
					emitIteratorOpen(index, ir.operands[b]!);
					return;
				}
				// Skipping an active array cursor differs from a step only in the runtime call.
				if (name === "iteratorStep" || name === "iteratorSkip") {
					emitIteratorStep(index, a, b, c);
					return;
				}
				if (
					name === "iteratorRest" ||
					name === "iteratorClose" ||
					name === "iteratorCloseQuietly"
				) {
					const record = ir.operands[b]!;
					const inFrame = body.iterators.has(record);
					if (inFrame && name === "iteratorClose") emitIteratorClose(index, a, b, c);
					else callRuntime(index, a, b, c);
					if (inFrame) forgetIterable(leftBehind(record, index));
					return;
				}
				if (name === "newContext") {
					emitContext(index, a, b, c);
					return;
				}
				const read = name === "rawContext" || name === "readContext";
				const write = name === "initializeContext" || name === "assignContext";
				const slotValue = ir.operands[b + 1]!;
				const slot =
					(read || write) && ir.op[slotValue] === Op.Number
						? constantNumber(slotValue)
						: -1;
				const offset = CAPTURE_SLOTS_OFFSET + slot * 8;
				if (slot < 0 || offset > target.reach.word) {
					callRuntime(index, a, b, c);
					return;
				}
				const context = ir.operands[b]!;
				const owner = readBoxed(context, T1);
				asm.payload(T1, owner);
				const tdz =
					(name === "readContext" && c === 3) || (name === "assignContext" && c === 4);
				const miss = tdz ? asm.label() : -1;
				const done = asm.label();
				if (read && !tdz) {
					loadResult(index, T1, offset);
					return;
				}
				if (tdz) {
					asm.load64(LOADED, T1, offset);
					asm.branch64Constant("eq", LOADED, Value.empty, TAG, miss);
				}
				if (write) {
					storeEnvironment(context, T1, ir.operands[b + 2]!, slot, true);
					if (locationOf(index) !== NO_LOCATION) {
						asm.constant64(LOADED, Value.undefined);
						resultBoxed(index, LOADED);
					}
				} else resultBoxed(index, LOADED);
				asm.bind(done);
				if (tdz) {
					shared.uninitialized.sites++;
					// An empty slot always throws, so this never comes back.
					laterAt(miss, () => {
						const firstArg: FirstArgument = (to) => readInto(to, ir.operands[b + c - 1]!);
						if (isShared(shared.uninitialized))
							callShared(shared.uninitialized, firstArg);
						else {
							callHelper(HELPERS.throwUninitialized, firstArg);
							leaveWithException(handler);
						}
					});
				}
				return;
			}
			case Op.Rest: {
				const vector = argumentsIn.of.get(index);
				const limit = vector?.minimum;
				const allocate = () => {
					asm.loadFrame(ARG2, argcSlot);
					asm.constant32(TAG, a);
					asm.sub32OrZero(ARG2, ARG2, TAG);
					callHelper(HELPERS.array, (to) => {
						asm.loadFrame(to, argsSlot);
						asm.constant32(TAG, a * 8);
						asm.add64(to, to, TAG);
					});
					helperResult();
				};
				if (limit === undefined) allocate();
				else if (limit === 0 && vector?.object === undefined) {
					asm.constant64(LOADED, Value.undefined);
					commitGeneral(index, LOADED);
				}
				// Nothing reads the value of an object that is not built up front.
				else if (limit > 0) {
					const materialize = asm.label();
					const done = asm.label();
					asm.loadFrame(TAG, argcSlot);
					asm.branch32Immediate("lt", TAG, limit, materialize);
					asm.constant64(LOADED, Value.undefined);
					commitGeneral(index, LOADED);
					asm.bind(done);
					laterAt(materialize, () => {
						allocate();
						asm.jump(done);
					});
				}
				return;
			}
			case Op.FunctionValue: {
				callHelper(HELPERS.functionValue, (to) =>
					asm.symbolAddress(to, inputs.calleeRow(a)),
				);
				resultBoxed(index, RET);
				return;
			}
			case Op.Global: {
				const state = sites.state.get(index)!;
				if (realms || b === GlobalRead.typeof) {
					stateAddress(ARG2, state);
					callHelper(
						b === GlobalRead.typeof ? HELPERS.globalTypeof : HELPERS.global,
						(to) => siteAddress(to, sites.offsets.get(index)!),
					);
					helperResult();
					return;
				}
				const miss = asm.label();
				const done = asm.label();
				const { row, at } = siteRow(state, SITE_CONSTANT_OFFSET);
				asm.load64(LOADED, row, at + SITE_CONSTANT_OFFSET);
				asm.branch64Immediate("eq", LOADED, 0, miss);
				resultBoxed(index, LOADED);
				asm.bind(done);
				laterAt(miss, () => {
					stateAddress(ARG2, state);
					callHelper(HELPERS.global, (to) => siteAddress(to, sites.offsets.get(index)!));
					helperResult();
					asm.jump(done);
				});
				return;
			}
			case Op.SetGlobal: {
				readInto(ARG3, c);
				stateAddress(ARG2, sites.state.get(index)!);
				callHelper(
					b === GlobalWrite.sloppy ? HELPERS.setGlobalSloppy : HELPERS.setGlobal,
					(to) => siteAddress(to, sites.offsets.get(index)!),
				);
				checkException();
				return;
			}
			default:
				emitProperty(block, index);
		}
	};
	/** `object.name = value` for the name and the site of `named`, inline for an own field. */
	const emitNamedWrite = (
		index: number,
		named: number,
		a: number,
		stored: number,
		strict: boolean,
	) => {
		const siteOffset = sites.offsets.get(named)!;
		const stateOffset = sites.state.get(named)!;
		const store = (from: General) => {
			asm.move64(ARG4, from);
			siteAddress(ARG2, siteOffset);
			stateAddress(ARG3, stateOffset);
			callHelper(strict ? HELPERS.setNamed : HELPERS.setNamedSloppy, (to) =>
				readReceiverInto(to, a),
			);
			checkException();
		};
		// Most objects get this field along with the others.
		if (instance !== undefined) {
			store(readBoxed(stored, ARG4));
			return;
		}
		const held = stillOpen()?.object === a ? opened : undefined;
		const leaves: Opened = { object: a, at: -1, used: false };
		const isCell = ir.op[a] === Op.Cell;
		const receiver = receiverOf(ir, a);
		const object = isCell ? CELL : readReceiver(a, T2);
		const value = readBoxed(stored, ARG3);
		const miss = asm.label();
		const done = asm.label();
		// A store has the object in CELL whatever register its `Cell` is in, so that the half
		// that moves the fields goes on as the other does.
		if (isCell) asm.move64(CELL, openCellUnless(held, a));
		else openUnless(held, object, miss, receiver);
		// Most stores into the receiver of a constructor add a field.
		const constructed =
			(ir.op[receiver] === Op.Runtime && ir.a[receiver] === NEW_RECEIVER) ||
			(ir.constructible && isOnInstance(ir, a));
		const stateInRow =
			constructed &&
			stateOffset + SITE_CACHE_OFFSET + CACHE_MODE_OFFSET <= target.reach.byte &&
			stateOffset + SITE_OWN_SHAPE_OFFSET + 8 <= target.reach.byte;
		if (constructed) {
			const present = asm.label();
			addField(value, stateOffset, present);
			if (accessesNext(index, a)) asm.move64(T0, LOADED);
			asm.jump(done);
			asm.bind(present);
		}
		// Only the mutator changes the marking flag and the generation of a cell, and
		// only inside a call.
		const barrier = asm.label();
		const old = asm.label();
		const remembers = mayBeHeap(stored);
		const whenOld = (to: number) => {
			if (remembers)
				asm.branchTest32(LOADED, HEAP_OLD << (8 * HEAP_MARK_OFFSET), true, to);
		};
		const differ = asm.label();
		const found = asm.label();
		const storeMoved = () => {
			if (!leaves.used) return false;
			requireNoMarking(barrier);
			whenOld(barrier);
			asm.storeIndexed64(value, CELL, ROW, true);
			if (isCell) asm.move64(CELL, readBoxed(a, CELL));
			else asm.payload(CELL, object);
			asm.jump(done);
			return true;
		};
		ownField(stateOffset, miss, differ, storeMoved, stateInRow, remembers);
		asm.bind(found);
		requireNoMarking(barrier);
		asm.storeIndexed64(value, CELL, ROW, true);
		whenOld(old);
		asm.bind(done);
		if (!constructed || accessesNext(index, a)) {
			leaves.at = asm.offset;
			opened = leaves;
		}
		later(() => {
			rememberStore(
				object,
				value,
				stored,
				a,
				barrier,
				old,
				done,
				CELL,
				ROW,
				isCell ? a : undefined,
			);
			if (leaves.used) reopen(a, done);
			else asm.jump(done);
		});
		later(() => {
			if (asm.isUsed(differ)) {
				asm.bind(differ);
				asm.move64(ARG3, value);
				stateAddress(ROW, stateOffset);
				callBody("siteStore");
				if (leaves.used) {
					asm.branchZero64(ROW, true, miss);
					storeMoved();
				} else asm.branchZero64(ROW, false, found);
			}
			asm.bind(miss);
			store(value);
			if (leaves.used) reopen(a, done);
			else asm.jump(done);
		});
	};
	/** Where an object with the layout that `proof` looks for has field `name`. */
	const provenField = (proof: number, name: string): number =>
		OBJECT_COMPACT_FIELDS_OFFSET + 8 * slotIn(ir.names[ir.b[proof]!]!, name);
	/**
	 * Has the object of a `Layout` in a register, or goes to `miss`. The first access by it
	 * has to end the proof there, as nothing else did.
	 */
	const openProven = (
		proof: number,
	): { cell: General; miss: Label; isFirst: boolean } => {
		const found = looked;
		looked = undefined;
		if (found !== undefined)
			return { cell: found.cell, miss: found.failed, isFirst: true };
		const miss = asm.label();
		const cell = readBoxed(proof, CELL);
		asm.branchZero64(cell, true, miss);
		return { cell, miss, isFirst: false };
	};
	/** Whether operation `index` goes by `proof`, which comes right before it. */
	const isAccessBy = (proof: number, index: number): boolean =>
		ir.a[index] === proof && takesCell(ir, index) && !isUnneeded(index);
	/** Stores a field `offset` bytes from the address in `cell`, which is what `proof` found. */
	const emitFieldStore = (
		stored: number,
		cell: General,
		offset: number,
		proof: number,
	): Label => {
		const value = readBoxed(stored, ARG3);
		const barrier = asm.label();
		const old = asm.label();
		const done = asm.label();
		requireNoMarking(barrier);
		asm.store64(value, cell, offset);
		if (mayBeHeap(stored)) {
			asm.load8(WORD, cell, HEAP_MARK_OFFSET);
			asm.branchTest32(WORD, HEAP_OLD, true, old);
		}
		asm.bind(done);
		later(() => {
			// With the `Layout` as what is open, the value of the object isn't read.
			const field = { offset };
			rememberStore(-1, value, stored, proof, barrier, old, done, cell, field, proof);
			asm.jump(done);
		});
		return done;
	};
	/**
	 * Has the address of an object that keeps slots for the names of a layout, or that of a vacant
	 * one instead of any other value, so that no access asks which it is.
	 */
	const emitKeptLayout = (index: number) => {
		const value = ir.a[index]!;
		const at = locationOf(index);
		const isTaken = index === ownLayout;
		const isReceived = !isTaken && isReceivedLayout(ir, index);
		const isOwn =
			at >= 0 && at < DOUBLE_BASE && !(isReceived && at === locationOf(value));
		// Nothing but what comes in registers is in one at the entry, and this one is free then.
		const to = isTaken ? CALLEE : isOwn ? at : CELL;
		const symbols = layoutSymbols(ir.names[ir.b[index]!]!);
		const failed = asm.label();
		const otherWord = asm.label();
		const look = (from: General, isObject: boolean, isTyped = false) => {
			if (!isObject)
				asm.branch64Constant(
					"lo",
					from,
					BigInt(Value.objectClass) << 48n,
					TAG,
					failing(value, from, failed, true),
				);
			asm.payload(to, from);
			if (!isTyped) asm.branchUnlessLayout(to, symbols, otherWord);
		};
		const found = asm.label();
		const done = asm.label();
		if (isTaken) {
			const unknown = asm.label();
			asm.branchNegative64(to, unknown);
			asm.bind(done);
			if (isOwn) asm.move64(at, to);
			else commitGeneral(index, to);
			laterAt(unknown, () => {
				look(readReceiver(index, to), false);
				asm.bind(found);
				asm.jump(done);
			});
		} else if (isReceived) {
			const unknown = asm.label();
			asm.loadFrame(to, receivedSlot);
			asm.branchNegative64(to, unknown);
			asm.bind(done);
			commitGeneral(index, to);
			laterAt(unknown, () => {
				look(readReceiver(index, T1), false);
				asm.bind(found);
				asm.storeFrame(to, receivedSlot);
				asm.jump(done);
			});
		} else if (ir.op[value] === Op.Cell) {
			const cell = readBoxed(value, to);
			asm.move64(to, cell);
			asm.branchUnlessLayout(to, symbols, otherWord);
			asm.bind(found);
			commitGeneral(index, to);
		} else {
			const isObject = boxedKindsHere(value) === Type.object;
			const typed = typedRead?.value === value ? typedRead : undefined;
			const other = typed?.other;
			typedRead = undefined;
			look(
				readBoxed(value, T1),
				isObject || typed?.isObject === true,
				typed !== undefined,
			);
			asm.bind(found);
			commitGeneral(index, to);
			if (other !== undefined)
				laterAt(other, () => {
					look(readBoxed(value, T1), isObject);
					asm.jump(found);
				});
		}
		laterAt(otherWord, () => {
			// An object keeps the slots when it gets a storage record, such as for numbered properties.
			if (asm.isUsed(otherWord)) asm.branchIfOnlyState(symbols, found);
			asm.bind(failed);
			asm.symbolAddress(to, VACANT_OBJECT);
			asm.jump(found);
		});
	};
	/**
	 * The type of field `name`, if the `Layout` right behind the read of it looks for just what
	 * that promises of the field. Then only a value from elsewhere needs a look.
	 */
	const typeBehind = (index: number, name: string): FieldType | undefined => {
		const proof = index + 1;
		if (ir.op[proof] !== Op.Layout || ir.c[proof] !== 2 || ir.a[proof] !== index) return;
		const type = fieldTypes(ir.names[ir.b[ir.a[index]!]!]!).get(name);
		return type?.id === layoutId(ir.names[ir.b[proof]!]!) && !isUnneeded(proof)
			? type
			: undefined;
	};
	/**
	 * Goes to `miss` with a value that the type of field `name` in `layout` leaves out, as
	 * nothing else looks at what is stored there. Clobbers T1 and TAG.
	 */
	const requireType = (layout: string, name: string, stored: number, miss: Label) => {
		const type = fieldTypes(layout).get(name);
		if (type === undefined) return;
		if (
			current.rep[stored] !== BOXED ||
			isConstant(ir.op[stored]!) ||
			(kindsHere(stored) & Type.object) === 0
		) {
			if (!type.isOptional) asm.jump(miss);
			return;
		}
		const made = ir.op[stored] === Op.Object ? ir.kept?.get(ir.a[stored]!) : undefined;
		if (made !== undefined && layoutId(made) === type.id) return;
		const from = readBoxed(stored, T1);
		const fine = asm.label();
		if (boxedKindsHere(stored) !== Type.object) {
			const other = type.isOptional ? fine : miss;
			asm.branch64Constant("lo", from, BigInt(Value.objectClass) << 48n, TAG, other);
		}
		asm.payload(T1, from);
		asm.branchUnlessLayout(T1, typeSymbols(type.id), miss);
		asm.bind(fine);
	};
	/** Finds a kept field whose integer update can share the presence test of the read and store. */
	const keptUpdateAt = (block: number, read: number, proof: number) => {
		if (current.loop !== undefined || instance !== undefined) return undefined;
		const end = ir.blockStart[block + 1]!;
		const afterLoad = read + 1;
		const converts = ir.op[afterLoad] === Op.ToNumber && ir.a[afterLoad] === read;
		const input = converts ? afterLoad : read;
		const delta = literalInt32(input + 1);
		const sum = input + 2;
		const store = sum + 1;
		if (
			store >= end ||
			delta === undefined ||
			delta < target.int32Immediates.min ||
			delta > target.immediates ||
			ir.op[sum] !== Op.Add ||
			ir.a[sum] !== input ||
			ir.b[sum] !== input + 1 ||
			(ir.op[store] !== Op.SetNamed && ir.op[store] !== Op.SetNamedSloppy) ||
			ir.a[store] !== proof ||
			ir.b[store] !== ir.b[read] ||
			ir.c[store] !== sum
		)
			return undefined;
		const { userStart, users } = analysis.uses;
		const { takerStart } = analysis.takers;
		const onlyUsedBy = (value: number, user: number) =>
			takerStart[value] === takerStart[value + 1] &&
			userStart[value + 1] === userStart[value]! + 1 &&
			users[userStart[value]!] === user;
		if (
			!onlyUsedBy(input, sum) ||
			!onlyUsedBy(sum, store) ||
			(converts && !onlyUsedBy(read, input))
		)
			return undefined;

		const layout = ir.names[ir.b[proof]!]!;
		const name = ir.names[ir.b[read]!]!;
		if (!writesBy(layout, name) || fieldTypes(layout).has(name)) return undefined;
		return { store, delta, done: asm.label() };
	};
	/** A store to a slot that its object keeps, which has a value when that is plain data. */
	const emitKeptWrite = (index: number, proof: number, stored: number) => {
		const layout = ir.names[ir.b[proof]!]!;
		const name = ir.names[ir.b[index]!]!;
		if (!writesBy(layout, name)) {
			emitNamedWrite(index, index, proof, stored, ir.op[index] === Op.SetNamed);
			return;
		}
		const cell = readBoxed(proof, CELL);
		const offset = provenField(proof, name);
		const miss = asm.label();
		requireType(layout, name, stored, miss);
		asm.load64(WORD, cell, offset);
		asm.branchZero64(WORD, true, miss);
		const done = emitFieldStore(stored, cell, offset, proof);
		laterAt(miss, () => {
			emitNamedWrite(index, index, proof, stored, ir.op[index] === Op.SetNamed);
			asm.jump(done);
		});
	};
	/** A store to a field of an object with a proven layout. */
	const emitProvenWrite = (index: number, proof: number, stored: number) => {
		if (isKeptLayout(ir.names[ir.b[proof]!]!)) {
			emitKeptWrite(index, proof, stored);
			return;
		}
		const { cell, miss, isFirst } = openProven(proof);
		const offset = provenField(proof, ir.names[ir.b[index]!]!);
		const done = emitFieldStore(stored, cell, offset, proof);
		laterAt(miss, () => {
			if (isFirst) endProof(proof);
			emitNamedWrite(index, index, proof, stored, ir.op[index] === Op.SetNamed);
			asm.jump(done);
		});
	};
	/** A store to a field that the `Fields` of its object found, in code that guesses. */
	const emitFieldWrite = (a: number, fields: number, slot: number, stored: number) => {
		const object = readBoxed(a, T2);
		const value = readBoxed(stored, ARG3);
		const cell = readBoxed(fields, CELL);
		const row = lengthWord(slot, LOADED);
		const barrier = asm.label();
		const old = asm.label();
		const done = asm.label();
		requireNoMarking(barrier);
		asm.storeIndexed64(value, cell, row);
		if (mayBeHeap(stored)) {
			asm.payload(WORD, object);
			asm.load8(WORD, WORD, HEAP_MARK_OFFSET);
			asm.branchTest32(WORD, HEAP_OLD, true, old);
		}
		asm.bind(done);
		later(() => {
			rememberStore(object, value, stored, a, barrier, old, done, cell, row);
			asm.jump(done);
		});
	};
	/**
	 * What the guard before a fast loop finds. Few families have one, and engines optimize a
	 * function again for each case that they meet late, so these don't share one with the
	 * operations that every family has.
	 */
	const emitFound = (index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		switch (op) {
			case Op.ViewBase: {
				const cell = current.loop === undefined ? CELL : T0;
				const word = current.loop === undefined ? WORD : T1;
				const size = current.loop === undefined ? LOADED : T2;
				if ((c & ViewTest.asks) !== 0) {
					// The version without guesses looks at the array for each access.
					if (!current.guesses && !endsItself(ir, index)) return;
					const other = asm.label();
					const known = asm.label();
					if (b === ARRAY_VIEW) {
						asm.takeClass(cell, readBoxed(a, T0), ARRAY_CLASS, other);
						asm.load32(size, cell, ARRAY_DENSE_COUNT_OFFSET);
						asm.load32(TAG, cell, ARRAY_FLAGS_OFFSET);
						asm.branchTest32(TAG, ARRAY_HOLEY_FLAG, true, other);
						asm.branchBit(size, 31, true, other);
						asm.load64(word, cell, ARRAY_ELEMENTS_OFFSET);
					} else {
						requireView(readBoxed(a, T0), a, b, other, cell, size);
						asm.load32(word, cell, TYPED_ARRAY_BYTE_OFFSET);
						asm.add64Index(word, TAG, word);
					}
					asm.bind(known);
					// Before the length, whose own place can be WORD.
					commitGeneral(index, word);
					// The `ViewLength` right behind it.
					integerResult(index + 1, TypedArrayKind.int32, size);
					laterAt(other, () => {
						asm.zero(size);
						// Nothing reads there, but an exit moves the address like any value.
						asm.zero(word);
						asm.jump(known);
					});
					return;
				}
				asm.payload(cell, readBoxed(a, T0));
				if (b === ARRAY_VIEW) {
					asm.load64(WORD, CELL, ARRAY_ELEMENTS_OFFSET);
					commitGeneral(index, WORD);
					return;
				}
				if (b === STRING_VIEW) {
					const slice = asm.label();
					const wide = asm.label();
					const known = asm.label();
					const latin1 = 1 << STRING_LATIN1_BIT;
					const loadStorage = () => asm.load32(ROW, CELL, STRING_FLAGS_OFFSET);
					const loadUnits = () => {
						asm.lowBits32(ROW, ROW, 3);
						asm.embeddedOrPointer(
							WORD,
							CELL,
							STRING_UNITS_OFFSET,
							ROW,
							STRING_INLINE_STORAGE,
							LOADED,
						);
					};
					loadStorage();
					asm.branchTest32(ROW, STRING_INDIRECT_STORAGE, true, slice);
					asm.branchTest32(ROW, latin1, false, wide);
					loadUnits();
					asm.bind(known);
					commitGeneral(index, WORD);
					laterAt(wide, () => {
						loadUnits();
						asm.constant64(T1, 1n << BigInt(WIDE_UNITS_BIT));
						asm.add64(WORD, WORD, T1);
						asm.jump(known);
					});
					laterAt(slice, () => {
						const both = asm.label();
						asm.load32(T1, CELL, STRING_SLICE_START_OFFSET);
						asm.load64(CELL, CELL, STRING_PARENT_OFFSET);
						loadStorage();
						asm.branchTest32(ROW, latin1, true, asm.near(both));
						asm.constant64(T0, 1n << BigInt(WIDE_UNITS_BIT));
						asm.add64(T0, T0, T1);
						asm.add64(T1, T1, T0);
						asm.bind(both);
						loadUnits();
						asm.add64(WORD, WORD, T1);
						asm.jump(known);
					});
					return;
				}
				asm.load64(
					word,
					cell,
					b === DATA_VIEW ? DATA_VIEW_BUFFER_OFFSET : TYPED_ARRAY_BUFFER_OFFSET,
				);
				asm.load32(
					size,
					cell,
					b === DATA_VIEW ? DATA_VIEW_BYTE_OFFSET : TYPED_ARRAY_BYTE_OFFSET,
				);
				asm.load64(word, word, ARRAY_BUFFER_DATA_OFFSET);
				asm.add64Index(word, word, size);
				commitGeneral(index, word);
				return;
			}
			case Op.SiteShape: {
				const from =
					a === 1 ? SITE_CACHE_OFFSET + CACHE_SHAPE_OFFSET : SITE_OWN_SHAPE_OFFSET;
				const { row, at } = siteRow(sites.state.get(index)! + from, 0);
				asm.load64(WORD, row, at);
				if (a !== 1) asm.and64Constant(WORD, WORD, ShapeWord.layout);
				else {
					const none = asm.label();
					asm.branchZero64(WORD, true, asm.near(none));
					asm.load16(TAG, WORD, SHAPE_LAYOUT_OFFSET);
					asm.add64Shifted(WORD, WORD, TAG, OBJECT_LAYOUT_SHIFT);
					asm.bind(none);
				}
				commitGeneral(index, WORD);
				return;
			}
			case Op.SiteMethod: {
				const none = asm.label();
				const known = asm.label();
				const shape = readBoxed(c, T0);
				// What a change to the prototypes clears, however many of them the read passed.
				const { row, at } = siteRow(
					sites.state.get(index)! + SITE_CACHE_OFFSET,
					CACHE_MODE_OFFSET,
				);
				asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
				asm.branch32Immediate("ne", TAG, CACHE_MODE_INHERITED_VALUE, none);
				asm.load8(TAG, row, at + CACHE_POLY_COUNT_OFFSET);
				asm.branchZero32(TAG, true, none);
				asm.and64Constant(LOADED, shape, ShapeWord.address);
				asm.branch64At("ne", LOADED, row, at + CACHE_SHAPE_OFFSET, TAG, none);
				asm.load64(LOADED, row, at + CACHE_VALUE_OFFSET);
				openCallee(LOADED, a, none);
				asm.branch32("ne", TAG, T2, none);
				asm.bind(known);
				resultBoxed(index, LOADED);
				laterAt(none, () => {
					asm.constant64(LOADED, Value.undefined);
					asm.jump(known);
				});
				return;
			}
			case Op.SiteGetter: {
				// The test behind it asks the site itself.
				if (body.fused[index] === 1) return;
				const none = asm.label();
				const known = asm.label();
				loadGetter(index, none);
				asm.bind(known);
				resultBoxed(index, LOADED);
				laterAt(none, () => {
					asm.constant64(LOADED, Value.undefined);
					asm.jump(known);
				});
				return;
			}
			case Op.ProvenRead: {
				const at = locationOf(index);
				const to = at >= 0 && at < DOUBLE_BASE ? at : ROW;
				if (ir.op[a] !== Op.Layout) {
					asm.constant64(to, Value.empty);
					resultBoxed(index, to);
					return;
				}
				const isKept = isKeptLayout(ir.names[ir.b[a]!]!);
				const { cell, miss, isFirst } = isKept
					? { cell: readBoxed(a, CELL), miss: asm.label(), isFirst: false }
					: openProven(a);
				const done = asm.label();
				asm.load64(to, cell, provenField(a, ir.names[b]!));
				if (isKept) asm.branchZero64(to, true, miss);
				asm.bind(done);
				resultBoxed(index, to);
				laterAt(miss, () => {
					if (isFirst) endProof(a);
					asm.constant64(to, Value.empty);
					asm.jump(done);
				});
				return;
			}
			case Op.SiteTurn: {
				const other = asm.label();
				const known = asm.label();
				requireCell(CELL, readBoxed(a, T1), heapType.object, other, a);
				const { row, at } = siteRow(
					sites.state.get(index)! + SITE_CACHE_OFFSET,
					CACHE_MODE_OFFSET,
				);
				asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
				asm.load64(T0, row, at + CACHE_SHAPE_OFFSET);
				if (c === FieldAccess.stores) {
					const adds = asm.label();
					const learns = asm.label();
					asm.branch32Immediate("eq", TAG, CACHE_MODE_TRANSITION, asm.near(adds));
					asm.branch32Immediate("ne", TAG, CACHE_MODE_TYPED_TRANSITION, asm.near(learns));
					asm.bind(adds);
					asm.load64(T1, CELL, OBJECT_SHAPE_OFFSET);
					asm.and64Constant(T1, T1, ShapeWord.state);
					asm.branch64("ne", T0, T1, other);
					asm.load64(T1, CELL, HEAP_TYPE_OFFSET);
					const extensible = Math.log2(OBJECT_EXTENSIBLE_FLAG) + 8 * OBJECT_FLAGS_OFFSET;
					asm.branchBit(T1, extensible, false, other);
					asm.constant64(LOADED, Value.true);
					asm.load64(T1, CELL, OBJECT_PROTOTYPE_OFFSET);
					for (const offset of [
						CACHE_OBJECT_OFFSET,
						CACHE_PROTOTYPES_OFFSET,
						CACHE_PROTOTYPES_OFFSET + KEY_SIZE,
					])
						asm.branch64At("eq", T1, row, at + offset, TAG, asm.near(known));
					asm.jump(other);
					asm.bind(learns);
				}
				asm.branchZero64(T0, false, other);
				asm.branchZero32(TAG, false, other);
				stateAddress(ROW, sites.turns.get(index)!);
				asm.load64(LOADED, ROW, 0);
				asm.add32Immediate(LOADED, LOADED, 1);
				asm.store64(LOADED, ROW, 0);
				asm.boxInt32(LOADED, LOADED);
				asm.bind(known);
				resultBoxed(index, LOADED);
				laterAt(other, () => {
					asm.constant64(LOADED, Value.undefined);
					asm.jump(known);
				});
				return;
			}
			case Op.SiteKept: {
				const no = asm.label();
				const yes = asm.label();
				const known = asm.label();
				const turn = readBoxed(c, T1);
				asm.branch64Constant("eq", turn, Value.true, TAG, asm.near(yes));
				stateAddress(ROW, sites.turns.get(c)!);
				asm.load64(LOADED, ROW, 0);
				asm.boxInt32(LOADED, LOADED);
				asm.branch64("ne", LOADED, turn, no);
				requireCell(CELL, readBoxed(a, T1), heapType.object, no, a);
				const { row, at } = siteRow(
					sites.state.get(index)! + SITE_CACHE_OFFSET,
					CACHE_MODE_OFFSET,
				);
				asm.load8(TAG, row, at + CACHE_MODE_OFFSET);
				asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
				if (ir.c[c] === FieldAccess.stores) {
					const adds = asm.label();
					asm.branch32Immediate("eq", TAG, CACHE_MODE_TRANSITION, asm.near(adds));
					asm.branch32Immediate("ne", TAG, CACHE_MODE_TYPED_TRANSITION, no);
					asm.bind(adds);
					asm.load64(T1, row, at + CACHE_CHILD_OFFSET);
					asm.and64Constant(T1, T1, ShapeWord.address);
				} else {
					asm.branch32Immediate("ne", TAG, CACHE_MODE_INHERITED_VALUE, no);
					asm.load8(TAG, row, at + CACHE_POLY_COUNT_OFFSET);
					asm.branchZero32(TAG, true, no);
					asm.load64(T1, row, at + CACHE_SHAPE_OFFSET);
				}
				asm.and64Constant(T0, T0, ShapeWord.address);
				asm.branch64("ne", T0, T1, no);
				asm.bind(yes);
				asm.constant64(LOADED, Value.true);
				asm.bind(known);
				resultBoxed(index, LOADED);
				laterAt(no, () => {
					asm.constant64(LOADED, Value.false);
					asm.jump(known);
				});
				return;
			}
			case Op.MethodHeld: {
				const to = defGeneral(index);
				if (ir.op[a] === Op.Undefined) asm.zero(to);
				else readInto(to, a);
				commitGeneral(index, to);
				return;
			}
			case Op.HeldMethod: {
				const to = defGeneral(index);
				readInto(to, a);
				commitGeneral(index, to);
				return;
			}
			case Op.MethodHome: {
				const from = SITE_CACHE_OFFSET + CACHE_PROTO_OFFSET;
				const { row, at } = siteRow(sites.state.get(a)! + from, 0);
				asm.load64(ROW, row, at);
				commitGeneral(index, ROW);
				return;
			}
			case Op.FieldSlot: {
				const none = asm.label();
				const known = asm.label();
				const shape = readBoxed(a, T0);
				// The cache of a site counts the other shapes that its reads met.
				const others = SITE_CACHE_OFFSET + CACHE_POLY_COUNT_OFFSET;
				if (several.has(a)) {
					const other = asm.label();
					const { row, at } = siteRow(sites.state.get(index)! + SITE_OWN_SHAPE_OFFSET, 8);
					asm.loadPair64(WORD, LOADED, row, at);
					asm.and64Constant(WORD, WORD, ShapeWord.layout);
					asm.branch64("ne", WORD, shape, other);
					asm.bind(known);
					integerResult(index, TypedArrayKind.int32);
					laterAt(other, () => {
						asm.and64Constant(T0, shape, ShapeWord.address);
						asm.zero(LOADED);
						// A site that found nothing yet has no shape either, and would match.
						asm.branchZero64(T0, true, known);
						stateAddress(ROW, sites.state.get(index)!);
						callBody("siteSlot");
						asm.move64(LOADED, ROW);
						asm.jump(known);
					});
					return;
				}
				const { row, at } = siteRow(sites.state.get(index)!, others);
				asm.load8(TAG, row, at + others);
				// The site that told the shape has the slot for that one.
				if (ir.a[a] === 0 && sites.state.get(a) === sites.state.get(index))
					asm.load64(LOADED, row, at + SITE_OWN_SHAPE_OFFSET + 8);
				else {
					asm.loadPair64(WORD, LOADED, row, at + SITE_OWN_SHAPE_OFFSET);
					asm.and64Constant(WORD, WORD, ShapeWord.layout);
					asm.branch64("ne", WORD, shape, asm.near(none));
				}
				asm.branchZero32(TAG, true, asm.near(known));
				asm.bind(none);
				asm.zero(LOADED);
				asm.bind(known);
				integerResult(index, TypedArrayKind.int32);
				return;
			}
			case Op.Fields: {
				// The version without guesses reads through the object, as it always did.
				if (!current.guesses) return;
				const miss = asm.label();
				openObject(readBoxed(a, T1), miss, a);
				const slots = several.get(b);
				const other = slots === undefined ? miss : asm.label();
				const again = asm.label();
				if (slots !== undefined) asm.bind(again);
				const shape = readBoxed(b, WORD);
				const stores = (c & FieldsTest.stores) !== 0;
				if ((c & FieldsTest.inCell) === 0) fieldsInCell(shape, stores, miss, other);
				else asm.branch64("ne", T0, shape, miss);
				const known = asm.label();
				if ((c & FieldsTest.asks) !== 0) asm.bind(known);
				commitGeneral(index, CELL);
				if (slots !== undefined)
					laterAt(other, () => {
						asm.and64Constant(T0, T0, ShapeWord.address);
						for (const slot of slots) {
							stateAddress(ROW, sites.state.get(slot)!);
							callBody("siteSlot");
							// The version without guesses has no use for the slots taken so far.
							asm.branchZero32(ROW, true, miss);
							asm.move64(LOADED, ROW);
							integerResult(slot, TypedArrayKind.int32);
						}
						asm.load64(T0, CELL, OBJECT_SHAPE_OFFSET);
						asm.and64Constant(LOADED, T0, ShapeWord.layout);
						commitGeneral(b, LOADED);
						asm.jump(again);
					});
				laterAt(miss, () => {
					// An exit moves the result like any value, so it has to be a word of this code,
					// though the version without guesses never reads it.
					asm.zero(CELL);
					if ((c & FieldsTest.asks) !== 0) asm.jump(known);
					else exitTo(generic, index, CELL);
				});
				return;
			}
			case Op.ViewLength: {
				const cell = current.loop === undefined ? CELL : T0;
				const size = current.loop === undefined ? LOADED : T2;
				if ((c & ViewTest.asks) !== 0) {
					if (current.guesses || endsItself(ir, index)) return;
					asm.zero(size);
					integerResult(index, TypedArrayKind.int32, size);
					return;
				}
				asm.payload(cell, readBoxed(a, T0));
				asm.load32(
					size,
					cell,
					b === ARRAY_VIEW
						? ARRAY_DENSE_COUNT_OFFSET
						: b === DATA_VIEW
							? DATA_VIEW_LENGTH_OFFSET
							: b === STRING_VIEW
								? STRING_LENGTH_OFFSET
								: TYPED_ARRAY_LENGTH_OFFSET,
				);
				if ((c & ViewTest.holes) !== 0) {
					const whole = asm.label();
					asm.load32(TAG, cell, ARRAY_FLAGS_OFFSET);
					asm.branchTest32(TAG, ARRAY_HOLEY_FLAG, false, asm.near(whole));
					asm.zero(size);
					asm.bind(whole);
				}
				integerResult(index, TypedArrayKind.int32, size);
				return;
			}
		}
	};
	/** Emits an operation on the properties of an object. */
	/** The callee that code behind a read of a fixed object expects it to give. */
	const expectedOfFixed = new Map<number, number>();
	/**
	 * What the `GetNamed` at `index` gives, from the row at `row` when that has its object. The
	 * row has none that gives another function than a guard right behind the read expects.
	 */
	const emitFixedRead = (block: number, index: number, row: number) => {
		const object = readReceiver(ir.a[index]!, T1);
		const miss = asm.label();
		const done = asm.label();
		const at = locationOf(index);
		const free = at >= 0 && at < DOUBLE_BASE && at !== object;
		const to = free ? at : LOADED;
		const found = siteRow(row + SITE_CACHE_OFFSET, 8);
		asm.loadPair64(T0, to, found.row, found.at);
		asm.branch64("ne", T0, object, miss);
		resultBoxed(index, to);
		// With realms the entry of its code doesn't tell a callee.
		const calls = !realms && calledMembers.has(index);
		const call = calls ? callBehind(index) : -1;
		const test = calls && call < 0 ? testBehind(index) : -1;
		if (call >= 0) {
			expectedOfFixed.set(index, ir.a[call]!);
			checkedCall = { call, unchecked: done, remembers: asm.label() };
		} else if (test >= 0) {
			expectedOfFixed.set(index, ir.a[test]!);
			checkedTest = { test, unchecked: done, remembers: asm.label() };
		} else asm.bind(done);
		laterAt(miss, () => {
			emitProperty(block, index, true);
			asm.jump(done);
		});
	};

	/**
	 * With `proofMissed` it is for an object that hasn't the layout that its `Layout` asks for,
	 * or for another one than its row for a fixed object has.
	 */
	const emitProperty = (
		block: number,
		index: number,
		proofMissed = false,
		projected?: { receiver: number; name: number },
	) => {
		const op = projected ? Op.GetNamed : ir.op[index]!;
		const a = projected?.receiver ?? ir.a[index]!;
		const b = projected?.name ?? ir.b[index]!;
		const c = projected ? 0 : ir.c[index]!;
		switch (op) {
			case Op.FieldRead:
			case Op.KeptRead:
			case Op.LengthRead:
			case Op.MethodRead:
			case Op.AccessorRead:
			case Op.GetNamed: {
				if (op === Op.AccessorRead && current.guesses) {
					asm.constant64(LOADED, Value.empty);
					resultBoxed(index, LOADED);
					return;
				}
				if (op === Op.MethodRead && current.guesses) {
					// The `Fields` are of an object that has them in itself, so they count from there.
					const [fields, home, method] = ir.operands.subarray(b, b + c);
					const miss = asm.label();
					asm.branch64At(
						"ne",
						readBoxed(home!, T0),
						readBoxed(fields!, CELL),
						OBJECT_PROTOTYPE_OFFSET,
						TAG,
						miss,
					);
					laterAt(miss, () => {
						siteAddress(ARG2, sites.offsets.get(method!)!);
						stateAddress(ARG3, sites.state.get(method!)!);
						callHelper(HELPERS.getNamed, (to) => readInto(to, a));
						checkException();
						exitTo(generic, index, RET);
					});
					return;
				}
				if (op === Op.FieldRead && current.guesses) {
					// The `Fields` are of an object with the shape that has the name at this slot.
					const at = locationOf(index);
					const to = at >= 0 && at < DOUBLE_BASE ? at : WORD;
					asm.loadIndexed64(to, readBoxed(b, WORD), lengthWord(c, LOADED));
					resultBoxed(index, to);
					return;
				}
				if (op === Op.LengthRead && current.guesses) {
					// The guard found the intrinsic getter, and nothing ran since that changes it.
					const found = ir.c[index]!;
					if (isOnlyLimit(index)) return;
					if (current.rep[found] === INT32) {
						const compared = comparisonOfLength(index);
						if (compared !== undefined) {
							branchOnLength(compared, branchTargets(compared.test + 1), found);
							return;
						}
					}
					move(
						{ value: found, at: locationOf(found), rep: current.rep[found]! },
						{ value: index, at: locationOf(index), rep: current.rep[index]! },
					);
					return;
				}
				if (
					op === Op.GetNamed &&
					ir.op[a] === Op.Layout &&
					!proofMissed &&
					isKeptLayout(ir.names[ir.b[a]!]!)
				) {
					shared.named.sites++;
					const cell = readBoxed(a, CELL);
					const vacant = asm.label();
					const done = asm.label();
					const at = locationOf(index);
					// A vacant slot has the receiver asked, whose register the result may take over. That
					// of `this` is in the frame as well.
					const receiver = receiverOf(ir, a);
					const free =
						at >= 0 &&
						at < DOUBLE_BASE &&
						(ir.op[receiver] === Op.This || at !== locationOf(receiver));
					const to = free ? at : ROW;
					const type = typeBehind(index, ir.names[b]!);
					const other = type === undefined ? undefined : asm.label();
					const update = type === undefined ? keptUpdateAt(block, index, a) : undefined;
					const slot = provenField(a, ir.names[b]!);
					asm.load64(to, cell, slot);
					const offset = asm.offset;
					const recheck = free && update === undefined;
					if (recheck) asm.bind(done);
					asm.branchZero64(to, true, vacant);
					if (update !== undefined) {
						const slow = asm.label();
						asm.branchInt32(to, false, slow);
						asm.add32Immediate(LOADED, to, update.delta, slow);
						asm.tagInt32(LOADED, LOADED);
						// The old word gives the marker no edge to retain and the new word creates none.
						asm.store64(LOADED, cell, slot);
						asm.jump(update.done);
						asm.bind(slow);
						keptUpdate = update;
					}
					if (recheck)
						ruledOut = {
							value: index,
							offset,
							end: asm.offset,
							found: vacant,
							isNullish: false,
						};
					resultBoxed(index, to);
					if (!recheck) asm.bind(done);
					laterAt(vacant, () => {
						emitProperty(block, index, true);
						if (recheck && other === undefined) {
							// The runtime can have put +0 there as a double, whose word is that of a vacant
							// slot: the test at `done` would send it back here for ever.
							asm.branchZero64(to, false, done);
							asm.constant64(to, Value.int32Tag);
						}
						asm.jump(other ?? done);
					});
					if (other !== undefined)
						typedRead = { value: index, other, isObject: type?.isOptional === false };
					return;
				}
				if (op === Op.GetNamed && !projected && readsInRegExpCall(index)) {
					readByRegExpCall = index;
					if (exitRoots !== undefined) {
						asm.constant64(LOADED, Value.empty);
						resultBoxed(index, LOADED);
					}
					return;
				}
				if (op === Op.KeptRead && current.guesses) {
					if (locationOf(index) !== NO_LOCATION)
						move(
							{ value: c, at: locationOf(c), rep: current.rep[c]! },
							{ value: index, at: locationOf(index), rep: current.rep[index]! },
						);
					return;
				}
				if (op === Op.GetNamed && ir.op[a] === Op.Layout && !proofMissed) {
					shared.named.sites++;
					const { cell, miss, isFirst } = openProven(a);
					const done = asm.label();
					const at = locationOf(index);
					const to = at >= 0 && at < DOUBLE_BASE ? at : ROW;
					asm.load64(to, cell, provenField(a, ir.names[b]!));
					resultBoxed(index, to);
					asm.bind(done);
					laterAt(miss, () => {
						if (isFirst) endProof(a);
						emitProperty(block, index, true);
						asm.jump(done);
					});
					return;
				}
				if (op === Op.GetNamed && !projected && readsInCall(index)) {
					readByCall = index;
					if (exitRoots !== undefined) {
						asm.constant64(LOADED, Value.empty);
						resultBoxed(index, LOADED);
					}
					return;
				}
				const fixed = op === Op.GetNamed ? sites.fixed.get(index) : undefined;
				if (fixed !== undefined && !proofMissed && !findsKnownMethod(index)) {
					shared.named.sites++;
					emitFixedRead(block, index, fixed);
					return;
				}
				// In the others that column has what a guard found, not a hint.
				const given = op === Op.GetNamed ? c : 0;
				// A `FieldRead` has the name and the site of its slot, and a `MethodRead` those of its method.
				const named =
					op === Op.FieldRead ? c : op === Op.MethodRead ? ir.operands[b + 2]! : index;
				const receiver = receiverOf(ir, a);
				// Its only named reads are of the length.
				if (isNeverBuilt(receiver)) {
					asm.loadFrame(LOADED, argcSlot);
					const compared = comparisonOfLength(index);
					if (compared !== undefined) {
						branchOnLength(compared, branchTargets(compared.test + 1));
						return;
					}
					asm.boxInt32(LOADED, LOADED);
					resultBoxed(index, LOADED);
					return;
				}
				const stringMethod = stringReads.has(index);
				if (stringMethod && boxedKindsHere(receiver) === Type.string) {
					resultBoxed(index, readReceiver(a, T1));
					return;
				}
				const siteOffset = sites.offsets.get(named)!;
				const stateOffset = sites.state.get(named)!;
				const held = stillOpen()?.object === a ? opened : undefined;
				const leaves: Opened = { object: a, at: -1, used: false };
				const name = ir.names[projected?.name ?? ir.b[named]!]!;
				const isKnown = findsKnownMethod(index);
				const scriptMethod =
					(name === "length" || ARRAY_MUTATORS.has(name)) &&
					expectedMethod(index) !== undefined;
				const measuresLength = name === "length" && !scriptMethod;
				const methodOf =
					isKnown || scriptMethod
						? -1
						: ARRAY_MUTATORS.has(name)
							? heapType.array
							: dataViewMethod(name) !== undefined
								? heapType.dataView
								: current.guesses &&
									  calledMembers.has(index) &&
									  (name === "toString" || bufferIntegerRead(name) !== undefined) &&
									  expectedView(ir, receiver) === TypedArrayKind.uint8
									? heapType.typedArray
									: -1;
				const builtinMember = ir.op[receiver] === Op.Global;
				const specialized =
					given >= 0 && (methodOf >= 0 || builtinMember || measuresLength);
				// Whether the read starts at the shape of what its `Cell` found, without the value.
				const fromCell =
					ir.op[a] === Op.Cell &&
					!isKnown &&
					given >= 0 &&
					!specialized &&
					!argumentsIn.of.has(receiver);
				const object = fromCell ? CELL : readReceiver(a, T1);
				const miss = asm.label();
				const done = asm.label();
				let fused = false;
				if (stringMethod && mayBeString(receiver)) {
					const text = asm.label();
					asm.branchClass(object, STRING_CLASS, true, text);
					laterAt(text, () => {
						resultBoxed(index, object);
						if (!leaves.used) asm.jump(done);
						else if (receiver !== a) reopen(a, done);
						else {
							openNothing();
							asm.jump(done);
						}
					});
				}
				if (argumentsIn.of.has(receiver)) {
					const materialized = asm.label();
					asm.branch64Constant("ne", object, Value.undefined, TAG, materialized);
					asm.loadFrame(LOADED, argcSlot);
					const { object: isObject } = argumentsIn.of.get(receiver)!;
					if (isObject === undefined && ir.a[receiver] !== 0) {
						asm.constant32(TAG, ir.a[receiver]!);
						asm.sub32OrZero(LOADED, LOADED, TAG);
					}
					asm.boxInt32(LOADED, LOADED);
					resultBoxed(index, LOADED);
					asm.jump(done);
					asm.bind(materialized);
				}
				if (current.guesses && readsViewLength(ir, index)) {
					emitCachedViewLength(index, object, stateOffset, miss);
					integerResult(index, TypedArrayKind.int32);
					asm.bind(done);
					laterAt(miss, () => {
						siteAddress(ARG2, siteOffset);
						stateAddress(ARG3, stateOffset);
						callHelper(HELPERS.getNamed, (to) => readReceiverInto(to, a));
						guessedResult(index);
						asm.jump(done);
					});
					return;
				}
				// The register that has the object once it is open.
				let cell: General = CELL;
				// What a read that starts at a `Cell` left open isn't in CELL for one that doesn't.
				const open = () => {
					if (fromCell) cell = openCellUnless(held, a);
					else openUnless(receiver === a ? held : undefined, object, miss, receiver);
				};
				const loadOwnField = (fallback: number, answered = done) => {
					const unlike = asm.label();
					expectedField(stateOffset, unlike);
					const at = locationOf(index);
					const to = at >= 0 && at < DOUBLE_BASE ? at : ROW;
					asm.loadIndexed64(to, cell, ROW, true);
					resultBoxed(index, to);
					laterAt(unlike, () => {
						if (cell !== CELL) asm.move64(CELL, cell);
						readOtherShape(index, stateOffset, fallback, answered);
					});
				};
				let leavesOpen = false;
				if (given < 0) {
					branchUnlessAsMade(receiver, object, miss);
					const to = defGeneral(index);
					asm.constant64(to, Value.int32Tag | BigInt(~given));
					resultBoxed(index, to);
				} else if (methodOf >= 0) {
					if (methodOf === heapType.array)
						emitCachedArrayMethod(receiver, object, stateOffset, miss);
					else if (methodOf === heapType.typedArray)
						emitCachedViewMethod(receiver, object, stateOffset, miss);
					else emitCachedMethod(receiver, object, methodOf, stateOffset, miss);
					resultBoxed(index, LOADED);
				} else if (builtinMember) {
					emitCachedBuiltinMember(receiver, object, stateOffset, miss);
					resultBoxed(index, LOADED);
				} else if (measuresLength) {
					// A string's length is its own property, which no prototype can shadow.
					const string = boxedKindsHere(receiver) === Type.string;
					const viewFirst = !string && likelyView(ir, index) >= 0;
					// Where nothing says that there is a typed array, only a loop makes up for the code
					// that its length takes.
					const view =
						!string && !viewFirst && analysis.repeats[block] === 1 ? asm.label() : miss;
					const measured = asm.label();
					// Only an Array can have a length that is no int32.
					const loadArrayLength = () => {
						asm.load32(LOADED, CELL, ARRAY_LENGTH_OFFSET);
						asm.branchBit(LOADED, 31, true, miss);
					};
					const measure = () => {
						if (!mayBeString(receiver)) {
							arrayReceiver(receiver, object, view);
							loadArrayLength();
						} else if ((isLikelyString ??= likelyStrings(ir))(receiver)) {
							const array = asm.label();
							asm.takeClass(CELL, object, STRING_CLASS, failing(receiver, object, array));
							asm.load32(LOADED, CELL, STRING_LENGTH_OFFSET);
							laterAt(array, () => {
								arrayReceiver(receiver, object, view, STRING_CLASS);
								loadArrayLength();
								asm.jump(measured);
							});
						} else {
							const other = asm.label();
							arrayReceiver(receiver, object, other);
							loadArrayLength();
							laterAt(other, () => {
								asm.branchMissedClass(ARRAY_CLASS, STRING_CLASS, false, view);
								asm.payload(CELL, object);
								asm.load32(LOADED, CELL, STRING_LENGTH_OFFSET);
								asm.jump(measured);
							});
						}
					};
					if (string) {
						asm.payload(CELL, object);
						asm.load32(LOADED, CELL, STRING_LENGTH_OFFSET);
					} else if (viewFirst) {
						const other = asm.label();
						emitCachedViewLength(index, object, stateOffset, other);
						laterAt(other, () => {
							measure();
							asm.jump(measured);
						});
					} else measure();
					asm.bind(measured);
					const compared = comparisonOfLength(index);
					if (compared !== undefined) {
						const { test } = compared;
						const targets = branchTargets(test + 1);
						fused = true;
						branchOnLength(compared, targets);
						laterAt(done, () => {
							site = test;
							emitComparison(test, { ...targets, next: undefined });
						});
					} else {
						integerResult(index, TypedArrayKind.int32);
					}
					if (view !== miss)
						laterAt(view, () => {
							emitCachedViewLength(index, object, stateOffset, miss);
							integerResult(index, TypedArrayKind.int32);
							asm.jump(done);
						});
				} else if (arrayReads.has(index) || viewReads.has(index)) {
					const other = asm.label();
					if (viewReads.has(index)) {
						requireCell(CELL, object, heapType.dataView, other, receiver);
						requirePrototype("dataViewPrototype", other);
					} else {
						arrayReceiver(receiver, object, other);
						requireArrayPrototype(other);
					}
					const texts = textsBeforeMutation(index);
					if (texts === undefined || exitRoots !== undefined) {
						asm.constant64(LOADED, Value.empty);
						resultBoxed(index, LOADED);
					}
					if (texts !== undefined) {
						fused = true;
						checkedMutation = { end: asm.offset, unchecked: done, texts };
					}
					laterAt(other, () => {
						const own = asm.label();
						openObject(object, miss, receiver);
						inheritedResult(index, stateOffset, own);
						asm.jump(done);
						asm.bind(own);
						loadOwnField(miss);
						asm.jump(done);
					});
				} else if (collectionReads.has(index) && current.loop === undefined) {
					// A loop keeps the code below, which goes straight to the shapes that it met.
					asm.move64(CELL, object);
					stateAddress(ROW, stateOffset);
					callBody(collectionReads.get(index)!.read);
					asm.branchZero64(ROW, true, miss);
					resultBoxed(index, LOADED);
				} else if (calledMembers.has(index) || scriptMethod) {
					// Most methods are on the prototype.
					const other = asm.label();
					const own = asm.label();
					const usual = USUAL_RECEIVERS.get(name);
					const isPlain = usual === undefined && op === Op.GetNamed;
					const method = isPlain ? expectedMethod(index) : undefined;
					const ownFirst = method?.own === true;
					const records =
						!fromCell &&
						method !== undefined &&
						!isArrayIndex(name) &&
						(name === "length" ||
							inputs.receiverMethods?.includes(method.symbol) === true);
					// What a layout doesn't have is read out of line, where no call follows.
					const merges = isPlain && !ownFirst && !proofMissed;
					const call = merges ? callBehind(index) : -1;
					const test = merges && call < 0 ? testBehind(index) : -1;
					open();
					if (name === "length" && scriptMethod) {
						asm.load8(TAG, cell, HEAP_TYPE_OFFSET);
						asm.branch32Immediate("ne", TAG, heapType.object, miss);
					}
					if (ownFirst) loadOwnField(miss);
					else if (test >= 0) {
						fused = true;
						checkedTest = { test, unchecked: done, remembers: asm.label() };
						const { row, at } = rowOfPrototype(
							"complemented",
							stateOffset,
							other,
							cell,
							records,
						);
						if (exitRoots !== undefined || !onlyOthersRead(index, test)) {
							loadResult(index, row, at + CACHE_VALUE_OFFSET);
						}
					} else if (call >= 0) {
						fused = true;
						const remembers = asm.label();
						checkedCall = { call, unchecked: done, remembers };
						const callee = ir.callees[ir.a[call]!]!;
						const { row, at } = rowOfPrototype(
							"complemented",
							stateOffset,
							other,
							cell,
							records,
						);
						// Otherwise nothing asks for the function before the frame of the callee.
						if (
							exitRoots !== undefined ||
							callee.kind !== "symbol" ||
							calledSignature(ir, call) !== undefined ||
							callee.direct?.environment !== false
						) {
							loadResult(index, row, at + CACHE_VALUE_OFFSET);
						}
					} else {
						inheritedResult(
							index,
							stateOffset,
							usual === undefined ? own : other,
							usual,
							cell,
						);
					}
					const checks = checkedCall ?? checkedTest;
					if (checks !== undefined) {
						const { remembers } = checks;
						// An own function misses the row each time, and one of the prototype once.
						laterAt(other, () => {
							loadOwnField(miss, remembers);
							asm.jump(done);
						});
					} else if (usual !== undefined)
						laterAt(other, () => {
							inheritedResult(index, stateOffset, own, undefined, cell);
							asm.jump(done);
						});
					laterAt(own, () => {
						loadOwnField(miss);
						asm.jump(done);
					});
				} else {
					open();
					if (op === Op.GetNamed && inputs.inheritedReads?.includes(name)) {
						const own = asm.label();
						inheritedResult(index, stateOffset, own, undefined, cell);
						laterAt(own, () => {
							loadOwnField(miss);
							asm.jump(done);
						});
					} else loadOwnField(miss);
					leavesOpen = !argumentsIn.of.has(receiver);
				}
				if (!fused) asm.bind(done);
				if (leavesOpen) {
					leaves.at = asm.offset;
					opened = leaves;
				}
				if (!proofMissed) shared.named.sites++;
				laterAt(miss, () => {
					if (specialized) {
						const fallback = asm.label();
						openObject(object, fallback, receiver);
						loadOwnField(fallback);
						asm.jump(done);
						asm.bind(fallback);
					}
					const firstArg: FirstArgument = (to) => readReceiverInto(to, a);
					if (fixed !== undefined && proofMissed) {
						siteAddress(ARG2, siteOffset);
						stateAddress(ARG3, stateOffset);
						const callee = expectedOfFixed.get(index);
						if (callee === undefined) asm.constant64(ARG4, 0n);
						else asm.symbolAddress(ARG4, inputs.entry(callee));
						callHelper(HELPERS.getFixed, firstArg);
						helperResult();
					} else if (isShared(shared.named)) {
						const row = siteOffset / NAME_SIZE;
						if (row * SITE_SIZE !== stateOffset)
							throw new Error(`${ir.name}: v${index} has no site at its name's row`);
						asm.constant32(ARG2, row);
						callShared(shared.named, firstArg);
						resultBoxed(index, RET);
					} else {
						siteAddress(ARG2, siteOffset);
						stateAddress(ARG3, stateOffset);
						callHelper(HELPERS.getNamed, firstArg);
						helperResult();
					}
					if (leaves.used) reopen(a, done);
					else asm.jump(done);
				});
				return;
			}
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				if (ir.op[a] === Op.Layout) emitProvenWrite(index, a, c);
				else emitNamedWrite(index, index, a, c, op === Op.SetNamed);
				return;
			case Op.FieldWrite: {
				const [fields, slot, value] = ir.operands.subarray(b, b + c);
				if (current.guesses) emitFieldWrite(a, fields!, slot!, value!);
				else {
					const isStrict = ir.c[slot!] === FieldAccess.stores;
					emitNamedWrite(index, slot!, a, value!, isStrict);
				}
				return;
			}
			case Op.GetElement:
				if (canTestStringElement(index)) testStringElement(index, a, b);
				emitElementRead(index, a, b);
				return;
			case Op.PresentElement:
				emitPresentElement(index, a, b, c);
				return;
			case Op.CodeUnit: {
				const to = defGeneral(index);
				const minusOne = asm.label();
				const done = asm.label();
				const isBoxed = current.rep[index] !== INT32;
				loadCodeUnit(a, b, minusOne, to);
				if (isBoxed) asm.tagInt32(to);
				asm.bind(done);
				commitGeneral(index, to);
				laterAt(minusOne, () => {
					if (isBoxed) asm.constant64(to, Value.int32Tag | 0xffff_ffffn);
					else asm.constant32(to, -1);
					asm.jump(done);
				});
				return;
			}
			case Op.UnitElement: {
				const read = asm.label();
				const done = asm.label();
				const unit = readUnit(c, T1);
				if (onlyComparesUnit(ir, index, analysis.uses)) {
					asm.branchNegative32(unit, read);
					asm.constant64(LOADED, Value.undefined);
				} else {
					loadUnitString(unit, read);
				}
				resultBoxed(index, LOADED);
				asm.bind(done);
				laterAt(read, () => {
					emitElementRead(index, a, b);
					asm.jump(done);
				});
				return;
			}
			case Op.PropertyKey: {
				const object = readBoxed(a, T1);
				const miss = asm.label();
				const done = asm.label();
				const key = elementIndex(b, miss, true);
				// RequireObjectCoercible: null and undefined are the two words from null up.
				asm.constant64(TAG, Value.null);
				asm.sub64(WORD, object, TAG);
				asm.branch64Immediate("ls", WORD, 1, miss);
				const to = defGeneral(index);
				if (!key.boxed) asm.boxInt32(to, key.reg);
				else if (to !== key.reg) asm.move64(to, key.reg);
				commitGeneral(index, to);
				asm.bind(done);
				laterAt(miss, () => {
					boxedKey(key);
					callHelper(HELPERS.propertyKey, (to) => readInto(to, a));
					helperResult();
					asm.jump(done);
				});
				return;
			}
			case Op.SetElement:
			case Op.SetElementSloppy:
				emitElementWrite(index, op === Op.SetElement, a, b, c);
				return;
			case Op.TryCopyBytes:
				return;
			case Op.ViewRead:
			case Op.ViewWrite:
				emitViewAccess(index, a, b, c);
				return;
			case Op.PresentRead:
				emitViewAccess(index, ARRAY_VIEW, b, c);
				return;
			case Op.ViewBase:
			case Op.SiteShape:
			case Op.SiteMethod:
			case Op.SiteGetter:
			case Op.SiteTurn:
			case Op.SiteKept:
			case Op.MethodHeld:
			case Op.HeldMethod:
			case Op.ProvenRead:
			case Op.MethodHome:
			case Op.FieldSlot:
			case Op.Fields:
			case Op.ViewLength:
				emitFound(index);
				return;
			case Op.Object:
				emitObject(index, b, c);
				return;
			case Op.AccessorCall:
			case Op.CallMethod: {
				if (op === Op.AccessorCall && current.guesses) {
					emitAccessorCall(index);
					return;
				}
				if (collectionReads.has(a)) {
					emitCollectionCall(index, a, readByCall === a);
					readByCall = -1;
					return;
				}
				const count = passedTo(ir, index);
				const receiver = ir.operands[b]!;
				const forwarded = argumentsIn.calls.get(index);
				if (forwarded !== undefined) {
					emitArgumentsCall(index, forwarded);
					return;
				}
				const room = sites.state.get(index);
				if (op === Op.CallMethod && room !== undefined) {
					readInto(ARG2, receiver);
					readInto(ARG3, ir.operands[b + 1]!);
					stateAddress(ARG4, room);
					callHelper(HELPERS.objectCreate, (to) => readInto(to, a));
					guessedResult(index);
					return;
				}
				const name = ir.op[a] === Op.GetNamed ? ir.names[ir.b[a]!] : undefined;
				const dispatch = () => emitDispatchedCall(index, a, receiver, b + 1, count - 1);
				/** Loads the method of the Array that the read found, of which it only told that. */
				const loadFound = () => {
					loadIntrinsic(LOADED, arrayReads.get(a)!);
					resultBoxed(a, LOADED);
				};
				const emitCall = () => {
					const called = asm.label();
					const builtin = stringReads.get(a);
					if (builtin !== undefined && mayBeString(receiver)) {
						const callString = () => {
							callStringMethod(builtin, b, count);
							helperResult();
						};
						if (boxedKindsHere(receiver) === Type.string) {
							callString();
							return;
						}
						const text = asm.label();
						asm.branchClass(readBoxed(receiver, T1), STRING_CLASS, true, text);
						laterAt(text, () => {
							callString();
							asm.jump(called);
						});
					}
					const code = viewReads.get(a);
					if (code !== undefined || arrayReads.has(a)) {
						const known = asm.label();
						const loaded = asm.label();
						asm.branch64Constant("eq", readBoxed(a, T1), Value.empty, TAG, known);
						asm.bind(loaded);
						laterAt(known, () => {
							if (code === undefined) {
								loadFound();
								asm.jump(loaded);
							} else {
								callKnownMethod(code, b, count);
								guessedResult(index);
								asm.jump(called);
							}
						});
					}
					dispatch();
					asm.bind(called);
				};
				const array = (name === "push" && count === 2) || (name === "pop" && count === 1);
				const math =
					ir.op[receiver] === Op.Global &&
					ir.names[ir.a[receiver]!] === "Math" &&
					((name === "trunc" && count === 2) ||
						((name === "max" || name === "min") && count === 3));
				const bufferRead =
					current.guesses &&
					count === 2 &&
					current.rep[index] === BOXED &&
					(current.types[index]! & Type.number) !== 0
						? bufferIntegerRead(name)
						: undefined;
				if (
					bufferRead !== undefined &&
					expectedView(ir, receiver) === TypedArrayKind.uint8
				) {
					const miss = asm.label();
					const done = asm.label();
					emitBufferIntegerRead(index, a, b, bufferRead, miss);
					asm.bind(done);
					laterAt(miss, () => {
						emitCall();
						asm.jump(done);
					});
					return;
				}
				const access = dataViewAccess(ir, index, current.types);
				if (array || math || access !== undefined) {
					const miss = asm.label();
					const done = asm.label();
					const checked = checkedMutation;
					checkedMutation = undefined;
					if (access !== undefined) emitDataViewAccess(index, a, b, access, miss);
					else if (math) emitMathMethod(index, a, b + 1, name, miss);
					else
						emitArrayMutation(
							index,
							receiver,
							a,
							count === 2 ? ir.operands[b + 1]! : undefined,
							miss,
							checked && { open: checked.end === asm.offset },
						);
					asm.bind(done);
					const loaded = asm.label();
					laterAt(miss, () => {
						if (checked === undefined) emitCall();
						else {
							loadFound();
							asm.bind(loaded);
							dispatch();
						}
						asm.jump(done);
					});
					if (checked !== undefined)
						laterAt(checked.unchecked, () => {
							for (const text of checked.texts) emitAt(text, emitText);
							asm.jump(loaded);
						});
				} else if (
					count === 2 &&
					mayBeString(receiver) &&
					(stringReads.get(a) === CHAR_AT || stringReads.get(a) === CODE_POINT_AT)
				) {
					const miss = asm.label();
					const done = asm.label();
					emitUnitMethod(index, stringReads.get(a)!, receiver, ir.operands[b + 1]!, miss);
					asm.bind(done);
					laterAt(miss, () => {
						emitCall();
						asm.jump(done);
					});
				} else emitCall();
				return;
			}
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				emitComparedCall(index, emitGuardedCall);
				return;
			default:
				emitControl(block, index);
		}
	};
	/** The types that hold in every version of the body, any of which may resume another. */
	const settled = (generic ?? first).types;
	/** By suspension point, the operation that suspends there. */
	const suspends: Array<number> = [];
	if (resumable)
		for (let index = 0; index < ir.length; index++)
			if (ir.op[index] === Op.Suspend)
				suspends[ir.a[index]! >> Suspension.kindBits] = index;
	/**
	 * How many of the values that a yield saves the collector looks at: up to the last that
	 * can be a reference. A Number behind them is saved as the double it is, whatever its bits.
	 */
	const referencesAt = suspends.map((suspend) => {
		const start = ir.b[suspend]! + 2;
		let count = ir.c[suspend]! - 2;
		while (count > 0 && (settled[ir.operands[start + count - 1]!]! & ~UNTRACED) === 0)
			count--;
		return count;
	});
	const savedReferences = (suspend: number) =>
		referencesAt[ir.a[suspend]! >> Suspension.kindBits]!;
	const snapshotDouble = (suspend: number, slot: number, references: number) =>
		writesSnapshot(ir, suspend) &&
		slot >= references &&
		settled[ir.operands[ir.b[suspend]! + 2 + slot]!] === Type.number;
	const snapshot = ir.generator ? CoroutineFrame.generator : CoroutineFrame.asyncFunction;
	const snapshotRegisters = snapshot + CoroutineFrame.registers;
	const snapshotReferences = snapshot + CoroutineFrame.references;
	const snapshotPoint = snapshot + CoroutineFrame.point;
	const loadActivation = (to: General) => asm.loadFrame(to, invocationSlot + 16);
	const loadSnapshot = (to: General) => {
		loadActivation(to);
		asm.load64(to, to, snapshotRegisters);
	};
	const snapshotOffset = (base: General, slot: number) => {
		const offset = slot * 8;
		if (offset <= target.reach.word) return offset;
		asm.addOffset64(base, base, offset);
		return 0;
	};

	/** Emits an operation that ends a block, or suspends or resumes the function. */
	const emitControl = (block: number, index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		switch (op) {
			case Op.Return: {
				if (ir.generator) {
					readInto(ARG2, a);
					callHelper(HELPERS.generatorComplete, (to) =>
						asm.loadFrame(to, invocationSlot + 16),
					);
				} else {
					if (c > 0) {
						asm.loadFrame(CELL, argsSlot);
						for (let entry = 0; entry < c; entry++) {
							const field = ir.operands[b + entry]!;
							if (ir.signature?.further?.[entry] !== Type.number)
								asm.store64(readBoxed(field, T0), CELL, entry * 8);
							else if (isNumberOrNone(field))
								asm.storeDouble(readDouble(field, D0), CELL, entry * 8);
							else throw new Error(`${ir.name}: v${index} returns no Number`);
						}
					}
					if (returnsDouble) {
						if (!isNumberOrNone(a))
							throw new Error(`${ir.name}: v${index} returns no Number`);
						const value = readDouble(a, D0);
						if (value !== D0) asm.moveDouble(D0, value);
					} else {
						readInto(RET, a);
					}
				}
				if (leavePolls.has(index)) {
					asm.load64(TAG, VM, VM_ENTRY_STACK_LIMIT_OFFSET);
					asm.branch64Immediate("eq", TAG, -1, leavePoll);
				}
				epilogue();
				return;
			}
			case Op.Jump:
				if (loopChecks.count > 0 && !dominates(analysis.dominators, a, block))
					guardLoop(a);
				jumpMoves(index);
				current = planAt(a);
				if (a <= block && rotated !== undefined && rotated[a] !== 0) {
					if (counted?.[a] !== 1) poll(a);
					if (rotated[a] === Rotated.here) {
						testAgain(a);
						return;
					}
				}
				goTo(a);
				return;
			case Op.Branch: {
				if (decided === index) {
					// Another version of the body may decide it here.
					decided = -1;
					return;
				}
				if (!current.guesses && asksForGuard(ir, a)) {
					passOn(stillOpen(), block, c);
					goTo(c);
					return;
				}
				const choice = choices.get(index);
				if (choice !== undefined) {
					emitChoice(a, choice);
					goTo(choice.target);
					return;
				}
				const targets = branchTargets(index);
				const fused = body.fused[a] === 1;
				if (fused ? keepsOpened(a) : locationOf(a) >= 0) {
					const held = stillOpen();
					// A direct string test reaches this edge before the full element read.
					if (!canTestStringElement(a)) passOn(held, block, b);
					passOn(held, block, c);
				}
				if (fused) {
					site = a;
					emitComparison(a, targets, index);
				} else truthiness(a, targets);
				return;
			}
			case Op.Check: {
				passOn(stillOpen(), block, b);
				const to = edgeLabel(b);
				if (following < 0 || to !== blockLabels[following]) asm.jump(to);
				return;
			}
			case Op.Throw: {
				callHelper(HELPERS.throw, (to) => readInto(to, a));
				leaveWithException(exceptionExit);
				return;
			}
			case Op.Resuming: {
				if (body.fused[index] === 0) emitComparison(index);
				return;
			}
			case Op.Resume: {
				loadActivation(CELL);
				if (a !== 0) {
					const retire = asm.label();
					const resumed = asm.label();
					asm.load32(T0, CELL, snapshotReferences);
					asm.branchZero32(T0, false, retire);
					asm.bind(resumed);
					laterAt(retire, () => {
						const marking = asm.label();
						requireNoMarking(asm.near(marking));
						// These slots are loaded by the dispatch before another safepoint.
						asm.storeConstant32(0, CELL, snapshotReferences);
						asm.jump(resumed);
						asm.bind(marking);
						asm.zero(ARG2);
						asm.zero(ARG3);
						callHelper(HELPERS.resume, loadActivation);
						loadActivation(CELL);
						asm.jump(resumed);
					});
				}
				asm.load32(RET, CELL, snapshotPoint);
				asm.boxInt32(RET, RET);
				resultBoxed(index, RET);
				return;
			}
			case Op.Restore: {
				loadSnapshot(CELL);
				const from = snapshotOffset(CELL, b);
				const suspend = suspends[c]!;
				// What the slot holds goes by the value that was saved, as `Suspend` does. This one
				// can be a Number where a branch proves it, while the slot has it boxed.
				if (snapshotDouble(suspend, b, savedReferences(suspend))) {
					asm.loadDouble(D0, CELL, from);
					resultDouble(index, D0);
					return;
				}
				asm.load64(T0, CELL, from);
				resultBoxed(index, T0);
				return;
			}
			case Op.ResumeMode:
				asm.loadFrame(RET, argcSlot);
				asm.boxInt32(RET, RET);
				resultBoxed(index, RET);
				return;
			case Op.Resumed: {
				if (a !== 0) {
					asm.loadFrame(T0, invocationSlot);
					resultBoxed(index, T0);
					return;
				}
				// A resumption passes its mode as the argument count and the sent value
				// as new.target.
				const thrown = asm.label();
				asm.loadFrame(T0, argcSlot);
				asm.branch32Immediate("eq", T0, 1, thrown);
				asm.loadFrame(T0, invocationSlot);
				resultBoxed(index, T0);
				laterAt(thrown, () => {
					callHelper(HELPERS.throw, (to) => asm.loadFrame(to, invocationSlot));
					leaveWithException(handler);
				});
				return;
			}
			case Op.Suspend: {
				const first = firstGeneratorRun && writesSnapshot(ir, index) ? asm.label() : -1;
				if (writesSnapshot(ir, index)) {
					if (first >= 0) {
						loadActivation(CELL);
						asm.branchZero64(CELL, true, first);
					}
					// The activation has the receiver, callee and captures since it started.
					const references = savedReferences(index);
					let snapshotLoaded = false;
					for (let entry = 2; entry < c; entry++) {
						const value = ir.operands[b + entry]!;
						const slot = entry - 2;
						const isDouble = snapshotDouble(index, slot, references);
						// Native resume retires the traced prefix without clearing its slots.
						// A restored value already occupies its slot if its representation agrees.
						if (ir.op[value] === Op.Restore && ir.b[value] === slot) {
							const prior = suspends[ir.c[value]!]!;
							if (snapshotDouble(prior, slot, savedReferences(prior)) === isDouble)
								continue;
						}
						if (!snapshotLoaded) {
							loadSnapshot(CELL);
							snapshotLoaded = true;
						}
						let base = CELL;
						if (slot * 8 > target.reach.word) {
							asm.move64(LOADED, CELL);
							base = LOADED;
						}
						const offset = snapshotOffset(base, slot);
						if (isDouble) asm.storeDouble(readDouble(value, D0), base, offset);
						else asm.store64(readBoxed(value, T0), base, offset);
					}
					readInto(ARG2, ir.operands[b]!);
					asm.constant32(ARG3, positionRow(inputs.positions, ir.position[index]!) + 1);
					asm.constant32(ARG4, references);
					asm.constant32(ARG5, a);
					callHelper(HELPERS.yield, loadActivation);
					epilogue();
					if (first < 0) return;
					asm.bind(first);
				}
				const firstReferences = first >= 0 ? savedReferences(index) : 0;
				for (let entry = 0; entry < c; entry++) {
					const value = ir.operands[b + entry]!;
					const to = vectorWord(AwaitWord.operands + entry);
					if (
						first >= 0 &&
						entry >= 2 &&
						snapshotDouble(index, entry - 2, firstReferences)
					)
						asm.storeFrameDouble(readDouble(value, D0), to);
					else asm.storeFrame(readBoxed(value, T0), to);
				}
				asm.loadFrame(T0, thisSlot);
				asm.storeFrame(T0, vectorWord(AwaitWord.this));
				const owner = ir.generator && (a & 3) !== Suspension.start;
				asm.loadFrame(T0, invocationSlot + (first >= 0 ? 0 : owner ? 16 : 8));
				asm.storeFrame(T0, vectorWord(AwaitWord.callee));
				asm.loadFrame(T0, envSlot);
				asm.storeFrame(T0, vectorWord(AwaitWord.captures));
				const position = positionRow(inputs.positions, ir.position[index]!) + 1;
				asm.constant64(T0, (BigInt(firstReferences) << 32n) | BigInt(position));
				asm.storeFrame(T0, vectorWord(AwaitWord.position));
				asm.constant32(ARG2, c);
				asm.constant32(ARG3, a);
				asm.constant32(ARG4, capacity);
				asm.symbolAddress(ARG5, inputs.row);
				callHelper(first >= 0 ? HELPERS.firstGeneratorYield : HELPERS.await, (to) =>
					asm.frameAddress(to, vectorBase),
				);
				epilogue();
				return;
			}
			case Op.Exception:
				callHelper(HELPERS.catch);
				answer("terminated");
				branchIfPending(exceptionExit);
				resultBoxed(index, RET);
				return;
			default:
				throw new Error(`${ir.name}: no code for operation ${op} at v${index}`);
		}
	};

	/** Whether anything asks for what the caller said of the receiver. */
	const usesReceived = () => {
		for (let index = 0; index < ir.length; index++) {
			if (index !== ownLayout && isReceivedLayout(ir, index)) return true;
			const asked = receivedBy(ir, index);
			if (
				asked !== undefined &&
				ir.op[ir.operands[ir.b[index]! + 1]!] === Op.This &&
				knowsLayout(receives!, asked)
			)
				return true;
		}
		return false;
	};
	const directParameters = inputs.direct?.parameters ?? 0;
	const ready = directParameters === 0 ? undefined : asm.label();
	const incomplete = ready === undefined ? undefined : asm.label();
	/** What a conditional branch at the entry reaches, when the adapter is too far for it. */
	const between = incomplete !== undefined && asm.isFar ? asm.label() : undefined;
	if (ready !== undefined) {
		const minimum = Math.clz32(directParameters) - 33;
		const short = between === undefined ? incomplete! : asm.near(between);
		asm.branch32Immediate("gt", COUNT, minimum, short);
		asm.keepLastBranchSize?.();
		asm.bind(ready);
		if (asm.offset !== directOffset) throw new Error(`${ir.name}: direct entry moved`);
	}
	// A frame too large for the stack throws before it has one, so its overflow names no frame
	// of its own.
	asm.enterFrame();
	if (frameSize > UNCHECKED_FRAME) {
		// No callee-saved register is in use yet, so overflowing returns through the
		// frame record alone. 0 as the limit leaves the check to the guard page.
		const fits = asm.label();
		asm.branchIfFrameFits(VM_STACK_LIMIT_OFFSET, frameSize, asm.near(fits));
		const taken = beginExit(HELPERS.stackOverflow, { taker: "entry" });
		writeCallArguments(undefined);
		asm.call(HELPERS.stackOverflow);
		endExit(taken);
		answer("leave");
		leaveThrown();
		asm.leaveFrame();
		asm.bind(fits);
	}
	const savedByAllocation = asm.allocateFrame(
		frameSize,
		saveBase === 0 ? savedGeneral : undefined,
	);
	if (keepsState) {
		asm.addressFromVm(T0, inputs.row, DefinitionField.state);
		asm.storeFrame(T0, stateSlot);
	}
	asm.saveRegisters(savedGeneral, saveBase, savedByAllocation);
	if (stateHome !== undefined)
		asm.addressFromVm(stateHome, inputs.row, DefinitionField.state);
	savedDouble.forEach((reg, entry) =>
		asm.storeFrameDouble(reg, saveBase + (savedGeneral.length + entry) * 8),
	);
	// A module body reads no arguments, unless top-level await makes it resumable.
	if (ir.kind !== "module" || resumable) {
		if (takesVector) {
			buildVector();
			asm.storeIncomingArgument(EntryArgument.first, argsSlot);
			asm.storeIncomingArgument(EntryArgument.count, argcSlot);
		} else if (ir.signature === undefined) {
			if (parameters.length > 0 && ready === undefined) loadParameters();
			if (!inRegisters) spillParameters();
		} else {
			if (returnedFields(ir) > 0 || usesVector(ir.signature))
				asm.storeIncomingArgument(ENTRY_VECTOR, argsSlot);
			if (!inRegisters) spillParameters();
		}
		if (
			(!ownCaptures || options.preciseRoots) &&
			(inputs.direct?.environment ??
				(options.preciseRoots ||
					hasFamilyFlag(ir, FamilyFlag.captureReads) ||
					hasFamilyFlag(ir, FamilyFlag.suspend)))
		)
			asm.storeIncomingArgument(EntryArgument.captures, envSlot);
		if (
			resumable ||
			((ownReceiver < 0 || options.preciseRoots) && ir.op.includes(Op.This))
		)
			asm.storeIncomingArgument(EntryArgument.receiver, thisSlot);
		if (receives !== undefined && usesReceived())
			asm.storeIncomingArgument(EntryArgument.callee, receivedSlot);
		if (resumable || invocation) {
			asm.storeIncomingArgument(EntryArgument.second, invocationSlot);
			asm.storeIncomingArgument(EntryArgument.callee, invocationSlot + 8);
		}
		if (resumable) asm.storeIncomingArgument(EntryArgument.third, invocationSlot + 16);
	}
	if (options.preciseRoots) {
		asm.load64(TAG, VM, VM_ROOT_FRAME_HEAD_OFFSET);
		asm.storeFrame(TAG, rootBase + RootFrame.prev);
		asm.frameAddress(TAG, rootBase + RootFrame.descriptorOffset);
		asm.storeFrame(TAG, rootBase + RootFrame.descriptor);
		asm.frameAddress(TAG, rootBase + RootFrame.values);
		asm.storeFrame(TAG, rootBase + RootFrame.slots);
		asm.storeFrameZero(rootBase + RootFrame.inactive);
		asm.storeFrameZero(rootBase + RootFrame.inactiveTail);
		asm.storeFrameZero(rootBase + RootFrame.inactiveCount);
	}
	// What the entry check's call clobbers is in the frame, or put there around it.
	const entered = asm.label();
	const enterLimit = asm.label();
	asm.branchStackBelow(VM_ENTRY_STACK_LIMIT_OFFSET, enterLimit);
	if (between !== undefined) {
		asm.jump(entered);
		asm.bind(between);
		asm.jump(incomplete!);
	}
	asm.bind(entered);

	// The doubles version's own exits target the generic one, so it is emitted first.
	emitVersion(first);
	firstLabels = blockLabels;
	firstOpened = new Map(openedIn);
	for (const version of [doubles, generic])
		if (version && exits.some(({ target }) => target === version))
			emitVersion(version, regionOf(version));

	asm.bind(enterLimit);
	if (ownCaptures) asm.storeFrame(CAPTURES, slot(0));
	if (ownReceiver >= 0) asm.storeFrame(RECEIVER, slot(ownReceiver));
	if (ownLayout >= 0) asm.storeFrame(CALLEE, slot(ownLayout));
	if (inRegisters) spillParameters();
	// The caller of a private entry keeps what it passes alive; the runtime does not.
	callHelper(HELPERS.enter, undefined, {
		taker: "entry",
		...(ir.signature === undefined && { words: parameters.map(slot) }),
	});
	leaveUnlessEntered();
	if (ownCaptures) asm.loadFrame(CAPTURES, slot(0));
	if (ownReceiver >= 0) asm.loadFrame(RECEIVER, slot(ownReceiver));
	if (ownLayout >= 0) asm.loadFrame(CALLEE, slot(ownLayout));
	if (inRegisters)
		for (const index of parameters) {
			const at = ir.a[index]!;
			if (at >= SIGNATURE_REGISTERS) continue;
			if (takes!.parameters[at] === Type.number) asm.loadFrameDouble(at, slot(index));
			else asm.loadFrame(ENTRY[at]!, slot(index));
		}
	asm.jump(entered);

	// Only what it returns is live, and the helper roots that.
	if (leavePoll >= 0) {
		asm.bind(leavePoll);
		if (returnsDouble) {
			asm.storeFrameDouble(D0, slotBase);
			asm.constant64(RET, Value.undefined);
		}
		const further = returnedFields(ir);
		if (further > 0) {
			asm.storeFrame(RET, receiverSlot);
			asm.loadFrame(ARG2, argsSlot);
			// The collector may look at a double there, which must not look like a pointer.
			for (const [entry, kinds] of ir.signature?.further?.entries() ?? []) {
				if (kinds !== Type.number) continue;
				const isValue = asm.label();
				const isNaN = asm.label();
				asm.load64(T0, ARG2, entry * 8);
				asm.branchUnlessNumber(T0, isNaN);
				asm.jump(isValue);
				asm.bind(isNaN);
				asm.constant64(T0, Value.nan);
				asm.store64(T0, ARG2, entry * 8);
				asm.bind(isValue);
			}
			asm.constant32(ARG3, further);
		}
		const leave = further > 0 ? HELPERS.leaveFields : HELPERS.leave;
		const taken = beginExit(leave, { taker: "end" });
		writeCallArguments((to) => {
			if (further > 0) asm.loadFrame(to, receiverSlot);
			else asm.move64(to, RET);
		});
		asm.call(leave, returnOf(taken));
		endExit(taken);
		if (ir.generator) {
			if (firstGeneratorRun) {
				const complete = asm.label();
				loadActivation(CELL);
				asm.branchZero64(CELL, true, asm.near(complete));
				asm.constant64(RET, Value.empty);
				asm.bind(complete);
			} else asm.constant64(RET, Value.empty);
		} else if (returnsDouble) asm.loadFrameDouble(D0, slotBase);
		epilogue();
	}

	asm.reserveWordScratch?.(false);
	emitSharedBodies();
	asm.bind(exceptionExit);
	if (ir.generator) {
		asm.constant64(ARG2, Value.undefined);
		callHelper(
			HELPERS.generatorComplete,
			(to) => asm.loadFrame(to, invocationSlot + 16),
			{
				taker: "end",
				words: [enterStateSlot],
			},
		);
		epilogue();
		asm.bind(thrown);
	}
	leaveThrown();
	epilogue();

	if (incomplete !== undefined) {
		asm.bind(incomplete);
		const read: Array<number> = [];
		for (let at = 0; at < REGISTER_ARGUMENTS; at++)
			if ((directParameters & (1 << at)) !== 0) read.push(at);
		supplyParameters(read, ready!);
	}

	const { code, relocations } = asm.finish();
	const maps =
		frameStores === undefined
			? undefined
			: mapFrame(
					{
						size: frameSize,
						from: vectorBase,
						isTemporary: (offset) =>
							offset < argsSlot || offset === receiverSlot || offset === methodSlot,
						slotBase,
						slots,
						regions: valueRegions,
						saved: [
							Math.max(saveBase, vectorBase),
							saveBase + (savedGeneral.length + savedDouble.length) * 8,
						],
						entered: incoming,
						returnsDouble,
					},
					live,
					frameStores,
					returns,
				);
	const table = encodePositions(inputs.positions, {
		returns: returns.map(
			({ shown, handler: to, label, inLoop, dropsException }, index) => ({
				inLoop,
				dropsException,
				offset: asm.labelOffset(label),
				entry: shown?.entry ?? 0,
				constructs: shown?.constructs ?? false,
				hidden: shown === undefined,
				map: maps?.of[index],
				handler: to === undefined ? undefined : asm.labelOffset(to),
			}),
		),
		unit: target.codeUnit,
		maps,
	});
	const text = new Uint8Array(code.length + table.length);
	text.set(code);
	text.set(table, code.length);
	return {
		code: text,
		codeSize: code.length,
		positionCount: inputs.positions.offsets.length,
		relocations,
		...(incomplete === undefined ? {} : { entryAdapter: asm.labelOffset(incomplete) }),
		frameSize,
		sites: sites.bytes,
		siteCount: sites.siteCount,
		keyCount: sites.keyCount,
	};

	/** Makes the function return to its caller's handler, with the exception that is pending. */
	function leaveThrown(): void {
		asm.call(HELPERS.leaveThrown);
		// A generator's caller takes anything else for what it yields.
		if (ir.generator) asm.constant64(RET, Value.empty);
	}

	/** Returns, unless what the function did last left an exception. */
	function epilogue(): void {
		if (unanswered !== undefined) {
			answer("return");
			branchIfPending(thrown);
		}
		asm.restoreRegisters(savedGeneral, saveBase, savedByAllocation);
		savedDouble.forEach((reg, entry) =>
			asm.loadFrameDouble(reg, saveBase + (savedGeneral.length + entry) * 8),
		);
		asm.leaveFrame();
	}
}
