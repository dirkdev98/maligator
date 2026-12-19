import { hash, randomUUID } from "node:crypto";
import {
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";
import {
	NATIVE_RENDER_DIRECTORY,
	pinCacheArtifacts,
	recordCacheGrowth,
	touchCacheEntry,
} from "./cache-management.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import { compilerProducerIdentity } from "./compiler-cache-identity.ts";
import type { CoreProgram } from "./compiler/core/core-store.ts";
import type { SourceRecordReferences } from "./compiler/frontend/source-function-origins.ts";
import { nativeFunctionKeyOrigins } from "./compiler/target/native-function-key-origins.ts";
import type { NativeFunctionKeyRequest } from "./compiler/target/native-function-key.ts";
import type {
	NativeRenderRecord,
	NativeRenderStore,
	NativeRenderStoreCounts,
} from "./compiler/target/native-render-store.ts";
import type { ProgramImage } from "./compiler/target/program-image.ts";
import {
	decodeNativeRenderRecord,
	NativeRenderBytes,
	writeNativeRenderRecord,
} from "./native-render-record-codec.ts";

/**
 * Rendered C kept in the Maligator cache by native function key, for builds that
 * opt in with `MAL_NATIVE_RENDER_STORE=1`.
 *
 * A store directory holds append-only segments. A segment ends with a table of
 * contents (each record's key, offset, length and digest), so a build reads every
 * table at open and then only the records emission looks up. A build writes the
 * records it rendered as one new segment; once a directory holds
 * `COMPACT_SEGMENTS` segments, the build instead writes everything it used or
 * rendered as one segment and removes the ones it read. Segments are published by
 * rename and never rewritten, so a reader sees a whole segment or none. A record
 * whose bytes fail the digest or the decoder is a miss, and a restored record is
 * verified against the current build before emission uses it.
 */

export const NATIVE_RENDER_STORE_ENVIRONMENT = "MAL_NATIVE_RENDER_STORE";

const MAGIC = 0x53524e4d; // "MNRS", little-endian
const SEGMENT_FORMAT = 1;
const TRAILER_BYTES = 16;
const ENTRY_BYTES = 24;
const CHUNK_BYTES = 8 << 20;
const COMPACT_SEGMENTS = 8;
/** Bumps with the record shape in `native-render-store.ts` or the codec. */
const STORE_PROTOCOL = 2;

/** The first 64 bits of the bytes' SHA-256, which the native runtime computes in hardware. */
export function nativeRenderDigest(bytes: Uint8Array): readonly [number, number] {
	const digest = hash("sha256", bytes, "hex");
	return [
		Number.parseInt(digest.slice(0, 8), 16),
		Number.parseInt(digest.slice(8, 16), 16),
	];
}

interface Location {
	readonly segment: number;
	readonly offset: number;
	readonly length: number;
	readonly digestA: number;
	readonly digestB: number;
}

export interface NativeRenderCacheStats {
	readonly segments: number;
	/** Records the tables of contents name. */
	readonly indexed: number;
	/** Records emission looked up, and the bytes read for this build's keys. */
	readonly read: number;
	readonly readBytes: number;
	/** Records whose bytes failed the digest or the decoder. */
	readonly damaged: number;
	readonly written: number;
	readonly writtenBytes: number;
	readonly compacted: boolean;
	readonly openMs: number;
	/** Reading, digest checks and decoding of the records emission looked up. */
	readonly readMs: number;
	readonly writeMs: number;
	/** The part of `writeMs` spent encoding and streaming the records this build rendered. */
	readonly encodeMs: number;
	readonly counts: NativeRenderStoreCounts | undefined;
}

export interface NativeRenderCache extends NativeRenderStore {
	/** Writes the records this build rendered, once emission is done. */
	flush(): void;
	stats(): NativeRenderCacheStats;
}

export interface NativeRenderCacheOptions {
	/** The store directory; the caller keys it by compiler and program. */
	readonly directory: string;
	readonly keys: ReadonlyArray<string | undefined>;
	readonly identities: ReadonlyArray<string | undefined>;
	readonly globals: ReadonlyMap<number, string>;
	/** The Maligator cache root holding `directory`, which records the growth. */
	readonly cacheRoot?: string;
}

function parseKey(key: string): readonly [number, number] | undefined {
	if (!/^[0-9a-f]{16}$/.test(key)) return undefined;
	return [Number.parseInt(key.slice(0, 8), 16), Number.parseInt(key.slice(8), 16)];
}

function formatKey(high: number, low: number): string {
	return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
}

/** Reads `length` bytes at `position` into `into` at `offset`; false when the file is short. */
function readRange(
	descriptor: number,
	into: Uint8Array,
	offset: number,
	length: number,
	position: number,
): boolean {
	let done = 0;
	while (done < length) {
		const read = readSync(
			descriptor,
			into,
			offset + done,
			length - done,
			position + done,
		);
		if (read === 0) return false;
		done += read;
	}
	return true;
}

/** Adds a segment's table of contents to `into`; false when it is not a whole segment. */
function readContents(
	descriptor: number,
	segment: number,
	into: Map<string, Location>,
): boolean {
	const size = fstatSync(descriptor).size;
	if (size < TRAILER_BYTES) return false;
	const trailer = new Uint8Array(TRAILER_BYTES);
	if (!readRange(descriptor, trailer, 0, TRAILER_BYTES, size - TRAILER_BYTES))
		return false;
	const view = new DataView(trailer.buffer);
	const count = view.getUint32(8, true);
	const tableStart = size - TRAILER_BYTES - count * ENTRY_BYTES;
	if (
		view.getUint32(0, true) !== MAGIC ||
		view.getUint32(4, true) !== SEGMENT_FORMAT ||
		tableStart < 0
	)
		return false;
	const table = new Uint8Array(count * ENTRY_BYTES);
	if (!readRange(descriptor, table, 0, table.byteLength, tableStart)) return false;
	if (nativeRenderDigest(table)[0] !== view.getUint32(12, true)) return false;
	const entries = new DataView(table.buffer);
	for (let index = 0; index < count; index++) {
		const at = index * ENTRY_BYTES;
		const offset = entries.getUint32(at + 8, true);
		const length = entries.getUint32(at + 12, true);
		if (offset + length > tableStart) return false;
		into.set(formatKey(entries.getUint32(at, true), entries.getUint32(at + 4, true)), {
			segment,
			offset,
			length,
			digestA: entries.getUint32(at + 16, true),
			digestB: entries.getUint32(at + 20, true),
		});
	}
	return true;
}

function writeAll(descriptor: number, bytes: Uint8Array): void {
	for (let done = 0; done < bytes.byteLength;)
		done += writeSync(descriptor, bytes, done, bytes.byteLength - done);
}

/**
 * Streams one segment to a temporary file, the table of contents last, and publishes
 * it by rename. Records pass through one chunk buffer, so a segment of hundreds of
 * megabytes never sits in memory at once.
 */
class SegmentWriter {
	readonly #directory: string;
	readonly #temporary: string;
	readonly #descriptor: number;
	readonly #chunk = new NativeRenderBytes();
	readonly #table = new NativeRenderBytes();
	#position = 0;
	count = 0;

	constructor(directory: string) {
		mkdirSync(directory, { recursive: true });
		this.#directory = directory;
		this.#temporary = path.join(directory, `.publish-${process.pid}-${randomUUID()}`);
		this.#descriptor = openSync(this.#temporary, "wx");
	}

	get bytes(): number {
		return this.#position + this.#chunk.length;
	}

	/** Adds one record that `write` appends to the chunk; a throw leaves no trace. */
	add(key: readonly [number, number], write: (out: NativeRenderBytes) => void): boolean {
		const chunk = this.#chunk;
		const start = chunk.length;
		try {
			write(chunk);
		} catch {
			chunk.length = start;
			return false;
		}
		const length = chunk.length - start;
		const offset = this.#position + start;
		if (offset + length > 0xffffffff)
			throw new Error("native render segment exceeds 4 GiB");
		const [digestA, digestB] = nativeRenderDigest(
			chunk.buffer.subarray(start, start + length),
		);
		this.#table.ensure(ENTRY_BYTES);
		const table = this.#table.buffer;
		const at = this.#table.length;
		table.writeUInt32LE(key[0], at);
		table.writeUInt32LE(key[1], at + 4);
		table.writeUInt32LE(offset, at + 8);
		table.writeUInt32LE(length, at + 12);
		table.writeUInt32LE(digestA, at + 16);
		table.writeUInt32LE(digestB, at + 20);
		this.#table.length += ENTRY_BYTES;
		this.count++;
		if (chunk.length >= CHUNK_BYTES) {
			writeAll(this.#descriptor, chunk.bytes);
			this.#position += chunk.length;
			chunk.length = 0;
		}
		return true;
	}

	publish(): string {
		try {
			const table = this.#table.bytes;
			const trailer = Buffer.alloc(TRAILER_BYTES);
			trailer.writeUInt32LE(MAGIC, 0);
			trailer.writeUInt32LE(SEGMENT_FORMAT, 4);
			trailer.writeUInt32LE(this.count, 8);
			trailer.writeUInt32LE(nativeRenderDigest(table)[0], 12);
			writeAll(this.#descriptor, this.#chunk.bytes);
			writeAll(this.#descriptor, table);
			writeAll(this.#descriptor, trailer);
		} finally {
			closeSync(this.#descriptor);
		}
		// Names sort by creation time, so a later segment's record wins a shared key.
		const file = path.join(
			this.#directory,
			`${Date.now().toString(36).padStart(9, "0")}-${randomUUID()}.seg`,
		);
		try {
			renameSync(this.#temporary, file);
		} finally {
			rmSync(this.#temporary, { force: true });
		}
		return file;
	}

	discard(): void {
		try {
			closeSync(this.#descriptor);
		} catch {
			// Already closed by `publish`.
		}
		rmSync(this.#temporary, { force: true });
	}
}

/** A render store over one store directory. */
export function openNativeRenderCache(
	options: NativeRenderCacheOptions,
): NativeRenderCache {
	const { directory } = options;
	const openedAt = performance.now();
	const locations = new Map<string, Location>();
	const segments: Array<{ readonly file: string; readonly descriptor: number }> = [];
	let names: Array<string> = [];
	try {
		names = readdirSync(directory)
			.filter((name) => name.endsWith(".seg"))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	for (const name of names) {
		const file = path.join(directory, name);
		let descriptor: number;
		try {
			descriptor = openSync(file, "r");
		} catch {
			// A concurrent compaction removed it; its records are misses.
			continue;
		}
		if (readContents(descriptor, segments.length, locations))
			segments.push({ file, descriptor });
		else closeSync(descriptor);
	}
	const openMs = performance.now() - openedAt;
	/**
	 * The records under this build's keys, read on the first lookup in offset order
	 * with adjacent ranges merged into one buffer: a warm build looks up nearly every
	 * record, in an order unrelated to the file's.
	 */
	let loaded: Map<string, Uint8Array | undefined> | undefined;
	const load = (): Map<string, Uint8Array | undefined> => {
		const wanted: Array<readonly [string, Location]> = [];
		for (const key of new Set(options.keys)) {
			const location = key === undefined ? undefined : locations.get(key);
			if (location !== undefined) wanted.push([key!, location]);
		}
		wanted.sort(
			([, left], [, right]) => left.segment - right.segment || left.offset - right.offset,
		);
		const total = wanted.reduce((sum, [, location]) => sum + location.length, 0);
		const buffer = new Uint8Array(new ArrayBuffer(total));
		const records = new Map<string, Uint8Array | undefined>();
		let at = 0;
		for (let index = 0; index < wanted.length;) {
			const first = wanted[index]![1];
			let end = index + 1;
			let length = first.length;
			while (
				end < wanted.length &&
				wanted[end]![1].segment === first.segment &&
				wanted[end]![1].offset === first.offset + length
			)
				length += wanted[end++]![1].length;
			const complete = readRange(
				segments[first.segment]!.descriptor,
				buffer,
				at,
				length,
				first.offset,
			);
			for (; index < end; index++) {
				const [key, location] = wanted[index]!;
				records.set(
					key,
					complete ? buffer.subarray(at, at + location.length) : undefined,
				);
				at += location.length;
			}
		}
		readBytes = total;
		return records;
	};
	/** Records this build looked up, which compaction carries over. */
	const used = new Set<string>();
	const rendered = new Map<string, NativeRenderRecord>();
	let read = 0;
	let readBytes = 0;
	let damaged = 0;
	let readMs = 0;
	let written = 0;
	let writtenBytes = 0;
	let writeMs = 0;
	let encodeMs = 0;
	let compacted = false;
	let counts: NativeRenderStoreCounts | undefined;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		for (const { descriptor } of segments) closeSync(descriptor);
	};
	return {
		keys: options.keys,
		identities: options.identities,
		globals: options.globals,
		get(key) {
			const location = locations.get(key);
			if (closed || location === undefined) return undefined;
			const startedAt = performance.now();
			try {
				loaded ??= load();
				const bytes = loaded.get(key);
				read++;
				if (bytes === undefined) {
					damaged++;
					return undefined;
				}
				const [digestA, digestB] = nativeRenderDigest(bytes);
				if (digestA !== location.digestA || digestB !== location.digestB) {
					damaged++;
					return undefined;
				}
				const record = decodeNativeRenderRecord(bytes);
				used.add(key);
				return record;
			} catch {
				damaged++;
				return undefined;
			} finally {
				readMs += performance.now() - startedAt;
			}
		},
		set(key, record) {
			rendered.set(key, record);
		},
		report(value) {
			counts = value;
		},
		flush() {
			const startedAt = performance.now();
			let segment: SegmentWriter | undefined;
			try {
				compacted = segments.length + 1 > COMPACT_SEGMENTS;
				for (const [key, record] of rendered) {
					const parsed = parseKey(key);
					if (parsed === undefined) continue;
					segment ??= new SegmentWriter(directory);
					if (segment.add(parsed, (out) => writeNativeRenderRecord(record, out)))
						written++;
				}
				encodeMs = performance.now() - startedAt;
				if (compacted)
					for (const key of used) {
						const parsed = parseKey(key);
						const bytes = rendered.has(key) ? undefined : loaded?.get(key);
						if (parsed === undefined || bytes === undefined) continue;
						segment ??= new SegmentWriter(directory);
						segment.add(parsed, (out) => out.append(bytes));
					}
				if (segment === undefined) return;
				writtenBytes = segment.bytes;
				segment.publish();
				segment = undefined;
				if (options.cacheRoot !== undefined)
					recordCacheGrowth(options.cacheRoot, writtenBytes);
				if (compacted) for (const { file } of segments) rmSync(file, { force: true });
			} finally {
				segment?.discard();
				close();
				loaded = undefined;
				writeMs = performance.now() - startedAt;
			}
		},
		stats() {
			return {
				segments: segments.length,
				indexed: locations.size,
				read,
				readBytes,
				damaged,
				written,
				writtenBytes,
				compacted,
				openMs,
				readMs,
				writeMs,
				encodeMs,
				counts,
			};
		},
	};
}

/**
 * Where `build` keeps renders for one entrypoint: under the cache root, by the
 * identity of the code that renders and stores them, then by program.
 */
export function nativeRenderStoreDirectory(
	entrypoint: string,
	cacheRoot?: string,
): string {
	const root = maligatorCacheDirectory(cacheRoot);
	const producer = compilerProducerIdentity("generated-sources", STORE_PROTOCOL);
	return path.join(
		root,
		NATIVE_RENDER_DIRECTORY,
		producer.slice(0, 32),
		hash("sha256", path.resolve(entrypoint), "hex").slice(0, 32),
	);
}

/** The keys and the function and global identities a render store needs for one image. */
export interface NativeRenderKeys {
	readonly keys: ReadonlyArray<string | undefined>;
	readonly identities: ReadonlyArray<string | undefined>;
	readonly globals: ReadonlyMap<number, string>;
}

/**
 * A key request that also keeps each function's identity and the global identities
 * of the references it records, which records name functions and globals by.
 */
export function nativeRenderKeyRequest(): {
	readonly request: NativeFunctionKeyRequest;
	readonly result: () => NativeRenderKeys | undefined;
} {
	let references: SourceRecordReferences | undefined;
	let identities: ReadonlyArray<string | undefined> = [];
	let result: NativeRenderKeys | undefined;
	return {
		request: {
			references: (recorded) => {
				references = recorded;
			},
			origins: (program: CoreProgram) =>
				references === undefined
					? undefined
					: nativeFunctionKeyOrigins(program, references),
			identities: (received) => {
				identities = received;
			},
			receive: (keys) => {
				result = { keys, identities, globals: references?.globals ?? new Map() };
				references = undefined;
			},
		},
		result: () => result,
	};
}

const imageKeys = new WeakMap<ProgramImage, NativeRenderKeys>();

/** Hands an image's keys from the frontend that compiled it to its emission. */
export function rememberNativeRenderKeys(
	image: ProgramImage,
	keys: NativeRenderKeys,
): void {
	if (keys.keys.length === image.native.functions.length) imageKeys.set(image, keys);
}

/**
 * A render store for `build` of `entrypoint`, when the experiment is on and the
 * frontend compiled `image` in this process; a restored frontend has no keys.
 */
export function openBuildNativeRenderCache(
	image: ProgramImage,
	entrypoint: string,
	environment: NodeJS.ProcessEnv = process.env,
): NativeRenderCache | undefined {
	if (environment[NATIVE_RENDER_STORE_ENVIRONMENT] !== "1") return undefined;
	const keys = imageKeys.get(image);
	if (keys === undefined) return undefined;
	const directory = nativeRenderStoreDirectory(entrypoint);
	const cacheRoot = maligatorCacheDirectory();
	pinCacheArtifacts(cacheRoot, [directory]);
	touchCacheEntry(path.dirname(directory));
	return openNativeRenderCache({ directory, cacheRoot, ...keys });
}

export function nativeRenderStoreRequested(
	environment: NodeJS.ProcessEnv = process.env,
): boolean {
	return environment[NATIVE_RENDER_STORE_ENVIRONMENT] === "1";
}
