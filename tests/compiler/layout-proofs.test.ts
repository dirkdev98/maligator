import { describe, expect, test } from "vitest";
import {
	CLOSED,
	fieldTypes,
	isAddress,
	KEPT,
	Op,
	takesCell,
} from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse } from "./program.ts";

/** The names of a layout that an object keeps, with `|` behind all that one maker adds. */
const shown = (layout: string) =>
	layout
		.replace(`${KEPT},`, "kept ")
		.replaceAll(`,${CLOSED}`, "|")
		// What makes the name of a private field unique in the program.
		.replaceAll(/.(#\w+)@[\w:]+\.\d+/gu, "$1");

/** Per proof of `use`: the fields that it asks for, and the ones that are read or stored by it. */
function proofsOf(source: string) {
	const { ir } = planUse({ "main.js": source }, { keepCalls: true });
	return { ir, proofs: proofsIn(ir) };
}

function proofsIn(ir: FamilyIr) {
	return [...ir.op.keys()]
		.filter((index) => ir.op[index] === Op.Layout)
		.map((proof) => ({
			layout: shown(ir.names[ir.b[proof]!]!),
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
	test("of kept slots serves all accesses, whatever a call between them does", () => {
		expect(
			inToken(
				"use() { this.end = this.start + 1; this.noted(this); return this.start + this.type }",
			).proofs,
		).toEqual([
			{ layout: "kept type,start,end|", served: ["start", "end", "start", "type"] },
		]);
	});

	test("holds over the call of a builtin that has code of its own", () => {
		expect(
			inToken(
				"use(text) { const code = text.charCodeAt(this.start); return code + this.end }",
			).proofs,
		).toEqual([{ layout: "kept type,start,end|", served: ["start", "end"] }]);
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
		[
			"follows from its names",
			`export const made = (value) => ({ x: value, y: 2, z: 3 });`,
			"kept x,y",
		],
		[
			"has no slots for good when it is a table of constants",
			`export const made = { x: 1, y: 2, z: 3 };`,
			"x,y",
		],
		[
			"is how several kinds of object start",
			`export const made = (value) => [{ x: value, y: 2, z: 3 }, { x: value, y: 2, w: 3 }];`,
			"kept x,y",
		],
		[
			"is one for objects that get its names in another order",
			`export const made = (value) => [{ x: value, y: 2 }, { y: 1, x: value }];`,
			"kept x,y",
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
			"has the private fields of its class",
			`export class Made { #hidden = 1; constructor() { this.x = 1; this.y = this.#hidden } }`,
			"kept #hidden,x,y",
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
		).toEqual([{ layout: "kept first|,x,y", served: ["x", "y"] }]);
	});
});

describe("the type of a field", () => {
	/** The fields of a machine that `use` counts on to hold what one maker makes, with `?` for or no object. */
	const typedIn = (first: string, more = "") => {
		const { ir } = planUse(
			{
				"main.js": `class Position { constructor(at) { this.line = at; this.column = 0 } }
export class Machine {
	constructor(at) { this.start = ${first}; this.count = 0 }
	use() { return this.start.line + this.start.column + this.count }
	${more}
}
export class Other { constructor(at) { this.start = new Position(at); this.end = at } }
export const machines = [new Machine(1), new Other(2)];`,
			},
			{ keepCalls: true },
		);
		return new Set(
			[...ir.op.keys()]
				.filter((index) => ir.op[index] === Op.Layout)
				.flatMap((proof) =>
					[...fieldTypes(ir.names[ir.b[proof]!]!)].map(
						([name, { isOptional }]) => `${name}${isOptional ? "?" : ""}`,
					),
				),
		);
	};

	test("is that of what its class gives it", () => {
		expect(typedIn("new Position(at)")).toEqual(new Set(["start"]));
	});

	test("can leave room for no object", () => {
		expect(typedIn("new Position(at)", "end() { this.start = null }")).toEqual(
			new Set(["start?"]),
		);
	});

	test("stays when nothing tells what a child stores there", () => {
		const child = `}
class Child extends Machine {
	move(to) { this.start = to }
}
export const child = new Child(3);
{`;
		expect(typedIn("new Position(at)", child)).toEqual(new Set(["start"]));
	});

	test.each([
		["its class gives it something unknown", "at", ""],
		["a method gives it a number", "new Position(at)", "end() { this.start = 0 }"],
	])("isn't there when %s", (_, first, more) => {
		expect(typedIn(first, more)).toEqual(new Set());
	});
});

describe("the slots that the object of a literal keeps", () => {
	const MAKERS = `class Made { constructor(x, y) { this.x = x; this.y = y } }
export const made = new Made(1, 2);
export function read(from) { return from.x + from.y }`;

	test.each([
		["nothing", "x"],
		["an imported constant", "x + STEP"],
	])("are those that its function chose, reading %s", (_, value) => {
		const { ir } = planUse({
			"main.js": `import { STEP } from "./step.js";
${MAKERS}
const reversed = (x, y) => ({ y, x: ${value} });
export function use(taken) { const own = reversed(taken, taken); taken(own); return own }`,
			"step.js": "export const STEP = 3;",
		});
		const literals = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Object);
		expect(literals.map((index) => ir.kept?.get(ir.a[index]!))).toEqual([
			`x,y,${CLOSED}`,
		]);
	});

	test("are those that its function chose, in a body without its slow paths", () => {
		const { ir } = planUse({
			"main.js": `${MAKERS}
const reversed = (list, x, y) => {
	if (y === null) { const slow = { a: x, b: y }; try { list(slow) } finally { list(x) } return x }
	list.last = { y, x };
	return y;
};
export function use(taken) { return reversed(taken, taken.x, taken.y) }`,
		});
		const literals = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Object);
		expect(literals.map((index) => ir.kept?.get(ir.a[index]!))).toEqual([
			`x,y,${CLOSED}`,
		]);
	});

	test("are those that its function chose, when calls of a built-in got a path of their own", () => {
		const { ir } = planUse({
			"main.js": `${MAKERS}
const { isArray } = Array;
export function use(taken) {
	if (isArray(taken)) return 0;
	taken.first = { a: 1 };
	taken.last = { y: taken.y, x: taken.x };
}`,
		});
		const literals = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Object);
		expect(literals.map((index) => ir.kept?.get(ir.a[index]!))).toEqual([
			undefined,
			`x,y,${CLOSED}`,
		]);
	});

	test("are in its own order when a caller can make the object again from its fields", () => {
		const { ir } = planUse({
			"main.js": `${MAKERS}
export function use(taken) {
	let x = 0;
	for (const each of taken) x += each(x) * each(taken);
	return { y: x, x: taken };
}
export function call(taken, log) {
	const found = use(taken);
	if (found.y > 3) log(found);
	return found.x + found.y;
}`,
		});
		const literals = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Object);
		expect(literals.map((index) => ir.kept?.get(ir.a[index]!))).toEqual([undefined]);
	});
});
