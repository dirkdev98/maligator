import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PREBUILT_RUNTIME_DIRECTORY } from "../../src/prebuilt-runtime.ts";
import { runtimeCompilerSymbols } from "../helpers/native-symbols.ts";
import { buildsNative, prepareHostPack, removeProjects, scratchRoot } from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;
const BUILD_TIMEOUT_MS = 120_000;
// Six builds of an application that links every source builtin.
const BRIDGE_TIMEOUT_MS = 6 * BUILD_TIMEOUT_MS;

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

function sha256(file: string): string {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

describe.skipIf(!buildsNative)("an installed CLI", () => {
	let installation = "";
	let pack = "";

	/**
	 * Builds the CLI from a copy of the checkout and deletes the copy, so a read of the
	 * sources the CLI was built from fails as it would on a user's machine.
	 */
	beforeAll(() => {
		pack = prepareHostPack({}).packJson;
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
	 * no Maligator overrides, such as a runtime pack, and an empty cache unless a
	 * cache `root` is reused. PATH stays, since it names the linker on Linux.
	 */
	function installed(
		cwd: string,
		executable: string,
		args: ReadonlyArray<string>,
		root = realpathSync(scratchRoot()),
		overrides: Readonly<Record<string, string>> = {},
	) {
		mkdirSync(path.join(root, "tmp"), { recursive: true });
		const env = Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.startsWith("MALIGATOR_")),
		);
		const result = spawnSync(executable, args, {
			cwd,
			env: {
				...env,
				MALIGATOR_CACHE_DIR: path.join(root, "cache"),
				TMPDIR: path.join(root, "tmp"),
				...overrides,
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

const [source, body, key] = process.argv.slice(2);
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

const namespace = await import(key);
console.log(typeof namespace.default, namespace === (await import(key)));

const pool = createPool(createWorkerUrl("./jobs.mjs", import.meta.url), { size: 1 });
try {
	console.log(await pool.run("compile", [source, 5, key]));
} finally {
	await pool.terminate();
}
`,
				"jobs.mjs": `export async function compile(_context, source, offset, key) {
	const namespace = await import(key);
	return [eval(source) + offset, typeof namespace.default, namespace === (await import(key))].join(" ");
}
`,
			});
			const cli = path.join(installation, "bin/maligator");
			const built = installed(project, cli, ["build", "main.mjs"]);
			expect(built.status, built.stderr).toBe(0);
			const product = built.stdout.trim();
			const args = ["1; if (true) { 6 * 7 }", "return p + offset", "node:test"];
			const expected = "42 true true\n15 true true\nfunction true\n47 function true\n";
			const run = installed(project, product, args);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(expected);
			const digest = sha256(product);

			const config = path.join(project, "maligator.build.ts");
			writeFileSync(
				config,
				'export default { engine: { eval: true, primordials: "mutable" } };\n',
			);
			const incompatible = installed(project, cli, ["build", "main.mjs"]);
			expect(incompatible.status).not.toBe(0);
			expect(incompatible.stderr).toContain("runtime pack");
			writeFileSync(config, 'export default { engine: { eval: "compile-check" } };\n');
			const checked = installed(project, cli, ["build", "jobs.mjs"]);
			expect(checked.status).not.toBe(0);
			expect(checked.stderr).toContain('engine.eval is "compile-check": eval');
			expect(sha256(product)).toBe(digest);
			expect(installed(project, product, args).stdout).toBe(expected);
		},
		BUILD_TIMEOUT_MS,
	);

	test.each([
		{
			handsOn: "the factory",
			name: "createRequire",
			loader: "createRequire(import.meta.url)",
			listed: 'import { createRequire } from "node:module";\nexport { createRequire };\n',
			direct: 'export { createRequire } from "node:module";\n',
		},
		{
			handsOn: "its own loader",
			name: "req",
			loader: "req",
			listed:
				'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nexport { req };\n',
			direct:
				'import { createRequire } from "node:module";\nexport const req = createRequire(import.meta.url);\n',
		},
		{
			handsOn: "a loader of a module recovered through valueOf",
			name: "req",
			loader: "req",
			listed:
				'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nexport { req };\n',
			direct:
				'import mod from "node:module";\nconst M = mod;\nexport const req = M.valueOf().createRequire(import.meta.url);\n',
		},
	])(
		"keeps the loaders of an eval-off application and its worker when a bridge module hands on $handsOn",
		async ({ name, loader, listed, direct }) => {
			const settle = `function settle(r, keys) {
	return keys
		.map((key) => {
			try {
				return typeof r(key);
			} catch (error) {
				return [error.name, error.code, error.message].join(" ");
			}
		})
		.join(" ");
}
`;
			const project = projectWith(realpathSync(scratchRoot()), {
				"package.json": '{ "name": "bridge-app", "type": "module" }\n',
				"label.txt": "bridged\n",
				"bridge.mjs": listed,
				"main.mjs": `import { embedFile } from "maligator:assets";
import { createPool, createWorkerUrl } from "maligator:workers";
import { ${name} } from "./bridge.mjs";
${settle}
const keys = process.argv.slice(2);
const label = embedFile("./label.txt").text().trim();
const pool = createPool(createWorkerUrl("./jobs.mjs", import.meta.url), { size: 1 });
try {
	console.log(label, settle(${loader}, keys));
	console.log(label, await pool.run("answer", [keys]));
} finally {
	await pool.terminate();
}
`,
				"jobs.mjs": `import { ${name} } from "./bridge.mjs";
${settle}
export function answer(_context, keys) {
	return settle(${loader}, keys);
}
`,
			});
			const keys = ["node:test", "node:http2", "http2", "node:missing-example"];
			const answers =
				"function object object Error ERR_UNKNOWN_BUILTIN_MODULE No such built-in module: node:missing-example";
			const cli = path.join(installation, "bin/maligator");
			const cache = realpathSync(scratchRoot());
			const buildAndRun = (
				label: string,
				build = () => installed(project, cli, ["build", "main.mjs", "--persist"], cache),
			) => {
				const built = build();
				expect(built.status, built.stderr).toBe(0);
				const product = built.stdout.trim();
				const run = installed(project, product, keys);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(`${label} ${answers}\n`.repeat(2));
				return product;
			};

			const product = buildAndRun("bridged");
			expect(await runtimeCompilerSymbols(product)).toEqual([]);
			writeFileSync(path.join(project, "label.txt"), "edited\n");
			buildAndRun("edited");
			writeFileSync(path.join(project, "bridge.mjs"), direct);
			buildAndRun("edited");
			writeFileSync(path.join(project, "bridge.mjs"), listed);
			const restarted = sha256(buildAndRun("edited"));
			expect(
				sha256(
					buildAndRun("edited", () => installed(project, cli, ["build", "main.mjs"])),
				),
			).toBe(restarted);
			const nodeHosted = () =>
				installed(
					project,
					process.execPath,
					[path.join(repositoryRoot, "src/index.ts"), "build", "main.mjs"],
					undefined,
					{ MALIGATOR_RUNTIME_PACK: pack },
				);
			// Linked source builtins name the compiler's sources, which the Node host
			// reads from the checkout, so only the output matches the installed build.
			buildAndRun("edited", nodeHosted);
			writeFileSync(
				path.join(project, "maligator.build.ts"),
				'export default { engine: { eval: "compile-check" } };\n',
			);
			expect(await runtimeCompilerSymbols(buildAndRun("edited"))).toEqual([]);
		},
		BRIDGE_TIMEOUT_MS,
	);
});
