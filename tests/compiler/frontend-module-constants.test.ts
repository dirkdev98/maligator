import { describe, expect, test } from "vitest";
import { differenceOf, exclusionOf } from "../../scripts/frontend-differential.ts";
import { Op } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/** The number that `use` returns without a look at anything once it is optimized, or "read". */
function known(files: Readonly<Record<string, string>>): number | "read" {
	const { ir } = planUse(files);
	const [value, end] = ir.op;
	const isLiteral = ir.length === 2 && value === Op.Number && end === Op.Return;
	return isLiteral ? ir.constants[ir.a[0]!]! : "read";
}

/** A program whose entry reads the `mass` of what another module exports as `crate`. */
const importing = (crate: string) => ({
	"main.js": 'import { crate } from "./crate.js"; export const use = () => crate.mass;',
	"crate.js": crate,
});

const TABLE = "{ 0: 0, mass: 1 }";

describe("an exported `var` that holds an object with an index", () => {
	test("gives importers its fields if nothing else assigns it", () => {
		expect(known(importing(`export var crate = ${TABLE};`))).toBe(1);
	});

	test.each([
		["an assignment", "crate = { mass: 2 };"],
		["an assignment in a function", "function fill() { crate = { mass: 2 } } fill();"],
		["an assignment in a class", "class Lid { static { crate = { mass: 2 } } }"],
		["a pattern", "[crate] = [{ mass: 2 }];"],
		["the head of a loop", "for (crate of [{ mass: 2 }]);"],
		["a logical assignment", "crate &&= { mass: 2 };"],
		["a second declaration", "var crate = { 0: 1, mass: 2 };"],
		["a declaration in a block", "{ var crate = { mass: 2 }; }"],
		["a declaration in the head of a loop", "for (var crate of [{ mass: 2 }]);"],
	])("is read each time if it also gets a value from %s", (_write, statement) => {
		expect(known(importing(`export var crate = ${TABLE};\n${statement}`))).toBe("read");
		expect(known(importing(`${statement}\nexport var crate = ${TABLE};`))).toBe("read");
	});
});

describe("of two fields with one name the last one counts", () => {
	const inOne = (object: string, read = "crate.Infinity") => ({
		"main.js": `const crate = ${object}; export const use = () => ${read};`,
	});

	test.each([
		["a number in digits", "{ Infinity: 1, 1e309: 2 }"],
		["a number behind a point", "{ Infinity: 1, .1e310: 2 }"],
		["a number that runs code", "{ Infinity: 1, 1e309: globalThis.mass }"],
	])("also if it is written as %s", (_key, object) => {
		expect(known(inOne(object))).not.toBe(1);
	});

	test("also if the first one is written as a number", () => {
		expect(known(inOne("{ 1e309: 1, Infinity: 2 }"))).toBe(2);
	});

	test("and a number of another name leaves it alone", () => {
		expect(known(inOne("{ mass: 1, 1e309: 2, 0: 3 }", "crate.mass"))).toBe(1);
	});
});

test("a number that replaces a field that the control keeps is a known difference, unless the candidate fails", () => {
	const text = "export const crate = { Infinity: 1, 1e309: 2, lid: 3 };";
	const input = { file: "crate.mjs", goal: "module", text } as const;
	const found = differenceOf(input)!;
	expect(exclusionOf(input, found)).toBe(
		"a number as a key leaves the control the constant that an earlier key of that name had",
	);
	const failed = { ...found, candidate: "crashes: the fields", control: "accepts" };
	expect(exclusionOf(input, failed)).toBeUndefined();
});

describe("what comes after a resource", () => {
	/** Asks for `run` as soon as something declares it, which is ahead of what follows. */
	const KIT =
		"export const kit = { get [Symbol.dispose]() { this.run(); return () => {}; } };";

	test.each([
		["`using`", "using lid = { __proto__: kit, run: use };"],
		["`await using`", "await using lid = { __proto__: kit, run: use };"],
		["a second name", "const held = { __proto__: kit, run: use }; using lid = held;"],
	])("isn't known yet to a function that %s can call", (_declaration, resource) => {
		const constant = `${KIT} function use() { return mass; } ${resource} const mass = 42;`;
		expect(known({ "main.js": constant })).toBe("read");
		const object = `import { kit } from "./kit.js"; function use() { return shelf.mass; } ${resource} const shelf = { mass: 1 };`;
		expect(known({ "main.js": object, "kit.js": KIT })).toBe("read");
	});

	test("is known if the resource can't get at the function", () => {
		const source = `${KIT} function use() { return mass; } using lid = null; const mass = 42;`;
		expect(known({ "main.js": source })).toBe(42);
	});
});
