import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { Op } from "../../src/compiler/ir.ts";
import { optimizeDeclaration } from "../../src/compiler/lowered-declaration.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { compareFrontends, controlModule, parsed, SLOPPY } from "./frontend-testing.ts";

test.each([
	[
		"keeps a block binding ahead of the object",
		"with (shelf) { let label = 1; return label; }",
	],
	["binds the receiver of a name from the object", "with (shelf) { return render(); }"],
	[
		"passes the object as receiver for a spread call",
		"with (shelf) { return render(...items); }",
	],
	[
		"keeps the argument iterator of a call answered by the object",
		"with (shelf) { return render(...[label]); }",
	],
	[
		"keeps nested objects in lookup order",
		"with (shelf) { with (drawer) { return label; } }",
	],
	[
		"keeps the object in a closure that leaves the statement",
		"with (shelf) { return () => label; }",
	],
	[
		"captures distinct objects from nested environments",
		"with (shelf) { with (drawer) { return () => label; } }",
	],
	[
		"probes the outer name when the object lacks it",
		"with (shelf) { return typeof label; }",
	],
	[
		"preserves mapped arguments visible inside the body",
		"with (shelf) { return arguments.length; }",
	],
	[
		"deletes the property when the object supplies the name",
		"with (shelf) { return delete label; }",
	],
	[
		"selects the assignment target before evaluating its value",
		"with (shelf) { label = revise(); }",
	],
	["updates the same reference that it read", "with (shelf) { return label++; }"],
])("with %s", (_, body) => {
	const compared = compareFrontends(
		`function display(shelf, drawer) { ${body} }`,
		SLOPPY,
	);
	expect(compared.different).toEqual([]);
	expect(compared.same).toBe(1);
});

test("uses an ordinary call when direct eval is disabled", () => {
	const compared = compareFrontends('function display() { return eval("label"); }', {
		...SLOPPY,
		directEval: false,
	});
	expect(compared.different).toEqual([]);
	expect(compared.same).toBe(1);
});

test("keeps optional eval indirect when direct eval is enabled", () => {
	const compared = compareFrontends(
		'function display() { return eval?.("label"); }',
		{ ...SLOPPY, directEval: true },
		{ control: { evalPolicy: true } },
	);
	expect(compared.different).toEqual([]);
	expect(compared.same).toBe(1);
});

test.each([
	[
		"saves the callee before its argument can replace it",
		'eval((eval = revise, "label"));',
	],
	["packs a spread before evaluating the intrinsic branch", "eval(...items, revise());"],
	[
		"shares the with object with eval and keeps it as an ordinary call receiver",
		'with (shelf) eval("label");',
	],
])("direct eval %s", (_, source) => {
	const id = "display.js";
	const options = { ...SLOPPY, directEval: true };
	const control = controlModule(source, options, { id, control: { evalPolicy: true } });
	const candidate = lowerCandidateModule(id, "dependency", source, control.options, {
		parsed: parsed(source, options),
	});
	const records = ({
		declarations,
		inputs,
		describesCalls,
	}: ReturnType<typeof lowerCandidateModule>) =>
		declarations.map((unit) => {
			const { lowered, positions } = optimizeDeclaration(unit, inputs, describesCalls);
			return { families: unit.families, names: unit.names, lowered, positions };
		});
	expect(records(candidate)).toEqual(records(control));
});

test("direct eval can shadow a named function expression's own name with a var", () => {
	const source =
		'const render = function named() { eval("var named = 1"); return named; }; render();';
	const { declarations } = lowerCandidateModule("render.js", "dependency", source, {
		script: "sloppy",
		evalPolicy: true,
	});
	const [family] = declarations.flatMap(
		({ families }) => families.get("<module>/named") ?? [],
	);
	const { ir } = family!;
	const lookedUp = [];
	for (const [at, op] of ir.op.entries()) {
		if (op !== Op.Runtime || ir.a[at] !== runtime("hasProperty")) continue;
		const key = ir.operands[ir.b[at]!]!;
		lookedUp.push(ir.names[ir.a[key]!]);
	}
	expect(lookedUp).toEqual(["eval", "named"]);
});

test.each([
	[
		"calls a known local function named eval ordinarily",
		"function display(label) { const eval = entry => entry; return eval(label); }",
	],
	[
		"calls a known local eval ordinarily after leaving with",
		"function display(shelf) { const eval = entry => entry; with (shelf) refresh(); return eval(label); }",
	],
	[
		"allows with to supply the intrinsic ahead of a constant local eval",
		'function display(shelf) { const eval = entry => entry; with (shelf) return eval("label"); }',
	],
	[
		"keeps a local eval candidate across argument side effects",
		'function display(eval) { return eval((eval = revise, "label")); }',
	],
	[
		"addresses an outer cell that the closure never names directly",
		'function display() { let label = 1; return () => eval("label"); }',
	],
	[
		"keeps parameters separate from the body variables",
		'function display(label = eval("1")) { var label; return eval("label"); }',
	],
	[
		"sees what the pattern of a parameter binds",
		'function display({ label = eval("1"), ...rest }, [size]) { return () => eval("label"); }',
	],
	[
		"supplies the home of an object method through an arrow",
		'function display() { return { render() { return () => eval("super.label"); } }; }',
	],
])("direct eval %s", (_, source) => {
	const compared = compareFrontends(
		source,
		{ ...SLOPPY, directEval: true },
		{ control: { evalPolicy: true } },
	);
	expect(compared.different).toEqual([]);
	expect(compared.same).toBe(1);
});
