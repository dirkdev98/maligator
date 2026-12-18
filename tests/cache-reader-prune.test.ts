import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import {
	artifactActionKey,
	artifactOutput,
	artifactProducer,
	publishArtifactAction,
	readArtifactAction,
} from "../src/artifact-store.ts";
import {
	ARTIFACT_STORE_DIRECTORY,
	maintainMaligatorCache,
	pruneMaligatorCache,
} from "../src/cache-management.ts";

const source = (module: string) =>
	JSON.stringify(new URL(`../src/${module}.ts`, import.meta.url).href);
const frontend = `
	import { compileBuildFrontend } from ${source("build-frontend-cache")};
	import { resolveBuildConfig } from ${source("build-config")};
	import { frontendDigest } from ${source("frontend-cache")};
	import { stripCompactTypes } from ${source("compiler/frontend/compact-type-strip")};
	const [cacheDirectory, entrypoint] = process.argv.slice(1);
	const compile = (stripperIdentity = "cache-reader-fixture") =>
		compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity,
			cacheDirectory,
		});
`;

it.each(["prune", "maintenance"] as const)(
	"keeps looked-up frontend files and blobs until their reader exits during %s",
	async (kind) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-cache-reader-"));
		const cacheRoot = path.join(directory, "cache");
		const entrypoint = path.join(directory, "entry.mjs");
		const env = {
			...process.env,
			MALIGATOR_CACHE_DIR: path.join(directory, "compiler"),
			MALIGATOR_CACHE_MAINTENANCE: "off",
		};
		const childOptions = { cwd: directory, env };
		const args = ["--input-type=module", "--eval"];
		writeFileSync(entrypoint, "console.log('cached wire');\n");
		try {
			const published = spawnSync(
				process.execPath,
				[
					...args,
					`${frontend}
					import { writeFileSync, utimesSync } from "node:fs";
					import * as path from "node:path";
					import {
						artifactActionKey, artifactProducer, publishArtifactAction,
					} from ${source("artifact-store")};
					const cold = compile();
					const wire = cold.runtimeArtifacts[0];
					const producer = artifactProducer("reader", 1, "fixture");
					const key = artifactActionKey(producer, "original");
					const file = path.join(process.cwd(), "blob-input");
					writeFileSync(file, "cached blob");
					const blob = publishArtifactAction(cacheDirectory, "reader", producer, key, [
						{ name: "blob", file },
					]).outputs[0];
					const store = path.dirname(path.dirname(path.dirname(path.dirname(blob.path))));
					const future = new Date(Date.now() + 60 * 60 * 1000);
					for (let i = 0; i < 12; i++) {
						writeFileSync(file, "filler " + i);
						const action = artifactActionKey(producer, i);
						publishArtifactAction(cacheDirectory, "reader", producer, action, [
							{ name: "blob", file },
						]);
						const manifest = path.join(store, "actions", "reader", producer, action + ".json");
						utimesSync(manifest, future, future);
					}
					console.log(JSON.stringify({ wire, blob, producer, key }));`,
					cacheRoot,
					entrypoint,
				],
				{ ...childOptions, encoding: "utf8", timeout: 30_000 },
			);
			expect(published.status, published.stderr).toBe(0);
			const { wire, blob, producer, key } = JSON.parse(published.stdout) as {
				wire: { path: string; digest: string };
				blob: { path: string };
				producer: string;
				key: string;
			};
			const future = new Date(Date.now() + 60 * 60 * 1000);
			// Enough recent siblings that the wire is eligible even with the retention floor.
			for (let index = 0; index < 600; index++) {
				const file = path.join(path.dirname(wire.path), `filler-${index}`);
				writeFileSync(file, "filler");
				utimesSync(file, future, future);
			}
			const nowMs = Date.now() + 2 * 24 * 60 * 60 * 1000;
			const options = { cacheRoot, maxBytes: 1, minAgeMs: 0, protectMs: 0, nowMs };
			const paths = [wire.path, blob.path];
			const preview = pruneMaligatorCache({ ...options, dryRun: true });
			expect(preview.removed.map((entry) => entry.path)).toEqual(
				expect.arrayContaining(paths),
			);

			const reader = spawn(
				process.execPath,
				[
					...args,
					`${frontend}
					import { readFileSync } from "node:fs";
					import { once } from "node:events";
					import { artifactOutput, readArtifactAction } from ${source("artifact-store")};
					const [producer, key] = process.argv.slice(3);
					const action = readArtifactAction(cacheDirectory, "reader", producer, key);
					const cached = compile();
					if (action === undefined || cached.cache !== "hit") throw new Error("expected cache hits");
					console.log("ready");
					const parentClosed = once(process.stdin, "end");
					await once(process.stdin, "data");
					console.log(JSON.stringify({
						wire: frontendDigest(cached.wire),
						blob: readFileSync(artifactOutput(action, "blob").path, "utf8"),
						cache: cached.cache,
					}));
					await parentClosed;`,
					cacheRoot,
					entrypoint,
					producer,
					key,
				],
				childOptions,
			);
			const closed = once(reader, "close");
			let stderr = "";
			reader.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			const lines = createInterface({ input: reader.stdout })[Symbol.asyncIterator]();
			try {
				expect((await lines.next()).value, stderr).toBe("ready");
				const pruned =
					kind === "prune"
						? pruneMaligatorCache(options)
						: maintainMaligatorCache({
								cacheRoot,
								nowMs,
								freeBytes: 10 ** 11,
								environment: { MALIGATOR_CACHE_MAX_GB: "0.000000001" },
							})?.pruned;
				expect(pruned?.removed.length).toBeGreaterThan(0);
				expect(paths.filter(existsSync)).toEqual(paths);
				reader.stdin.write("consume\n");
				const result = (await lines.next()).value;
				expect(JSON.parse(result!)).toEqual({
					wire: wire.digest,
					blob: "cached blob",
					cache: "hit",
				});
				if (kind === "maintenance") {
					reader.kill("SIGKILL");
					expect((await closed)[1], stderr).toBe("SIGKILL");
				} else {
					reader.stdin.end();
					expect((await closed)[0], stderr).toBe(0);
				}
			} finally {
				if (reader.exitCode === null && reader.signalCode === null) reader.kill();
				await closed;
			}
			const reclaimed = pruneMaligatorCache(options);
			expect(reclaimed.removed.map((entry) => entry.path)).toEqual(
				expect.arrayContaining(paths),
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("keeps other frontend entries valid when one publication encounters a transient read error", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-frontend-retry-"));
	const entrypoint = path.join(directory, "entry.mjs");
	writeFileSync(entrypoint, "console.log('shared frontend');\n");
	try {
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`${frontend}
				import fs from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				const first = compile();
				const file = first.runtimeArtifacts[0].path;
				const open = fs.openSync;
				let transientError = false;
				fs.openSync = (name, flags, ...rest) => {
					if (name === file && !transientError) {
						transientError = true;
						throw Object.assign(new Error("temporary read failure"), { code: "EIO" });
					}
					return open(name, flags, ...rest);
				};
				syncBuiltinESMExports();
				compile("other frontend");
				fs.openSync = open;
				syncBuiltinESMExports();
				console.log(JSON.stringify({ transientError, firstEntry: compile().cache }));`,
				path.join(directory, "cache"),
				entrypoint,
			],
			{
				cwd: directory,
				env: {
					...process.env,
					MALIGATOR_CACHE_DIR: path.join(directory, "compiler"),
					MALIGATOR_CACHE_MAINTENANCE: "off",
				},
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			transientError: true,
			firstEntry: "hit",
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([
	{ sweep: "prune", exit: "normally" },
	{ sweep: "maintenance", exit: "normally" },
	{ sweep: "maintenance", exit: "by SIGKILL" },
])(
	"keeps a new action after $sweep inventories its actions and the publisher exits $exit",
	({ sweep, exit }) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-cache-publication-"));
		try {
			const result = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					`
				import fs from "node:fs";
				import * as path from "node:path";
				import { spawnSync } from "node:child_process";
				import { syncBuiltinESMExports } from "node:module";
				import { artifactActionKey, artifactOutput, artifactProducer, readArtifactAction } from ${source("artifact-store")};
				import { ARTIFACT_STORE_DIRECTORY, maintainMaligatorCache, pruneMaligatorCache } from ${source("cache-management")};
				const root = path.resolve("cache");
				const producer = artifactProducer("fixture", 1, "test");
				const first = artifactActionKey(producer, "first");
				const second = artifactActionKey(producer, "second");
				fs.writeFileSync("payload", "shared data");
				const publish = (action, killAfterRename = false) => {
					const result = spawnSync(process.execPath, ["--input-type=module", "--eval", \`
						import fs from "node:fs";
						import { syncBuiltinESMExports } from "node:module";
						import { publishArtifactAction } from ${source("artifact-store")};
						const [root, producer, action, killAfterRename] = process.argv.slice(1);
						if (killAfterRename === "true") {
							const rename = fs.renameSync;
							fs.renameSync = (from, to) => {
								rename(from, to);
								if (to.endsWith(action + ".json")) process.kill(process.pid, "SIGKILL");
							};
							syncBuiltinESMExports();
						}
						publishArtifactAction(root, "fixture", producer, action, [{ name: "payload", file: "payload" }]);
					\`, root, producer, action, String(killAfterRename)], { encoding: "utf8", timeout: 5000 });
					if (killAfterRename ? result.signal !== "SIGKILL" : result.status !== 0)
						throw new Error(result.stderr || String(result.error));
				};
				publish(first);
				const store = path.join(root, ARTIFACT_STORE_DIRECTORY);
				fs.unlinkSync(path.join(store, "actions", "fixture", producer, first + ".json"));
				const readdir = fs.readdirSync;
				fs.readdirSync = (file, ...args) => {
					if (file === path.join(store, "blobs", "sha256")) {
						fs.readdirSync = readdir;
						syncBuiltinESMExports();
						publish(second, process.argv[2] === "by SIGKILL");
					}
					return readdir(file, ...args);
				};
				syncBuiltinESMExports();
				const nowMs = Date.now() + 2 * 60 * 60 * 1000;
				if (process.argv[1] === "prune")
					pruneMaligatorCache({ cacheRoot: root, maxBytes: 0, protectMs: 0, nowMs });
				else
					maintainMaligatorCache({ cacheRoot: root, nowMs, freeBytes: 10 ** 11,
						environment: { MALIGATOR_CACHE_MAX_GB: "0.000000001" } });
				const restored = readArtifactAction(root, "fixture", producer, second);
				if (restored !== undefined)
					console.log(fs.readFileSync(artifactOutput(restored, "payload").path, "utf8"));
				`,
					sweep,
					exit,
				],
				{
					cwd: directory,
					env: { ...process.env, MALIGATOR_CACHE_MAINTENANCE: "off" },
					encoding: "utf8",
					timeout: 15_000,
				},
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim()).toBe("shared data");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("reclaims an interrupted publication without disturbing a reader", async () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-cache-killed-publisher-"));
	const root = path.join(directory, "cache");
	const producer = artifactProducer("fixture", 1, "test");
	const first = artifactActionKey(producer, "reader");
	const second = artifactActionKey(producer, "publisher");
	const manifestFile = (action: string) =>
		path.join(
			root,
			ARTIFACT_STORE_DIRECTORY,
			"actions",
			"fixture",
			producer,
			`${action}.json`,
		);
	try {
		const payload = path.join(directory, "payload");
		writeFileSync(payload, "reader data");
		publishArtifactAction(root, "fixture", producer, first, [
			{ name: "payload", file: payload },
		]);
		const reader = readArtifactAction(root, "fixture", producer, first);
		expect(reader).toBeDefined();
		unlinkSync(manifestFile(first));
		writeFileSync(payload, "publication in progress");
		const publisher = spawn(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
			import fs from "node:fs";
			import { syncBuiltinESMExports } from "node:module";
			import { publishArtifactAction } from ${source("artifact-store")};
			const [root, producer, action, manifest, file] = process.argv.slice(1);
			const rename = fs.renameSync;
			fs.renameSync = (from, to) => {
				if (to === manifest) {
					fs.writeSync(1, from + "\\n");
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
				}
				rename(from, to);
			};
			syncBuiltinESMExports();
			publishArtifactAction(root, "fixture", producer, action, [{ name: "payload", file }]);`,
				root,
				producer,
				second,
				manifestFile(second),
				payload,
			],
			{ env: { ...process.env, MALIGATOR_CACHE_MAINTENANCE: "off" } },
		);
		const closed = once(publisher, "close");
		let stderr = "";
		publisher.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const lines = createInterface({ input: publisher.stdout })[Symbol.asyncIterator]();
		try {
			const temporary = (await lines.next()).value;
			expect(temporary, stderr).toBeDefined();
			const pressure = {
				cacheRoot: root,
				maxBytes: 0,
				protectMs: 0,
				nowMs: Date.now() + 120_000,
			};
			pruneMaligatorCache(pressure);
			expect(existsSync(temporary!)).toBe(true);
			publisher.kill("SIGKILL");
			expect((await closed)[1]).toBe("SIGKILL");
			maintainMaligatorCache({ cacheRoot: root, freeBytes: 10 ** 11 });
			expect(existsSync(temporary!)).toBe(false);
			expect(readArtifactAction(root, "fixture", producer, second)).toBeUndefined();
			expect(readFileSync(artifactOutput(reader!, "payload").path, "utf8")).toBe(
				"reader data",
			);
		} finally {
			if (publisher.exitCode === null && publisher.signalCode === null)
				publisher.kill("SIGKILL");
			await closed;
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("reclaims superseded generation outputs while a live generation still uses a shared blob", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-cache-generation-"));
	try {
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
			import fs from "node:fs";
			import * as path from "node:path";
			import { artifactActionKey, artifactProducer, publishArtifactAction } from ${source("artifact-store")};
			import { ARTIFACT_STORE_DIRECTORY, createCacheArtifactScope, pruneMaligatorCache, releaseCacheArtifactScope, withCacheArtifactScope } from ${source("cache-management")};
			const root = path.resolve("cache");
			const producer = artifactProducer("fixture", 1, "test");
			const store = path.join(root, ARTIFACT_STORE_DIRECTORY);
			const publish = (name) => {
				const pin = createCacheArtifactScope(root);
				const key = artifactActionKey(producer, name);
				fs.writeFileSync("current", name);
				const { outputs } = withCacheArtifactScope(pin, () => publishArtifactAction(root, "fixture", producer, key, [
					{ name: "current", file: "current" },
					{ name: "shared", file: "shared" },
				]));
				fs.unlinkSync(path.join(store, "actions", "fixture", producer, key + ".json"));
				return { pin, current: outputs[0].path, shared: outputs[1].path };
			};
			fs.writeFileSync("shared", "shared data");
			const sweep = () => pruneMaligatorCache({ cacheRoot: root, maxBytes: 0, protectMs: 0, nowMs: Date.now() + 60_000 });
			let active = publish("generation 0");
			for (let index = 1; index <= 24; index++) {
				const next = publish("generation " + index);
				sweep();
				if (!fs.existsSync(active.current)) throw new Error("removed live generation");
				releaseCacheArtifactScope(active.pin);
				sweep();
				if (fs.existsSync(active.current)) throw new Error("kept superseded generation");
				if (fs.readFileSync(next.shared, "utf8") !== "shared data") throw new Error("lost shared edge");
				active = next;
			}
			console.log(fs.readFileSync(active.current, "utf8"));
			releaseCacheArtifactScope(active.pin);
			sweep();
			if (fs.existsSync(active.shared) || fs.existsSync(active.current)) throw new Error("kept released outputs");
			`,
			],
			{
				cwd: directory,
				env: { ...process.env, MALIGATOR_CACHE_MAINTENANCE: "off" },
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("generation 24");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("keeps a worker's borrowed paths until the owner discards its unfinished result", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-cache-borrowed-pins-"));
	try {
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
			import assert from "node:assert/strict";
			import fs from "node:fs";
			import * as path from "node:path";
			import { artifactActionKey, artifactOutput, artifactProducer, publishArtifactAction } from ${source("artifact-store")};
			import { ARTIFACT_STORE_DIRECTORY, createCacheArtifactScope, pruneMaligatorCache, releaseCacheArtifactScope,
				settleCacheArtifactScopeTransfer, transferCacheArtifactScope, withCacheArtifactScope, withTransferredCacheArtifactScope } from ${source("cache-management")};
			const root = path.resolve("cache");
			const producer = artifactProducer("fixture", 1, "test");
			const publish = (name) => {
				const key = artifactActionKey(producer, name);
				fs.writeFileSync("source", name);
				const action = publishArtifactAction(root, "fixture", producer, key, [{ name: "payload", file: "source" }]);
				fs.unlinkSync(path.join(root, ARTIFACT_STORE_DIRECTORY, "actions", "fixture", producer, key + ".json"));
				return artifactOutput(action, "payload").path;
			};
			const first = createCacheArtifactScope(root);
			const second = createCacheArtifactScope(root);
			const previous = withCacheArtifactScope(first, () => publish("previous"));
			const borrowed = transferCacheArtifactScope(second);
			releaseCacheArtifactScope(first);
			const sweep = () => pruneMaligatorCache({ cacheRoot: root, maxBytes: 0, protectMs: 0, nowMs: Date.now() + 60_000 });
			sweep();
			assert.equal(fs.readFileSync(previous, "utf8"), "previous");
			let staged;
			assert.throws(() => withTransferredCacheArtifactScope(borrowed, () => {
				staged = publish("unfinished");
				throw new Error("compiler request interrupted");
			}), /compiler request interrupted/);
			settleCacheArtifactScopeTransfer(second, undefined);
			releaseCacheArtifactScope(second);
			sweep();
			assert.equal(fs.existsSync(previous), false);
			assert.equal(fs.existsSync(staged), false);
		`,
			],
			{
				cwd: directory,
				env: { ...process.env, MALIGATOR_CACHE_MAINTENANCE: "off" },
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		expect(result.status, result.stderr).toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
