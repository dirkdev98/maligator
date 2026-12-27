import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { noParseWork } from "../../src/compiler/frontend/parse-work.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { locate } from "../../src/compiler/lowered-declaration.ts";
import { sourceNodeModuleIds } from "../../src/compiler/node-host.ts";
import type { RequestAliases } from "../../src/compiler/request-names.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import type { ModuleShape } from "../../src/compiler/source.ts";
import { sha256 } from "./program.ts";

function load(source: string, commonJS = false, aliases?: RequestAliases) {
	const id = commonJS ? "parcel.cjs" : "parcel.mjs";
	return [lowerCandidateModule, lowerModuleDeclarations].map((lower) => {
		const shapes: Array<ModuleShape> = [];
		const result = lower(id, "dependency", source, {
			digest: sha256,
			commonJS: commonJS ? [] : undefined,
			aliases,
			onShape: (shape) => shapes.push(shape),
		});
		return { ...result, shape: shapes[0]! };
	});
}

test("ordinary CommonJS never allocates a loader flow", () => {
	const loaderWork = { flows: 0, bodies: 0 };
	lowerCandidateModule(
		"parcel.cjs",
		"dependency",
		"const quantity = 2; exports.pack = (count) => count + quantity;",
		{ commonJS: [], digest: sha256 },
		{ loaderWork },
	);
	expect(loaderWork.flows).toBe(0);
});

test("parses nested module.require bodies once", () => {
	const work = noParseWork();
	const parsed = parseProgram(
		'exports.load = () => () => module.require("./parcel.cjs");',
		{
			goal: "script",
			commonJS: true,
			names: new NameTable(0),
			work,
		},
	);
	expect(parsed).not.toBeInstanceOf(Rejection);
	expect(work.parsedBodies).toBe(2);
});

test("records a created loader's literal file before a later computed builtin fallback", () => {
	for (const { shape } of load(`
		import { createRequire } from "node:module";
		const load = createRequire(import.meta.url);
		take(load("./parcel.cjs"));
		take(load(request));
	`)) {
		const requests = shape.imports.map(
			({ require, specifier, line, column }) =>
				`${line}:${column} ${require ?? specifier}`,
		);
		expect(requests).toEqual([
			"4:13 ./parcel.cjs",
			...sourceNodeModuleIds.map((name) => `5:8 ${name}`),
		]);
	}
});

test("visits named factory seeds before the uses of imported factories", () => {
	for (const { createdRequireSites, inputs } of load(`
		import holder, { createRequire as make } from "node:module";
		const first = make("/depot/first.cjs");
		const second = holder.createRequire("/depot/second.cjs");
	`)) {
		const bases = [...createdRequireSites].map(([offset, base]) => {
			const { line, column } = locate(inputs.lineStarts, offset);
			return `${line}:${column + 1} ${base}`;
		});
		expect(bases).toEqual(["4:25 /depot/second.cjs", "3:17 /depot/first.cjs"]);
	}
});

test("links a guessed file through a bundler loader returned by an immediately called function", () => {
	for (const { shape } of load(`
		import { createRequire } from "node:module";
		const load = createRequire(import.meta.url);
		const bundled = ((fallback) => useLoader ? load : fallback)(handler);
		bundled("./parcel.cjs");
	`)) {
		const requests = shape.imports.flatMap(({ require, guessed, line, column }) =>
			guessed ? [`${line}:${column} ${require}`] : [],
		);
		expect(requests).toEqual(["5:11 ./parcel.cjs"]);
	}
});

test("keeps the written wrapper request when an alias asks for the same module", () => {
	const [candidate, control] = load(
		`
		module.require("node:path");
		const load = module.require;
		load("node:path");
	`,
		true,
	);
	expect(candidate!.shape.imports).toEqual(control!.shape.imports);
});

test("locates a computed builtin lookup at the start of its call", () => {
	for (const { shape } of load("consume(globalThis.process.getBuiltinModule(request));"))
		expect(
			shape.imports.map(
				({ specifier, line, column }) => `${line}:${column} ${specifier}`,
			),
		).toEqual(sourceNodeModuleIds.map((name) => `1:9 ${name}`));
});

test("links source builtins at the first stored lookup function", () => {
	const [candidate, control] = load(`
		consume({ load: process.getBuiltinModule });
		process.getBuiltinModule(request);
	`);
	expect(control!.shape.imports.length).toBeGreaterThan(0);
	expect(candidate!.shape.imports).toEqual(control!.shape.imports);
});

test("links no source builtins for a computed process member without a lookup spelling", () => {
	const [candidate, control] = load(
		'require("node:path"); consume(process[selector]);',
		true,
	);
	expect(candidate!.shape.imports).toEqual(control!.shape.imports);
});

test("discovers worker paths by the written noncomputed callee name", () => {
	const [candidate, control] = load(
		`
		const { join: combine } = require("node:path");
		consume(combine(__dirname, "unlisted.cjs"));
		consume((0, path.join)(__dirname, "listed.cjs"));
		consume(path["join"](__dirname, "computed.cjs"));
	`,
		true,
	);
	expect(control!.shape.workerRequests?.map(({ specifier }) => specifier)).toEqual([
		"../listed.cjs",
	]);
	expect(candidate!.shape.workerRequests).toEqual(control!.shape.workerRequests);
});

test.each([
	["a name of the wrapper", "exports = LOADER;", sourceNodeModuleIds],
	["the arguments of a function", "() => { arguments = LOADER; };", sourceNodeModuleIds],
	["a `var` with a name of the wrapper", "var exports = LOADER;", []],
	["the variable of a loop", "var load; for (load of [LOADER]);", sourceNodeModuleIds],
	[
		"the object of a `with` that can take a compound assignment",
		"var load = LOADER; with (crate) load += 1;",
		sourceNodeModuleIds,
	],
])("a loader that %s gets links what its uses can load", (_target, source, expected) => {
	const factory = 'crate.createRequire("/parcel.cjs")';
	for (const { shape } of load(source.replace("LOADER", factory), true))
		expect(shape.imports.map(({ specifier }) => specifier)).toEqual(expected);
});

test("a script creates no loader for a file", () => {
	const source =
		'const { createRequire } = crate; createRequire("/parcel.cjs")("./tray.cjs");';
	const options = { digest: sha256, script: "sloppy" } as const;
	for (const lower of [lowerCandidateModule, lowerModuleDeclarations]) {
		const { inputs, createdRequireSites } = lower(
			"crate.js",
			"dependency",
			source,
			options,
		);
		expect(inputs.imports).toEqual([]);
		expect(createdRequireSites.size).toBe(0);
	}
});

test("a file that is only resolved has its last request", () => {
	const source = 'require.resolve("./tray.cjs"); require.resolve("./tray.cjs");';
	for (const { shape } of load(source, true))
		expect(shape.imports).toEqual([
			{ specifier: "./tray.cjs", resolveOnly: true, names: [], line: 1, column: 48 },
		]);
});

const HOST_ALIASES: RequestAliases = {
	"loader-kit": "node:module",
	"runtime-kit": "node:process",
};

test.each([
	{
		loader: "an imported factory",
		source: `import { createRequire } from "loader-kit";
			const load = createRequire(import.meta.url);
			load("./parcel.cjs");`,
		created: "2:17",
	},
	{
		loader: "a factory behind an imported lookup",
		source: `import { getBuiltinModule } from "runtime-kit";
			const load = getBuiltinModule("node:module").createRequire(import.meta.url);
			load("./parcel.cjs");`,
		created: "2:49",
	},
	{
		loader: "a dynamic import",
		source: `const { createRequire } = await import("loader-kit");
			const load = createRequire(import.meta.url);
			load("./parcel.cjs");`,
		created: "2:17",
	},
	{
		loader: "a CommonJS require",
		commonJS: true,
		source: `const { createRequire } = require("loader-kit");
			const load = createRequire(__filename);
			load("./parcel.cjs");`,
		created: "2:17",
	},
])(
	"links the file that a loader asks for when its module has an alias: $loader",
	({ source, commonJS, created }) => {
		for (const { createdRequireSites, inputs } of load(source, commonJS, HOST_ALIASES)) {
			const sites = [...createdRequireSites].map(([offset, base]) => {
				const { line, column } = locate(inputs.lineStarts, offset);
				return { at: `${line}:${column + 1}`, base };
			});
			expect(sites).toEqual([{ at: created, base: "" }]);
			expect(inputs.imports).toContainEqual(
				expect.objectContaining({ require: "./parcel.cjs", line: 3, column: 9 }),
			);
		}
	},
);

test.each([
	'export { createRequire } from "loader-kit";',
	'export * from "loader-kit";',
	'export { getBuiltinModule } from "runtime-kit";',
])(
	"links every source builtin for a loader that leaves through an alias: %s",
	(source) => {
		for (const { shape } of load(source, false, HOST_ALIASES))
			expect(shape.imports.map(({ specifier }) => specifier)).toEqual(
				sourceNodeModuleIds,
			);
	},
);

test.each([
	"var __filename = pick();",
	"var __filename;",
	"function __filename() {}",
])("the base of a loader is not the file once that declares the name: %s", (declaration) => {
	const source = `const load = require("node:module").createRequire(__filename);
		load("./parcel.cjs");`;
	const bases = (text: string) =>
		load(text, true).map(({ createdRequireSites }) => [...createdRequireSites.values()]);
	expect(bases(source)).toEqual([[""], [""]]);
	expect(bases(`${source}\n${declaration}`)).toEqual([[], []]);
});

test("a loader that the module exports leaves the calls of its functions alone", () => {
	for (const { shape } of load(`
		import { createRequire } from "node:module";
		const load = createRequire("/depot/first.cjs");
		export { load };
		function weigh(parcel) { return Promise.resolve(parcel); }
		weigh("./parcel.cjs");
	`))
		expect(shape.imports.map(({ specifier }) => specifier)).toEqual(sourceNodeModuleIds);
});

test.each([
	{
		from: "a loader that the module makes",
		source: `const load = createRequire("/depot/first.cjs");
			function open() { return () => load("./parcel.cjs"); }`,
		requests: ["./parcel.cjs"],
	},
	{
		from: "a loader that another function assigns",
		source: `let load;
			function open() { return load("./parcel.cjs"); }
			function prepare() { load = make("/depot/first.cjs"); }
			const make = createRequire;`,
		requests: ["./parcel.cjs"],
	},
	{
		from: "a loader that a function in it makes",
		source: `function open() {
				return () => crate.createRequire("/depot/first.cjs")("./parcel.cjs");
			}`,
		requests: ["./parcel.cjs"],
	},
	{
		from: "a loader that a function which asks for its parameter has",
		source: `function open() { return request("./parcel.cjs"); }
			const load = createRequire("/depot/first.cjs");
			function request(name) { return load(name); }`,
		requests: ["./parcel.cjs"],
	},
])("finds what a function asks for with $from", ({ source, requests }) => {
	const header = 'import { createRequire } from "node:module";\n';
	for (const { inputs } of load(header + source))
		expect(
			inputs.imports.flatMap(({ require }) => (require === undefined ? [] : [require])),
		).toEqual(requests);
});

test.each([
	{ base: "its own `import.meta`", source: 'new URL("./sorter.cjs", import.meta.url);' },
	{
		base: "the address that a constant of the module has",
		source: 'new URL("./sorter.cjs", here);',
	},
	{
		base: "the folder of its file",
		source: 'path.join(__dirname, "sorter.cjs");',
		commonJS: true,
	},
])(
	"finds the file for a worker that a function gets from $base",
	({ source, commonJS }) => {
		const here = commonJS ? "" : "const here = import.meta.url;";
		for (const { shape } of load(
			`${here} function find() { return ${source} }`,
			commonJS,
		))
			expect(shape.workerRequests?.map(({ specifier }) => specifier)).toEqual([
				commonJS ? "../sorter.cjs" : "./sorter.cjs",
			]);
	},
);

test("a function that gives a module of loaders to others links every source builtin", () => {
	for (const { shape } of load('take(function () { return import("node:module"); });'))
		expect(shape.imports.map(({ specifier }) => specifier)).toEqual(
			expect.arrayContaining(sourceNodeModuleIds),
		);
});

test("finds what a function resolves with an `import.meta` from a variable", () => {
	for (const { shape } of load(`
		const meta = import.meta;
		function find() { return meta.resolve("crate"); }
	`))
		expect(shape.importMetaSpecifiers).toEqual(["crate"]);
});

test("a function that passes `module` on makes a parameter's request count", () => {
	const source = `
		function open(require) { return require("crate"); }
		function start() { return open(module); }
	`;
	for (const { shape } of load(source, true))
		expect(shape.imports.map(({ require }) => require)).toEqual(["crate"]);
});

test("reads only the functions that a loader can get to", () => {
	const loaderWork = { flows: 0, bodies: 0 };
	lowerCandidateModule(
		"parcel.mjs",
		"dependency",
		`import { createRequire } from "node:module";
		const load = createRequire("/depot/first.cjs");
		const open = () => load("./parcel.cjs");
		function weigh(parcel) { return () => parcel.weight + limit; }
		function count(parcels) { return parcels.map((parcel) => weigh(parcel)); }
		const limit = 20;`,
		{ digest: sha256 },
		{ loaderWork },
	);
	expect(loaderWork).toEqual({ flows: 1, bodies: 2 });
});

test("registers the worker file that a resolved request has an alias for", () => {
	for (const { shape } of load('new Worker(require.resolve("#sorter"));', true, {
		"#sorter": { require: "./sorter.cjs" },
	}))
		expect(shape.workerRequests?.map(({ specifier }) => specifier)).toEqual([
			"../sorter.cjs",
		]);
});

test.each([
	["a function", "function require(name) { return name; }"],
	["a variable with a value", "var require = (name) => name;"],
	["a variable that a pattern fills", "var { require } = { require: (name) => name };"],
	["the variable of a loop", "for (var require of [(name) => name]);"],
])("%s called require gets a request as it is written", (_declaration, source) => {
	const calls = 'require("#sorter"); require.resolve("#tray");';
	const [candidate] = load(`${source} ${calls}`, true, {
		"#sorter": { require: "./sorter.cjs" },
		"#tray": { require: "./tray.cjs" },
	});
	const names = candidate!.declarations.flatMap(({ families }) =>
		[...families.values()].flatMap(({ ir }) => ir.names),
	);
	expect(names).toEqual(expect.arrayContaining(["#sorter", "#tray"]));
	expect(names).not.toEqual(expect.arrayContaining(["./sorter.cjs"]));
	expect(names).not.toEqual(expect.arrayContaining(["./tray.cjs"]));
});

test("a variable called require keeps that of the file until it has a value", () => {
	const source = 'var require = require("#sorter"); require("#sorter");';
	const [candidate] = load(source, true, { "#sorter": { require: "./sorter.cjs" } });
	expect(candidate!.shape.imports.map(({ require }) => require)).toEqual([
		"./sorter.cjs",
		"#sorter",
	]);
});

test.each([
	["a constant", 'const key = "getBuiltinModule"; process[key]("node:test");'],
	["a template", "const key = `getBuiltinModule`; process[key]('node:test');"],
	["a list", 'const [key] = ["getBuiltinModule"]; process[key]("node:test");'],
	["a pattern", 'const key = "getBuiltinModule", { [key]: load } = process; load("node:test");'],
])("a lookup whose name is in %s links what it can load", (_place, source) => {
	for (const commonJS of [false, true])
		for (const { shape } of load(source, commonJS))
			expect(shape.imports.map(({ specifier }) => specifier)).toEqual(sourceNodeModuleIds);
});
