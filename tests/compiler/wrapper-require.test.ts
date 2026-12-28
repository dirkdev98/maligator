import { expect, test } from "vitest";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { Op } from "../../src/compiler/ir.ts";
import { sha256 } from "./program.ts";

test.for([
	["a parameter hides", "function f(require) { return module.require('parcel') } f();"],
	["a `var` replaces", "module.require('parcel'); var require;"],
	[
		"is in a module that assigns it",
		"exports.a = module.require('a'); module.require = f;",
	],
	["has parentheses in", "exports.a = (module).require('parcel');"],
] as const)("`module.require` stays a property that %s", ([, source]) => {
	const options = { digest: sha256, commonJS: [] };
	{
		const { outline } = analyzeLoweredModule(
			lowerModule("crate.cjs", "dependency", source, options),
		);
		expect(outline.imports.map(({ require }) => require)).toEqual([]);
	}
});

function lower(source: string) {
	return lowerModule("crate.cjs", "dependency", source, { digest: sha256, commonJS: [] });
}

test.for([
	[
		"a delete removes the property",
		"module.require('parcel'); delete module['require'];",
	],
	["an update writes the property", "module.require('parcel'); module.require++;"],
	[
		"a destructuring assignment writes the property",
		"module.require('parcel'); [module.require] = replacements;",
	],
	[
		"a loop writes the property",
		"module.require('parcel'); for (module.require of replacements) {}",
	],
	["an assignment replaces require", "module.require('parcel'); require = handler;"],
	[
		"a closure replaces module",
		"module.require('parcel'); function swap() { module = replacement; }",
	],
] as const)("does not link module.require when %s", ([, source]) => {
	expect(lower(source).inputs.imports).toEqual([]);
});

test.for([
	[
		"a computed property in a nested closure",
		"exports.a = () => () => module['require']('parcel');",
		["parcel"],
	],
	[
		"a function that uses both wrapper parameters",
		"function f() { require('a'); return module.exports + module.require('b') } f();",
		["a", "b"],
	],
	[
		"a read after a block that shadows require",
		"function f() { { let require } return module.require('parcel') } f();",
		["parcel"],
	],
	[
		"a read that is saved before the call",
		"const load = module.require; load('parcel');",
		["parcel"],
	],
	[
		"a grouped receiver beside a plain call",
		"(module).require('a'); module.require('b');",
		["a", "b"],
	],
	[
		"a write through a parameter that shadows module",
		"module.require('parcel'); function swap(module) { module.require = handler; }",
		["parcel"],
	],
] as const)("links wrapper requests for %s", ([, source, expected]) => {
	expect(lower(source).inputs.imports.map(({ require }) => require)).toEqual(expected);
});

test("captures module.require for typeof and new without linking a request", () => {
	const source =
		"exports.inspect = function inspect() { return [typeof module.require, new module.require('parcel')]; };";
	const { declarations, inputs } = lower(source);
	const wrapper = declarations.find(({ name }) => name === "<commonjs>")!;
	expect(wrapper.families.get("<commonjs>/inspect")?.ir.bindings).toEqual(["require"]);
	expect(inputs.imports).toEqual([]);
});

test("a function around the one that reads module.require holds only require for that", () => {
	const source =
		"exports.open = function open() { return () => typeof module.require; };";
	const wrapper = lower(source).declarations.find(({ name }) => name === "<commonjs>")!;
	for (const family of ["<commonjs>/open", "<commonjs>/open/<arrow 1>"]) {
		const { bindings } = wrapper.families.get(family)!.ir;
		// What comes from further out has the function that it is of ahead of its name.
		const held = new Set(bindings.map((binding) => binding.split("\0").at(-1)));
		expect([...held]).toEqual(["require"]);
	}
});

test("an optional module.require links its request without a control-flow join", () => {
	const { declarations, inputs } = lower("module?.require('parcel');");
	const wrapper = declarations.find(({ name }) => name === "<commonjs>")!;
	const { ir } = wrapper.families.get(wrapper.name)!;
	expect(inputs.imports.map(({ require }) => require)).toEqual(["parcel"]);
	expect(ir.op).not.toContain(Op.Phi);
});
