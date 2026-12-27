import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { sourceNodeModuleIds } from "../../src/compiler/node-host.ts";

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
	[
		'const { createRequire } = await import("node:\\u006dodule");',
		"an escaped specifier",
	],
	[
		'import M from "node:module";\nconst { createRequire } = M.valueOf();',
		"the module's valueOf",
	],
	[
		'import { Module } from "node:module";\nconst { createRequire } = Module.prototype.constructor;',
		"the module's prototype",
	],
	[
		'const { createRequire } = process["getBuiltin\\x4dodule"]("node:module");',
		"an escaped lookup",
	],
	[
		'const { process: p } = globalThis;\nconst { createRequire } = p.getBuiltinModule("module");',
		"the global object's process",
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
	["stores the loader", "globalThis.kept = load;"],
	["returns the loader", "export const get = () => load;"],
	["calls the loader through call", 'load.call(undefined, "node:test");'],
	["reads the loader back through valueOf", "load.valueOf()(key);"],
	["reuses the loader for another factory", 'export const next = load("node:module");'],
	["exports a variable that later holds the loader", "export var kept;\nkept = load;"],
])("a module that %s links every source builtin", (_, use) => {
	expect(linkedBuiltins(`${FACTORIES[0][0]}\n${loader}${use}`)).toEqual(EVERY);
});

test.each([
	["reads another export", "const { builtinModules } = await import('node:module');"],
	["hands process on", "typeof process.getBuiltinModule;\nshow(process);"],
	[
		"tests for a lookup",
		"const { getBuiltinModule = null } = process;\nif (getBuiltinModule != null) show();",
	],
	[
		"reads any property of process",
		`${FACTORIES[0][0]}\ntypeof createRequire;\nprocess[key];`,
	],
	["reads any global", "typeof process.getBuiltinModule;\nglobalThis[key];"],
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

test.each([
	["a hoisted var", "if (key) { var load = createRequire(import.meta.url); }\nload"],
	["a later assignment", "let load;\nload = createRequire(import.meta.url);\nload"],
	["an assignment used as a value", "let load;\n(load = createRequire(import.meta.url))"],
	[
		"a conditional",
		"const load = key ? undefined : createRequire(import.meta.url);\nload",
	],
	["a loop head", "for (let load = createRequire(import.meta.url); ; ) load"],
])("a loader held through %s links what its uses can request", (_, held) => {
	const linked = (request: string) =>
		linkedBuiltins(`${FACTORIES[0][0]}\n${held}(${request});`);
	expect(linked('"node:test"')).toEqual(TARGET);
	expect(linked("key")).toEqual(EVERY);
});

test.each([
	["an interop helper", "const wrap = (x) => ({ default: x });\nwrap(process).default"],
	["a class field", "class Host { process = process; }\nnew Host().process"],
	["a closure", "((host) => host)(process)"],
	["another module", 'import host from "./host.mjs";\nhost'],
])("a lookup on a process that comes through %s links what it requests", (_, host) => {
	expect(linkedBuiltins(`${host}.getBuiltinModule("node:test");`)).toEqual(TARGET);
	expect(linkedBuiltins(`${host}.getBuiltinModule(key);`)).toEqual(EVERY);
});

test("a loader name that every function reuses links what each loader requests", () => {
	const reuse = (requests: ReadonlyArray<string>) =>
		linkedBuiltins(
			[
				FACTORIES[0][0],
				"export const outer = (load) => load(key);",
				...requests.map(
					(request, index) =>
						`export function f${index}() { ${loader}return () => load(${request}); }`,
				),
			].join("\n"),
		);
	expect(reuse(['"node:fs"', '"node:test"', '"node:path"'])).toEqual(TARGET);
	expect(reuse(['"node:fs"', '"node:path"', "key"])).toEqual(EVERY);
});

test.each([
	["TypeScript", 'const m = require("node:module");\n(0, m.createRequire)(__filename)'],
	["esbuild", 'var m = require("module");\nvar r = (0, m.createRequire)(__filename);\nr'],
	[
		"Rollup",
		'var m = require("node:module");\nconst r = m.createRequire(__filename);\nr',
	],
	[
		"a redeclared require",
		'var require = require("module").createRequire(__filename);\nrequire',
	],
])("the CommonJS loader of %s links what its uses can request", (_, loader) => {
	expect(linkedBuiltins(`${loader}("node:test");`, true)).toEqual(TARGET);
	expect(linkedBuiltins(`${loader}(key);`, true)).toEqual(EVERY);
});

test("CommonJS that reads other exports of node:module links no source builtin", () => {
	expect(
		linkedBuiltins(
			'var m = require("node:module");\nexports.ids = m.builtinModules;',
			true,
		),
	).toEqual(NOTHING);
});

test("resolving names through a loader links no source builtin", () => {
	const resolve = "createRequire(import.meta.url).resolve";
	expect(
		linkedBuiltins(`${FACTORIES[0][0]}\n${resolve}(key);\n${resolve}("node:test");`),
	).toEqual(NOTHING);
});

test("a loader a CommonJS module exports links every source builtin", () => {
	const factory = 'const { createRequire } = require("node:module");\n';
	expect(
		linkedBuiltins(`${factory}exports.load = createRequire(__filename);`, true),
	).toEqual(EVERY);
});
