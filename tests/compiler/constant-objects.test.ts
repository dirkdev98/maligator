import { describe, expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/**
 * A property of a module-level object literal is the constant it was made with, as long as
 * nothing in the program can change the object.
 */

const count = (ops: Uint8Array, op: number) => ops.filter((code) => code === op).length;
const reads = (files: Readonly<Record<string, string>>) => {
	const { ir } = planUse(files);
	return { named: count(ir.op, Op.GetNamed), cells: count(ir.op, Op.ModuleRead) };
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
