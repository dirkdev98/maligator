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
		loader: "a dynamic import with options",
		source: `const { createRequire } = await import("loader-kit", {});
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

test.each(["var __filename = pick();", "function __filename() {}"])(
	"the base of a loader is not the file once that declares the name: %s",
	(declaration) => {
		const source = `const load = require("node:module").createRequire(__filename);
		load("./parcel.cjs");`;
		const bases = (text: string) =>
			load(text, true).map(({ createdRequireSites }) => [
				...createdRequireSites.values(),
			]);
		expect(bases(source)).toEqual([[""], [""]]);
		expect(bases(`${source}\n${declaration}`)).toEqual([[], []]);
	},
);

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
	for (const options of ["", ", {}"])
		for (const { shape } of load(
			`take(function () { return import("node:module"${options}); });`,
		))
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

test("a constant whose text doubles again and again names no loader", () => {
	const sums = Array.from(
		{ length: 16 },
		(_, at) => `const a${at + 1} = a${at} + a${at};`,
	);
	const source = `export function pack() {
			void import.meta;
			const a0 = "${"a".repeat(8192)}"; ${sums.join(" ")}
			return () => a16;
		}`;
	expect(requestsOf(source)).toEqual([]);
});

test("reads a function in another one only if a loader can get to it", () => {
	const loaderWork = { flows: 0, bodies: 0 };
	lowerCandidateModule(
		"parcel.cjs",
		"dependency",
		`(() => {
			const crate = require("./crate.cjs");
			const open = (name) => require(name);
			function weigh(parcel) { return () => parcel.weight + limit; }
			function count(parcels) { return parcels.map((parcel) => weigh(parcel)); }
			const limit = 20;
		})();`,
		{ digest: sha256, commonJS: [] },
		{ loaderWork },
	);
	expect(loaderWork).toEqual({ flows: 1, bodies: 3 });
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
	[
		"a pattern",
		'const key = "getBuiltinModule", { [key]: load } = process; load("node:test");',
	],
	[
		"a string with an escape",
		'const key = "getBuiltin\\u004dodule"; process[key]("node:test");',
	],
	[
		"a template with an escape",
		"const key = `getBuiltin\\x4dodule`; process[key]('node:test');",
	],
	[
		"a key with an escape",
		'const { "\\x67etBuiltinModule": load } = process; pick(load);',
	],
])("a lookup whose name is in %s links what it can load", (_place, source) => {
	for (const commonJS of [false, true])
		for (const { shape } of load(source, commonJS))
			expect(shape.imports.map(({ specifier }) => specifier)).toEqual(
				sourceNodeModuleIds,
			);
});

test("a function that a later one of a script replaces asks for nothing", () => {
	const source = `function open() { return process.getBuiltinModule("node:test"); }
		function open() { return 42; }`;
	const { inputs } = lowerCandidateModule("crate.js", "dependency", source, {
		digest: sha256,
		script: "sloppy",
	});
	expect(inputs.imports).toEqual([]);
});

/** What a module asks for beside the source builtins that a loader gone astray links. */
function requestsOf(source: string, commonJS = false, aliases?: RequestAliases) {
	const [candidate] = load(source, commonJS, aliases);
	return candidate!.shape.imports.flatMap(
		({ specifier, require, written, createdRequireBase, resolveOnly }) => {
			if (sourceNodeModuleIds.includes(specifier)) return [];
			const does = resolveOnly ? "resolves" : require === undefined ? "imports" : "loads";
			const from =
				createdRequireBase === undefined ? "" : ` from ${createdRequireBase || "."}`;
			return [`${does} ${written ?? require ?? specifier}${from}`];
		},
	);
}

test.each([
	[
		"gives a variable the function that gets a loader",
		'import { createRequire } from "node:module";',
		`let use;
		function fill() { use = (load) => load("./tray.cjs"); }
		fill();
		use(createRequire(import.meta.url));`,
		["loads ./tray.cjs from ."],
	],
	[
		"has the name of a loader from a constant",
		'import * as all from "node:module";',
		`const key = "createRequire", base = "/depot/first.cjs";
		function open(any) { return any[key](base)("./tray.cjs"); }
		open(all);`,
		["loads ./tray.cjs from /depot/first.cjs"],
	],
	[
		"changes the URL of the module through a variable",
		'import { createRequire } from "node:module";',
		`const meta = import.meta;
		function move() { meta.url = "file:///depot/first.mjs"; }
		move();
		createRequire(import.meta.url)("./tray.cjs");`,
		[],
	],
])("follows a function that %s", (_does, imports, code, requests) => {
	expect(requestsOf(`${imports} ${code}`)).toEqual(requests);
	expect(requestsOf(`${imports} (() => { ${code} })();`)).toEqual(requests);
});

test.each([
	["a member", "const find = import.meta.resolve;"],
	["a pattern", "const { resolve: find } = import.meta;"],
])("finds what a function resolves by a name from %s", (_source, declaration) => {
	const [candidate] = load(`${declaration} function open() { return find("crate"); }`);
	expect(candidate!.shape.importMetaSpecifiers).toEqual(["crate"]);
});

const made = 'import { createRequire as make } from "node:module"; ';
const own = `${made}const open = make(import.meta.url); `;

test.each([
	["a template", "require(`./tray.cjs`);", "./tray.cjs"],
	["a constant", 'const file = "./tray.cjs"; require(file);', "./tray.cjs"],
	["a sum", 'require("./tray" + ".cjs");', "./tray.cjs"],
	["a sum with a constant", 'const end = ".cjs"; require(`./tray` + end);', "./tray.cjs"],
	[
		"a constant of a constant",
		'const a = "./tray.cjs"; const b = a; require(b);',
		"./tray.cjs",
	],
])("a require finds the file that %s names", (_request, source, file) => {
	expect(requestsOf(source, true)).toEqual([`loads ${file}`]);
	expect(requestsOf(source.replace("require(", "require.resolve("), true)).toEqual([
		`resolves ${file}`,
	]);
	expect(requestsOf(own + source.replace("require(", "open("))).toEqual([
		`loads ${file} from .`,
	]);
});

test.each([
	["a template", "import(`./tray.mjs`);"],
	["a sum", 'import("./tray" + ".mjs");'],
	["a constant", 'const file = "./tray.mjs"; const open = () => import(file);'],
])("an import of a module that %s names links it", (_request, source) => {
	for (const commonJS of [false, true])
		expect(requestsOf(source, commonJS)).toEqual(["imports ./tray.mjs"]);
});

test.each([
	["a variable that changes", 'let file = "./tray.cjs"; file = pick(); require(file);'],
	["a parameter", 'const file = "./tray.cjs"; ((file) => require(file))(pick());'],
	["a template with a value", "require(`./${pick()}.cjs`);"],
	["a sum with a value", 'require("./" + pick());'],
])("%s is no request", (_request, source) => {
	expect(requestsOf(source, true)).toEqual([]);
	expect(requestsOf(source.replace("require(", "import("), true)).toEqual([]);
});

test.each([
	["another variable", 'const open = require; open("./tray.cjs");'],
	["a parameter", 'function use(open) { return open("./tray.cjs"); } use(require);'],
	["a parameter of an arrow function", '((open) => open("./tray.cjs"))(require);'],
	["a property", 'const kit = { open: require }; kit.open("./tray.cjs");'],
	["what a function gives", 'const get = () => require; get()("./tray.cjs");'],
])("the require of a file finds a file as %s", (_place, source) => {
	expect(requestsOf(source, true)).toEqual(["loads ./tray.cjs"]);
});

test.each([
	["a pattern", 'const { resolve } = require; resolve("./tray.cjs");'],
	["a variable", 'const find = require.resolve; find("./tray.cjs");'],
	["another name of require", 'const open = require; open.resolve("./tray.cjs");'],
])("a resolve from %s only finds the file", (_place, source) => {
	expect(requestsOf(source, true)).toEqual(["resolves ./tray.cjs"]);
	expect(
		requestsOf(
			own +
				source
					.replace("require", "open")
					.replace("open = open", "find = open")
					.replace("open.resolve(", "find.resolve("),
		),
	).toEqual(["resolves ./tray.cjs from ."]);
});

test("a created resolve doesn't load the file", () => {
	expect(requestsOf(`${own}open.resolve("./tray.cjs");`)).toEqual([
		"resolves ./tray.cjs from .",
	]);
	expect(requestsOf(`${own}open.resolve("./tray.cjs"); open("./tray.cjs");`)).toEqual([
		"loads ./tray.cjs from .",
	]);
});

test.each([
	["a property", 'const kit = { open }; kit.open("./tray.cjs");'],
	["a pattern", 'const kit = { open }; const { open: load } = kit; load("./tray.cjs");'],
	[
		"a property of a property",
		'const kit = { inner: { open } }; kit.inner.open("./tray.cjs");',
	],
	["a property that is set", 'const kit = {}; kit.open = open; kit.open("./tray.cjs");'],
	["what a function gives", 'function get() { return open; } get()("./tray.cjs");'],
	["an argument", 'function use(load) { return load("./tray.cjs"); } use(open);'],
])("a created loader finds a file as %s", (_place, source) => {
	expect(requestsOf(own + source)).toEqual(["loads ./tray.cjs from ."]);
});

test("a call of a class gets nothing that a field of it has", () => {
	expect(requestsOf(`${own}class Kit { tool = open }; Kit("./tray.cjs");`)).toEqual([]);
	expect(requestsOf(`${own}function kit() { return open; } kit("./tray.cjs");`)).toEqual([
		"loads ./tray.cjs from .",
	]);
});

test("a function and an object that refer to themselves end the search for loaders", () => {
	const source =
		"const kit = { open }; kit.kit = kit; function get() { return get; } get(kit);";
	expect(requestsOf(own + source)).toEqual([]);
});

test.each([
	["a constant", "const here = import.meta.url; const open = make(here);", "."],
	["a pattern", "const { url: here } = import.meta; const open = make(here);", "."],
	["a filename", "const { filename } = import.meta; const open = make(filename);", "."],
	["a path of a URL", "const open = make(fileURLToPath(import.meta.url));", "."],
	[
		"a URL",
		'const open = make(new URL("./kit/a.mjs", import.meta.url));',
		"../kit/a.mjs",
	],
	[
		"a URL above it",
		'const open = make(new URL("../kit/a.mjs", import.meta.url));',
		"../../kit/a.mjs",
	],
	[
		"a constant path",
		'const at = "/depot/a.cjs"; const open = make(at);',
		"/depot/a.cjs",
	],
])("a loader made from %s finds files from there", (_base, source, base) => {
	expect(requestsOf(`${made}${source} open("./tray.cjs");`)).toEqual([
		`loads ./tray.cjs from ${base}`,
	]);
});

test("a loader made from a path next to the file finds files from there", () => {
	const factory = 'require("node:module").createRequire';
	expect(
		requestsOf(`${factory}(__dirname + "/kit/a.cjs")("./tray.cjs");`, true),
	).toContain("loads ./tray.cjs from ../kit/a.cjs");
	expect(
		requestsOf(`${factory}(__filename)("./tray.cjs"); var __filename;`, true),
	).toContain("loads ./tray.cjs from .");
});

test.each([
	[
		"a file name that changes",
		'require("node:module").createRequire(__filename)("./tray.cjs"); __filename = pick();',
		true,
	],
	[
		"a file name that a function changes",
		'() => { __filename = pick(); }; require("node:module").createRequire(__filename)("./tray.cjs");',
		true,
	],
	["a URL that changes", `import.meta.url = pick(); ${own}open("./tray.cjs");`, false],
	["no path", `${made}make("")("./tray.cjs");`, false],
	["a relative path", `${made}make("./kit/a.cjs")("./tray.cjs");`, false],
	[
		"a directory",
		`${made}make(new URL("./kit/", import.meta.url))("./tray.cjs");`,
		false,
	],
	["another URL", `${made}make(new URL("./a.mjs", pick()))("./tray.cjs");`, false],
])("a loader made from %s finds no file", (_base, source, commonJS) => {
	expect(requestsOf(source, commonJS)).not.toContainEqual(
		expect.stringContaining("./tray.cjs"),
	);
});

test.each([
	[
		"a method called createRequire",
		"const kit = { createRequire: () => (name) => name }; notify(kit.createRequire(import.meta.url)(REQUEST));",
	],
	[
		"a function that also has a loader",
		`${own}function pick(name) { return { open, name }.name; } notify(pick(REQUEST));`,
	],
	[
		"a variable that has had a loader",
		`${made}let open = make(import.meta.url); open = (name) => name; notify(open(REQUEST));`,
	],
	[
		"a variable that gets one or the other",
		`${made}const open = test ? make(import.meta.url) : (name) => name; notify(open(REQUEST));`,
	],
])("%s gets the text that the program has", (_callee, source) => {
	const aliases = { "#path": "node:path", "#tray": "maligator:alias/tray" };
	for (const [written, require] of Object.entries(aliases)) {
		const [candidate] = load(
			source.replace("REQUEST", JSON.stringify(written)),
			false,
			aliases,
		);
		const names = candidate!.declarations.flatMap(({ families }) =>
			[...families.values()].flatMap(({ ir }) => ir.names),
		);
		expect(names).toContain(written);
		expect(names).not.toContain(require);
		// The loader itself still finds the module by it.
		expect(candidate!.shape.imports).toContainEqual(
			expect.objectContaining({ require, written, createdRequireBase: "" }),
		);
	}
});

test("a require that the file assigns gets the text that the program has", () => {
	for (const change of ["require = (name) => name;", "() => { require = null; };"]) {
		const [candidate] = load(`${change} notify(require("#path"));`, true, {
			"#path": "node:path",
		});
		const names = candidate!.declarations.flatMap(({ families }) =>
			[...families.values()].flatMap(({ ir }) => ir.names),
		);
		expect(names).toContain("#path");
		expect(names).not.toContain("node:path");
		expect(candidate!.shape.imports).toMatchObject([
			{ require: "node:path", written: "#path" },
		]);
	}
});

test.each([
	[
		"a require that the file assigns",
		'notify(require.resolve("#tray")); require = pick();',
	],
	["another name of require", 'const load = require; notify(load.resolve("#tray"));'],
])(
	"%s resolves the file that an alias stands for by the text of the program",
	(_loader, source) => {
		const [candidate] = load(source, true, { "#tray": "./tray.cjs" });
		const names = candidate!.declarations.flatMap(({ families }) =>
			[...families.values()].flatMap(({ ir }) => ir.names),
		);
		expect(names).toContain("#tray");
		expect(candidate!.shape.imports).toMatchObject([
			{ specifier: "./tray.cjs", written: "#tray", resolveOnly: true },
		]);
	},
);

test.each([
	["a loader of the file", 'open("#path");'],
	["another name of it", 'const load = open; load("#path");'],
	[
		"a loader of the lookup",
		'process.getBuiltinModule("node:module").createRequire(import.meta.url)("#path");',
	],
])("%s gets what an alias stands for", (_loader, source) => {
	const [candidate, control] = load(own + source, false, { "#path": "node:path" });
	expect(candidate!.shape.imports).toEqual(control!.shape.imports);
	const texts = [candidate!, control!].map(({ declarations }) =>
		declarations.flatMap(({ families }) =>
			[...families.values()].flatMap(({ ir }) => ir.names),
		),
	);
	expect(texts[0]).toContain("node:path");
	expect(texts[0]).toEqual(texts[1]);
});

test.each([
	["a computed key", 'import.meta["resolve"]("sorter");'],
	["a comma", '(0, import.meta.resolve)("sorter");'],
	["a constant", 'const find = import.meta.resolve; find("sorter");'],
	["a request in a constant", 'const name = "sorter"; import.meta.resolve(name);'],
])("import.meta.resolve finds a package through %s", (_way, source) => {
	const [candidate] = load(source);
	expect(candidate!.shape.importMetaSpecifiers).toEqual(["sorter"]);
});

test("a worker finds its file with an escape in the name of its directory", () => {
	const [candidate] = load('new Worker(__dirn\\u0061me + "/sorter.cjs");', true);
	expect(candidate!.shape.workerRequests).toMatchObject([{ specifier: "../sorter.cjs" }]);
});
