import { expect, test } from "vitest";
import { DEFAULT_LOCAL } from "../../src/compiler/frontend/module-syntax.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { ResidentBodies } from "../../src/compiler/frontend/resident.ts";
import { MODULE_BODY } from "../../src/compiler/graph.ts";
import { optimizeDeclaration } from "../../src/compiler/lowered-declaration.ts";
import {
	analyzeLoweredModule,
	lowerModuleDeclarations,
} from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { analyzeOptions, firstDifference } from "./frontend-evidence.ts";
import type { Goal } from "./frontend-evidence.ts";
import { MODULE, parsed } from "./frontend-testing.ts";

function compareModule(
	source: string,
	goal: Goal = "module",
	overrides: AnalyzeOptions = {},
): void {
	const file = goal === "commonjs" ? "fixture.cjs" : "fixture.mjs";
	const options = { ...analyzeOptions(goal), ...overrides };
	const actual = lowerCandidateModule(file, "dependency", source, options);
	const expected = lowerModuleDeclarations(file, "dependency", source, options);
	expect(
		firstDifference(actual.inputs, expected.inputs),
		"optimization inputs",
	).toBeUndefined();
	expect(
		firstDifference(actual.declarations, expected.declarations),
		"lowered records",
	).toBeUndefined();
	const optimize = ({ declarations, inputs, describesCalls, outline }: typeof actual) => {
		const records = declarations.map((record) =>
			optimizeDeclaration(record, inputs, describesCalls),
		);
		return { records, shape: outline(records).outline };
	};
	expect(
		firstDifference(optimize(actual), optimize(expected)),
		"optimized records and module outline",
	).toBeUndefined();
}

test("shares an earlier module binding with a callback that writes it", () => {
	compareModule("let seen = 0; const callback = () => ++seen; consume(callback);");
});

test("reserves a cell for a body closure before assigning the exported cell", () => {
	compareModule(
		"const parcel = prepare(); take(() => parcel); export const later = finish(); export function read() { return later; }",
	);
});

test("keeps the complete default export in a lifted arrow's identity", () => {
	const text = 'notify("before"); export default (value) => value;';
	for (const lower of [lowerCandidateModule, lowerModuleDeclarations]) {
		const module = lower("fixture.mjs", "dependency", text, analyzeOptions("module"));
		const arrow = module.declarations.find(({ name }) => name === DEFAULT_LOCAL)!;
		expect(text.slice(arrow.start, arrow.end)).toBe("export default (value) => value;");
	}
});

test("keeps a default object expression out of the named constant object interface", () => {
	compareModule('export default { region: "north" };');
});

test("keeps an implicit derived constructor's receiver out of the module identity", () => {
	const text = "export class Parcel extends Base {}";
	for (const lower of [lowerCandidateModule, lowerModuleDeclarations]) {
		const module = lower("fixture.mjs", "dependency", text, analyzeOptions("module"));
		const body = module.declarations.find(({ name }) => name === MODULE_BODY)!;
		expect(text.slice(body.start, body.end)).toBe("class Parcel extends Base {}");
	}
});

test("describes mixed exported declarations through their module cells", () => {
	compareModule(
		"export const limit = 3, initial = initialize(limit); export function read() { return limit; }",
	);
});

test("initializes a module var at its declaration when every read follows it", () => {
	compareModule("notify(); var parcel = prepare(); notify(parcel);");
});

test("keeps a strict Script's shared constant outside local tail-loop lowering", () => {
	compareModule(
		"const echo = (count = 1) => count === 0 ? 0 : echo(count - 1); notify(echo());",
		"strict",
	);
});

test("keeps the conservative receiver setup of a CommonJS wrapper", () => {
	compareModule('const tag = "this"; exports.tag = tag;', "commonjs");
});

test("makes a module cell for a mutable binding reached only through eval", () => {
	compareModule(
		'let parcel = 1; export function read() { return eval("parcel"); }',
		"module",
		{
			evalPolicy: true,
		},
	);
});

test("gives module eval a live reader for a later import declaration", () => {
	compareModule(
		'let version = 1; export function read() { return eval("parcel + version"); } import { value as parcel } from "./catalog.mjs";',
		"module",
		{ evalPolicy: true },
	);
});

test("reads live module cells from top-level direct eval", () => {
	compareModule('let parcel = 1; notify(eval("parcel"));', "module", {
		evalPolicy: true,
	});
});

test("folds enum members only in a direct sequence of expression statements", () => {
	for (const statements of [
		'item.Dark = "dark";',
		'item.Dark = "dark"; ;',
		'{ item.Dark = "dark"; }',
	])
		compareModule(
			`export var Shade = (item => { ${statements} return item; })(Shade || {});`,
		);
});

test("a guarded block skips its unreachable write and reports writes in reachable siblings", () => {
	const text = `
export function pick() {
	{
		if (Math.random) { return; }
		Math.random = replacement;
		function install() { Array.isArray = replacement; }
	}
	Object.keys = replacement;
}
`;
	for (const lower of [lowerCandidateModule, lowerModuleDeclarations]) {
		const { outline } = analyzeLoweredModule(
			lower("parcel.mjs", "dependency", text, analyzeOptions("module")),
		);
		expect(outline.lockedWrites?.map(({ target }) => target).sort()).toEqual([
			"Array.isArray",
			"Object.keys",
		]);
	}
});

test("keeps the locked write in a direct sibling of a static class guard", () => {
	compareModule(`
export class Parcel {
	static {
		if (Math.random) { throw problem; }
		Math.random = replacement;
	}
}
`);
});

test("resolves a reused function's locked write against the current module scope", () => {
	const text = "export function install() { Math.random = replacement; }";
	const options = { ...MODULE, lockedWriteSites: true, names: new NameTable(0) };
	const before = parsed(text, options);
	const revised = `const Math = chooser();\n${text}`;
	const resident = new ResidentBodies(
		{ text, options, parsed: before },
		revised,
		options,
	);
	const after = parsed(revised, { ...options, resident });
	expect(after.functions[0]?.body).toBe(before.functions[0]?.body);
	const outline = (source: string, version: typeof before) =>
		analyzeLoweredModule(
			lowerCandidateModule("fixture.mjs", "dependency", source, {}, { parsed: version }),
		).outline;
	expect(outline(text, before).lockedWrites?.map(({ target }) => target)).toEqual([
		"Math.random",
	]);
	expect(outline(revised, after).lockedWrites).toBeUndefined();
});
