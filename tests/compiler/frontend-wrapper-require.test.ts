import { expect, test } from "vitest";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { Op } from "../../src/compiler/ir.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import { sha256 } from "./program.ts";

/** The declarations that both frontends make of a CommonJS module, the new one first. */
function lowered(source: string) {
	const options = { digest: sha256, commonJS: [] };
	return [lowerCandidateModule, lowerModuleDeclarations].map(
		(lower) => lower("crate.cjs", "dependency", source, options).declarations,
	);
}

test.for([
	[
		"a function that names neither",
		"exports.a = () => () => module['require']('parcel');",
	],
	[
		"a function that also uses both",
		"function f() { require('a'); return module.exports + module.require('b') } f();",
	],
	[
		"code after a block with a name like it",
		"function f() { { let require } return module.require('parcel') } f();",
	],
	[
		"code without a call",
		"exports.a = [typeof module.require, new module.require('a')];",
	],
	[
		"parentheses, if it is anywhere without",
		"(module).require('a'); module.require('b');",
	],
] as const)("`module.require` is that of the wrapper in %s", ([, source]) => {
	const [candidate, control] = lowered(source);
	expect(candidate).toEqual(control);
});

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
	for (const lower of [lowerCandidateModule, lowerModuleDeclarations]) {
		const { outline } = analyzeLoweredModule(
			lower("crate.cjs", "dependency", source, options),
		);
		expect(outline.imports.map(({ require }) => require)).toEqual([]);
	}
});

test("an optional `module?.require` has no join, unlike in the production frontend", () => {
	const [candidate, control] = lowered("module?.require('parcel');").map((declarations) =>
		declarations.flatMap(({ families }) =>
			[...families.values()].flatMap(({ ir }) => [...ir.op]),
		),
	);
	expect(control).toContain(Op.Phi);
	expect(candidate).toEqual(control!.filter((op) => op !== Op.Jump && op !== Op.Phi));
});
