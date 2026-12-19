import { createHash, randomBytes } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";

/**
 * A private, single-writer content-addressed store. Blobs are immutable files named
 * by their SHA-256; keyed records are small JSON documents that point at blobs.
 * Every read of a blob is verified against its name, so a damaged record is a miss
 * and never executable input. Writes go to a private temporary file first and are
 * then renamed into place, so a reader sees either nothing or the complete bytes.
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
	recordReads: number;
	recordMisses: number;
	recordWrites: number;
	recordBytesWritten: number;
	corrupt: number;
}

interface RecordEnvelope<T> {
	readonly schema: number;
	readonly kind: string;
	readonly key: string;
	readonly value: T;
}

const RECORD_SCHEMA = 1;

export class Store {
	readonly root: string;
	readonly counters: StoreCounters = {
		blobReads: 0,
		blobBytesRead: 0,
		blobWrites: 0,
		blobBytesWritten: 0,
		blobHits: 0,
		recordReads: 0,
		recordMisses: 0,
		recordWrites: 0,
		recordBytesWritten: 0,
		corrupt: 0,
	};

	constructor(root: string) {
		this.root = path.resolve(root);
	}

	blobPath(digest: string): string {
		if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`invalid blob digest ${digest}`);
		return path.join(this.root, "blobs", digest.slice(0, 2), digest.slice(2));
	}

	/** Stores bytes under their digest. An existing blob is kept: equal names mean equal bytes. */
	putBlob(bytes: Uint8Array): { digest: string; path: string; written: boolean } {
		const digest = sha256(bytes);
		const file = this.blobPath(digest);
		if (isFile(file)) {
			this.counters.blobHits++;
			return { digest, path: file, written: false };
		}
		atomicWrite(file, bytes);
		this.counters.blobWrites++;
		this.counters.blobBytesWritten += bytes.length;
		return { digest, path: file, written: true };
	}

	/** Reads and verifies a blob. A damaged blob is removed and reported as missing. */
	readBlob(digest: string): Uint8Array | undefined {
		const file = this.blobPath(digest);
		let bytes: Uint8Array;
		try {
			bytes = readFileSync(file);
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
		this.counters.blobReads++;
		this.counters.blobBytesRead += bytes.length;
		if (sha256(bytes) !== digest) {
			this.counters.corrupt++;
			rmSync(file, { force: true });
			return undefined;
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
		atomicWrite(this.#recordPath(kind, key), bytes);
		this.counters.recordWrites++;
		this.counters.recordBytesWritten += bytes.length;
	}

	#recordPath(kind: string, key: string): string {
		if (!/^[a-z-]+$/.test(kind) || !/^[0-9a-f]{64}$/.test(key)) {
			throw new Error(`invalid record address ${kind}/${key}`);
		}
		return path.join(this.root, "records", kind, `${key}.json`);
	}
}

function atomicWrite(file: string, bytes: Uint8Array): void {
	mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(temporary, bytes, { flag: "wx" });
		renameSync(temporary, file);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

function isFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

export function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
