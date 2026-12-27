import { describe, expect, test } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { LoweredDeclaration } from "../../src/compiler/lowered-declaration.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import {
	FAMILY_OF_ANOTHER_OWNER,
	NESTED_COMPUTED_PATTERN,
	nestedPatternComparison,
	overwrittenFamilyComparison,
	TAG_BEHIND_A_CALL,
	tagPositionComparison,
} from "./frontend-evidence-lowering.ts";
import { analyzeOptions, firstDifference } from "./frontend-evidence.ts";
import type { SourceInput } from "./frontend-evidence.ts";

function declarations(text: string) {
	const input: SourceInput = { file: "shelf.js", goal: "sloppy", text };
	const [candidate, control] = [lowerCandidateModule, lowerModuleDeclarations].map(
		(lower) =>
			lower(input.file, "dependency", text, {
				...analyzeOptions(input.goal),
				evalPolicy: true,
			}).declarations.at(-1)!,
	);
	return { input, candidate: candidate!, control: control! };
}

/** The declaration with one word of a function changed, at the first operation that `isAt` takes. */
function changed(
	declaration: LoweredDeclaration,
	name: string,
	column: "a" | "position",
	isAt: (op: number, a: number) => boolean,
): LoweredDeclaration {
	const family = declaration.families.get(name)!;
	const { ir } = family;
	const at = ir.op.findIndex((op, index) => isAt(op, ir.a[index]!));
	const words = Int32Array.from(ir[column]);
	words[at]! += 1;
	const families = new Map(declaration.families);
	families.set(name, { ...family, ir: { ...ir, [column]: words } });
	return { ...declaration, families };
}

describe("a check of a pattern in a pattern ahead of its computed key", () => {
	const plain =
		"function open(pick, from) { const { crate: { [pick()]: lid } } = from; return lid }";

	test.each([
		["in plain code", plain],
		[
			"in a `try`",
			"function open(pick, from) { let lid = 1; try { ({ crate: { [pick()]: lid } } = from) } catch { return lid } }",
		],
		[
			"in an array pattern, which closes its iterator",
			"function open(pick, from) { const [{ [pick()]: lid }, { [pick()]: crate } = {}] = from; return lid + crate }",
		],
		[
			"of a `catch`",
			"function open(pick) { try { pick() } catch ({ [pick()]: lid }) { return lid } }",
		],
	])("is all that differs %s", (_, source) => {
		const { input, candidate, control } = declarations(source);
		expect(firstDifference(candidate, control)).toBeDefined();
		const compared = nestedPatternComparison(input, candidate, control);
		expect(compared?.exclusions).toEqual(new Set([NESTED_COMPUTED_PATTERN]));
		expect(firstDifference(candidate, compared?.control)).toBeUndefined();
	});

	test.each([
		["another operation", "a", (op: number) => op === Op.Param],
		["the place of another operation", "position", (op: number) => op === Op.CallValue],
		[
			"the place of the check",
			"position",
			(op: number, a: number) =>
				op === Op.Runtime && a === runtime("requireDestructurable"),
		],
	] as const)("doesn't hide a difference in %s", (_, column, isAt) => {
		const { input, candidate, control } = declarations(plain);
		const other = changed(candidate, "open", column, isAt);
		expect(nestedPatternComparison(input, other, control)).toBeUndefined();
	});

	test("isn't there ahead of a plain key", () => {
		const { input, candidate, control } = declarations(
			"function open(pick, from) { const { crate: { lid, [pick()]: label } } = from; return lid + label }",
		);
		expect(firstDifference(candidate, control)).toBeUndefined();
		expect(nestedPatternComparison(input, candidate, control)).toBeUndefined();
	});
});

describe("the call of a tag that starts with another call", () => {
	const source = "function open(pick) { return pick()`crate` }";

	test.each([
		["a call", source],
		["a tag", "function open(pick) { return pick`crate``lid` }"],
		[
			"a property of what a call returns",
			"function open(pick) { return pick().lid`crate` }",
		],
		[
			"a call in a `try`",
			"function open(pick) { try { return pick()`crate` } finally { pick() } }",
		],
	])("is at its template, which is all that differs behind %s", (_, text) => {
		const { input, candidate, control } = declarations(text);
		expect(firstDifference(candidate, control)).toBeDefined();
		const compared = tagPositionComparison(input, candidate, control);
		expect(compared?.exclusions).toEqual(new Set([TAG_BEHIND_A_CALL]));
		expect(firstDifference(candidate, compared?.control)).toBeUndefined();
	});

	test("doesn't hide a difference in the place of another operation", () => {
		const { input, candidate, control } = declarations(source);
		const other = changed(candidate, "open", "position", (op) => op === Op.Return);
		expect(tagPositionComparison(input, other, control)).toBeUndefined();
	});

	test("doesn't hide another name", () => {
		const { input, candidate, control } = declarations(source);
		const called = new Map(candidate.names[PositionName.called]);
		called.set(source.indexOf("`"), "lid");
		const names = { ...candidate.names, [PositionName.called]: called };
		expect(
			tagPositionComparison(input, { ...candidate, names }, control),
		).toBeUndefined();
	});
});

describe("a function that the control overwrites with one that a key names like it", () => {
	const source =
		'function open() { return { crate: () => ({ lid: () => 1 }), "crate/lid": () => 2 } }';

	test("is all that differs", () => {
		const { candidate, control } = declarations(source);
		expect(candidate.families.size).toBe(control.families.size + 1);
		const compared = overwrittenFamilyComparison(candidate, control);
		expect(compared?.exclusions).toEqual(new Set([FAMILY_OF_ANOTHER_OWNER]));
		expect(firstDifference(candidate, compared?.control)).toBeUndefined();
	});

	test("doesn't hide a difference in the function that is left", () => {
		const { candidate, control } = declarations(source);
		const other = changed(candidate, "open/crate/lid#2", "a", (op) => op === Op.Number);
		expect(overwrittenFamilyComparison(other, control)).toBeUndefined();
	});

	test("doesn't hide a function that the control lacks for another reason", () => {
		const { candidate, control } = declarations(
			"function open() { return { crate: () => 1, lid: () => 2 } }",
		);
		const families = new Map(control.families);
		families.delete("open/lid");
		expect(
			overwrittenFamilyComparison(candidate, { ...control, families }),
		).toBeUndefined();
	});
});
