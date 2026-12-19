import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

/**
 * A private, single-writer content-addressed store. Immutable files are named by
 * the SHA-256 of their bytes; keyed records are small JSON documents that point at
 * them. Every read of an immutable file is verified against its name, so damage is a
 * miss and never executable input. A write whose name already exists compares the
 * stored bytes with the new ones and replaces a damaged file, because the name alone
 * proves nothing about bytes on disk. Writes go to a private temporary file first and
 * are then renamed into place, so a reader sees either nothing or the complete bytes.
 *
 * Small payloads are packed into segments, because one file per payload costs more
 * in file-system metadata than the work that produced it: at 4,096 families, writing
 * each object as its own file took 530-780 ms against 15-21 ms for one segment.
 */

export function sha256(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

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
	recordMisses: number;
	recordWrites: number;
	recordBytesWritten: number;
	/** Bytes of existing immutable files compared with new bytes of the same name. */
	bytesCompared: number;
	/** Damaged files found, on reads and on writes that replaced them. */
	corrupt: number;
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
}

interface RecordEnvelope<T> {
	readonly schema: number;
	readonly kind: string;
	readonly key: string;
	readonly value: T;
}

const RECORD_SCHEMA = 1;
const DIGEST = /^[0-9a-f]{64}$/;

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
		recordMisses: 0,
		recordWrites: 0,
		recordBytesWritten: 0,
		bytesCompared: 0,
		corrupt: 0,
	};
	readonly #directories = new Set<string>();

	constructor(root: string) {
		this.root = path.resolve(root);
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
		if (this.#holds(file, bytes)) {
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
		const bytes = this.#readVerified(this.blobPath(digest), digest);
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
		if (this.#holds(file, encoded.bytes)) {
			this.counters.segmentHits++;
			return { ...base, written: false };
		}
		this.#atomicWrite(file, encoded.bytes);
		this.counters.segmentWrites++;
		this.counters.segmentBytesWritten += encoded.bytes.length;
		return { ...base, written: true };
	}

	/** Reads and verifies a whole segment. A damaged segment is removed and reported missing. */
	readSegment(digest: string): Uint8Array | undefined {
		const bytes = this.#readVerified(this.segmentPath(digest), digest);
		if (bytes) {
			this.counters.segmentReads++;
			this.counters.segmentBytesRead += bytes.length;
		}
		return bytes;
	}

	getRecord<T>(kind: string, key: string): T | undefined {
		const file = this.#recordPath(kind, key);
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			if (isMissing(error)) {
				this.counters.recordMisses++;
				return undefined;
			}
			throw error;
		}
		this.counters.recordReads++;
		let envelope: RecordEnvelope<T>;
		try {
			envelope = JSON.parse(text) as RecordEnvelope<T>;
		} catch {
			this.counters.corrupt++;
			return undefined;
		}
		if (
			envelope === null ||
			typeof envelope !== "object" ||
			envelope.schema !== RECORD_SCHEMA ||
			envelope.kind !== kind ||
			envelope.key !== key
		) {
			this.counters.corrupt++;
			return undefined;
		}
		return envelope.value;
	}

	putRecord<T>(kind: string, key: string, value: T): void {
		const envelope: RecordEnvelope<T> = { schema: RECORD_SCHEMA, kind, key, value };
		const bytes = new TextEncoder().encode(JSON.stringify(envelope));
		this.#atomicWrite(this.#recordPath(kind, key), bytes);
		this.counters.recordWrites++;
		this.counters.recordBytesWritten += bytes.length;
	}

	#immutablePath(area: string, digest: string): string {
		if (!DIGEST.test(digest)) throw new Error(`invalid ${area} digest ${digest}`);
		return path.join(this.root, area, digest.slice(0, 2), digest.slice(2));
	}

	#recordPath(kind: string, key: string): string {
		if (!/^[a-z-]+$/.test(kind) || !DIGEST.test(key)) {
			throw new Error(`invalid record address ${kind}/${key}`);
		}
		return path.join(this.root, "records", kind, `${key}.json`);
	}

	/** Whether `file` exists with exactly `bytes`; a different file under that name is damage. */
	#holds(file: string, bytes: Uint8Array): boolean {
		let existing: Buffer;
		try {
			existing = readFileSync(file);
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
		this.counters.bytesCompared += existing.length;
		if (existing.equals(bytes)) return true;
		this.counters.corrupt++;
		return false;
	}

	#readVerified(file: string, digest: string): Uint8Array | undefined {
		let bytes: Uint8Array;
		try {
			bytes = readFileSync(file);
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
		if (sha256(bytes) !== digest) {
			this.counters.corrupt++;
			rmSync(file, { force: true });
			return undefined;
		}
		return bytes;
	}

	#atomicWrite(file: string, bytes: Uint8Array): void {
		const directory = path.dirname(file);
		if (!this.#directories.has(directory)) {
			mkdirSync(directory, { recursive: true });
			this.#directories.add(directory);
		}
		const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
		try {
			writeFileSync(temporary, bytes, { flag: "wx" });
			renameSync(temporary, file);
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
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

export function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
