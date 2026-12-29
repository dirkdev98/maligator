import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cli } from "../../bench/poc/scaling/harness.ts";
import {
	estimateCacheBytes,
	inspectMaligatorCache,
	pruneMaligatorCache,
} from "../../src/cache-management.ts";
import type { CachePruneOptions } from "../../src/cache-management.ts";
import type { StoreFault } from "../../src/store/store.ts";
import type { Project } from "./support.ts";
import {
	bucketFile,
	buildsNative,
	preparedPack,
	removeProjects,
	sourceProject,
	stopped,
	withSharedZigCache,
} from "./support.ts";

afterAll(removeProjects);

const environment: NodeJS.ProcessEnv = {
	...process.env,
	MALIGATOR_CACHE_MAINTENANCE: "off",
};
const fixture = () =>
	sourceProject({
		"main.js":
			'import { double } from "./left.js";\nimport { square } from "./right.js";\nconsole.log(double(2), square(3));\n',
		"left.js": "export function double(n) { return n * 2; }\n",
		"right.js": "export function square(n) { return n * n; }\n",
	});

const label = "A label stored in the built image.\n".repeat(200);
const embeddedProject = () =>
	sourceProject({
		"main.js": `import { embedFile } from "maligator:assets";
import { serveAsset } from "maligator:http";
const read = serveAsset(embedFile("./label.txt"));
console.log(read(new Request("http://localhost/")));
`,
		"label.txt": label,
	});

interface BuildTrace {
	counters: { portableEmissions: number };
	families: ReadonlyArray<{ id: string; action: string }>;
}

function buildArgs(project: Project, extra: ReadonlyArray<string>): Array<string> {
	return [
		cli,
		"build",
		project.graph.entry,
		"-o",
		project.output,
		"--product",
		"portable",
		"--workers",
		"2",
		"--store",
		project.store,
		"--trace",
		path.join(project.root, "trace.json"),
		...extra,
	];
}

function runBuild(
	project: Project,
	extra: ReadonlyArray<string> = [],
	env = environment,
) {
	const result = spawnSync(process.execPath, buildArgs(project, extra), {
		env,
		encoding: "utf8",
	});
	const trace = JSON.parse(
		readFileSync(path.join(project.root, "trace.json"), "utf8"),
	) as BuildTrace;
	return { ...result, trace };
}

function build(project: Project, extra: ReadonlyArray<string> = []): BuildTrace {
	const result = runBuild(project, extra);
	expect(result.status, result.stderr).toBe(0);
	return result.trace;
}

function coldImage(project: Project): Buffer {
	const cold = {
		...project,
		store: path.join(project.root, "fresh-store"),
		output: path.join(project.root, "out", "fresh"),
	};
	build(cold);
	return readFileSync(cold.output);
}

function prune(project: Project, options: CachePruneOptions = {}) {
	return pruneMaligatorCache({
		cacheRoot: project.store,
		maxBytes: 0,
		minAgeMs: 0,
		...options,
	});
}

function removeArchives(store: string): void {
	rmSync(path.join(store, "segments"), { recursive: true });
}

const canStop = process.platform !== "win32";

async function withStoppedProcess(
	child: ChildProcess,
	check: (result: Promise<[number | null, NodeJS.Signals | null]>) => Promise<void>,
): Promise<void> {
	const result = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
	try {
		await stopped(child, 15_000);
		await check(result);
	} finally {
		child.kill("SIGKILL");
		await result;
	}
}

function startPausedBuild(project: Project): ChildProcess {
	return spawn(process.execPath, buildArgs(project, ["--fault", "stop-before-publish"]), {
		env: environment,
		stdio: "ignore",
	});
}

function startPausedAssetCollection(project: Project, fault?: StoreFault): ChildProcess {
	const fromSource = (file: string) =>
		JSON.stringify(new URL(`../../src/${file}`, import.meta.url).href);
	return spawn(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`import { collectEmbeddedAssets } from ${fromSource("assets.ts")};
			import { encodeAssetTable } from ${fromSource("driver/assets.ts")};
			import { Store } from ${fromSource("store/store.ts")};
			const [root, path, fault] = process.argv.slice(1);
			const store = new Store(root, { pinBuild: true, fault });
			try {
				const assets = collectEmbeddedAssets(
					[{ kind: "file", name: "label", path, served: true }],
					{ store, producer: "test" },
					true,
				);
				process.kill(process.pid, "SIGSTOP");
				encodeAssetTable(assets);
			} finally {
				store.releasePins();
			}`,
			project.store,
			path.join(project.graph.root, "label.txt"),
			...(fault === undefined ? [] : [fault]),
		],
		{ stdio: "ignore" },
	);
}

test("publishing an embedded asset adds its snapshot to the store's measured growth", () => {
	const project = embeddedProject();
	prune(project);
	build(project);
	const inventory = inspectMaligatorCache(project.store);
	expect(
		inventory.entries.some(
			(entry) =>
				entry.family === "compiler-store/blobs" &&
				readFileSync(entry.path, "utf8") === label,
		),
	).toBe(true);
	expect(estimateCacheBytes(project.store)).toBe(inventory.managedBytes);
});

test("a rebuild that replaces its records adds only what the store grew by", () => {
	const project = fixture();
	prune(project);
	build(project);
	writeFileSync(
		path.join(project.graph.root, "left.js"),
		"export function double(n) { return n * 3; }\n",
	);
	build(project);
	expect(estimateCacheBytes(project.store)).toBe(
		inspectMaligatorCache(project.store).managedBytes,
	);
});

test("rebuilds the same image after pruning its embedded asset", () => {
	const project = embeddedProject();
	build(project);
	const original = readFileSync(project.output);
	expect(prune(project).totalBytes).toBe(0);
	rmSync(project.output);
	build(project);
	expect(readFileSync(project.output)).toEqual(original);
});

test.skipIf(!canStop)(
	"prune keeps selected assets until the image reads them",
	async () => {
		const project = embeddedProject();
		const child = startPausedAssetCollection(project);
		await withStoppedProcess(child, async (result) => {
			const payloads = inspectMaligatorCache(project.store).entries.filter(
				(entry) => entry.family === "compiler-store/blobs",
			);
			// The snapshot and at least one compressed copy of it.
			expect(payloads.length).toBeGreaterThan(1);
			const retained = prune(project).entries;
			expect(retained).toEqual(expect.arrayContaining(payloads));
			child.kill("SIGCONT");
			expect(await result).toEqual([0, null]);
		});
	},
);

test.skipIf(!canStop)(
	"maintenance reclaims the staging bytes of a killed asset writer",
	async () => {
		const project = embeddedProject();
		const child = startPausedAssetCollection(project, "stop-in-blob-write");
		const options = {
			nowMs: Date.now() + 60 * 60_000,
			maxBytes: Number.MAX_SAFE_INTEGER,
		};
		await withStoppedProcess(child, async (result) => {
			const temporary = inspectMaligatorCache(project.store).entries.find(
				(entry) => entry.family === "compiler-store/tmp",
			);
			expect(temporary?.bytes).toBeGreaterThan(0);
			expect(prune(project, options).entries).toContainEqual(temporary);
			child.kill("SIGKILL");
			expect(await result).toEqual([null, "SIGKILL"]);
			expect(prune(project, options).removed).toContainEqual(temporary);
		});
	},
);

test("pruning to a size target evicts the least recently used archive and re-emits its producers", () => {
	const project = fixture();
	const first = build(project);
	const archive = bucketFile(project.store, "left.js");
	const rightArchive = bucketFile(project.store, "right.js");
	const inventory = inspectMaligatorCache(project.store);
	const victim = inventory.entries.find((entry) => entry.path === archive)!;
	const now = Date.now() + 10_000;
	for (const entry of inventory.entries) {
		const lastUsed = entry.path === archive ? now - 2_000 : now - 1_000;
		utimesSync(entry.path, new Date(lastUsed), new Date(lastUsed));
	}
	const options = { nowMs: now, maxBytes: inventory.totalBytes - victim.bytes };
	expect(
		prune(project, { ...options, dryRun: true }).removed.map((entry) => entry.path),
	).toEqual([archive]);
	expect(existsSync(archive)).toBe(true);
	expect(prune(project, options).removed.map((entry) => entry.path)).toEqual([archive]);
	expect(existsSync(rightArchive)).toBe(true);
	// A published image is independently reusable. Remove it to require assembly again.
	rmSync(project.output);
	const relink = build(project);
	const producers = first.families
		.filter((family) => family.id.startsWith("left.js#"))
		.map((family) => family.id);
	expect(producers.length).toBeGreaterThan(0);
	expect(relink.counters.portableEmissions).toBe(producers.length);
	expect(
		relink.families
			.filter((family) => family.action === "emitted")
			.map((family) => family.id)
			.sort(),
	).toEqual(producers.sort());
	expect(readFileSync(project.output).equals(coldImage(project))).toBe(true);
});

describe.each([
	["JSON", 'import value from "./value.json" with { type: "json" };'],
	["text", 'import value from "./value.json" with { type: "text" };'],
	["bytes", 'import value from "./value.json" with { type: "bytes" };'],
	["process", 'import { execution as value } from "maligator:process";'],
])("a %s module whose archive was evicted", (_kind, statement) => {
	const program = (prefix: string) =>
		`${statement}\nconsole.log("${prefix}", JSON.stringify(value));\n`;
	const evicted = () => {
		const project = sourceProject({
			"main.js": program("first"),
			"value.json": '{ "answer": 42 }\n',
		});
		build(project);
		removeArchives(project.store);
		return project;
	};

	test("is made again for a build that edits its importer", () => {
		const project = evicted();
		writeFileSync(project.graph.entry, program("second"));
		build(project);
		expect(readFileSync(project.output).equals(coldImage(project))).toBe(true);
	});

	test("is made again for a build that only misses its image", () => {
		const project = evicted();
		const original = readFileSync(project.output);
		rmSync(project.output);
		build(project);
		expect(readFileSync(project.output).equals(original)).toBe(true);
	});
});

describe.skipIf(!buildsNative)("an FFI module whose archive was evicted", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);
	const program = (prefix: string) =>
		`import { reading } from "maligator:ffi/readings";\nconsole.log("${prefix}", reading());\n`;
	const evicted = () => {
		const { graph, root } = sourceProject({
			"main.js": program("first"),
			"readings.ffi.ts": 'export default { headers: ["reading.h"] };\n',
			"reading.h": "int reading(void);\n",
			"reading.c": "int reading(void) { return 42; }\n",
			"maligator.build.ts": `export default {
	entry: "main.js",
	engine: { eval: false, realms: false },
	ffi: { readings: { contract: "readings.ffi.ts", find: { includeDirs: ["."], sources: ["reading.c"] } } },
};\n`,
		});
		const cache = path.join(root, "cache");
		const env = {
			...withSharedZigCache(environment),
			MALIGATOR_CACHE_DIR: cache,
			MALIGATOR_RUNTIME_PACK: pack,
		};
		const product = () => {
			const built = spawnSync(
				process.execPath,
				[path.resolve(import.meta.dirname, "../../src/index.ts"), "build"],
				{ cwd: graph.root, env, encoding: "utf8" },
			);
			expect(built.status, built.stderr).toBe(0);
			return built.stdout.trim();
		};
		const executable = product();
		removeArchives(path.join(cache, "v1", "compiler-store"));
		return { entry: graph.entry, executable, product };
	};
	const output = (executable: string) =>
		spawnSync(executable, { encoding: "utf8" }).stdout;

	test("is made again for a build that edits its importer", () => {
		const { entry, product } = evicted();
		writeFileSync(entry, program("second"));
		expect(output(product())).toBe("second 42\n");
	});

	test("is made again for a build that only misses its executable", () => {
		const { executable, product } = evicted();
		rmSync(executable);
		expect(output(product())).toBe("first 42\n");
	});
});

test.skipIf(!canStop)(
	"prune keeps cached inputs and new helper segments used by a stopped build",
	async () => {
		const project = fixture();
		build(project);
		const previouslyStored = new Set(
			inspectMaligatorCache(project.store).entries.map((entry) => entry.path),
		);
		const reused = bucketFile(project.store, "right.js");
		writeFileSync(
			path.join(project.graph.root, "left.js"),
			"export function double(n) { return n * 3; }\n",
		);
		const child = startPausedBuild(project);
		await withStoppedProcess(child, async (result) => {
			const written = inspectMaligatorCache(project.store).entries.filter(
				(entry) =>
					entry.family === "compiler-store/segments" && !previouslyStored.has(entry.path),
			);
			expect(written.length).toBeGreaterThan(0);
			prune(project);
			for (const file of [reused, ...written.map((entry) => entry.path)])
				expect(existsSync(file), file).toBe(true);
			child.kill("SIGCONT");
			expect(await result).toEqual([0, null]);
		});
		expect(readFileSync(project.output).equals(coldImage(project))).toBe(true);
	},
);

test.skipIf(!canStop)("prune ignores pins after their owner is killed", async () => {
	const project = fixture();
	const child = startPausedBuild(project);
	await withStoppedProcess(child, async (result) => {
		child.kill("SIGKILL");
		expect(await result).toEqual([null, "SIGKILL"]);
	});
	const result = prune(project);
	expect(result.removed.some((entry) => entry.family === "compiler-store/segments")).toBe(
		true,
	);
	// The kill can interrupt a write, and the store keeps those files for a while on purpose.
	const left = inspectMaligatorCache(project.store).entries;
	expect(left.filter((entry) => entry.family !== "compiler-store/tmp")).toEqual([]);
});

test.skipIf(!canStop)(
	"a build and another prune recover after an interrupted eviction",
	async () => {
		const project = fixture();
		build(project);
		const before = inspectMaligatorCache(project.store).totalBytes;
		const module = pathToFileURL(
			path.resolve(import.meta.dirname, "../../src/cache-management.ts"),
		);
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`import { pruneMaligatorCache } from ${JSON.stringify(module.href)};
		pruneMaligatorCache({
			cacheRoot: process.argv[1], maxBytes: 0, minAgeMs: 0, fault: "stop-after-compiler-removal"
		});`,
				project.store,
			],
			{ stdio: "ignore" },
		);
		await withStoppedProcess(child, async (result) => {
			child.kill("SIGKILL");
			expect(await result).toEqual([null, "SIGKILL"]);
		});
		const remaining = inspectMaligatorCache(project.store).totalBytes;
		expect(remaining).toBeGreaterThan(0);
		expect(remaining).toBeLessThan(before);
		rmSync(project.output);
		build(project);
		expect(readFileSync(project.output).equals(coldImage(project))).toBe(true);
		expect(prune(project).totalBytes).toBe(0);
	},
);

test("a full disk identifies the compiler store and preserves the previous image", () => {
	const project = fixture();
	build(project);
	const previous = readFileSync(project.output);
	writeFileSync(
		path.join(project.graph.root, "left.js"),
		"export function double(n) { return n * 3; }\n",
	);
	const failed = runBuild(project, ["--fault", "fail-record-write"]);
	expect(failed.status).toBe(1);
	expect(failed.stderr).toContain(project.store);
	expect(failed.stderr).toMatch(/\b(?:disk|space|ENOSPC)\b/i);
	expect(failed.stderr).toMatch(/\b(?:full|no space|out of space|ENOSPC)\b/i);
	expect(readFileSync(project.output).equals(previous)).toBe(true);
	expect(readdirSync(path.join(project.store, "tmp"))).toEqual([]);
	build(project);
	expect(readFileSync(project.output).equals(coldImage(project))).toBe(true);
});

test("a successful publication trims an explicit store that exceeds the shared budget policy", () => {
	const project = fixture();
	const result = runBuild(project, [], {
		...environment,
		CI: "false",
		MALIGATOR_CACHE_MAINTENANCE: "on",
		MALIGATOR_CACHE_MAX_GB: "0.000000001",
	});
	expect(result.status, result.stderr).toBe(0);
	expect(inspectMaligatorCache(project.store).totalBytes).toBe(0);
	expect(readFileSync(project.output).equals(coldImage(project))).toBe(true);
});

test("the existing cache status and prune commands include the default compiler store", () => {
	const fixtureProject = fixture();
	const cache = path.join(fixtureProject.root, "cache");
	const project = { ...fixtureProject, store: path.join(cache, "v1", "compiler-store") };
	const env = { ...environment, MALIGATOR_CACHE_DIR: cache };
	const built = runBuild(project, [], env);
	expect(built.status, built.stderr).toBe(0);
	const command = (...args: Array<string>) =>
		spawnSync(
			process.execPath,
			[path.resolve(import.meta.dirname, "../../src/index.ts"), "cache", ...args],
			{ env, encoding: "utf8" },
		);
	const status = command("status");
	expect(status.status, status.stderr).toBe(0);
	expect(status.stdout).toContain("compiler-store/segments");
	const pruned = command(
		"prune",
		"--max-gb",
		"0.000000001",
		"--min-age-days",
		"0.00000000001",
	);
	expect(pruned.status, pruned.stderr).toBe(0);
	expect(inspectMaligatorCache(path.dirname(project.store)).totalBytes).toBe(0);
	expect(readFileSync(project.output).equals(coldImage(project))).toBe(true);
});
