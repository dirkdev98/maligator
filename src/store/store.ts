import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import * as path from "node:path";

/**
 * A private, single-writer content-addressed store. Immutable files are named by
 * the SHA-256 of their bytes; keyed records are small JSON documents that point at
 * them. Every read of an immutable file is verified against its name, and every
 * record against the digest it carries, so damage is a miss and never compiler or
 * linker input: a flipped digit in a record still parses, and would otherwise be
 * trusted as a fact. A write whose name already exists compares the stored bytes
 * with the new ones and replaces a damaged file, because the name alone proves
 * nothing about bytes on disk. Writes go to a private temporary file first and are
 * then renamed into place, so a reader sees either nothing or the complete bytes.
 *
 * Small payloads are packed into segments, because one file per payload costs more
 * in file-system metadata than the work that produced it: at 4,096 families, writing
 * each object as its own file took 530-780 ms against 15-21 ms for one segment.
 */

export function sha256(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

type RecordArea = "records" | "local";

/** A record key over canonical JSON of its parts. Callers order the parts deterministically. */
export function recordKey(...parts: ReadonlyArray<unknown>): string {
	return sha256(JSON.stringify(parts));
}

export interface StoreCounters {
	blobReads: number;
	blobBytesRead: number;
	blobWrites: number;
	blobBytesWritten: number;
	blobHits: number;
	segmentReads: number;
	segmentBytesRead: number;
	segmentWrites: number;
	segmentBytesWritten: number;
	segmentHits: number;
	recordReads: number;
	/** Record bytes read and hashed, damaged ones included. */
	recordBytesRead: number;
	recordMisses: number;
	recordWrites: number;
	recordBytesWritten: number;
	/** Bytes of existing immutable files compared with new bytes of the same name. */
	bytesCompared: number;
	/** Damaged immutable files found, on reads and on writes that replaced them. */
	corrupt: number;
	/** Records whose bytes did not match their digest or address; each was a miss. */
	damagedRecords: number;
}

/** Where one payload sits inside a segment. */
export interface SegmentEntry {
	readonly offset: number;
	readonly length: number;
	readonly digest: string;
}

export interface StoredSegment {
	readonly segment: string;
	readonly path: string;
	readonly entries: ReadonlyArray<SegmentEntry>;
	readonly size: number;
	readonly written: boolean;
	/** Taken right after the store wrote the file or compared its bytes. */
	readonly identity: FileIdentity;
}

/**
 * What the file system reports about a file without reading it. Recorded when the
 * file's bytes were written or verified, it lets a later build skip hashing them
 * while the file reports the same identity; see `unchangedSince`. Decimal strings,
 * since JSON has no 64-bit integers.
 */
export interface FileIdentity {
	readonly dev: string;
	readonly ino: string;
	readonly size: number;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
}

export function fileIdentity(stat: BigIntStats): FileIdentity {
	return {
		dev: String(stat.dev),
		ino: String(stat.ino),
		size: Number(stat.size),
		mtimeNs: String(stat.mtimeNs),
		ctimeNs: String(stat.ctimeNs),
	};
}

/** A file's bytes and its identity taken before they were read, so a later write changes it. */
export function readWithIdentity(file: string): {
	bytes: Buffer;
	identity: FileIdentity;
} {
	const descriptor = openSync(file, "r");
	try {
		const identity = fileIdentity(fstatSync(descriptor, { bigint: true }));
		return { bytes: readFileSync(descriptor), identity };
	} finally {
		closeSync(descriptor);
	}
}

/** The identity of whatever is at `file` now, or undefined when nothing is. */
export function identityOf(file: string): FileIdentity | undefined {
	try {
		return fileIdentity(lstatSync(file, { bigint: true }));
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/**
 * Whether a file still holds the bytes it held when `recorded` was taken, judged
 * from `current`, its identity now, without reading it. `writtenNs` is the
 * modification time of the local record that holds `recorded`.
 *
 * Every write through the file system, including a rename over the path, a
 * truncation, a chmod or a `utimes` that restores the modification time, sets the
 * inode's change time to the time of that write, and user space cannot set it back.
 * So a file whose device, inode, size, modification and change times all equal the
 * recorded ones has not been written since the identity was taken, as long as
 * timestamps tell that write apart from the one before it. A recorded change time
 * that is not strictly earlier than the record's own write is not trusted, so a
 * file written again within the timestamp tick of the record is hashed instead
 * (git's "racy clean" rule). APFS and current Linux file systems stamp writes in
 * nanoseconds.
 *
 * It does not see bytes that change without a write through the file system:
 * silent media corruption, a write to the raw device or a disk image edited offline.
 * Those are found only when the file is hashed again, which happens whenever its
 * identity changed or no identity was recorded.
 */
export function unchangedSince(
	current: FileIdentity | undefined,
	recorded: FileIdentity | undefined,
	writtenNs: bigint,
): boolean {
	return (
		current !== undefined &&
		recorded !== undefined &&
		current.dev === recorded.dev &&
		current.ino === recorded.ino &&
		current.size === recorded.size &&
		current.mtimeNs === recorded.mtimeNs &&
		current.ctimeNs === recorded.ctimeNs &&
		BigInt(recorded.ctimeNs) < writtenNs
	);
}

export interface RecordEnvelope<T> {
	readonly schema: number;
	readonly kind: string;
	readonly key: string;
	readonly value: T;
}

const RECORD_SCHEMA = 2;
const DIGEST = /^[0-9a-f]{64}$/;

/**
 * Test-only: `fail-record-write` makes the store's first record write fail halfway
 * through its bytes with ENOSPC, the way a full disk ends a write.
 */
export const STORE_FAULTS = ["fail-record-write"] as const;
export type StoreFault = (typeof STORE_FAULTS)[number];

export class Store {
	readonly root: string;
	readonly counters: StoreCounters = {
		blobReads: 0,
		blobBytesRead: 0,
		blobWrites: 0,
		blobBytesWritten: 0,
		blobHits: 0,
		segmentReads: 0,
		segmentBytesRead: 0,
		segmentWrites: 0,
		segmentBytesWritten: 0,
		segmentHits: 0,
		recordReads: 0,
		recordBytesRead: 0,
		recordMisses: 0,
		recordWrites: 0,
		recordBytesWritten: 0,
		bytesCompared: 0,
		corrupt: 0,
		damagedRecords: 0,
	};
	readonly #directories = new Set<string>();
	#fault: StoreFault | undefined;

	constructor(root: string, options: { readonly fault?: StoreFault } = {}) {
		this.root = path.resolve(root);
		this.#fault = options.fault;
	}

	blobPath(digest: string): string {
		return this.#immutablePath("blobs", digest);
	}

	segmentPath(digest: string): string {
		return this.#immutablePath("segments", digest);
	}

	/** Stores bytes under their digest, keeping an existing blob only when it holds them. */
	putBlob(bytes: Uint8Array): { digest: string; path: string; written: boolean } {
		const digest = sha256(bytes);
		const file = this.blobPath(digest);
		if (this.#holds(file, bytes) !== undefined) {
			this.counters.blobHits++;
			return { digest, path: file, written: false };
		}
		this.#atomicWrite(file, bytes);
		this.counters.blobWrites++;
		this.counters.blobBytesWritten += bytes.length;
		return { digest, path: file, written: true };
	}

	/** Reads and verifies a blob. A damaged blob is removed, so a later write repairs it. */
	readBlob(digest: string): Uint8Array | undefined {
		const bytes = this.#readVerified(this.blobPath(digest), digest)?.bytes;
		if (bytes) {
			this.counters.blobReads++;
			this.counters.blobBytesRead += bytes.length;
		}
		return bytes;
	}

	/**
	 * Packs payloads, in order, into one segment. The segment is a BSD `ar` archive
	 * whose members are named by their digests, so the linker can take a segment of
	 * object files directly as an input archive.
	 */
	putSegment(payloads: ReadonlyArray<Uint8Array>): StoredSegment {
		const encoded = encodeSegment(payloads);
		const segment = sha256(encoded.bytes);
		const file = this.segmentPath(segment);
		const base = {
			segment,
			path: file,
			entries: encoded.entries,
			size: encoded.bytes.length,
		};
		const held = this.#holds(file, encoded.bytes);
		if (held) {
			this.counters.segmentHits++;
			return { ...base, written: false, identity: held };
		}
		const identity = this.#atomicWrite(file, encoded.bytes).identity;
		this.counters.segmentWrites++;
		this.counters.segmentBytesWritten += encoded.bytes.length;
		return { ...base, written: true, identity };
	}

	/** Reads and verifies a whole segment. A damaged segment is removed and reported missing. */
	readSegment(digest: string): Uint8Array | undefined {
		return this.verifiedSegment(digest)?.bytes;
	}

	/** Reads a segment with the identity its file had when the verified bytes were read. */
	verifiedSegment(
		digest: string,
	): { bytes: Uint8Array; identity: FileIdentity } | undefined {
		const verified = this.#readVerified(this.segmentPath(digest), digest);
		if (verified) {
			this.counters.segmentReads++;
			this.counters.segmentBytesRead += verified.bytes.length;
		}
		return verified;
	}

	/**
	 * Reads a record, or undefined when it is absent or damaged. A record file is the
	 * SHA-256 of its JSON envelope on the first line, then the envelope; the envelope
	 * repeats the record's kind and key, so a record copied to another address is
	 * damage too. A damaged record is removed, so the build that recomputes it writes
	 * it again.
	 */
	getRecord<T>(kind: string, key: string): T | undefined {
		return this.#readRecord<T>("records", kind, key)?.value;
	}

	putRecord<T>(kind: string, key: string, value: T): void {
		this.#writeRecord("records", kind, key, value);
	}

	/**
	 * Reads what this machine recorded about its own files, such as the identities of
	 * files whose bytes it verified, with the time it was written, which those
	 * observations are judged against. Stored like records, but under `local/`:
	 * records hold only what any machine derives alike from the same inputs.
	 */
	getLocal<T>(kind: string, key: string): { value: T; writtenNs: bigint } | undefined {
		return this.#readRecord<T>("local", kind, key);
	}

	/** Writes a local record and returns the time it was written, as `getLocal` reports it. */
	putLocal<T>(kind: string, key: string, value: T): bigint {
		return this.#writeRecord("local", kind, key, value);
	}

	#readRecord<T>(
		area: RecordArea,
		kind: string,
		key: string,
	): { value: T; writtenNs: bigint } | undefined {
		const file = this.#recordPath(area, kind, key);
		let bytes: Buffer;
		let identity: FileIdentity;
		try {
			({ bytes, identity } = readWithIdentity(file));
		} catch (error) {
			if (isMissing(error)) {
				this.counters.recordMisses++;
				return undefined;
			}
			throw error;
		}
		this.counters.recordReads++;
		this.counters.recordBytesRead += bytes.length;
		const envelope = decodeRecord<T>(bytes);
		if (
			envelope === undefined ||
			envelope.schema !== RECORD_SCHEMA ||
			envelope.kind !== kind ||
			envelope.key !== key
		) {
			this.counters.damagedRecords++;
			rmSync(file, { force: true });
			return undefined;
		}
		return { value: envelope.value, writtenNs: BigInt(identity.mtimeNs) };
	}

	#writeRecord<T>(area: RecordArea, kind: string, key: string, value: T): bigint {
		const envelope: RecordEnvelope<T> = { schema: RECORD_SCHEMA, kind, key, value };
		const json = JSON.stringify(envelope);
		const bytes = new TextEncoder().encode(`${sha256(json)}\n${json}`);
		const failMidway = area === "records" && this.#fault === "fail-record-write";
		if (failMidway) this.#fault = undefined;
		const { writtenNs } = this.#atomicWrite(
			this.#recordPath(area, kind, key),
			bytes,
			failMidway,
		);
		this.counters.recordWrites++;
		this.counters.recordBytesWritten += bytes.length;
		return writtenNs;
	}

	#immutablePath(area: string, digest: string): string {
		if (!DIGEST.test(digest)) throw new Error(`invalid ${area} digest ${digest}`);
		return path.join(this.root, area, digest.slice(0, 2), digest.slice(2));
	}

	#recordPath(area: RecordArea, kind: string, key: string): string {
		if (!/^[a-z-]+$/.test(kind) || !DIGEST.test(key)) {
			throw new Error(`invalid record address ${kind}/${key}`);
		}
		return path.join(this.root, area, kind, `${key}.json`);
	}

	/**
	 * The identity of `file` when it exists with exactly `bytes`, taken before they
	 * were read, so any later write changes it; undefined otherwise. A different file
	 * under that name is damage.
	 */
	#holds(file: string, bytes: Uint8Array): FileIdentity | undefined {
		let existing: { bytes: Buffer; identity: FileIdentity };
		try {
			existing = readWithIdentity(file);
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
		this.counters.bytesCompared += existing.bytes.length;
		if (existing.bytes.equals(bytes)) return existing.identity;
		this.counters.corrupt++;
		return undefined;
	}

	#readVerified(
		file: string,
		digest: string,
	): { bytes: Uint8Array; identity: FileIdentity } | undefined {
		let read: { bytes: Uint8Array; identity: FileIdentity };
		try {
			read = readWithIdentity(file);
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
		if (sha256(read.bytes) !== digest) {
			this.counters.corrupt++;
			rmSync(file, { force: true });
			return undefined;
		}
		return read;
	}

	/**
	 * Writes `bytes` to `file` through a private temporary file and a rename. Returns
	 * the write time and the identity of the file once in place: a rename changes the
	 * change time, so the identity is taken from the descriptor after it.
	 */
	#atomicWrite(
		file: string,
		bytes: Uint8Array,
		failMidway = false,
	): { writtenNs: bigint; identity: FileIdentity } {
		const directory = path.dirname(file);
		if (!this.#directories.has(directory)) {
			mkdirSync(directory, { recursive: true });
			this.#directories.add(directory);
		}
		const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
		const descriptor = openSync(temporary, "wx");
		try {
			const end = failMidway ? bytes.length >> 1 : bytes.length;
			for (let written = 0; written < end;)
				written += writeSync(descriptor, bytes, written, end - written);
			if (failMidway) {
				const error: NodeJS.ErrnoException = new Error(
					`ENOSPC: no space left on device, write '${temporary}'`,
				);
				error.code = "ENOSPC";
				throw error;
			}
			renameSync(temporary, file);
			const stat = fstatSync(descriptor, { bigint: true });
			return { writtenNs: stat.mtimeNs, identity: fileIdentity(stat) };
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
		} finally {
			closeSync(descriptor);
		}
	}
}

const ARCHIVE_MAGIC = "!<arch>\n";
const MEMBER_HEADER = 60;
// A BSD long name `#1/68` holds the 64-digit digest plus padding that puts the member
// data on an 8-byte boundary, which the linker requires of 64-bit Mach-O members.
const MEMBER_NAME = 68;

/**
 * Encodes payloads as a BSD `ar` archive without a symbol table; the system linker
 * indexes such an archive itself. Each payload is zero-padded to a multiple of eight
 * bytes inside its member, and its entry records the unpadded length.
 */
export function encodeSegment(payloads: ReadonlyArray<Uint8Array>): {
	readonly bytes: Uint8Array;
	readonly entries: ReadonlyArray<SegmentEntry>;
} {
	let size = ARCHIVE_MAGIC.length;
	for (const payload of payloads)
		size += MEMBER_HEADER + MEMBER_NAME + padded(payload.length);
	const bytes = new Uint8Array(size);
	const ascii = (text: string, at: number) => {
		for (let index = 0; index < text.length; index++)
			bytes[at + index] = text.charCodeAt(index);
	};
	ascii(ARCHIVE_MAGIC, 0);
	let at = ARCHIVE_MAGIC.length;
	const entries: Array<SegmentEntry> = [];
	for (const payload of payloads) {
		const digest = sha256(payload);
		const memberSize = MEMBER_NAME + padded(payload.length);
		ascii(
			[
				`#1/${MEMBER_NAME}`.padEnd(16),
				"0".padEnd(12),
				"0".padEnd(6),
				"0".padEnd(6),
				"644".padEnd(8),
				String(memberSize).padEnd(10),
				"`\n",
			].join(""),
			at,
		);
		ascii(digest, at + MEMBER_HEADER);
		const offset = at + MEMBER_HEADER + MEMBER_NAME;
		bytes.set(payload, offset);
		entries.push({ offset, length: payload.length, digest });
		at += MEMBER_HEADER + memberSize;
	}
	return { bytes, entries };
}

/**
 * Returns the payload an entry addresses, or undefined when the entry does not
 * point at a member of this segment holding bytes with the recorded digest.
 */
export function segmentPayload(
	segment: Uint8Array,
	entry: SegmentEntry,
): Uint8Array | undefined {
	const header = entry.offset - MEMBER_NAME - MEMBER_HEADER;
	if (
		header < ARCHIVE_MAGIC.length ||
		(header - ARCHIVE_MAGIC.length) % 8 !== 0 ||
		entry.offset + entry.length > segment.length
	) {
		return undefined;
	}
	const name = new TextDecoder().decode(
		segment.subarray(entry.offset - MEMBER_NAME, entry.offset - 4),
	);
	if (name !== entry.digest) return undefined;
	const payload = segment.subarray(entry.offset, entry.offset + entry.length);
	return sha256(payload) === entry.digest ? payload : undefined;
}

function padded(length: number): number {
	return Math.ceil(length / 8) * 8;
}

/**
 * The envelope of a record file whose JSON hashes to the digest on its first line,
 * or undefined. Tools that inspect a store read records through it.
 */
export function decodeRecord<T>(bytes: Uint8Array): RecordEnvelope<T> | undefined {
	const newline = bytes.indexOf(0x0a);
	if (newline !== 64) return undefined;
	const json = bytes.subarray(newline + 1);
	if (new TextDecoder().decode(bytes.subarray(0, newline)) !== sha256(json))
		return undefined;
	let envelope: unknown;
	try {
		envelope = JSON.parse(new TextDecoder().decode(json));
	} catch {
		return undefined;
	}
	return envelope !== null && typeof envelope === "object"
		? (envelope as RecordEnvelope<T>)
		: undefined;
}

export function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
