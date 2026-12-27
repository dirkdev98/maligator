import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	artifactActionKey,
	artifactDigest,
	artifactProducer,
} from "../src/artifact-store.ts";
import {
	ARTIFACT_STORE_DIRECTORY,
	cacheBudget,
	clearAllMaligatorCaches,
	createCacheLease,
	estimateCacheBytes,
	inspectMaligatorCache,
	maintainMaligatorCache,
	pruneMaligatorCache,
	readCacheUsage,
	pinCacheArtifact,
	recordCacheGrowth,
	releaseZigLocalCaches,
	reserveZigLocalCache,
	setCacheMaintenanceCommand,
	startCacheMaintenanceIfDue,
} from "../src/cache-management.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { createProcessScratch } from "../src/process-scratch.ts";
import { COMPILER_STORE_MARKER } from "../src/store/inventory.ts";
import { bootTag, isCurrentBoot } from "../src/store/process.ts";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const GIB = 1024 ** 3;
// Fixture ages must follow the real creation time, which utimes cannot backdate on Linux.
const pruneNowMs = Date.now() + 40 * DAY;

const temporaryRoots = new Set<string>();

function cacheRoot(): string {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-cache-management-"));
	temporaryRoots.add(root);
	return root;
}

afterEach(() => {
	for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
	temporaryRoots.clear();
});

/** A user cache root that automatic maintenance treats as the default one. */
function defaultCacheRoot(): { root: string; environment: NodeJS.ProcessEnv } {
	const environment = { MALIGATOR_CACHE_DIR: cacheRoot() };
	const root = maligatorCacheDirectory(undefined, environment);
	mkdirSync(root, { recursive: true });
	return { root, environment };
}

/** Scratch that a process created under each of `parents` before it ended. */
function scratchOfFinishedProcess(parents: ReadonlyArray<string>): Array<string> {
	const child = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { createProcessScratch } from ${JSON.stringify(path.join(import.meta.dirname, "..", "src", "process-scratch.ts"))};
			process.stdout.write(JSON.stringify(${JSON.stringify(parents)}.map(createProcessScratch)));`,
		],
		{ encoding: "utf8" },
	);
	expect(child.status, child.stderr).toBe(0);
	return JSON.parse(child.stdout) as Array<string>;
}

function artifact(
	root: string,
	family: string,
	name: string,
	bytes: number,
	ageDays: number,
) {
	const directory = path.join(root, family, name);
	mkdirSync(directory, { recursive: true });
	const payload = path.join(directory, "artifact");
	writeFileSync(payload, Buffer.alloc(bytes));
	const usedAt = new Date(pruneNowMs - ageDays * DAY);
	utimesSync(payload, usedAt, usedAt);
	utimesSync(directory, usedAt, usedAt);
	return directory;
}

/**
 * The ownerless lock and Zig trash that releases before the owner protocol left when
 * a prune was killed, last touched two hours ago.
 */
function abandonedPruneLock(root: string): string {
	const lock = path.join(root, ".prune-lock");
	mkdirSync(path.join(lock, "zig-local-trash", "o"), { recursive: true });
	const abandonedAt = new Date(Date.now() - 120 * MINUTE);
	utimesSync(lock, abandonedAt, abandonedAt);
	return lock;
}

function publishedAction(root: string, stage: string, index: number, idleMs: number) {
	const producer = artifactProducer(stage, 1, "test");
	const action = artifactActionKey(producer, index);
	const bytes = Buffer.from(`${stage} ${index} `.repeat(100));
	const digest = artifactDigest(bytes);
	const store = path.join(root, ARTIFACT_STORE_DIRECTORY);
	const blob = path.join(store, "blobs", "sha256", digest.slice(0, 2), digest.slice(2));
	const manifest = path.join(store, "actions", stage, producer, `${action}.json`);
	mkdirSync(path.dirname(blob), { recursive: true });
	mkdirSync(path.dirname(manifest), { recursive: true });
	writeFileSync(blob, bytes);
	writeFileSync(
		manifest,
		JSON.stringify({
			schema: 1,
			stage,
			producer,
			action,
			outputs: [{ name: "output", digest, size: bytes.byteLength, mode: 0o644 }],
		}),
	);
	const usedAt = new Date(pruneNowMs - idleMs);
	for (const target of [manifest, blob]) utimesSync(target, usedAt, usedAt);
	return { manifest, blob };
}

describe("Maligator cache management", () => {
	it("invalidates the warm smoke marker when an owned artifact is evicted", () => {
		const root = cacheRoot();
		const smokeStamp = path.join(root, "test-suite-smoke.json");
		writeFileSync(smokeStamp, "{}\n");
		artifact(root, "work/runtime", "old", 100, 10);
		artifact(root, "work/runtime", "newer", 100, 1);
		artifact(root, "work/runtime", "newest", 100, 0);

		pruneMaligatorCache({ cacheRoot: root, maxBytes: 203, nowMs: pruneNowMs });

		expect(existsSync(smokeStamp)).toBe(false);
	});

	it("counts owned artifacts and unowned directory entries once", () => {
		const root = cacheRoot();
		artifact(root, "test262-corpora", "current", 100, 0);
		artifact(root, "other-artifacts", "result", 40, 0);

		expect(inspectMaligatorCache(root).totalBytes).toBe(140);
	});

	it("expires unowned directory entries within budget after 30 days without use", () => {
		const root = cacheRoot();
		const expired = artifact(root, "other-artifacts", "expired", 40, 31);
		const recent = artifact(root, "other-artifacts", "recent", 40, 29);

		maintainMaligatorCache({
			cacheRoot: root,
			nowMs: pruneNowMs,
			freeBytes: 500 * GIB,
			environment: {},
		});

		expect(existsSync(expired)).toBe(false);
		expect(existsSync(recent)).toBe(true);
	});

	it("evicts the oldest unowned directory entry ahead of eligible owned artifacts", () => {
		const root = cacheRoot();
		const owned = artifact(root, "work/runtime", "old", 100, 10);
		artifact(root, "work/runtime", "newer", 100, 1);
		artifact(root, "work/runtime", "newest", 100, 0);
		const newer = artifact(root, "other-artifacts", "newer", 100, 2 / 24);
		const oldest = artifact(root, "other-artifacts", "oldest", 100, 3 / 24);

		const result = pruneMaligatorCache({
			cacheRoot: root,
			maxBytes: 400,
			nowMs: pruneNowMs,
		});

		expect(result.removed.map((entry) => entry.path)).toEqual([oldest]);
		expect(existsSync(oldest)).toBe(false);
		expect(existsSync(newer)).toBe(true);
		expect(existsSync(owned)).toBe(true);
	});

	it("protects recently used unowned directory entries under budget pressure", () => {
		const root = cacheRoot();
		const recent = artifact(root, "other-artifacts", "recent", 100, 0);

		pruneMaligatorCache({ cacheRoot: root, maxBytes: 1, nowMs: pruneNowMs });

		expect(existsSync(recent)).toBe(true);
	});

	it.each(["stray-result", ".other-version-marker"])(
		"counts and expires an old unowned root file named %s",
		(name) => {
			const root = cacheRoot();
			const file = path.join(root, name);
			writeFileSync(file, Buffer.alloc(40));

			expect(inspectMaligatorCache(root).totalBytes).toBe(40);
			const result = maintainMaligatorCache({
				cacheRoot: root,
				nowMs: pruneNowMs,
				freeBytes: 500 * GIB,
				environment: {},
			});

			expect(result?.pruned?.removedBytes).toBe(40);
			expect(existsSync(file)).toBe(false);
		},
	);

	it("gives unowned root files and dot entries their full grace period under budget pressure", () => {
		const root = cacheRoot();
		const plain = path.join(root, "other-version-marker");
		const hidden = artifact(root, ".other-version-lock", "owner", 40, 10);
		writeFileSync(plain, Buffer.alloc(40));
		const idleSince = new Date(pruneNowMs - 10 * DAY);
		utimesSync(plain, idleSince, idleSince);
		utimesSync(path.dirname(hidden), idleSince, idleSince);

		pruneMaligatorCache({ cacheRoot: root, maxBytes: 1, nowMs: pruneNowMs });

		expect(existsSync(plain)).toBe(true);
		expect(existsSync(hidden)).toBe(true);
	});

	it("keeps owned root metadata while expiring unowned entries", () => {
		const root = cacheRoot();
		const files = [
			"test-suite-smoke.json",
			".maintenance-started",
			".private-test-cache-reserved",
			`.maligator-write-probe-${crypto.randomUUID()}`,
		];
		for (const name of files) writeFileSync(path.join(root, name), "1");
		const installOwner = artifact(root, ".runtime-install.lock", "owner", 40, 31);
		const stray = path.join(root, ".other-version-marker");
		writeFileSync(stray, "1");

		maintainMaligatorCache({
			cacheRoot: root,
			nowMs: pruneNowMs,
			freeBytes: 500 * GIB,
			environment: {},
		});

		expect(existsSync(stray)).toBe(false);
		for (const name of files) expect(existsSync(path.join(root, name))).toBe(true);
		expect(existsSync(installOwner)).toBe(true);
	});

	it("expires what the user cache's compiler store holds beside its areas", () => {
		const root = cacheRoot();
		const expired = artifact(root, "compiler-store/retired-area", "expired", 40, 31);
		const recent = artifact(root, "compiler-store/retired-area", "recent", 40, 29);

		expect(inspectMaligatorCache(root).totalBytes).toBe(80);
		maintainMaligatorCache({
			cacheRoot: root,
			nowMs: pruneNowMs,
			freeBytes: 500 * GIB,
			environment: {},
		});

		expect(existsSync(expired)).toBe(false);
		expect(existsSync(recent)).toBe(true);
	});

	it("counts but never removes what shares a directory with a store outside the user cache", () => {
		const store = cacheRoot();
		writeFileSync(path.join(store, COMPILER_STORE_MARKER), "");
		const theirs = artifact(store, "notes", "draft", 40, 31);

		const result = pruneMaligatorCache({
			cacheRoot: store,
			maxBytes: 0,
			nowMs: pruneNowMs,
		});

		expect(result.totalBytes).toBe(40);
		expect(existsSync(theirs)).toBe(true);
	});

	it("previews without deleting", () => {
		const root = cacheRoot();
		const old = artifact(root, "test262-corpora", "old", 100, 10);
		artifact(root, "test262-corpora", "newer", 100, 1);
		artifact(root, "test262-corpora", "newest", 100, 0);

		const preview = pruneMaligatorCache({
			cacheRoot: root,
			maxBytes: 200,
			nowMs: pruneNowMs,
			dryRun: true,
		});

		expect(preview.removed.map((entry) => entry.path)).toEqual([old]);
		expect(existsSync(old)).toBe(true);
	});

	it("prunes beside a running command but keeps what it may still be using", () => {
		const root = cacheRoot();
		const old = artifact(root, "work/runtime", "old", 100, 10);
		const recent = artifact(root, "work/runtime", "in-use", 100, 10 / (24 * 60));
		artifact(root, "work/runtime", "newer", 100, 1 / (24 * 60));
		artifact(root, "work/runtime", "newest", 100, 0);
		const lease = createCacheLease("dev", root);
		try {
			const result = pruneMaligatorCache({
				cacheRoot: root,
				maxBytes: 1,
				minAgeMs: 0,
				nowMs: pruneNowMs,
			});
			expect(result.removed.map((entry) => entry.path)).toEqual([old]);
			expect(existsSync(recent)).toBe(true);
		} finally {
			lease.release();
		}
	});

	it("evicts old Zig local outputs and invalidates their manifests", () => {
		const root = cacheRoot();
		try {
			const oldest = artifact(root, "zig/local/o", "oldest", 500, 10);
			const newer = artifact(root, "zig/local/o", "newer", 500, 9);
			const recent = artifact(root, "zig/local/o", "recent", 500, 0);
			const manifests = artifact(root, "zig/local", "h", 100, 0);
			const global = artifact(root, "zig/global/o", "library", 100, 20);

			const result = pruneMaligatorCache({
				cacheRoot: root,
				maxBytes: 1200,
				minAgeMs: DAY,
				nowMs: pruneNowMs,
			});

			expect(result.removedBytes).toBe(600);
			expect(existsSync(oldest)).toBe(false);
			expect(existsSync(manifests)).toBe(false);
			for (const directory of [newer, recent, global])
				expect(existsSync(directory)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("a process that becomes another program lets go of the Zig cache", () => {
		const root = cacheRoot();
		try {
			reserveZigLocalCache(root, path.join(root, "zig/local"));
			expect(inspectMaligatorCache(root).activeLeases).toBe(1);
			releaseZigLocalCaches();
			expect(inspectMaligatorCache(root).activeLeases).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps Zig local outputs and manifests while a build holds their lease", () => {
		const root = cacheRoot();
		const old = artifact(root, "zig/local/o", "old", 500, 10);
		const manifests = artifact(root, "zig/local", "h", 100, 10);
		const lease = createCacheLease("zig/local", root);
		try {
			if (lease.path === undefined) throw new Error("expected cache lease path");
			const stale = new Date(Date.now() - 11 * 60 * 1000);
			utimesSync(lease.path, stale, stale);
			pruneMaligatorCache({ cacheRoot: root, maxBytes: 1, nowMs: pruneNowMs });
			expect(existsSync(old)).toBe(true);
			expect(existsSync(manifests)).toBe(true);
		} finally {
			lease.release();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("protects recently read Zig objects in otherwise stale output directories", () => {
		const root = cacheRoot();
		try {
			const old = artifact(root, "zig/local/o", "old", 500, 10);
			const used = artifact(root, "zig/local/o", "used", 500, 10);
			const recent = new Date(pruneNowMs - 10 * 60 * 1000);
			utimesSync(path.join(used, "artifact"), recent, new Date(pruneNowMs - 10 * DAY));

			pruneMaligatorCache({ cacheRoot: root, maxBytes: 1, nowMs: pruneNowMs });

			expect(existsSync(old)).toBe(false);
			expect(existsSync(used)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("lets a volume with room to spare hold more before pruning", () => {
		expect(cacheBudget(500 * GIB, {})).toEqual({
			maxBytes: 100 * GIB,
			targetBytes: 40 * GIB,
		});
		expect(cacheBudget(150 * GIB, {})).toEqual({
			maxBytes: 20 * GIB,
			targetBytes: 15 * GIB,
		});
		expect(cacheBudget(500 * GIB, { MALIGATOR_CACHE_MAX_GB: "8" })).toEqual({
			maxBytes: 8 * GIB,
			targetBytes: 6 * GIB,
		});
		expect(() => cacheBudget(500 * GIB, { MALIGATOR_CACHE_MAX_GB: "lots" })).toThrow(
			"MALIGATOR_CACHE_MAX_GB",
		);
	});

	it("estimates growth since the last measurement without scanning", () => {
		const root = cacheRoot();
		artifact(root, "test262-corpora", "measured", 100, 0);
		expect(estimateCacheBytes(root)).toBeUndefined();

		maintainMaligatorCache({ cacheRoot: root, freeBytes: 500 * GIB, environment: {} });
		recordCacheGrowth(root, 40);
		recordCacheGrowth(root, 2);

		expect(readCacheUsage(root)?.bytes).toBe(100);
		expect(estimateCacheBytes(root)).toBe(142);
		maintainMaligatorCache({ cacheRoot: root, freeBytes: 500 * GIB, environment: {} });
		expect(estimateCacheBytes(root)).toBe(100);
	});

	it("maintains an over-budget cache back to its target", () => {
		const root = cacheRoot();
		const oldest = artifact(root, "work/runtime", "oldest", 500, 10);
		const older = artifact(root, "work/runtime", "older", 500, 2);
		artifact(root, "work/runtime", "newer", 500, 1);
		artifact(root, "work/runtime", "newest", 500, 0);

		const result = maintainMaligatorCache({
			cacheRoot: root,
			nowMs: pruneNowMs,
			freeBytes: 500 * GIB,
			environment: { MALIGATOR_CACHE_MAX_GB: String(1500 / GIB) },
		});

		expect(result?.pruned?.removed.map((entry) => entry.path)).toEqual([oldest, older]);
		expect(readCacheUsage(root)).toMatchObject({ bytes: 1000, removedBytes: 1000 });
	});

	it("evicts programs unused for minutes, except one a live process holds", () => {
		const root = cacheRoot();
		const minutesAgo = (name: string, minutes: number) =>
			artifact(root, "programs", name, 100, minutes / (24 * 60));
		const held = minutesAgo("held", 60);
		const stale = minutesAgo("stale", 30);
		const recent = Array.from({ length: 8 }, (_, index) =>
			minutesAgo(`recent-${index}`, 1),
		);
		expect(pinCacheArtifact(root, held)).toBe(true);
		// A scan reads the directories, which must not count as a use of the programs.
		inspectMaligatorCache(root);
		pruneMaligatorCache({ cacheRoot: root, maxBytes: 0, minAgeMs: 0, nowMs: pruneNowMs });
		expect(existsSync(held)).toBe(true);
		expect(existsSync(stale)).toBe(false);
		for (const directory of recent) expect(existsSync(directory)).toBe(true);
	});

	it("removes only the scratch of processes that are gone from a cache within budget", () => {
		const root = cacheRoot();
		try {
			const work = path.join(root, "work");
			const dead = scratchOfFinishedProcess([
				path.join(work, "shared-runner"),
				path.join(work, "link"),
			]);
			const live = createProcessScratch(path.join(work, "link"));
			const shared = artifact(root, "work/native-profile", "0123abcd", 100, 10);

			maintainMaligatorCache({
				cacheRoot: root,
				nowMs: pruneNowMs,
				freeBytes: 500 * GIB,
				environment: {},
			});

			for (const directory of dead) expect(existsSync(directory)).toBe(false);
			expect(existsSync(live)).toBe(true);
			expect(existsSync(shared)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("starts background maintenance only when it is due", () => {
		setCacheMaintenanceCommand([process.execPath, "-e", ""]);
		const { root, environment } = defaultCacheRoot();
		const plenty = { freeBytes: 500 * GIB, environment };

		expect(startCacheMaintenanceIfDue(root, plenty)).toBe(true);
		expect(startCacheMaintenanceIfDue(root, plenty)).toBe(false);

		maintainMaligatorCache({ cacheRoot: root, ...plenty });
		const afterRetry = { ...plenty, nowMs: Date.now() + 10 * 60_000 };
		expect(startCacheMaintenanceIfDue(root, afterRetry)).toBe(false);
		recordCacheGrowth(root, 101 * GIB);
		expect(startCacheMaintenanceIfDue(root, afterRetry)).toBe(true);
	});

	it("starts maintenance while a process publishes, before any command ends", async () => {
		const { root, environment } = defaultCacheRoot();
		const ran = path.join(root, "maintenance-ran");
		setCacheMaintenanceCommand([
			process.execPath,
			"-e",
			`require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`,
		]);
		const unset = { CI: "", MALIGATOR_CACHE_MAINTENANCE: "", MALIGATOR_CACHE_MAX_GB: "" };
		for (const [name, value] of Object.entries({ ...unset, ...environment }))
			vi.stubEnv(name, value);
		try {
			maintainMaligatorCache({ cacheRoot: root, freeBytes: 500 * GIB, environment });
			recordCacheGrowth(root, 101 * GIB);

			await vi.waitFor(() => expect(existsSync(ran)).toBe(true), { timeout: 10_000 });
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("starts maintenance at once on a nearly full volume", () => {
		setCacheMaintenanceCommand([process.execPath, "-e", ""]);
		const { root, environment } = defaultCacheRoot();
		maintainMaligatorCache({ cacheRoot: root, freeBytes: 500 * GIB, environment });

		expect(
			startCacheMaintenanceIfDue(root, {
				lowDiskOnly: true,
				freeBytes: 50 * GIB,
				environment,
			}),
		).toBe(false);
		expect(
			startCacheMaintenanceIfDue(root, {
				lowDiskOnly: true,
				freeBytes: GIB,
				environment,
			}),
		).toBe(true);
	});

	it("leaves CI runners, opted-out users and other cache roots alone", () => {
		setCacheMaintenanceCommand([process.execPath, "-e", ""]);
		const { root, environment } = defaultCacheRoot();
		for (const override of [{ CI: "true" }, { MALIGATOR_CACHE_MAINTENANCE: "off" }])
			expect(
				startCacheMaintenanceIfDue(root, {
					freeBytes: GIB,
					environment: { ...environment, ...override },
				}),
			).toBe(false);
		expect(startCacheMaintenanceIfDue(cacheRoot(), { freeBytes: GIB, environment })).toBe(
			false,
		);
	});

	it("lets commands start while maintenance holds the cache", () => {
		const root = cacheRoot();
		mkdirSync(path.join(root, ".prune-lock"));

		const lease = createCacheLease("build", root);

		expect(lease.path).toBeDefined();
		expect(
			maintainMaligatorCache({ cacheRoot: root, freeBytes: 500 * GIB }),
		).toBeUndefined();
		lease.release();
	});

	it.skipIf(process.getuid?.() === 0)(
		"reports when maintenance cannot create a lock",
		() => {
			const root = cacheRoot();
			chmodSync(root, 0o500);
			try {
				expect(() =>
					maintainMaligatorCache({ cacheRoot: root, freeBytes: 500 * GIB }),
				).toThrow(/EACCES/);
			} finally {
				chmodSync(root, 0o700);
				rmSync(root, { recursive: true });
			}
		},
	);

	it("reports a malformed clear lock before maintaining the cache", () => {
		const { root, environment } = defaultCacheRoot();
		const base = environment.MALIGATOR_CACHE_DIR!;
		vi.stubEnv("MALIGATOR_CACHE_DIR", base);
		try {
			writeFileSync(path.join(base, ".clear-lock"), "");
			expect(() => maintainMaligatorCache({ cacheRoot: root })).toThrow(/ENOTDIR/);
		} finally {
			vi.unstubAllEnvs();
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("takes over an abandoned ownerless prune lock", () => {
		const root = cacheRoot();
		const lock = abandonedPruneLock(root);

		pruneMaligatorCache({ cacheRoot: root });

		expect(existsSync(lock)).toBe(false);
	});

	it("starts maintenance past a prune lock that an interrupted earlier release abandoned", () => {
		setCacheMaintenanceCommand([process.execPath, "-e", ""]);
		const { root, environment } = defaultCacheRoot();
		abandonedPruneLock(root);

		expect(startCacheMaintenanceIfDue(root, { freeBytes: GIB, environment })).toBe(true);
	});

	it("retains the two most recently used shared Test262 corpus revisions", () => {
		const root = cacheRoot();
		const old = artifact(root, "test262-corpora", "old-revision", 100, 10);
		const recent = [
			artifact(root, "test262-corpora", "previous-revision", 100, 1),
			artifact(root, "test262-corpora", "current-revision", 100, 0),
		];
		try {
			const result = pruneMaligatorCache({
				cacheRoot: root,
				maxBytes: 1,
				minAgeMs: 0,
				nowMs: pruneNowMs,
			});
			expect(result.removed.map((entry) => entry.path)).toEqual([old]);
			for (const directory of recent) expect(existsSync(directory)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the two most recent Rust targets beside more recent compiler work", () => {
		const root = cacheRoot();
		const old = artifact(root, "work/rust", "old-target", 100, 10);
		const recent = [
			artifact(root, "work/rust", "recent-a", 100, 2),
			artifact(root, "work/rust-tests", "recent-b", 100, 1),
			artifact(root, "work/runtime", "compiler-a", 100, 0),
			artifact(root, "work/runtime", "compiler-b", 100, 0),
		];

		const result = pruneMaligatorCache({
			cacheRoot: root,
			maxBytes: 1,
			minAgeMs: 0,
			nowMs: pruneNowMs,
		});

		expect(result.removed.map((entry) => entry.path)).toContain(old);
		expect(existsSync(old)).toBe(false);
		for (const directory of recent) expect(existsSync(directory)).toBe(true);
	});

	it("prunes compiler work before older Rust work", () => {
		const root = cacheRoot();
		try {
			const rust = [
				artifact(root, "work/rust", "old-rust", 100, 20),
				artifact(root, "work/rust-tests", "rust-tests", 100, 2),
				artifact(root, "work/rust-tests", "more-tests", 100, 1),
			];
			const compiler = [
				artifact(root, "work/runtime", "old-compiler", 100, 10),
				artifact(root, "work/runtime", "recent-a", 100, 1),
				artifact(root, "work/runtime", "recent-b", 100, 0),
			];
			const result = pruneMaligatorCache({
				cacheRoot: root,
				maxBytes: 500,
				minAgeMs: 0,
				nowMs: pruneNowMs,
			});
			expect(result.removed.map((entry) => entry.path)).toEqual([compiler[0]]);
			for (const target of rust) expect(existsSync(target)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("prunes runtime actions and their blobs before older Rust library actions", () => {
		const root = cacheRoot();
		const actions = (stage: string, idleMs: number) =>
			Array.from({ length: 9 }, (_, index) =>
				publishedAction(root, stage, index, index === 0 ? idleMs : DAY),
			);
		const rust = actions("rust-library", 20 * DAY);
		const [oldestRuntime] = actions("runtime-object", 10 * DAY);
		const { manifest, blob } = oldestRuntime!;
		const bytes = statSync(manifest).size + statSync(blob).size;

		const result = pruneMaligatorCache({
			cacheRoot: root,
			maxBytes: inspectMaligatorCache(root).totalBytes - bytes,
			nowMs: pruneNowMs,
		});

		expect(result.removed.map((entry) => entry.path)).toEqual([manifest, blob]);
		for (const action of rust) {
			expect(existsSync(action.manifest)).toBe(true);
			expect(existsSync(action.blob)).toBe(true);
		}
	});

	it("warns and continues when the cache lease cannot be written", () => {
		const root = cacheRoot();
		writeFileSync(path.join(root, ".leases"), "not a directory\n");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const lease = createCacheLease("build", root);
			expect(lease.path).toBeUndefined();
			expect(stderr).toHaveBeenCalledWith(
				expect.stringContaining("continuing without cache coordination"),
			);
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining("MALIGATOR_CACHE_DIR"));
			lease.release();
		} finally {
			stderr.mockRestore();
		}
	});

	it("releases progress leases on hosts with numeric interval handles", () => {
		const root = cacheRoot();
		const setIntervalSpy = vi
			.spyOn(globalThis, "setInterval")
			.mockReturnValue(1 as never);
		const clearIntervalSpy = vi
			.spyOn(globalThis, "clearInterval")
			.mockImplementation(() => {});
		try {
			const progress = new CommandProgress("test", {
				cacheRoot: root,
				quiet: true,
			});
			expect(inspectMaligatorCache(root).activeLeases).toBe(1);
			progress.complete();
			expect(inspectMaligatorCache(root).activeLeases).toBe(0);
			expect(clearIntervalSpy).toHaveBeenCalledWith(1);
		} finally {
			setIntervalSpy.mockRestore();
			clearIntervalSpy.mockRestore();
		}
	});

	it("releases progress leases when a command completes or fails", () => {
		for (const outcome of ["complete", "failed"] as const) {
			const root = cacheRoot();
			const progress = new CommandProgress("test", {
				cacheRoot: root,
				quiet: true,
			});
			expect(inspectMaligatorCache(root).activeLeases).toBe(1);
			progress[outcome]();
			expect(inspectMaligatorCache(root).activeLeases).toBe(0);
		}
	});

	it("rejects a reused live pid after its lease heartbeat expires", () => {
		const root = cacheRoot();
		const lease = createCacheLease("build", root);
		if (lease.path === undefined) throw new Error("expected cache lease path");
		try {
			const stale = new Date(Date.now() - 11 * 60 * 1000);
			utimesSync(lease.path, stale, stale);
			expect(inspectMaligatorCache(root).activeLeases).toBe(0);
		} finally {
			lease.release();
		}
	});

	it("refuses to lease or inspect a cache root that is a file", () => {
		const root = path.join(cacheRoot(), "cache-file");
		writeFileSync(root, "not a directory\n");

		expect(() => createCacheLease("build", root)).toThrow("is a file, not a directory");
		expect(() => inspectMaligatorCache(root)).toThrow("is a file, not a directory");
	});

	it("clears every cache layout after commands release their leases", () => {
		const base = cacheRoot();
		const firstRoot = path.join(base, "v1");
		const first = artifact(firstRoot, "runtime", "first", 100, 10);
		const second = artifact(path.join(base, "v2"), "future", "second", 200, 10);
		const lease = createCacheLease("old-version", firstRoot);
		expect(() => clearAllMaligatorCaches(base)).toThrow(
			"Refusing to clear while 1 Maligator command is active",
		);
		lease.release();

		const result = clearAllMaligatorCaches(base);

		expect(result.root).toBe(base);
		expect(result.removedBytes).toBeGreaterThanOrEqual(300);
		expect(existsSync(first)).toBe(false);
		expect(existsSync(second)).toBe(false);
		expect(existsSync(base)).toBe(true);
	});

	it("keeps commands out while another process clears, and not after that one was killed", () => {
		const { root, environment } = defaultCacheRoot();
		const base = environment.MALIGATOR_CACHE_DIR!;
		vi.stubEnv("MALIGATOR_CACHE_DIR", base);
		const lockOf = (pid: number) => {
			const owner = `owner-${pid}-${bootTag()}-${crypto.randomUUID()}`;
			mkdirSync(path.join(base, ".clear-lock", owner), { recursive: true });
			return path.join(base, ".clear-lock", owner);
		};
		try {
			const alive = lockOf(process.ppid);
			expect(() => createCacheLease("build", root)).toThrow("cache clear is active");
			expect(maintainMaligatorCache({ cacheRoot: root })).toBeUndefined();
			expect(() => clearAllMaligatorCaches(base)).toThrow("already active");
			rmSync(alive, { recursive: true });

			lockOf(spawnSync(process.execPath, ["-e", ""]).pid);
			createCacheLease("build", root).release();
			clearAllMaligatorCaches(base);
			expect(readdirSync(base)).toEqual([]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("knows its own boot again after the clock was corrected, and no other boot", () => {
		const own = bootTag();
		expect(isCurrentBoot(own)).toBe(true);
		expect(isCurrentBoot("0".repeat(own.length))).toBe(false);
		const seconds = /^darwin(\d+)$/.exec(own)?.[1];
		if (seconds === undefined) return;
		expect(isCurrentBoot(`darwin${Number(seconds) + 2}`)).toBe(true);
		expect(isCurrentBoot(`darwin${Number(seconds) - 3600}`)).toBe(false);
	});
});
