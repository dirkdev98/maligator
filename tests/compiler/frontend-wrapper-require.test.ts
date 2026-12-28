import { expect, test } from "vitest";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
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
			lowerCandidateModule("crate.cjs", "dependency", source, options),
		);
		expect(outline.imports.map(({ require }) => require)).toEqual([]);
	}
});

test("an optional module.require of the wrapper links its literal request", () => {
	const module = lowerCandidateModule(
		"crate.cjs",
		"dependency",
		"module?.require('parcel');",
		{
			digest: sha256,
			commonJS: [],
		},
	);
	expect(module.inputs.imports.map(({ require }) => require)).toEqual(["parcel"]);
});
