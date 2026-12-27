import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { ModuleRole } from "../../src/compiler/graph.ts";
import {
	analyzeLoweredModule,
	lowerModuleDeclarations,
} from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { repositoryRoot, sha256 } from "./program.ts";

function compare(
	source: string,
	role: ModuleRole = "dependency",
	options: AnalyzeOptions = {},
	id = "fixture.js",
) {
	const input = { digest: sha256, ...options };
	const candidate = lowerCandidateModule(id, role, source, input);
	const control = lowerModuleDeclarations(id, role, source, input);
	expect(candidate.inputs).toEqual(control.inputs);
	expect(candidate.createdRequireSites).toEqual(control.createdRequireSites);
	expect(candidate.declarations).toEqual(control.declarations);
	const actual = analyzeLoweredModule(candidate);
	const expected = analyzeLoweredModule(control);
	expect(actual.outline).toEqual(expected.outline);
	return candidate;
}

test("binds imported names and re-exports in a complete module", () => {
	const source = [
		'import primary, { value as alternate, "some-name" as extra } from "./dep.js";',
		'import * as more from "./more.js";',
		'export * from "./extra.js";',
		'export * as everything from "./all.js";',
		'export { item as "alias-name" } from "./alias.js";',
		"export { alternate as external };",
		"function local() { return primary(alternate, extra, more); }",
		"export default local;",
	].join("\n");
	const result = compare(source);
	expect(result.moduleTarget("alternate")).toEqual({
		kind: "linked",
		ref: { specifier: "./dep.js", name: "value", local: "alternate" },
	});
});

test("separates static constants from function declarations", () => {
	compare("export const limit = 3;\nexport function reads() { return limit; }");
});

test("lowers a whole entry body and its launcher", () => {
	compare("\nnotify(5);\nfunction increment(value) { return value + 1; }", "entry");
});

test("resolves phase and attributed requests independently", () => {
	compare(
		[
			'import defer * as deferred from "./dep.js";',
			'import source actual from "./resource.js";',
			'import text from "./same.txt" with { type: "text" };',
			"export { deferred, actual, text };",
		].join("\n"),
	);
});

test("loads the origin-specific metadata cell for import.meta", () => {
	compare("export function location() { return import.meta.url; }");
});

test("records a dynamic-only dependency in the whole module", () => {
	compare('export function load() { return import("./lazy.js"); }');
});

test("records the selected data loader for a literal dynamic import attribute", () => {
	compare(
		'export function load() { return import("./payload.txt", { with: { type: "text" } }); }',
	);
});

test("runs top-level await in the module evaluation family", () => {
	compare("await ready();", "entry");
});

test("emits runtime operations for driver-generated data modules", () => {
	compare(
		'export default __maligator_bytes("AQID");',
		"dependency",
		{},
		"maligator:data:bytes:payload",
	);
});

test("follows a createRequire factory alias across declaration units", () => {
	compare(
		[
			'import { createRequire } from "node:module";',
			"const factory = createRequire;",
			'const load = factory("/fixture/entry.js");',
			'export function lookup() { return load("./dep.js"); }',
		].join("\n"),
	);
});

test("inherits a script directive after hashbang trivia", () => {
	const parsed = parseProgram(
		'#!/usr/bin/env node\r\n"use strict";\r\nfunction invalid(eval) {}',
		{
			goal: "script",
			names: new NameTable(0),
		},
	);
	expect(parsed).toBeInstanceOf(Rejection);
	expect(parsed).toMatchObject({
		kind: "syntax",
		message: "Unexpected eval or arguments in strict mode",
	});
});

test("allows a return at the root of a CommonJS wrapper", () => {
	const names = new NameTable(0);
	const source = "if (enabled) return;";
	expect(parseProgram(source, { goal: "script", names })).toMatchObject({
		kind: "syntax",
	});
	expect(
		parseProgram(source, { goal: "script", commonJS: true, names }),
	).not.toBeInstanceOf(Rejection);
});

test("returns the CommonJS wrapper to the runtime loader", () => {
	compare(
		"module.exports = require('./dep.js');",
		"entry",
		{ commonJS: [], loaded: true },
		"fixture.cjs",
	);
});

test("rejects exports of absent bindings after reading the complete file", () => {
	const parsed = parseProgram("export { missing };\nconst present = 1;", {
		goal: "module",
		names: new NameTable(0),
	});
	expect(parsed).toMatchObject({ kind: "syntax", start: "export { ".length });
});

test("matches complete compiler source files accepted by the candidate", () => {
	const root = join(repositoryRoot, "src");
	const differences: Array<string> = [];
	let accepted = 0;
	let equal = 0;
	for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
		if (!/\.[cm]?[jt]s$/.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
		const source = readFileSync(join(root, file), "utf8");
		const id = `src/${file}`;
		let candidate: ReturnType<typeof lowerCandidateModule>;
		try {
			candidate = lowerCandidateModule(id, "dependency", source, { digest: sha256 });
		} catch (error) {
			if (error instanceof Rejection && error.kind === "unsupported") continue;
			differences.push(`${file} candidate: ${String(error)}`);
			continue;
		}
		accepted++;
		try {
			const control = lowerModuleDeclarations(id, "dependency", source, {
				digest: sha256,
			});
			const actual = analyzeLoweredModule(candidate);
			const expected = analyzeLoweredModule(control);
			if (!isDeepStrictEqual(candidate.declarations, control.declarations))
				differences.push(`${file} declarations`);
			else if (!isDeepStrictEqual(candidate.inputs, control.inputs))
				differences.push(`${file} optimization inputs`);
			else if (
				!isDeepStrictEqual(candidate.createdRequireSites, control.createdRequireSites)
			)
				differences.push(`${file} createRequire sites`);
			else if (!isDeepStrictEqual(actual.outline, expected.outline))
				differences.push(`${file} outline`);
			else equal++;
		} catch (error) {
			differences.push(`${file} comparison: ${String(error)}`);
		}
	}
	expect(accepted).toBeGreaterThan(0);
	expect(differences, `${equal} of ${accepted} whole files agree`).toEqual([]);
});
