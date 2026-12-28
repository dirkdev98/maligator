import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { build } from "../../src/driver/build.ts";
import { STRESS_ENV } from "../../src/test-harness.ts";
import {
	buildsNative,
	evaluatesSource,
	preparedPack,
	prepareHostEvalPack,
	removeProjects,
	scratchRoot,
} from "../poc/support.ts";

type Files = Readonly<Record<string, string>>;

afterAll(removeProjects);

const made =
	'import { createRequire } from "node:module";\nconst open = createRequire(import.meta.url);\n';
const CRATES = {
	"tray.cjs": 'module.exports = "tray";',
	"deep/tray.cjs": 'module.exports = "deep tray";',
};

const DISK_ENGINE = {
	eval: true,
	regexp: true,
	temporal: true,
	intl: { enabled: true, languages: "all" },
} as const;

describe.skipIf(!buildsNative)("a program that finds files in another way", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	interface Settings {
		readonly aliases?: Files;
		/** Lets the program load what isn't in it from the disk, with this pack. */
		readonly evalPack?: string;
		readonly helper?: true;
	}

	/** What a program prints, whose first file starts it. It has to do so with a collection at each step too. */
	async function printed(
		files: Files,
		{ aliases, evalPack, helper }: Settings = {},
	): Promise<Array<string>> {
		const root = realpathSync(scratchRoot());
		for (const [file, text] of Object.entries(files)) {
			const target = path.join(root, file);
			mkdirSync(path.dirname(target), { recursive: true });
			writeFileSync(target, text);
		}
		const output = path.join(root, "program");
		await build({
			entry: path.join(root, Object.keys(files)[0]!),
			output,
			pack: evalPack ?? pack,
			...(evalPack === undefined ? {} : { engine: DISK_ENGINE, realms: true }),
			persistence: "off",
			store: `${output}.store`,
			schedule: { helpers: helper ? 1 : 0, coordinatorCompiles: !helper, spawn: "eager" },
			...(aliases && {
				aliases: Object.fromEntries(
					Object.entries(aliases).map(([request, target]) => [
						request,
						target.startsWith("./") ? path.join(root, target) : target,
					]),
				),
			}),
		});
		const run = (env?: NodeJS.ProcessEnv) =>
			execFileSync(output, { encoding: "utf8", env: { ...process.env, ...env } });
		const text = run();
		expect(run(STRESS_ENV)).toBe(text);
		return text.trim().split("\n");
	}

	test("links CommonJS re-exports found by a compiler helper", async () => {
		const files = {
			"main.mjs": 'import { count } from "./forward.cjs"; console.log(count);',
			"forward.cjs": 'module.exports = require("./leaf.cts");',
			"leaf.cts": "const count: number = 9; exports.count = count;",
		};
		expect(await printed(files, { helper: true })).toEqual(["9"]);
	});

	test("preserves live state shared across an ESM cycle", async () => {
		const files = {
			"main.mjs": 'import { set } from "./counter.mjs"; console.log(set(7));',
			"counter.mjs":
				'import { read } from "./reader.mjs"; export let count = 0; export function set(value) { count = value; return read(); }',
			"reader.mjs":
				'import { count } from "./counter.mjs"; export function read() { return count; }',
		};
		expect(await printed(files, { helper: true })).toEqual(["7"]);
	});

	test("loads the files that constant requests name", async () => {
		const source = `const file = "./tray.cjs";
console.log(require(file), require(\`./tray.cjs\`), require("./deep" + "/tray.cjs"));
console.log(require.resolve(file).endsWith("/tray.cjs"));
import("./tray" + ".cjs").then((tray) => console.log(tray.default));
`;
		expect(await printed({ "main.cjs": source, ...CRATES })).toEqual([
			"tray tray deep tray",
			"true",
			"tray",
		]);
	});

	test("loads files with a loader that goes through objects and functions", async () => {
		const source = `${made}const kit = { open };
const { open: taken } = kit;
const get = () => open;
const use = (load) => load("./tray.cjs");
console.log(kit.open("./tray.cjs"), taken("./tray.cjs"), get()("./tray.cjs"), use(open));
`;
		expect(await printed({ "main.mjs": source, ...CRATES })).toEqual([
			"tray tray tray tray",
		]);
	});

	test("finds the files next to the path that a loader is made for", async () => {
		const source = `import { createRequire } from "node:module";
import { join } from "node:path";
const open = createRequire(new URL("./deep/index.cjs", import.meta.url));
console.log(open("./tray.cjs"), open("../tray.cjs"));
console.log(createRequire(join(import.meta.dirname, "deep", "index.cjs"))("./tray.cjs"));
`;
		expect(await printed({ "main.mjs": source, ...CRATES })).toEqual([
			"deep tray tray",
			"deep tray",
		]);
	});

	test("leaves a file that is only resolved unread", async () => {
		const source = `${made}console.log(open.resolve("./torn.cjs").endsWith("/torn.cjs"), open.resolve("node:path"));
`;
		expect(await printed({ "main.mjs": source, "torn.cjs": "!@" })).toEqual([
			"true node:path",
		]);
	});

	test.each([
		["the require of the file", "main.cjs", "let load = require;"],
		[
			"a loader that is made",
			"main.mjs",
			'import { createRequire } from "node:module";\nlet load = createRequire(import.meta.url);',
		],
	])(
		"gives %s what an alias stands for, and another function the text",
		async (_loader, main, start) => {
			const source = `${start}
const all = () => [load("names"), load("crate"), load("checks")];
const [names, crate, checks] = all();
console.log(names.sep, crate, typeof checks.strictEqual);
load = (text) => text;
console.log(...all());
`;
			expect(
				await printed(
					{ [main]: source, ...CRATES },
					{ aliases: { names: "node:path", crate: "./tray.cjs", checks: "node:assert" } },
				),
			).toEqual(["/ tray function", "names crate checks"]);
		},
	);

	test("resolves the file that an alias stands for, also once require can be another function", async () => {
		const source = `const find = require;
console.log(require.resolve("crate").endsWith("/tray.cjs"), require.resolve("names"));
console.log(find.resolve("lid").endsWith("/lid.cjs"));
require = { resolve: (text) => text };
console.log(require.resolve("crate"));
`;
		expect(
			await printed(
				{ "main.cjs": source, "lid.cjs": "!@", ...CRATES },
				{ aliases: { names: "node:path", crate: "./tray.cjs", lid: "./lid.cjs" } },
			),
		).toEqual(["true node:path", "true", "crate"]);
	});

	const NAMED = {
		"names.json": '"node:path"',
		"names.cjs": 'module.exports = "node:path";',
	};

	test("gives the text that a file has, also if a built-in is called that", async () => {
		const source = `const load = (open) => console.log(open("./names.json"), open("./names.cjs"));
load(require);
console.log(require("./names.json"), require("./names.cjs"));
const { createRequire } = require("node:module");
const open = createRequire(__filename);
load(open);
console.log(open("./names.json"), open("./names.cjs"));
import("./made.mjs");
`;
		const module = `${made}console.log(open("./names.json"), open("./names.cjs"));\n`;
		expect(await printed({ "main.cjs": source, "made.mjs": module, ...NAMED })).toEqual(
			Array(5).fill("node:path node:path"),
		);
	});

	test.skipIf(!evaluatesSource)(
		"gives a file from the disk the text that another one has",
		async () => {
			const source = `const { join } = require("node:path");
const at = (file) => join(__dirname, file);
const open = require("node:module").createRequire(at("main.cjs"));
console.log(require(at("names.json")), require(at("names.cjs")));
console.log(open(at("names.json")), open(at("names.cjs")));
require(at("loaded.cjs"));
`;
			const loaded = `console.log(require("./names.json"), require("./names.cjs"));
const open = require("node:module").createRequire(__filename);
console.log(open("./names.json"), open("./names.cjs"));
`;
			expect(
				await printed(
					{ "main.cjs": source, "loaded.cjs": loaded, ...NAMED },
					{ evalPack: prepareHostEvalPack() },
				),
			).toEqual(Array(4).fill("node:path node:path"));
		},
		30 * 60_000,
	);

	test("imports a built-in that the package names, also with an escape in its name", async () => {
		const source = `import { sep } from "\\x23names";
const { delimiter } = await import("#\\x6eames");
console.log(sep, delimiter);
`;
		expect(
			await printed({
				"main.mjs": source,
				"package.json": '{ "imports": { "#names": "path" } }',
			}),
		).toEqual(["/ :"]);
	});
});
