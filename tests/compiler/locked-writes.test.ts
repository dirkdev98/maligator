import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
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
	["--Math.PI;", "1:1 Math.PI"],
	["Math . PI >>>= 1;", "1:1 Math.PI"],
	["Math\n\t.PI **= 2;", "1:1 Math.PI"],
	["Array.prototype['a[b'] = null;", "1:1 Array.prototype.a[b"],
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
	["Object.setPrototypeOf(Error, Object.prototype);", "1:1 the prototype of Error"],
	["if (Object.hasOwn) Object.hasOwn = null;", "1:20 Object.hasOwn"],
	["if (!Object.hasOwn); else Object.hasOwn = null;", "1:27 Object.hasOwn"],
	["Math.max && (Math.max = null);", "1:14 Math.max"],
	[
		"if (!Array.prototype.last) Array.prototype.last = () => {};",
		"1:28 Array.prototype.last",
	],
	["if (!Math.max || globalThis.patch) Math.max = null;", "1:36 Math.max"],
	["function patch(Math) {\n\tif (!Math.max) JSON.parse = null;\n}", "2:17 JSON.parse"],
	["{ if (!Math.max) throw 0; JSON.parse = null; }", "1:27 JSON.parse"],
])("reports %s", (text, expected) => {
	expect(reported(text)).toEqual([expected]);
});

test.each([
	["a property the program adds itself", "Math.clamp = () => 0; delete Math.clamp;"],
	["a local of a built-in's name", "const Math = {}; Math.random = () => 4;"],
	["an own object", "const map = { size: 1 }; map.size = 2;"],
	["a polyfill of what exists", "Array.prototype.at ??= () => {};"],
	["a read", "const same = Math.random === Math.floor;"],
	["a missing member's polyfill", "if (!Object.hasOwn) Object.hasOwn = () => {};"],
	["a polyfill in a block", "if (!Promise.try) {\n\tPromise.try = () => {};\n}"],
	["a polyfill behind `||`", "Array.prototype.flat || (Array.prototype.flat = null);"],
	["a polyfill behind `??`", "Array.prototype.flat ?? (Array.prototype.flat = null);"],
	["a polyfill behind `&&`", "!Object.hasOwn && (Object.hasOwn = null);"],
	["a polyfill in a conditional", "Math.trunc ? 0 : (Math.trunc = null);"],
	[
		"a polyfill behind a `typeof` test",
		'if (typeof Array.prototype.at !== "function") Array.prototype.at = null;',
	],
	[
		"a polyfill of a global",
		'if (typeof Promise === "undefined") globalThis.Promise = class {};',
	],
	["a polyfill behind `in`", 'if (!("trunc" in Math)) Math.trunc = null;'],
	["a polyfill behind `undefined`", "if (Math.trunc === undefined) Math.trunc = null;"],
	["a polyfill behind `null`", "if (null == Math.trunc) Math.trunc = null;"],
	[
		"a polyfill behind an own property test",
		'if (!Object.prototype.hasOwnProperty.call(Object, "hasOwn")) Object.hasOwn = null;',
	],
	[
		"a polyfill for one of several reasons",
		"if (!Math.trunc || !Math.sign) Math.trunc = null;",
	],
	[
		"a polyfill after an early return",
		"function patch() {\n\tif (Object.hasOwn) return;\n\tObject.hasOwn = null;\n}",
	],
	["a polyfill that defines", 'if (!Math.max) Object.defineProperty(Math, "max", {});'],
	[
		"a prototype that stays the same",
		"Object.setPrototypeOf(TypeError, Error); Object.setPrototypeOf(Object.prototype, null);",
	],
])("leaves %s unreported", (_, text) => {
	expect(reported(text)).toEqual([]);
});

test("reports each of very many writes in one body, without a search from its start", () => {
	const writes = Array.from({ length: 20_000 }, (_, line) => `${line + 1}:1 Math.max`);
	expect(reported("Math.max = null;\n".repeat(writes.length))).toEqual(writes);
});

test("reports nothing for a package or a program with mutable built-ins", () => {
	const text = "Math.random = () => 4;";
	expect(reported(text, { id: "node_modules/example/index.js" })).toEqual([]);
	expect(reported(text, { mutablePrimordials: true })).toEqual([]);
});
