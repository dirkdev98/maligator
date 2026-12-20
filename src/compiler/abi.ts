/**
 * The runtime pack contract generated code is written against: helper symbols,
 * operator codes, value encodings and layouts from `bench/poc/pack/src/mal_poc.h`.
 * The layouts are the pack runtime's, built without realms, and the same on every
 * target.
 * The pack checks each layout constant with a static assertion when it is prepared,
 * or at startup for bitfields, which C cannot assert statically, and a pack
 * declaring another ABI version is rejected before anything links.
 */

export const PACK_ABI_VERSION = 8;

/** Every helper a family may call, by role. */
export const HELPERS = {
	binary: "_mal_poc_binary",
	negate: "_mal_poc_negate",
	toNumber: "_mal_poc_to_number",
	toBoolean: "_mal_poc_to_boolean",
	processArgv: "_mal_poc_process_argv",
	consoleLog: "_mal_poc_console_log",
	exceptionPending: "_mal_poc_exception_pending",
	call: "_mal_poc_call",
	closure: "_mal_poc_closure_new",
	captures: "_mal_poc_captures_new",
	captureStore: "_mal_poc_captures_store",
	array: "_mal_poc_array_new",
	destructure: "_mal_poc_destructure",
	global: "_mal_poc_global",
	getNamed: "_mal_poc_get",
	setNamed: "_mal_poc_set",
	getElement: "_mal_poc_get_element",
	setElement: "_mal_poc_set_element",
	propertyKey: "_mal_poc_property_key",
	object: "_mal_poc_object_new",
	callMethod: "_mal_poc_call_method",
	throw: "_mal_poc_throw",
	catch: "_mal_poc_catch",
	enter: "_mal_poc_enter",
	stackOverflow: "_mal_poc_stack_overflow",
} as const;

export const HELPER_SYMBOLS: ReadonlySet<string> = new Set(Object.values(HELPERS));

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
} as const;

/** NaN-boxed immediates from `runtime/src/value.h`. */
export const Value = {
	null: 0xfff9_0000_0000_0002n,
	undefined: 0xfff9_0000_0000_0003n,
	true: 0xfff9_0000_0000_0004n,
	false: 0xfff9_0000_0000_0005n,
	nan: 0x7ff8_0000_0000_0000n,
	int32Tag: 0xfff8_0000_0000_0000n,
	/** An absent slot of an array's dense elements. */
	hole: 0xfff9_0000_0000_000an,
	/** The least heap reference; every heap reference compares at or above it, unsigned. */
	heapLow: 0xfffa_0000_0000_0000n,
	/** The bits of a heap reference that hold the cell address. */
	payload: 0x0000_ffff_ffff_ffffn,
} as const;

/** `value >> 48` (arithmetic) of an int32-tagged value. */
export const INT32_CLASS = -8;
/** `value >> 48` of the first non-number class; numbers compare below it as unsigned. */
export const STATIC_CLASS_HIGH = 0xfff9;

/** `offsetof(MalEnv, slots)`: where a capture vector's first slot lives. */
export const CAPTURE_SLOTS_OFFSET = 24;

/**
 * `offsetof(MalVm, completion.kind)`, a byte that is `MAL_COMPLETION_THROW` exactly
 * while an exception is pending, so code tests it inline after a helper call.
 */
export const VM_COMPLETION_KIND_OFFSET = 0;
export const COMPLETION_THROW = 1;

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

/**
 * `offsetof(MalVm, semantic_epochs.primordial_bindings)`, a u64 that holds
 * `MAL_SEMANTIC_EPOCH_INITIAL` until the first write to a global primordial binding
 * or one of the builtins it protects, and never returns to it. While it does,
 * reading `Math` and its members runs no code and yields the realm's own builtins.
 */
export const VM_PRIMORDIAL_EPOCH_OFFSET = 110_600;
export const SEMANTIC_EPOCH_INITIAL = 1;

/**
 * The cell layouts a property access reads inline before it falls back to its
 * helper. A hit mirrors the runtime's monomorphic cache hit exactly, so it only
 * reads cells whose heap type byte it has checked, and only stores where neither the
 * old nor the new value is a heap reference, which needs no GC barrier.
 */
export const HEAP_TYPE_OFFSET = 0;
/** `MalHeapType` bytes of an ordinary object and an Array. */
export const HeapType = { object: 4, array: 9 } as const;
/** `MalObject`'s flag halfword, holding `is_prototype` and `storage_kind`. */
export const OBJECT_FLAGS_OFFSET = 4;
export const OBJECT_PROTOTYPE_FLAG = 1 << 5;
/** The `storage_kind` bits; they are zero for compact storage. */
export const OBJECT_STORAGE_MASK = 3 << 14;
export const OBJECT_SHAPE_OFFSET = 8;
/** A compact object's first field, after the object and its prototype word. */
export const OBJECT_COMPACT_FIELDS_OFFSET = 24;
/** The `MalInlineCache` inside a `MalPocSite`, and the fields of a monomorphic row. */
export const SITE_CACHE_OFFSET = 16;
export const CACHE_SHAPE_OFFSET = 0;
/** A byte: the field index of a monomorphic own-slot row. */
export const CACHE_SLOT_OFFSET = 56;
/** A byte that is `CACHE_MODE_SHAPE` for a monomorphic own-slot row. */
export const CACHE_MODE_OFFSET = 67;
export const CACHE_MODE_SHAPE = 0;
/** `MalArrayObject`'s dense elements, the u32 count of leading dense slots, and flags. */
export const ARRAY_ELEMENTS_OFFSET = 24;
export const ARRAY_DENSE_COUNT_OFFSET = 40;
export const ARRAY_FLAGS_OFFSET = 44;
/** `dense_elements_writable` in the u32 at `ARRAY_FLAGS_OFFSET`. */
export const ARRAY_WRITABLE_FLAG = 1 << 4;

/**
 * The section holding one `MalPocDefinition` per closure family. The pack turns
 * the section's rows into function definitions before the VM starts, so a closure
 * family's object carries everything the runtime needs to create its closures.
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
 * `sizeof(MalPocDefinition)`, the fixed part of a row: the entry pointer, then the
 * `int32_t` fields at `DefinitionField`. The function's `name` follows as Latin-1
 * bytes, or as UTF-16 units when any unit exceeds 0xFF, padded to
 * `DEFINITION_ALIGNMENT`. Rows differ in size, so the pack walks the section and
 * writes each row's function index into it before the VM starts.
 */
export const DEFINITION_HEADER_SIZE = 32;
export const DEFINITION_ALIGNMENT = 8;
export const DefinitionField = {
	length: 8,
	parameterCount: 12,
	/** Zero in an object; the pack's function index for the row once it runs. */
	function: 16,
	/** The name's length in code units. */
	nameLength: 20,
	/** 1 when the name is UTF-16, 0 when it is Latin-1. */
	nameWide: 24,
} as const;

/**
 * A family's property sites and object literal rows live in its own writable data
 * section, which code addresses through one local symbol at the section's start.
 * Every object may define the same local name: the linker never resolves it across
 * objects.
 */
export const SITE_SEGMENT = "__DATA";
export const SITE_SECTION = "__data";
export const SITE_SYMBOL = "_mal_poc_sites";

/**
 * `MalPocName`: an interned name's cache word, then the self-relative offset and
 * length of its UTF-8 bytes in the same section.
 */
export const NAME_SIZE = 16;
/** `MalPocSite`: a name and the runtime's inline cache for one access site. */
export const SITE_SIZE = 88;
/** `MalPocLiteral`'s header: the entry count and padding. */
export const LITERAL_HEADER_SIZE = 8;
/** `MalPocLiteralEntry`: a name, then the definition kind and padding. */
export const LITERAL_ENTRY_SIZE = 24;

/** `MalPocLiteralKind`: how an object literal entry defines its value. */
export const LiteralKind = {
	data: 0,
	getter: 1,
	setter: 2,
	prototype: 3,
} as const;

/** The symbol of a closure family's definition row. Family symbols hold two `$`, so this never collides. */
export function definitionSymbol(familySymbol: string): string {
	return `${familySymbol}$def`;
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
	if (Number.isNaN(value)) return Value.nan;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value, true);
	return view.getBigUint64(0, true);
}

/** The int32 a boxed constant holds on the fast path, or undefined when it boxes as a double. */
export function int32Of(value: number): number | undefined {
	return boxNumber(value) >> 48n === 0xfff8n ? value : undefined;
}
