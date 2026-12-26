import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { isCompileError } from "../../src/compiler/diagnostics.ts";
import { build, BuildSession } from "../../src/driver/build.ts";
import type { BuildOptions, BuildOutcome } from "../../src/driver/build.ts";
import { buildsNative, preparedPack, removeProjects, scratchRoot } from "./support.ts";

const cliEntry = path.resolve(import.meta.dirname, "../../src/index.ts");

afterAll(removeProjects);

type Files = Readonly<Record<string, string>>;

function write(root: string, files: Files): void {
	for (const [file, text] of Object.entries(files)) {
		const target = path.join(root, file);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, text);
	}
}

function projectWith(files: Files): string {
	const root = path.join(realpathSync(scratchRoot()), "app");
	write(root, { "package.json": '{ "name": "app", "type": "module" }\n', ...files });
	return root;
}

const config = (aliases: Files) =>
	`export default ${JSON.stringify({ modules: { aliases } })};\n`;

describe.skipIf(!buildsNative)("module aliases", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	const maligator = (root: string, args: ReadonlyArray<string>) =>
		spawnSync(process.execPath, [cliEntry, ...args], {
			cwd: root,
			env: {
				...process.env,
				MALIGATOR_CACHE_DIR: path.join(root, "../cache"),
				MALIGATOR_RUNTIME_PACK: pack,
			},
			encoding: "utf8",
		});

	/** What the program prints, one JSON value per line. */
	function printed(files: Files, aliases: Files, entry = "src/main.mjs"): Array<unknown> {
		return printedProject(
			projectWith({ ...files, "maligator.build.ts": config(aliases) }),
			entry,
		);
	}

	function printedProject(root: string, entry: string): Array<unknown> {
		const { status, stdout, stderr } = maligator(root, ["run", entry]);
		expect(status, stderr).toBe(0);
		return stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as unknown);
	}

	test("a relative target names a project file, whichever module asks", () => {
		expect(
			printed(
				{
					"src/main.mjs": `import { name } from "app-store";
import { nested } from "./deep/nested.mjs";
import { again } from "./re-export.mjs";
const { name: dynamic } = await import("app-store");
console.log(JSON.stringify([name, nested, dynamic, again]));
`,
					"src/re-export.mjs": 'export { name as again } from "app-store";\n',
					"src/deep/nested.mjs":
						'import * as store from "app-store";\nexport const nested = store.name;\n',
					"src/store.mjs": 'export const name = "store";\n',
				},
				{ "app-store": "./src/store.mjs" },
			),
		).toEqual([["store", "store", "store", "store"]]);
	});

	test("only the exact specifier is replaced, once", () => {
		expect(
			printed(
				{
					"src/main.mjs": `import first from "first";
import second from "second";
import sub from "first/sub";
import self from "self";
import local from "./local.mjs";
import other from "./deep/other.mjs";
console.log(JSON.stringify([first, second, sub, self, local, other]));
`,
					"src/local.mjs": 'export default "written";\n',
					"src/deep/local.mjs": 'export default "deep";\n',
					"src/deep/other.mjs": 'export { default } from "../deep/local.mjs";\n',
					"src/replaced.mjs": 'export default "replaced";\n',
					...Object.fromEntries(
						["first", "second", "self"].flatMap((name) => [
							[`node_modules/${name}/package.json`, `{ "type": "module" }`],
							[`node_modules/${name}/index.js`, `export default "${name}";\n`],
						]),
					),
					"node_modules/first/sub": 'throw new Error("unreached");\n',
					"node_modules/first/package.json":
						'{ "type": "module", "exports": { ".": "./index.js", "./sub": "./sub.js" } }',
					"node_modules/first/sub.js": 'export default "first/sub";\n',
				},
				{
					first: "second",
					second: "first",
					self: "self",
					"./local.mjs": "./src/replaced.mjs",
				},
			),
		).toEqual([["second", "first", "first/sub", "self", "replaced", "deep"]]);
	});

	test("CommonJS requests go through the same replacements", () => {
		expect(
			printed(
				{
					"src/main.cjs": `const path = require("node:path");
const { created } = require("./created.mjs");
const show = (file) => path.relative(process.cwd(), file);
function shadowed(require) { return require("node:os"); }
const missing = [];
// A failed require also names the files that led to it.
const note = (error) => missing.push([error.code, error.message.split("\\n")[0]]);
try { require("absent"); } catch (error) { note(error); }
try { require("node:tty"); } catch (error) { note(error); }
const imported = import("node:tty").catch(note);
imported.then(() => console.log(JSON.stringify([
	require("app-store").name,
	module.require("app-store").name,
	show(require.resolve("app-store")),
	require("app-path") === path,
	require("node:os").platform(),
	show(require.resolve("node:os")),
	shadowed((name) => name),
	missing,
	created,
])));
`,
					"src/created.mjs": `import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
export const created = [load("app-store").name, load("node:os").platform()];
`,
					"src/store.cjs": 'exports.name = "store";\n',
					"src/fake-os.cjs": 'exports.platform = () => "fake";\n',
				},
				{
					"app-store": "./src/store.cjs",
					"app-path": "node:path",
					"node:os": "./src/fake-os.cjs",
					absent: "./src/absent.cjs",
					"node:tty": "./src/absent.cjs",
				},
				"src/main.cjs",
			),
		).toEqual([
			[
				"store",
				"store",
				"src/store.cjs",
				true,
				"fake",
				"src/fake-os.cjs",
				"node:os",
				[
					["MODULE_NOT_FOUND", "Cannot find module 'absent'"],
					["MODULE_NOT_FOUND", "Cannot find module 'node:tty'"],
					["ERR_MODULE_NOT_FOUND", "Cannot find module 'node:tty'"],
				],
				["store", "fake"],
			],
		]);
	});

	test("built-in modules are replaced and named by aliases, except in the runtime's own sources", () => {
		expect(
			printed(
				{
					"src/main.mjs": `import { join } from "app-path";
import { readFile } from "app-fs";
import { fakeEvents } from "node:events";
import { EventEmitter } from "real-events";
import { posix } from "path";
import * as files from "node:fs";
const dynamicPath = await import("app-path");
const dynamicFake = await import("node:events");
console.log(JSON.stringify([
	join("a", "b"),
	dynamicPath.join === join,
	fakeEvents,
	dynamicFake.fakeEvents,
	typeof EventEmitter,
	posix.sep,
	files.marker,
	new TextDecoder().decode(await readFile("package.json")).length > 0,
]));
`,
					"src/events.mjs": "export const fakeEvents = true;\n",
					"src/files.mjs": 'export const marker = "fake";\n',
				},
				{
					"app-path": "node:path",
					"app-fs": "node:fs/promises",
					"node:events": "./src/events.mjs",
					"real-events": "node:events",
					"node:fs": "./src/files.mjs",
				},
			),
		).toEqual([["a/b", true, true, true, "function", "/", "fake", true]]);
	});

	test("import.meta.resolve, data modules, workers and embedded files follow aliases", () => {
		const root = projectWith({
			"src/main.mjs": `import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { embedDirectory, embedFile } from "our-assets";
import settings from "app-settings" with { type: "json" };
const worker = new Worker(new URL("./job.mjs", import.meta.url));
const [answer] = await once(worker, "message");
await worker.terminate();
console.log(JSON.stringify([
	import.meta.resolve("app-store"),
	import.meta.resolve("./job.mjs"),
	import.meta.resolve("node:os"),
	import.meta.resolve("app-path"),
]));
console.log(JSON.stringify(settings));
console.log(JSON.stringify(answer));
console.log(JSON.stringify([
	embedFile("generated:notes").text(),
	embedDirectory("app-pages").files().map((file) => file.path),
]));
`,
			"src/store.mjs": 'export const name = "store";\n',
			"src/real-job.mjs": `import { parentPort } from "node:worker_threads";
import { name } from "app-store";
parentPort.postMessage(name);
`,
			"settings.json": '{ "size": 3 }',
			"content/notes.txt": "notes",
			"content/pages/home.html": "home",
			"maligator.build.ts": config({
				"app-store": "./src/store.mjs",
				"app-settings": "./settings.json",
				"./job.mjs": "./src/real-job.mjs",
				"node:os": "./src/store.mjs",
				"app-path": "node:path",
				"our-assets": "maligator:assets",
				"generated:notes": "./content/notes.txt",
				"app-pages": "./content/pages",
			}),
		});
		const [resolved, ...rest] = printedProject(root, "src/main.mjs");
		const store = pathToFileURL(path.join(root, "src/store.mjs")).href;
		const worker = pathToFileURL(path.join(root, "src/real-job.mjs")).href;
		expect(resolved).toEqual([store, worker, store, "node:path"]);
		expect(rest).toEqual([{ size: 3 }, "store", ["notes", ["home.html"]]]);
	});

	test("tests resolve aliases while their harness keeps its own modules", () => {
		const root = projectWith({
			"store.test.mjs": `import { expect, test } from "maligator:test";
import { name } from "app-store";
import { writeFileSync } from "node:fs";
test("reads the replacement", () => {
	expect(name).toBe("store");
	expect(writeFileSync).toBe("fake");
});
`,
			"src/store.mjs": 'export const name = "store";\n',
			"src/files.mjs": 'export const writeFileSync = "fake";\n',
			"maligator.build.ts": config({
				"app-store": "./src/store.mjs",
				"node:fs": "./src/files.mjs",
			}),
		});
		const { status, stdout, stderr } = maligator(root, ["test"]);
		expect(status, stdout + stderr).toBe(0);
	});

	test("a target the build can't use is reported where the alias is requested", () => {
		const root = projectWith({
			"src/main.mjs": 'import { name } from "app-store";\nconsole.log(name);\n',
			"maligator.build.ts": config({ "app-store": "./src/absent.mjs" }),
		});
		const missing = maligator(root, ["build", "src/main.mjs"]);
		expect(missing.status).toBe(1);
		expect(missing.stderr).toMatch(
			/^src\/main\.mjs:1:22: .*"app-store".*modules\.aliases.*src\/absent\.mjs/m,
		);

		write(root, {
			"maligator.build.ts": config({ "app-store": "maligator:internal/workers" }),
		});
		const reserved = maligator(root, ["build", "src/main.mjs"]);
		expect(reserved.status).toBe(1);
		expect(reserved.stderr).toMatch(/modules\.aliases.*"app-store".*reserved/);
	});

	describe("`imports` entries that name a built-in", () => {
		const manifest = (imports: Readonly<Record<string, unknown>>) =>
			JSON.stringify({ name: "app", type: "module", imports });

		test("load it in static and dynamic imports, as in Node", () => {
			const root = projectWith({
				"package.json": manifest({
					"#fs": { node: "fs", default: "./absent.mjs" },
					"#by-kind": { import: "os", require: "./absent.cjs" },
					"#node/*": "*",
				}),
				"main.mjs": `import { existsSync } from "#fs";
import { sep } from "#node/path";
export { EOL } from "#by-kind";
const dynamic = await import("#fs");
const { platform } = await import("#by-kind");
console.log(existsSync("main.mjs"), sep, dynamic.existsSync === existsSync, platform());
console.log(import.meta.resolve("#fs"), import.meta.resolve("#by-kind"));
`,
			});
			const node = execFileSync(process.execPath, ["main.mjs"], {
				cwd: root,
				encoding: "utf8",
			});
			const { status, stdout, stderr } = maligator(root, ["run", "main.mjs"]);
			expect(status, stderr).toBe(0);
			expect(stdout).toBe(node);
		});

		// Node looks for a file with the name of the built-in here.
		test("load it in require, by the conditions of require", () => {
			const files = {
				"package.json": manifest({
					"#fs": { node: "fs", default: "./absent.cjs" },
					"#by-kind": { import: "./absent.mjs", require: "path" },
				}),
				"main.cjs": `console.log(JSON.stringify([
	require("#fs") === require("node:fs"),
	require("#by-kind") === require("node:path"),
]));
`,
			};
			expect(printed(files, {}, "main.cjs")).toEqual([[true, true]]);
		});

		test("follow an edit of package.json", async () => {
			const root = projectWith({
				"package.json": manifest({ "#separator": "path" }),
				"main.mjs": 'import { sep } from "#separator";\nconsole.log(sep);\n',
				"separator.mjs": 'export const sep = "from a file";\n',
			});
			const session = new BuildSession();
			const run = async () => {
				const { product } = await build(
					{
						entry: path.join(root, "main.mjs"),
						output: path.join(root, "../out/app"),
						pack,
						store: path.join(root, "../store"),
						schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
						persistence: "full",
					},
					undefined,
					session,
				);
				return execFileSync(product.path, { encoding: "utf8" }).trim();
			};
			try {
				expect(await run()).toBe("/");
				write(root, { "package.json": manifest({ "#separator": "./separator.mjs" }) });
				expect(await run()).toBe("from a file");
				write(root, { "package.json": manifest({ "#separator": "path" }) });
				expect(await run()).toBe("/");
			} finally {
				await session.close();
			}
		});
	});

	describe("reuse", () => {
		const files: Files = {
			"main.mjs":
				'import { user } from "./user.mjs";\nimport { other } from "./other.mjs";\nconsole.log(user(), other());\n',
			"user.mjs":
				'import { name } from "app-store";\nexport function user() { return name(); }\n',
			"other.mjs": 'export function other() { return "offset"; }\n',
			"first.mjs": 'export function name() { return "first"; }\n',
			"second.mjs": 'export function name() { return "second"; }\n',
		};

		function options(root: string, aliases: Files): BuildOptions {
			return {
				entry: path.join(root, "main.mjs"),
				output: path.join(root, "../out/app"),
				aliases: Object.fromEntries(
					Object.entries(aliases).map(([name, target]) => [
						name,
						path.join(root, target),
					]),
				),
				pack,
				store: path.join(root, "../store"),
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
				persistence: "full",
			};
		}
		const run = (outcome: BuildOutcome) =>
			execFileSync(outcome.product.path, { encoding: "utf8" }).trim();
		const emitted = ({ trace }: BuildOutcome) => trace.counters.emissions;

		test.each(["a restart", "a session"])(
			"%s rebuilds only what a changed alias reaches",
			async (kind) => {
				const root = projectWith(files);
				const session = kind === "a session" ? new BuildSession() : undefined;
				const make = (aliases: Files) =>
					build(options(root, aliases), undefined, session);
				try {
					const cold = await make({ "app-store": "first.mjs" });
					expect(run(cold)).toBe("first offset");
					expect((await make({ "app-store": "first.mjs" })).mode).toBe("unchanged");

					const changed = await make({ "app-store": "second.mjs" });
					expect(run(changed)).toBe("second offset");
					expect(emitted(changed)).toBeGreaterThan(0);
					expect(emitted(changed)).toBeLessThan(emitted(cold));

					// "offset" holds the name, but no request of the program does.
					const unrelated = await make({ "app-store": "second.mjs", fs: "first.mjs" });
					expect(run(unrelated)).toBe("second offset");
					expect(emitted(unrelated)).toBe(0);

					const back = await make({ "app-store": "first.mjs" });
					expect(run(back)).toBe("first offset");
					expect(emitted(back)).toBe(0);
				} finally {
					await session?.close();
				}
			},
		);

		test.each(["a restart", "a session"])(
			"%s notices the file of an alias appear and go",
			async (kind) => {
				const root = projectWith(files);
				const session = kind === "a session" ? new BuildSession() : undefined;
				const make = () =>
					build(options(root, { "app-store": "late.mjs" }), undefined, session);
				const fails = async () => {
					const error = await make().then(
						() => undefined,
						(reason: unknown) => reason,
					);
					expect(isCompileError(error), String(error)).toBe(true);
				};
				try {
					await fails();
					write(root, { "late.mjs": files["first.mjs"]! });
					expect(run(await make())).toBe("first offset");
					rmSync(path.join(root, "late.mjs"));
					await fails();
				} finally {
					await session?.close();
				}
			},
		);
	});
});
