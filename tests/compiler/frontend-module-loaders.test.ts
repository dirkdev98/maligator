import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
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

test("records a created loader's literal file before a later computed builtin fallback", () => {
	const [candidate, control] = load(`
		import { createRequire } from "node:module";
		const load = createRequire(import.meta.url);
		take(load("./parcel.cjs"));
		take(load(request));
	`);
	expect(candidate!.shape.imports).toEqual(control!.shape.imports);
});

test("visits named factory seeds before the uses of imported factories", () => {
	const [candidate, control] = load(`
		import holder, { createRequire as make } from "node:module";
		const first = make("/depot/first.cjs");
		const second = holder.createRequire("/depot/second.cjs");
	`);
	expect([...candidate!.createdRequireSites]).toEqual([...control!.createdRequireSites]);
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
