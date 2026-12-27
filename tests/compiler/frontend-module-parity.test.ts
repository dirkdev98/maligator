import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { optimizeDeclaration } from "../../src/compiler/lowered-declaration.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import { analyzeOptions, firstDifference } from "./frontend-evidence.ts";
import type { Goal } from "./frontend-evidence.ts";

function compareModule(source: string, goal: Goal = "module"): void {
	const file = goal === "commonjs" ? "fixture.cjs" : "fixture.mjs";
	const options = analyzeOptions(goal);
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
	compareModule("export default (value) => value;");
});

test("keeps an implicit derived constructor's receiver out of the module identity", () => {
	compareModule("export class Parcel extends Base {}");
});

test("describes mixed exported declarations through their module cells", () => {
	compareModule(
		"export const limit = 3, initial = initialize(limit); export function read() { return limit; }",
	);
});

test("keeps the conservative receiver setup of a CommonJS wrapper", () => {
	compareModule('const tag = "this"; exports.tag = tag;', "commonjs");
});
