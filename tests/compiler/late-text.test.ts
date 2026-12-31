import { expect, test } from "vitest";
import { FamilyAnalysis } from "../../src/compiler/analysis.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { RUNTIME } from "../../src/compiler/runtime-operations.ts";
import { countPaths } from "./paths.ts";
import { planUse } from "./program.ts";

const callsOf = (ir: FamilyIr) =>
	[...ir.op.keys()].filter((site) => ir.op[site] === Op.CallValue);
const firstArgument = (ir: FamilyIr, call: number) => ir.operands[ir.b[call]!]!;

test.each([
	["the final text", "if (key.length > limit) return 0;", "return key.length;"],
	["an intermediate text", "", 'return (key + "." + c + ".js").length;'],
])("makes %s ahead of the loop that reads it", (_, before, after) => {
	const { ir } = planUse({
		"main.js": `export function use(a, b, c, limit, observe) {
			const key = "/" + a + "/" + b;
			${before}
			for (let i = 0; i < limit; i++) observe(key);
			${after}
		}`,
	});
	const calls = callsOf(ir);
	expect(calls).toHaveLength(1);
	const observer = calls[0]!;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	try {
		const { blockOf, repeats } = analysis;
		expect(repeats[blockOf[observer]!]).toBe(1);
		expect(repeats[blockOf[firstArgument(ir, observer)]!]).toBe(0);
	} finally {
		analysis.finish();
	}
});

test.each([
	["the final text", "return key.length;"],
	["an intermediate text", 'return (key + "." + c + ".js").length;'],
])("shares %s when one branch observes it twice", (_, after) => {
	const { ir } = planUse({
		"main.js": `export function use(a, b, c, limit, first, second) {
			const key = "/" + a + "/" + b;
			if (key.length > limit && first(key)) second(key);
			${after}
		}`,
	});
	const calls = callsOf(ir);
	expect(calls).toHaveLength(2);
	expect(firstArgument(ir, calls[0]!)).toBe(firstArgument(ir, calls[1]!));
});

test("omits the text when neither exclusive observer runs", () => {
	const { ir } = planUse({
		"main.js": `export function use(a, b, limit, flag, first, second) {
			const key = "/" + a + "/" + b;
			if (key.length > limit) return key.length;
			return flag ? first(key) : second(key);
		}`,
	});
	const paths = countPaths(ir, {
		observers: (site) => ir.op[site] === Op.CallValue,
		text: (site) =>
			ir.op[site] === Op.Runtime && RUNTIME[ir.a[site]!]!.name === "templateConcat",
	});
	expect(new Set(paths.map(({ observers }) => observers))).toEqual(new Set([0, 1]));
	for (const { observers, text } of paths) expect(text).toBe(observers);
});
