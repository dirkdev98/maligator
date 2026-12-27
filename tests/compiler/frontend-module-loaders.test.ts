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
	const loaderWork = { flows: 0 };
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

test("registers the worker file that a resolved request has an alias for", () => {
	for (const { shape } of load('new Worker(require.resolve("#sorter"));', true, {
		"#sorter": { require: "./sorter.cjs" },
	}))
		expect(shape.workerRequests?.map(({ specifier }) => specifier)).toEqual([
			"../sorter.cjs",
		]);
});
