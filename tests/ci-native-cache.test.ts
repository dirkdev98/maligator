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

/** Whether reading `file` moved its access time past the modification time it shares. */
function readsAdvanceAccessTime(file: string): boolean {
	const stats = statSync(file);
	return stats.atimeMs > stats.mtimeMs;
}

function blobPath(root: string, digest: string): string {
	return path.join(root, "blobs", "sha256", digest.slice(0, 2), digest.slice(2));
}

function publishBake(root: string, key: string, lastUsedMs: number): string {
	const bakeDirectory = path.join(root, "compiler-wire", key.repeat(64));
	mkdirSync(bakeDirectory, { recursive: true });
	writeFileSync(path.join(bakeDirectory, "compiler.malw"), `wire ${key}`);
	writeFileSync(path.join(bakeDirectory, "artifact.json"), `{"key":"${key}"}`);
	const lastUse = new Date(lastUsedMs);
	utimesSync(path.join(bakeDirectory, "artifact.json"), lastUse, lastUse);
	return path.join("compiler-wire", key.repeat(64));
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
			createdAt: lastUsedMs,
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
		const action = publishAction(root, "generated-object", "object", 100, lastUsedMs);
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

	it("keeps costlier stages ahead of newer fixture objects within the cap", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const rust = publishAction(root, "rust-library", "rust", 100, now - 3_000);
		const overlay = publishAction(
			root,
			"compiler-overlay-object",
			"overlay",
			100,
			now - 2_000,
		);
		const newest = publishAction(root, "generated-object", "newest", 100, now);
		const older = publishAction(root, "generated-object", "older", 100, now - 1_000);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, { maxBytes: 300 });

		expect(existsSync(path.join(snapshot, rust))).toBe(true);
		expect(existsSync(path.join(snapshot, overlay))).toBe(true);
		expect(existsSync(path.join(snapshot, newest))).toBe(true);
		expect(existsSync(path.join(snapshot, older))).toBe(false);
	});

	it("keeps what this job read, then ThinLTO entries, ahead of older actions", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const importedAt = now - 10_000;
		const read = publishAction(root, "generated-object", "read", 100, now);
		const older = publishAction(root, "rust-library", "older", 100, importedAt - 1_000);
		const thinLto = path.join(root, "thinlto", "0123abcd", "llvmcache-entry");
		mkdirSync(path.dirname(thinLto), { recursive: true });
		writeFileSync(thinLto, Buffer.alloc(100, "t"));

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, {
			maxBytes: 200,
			usedSinceMs: importedAt,
			previousUsedSinceMs: importedAt - 2_000,
		});

		expect(existsSync(path.join(snapshot, read))).toBe(true);
		expect(
			existsSync(path.join(snapshot, "thinlto", "0123abcd", "llvmcache-entry")),
		).toBe(true);
		expect(existsSync(path.join(snapshot, older))).toBe(false);
	});

	it("keeps only the older actions the job that saved the restored line read", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const previousImportedAt = now - DAY_MS;
		const importedAt = now - 10_000;
		const read = publishAction(root, "generated-object", "read", 10, now);
		const readBefore = publishAction(
			root,
			"generated-object",
			"read-before",
			10,
			previousImportedAt + 1_000,
		);
		const stale = publishAction(
			root,
			"generated-object",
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
		const read = publishAction(root, "generated-object", "read", 10, now);
		publishAction(
			root,
			"generated-object",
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

	it("drops bakes and libraries a completed owner left unread from its shared snapshot", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const importedAt = now - 10_000;
		const usedBake = publishBake(root, "a", now);
		publishBake(root, "b", importedAt - DAY_MS);
		const archive = publishAction(root, "runtime-archive", "current", 10, now);
		publishAction(root, "runtime-archive", "earlier", 10, importedAt - DAY_MS);

		const shared = path.join(directory, "shared");
		exportSnapshot(shared, root, {
			part: "shared",
			usedSinceMs: importedAt,
			complete: true,
		});

		expect(snapshotContents(shared)).toEqual(new Set([usedBake, archive]));
	});

	it("keeps the ThinLTO entries a completed job wrote or read", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const importedAt = now - 10_000;
		const entry = (name: string, writtenMs: number) => {
			const file = path.join(root, "thinlto", "0123abcd", `llvmcache-${name}`);
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(file, Buffer.alloc(10, name));
			utimesSync(file, new Date(writtenMs), new Date(writtenMs));
			return path.join("thinlto", "0123abcd", `llvmcache-${name}`);
		};
		const written = entry("written", now);
		const read = entry("read", importedAt - DAY_MS);
		const unread = entry("unread", importedAt - DAY_MS);
		readFileSync(path.join(root, read));

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, { usedSinceMs: importedAt, complete: true });

		expect(existsSync(path.join(snapshot, written))).toBe(true);
		expect(existsSync(path.join(snapshot, read))).toBe(true);
		// Where reads leave no trace, a ThinLTO hit cannot be told from an unused entry.
		expect(existsSync(path.join(snapshot, unread))).toBe(
			!readsAdvanceAccessTime(path.join(root, read)),
		);
	});

	it("hands the saving job's import time to the next job that restores its line", () => {
		const source = path.join(directory, "source");
		const importedAt = Date.now() - 10_000;
		publishAction(source, "generated-object", "fixture", 10, Date.now());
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
		const binary = publishAction(root, "linked-binary", "binary", 10, now);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root);

		expect(existsSync(path.join(snapshot, runtime))).toBe(true);
		expect(existsSync(path.join(snapshot, stale))).toBe(false);
		expect(existsSync(path.join(snapshot, binary))).toBe(false);
	});

	it("carries ThinLTO entries after actions and restores only intact ones", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const action = publishAction(root, "rust-library", "rust", 100, now);
		const thinLto = (name: string, bytes: number, lastUsedMs: number) => {
			const file = path.join(root, "thinlto", "0123abcd", `llvmcache-${name}`);
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(file, Buffer.alloc(bytes, name));
			const lastUse = new Date(lastUsedMs);
			utimesSync(file, lastUse, lastUse);
			return path.join("thinlto", "0123abcd", `llvmcache-${name}`);
		};
		const newest = thinLto("newest", 50, now - 1_000);
		const intact = thinLto("intact", 50, now - 2_000);
		const dropped = thinLto("dropped", 50, now - 3_000);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, { maxBytes: 200 });
		expect(existsSync(path.join(snapshot, action))).toBe(true);
		expect(existsSync(path.join(snapshot, dropped))).toBe(false);
		writeFileSync(path.join(snapshot, newest), "tampered");
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const restored = path.join(directory, "restored");
		importSnapshot(snapshot, restored);
		expect(existsSync(path.join(restored, newest))).toBe(false);
		expect(statSync(path.join(restored, intact)).mtimeMs).toBe(now - 2_000);
	});

	it("carries the product binary and its warm linker cache after a binary hit", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const binary = publishAction(root, "product-cli-binary", "cli", 100, now - 2_000);
		utimesSync(
			path.join(root, ARTIFACT_STORE_DIRECTORY, binary),
			new Date(now),
			new Date(now),
		);
		const entry = path.join("thinlto", "0123abcd", "llvmcache-runtime");
		mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
		writeFileSync(path.join(root, entry), "linker cache");
		const beforeImport = new Date(now - 2_000);
		utimesSync(path.join(root, entry), beforeImport, beforeImport);

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, { usedSinceMs: now - 1_000, complete: true });
		const restored = path.join(directory, "restored");
		importSnapshot(snapshot, restored);

		expect(existsSync(path.join(restored, ARTIFACT_STORE_DIRECTORY, binary))).toBe(true);
		expect(readFileSync(path.join(restored, entry), "utf8")).toBe("linker cache");
	});

	it("carries the compiler bakes this job used and restores only intact ones", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const bake = (key: string, lastUsedMs: number) => {
			const bakeDirectory = path.join(root, "compiler-wire", key.repeat(64));
			mkdirSync(bakeDirectory, { recursive: true });
			writeFileSync(path.join(bakeDirectory, "compiler.malw"), `wire ${key}`);
			writeFileSync(path.join(bakeDirectory, "compiler-native-overlay-table.c"), key);
			writeFileSync(path.join(bakeDirectory, "artifact.json"), `{"key":"${key}"}`);
			const lastUse = new Date(lastUsedMs);
			utimesSync(path.join(bakeDirectory, "artifact.json"), lastUse, lastUse);
			return path.join("compiler-wire", key.repeat(64));
		};
		const used = bake("a", now - 1_000);
		const tampered = bake("b", now - 2_000);
		const unused = bake("c", now - DAY_MS);
		mkdirSync(path.join(root, "compiler-wire", ".source-cones"), { recursive: true });

		const snapshot = path.join(directory, "snapshot");
		exportSnapshot(snapshot, root, { usedSinceMs: now - 10_000 });
		expect(existsSync(path.join(snapshot, unused))).toBe(false);
		expect(existsSync(path.join(snapshot, "compiler-wire", ".source-cones"))).toBe(false);
		writeFileSync(path.join(snapshot, tampered, "compiler.malw"), "tampered");
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const restored = path.join(directory, "restored");
		importSnapshot(snapshot, restored);
		expect(readFileSync(path.join(restored, used, "compiler.malw"), "utf8")).toBe(
			"wire a",
		);
		expect(statSync(path.join(restored, used, "artifact.json")).mtimeMs).toBe(
			now - 1_000,
		);
		expect(existsSync(path.join(restored, tampered))).toBe(false);
	});

	it("restores verified actions with their last-use time and skips corrupt blobs", () => {
		const source = path.join(directory, "source");
		const lastUsedMs = Date.now() - DAY_MS;
		const kept = publishAction(source, "generated-object", "kept", 20, lastUsedMs);
		const corrupt = publishAction(source, "generated-object", "corrupt", 20, lastUsedMs);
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

	it("keeps only a lane's shared stages and bakes in its shared snapshot", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const rust = publishAction(root, "rust-library", "rust", 10, now - DAY_MS);
		const archive = publishAction(root, "runtime-archive", "archive", 10, now);
		const fixture = publishAction(root, "generated-object", "fixture", 10, now);
		const bake = publishBake(root, "a", now - DAY_MS);

		const shared = path.join(directory, "shared");
		exportSnapshot(shared, root, { part: "shared", usedSinceMs: now - 1_000 });

		expect(snapshotContents(shared)).toEqual(new Set([rust, archive, bake]));
		expect(existsSync(path.join(shared, fixture))).toBe(false);
	});

	it("keeps the libraries a job read and their member objects ahead of older bakes", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		const usedBake = publishBake(root, "a", now);
		const member = publishAction(
			root,
			"compiler-overlay-object",
			"member",
			10,
			now - 20 * DAY_MS,
		);
		const archive = publishAction(root, "eval-component", "archive", 10, now, ["member"]);
		publishBake(root, "b", now - DAY_MS);
		const bakeBytes = "wire a".length + '{"key":"a"}'.length;

		const shared = path.join(directory, "shared");
		exportSnapshot(shared, root, {
			part: "shared",
			usedSinceMs: now - 1_000,
			maxBytes: bakeBytes + 20,
		});

		expect(snapshotContents(shared)).toEqual(new Set([usedBake, archive, member]));
	});

	it("shares eval components across jobs and retains each job's additional variants", () => {
		const now = Date.now();
		const owner = path.join(directory, "owner");
		publishAction(owner, "runtime-archive", "common", 10, now);
		const commonEval = publishAction(owner, "eval-component", "common-eval", 10, now);
		publishBake(owner, "a", now);
		const shared = path.join(directory, "shared");
		exportSnapshot(shared, owner, { part: "shared" });

		const root = path.join(directory, "cache");
		importSnapshot(shared, root, "shared");
		expect(snapshotContents(path.join(root, ARTIFACT_STORE_DIRECTORY))).toContain(
			commonEval,
		);
		const variant = publishAction(root, "runtime-archive", "sanitized", 10, now);
		const variantEval = publishAction(root, "eval-component", "variant-eval", 10, now);
		const variantBake = publishBake(root, "b", now);
		const fixture = publishAction(root, "generated-object", "fixture", 10, now);

		const line = path.join(directory, "line");
		exportSnapshot(line, root, { withoutShared: snapshotContents(shared) });

		expect(snapshotContents(line)).toEqual(
			new Set([variant, variantEval, variantBake, fixture]),
		);
	});

	it("retains a library in its owner's job line when the shared snapshot is full", () => {
		const root = path.join(directory, "cache");
		const now = Date.now();
		publishAction(root, "rust-library", "rust", 10, now);
		const overflow = publishAction(root, "eval-component", "eval", 10, now);
		const fixture = publishAction(root, "generated-object", "fixture", 10, now);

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
