import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { loadBuildConfig } from "../../src/build-config.ts";
import type { DefinitionHost } from "../../src/build-config.ts";
import { loadLibraryContract } from "../../src/ffi/contract.ts";
import { developmentInstallation } from "../../src/installation-node.ts";
import { buildsNative, preparedPack, removeProjects, scratchRoot } from "./support.ts";

const PREPARE_TIMEOUT_MS = 20 * 60_000;
const BUILD_TIMEOUT_MS = 120_000;
const cliEntry = path.resolve(import.meta.dirname, "../../src/index.ts");
const installation = developmentInstallation(
	path.resolve(import.meta.dirname, "../../src"),
);

afterAll(removeProjects);

/** A project holding `files` and no `node_modules`, by the real path a command sees. */
function projectWith(files: Readonly<Record<string, string>>): string {
	const root = realpathSync(scratchRoot());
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

describe.skipIf(!buildsNative)("a definition that computes its value", () => {
	let environment: NodeJS.ProcessEnv;
	beforeAll(() => {
		environment = {
			...process.env,
			MALIGATOR_RUNTIME_PACK: preparedPack(),
			MALIGATOR_CACHE_DIR: scratchRoot(),
		};
		// The compiler store follows the process's cache directory, which the test files
		// after this one share.
		vi.stubEnv("MALIGATOR_CACHE_DIR", environment.MALIGATOR_CACHE_DIR);
	}, PREPARE_TIMEOUT_MS);
	afterAll(() => {
		vi.unstubAllEnvs();
	});

	function host(
		projectRoot: string,
		overrides: NodeJS.ProcessEnv = {},
		observe?: DefinitionHost["observe"],
	): DefinitionHost {
		return {
			projectRoot,
			runtimePack: installation.runtimePack,
			environment: { ...environment, ...overrides },
			report: () => {},
			observe,
		};
	}

	test(
		"a config computes, imports a file and reads the environment without the helper package installed",
		async () => {
			const root = projectWith({
				"maligator.build.ts": `import { defineBuild } from "@maligator/cli";
import { entry } from "./config/entry.ts";
const regexp: boolean = process.env.APP_REGEXP === "on";
export default defineBuild({ entry, outputName: ["app", process.env.APP_SUFFIX].join("-"), engine: { regexp } });
`,
				"config/entry.ts": 'export const entry: string = "src/" + "main.ts";\n',
			});
			const read: Array<string> = [];
			const config = await loadBuildConfig(
				undefined,
				host(root, { APP_REGEXP: "off", APP_SUFFIX: "edge" }, (files) =>
					read.push(...files.map((file) => file.path)),
				),
			);
			expect(config).toMatchObject({
				entry: "src/main.ts",
				outputName: "app-edge",
				engine: { regexp: false },
			});
			expect(read).toEqual(
				expect.arrayContaining([
					path.join(root, "maligator.build.ts"),
					path.join(root, "config/entry.ts"),
				]),
			);
			// `dev` watches these, so none may be the compiler's own.
			expect(read.filter((file) => !file.startsWith(root))).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"does not launch a definition if cancellation arrives during compilation",
		async () => {
			const root = projectWith({
				"maligator.build.ts": `import { writeFileSync } from "node:fs";
writeFileSync("started", "yes");
export default { entry: "main.mjs" };
`,
			});
			const abort = new AbortController();
			await expect(
				loadBuildConfig(undefined, {
					...host(root, {}, () => abort.abort()),
					signal: abort.signal,
				}),
			).rejects.toMatchObject({ name: "AbortError" });
			expect(existsSync(path.join(root, "started"))).toBe(false);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"an unchanged config runs on every load, and an edit of its import counts",
		async () => {
			const root = projectWith({
				"maligator.build.ts": `import { name } from "./name.ts";
export default { outputName: name + "-" + process.env.APP_SUFFIX };
`,
				"name.ts": 'export const name = "first";\n',
			});
			const first = await loadBuildConfig(undefined, host(root, { APP_SUFFIX: "a" }));
			expect(first.outputName).toBe("first-a");
			const again = await loadBuildConfig(undefined, host(root, { APP_SUFFIX: "b" }));
			expect(again.outputName).toBe("first-b");
			writeFileSync(path.join(root, "name.ts"), 'export const name = "second";\n');
			const edited = await loadBuildConfig(undefined, host(root, { APP_SUFFIX: "b" }));
			expect(edited.outputName).toBe("second-b");
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"a plain object beside an import with a side effect runs the import",
		async () => {
			const root = projectWith({
				"maligator.build.ts":
					'import "./mark.ts";\nexport default { entry: "main.mjs" };\n',
				"mark.ts":
					'import { writeFileSync } from "node:fs";\nwriteFileSync("marked", "yes");\n',
			});
			const loaded = await loadBuildConfig(undefined, host(root));
			expect(loaded.entry).toBe("main.mjs");
			expect(existsSync(path.join(root, "marked"))).toBe(true);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"a throw is reported with its message and its place in the config",
		async () => {
			const root = projectWith({
				"maligator.build.ts": `import { defineBuild } from "@maligator/cli";
const target: string = process.env.APP_TARGET ?? "nowhere";
throw new RangeError("no entry for " + target);
export default defineBuild({});
`,
			});
			const loaded = loadBuildConfig(undefined, host(root));
			await expect(loaded).rejects.toThrow("RangeError: no entry for nowhere");
			await expect(loaded).rejects.toThrow(/maligator\.build\.ts:3:\d+\b/);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"a value JSON can't carry is rejected by its path, and undefined reaches the schema",
		async () => {
			const root = projectWith({
				"maligator.build.ts":
					'export default { engine: { intl: { languages: [() => "de"] } } };\n',
			});
			await expect(loadBuildConfig(undefined, host(root))).rejects.toThrow(
				"maligator.build.ts: 'engine.intl.languages[0]' is a function",
			);
			writeFileSync(
				path.join(root, "maligator.build.ts"),
				"export default { outputName: process.env.APP_UNSET };\n",
			);
			await expect(loadBuildConfig(undefined, host(root))).rejects.toThrow(
				"'outputName' must be a string",
			);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"a module without a default export or with a syntax error says so",
		async () => {
			const root = projectWith({ "maligator.build.ts": "export const config = {};\n" });
			await expect(loadBuildConfig(undefined, host(root))).rejects.toThrow(
				"maligator.build.ts: missing default export",
			);
			writeFileSync(
				path.join(root, "maligator.build.ts"),
				"export default {\n  entry: ;\n};\n",
			);
			await expect(loadBuildConfig(undefined, host(root))).rejects.toThrow(
				/maligator\.build\.ts:2:\d+: syntax error/,
			);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"a library contract computes its value the same way",
		async () => {
			const root = projectWith({
				"native/clock.ffi.ts": `import { defineLibrary } from "@maligator/cli";
const headers = ["clock", "ticks"].map((name) => name + ".h");
export default defineLibrary({ headers, find: [{ includeDirs: ["."], libraries: ["clock"] }] });
`,
			});
			const { contract, files } = await loadLibraryContract(
				"clock",
				{ contract: "native/clock.ffi.ts" },
				host(root),
			);
			expect(contract.headers).toEqual(["clock.h", "ticks.h"]);
			expect(files).toContain(path.join(root, "native/clock.ffi.ts"));
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"what a config prints goes to standard error, leaving standard output to the program",
		() => {
			const root = projectWith({
				"maligator.build.ts":
					'console.log("config output");\nexport default { entry: "main.mjs" };\n',
				"main.mjs": 'console.log("program output");\n',
			});
			const run = spawnSync(process.execPath, [cliEntry, "run"], {
				cwd: root,
				env: environment,
				encoding: "utf8",
			});
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("program output\n");
			expect(run.stderr).toContain("config output\n");
		},
		BUILD_TIMEOUT_MS,
	);
});
