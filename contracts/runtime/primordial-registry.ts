/**
 * The realm's primordial bindings and the direct builtin operations the runtime
 * dispatches by ordinal. The runtime defines its global bindings, its excluded
 * intrinsics and its `MalDirectBuiltinOp` enum in declaration order, so a
 * reorder of `DIRECT_BUILTIN_OPERATIONS` changes the image format and bumps the
 * version.
 */
export const PRIMORDIAL_REGISTRY_VERSION = 1;

/**
 * The engine feature a global binding depends on. A disabled feature leaves its
 * binding a disabled stub or `undefined`; only `realms` removes enum members, so only
 * it needs a preprocessor guard.
 */
export type PrimordialFeature =
	| "always"
	| "eval"
	| "realms"
	| "regexp"
	| "temporal"
	| "intl";

export interface PrimordialGlobalBinding {
	readonly name: string;
	/** `MAL_INTRINSIC_COUNT` marks a binding with no intrinsic object of its own. */
	readonly intrinsic: string;
	readonly feature: PrimordialFeature;
}

export const PRIMORDIAL_GLOBAL_BINDINGS: ReadonlyArray<PrimordialGlobalBinding> = (
	[
		["globalThis", "MAL_INTRINSIC_GLOBAL_THIS", "always"],
		["Object", "MAL_INTRINSIC_OBJECT_CONSTRUCTOR", "always"],
		["Function", "MAL_INTRINSIC_FUNCTION_CONSTRUCTOR", "always"],
		["Array", "MAL_INTRINSIC_ARRAY_CONSTRUCTOR", "always"],
		["Error", "MAL_INTRINSIC_ERROR_CONSTRUCTOR", "always"],
		["TypeError", "MAL_INTRINSIC_TYPE_ERROR_CONSTRUCTOR", "always"],
		["RangeError", "MAL_INTRINSIC_RANGE_ERROR_CONSTRUCTOR", "always"],
		["ReferenceError", "MAL_INTRINSIC_REFERENCE_ERROR_CONSTRUCTOR", "always"],
		["SyntaxError", "MAL_INTRINSIC_SYNTAX_ERROR_CONSTRUCTOR", "always"],
		["URIError", "MAL_INTRINSIC_URI_ERROR_CONSTRUCTOR", "always"],
		["EvalError", "MAL_INTRINSIC_EVAL_ERROR_CONSTRUCTOR", "always"],
		["AggregateError", "MAL_INTRINSIC_AGGREGATE_ERROR_CONSTRUCTOR", "always"],
		["SuppressedError", "MAL_INTRINSIC_SUPPRESSED_ERROR_CONSTRUCTOR", "always"],
		["DisposableStack", "MAL_INTRINSIC_DISPOSABLE_STACK_CONSTRUCTOR", "always"],
		[
			"AsyncDisposableStack",
			"MAL_INTRINSIC_ASYNC_DISPOSABLE_STACK_CONSTRUCTOR",
			"always",
		],
		["String", "MAL_INTRINSIC_STRING_CONSTRUCTOR", "always"],
		["Number", "MAL_INTRINSIC_NUMBER_CONSTRUCTOR", "always"],
		["Boolean", "MAL_INTRINSIC_BOOLEAN_CONSTRUCTOR", "always"],
		["Symbol", "MAL_INTRINSIC_SYMBOL_CONSTRUCTOR", "always"],
		["BigInt", "MAL_INTRINSIC_BIGINT_CONSTRUCTOR", "always"],
		["Map", "MAL_INTRINSIC_MAP_CONSTRUCTOR", "always"],
		["Set", "MAL_INTRINSIC_SET_CONSTRUCTOR", "always"],
		["WeakMap", "MAL_INTRINSIC_WEAK_MAP_CONSTRUCTOR", "always"],
		["WeakSet", "MAL_INTRINSIC_WEAK_SET_CONSTRUCTOR", "always"],
		["WeakRef", "MAL_INTRINSIC_WEAK_REF_CONSTRUCTOR", "always"],
		["FinalizationRegistry", "MAL_INTRINSIC_FINALIZATION_REGISTRY_CONSTRUCTOR", "always"],
		["ArrayBuffer", "MAL_INTRINSIC_ARRAY_BUFFER_CONSTRUCTOR", "always"],
		["SharedArrayBuffer", "MAL_INTRINSIC_SHARED_ARRAY_BUFFER_CONSTRUCTOR", "always"],
		["Int8Array", "MAL_INTRINSIC_TYPED_ARRAY_INT8_CONSTRUCTOR", "always"],
		["Uint8Array", "MAL_INTRINSIC_TYPED_ARRAY_UINT8_CONSTRUCTOR", "always"],
		[
			"Uint8ClampedArray",
			"MAL_INTRINSIC_TYPED_ARRAY_UINT8_CLAMPED_CONSTRUCTOR",
			"always",
		],
		["Int16Array", "MAL_INTRINSIC_TYPED_ARRAY_INT16_CONSTRUCTOR", "always"],
		["Uint16Array", "MAL_INTRINSIC_TYPED_ARRAY_UINT16_CONSTRUCTOR", "always"],
		["Int32Array", "MAL_INTRINSIC_TYPED_ARRAY_INT32_CONSTRUCTOR", "always"],
		["Uint32Array", "MAL_INTRINSIC_TYPED_ARRAY_UINT32_CONSTRUCTOR", "always"],
		["Float16Array", "MAL_INTRINSIC_TYPED_ARRAY_FLOAT16_CONSTRUCTOR", "always"],
		["Float32Array", "MAL_INTRINSIC_TYPED_ARRAY_FLOAT32_CONSTRUCTOR", "always"],
		["Float64Array", "MAL_INTRINSIC_TYPED_ARRAY_FLOAT64_CONSTRUCTOR", "always"],
		["BigInt64Array", "MAL_INTRINSIC_TYPED_ARRAY_BIGINT64_CONSTRUCTOR", "always"],
		["BigUint64Array", "MAL_INTRINSIC_TYPED_ARRAY_BIGUINT64_CONSTRUCTOR", "always"],
		["DataView", "MAL_INTRINSIC_DATA_VIEW_CONSTRUCTOR", "always"],
		["parseInt", "MAL_INTRINSIC_PARSE_INT", "always"],
		["parseFloat", "MAL_INTRINSIC_PARSE_FLOAT", "always"],
		["isNaN", "MAL_INTRINSIC_IS_NAN", "always"],
		["isFinite", "MAL_INTRINSIC_IS_FINITE", "always"],
		["Math", "MAL_INTRINSIC_MATH", "always"],
		["JSON", "MAL_INTRINSIC_JSON", "always"],
		["Atomics", "MAL_INTRINSIC_ATOMICS", "always"],
		["Reflect", "MAL_INTRINSIC_REFLECT", "always"],
		["Proxy", "MAL_INTRINSIC_PROXY_CONSTRUCTOR", "always"],
		["Promise", "MAL_INTRINSIC_PROMISE_CONSTRUCTOR", "always"],
		["Date", "MAL_INTRINSIC_DATE_CONSTRUCTOR", "always"],
		["Iterator", "MAL_INTRINSIC_ITERATOR_CONSTRUCTOR", "always"],
		["AsyncIterator", "MAL_INTRINSIC_ASYNC_ITERATOR_CONSTRUCTOR", "always"],
		["decodeURI", "MAL_INTRINSIC_DECODE_URI", "always"],
		["decodeURIComponent", "MAL_INTRINSIC_DECODE_URI_COMPONENT", "always"],
		["encodeURI", "MAL_INTRINSIC_ENCODE_URI", "always"],
		["encodeURIComponent", "MAL_INTRINSIC_ENCODE_URI_COMPONENT", "always"],
		["escape", "MAL_INTRINSIC_COUNT", "always"],
		["unescape", "MAL_INTRINSIC_COUNT", "always"],
		["NaN", "MAL_INTRINSIC_NAN_VALUE", "always"],
		["Infinity", "MAL_INTRINSIC_INFINITY_VALUE", "always"],
		["undefined", "MAL_INTRINSIC_COUNT", "always"],
		["eval", "MAL_INTRINSIC_EVAL", "eval"],
		["RegExp", "MAL_INTRINSIC_REGEXP_CONSTRUCTOR", "regexp"],
		["Temporal", "MAL_INTRINSIC_TEMPORAL", "temporal"],
		["Intl", "MAL_INTRINSIC_INTL", "intl"],
		["ShadowRealm", "MAL_INTRINSIC_SHADOW_REALM_CONSTRUCTOR", "realms"],
	] as const satisfies ReadonlyArray<readonly [string, string, PrimordialFeature]>
).map(([name, intrinsic, feature]) => ({ name, intrinsic, feature }));

/**
 * Intrinsics the primordial object policy leaves mutable. The policy covers every
 * object-valued intrinsic a realm initializes; host objects are installed later and
 * stay mutable as well.
 */
export const PRIMORDIAL_EXCLUDED_INTRINSICS = [
	"MAL_INTRINSIC_GLOBAL_THIS",
	"MAL_INTRINSIC_CONSOLE",
	"MAL_INTRINSIC_REGEXP_LEGACY_STATE",
	// The module loader publishes the entry module on this function.
	"MAL_INTRINSIC_CJS_REQUIRE",
] as const;

/** What a producer must prove about the receiver before it calls a direct operation. */
export type DirectBuiltinReceiverProof =
	| "fresh-array"
	| "fresh-map"
	| "fresh-set"
	| "fresh-weak-map"
	| "fresh-weak-set"
	| "intrinsic-object"
	| "primitive-boolean"
	| "primitive-number"
	| "primitive-string";

export interface DirectBuiltinOperation {
	readonly receiverProof: DirectBuiltinReceiverProof;
	/** The producer still evaluates extra arguments but omits them from the call. */
	readonly forwardedArgumentLimit?: number;
	/** The runtime's enum member for the operation. */
	readonly cOperation: string;
}

/**
 * Builtin calls the runtime can execute without a property lookup or callback seam,
 * keyed by the builtin's canonical path. The runtime's direct-call ordinal is the
 * declaration index.
 */
export const DIRECT_BUILTIN_OPERATIONS = {
	"String.prototype.split": {
		receiverProof: "primitive-string",
		forwardedArgumentLimit: 2,
		cOperation: "MAL_DIRECT_BUILTIN_STRING_SPLIT",
	},
	"Array.prototype.push": {
		receiverProof: "fresh-array",
		cOperation: "MAL_DIRECT_BUILTIN_ARRAY_PUSH",
	},
	"Array.prototype.pop": {
		receiverProof: "fresh-array",
		forwardedArgumentLimit: 0,
		cOperation: "MAL_DIRECT_BUILTIN_ARRAY_POP",
	},
	"Object.hasOwn": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 2,
		cOperation: "MAL_DIRECT_BUILTIN_OBJECT_HAS_OWN",
	},
	"Object.is": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 2,
		cOperation: "MAL_DIRECT_BUILTIN_OBJECT_IS",
	},
	"String.prototype.charCodeAt": {
		receiverProof: "primitive-string",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_STRING_CHAR_CODE_AT",
	},
	"Map.prototype.get": {
		receiverProof: "fresh-map",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_MAP_GET",
	},
	"Map.prototype.set": {
		receiverProof: "fresh-map",
		forwardedArgumentLimit: 2,
		cOperation: "MAL_DIRECT_BUILTIN_MAP_SET",
	},
	"Map.prototype.has": {
		receiverProof: "fresh-map",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_MAP_HAS",
	},
	"Map.prototype.delete": {
		receiverProof: "fresh-map",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_MAP_DELETE",
	},
	"Set.prototype.add": {
		receiverProof: "fresh-set",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_SET_ADD",
	},
	"Set.prototype.has": {
		receiverProof: "fresh-set",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_SET_HAS",
	},
	"Set.prototype.delete": {
		receiverProof: "fresh-set",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_SET_DELETE",
	},
	"WeakMap.prototype.get": {
		receiverProof: "fresh-weak-map",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_WEAK_MAP_GET",
	},
	"WeakMap.prototype.set": {
		receiverProof: "fresh-weak-map",
		forwardedArgumentLimit: 2,
		cOperation: "MAL_DIRECT_BUILTIN_WEAK_MAP_SET",
	},
	"WeakMap.prototype.has": {
		receiverProof: "fresh-weak-map",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_WEAK_MAP_HAS",
	},
	"WeakMap.prototype.delete": {
		receiverProof: "fresh-weak-map",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_WEAK_MAP_DELETE",
	},
	"WeakSet.prototype.has": {
		receiverProof: "fresh-weak-set",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_WEAK_SET_HAS",
	},
	"WeakSet.prototype.add": {
		receiverProof: "fresh-weak-set",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_WEAK_SET_ADD",
	},
	"WeakSet.prototype.delete": {
		receiverProof: "fresh-weak-set",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_WEAK_SET_DELETE",
	},
	"Object.keys": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_OBJECT_KEYS",
	},
	"Object.values": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_OBJECT_VALUES",
	},
	"Number.isNaN": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_NUMBER_IS_NAN",
	},
	"Number.isFinite": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_NUMBER_IS_FINITE",
	},
	"Number.isInteger": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_NUMBER_IS_INTEGER",
	},
	"Number.isSafeInteger": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_NUMBER_IS_SAFE_INTEGER",
	},
	"Number.prototype.valueOf": {
		receiverProof: "primitive-number",
		forwardedArgumentLimit: 0,
		cOperation: "MAL_DIRECT_BUILTIN_NUMBER_VALUE_OF",
	},
	"Boolean.prototype.valueOf": {
		receiverProof: "primitive-boolean",
		forwardedArgumentLimit: 0,
		cOperation: "MAL_DIRECT_BUILTIN_BOOLEAN_VALUE_OF",
	},
	"Date.now": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 0,
		cOperation: "MAL_DIRECT_BUILTIN_DATE_NOW",
	},
	"Date.parse": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_DATE_PARSE",
	},
	"Date.UTC": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 7,
		cOperation: "MAL_DIRECT_BUILTIN_DATE_UTC",
	},
	"ArrayBuffer.isView": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_ARRAY_BUFFER_IS_VIEW",
	},
	"JSON.isRawJSON": {
		receiverProof: "intrinsic-object",
		forwardedArgumentLimit: 1,
		cOperation: "MAL_DIRECT_BUILTIN_JSON_IS_RAW_JSON",
	},
} as const satisfies Record<string, DirectBuiltinOperation>;

export type DirectBuiltinOperationId = keyof typeof DIRECT_BUILTIN_OPERATIONS;

export const DIRECT_BUILTIN_OPERATION_IDS = Object.keys(
	DIRECT_BUILTIN_OPERATIONS,
) as ReadonlyArray<DirectBuiltinOperationId>;
