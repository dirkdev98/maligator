import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PACK_TARGETS } from "../../src/driver/pack.ts";
import { LINKER_EXECUTABLE } from "../../src/linker-release.ts";
import { runtimePackageName } from "../../src/runtime-package.ts";
import { MALIGATOR_VERSION } from "../../src/version.ts";
import { testedCli } from "../helpers/cli-installation.ts";
import { writeExecutableFixture } from "../helpers/executable-fixture.ts";
import {
	buildsNative,
	hostTarget,
	linksMachO,
	removeProjects,
	scratchRoot,
	withSharedZigCache,
} from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;
const BUILD_TIMEOUT_MS = 120_000;
// Six builds of an application that links every source builtin.
const BRIDGE_TIMEOUT_MS = 6 * BUILD_TIMEOUT_MS;
/** The compiler that `engine.eval` adds is twenty megabytes by itself. */
const WITHOUT_COMPILER_BYTES = 30_000_000;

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

/** Runs a tool of the machine that the tests use, not the CLI, and returns its output. */
function toolOutput(program: string, args: ReadonlyArray<string>): string {
	const result = spawnSync(program, args, { encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(`${program} failed: ${result.error?.message ?? result.stderr}`);
	return result.stdout.trim();
}

/**
 * A project that calls a C library in `vendor`, found as `find` says. The number that the
 * library returns is the only BigInt in the program.
 */
function readingsProject(find: object, link?: "static" | "shared") {
	const project = projectWith(realpathSync(scratchRoot()), {
		"package.json": '{ "name": "readings-app", "type": "module" }\n',
		"maligator.build.ts": `export default ${JSON.stringify({ entry: "main.mjs", ffi: { readings: { contract: "readings.ffi.ts", ...(link === undefined ? {} : { link }) } } })};\n`,
		"readings.ffi.ts": `export default ${JSON.stringify({ headers: ["readings.h"], find: [find], functions: { readings_each: { params: { each: { callback: {} } } } } })};\n`,
		"main.mjs": `import { READINGS_SCALE, readings_each } from "maligator:ffi/readings";
const values = [];
const count = readings_each(3, (value) => { values.push(value * READINGS_SCALE); });
if (count > 2) console.log(values.join(","));
`,
	});
	const vendor = path.join(project, "vendor");
	mkdirSync(vendor);
	const writeHeader = (scale: number) =>
		writeFileSync(
			path.join(vendor, "readings.h"),
			`#define READINGS_SCALE ${scale}\nunsigned long readings_each(int count, void (*each)(int value));\n`,
		);
	const writeLibrary = (first: number) => {
		const source = path.join(vendor, "readings.c");
		writeFileSync(
			source,
			`#include "readings.h"\nunsigned long readings_each(int count, void (*each)(int value)) {\n\tfor (int index = 0; index < count; index++) each(${first} + index);\n\treturn count;\n}\n`,
		);
		if (link === "shared")
			toolOutput("cc", [
				linksMachO ? "-dynamiclib" : "-shared",
				"-fPIC",
				source,
				"-o",
				path.join(vendor, linksMachO ? "libreadings.dylib" : "libreadings.so"),
			]);
		else if (link === "static") {
			const object = path.join(vendor, "readings.o");
			toolOutput("cc", ["-c", "-fPIC", source, "-o", object]);
			toolOutput("ar", ["rcs", path.join(vendor, "libreadings.a"), object]);
		}
	};
	writeFileSync(
		path.join(vendor, "readings.pc"),
		`Name: readings\nDescription: Readings\nVersion: 1.2.0\nCflags: -I${vendor}\nLibs: -L${vendor} -lreadings\n`,
	);
	writeHeader(1);
	writeLibrary(1);
	return { project, vendor, writeHeader, writeLibrary };
}

describe.skipIf(!buildsNative)("an installed CLI", () => {
	let cli = "";
	let pack = "";
	let runtime = "";

	beforeAll(() => {
		({ executable: cli, pack, runtime } = testedCli(realpathSync(scratchRoot())));
	}, PREPARE_TIMEOUT_MS);
	afterAll(removeProjects);

	/**
	 * Runs `executable` as a user's shell runs an installed CLI and what it builds: with
	 * no Maligator overrides, such as a runtime pack, no developer tools, and a home
	 * without a cache unless `root` is reused.
	 */
	function installed(
		cwd: string,
		executable: string,
		args: ReadonlyArray<string>,
		root = realpathSync(scratchRoot()),
		overrides: Readonly<Record<string, string>> = {},
	) {
		for (const directory of ["tmp", "no tools"])
			mkdirSync(path.join(root, directory), { recursive: true });
		const env = Object.fromEntries(
			Object.entries(process.env).filter(
				([name]) => !/^(?:MALIGATOR_|ZIG|CC$)/.test(name),
			),
		);
		const result = spawnSync(executable, args, {
			cwd,
			env: {
				...env,
				PATH: path.join(root, "no tools"),
				DEVELOPER_DIR: path.join(root, "no tools"),
				HOME: root,
				XDG_CACHE_HOME: path.join(root, "cache"),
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
			const built = installed(project, cli, ["build", "main.mjs"]);
			expect(built.status, built.stderr).toBe(0);
			const run = installed(project, built.stdout.trim(), []);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("sums 6,9 function function :status\n");
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"builds the program that a compiler installed elsewhere builds",
		() => {
			const project = projectWith(realpathSync(scratchRoot()), {
				"package.json": '{ "name": "app", "type": "module" }\n',
				"main.mjs": `import { constants } from "node:http2";
import { createPool, createWorkerUrl } from "maligator:workers";

const pool = createPool(createWorkerUrl("./jobs.mjs", import.meta.url), { size: 1 });
console.log(await pool.run("status", []), constants.HTTP2_HEADER_STATUS);
await pool.terminate();
`,
				"jobs.mjs": "export const status = () => 200;\n",
			});
			const build = (executable: string, args: ReadonlyArray<string>, runtime = {}) => {
				const built = installed(
					project,
					executable,
					[...args, "build", "main.mjs"],
					undefined,
					runtime,
				);
				expect(built.status, built.stderr).toBe(0);
				return sha256(built.stdout.trim());
			};
			const checkout = build(
				process.execPath,
				[path.join(repositoryRoot, "src/index.ts")],
				{ MALIGATOR_RUNTIME_PACK: pack },
			);
			expect(build(cli, [])).toBe(checkout);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"builds an artifact that runs without the project and the installation",
		() => {
			const root = realpathSync(scratchRoot());
			const project = projectWith(root, {
				"package.json": '{ "name": "app", "type": "module" }\n',
				"maligator.build.ts":
					'export default { entry: "src/main.mjs", modules: { aliases: { "app-store": "./src/store.mjs", "node:os": "./src/os.mjs" } } };\n',
				"src/main.mjs": `import { embedFile } from "maligator:assets";
import { platform } from "node:os";
import { name } from "app-store";
console.log(name, platform(), embedFile("../label.txt").text().trim());
`,
				"src/store.mjs": 'export const name = "store";\n',
				"src/os.mjs": 'export const platform = () => "replaced";\n',
				"label.txt": "label\n",
			});
			const artifact = path.join(root, "deployed");
			const built = installed(project, cli, [
				"build",
				"--production",
				"--artifact",
				artifact,
			]);
			expect(built.status, built.stderr).toBe(0);
			expect(built.stdout).toBe(`${artifact}\n`);
			expect(readFileSync(path.join(artifact, "LICENSE"))).toEqual(
				readFileSync(path.join(repositoryRoot, "LICENSE")),
			);
			rmSync(project, { recursive: true });
			const installation = path.resolve(cli, "../..");
			renameSync(installation, `${installation}-gone`);
			try {
				const run = installed(root, path.join(artifact, "bin/app"), []);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe("store replaced label\n");
			} finally {
				renameSync(`${installation}-gone`, installation);
			}
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"refuses a damaged runtime file and keeps the last executable",
		() => {
			const project = projectWith(realpathSync(scratchRoot()), {
				"package.json": '{ "name": "app", "type": "module" }\n',
				"main.mjs": 'console.log("first");\n',
			});
			const cache = realpathSync(scratchRoot());
			const build = () => installed(project, cli, ["build", "main.mjs"], cache);
			const built = build();
			expect(built.status, built.stderr).toBe(0);
			const product = built.stdout.trim();
			const digest = sha256(product);
			const archive = path.join(runtime, "lib/libmal_runtime.a");
			const bytes = readFileSync(archive);
			const damaged = Buffer.from(bytes);
			damaged[damaged.length >> 1]! ^= 1;
			const expectRefusal = (result: ReturnType<typeof build>) => {
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(archive);
				expect(result.stderr).toMatch(/damaged/);
				expect(result.stderr).toContain(`delete ${runtime}`);
				expect(result.stderr).toMatch(/install .*again/);
			};
			writeFileSync(archive, damaged);
			try {
				expectRefusal(build());
				writeFileSync(path.join(project, "main.mjs"), 'console.log("second");\n');
				expectRefusal(build());
				expect(sha256(product)).toBe(digest);
			} finally {
				writeFileSync(archive, bytes);
			}
			expect(build().status).toBe(0);
			expect(installed(project, product, []).stdout).toBe("second\n");
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"refuses a linker that is damaged or can't run",
		() => {
			const project = projectWith(realpathSync(scratchRoot()), {
				"package.json": '{ "name": "app", "type": "module" }\n',
				"main.mjs": 'console.log("linked");\n',
			});
			const cache = realpathSync(scratchRoot());
			const run = (...args: ReadonlyArray<string>) =>
				installed(project, cli, args, cache);
			const installation = path.resolve(cli, "../..");
			const linker = path.join(installation, "libexec", LINKER_EXECUTABLE);
			const packaged = existsSync(path.join(installation, "package.json"));
			const expectLinkerFailure = (message: string, reason: RegExp) => {
				expect(message).toContain(linker);
				expect(message).toMatch(reason);
				expect(message).toMatch(/install .*again/);
				if (packaged) expect(message).toContain(`delete ${installation}`);
				else expect(message).toContain("all of its files");
			};
			// A new file each time: macOS ends a program whose own file was written to.
			const intact = `${linker}.intact`;
			renameSync(linker, intact);
			try {
				const bytes = readFileSync(intact);
				bytes[bytes.length >> 1]! ^= 1;
				writeFileSync(linker, bytes, { mode: 0o755 });
				const damaged = run("build", "main.mjs");
				expect(damaged.status).toBe(1);
				expectLinkerFailure(damaged.stderr, /damaged/);
				const doctor = run("doctor");
				const report = doctor.stdout
					.split("\n")
					.find((line) => line.startsWith("[missing] Linker:"));
				expect(doctor.status).toBe(1);
				expectLinkerFailure(report ?? "", /damaged/);
				chmodSync(linker, 0o644);
				const unusable = run("build", "main.mjs");
				expect(unusable.status).toBe(1);
				expectLinkerFailure(unusable.stderr, /missing|can't be executed/);
			} finally {
				renameSync(intact, linker);
			}
			expect(run("run", "main.mjs").stdout).toBe("linked\n");
		},
		BUILD_TIMEOUT_MS,
	);

	test("never advises to delete the directory that a copied executable is in", () => {
		const project = projectWith(realpathSync(scratchRoot()), {
			"package.json": '{ "name": "app", "type": "module" }\n',
			"main.mjs": "",
		});
		const copied = path.join(project, "bin/maligator");
		mkdirSync(path.dirname(copied));
		copyFileSync(cli, copied);
		const linker = path.join(project, "libexec", LINKER_EXECUTABLE);
		const doctor = installed(project, copied, ["doctor"]);
		const report = doctor.stdout
			.split("\n")
			.find((line) => line.startsWith("[missing] Linker:"));
		expect(doctor.status).toBe(1);
		expect(report).toContain(linker);
		expect(report).toMatch(/install Maligator again/);
		expect(doctor.stdout).not.toContain(`delete ${project}`);
	});

	test("says what to do about a place that can't hold the executable", () => {
		const project = projectWith(realpathSync(scratchRoot()), {
			"package.json": '{ "name": "app", "type": "module" }\n',
			"main.mjs": "",
		});
		const products = path.join(project, ".cache/mal-build/development");
		const refusal = () => {
			const refused = installed(project, cli, ["build", "main.mjs"]);
			expect(refused.status).toBe(1);
			return refused.stderr;
		};
		mkdirSync(path.join(products, "app"), { recursive: true });
		expect(refusal()).toMatch(
			/^error: .*\/app is a directory, .* choose another name\n$/,
		);
		rmSync(products, { recursive: true });
		chmodSync(path.dirname(products), 0o555);
		try {
			expect(refusal()).toMatch(
				/^error: .*development can't be written, .* build again\n$/,
			);
		} finally {
			chmodSync(path.dirname(products), 0o755);
		}
	});

	test.each<{ name: string; files: Record<string, string> }>([
		{ name: "without a package.json", files: {} },
		{
			name: "with the lockfiles of two package managers",
			files: { "package.json": "{}", "package-lock.json": "{}", "bun.lock": "" },
		},
	])("adds no runtime to a project $name, and says what to do", ({ files }) => {
		const project = projectWith(realpathSync(scratchRoot()), {
			...files,
			"main.mjs": "",
		});
		const target = PACK_TARGETS.find((candidate) => candidate !== hostTarget)!;
		const refused = installed(project, cli, ["build", "main.mjs", "--target", target]);
		expect(refused.status).toBe(1);
		expect(refused.stderr).toMatch(
			new RegExp(
				`^error: .*${runtimePackageName(target)}@${MALIGATOR_VERSION}; .*package\\.json.*\\n$`,
			),
		);
		expect(readdirSync(project).sort()).toEqual(
			[...Object.keys(files), "main.mjs"].sort(),
		);
	});

	test("names the package that another target needs in CI, and changes nothing", () => {
		const files = {
			"package.json": '{ "name": "app", "type": "module" }\n',
			"package-lock.json": "{}\n",
			"maligator.build.ts": `import { writeFileSync } from "node:fs";
writeFileSync("ran", "");
export default { entry: "main.mjs" };
`,
			"main.mjs": "",
		};
		const project = projectWith(realpathSync(scratchRoot()), files);
		const target = PACK_TARGETS.find((candidate) => candidate !== hostTarget)!;
		const refused = installed(project, cli, ["build", "--target", target], undefined, {
			CI: "true",
		});
		expect(refused.status).toBe(1);
		expect(refused.stdout).toBe("");
		expect(refused.stderr).toMatch(
			new RegExp(
				`^error: .* '(npm install .*${runtimePackageName(target)}@${MALIGATOR_VERSION})' .*\\n$`,
			),
		);
		expect(readdirSync(project).sort()).toEqual(Object.keys(files).sort());
	});

	test(
		"switches Intl languages from the installation and matches each clean build",
		() => {
			const project = projectWith(realpathSync(scratchRoot()), {
				"package.json": '{ "name": "app", "type": "module" }\n',
				"main.mjs": `import { execution } from "maligator:process";
const tags = ["nl", "de"];
const each = (format) => tags.map(format);
console.log(JSON.stringify({
	languages: execution.config.engine.intl.languages,
	supported: Intl.NumberFormat.supportedLocalesOf(tags),
	amounts: each((tag) => new Intl.NumberFormat(tag).format(1234.5)),
	dates: each((tag) => new Intl.DateTimeFormat(tag, { timeZone: "UTC" }).format(0)),
	lists: each((tag) => new Intl.ListFormat(tag).format(["1", "2"])),
}));
`,
			});
			const profile = `(version 1) (allow default) (deny network*) (deny file-read* (subpath ${JSON.stringify(realpathSync(repositoryRoot))}))`;
			const run = (executable: string, args: ReadonlyArray<string>, home: string) => {
				const environment = { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };
				const result = linksMachO
					? installed(
							project,
							"/usr/bin/sandbox-exec",
							["-p", profile, executable, ...args],
							home,
							environment,
						)
					: installed(project, executable, args, home, environment);
				expect(result.status, result.stderr).toBe(0);
				return result.stdout;
			};
			const warm = realpathSync(scratchRoot());
			const build = (
				root: string,
				languages: "all" | ReadonlyArray<string> | undefined,
			) => {
				writeFileSync(
					path.join(project, "maligator.build.ts"),
					`export default ${JSON.stringify({ engine: { intl: { languages } } })};\n`,
				);
				const executable = run(cli, ["build", "main.mjs", "--jobs", "3"], root).trim();
				return { digest: sha256(executable), output: run(executable, [], root) };
			};
			const english = {
				languages: [],
				supported: [],
				amounts: ["1,234.5", "1,234.5"],
				dates: ["1/1/1970", "1/1/1970"],
				lists: ["1 and 2", "1 and 2"],
			};
			let coldEnglish: ReturnType<typeof build> | undefined;
			for (const [languages, output] of [
				[undefined, english],
				[
					["nl"],
					{
						languages: ["nl"],
						supported: ["nl"],
						amounts: ["1.234,5", "1,234.5"],
						dates: ["1-1-1970", "1/1/1970"],
						lists: ["1 en 2", "1 and 2"],
					},
				],
				[
					"all",
					{
						languages: "all",
						supported: ["nl", "de"],
						amounts: ["1.234,5", "1.234,5"],
						dates: ["1-1-1970", "1.1.1970"],
						lists: ["1 en 2", "1 und 2"],
					},
				],
				[undefined, english],
			] as const) {
				const switched = build(warm, languages);
				expect(JSON.parse(switched.output)).toEqual(output);
				if (languages === undefined && coldEnglish !== undefined) {
					expect(switched).toEqual(coldEnglish);
					continue;
				}
				// The path of a project is part of its programs, so the clean build needs the same one.
				const records = path.join(project, ".cache");
				renameSync(records, `${records}-warm`);
				try {
					const cold = build(realpathSync(scratchRoot()), languages);
					expect(cold).toEqual(switched);
					if (languages === undefined) coldEnglish = cold;
				} finally {
					rmSync(records, {
						recursive: true,
						force: true,
						maxRetries: 10,
						retryDelay: 100,
					});
					renameSync(`${records}-warm`, records);
				}
			}
		},
		BRIDGE_TIMEOUT_MS,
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
			const built = installed(project, cli, ["build", "main.mjs"]);
			expect(built.status, built.stderr).toBe(0);
			const product = built.stdout.trim();
			const args = ["1; if (true) { 6 * 7 }", "return p + offset", "node:test"];
			const expected = "42 true true\n15 true true\nfunction true\n47 function true\n";
			const run = installed(project, product, args);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(expected);
			const digest = sha256(product);

			writeFileSync(
				path.join(project, "maligator.build.ts"),
				'export default { engine: { eval: "compile-check" } };\n',
			);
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
		({ name, loader, listed, direct }) => {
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
			const cache = realpathSync(scratchRoot());
			const buildProduct = (
				build = () => installed(project, cli, ["build", "main.mjs"], cache),
			) => {
				const built = build();
				expect(built.status, built.stderr).toBe(0);
				return built.stdout.trim();
			};
			const buildAndRun = (label: string, build?: Parameters<typeof buildProduct>[0]) => {
				const product = buildProduct(build);
				const run = installed(project, product, keys);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(`${label} ${answers}\n`.repeat(2));
				return product;
			};

			const product = buildAndRun("bridged");
			expect(statSync(product).size).toBeLessThan(WITHOUT_COMPILER_BYTES);
			writeFileSync(path.join(project, "label.txt"), "edited\n");
			buildAndRun("edited");
			writeFileSync(path.join(project, "bridge.mjs"), direct);
			buildAndRun("edited");
			writeFileSync(path.join(project, "bridge.mjs"), listed);
			const restarted = sha256(buildAndRun("edited"));
			expect(
				sha256(buildProduct(() => installed(project, cli, ["build", "main.mjs"]))),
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
			expect(sha256(buildProduct())).toBe(restarted);
		},
		BRIDGE_TIMEOUT_MS,
	);

	/** An environment with the machine's C compiler, and a log of what the CLI starts. */
	function compilerEnvironment(vendor: string) {
		const tools = path.join(realpathSync(scratchRoot()), "tools");
		const log = path.join(tools, "starts");
		mkdirSync(tools);
		const logged = (name: string, program: string) => {
			const file = path.join(tools, name);
			writeExecutableFixture(
				file,
				`#!/bin/sh\necho ${name} >> '${log}'\nexec '${program}' "$@"\n`,
			);
			return file;
		};
		logged("pkg-config", toolOutput("/bin/sh", ["-c", "command -v pkg-config"]));
		const compiler: () => Record<string, string> = linksMachO
			? () => {
					logged("cc", "/usr/bin/cc");
					return { DEVELOPER_DIR: toolOutput("/usr/bin/xcode-select", ["-p"]) };
				}
			: () => {
					const { ZIG, ZIG_GLOBAL_CACHE_DIR } = withSharedZigCache({});
					return {
						ZIG: logged("zig", ZIG!),
						ZIG_GLOBAL_CACHE_DIR: ZIG_GLOBAL_CACHE_DIR!,
					};
				};
		return {
			environment: {
				...compiler(),
				PATH: tools,
				PKG_CONFIG_PATH: vendor,
			},
			startsDuring: (operation: () => void): ReadonlyArray<string> => {
				writeFileSync(log, "");
				operation();
				return readFileSync(log, "utf8").split("\n").filter(Boolean);
			},
		};
	}

	const paths = {
		includeDirs: ["vendor"],
		libraryDirs: ["vendor"],
		libraries: ["readings"],
	};
	test.each([
		{
			from: "a shared library of pkg-config",
			find: { pkgConfig: "readings" },
			link: "shared",
		},
		{ from: "a static library in its paths", find: paths, link: "static" },
		{ from: "a shared library in its paths", find: paths, link: "shared" },
		{
			from: "sources",
			find: { includeDirs: ["vendor"], sources: ["vendor/readings.c"] },
			link: undefined,
		},
	] as const)(
		"calls $from, which starts no compiler until its files change",
		({ find, link }) => {
			const { project, vendor, writeHeader, writeLibrary } = readingsProject(find, link);
			const { environment, startsDuring } = compilerEnvironment(vendor);
			const cache = realpathSync(scratchRoot());
			const buildAndRun = (output: string) =>
				startsDuring(() => {
					const built = installed(project, cli, ["build"], cache, environment);
					expect(built.status, built.stderr).toBe(0);
					const run = installed(project, built.stdout.trim(), []);
					expect(run.status, run.stderr).toBe(0);
					expect(run.stdout).toBe(output);
				});

			expect(buildAndRun("1,2,3\n")).not.toEqual([]);
			expect(buildAndRun("1,2,3\n")).toEqual([]);
			writeHeader(10);
			expect(buildAndRun("10,20,30\n")).not.toEqual([]);
			writeLibrary(4);
			buildAndRun("40,50,60\n");
			expect(buildAndRun("40,50,60\n")).toEqual([]);
		},
		5 * BUILD_TIMEOUT_MS,
	);

	test(
		"inspects, declares and checks a C library, and says what a project lacks",
		() => {
			const { project, vendor } = readingsProject({
				includeDirs: ["vendor"],
				sources: ["vendor/readings.c"],
			});
			const { environment } = compilerEnvironment(vendor);
			const cache = realpathSync(scratchRoot());
			const run = (...args: ReadonlyArray<string>) =>
				installed(project, cli, args, cache, environment);
			const inspected = run("ffi", "inspect", "readings");
			expect(inspected.status, inspected.stderr).toBe(0);
			expect(inspected.stdout).toContain("1 of 1 functions bound");
			expect(run("ffi", "types").status).toBe(0);
			expect(readFileSync(path.join(project, "maligator-ffi.d.ts"), "utf8")).toContain(
				"readings_each",
			);
			expect(run("ffi", "check").status).toBe(1);
			expect(run("ffi", "check", "--update").status).toBe(0);
			expect(run("ffi", "check").status).toBe(0);
			const probe = run("ffi", "check", "readings", "--probe", "readings.test.mjs");
			expect(probe.status).toBe(1);
			expect(probe.stderr).toMatch(/^error: .* source checkout\n$/);

			const ready = run("doctor");
			expect(ready.status, ready.stdout).toBe(0);
			expect(ready.stdout).toContain("[ok] C library readings: from its sources\n");
			const linker = path.resolve(cli, "../../libexec", LINKER_EXECUTABLE);
			for (const found of [
				`Linker: ${linker}`,
				`Cache: ${path.join(cache, linksMachO ? "Library/Caches" : "cache", "maligator")}${path.sep}`,
				`Runtime for ${hostTarget!}: ${runtime}`,
				`Runtime with eval: ${runtime}`,
				"C compiler: ",
			])
				expect(ready.stdout).toContain(`[ok] ${found}`);

			const remedy = linksMachO ? "xcode-select --install" : "maligator ffi setup";
			const lacking = installed(project, cli, ["doctor"]);
			expect(lacking.status).toBe(1);
			expect(lacking.stdout).toMatch(
				new RegExp(`^\\[missing\\] C compiler: .*${remedy}`, "m"),
			);
			const failed = installed(project, cli, ["build"]);
			expect(failed.status).toBe(1);
			expect(failed.stderr).toContain(remedy);
		},
		2 * BUILD_TIMEOUT_MS,
	);
});
