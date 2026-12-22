import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { writeGraph } from "../../bench/poc/scaling/graph.ts";
import { startDevelopmentDriver } from "../../scripts/development-driver.ts";
import { sanitizerMode } from "../../src/build-flags.ts";
import {
	COMPILER_STORE_DIRECTORY,
	maligatorCacheDirectory,
} from "../../src/cache-root.ts";
import { supportsRuntimeCompiler } from "../../src/driver/pack.ts";
import { sha256 } from "../../src/store/store.ts";
import {
	buildsNative,
	hostTarget,
	prepareHostPack,
	removeProjects,
	scratchRoot,
} from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;
const BUILD_TIMEOUT_MS = 120_000;

const cliEntry = path.resolve(import.meta.dirname, "../../src/index.ts");

// The product CLI locates its pack through the installation, as a user's would.
const { MALIGATOR_RUNTIME_PACK: _override, ...environment } = process.env;

/** A project directory holding `files`, by the real path the CLI sees as its cwd. */
function projectWith(files: Readonly<Record<string, string>>): string {
	const root = path.join(realpathSync(scratchRoot()), "app");
	for (const [file, text] of Object.entries({
		"package.json": '{ "name": "app", "type": "module" }\n',
		...files,
	})) {
		const target = path.join(root, file);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, text);
	}
	return root;
}

function maligator(
	root: string,
	args: ReadonlyArray<string>,
	overrides?: NodeJS.ProcessEnv,
) {
	return spawnSync(process.execPath, [cliEntry, ...args], {
		cwd: root,
		env: { ...environment, ...overrides },
		encoding: "utf8",
	});
}

function node(root: string, entry: string, args: ReadonlyArray<string>) {
	return spawnSync(process.execPath, [path.join(root, entry), ...args], {
		cwd: root,
		encoding: "utf8",
	});
}

/** Files, not directories, under the project's build output. */
function buildOutputs(root: string): Array<string> {
	const directory = path.join(root, ".cache", "mal-build");
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => !entry.isDirectory())
		.map((entry) => path.join(entry.parentPath, entry.name));
}

const PARALLEL_GRAPH = { leaves: 2048, modules: 64, terms: 8, variant: "wide" } as const;

const runtimeEvalHost =
	hostTarget !== undefined && supportsRuntimeCompiler(hostTarget, sanitizerMode());

const EVAL_PROGRAM = {
	"main.mjs":
		"let result;\n" +
		'try { result = (0, eval)("6 * 7"); } catch (error) { result = error.name; }\n' +
		"console.log(result, typeof ShadowRealm);\n",
};

/** Eval in a worker of each API, each reading its own global through its own compiler. */
const EVAL_WORKERS = {
	"main.mjs":
		'import { once } from "node:events";\n' +
		'import { Worker as NodeWorker } from "node:worker_threads";\n' +
		'import { createWorkerUrl, Worker } from "maligator:workers";\n' +
		'globalThis.who = "main";\n' +
		'const node = new NodeWorker(new URL("./node-worker.mjs", import.meta.url));\n' +
		'const [fromNode] = await once(node, "message");\n' +
		'const web = new Worker(createWorkerUrl("./web-worker.mjs", import.meta.url));\n' +
		"const fromWeb = await new Promise((resolve) => {\n" +
		"\tweb.port.onmessage = (event) => resolve(event.data);\n" +
		"});\n" +
		"await Promise.all([node.terminate(), web.terminate()]);\n" +
		'console.log(fromNode, fromWeb, eval("who"));\n',
	"node-worker.mjs":
		'import { parentPort } from "node:worker_threads";\n' +
		'globalThis.who = "node-worker";\n' +
		'parentPort.postMessage(`${eval("who")} ${Function("return typeof ShadowRealm")()}`);\n',
	"web-worker.mjs":
		'import { parentPort } from "maligator:workers";\n' +
		'globalThis.who = "web-worker";\n' +
		'parentPort.postMessage(`${eval("who")} ${Function("return typeof ShadowRealm")()}`);\n',
	"maligator.build.ts": "export default { engine: { eval: true } };\n",
};

const ARGUMENTS = ["one", "two words"];

const PROGRAM = {
	"main.mjs":
		'import { describe } from "./lib/words.mjs";\n' +
		"const words = process.argv.slice(2);\n" +
		"console.log(describe(words));\n" +
		"process.exit(words.length);\n",
	"lib/words.mjs":
		"export function describe(words) {\n" +
		"\tlet text = `${words.length} words`;\n" +
		"\tfor (const word of words) text += `, ${word}`;\n" +
		"\treturn text;\n" +
		"}\n",
};

afterAll(removeProjects);

describe.skipIf(!buildsNative)("maligator application commands", () => {
	let pack: string;
	beforeAll(() => {
		pack = prepareHostPack({}).packJson;
	}, PREPARE_TIMEOUT_MS);

	function isolatedCache() {
		const overrides = {
			MALIGATOR_CACHE_DIR: scratchRoot(),
			MALIGATOR_RUNTIME_PACK: pack,
		};
		return {
			overrides,
			store: path.join(
				maligatorCacheDirectory(undefined, overrides),
				COMPILER_STORE_DIRECTORY,
			),
		};
	}

	test(
		"build uses one participant by default even when helpers could take work",
		() => {
			const root = realpathSync(scratchRoot());
			const { entry } = writeGraph(root, PARALLEL_GRAPH);
			const result = maligator(
				root,
				["build", entry, "--verbose"],
				isolatedCache().overrides,
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stderr).toContain("0 compiler helpers, fixed scheduling");
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"build writes no persistent compiler records by default",
		() => {
			const root = projectWith(PROGRAM);
			const { overrides, store } = isolatedCache();
			const result = maligator(root, ["build", "main.mjs"], overrides);
			expect(result.status, result.stderr).toBe(0);
			const records = existsSync(store)
				? readdirSync(store, { recursive: true, withFileTypes: true }).filter((entry) =>
						entry.isFile(),
					)
				: [];
			expect(records).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test.skipIf(availableParallelism() < 2)(
		"run with --compile-auto starts helpers when enough work is queued",
		() => {
			const root = realpathSync(scratchRoot());
			const { entry } = writeGraph(root, PARALLEL_GRAPH);
			const result = maligator(
				root,
				["run", entry, "--verbose", "--compile-auto", "--", "7"],
				isolatedCache().overrides,
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stderr).toMatch(/\b[1-3] compiler helpers, automatic scheduling\b/);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"build with --persist reuses compiler records across invocations",
		() => {
			const root = projectWith(PROGRAM);
			const { overrides } = isolatedCache();
			const args = ["build", "main.mjs", "--persist", "--verbose"];
			const first = maligator(root, args, overrides);
			expect(first.status, first.stderr).toBe(0);
			const second = maligator(root, args, overrides);
			expect(second.status, second.stderr).toBe(0);
			expect(second.stderr).toMatch(/^unchanged:/m);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"build prints the path of a project executable that behaves like Node",
		() => {
			const root = projectWith(PROGRAM);
			const built = maligator(root, ["build", "main.mjs"]);
			expect(built.status, built.stderr).toBe(0);
			const executable = built.stdout.trim();
			expect(executable.startsWith(path.join(root, ".cache", "mal-build"))).toBe(true);

			const product = spawnSync(executable, ARGUMENTS, { encoding: "utf8" });
			const expected = node(root, "main.mjs", ARGUMENTS);
			expect({ status: product.status, stdout: product.stdout }).toEqual({
				status: expected.status,
				stdout: expected.stdout,
			});
		},
		BUILD_TIMEOUT_MS,
	);

	test.skipIf(!runtimeEvalHost)(
		"build links the runtime compiler only for engine.eval: true and exposes ShadowRealm only for engine.realms",
		() => {
			const root = projectWith(EVAL_PROGRAM);
			const build = (engine: object) => {
				writeFileSync(
					path.join(root, "maligator.build.ts"),
					`export default ${JSON.stringify({ engine })};\n`,
				);
				const built = maligator(root, ["build", "main.mjs"]);
				expect(built.status, built.stderr).toBe(0);
				const executable = built.stdout.trim();
				return {
					stdout: spawnSync(executable, { encoding: "utf8" }).stdout,
					digest: sha256(readFileSync(executable)),
				};
			};
			const enabled = build({ eval: true });
			expect(enabled.stdout).toBe("42 undefined\n");
			const realms = build({ eval: true, realms: true });
			expect(realms.stdout).toBe("42 function\n");
			const disabled = build({ eval: false });
			expect(disabled.stdout).toBe("EvalError undefined\n");
			expect(build({ eval: true })).toEqual(enabled);
			expect(new Set([enabled.digest, realms.digest, disabled.digest]).size).toBe(3);
		},
		PREPARE_TIMEOUT_MS,
	);

	test.skipIf(!runtimeEvalHost)(
		"eval runs in workers of both APIs, each against its own global",
		() => {
			const root = projectWith(EVAL_WORKERS);
			const run = maligator(root, ["run", "main.mjs"]);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("node-worker undefined web-worker undefined main\n");
		},
		PREPARE_TIMEOUT_MS,
	);

	test(
		"run passes its arguments and exit status through like Node",
		() => {
			const root = projectWith(PROGRAM);
			const run = maligator(root, ["run", "main.mjs", "--", ...ARGUMENTS]);
			const expected = node(root, "main.mjs", ARGUMENTS);
			expect({ status: run.status, stdout: run.stdout }).toEqual({
				status: expected.status,
				stdout: expected.stdout,
			});
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"dev restarts after edits and keeps serving the last good revision through a compile error",
		async () => {
			const root = projectWith({
				"main.mjs": `import { createServer } from "node:http";
import { ready } from "maligator:application";
import { embedDirectory } from "maligator:assets";
import { revision } from "./revision.mjs";
const args = process.argv.slice(2);
const assets = embedDirectory("./assets");
if (args[0] === "--standalone") {
	console.log(ready());
} else {
	const current = revision + assets.files().reduce((sum, file) => sum + Number(file.text()), 0);
	const server = createServer((_request, reply) => reply.end(String(current)));
	server.listen(0, "127.0.0.1", () => {
		console.log("SUPERVISED " + ready() + " " + JSON.stringify(args));
		console.log("DX_HTTP_PORT " + server.address().port);
	});
}
`,
				"revision.mjs": "export const revision = 1;\n",
				"assets/offset.txt": "0",
				"maligator.build.ts": 'export default { entry: "main.mjs" };\n',
			});
			const { overrides } = isolatedCache();
			const built = maligator(root, ["build"], overrides);
			expect(built.status, built.stderr).toBe(0);
			const standalone = spawnSync(built.stdout.trim(), ["--standalone"], {
				cwd: root,
				encoding: "utf8",
			});
			expect(standalone.status, standalone.stderr).toBe(0);
			expect(standalone.stdout.trim()).toBe("false");

			const driver = startDevelopmentDriver(
				process.execPath,
				[cliEntry, "dev", "--status", "--", "--flag", "two words", ""],
				{ cwd: root, env: { ...environment, ...overrides } },
			);
			const edit = (source: string) =>
				writeFileSync(path.join(root, "revision.mjs"), source);
			try {
				await driver.waitForRevision(1);
				expect(driver.stdout).toContain('SUPERVISED true ["--flag","two words",""]');
				edit("export const revision = 2;\n");
				await driver.waitForRevision(2);
				expect(driver.stderr).toMatch(/^Changed .*revision\.mjs/m);
				expect(driver.stderr).toMatch(/^Rebuilt in \d+ ms$/m);
				expect(driver.stderr).toMatch(/^Generation \d+: running \(process\)$/m);

				edit("export const revision = ;\n");
				await expect.poll(() => driver.stderr).toMatch(/^revision\.mjs:1:\d+: /m);
				await driver.waitForRevision(2);
				edit("export const revision = 3;\n");
				await driver.waitForRevision(3);
				writeFileSync(path.join(root, "assets/offset.txt"), "10");
				await driver.waitForRevision(13);
				writeFileSync(path.join(root, "assets/extra.txt"), "20");
				await driver.waitForRevision(33);
			} finally {
				const result = await driver.stop();
				expect(result.code, result.stderr).toBe(0);
				expect(result.forced).toBe(false);
			}
		},
		BUILD_TIMEOUT_MS,
	);

	test.each<{
		readonly failure: string;
		readonly files: Readonly<Record<string, string>>;
		readonly location: string;
		readonly message: RegExp;
		readonly at: string;
	}>([
		{
			failure: "a syntax error",
			files: {
				"main.mts": 'import { first } from "./lib/numbers.mts";\nconsole.log(first);\n',
				"lib/numbers.mts": "// Fixture\n\texport const first: number = ;\n",
			},
			location: "lib/numbers.mts:2:31",
			message: /syntax error/,
			at: ";",
		},
		{
			failure: "invalid JSON",
			files: {
				"main.mts":
					'import value from "./value.json" with { type: "json" };\nconsole.log(value);\n',
				"value.json": '{\n  "label": ,\n}\n',
			},
			location: "value.json:2:12",
			message: /JSON/,
			at: ",",
		},
		{
			failure: "a missing module",
			files: { "main.mts": '// Fixture\nimport {\n\tabsent,\n} from "./absent.mjs";\n' },
			location: "main.mts:4:8",
			message: /absent\.mjs/,
			at: '"./absent.mjs";',
		},
		{
			failure: "an unknown Maligator module by naming the public ones",
			files: { "main.mts": 'import "maligator:example";\n' },
			location: "main.mts:1:8",
			message: /maligator:example(?!.*maligator:internal\/).*maligator:http/,
			at: '"maligator:example";',
		},
	])(
		"build locates $failure in its source line and writes no executable",
		({ files, location, message, at }) => {
			const root = projectWith(files);
			const result = maligator(root, ["build", "main.mts"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			const [heading, line, caret] = result.stderr.split("\n");
			expect(heading?.startsWith(`${location}: `), result.stderr).toBe(true);
			expect(heading).toMatch(message);
			expect(line?.slice(caret!.indexOf("^"))).toBe(at);
			expect(buildOutputs(root)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);
});
