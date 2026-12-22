import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PREBUILT_RUNTIME_DIRECTORY } from "../../src/prebuilt-runtime.ts";
import { buildsNative, prepareHostPack, removeProjects, scratchRoot } from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;
const BUILD_TIMEOUT_MS = 120_000;

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

/** The files of a project in a fresh directory under `root`. */
function projectWith(root: string, files: Readonly<Record<string, string>>): string {
	const project = path.join(root, "app");
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
		writeFileSync(path.join(project, file), text);
	}
	return project;
}

describe.skipIf(!buildsNative)("an installed CLI", () => {
	let installation = "";

	/**
	 * Builds the CLI from a copy of the checkout and deletes the copy, so a read of the
	 * sources the CLI was built from fails as it would on a user's machine.
	 */
	beforeAll(() => {
		const pack = prepareHostPack({}).packJson;
		const evalPack = prepareHostPack({
			realmsEnabled: true,
			runtimeCompiler: true,
		}).packJson;
		const root = realpathSync(scratchRoot());
		const checkout = path.join(root, "checkout");
		for (const entry of [
			"package.json",
			"src",
			"contracts",
			"bench/poc/manifest.ts",
			"bench/poc/pack",
			"bench/poc/runner",
		])
			cpSync(path.join(repositoryRoot, entry), path.join(checkout, entry), {
				recursive: true,
			});
		symlinkSync(
			path.join(repositoryRoot, "node_modules"),
			path.join(checkout, "node_modules"),
		);
		const cliEntry = path.join(checkout, "src/index.ts");
		const project = path.join(root, "cli");
		mkdirSync(project);
		const built = spawnSync(
			process.execPath,
			[cliEntry, "build", cliEntry, "--production", "--name", "maligator"],
			{
				cwd: project,
				env: {
					...process.env,
					MALIGATOR_CACHE_DIR: path.join(root, "cache"),
					MALIGATOR_RUNTIME_PACK: pack,
				},
				encoding: "utf8",
			},
		);
		if (built.status !== 0)
			throw new Error(`building the CLI failed (${built.status}):\n${built.stderr}`);
		installation = path.join(root, "installation");
		mkdirSync(path.join(installation, "bin"), { recursive: true });
		// A rename opens no descriptor. A copy written from this process could leak its
		// write descriptor into a child another test thread forks meanwhile, and running
		// the binary would then fail with ETXTBSY on Linux.
		renameSync(built.stdout.trim(), path.join(installation, "bin/maligator"));
		cpSync(path.dirname(pack), path.join(installation, PREBUILT_RUNTIME_DIRECTORY), {
			recursive: true,
		});
		cpSync(
			path.dirname(evalPack),
			path.join(installation, PREBUILT_RUNTIME_DIRECTORY, "eval"),
			{
				recursive: true,
			},
		);
		rmSync(checkout, { recursive: true });
	}, PREPARE_TIMEOUT_MS);
	afterAll(removeProjects);

	/**
	 * Runs `executable` as a user's shell runs an installed CLI and what it builds: with
	 * no Maligator overrides, such as a runtime pack, and an empty cache. PATH stays,
	 * since it names the linker on Linux.
	 */
	function installed(cwd: string, executable: string, args: ReadonlyArray<string>) {
		const root = realpathSync(scratchRoot());
		mkdirSync(path.join(root, "tmp"));
		const env = Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.startsWith("MALIGATOR_")),
		);
		const result = spawnSync(executable, args, {
			cwd,
			env: {
				...env,
				MALIGATOR_CACHE_DIR: path.join(root, "cache"),
				TMPDIR: path.join(root, "tmp"),
			},
			encoding: "utf8",
		});
		if (result.error !== undefined) throw result.error;
		if (result.signal !== null)
			throw new Error(`${executable} stopped on ${result.signal}:\n${result.stderr}`);
		return result;
	}

	test(
		"builds a program and the library modules it imports from the installation alone",
		() => {
			const project = projectWith(realpathSync(scratchRoot()), {
				"package.json": '{ "name": "app", "type": "module" }\n',
				"main.mjs": `import { embedFile } from "maligator:assets";
import { file } from "maligator:fs";
import { serve } from "maligator:http";
import { constants } from "node:http2";
import { createPool, createWorkerUrl } from "maligator:workers";

const label = embedFile("./label.txt").text().trim();
const pool = createPool(createWorkerUrl("./jobs.mjs", import.meta.url), { size: 2 });
try {
	const sums = await Promise.all([pool.run("sum", [[1, 2, 3]]), pool.run("sum", [[4, 5]])]);
	console.log(label, sums.join(","), typeof file, typeof serve, constants.HTTP2_HEADER_STATUS);
} finally {
	await pool.terminate();
}
`,
				"jobs.mjs":
					"export function sum(_context, values) {\n\treturn values.reduce((total, value) => total + value, 0);\n}\n",
				"label.txt": "sums\n",
			});
			const built = installed(project, path.join(installation, "bin/maligator"), [
				"build",
				"main.mjs",
			]);
			expect(built.status, built.stderr).toBe(0);
			const run = installed(project, built.stdout.trim(), []);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("sums 6,9 function function :status\n");
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"builds an eval-enabled application and pool worker from the installed eval pack",
		() => {
			const project = projectWith(realpathSync(scratchRoot()), {
				"package.json": '{ "name": "eval-app", "type": "module" }\n',
				"maligator.build.ts": "export default { engine: { eval: true } };\n",
				"main.mjs": `import { createPool, createWorkerUrl } from "maligator:workers";

const [source, body] = process.argv.slice(2);
const run = (0, eval);
const value = { toString() { throw new Error("eval coerced its input"); } };
console.log(run(source), run("var __empty") === undefined, run(value) === value);

globalThis.offset = 12;
function make() {
	const offset = 2;
	return Function("p", body);
}
const a = make(), b = make();
console.log(a(3), a !== b, a.prototype !== b.prototype);

const pool = createPool(createWorkerUrl("./jobs.mjs", import.meta.url), { size: 1 });
try {
	console.log(await pool.run("compile", [source, 5]));
} finally {
	await pool.terminate();
}
`,
				"jobs.mjs": `export function compile(_context, source, offset) {
	return eval(source) + offset;
}
`,
			});
			const built = installed(project, path.join(installation, "bin/maligator"), [
				"build",
				"main.mjs",
			]);
			expect(built.status, built.stderr).toBe(0);
			const run = installed(project, built.stdout.trim(), [
				"1; if (true) { 6 * 7 }",
				"return p + offset",
			]);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("42 true true\n15 true true\n47\n");
		},
		BUILD_TIMEOUT_MS,
	);
});
