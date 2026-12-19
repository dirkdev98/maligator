import type { PlatformData } from "../../platform/catalog.ts";
import { CORE_MAX_SHAPED_OBJECT_SLOTS } from "../core/core-constructor-layout.ts";
import { BIGINT_MAX_BITS, bigintDigits } from "../shared/bigint-digits.ts";
import {
	COMPILER_UNARY_OPERATORS,
	GUARDED_SEMANTIC_EPOCH_MASKS,
	MAX_PRECISE_NUMBER_SUM_INPUTS,
	MAX_STRING_CODE_UNITS,
	MAX_STRING_CONCAT_INPUTS,
	PROBE_READ_KINDS,
	probeReadKindIsNamed,
} from "../shared/compiler-instruction.ts";
import type { GuardedSemanticEpochFamily } from "../shared/compiler-instruction.ts";
import {
	knownBuiltinErrorNames,
	isKnownBuiltinError,
} from "../shared/known-builtin-errors.ts";
import { knownOperationFlags, knownArgumentModes } from "../shared/known-operations.ts";
import { knownOperationIndex, knownOperations } from "../shared/known-operations.ts";
import { primordialNodeAt } from "../shared/primordial-catalog.ts";
import { staticDataQueryKinds, staticDataQueryTag } from "../shared/static-data-query.ts";
import { BYTECODE_OPERATIONS } from "./bytecode-operation-spec.ts";
import {
	runtimeBodyColumnsMatch,
	writeRuntimeFunctionColumns,
} from "./runtime-body-columns.ts";
import {
	buildArgumentSnapshotPlan,
	compressPositions,
	ENGINE_POLICY_NO_EVAL,
	ENGINE_POLICY_NO_REGEXP,
	enginePolicyBits,
	restForwardFlags,
	validateRuntimeImageMetadata,
	validateVmPropertyCacheLayout,
	vmInstructionUsesPropertyCache,
	vmValueOperandStringIndex,
	VM_DIRECT_BUILTIN_OPERATIONS,
	VM_GUARDED_BUILTIN_CALL_OPERATIONS,
	VM_MATH_BINARY_NUMBER_OPERATIONS,
	VM_MATH_UNARY_NUMBER_OPERATIONS,
} from "./runtime-image.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
	RuntimeImage,
	RuntimeModuleLink,
} from "./runtime-image.ts";
import { runtimeStringHash } from "./runtime-string-hash.ts";

/**
 * Sequential portable runtime-image wire format consumed by
 * mal_runtime_image_load in runtime/src/vm_load.c. Native lowering plans
 * and other host-compiler metadata belong to compiler-artifact-codec.ts and
 * are deliberately outside this module and the self-hosted eval compiler cone.
 */

export const WIRE_MAGIC = 0x574c414d; // "MALW" little-endian
// Runtime wires are hard cut-overs: stale cached buffers must rebuild.
export const WIRE_VERSION = 127;

/** Host install slot payload kinds; runtime/src/vm_load.c reads the same tags. */
const HOST_SLOT_EMPTY = 0;
const HOST_SLOT_CONSTANT = 1;
const HOST_SLOT_DATA = 2;

/** Canonical wire tags generated into the C runtime from the same registry. */
export const WIRE_OPCODES = BYTECODE_OPERATIONS;

const OPCODE_TAG = new Map<string, number>(WIRE_OPCODES.map((name, i) => [name, i]));

function mathUnaryNumberTag(operation: string): number {
	const tag = (VM_MATH_UNARY_NUMBER_OPERATIONS as ReadonlyArray<string>).indexOf(
		operation,
	);
	if (tag < 0)
		throw new RangeError(`program-image-codec: unsupported Math op ${operation}`);
	return tag;
}

function mathBinaryNumberTag(operation: string): number {
	const tag = (VM_MATH_BINARY_NUMBER_OPERATIONS as ReadonlyArray<string>).indexOf(
		operation,
	);
	if (tag < 0)
		throw new RangeError(`program-image-codec: unsupported Math op ${operation}`);
	return tag;
}

type VmGuardedMathCall = NonNullable<
	Extract<BytecodeInstruction, { opcode: "CALL" }>["guardedMathCall"]
>;
type VmGuardedBuiltinCall = NonNullable<
	Extract<BytecodeInstruction, { opcode: "CALL" }>["guardedBuiltinCall"]
>;

function guardedMathCallTag(call: VmGuardedMathCall | undefined): number {
	if (call === undefined) return 0;
	if (call.kind === "unary") return mathUnaryNumberTag(call.operation) + 1;
	return mathBinaryNumberTag(call.operation) + VM_MATH_UNARY_NUMBER_OPERATIONS.length + 1;
}

function guardedMathCallFromTag(tag: number): VmGuardedMathCall | undefined {
	if (tag === 0) return undefined;
	const operationIndex = tag - 1;
	if (operationIndex < VM_MATH_UNARY_NUMBER_OPERATIONS.length) {
		return {
			kind: "unary",
			operation: VM_MATH_UNARY_NUMBER_OPERATIONS[operationIndex]!,
		};
	}
	const binaryOperation =
		VM_MATH_BINARY_NUMBER_OPERATIONS[
			operationIndex - VM_MATH_UNARY_NUMBER_OPERATIONS.length
		];
	if (binaryOperation === undefined) {
		throw new RangeError("program-image-codec: invalid guarded Math call");
	}
	return { kind: "binary", operation: binaryOperation };
}

const GUARDED_SEMANTIC_EPOCH_FAMILIES: ReadonlyArray<GuardedSemanticEpochFamily> = [
	"watched-methods",
	"array-elements",
	"array-iteration",
	"generator-protocol",
	"primordial-bindings",
];

function guardedSemanticEpochFamily(mask: number): GuardedSemanticEpochFamily {
	const family = GUARDED_SEMANTIC_EPOCH_FAMILIES.find(
		(candidate) => GUARDED_SEMANTIC_EPOCH_MASKS[candidate] === mask,
	);
	if (family === undefined)
		throw new RangeError("program-image-codec: invalid semantic epoch family");
	return family;
}

function guardedCallTag(
	mathCall: VmGuardedMathCall | undefined,
	builtinCall: VmGuardedBuiltinCall | undefined,
): number {
	if (mathCall !== undefined && builtinCall !== undefined) {
		throw new RangeError("program-image-codec: invalid guarded call");
	}
	if (mathCall !== undefined) return guardedMathCallTag(mathCall);
	if (builtinCall === undefined) return 0;
	const operation = (VM_GUARDED_BUILTIN_CALL_OPERATIONS as ReadonlyArray<string>).indexOf(
		builtinCall.operation,
	);
	if (operation < 0) {
		throw new RangeError("program-image-codec: invalid guarded builtin call");
	}
	return (
		VM_MATH_UNARY_NUMBER_OPERATIONS.length +
		VM_MATH_BINARY_NUMBER_OPERATIONS.length +
		operation +
		1
	);
}

function guardedCallFromTag(tag: number): {
	guardedMathCall?: VmGuardedMathCall;
	guardedBuiltinCall?: VmGuardedBuiltinCall;
} {
	if (tag === 0) return {};
	const mathTagCount =
		VM_MATH_UNARY_NUMBER_OPERATIONS.length + VM_MATH_BINARY_NUMBER_OPERATIONS.length;
	if (tag <= mathTagCount) {
		return { guardedMathCall: guardedMathCallFromTag(tag)! };
	}
	const operation = VM_GUARDED_BUILTIN_CALL_OPERATIONS[tag - mathTagCount - 1];
	if (operation === undefined) {
		throw new RangeError("program-image-codec: invalid guarded builtin call");
	}
	return { guardedBuiltinCall: { operation } };
}

function directBuiltinTag(operation: string): number {
	const tag = (VM_DIRECT_BUILTIN_OPERATIONS as ReadonlyArray<string>).indexOf(operation);
	if (tag < 0)
		throw new RangeError(`program-image-codec: unsupported direct builtin ${operation}`);
	return tag;
}

/** Binary-operator wire order; mirrored by the C `wire_binops[]` table. */
export const WIRE_BINOPS = [
	"+",
	"-",
	"*",
	"/",
	"%",
	"**",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
	"<",
	"<=",
	">",
	">=",
	"==",
	"!=",
	"===",
	"!==",
	"in",
	"instanceof",
] as const;
const BINOP_TAG = new Map<string, number>(WIRE_BINOPS.map((op, i) => [op, i]));

const UNOP_TAG = new Map<string, number>(
	COMPILER_UNARY_OPERATORS.map((op, i) => [op, i]),
);

/** Canonical typeof-result order; mirrored by `wire_typeof_results` in vm_load.c. */
export const WIRE_TYPEOF_RESULTS = [
	"undefined",
	"object",
	"boolean",
	"number",
	"string",
	"symbol",
	"bigint",
	"function",
] as const;
const TYPEOF_RESULT_TAG = new Map<string, number>(
	WIRE_TYPEOF_RESULTS.map((result, i) => [result, i]),
);

/**
 * Intrinsic wire order = a u16 index into this array; the C `wire_intrinsics[]`
 * table maps each index back to its `MAL_INTRINSIC_*` constant in the same order.
 * Mirrors `emitIntrinsic` in emit-program-image.ts.
 */
export const WIRE_INTRINSICS = [
	"Object",
	"Array",
	"Function",
	"Error",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"URIError",
	"EvalError",
	"AggregateError",
	"DisposableStack",
	"AsyncDisposableStack",
	"SuppressedError",
	"String",
	"Number",
	"Boolean",
	"Symbol",
	"BigInt",
	"ArrayBuffer",
	"SharedArrayBuffer",
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float32Array",
	"Float64Array",
	"BigInt64Array",
	"BigUint64Array",
	"DataView",
	"Map",
	"Set",
	"WeakMap",
	"WeakSet",
	"WeakRef",
	"FinalizationRegistry",
	"Promise",
	"Date",
	"RegExp",
	"Intl",
	"Iterator",
	"AsyncIterator",
	"parseInt",
	"parseFloat",
	"isNaN",
	"isFinite",
	"decodeURI",
	"decodeURIComponent",
	"encodeURI",
	"encodeURIComponent",
	"Math",
	"JSON",
	"Reflect",
	"Proxy",
	"console",
	"globalThis",
	"NaN",
	"Infinity",
	"__cjs_require",
	"__arrayIterationEligible",
	"__arrayFlatMapAppend",
	// Appended last so existing wire tags keep their indices.
	"eval",
	"__directEval",
	"Atomics",
	"__dynamicImport",
	"__newDisposeCapability",
	"__addDisposableResource",
	"__disposeResources",
	"__configureDeferredNamespace",
	"__evaluateModuleSync",
	"__attachRequireTable",
	"__createImportMetaResolve",
	"__functionPrototypeCall",
	"__functionPrototypeApply",
	"__functionPrototypeBind",
	"__generatorPrototypeNext",
	"__arrayPrototypeValues",
	"__arrayIteratorPrototypeNext",
	"Float16Array",
	"__arraySpreadCount",
	"__arrayKeysSpreadCount",
	"__iteratorRestCount",
	"__arraySliceLastElement",
	"__collectionConstructorSize",
	"__promiseAllFixed",
	"__uint8ArrayConstructorByteLength",
	"__dataViewConstructorRead",
	"__typedArraySubarrayLength",
	"__typedArraySubarrayByteLength",
	"__tryTypedArraySubarrayExtents",
] as const;
const INTRINSIC_TAG = new Map<string, number>(
	WIRE_INTRINSICS.map((name, i) => [name, i]),
);

const FLAG_HAS_DEBUG = 1;
const FLAG_MODULE_ENTRY = 2;

/** Constant pools whose indices a written body names; relocation renumbers them. */
export const WIRE_CONSTANT_STRING = 0;
export const WIRE_CONSTANT_BIGINT = 1;
export const WIRE_CONSTANT_TEMPLATE = 2;
/** A tagged VM value operand, renumbered only when it names a string. */
export const WIRE_CONSTANT_VALUE = 3;
/** Recorded with a kind whose operand is an unsigned varint. */
export const WIRE_CONSTANT_UNSIGNED = 4;
export type WireConstantKind =
	| typeof WIRE_CONSTANT_STRING
	| typeof WIRE_CONSTANT_BIGINT
	| typeof WIRE_CONSTANT_TEMPLATE
	| typeof WIRE_CONSTANT_VALUE;

// Negative pool indices are absent optional references, which relocation keeps.
function wireConstantIsRenumbered(kind: WireConstantKind, value: number): boolean {
	return kind === WIRE_CONSTANT_VALUE
		? vmValueOperandStringIndex(value) >= 0
		: value >= 0;
}

/** Growable little-endian buffer writer. */
export class Writer {
	private buf = new ArrayBuffer(1024);
	private view = new DataView(this.buf);
	private bytes = new Uint8Array(this.buf);
	private pos = 0;

	private ensure(extra: number): void {
		if (this.pos + extra <= this.buf.byteLength) {
			return;
		}
		let size = this.buf.byteLength * 2;
		while (size < this.pos + extra) {
			size *= 2;
		}
		const next = new ArrayBuffer(size);
		new Uint8Array(next).set(this.bytes.subarray(0, this.pos));
		this.buf = next;
		this.view = new DataView(next);
		this.bytes = new Uint8Array(next);
	}

	u8(value: number): void {
		this.ensure(1);
		this.view.setUint8(this.pos, value);
		this.pos += 1;
	}
	u16(value: number): void {
		this.ensure(2);
		this.view.setUint16(this.pos, value, true);
		this.pos += 2;
	}
	fixedU32(value: number): void {
		this.ensure(4);
		this.view.setUint32(this.pos, value, true);
		this.pos += 4;
	}
	u32(value: number): void {
		let remaining = value < 0 ? value + 0x100000000 : value;
		for (let byteIndex = 0; byteIndex < 5; ++byteIndex) {
			const byte = remaining % 0x80;
			remaining = (remaining - byte) / 0x80;
			this.u8(byte | (remaining > 0 ? 0x80 : 0));
			if (remaining === 0) {
				return;
			}
		}
		throw new RangeError("program-image-codec: u32 out of range");
	}
	i32(value: number): void {
		const signed = value | 0;
		this.u32(signed < 0 ? -2 * signed - 1 : 2 * signed);
	}
	f64(value: number): void {
		this.ensure(8);
		this.view.setFloat64(this.pos, value, true);
		this.pos += 8;
	}
	u64(value: bigint): void {
		this.ensure(8);
		this.view.setBigUint64(this.pos, value & ((1n << 64n) - 1n), true);
		this.pos += 8;
	}
	/** Length-prefixed i32 array. */
	i32Array(values: Array<number>): void {
		this.u32(values.length);
		for (let index = 0; index < values.length; index++) this.i32(values[index]!);
	}

	/**
	 * A constant-pool operand, which image-wide renumbering may change after a body is
	 * written. While `recordConstants` is set, each renumbered one appends its byte span,
	 * kind and value, so body columns can rewrite it without the instruction.
	 */
	constant(kind: WireConstantKind, value: number): void {
		const start = this.pos;
		this.i32(value);
		if (this.constantSpans !== undefined && wireConstantIsRenumbered(kind, value))
			this.constantSpans.push(start, this.pos, kind, value);
	}
	constantU32(kind: WireConstantKind, value: number): void {
		const start = this.pos;
		this.u32(value);
		if (this.constantSpans !== undefined && wireConstantIsRenumbered(kind, value))
			this.constantSpans.push(start, this.pos, kind | WIRE_CONSTANT_UNSIGNED, value);
	}
	/** Length-prefixed constants, written as `i32Array` writes. */
	constants(kind: WireConstantKind, values: ReadonlyArray<number>): void {
		this.u32(values.length);
		for (let index = 0; index < values.length; index++)
			this.constant(kind, values[index]!);
	}
	recordConstants(spans: Array<number> | undefined): void {
		this.constantSpans = spans;
	}
	private constantSpans: Array<number> | undefined;

	get length(): number {
		return this.pos;
	}
	bytesFrom(source: Uint8Array, start: number, end: number): void {
		this.ensure(end - start);
		this.bytes.set(source.subarray(start, end), this.pos);
		this.pos += end - start;
	}

	finish(): Uint8Array {
		return this.bytes.slice(0, this.pos);
	}
}

/** Sequential buffer reader (the inverse of {@link Writer}). */
export class Reader {
	private view: DataView;
	private bytes: Uint8Array;
	private pos = 0;
	constructor(bytes: Uint8Array) {
		this.bytes = bytes;
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}
	private ensure(bytes: number): void {
		if (bytes < 0 || this.pos + bytes > this.view.byteLength) {
			throw new RangeError("program-image-codec: truncated or corrupt buffer");
		}
	}
	u8(): number {
		const pos = this.pos;
		if (pos >= this.bytes.length) {
			throw new RangeError("program-image-codec: truncated or corrupt buffer");
		}
		this.pos = pos + 1;
		return this.bytes[pos]!;
	}
	u16(): number {
		this.ensure(2);
		const v = this.view.getUint16(this.pos, true);
		this.pos += 2;
		return v;
	}
	fixedU32(): number {
		this.ensure(4);
		const v = this.view.getUint32(this.pos, true);
		this.pos += 4;
		return v;
	}
	u32(): number {
		// Most varints are a single byte, which is always canonical.
		const pos = this.pos;
		if (pos < this.bytes.length) {
			const first = this.bytes[pos]!;
			if (first < 0x80) {
				this.pos = pos + 1;
				return first;
			}
		}
		let value = 0;
		for (let shift = 0; shift <= 28; shift += 7) {
			const byte = this.u8();
			if (shift === 28 && (byte & 0xf0) !== 0) {
				throw new RangeError("program-image-codec: invalid u32 varint");
			}
			value += (byte & 0x7f) * 2 ** shift;
			if ((byte & 0x80) === 0) {
				if (shift > 0 && (byte & 0x7f) === 0) {
					throw new RangeError("program-image-codec: non-canonical u32 varint");
				}
				return value >>> 0;
			}
		}
		throw new RangeError("program-image-codec: invalid u32 varint");
	}
	i32(): number {
		const value = this.u32();
		return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
	}
	f64(): number {
		this.ensure(8);
		const v = this.view.getFloat64(this.pos, true);
		this.pos += 8;
		return v;
	}
	u64(): bigint {
		this.ensure(8);
		const v = this.view.getBigUint64(this.pos, true);
		this.pos += 8;
		return v;
	}
	i32Array(): Array<number> {
		const n = this.count(1);
		const out = new Array<number>(n);
		for (let i = 0; i < n; ++i) {
			out[i] = this.i32();
		}
		return out;
	}
	// The bound must hold for the shortest encoding of an item.
	count(minimumBytesPerItem: number): number {
		const count = this.u32();
		if (
			count > 0x7fffffff ||
			count > Math.floor(this.remaining() / minimumBytesPerItem)
		) {
			throw new RangeError("program-image-codec: truncated or corrupt buffer");
		}
		return count;
	}
	remaining(): number {
		return this.view.byteLength - this.pos;
	}
}

// Manual UTF-8 codec rather than TextEncoder/TextDecoder: this module is part
// of the self-hostable compiler cone, and MalVm provides no Web/Node globals.
function utf8Encode(text: string): Array<number> {
	const out: Array<number> = [];
	for (let i = 0; i < text.length; i++) {
		let code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
				i++;
			}
		}
		if (code < 0x80) {
			out.push(code);
		} else if (code < 0x800) {
			out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
		} else if (code < 0x10000) {
			out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
		} else {
			out.push(
				0xf0 | (code >> 18),
				0x80 | ((code >> 12) & 0x3f),
				0x80 | ((code >> 6) & 0x3f),
				0x80 | (code & 0x3f),
			);
		}
	}
	return out;
}

function utf8Decode(bytes: Array<number>): string {
	let out = "";
	for (let i = 0; i < bytes.length;) {
		const b0 = bytes[i++]!;
		let code: number;
		if (b0 < 0x80) {
			code = b0;
		} else if (b0 < 0xe0) {
			code = ((b0 & 0x1f) << 6) | (bytes[i++]! & 0x3f);
		} else if (b0 < 0xf0) {
			code = ((b0 & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f);
		} else {
			code =
				((b0 & 0x07) << 18) |
				((bytes[i++]! & 0x3f) << 12) |
				((bytes[i++]! & 0x3f) << 6) |
				(bytes[i++]! & 0x3f);
		}
		if (code >= 0x10000) {
			code -= 0x10000;
			out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
		} else {
			out += String.fromCharCode(code);
		}
	}
	return out;
}

/**
 * Serialize a runtime image to the binary wire format. With `debugInfo`
 * false the file/source-position/per-function position tables are dropped
 * (matching emit-program-image's stripped batch path), yielding a smaller buffer whose
 * traces carry function names only.
 */
export function serializeRuntimeImage(
	image: RuntimeImage,
	options: { debugInfo?: boolean } = {},
): Uint8Array {
	const writer = new Writer();
	writeRuntimeImage(writer, image, WIRE_MAGIC, WIRE_VERSION, options);
	return writer.finish();
}

/** Copy a completed runtime prefix before the writer appends any compiler data. */
export function copyRuntimeImageWire(writer: Writer): Uint8Array {
	const wire = writer.finish();
	const header = new DataView(wire.buffer);
	header.setUint32(0, WIRE_MAGIC, true);
	header.setUint32(Uint32Array.BYTES_PER_ELEMENT, WIRE_VERSION, true);
	return wire;
}

export function writeRuntimeImage(
	w: Writer,
	def: RuntimeImage,
	magic: number,
	version: number,
	options: { debugInfo?: boolean },
): void {
	validateRuntimeImageMetadata(def);
	const debug = options.debugInfo !== false;

	w.fixedU32(magic);
	w.fixedU32(version);
	w.u32((debug ? FLAG_HAS_DEBUG : 0) | (def.moduleEntry ? FLAG_MODULE_ENTRY : 0));
	w.u32(enginePolicyBits(def));
	w.u32(def.globalCount);
	const entrypoint = utf8Encode(def.entrypointPath);
	w.u32(entrypoint.length);
	for (const byte of entrypoint) w.u8(byte);

	// Strings: each is its runtime hash, then a length-prefixed UTF-16 code-unit run.
	w.u32(def.stringConstants.length);
	for (const units of def.stringConstants) {
		if (units.length > MAX_STRING_CODE_UNITS) {
			throw new RangeError(
				`program-image-codec: string constant has ${units.length} UTF-16 code units; maximum is ${MAX_STRING_CODE_UNITS}`,
			);
		}
		w.u64(runtimeStringHash(units));
		w.u32(units.length);
		for (const unit of units) {
			w.u16(unit);
		}
	}

	w.u32(def.bigintConstants.length);
	for (const value of def.bigintConstants) {
		const digits = bigintDigits(value);
		w.u32(value < 0n ? 1 : 0);
		w.u32(digits.length);
		for (const digit of digits) w.fixedU32(digit);
	}

	// Packed static-data literal templates. Tags and operands are all u32 words.
	w.u32(def.literalTemplateData.length);
	for (let index = 0; index < def.literalTemplateData.length; index++) {
		w.fixedU32(def.literalTemplateData[index]!);
	}

	w.i32Array(def.cjsModuleFunctionIndices);
	w.u32(def.sourceBuiltinProviders.length);
	for (const provider of def.sourceBuiltinProviders) {
		const id = utf8Encode(provider.id);
		w.u32(id.length);
		for (const byte of id) w.u8(byte);
		w.i32(provider.functionIndex);
		w.u32(provider.state.length);
		for (const entry of provider.state) {
			const name = utf8Encode(entry.name);
			w.u32(name.length);
			for (const byte of name) w.u8(byte);
			w.i32(entry.slot);
		}
		w.u32(provider.imports.length);
		for (const entry of provider.imports) {
			for (const text of [entry.module, entry.name]) {
				const bytes = utf8Encode(text);
				w.u32(bytes.length);
				for (const byte of bytes) w.u8(byte);
			}
			w.i32(entry.slot);
		}
	}

	// Functions.
	w.u32(def.functions.length);
	for (let index = 0; index < def.functions.length; index++) {
		const fn = def.functions[index]!;
		const columns = def.bodyColumns?.[index];
		if (columns !== undefined && runtimeBodyColumnsMatch(fn, columns))
			writeRuntimeFunctionColumns(w, fn, columns, debug);
		else writeRuntimeFunction(w, fn, debug);
	}

	// Portable rows that must be interned before guarded own-slot accesses run.
	w.u32(def.precompiledLiteralShapes.length);
	for (const descriptor of def.precompiledLiteralShapes) {
		w.i32(descriptor.functionIndex);
		w.i32(descriptor.shapeCacheIndex);
		w.i32Array([...descriptor.keyStringIndices]);
	}

	// Debug-info runtime-image tables.
	if (debug) {
		w.u32(def.files.length);
		for (const file of def.files) {
			const enc = utf8Encode(file);
			w.u32(enc.length);
			for (const b of enc) {
				w.u8(b);
			}
		}
		w.u32(def.sourcePositions.length);
		for (const pos of def.sourcePositions) {
			w.i32(pos.line);
			w.i32(pos.column);
			w.i32(pos.inlinedFunctionIndex ?? -1);
			w.i32(pos.callerPosId ?? -1);
		}
	} else {
		w.u32(0); // files
		w.u32(0); // source positions
	}

	w.u32(def.hostInstalls.length);
	for (const install of def.hostInstalls) {
		const installer = utf8Encode(install.installer);
		w.u32(installer.length);
		for (const byte of installer) w.u8(byte);
		w.u32(install.exports.length);
		for (const entry of install.exports) {
			const name = utf8Encode(entry.name);
			w.u32(name.length);
			for (const byte of name) w.u8(byte);
			w.i32(entry.slot);
			// The installer reads either kind as its slot data; only a constant may fold.
			const payload = entry.constant ?? entry.data;
			w.u8(
				entry.constant !== undefined
					? HOST_SLOT_CONSTANT
					: entry.data !== undefined
						? HOST_SLOT_DATA
						: HOST_SLOT_EMPTY,
			);
			const bytes = payload === undefined ? [] : utf8Encode(JSON.stringify(payload));
			w.u32(bytes.length);
			for (const byte of bytes) w.u8(byte);
		}
	}

	for (const links of [def.moduleLinks?.imports ?? [], def.moduleLinks?.exports ?? []]) {
		w.u32(links.length);
		for (const link of links) {
			w.u8(MODULE_LINK_KINDS.indexOf(link.kind));
			for (const text of [link.module, link.name]) {
				const bytes = utf8Encode(text);
				w.u32(bytes.length);
				for (const byte of bytes) w.u8(byte);
			}
			w.i32(link.slot);
		}
	}
}

/** Wire tags of RuntimeModuleLink kinds; runtime/src/vm.h mirrors their order. */
const MODULE_LINK_KINDS = ["binding", "namespace", "cjs"] as const;

export function writeRuntimeFunction(
	w: Writer,
	fn: BytecodeFunction,
	debug: boolean,
): void {
	validateRuntimeFunctionFrame(fn);
	validatePropertyIcIndices(fn);
	writeRuntimeFunctionHeader(w, fn, debug);
	writeRuntimeFunctionBody(w, fn);
	writeRuntimeFunctionPositions(w, fn, debug);
}

/** Checks of the header fields, which capture compaction may change after a body encodes. */
export function validateRuntimeFunctionFrame(fn: BytecodeFunction): void {
	validateArgumentSnapshotPrefix(fn);
	validateMappedArguments(fn);
}

export function writeRuntimeFunctionHeader(
	w: Writer,
	fn: BytecodeFunction,
	debug: boolean,
): void {
	w.i32(fn.nameStringIndex);
	w.u8(fn.isAsync && fn.isGenerator ? 3 : fn.isAsync ? 2 : fn.isGenerator ? 1 : 0);
	w.u8(fn.strict ? 1 : 0);
	w.u8(fn.needsArguments ? 1 : 0);
	w.u8(fn.isDerivedConstructor ? 1 : 0);
	w.u8(fn.isClassConstructor ? 1 : 0);
	w.u8(fn.constructorSlotReserve);
	w.u8(fn.hasPrototype ? 1 : 0);
	w.u8(fn.mappedArguments ? 1 : 0);
	w.u32(fn.argumentSnapshotCount);
	w.u32(fn.argumentSnapshotPlan.length);
	for (const move of fn.argumentSnapshotPlan) {
		w.i32(move.destination);
		w.i32(move.source);
	}
	w.u32(fn.mappedArgumentSlots.length);
	for (const slot of fn.mappedArgumentSlots) w.i32(slot);
	w.i32(fn.parameterCount);
	w.i32(fn.length);
	w.i32(fn.registerCount);
	w.i32(fn.capturedCount);
	w.i32(debug ? fn.fileIndex : 0);
	w.u32(fn.propertyIcCount);
	w.u32(fn.literalShapeCount);
}

/** The instruction stream, safepoint root maps and exception handlers. */
export function writeRuntimeFunctionBody(w: Writer, fn: BytecodeFunction): void {
	w.u32(fn.instructions.length);
	for (const instruction of fn.instructions) {
		writeInstruction(w, instruction);
	}
	writeRuntimeFunctionTables(w, fn);
}

export function writeRuntimeFunctionTables(w: Writer, fn: BytecodeFunction): void {
	w.u32(fn.gcSafepoints?.length ?? 0);
	for (const safepoint of fn.gcSafepoints ?? []) {
		w.i32(safepoint.instructionIp);
		w.i32Array(safepoint.rootRegisters);
		w.i32Array(safepoint.clearRegisters ?? []);
	}

	w.u32(fn.handlers.length);
	for (const handler of fn.handlers) {
		w.i32(handler.startIp);
		w.i32(handler.endIp);
		w.i32(handler.handlerIp);
	}
}

export function writeRuntimeFunctionPositions(
	w: Writer,
	fn: BytecodeFunction,
	debug: boolean,
): void {
	// Position table: run-length compressed (start_ip, pos_id), as MalLineEntry.
	const runs = debug ? compressPositions(fn.positions) : [];
	w.u32(runs.length);
	for (const run of runs) {
		w.i32(run.startIp);
		w.i32(run.posId);
	}
}

function validateArgumentSnapshotPrefix(fn: BytecodeFunction): void {
	let expected;
	try {
		expected = buildArgumentSnapshotPlan(fn);
	} catch (error) {
		throw new RangeError(
			`program-image-codec: ${error instanceof Error ? error.message : "invalid argument snapshots"}`,
		);
	}
	if (
		expected.length !== fn.argumentSnapshotPlan.length ||
		expected.some(
			(move, i) =>
				move.destination !== fn.argumentSnapshotPlan[i]?.destination ||
				move.source !== fn.argumentSnapshotPlan[i]?.source,
		)
	) {
		throw new RangeError("program-image-codec: argument snapshot plan mismatch");
	}
}

function validateMappedArguments(fn: BytecodeFunction): void {
	if (
		fn.mappedArgumentSlots.length > fn.parameterCount ||
		(!fn.mappedArguments && fn.mappedArgumentSlots.length !== 0) ||
		(fn.mappedArguments && fn.strict) ||
		fn.mappedArgumentSlots.some((slot) => slot < -1 || slot >= fn.capturedCount)
	) {
		throw new RangeError("program-image-codec: invalid mapped arguments metadata");
	}
}

export function validatePropertyIcIndices(fn: BytecodeFunction): void {
	validateVmPropertyCacheLayout(fn);
	const literalShapes = new Set<number>();
	for (const instruction of fn.instructions) {
		switch (instruction.opcode) {
			case "CREATE_OBJECT_SHAPED":
				if (
					!Number.isSafeInteger(instruction.shapeCacheIndex) ||
					instruction.shapeCacheIndex < 0 ||
					instruction.shapeCacheIndex >= fn.literalShapeCount ||
					literalShapes.has(instruction.shapeCacheIndex)
				) {
					throw new RangeError(
						`program-image-codec: invalid literal shape index ${instruction.shapeCacheIndex}`,
					);
				}
				literalShapes.add(instruction.shapeCacheIndex);
				break;
		}
	}
	if (literalShapes.size > fn.literalShapeCount) {
		throw new RangeError("program-image-codec: literal shape count is too small");
	}
}

function opcodeTag(opcode: string): number {
	const tag = OPCODE_TAG.get(opcode);
	if (tag === undefined) {
		throw new Error(`program-image-codec: unknown opcode ${opcode}`);
	}
	return tag;
}

export function writeInstruction(w: Writer, i: BytecodeInstruction): void {
	writeInstructionOperands(w, i);
	if (vmInstructionUsesPropertyCache(i)) w.i32(i.icIndex);
}

function writeInstructionOperands(w: Writer, i: BytecodeInstruction): void {
	w.u8(opcodeTag(i.opcode));
	switch (i.opcode) {
		case "UNREACHABLE_METHOD":
			return;
		case "PREPARED_STRING_COMPARE":
			w.i32(i.dst);
			w.i32(i.left);
			w.i32(i.right);
			w.constantU32(WIRE_CONSTANT_STRING, i.stringIndex);
			w.u8(i.options);
			return;
		case "BUILTIN_ERROR":
			if (!isKnownBuiltinError(i.error))
				throw new RangeError("program-image-codec: invalid builtin error");
			w.i32(i.dst);
			w.u8(knownBuiltinErrorNames.indexOf(i.error));
			return;
		case "MOVE":
			w.i32(i.dst);
			w.i32(i.src);
			return;
		case "BASE_CONSTRUCT_RESULT":
			w.i32(i.dst);
			w.i32(i.receiver);
			w.i32(i.value);
			return;
		case "RETURN":
		case "THROW":
			w.i32(i.value);
			return;
		case "ENV_RESTORE":
			w.i32(i.src);
			return;
		case "JUMP_IF":
			w.i32(i.cond);
			w.i32(i.targetIp);
			return;
		case "JUMP":
			w.i32(i.targetIp);
			return;
		case "CREATE_NUMBER":
			w.i32(i.dst);
			w.i32(i.value);
			return;
		case "CREATE_F64":
			w.i32(i.dst);
			w.f64(i.value);
			return;
		case "CREATE_BOOLEAN":
			w.i32(i.dst);
			w.u8(i.value ? 1 : 0);
			return;
		case "CREATE_STRING":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_STRING, i.stringIndex);
			return;
		case "CREATE_BIGINT":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_BIGINT, i.bigintIndex);
			return;
		case "CREATE_OBJECT":
			w.i32(i.dst);
			w.i32(i.reserveSource);
			w.i32(i.slotReserve);
			return;
		case "CREATE_UNDEFINED":
		case "CREATE_EMPTY":
		case "CREATE_NULL":
		case "CREATE_ARGUMENTS_OBJECT":
		case "LOAD_ARGUMENT_COUNT":
		case "LOAD_THIS":
		case "LOAD_NEW_TARGET":
		case "LOAD_CALLEE":
		case "CATCH":
		case "CREATE_PRIVATE_NAME":
		case "ENV_SAVE":
			w.i32(i.dst);
			return;
		case "CREATE_BASE_CONSTRUCT_RECEIVER":
			if (
				i.constructorSlotReserve < 0 ||
				i.constructorSlotReserve > CORE_MAX_SHAPED_OBJECT_SLOTS
			) {
				throw new RangeError("program-image-codec: invalid constructor slot reserve");
			}
			w.i32(i.dst);
			w.i32(i.newTarget);
			w.i32(i.constructorSlotReserve);
			return;
		case "CREATE_PRIVATE_NAMES":
			if (i.capturedIndices.length === 0) {
				throw new RangeError("program-image-codec: empty private-name batch");
			}
			w.i32(i.ownerFunctionIndex);
			w.i32(i.capturedIndices.length);
			w.i32Array(i.capturedIndices);
			return;
		case "LOAD_DYNAMIC_ARGUMENT":
			w.i32(i.dst);
			w.i32(i.key);
			return;
		case "LOAD_ARGUMENT":
			if (i.index < 0)
				throw new RangeError("program-image-codec: negative argument index");
			w.i32(i.dst);
			w.i32(i.index);
			return;
		case "LOAD_STATIC_ARGUMENT":
			if (i.index < 0)
				throw new RangeError("program-image-codec: negative argument index");
			w.i32(i.dst);
			w.i32(i.direct);
			w.i32(i.fallback);
			w.i32(i.index);
			return;
		case "CREATE_OBJECT_SHAPED":
			if (
				i.count < 1 ||
				i.count > 64 ||
				i.keyIndices.length !== i.count ||
				i.valueRegisters.length !== i.count
			) {
				throw new RangeError("program-image-codec: invalid shaped object operands");
			}
			w.i32(i.dst);
			w.i32(i.count);
			w.constants(WIRE_CONSTANT_STRING, i.keyIndices);
			w.i32Array(i.valueRegisters);
			w.i32(i.shapeCacheIndex);
			return;
		case "CREATE_ARRAY":
			w.i32(i.dst);
			w.i32(i.length);
			return;
		case "CREATE_ARRAY_FROM_ITERABLE":
			w.i32(i.dst);
			w.i32(i.src);
			w.i32(i.reserve);
			w.i32Array(i.prefixElements);
			return;
		case "INSTANTIATE_LITERAL_TEMPLATE":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_TEMPLATE, i.templateOffset);
			w.i32(i.cacheSlot ?? -1);
			return;
		case "GET_OWN_DESCRIPTOR_VALUE":
			w.i32(i.dst);
			w.i32(i.object);
			w.i32(i.key);
			w.u8(i.optional ? 1 : 0);
			return;
		case "QUERY_STATIC_DATA":
			w.i32(i.dst);
			w.i32(i.needle);
			w.i32(i.fromIndex);
			w.constant(WIRE_CONSTANT_TEMPLATE, i.templateOffset);
			w.i32(staticDataQueryTag(i.queryKind));
			return;
		case "CREATE_MODULE_NAMESPACE":
			w.i32(i.dst);
			w.i32(i.cacheSlot);
			w.constants(WIRE_CONSTANT_STRING, i.nameIndices);
			w.i32Array([...i.slots]);
			return;
		case "CREATE_TEMPLATE_OBJECT":
			w.i32(i.dst);
			w.i32(i.cacheSlot);
			w.constants(WIRE_CONSTANT_STRING, i.cookedIndices);
			w.constants(WIRE_CONSTANT_STRING, i.rawIndices);
			return;
		case "CREATE_FUNCTION":
			w.i32(i.dst);
			w.i32(i.functionIndex);
			return;
		case "CALL":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_VALUE, i.callee);
			w.constant(WIRE_CONSTANT_VALUE, i.thisValue);
			w.i32(i.exactFunctionIndex ?? -1);
			w.i32Array(i.guardedFunctionIndices ?? []);
			w.i32(i.argumentCount);
			w.constants(WIRE_CONSTANT_VALUE, i.arguments);
			w.u8(guardedCallTag(i.guardedMathCall, i.guardedBuiltinCall));
			return;
		case "MATH_UNARY_NUMBER":
			w.i32(i.dst);
			w.i32(i.src);
			w.u8(mathUnaryNumberTag(i.operation));
			return;
		case "MATH_BINARY_NUMBER":
			w.i32(i.dst);
			w.i32(i.left);
			w.i32(i.right);
			w.u8(mathBinaryNumberTag(i.operation));
			return;
		case "CALL_KNOWN":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_VALUE, i.thisValue);
			w.i32(i.argumentCount);
			w.constants(WIRE_CONSTANT_VALUE, i.arguments);
			w.u32(knownOperationIndex(i.operation)!);
			w.u8(knownOperationFlags(i));
			w.u8(i.specialized === undefined ? 0 : directBuiltinTag(i.specialized) + 1);
			return;
		case "PRECISE_NUMBER_SUM":
		case "CONCAT_STRINGS":
			w.i32(i.dst);
			w.i32(i.arguments.length);
			w.i32Array(i.arguments);
			return;
		case "STRING_CONCAT_LENGTH":
			w.i32(i.dst);
			w.i32(i.prefixLength);
			w.i32(i.part);
			w.u32(i.followingQuasiLength);
			return;
		case "CONSTRUCT":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_VALUE, i.callee);
			w.i32(i.exactFunctionIndex ?? -1);
			w.i32Array([]);
			w.i32(i.argumentCount);
			w.constants(WIRE_CONSTANT_VALUE, i.arguments);
			return;
		// TRY_BEGIN.handlerIp is vestigial post-lowering (ranges live in the
		// handler table; the C MalInstruction carries no operand), so it is
		// intentionally dropped — deserialize restores it as 0.
		case "TRY_BEGIN":
		case "TRY_END":
			return;
		case "GENERATOR_START":
		case "ASYNC_START":
		case "WITH_EXIT":
		case "ENV_POP":
			return;
		case "YIELD":
			w.i32(i.yieldedSrc);
			w.i32(i.valueDst);
			w.i32(i.modeDst);
			w.u8((i.delegatedResult ? 1 : 0) | (i.awaitOperand ? 2 : 0));
			return;
		case "TERMINAL_YIELD":
			w.i32(i.yieldedSrc);
			return;
		case "AWAIT":
			w.i32(i.awaitedSrc);
			w.i32(i.valueDst);
			w.i32(i.modeDst);
			return;
		case "LOAD_PRIMORDIAL":
			w.i32(i.dst);
			w.u32(i.nodeIndex);
			return;
		case "LOAD_INTRINSIC": {
			const tag = INTRINSIC_TAG.get(i.intrinsic);
			if (tag === undefined) {
				throw new Error(`program-image-codec: unknown intrinsic ${i.intrinsic}`);
			}
			w.i32(i.dst);
			w.u16(tag);
			return;
		}
		case "LOAD_CAPTURED":
			w.i32(i.dst);
			w.i32(i.ownerFunctionIndex);
			w.i32(i.index);
			return;
		case "GUARD_FUNCTION_INDEX":
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.functionIndex);
			return;
		case "GUARD_CLOSURE_ENVIRONMENT":
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.functionIndex);
			w.i32(i.ownerFunctionIndex);
			return;
		case "GUARD_BOUND_FUNCTION":
			if (!Number.isInteger(i.boundArgumentCount) || i.boundArgumentCount < 0)
				throw new RangeError("program-image-codec: invalid bound argument count");
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.boundArgumentCount);
			return;
		case "LOAD_BOUND_FUNCTION_SLOT":
			if (!Number.isInteger(i.slot) || i.slot < 0)
				throw new RangeError("program-image-codec: invalid bound function slot");
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.slot);
			return;
		case "GUARD_BASE_CONSTRUCTOR_LAYOUT":
			if (
				i.keyStringIndices.length < 1 ||
				i.keyStringIndices.length > 64 ||
				i.methodStringIndex < 0 !== i.methodFunctionIndex < 0
			) {
				throw new RangeError("program-image-codec: invalid constructor layout guard");
			}
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.functionIndex);
			w.constant(WIRE_CONSTANT_STRING, i.methodStringIndex);
			w.i32(i.methodFunctionIndex);
			w.constants(WIRE_CONSTANT_STRING, i.keyStringIndices);
			return;
		case "SELECT_SHAPE_CASE":
			w.i32(i.dst);
			w.i32(i.object);
			w.u32(i.candidates.length);
			for (const candidate of i.candidates) {
				w.i32(candidate.shapeFunctionIndex);
				w.i32(candidate.shapeCacheIndex);
			}
			return;
		case "STORE_CAPTURED":
			w.i32(i.src);
			w.i32(i.ownerFunctionIndex);
			w.i32(i.index);
			return;
		case "ENV_PUSH":
		case "ENV_COPY":
			w.i32(i.scopeId);
			w.i32(i.slotCount);
			return;
		case "LOAD_GLOBAL_INDEX":
		case "LOAD_GLOBAL":
			w.i32(i.dst);
			w.i32(i.index);
			return;
		case "STORE_GLOBAL":
			w.i32(i.src);
			w.i32(i.index);
			return;
		case "FOR_IN_HAS":
			w.i32(i.dst);
			w.i32(i.object);
			w.i32(i.key);
			w.i32(i.keys);
			return;
		case "LOAD_PROPERTY":
		case "DELETE_PROPERTY":
		case "TO_PROPERTY_KEY":
		case "HAS_PRIVATE":
			w.i32(i.dst);
			w.i32(i.object);
			w.i32(i.key);
			return;
		case "LOAD_PRIVATE":
			w.i32(i.dst);
			w.i32(i.object);
			w.i32(i.key);
			w.i32(i.cached ?? -1);
			return;
		case "GUARD_SERVICE_EPOCH":
			w.i32(i.dst);
			w.i32(i.epoch);
			return;
		case "READ_SERVICE_EPOCH":
			w.i32(i.dst);
			return;
		case "GUARD_SEMANTIC_EPOCH":
			w.i32(i.dst);
			w.u8(GUARDED_SEMANTIC_EPOCH_MASKS[i.family]);
			return;
		case "CHECKED_INT32_ADD":
			w.i32(i.dst);
			w.i32(i.success);
			w.i32(i.left);
			w.i32(i.right);
			return;
		case "PROBE_READ":
			w.i32(i.dst);
			w.i32(i.success);
			w.i32(i.object);
			w.i32(i.key);
			w.u8(PROBE_READ_KINDS.indexOf(i.readKind));
			w.constant(WIRE_CONSTANT_STRING, i.stringIndex ?? -1);
			return;
		case "LOAD_PROPERTY_STATIC":
		case "LOAD_PROPERTY_STATIC_ARRAY_LENGTH":
			w.i32(i.dst);
			w.i32(i.object);
			w.constant(WIRE_CONSTANT_STRING, i.stringIndex);
			return;
		case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT":
			w.i32(i.dst);
			w.i32(i.object);
			w.constant(WIRE_CONSTANT_STRING, i.stringIndex);
			w.u32(i.candidates.length);
			for (const candidate of i.candidates) {
				w.i32(candidate.shapeFunctionIndex);
				w.i32(candidate.shapeCacheIndex);
				w.i32(candidate.slot);
			}
			return;
		case "LOAD_PROPERTY_STATIC_SHAPE_CASE":
			w.i32(i.dst);
			w.i32(i.object);
			w.i32(i.shapeCase);
			w.constant(WIRE_CONSTANT_STRING, i.stringIndex);
			w.i32Array([...i.slots]);
			return;
		case "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT":
			w.i32(i.object);
			w.i32(i.value);
			w.constant(WIRE_CONSTANT_STRING, i.stringIndex);
			w.u32(i.candidates.length);
			for (const candidate of i.candidates) {
				w.i32(candidate.shapeFunctionIndex);
				w.i32(candidate.shapeCacheIndex);
				w.i32(candidate.slot);
			}
			return;
		case "STORE_PROPERTY":
		case "DEFINE_PRIVATE":
		case "STORE_PRIVATE":
			w.i32(i.object);
			w.i32(i.key);
			w.i32(i.value);
			return;
		case "INIT_PRIVATE_FIELDS":
			if (i.keyRegisters.length === 0) {
				throw new RangeError("program-image-codec: empty private-field batch");
			}
			w.i32(i.object);
			w.i32(i.keyRegisters.length);
			w.i32Array(i.keyRegisters);
			return;
		case "STORE_PROPERTY_STATIC":
			w.i32(i.object);
			w.i32(i.value);
			w.constant(WIRE_CONSTANT_STRING, i.stringIndex);
			return;
		case "STORE_SUPER_PROPERTY":
			w.i32(i.object);
			w.i32(i.key);
			w.i32(i.value);
			w.i32(i.receiver);
			return;
		case "LOAD_SUPER_PROPERTY":
			w.i32(i.dst);
			w.i32(i.object);
			w.i32(i.key);
			w.i32(i.receiver);
			return;
		case "LOAD_PROTOTYPE":
			w.i32(i.dst);
			w.i32(i.object);
			return;
		case "GET_ITERATOR":
		case "GET_ASYNC_ITERATOR":
			w.i32(i.iteratorDst);
			w.i32(i.nextDst);
			w.i32(i.source);
			return;
		case "ITERATOR_NEXT":
			w.i32(i.resultDst);
			w.i32(i.iterator);
			w.i32(i.next);
			return;
		case "ITERATOR_STEP":
			w.i32(i.valueDst);
			w.i32(i.doneDst);
			w.i32(i.iterator);
			w.i32(i.next);
			return;
		case "ITERATOR_CLOSE":
			w.i32(i.iterator);
			w.u8(i.normal ? 1 : 0);
			return;
		case "FOR_IN_KEYS":
			w.i32(i.dst);
			w.i32(i.source);
			return;
		case "CALL_SPREAD":
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.thisValue);
			w.i32(i.argumentsArray);
			return;
		case "CALL_REST_ARGUMENTS":
		case "CONSTRUCT_REST_ARGUMENTS":
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.thisValue);
			w.i32(i.receiver);
			w.i32(i.startIndex);
			w.u8(restForwardFlags(i));
			w.i32(i.state);
			w.i32(i.mappedCallee ?? -1);
			w.i32Array(i.prefixArguments);
			if (i.sourceArguments !== undefined) {
				if (i.sourceArguments.length > 16)
					throw new RangeError("program-image-codec: invalid forwarded argument span");
				w.i32Array(i.sourceArguments);
			}
			return;
		case "CALL_SPREAD_ITERABLE":
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.thisValue);
			w.i32(i.iterable);
			w.i32Array(i.prefixArguments);
			return;
		case "CONSTRUCT_SPREAD":
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.argumentsArray);
			return;
		case "CONSTRUCT_SPREAD_ITERABLE":
			w.i32(i.dst);
			w.i32(i.callee);
			w.i32(i.iterable);
			w.i32Array(i.prefixArguments);
			return;
		case "CONSTRUCT_SUPER":
			w.i32(i.dst);
			w.i32(i.parent);
			w.i32Array(i.arguments);
			return;
		case "CONSTRUCT_SUPER_FORWARD":
			w.i32(i.dst);
			w.i32(i.parent);
			return;
		case "CONSTRUCT_SUPER_SPREAD":
			w.i32(i.dst);
			w.i32(i.parent);
			w.i32(i.argumentsArray);
			return;
		case "CONSTRUCT_SUPER_EXPLICIT":
			w.i32(i.dst);
			w.i32(i.parent);
			w.i32(i.argumentsArray);
			w.i32(i.newTarget);
			w.i32(i.state);
			w.i32(i.stateKey);
			return;
		case "SET_THIS":
			w.i32(i.value);
			return;
		case "MERGE_DATA_PROPERTIES":
			w.i32(i.target);
			w.i32(i.src);
			return;
		case "DEFINE_ACCESSOR":
			w.i32(i.object);
			w.i32(i.key);
			w.i32(i.accessor);
			w.u8(i.isSetter ? 1 : 0);
			w.u8(i.enumerable ? 1 : 0);
			return;
		case "DEFINE_PROPERTY":
			w.i32(i.object);
			w.i32(i.key);
			w.i32(i.value);
			w.u8(i.enumerable ? 1 : 0);
			w.u8(i.writable ? 1 : 0);
			w.u8(i.configurable ? 1 : 0);
			return;
		case "SET_FUNCTION_NAME":
			w.i32(i.func);
			w.i32(i.key);
			w.u8(i.prefix);
			return;
		case "SET_PROTOTYPE":
			w.i32(i.object);
			w.i32(i.prototype);
			w.u8(i.literal ? 1 : 0);
			return;
		case "LOAD_UNDECLARED":
		case "LOAD_GLOBAL_PROPERTY":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			return;
		case "WITH_RESOLVE_BASE":
			w.i32(i.dst);
			w.i32(i.kindDst);
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			return;
		case "WITH_GET":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			w.u8(i.strict ? 1 : 0);
			return;
		case "STORE_GLOBAL_PROPERTY":
			w.i32(i.src);
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			w.u8(i.declaration ? 1 : 0);
			w.u8(i.declarationConfigurable ? 1 : 0);
			return;
		case "DECLARE_GLOBAL_LEXICAL":
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			w.i32(i.index);
			w.u8(i.immutable ? 1 : 0);
			w.u8(i.checkOnly ? 1 : 0);
			return;
		case "GLOBAL_BINDING_QUERY":
			w.i32(i.dst);
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			w.u8(["typeof", "has", "delete"].indexOf(i.query));
			return;
		case "INIT_GLOBAL_VARS":
			if (i.nameStringIndices.length === 0) {
				throw new RangeError(
					"program-image-codec: empty global-var initialization batch",
				);
			}
			w.i32(i.nameStringIndices.length);
			w.constants(WIRE_CONSTANT_STRING, i.nameStringIndices);
			w.u8(i.declarationConfigurable ? 1 : 0);
			return;
		case "THROW_IF_TDZ":
			w.i32(i.src);
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			return;
		case "WITH_ENTER":
			w.i32(i.object);
			w.i32(i.functionIndex);
			w.i32(i.scopeIndex);
			w.u8(i.recordKind);
			return;
		case "WITH_CAPTURE_OBJECT":
			w.i32(i.dst);
			w.i32(i.functionIndex);
			w.i32(i.scopeIndex);
			w.u8(i.recordKind);
			return;
		case "WITH_SET":
			w.i32(i.found);
			w.i32(i.value);
			w.constant(WIRE_CONSTANT_STRING, i.nameStringIndex);
			w.u8(i.strict ? 1 : 0);
			return;
		case "IS_EMPTY":
			w.i32(i.dst);
			w.i32(i.src);
			return;
		case "REQUIRE_COERCIBLE":
			w.i32(i.src);
			return;
		case "CHECK_SUPER_CLASS":
			w.i32(i.parent);
			return;
		case "CREATE_REST_ARGUMENTS":
			w.i32(i.dst);
			w.i32(i.startIndex);
			return;
		case "ARRAY_REST":
			w.i32(i.dst);
			w.i32(i.src);
			w.i32(i.startIndex);
			return;
		case "COPY_DATA_PROPERTIES":
			if (
				!Number.isInteger(i.copyMode) ||
				i.copyMode < 0 ||
				i.copyMode > 2 ||
				!Number.isInteger(i.slotReserve) ||
				i.slotReserve < 0 ||
				i.slotReserve > CORE_MAX_SHAPED_OBJECT_SLOTS ||
				(i.copyMode !== 0 && i.excludedCount !== 0)
			)
				throw new Error("program-image-codec: invalid data-property copy mode");
			w.u8(i.copyMode);
			w.u8(i.slotReserve);
			w.i32(i.dst);
			w.i32(i.src);
			w.i32(i.excludedCount);
			w.i32Array(i.excluded);
			return;
		case "BINARY": {
			const tag = BINOP_TAG.get(i.operator);
			if (tag === undefined) {
				throw new Error(`program-image-codec: unknown binary operator ${i.operator}`);
			}
			w.i32(i.dst);
			w.i32(i.left);
			w.i32(i.right);
			w.u8(tag);
			return;
		}
		case "UNARY": {
			const tag = UNOP_TAG.get(i.operator);
			if (tag === undefined) {
				throw new Error(`program-image-codec: unknown unary operator ${i.operator}`);
			}
			w.i32(i.dst);
			w.i32(i.src);
			w.u8(tag);
			return;
		}
		case "TYPEOF_COMPARE": {
			const tag = TYPEOF_RESULT_TAG.get(i.expected);
			if (tag === undefined) {
				throw new Error(`program-image-codec: unknown typeof result ${i.expected}`);
			}
			w.i32(i.dst);
			w.i32(i.src);
			w.u8(tag);
			w.u8(i.negated ? 1 : 0);
			return;
		}
	}
	throw new Error(
		`program-image-codec: unhandled opcode ${(i as { opcode: string }).opcode}`,
	);
}

/**
 * Read a portable runtime wire back into an image. The only intentional lossy
 * point is TRY_BEGIN.handlerIp (restored as 0); a stripped buffer has empty
 * file/source-position tables and empty per-function positions.
 */
export function deserializeRuntimeImage(bytes: Uint8Array): RuntimeImage {
	const { reader, runtime } = readRuntimeImage(bytes, WIRE_MAGIC, WIRE_VERSION);
	if (reader.remaining() !== 0) {
		throw new Error("program-image-codec: trailing data");
	}
	return runtime;
}

export function readRuntimeImage(
	bytes: Uint8Array,
	expectedMagic: number,
	expectedVersion: number,
): { reader: Reader; runtime: RuntimeImage } {
	const r = new Reader(bytes);
	const magic = r.fixedU32();
	if (magic !== expectedMagic) {
		throw new Error(`program-image-codec: bad magic 0x${magic.toString(16)}`);
	}
	const version = r.fixedU32();
	if (version !== expectedVersion) {
		throw new Error(
			`program-image-codec: version ${version}, expected ${expectedVersion}`,
		);
	}
	const flags = r.u32();
	const debug = (flags & FLAG_HAS_DEBUG) !== 0;
	const policyBits = r.u32();
	if ((policyBits & ~(ENGINE_POLICY_NO_REGEXP | ENGINE_POLICY_NO_EVAL)) !== 0)
		throw new Error(`program-image-codec: unknown engine policy ${policyBits}`);
	const enginePolicy =
		policyBits === 0
			? undefined
			: {
					regexp: (policyBits & ENGINE_POLICY_NO_REGEXP) === 0,
					eval: (policyBits & ENGINE_POLICY_NO_EVAL) === 0,
				};
	const globalCount = r.u32();
	const entrypointLength = r.count(1);
	const entrypointBytes = new Array<number>(entrypointLength);
	for (let index = 0; index < entrypointLength; index++) {
		entrypointBytes[index] = r.u8();
	}
	const entrypointPath = utf8Decode(entrypointBytes);

	const stringCount = r.count(1);
	const stringConstants: Array<Array<number>> = [];
	for (let s = 0; s < stringCount; ++s) {
		// The hash is derived from the units; only the runtime keeps it.
		r.u64();
		const len = r.count(2);
		if (len > MAX_STRING_CODE_UNITS) {
			throw new RangeError(
				`program-image-codec: string constant has ${len} UTF-16 code units; maximum is ${MAX_STRING_CODE_UNITS}`,
			);
		}
		const units = new Array<number>(len);
		for (let u = 0; u < len; ++u) {
			units[u] = r.u16();
		}
		stringConstants.push(units);
	}

	const bigintCount = r.count(2);
	const bigintConstants: Array<bigint> = [];
	for (let b = 0; b < bigintCount; ++b) {
		const negative = r.u32();
		const count = r.count(4);
		if (negative > 1 || count > BIGINT_MAX_BITS / 32 || (count === 0 && negative !== 0))
			throw new Error("invalid BigInt constant");
		const digits = Array.from({ length: count }, () => r.fixedU32());
		if (count !== 0 && digits[count - 1] === 0)
			throw new Error("unnormalized BigInt constant");
		const hex = digits
			.reverse()
			.map((digit) => digit.toString(16).padStart(8, "0"))
			.join("");
		const magnitude = count === 0 ? 0n : BigInt(`0x${hex}`);
		bigintConstants.push(negative === 0 ? magnitude : -magnitude);
	}

	const literalTemplateWordCount = r.count(4);
	const literalTemplateData = new Array<number>(literalTemplateWordCount);
	for (let i = 0; i < literalTemplateWordCount; ++i) {
		literalTemplateData[i] = r.fixedU32();
	}

	const cjsModuleFunctionIndices = r.i32Array();
	const sourceBuiltinProviders: RuntimeImage["sourceBuiltinProviders"] = [];
	const providerCount = r.count(4);
	for (let provider = 0; provider < providerCount; provider++) {
		const length = r.count(1),
			bytes = new Array<number>(length);
		for (let byte = 0; byte < length; byte++) bytes[byte] = r.u8();
		const functionIndex = r.i32();
		const state: RuntimeImage["sourceBuiltinProviders"][number]["state"] = [];
		const stateCount = r.count(2);
		for (let entry = 0; entry < stateCount; entry++) {
			const size = r.count(1),
				value = new Array<number>(size);
			for (let byte = 0; byte < size; byte++) value[byte] = r.u8();
			state.push({ name: utf8Decode(value), slot: r.i32() });
		}
		const imports: RuntimeImage["sourceBuiltinProviders"][number]["imports"] = [];
		const importCount = r.count(3);
		for (let entry = 0; entry < importCount; entry++) {
			const names = [0, 1].map(() => {
				const size = r.count(1),
					value = new Array<number>(size);
				for (let byte = 0; byte < size; byte++) value[byte] = r.u8();
				return utf8Decode(value);
			});
			imports.push({ module: names[0]!, name: names[1]!, slot: r.i32() });
		}
		sourceBuiltinProviders.push({ id: utf8Decode(bytes), functionIndex, state, imports });
	}

	const functionCount = r.count(1);
	const functions: Array<BytecodeFunction> = [];
	for (let f = 0; f < functionCount; ++f) {
		functions.push(readRuntimeFunction(r));
	}
	const precompiledLiteralShapeCount = r.count(3);
	const precompiledLiteralShapes: RuntimeImage["precompiledLiteralShapes"] = [];
	for (let shape = 0; shape < precompiledLiteralShapeCount; shape++) {
		precompiledLiteralShapes.push({
			functionIndex: r.i32(),
			shapeCacheIndex: r.i32(),
			keyStringIndices: r.i32Array(),
		});
	}

	const files: Array<string> = [];
	const sourcePositions: RuntimeImage["sourcePositions"] = [];
	const fileCount = r.count(1);
	for (let f = 0; f < fileCount; ++f) {
		const len = r.count(1);
		const buf = new Array<number>(len);
		for (let i = 0; i < len; ++i) {
			buf[i] = r.u8();
		}
		files.push(utf8Decode(buf));
	}
	const sourcePosCount = r.count(4);
	for (let p = 0; p < sourcePosCount; ++p) {
		const line = r.i32();
		const column = r.i32();
		const inlinedFunctionIndex = r.i32();
		const callerPosId = r.i32();
		sourcePositions.push({
			line,
			column,
			inlinedFunctionIndex:
				inlinedFunctionIndex === -1 ? undefined : inlinedFunctionIndex,
			callerPosId: callerPosId === -1 ? undefined : callerPosId,
		});
	}
	void debug;

	const hostInstallCount = r.u32();
	const hostInstalls: RuntimeImage["hostInstalls"] = [];
	for (let index = 0; index < hostInstallCount; index++) {
		const installerLength = r.count(1);
		const installerBytes = new Array<number>(installerLength);
		for (let byte = 0; byte < installerLength; byte++) {
			installerBytes[byte] = r.u8();
		}
		const hostExports: RuntimeImage["hostInstalls"][number]["exports"] = [];
		const exportCount = r.count(4);
		for (let exportIndex = 0; exportIndex < exportCount; exportIndex++) {
			const nameLength = r.count(1);
			const nameBytes = new Array<number>(nameLength);
			for (let byte = 0; byte < nameLength; byte++) nameBytes[byte] = r.u8();
			const slot = r.i32();
			const payloadKind = r.u8();
			if (payloadKind > HOST_SLOT_DATA)
				throw new Error(`program-image-codec: invalid host slot payload ${payloadKind}`);
			const payloadLength = r.count(1);
			const payloadBytes = new Array<number>(payloadLength);
			for (let byte = 0; byte < payloadLength; byte++) payloadBytes[byte] = r.u8();
			const payload =
				payloadKind === HOST_SLOT_EMPTY
					? undefined
					: (JSON.parse(utf8Decode(payloadBytes)) as PlatformData);
			hostExports.push({
				name: utf8Decode(nameBytes),
				slot,
				...(payload === undefined
					? {}
					: payloadKind === HOST_SLOT_CONSTANT
						? { constant: payload }
						: { data: payload }),
			});
		}
		hostInstalls.push({ installer: utf8Decode(installerBytes), exports: hostExports });
	}

	const [moduleImports, moduleExports] = [0, 1].map(() => {
		const links: Array<RuntimeModuleLink> = [];
		const count = r.count(4);
		for (let index = 0; index < count; index++) {
			const kind = MODULE_LINK_KINDS[r.u8()];
			if (kind === undefined) throw new Error("invalid module link kind");
			const [module, name] = [0, 1].map(() => {
				const length = r.count(1);
				const bytes = new Array<number>(length);
				for (let byte = 0; byte < length; byte++) bytes[byte] = r.u8();
				return utf8Decode(bytes);
			}) as [string, string];
			links.push({ kind, module, name, slot: r.i32() });
		}
		return links;
	}) as [Array<RuntimeModuleLink>, Array<RuntimeModuleLink>];

	const runtimeImage: RuntimeImage = {
		entrypointPath,
		...((flags & FLAG_MODULE_ENTRY) !== 0 ? { moduleEntry: true as const } : {}),
		...(enginePolicy === undefined ? {} : { enginePolicy }),
		functionCount,
		functions,
		stringConstants,
		bigintConstants,
		literalTemplateData,
		precompiledLiteralShapes,
		globalCount,
		hostInstalls,
		files,
		sourcePositions,
		cjsModuleFunctionIndices,
		sourceBuiltinProviders,
		...(moduleImports.length === 0 && moduleExports.length === 0
			? {}
			: { moduleLinks: { imports: moduleImports, exports: moduleExports } }),
	};
	validateRuntimeImageMetadata(runtimeImage);
	return { reader: r, runtime: runtimeImage };
}

export function readRuntimeFunction(r: Reader): BytecodeFunction {
	const nameStringIndex = r.i32();
	const kind = r.u8();
	const strict = r.u8() !== 0;
	const needsArguments = r.u8() !== 0;
	const isDerivedConstructor = r.u8() !== 0;
	const isClassConstructor = r.u8() !== 0;
	const constructorSlotReserve = r.u8();
	const hasPrototype = r.u8() !== 0;
	const mappedArguments = r.u8() !== 0;
	const argumentSnapshotCount = r.count(1);
	const argumentSnapshotPlanCount = r.count(2);
	const argumentSnapshotPlan: BytecodeFunction["argumentSnapshotPlan"] = [];
	for (let i = 0; i < argumentSnapshotPlanCount; i++) {
		argumentSnapshotPlan.push({ destination: r.i32(), source: r.i32() });
	}
	const mappedArgumentCount = r.count(1);
	const mappedArgumentSlots: Array<number> = [];
	for (let i = 0; i < mappedArgumentCount; i++) mappedArgumentSlots.push(r.i32());
	const parameterCount = r.i32();
	const length = r.i32();
	const registerCount = r.i32();
	const capturedCount = r.i32();
	const fileIndex = r.i32();
	const propertyIcCount = r.count(1);
	const literalShapeCount = r.count(1);

	const instructionCount = r.count(1);
	const instructions: Array<BytecodeInstruction> = [];
	for (let i = 0; i < instructionCount; ++i) {
		const instruction = readInstruction(r);
		instructions.push(instruction);
	}

	const safepointCount = r.count(3);
	const gcSafepoints: NonNullable<BytecodeFunction["gcSafepoints"]> = [];
	for (let i = 0; i < safepointCount; i++) {
		const instructionIp = r.i32();
		const rootRegisters = r.i32Array();
		const clearRegisters = r.i32Array();
		gcSafepoints.push({
			instructionIp,
			rootRegisters,
			...(clearRegisters.length === 0 ? {} : { clearRegisters }),
		});
	}

	const handlerCount = r.count(3);
	const handlers: BytecodeFunction["handlers"] = [];
	for (let h = 0; h < handlerCount; ++h) {
		handlers.push({ startIp: r.i32(), endIp: r.i32(), handlerIp: r.i32() });
	}

	const runCount = r.count(2);
	const runs: Array<{ startIp: number; posId: number }> = [];
	for (let run = 0; run < runCount; ++run) {
		runs.push({ startIp: r.i32(), posId: r.i32() });
	}
	const positions = expandPositions(runs, instructionCount);

	const fn: BytecodeFunction = {
		nameStringIndex,
		isGenerator: kind === 1 || kind === 3,
		isAsync: kind === 2 || kind === 3,
		parameterCount,
		mappedArguments,
		length,
		registerCount,
		...(gcSafepoints.length === 0 ? {} : { gcSafepoints }),
		capturedCount,
		strict,
		needsArguments,
		argumentSnapshotCount,
		argumentSnapshotPlan,
		mappedArgumentSlots,
		isDerivedConstructor,
		isClassConstructor,
		constructorSlotReserve,
		hasPrototype,
		propertyIcCount,
		literalShapeCount,
		instructions,
		handlers,
		fileIndex,
		positions,
	};
	validateArgumentSnapshotPrefix(fn);
	validateMappedArguments(fn);
	validatePropertyIcIndices(fn);
	return fn;
}

/** Inverse of compressPositions: fill each instruction's position forward. */
function expandPositions(
	runs: Array<{ startIp: number; posId: number }>,
	instructionCount: number,
): Array<number> {
	if (runs.length === 0) {
		return [];
	}
	const positions = new Array<number>(instructionCount);
	let runIndex = 0;
	for (let ip = 0; ip < instructionCount; ++ip) {
		while (runIndex + 1 < runs.length && runs[runIndex + 1]!.startIp <= ip) {
			runIndex++;
		}
		positions[ip] = runs[runIndex]!.posId;
	}
	return positions;
}

function readInstruction(r: Reader): BytecodeInstruction {
	const instruction = readInstructionOperands(r);
	if (vmInstructionUsesPropertyCache(instruction)) instruction.icIndex = r.i32();
	return instruction;
}

function readInstructionOperands(r: Reader): BytecodeInstruction {
	const opcode = WIRE_OPCODES[r.u8()];
	switch (opcode) {
		case "UNREACHABLE_METHOD":
			return { opcode };
		case "MOVE":
			return { opcode, dst: r.i32(), src: r.i32() };
		case "BASE_CONSTRUCT_RESULT":
			return { opcode, dst: r.i32(), receiver: r.i32(), value: r.i32() };
		case "RETURN":
			return { opcode, value: r.i32() };
		case "THROW":
			return { opcode, value: r.i32() };
		case "JUMP_IF":
			return { opcode, cond: r.i32(), targetIp: r.i32() };
		case "JUMP":
			return { opcode, targetIp: r.i32() };
		case "CREATE_NUMBER":
			return { opcode, dst: r.i32(), value: r.i32() };
		case "CREATE_F64":
			return { opcode, dst: r.i32(), value: r.f64() };
		case "CREATE_BOOLEAN":
			return { opcode, dst: r.i32(), value: r.u8() !== 0 };
		case "CREATE_STRING":
			return { opcode, dst: r.i32(), stringIndex: r.i32() };
		case "CREATE_BIGINT":
			return { opcode, dst: r.i32(), bigintIndex: r.i32() };
		case "CREATE_OBJECT": {
			const instruction = {
				opcode,
				dst: r.i32(),
				reserveSource: r.i32(),
				slotReserve: r.i32(),
			} as const;
			if (
				instruction.reserveSource < -1 ||
				instruction.slotReserve < 0 ||
				instruction.slotReserve > CORE_MAX_SHAPED_OBJECT_SLOTS
			)
				throw new RangeError("program-image-codec: invalid object slot reserve");
			return instruction;
		}
		case "CREATE_BASE_CONSTRUCT_RECEIVER": {
			const instruction = {
				opcode,
				dst: r.i32(),
				newTarget: r.i32(),
				constructorSlotReserve: r.i32(),
			} as const;
			if (
				instruction.constructorSlotReserve < 0 ||
				instruction.constructorSlotReserve > CORE_MAX_SHAPED_OBJECT_SLOTS
			) {
				throw new RangeError("program-image-codec: invalid constructor slot reserve");
			}
			return instruction;
		}
		case "CREATE_UNDEFINED":
			return { opcode, dst: r.i32() };
		case "CREATE_EMPTY":
			return { opcode, dst: r.i32() };
		case "CREATE_NULL":
			return { opcode, dst: r.i32() };
		case "CREATE_ARGUMENTS_OBJECT":
			return { opcode, dst: r.i32() };
		case "LOAD_ARGUMENT_COUNT":
			return { opcode, dst: r.i32() };
		case "LOAD_DYNAMIC_ARGUMENT":
			return { opcode, dst: r.i32(), key: r.i32() };
		case "LOAD_ARGUMENT": {
			const dst = r.i32();
			const index = r.i32();
			if (index < 0) throw new RangeError("program-image-codec: negative argument index");
			return { opcode, dst, index };
		}
		case "LOAD_STATIC_ARGUMENT": {
			const dst = r.i32();
			const direct = r.i32();
			const fallback = r.i32();
			const index = r.i32();
			if (index < 0) throw new RangeError("program-image-codec: negative argument index");
			return { opcode, dst, direct, fallback, index };
		}
		case "LOAD_THIS":
			return { opcode, dst: r.i32() };
		case "LOAD_NEW_TARGET":
			return { opcode, dst: r.i32() };
		case "LOAD_CALLEE":
			return { opcode, dst: r.i32() };
		case "CATCH":
			return { opcode, dst: r.i32() };
		case "ENV_SAVE":
			return { opcode, dst: r.i32() };
		case "ENV_RESTORE":
			return { opcode, src: r.i32() };
		case "CREATE_PRIVATE_NAME":
			return { opcode, dst: r.i32() };
		case "CREATE_PRIVATE_NAMES": {
			const ownerFunctionIndex = r.i32();
			const count = r.i32();
			const capturedIndices = r.i32Array();
			if (count < 1 || capturedIndices.length !== count) {
				throw new RangeError("program-image-codec: invalid private-name batch");
			}
			return { opcode, ownerFunctionIndex, capturedIndices };
		}
		case "CREATE_OBJECT_SHAPED": {
			const instruction: Extract<
				BytecodeInstruction,
				{ opcode: "CREATE_OBJECT_SHAPED" }
			> = {
				opcode,
				dst: r.i32(),
				count: r.i32(),
				keyIndices: r.i32Array(),
				valueRegisters: r.i32Array(),
				shapeCacheIndex: r.i32(),
			};
			if (
				instruction.count < 1 ||
				instruction.count > 64 ||
				instruction.keyIndices.length !== instruction.count ||
				instruction.valueRegisters.length !== instruction.count
			) {
				throw new RangeError("program-image-codec: invalid shaped object operands");
			}
			return instruction;
		}
		case "CREATE_ARRAY":
			return { opcode, dst: r.i32(), length: r.i32() };
		case "CREATE_ARRAY_FROM_ITERABLE":
			return {
				opcode,
				dst: r.i32(),
				src: r.i32(),
				reserve: r.i32(),
				prefixElements: r.i32Array(),
			};
		case "INSTANTIATE_LITERAL_TEMPLATE": {
			const dst = r.i32(),
				templateOffset = r.i32(),
				cacheSlot = r.i32();
			if (cacheSlot < -1)
				throw new RangeError("program-image-codec: invalid literal constant slot");
			return { opcode, dst, templateOffset, ...(cacheSlot < 0 ? {} : { cacheSlot }) };
		}
		case "GET_OWN_DESCRIPTOR_VALUE":
			return {
				opcode,
				dst: r.i32(),
				object: r.i32(),
				key: r.i32(),
				optional: r.u8() !== 0,
			};
		case "QUERY_STATIC_DATA": {
			const dst = r.i32(),
				needle = r.i32(),
				fromIndex = r.i32(),
				templateOffset = r.i32(),
				kind = r.i32();
			const queryKind = staticDataQueryKinds[kind];
			if (queryKind === undefined)
				throw new RangeError("program-image-codec: invalid static query kind");
			return {
				opcode,
				dst,
				needle,
				fromIndex,
				templateOffset,
				queryKind,
			};
		}
		case "CREATE_MODULE_NAMESPACE":
			return {
				opcode,
				dst: r.i32(),
				cacheSlot: r.i32(),
				nameIndices: r.i32Array(),
				slots: r.i32Array(),
			};
		case "CREATE_TEMPLATE_OBJECT":
			return {
				opcode,
				dst: r.i32(),
				cacheSlot: r.i32(),
				cookedIndices: r.i32Array(),
				rawIndices: r.i32Array(),
			};
		case "CREATE_FUNCTION":
			return { opcode, dst: r.i32(), functionIndex: r.i32() };
		case "CALL": {
			const dst = r.i32();
			const callee = r.i32();
			const thisValue = r.i32();
			const exactFunctionIndex = r.i32();
			const guardedFunctionIndices = r.i32Array();
			const argumentCount = r.i32();
			const arguments_ = r.i32Array();
			const guardedCall = guardedCallFromTag(r.u8());
			if (exactFunctionIndex < -1) {
				throw new RangeError("program-image-codec: invalid exact CALL target");
			}
			return {
				opcode,
				dst,
				callee,
				thisValue,
				...(exactFunctionIndex < 0 ? {} : { exactFunctionIndex }),
				...(guardedFunctionIndices.length === 0 ? {} : { guardedFunctionIndices }),
				...guardedCall,
				argumentCount,
				arguments: arguments_,
			};
		}
		case "MATH_UNARY_NUMBER": {
			const dst = r.i32();
			const src = r.i32();
			const operation = VM_MATH_UNARY_NUMBER_OPERATIONS[r.u8()];
			if (operation === undefined) {
				throw new RangeError("program-image-codec: invalid unary numeric Math operation");
			}
			return { opcode, dst, src, operation };
		}
		case "MATH_BINARY_NUMBER": {
			const dst = r.i32();
			const left = r.i32();
			const right = r.i32();
			const operation = VM_MATH_BINARY_NUMBER_OPERATIONS[r.u8()];
			if (operation === undefined) {
				throw new RangeError(
					"program-image-codec: invalid binary numeric Math operation",
				);
			}
			return {
				opcode,
				dst,
				left,
				right,
				operation,
			};
		}
		case "PRECISE_NUMBER_SUM":
		case "CONCAT_STRINGS": {
			const dst = r.i32(),
				count = r.i32(),
				arguments_ = r.i32Array();
			const concat = opcode === "CONCAT_STRINGS";
			if (
				count !== arguments_.length ||
				count < (concat ? 2 : 0) ||
				count > (concat ? MAX_STRING_CONCAT_INPUTS : MAX_PRECISE_NUMBER_SUM_INPUTS)
			)
				throw new RangeError(
					concat ? "invalid string concat operands" : "invalid precise sum operands",
				);
			return { opcode, dst, arguments: arguments_ };
		}
		case "STRING_CONCAT_LENGTH": {
			const dst = r.i32(),
				prefixLength = r.i32(),
				part = r.i32(),
				followingQuasiLength = r.u32();
			if (followingQuasiLength > MAX_STRING_CODE_UNITS)
				throw new RangeError("invalid string concat length operands");
			return { opcode, dst, prefixLength, part, followingQuasiLength };
		}
		case "CALL_KNOWN": {
			const dst = r.i32(),
				thisValue = r.i32(),
				argumentCount = r.i32(),
				arguments_ = r.i32Array();
			const operation = knownOperations()[r.u32()]?.id,
				flags = r.u8(),
				specialization = r.u8();
			const construct = (flags & 1) !== 0,
				argumentMode = knownArgumentModes[(flags >> 1) - 1];
			const specialized = VM_DIRECT_BUILTIN_OPERATIONS[specialization - 1];
			if (
				operation === undefined ||
				argumentCount !== arguments_.length ||
				flags > 9 ||
				(argumentMode !== undefined && argumentCount === 0) ||
				(specialization !== 0 &&
					(specialized !== operation || construct || argumentMode !== undefined))
			)
				throw new RangeError("Invalid known operation");
			return {
				opcode,
				dst,
				thisValue,
				argumentCount,
				arguments: arguments_,
				operation,
				...(construct ? { construct: true } : {}),
				...(argumentMode === undefined ? {} : { argumentMode }),
				...(specialized === undefined ? {} : { specialized }),
			};
		}
		case "CONSTRUCT": {
			const dst = r.i32();
			const callee = r.i32();
			const exactFunctionIndex = r.i32();
			const guardedFunctionIndices = r.i32Array();
			const argumentCount = r.i32();
			const arguments_ = r.i32Array();
			if (exactFunctionIndex < -1 || guardedFunctionIndices.length !== 0) {
				throw new RangeError("program-image-codec: invalid exact CONSTRUCT target");
			}
			return {
				opcode,
				dst,
				callee,
				...(exactFunctionIndex < 0 ? {} : { exactFunctionIndex }),
				argumentCount,
				arguments: arguments_,
			};
		}
		case "TRY_BEGIN":
			return { opcode, handlerIp: 0 };
		case "TRY_END":
			return { opcode };
		case "GENERATOR_START":
			return { opcode };
		case "ASYNC_START":
			return { opcode };
		case "WITH_EXIT":
			return { opcode };
		case "ENV_POP":
			return { opcode };
		case "YIELD": {
			const yieldedSrc = r.i32();
			const valueDst = r.i32();
			const modeDst = r.i32();
			const flags = r.u8();
			return {
				opcode,
				yieldedSrc,
				valueDst,
				modeDst,
				delegatedResult: (flags & 1) !== 0,
				awaitOperand: (flags & 2) !== 0,
			};
		}
		case "TERMINAL_YIELD":
			return { opcode, yieldedSrc: r.i32() };
		case "AWAIT":
			return { opcode, awaitedSrc: r.i32(), valueDst: r.i32(), modeDst: r.i32() };
		case "LOAD_PRIMORDIAL": {
			const dst = r.i32(),
				nodeIndex = r.u32();
			if (primordialNodeAt(nodeIndex) === undefined)
				throw new RangeError("Invalid primordial identity");
			return { opcode, dst, nodeIndex };
		}
		case "LOAD_INTRINSIC": {
			const dst = r.i32();
			const intrinsic = WIRE_INTRINSICS[r.u16()];
			return { opcode, dst, intrinsic } as Extract<
				BytecodeInstruction,
				{ opcode: "LOAD_INTRINSIC" }
			>;
		}
		case "LOAD_CAPTURED":
			return { opcode, dst: r.i32(), ownerFunctionIndex: r.i32(), index: r.i32() };
		case "GUARD_FUNCTION_INDEX":
			return { opcode, dst: r.i32(), callee: r.i32(), functionIndex: r.i32() };
		case "GUARD_CLOSURE_ENVIRONMENT":
			return {
				opcode,
				dst: r.i32(),
				callee: r.i32(),
				functionIndex: r.i32(),
				ownerFunctionIndex: r.i32(),
			};
		case "GUARD_BOUND_FUNCTION": {
			const instruction = {
				opcode,
				dst: r.i32(),
				callee: r.i32(),
				boundArgumentCount: r.i32(),
			};
			if (instruction.boundArgumentCount < 0)
				throw new RangeError("program-image-codec: invalid bound argument count");
			return instruction;
		}
		case "LOAD_BOUND_FUNCTION_SLOT": {
			const instruction = { opcode, dst: r.i32(), callee: r.i32(), slot: r.i32() };
			if (instruction.slot < 0)
				throw new RangeError("program-image-codec: invalid bound function slot");
			return instruction;
		}
		case "GUARD_BASE_CONSTRUCTOR_LAYOUT": {
			const instruction = {
				opcode,
				dst: r.i32(),
				callee: r.i32(),
				functionIndex: r.i32(),
				methodStringIndex: r.i32(),
				methodFunctionIndex: r.i32(),
				keyStringIndices: r.i32Array(),
				icIndex: -1,
			} as const;
			if (
				instruction.keyStringIndices.length < 1 ||
				instruction.keyStringIndices.length > 64 ||
				instruction.methodStringIndex < 0 !== instruction.methodFunctionIndex < 0
			) {
				throw new RangeError("program-image-codec: invalid constructor layout guard");
			}
			return { ...instruction, keyStringIndices: [...instruction.keyStringIndices] };
		}
		case "SELECT_SHAPE_CASE": {
			const dst = r.i32();
			const object = r.i32();
			const candidateCount = r.count(2);
			const candidates = Array.from({ length: candidateCount }, () => ({
				shapeFunctionIndex: r.i32(),
				shapeCacheIndex: r.i32(),
			}));
			return { opcode, dst, object, candidates };
		}
		case "STORE_CAPTURED":
			return { opcode, src: r.i32(), ownerFunctionIndex: r.i32(), index: r.i32() };
		case "ENV_PUSH":
			return { opcode, scopeId: r.i32(), slotCount: r.i32() };
		case "ENV_COPY":
			return { opcode, scopeId: r.i32(), slotCount: r.i32() };
		case "LOAD_GLOBAL_INDEX":
		case "LOAD_GLOBAL":
			return { opcode, dst: r.i32(), index: r.i32() };
		case "STORE_GLOBAL":
			return { opcode, src: r.i32(), index: r.i32() };
		case "LOAD_PROPERTY":
			return { opcode, dst: r.i32(), object: r.i32(), key: r.i32(), icIndex: -1 };
		case "LOAD_PROPERTY_STATIC":
		case "LOAD_PROPERTY_STATIC_ARRAY_LENGTH":
			return {
				opcode,
				dst: r.i32(),
				object: r.i32(),
				stringIndex: r.i32(),
				icIndex: -1,
			};
		case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT": {
			const dst = r.i32();
			const object = r.i32();
			const stringIndex = r.i32();
			const candidateCount = r.count(3);
			const candidates = Array.from({ length: candidateCount }, () => ({
				shapeFunctionIndex: r.i32(),
				shapeCacheIndex: r.i32(),
				slot: r.i32(),
			}));
			return {
				opcode,
				dst,
				object,
				stringIndex,
				candidates,
				icIndex: -1,
			};
		}
		case "LOAD_PROPERTY_STATIC_SHAPE_CASE": {
			const dst = r.i32();
			const object = r.i32();
			const shapeCase = r.i32();
			const stringIndex = r.i32();
			const slotCount = r.count(1);
			const slots = Array.from({ length: slotCount }, () => r.i32());
			return {
				opcode,
				dst,
				object,
				shapeCase,
				stringIndex,
				slots,
				icIndex: -1,
			};
		}
		case "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT": {
			const object = r.i32();
			const value = r.i32();
			const stringIndex = r.i32();
			const candidateCount = r.count(3);
			const candidates = Array.from({ length: candidateCount }, () => ({
				shapeFunctionIndex: r.i32(),
				shapeCacheIndex: r.i32(),
				slot: r.i32(),
			}));
			return {
				opcode,
				object,
				value,
				stringIndex,
				candidates,
				icIndex: -1,
			};
		}
		case "DELETE_PROPERTY":
			return { opcode, dst: r.i32(), object: r.i32(), key: r.i32() };
		case "TO_PROPERTY_KEY":
			return { opcode, dst: r.i32(), object: r.i32(), key: r.i32() };
		case "LOAD_PRIVATE": {
			const dst = r.i32(),
				object = r.i32(),
				key = r.i32(),
				cached = r.i32();
			return cached < 0
				? { opcode, dst, object, key }
				: { opcode, dst, object, key, cached };
		}
		case "GUARD_SERVICE_EPOCH":
			return { opcode, dst: r.i32(), epoch: r.i32() };
		case "READ_SERVICE_EPOCH":
			return { opcode, dst: r.i32() };
		case "GUARD_SEMANTIC_EPOCH":
			return { opcode, dst: r.i32(), family: guardedSemanticEpochFamily(r.u8()) };
		case "CHECKED_INT32_ADD":
			return { opcode, dst: r.i32(), success: r.i32(), left: r.i32(), right: r.i32() };
		case "PROBE_READ": {
			const dst = r.i32(),
				success = r.i32(),
				object = r.i32(),
				key = r.i32();
			const readKind = PROBE_READ_KINDS[r.u8()];
			if (readKind === undefined) throw new RangeError("Invalid data-read probe kind");
			const stringIndex = r.i32();
			if (!probeReadKindIsNamed(readKind) && stringIndex !== -1)
				throw new RangeError("Invalid data-read probe string index");
			return {
				opcode,
				dst,
				success,
				object,
				key,
				...(probeReadKindIsNamed(readKind)
					? { readKind, stringIndex, icIndex: -1 }
					: { readKind }),
			};
		}
		case "HAS_PRIVATE":
			return { opcode, dst: r.i32(), object: r.i32(), key: r.i32() };
		case "FOR_IN_HAS":
			return { opcode, dst: r.i32(), object: r.i32(), key: r.i32(), keys: r.i32() };
		case "STORE_PROPERTY":
			return {
				opcode,
				object: r.i32(),
				key: r.i32(),
				value: r.i32(),
				icIndex: -1,
			};
		case "STORE_PROPERTY_STATIC":
			return {
				opcode,
				object: r.i32(),
				value: r.i32(),
				stringIndex: r.i32(),
				icIndex: -1,
			};
		case "DEFINE_PRIVATE":
			return { opcode, object: r.i32(), key: r.i32(), value: r.i32() };
		case "STORE_PRIVATE":
			return { opcode, object: r.i32(), key: r.i32(), value: r.i32() };
		case "INIT_PRIVATE_FIELDS": {
			const object = r.i32();
			const count = r.i32();
			const keyRegisters = r.i32Array();
			if (count < 1 || keyRegisters.length !== count) {
				throw new RangeError("program-image-codec: invalid private-field batch");
			}
			return { opcode, object, keyRegisters };
		}
		case "STORE_SUPER_PROPERTY":
			return { opcode, object: r.i32(), key: r.i32(), value: r.i32(), receiver: r.i32() };
		case "LOAD_SUPER_PROPERTY":
			return {
				opcode,
				dst: r.i32(),
				object: r.i32(),
				key: r.i32(),
				receiver: r.i32(),
				icIndex: -1,
			};
		case "LOAD_PROTOTYPE":
			return { opcode, dst: r.i32(), object: r.i32() };
		case "GET_ITERATOR":
			return { opcode, iteratorDst: r.i32(), nextDst: r.i32(), source: r.i32() };
		case "GET_ASYNC_ITERATOR":
			return { opcode, iteratorDst: r.i32(), nextDst: r.i32(), source: r.i32() };
		case "ITERATOR_NEXT":
			return { opcode, resultDst: r.i32(), iterator: r.i32(), next: r.i32() };
		case "ITERATOR_STEP":
			return {
				opcode,
				valueDst: r.i32(),
				doneDst: r.i32(),
				iterator: r.i32(),
				next: r.i32(),
			};
		case "ITERATOR_CLOSE":
			return { opcode, iterator: r.i32(), normal: r.u8() !== 0 };
		case "FOR_IN_KEYS":
			return { opcode, dst: r.i32(), source: r.i32() };
		case "CALL_SPREAD":
			return {
				opcode,
				dst: r.i32(),
				callee: r.i32(),
				thisValue: r.i32(),
				argumentsArray: r.i32(),
			};
		case "CALL_REST_ARGUMENTS":
		case "CONSTRUCT_REST_ARGUMENTS": {
			const dst = r.i32();
			const callee = r.i32();
			const thisValue = r.i32();
			const receiver = r.i32();
			const startIndex = r.i32();
			const flags = r.u8();
			if (
				(flags & ~31) !== 0 ||
				((flags & 8) !== 0) !== (opcode === "CONSTRUCT_REST_ARGUMENTS") ||
				((flags & 8) !== 0 && (flags & 1) !== 0) ||
				((flags & 16) !== 0 && ((flags & 2) === 0 || (flags & 4) !== 0))
			)
				throw new RangeError("program-image-codec: invalid rest forwarding flags");
			const state = r.i32();
			const mappedCallee = r.i32();
			if (((flags & 16) !== 0) !== mappedCallee >= 0)
				throw new RangeError("program-image-codec: invalid mapped forwarding callee");
			const prefixArguments = r.i32Array();
			const sourceArguments = (flags & 4) === 0 ? undefined : r.i32Array();
			if (sourceArguments !== undefined && sourceArguments.length > 16)
				throw new RangeError("program-image-codec: invalid forwarded argument span");
			return {
				opcode,
				dst,
				callee,
				thisValue,
				receiver,
				startIndex,
				apply: (flags & 1) !== 0,
				argumentsObject: (flags & 2) !== 0,
				state,
				...(mappedCallee < 0 ? {} : { mappedCallee }),
				prefixArguments,
				...(sourceArguments === undefined ? {} : { sourceArguments }),
			};
		}
		case "CALL_SPREAD_ITERABLE":
			return {
				opcode,
				dst: r.i32(),
				callee: r.i32(),
				thisValue: r.i32(),
				iterable: r.i32(),
				prefixArguments: r.i32Array(),
			};
		case "CONSTRUCT_SPREAD":
			return { opcode, dst: r.i32(), callee: r.i32(), argumentsArray: r.i32() };
		case "CONSTRUCT_SPREAD_ITERABLE":
			return {
				opcode,
				dst: r.i32(),
				callee: r.i32(),
				iterable: r.i32(),
				prefixArguments: r.i32Array(),
			};
		case "CONSTRUCT_SUPER":
			return { opcode, dst: r.i32(), parent: r.i32(), arguments: r.i32Array() };
		case "CONSTRUCT_SUPER_FORWARD":
			return { opcode, dst: r.i32(), parent: r.i32() };
		case "CONSTRUCT_SUPER_SPREAD":
			return { opcode, dst: r.i32(), parent: r.i32(), argumentsArray: r.i32() };
		case "CONSTRUCT_SUPER_EXPLICIT":
			return {
				opcode,
				dst: r.i32(),
				parent: r.i32(),
				argumentsArray: r.i32(),
				newTarget: r.i32(),
				state: r.i32(),
				stateKey: r.i32(),
			};
		case "SET_THIS":
			return { opcode, value: r.i32() };
		case "MERGE_DATA_PROPERTIES":
			return { opcode, target: r.i32(), src: r.i32() };
		case "DEFINE_ACCESSOR":
			return {
				opcode,
				object: r.i32(),
				key: r.i32(),
				accessor: r.i32(),
				isSetter: r.u8() !== 0,
				enumerable: r.u8() !== 0,
			};
		case "DEFINE_PROPERTY":
			return {
				opcode,
				object: r.i32(),
				key: r.i32(),
				value: r.i32(),
				enumerable: r.u8() !== 0,
				writable: r.u8() !== 0,
				configurable: r.u8() !== 0,
			};
		case "SET_PROTOTYPE":
			return { opcode, object: r.i32(), prototype: r.i32(), literal: r.u8() !== 0 };
		case "SET_FUNCTION_NAME":
			return { opcode, func: r.i32(), key: r.i32(), prefix: r.u8() };
		case "LOAD_UNDECLARED":
			return { opcode, dst: r.i32(), nameStringIndex: r.i32() };
		case "LOAD_GLOBAL_PROPERTY":
			return { opcode, dst: r.i32(), nameStringIndex: r.i32() };
		case "WITH_GET":
			return { opcode, dst: r.i32(), nameStringIndex: r.i32(), strict: r.u8() !== 0 };
		case "WITH_RESOLVE_BASE":
			return { opcode, dst: r.i32(), kindDst: r.i32(), nameStringIndex: r.i32() };
		case "STORE_GLOBAL_PROPERTY":
			return {
				opcode,
				src: r.i32(),
				nameStringIndex: r.i32(),
				declaration: r.u8() !== 0,
				declarationConfigurable: r.u8() !== 0,
			};
		case "DECLARE_GLOBAL_LEXICAL":
			return {
				opcode,
				nameStringIndex: r.i32(),
				index: r.i32(),
				immutable: r.u8() !== 0,
				checkOnly: r.u8() !== 0,
			};
		case "GLOBAL_BINDING_QUERY": {
			const dst = r.i32();
			const nameStringIndex = r.i32();
			const query = (["typeof", "has", "delete"] as const)[r.u8()];
			if (query === undefined) throw new RangeError("Invalid global binding query");
			return { opcode, dst, nameStringIndex, query };
		}
		case "INIT_GLOBAL_VARS": {
			const count = r.i32();
			const instruction: Extract<BytecodeInstruction, { opcode: "INIT_GLOBAL_VARS" }> = {
				opcode,
				nameStringIndices: r.i32Array(),
				declarationConfigurable: r.u8() !== 0,
			};
			if (count < 1 || instruction.nameStringIndices.length !== count) {
				throw new RangeError(
					"program-image-codec: invalid global-var initialization batch",
				);
			}
			return instruction;
		}
		case "THROW_IF_TDZ":
			return { opcode, src: r.i32(), nameStringIndex: r.i32() };
		case "WITH_ENTER":
		case "WITH_CAPTURE_OBJECT": {
			const register = r.i32(),
				functionIndex = r.i32(),
				scopeIndex = r.i32(),
				recordKind = r.u8();
			if (recordKind !== 0 && recordKind !== 2)
				throw new RangeError("Invalid dynamic environment kind");
			return opcode === "WITH_ENTER"
				? { opcode, object: register, functionIndex, scopeIndex, recordKind }
				: { opcode, dst: register, functionIndex, scopeIndex, recordKind };
		}
		case "WITH_SET":
			return {
				opcode,
				found: r.i32(),
				value: r.i32(),
				nameStringIndex: r.i32(),
				strict: r.u8() !== 0,
			};
		case "IS_EMPTY":
			return { opcode, dst: r.i32(), src: r.i32() };
		case "BUILTIN_ERROR": {
			const dst = r.i32(),
				error = knownBuiltinErrorNames[r.u8()];
			if (error === undefined)
				throw new RangeError("program-image-codec: invalid builtin error");
			return { opcode, dst, error };
		}
		case "PREPARED_STRING_COMPARE":
			return {
				opcode,
				dst: r.i32(),
				left: r.i32(),
				right: r.i32(),
				stringIndex: r.u32(),
				options: r.u8(),
			};
		case "REQUIRE_COERCIBLE":
			return { opcode, src: r.i32() };
		case "CHECK_SUPER_CLASS":
			return { opcode, parent: r.i32() };
		case "CREATE_REST_ARGUMENTS":
			return { opcode, dst: r.i32(), startIndex: r.i32() };
		case "ARRAY_REST":
			return { opcode, dst: r.i32(), src: r.i32(), startIndex: r.i32() };
		case "COPY_DATA_PROPERTIES": {
			const instruction = {
				opcode,
				copyMode: r.u8(),
				slotReserve: r.u8(),
				dst: r.i32(),
				src: r.i32(),
				excludedCount: r.i32(),
				excluded: r.i32Array(),
			};
			if (
				instruction.copyMode > 2 ||
				instruction.slotReserve > CORE_MAX_SHAPED_OBJECT_SLOTS ||
				(instruction.copyMode !== 0 && instruction.excludedCount !== 0)
			)
				throw new Error("program-image-codec: invalid data-property copy mode");
			return instruction;
		}
		case "BINARY":
			return {
				opcode,
				dst: r.i32(),
				left: r.i32(),
				right: r.i32(),
				operator: WIRE_BINOPS[r.u8()] as Extract<
					BytecodeInstruction,
					{ opcode: "BINARY" }
				>["operator"],
			};
		case "UNARY":
			return {
				opcode,
				dst: r.i32(),
				src: r.i32(),
				operator: COMPILER_UNARY_OPERATORS[r.u8()] as Extract<
					BytecodeInstruction,
					{ opcode: "UNARY" }
				>["operator"],
			};
		case "TYPEOF_COMPARE": {
			const dst = r.i32();
			const src = r.i32();
			const expected = WIRE_TYPEOF_RESULTS[r.u8()];
			if (expected === undefined) {
				throw new RangeError("program-image-codec: invalid typeof result");
			}
			return { opcode, dst, src, expected, negated: r.u8() !== 0 };
		}
	}
	throw new Error(`program-image-codec: unhandled opcode tag for ${String(opcode)}`);
}
