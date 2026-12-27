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
	const optimize = ({ declarations, inputs, describesCalls }: typeof actual) =>
		declarations.map((record) => optimizeDeclaration(record, inputs, describesCalls));
	expect(
		firstDifference(optimize(actual), optimize(expected)),
		"optimized records",
	).toBeUndefined();
}

test("shares an earlier module binding with a callback that writes it", () => {
	compareModule("let seen = 0; const callback = () => ++seen; consume(callback);");
});

test("reserves a cell for a body closure before assigning the exported cell", () => {
	compareModule(
		"const parcel = prepare(); take(() => parcel); export const later = finish();",
	);
});

test("reenters a lifted constant arrow through its own name with default arguments", () => {
	compareModule(
		"const sum = (count, total = 0) => count === 0 ? total : sum(count - 1, total + count);",
	);
});

test("keeps the conservative receiver setup of a CommonJS wrapper", () => {
	compareModule('const tag = "this"; exports.tag = tag;', "commonjs");
});
