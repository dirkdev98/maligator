import { expect, test } from "vitest";
import { FamilyAnalysis } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { orderChains } from "../../src/compiler/chain-order.ts";
import { isBitwise, Op } from "../../src/compiler/ir.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import { sha256 } from "./program.ts";

/** What the new orders of the runs in `f(t, r, p)` have, each operand by its source. */
function ordersOf(body: string): Array<ReadonlyArray<string>> {
	const source = `export function f(t, r, p) { ${body} }`;
	const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
	const ir = lowerSuspensions(module.family("f"));
	const analysis = FamilyAnalysis.begin(ir, "arm64");
	const { userStart, users } = analysis.uses;
	const handed = new Map<number, number>();
	for (let index = 0; index < ir.length; index++)
		if (
			isBitwise(ir.op[index]!) &&
			userStart[index + 1] === userStart[index]! + 1 &&
			users[userStart[index]!] === index + 1
		)
			handed.set(index, index + 1);
	const sourceOf = (value: number): string => {
		const [op, a, b] = [ir.op[value], ir.a[value]!, ir.b[value]!];
		if (op === Op.Param) return "trp"[a]!;
		return op === Op.GetElement ? `${sourceOf(a)}[${sourceOf(b)}]` : "h";
	};
	const orders = [...(orderChains(analysis, handed, () => false)?.values() ?? [])];
	analysis.finish();
	return orders.filter(({ length }) => length > 0).map((order) => order.map(sourceOf));
}

test.each(["^", "|", "&"])("what is there last comes last in a run of %s", (operator) => {
	expect(ordersOf(`return r ${operator} (t[t[p]] ${operator} t[p])`)).toEqual([
		["r", "t[p]", "t[t[p]]"],
	]);
});

test("what a loop carries comes after what other turns can work out ahead", () => {
	expect(
		ordersOf("let h = 0; for (let i = 0; i < r; i++) h = (h ^ t[t[i]]) ^ p; return h"),
	).toEqual([["p", "t[t[h]]", "h"]]);
});

test.each([
	["the source has the best order", "return (r ^ p) ^ t[p]"],
	[
		"a counter gives what is there before the value of the last turn",
		"let h = 0; for (let i = 0; i < r; i++) h = h ^ (t[i] ^ p); return h",
	],
	["an operand is a literal", "return r ^ (t[p] ^ 5)"],
	["the operators differ", "return r ^ (t[p] & r)"],
])("the order stays where %s", (_, body) => {
	expect(ordersOf(body)).toEqual([]);
});
