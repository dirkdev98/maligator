import { describe, expect, test } from "vitest";
import { isAddress, Op, takesCell } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse } from "./program.ts";

/** Per proof of `use`: the fields that it asks for, and the ones that are read or stored by it. */
function proofsOf(source: string) {
	const { ir } = planUse({ "main.js": source }, { keepCalls: true });
	return { ir, proofs: proofsIn(ir) };
}

function proofsIn(ir: FamilyIr) {
	return [...ir.op.keys()]
		.filter((index) => ir.op[index] === Op.Layout)
		.map((proof) => ({
			layout: ir.names[ir.b[proof]!]!,
			served: [...ir.op.keys()]
				.filter((index) => takesCell(ir, index) && ir.a[index] === proof)
				.map((index) => ir.names[ir.b[index]!]!),
		}));
}

const TOKEN = `class Token {
	constructor(type, start, end) { this.type = type; this.start = start; this.end = end }
	noted(value) { return value }
	METHOD
}
export const token = new Token("name", 1, 2);`;
const inToken = (method: string) => proofsOf(TOKEN.replace("METHOD", method));

describe("a proof", () => {
	test("serves all accesses up to a call", () => {
		expect(
			inToken(
				"use() { this.end = this.start + 1; this.noted(this); return this.start + this.type }",
			).proofs,
		).toEqual([
			{ layout: "type,start,end", served: ["start", "end"] },
			{ layout: "type,start", served: ["start", "type"] },
		]);
	});

	test("holds over the call of a builtin that has code of its own", () => {
		expect(
			inToken(
				"use(text) { const code = text.charCodeAt(this.start); return code + this.end }",
			).proofs,
		).toEqual([{ layout: "type,start,end", served: ["start", "end"] }]);
	});

	test("isn't made for one access", () => {
		expect(inToken("use() { return this.end }").proofs).toEqual([]);
	});

	test("isn't made in the constructor, whose object has no fields yet", () => {
		const { ir } = planUse({
			"main.js":
				"export class use { constructor(a) { this.a = a; this.b = a; if (a) this.b = this.a } }",
		});
		expect(proofsIn(ir)).toEqual([]);
	});

	test("is rejected for a name that the layout doesn't have", () => {
		const { ir } = inToken("use() { return this.start + this.type }");
		verifySsa(ir);
		const access = ir.a.findIndex(
			(operand, index) => takesCell(ir, index) && isAddress(ir.op[operand]!),
		);
		const names = [...ir.names, "other"];
		expect(() =>
			verifySsa({ ...ir, names, b: ir.b.with(access, names.length - 1) }),
		).toThrow("no field of the layout");
	});
});

describe("the layout of a value", () => {
	const read = (names: ReadonlyArray<string>) =>
		`export function use(from) { return ${names.map((name) => `from.${name}`).join(" + ")} }`;

	test.each<readonly [what: string, source: string, layout: string | undefined]>([
		["follows from its names", `export const made = { x: 1, y: 2, z: 3 };`, "x,y"],
		[
			"is how several kinds of object start",
			`export const made = [{ x: 1, y: 2, z: 3 }, { x: 1, y: 2, w: 3 }];`,
			"x,y",
		],
		[
			"is unknown when objects have its names in another order",
			`export const made = [{ x: 1, y: 2 }, { y: 1, x: 2 }];`,
			undefined,
		],
		[
			"is unknown after a spread",
			`export const made = (from) => ({ ...from, x: 1, y: 2 });`,
			undefined,
		],
		[
			"is unknown for what a helper merges into another object",
			`export const made = (merge, from) => merge({}, from, { x: 1, y: 2 });`,
			undefined,
		],
		[
			"is unknown for an object that its constructor locks",
			`export class Made { constructor() { this.x = 1; this.y = 2; Object.freeze(this) } }`,
			undefined,
		],
		[
			"starts after private fields",
			`export class Made { #hidden = 1; constructor() { this.x = 1; this.y = this.#hidden } }`,
			"#,x,y",
		],
	])("%s", (_, source, layout) => {
		const { proofs } = proofsOf(`${source}\n${read(["x", "y"])}`);
		expect(proofs).toEqual(layout === undefined ? [] : [{ layout, served: ["x", "y"] }]);
	});

	test("isn't that of the copy which a function makes of it", () => {
		expect(
			proofsOf("export function use(from) { return { x: from.x, y: from.y } }").proofs,
		).toEqual([]);
	});

	test("a parent's fields come first", () => {
		const parent = "class Parent { constructor() { this.first = 1 } }";
		expect(
			proofsOf(
				`${parent} class Made extends Parent { constructor() { super(); this.x = 1; this.y = 2 } } export const made = new Made();\n${read(["x", "y"])}`,
			).proofs,
		).toEqual([{ layout: "first,x,y", served: ["x", "y"] }]);
	});
});
