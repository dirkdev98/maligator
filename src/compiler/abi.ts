/**
 * The runtime pack contract generated code is written against: helper symbols,
 * operator codes, value encodings and layouts from `bench/poc/pack/src/mal_poc.h`.
 * The pack checks each layout constant with a static assertion when it is prepared,
 * and a pack declaring another ABI version is rejected before anything links.
 */

export const PACK_ABI_VERSION = 3;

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
	undefined: 0xfff9_0000_0000_0003n,
	true: 0xfff9_0000_0000_0004n,
	false: 0xfff9_0000_0000_0005n,
	nan: 0x7ff8_0000_0000_0000n,
	int32Tag: 0xfff8_0000_0000_0000n,
} as const;

/** `value >> 48` (arithmetic) of an int32-tagged value. */
export const INT32_CLASS = -8;
/** `value >> 48` of the first non-number class; numbers compare below it as unsigned. */
export const STATIC_CLASS_HIGH = 0xfff9;

/** `offsetof(MalEnv, slots)`: where a capture vector's first slot lives. */
export const CAPTURE_SLOTS_OFFSET = 24;

/**
 * The section holding one `MalPocDefinition` per closure family. The pack turns
 * the section's rows into function definitions before the VM starts, so a closure
 * family's object carries everything the runtime needs to create its closures.
 */
export const DEFINITION_SEGMENT = "__DATA";
export const DEFINITION_SECTION = "__mal_poc_defs";
/** `sizeof(MalPocDefinition)`: the entry pointer, `length` and parameter count. */
export const DEFINITION_SIZE = 16;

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
