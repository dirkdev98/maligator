import { expect, test } from "vitest";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import { DEFAULT_LOCAL } from "../../src/compiler/frontend/module-syntax.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { ResidentBodies } from "../../src/compiler/frontend/resident.ts";
import { MODULE_BODY } from "../../src/compiler/graph.ts";
import { analyzeOptions, MODULE, parsed } from "./frontend-testing.ts";

test("keeps the complete default export in a lifted arrow's identity", () => {
	const text = 'notify("before"); export default (value) => value;';
	{
		const module = lowerCandidateModule(
			"fixture.mjs",
			"dependency",
			text,
			analyzeOptions("module"),
		);
		const arrow = module.declarations.find(({ name }) => name === DEFAULT_LOCAL)!;
		expect(text.slice(arrow.start, arrow.end)).toBe("export default (value) => value;");
	}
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
	{
		const { outline } = analyzeLoweredModule(
			lowerCandidateModule("parcel.mjs", "dependency", text, analyzeOptions("module")),
		);
		expect(outline.lockedWrites?.map(({ target }) => target).sort()).toEqual([
			"Array.isArray",
			"Object.keys",
		]);
	}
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

test("the implicit derived constructor leaves the module identity on the class text", () => {
	const text = "export class Parcel extends Base {}";
	const module = lowerCandidateModule("fixture.mjs", "dependency", text, {});
	const body = module.declarations.find(({ name }) => name === MODULE_BODY)!;
	expect(text.slice(body.start, body.end)).toBe("class Parcel extends Base {}");
});
