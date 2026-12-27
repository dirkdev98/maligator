import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { noParseWork } from "../../src/compiler/frontend/parse-work.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { locate } from "../../src/compiler/lowered-declaration.ts";
import { sourceNodeModuleIds } from "../../src/compiler/node-host.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import type { ModuleShape } from "../../src/compiler/source.ts";
import { sha256 } from "./program.ts";

function load(source: string, commonJS = false) {
	const id = commonJS ? "parcel.cjs" : "parcel.mjs";
	return [lowerCandidateModule, lowerModuleDeclarations].map((lower) => {
		const shapes: Array<ModuleShape> = [];
		const result = lower(id, "dependency", source, {
			digest: sha256,
			commonJS: commonJS ? [] : undefined,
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
