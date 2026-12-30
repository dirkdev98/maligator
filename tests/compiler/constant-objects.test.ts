import { describe, expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/**
 * A property of a module-level object literal is the constant it was made with, as long as
 * nothing in the program can change the object.
 */

const count = (ops: Uint8Array, op: number) => ops.filter((code) => code === op).length;
const reads = (
	files: Readonly<Record<string, string>>,
	options?: Parameters<typeof planUse>[1],
) => {
	const { ir } = planUse(files, options);
	return { named: count(ir.op, Op.GetNamed), cells: count(ir.op, Op.ModuleRead) };
};
/** How many reads take a number that they check the object for. */
const checkedReads = (text: string) => {
	const { ir } = planUse({ "main.js": text });
	return ir.op.filter((op, index) => op === Op.GetNamed && ir.c[index]! < 0).length;
};

const OP = "export const Op = { Add: 1, Sub: 2 };\n";
const USE = `import { Op } from "./op.js";
export const use = (x) => (x === Op.Add ? Op.Sub : Op.Add);\n`;

describe("a read by name is a constant", () => {
	test.each<readonly [name: string, files: Readonly<Record<string, string>>]>([
		[
			"in the module of the object",
			{ "main.js": `${OP}export const use = () => Op.Add;` },
		],
		["in a module that imports it", { "main.js": USE, "op.js": OP }],
		[
			"through a reexport",
			{
				"main.js": `import { Kind } from "./all.js"; export const use = () => Kind.Sub;`,
				"all.js": `export { Op as Kind } from "./op.js";`,
				"op.js": OP,
			},
		],
		[
			"of a frozen object that other code gets",
			{
				"main.js": `export const Op = Object.freeze({ Add: 1 });
export const use = () => Op.Add;
export const give = (to) => to(Op);`,
			},
		],
		[
			"of a value that follows from other constants",
			{
				"main.js": `const BASE = 4;
const Op = { Mask: (1 << 3) | BASE };
export const use = () => Op.Mask;`,
			},
		],
		[
			"of an object that has array indices too",
			{
				"main.js": `const Op = { 0: "Add", Add: 0, "1": globalThis.sub };
export const use = () => Op.Add;`,
			},
		],
		[
			"next to code that only looks at the object",
			{
				"main.js": `${OP}export const use = () => Op.Add;
export const look = (key) => [Op[key], key in Op, { ...Op }, Object.keys(Op), typeof Op];
export const each = (out) => { for (const key in Op) out(key) };`,
			},
		],
	])("%s", (_, files) => {
		expect(reads(files)).toEqual({ named: 0, cells: 0 });
	});

	test("while a name that the object lacks is still looked up", () => {
		expect(
			reads({ "main.js": `${OP}export const use = () => [Op.Add, Op.Mul];` }),
		).toEqual({ named: 1, cells: 1 });
	});

	test("after a test that the object exists, where its module may not have run", () => {
		const read = `export const Op = { Add: 1 };
export function use() { return Op.Add; }`;
		expect(reads({ "main.js": `if (globalThis.early) use();\n${read}` })).toEqual({
			named: 0,
			cells: 1,
		});
		expect(
			reads({
				"main.js": `import { ping } from "./other.js";\nping();\n${read}`,
				"other.js": `import { Op } from "./main.js";\nexport const ping = () => Op;`,
			}),
		).toEqual({ named: 1, cells: 1 });
	});
});

describe("a read by name stays a read when some module", () => {
	test.each<readonly [name: string, other: string]>([
		["writes a property", "Op.Add = 5"],
		["writes one by a computed name", "Op[globalThis.name] = 5"],
		["deletes one", "delete Op.Add"],
		["assigns to one in a pattern", "[Op.Add] = [5]"],
		["defines one", 'Object.defineProperty(Op, "Add", { value: 5 })'],
		["calls a method that can define one", 'Op.__defineGetter__("Add", () => 5)'],
		["calls a function of a computed name", 'Op[globalThis.name]("Add", () => 5)'],
		["passes the object on", "globalThis.take(Op)"],
		["keeps it in another object", "globalThis.kept = { Op }"],
		["tests it with a class", "Op instanceof globalThis.Test"],
		["returns it", "globalThis.get = () => Op"],
		["throws it", "try { throw Op } catch (error) { error.Add = 5 }"],
		["lets a replacer see it", "JSON.stringify(Op, function () { this.Add = 5 })"],
	])("%s", (_, statement) => {
		const other = `import { Op } from "./op.js";\n${statement};`;
		expect(
			reads({ "main.js": `import "./other.js";\n${USE}`, "op.js": OP, "other.js": other })
				.named,
		).toBeGreaterThan(0);
	});

	test.each<readonly [name: string, other: string]>([
		[
			"hands on its whole module",
			'import * as all from "./op.js";\nglobalThis.all = all;',
		],
		["loads its module by itself", 'export const load = () => import("./op.js");'],
		["exports its whole module", 'export * as all from "./op.js";'],
		["writes through a namespace", 'import * as all from "./op.js";\nall.Op.Add = 5;'],
	])("%s", (_, other) => {
		expect(
			reads({ "main.js": `import "./other.js";\n${USE}`, "op.js": OP, "other.js": other })
				.named,
		).toBeGreaterThan(0);
	});

	test.each<readonly [name: string, op: string]>([
		["has a getter for one", "export const Op = { get Add() { return 1 }, Sub: 2 };"],
		[
			"gives it another prototype",
			"export const Op = { __proto__: null, Add: 1, Sub: 2 };",
		],
		[
			"converts it by its own method",
			"export const Op = { Add: 1, Sub: 2, valueOf() { this.Add = 3 } };",
		],
		[
			"can assign the binding",
			"export let Op = { Add: 1, Sub: 2 };\nexport const set = (to) => { Op = to };",
		],
	])("%s", (_, op) => {
		expect(reads({ "main.js": USE, "op.js": op }).named).toBeGreaterThan(0);
	});
});

test("a copied body keeps to the object of its own module", () => {
	const { ir } = planUse({
		"main.js": `import { first } from "./other.js";
const K = { x: 2 };
export const use = () => first() === K.x;`,
		"other.js": `const K = { x: 1 };
export const first = () => K.x;`,
	});
	const isTrue = (op: number, index: number) => op === Op.Boolean && ir.a[index] === 1;
	expect(ir.op.some(isTrue)).toBe(false);
});

describe("an enum is a constant object", () => {
	const USE_KIND = "export const use = (x) => (x === Kind.A ? Kind.B : Kind.C);";
	const FILL = `Kind[Kind["A"] = 0] = "A"; Kind[Kind["B"] = -1] = "B"; Kind["C"] = "c";`;
	const isFolded = (text: string, options?: Parameters<typeof planUse>[1]) =>
		reads({ "main.js": text }, options).named === 0;

	test.each<readonly [name: string, text: string]>([
		[
			"of tsc",
			`var Kind; (function (Kind) { ${FILL} })(Kind || (Kind = {})); ${USE_KIND}`,
		],
		[
			"of esbuild",
			`var Kind = /* @__PURE__ */ ((Kind2) => { ${FILL.replaceAll("Kind", "Kind2")} return Kind2; })(Kind || {}); ${USE_KIND}`,
		],
		[
			"that a minifier wrote",
			`var a = 1, Kind = (e => (e[e.A = 0] = "A", e[e.B = 1] = "B", e.C = "c", e))(Kind || {}), b = 2; ${USE_KIND}`,
		],
		[
			"with a second and a third name",
			`var Own = (e => (e[e.A = 0] = "A", e[e.B = 1] = "B", e.C = "c", e))(Own || {}); const Other = Own; var Kind = Other; ${USE_KIND}`,
		],
	])("%s", (_, text) => {
		expect(isFolded(text)).toBe(true);
	});

	test("that a module exports, also under a second name", () => {
		expect(
			reads({
				"main.js": `import { Kind, Same } from "./kind.js";
export const use = (x) => (x === Kind.A ? Same.B : Kind.C);`,
				"kind.js": `export var Kind;\n(function (Kind) { ${FILL} })(Kind || (Kind = {}));\nexport const Same = Kind;`,
			}).named,
		).toBe(0);
	});

	test.each<readonly [name: string, text: string]>([
		[
			"has a second declaration",
			`var Kind; (function (Kind) { ${FILL} })(Kind || (Kind = {})); (function (Kind) { Kind["A"] = 7 })(Kind || (Kind = {}));`,
		],
		[
			"had a value before",
			`var Kind = { A: 1 }; var Kind = ((e) => { e.B = 2; e.C = 3; return e; })(Kind || {});`,
		],
		[
			"gets another value later",
			`var Kind; (function (Kind) { ${FILL} })(Kind || (Kind = {})); export const set = (to) => { Kind = to };`,
		],
		[
			"calls a function for a member",
			`var Kind = ((e) => { e.A = globalThis.f(e); e.B = 1; e.C = 2; return e; })(Kind || {});`,
		],
		[
			"has a member that is assigned later",
			`var Kind = ((e) => { e.A = 0; e.B = 1; e.C = 2; return e; })(Kind || {}); Kind.B = 5;`,
		],
		[
			"goes to other code through its second name",
			`var Kind = ((e) => { e.A = 0; e.B = 1; e.C = 2; return e; })(Kind || {}); const Same = Kind; globalThis.take(Same);`,
		],
	])("but not one that %s", (_, text) => {
		expect(isFolded(`${text}\n${USE_KIND}`)).toBe(false);
	});

	test.each<readonly [name: string, text: string, checked: number]>([
		[
			"other code gets hold of it",
			`var Kind = (e => (e[e.A = 0] = "A", e[e.B = 1] = "B", e.C = "c", e))(Kind || {}); globalThis.take(Kind);`,
			2,
		],
		[
			"code can run before it",
			`export const early = () => Kind.A; early(); var Kind = (e => (e[e.A = 0] = "A", e[e.B = 1] = "B", e[e.C = 2] = "C", e))(Kind || {});`,
			3,
		],
		[
			"code can run before its second name",
			`export const early = () => Kind.A; early(); var Own = (e => (e[e.A = 0] = "A", e[e.B = 1] = "B", e[e.C = 2] = "C", e))(Own || {}); var Kind = Own;`,
			3,
		],
		[
			"it has no array index, whose table shows a change",
			`var Kind = (e => (e.A = 0, e.B = 1, e.C = 2, e))(Kind || {}); globalThis.take(Kind);`,
			0,
		],
	])("whose numbers a read checks when %s", (_, text, checked) => {
		expect(checkedReads(`${text}\n${USE_KIND}`)).toBe(checked);
	});

	test("but not while Object.prototype can have setters", () => {
		const text = `var Kind; (function (Kind) { ${FILL} })(Kind || (Kind = {})); ${USE_KIND}`;
		expect(isFolded(text, { mutablePrimordials: true })).toBe(false);
	});
});
