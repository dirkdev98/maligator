import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/source.ts";
import { sha256 } from "./program.ts";

function reported(
	text: string,
	{ id = "entry.js", mutablePrimordials = false } = {},
): ReadonlyArray<string> {
	const { outline } = analyzeModule(id, "entry", text, {
		digest: sha256,
		mutablePrimordials,
	});
	return (outline.lockedWrites ?? []).map(
		({ line, column, target }) => `${line}:${column} ${target}`,
	);
}

test.each([
	["Math.random = () => 4;", "1:1 Math.random"],
	["globalThis.Map = class {};", "1:1 Map"],
	['Array.prototype["last"] = function () {};', "1:1 Array.prototype.last"],
	["delete Math.floor;", "1:1 Math.floor"],
	["Math.PI++;", "1:1 Math.PI"],
	[
		'Object.defineProperty(Array.prototype, "last", { value: 1 });',
		"1:1 Array.prototype.last",
	],
	["Object.assign(String.prototype, { shout() {} });", "1:1 String.prototype"],
	[
		"Object.setPrototypeOf(Array.prototype, null);",
		"1:1 the prototype of Array.prototype",
	],
	["function later() {\n\tJSON.parse = null;\n}\nlater();", "2:2 JSON.parse"],
])("reports %s", (text, expected) => {
	expect(reported(text)).toEqual([expected]);
});

test.each([
	["a property the program adds itself", "Math.clamp = () => 0; delete Math.clamp;"],
	["a local of a built-in's name", "const Math = {}; Math.random = () => 4;"],
	["an own object", "const map = { size: 1 }; map.size = 2;"],
	["a polyfill of what exists", "Array.prototype.at ??= () => {};"],
	["a read", "const same = Math.random === Math.floor;"],
])("leaves %s unreported", (_, text) => {
	expect(reported(text)).toEqual([]);
});

test("reports nothing for a package or a program with mutable built-ins", () => {
	const text = "Math.random = () => 4;";
	expect(reported(text, { id: "node_modules/example/index.js" })).toEqual([]);
	expect(reported(text, { mutablePrimordials: true })).toEqual([]);
});
