import { spawnSync } from "node:child_process";
import type * as childProcess from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	artifactActionKey,
	artifactOutput,
	artifactProducer,
	materializeArtifact,
	publishArtifactAction,
	readArtifactAction,
	tryArtifactActionLock,
	withArtifactActionLock,
} from "../src/artifact-store.ts";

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

// Large enough that macOS publishes and restores the bytes as APFS clones.
const CLONED_BYTES = 8 * 1024 ** 2;

function cachedBytes(size: number): Buffer {
	return Buffer.alloc(size, "cached bytes ");
}

describe("layered artifact store", () => {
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

	it.each(["changed modification time", "restored modification time"])(
		"rejects same-size corruption and rebuilds with %s",
		(timestamps) => {
			const root = mkdtempSync(path.join(os.tmpdir(), "maligator-corrupt-"));
			const source = path.join(root, "source");
			writeFileSync(source, "good");
			const producer = artifactProducer("example", 1, "implementation");
			const action = artifactActionKey(producer, { input: "corrupt" });
			const published = publishArtifactAction(root, "example", producer, action, [
				{ name: "object", file: source },
			]);
			const blob = artifactOutput(published, "object").path;
			const beforeCorruption = statSync(blob);
			writeFileSync(blob, "evil");
			if (timestamps === "restored modification time") {
				utimesSync(blob, beforeCorruption.atime, beforeCorruption.mtime);
			}
			expect(readArtifactAction(root, "example", producer, action)).toBeUndefined();
			expect(existsSync(blob)).toBe(false);

			publishArtifactAction(root, "example", producer, action, [
				{ name: "object", file: source },
			]);
			const rebuilt = readArtifactAction(root, "example", producer, action);
			expect(rebuilt).toBeDefined();
			expect(readFileSync(artifactOutput(rebuilt!, "object").path, "utf8")).toBe("good");
		},
	);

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
