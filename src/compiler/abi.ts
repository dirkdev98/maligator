/**
 * The runtime pack contract generated code is written against: helper symbols,
 * host import slots, operator codes, value encodings and layouts from `runtime/pack/mal_poc.h`.
 * Both runtime variants use the same layouts on every target. Realm packs have
 * their own heap tags and VM offsets so default packs can keep their inline
 * intrinsics and avoid allocating realm state.
 * Preparing a pack asserts each constant here against that header and the runtime
 * (`src/runtime-pack/compiler-abi.ts`), except the positions of bitfields, which C
 * cannot assert statically and the pack checks at startup. A pack declaring another
 * ABI version is rejected before anything links.
 */

export const PACK_ABI_VERSION = 201;

export const GetterRecipe = {
	capture: 1,
	element: 2,
} as const;
export const ATTACHED_GETTER_RECIPE = 0x51;
export const BUILTIN_RESULT_WORDS = 8;

/** A synchronous delegation's status. Its separate slot holds the value or result. */
export const DelegateResult = {
	missing: 0,
	yielded: 1,
	forwarded: 2,
	done: 3,
} as const;

/** The consumer carried with the inner call's argument count. */
export const GeneratorSpread = {
	append: 0,
	array: 1,
	call: 2,
	construct: 3,
	derived: 4,
	bits: 3,
} as const;

/** The methods that `callNamed` reads by itself, by their place in the pack's table of names. */
export const CalledName = { get: 0, has: 1, set: 2, add: 3, delete: 4 } as const;

/** Every helper a family may call, by role. */
export const HELPERS = {
	binary: "_mal_poc_binary",
	appendOwnedText: "_mal_poc_append_owned_text",
	frameTextAppend: "_mal_poc_frame_text_append",
	frameTextFinish: "_mal_poc_frame_text_finish",
	joinAroundNumber: "_mal_poc_join_around_number",
	stringLengthError: "_mal_poc_string_length_error",
	strictEquals: "_mal_poc_strict_equals",
	typeof: "_mal_poc_typeof",
	stringEqualsCodeUnit: "_mal_poc_string_equals_code_unit",
	codeUnit: "_mal_poc_code_unit",
	negate: "_mal_poc_negate",
	unary: "_mal_poc_unary",
	toNumber: "_mal_poc_to_number",
	builtin: "_mal_poc_builtin",
	native: "_mal_poc_native",
	number: "_mal_poc_number",
	exceptionPending: "_mal_poc_exception_pending",
	closure: "_mal_poc_closure_new",
	captures: "_mal_poc_captures_new",
	captureStore: "_mal_poc_captures_store",
	array: "_mal_poc_array_new",
	emptyArray: "_mal_poc_empty_array",
	arrayAppend: "_mal_poc_array_append",
	arrayReserve: "_mal_poc_array_reserve",
	arrayFrom: "_mal_poc_array_from",
	destructure: "_mal_poc_destructure",
	destructureSkipping: "_mal_poc_destructure_skipping",
	global: "_mal_poc_global",
	globalTypeof: "_mal_poc_global_typeof",
	setGlobal: "_mal_poc_set_global",
	setGlobalSloppy: "_mal_poc_set_global_sloppy",
	getNamed: "_mal_poc_get",
	getFixed: "_mal_poc_get_fixed",
	setNamed: "_mal_poc_set",
	storeField: "_mal_poc_store_field",
	setNamedSloppy: "_mal_poc_set_sloppy",
	getElement: "_mal_poc_get_element",
	enumeratedRead: "_mal_poc_get_enumerated_element",
	enumeratedTest: "_mal_poc_test_enumerated_element",
	enumeratedWrite: "_mal_poc_set_enumerated_element",
	setFixedSymbol: "_mal_poc_set_fixed_symbol",
	presentElement: "_mal_poc_present_element",
	arrayLoop: "_mal_poc_array_loop",
	setElement: "_mal_poc_set_element",
	setElementSloppy: "_mal_poc_set_element_sloppy",
	propertyKey: "_mal_poc_property_key",
	object: "_mal_poc_object_new",
	objectCreate: "_mal_poc_object_create",
	cloneObject: "_mal_poc_clone_object",
	assignLiteral: "_mal_poc_assign_literal",
	define: "_mal_poc_define",
	instanceOf: "_mal_poc_instance_of",
	callDispatched: "_mal_poc_call_dispatched",
	callMethod: "_mal_poc_call_method",
	regexpExecCall: "_mal_poc_regexp_exec_call",
	regexpTestCall: "_mal_poc_regexp_test_call",
	regexpExec: "_mal_poc_regexp_exec",
	regexpTest: "_mal_poc_regexp_test",
	regexpShared: "_mal_poc_regexp_shared",
	stringCharCodeAtCall: "_mal_poc_string_char_code_at_call",
	builtinResultCall: "_mal_poc_builtin_result_call",
	builtinResultWhole: "_mal_poc_builtin_result_whole",
	builtinResultDiscard: "_mal_poc_builtin_result_discard",
	builtinResultRead: "_mal_poc_builtin_result_read",
	countedCall: "_mal_poc_counted_call",
	ownPropertyTest: "_mal_poc_has_own_property",
	argumentsElement: "_mal_poc_arguments_element",
	applyArguments: "_mal_poc_apply_arguments",
	applyRest: "_mal_poc_apply_rest",
	getPrototype: "_mal_poc_get_prototype",
	spread: "_mal_poc_spread",
	spreadRest: "_mal_poc_spread_rest",
	callWithArguments: "_mal_poc_call_with_arguments",
	throw: "_mal_poc_throw",
	catch: "_mal_poc_catch",
	enter: "_mal_poc_enter",
	loopBoundary: "_mal_poc_loop_boundary",
	leave: "_mal_poc_leave",
	leaveFields: "_mal_poc_leave_fields",
	leaveThrown: "_mal_poc_leave_thrown",
	stackOverflow: "_mal_poc_stack_overflow",
	string: "_mal_poc_string",
	toString: "_mal_poc_to_string",
	runtime: "_mal_poc_runtime",
	getIterator: "_mal_poc_get_iterator",
	preparedViewSafe: "_mal_poc_prepared_view_safe",
	preparedViewData: "_mal_poc_prepared_view_data",
	tableElement: "_mal_poc_table_element",
	iteratedCall: "_mal_poc_iterated_call",
	openIterator: "_mal_poc_open_iterator",
	iteratorStep: "_mal_poc_iterator_step",
	iteratorStepEntry: "_mal_poc_iterator_step_entry",
	iteratorSkip: "_mal_poc_iterator_skip",
	delegateStart: "_mal_poc_delegate_start",
	delegateCall: "_mal_poc_delegate_call",
	spreadGeneratorCall: "_mal_poc_spread_generator_call",
	iteratorGeneratorCall: "_mal_poc_iterator_generator_call",
	destructureGeneratorCall: "_mal_poc_destructure_generator_call",
	arrayFromGeneratorCall: "_mal_poc_array_from_generator_call",
	iteratorDelegate: "_mal_poc_iterator_delegate",
	iteratorRest: "_mal_poc_iterator_rest",
	entriesIterator: "_mal_poc_entries_iterator",
	iteratorClose: "_mal_poc_iterator_close",
	iteratorCloseQuietly: "_mal_poc_iterator_close_quietly",
	loadPrivate: "_mal_poc_load_private",
	storePrivate: "_mal_poc_store_private",
	definePrivate: "_mal_poc_define_private",
	requirePrivate: "_mal_poc_require_private",
	hasPrivate: "_mal_poc_has_private",
	hasProperty: "_mal_poc_has_property",
	forInHas: "_mal_poc_for_in_has",
	newContext: "_mal_poc_new_context",
	copyContext: "_mal_poc_copy_context",
	newReceiver: "_mal_poc_new_receiver",
	newKeptReceiver: "_mal_poc_new_kept_receiver",
	keepSlots: "_mal_poc_keep_slots",
	keepMoreSlots: "_mal_poc_keep_more_slots",
	newInstance: "_mal_poc_new_instance",
	learnFields: "_mal_poc_learn_fields",
	construct: "_mal_poc_construct",
	superConstruct: "_mal_poc_super_construct",
	constructed: "_mal_poc_constructed",
	assetHandle: "_mal_poc_asset_handle",
	moduleRead: "_mal_poc_module_read",
	throwUninitialized: "_mal_poc_throw_uninitialized",
	functionValue: "_mal_poc_function_value",
	await: "_mal_poc_await",
	generatorFirstRun: "_mal_poc_generator_first_run",
	firstGeneratorYield: "_mal_poc_first_generator_yield",
	generatorComplete: "_mal_poc_generator_complete",
	yield: "_mal_poc_yield",
	resume: "_mal_poc_resume",
} as const;

/**
 * Code that is the same for every compiled function, which the pack therefore holds once.
 * `shared-code.ts` says what each takes, gives and leaves alone, which is no C call.
 */
export const SHARED_CODE = {
	dispatch: "_mal_poc_shared_dispatch",
	callGet: "_mal_poc_shared_call_get",
	callHas: "_mal_poc_shared_call_has",
	callSet: "_mal_poc_shared_call_set",
	callAdd: "_mal_poc_shared_call_add",
	callDelete: "_mal_poc_shared_call_delete",
	callNamed: "_mal_poc_shared_call_named",
	callFoundGet: "_mal_poc_shared_call_found_get",
	callFoundHas: "_mal_poc_shared_call_found_has",
	callFoundSet: "_mal_poc_shared_call_found_set",
	callFoundAdd: "_mal_poc_shared_call_found_add",
	callFoundDelete: "_mal_poc_shared_call_found_delete",
	mapMethod: "_mal_poc_shared_map_method",
	setMethod: "_mal_poc_shared_set_method",
	collectionMethod: "_mal_poc_shared_collection_method",
	unresolvedCall: "_mal_poc_shared_unresolved_call",
	nativeDirectCall: "_mal_poc_shared_native_direct_call",
	nativeCall: "_mal_poc_shared_native_call",
	forwardedCall: "_mal_poc_shared_forwarded_call",
	boundCall: "_mal_poc_shared_bound_call",
	viewElement: "_mal_poc_shared_view_element",
	privateShape: "_mal_poc_shared_private_shape",
	movedFields: "_mal_poc_shared_moved_fields",
	sparseElement: "_mal_poc_shared_sparse_element",
	textUnit: "_mal_poc_shared_text_unit",
	siteSlot: "_mal_poc_shared_site_slot",
	siteValue: "_mal_poc_shared_site_value",
	siteStore: "_mal_poc_shared_site_store",
	checkedMethod: "_mal_poc_shared_checked_method",
	newObject: "_mal_poc_shared_new_object",
	construct: "_mal_poc_shared_construct",
	constructOwn: "_mal_poc_shared_construct_own",
} as const;

/**
 * The helpers that are shared code as well, which starts like the C function here and leaves to
 * that what only the runtime can do.
 */
export const RUNTIME_HALVES = {
	arrayAppend: "_mal_poc_array_append_in_runtime",
	getElement: "_mal_poc_get_element_in_runtime",
	getFixed: "_mal_poc_get_fixed_in_runtime",
	getNamed: "_mal_poc_get_in_runtime",
	hasProperty: "_mal_poc_has_property_in_runtime",
	instanceOf: "_mal_poc_instance_of_in_runtime",
	ownPropertyTest: "_mal_poc_has_own_property_in_runtime",
	setElement: "_mal_poc_set_element_in_runtime",
	setElementSloppy: "_mal_poc_set_element_sloppy_in_runtime",
	setNamed: "_mal_poc_set_in_runtime",
	setNamedSloppy: "_mal_poc_set_sloppy_in_runtime",
	object: "_mal_poc_object_new_in_runtime",
} as const;

/** The scalar caller-saved value registers. Pack shims save exactly these homes. */
export const KEPT_REGISTERS = {
	arm64: {
		general: [8, 12, 13, 14, 15],
		double: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
	},
	x64: { general: [6, 7], double: [5, 6, 7, 8, 9, 10, 11] },
} as const;

/** Helpers callable with register arguments alone on both targets. */
export const KEPT_HELPERS = [
	HELPERS.enter,
	HELPERS.loopBoundary,
	HELPERS.getNamed,
	HELPERS.getFixed,
	HELPERS.getElement,
	HELPERS.setFixedSymbol,
	HELPERS.presentElement,
	HELPERS.argumentsElement,
	HELPERS.setNamed,
	HELPERS.setNamedSloppy,
	HELPERS.storeField,
	HELPERS.newInstance,
	HELPERS.learnFields,
	HELPERS.setElement,
	HELPERS.setElementSloppy,
	HELPERS.binary,
	HELPERS.strictEquals,
	HELPERS.stringEqualsCodeUnit,
	HELPERS.negate,
	HELPERS.unary,
	HELPERS.toNumber,
	HELPERS.number,
	HELPERS.toString,
	HELPERS.builtin,
	HELPERS.native,
	HELPERS.propertyKey,
	HELPERS.codeUnit,
	HELPERS.string,
] as const;

const keptEntries = new Map<string, { general: string; both: string; narrow: string }>(
	KEPT_HELPERS.map((name) => [
		name,
		{
			general: `${name}_kept_general`,
			both: `${name}_kept`,
			narrow: `${name}_kept_narrow`,
		},
	]),
);
const doublesEntries = new Set([...keptEntries.values()].map(({ both }) => both));

export const KEEP_GENERAL = 1;
export const KEEP_DOUBLE = 2;

export function keptEntry(
	symbol: string,
	kept: number,
	narrow = false,
): string | undefined {
	if (kept === 0) return symbol;
	const entry = keptEntries.get(symbol);
	if (narrow) return entry?.narrow;
	return kept === KEEP_GENERAL ? entry?.general : entry?.both;
}

export function keptDoubles(symbol: string): boolean {
	return doublesEntries.has(symbol);
}

/** Native callbacks whose identity licenses a generated Number kernel. */
export const MATH_CALLBACKS = {
	max: "_mal_builtin_math_max",
	min: "_mal_builtin_math_min",
	trunc: "_mal_builtin_math_trunc",
} as const;

/** The code of the functions of `Math` that compiled code calls, by name. It computes the others. */
export const MATH_ENTRIES: ReadonlyMap<string, string> = new Map(
	[
		"pow",
		"hypot",
		"atan2",
		"f16round",
		"cbrt",
		"exp",
		"expm1",
		"log",
		"log1p",
		"log10",
		"log2",
		"sin",
		"cos",
		"tan",
		"asin",
		"acos",
		"atan",
		"sinh",
		"cosh",
		"tanh",
		"asinh",
		"acosh",
		"atanh",
	].map((name) => [name, `_mal_known_native_mal_builtin_math_${name}`]),
);

/** Method identities consumed by the array iteration guard. */
export const ArrayIterationMethod = {
	forEach: 0,
	some: 1,
	every: 2,
	find: 3,
	findIndex: 4,
	map: 5,
	filter: 6,
	reduce: 7,
	reduceRight: 8,
	findLast: 9,
	findLastIndex: 10,
	flatMap: 11,
} as const;

/** The callbacks of the `DataView` accessors that generated code performs itself. */
export const DATA_VIEW_CALLBACKS = {
	getInt8: "_mal_dv_get_int8",
	getUint8: "_mal_dv_get_uint8",
	getInt16: "_mal_dv_get_int16",
	getUint16: "_mal_dv_get_uint16",
	getInt32: "_mal_dv_get_int32",
	getUint32: "_mal_dv_get_uint32",
	getFloat32: "_mal_dv_get_float32",
	getFloat64: "_mal_dv_get_float64",
	setInt8: "_mal_dv_set_int8",
	setUint8: "_mal_dv_set_uint8",
	setInt16: "_mal_dv_set_int16",
	setUint16: "_mal_dv_set_uint16",
	setInt32: "_mal_dv_set_int32",
	setUint32: "_mal_dv_set_uint32",
	setFloat32: "_mal_dv_set_float32",
	setFloat64: "_mal_dv_set_float64",
} as const;

/** The native callback that owns a Buffer numeric reader's access descriptor. */
export const BUFFER_READ_CALLBACK = "_mal_node_buffer_read_number";
/** The immutable descriptor carried by native Buffer accessors. */
export const BufferNumberAccess = {
	slot: 1,
	unsigned: 0,
	signed: 1,
	widthShift: 4,
	littleEndian: 0x100,
} as const;

/** `MalPocBinaryOp`: the operator `mal_poc_binary` applies. */
export const BinaryCode = {
	add: 0,
	sub: 1,
	mul: 2,
	div: 3,
	mod: 4,
	lt: 5,
	le: 6,
	gt: 7,
	ge: 8,
	eq: 9,
	ne: 10,
	strictEq: 11,
	strictNe: 12,
	pow: 13,
	bitAnd: 14,
	bitOr: 15,
	bitXor: 16,
	shiftLeft: 17,
	shiftRight: 18,
	shiftRightUnsigned: 19,
} as const;

/** `MalPocUnaryOp`: the operator `mal_poc_unary` applies. */
export const UnaryCode = {
	bitNot: 0,
	typeOf: 1,
	toNumeric: 2,
	increment: 3,
	decrement: 4,
} as const;

/** NaN-boxed immediates from `runtime/src/value.h`. */
export const Value = {
	null: 0xfff9_0000_0000_0000n,
	undefined: 0xfff9_0000_0000_0001n,
	true: 0xfff9_0000_0000_0003n,
	false: 0xfff9_0000_0000_0002n,
	nan: 0x7ff8_0000_0000_0000n,
	/** Taken so that an int32 shifted right by 34 bits ends in `VM_ADDRESS_LOW`. */
	int32Tag: 0xfff4_0000_0000_0000n,
	/** An absent slot of an array's dense elements. */
	hole: 0xfff9_0000_0000_0008n,
	/** The least heap reference; every heap reference compares at or above it, unsigned. */
	heapLow: 0xfffa_0000_0000_0000n,
	objectClass: 0xfffd,
	/** The marker of an uninitialized binding and of a finished iterator step; no JavaScript value. */
	empty: 0xfff9_0000_0000_0009n,
	/** A deferred array in an ordinary own field, materialized by the runtime. */
	lazyArray: 0xfff9_0000_0000_000bn,
	/** The bits of a heap reference that hold the cell address. */
	payload: 0x0000_ffff_ffff_ffffn,
} as const;

/** `value >> 48` (arithmetic) of an int32-tagged value. */
export const INT32_CLASS = -12;
/** `value >> 48` of the first non-number class; numbers compare below it as unsigned. */
export const STATIC_CLASS_HIGH = 0xfff9;
/** `value >> 48` (arithmetic) of a string. */
export const STRING_CLASS = -6;
/** `value >> 48` (arithmetic) of a symbol. */
export const SYMBOL_CLASS = -5;
/** `value >> 48` (arithmetic) of a BigInt. */
export const BIGINT_CLASS = -4;
/** `value >> 48` (arithmetic) of an object that is neither an Array nor a function. */
export const OBJECT_CLASS = -3;
/** `value >> 48` (arithmetic) of an Array. */
export const ARRAY_CLASS = -2;
/** `value >> 48` (arithmetic) of a function that isn't a Proxy. */
export const CALLABLE_CLASS = -1;
/** The least value of that class, which is the last one. */
export const CALLABLE_LOW = 0xffff_0000_0000_0000n;

export const VM_ISOLATE_OFFSET = 16;
/** Whether a store has to tell the collector what it replaces. */
export const VM_MARKING_OFFSET = 76;
export const ISOLATE_PROTOTYPE_EPOCH_OFFSET = 8;
export const ISOLATE_ADDITIONS_OFFSET = 64;
/**
 * The VM's rows of how the objects of a constructor begin, by the address of new.target from
 * the bit on that tells functions apart. Each is a `MalPocLayout`, then the code of that
 * function, or zero when it is no constructor that gets its `this` from the caller.
 */
export const CONSTRUCTION_ROWS_BITS = 6;
export const CONSTRUCTION_ADDRESS_SHIFT = 5;
export const CONSTRUCTION_ROW_SHIFT = 7;
export const CONSTRUCTION_CODE_OFFSET = 96;
/** The isolate's rows for names that ordinary objects got, by shape, prototype and key. */
export const ADDITION_ROWS_BITS = 9;
export const ADDITION_ROW_SIZE = 48;
export const ADDITION_KEY_SPREAD = 0x9e3779b1n;
export const ADDITION_SHAPE_OFFSET = 0;
export const ADDITION_KEY_OFFSET = 8;
export const ADDITION_PROTOTYPE_OFFSET = 16;
export const ADDITION_EPOCH_OFFSET = 24;
/** The shape word that an object has then, or zero. */
export const ADDITION_CHILD_OFFSET = 32;
export const ADDITION_SLOT_OFFSET = 40;
/**
 * The VM's rows of prototypes, for `instanceof`. The row of a prototype is that of its hash or
 * the next one, where the word at this offset is its address. A site has the index of the word
 * that would be its constructor's prototype in the first row.
 */
export const VM_ANCESTRY_HEADS_OFFSET = 208;
export const ANCESTRY_ROWS_BITS = 8;
export const ANCESTRY_ROW_SHIFT = 7;
export const HEAP_MARK_OFFSET = 2;
export const HEAP_DIRTY_OFFSET = 3;
export const HEAP_OLD = 1;
export const HEAP_REMEMBERED = 1;
/** An Array whose elements are remembered from its scan start on. */
export const HEAP_REMEMBERED_RANGE = 2;

/** `offsetof(MalEnv, slots)`: where a capture vector's first slot lives. */
export const CAPTURE_SLOTS_OFFSET = 24;

/**
 * An iterator record is this many words, in the frame or in a private MalEnv vector. The
 * last one tells what the others are. It is 0 for an active Array cursor, and up to
 * `ENTRY_CURSOR + ENTRY_PARTS` the iterator is one of an Array that does not exist.
 */
export const ITERATOR_RECORD_WORDS = 3;
export const FRAME_TEXT_WORDS = 9;
export const EXHAUSTED_ARRAY_CURSOR = 1;
/** Plus how many the reader took of the parts of an entry, which are the first two words. */
export const ENTRY_CURSOR = 2;
export const ENTRY_PARTS = 2;
/** What a step gives when it left the entry in its reader's record instead. */
export const ENTRY_APART = Value.hole;

/**
 * `offsetof(MalVm, completion.kind)`, a byte that is zero except while an exception is
 * pending, so code tests it inline after a helper call.
 */
export const VM_COMPLETION_KIND_OFFSET = 0;

/**
 * `offsetof(MalVm, stack_limit)`: the lowest address SP may reach once a frame is
 * allocated, or 0 when the platform's stack bounds are unknown.
 */
export const VM_STACK_LIMIT_OFFSET = 24;
/**
 * `offsetof(MalVm, entry_stack_limit)`: the stack limit, raised above every address
 * while the collector or a termination request waits for the next function entry.
 */
export const VM_ENTRY_STACK_LIMIT_OFFSET = 32;
/** Outermost loop polls compare their frame record against this address. */
export const VM_LOOP_BOUNDARY_OFFSET = 40;

export const VM_ROOT_FRAME_HEAD_OFFSET = 48;
/**
 * `offsetof(MalVm, call_entries)` and `offsetof(MalVm, function_capacity)`: a table of
 * that many entries, by function index. An ordinary call may enter a function through its
 * entry. One that it may not enter, such as a class, has null there.
 */
export const VM_CALL_ENTRIES_OFFSET = 64;
export const VM_CALL_ENTRY_COUNT_OFFSET = 72;
/** The low half of the address of every VM, which is the high half of the least object. */
export const VM_ADDRESS_LOW = 0xfffd_0000;
/** `offsetof(MalVm, compiled_words)`: where the VM has `VM_WORDS`. */
export const VM_WORDS_OFFSET = 80;

/** A stack-owned MalRootFrame and its embedded MalFrameDescriptor. */
export const RootFrame = {
	prev: 0,
	descriptor: 8,
	slots: 16,
	inactive: 24,
	inactiveTail: 32,
	inactiveCount: 40,
	env: 48,
	args: 56,
	argc: 64,
	descriptorOffset: 72,
	slotCount: 76,
	values: 80,
} as const;

/**
 * What an epoch of the VM, a u64, holds until the program first changes something that it
 * protects. It never returns to it.
 */
export const SEMANTIC_EPOCH_INITIAL = 1;

/**
 * Words of the VM in a pack without realms. Realms move them, so code takes them from the
 * table of its pack. For the primordial epoch, reading `Math` and its members runs no code
 * and yields the realm's own builtins while it is the initial one, and for the epoch of
 * array iteration, opening an iterator finds what the language defines.
 *
 * The heap has a `MalHeapCellCursor` per size class at `cellCursors`: a word with a bit for
 * each free cell, then the block and the address of the cell of the lowest bit. The bit's
 * position times the class's cell size is added to that. The word at `freshMark` is what a new
 * cell's header has besides its type. It is zero while only the runtime may take a cell.
 *
 * `shapeRoot` is the shape without properties, which an Array begins with, and
 * `codeUnitStrings` has the strings of one unit below `CODE_UNIT_STRINGS`, by that unit: null
 * until one was asked for.
 */
export const PlainVm = {
	primordialEpoch: 78152,
	watchedMethodsEpoch: 78104,
	watchedObjectsEpoch: 78096,
	arrayElementsEpoch: 78088,
	arrayIterationEpoch: 78120,
	cellCursors: 21448,
	freshMark: 23436,
	shapeRoot: 23448,
	codeUnitStrings: 72280,
	chainRows: 2520,
	missingRows: 2528,
	propertyRows: 2512,
	constructions: 78160,
	atomRows: 86352,
	heapEpoch: 24032,
} as const;

/** Offsets in or to the saved frame of a running coroutine. */
export const CoroutineFrame = {
	generator: 24,
	asyncFunction: 8,
	registers: 8,
	point: 72,
	references: 76,
} as const;

/** The same with realms, and where the VM keeps those. */
export const RealmVm = {
	primordialEpoch: 75568,
	watchedMethodsEpoch: 75520,
	watchedObjectsEpoch: 75512,
	arrayElementsEpoch: 75504,
	arrayIterationEpoch: 75536,
	cellCursors: 21432,
	freshMark: 23420,
	shapeRoot: 23432,
	codeUnitStrings: 69696,
	intrinsics: 24160,
	currentRealm: 24176,
	chainRows: 2504,
	missingRows: 2512,
	propertyRows: 2496,
	atomRows: 83768,
	heapEpoch: 24016,
} as const;

/** Intrinsics in the VM of a pack without realms. */
export const PlainIntrinsic = {
	objectPrototype: 24176,
	arrayPrototype: 24192,
	stringPrototype: 24440,
	numberPrototype: 24456,
	arrayPush: 24200,
	arrayPop: 26768,
	functionCall: 24232,
	functionApply: 24240,
	dataViewPrototype: 25072,
	mapPrototype: 24640,
	setPrototype: 24664,
} as const;
export type Intrinsic = keyof typeof PlainIntrinsic;

/** The same with realms, from the word at `RealmVm.intrinsics` on. */
export const RealmIntrinsic = {
	objectPrototype: 8,
	arrayPrototype: 24,
	stringPrototype: 272,
	numberPrototype: 288,
	arrayPush: 32,
	arrayPop: 2_600,
	functionCall: 64,
	functionApply: 72,
	dataViewPrototype: 904,
	mapPrototype: 472,
	setPrototype: 496,
} as const satisfies Record<Intrinsic, number>;

/**
 * The cell layouts a property access reads inline before it falls back to its
 * helper. A hit mirrors the runtime's monomorphic cache hit exactly, so it only
 * reads cells whose heap type byte it has checked, and only stores where neither the
 * old nor the new value is a heap reference, which needs no GC barrier.
 */
export const HEAP_TYPE_OFFSET = 0;
/** `MalHeapType` bytes of an ordinary object and an Array. */
export const HeapType = {
	object: 4,
	function: 6,
	nativeFunction: 7,
	boundFunction: 8,
	array: 9,
	map: 10,
	set: 11,
	arrayBuffer: 15,
	typedArray: 16,
	dataView: 17,
	promise: 18,
	proxy: 22,
	date: 23,
	env: 28,
	accessors: 66,
} as const;
export const RealmHeapType = {
	object: 4,
	function: 7,
	nativeFunction: 8,
	boundFunction: 9,
	array: 10,
	map: 11,
	set: 12,
	arrayBuffer: 16,
	typedArray: 17,
	dataView: 18,
	promise: 19,
	proxy: 23,
	date: 24,
	env: 29,
	accessors: 67,
} as const;
/** Whether a Proxy has a [[Call]] internal method, a byte that never changes. */
export const PROXY_CALLABLE_OFFSET = 40;
/** `MalFunctionObject`'s i32 index of its definition row, and its creation environment. */
export const FUNCTION_INDEX_OFFSET = 24;
/** The word that has how many slots the objects of a function get, and changes with that. */
export const FUNCTION_SETTLED_OFFSET = 28;
/** Zero once a function has settled how many slots the objects it constructs get. */
export const FUNCTION_WINDOW_OFFSET = 30;
export const FUNCTION_ENVIRONMENT_OFFSET = 32;
/** The `MalFunction` rows of the program, by that index, and what a construction asks of one. */
export const VM_RUNTIME_IMAGE_OFFSET = 2264;
export const IMAGE_FUNCTION_COUNT_OFFSET = 0;
export const IMAGE_FUNCTIONS_OFFSET = 8;
export const DEFINITION_SIZE = 64;
export const DEFINITION_CODE_OFFSET = 0;
export const DEFINITION_KIND_OFFSET = 28;
export const DEFINITION_KIND_NORMAL = 0;
export const DEFINITION_DERIVED_OFFSET = 51;
export const DEFINITION_HAS_PROTOTYPE_OFFSET = 54;
/** What to enter for a callable that is no Proxy; see `negated_call_entry`. */
export const PLAIN_FUNCTION_ENTRY_OFFSET = 40;
/** The realm a function was created in, which only a pack with realms records. */
export const RealmFunction = { realm: 40 } as const;
/** The immutable state read by a bound function's ordinary-call dispatch. */
export const BoundFunction = { target: 48, receiver: 56, count: 64, args: 72 } as const;
export const NATIVE_CALLBACK_OFFSET = 56;
export const NATIVE_SLOTS_OFFSET = 64;
/**
 * Whether the runtime entry of a built-in function that answers without a safepoint is at
 * `NATIVE_DIRECT_OFFSET`. It takes a compiled function's registers, with at most
 * `NATIVE_DIRECT_ARGUMENTS` arguments in them.
 */
export const NATIVE_HAS_DIRECT_OFFSET = 76;
export const NATIVE_DIRECT_OFFSET = 80;
export const RealmNativeFunction = { realm: 80, direct: 88 } as const;
export const NATIVE_DIRECT_ARGUMENTS = 2;
/** How many arguments `callDispatched` takes in registers. A longer list comes as a vector. */
export const DISPATCHED_ARGUMENTS = 3;
/** `MalObject`'s flag halfword. */
export const OBJECT_FLAGS_OFFSET = 4;
export const OBJECT_PROTOTYPE_FLAG = 1 << 5;
/** `watched_method_proto` and `primordial_locked`, which mark a built-in object, whatever its heap type. */
export const OBJECT_BUILTIN_FLAGS = (1 << 6) | (1 << 10);
/** The byte that says how many fields a compact object has room for. */
export const OBJECT_SLOT_CAPACITY_OFFSET = 6;
/** The `storage_kind` bits; they are zero for compact storage. */
export const OBJECT_STORAGE_MASK = 3 << 14;
/** Set when the object has a `MalObjectStorage`, in its cell or elsewhere. */
export const OBJECT_STORAGE_RECORD = 2 << 14;
/** Set when named fields aren't in the cell: with a record elsewhere, or without any fields yet. */
export const OBJECT_EXTERNAL_STORAGE = 1 << 14;
/** The byte of an object whose value says that a function borrows its definition's properties. */
export const OBJECT_BORROWS_OFFSET = 7;
export const OBJECT_BORROWS = 255;
/** An object's shape word: its shape, with the number of its layout and `OBJECT_STATE` above that. */
export const OBJECT_SHAPE_OFFSET = 8;
/**
 * Set in the shape word of an object that has a storage record. Without it the prototype and
 * the shape's fields are in the cell, and the object has no other properties but those that
 * its heap type has in its own way.
 */
export const OBJECT_RECORDED_BIT = 63;
export const OBJECT_RECORDED = 1n << BigInt(OBJECT_RECORDED_BIT);
/** Set in the shape word of an object whose writes other code has to know of. */
export const OBJECT_OBSERVED_BIT = 62;
export const OBJECT_OBSERVED = 1n << BigInt(OBJECT_OBSERVED_BIT);
/** Set in the shape word of an object that has a storage record but its fields in the cell. */
export const OBJECT_HOLDS_FIELDS_BIT = 61;
/**
 * Set in the shape word of an object whose storage record is in the cell and says where its
 * fields are, when compiled code can read those without a look at the type.
 */
export const OBJECT_FIELDS_BESIDE_BIT = 60;
/** All bits of a shape word that say something about the object and not about its shape. */
const OBJECT_STATE = 0xfn << BigInt(OBJECT_FIELDS_BESIDE_BIT);
/** Where the shape word has the number of the object's layout, which `MalShape` has as well. */
export const OBJECT_LAYOUT_SHIFT = 48;
/** Where the number of the layout and the state bits above it are, as a halfword. */
export const OBJECT_LAYOUT_OFFSET = OBJECT_SHAPE_OFFSET + OBJECT_LAYOUT_SHIFT / 8;
/** How many bits the number of a layout has, with the state of the object in those above. */
export const OBJECT_LAYOUT_BITS = OBJECT_FIELDS_BESIDE_BIT - OBJECT_LAYOUT_SHIFT;
/**
 * The parts of a shape word by what they keep. What a cache has is the address alone, and what
 * a site has of an own field, or a private name of itself, is a word with the layout.
 */
export const ShapeWord = {
	address: (1n << BigInt(OBJECT_LAYOUT_SHIFT)) - 1n,
	recorded: (1n << BigInt(OBJECT_LAYOUT_SHIFT)) - 1n + OBJECT_RECORDED,
	state: (1n << BigInt(OBJECT_LAYOUT_SHIFT)) - 1n + OBJECT_STATE,
	layout: (1n << BigInt(OBJECT_FIELDS_BESIDE_BIT)) - 1n,
} as const;
/**
 * `MalShape`'s u8 count of properties and u8 end of its slots, and its `MalShapeProp` rows, which
 * begin with the key. The rows in the order of the names have the slot of the property behind it,
 * the rows by slot the place of the property among the others.
 */
export const SHAPE_COUNT_OFFSET = 4;
export const SHAPE_LAYOUT_OFFSET = 6;
export const SHAPE_PROPERTIES_OFFSET = 8;
export const SHAPE_SLOT_END_OFFSET = 5;
export const SHAPE_BY_SLOT_OFFSET = 56;
export const SHAPE_PROPERTY_SIZE = 16;
export const SHAPE_PROPERTY_PLACE_OFFSET = 8;
/** The byte of a row whose bit `SHAPE_ACCESSOR_BIT` says that the property has no value. */
export const SHAPE_PROPERTY_ATTRIBUTES_OFFSET = 12;
/** Right behind the attributes, and zero unless the field has a type. */
export const SHAPE_PROPERTY_TYPED_OFFSET = 13;
export const SHAPE_WRITABLE_BIT = 0;
export const SHAPE_ACCESSOR_BIT = 3;
export const ENUMERATION_MISS_LIMIT = 8;
/** What a property has none of unless a store has to do more than write its value. */
export const SHAPE_SPECIAL_ATTRIBUTES = 0xf8;
/** The Array of names that every `for…in` over an object of the shape reads. */
export const SHAPE_FOR_IN_KEYS_OFFSET = 32;
/** `MalSymbol`'s flag word; its high bits are the one-based property hint of a private name. */
export const SYMBOL_FLAGS_OFFSET = 4;
export const SYMBOL_HINT_SHIFT = 6;
/** The shape that the hint of a private name was last found in. */
export const SYMBOL_PRIVATE_SHAPE_OFFSET = 8;
/** A compact object's first field, after the object and its prototype word. */
export const OBJECT_COMPACT_FIELDS_OFFSET = 24;
/** `MAL_SHAPE_MAX_INLINE_SLOTS`: the most fields that an object keeps by its shape. */
export const MAX_SHAPED_FIELDS = 255;
/** `MAL_SHAPE_ORDINARY_SLOTS`: the most properties an object holds before it becomes a dictionary. */
export const ORDINARY_SHAPED_FIELDS = 64;
/**
 * The word after the object prefix: external storage's `MalObjectStorage` pointer,
 * or where embedded storage begins. Either storage points at its fields
 * `STORAGE_FIELDS_OFFSET` into it.
 */
export const OBJECT_STORAGE_OFFSET = 16;
export const STORAGE_PROTOTYPE_OFFSET = 0;
export const STORAGE_FIELDS_OFFSET = 8;
/** The table of the properties that aren't in the shape, or null. */
export const STORAGE_OVERFLOW_OFFSET = 16;
/** `MalTable`'s byte that says that its values are still those of an object literal. */
export const TABLE_AS_MADE_OFFSET = 39;
/**
 * `MalTable`'s word of flags, and the bytes in it without which a store into a row has to do no
 * more than write the value: that of `process.env`, and the one at `TABLE_AS_MADE_OFFSET`.
 */
export const TABLE_FLAGS_OFFSET = 36;
export const TABLE_STORE_FLAGS = 0xff0000ff;
/**
 * `MalTable`'s byte with a flag for each kind of key that it ever had a row for: that of strings
 * and that of public symbols, without which all such names of its object are in the shape.
 */
export const TABLE_KEYS_OFFSET = 37;
export const TABLE_NAMES = 1;
export const TABLE_SYMBOLS = 4;
export const TABLE_ORDINAL_INDICES = 32;
/** The live count, row count and capacity, and storage of `MalTable`. */
export const TABLE_SIZE_OFFSET = 8;
export const TABLE_COUNT_OFFSET = 24;
export const TABLE_ENTRY_CAPACITY_OFFSET = 28;
export const TABLE_ROWS_OFFSET = 48;
export const TABLE_INDEX_ORDER_OFFSET = 56;
/** Without a hash index, a table above the small limit has consecutive numeric rows. */
export const TABLE_SLOT_CAPACITY_OFFSET = 16;
export const TABLE_SMALL_MIN_CAPACITY = 4;
/**
 * A `MalTableEntry`: a word with the address of the name, whose upper half says from
 * `TABLE_KIND_SHIFT` on what the row is, and then the value.
 */
export const TABLE_ROW_SIZE = 16;
export const TABLE_ROW_VALUE_OFFSET = 8;
export const TABLE_KIND_SHIFT = 48;
export const TABLE_KIND_BITS = 2;
export const TABLE_STRING_KIND = 2;
export const TABLE_ACCESSOR_BIT = 53;
/** Set when a private element owns what its row points at. */
export const TABLE_OWNS_DATA_BIT = 57;
/**
 * What a row under a number has in the `TABLE_ROW_STATE_BITS` from `TABLE_KIND_SHIFT` on, when it
 * has a value that a program may change, list and remove.
 */
export const TABLE_ROW_STATE_BITS = 10;
export const TABLE_PLAIN_NUMBER = 1 | (7 << 2);
/** `MalString`'s u32 length in UTF-16 code units, where a `MalBigInt` has its sign. */
export const STRING_LENGTH_OFFSET = 4;
/**
 * `MalString`'s word holding its storage kind in the lowest 3 bits and its `latin1` flag right
 * above those. All flags are in the low half of the word, which code loads together with the
 * length. Kinds with `STRING_INDIRECT_STORAGE` set reach their units
 * through other strings: a slice through the flat one at `STRING_PARENT_OFFSET`, from
 * the unit at `STRING_SLICE_START_OFFSET` on, and a rope, which has `STRING_ROPE_STORAGE`
 * set as well, through two of any kind. The rest are flat, with a pointer to their units
 * at `STRING_UNITS_OFFSET`, or the units themselves there when inline.
 */
export const STRING_FLAGS_OFFSET = 8;
export const STRING_INDIRECT_STORAGE = 1 << 2;
export const STRING_ROPE_STORAGE = 1;
export const STRING_PARENT_OFFSET = 16;
export const STRING_SLICE_START_OFFSET = 24;
export const STRING_INLINE_STORAGE = 1;
export const STRING_LATIN1_BIT = 3;
/** The bits of both, and what those are for units of one byte in the cell of the string. */
export const STRING_KIND_BITS = 4;
export const STRING_INLINE_LATIN1 = STRING_INLINE_STORAGE | (1 << STRING_LATIN1_BIT);
/** Set in an atom, the one string of its content that literals and property keys share. */
export const STRING_ATOM_BIT = 6;
/** Set in a string that is known not to be the text of an index. */
export const STRING_NO_INDEX_BIT = 5;
export const STRING_UNITS_OFFSET = 16;
/**
 * The first two words of a `MalPocSite`: a shape that has the site's name as an own data
 * property, writable for a store, and which word of a compact object that field is.
 */
export const SITE_OWN_SHAPE_OFFSET = 0;
export const SITE_OWN_FIELD_OFFSET = 8;
/**
 * As many objects as a site may take for the one that it reads each time. The row behind the
 * site counts them where another one has `SITE_OWN_FIELD_OFFSET`.
 */
export const SITE_FIXED_OBJECTS = 4;
/**
 * How often an `instanceof` site records a constructor of its own, before it leaves the ones
 * that it sees to the rows that all sites share. It counts them at `SITE_OWN_FIELD_OFFSET`.
 */
export const INSTANCE_RECORDS = 32;
export const SITE_KEY_OFFSET = 16;
/** The `MalInlineCache` inside a `MalPocSite`, and its fields. */
export const SITE_CACHE_OFFSET = 24;
export const CACHE_SHAPE_OFFSET = 0;
export const CACHE_KEY_OFFSET = 8;
export const CACHE_MODE_OFFSET = 67;
export const CACHE_VALUE_OFFSET = 16;
export const CACHE_OBJECT_OFFSET = 24;
/** The position of a row in an object's table, plus one. Whether it still has the name is for the reader to see. */
export const CACHE_TABLE_ROW_OFFSET = 24;
/** The words of a `MalPocLayout`, which takes the place of a site. */
export const LAYOUT_HEADER_OFFSET = 0;
export const LAYOUT_SHAPE_OFFSET = 8;
/** How often it is asked to learn before code stops asking. */
export const LAYOUT_ATTEMPTS = 32;
/** In the counts for `learnFields`: the object has slots from the constructor of a parent. */
export const FIELDS_BEHIND_PARENT = 1 << 15;
/** In the counts for `newInstance`: the object keeps slots, so its layout starts with those. */
export const INSTANCE_KEEPS_SLOTS = 1 << 15;
export const LAYOUT_SETTLED_OFFSET = 20;
/**
 * The function that the layout serves as it is, without a look at what follows. The runtime
 * clears it when that function changes. Behind it is the address of the prototype.
 */
export const LAYOUT_SERVED_OFFSET = 24;
export const LAYOUT_PROTOTYPE_OFFSET = 88;
export const LAYOUT_CURSOR_OFFSET = 40;
export const LAYOUT_CELL_SIZE_OFFSET = 44;
export const LAYOUT_PROTOTYPE_SLOT_OFFSET = 48;
export const LAYOUT_SPARE_START_OFFSET = 52;
export const LAYOUT_SPARE_END_OFFSET = 56;
export const LAYOUT_CONSTRUCTOR_OFFSET = 80;
/**
 * The shape for which the row's value is what an object has for the name, or lacks, as a
 * `RowShape`. The object has the prototype behind it, at `CACHE_PROTO_OFFSET`, and no property
 * outside its shape. A change to the prototypes clears the row.
 */
export const CACHE_ANSWERED_SHAPE_OFFSET = 24;
export const CACHE_PROTO_OFFSET = 32;
/** A row of own fields: the slot in the row's shape, then more shapes and the slot in each. */
export const CACHE_SLOT_OFFSET = 56;
export const CACHE_OTHER_SHAPES_OFFSET = 32;
export const CACHE_OTHER_SLOTS_OFFSET = 57;
export const CACHE_OTHER_SHAPES = 3;
export const CACHE_WATCHED_EPOCH_OFFSET = 32;
export const CACHE_POLY_COUNT_OFFSET = 66;
export const CACHE_RECEIVER_TYPE_OFFSET = 68;
export const CACHE_MODE_INHERITED_VALUE = 1;
export const CACHE_MODE_PRIMITIVE_VALUE = 2;
export const CACHE_MODE_TYPED_ARRAY_LENGTH = 10;
export const CACHE_MODE_WATCHED_VALUE = 15;
export const CACHE_MODE_OWN_TABLE = 9;
export const CACHE_MODE_OWN_ACCESSOR_SLOT = 27;
export const CACHE_MODE_INHERITED_GETTER = 13;
export const CACHE_MODE_INHERITED_SETTER = 14;
/**
 * The getter of the cell that the field of an own accessor has when that has a setter, which
 * is the next word. Without one the field has the getter itself.
 */
export const ACCESSORS_GETTER_OFFSET = 8;
export const ACCESSORS_KIND_OFFSET = 4;
export const ACCESSORS_SLOT_OFFSET = 5;
export const ACCESSORS_SHAPE_WORD_OFFSET = 24;
export const AccessorKind = { ordinary: 0, value: 1, slot: 2 } as const;
/** What `CACHE_SLOT_OFFSET` has in a row that says no slot. */
export const CACHE_NO_SLOT = 0xff;
/**
 * A row of an inherited accessor has it for a second shape as well, whose prototype lies two
 * words behind the first one.
 */
export const CACHE_ACCESSOR_ROWS = 2;
export const CACHE_OTHER_ACCESSOR_SHAPE_OFFSET = 24;
export const CACHE_OTHER_ACCESSOR_OFFSET = 57;
/** A name that isn't there. A row that answers also does for the two shapes behind the prototype. */
export const CACHE_MODE_MISSING = 7;
export const CACHE_MISSING_SHAPES_OFFSET = 40;
export const CACHE_SIZE = 72;
/**
 * The VM's rows for names that ordinary objects inherit or lack, at `chainRows`: two for each
 * hash of a shape, a prototype and a name, the second so many rows behind the first. Those at
 * the address of a constructor can have that as their key, for `instanceof`.
 */
export const CHAIN_ROWS_BITS = 12;

/** `MalBuiltinMissingRow`: a name that nothing on a chain of built-in prototypes has. */
export const MISSING_ROWS_BITS = 8;
export const MISSING_ROW_SIZE = 24;
export const MISSING_KEY_OFFSET = 0;
export const MISSING_PROTOTYPE_OFFSET = 8;
export const MISSING_EPOCH_OFFSET = 16;
export const CHAIN_ROWS_SPREAD = 0x9e3779b97f4a7c15n;
/**
 * The VM's rows for strings that were asked for as names, at `atomRows`, by their address. One
 * has the atom of its string, or null, while its epoch is the heap's.
 */
export const ATOM_ROWS_BITS = 8;
export const ATOM_ROWS_SHIFT = 5;
export const ATOM_ROW_SIZE = 24;
export const ATOM_ROW_ATOM_OFFSET = 8;
export const ATOM_ROW_EPOCH_OFFSET = 16;
/**
 * The VM's rows for the properties of ordinary objects, at `propertyRows`, by shape and name. A
 * row with the name has the slot of the field, and whether a store only has to write that. With
 * `PROPERTY_ROW_ABSENT` or `PROPERTY_ROW_INHERITED` added to the name, the shape lacks it, and
 * the row says what the prototype chain has while the epoch in place of the slot is the isolate's.
 */
export const PROPERTY_ROWS_BITS = 14;
export const PROPERTY_ROWS_SPREAD = 0x9e3779b1n;
export const PROPERTY_ROW_SIZE = 32;
export const PROPERTY_ROW_KEY_OFFSET = 8;
export const PROPERTY_ROW_PROTOTYPE_OFFSET = 16;
export const PROPERTY_ROW_SLOT_OFFSET = 24;
/** Whether a row without a slot also holds for a function of that shape. */
export const PROPERTY_ROW_FUNCTION_CHAIN_OFFSET = 29;
export const PROPERTY_ROW_STORABLE_OFFSET = 30;
export const PROPERTY_ROW_ABSENT = 1;
export const PROPERTY_ROW_INHERITED = 2;
export const PROPERTY_ROW_ACCESSOR = 3;
/** Shapes are cells of one size, so these bits of their addresses are the same. */
export const SHAPE_ADDRESS_SHIFT = 6;
/**
 * A store that gives an object of the row's shape its next field, which has the slot at
 * `CACHE_SLOT_OFFSET`, and with that the shape word at `CACHE_CHILD_OFFSET`. It goes for the
 * prototype at `CACHE_OBJECT_OFFSET` and for those at `CACHE_PROTOTYPES_OFFSET`.
 */
export const CACHE_MODE_TRANSITION = 8;
export const CACHE_CHILD_OFFSET = 16;
/** The same for a field that has a type: which layouts its objects have, or if it can have none. */
export const CACHE_MODE_TYPED_TRANSITION = 30;
export const CACHE_TYPE_FIRST_OFFSET = 58;
export const CACHE_TYPE_COUNT_OFFSET = 60;
export const CACHE_TYPE_OPTIONAL_OFFSET = 62;
export const CACHE_PROTOTYPES_OFFSET = 40;
/** `MalArrayObject`'s dense elements, the u32 count of leading dense slots, and flags. */
export const ARRAY_ELEMENTS_OFFSET = 24;
export const ARRAY_DENSE_COUNT_OFFSET = 40;
export const ARRAY_FLAGS_OFFSET = 44;
/** `dense_maybe_holey` and `dense_elements_writable` in the u32 at `ARRAY_FLAGS_OFFSET`. */
export const ARRAY_HOLEY_FLAG = 1 << 3;
export const ARRAY_WRITABLE_FLAG = 1 << 4;
/** `minor_scan_start` fills the bits from here up to `dense_pointer_free`. */
export const ARRAY_SCAN_START_SHIFT = 11;
export const ARRAY_POINTER_FREE_BIT = 31;

/** Where `inline_capacity` starts, the number of elements an Array's own cell has room for. */
export const ARRAY_INLINE_CAPACITY_SHIFT = 6;
/** `sizeof(MalArrayObject)`: an Array's elements when they are in its own cell. */
export const ARRAY_INLINE_ELEMENTS_OFFSET = 48;
/** Room that every small Array has, which keeps literals of any few elements in one size class. */
export const ARRAY_LEAST_INLINE_CAPACITY = 4;

/** Taking a cell for a new object by the cursor of its size class. */
export const CELL_CURSOR_SIZE = 24;
export const CELL_CURSOR_ADDRESS_OFFSET = 16;
export const CELL_UNIT_SHIFT = 4;
export const SMALL_CELL_LIMIT = 128;
/** The `MalEnv` word with its function index and slot count, below its slots. */
export const CAPTURE_COUNT_OFFSET = 16;
export const CAPTURE_PARENT_OFFSET = 8;
/** `sizeof(MalFunctionObject)`, which every closure of compiled code is. */
export const FUNCTION_SIZE = 48;

export const CODE_UNIT_STRINGS = 256;
/** The upper half of what stands for an array of which only the length is read, which is the lower half. */
export const COUNT_HIGH = 0xfff90001;
export const OBJECT_PROTOTYPE_OFFSET = 16;
export const ARRAY_LENGTH_OFFSET = 32;
export const ARRAY_CAPACITY_OFFSET = 36;
export const OBJECT_EXTENSIBLE_FLAG = 1 << 0;
export const ARRAY_LENGTH_WRITABLE_FLAG = 1 << 0;
export const ARRAY_DEOPTED_FLAG = 1 << 2;
export const ARRAY_CONFIGURABLE_FLAG = 1 << 5;
export const ARRAY_SHIFTED_FLAG = 1 << 10;

/** Fixed-view fields from `MalTypedArrayObject` and its `MalArrayBufferObject`. */
export const TYPED_ARRAY_BUFFER_OFFSET = 40;
export const TYPED_ARRAY_BYTE_OFFSET = 52;
export const TYPED_ARRAY_LENGTH_OFFSET = 56;
export const TYPED_ARRAY_FIXED_BOUNDS_OFFSET = 62;
/** The `TypedArrayKind` of a view whose elements code may access inline, else `none`. */
export const TYPED_ARRAY_INLINE_KIND_OFFSET = 63;
export const ARRAY_BUFFER_DATA_OFFSET = 32;
/**
 * Four flag bytes that are all zero for a buffer whose memory stays as it is: it can't
 * resize, isn't shared or immutable, and is still attached.
 */
export const ARRAY_BUFFER_STATE_OFFSET = 52;
/** `MalDataViewObject`. A view over a buffer that can't resize has a fixed extent. */
export const DATA_VIEW_BUFFER_OFFSET = 24;
export const DATA_VIEW_BYTE_OFFSET = 32;
export const DATA_VIEW_LENGTH_OFFSET = 36;

/** `MalTypedArrayKind` discriminants used by native integer-indexed accesses. */
export const TypedArrayKind = {
	int8: 0,
	uint8: 1,
	clamped: 2,
	int16: 3,
	uint16: 4,
	int32: 5,
	uint32: 6,
	float32: 7,
	float64: 8,
	float16: 11,
	none: 255,
} as const;

/**
 * The section holding one `MalPocDefinition` per family. The pack turns the
 * section's rows into function definitions before the VM starts, so a family's
 * object carries everything the runtime needs to create its closures and to name
 * its frames in a stack trace.
 */
export const DEFINITION_SEGMENT = "__DATA";
export const DEFINITION_SECTION = "__mal_poc_defs";
/**
 * The same section in an ELF object. Its name is a C identifier, so GNU ld and lld
 * define `__start_mal_poc_defs` and `__stop_mal_poc_defs` around its rows, and it
 * carries SHF_GNU_RETAIN, since only those symbols reach it under `--gc-sections`.
 */
export const ELF_DEFINITION_SECTION = "mal_poc_defs";
/**
 * `sizeof(MalPocDefinition)`, the fixed part of a row: the entry pointer, the `int32_t`
 * fields at `DefinitionField` and a pointer to a second entry's row. The function's
 * `name` follows as Latin-1 bytes, or as UTF-16 units when any unit exceeds 0xFF, then
 * any worker entry URL aliases, each padded to
 * `DEFINITION_ALIGNMENT`, and last what its copied positions stand for.
 * The pack walks the variable-size rows to assign their function indices.
 */
export const DEFINITION_HEADER_SIZE = 80;
export const DEFINITION_ALIGNMENT = 8;
export const DefinitionField = {
	length: 8,
	/**
	 * In a row that the pack has numbered: how far from the VM the family's state block
	 * starts, which holds its `MalPocSite` rows and then its interned-key words, all zero
	 * when the isolate starts. Everything compiled code changes at run time lives there, so
	 * isolates that run one image never see each other's atoms and shapes.
	 */
	state: 8,
	parameterCount: 12,
	/**
	 * In a numbered row of a module body: how far from the VM its cells start, which are the
	 * bindings that other code can observe, each empty until initialized.
	 */
	cells: 12,
	/** Zero in an object; the pack's function index for the row once it runs. */
	function: 16,
	/** The name's length in code units, or `ENTRY_NAME_LENGTH`. */
	nameLength: 20,
	/** `DefinitionFlag` bits. */
	flags: 24,
	/** Rows of the family's position table. */
	positionCount: 28,
	/** Where the position table starts, in bytes from the entry. */
	positions: 32,
	/** The portable path length or the native displacement from this field. */
	file: 36,
	/**
	 * The 1-based line and 0-based column of the declaration that lowered the
	 * family, which its positions count from. They are the only fields that depend
	 * on where the declaration sits in its file, so a build writes them into the row
	 * at `FamilyOutput.origin` without emitting the family again; see `stampOrigin`.
	 */
	line: 40,
	column: 44,
	/** The `MalPocSite` rows of the family's state block in each isolate. */
	siteCount: 48,
	/** The interned-key words that follow them. */
	keyCount: 52,
	attachmentBytes: 56,
	/** How many of the last position rows a copied body reports; see `COPIED_ROW_SIZE`. */
	copiedCount: 60,
	/**
	 * Points at the row of the function's entry that takes Numbers from C, or null. In the
	 * row of a private entry, at that of its function.
	 */
	numbers: 64,
	/** Points at the row returning iterator result fields, when available. */
	iteratorNext: 72,
} as const;

/** The name length of a private entry, which traces show as its function. */
export const ENTRY_NAME_LENGTH = -1;

/** `MalPocDefinitionFlag`: what a definition row says about its function besides its fields. */
export const DefinitionFlag = {
	/** The name is UTF-16 rather than Latin-1. */
	wideName: 1,
	/** The function is a constructor and gets a `prototype` object, as a declaration does. */
	constructor: 2,
	classConstructor: 4,
	derivedConstructor: 8,
	commonJS: 16,
	/** An async function, whose calls return its result promise. */
	async: 32,
	generator: 64,
	/**
	 * The entry launcher of a program that evaluates its modules through module
	 * records, which take one global slot per module of its graph.
	 */
	moduleGraph: 128,
	preciseRoots: 256,
	workerEntry: 512,
	poolEntry: 1024,
	/**
	 * The entry launcher of an ES module, which Node evaluates inside a promise job:
	 * the microtasks it queues run before the `process.nextTick` callbacks, where a
	 * CommonJS entry or a script runs its ticks first.
	 */
	moduleEntry: 2048,
	/** A constructor in sloppy code, whose function object owns `arguments` and `caller`. */
	sloppy: 4096,
	/** A coroutine no resumption of which reads `this`, so a suspended activation drops it. */
	releasesReceiver: 8192,
	/** Nothing of its arguments is observable but what a call can pass in registers. */
	readsRegistersAlone: 16384,
	/** Synchronous generator rows use one otherwise unused count bit. */
	firstGeneratorRun: 32768,
	/**
	 * Higher bits carry the number of binding cells owned by a module body, the number of
	 * module records of a `moduleGraph` launcher, which owns no cells, the number of
	 * fields that a `constructor` is known to give its instances, or the number of names that
	 * the module of a `commonJS` wrapper is known to export.
	 */
	countShift: 15,
} as const;

/**
 * The words `mal_poc_await` reads, by index: the suspending activation's receiver,
 * callee or running generator activation, capture vector, position table row
 * plus one or zero, and the `Suspend` operands.
 */
export const AwaitWord = {
	this: 0,
	callee: 1,
	captures: 2,
	position: 3,
	operands: 4,
} as const;

/**
 * `sizeof(MalPocCopiedPosition)`: what one copied position stands for, at the end of the
 * definition row. First the definition row of the function its body came from, whose
 * origin the position counts from, then one more than the position row of the call it
 * replaced.
 */
export const COPIED_ROW_SIZE = 16;
export const MODULE_IMAGE_HEADER = 8;
export const MODULE_IMAGE_REFERENCE = 8;
export const ATTACHED_GRAPH = 0x47;
export const ATTACHED_VALUE_GRAPH = 0x48;
export const ATTACHED_EXPORT_GRAPH = 0x49;
export const ATTACHED_EXPORT_REGIONS = 0x4a;
/**
 * The largest line delta or column a position table holds. A row is the lines after the
 * family's origin line and the 1-based column, counted from the origin's column on the
 * origin's own line. The table follows the family's code in its text, so a patch that
 * moves the code moves its table. No word of a table looks like a branch or an address
 * computation, and its last word isn't zero; see `encodePositions`.
 */
export const POSITION_LIMIT = 2 ** 24 - 1;
export const PositionInitializer = {
	instance: 1 << 24,
	static: 2 << 24,
} as const;

/** What a position table's name names: a called value, an iterated one, or a private member. */
export const PositionName = { called: 0, iterated: 1, private: 2 } as const;
/** What a private method or accessor has no function for: an assignment, a read or a write. */
export const PrivateRefusal = { assign: 0, get: 1, set: 2 } as const;
/** Stands before a byte of a name that a position table can't hold as it is. */
export const NameEscape = { high: 1, control: 2 } as const;
/**
 * What a callee does that leaves with an exception, by where the call returns to: return there,
 * go on in the handler that most calls of the function share, or in another one. A `new` has
 * a number of its own that tells the same.
 */
export const ReturnKind = { plain: 0, shared: 1, other: 2, new: 3 } as const;
/** Ends every position table. */
export const POSITIONS_END = 1;

export function validPositionRow(line: number, column: number): boolean {
	const initializer = column & ~POSITION_LIMIT;
	return (
		line >= 0 &&
		line <= POSITION_LIMIT &&
		(column & POSITION_LIMIT) !== 0 &&
		(initializer === 0 ||
			initializer === PositionInitializer.instance ||
			initializer === PositionInitializer.static)
	);
}

/**
 * `bytes` with the family's origin in the definition row field at `offset`: the
 * same array when it already holds `origin`, otherwise a copy holding it.
 */
export function stampOrigin(
	bytes: Uint8Array,
	offset: number,
	origin: SourceOrigin,
): Uint8Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (
		view.getInt32(offset, true) === origin.line &&
		view.getInt32(offset + 4, true) === origin.column
	)
		return bytes;
	// A copy even of a Node Buffer, whose `slice` shares its memory.
	const stamped = new Uint8Array(bytes);
	const copy = new DataView(stamped.buffer);
	copy.setInt32(offset, origin.line, true);
	copy.setInt32(offset + 4, origin.column, true);
	return stamped;
}

/** A source anchor with a 1-based line and a 0-based UTF-16 column. */
export interface SourceOrigin {
	readonly line: number;
	readonly column: number;
}

/** Tags a portable executor record when its invocation constructs the receiver. */
export const CONSTRUCTOR_FRAME = 1;

/**
 * `mal_poc_source_root`: the file URL of the package root with a trailing slash,
 * NUL-terminated, which a link defines in an object of its own. The pack prefixes it
 * to each row's file, so family objects stay independent of where the package lives.
 */
export const SOURCE_ROOT_SYMBOL = "_mal_poc_source_root";

/**
 * A family's names and object literal rows live in its own data section, which code
 * addresses through one local symbol at the section's start. Every object may define
 * the same local name: the linker never resolves it across objects. Nothing writes
 * the section once it is linked; what changes at run time lives in each isolate's
 * state block (see `DefinitionField.state`).
 */
export const SITE_SEGMENT = "__DATA";
export const SITE_SECTION = "__data";
export const SITE_SYMBOL = "_mal_poc_sites";

/** `MalPocName`: its self-relative text offset and length with an optional atom probe. */
export const NAME_SIZE = 8;
export const NAME_HASH_LENGTH_BITS = 6;
/** In the length of a name: it is that of a private field. */
export const PRIVATE_NAME_FLAG = 1 << 30;
export const NAME_HASH_BUCKET_BITS = 18;
export const NAME_HASH_SHORT_SEED = 0xcbf29ce484222325n;
export const NAME_HASH_SHORT_BASE = 0x9e3779b185ebca87n;
export const NAME_HASH_SHORT_MASK = (1n << 57n) - 1n;
export const NAME_HASH_LONG_SEED = 0x1f29ce484222846n;
export const NAME_HASH_LONG_BASE = 0x100000001b3n;
export const NAME_HASH_LONG_PRIME = NAME_HASH_SHORT_MASK - 12n;
export const NAME_HASH_MIX = 0xa0761d6478bd642fn;
/** `MalPocLiteral`'s header: the entry count, the room, whether it is a row, the kept slots. */
export const LITERAL_HEADER_SIZE = 8;
/** `MalPocPlacement`'s header: the count of the names that follow it. */
export const PLACEMENT_HEADER_SIZE = 4;
/** What a `MalPocCopyState` has before its key word per name. */
export const COPY_STATE_SIZE = 104;
/** What a `MalPocLiteralState` has before its key word per entry. */
export const LITERAL_STATE_SIZE = 40;
/** What a `MalPocAssignState` has before its key word per name. */
export const ASSIGN_STATE_SIZE = 40;
/** How many slots the first objects of a literal turned out to need, if more than it has. */
export const LITERAL_ROOM_SLOTS_OFFSET = 17;
/** The first word of an object with that many, then its cell cursor in the VM and its size. */
export const LITERAL_ROOMY_HEADER_OFFSET = 24;
export const LITERAL_ROOMY_CURSOR_OFFSET = 32;
export const LITERAL_ROOMY_SIZE_OFFSET = 36;
/** `MalPocArrayState`: the first word of an array that its site makes, then what it learned. */
export const ARRAY_STATE_SIZE = 48;
/** `MalPocClosureState`: the constant words of every closure that a site makes. */
export const CLOSURE_STATE_SIZE = 40;
/** `MalPocLiteralEntry`: a name, then the definition kind and the slot. */
export const LITERAL_ENTRY_SIZE = 16;
/**
 * `MalPocSite`, one access site's state in an isolate: its own field, the name's interned
 * string and the runtime's inline cache. The site of a global read keeps the value of an
 * immutable binding where others keep the field.
 */
export const SITE_SIZE = 96;
export const SITE_CONSTANT_OFFSET = 8;
/** An interned-key word of a state block. */
export const KEY_SIZE = 8;

/** `MalPocScriptDeclaration`: what an entry of the `scriptDeclarations` runtime operation declares. */
export const ScriptDeclaration = {
	let: 0,
	const: 1,
	function: 2,
	var: 3,
	blockFunction: 4,
} as const;

/** `MalPocLiteralKind`: how an object literal entry defines its value. */
export const LiteralKind = {
	data: 0,
	getter: 1,
	setter: 2,
	prototype: 3,
	kept: 4,
} as const;

/** The symbol of a family's definition row. Family symbols hold two `$`, so this never collides. */
export function definitionSymbol(familySymbol: string): string {
	return `${familySymbol}$def`;
}

const double = new DataView(new ArrayBuffer(8));

/**
 * The bits of a double as every output has them. Many bit patterns are NaN, and which one
 * a calculation leaves depends on the processor and the engine the compiler runs on.
 */
export function doubleBits(value: number): bigint {
	if (Number.isNaN(value)) return Value.nan;
	double.setFloat64(0, value, true);
	return double.getBigUint64(0, true);
}

/** The runtime's canonical boxing: int32 when integral and in range (never -0), one NaN. */
export function boxNumber(value: number): bigint {
	if (
		Number.isInteger(value) &&
		value >= -(2 ** 31) &&
		value < 2 ** 31 &&
		!Object.is(value, -0)
	) {
		return Value.int32Tag | BigInt(value >>> 0);
	}
	return doubleBits(value);
}

/** The int32 a boxed constant holds on the fast path, or undefined when it boxes as a double. */
export function int32Of(value: number): number | undefined {
	return boxNumber(value) >= Value.int32Tag ? value : undefined;
}

/**
 * Words that a value is compared, masked or tagged with, which the pack puts in the VM
 * before any code runs. A target whose instructions take no immediate of 64 bits reads
 * them from there. The most common ones come first, in reach of a one-byte displacement.
 */
export const VM_WORDS: ReadonlyArray<bigint> = [
	Value.payload,
	BigInt(Value.objectClass) << 48n,
	Value.undefined,
	Value.int32Tag,
	Value.heapLow,
	Value.null,
	Value.true,
	Value.empty,
	Value.nan,
	Value.hole,
	BigInt(STATIC_CLASS_HIGH) << 48n,
	Value.false,
	CALLABLE_LOW,
	ShapeWord.address,
	ShapeWord.recorded,
	ShapeWord.state,
];
