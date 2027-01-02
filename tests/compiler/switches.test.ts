import { describe, expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/** Comparisons of one value with several literals ask once what kind of value it is. */

const count = ({ op }: FamilyIr, code: number) => op.filter((one) => one === code).length;
const planned = (source: string) => planUse({ "main.js": source }).ir;
const switchOf = (cases: ReadonlyArray<number | string>, on = "x") =>
	planned(
		`export function use(x) { switch (${on}) { ${cases.map((one, at) => `case ${JSON.stringify(one)}: return "${at}!";`).join(" ")} } }`,
	);
const upTo = (length: number) => Array.from({ length }, (_, at) => at);

/** The most comparisons on any way from the start of a function to its end. */
function mostComparisons(ir: FamilyIr): number {
	const visit = (block: number): number => {
		let compared = 0;
		for (let at = ir.blockStart[block]!; at < ir.blockStart[block + 1]!; at++) {
			if (ir.op[at] === Op.StrictEq || ir.op[at] === Op.Lt) compared++;
			if (ir.op[at] === Op.Jump) return compared + visit(ir.a[at]!);
			if (ir.op[at] === Op.Branch)
				return compared + Math.max(visit(ir.b[at]!), visit(ir.c[at]!));
		}
		return compared;
	};
	return visit(0);
}

describe("a value compared with several integers", () => {
	test("is narrowed once", () => {
		expect(count(switchOf(upTo(4)), Op.Int32Of)).toBe(1);
		expect(
			count(
				planned("export const use = (x) => x === 1 || x === 2 || x !== 3;"),
				Op.Int32Of,
			),
		).toBe(1);
	});

	test.each([
		["compared twice", "export const use = (x) => x === 1 || x === 2;"],
		[
			"compared with strings",
			'export const use = (x) => x === "a" || x === "b" || x === "c";',
		],
		[
			"compared with fractions",
			"export const use = (x) => x === 1.5 || x === 2.5 || x === 3.5;",
		],
		[
			"known to be an int32",
			"export const use = (x) => { const y = x & 3; return y === 1 || y === 2 || y === 3 };",
		],
		[
			"compared on ways that exclude each other",
			"export const use = (x, y, z) => (y ? x === 1 : z ? x === 2 : x === 3);",
		],
	])("isn't when it is %s", (_, source) => {
		expect(count(planned(source), Op.Int32Of)).toBe(0);
	});

	test("is searched for among many", () => {
		expect(mostComparisons(switchOf(upTo(64)))).toBeLessThan(12);
		expect(mostComparisons(switchOf(upTo(64), "x & 63"))).toBeLessThan(12);
		expect(mostComparisons(switchOf(upTo(4)))).toBeLessThanOrEqual(4);
	});

	test.each<readonly [name: string, statements: ReadonlyArray<string>]>([
		["is an expression that runs it", ["if (x === y()) return y;"]],
		["comes after a statement that runs it", ["y();", "if (x === 6) return 6;"]],
	])("is compared in order where a case %s", (_, sixth) => {
		const statements = upTo(12).flatMap((at) =>
			at === 6 ? sixth : [`if (x === ${at}) return ${at};`],
		);
		const ir = planned(`export function use(x, y) { ${statements.join(" ")} }`);
		expect(count(ir, Op.CallValue)).toBe(1);
		expect(count(ir, Op.Lt)).toBe(0);
		expect(count(ir, Op.StrictEq)).toBe(12);
	});
});

describe("a value compared with several characters", () => {
	const units = (length: number) =>
		upTo(length).map((at) => String.fromCharCode(0x60 + at));

	test.each([
		["a value", switchOf(units(4))],
		["an element", switchOf(units(4), "x[0]")],
		[
			"a chain of comparisons",
			planned('export const use = (x) => x === "a" || x === "\\u2019" || x !== "c";'),
		],
		["strings of other lengths next to them", switchOf(["a", "bc", "", "d"])],
	])("is read once for %s", (_, ir) => {
		expect(count(ir, Op.OnlyUnit)).toBe(1);
		expect(count(ir, Op.UnitEq)).toBe(0);
	});

	test.each([
		["compared once", 'export const use = (x) => x === "a";'],
		[
			"compared on ways that exclude each other",
			'export const use = (x, y) => (y ? x === "a" : x === "b");',
		],
		[
			"compared with strings of other lengths",
			'export const use = (x) => x === "" || x === "ab" || x === "abc";',
		],
	])("isn't read when it is %s", (_, source) => {
		expect(count(planned(source), Op.OnlyUnit)).toBe(0);
	});

	test("is searched for among many", () => {
		expect(mostComparisons(switchOf(units(64)))).toBeLessThan(12);
		expect(mostComparisons(switchOf(units(64), "x[0]"))).toBeLessThan(12);
	});
});
