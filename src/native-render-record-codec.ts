import type { NativeRenderRecord } from "./compiler/target/native-render-store.ts";

/**
 * Binary form of a native render record. A record is a tree of plain objects,
 * arrays, Maps, Sets, strings, numbers and booleans; the payload holds each distinct
 * string once in a table, each object key list once as a shape, and every index,
 * count and table reference as a varint. Rendered C is nearly all of the bytes, so
 * the format's cost is one copy of each string in and one out. Strings stay exact:
 * ASCII is stored as bytes and anything else as UTF-16 code units, so a lone
 * surrogate in a string constant's identity survives.
 *
 * Decoding validates every length and reference against the payload and throws on
 * malformed input; the caller also checks a digest of the bytes, so a damaged
 * record is a miss rather than a different record.
 */

const FORMAT = 1;

const UNDEFINED = 0;
const NULL = 1;
const FALSE = 2;
const TRUE = 3;
const UINT = 4;
const NEGATIVE = 5;
const FLOAT = 6;
const STRING = 7;
const ARRAY = 8;
const OBJECT = 9;
const MAP = 10;
const SET = 11;

class NativeRenderRecordFormatError extends Error {}

class ByteWriter {
	bytes = new Uint8Array(1 << 12);
	length = 0;
	readonly #float = new DataView(new ArrayBuffer(8));

	#reserve(count: number): void {
		if (this.length + count <= this.bytes.length) return;
		let size = this.bytes.length * 2;
		while (size < this.length + count) size *= 2;
		const grown = new Uint8Array(size);
		grown.set(this.bytes.subarray(0, this.length));
		this.bytes = grown;
	}

	byte(value: number): void {
		this.#reserve(1);
		this.bytes[this.length++] = value;
	}

	varint(value: number): void {
		this.#reserve(8);
		const bytes = this.bytes;
		let rest = value;
		while (rest >= 0x80) {
			bytes[this.length++] = (rest % 0x80) | 0x80;
			rest = Math.floor(rest / 0x80);
		}
		bytes[this.length++] = rest;
	}

	float(value: number): void {
		this.#reserve(8);
		this.#float.setFloat64(0, value, true);
		for (let index = 0; index < 8; index++)
			this.bytes[this.length++] = this.#float.getUint8(index);
	}
}

class RecordEncoder {
	readonly values = new ByteWriter();
	readonly strings = new Map<string, number>();
	readonly shapes = new Map<string, number>();
	readonly shapeKeys: Array<ReadonlyArray<string>> = [];

	string(value: string): number {
		let id = this.strings.get(value);
		if (id === undefined) {
			id = this.strings.size;
			this.strings.set(value, id);
		}
		return id;
	}

	value(value: unknown): void {
		const out = this.values;
		switch (typeof value) {
			case "undefined":
				out.byte(UNDEFINED);
				return;
			case "boolean":
				out.byte(value ? TRUE : FALSE);
				return;
			case "number":
				if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
					out.byte(value >= 0 ? UINT : NEGATIVE);
					out.varint(Math.abs(value));
				} else {
					out.byte(FLOAT);
					out.float(value);
				}
				return;
			case "string":
				out.byte(STRING);
				out.varint(this.string(value));
				return;
			case "object":
				break;
			default:
				throw new NativeRenderRecordFormatError(`cannot store a ${typeof value}`);
		}
		if (value === null) {
			out.byte(NULL);
			return;
		}
		if (Array.isArray(value)) {
			out.byte(ARRAY);
			out.varint(value.length);
			for (const item of value as ReadonlyArray<unknown>) this.value(item);
			return;
		}
		if (value instanceof Map) {
			out.byte(MAP);
			out.varint(value.size);
			for (const [key, item] of value as Map<unknown, unknown>) {
				this.value(key);
				this.value(item);
			}
			return;
		}
		if (value instanceof Set) {
			out.byte(SET);
			out.varint(value.size);
			for (const item of value as Set<unknown>) this.value(item);
			return;
		}
		const prototype = Object.getPrototypeOf(value) as unknown;
		if (prototype !== Object.prototype && prototype !== null)
			throw new NativeRenderRecordFormatError("cannot store a class instance");
		const keys = Object.keys(value);
		const shapeKey = keys.join("\0");
		let shape = this.shapes.get(shapeKey);
		if (shape === undefined) {
			shape = this.shapeKeys.push(keys) - 1;
			this.shapes.set(shapeKey, shape);
			for (const key of keys) this.string(key);
		}
		out.byte(OBJECT);
		out.varint(shape);
		for (const key of keys) this.value((value as Record<string, unknown>)[key]);
	}
}

/**
 * A growable byte buffer that records are written into back to back, so a segment
 * of many records takes one allocation and each string is copied once.
 */
export class NativeRenderBytes {
	buffer: Buffer = Buffer.allocUnsafeSlow(1 << 20);
	length = 0;

	ensure(count: number): void {
		if (this.length + count <= this.buffer.length) return;
		let size = this.buffer.length * 2;
		while (size < this.length + count) size *= 2;
		const grown = Buffer.allocUnsafeSlow(size);
		this.buffer.copy(grown, 0, 0, this.length);
		this.buffer = grown;
	}

	append(bytes: Uint8Array): void {
		this.ensure(bytes.byteLength);
		this.buffer.set(bytes, this.length);
		this.length += bytes.byteLength;
	}

	get bytes(): Uint8Array {
		return this.buffer.subarray(0, this.length);
	}
}

/** Appends the record's payload to `out` and returns its length. */
export function writeNativeRenderRecord(
	record: NativeRenderRecord,
	out: NativeRenderBytes,
): number {
	const start = out.length;
	const encoder = new RecordEncoder();
	encoder.value(record);
	const header = new ByteWriter();
	header.varint(FORMAT);
	header.varint(encoder.shapeKeys.length);
	for (const keys of encoder.shapeKeys) {
		header.varint(keys.length);
		for (const key of keys) header.varint(encoder.strings.get(key)!);
	}
	header.varint(encoder.strings.size);
	out.append(header.bytes.subarray(0, header.length));
	// Each string behind a 32-bit length in bytes shifted left once, the low bit
	// set for UTF-16. A string is written as UTF-8 first: when that takes one byte
	// per code unit it is ASCII, the common case, and costs one copy.
	for (const text of encoder.strings.keys()) {
		out.ensure(4 + text.length * 3);
		const buffer = out.buffer;
		const at = out.length + 4;
		let length = buffer.write(text, at, "utf8");
		let tagged = length * 2;
		if (length !== text.length) {
			length = buffer.write(text, at, "utf16le");
			tagged = length * 2 + 1;
		}
		if (tagged > 0xffffffff) throw new NativeRenderRecordFormatError("string too long");
		buffer.writeUInt32LE(tagged, out.length);
		out.length = at + length;
	}
	out.append(encoder.values.bytes.subarray(0, encoder.values.length));
	return out.length - start;
}

class RecordDecoder {
	readonly #bytes: Buffer;
	readonly #view: DataView;
	#offset = 0;
	readonly strings: Array<string> = [];
	readonly shapes: Array<ReadonlyArray<string>> = [];

	constructor(bytes: Uint8Array) {
		this.#bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	get done(): boolean {
		return this.#offset === this.#bytes.length;
	}

	byte(): number {
		if (this.#offset >= this.#bytes.length)
			throw new NativeRenderRecordFormatError("truncated record");
		return this.#bytes[this.#offset++]!;
	}

	varint(): number {
		let value = 0;
		let scale = 1;
		for (;;) {
			const byte = this.byte();
			value += (byte & 0x7f) * scale;
			if (byte < 0x80) break;
			scale *= 0x80;
			if (scale > 2 ** 49) throw new NativeRenderRecordFormatError("varint overflow");
		}
		return value;
	}

	count(): number {
		const count = this.varint();
		// Every element takes at least one byte, which bounds hostile counts.
		if (count > this.#bytes.length - this.#offset)
			throw new NativeRenderRecordFormatError("count past the record end");
		return count;
	}

	header(): void {
		if (this.varint() !== FORMAT)
			throw new NativeRenderRecordFormatError("unknown record format");
		const shapeKeys: Array<Array<number>> = [];
		for (let shapes = this.count(); shapes > 0; shapes--) {
			const keys: Array<number> = [];
			for (let length = this.count(); length > 0; length--) keys.push(this.varint());
			shapeKeys.push(keys);
		}
		for (let strings = this.count(); strings > 0; strings--) {
			if (this.#offset + 4 > this.#bytes.length)
				throw new NativeRenderRecordFormatError("truncated string");
			const tagged = this.#bytes.readUInt32LE(this.#offset);
			this.#offset += 4;
			const length = Math.floor(tagged / 2);
			const end = this.#offset + length;
			if (end > this.#bytes.length)
				throw new NativeRenderRecordFormatError("string past the record end");
			const utf16 = tagged % 2 === 1;
			if (utf16 && length % 2 !== 0)
				throw new NativeRenderRecordFormatError("odd UTF-16 string");
			this.strings.push(
				this.#bytes.toString(utf16 ? "utf16le" : "latin1", this.#offset, end),
			);
			this.#offset = end;
		}
		for (const keys of shapeKeys) {
			const names = keys.map((id) => this.#string(id));
			// Assigning `__proto__` would replace the decoded object's prototype.
			if (names.includes("__proto__"))
				throw new NativeRenderRecordFormatError("__proto__ key");
			this.shapes.push(names);
		}
	}

	#string(id: number): string {
		const text = this.strings[id];
		if (text === undefined) throw new NativeRenderRecordFormatError("unknown string");
		return text;
	}

	value(): unknown {
		const tag = this.byte();
		switch (tag) {
			case UNDEFINED:
				return undefined;
			case NULL:
				return null;
			case FALSE:
				return false;
			case TRUE:
				return true;
			case UINT:
				return this.varint();
			case NEGATIVE: {
				const value = this.varint();
				if (value === 0) throw new NativeRenderRecordFormatError("negative zero varint");
				return -value;
			}
			case FLOAT: {
				if (this.#offset + 8 > this.#bytes.length)
					throw new NativeRenderRecordFormatError("truncated number");
				const value = this.#view.getFloat64(this.#offset, true);
				this.#offset += 8;
				return value;
			}
			case STRING:
				return this.#string(this.varint());
			case ARRAY: {
				const items: Array<unknown> = [];
				for (let length = this.count(); length > 0; length--) items.push(this.value());
				return items;
			}
			case OBJECT: {
				const keys = this.shapes[this.varint()];
				if (keys === undefined) throw new NativeRenderRecordFormatError("unknown shape");
				const object: Record<string, unknown> = {};
				for (const key of keys) object[key] = this.value();
				return object;
			}
			case MAP: {
				const map = new Map<unknown, unknown>();
				for (let size = this.count(); size > 0; size--) {
					const key = this.value();
					map.set(key, this.value());
				}
				return map;
			}
			case SET: {
				const set = new Set<unknown>();
				for (let size = this.count(); size > 0; size--) set.add(this.value());
				return set;
			}
			default:
				throw new NativeRenderRecordFormatError(`unknown tag ${tag}`);
		}
	}
}

/**
 * The record a payload holds. Checks the format, not the meaning: the store's
 * admission verifies every field against the current build before use.
 */
export function decodeNativeRenderRecord(bytes: Uint8Array): NativeRenderRecord {
	const decoder = new RecordDecoder(bytes);
	decoder.header();
	const record = decoder.value();
	if (!decoder.done) throw new NativeRenderRecordFormatError("bytes after the record");
	if (
		typeof record !== "object" ||
		record === null ||
		typeof (record as Partial<NativeRenderRecord>).context !== "string" ||
		typeof (record as Partial<NativeRenderRecord>).shape !== "string" ||
		!Array.isArray((record as Partial<NativeRenderRecord>).functions)
	)
		throw new NativeRenderRecordFormatError("not a render record");
	return record as NativeRenderRecord;
}
