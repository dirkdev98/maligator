import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	exportSnapshot,
	importSnapshot,
	snapshotContents,
} from "../scripts/ci-native-cache.ts";
import {
	artifactDigest,
	publishArtifactAction,
	readArtifactAction,
	readArtifactActionMetadata,
} from "../src/artifact-store.ts";
import { ARTIFACT_STORE_DIRECTORY } from "../src/cache-management.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(path.join(os.tmpdir(), "mal-ci-native-cache-"));
	vi.stubEnv("GITHUB_OUTPUT", "");
	vi.stubEnv("GITHUB_ENV", "");
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

function blobPath(root: string, digest: string): string {
	return path.join(root, "blobs", "sha256", digest.slice(0, 2), digest.slice(2));
}

/** Publishes one single-output action the way the artifact store lays it out. */
function publishAction(
	root: string,
	stage: string,
	name: string,
	bytes: number,
	lastUsedMs: number,
	inputActions?: Array<string>,
): string {
	const store = path.join(root, ARTIFACT_STORE_DIRECTORY);
	const content = Buffer.alloc(bytes, name);
	const digest = createHash("sha256").update(content).digest("hex");
	mkdirSync(path.dirname(blobPath(store, digest)), { recursive: true });
	writeFileSync(blobPath(store, digest), content);
	const manifest = path.join("actions", stage, "producer", `${name}.json`);
	mkdirSync(path.dirname(path.join(store, manifest)), { recursive: true });
	writeFileSync(
		path.join(store, manifest),
		JSON.stringify({
			inputActions,
			outputs: [{ name: "object.o", digest, size: bytes, mode: 420 }],
		}),
	);
	const lastUse = new Date(lastUsedMs);
	utimesSync(path.join(store, manifest), lastUse, lastUse);
	return manifest;
}

describe("CI native cache snapshots", () => {
	it("shares immutable blob storage while retaining a snapshot after cache eviction", () => {
		const root = path.join(directory, "cache");
		const lastUsedMs = Date.now() - DAY_MS;
		const action = publishAction(root, "test262-input-index", "object", 100, lastUsedMs);
		const digest = createHash("sha256").update(Buffer.alloc(100, "object")).digest("hex");
		const snapshot = path.join(directory, "snapshot");

		exportSnapshot(snapshot, root);

		const sourceBlob = statSync(
			blobPath(path.join(root, ARTIFACT_STORE_DIRECTORY), digest),
		);
		const snapshotBlob = statSync(blobPath(snapshot, digest));
		expect([snapshotBlob.dev, snapshotBlob.ino]).toEqual([
			sourceBlob.dev,
			sourceBlob.ino,
		]);
		utimesSync(path.join(snapshot, action), new Date(), new Date());
		expect(statSync(path.join(root, ARTIFACT_STORE_DIRECTORY, action)).mtimeMs).toBe(
			lastUsedMs,
		);
		rmSync(root, { recursive: true });

		const restored = path.join(directory, "restored");
		importSnapshot(snapshot, restored);
		expect(
			readFileSync(blobPath(path.join(restored, ARTIFACT_STORE_DIRECTORY), digest)),
		).toEqual(Buffer.alloc(100, "object"));
		expect(snapshotContents(path.join(restored, ARTIFACT_STORE_DIRECTORY))).toEqual(
			new Set([action]),
		);
	});

	it("keeps costlier stages ahead of newer cheap ones within the cap", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const rust = publishAction(root, "rust-library", "rust", 100, now - 3_000);
		const object = publishAction(root, "runtime-object", "object", 100, now - 2_000);
		const newest = publishAction(root, "test262-input-index", "newest", 100, now);
		const older = publishAction(root, "test262-input-index", "older", 100, now - 1_000);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, { maxBytes: 300 });

		expect(existsSync(path.join(snapshot, rust))).toBe(true);
		expect(existsSync(path.join(snapshot, object))).toBe(true);
		expect(existsSync(path.join(snapshot, newest))).toBe(true);
		expect(existsSync(path.join(snapshot, older))).toBe(false);
	});

	it("keeps only the older actions the job that saved the restored line read", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const previousImportedAt = now - DAY_MS;
		const importedAt = now - 10_000;
		const read = publishAction(root, "test262-input-index", "read", 10, now);
		const readBefore = publishAction(
			root,
			"test262-input-index",
			"read-before",
			10,
			previousImportedAt + 1_000,
		);
		const stale = publishAction(
			root,
			"test262-input-index",
			"stale",
			10,
			previousImportedAt - 1_000,
		);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, {
			usedSinceMs: importedAt,
			previousUsedSinceMs: previousImportedAt,
		});

		expect(snapshotContents(snapshot)).toEqual(new Set([read, readBefore]));
		expect(existsSync(path.join(snapshot, stale))).toBe(false);
	});

	it("drops the previous job's reads from the line of a job that completed", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const previousImportedAt = now - DAY_MS;
		const importedAt = now - 10_000;
		const read = publishAction(root, "test262-input-index", "read", 10, now);
		publishAction(
			root,
			"test262-input-index",
			"read-before",
			10,
			previousImportedAt + 1_000,
		);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, {
			usedSinceMs: importedAt,
			previousUsedSinceMs: previousImportedAt,
			complete: true,
		});

		expect(snapshotContents(snapshot)).toEqual(new Set([read]));
	});

	it("drops libraries a completed owner left unread from its shared snapshot", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const importedAt = now - 10_000;
		const archive = publishAction(root, "runtime-archive", "current", 10, now);
		publishAction(root, "runtime-archive", "earlier", 10, importedAt - DAY_MS);

		const shared = path.join(directory, "shared");
		exportSnapshot(shared, root, {
			part: "shared",
			usedSinceMs: importedAt,
			complete: true,
		});

		expect(snapshotContents(shared)).toEqual(new Set([archive]));
	});

	it("retains libraries used only to look up a prepared pack", () => {
		const root = path.join(directory, "cache");
		const library = path.join(directory, "library.a");
		writeFileSync(library, "runtime library");
		const stage = "runtime-archive";
		const producer = artifactDigest("test producer");
		const action = artifactDigest("test recipe");
		publishArtifactAction(root, stage, producer, action, [
			{ name: "library.a", file: library },
		]);
		const manifest = path.join(
			root,
			ARTIFACT_STORE_DIRECTORY,
			"actions",
			stage,
			producer,
			`${action}.json`,
		);
		const now = Date.now();
		const lastJob = new Date(now - DAY_MS);
		utimesSync(manifest, lastJob, lastJob);
		expect(
			readArtifactActionMetadata(root, stage, producer, action)?.outputs[0]?.digest,
		).toBe(artifactDigest("runtime library"));

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, {
			part: "shared",
			usedSinceMs: now - 1000,
			complete: true,
		});
		const restored = path.join(directory, "restored");
		importSnapshot(snapshot, restored, "shared");

		expect(
			readArtifactAction(restored, stage, producer, action)?.outputs[0]?.digest,
		).toBe(artifactDigest("runtime library"));
	});

	it("hands the saving job's import time to the next job that restores its line", () => {
		const source = path.join(directory, "source");
		const importedAt = Date.now() - 10_000;
		publishAction(source, "test262-input-index", "fixture", 10, Date.now());
		const line = path.join(directory, "line");
		exportSnapshot(line, source, { usedSinceMs: importedAt });
		const environment = path.join(directory, "github-env");
		vi.stubEnv("GITHUB_ENV", environment);

		importSnapshot(line, path.join(directory, "cache"));

		expect(readFileSync(environment, "utf8")).toMatch(
			new RegExp(`^MALIGATOR_NATIVE_CACHE_PREVIOUS_USED_SINCE=${importedAt}$`, "m"),
		);
	});

	it("carries only listed stages read within the retention window", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const runtime = publishAction(root, "runtime-object", "runtime", 10, now);
		const stale = publishAction(root, "runtime-object", "stale", 10, now - 15 * DAY_MS);
		const unlisted = publishAction(root, "fixture-action", "unlisted", 10, now);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root);

		expect(existsSync(path.join(snapshot, runtime))).toBe(true);
		expect(existsSync(path.join(snapshot, stale))).toBe(false);
		expect(existsSync(path.join(snapshot, unlisted))).toBe(false);
	});

	it("restores verified actions with their last-use time and skips corrupt blobs", () => {
		const source = path.join(directory, "source");
		const lastUsedMs = Date.now() - DAY_MS;
		const kept = publishAction(source, "test262-input-index", "kept", 20, lastUsedMs);
		const corrupt = publishAction(
			source,
			"test262-input-index",
			"corrupt",
			20,
			lastUsedMs,
		);
		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, source);
		const corruptDigest = createHash("sha256")
			.update(Buffer.alloc(20, "corrupt"))
			.digest("hex");
		writeFileSync(blobPath(snapshot, corruptDigest), "tampered");
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const restored = path.join(directory, "restored");
		importSnapshot(snapshot, restored);

		expect(statSync(path.join(restored, ARTIFACT_STORE_DIRECTORY, kept)).mtimeMs).toBe(
			lastUsedMs,
		);
		expect(existsSync(path.join(restored, ARTIFACT_STORE_DIRECTORY, corrupt))).toBe(
			false,
		);
		expect(
			existsSync(blobPath(path.join(restored, ARTIFACT_STORE_DIRECTORY), corruptDigest)),
		).toBe(false);
	});

	it("keeps only a lane's shared stages in its shared snapshot", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const rust = publishAction(root, "rust-library", "rust", 10, now - DAY_MS);
		const archive = publishAction(root, "runtime-archive", "archive", 10, now);
		const fixture = publishAction(root, "test262-input-index", "fixture", 10, now);

		const shared = path.join(directory, "shared");
		exportSnapshot(shared, root, { part: "shared", usedSinceMs: now - 1_000 });

		expect(snapshotContents(shared)).toEqual(new Set([rust, archive]));
		expect(existsSync(path.join(shared, fixture))).toBe(false);
	});

	it("keeps the libraries a job read and their member objects ahead of older libraries", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const member = publishAction(root, "runtime-object", "member", 10, now - 20 * DAY_MS);
		const archive = publishAction(root, "runtime-archive", "archive", 10, now, [
			"member",
		]);
		publishAction(root, "rust-library", "older", 10, now - DAY_MS);

		const shared = path.join(directory, "shared");
		exportSnapshot(shared, root, {
			part: "shared",
			usedSinceMs: now - 1_000,
			maxBytes: 20,
		});

		expect(snapshotContents(shared)).toEqual(new Set([archive, member]));
	});

	it("shares runtime archives across jobs and retains each job's additional variants", () => {
		const now = Date.now();
		const owner = path.join(directory, "owner");
		const common = publishAction(owner, "runtime-archive", "common", 10, now);
		const shared = path.join(directory, "shared");
		exportSnapshot(shared, owner, { part: "shared" });

		const root = path.join(directory, "cache");
		importSnapshot(shared, root, "shared");
		expect(snapshotContents(path.join(root, ARTIFACT_STORE_DIRECTORY))).toContain(common);
		const variant = publishAction(root, "runtime-archive", "sanitized", 10, now);
		const fixture = publishAction(root, "test262-input-index", "fixture", 10, now);

		const line = path.join(directory, "line");
		exportSnapshot(line, root, { withoutShared: snapshotContents(shared) });

		expect(snapshotContents(line)).toEqual(new Set([variant, fixture]));
	});

	it("retains a library in its owner's job line when the shared snapshot is full", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		publishAction(root, "rust-library", "rust", 10, now);
		const overflow = publishAction(root, "runtime-archive", "archive", 10, now);
		const fixture = publishAction(root, "test262-input-index", "fixture", 10, now);

		const shared = path.join(directory, "shared");
		exportSnapshot(shared, root, { part: "shared", maxBytes: 10 });
		const line = path.join(directory, "line");
		exportSnapshot(line, root, { withoutShared: snapshotContents(shared) });

		expect(snapshotContents(line)).toEqual(new Set([fixture, overflow]));
	});

	it("reports a restored shared snapshot apart from the job line", () => {
		const source = path.join(directory, "source");
		publishAction(source, "runtime-archive", "archive", 10, Date.now());
		const shared = path.join(directory, "shared");
		exportSnapshot(shared, source, { part: "shared" });
		const environment = path.join(directory, "github-env");
		vi.stubEnv("GITHUB_ENV", environment);

		importSnapshot(shared, path.join(directory, "cache"), "shared");

		const recorded = readFileSync(environment, "utf8");
		expect(recorded).toMatch(/^MALIGATOR_NATIVE_SHARED_RESTORED=[0-9a-f]{64}$/m);
		expect(recorded).not.toMatch(/^MALIGATOR_NATIVE_CACHE_RESTORED=/m);
	});
});
