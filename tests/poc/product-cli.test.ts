import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { writeGraph } from "../../bench/poc/scaling/graph.ts";
import {
	COMPILER_STORE_DIRECTORY,
	maligatorCacheDirectory,
} from "../../src/cache-root.ts";
import { buildsNative, prepareHostPack, removeProjects, scratchRoot } from "./support.ts";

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

describe.skipIf(!buildsNative)("maligator build and run", () => {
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
		"build reports an unsupported construct with the compiler's location and writes no executable",
		() => {
			const root = projectWith({
				"main.mjs": 'import { first } from "./lib/numbers.mjs";\nconsole.log(first);\n',
				"lib/numbers.mjs":
					"export const first = 1;\nfunction* numbers() {\n\tyield first;\n}\n",
			});
			const result = maligator(root, ["build", "main.mjs"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toMatch(/^lib\/numbers\.mjs:2:1: /m);
			expect(buildOutputs(root)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);
});
