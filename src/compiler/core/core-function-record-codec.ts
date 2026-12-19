import { EFFECT_DOMAINS } from "../shared/effect-summary.ts";
import { checkCoreFunctionRecordExtents } from "./core-function-record.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import { coreBlockId, coreFunctionId } from "./core-ir.ts";

/** Include this version in identities for stored or transferred function records. */
export const CORE_FUNCTION_RECORD_SCHEMA_VERSION = 1;

export class CoreFunctionRecordCodecError extends Error {
	override name = "CoreFunctionRecordCodecError";
}

const MAGIC = 0x5246434d; // "MCFR"
const SYMBOLIC_MAGIC = 0x5346434d; // "MCFS"
export const CORE_SYMBOLIC_FUNCTION_RECORD_SCHEMA_VERSION = 1;
const ATTEMPT_MAGIC = 0x4150434d; // "MCPA"
export const CORE_PRIMARY_ATTEMPT_SCHEMA_VERSION = 1;
const MAX_LENGTH = 0xffff_ffff;
const MAX_NESTING = 256;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const SECTION = {
	header: 1,
	numericColumns: 2,
	payloadColumns: 3,
	freeRanges: 4,
} as const;

const TAG = {
	undefined: 0,
	hole: 1,
	null: 2,
	false: 3,
	true: 4,
	int32: 5,
	float64: 6,
	string: 7,
	bigint: 8,
	array: 9,
	object: 10,
	nullObject: 11,
	map: 12,
	set: 13,
	negativeZero: 14,
	nan: 15,
} as const;

type Columns = CoreFunctionRecord["columns"];
type NumericColumn = {
	[Name in keyof Columns]: Columns[Name] extends ReadonlyArray<number> ? Name : never;
}[keyof Columns];

// Order within each section belongs to the schema. Program and generation IDs
// are included for exact reconstruction and need relocation before cache reuse.
const NUMERIC_COLUMNS = [
	"parameters",
	"blockLive",
	"blockFirstInstruction",
	"blockLastInstruction",
	"blockParameterStart",
	"blockParameterCount",
	"blockHandlerBlock",
	"blockHandlerArgumentStart",
	"blockHandlerArgumentCount",
	"handlerBlocks",
	"handlerBlockIndexes",
	"blockParameterValues",
	"blockParameterRoles",
	"handlerArguments",
	"handlerArgumentBlock",
	"handlerArgumentPreviousUse",
	"handlerArgumentNextUse",
	"instructionOpcode",
	"instructionBlock",
	"instructionPrevious",
	"instructionNext",
	"instructionOperandStart",
	"instructionOperandCount",
	"instructionResultStart",
	"instructionResultCount",
	"instructionSourcePosition",
	"instructionEffectRefinementRef",
	"instructionTerminatorEdgeStart",
	"instructionTerminatorEdgeCount",
	"instructionTerminatorFact",
	"operands",
	"operandUses",
	"results",
	"terminatorEdgeBlock",
	"terminatorEdgeArgumentStart",
	"terminatorEdgeArgumentCount",
	"valueLive",
	"valueRepresentation",
	"valueDefinitionKind",
	"valueDefinitionOwner",
	"valueDefinitionIndex",
	"valueFirstUse",
	"valueUseCount",
	"valueFirstHandlerUse",
	"valueHandlerUseCount",
	"useLive",
	"useValue",
	"useInstruction",
	"useOperand",
	"usePrevious",
	"useNext",
	"freeUses",
] as const satisfies ReadonlyArray<NumericColumn>;

const PAYLOAD_COLUMNS = [
	"instructionPayload",
	"terminatorEdgeCaseValue",
	"facts",
	"effectRefinements",
] as const satisfies ReadonlyArray<Exclude<keyof Columns, NumericColumn>>;

const FREE_RANGES = [
	"blockParameterFreeBySize",
	"handlerArgumentFreeBySize",
	"operandFreeBySize",
	"terminatorEdgeFreeBySize",
] as const satisfies ReadonlyArray<keyof CoreFunctionRecord["freeRanges"]>;

const VERSIONS = [
	"body",
	"cfg",
	"exceptionFlow",
	"calls",
	"memoryEffects",
	"facts",
	"normalResults",
	"representations",
	"specializationInputs",
] as const satisfies ReadonlyArray<keyof CoreFunctionRecord["versions"]>;

const COUNTS = [
	"blocks",
	"instructions",
	"values",
	"uses",
	"operands",
	"blockParameters",
	"terminatorEdges",
	"terminatorArguments",
	"handlerArguments",
	"facts",
	"effectRefinements",
] as const satisfies ReadonlyArray<keyof CoreFunctionRecord["counts"]>;

function requireWire(condition: unknown, detail: string): asserts condition {
	if (!condition) throw new CoreFunctionRecordCodecError(detail);
}

function lengthChecked(length: number): void {
	requireWire(
		Number.isSafeInteger(length) && length >= 0 && length <= MAX_LENGTH,
		"Invalid record length",
	);
}

function isOrdinal(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isInt32(value: number): boolean {
	return (value | 0) === value && !Object.is(value, -0);
}

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < CRC_TABLE.length; index++) {
	let word = index;
	for (let bit = 0; bit < 8; bit++)
		word = (word >>> 1) ^ ((word & 1) === 0 ? 0 : 0xedb8_8320);
	CRC_TABLE[index] = word;
}

// The checksum detects damage that leaves valid tags, lengths and extents.
function checksum(bytes: Uint8Array, end: number): number {
	let word = 0xffff_ffff;
	for (let index = 0; index < end; index++)
		word = (word >>> 8) ^ CRC_TABLE[(word ^ bytes[index]!) & 0xff]!;
	return (word ^ 0xffff_ffff) >>> 0;
}

class RecordWriter {
	bytes = new Uint8Array(1024);
	view = new DataView(this.bytes.buffer);
	offset = 0;

	reserve(length: number): number {
		const start = this.offset;
		const end = start + length;
		if (end > this.bytes.length) {
			lengthChecked(end);
			const bytes = new Uint8Array(
				Math.max(end, Math.min(this.bytes.length * 2, MAX_LENGTH)),
			);
			bytes.set(this.bytes);
			this.bytes = bytes;
			this.view = new DataView(bytes.buffer);
		}
		this.offset = end;
		return start;
	}

	u8(value: number): void {
		const start = this.reserve(1);
		this.bytes[start] = value;
	}

	u32(value: number): void {
		const start = this.reserve(4);
		this.view.setUint32(start, value, true);
	}

	number(value: number): void {
		const start = this.reserve(8);
		this.view.setFloat64(start, value, true);
	}

	ordinal(value: number): void {
		requireWire(isOrdinal(value), "Invalid record ordinal");
		this.number(value);
	}

	string(value: string): void {
		this.u32(value.length);
		const start = this.reserve(value.length * 2);
		for (let index = 0; index < value.length; index++)
			this.view.setUint16(start + index * 2, value.charCodeAt(index), true);
	}

	align(width: number): void {
		this.reserve((width - (this.offset % width)) % width);
	}

	section(tag: number, write: () => void): void {
		const start = this.reserve(8);
		this.view.setUint32(start, tag, true);
		write();
		this.view.setUint32(start + 4, this.offset - start - 8, true);
	}

	finish(): Uint8Array {
		this.u32(checksum(this.bytes, this.offset));
		return this.bytes.slice(0, this.offset);
	}
}

class RecordReader {
	readonly bytes: Uint8Array;
	readonly view: DataView;
	offset: number;
	limit: number;

	constructor(bytes: Uint8Array) {
		this.bytes = bytes;
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.offset = 0;
		this.limit = bytes.length;
	}

	take(length: number): number {
		requireWire(length <= this.limit - this.offset, "Truncated record");
		const start = this.offset;
		this.offset += length;
		return start;
	}

	u8(): number {
		return this.bytes[this.take(1)]!;
	}

	u32(): number {
		return this.view.getUint32(this.take(4), true);
	}

	int32(): number {
		return this.view.getInt32(this.take(4), true);
	}

	number(): number {
		return this.view.getFloat64(this.take(8), true);
	}

	ordinal(): number {
		const value = this.number();
		requireWire(isOrdinal(value), "Invalid record ordinal");
		return value;
	}

	count(minimumBytes: number): number {
		const count = this.u32();
		requireWire(
			count <= Math.floor((this.limit - this.offset) / minimumBytes),
			"Record count exceeds section length",
		);
		return count;
	}

	string(): string {
		const length = this.count(2);
		const start = this.take(length * 2);
		let value = "";
		const units: Array<number> = [];
		// Code units preserve lone surrogates and a leading BOM.
		for (let offset = 0; offset < length; offset += 1024) {
			const count = Math.min(1024, length - offset);
			units.length = count;
			for (let index = 0; index < count; index++)
				units[index] = this.view.getUint16(start + (offset + index) * 2, true);
			value += String.fromCharCode(...units);
		}
		return value;
	}

	align(width: number): void {
		while (this.offset % width !== 0)
			requireWire(this.u8() === 0, "Invalid column padding");
	}

	section<Result>(tag: number, read: () => Result): Result {
		requireWire(this.u32() === tag, "Unexpected record section tag");
		const length = this.u32();
		requireWire(
			length <= this.limit - this.offset,
			"Record section exceeds input length",
		);
		const end = this.offset + length;
		const enclosingLimit = this.limit;
		this.limit = end;
		const result = read();
		requireWire(this.offset === end, "Overlong record section");
		this.limit = enclosingLimit;
		return result;
	}
}

function swapByteOrder(bytes: Uint8Array, width: number): void {
	for (let start = 0; start < bytes.length; start += width) {
		for (let index = 0; index < width / 2; index++) {
			const left = start + index;
			const right = start + width - 1 - index;
			const previous = bytes[left]!;
			bytes[left] = bytes[right]!;
			bytes[right] = previous;
		}
	}
}

function numericView(
	buffer: ArrayBufferLike,
	offset: number,
	count: number,
	width: number,
): Int8Array | Int16Array | Int32Array | Float64Array {
	switch (width) {
		case 1:
			return new Int8Array(buffer, offset, count);
		case 2:
			return new Int16Array(buffer, offset, count);
		case 4:
			return new Int32Array(buffer, offset, count);
		default:
			return new Float64Array(buffer, offset, count);
	}
}

function writeNumericColumn(writer: RecordWriter, values: ReadonlyArray<number>): void {
	let minimum = 0;
	let maximum = 0;
	let floatingPoint = false;
	let sparse = false;
	for (let index = 0; index < values.length; index++) {
		const value = values[index];
		if (value === undefined && !Object.hasOwn(values, index)) {
			sparse = true;
			continue;
		}
		requireWire(typeof value === "number", "Invalid numeric column element");
		floatingPoint ||= !isInt32(value);
		if (value < minimum) minimum = value;
		if (value > maximum) maximum = value;
	}
	let widthCode = 0;
	if (floatingPoint) widthCode = 3;
	else if (minimum < -32768 || maximum > 32767) widthCode = 2;
	else if (minimum < -128 || maximum > 127) widthCode = 1;
	const width = 1 << widthCode;
	writer.u8(widthCode | (sparse ? 4 : 0));
	writer.u32(values.length);
	writer.align(width);
	const start = writer.reserve(values.length * width);
	const numbers = numericView(writer.bytes.buffer, start, values.length, width);
	numbers.set(values);
	if (!LITTLE_ENDIAN) swapByteOrder(writer.bytes.subarray(start, writer.offset), width);
	if (sparse) {
		const mask = writer.reserve(Math.ceil(values.length / 8));
		for (let index = 0; index < values.length; index++) {
			if (!Object.hasOwn(values, index)) {
				const byte = mask + (index >>> 3);
				writer.bytes[byte] = writer.bytes[byte]! | (1 << (index & 7));
			}
		}
	}
}

function readNumericColumn(reader: RecordReader): Array<number> {
	const layout = reader.u8();
	requireWire((layout & ~7) === 0, "Unknown numeric column layout");
	const width = 1 << (layout & 3);
	const sparse = (layout & 4) !== 0;
	const count = reader.count(width);
	reader.align(width);
	const start = reader.take(count * width);
	const mask = reader.take(sparse ? Math.ceil(count / 8) : 0);
	let bytes = reader.bytes.subarray(start, mask);
	if (!LITTLE_ENDIAN || bytes.byteOffset % width !== 0) bytes = bytes.slice();
	if (!LITTLE_ENDIAN) swapByteOrder(bytes, width);
	const numbers = numericView(bytes.buffer, bytes.byteOffset, count, width);
	if (!sparse) return Array.from(numbers);
	requireWire(
		count % 8 === 0 || reader.bytes[reader.offset - 1]! >>> (count % 8) === 0,
		"Invalid sparse column padding",
	);
	const values = new Array<number>(count);
	for (let index = 0; index < count; index++) {
		if ((reader.bytes[mask + (index >>> 3)]! & (1 << (index & 7))) === 0)
			values[index] = numbers[index]!;
	}
	return values;
}

function writeArray<Value>(
	writer: RecordWriter,
	values: ReadonlyArray<Value>,
	write: (value: Value) => void,
): void {
	writer.u32(values.length);
	for (let index = 0; index < values.length; index++) {
		if (Object.hasOwn(values, index)) write(values[index]!);
		else writer.u8(TAG.hole);
	}
}

function readArray<Value>(
	reader: RecordReader,
	read: (tag: number) => Value,
): Array<Value> {
	const values = new Array<Value>(reader.count(1));
	for (let index = 0; index < values.length; index++) {
		const tag = reader.u8();
		if (tag !== TAG.hole) values[index] = read(tag);
	}
	return values;
}

function writeValue(writer: RecordWriter, value: unknown, depth = 0): void {
	switch (typeof value) {
		case "undefined":
			return writer.u8(TAG.undefined);
		case "boolean":
			return writer.u8(value ? TAG.true : TAG.false);
		case "number":
			if (isInt32(value)) {
				writer.u8(TAG.int32);
				return writer.u32(value);
			}
			if (Object.is(value, -0)) return writer.u8(TAG.negativeZero);
			if (Number.isNaN(value)) return writer.u8(TAG.nan);
			writer.u8(TAG.float64);
			return writer.number(value);
		case "string":
			writer.u8(TAG.string);
			return writer.string(value);
		case "bigint":
			writer.u8(TAG.bigint);
			return writer.string(value.toString(16));
		case "object":
			if (value === null) return writer.u8(TAG.null);
			break;
		default:
			throw new CoreFunctionRecordCodecError("Unsupported record value");
	}
	requireWire(depth < MAX_NESTING, "Record value nesting limit exceeded");
	const prototype: unknown = Object.getPrototypeOf(value);
	if (Array.isArray(value) && prototype === Array.prototype) {
		writer.u8(TAG.array);
		writeArray(writer, value, (entry) => writeValue(writer, entry, depth + 1));
	} else if (value instanceof Map && prototype === Map.prototype) {
		writer.u8(TAG.map);
		lengthChecked(value.size);
		writer.u32(value.size);
		for (const [key, entry] of value) {
			writeValue(writer, key, depth + 1);
			writeValue(writer, entry, depth + 1);
		}
	} else if (value instanceof Set && prototype === Set.prototype) {
		writer.u8(TAG.set);
		lengthChecked(value.size);
		writer.u32(value.size);
		for (const entry of value) writeValue(writer, entry, depth + 1);
	} else {
		requireWire(
			prototype === Object.prototype || prototype === null,
			"Unsupported record object",
		);
		writer.u8(prototype === null ? TAG.nullObject : TAG.object);
		const keys = Reflect.ownKeys(value);
		writer.u32(keys.length);
		for (const key of keys) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			requireWire(
				typeof key === "string" && descriptor?.enumerable && "value" in descriptor,
				"Unsupported record property",
			);
			writer.string(key);
			writeValue(writer, descriptor.value, depth + 1);
		}
	}
}

function readValue(
	reader: RecordReader,
	tag: number,
	depth = 0,
	extended = true,
): unknown {
	switch (tag) {
		case TAG.undefined:
			return undefined;
		case TAG.null:
			return null;
		case TAG.false:
			return false;
		case TAG.true:
			return true;
		case TAG.int32:
			return reader.int32();
		case TAG.float64:
			return reader.number();
		case TAG.negativeZero:
			return -0;
		case TAG.nan:
			return NaN;
		case TAG.string:
			return reader.string();
		case TAG.bigint: {
			requireWire(extended, "Unexpected BigInt in record payload");
			const text = reader.string();
			const negative = text.startsWith("-");
			const digits = negative ? text.slice(1) : text;
			requireWire(
				digits === "0"
					? !negative
					: /^[1-9a-f]/.test(digits) && !/[^0-9a-f]/.test(digits),
				"Invalid record BigInt",
			);
			const magnitude = BigInt(`0x${digits}`);
			return negative ? -magnitude : magnitude;
		}
	}
	requireWire(depth < MAX_NESTING, "Record value nesting limit exceeded");
	switch (tag) {
		case TAG.array:
			return Object.freeze(
				readArray(reader, (entry) => readValue(reader, entry, depth + 1, extended)),
			);
		case TAG.object:
		case TAG.nullObject: {
			const count = reader.count(5);
			const object = (tag === TAG.object ? {} : Object.create(null)) as Record<
				string,
				unknown
			>;
			for (let index = 0; index < count; index++) {
				const key = reader.string();
				requireWire(!Object.hasOwn(object, key), "Duplicate record property");
				const value = readValue(reader, reader.u8(), depth + 1, extended);
				if (key === "__proto__")
					Object.defineProperty(object, key, { value, enumerable: true });
				else object[key] = value;
			}
			return Object.freeze(object);
		}
		case TAG.map: {
			requireWire(extended, "Unexpected Map in record payload");
			const count = reader.count(2);
			const map = new Map<unknown, unknown>();
			for (let index = 0; index < count; index++) {
				const key = readValue(reader, reader.u8(), depth + 1, extended);
				requireWire(!map.has(key), "Duplicate record Map key");
				map.set(key, readValue(reader, reader.u8(), depth + 1, extended));
			}
			return Object.freeze(map);
		}
		case TAG.set: {
			requireWire(extended, "Unexpected Set in record payload");
			const count = reader.count(1);
			const set = new Set<unknown>();
			for (let index = 0; index < count; index++) {
				const value = readValue(reader, reader.u8(), depth + 1, extended);
				requireWire(!set.has(value), "Duplicate record Set item");
				set.add(value);
			}
			return Object.freeze(set);
		}
		default:
			throw new CoreFunctionRecordCodecError(`Unknown record value tag ${tag}`);
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		(Object.getPrototypeOf(value) === Object.prototype ||
			Object.getPrototypeOf(value) === null)
	);
}

function arrayOf(value: unknown, check: (entry: unknown) => boolean): boolean {
	if (!Array.isArray(value)) return false;
	for (let index = 0; index < value.length; index++) {
		if (!Object.hasOwn(value, index) || !check(value[index])) return false;
	}
	return true;
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

function checkSourceOrigin(value: unknown): boolean {
	if (!isObject(value)) return false;
	if (value.status === "unknown") return isString(value.reason);
	return (
		value.status === "captured" &&
		isObject(value.source) &&
		isString(value.source.contents) &&
		isString(value.source.moduleKey) &&
		(value.source.portability === "portable" ||
			value.source.portability === "checkout") &&
		(value.source.goal === "script" || value.source.goal === "module") &&
		isBoolean(value.source.commonjs) &&
		(value.portability === "portable" || value.portability === "checkout") &&
		isString(value.declaration) &&
		isOrdinal(value.start) &&
		isOrdinal(value.end) &&
		isBoolean(value.strict) &&
		(value.kind === "FunctionDeclaration" ||
			value.kind === "FunctionExpression" ||
			value.kind === "ArrowFunctionExpression" ||
			value.kind === "Program") &&
		isBoolean(value.async) &&
		isBoolean(value.generator) &&
		arrayOf(value.bindings, isString) &&
		(value.classSource === undefined || isString(value.classSource))
	);
}

function checkMetadata(value: unknown): asserts value is CoreFunctionRecord["metadata"] {
	requireWire(
		isObject(value) &&
			isString(value.sourcePath) &&
			(value.sourceOrigin === undefined || checkSourceOrigin(value.sourceOrigin)) &&
			(value.toolchain === undefined || value.toolchain === true) &&
			(value.directEvalBridge === undefined || value.directEvalBridge === true) &&
			(value.canonicalPlatformSource === undefined ||
				isString(value.canonicalPlatformSource)) &&
			isBoolean(value.sourceStrict) &&
			isOrdinal(value.nameStringIndex) &&
			isOrdinal(value.length) &&
			isBoolean(value.mappedArguments) &&
			arrayOf(value.mappedArgumentSlots, (entry) => entry === -1 || isOrdinal(entry)) &&
			isOrdinal(value.capturedCount) &&
			isBoolean(value.strict) &&
			isBoolean(value.isClassConstructor) &&
			isBoolean(value.isDerivedConstructor) &&
			isBoolean(value.hasPrototype) &&
			isBoolean(value.lexicalThis),
		"Invalid function metadata",
	);
}

function isImmediate(value: unknown): boolean {
	if (!isObject(value)) return false;
	switch (value.kind) {
		case "undefined":
		case "null":
			return true;
		case "boolean":
			return isBoolean(value.value);
		case "number":
			return typeof value.value === "number";
		case "string":
			return isOrdinal(value.index);
		default:
			return false;
	}
}

function isEffectSummary(value: unknown): boolean {
	const isDomain = (entry: unknown) => EFFECT_DOMAINS.some((domain) => domain === entry);
	return (
		isObject(value) &&
		arrayOf(value.reads, isDomain) &&
		arrayOf(value.writes, isDomain) &&
		isBoolean(value.mayThrow) &&
		isBoolean(value.maySuspend) &&
		isBoolean(value.mayGc) &&
		isBoolean(value.callsUserCode)
	);
}

function isNullableNumber(value: unknown): boolean {
	return value === null || typeof value === "number";
}

function isFactClaim(value: unknown): boolean {
	if (!isObject(value)) return false;
	switch (value.kind) {
		case "identity":
			return (
				isOrdinal(value.subject) &&
				arrayOf(
					value.identities,
					(entry) => isNullableNumber(entry) || isString(entry) || isBoolean(entry),
				)
			);
		case "shape":
			return isOrdinal(value.subject) && arrayOf(value.shapes, isString);
		case "range":
			return (
				isOrdinal(value.subject) &&
				isNullableNumber(value.minimum) &&
				isNullableNumber(value.maximum) &&
				isBoolean(value.integer) &&
				isBoolean(value.mayBeNaN) &&
				isBoolean(value.mayBeNegativeZero)
			);
		case "effect":
			return isOrdinal(value.instruction) && isEffectSummary(value.effects);
		default:
			return false;
	}
}

function isFactValidity(value: unknown): boolean {
	if (!isObject(value)) return false;
	switch (value.kind) {
		case "world":
			return isString(value.fact);
		case "epoch":
			return isString(value.family);
		case "guard":
			return isOrdinal(value.instruction);
		case "summary":
			return isString(value.digest);
		case "asserted":
			return isString(value.source);
		default:
			return false;
	}
}

function isFactObligation(value: unknown): boolean {
	if (!isObject(value)) return false;
	if (value.kind === "guard") return isOrdinal(value.instruction);
	return (
		(value.kind === "fallback" || value.kind === "materialize") && isString(value.id)
	);
}

function isFact(value: unknown): boolean {
	return (
		isObject(value) &&
		isOrdinal(value.id) &&
		isString(value.kind) &&
		Object.hasOwn(value, "value") &&
		arrayOf(value.claims, isFactClaim) &&
		isFactValidity(value.validity) &&
		arrayOf(value.obligations, isFactObligation) &&
		isString(value.origin)
	);
}

function isRefinement(value: unknown): boolean {
	return isObject(value) && isEffectSummary(value.effects) && isOrdinal(value.proof);
}

const PAYLOAD_CHECKS = {
	instructionPayload: isObject,
	terminatorEdgeCaseValue: isImmediate,
	facts: isFact,
	effectRefinements: isRefinement,
} as const;

function writeHeader(writer: RecordWriter, record: CoreFunctionRecord): void {
	writer.ordinal(record.function);
	writer.ordinal(record.generation);
	writer.ordinal(record.entry);
	writer.u8(
		(record.bodyEntry === undefined ? 0 : 1) |
			(record.isGenerator ? 2 : 0) |
			(record.isAsync ? 4 : 0) |
			(record.trackUseTraversal ? 8 : 0),
	);
	if (record.bodyEntry !== undefined) writer.ordinal(record.bodyEntry);
	writer.ordinal(record.parameterCount);
	for (const domain of VERSIONS) writer.ordinal(record.versions[domain]);
	writer.ordinal(record.featureVersion);
	for (const name of COUNTS) writer.ordinal(record.counts[name]);
	writer.ordinal(record.liveUseVisits);
	writer.ordinal(record.deadUseSkips);
	writeValue(writer, record.metadata);
}

function readOrdinals<Name extends string>(
	reader: RecordReader,
	names: ReadonlyArray<Name>,
): Record<Name, number> {
	const result = {} as Record<Name, number>;
	for (const name of names) result[name] = reader.ordinal();
	return result;
}

function readHeader(
	reader: RecordReader,
): Omit<CoreFunctionRecord, "columns" | "freeRanges"> {
	const fn = coreFunctionId(reader.ordinal());
	const generation = reader.ordinal();
	const entry = coreBlockId(reader.ordinal());
	const flags = reader.u8();
	requireWire((flags & ~15) === 0, "Unknown record flags");
	const bodyEntry = (flags & 1) === 0 ? undefined : coreBlockId(reader.ordinal());
	const parameterCount = reader.ordinal();
	const versions = readOrdinals(reader, VERSIONS);
	const featureVersion = reader.ordinal();
	const counts = readOrdinals(reader, COUNTS);
	const liveUseVisits = reader.ordinal();
	const deadUseSkips = reader.ordinal();
	const metadata = readValue(reader, reader.u8(), 0, false);
	checkMetadata(metadata);
	return {
		kind: "core-function",
		function: fn,
		generation,
		entry,
		bodyEntry,
		isGenerator: (flags & 2) !== 0,
		isAsync: (flags & 4) !== 0,
		parameterCount,
		metadata,
		versions,
		featureVersion,
		counts,
		liveUseVisits,
		deadUseSkips,
		trackUseTraversal: (flags & 8) !== 0,
	};
}

function readNumericColumns(
	reader: RecordReader,
): Pick<Columns, (typeof NUMERIC_COLUMNS)[number]> {
	type Name = (typeof NUMERIC_COLUMNS)[number];
	const columns = {} as Record<Name, ReadonlyArray<number>>;
	for (const name of NUMERIC_COLUMNS) columns[name] = readNumericColumn(reader);
	return columns as Pick<Columns, Name>;
}

function readPayloadColumns(
	reader: RecordReader,
): Pick<Columns, (typeof PAYLOAD_COLUMNS)[number]> {
	type Name = (typeof PAYLOAD_COLUMNS)[number];
	const columns = {} as Record<Name, ReadonlyArray<unknown>>;
	for (const name of PAYLOAD_COLUMNS) {
		const check = PAYLOAD_CHECKS[name];
		columns[name] = readArray(reader, (tag) => {
			const value = readValue(reader, tag, 0, name === "facts");
			requireWire(value === undefined || check(value), `Invalid record column ${name}`);
			return value;
		});
	}
	return columns as Pick<Columns, Name>;
}

function readFreeRanges(reader: RecordReader): CoreFunctionRecord["freeRanges"] {
	type Name = (typeof FREE_RANGES)[number];
	const ranges = {} as Record<Name, CoreFunctionRecord["freeRanges"][Name]>;
	for (const name of FREE_RANGES) {
		ranges[name] = readArray(reader, (tag) => {
			if (tag === TAG.undefined) return undefined;
			requireWire(tag === TAG.array, "Invalid free-range entry");
			return readNumericColumn(reader);
		});
	}
	return ranges;
}

/** Take a transferable byte snapshot of the record in its program namespace. */
export function encodeCoreFunctionRecord(record: CoreFunctionRecord): Uint8Array {
	const writer = new RecordWriter();
	writer.u32(MAGIC);
	writer.u32(CORE_FUNCTION_RECORD_SCHEMA_VERSION);
	writer.section(SECTION.header, () => writeHeader(writer, record));
	writer.section(SECTION.numericColumns, () => {
		for (const name of NUMERIC_COLUMNS) writeNumericColumn(writer, record.columns[name]);
	});
	writer.section(SECTION.payloadColumns, () => {
		for (const name of PAYLOAD_COLUMNS)
			writeArray<unknown>(writer, record.columns[name], (value) =>
				writeValue(writer, value),
			);
	});
	writer.section(SECTION.freeRanges, () => {
		for (const name of FREE_RANGES) {
			writeArray(writer, record.freeRanges[name], (starts) => {
				writer.u8(starts === undefined ? TAG.undefined : TAG.array);
				if (starts !== undefined) writeNumericColumn(writer, starts);
			});
		}
	});
	return writer.finish();
}

/** Decode and check the wire shape and store extents before exposing the record. */
export function decodeCoreFunctionRecord(input: Uint8Array): CoreFunctionRecord {
	try {
		requireWire(input instanceof Uint8Array, "Expected Core function record bytes");
		const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		// A shared buffer can change between the checksum and the section reads.
		const bytes = view.buffer instanceof ArrayBuffer ? view : view.slice();
		const reader = new RecordReader(bytes);
		requireWire(reader.u32() === MAGIC, "Invalid Core function record signature");
		requireWire(
			reader.u32() === CORE_FUNCTION_RECORD_SCHEMA_VERSION,
			"Unsupported Core function record version",
		);
		reader.limit -= 4;
		requireWire(reader.offset <= reader.limit, "Missing record checksum");
		requireWire(
			reader.view.getUint32(reader.limit, true) === checksum(bytes, reader.limit),
			"Core function record checksum mismatch",
		);
		const header = reader.section(SECTION.header, () => readHeader(reader));
		const numeric = reader.section(SECTION.numericColumns, () =>
			readNumericColumns(reader),
		);
		const payload = reader.section(SECTION.payloadColumns, () =>
			readPayloadColumns(reader),
		);
		const freeRanges = reader.section(SECTION.freeRanges, () => readFreeRanges(reader));
		requireWire(reader.offset === reader.limit, "Trailing Core function record bytes");
		const record: CoreFunctionRecord = {
			...header,
			columns: { ...numeric, ...payload },
			freeRanges,
		};
		// An invalid sequence of overlapping edge spans must not make extent checks quadratic.
		let edges = numeric.terminatorEdgeBlock.length;
		for (const count of numeric.instructionTerminatorEdgeCount) {
			requireWire(
				isOrdinal(count) && count <= edges,
				"Invalid record terminator edge count",
			);
			edges -= count;
		}
		checkCoreFunctionRecordExtents(record);
		return record;
	} catch (error) {
		if (error instanceof CoreFunctionRecordCodecError) throw error;
		throw new CoreFunctionRecordCodecError("Invalid Core function record", {
			cause: error,
		});
	}
}

type RecordState = Pick<
	CoreFunctionRecord,
	"versions" | "featureVersion" | "liveUseVisits" | "deadUseSkips" | "trackUseTraversal"
>;

export interface CoreSymbolicRecordEnvelope {
	readonly symbols: string;
	readonly body: Uint8Array;
	readonly revision: string;
	readonly state: RecordState;
}

/** Frame the separately versioned symbol namespace and checked column body. */
export function encodeCoreSymbolicRecordEnvelope(
	envelope: CoreSymbolicRecordEnvelope,
): Uint8Array {
	const writer = new RecordWriter();
	writer.u32(SYMBOLIC_MAGIC);
	writer.u32(CORE_SYMBOLIC_FUNCTION_RECORD_SCHEMA_VERSION);
	writer.string(envelope.revision);
	const symbols = new TextEncoder().encode(envelope.symbols);
	writer.u32(symbols.length);
	const symbolStart = writer.reserve(symbols.length);
	writer.bytes.set(symbols, symbolStart);
	const state = envelope.state;
	for (const version of VERSIONS) writer.ordinal(state.versions[version]);
	writer.ordinal(state.featureVersion);
	writer.ordinal(state.liveUseVisits);
	writer.ordinal(state.deadUseSkips);
	writer.u8(state.trackUseTraversal ? 1 : 0);
	const start = writer.reserve(envelope.body.length);
	writer.bytes.set(envelope.body, start);
	return writer.finish();
}

/** Check the framing before decoding the dictionary or the column body. */
export function decodeCoreSymbolicRecordEnvelope(
	input: Uint8Array,
): CoreSymbolicRecordEnvelope {
	requireWire(
		input instanceof Uint8Array,
		"Expected symbolic Core function record bytes",
	);
	const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	const bytes = view.buffer instanceof ArrayBuffer ? view : view.slice();
	const reader = new RecordReader(bytes);
	requireWire(
		reader.u32() === SYMBOLIC_MAGIC,
		"Invalid symbolic Core function record signature",
	);
	requireWire(
		reader.u32() === CORE_SYMBOLIC_FUNCTION_RECORD_SCHEMA_VERSION,
		"Unsupported symbolic Core function record version",
	);
	reader.limit -= 4;
	requireWire(reader.offset <= reader.limit, "Missing symbolic record checksum");
	requireWire(
		reader.view.getUint32(reader.limit, true) === checksum(bytes, reader.limit),
		"Symbolic Core function record checksum mismatch",
	);
	const revision = reader.string();
	requireWire(/^[0-9a-f]{64}$/.test(revision), "Invalid symbolic record revision");
	const symbolLength = reader.u32();
	const symbolStart = reader.take(symbolLength);
	const symbols = new TextDecoder("utf-8", { fatal: true }).decode(
		bytes.subarray(symbolStart, symbolStart + symbolLength),
	);
	const versions = readOrdinals(reader, VERSIONS);
	const featureVersion = reader.ordinal();
	const liveUseVisits = reader.ordinal();
	const deadUseSkips = reader.ordinal();
	const traversal = reader.u8();
	requireWire(
		traversal === 0 || traversal === 1,
		"Invalid symbolic record traversal flag",
	);
	return {
		symbols,
		body: bytes.subarray(reader.offset, reader.limit),
		revision,
		state: {
			versions,
			featureVersion,
			liveUseVisits,
			deadUseSkips,
			trackUseTraversal: traversal === 1,
		},
	};
}

/** A primary attempt's data form: its plain-data journal and its encoded result record. */
export interface CorePrimaryAttemptEnvelope {
	readonly journal: unknown;
	readonly result: Uint8Array;
	/** CRC-32 of `result`, so a reader can compare outputs without decoding the record. */
	readonly digest: number;
}

/** Frame an attempt's journal after its result record and the result's digest. */
export function encodeCorePrimaryAttemptEnvelope(
	journal: unknown,
	result: Uint8Array,
): Uint8Array {
	const writer = new RecordWriter();
	writer.u32(ATTEMPT_MAGIC);
	writer.u32(CORE_PRIMARY_ATTEMPT_SCHEMA_VERSION);
	writer.u32(checksum(result, result.length));
	writer.u32(result.length);
	const start = writer.reserve(result.length);
	writer.bytes.set(result, start);
	writeValue(writer, journal);
	return writer.finish();
}

/** Check the framing and the result digest before exposing the journal. */
export function decodeCorePrimaryAttemptEnvelope(
	input: Uint8Array,
): CorePrimaryAttemptEnvelope {
	try {
		requireWire(input instanceof Uint8Array, "Expected Core primary attempt bytes");
		const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		const bytes = view.buffer instanceof ArrayBuffer ? view : view.slice();
		const reader = new RecordReader(bytes);
		requireWire(reader.u32() === ATTEMPT_MAGIC, "Invalid Core primary attempt signature");
		requireWire(
			reader.u32() === CORE_PRIMARY_ATTEMPT_SCHEMA_VERSION,
			"Unsupported Core primary attempt version",
		);
		reader.limit -= 4;
		requireWire(reader.offset <= reader.limit, "Missing attempt checksum");
		requireWire(
			reader.view.getUint32(reader.limit, true) === checksum(bytes, reader.limit),
			"Core primary attempt checksum mismatch",
		);
		const digest = reader.u32();
		const length = reader.u32();
		const start = reader.take(length);
		const result = bytes.subarray(start, start + length);
		requireWire(
			checksum(result, result.length) === digest,
			"Attempt result digest mismatch",
		);
		const journal = readValue(reader, reader.u8());
		requireWire(reader.offset === reader.limit, "Trailing Core primary attempt bytes");
		return { journal, result, digest };
	} catch (error) {
		if (error instanceof CoreFunctionRecordCodecError) throw error;
		throw new CoreFunctionRecordCodecError("Invalid Core primary attempt", {
			cause: error,
		});
	}
}
