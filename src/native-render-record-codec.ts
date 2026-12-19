import type { NativeRenderRecord } from "./compiler/target/native-render-store.ts";

/**
 * Binary form of a native render record. A record is a tree of plain objects,
 * arrays, Maps, Sets, strings, numbers and booleans; the payload holds its strings in
 * a table, each distinct short string once, each object key list once as a shape, and
 * every index, count and table reference as a varint. Rendered C is nearly all of the bytes, so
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
	#bytes = new Uint8Array(1 << 12);
	#length = 0;
	readonly #float = new DataView(new ArrayBuffer(8));

	get length(): number {
		return this.#length;
	}

	clear(): void {
		this.#length = 0;
	}

	/** The written bytes, valid until the next write. */
	view(): Uint8Array {
		return this.#bytes.subarray(0, this.#length);
	}

	#reserve(count: number): void {
		if (this.#length + count <= this.#bytes.length) return;
		let size = this.#bytes.length * 2;
		while (size < this.#length + count) size *= 2;
		const grown = new Uint8Array(size);
		grown.set(this.#bytes.subarray(0, this.#length));
		this.#bytes = grown;
	}

	byte(value: number): void {
		this.#reserve(1);
		this.#bytes[this.#length++] = value;
	}

	varint(value: number): void {
		this.#reserve(8);
		const bytes = this.#bytes;
		let length = this.#length;
		let rest = value;
		while (rest >= 0x80) {
			bytes[length++] = (rest % 0x80) | 0x80;
			rest = Math.floor(rest / 0x80);
		}
		bytes[length++] = rest;
		this.#length = length;
	}

	float(value: number): void {
		this.#reserve(8);
		this.#float.setFloat64(0, value, true);
		for (let index = 0; index < 8; index++)
			this.#bytes[this.#length++] = this.#float.getUint8(index);
	}
}

/** Strings at least this long are stored without interning: rendered C, once per record. */
const INTERNED_STRING_LIMIT = 256;

interface ShapeNode {
	readonly next: Map<string, ShapeNode>;
	/** The record that last numbered this shape, and its number there. */
	record: number;
	shape: number;
}

/**
 * Encodes one record at a time into writers and tables it reuses. A segment encodes
 * thousands of records back to back, and fresh per-record state was most of what
 * encoding allocated; natively, the writers' buffers alone paced collections of the
 * whole compiler heap.
 */
class RecordEncoder {
	readonly values = new ByteWriter();
	readonly header = new ByteWriter();
	readonly #ids = new Map<string, number>();
	readonly #strings: Array<string> = [];
	/** Object shapes by key sequence, kept across records and numbered per record. */
	readonly #shapeRoot: ShapeNode = { next: new Map(), record: 0, shape: 0 };
	/** Each shape's key string ids, by shape number. */
	readonly #shapeKeys: Array<ReadonlyArray<number>> = [];
	#record = 0;

	/** Encodes `record` into `values` and its tables into `header`. */
	encode(record: NativeRenderRecord): void {
		this.#record++;
		this.values.clear();
		this.header.clear();
		this.release();
		this.#value(record);
		const header = this.header;
		header.varint(FORMAT);
		header.varint(this.#shapeKeys.length);
		for (const keys of this.#shapeKeys) {
			header.varint(keys.length);
			for (const key of keys) header.varint(key);
		}
		header.varint(this.#strings.length);
	}

	/** The record's strings by id, until the next `encode`. */
	get strings(): ReadonlyArray<string> {
		return this.#strings;
	}

	/** Drops the last record's tables, whose strings can be large. */
	release(): void {
		this.#strings.length = 0;
		this.#ids.clear();
		this.#shapeKeys.length = 0;
	}

	#intern(value: string): number {
		let id = this.#ids.get(value);
		if (id === undefined) {
			id = this.#strings.push(value) - 1;
			this.#ids.set(value, id);
		}
		return id;
	}

	#string(value: string): number {
		// Interning hashes the whole string, and a long one is a function's rendered C,
		// which a record holds once.
		return value.length >= INTERNED_STRING_LIMIT
			? this.#strings.push(value) - 1
			: this.#intern(value);
	}

	#shape(keys: ReadonlyArray<string>): number {
		let node = this.#shapeRoot;
		for (const key of keys) {
			let next = node.next.get(key);
			if (next === undefined) {
				next = { next: new Map(), record: 0, shape: 0 };
				node.next.set(key, next);
			}
			node = next;
		}
		if (node.record !== this.#record) {
			node.record = this.#record;
			node.shape = this.#shapeKeys.push(keys.map((key) => this.#intern(key))) - 1;
		}
		return node.shape;
	}

	#value(value: unknown): void {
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
				out.varint(this.#string(value));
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
			for (const item of value as ReadonlyArray<unknown>) this.#value(item);
			return;
		}
		if (value instanceof Map) {
			out.byte(MAP);
			out.varint(value.size);
			for (const [key, item] of value as Map<unknown, unknown>) {
				this.#value(key);
				this.#value(item);
			}
			return;
		}
		if (value instanceof Set) {
			out.byte(SET);
			out.varint(value.size);
			for (const item of value as Set<unknown>) this.#value(item);
			return;
		}
		const prototype = Object.getPrototypeOf(value) as unknown;
		if (prototype !== Object.prototype && prototype !== null)
			throw new NativeRenderRecordFormatError("cannot store a class instance");
		const keys = Object.keys(value);
		out.byte(OBJECT);
		out.varint(this.#shape(keys));
		for (const key of keys) this.#value((value as Record<string, unknown>)[key]);
	}
}

const encoder = new RecordEncoder();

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
	try {
		encoder.encode(record);
		out.append(encoder.header.view());
		// Each string behind a 32-bit length in bytes shifted left once, the low bit
		// set for UTF-16. A string is written as UTF-8 first: when that takes one byte
		// per code unit it is ASCII, the common case, and costs one copy.
		for (const text of encoder.strings) {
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
		out.append(encoder.values.view());
	} finally {
		encoder.release();
	}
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
