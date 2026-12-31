import { expect, test } from "vitest";
import { Op, takesCell } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse } from "./program.ts";

/** What the cells of `ir` are of, and how many accesses start at one. */
function cellsOf(ir: FamilyIr) {
	const cells = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Cell);
	return {
		ir,
		cells,
		of: cells.map((cell) => ir.op[ir.a[cell]!]),
		served: ir.op.filter(
			(_, index) => takesCell(ir, index) && ir.op[ir.a[index]!] === Op.Cell,
		).length,
	};
}

/**
 * The cells of the method `use` of a class whose instances have `x` and `y`. No code says in
 * which order they get those, or the accesses would share a proof of that instead.
 */
function cellsIn(method: string) {
	const { ir } = planUse(
		{
			"main.js": `class Point {
					constructor(fields) { for (const [name, value] of fields) this[name] = value }
					noted(value) { return value }
					${method}
				}
				export const point = new Point([["x", 1], ["y", 2]])`,
		},
		{ keepCalls: true },
	);
	return cellsOf(ir);
}

test("the accesses on `this` start at one cell", () => {
	expect(cellsIn("use() { this.x = this.y + 1; return this.x + this.y }")).toMatchObject({
		of: [Op.This],
		served: 4,
	});
});

test("one access keeps its own test", () => {
	expect(cellsIn("use() { return this.x }").cells).toEqual([]);
});

test("accesses of which a call runs one keep their own tests", () => {
	expect(cellsIn("use(first) { if (first) return this.x; return this.y }").cells).toEqual(
		[],
	);
});

test("an access that a loop repeats gets its cell ahead of the loop", () => {
	const { ir, cells } = cellsIn(
		"use(turns) { let sum = 0; for (let turn = 0; turn < turns; turn++) sum += this.x; return sum }",
	);
	expect(cells).toHaveLength(1);
	const access = ir.a.findIndex(
		(operand, index) => takesCell(ir, index) && operand === cells[0],
	);
	expect(cells[0]).toBeLessThan(ir.op.lastIndexOf(Op.Phi, access));
});

test("a value that is read again after a call gets a cell next to the one of `this`", () => {
	const { of } = cellsIn(
		"use(from) { const x = from.x + this.x; this.noted(x); return x + from.y + this.y }",
	);
	expect(of.toSorted()).toEqual([Op.This, Op.Param].toSorted());
});

test("without accesses on `this`, only a value with several of its own has a cell", () => {
	const cellsOfUse = (result: string) =>
		cellsOf(
			planUse(
				{
					"main.js": `function noted(value) { return value }
				export function use(from) { const x = from.x; noted(x); return ${result} }`,
				},
				{ keepCalls: true },
			).ir,
		);
	expect(cellsOfUse("x + from.y").cells).toEqual([]);
	expect(cellsOfUse("x + from.y + noted(from.z) + from.w")).toMatchObject({
		of: [Op.Param],
		served: 4,
	});
});

test("an object the family made has no cell, since its accesses test nothing", () => {
	expect(
		cellsIn(
			`use() {
				const made = { x: this.x };
				this.noted(made);
				made.x = this.y;
				this.noted(made);
				return made.x + this.y
			}`,
		).of,
	).toEqual([Op.This]);
});

test("a cell is made before the calls of its block, so that no call runs with an old one in its place", () => {
	const { ir, cells } = cellsIn("use(given) { given(); return this.x + this.y }");
	const call = ir.op.findIndex((op) => op === Op.Call || op === Op.CallValue);
	expect(cells).toHaveLength(1);
	expect(call).toBeGreaterThan(cells[0]!);
});

test("a generator has no cell, since a resumption has none of what the call computed", () => {
	expect(cellsIn("*use() { yield this.x; yield this.y; return this.x }").cells).toEqual(
		[],
	);
});

test("a cell is rejected as a value", () => {
	const { ir, cells } = cellsIn("use() { return this.x + this.y }");
	verifySsa(ir);
	const result = ir.op.indexOf(Op.Return);
	expect(() => verifySsa({ ...ir, a: ir.a.with(result, cells[0]!) })).toThrow(
		"as a value",
	);
});
