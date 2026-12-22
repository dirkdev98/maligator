import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { sourceNodeModuleIds } from "../../src/compiler/node-host.ts";
import { analyzeModule } from "../../src/compiler/source.ts";

const EVERY = [...sourceNodeModuleIds].sort();
const NOTHING: ReadonlyArray<string> = [];
const TARGET = ["node:test"];

/** The builtins implemented in TypeScript that `source` makes an eval-off program link. */
function linkedBuiltins(source: string, commonJS = false): ReadonlyArray<string> {
	const { outline } = analyzeModule(
		commonJS ? "app/module.cjs" : "app/module.mjs",
		"entry",
		source,
		{
			digest: (bytes) => createHash("sha256").update(bytes).digest("hex"),
			...(commonJS ? { commonJS: [] } : {}),
		},
	);
	const specifiers = new Set(outline.imports.map(({ specifier }) => specifier));
	return EVERY.filter((id) => specifiers.has(id));
}

const FACTORIES = [
	['import { createRequire } from "node:module";', "a static import"],
	[
		'import { createRequire as make } from "module";\nconst createRequire = make;',
		"an alias",
	],
	['import * as m from "node:module";\nconst { createRequire } = m;', "the namespace"],
	[
		'const { createRequire } = process.getBuiltinModule("node:module");',
		"process.getBuiltinModule",
	],
	['const { createRequire } = await import("node:module");', "a dynamic import"],
	[
		'const { default: { createRequire } } = await import("module");',
		"a dynamic import's default",
	],
] as const;
const loader = "const load = createRequire(import.meta.url);\n";

test.each(FACTORIES)("a loader made by %j links what its uses can request", (factory) => {
	const linked = (use: string) => linkedBuiltins(`${factory}\n${loader}${use}`);
	expect(linked("console.log(typeof load);")).toEqual(NOTHING);
	expect(linked('load("node:test");')).toEqual(TARGET);
	expect(linked("load(process.argv[2]);")).toEqual(EVERY);
	expect(linked("export { load };")).toEqual(EVERY);
	expect(linkedBuiltins(`${factory}\nexport ${loader}`)).toEqual(EVERY);
});

test.each([
	["passes the loader on", "settle(load);"],
	["stores the loader", "export let kept;\nkept = load;"],
	["returns the loader", "export const get = () => load;"],
	["calls the loader through call", 'load.call(undefined, "node:test");'],
	["reads the loader back through valueOf", "load.valueOf()(key);"],
	["reuses the loader for another factory", 'export const next = load("node:module");'],
	["makes the loader in a loop head", "for (const own = load; ; ) own(key);"],
])("a module that %s links every source builtin", (_, use) => {
	expect(linkedBuiltins(`${FACTORIES[0][0]}\n${loader}${use}`)).toEqual(EVERY);
});

test.each([
	["reads another export", "const { builtinModules } = await import('node:module');"],
	["hands process on", "typeof process.getBuiltinModule;\nshow(process);"],
	[
		"shadows the factory",
		`${FACTORIES[0][0]}\nexport function own(createRequire) { return createRequire(key); }`,
	],
])("a module that %s links no source builtin", (_, source) => {
	expect(linkedBuiltins(source)).toEqual(NOTHING);
});

test("a promise of node:module that leaves the module links every source builtin", () => {
	expect(linkedBuiltins('export const later = import("node:module");')).toEqual(EVERY);
});

test("process.getBuiltinModule is followed through constants and patterns", () => {
	expect(
		linkedBuiltins('const { getBuiltinModule: get } = process;\nget("node:test");'),
	).toEqual(TARGET);
	expect(
		linkedBuiltins(
			"export function get(id) { const p = process; return p.getBuiltinModule(id); }",
		),
	).toEqual(EVERY);
	expect(linkedBuiltins("export const { getBuiltinModule } = process;")).toEqual(EVERY);
});

test("CommonJS follows the factory that require returns", () => {
	const factory = 'const { createRequire } = require("node:module");\n';
	expect(
		linkedBuiltins(`${factory}createRequire(__filename)("node:test");`, true),
	).toEqual(TARGET);
	expect(
		linkedBuiltins(`${factory}exports.load = createRequire(__filename);`, true),
	).toEqual(EVERY);
	expect(linkedBuiltins('exports.ids = require("module").builtinModules;', true)).toEqual(
		NOTHING,
	);
});
