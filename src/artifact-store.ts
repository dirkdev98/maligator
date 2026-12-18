import { spawnSync } from "node:child_process";
import { createHash, hash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import * as path from "node:path";
import { writeFileAtomically } from "./atomic-file.ts";
import {
	ARTIFACT_STORE_DIRECTORY,
	pinCacheArtifact,
	privateTestCacheLimit,
	recordCacheGrowth,
	reservePrivateTestCacheSpace,
	touchCacheEntry,
	withCachePublicationPins,
} from "./cache-management.ts";
import { processIsAlive } from "./process-state.ts";
import { MALIGATOR_VERSION } from "./version.ts";

const ACTION_SCHEMA = 1;
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };

interface ArtifactOutput {
	name: string;
	digest: string;
	size: number;
	mode: number;
	path: string;
}

interface ArtifactActionManifest {
	schema: 1;
	stage: string;
	producer: string;
	action: string;
	maligatorVersion: string;
	createdAt: number;
	/** Intermediate actions a cache snapshot can retain for the next incremental build. */
	inputActions?: ReadonlyArray<string>;
	outputs: Array<Omit<ArtifactOutput, "path">>;
}

export interface ArtifactAction {
	stage: string;
	producer: string;
	action: string;
	outputs: Array<ArtifactOutput>;
}

interface ArtifactPublication {
	name: string;
	file: string;
	mode?: number;
}

function canonical(value: unknown): Json {
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value))
			throw new Error("cache identities require finite numbers");
		return value;
	}
	if (Array.isArray(value)) return value.map(canonical);
	if (typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.filter((entry) => entry[1] !== undefined)
				.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
				.map(([name, entry]) => [name, canonical(entry)]),
		);
	}
	throw new Error(`unsupported cache identity value: ${typeof value}`);
}

export function artifactDigest(value: string | Uint8Array): string {
	return hash("sha256", value, "hex");
}

export function artifactIdentity(value: unknown): string {
	return artifactDigest(JSON.stringify(canonical(value)));
}

export function artifactProducer(
	stage: string,
	protocol: number,
	implementationDigest: string,
): string {
	assertSegment("stage", stage);
	return artifactIdentity({ stage, protocol, implementationDigest });
}

export function artifactActionKey(producer: string, inputs: unknown): string {
	return artifactIdentity({ producer, inputs });
}

const DIGEST = /^[0-9a-f]{64}$/;
const OUTPUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertDigest(label: string, value: string): void {
	if (!DIGEST.test(value)) throw new Error(`invalid ${label}: ${value}`);
}

function assertSegment(label: string, value: string): void {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) throw new Error(`invalid ${label}: ${value}`);
}

function assertOutputName(value: string): void {
	if (!OUTPUT_NAME.test(value)) throw new Error(`invalid artifact output name: ${value}`);
}

function artifactBlobPath(root: string, digest: string): string {
	assertDigest("artifact digest", digest);
	return path.join(
		root,
		ARTIFACT_STORE_DIRECTORY,
		"blobs",
		"sha256",
		digest.slice(0, 2),
		digest.slice(2),
	);
}

function actionManifestPath(
	root: string,
	stage: string,
	producer: string,
	action: string,
): string {
	assertSegment("stage", stage);
	assertDigest("producer digest", producer);
	assertDigest("action digest", action);
	return path.join(
		root,
		ARTIFACT_STORE_DIRECTORY,
		"actions",
		stage,
		producer,
		`${action}.json`,
	);
}

/** Hash complete file bytes without requiring a file-sized Buffer or string. */
export function artifactFileDigest(file: string, prefix = ""): string {
	const descriptor = openSync(file, "r");
	const digest = createHash("sha256").update(prefix);
	const bytes = Buffer.allocUnsafe(256 * 1024);
	try {
		for (;;) {
			const length = readSync(descriptor, bytes, 0, bytes.length, null);
			if (length === 0) break;
			digest.update(bytes.subarray(0, length));
		}
		return digest.digest("hex");
	} finally {
		closeSync(descriptor);
	}
}

// Same-size writes can share timestamps on filesystems with a coarse clock, so a stat
// identity stands for hashed content only once the clock has moved past its last change,
// as Git treats racily clean index entries.
const SETTLED_TIMESTAMP_MS = 3_000;

/** Stat identity that a later write changes, unless it lands in the same timestamp tick. */
export function fileIdentity(stats: Stats): string {
	return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

/** Whether `fileIdentity` may stand for content hashed at `hashedAtMs`. */
export function settledFileIdentity(stats: Stats, hashedAtMs: number): boolean {
	return hashedAtMs - Math.max(stats.mtimeMs, stats.ctimeMs) > SETTLED_TIMESTAMP_MS;
}

// A lazy read can reject a revision whose stat still matches its manifest.
const rejectedArtifacts = new Map<string, string>();

export function artifactRevisionRejected(file: string, stats: Stats): boolean {
	const rejected = rejectedArtifacts.get(file);
	if (rejected === undefined) return false;
	if (rejected === fileIdentity(stats)) return true;
	rejectedArtifacts.delete(file);
	return false;
}

export function acceptVerifiedArtifact(file: string): void {
	rejectedArtifacts.delete(file);
}

export class ArtifactReadError extends Error {
	constructor(file: string, cause?: unknown) {
		super(`could not read verified artifact: ${file}`, { cause });
	}
}

function consumeArtifact<T>(file: string, read: () => T | undefined): T {
	let identity: string | undefined;
	try {
		const stats = lstatSync(file);
		if (stats.isFile()) {
			identity = fileIdentity(stats);
			const value = read();
			if (value !== undefined) return value;
		}
	} catch (error) {
		if (identity !== undefined) rejectedArtifacts.set(file, identity);
		throw new ArtifactReadError(file, error);
	}
	if (identity !== undefined) rejectedArtifacts.set(file, identity);
	throw new ArtifactReadError(file);
}

/** Verify the exact bytes returned to a memory consumer. */
export function readVerifiedArtifact(file: string, digest: string): Uint8Array {
	return consumeArtifact(file, () => {
		const contents = readFileSync(file);
		if (artifactDigest(contents) !== digest) return undefined;
		return new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength);
	});
}

/** Verify a file destined for a separate process without keeping the contents in memory. */
export function verifyArtifactFile(file: string, digest: string): void {
	consumeArtifact(file, () => (artifactFileDigest(file) === digest ? true : undefined));
}

// Every action read validates its blobs, and a process reads the runtime archive and
// Rust library for each build, so settled blobs are hashed once per process.
const hashedBlobs = new Map<string, string>();

/**
 * Whether `file` holds exactly the bytes named by `digest`. Every failure, including a
 * transient one such as a descriptor limit or a permission change, answers false.
 */
function validBlob(file: string, digest: string, size: number): boolean {
	try {
		const stats = statSync(file);
		if (!stats.isFile() || stats.size !== size) return false;
		const identity = `${digest}:${fileIdentity(stats)}`;
		if (hashedBlobs.get(file) === identity) return true;
		const hashedAt = Date.now();
		if (artifactFileDigest(file) !== digest) return false;
		if (settledFileIdentity(stats, hashedAt)) hashedBlobs.set(file, identity);
		return true;
	} catch {
		return false;
	}
}

// Spawning `cp` costs about as much as copying 3 MB, so smaller files are copied.
const CLONE_MIN_BYTES = 4 * 1024 ** 2;

/**
 * Writes a private copy of `source` to the new file `destination`, so a later write to
 * either never reaches the other. On macOS, large files become APFS clones that share
 * their blocks: libuv implements COPYFILE_FICLONE only through Linux's FICLONE ioctl and
 * copies every byte elsewhere, so the clone goes through `cp -c`, which itself copies
 * across file systems that cannot clone. A clone keeps the source's timestamps; the
 * copy gets fresh ones, as a byte copy does, so tools that compare them see new output.
 */
export function copyPrivately(source: string, destination: string, size: number): void {
	if (process.platform === "darwin" && size >= CLONE_MIN_BYTES) {
		const clone = spawnSync("/bin/cp", ["-c", "--", source, destination], {
			stdio: "ignore",
		});
		if (clone.status === 0) {
			const now = new Date();
			utimesSync(destination, now, now);
			return;
		}
		rmSync(destination, { force: true });
	}
	copyFileSync(source, destination, constants.COPYFILE_FICLONE);
}

const BLOB_LOCK_WAIT_MS = 10 * 60 * 1000;

/** Serialize replacement of bytes shared by independent cache records. */
export function withArtifactFileLock<T>(lock: string, publish: () => T): T {
	const release = acquireStoreLock(lock, BLOB_LOCK_WAIT_MS);
	if (release === undefined)
		throw new Error(`timed out waiting for artifact lock ${lock}`);
	try {
		return publish();
	} finally {
		release();
	}
}

/** Reserve the unpublished copy's bytes before a write to a private fixture store. */
export function writeCacheArtifact<T>(root: string, bytes: number, write: () => T): T {
	const limit = privateTestCacheLimit(root);
	if (limit === undefined) return write();
	return withArtifactFileLock(path.join(root, ".private-test-cache-quota"), () => {
		reservePrivateTestCacheSpace(root, bytes, limit);
		return write();
	});
}

export function publishCacheManifest(
	root: string,
	file: string,
	edges: ReadonlyArray<string>,
	contents: string,
): void {
	withCachePublicationPins(root, file, edges, () =>
		writeCacheArtifact(root, Buffer.byteLength(contents), () =>
			writeFileAtomically(file, contents),
		),
	);
}

/**
 * Writes the blob for `digest` from `source`, or leaves a blob that became valid while
 * this process waited. The lock is named by the digest because the action lock cannot
 * fence a blob that other actions and stages share. Under it the blob is checked again,
 * so concurrent publishers write it once, and then replaced by a rename, so a reader
 * opens either the complete old file or the complete new one and never finds the path
 * empty. Every read validates its blobs, so publication trusts the copy it just hashed.
 */
function publishBlob(root: string, digest: string, source: string, size: number): void {
	const blob = artifactBlobPath(root, digest);
	withArtifactFileLock(
		path.join(path.dirname(blob), `.${path.basename(blob)}.lock`),
		() => {
			if (validBlob(blob, digest, size)) return;
			const previous = lstatSync(blob, { throwIfNoEntry: false });
			// A rename cannot replace a directory, and no reader accepts one as a blob.
			if (previous?.isDirectory() === true)
				rmSync(blob, { recursive: true, force: true });
			writeCacheArtifact(root, size, () => publishFileAtomically(source, blob, size));
			const growth = size - (previous?.isFile() === true ? previous.size : 0);
			if (growth > 0) recordCacheGrowth(root, growth);
		},
	);
}

function publishFileAtomically(source: string, destination: string, size: number): void {
	const directory = path.dirname(destination);
	mkdirSync(directory, { recursive: true });
	const temporary = path.join(directory, `.publish-${process.pid}-${randomUUID()}`);
	try {
		copyPrivately(source, temporary, size);
		renameSync(temporary, destination);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function validManifestOutput(
	output: unknown,
): output is ArtifactActionManifest["outputs"][number] {
	if (typeof output !== "object" || output === null) return false;
	const { name, digest, size, mode } = output as Record<string, unknown>;
	return (
		typeof name === "string" &&
		OUTPUT_NAME.test(name) &&
		typeof digest === "string" &&
		DIGEST.test(digest) &&
		Number.isSafeInteger(size) &&
		(size as number) >= 0 &&
		Number.isSafeInteger(mode)
	);
}

function readActionManifest(file: string): Partial<ArtifactActionManifest> | undefined {
	try {
		const manifest: unknown = JSON.parse(readFileSync(file, "utf8"));
		return typeof manifest === "object" && manifest !== null ? manifest : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Restores an action whose manifest and blobs all check out, and otherwise reports a
 * miss. A blob is content-addressed and shared by every action and installation that
 * produced the same bytes, so a reader never removes or rewrites what it rejects: a wrong
 * size in one damaged manifest, or a read that fails only this once, would otherwise take
 * a healthy blob from every other reader. `publishArtifactAction` replaces damaged blobs.
 */
export function readArtifactAction(
	root: string,
	stage: string,
	producer: string,
	action: string,
): ArtifactAction | undefined {
	const manifestPath = actionManifestPath(root, stage, producer, action);
	const manifest = readActionManifest(manifestPath);
	if (
		manifest?.schema !== ACTION_SCHEMA ||
		manifest.stage !== stage ||
		manifest.producer !== producer ||
		manifest.action !== action ||
		!Array.isArray(manifest.outputs) ||
		manifest.outputs.length === 0
	) {
		return undefined;
	}
	const outputs: Array<ArtifactOutput> = [];
	for (const output of manifest.outputs) {
		if (
			!validManifestOutput(output) ||
			outputs.some((previous) => previous.name === output.name)
		)
			return undefined;
		const blob = artifactBlobPath(root, output.digest);
		if (!pinCacheArtifact(root, blob) || !validBlob(blob, output.digest, output.size))
			return undefined;
		const { name, digest, size, mode } = output;
		outputs.push({ name, digest, size, mode, path: blob });
	}
	// Recency only orders pruning, so a cache this process may not touch still hits.
	touchCacheEntry(manifestPath);
	return { stage, producer, action, outputs };
}

export function publishArtifactAction(
	root: string,
	stage: string,
	producer: string,
	action: string,
	publications: ReadonlyArray<ArtifactPublication>,
	inputActions?: ReadonlyArray<string>,
): ArtifactAction {
	const manifestPath = actionManifestPath(root, stage, producer, action);
	if (publications.length === 0) throw new Error("an artifact action needs an output");
	const names = new Set<string>();
	const outputs = publications.map((publication) => {
		assertOutputName(publication.name);
		if (names.has(publication.name)) {
			throw new Error(`duplicate artifact output: ${publication.name}`);
		}
		names.add(publication.name);
		const stats = statSync(publication.file);
		if (!stats.isFile())
			throw new Error(`artifact output is not a file: ${publication.file}`);
		const digest = artifactFileDigest(publication.file);
		const blob = artifactBlobPath(root, digest);
		if (!pinCacheArtifact(root, blob))
			throw new Error(`unable to pin artifact blob ${digest}`);
		if (!validBlob(blob, digest, stats.size))
			publishBlob(root, digest, publication.file, stats.size);
		return {
			name: publication.name,
			digest,
			size: stats.size,
			mode: publication.mode ?? stats.mode & 0o777,
			path: blob,
		};
	});
	const manifest: ArtifactActionManifest = {
		schema: ACTION_SCHEMA,
		stage,
		producer,
		action,
		maligatorVersion: MALIGATOR_VERSION,
		createdAt: Date.now(),
		inputActions,
		outputs: outputs.map(({ path: _blob, ...output }) => output),
	};
	publishCacheManifest(
		root,
		manifestPath,
		outputs.map((output) => output.path),
		`${JSON.stringify(manifest)}\n`,
	);
	return { stage, producer, action, outputs };
}

export function artifactOutput(action: ArtifactAction, name: string): ArtifactOutput {
	const output = action.outputs.find((candidate) => candidate.name === name);
	if (output === undefined) throw new Error(`artifact action has no ${name} output`);
	return output;
}

export function materializeArtifact(output: ArtifactOutput, destination: string): void {
	mkdirSync(path.dirname(destination), { recursive: true });
	const temporary = path.join(
		path.dirname(destination),
		`.materialize-${process.pid}-${randomUUID()}`,
	);
	try {
		copyPrivately(output.path, temporary, output.size);
		chmodSync(temporary, output.mode);
		renameSync(temporary, destination);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function removeLockOwner(lock: string, owner: string): void {
	rmSync(path.join(lock, owner), { force: true });
	try {
		rmdirSync(lock);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
	}
}

/**
 * Takes the lock directory `lock` and returns its release, or undefined when another
 * live process holds it and `waitMs` passes first. A lock whose owner died is taken over.
 */
function acquireStoreLock(lock: string, waitMs: number): (() => void) | undefined {
	const startedAt = Date.now();
	const directory = path.dirname(lock);
	mkdirSync(directory, { recursive: true });
	const pending = mkdtempSync(path.join(directory, `.claim-${process.pid}-`));
	const owner = `${process.pid}-${randomUUID()}`;
	let acquired = false;
	try {
		writeFileSync(path.join(pending, owner), "");
		for (;;) {
			try {
				// Install the owner and lock together. Dead-owner cleanup removes only
				// its own marker, so concurrent takeovers cannot remove a new owner.
				renameSync(pending, lock);
				acquired = true;
				return () => removeLockOwner(lock, owner);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") throw error;
			}
			let owners: Array<string>;
			try {
				owners = readdirSync(lock);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				continue;
			}
			const [current] = owners;
			const pid = Number(current?.split("-", 1)[0]);
			if (current !== undefined && Number.isInteger(pid) && pid > 0) {
				if (!processIsAlive(pid)) {
					removeLockOwner(lock, current);
					continue;
				}
			} else if (current === undefined) {
				try {
					rmdirSync(lock);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
				}
				continue;
			}
			if (Date.now() - startedAt >= waitMs) return undefined;
			Atomics.wait(waitBuffer, 0, 0, 50);
		}
	} finally {
		if (!acquired) rmSync(pending, { recursive: true, force: true });
	}
}

function actionLockPath(
	root: string,
	stage: string,
	producer: string,
	action: string,
): string {
	const manifest = actionManifestPath(root, stage, producer, action);
	return path.join(path.dirname(manifest), `.${path.basename(manifest)}.lock`);
}

/** Takes the action's lock only if no live process holds it, and returns its release. */
export function tryArtifactActionLock(
	root: string,
	stage: string,
	producer: string,
	action: string,
): (() => void) | undefined {
	return acquireStoreLock(actionLockPath(root, stage, producer, action), 0);
}

export function withArtifactActionLock<T>(
	root: string,
	stage: string,
	producer: string,
	action: string,
	build: () => T,
	timeoutMs = 10 * 60 * 1000,
): T {
	const release = acquireStoreLock(
		actionLockPath(root, stage, producer, action),
		timeoutMs,
	);
	if (release === undefined) {
		throw new Error(`timed out waiting for artifact action ${stage}:${action}`);
	}
	try {
		return build();
	} finally {
		release();
	}
}
