import { spawn, spawnSync } from "node:child_process";
import type * as childProcess from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import type * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ARTIFACT_STORE_DIRECTORY } from "../src/cache-management.ts";

const cloneFailure = vi.hoisted(() => ({ active: false }));

// A clone that fails after writing part of its destination, as an interrupted `cp -c` can.
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof childProcess>();
	const spawnSync = ((command: string, args: ReadonlyArray<string>, options: object) => {
		if (!cloneFailure.active || command !== "/bin/cp")
			return actual.spawnSync(command, args, options);
		writeFileSync(args.at(-1)!, "partial");
		return { pid: 0, output: [], stdout: "", stderr: "", status: 1, signal: null };
	}) as typeof actual.spawnSync;
	return { ...actual, spawnSync };
});

const fileCopy = vi.hoisted(() => ({
	beforeCopy: undefined as ((destination: string) => void) | undefined,
}));

// Lets a test act while a publication is still copying bytes into the store.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	const copyFileSync = ((source, destination, mode) => {
		fileCopy.beforeCopy?.(String(destination));
		actual.copyFileSync(source, destination, mode);
	}) as typeof actual.copyFileSync;
	return { ...actual, copyFileSync };
});

// Unit files share module graphs, so an earlier file may already hold the store bound to
// the real node:fs and node:child_process; reload it under this file's mocks.
vi.resetModules();
const {
	artifactActionKey,
	artifactOutput,
	artifactProducer,
	materializeArtifact,
	publishArtifactAction,
	readArtifactAction,
	tryArtifactActionLock,
	withArtifactActionLock,
} = await import("../src/artifact-store.ts");

// Large enough that macOS publishes and restores the bytes as APFS clones.
const CLONED_BYTES = 8 * 1024 ** 2;

function cachedBytes(size: number): Buffer {
	return Buffer.alloc(size, "cached bytes ");
}

const GOOD = "good bytes";
const pause = new Int32Array(new SharedArrayBuffer(4));

function waitSynchronously(ready: () => boolean, timeoutMs: number): void {
	const deadline = Date.now() + timeoutMs;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
		Atomics.wait(pause, 0, 0, 10);
	}
}

/** Publishes `GOOD` as the `object` output of the example action named by `input`. */
function publishExample(root: string, input: string) {
	const source = path.join(root, `${input}.source`);
	writeFileSync(source, GOOD);
	const producer = artifactProducer("example", 1, "implementation");
	const action = artifactActionKey(producer, { input });
	const publications = [{ name: "object", file: source }];
	const published = publishArtifactAction(
		root,
		"example",
		producer,
		action,
		publications,
	);
	return {
		source,
		blob: artifactOutput(published, "object").path,
		manifest: path.join(
			root,
			ARTIFACT_STORE_DIRECTORY,
			"actions",
			"example",
			producer,
			`${action}.json`,
		),
		read: () => readArtifactAction(root, "example", producer, action),
		republish: () =>
			publishArtifactAction(root, "example", producer, action, publications),
	};
}

/** What a later write, rename, removal or permission change to `file` would alter. */
function fileState(file: string) {
	const stats = lstatSync(file, { throwIfNoEntry: false });
	return (
		stats && {
			ino: stats.ino,
			mode: stats.mode,
			size: stats.size,
			ctimeMs: stats.ctimeMs,
		}
	);
}

function readOutput(action: ReturnType<typeof readArtifactAction>): string {
	expect(action).toBeDefined();
	return readFileSync(artifactOutput(action!, "object").path, "utf8");
}

const unprivileged = process.getuid?.() !== 0;

const blobDamage = [
	{
		damage: "a wrong length",
		apply: (blob: string) => writeFileSync(blob, `${GOOD} and more`),
	},
	{
		damage: "other bytes of the same length",
		apply: (blob: string) => writeFileSync(blob, "evil bytes"),
	},
	{
		damage: "other bytes of the same length and its old modification time",
		apply: (blob: string) => {
			const before = statSync(blob);
			writeFileSync(blob, "evil bytes");
			utimesSync(blob, before.atime, before.mtime);
		},
	},
	{ damage: "no file", apply: (blob: string) => rmSync(blob) },
	{
		damage: "a directory in its place",
		apply: (blob: string) => {
			rmSync(blob);
			mkdirSync(blob);
		},
	},
	// Root reads files regardless of their permissions.
	...(unprivileged
		? [{ damage: "no read permission", apply: (blob: string) => chmodSync(blob, 0) }]
		: []),
];

describe("layered artifact store", () => {
	it("refuses an over-budget private publication while restoring the previous action", () => {
		const privateDirectory = mkdtempSync(path.join(os.tmpdir(), "mal-private-store-"));
		vi.stubEnv("MAL_TEST_CACHE_ROOT", privateDirectory);
		vi.stubEnv("MAL_TEST_CACHE_MAX_BYTES", "2048");
		try {
			const root = path.join(privateDirectory, "cache");
			const file = path.join(privateDirectory, "source");
			const producer = artifactProducer("fixture", 1, "test");
			const first = artifactActionKey(producer, "first");
			const second = artifactActionKey(producer, "second");
			const payload = Buffer.alloc(1024, "a");
			const output = [{ name: "payload", file }];
			writeFileSync(file, payload);
			publishArtifactAction(root, "fixture", producer, first, output);
			writeFileSync(file, Buffer.alloc(payload.length, "b"));
			expect(() =>
				publishArtifactAction(root, "fixture", producer, second, output),
			).toThrow(/within its 2048-byte limit/);
			expect(readArtifactAction(root, "fixture", producer, second)).toBeUndefined();
			const cached = readArtifactAction(root, "fixture", producer, first);
			expect(cached).toBeDefined();
			expect(readFileSync(artifactOutput(cached!, "payload").path)).toEqual(payload);
		} finally {
			vi.unstubAllEnvs();
			rmSync(privateDirectory, { recursive: true, force: true });
		}
	});

	it.each([
		{ name: "small", size: 12 },
		{ name: "clone-sized", size: CLONED_BYTES },
	])(
		"publishes immutable blobs and materializes independent $name outputs",
		({ size }) => {
			const root = mkdtempSync(path.join(os.tmpdir(), "maligator-artifacts-"));
			try {
				const source = path.join(root, "source");
				writeFileSync(source, cachedBytes(size));
				chmodSync(source, 0o755);
				const producer = artifactProducer("example", 1, "implementation");
				const action = artifactActionKey(producer, { input: "same" });
				const published = publishArtifactAction(root, "example", producer, action, [
					{ name: "binary", file: source },
				]);
				const destination = path.join(root, "output", "binary");
				materializeArtifact(artifactOutput(published, "binary"), destination);
				expect(statSync(destination).mode & 0o777).toBe(0o755);
				writeFileSync(source, "mutated source");
				writeFileSync(destination, "mutated output");

				const restored = readArtifactAction(root, "example", producer, action);
				expect(restored).toBeDefined();
				expect(readFileSync(artifactOutput(restored!, "binary").path)).toEqual(
					cachedBytes(size),
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("gives an output materialized from an old blob a fresh modification time", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-artifact-times-"));
		try {
			const source = path.join(root, "source");
			writeFileSync(source, cachedBytes(CLONED_BYTES));
			const producer = artifactProducer("example", 1, "implementation");
			const action = artifactActionKey(producer, { input: "times" });
			const published = publishArtifactAction(root, "example", producer, action, [
				{ name: "binary", file: source },
			]);
			const longAgo = new Date("2020-01-01T00:00:00Z");
			utimesSync(artifactOutput(published, "binary").path, longAgo, longAgo);
			const startedAt = Date.now();
			const destination = path.join(root, "output", "binary");
			materializeArtifact(artifactOutput(published, "binary"), destination);

			expect(statSync(destination).mtimeMs).toBeGreaterThanOrEqual(startedAt - 1_000);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.runIf(process.platform === "darwin")("copies the bytes when cloning fails", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-artifact-clone-"));
		cloneFailure.active = true;
		try {
			const source = path.join(root, "source");
			writeFileSync(source, cachedBytes(CLONED_BYTES));
			const producer = artifactProducer("example", 1, "implementation");
			const action = artifactActionKey(producer, { input: "clone failure" });
			const published = publishArtifactAction(root, "example", producer, action, [
				{ name: "binary", file: source, mode: 0o755 },
			]);
			const destination = path.join(root, "output", "binary");
			materializeArtifact(artifactOutput(published, "binary"), destination);

			expect(readArtifactAction(root, "example", producer, action)).toBeDefined();
			expect(readFileSync(destination)).toEqual(cachedBytes(CLONED_BYTES));
			expect(statSync(destination).mode & 0o777).toBe(0o755);
		} finally {
			cloneFailure.active = false;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(blobDamage)(
		"misses a blob with $damage and leaves its path as it is",
		({ apply }) => {
			const root = mkdtempSync(path.join(os.tmpdir(), "maligator-damaged-blob-"));
			try {
				const example = publishExample(root, "damaged");
				apply(example.blob);
				const damaged = fileState(example.blob);

				expect(example.read()).toBeUndefined();
				expect(fileState(example.blob)).toEqual(damaged);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it.each(blobDamage)("republishing replaces a blob with $damage", ({ apply }) => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-repaired-blob-"));
		try {
			const example = publishExample(root, "repaired");
			apply(example.blob);

			example.republish();
			expect(readOutput(example.read())).toBe(GOOD);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("misses an unparsable manifest without touching it or its blob", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-damaged-manifest-"));
		try {
			const example = publishExample(root, "damaged");
			const manifest = readFileSync(example.manifest, "utf8");
			writeFileSync(example.manifest, manifest.slice(0, manifest.length / 2));
			const states = [fileState(example.manifest), fileState(example.blob)];

			expect(example.read()).toBeUndefined();
			expect([fileState(example.manifest), fileState(example.blob)]).toEqual(states);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a blob for its readers when another manifest records the wrong length", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-damaged-sibling-"));
		try {
			const healthy = publishExample(root, "healthy");
			const live = healthy.read();
			const damaged = publishExample(root, "damaged");
			const manifest = JSON.parse(readFileSync(damaged.manifest, "utf8")) as {
				outputs: Array<{ size: number }>;
			};
			manifest.outputs[0]!.size += 1;
			writeFileSync(damaged.manifest, JSON.stringify(manifest));

			expect(damaged.read()).toBeUndefined();
			expect(readOutput(live)).toBe(GOOD);
			expect(readOutput(healthy.read())).toBe(GOOD);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("replaces a damaged blob by rename, so a reader sees the old file or the new one", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-blob-rename-"));
		const example = publishExample(root, "renamed");
		writeFileSync(example.blob, "evil bytes");
		const opened = openSync(example.blob, "r");
		let duringCopy: string | undefined;
		fileCopy.beforeCopy = () => {
			duringCopy = readFileSync(example.blob, "utf8");
		};
		try {
			example.republish();
			const old = Buffer.alloc(GOOD.length);
			readSync(opened, old, 0, old.length, 0);

			expect(duringCopy).toBe("evil bytes");
			expect(old.toString()).toBe("evil bytes");
			expect(readFileSync(example.blob, "utf8")).toBe(GOOD);
		} finally {
			fileCopy.beforeCopy = undefined;
			closeSync(opened);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("writes a damaged blob once when another action publishes the same bytes meanwhile", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-blob-race-"));
		try {
			const first = publishExample(root, "first");
			writeFileSync(first.blob, "evil bytes");
			const waiting = path.join(root, "second-waiting");
			let second: Promise<[number | null]> | undefined;
			let stderr = "";
			let duringRepair: string | undefined;
			fileCopy.beforeCopy = () => {
				fileCopy.beforeCopy = undefined;
				const child = spawn(
					process.execPath,
					[
						"--input-type=module",
						"--eval",
						`import { writeFileSync } from "node:fs";
						import { artifactActionKey, artifactProducer, publishArtifactAction } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "../src/artifact-store.ts")).href)};
						const [root, source, waiting, publisher] = process.argv.slice(1);
						const kill = process.kill;
						process.kill = (pid, signal) => {
							const alive = kill(pid, signal);
							if (pid === Number(publisher) && signal === 0) writeFileSync(waiting, "");
							return alive;
						};
						const producer = artifactProducer("example", 1, "implementation");
						const action = artifactActionKey(producer, { input: "second" });
						publishArtifactAction(root, "example", producer, action, [{ name: "object", file: source }]);`,
						root,
						first.source,
						waiting,
						String(process.pid),
					],
					{ stdio: ["ignore", "ignore", "pipe"] },
				);
				child.stderr.on("data", (chunk) => (stderr += chunk));
				second = once(child, "exit") as Promise<[number | null]>;
				waitSynchronously(() => existsSync(waiting), 5_000);
				duringRepair = readFileSync(first.blob, "utf8");
			};
			first.republish();
			const repaired = statSync(first.blob).ino;
			const [status] = await second!;

			expect(status, stderr).toBe(0);
			expect(duringRepair).toBe("evil bytes");
			expect(statSync(first.blob).ino).toBe(repaired);
			expect(readOutput(first.read())).toBe(GOOD);
		} finally {
			fileCopy.beforeCopy = undefined;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		{
			name: "empty",
			bytes: new Uint8Array(),
			digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		},
		{
			name: "all byte values",
			bytes: Uint8Array.from({ length: 256 }, (_, index) => index),
			digest: "40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880",
		},
	])("preserves the SHA-256 identity of $name files", ({ name, bytes, digest }) => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-binary-artifacts-"));
		try {
			const source = path.join(root, "source");
			writeFileSync(source, bytes);
			const producer = artifactProducer("example", 1, "implementation");
			const action = artifactActionKey(producer, { input: name });
			const published = publishArtifactAction(root, "example", producer, action, [
				{ name: "binary", file: source },
			]);
			const output = artifactOutput(published, "binary");
			expect(output.digest).toBe(digest);
			expect(output.size).toBe(bytes.byteLength);
			expect([...readFileSync(output.path)]).toEqual([...bytes]);
			const restored = readArtifactAction(root, "example", producer, action);
			expect(restored).toBeDefined();
			expect(artifactOutput(restored!, "binary").digest).toBe(digest);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("takes over a publication lock whose owner process died", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-lock-"));
		try {
			const producer = artifactProducer("example", 1, "implementation");
			const action = artifactActionKey(producer, "input");
			const abandon = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					`import { withArtifactActionLock } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "../src/artifact-store.ts")).href)};
					const [root, producer, action] = process.argv.slice(1);
					withArtifactActionLock(root, "example", producer, action, () => process.exit(0));`,
					root,
					producer,
					action,
				],
				{ encoding: "utf8" },
			);
			expect(abandon.status, abandon.stderr).toBe(0);
			expect(
				withArtifactActionLock(root, "example", producer, action, () => 42, 2_000),
			).toBe(42);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("leaves an action lock to the live process that holds it", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-lock-"));
		try {
			const producer = artifactProducer("example", 1, "implementation");
			const action = artifactActionKey(producer, "input");
			const release = tryArtifactActionLock(root, "example", producer, action);
			expect(release).toBeDefined();
			expect(tryArtifactActionLock(root, "example", producer, action)).toBeUndefined();
			release!();
			const reacquired = tryArtifactActionLock(root, "example", producer, action);
			expect(reacquired).toBeDefined();
			reacquired!();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("canonicalizes object key ordering", () => {
		const producer = artifactProducer("example", 1, "implementation");
		expect(artifactActionKey(producer, { a: 1, b: 2 })).toBe(
			artifactActionKey(producer, { b: 2, a: 1 }),
		);
	});
});
