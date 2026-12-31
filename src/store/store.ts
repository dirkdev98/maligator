import { hash, randomBytes } from "node:crypto";
import {
	closeSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import * as path from "node:path";
import {
	beginCompilerStorePins,
	endCompilerStorePins,
	maintainCompilerStoreAfterBuild,
	openCompilerStorePins,
	pinCompilerArtifacts,
} from "../cache-management.ts";
import { diskFullOr } from "../disk-full.ts";
import { abandonedStoreTemporary } from "./inventory.ts";
import { bootSession } from "./process.ts";

export { bootSession } from "./process.ts";

/**
 * A content-addressed store shared by compiler builds. Immutable files are named by
 * the SHA-256 of their bytes; keyed records are small JSON documents that point at
 * them. Every read of an immutable file is verified against its name, and every
 * record against the digest it carries, so damage is a miss and never compiler or
 * linker input: a flipped digit in a record still parses, and would otherwise be
 * trusted as a fact. A write whose name already exists compares the stored bytes
 * with the new ones and replaces a damaged file, because the name alone proves
 * nothing about bytes on disk. Writes go to a private temporary file under `tmp/`
 * first and are then renamed into place, so a reader sees either nothing or the
 * complete bytes; see `reclaimTemporaries` for what a killed writer leaves there.
 *
 * Small payloads are packed into segments, because one file per payload costs more
 * in file-system metadata than the work that produced it: at 4,096 families, writing
 * each object as its own file took 530-780 ms against 15-21 ms for one segment.
 */

export function sha256(data: Uint8Array | string): string {
	return hash("sha256", data);
}

const RECORD_TEXT = new TextEncoder();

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
	/** Local records made in another boot session; each was a miss. */
	staleLocalRecords: number;
	/** Temporaries of dead writers removed by `reclaimTemporaries`. */
	temporariesReclaimed: number;
}

/** Where one payload sits inside a segment. */
export interface SegmentEntry {
	readonly offset: number;
	readonly length: number;
	readonly digest: string;
}

export interface StoredSegment {
	readonly segment: string;
	readonly entries: ReadonlyArray<SegmentEntry>;
	readonly size: number;
	readonly written: boolean;
	/** Taken after publishing or comparing a segment stored on disk. */
	readonly identity?: FileIdentity;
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

export function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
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
 * Writes are not flushed to stable storage, so after a crash or power loss a file
 * can keep the identity it was recorded with while its bytes are lost: the metadata
 * reached the disk and the data did not. An identity therefore vouches only within
 * the boot session that recorded it, which `getLocal` enforces. Within one boot every
 * reader sees the bytes the writer wrote, flushed or not.
 *
 * It does not see bytes that change without a write through the file system:
 * silent media corruption, a write to the raw device or a disk image edited offline.
 * Those are found only when the file is hashed again, which happens whenever its
 * identity changed, no identity was recorded, or the machine booted since.
 */
export function unchangedSince(
	current: FileIdentity | undefined,
	recorded: FileIdentity | undefined,
	writtenNs: bigint,
): boolean {
	return (
		current !== undefined &&
		recorded !== undefined &&
		sameIdentity(current, recorded) &&
		BigInt(recorded.ctimeNs) < writtenNs
	);
}

export interface RecordEnvelope<T> {
	readonly schema: number;
	readonly kind: string;
	readonly key: string;
	/** On local records, the boot session that made the observations; see `unchangedSince`. */
	readonly boot?: string;
	readonly value: T;
}

/** A record that has bytes of its own, which its value describes. */
export interface ByteRecord<T> {
	readonly value: T;
	readonly bytes: Uint8Array;
}

const RECORD_SCHEMA = 2;
/** A digest and the end of its line. */
const RECORD_HEADER = 65;
const DIGEST = /^[0-9a-f]{64}$/;
/**
 * How long `putLocal` waits for the file system clock: twice a Linux scheduler tick
 * at the lowest common rate, 100 Hz.
 */
const TICK_WAIT_MS = 20;

/**
 * Test-only faults of the store's first shared record write, halfway through its
 * bytes: `fail-record-write` fails it with ENOSPC, the way a full disk ends a write,
 * and `stop-in-record-write` stops the process with SIGSTOP, so a test can race the
 * writer or kill it mid-write. `fail-local-write` fails the first local record write
 * with ENOSPC instead; a build with a trusted pack writes that one, the product's
 * file identities, only after it published. The blob faults apply the same failure or
 * stop to the first blob the store doesn't hold.
 */
export const STORE_FAULTS = [
	"fail-record-write",
	"stop-in-record-write",
	"fail-local-write",
	"fail-blob-write",
	"stop-in-blob-write",
] as const;
export type StoreFault = (typeof STORE_FAULTS)[number];

/** One native link's fresh archive bytes, shared by its jobs on the coordinator. */
export class StagedSegments {
	readonly #contents = new Map<string, Uint8Array>();
	#bytes = 0;

	get(digest: string): Uint8Array | undefined {
		return this.#contents.get(digest);
	}

	/** Beyond this budget the store writes the segment to disk immediately. */
	put(digest: string, bytes: Uint8Array): boolean {
		const held = this.#contents.get(digest);
		if (held !== undefined) {
			if (Buffer.compare(held, bytes) !== 0)
				throw new Error(`segment ${digest} has different staged bytes`);
			return true;
		}
		if (this.#bytes + bytes.length > 16 * 1024 * 1024) return false;
		this.#contents.set(digest, bytes);
		this.#bytes += bytes.length;
		return true;
	}
}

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
		staleLocalRecords: 0,
		temporariesReclaimed: 0,
	};
	readonly #directories = new Set<string>();
	readonly #staged: StagedSegments | undefined;
	#fault: StoreFault | undefined;
	readonly pins: string | undefined;
	jobBytesWritten = 0;
	/**
	 * What record writes added to the store. A record's address is its kind and key, so
	 * a write can replace an older value, and only the difference grows the store.
	 */
	#recordBytesAdded = 0;

	constructor(
		root: string,
		options: {
			readonly fault?: StoreFault;
			readonly pinBuild?: boolean;
			readonly staged?: StagedSegments;
			/**
			 * Another store object made the root and may remove it. A write then fails, where
			 * it would otherwise bring back a scratch store that nothing removes again.
			 */
			readonly borrowed?: true;
		} = {},
	) {
		this.root = path.resolve(root);
		if (options.borrowed) this.#directories.add(this.root);
		this.#fault = options.fault;
		this.#staged = options.staged;
		if (options.pinBuild) {
			try {
				this.pins = beginCompilerStorePins(this.root);
			} catch (error) {
				throw diskFullOr(error, this.root);
			}
		}
	}

	/** Releases the generation's pins after its last consumer has finished. */
	releasePins(): void {
		this.closeJournal();
		if (this.pins !== undefined) endCompilerStorePins(this.root, this.pins);
	}

	/** How much the store grew by what this object wrote to it. */
	get bytesAdded(): number {
		const { blobBytesWritten, segmentBytesWritten } = this.counters;
		return blobBytesWritten + segmentBytesWritten + this.#recordBytesAdded;
	}

	maintainAfterPublication(): void {
		maintainCompilerStoreAfterBuild(this.root, this.jobBytesWritten + this.bytesAdded);
	}

	blobPath(digest: string): string {
		return this.#pin(this.#immutablePath("blobs", digest));
	}

	segmentPath(digest: string): string {
		return this.#pin(this.#immutablePath("segments", digest));
	}

	/** Keeps `digests` in the store for this build at the cost of one, before they are used one by one. */
	pinSegments(digests: ReadonlyArray<string>): void {
		this.#pinAll(digests.map((digest) => this.#immutablePath("segments", digest)));
	}

	/** Stores bytes under their digest, keeping an existing blob only when it holds them. */
	putBlob(bytes: Uint8Array): { digest: string; path: string; written: boolean } {
		const digest = sha256(bytes);
		const file = this.blobPath(digest);
		if (this.#holds(file, bytes) !== undefined) {
			this.counters.blobHits++;
			return { digest, path: file, written: false };
		}
		this.#atomicWrite(
			file,
			bytes,
			this.#takeFault("fail-blob-write", "stop-in-blob-write"),
		);
		this.counters.blobWrites++;
		this.counters.blobBytesWritten += bytes.length;
		return { digest, path: file, written: true };
	}

	/** Reads and verifies a blob. A damaged blob is a miss and the next write replaces it. */
	readBlob(digest: string): Uint8Array | undefined {
		// Unlinking after reading a bad inode could remove a concurrent repair.
		const bytes = this.#readVerified(this.blobPath(digest), digest, false)?.bytes;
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
	putSegment(payloads: ReadonlyArray<Uint8Array>, pins = this.pins): StoredSegment {
		const encoded = encodeSegment(payloads);
		const segment = sha256(encoded.bytes);
		const base = { segment, entries: encoded.entries, size: encoded.bytes.length };
		if (this.#staged?.put(segment, encoded.bytes)) return { ...base, written: false };
		const file = this.#pin(this.#immutablePath("segments", segment), pins);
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

	/**
	 * The system linker indexes one concatenation of consecutive staged archives.
	 * The graph has already checked that every family defines unique symbols. Keep
	 * module and member order, and leave spilled archives in their original place.
	 */
	linkArchives(digests: ReadonlyArray<string>): Array<string> {
		const staged = this.#staged;
		if (staged === undefined) return digests.map((digest) => this.segmentPath(digest));
		const inputs: Array<string> = [];
		let parts: Array<Uint8Array> = [];
		const flush = () => {
			if (parts.length === 0) return;
			const file = path.join(this.root, `link-${inputs.length}.a`);
			try {
				writeFileSync(file, Buffer.concat(parts), { flag: "wx" });
			} catch (error) {
				throw diskFullOr(error, this.root);
			}
			inputs.push(file);
			parts = [];
		};
		for (const digest of digests) {
			const bytes = staged.get(digest);
			if (bytes === undefined) {
				flush();
				inputs.push(this.segmentPath(digest));
			} else
				parts.push(parts.length === 0 ? bytes : bytes.subarray(ARCHIVE_MAGIC.length));
		}
		flush();
		return inputs;
	}

	/** Reads and verifies a whole segment. A damaged segment is removed and reported missing. */
	readSegment(digest: string): Uint8Array | undefined {
		return this.verifiedSegment(digest)?.bytes;
	}

	/** Reads a segment with the identity its file had when the verified bytes were read. */
	verifiedSegment(
		digest: string,
	): { bytes: Uint8Array; identity?: FileIdentity } | undefined {
		const staged = this.#staged?.get(digest);
		if (staged !== undefined) return { bytes: staged };
		const verified = this.#readVerified(this.segmentPath(digest), digest, true);
		if (verified) {
			this.counters.segmentReads++;
			this.counters.segmentBytesRead += verified.bytes.length;
		}
		return verified;
	}

	/**
	 * Reads a record, or undefined when it is absent or damaged. A record file is the
	 * SHA-256 of what follows on the first line, its JSON envelope on the second and then
	 * the bytes of a record that has them. The envelope repeats the record's kind and key,
	 * so a record copied to another address is damage too. A damaged record is removed, so
	 * the build that recomputes it writes it again.
	 */
	getRecord<T>(kind: string, key: string): T | undefined {
		return this.#readRecord<T>("records", kind, key)?.value;
	}

	putRecord<T>(kind: string, key: string, value: T): void {
		this.#writeRecord("records", kind, key, value);
	}

	/** Like `getRecord`, for one that `putByteRecord` wrote. */
	getByteRecord<T>(kind: string, key: string): ByteRecord<T> | undefined {
		const record = this.#readRecord<T>("records", kind, key);
		return record?.bytes === undefined
			? undefined
			: { value: record.value, bytes: record.bytes };
	}

	/**
	 * Writes a record with bytes that only it needs. In a blob, whose name the record would
	 * keep, they would take a second file, which costs more than writing what most modules have.
	 */
	putByteRecord<T>(kind: string, key: string, { value, bytes }: ByteRecord<T>): void {
		this.#writeRecord("records", kind, key, value, bytes);
	}

	/**
	 * Reads what this machine recorded about its own files, such as the identities of
	 * files whose bytes it verified, with the time it was written, which those
	 * observations are judged against. Stored like records, but under `local/`:
	 * records hold only what any machine derives alike from the same inputs. A local
	 * record made in another boot session, or where none can be told, is a miss;
	 * see `unchangedSince`.
	 */
	getLocal<T>(kind: string, key: string): { value: T; writtenNs: bigint } | undefined {
		const local = this.#readRecord<T>("local", kind, key);
		if (local === undefined) return undefined;
		const current = bootSession();
		if (current !== undefined && local.boot === current) return local;
		this.counters.staleLocalRecords++;
		return undefined;
	}

	/**
	 * Writes a local record and returns the time it was written, as `getLocal` reports
	 * it. `after` is the newest change time among the file identities the record
	 * holds. A record written within that timestamp tick cannot vouch for them (see
	 * `unchangedSince`), which is the norm on Linux, whose file systems stamp writes
	 * from a clock that advances once per scheduler tick: a file published and
	 * recorded within one tick gets equal stamps. Such a record is written again once
	 * the store's file system clock has passed `after`, so the next build can trust
	 * those files; where the clock does not pass within `TICK_WAIT_MS`, as on file
	 * systems that stamp whole seconds, the first write stands and that build hashes
	 * them once instead.
	 */
	putLocal<T>(kind: string, key: string, value: T, after?: bigint): bigint {
		try {
			const writtenNs = this.#writeRecord("local", kind, key, value);
			if (after === undefined || writtenNs > after || !this.#clockPasses(after))
				return writtenNs;
			return this.#writeRecord("local", kind, key, value);
		} catch (error) {
			throw diskFullOr(error, this.root);
		}
	}

	/**
	 * Whether a file created in the store within `TICK_WAIT_MS` gets a modification
	 * time later than `ns`, probing about once a millisecond.
	 */
	#clockPasses(ns: bigint): boolean {
		const temporaries = path.join(this.root, "tmp");
		const pause = new Int32Array(new SharedArrayBuffer(4));
		const deadline = performance.now() + TICK_WAIT_MS;
		for (;;) {
			// Named like a write's temporary, so `reclaimTemporaries` removes one a killed
			// build left behind.
			const probe = path.join(
				temporaries,
				`${process.pid}.${randomBytes(6).toString("hex")}`,
			);
			const descriptor = openSync(probe, "wx");
			let stamped: bigint;
			try {
				stamped = fstatSync(descriptor, { bigint: true }).mtimeNs;
			} finally {
				closeSync(descriptor);
				rmSync(probe, { force: true });
			}
			if (stamped > ns) return true;
			if (performance.now() >= deadline) return false;
			Atomics.wait(pause, 0, 0, 1);
		}
	}

	#readRecord<T>(
		area: RecordArea,
		kind: string,
		key: string,
	):
		| {
				value: T;
				bytes: Uint8Array | undefined;
				boot: string | undefined;
				writtenNs: bigint;
		  }
		| undefined {
		const file = this.#pin(this.#recordPath(area, kind, key));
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
		const found = splitRecord<T>(bytes);
		const envelope = found?.envelope;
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
		return {
			value: envelope.value,
			bytes: found!.bytes,
			boot: envelope.boot,
			writtenNs: BigInt(identity.mtimeNs),
		};
	}

	#writeRecord<T>(
		area: RecordArea,
		kind: string,
		key: string,
		value: T,
		own?: Uint8Array,
	): bigint {
		const session = area === "local" ? bootSession() : undefined;
		const envelope: RecordEnvelope<T> = {
			schema: RECORD_SCHEMA,
			kind,
			key,
			...(session === undefined ? {} : { boot: session }),
			value,
		};
		const json = JSON.stringify(envelope);
		const text = RECORD_TEXT.encode(own === undefined ? json : `${json}\n`);
		const bytes = new Uint8Array(RECORD_HEADER + text.length + (own?.length ?? 0));
		const signed = bytes.subarray(RECORD_HEADER);
		signed.set(text);
		if (own !== undefined) signed.set(own, text.length);
		bytes.set(RECORD_TEXT.encode(`${sha256(signed)}\n`));
		const fault =
			area === "local"
				? this.#takeFault("fail-local-write")
				: this.#takeFault("fail-record-write", "stop-in-record-write");
		const file = this.#pin(this.#recordPath(area, kind, key));
		const replacedBytes = lstatSync(file, { throwIfNoEntry: false })?.size ?? 0;
		const { writtenNs } = this.#atomicWrite(file, bytes, fault);
		this.counters.recordWrites++;
		this.counters.recordBytesWritten += bytes.length;
		this.#recordBytesAdded += bytes.length - replacedBytes;
		return writtenNs;
	}

	/** The requested fault when it is one of `faults`, for the first write that asks. */
	#takeFault(...faults: ReadonlyArray<StoreFault>): StoreFault | undefined {
		const fault = this.#fault;
		if (fault === undefined || !faults.includes(fault)) return undefined;
		this.#fault = undefined;
		return fault;
	}

	readonly #pinnedFiles = new Set<string>();
	/** The journal that pins were last written to, open for the ones that follow. */
	#journal: { readonly pins: string; readonly descriptor: number } | undefined;

	closeJournal(): void {
		if (this.#journal !== undefined) closeSync(this.#journal.descriptor);
		this.#journal = undefined;
	}

	#journalOf(pins: string): number {
		if (this.#journal?.pins !== pins) {
			this.closeJournal();
			this.#journal = { pins, descriptor: openCompilerStorePins(this.root, pins) };
		}
		return this.#journal.descriptor;
	}

	#pin(file: string, pins = this.pins): string {
		this.#pinAll([file], pins);
		return file;
	}

	#pinAll(files: ReadonlyArray<string>, pins = this.pins): void {
		if (pins === undefined) return;
		const unpinned =
			pins === this.pins ? files.filter((file) => !this.#pinnedFiles.has(file)) : files;
		if (unpinned.length === 0) return;
		try {
			pinCompilerArtifacts(this.root, unpinned, this.#journalOf(pins));
		} catch (error) {
			throw diskFullOr(error, this.root);
		}
		if (pins === this.pins) for (const file of unpinned) this.#pinnedFiles.add(file);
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
		removeDamaged: boolean,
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
			if (removeDamaged) rmSync(file, { force: true });
			return undefined;
		}
		return read;
	}

	/**
	 * Removes the temporaries of writers that died mid-write and returns how many. A
	 * temporary is named after its writer's pid. It is removed only when no process
	 * with that pid runs, which a live writer, stopped or not, always has, and when it
	 * is old enough for its writer to have finished. A reused pid only keeps a dead writer's file
	 * longer.
	 */
	reclaimTemporaries(nowMs = Date.now()): number {
		const directory = path.join(this.root, "tmp");
		let entries: Array<string>;
		try {
			entries = readdirSync(directory);
		} catch (error) {
			if (isMissing(error)) return 0;
			throw error;
		}
		let reclaimed = 0;
		for (const entry of entries) {
			const file = path.join(directory, entry);
			const modifiedMs = lstatSync(file, { throwIfNoEntry: false })?.mtimeMs;
			if (modifiedMs === undefined || !abandonedStoreTemporary(entry, modifiedMs, nowMs))
				continue;
			rmSync(file, { force: true });
			reclaimed++;
		}
		this.counters.temporariesReclaimed += reclaimed;
		return reclaimed;
	}

	/**
	 * Writes `bytes` to `file` through a private temporary file in `tmp/` and a
	 * rename, which stays within the store's file system. Returns the write time and
	 * the identity of the file once in place: a rename changes the change time, so the
	 * identity is taken from the descriptor after it.
	 */
	#atomicWrite(
		file: string,
		bytes: Uint8Array,
		fault?: StoreFault,
	): { writtenNs: bigint; identity: FileIdentity } {
		try {
			return this.#writeTemporary(file, bytes, fault);
		} catch (error) {
			throw diskFullOr(error, this.root);
		}
	}

	#createDirectory(directory: string): void {
		if (this.#directories.has(directory)) return;
		if (directory === this.root) mkdirSync(directory, { recursive: true });
		else {
			this.#createDirectory(path.dirname(directory));
			try {
				mkdirSync(directory);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		this.#directories.add(directory);
	}

	#writeTemporary(
		file: string,
		bytes: Uint8Array,
		fault: StoreFault | undefined,
	): { writtenNs: bigint; identity: FileIdentity } {
		const directory = path.dirname(file);
		const temporaries = path.join(this.root, "tmp");
		this.#createDirectory(directory);
		this.#createDirectory(temporaries);
		const temporary = path.join(
			temporaries,
			`${process.pid}.${randomBytes(6).toString("hex")}`,
		);
		const descriptor = openSync(temporary, "wx");
		try {
			const half = bytes.length >> 1;
			for (let written = 0; written < bytes.length;) {
				const end = fault !== undefined && written < half ? half : bytes.length;
				written += writeSync(descriptor, bytes, written, end - written);
				if (written !== half) continue;
				if (fault === "stop-in-record-write" || fault === "stop-in-blob-write")
					process.kill(process.pid, "SIGSTOP");
				else if (fault !== undefined) {
					const error: NodeJS.ErrnoException = new Error("simulated full disk");
					error.code = "ENOSPC";
					throw error;
				}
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
const DIGEST_LENGTH = 64;
/** The header of a member up to its size: how long its name is, then no date, owner or group, and a mode. */
const MEMBER_START = [
	`#1/${MEMBER_NAME}`.padEnd(16),
	"0".padEnd(12),
	"0".padEnd(6),
	"0".padEnd(6),
	"644".padEnd(8),
].join("");
const ARCHIVE_MAGIC_BYTES = Buffer.from(ARCHIVE_MAGIC, "ascii");
const MEMBER_START_BYTES = Buffer.from(MEMBER_START, "ascii");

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
	const text = Buffer.from(bytes.buffer);
	bytes.set(ARCHIVE_MAGIC_BYTES);
	let at = ARCHIVE_MAGIC.length;
	const entries: Array<SegmentEntry> = [];
	for (const payload of payloads) {
		const digest = sha256(payload);
		const memberSize = MEMBER_NAME + padded(payload.length);
		bytes.set(MEMBER_START_BYTES, at);
		text.write(
			`${String(memberSize).padEnd(10)}\`\n`,
			at + MEMBER_START_BYTES.length,
			"ascii",
		);
		text.write(digest, at + MEMBER_HEADER, DIGEST_LENGTH, "ascii");
		const offset = at + MEMBER_HEADER + MEMBER_NAME;
		bytes.set(payload, offset);
		entries.push({ offset, length: payload.length, digest });
		at += MEMBER_HEADER + memberSize;
	}
	return { bytes, entries };
}

/**
 * The members of an archive that `encodeSegment` wrote, in order: the digest that names
 * each, and its payload with the padding, whose length only the payload itself tells.
 * Undefined when `segment` is no such archive.
 */
export function segmentMembers(
	segment: Uint8Array,
): Array<{ readonly digest: string; readonly payload: Uint8Array }> | undefined {
	const text = (at: number, length: number) =>
		String.fromCharCode(...segment.subarray(at, at + length));
	if (text(0, ARCHIVE_MAGIC.length) !== ARCHIVE_MAGIC) return undefined;
	const members: Array<{ digest: string; payload: Uint8Array }> = [];
	for (let at = ARCHIVE_MAGIC.length; at < segment.length;) {
		const size = Number(text(at + 48, 10).trimEnd());
		const end = at + MEMBER_HEADER + size;
		if (
			text(at, 16).trimEnd() !== `#1/${MEMBER_NAME}` ||
			text(at + 58, 2) !== "`\n" ||
			!Number.isInteger(size) ||
			size < MEMBER_NAME ||
			end > segment.length
		)
			return undefined;
		members.push({
			digest: text(at + MEMBER_HEADER, DIGEST_LENGTH),
			payload: segment.subarray(at + MEMBER_HEADER + MEMBER_NAME, end),
		});
		at = end;
	}
	return members;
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
 * The envelope of a record file whose contents hash to the digest on its first line,
 * or undefined. Tools that inspect a store read records through it.
 */
export function decodeRecord<T>(file: Uint8Array): RecordEnvelope<T> | undefined {
	return splitRecord<T>(file)?.envelope;
}

function splitRecord<T>(
	file: Uint8Array,
):
	| { readonly envelope: RecordEnvelope<T>; readonly bytes: Uint8Array | undefined }
	| undefined {
	if (file.indexOf(0x0a) !== RECORD_HEADER - 1) return undefined;
	const signed = file.subarray(RECORD_HEADER);
	if (new TextDecoder().decode(file.subarray(0, RECORD_HEADER - 1)) !== sha256(signed))
		return undefined;
	// `JSON.stringify` writes a line break in a text as an escape.
	const end = signed.indexOf(0x0a);
	const json = end < 0 ? signed : signed.subarray(0, end);
	let envelope: unknown;
	try {
		envelope = JSON.parse(new TextDecoder().decode(json));
	} catch {
		return undefined;
	}
	if (envelope === null || typeof envelope !== "object") return undefined;
	return {
		envelope: envelope as RecordEnvelope<T>,
		bytes: end < 0 ? undefined : signed.subarray(end + 1),
	};
}

export function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Whether a process with `pid` runs on this host, under any user. */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
