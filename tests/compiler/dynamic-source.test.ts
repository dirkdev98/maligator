import { expect, test } from "vitest";
import { compileDynamicSource } from "../../src/compiler/dynamic-source.ts";
import type { DynamicSourcePolicy } from "../../src/compiler/dynamic-source.ts";
import { portableImageHeader } from "../../src/compiler/portable.ts";

const lockedPolicy: DynamicSourcePolicy = {
	mutablePrimordials: false,
	realms: true,
	preciseRoots: false,
};

function compile(text: string, policy = lockedPolicy) {
	return compileDynamicSource({
		text,
		goal: "script",
		context: "indirect-eval",
		origin: "eval",
		policy,
	});
}

test("eval code compiles to an image of the requesting VM's policy that leaves every global to execution", () => {
	const policy = { mutablePrimordials: true, realms: true, preciseRoots: true };
	const result = compile(
		"var total = later + 1; function f() { return total } f()",
		policy,
	);
	if (result.kind !== "image") throw new Error(JSON.stringify(result.diagnostics));
	expect(portableImageHeader(result.image)).toMatchObject({
		mutablePrimordials: true,
		realms: true,
		installers: [],
	});
	expect(result.globals).toEqual(["f", "later", "total"]);
	const locked = compile("var total = later + 1; function f() { return total } f()");
	if (locked.kind !== "image") throw new Error(JSON.stringify(locked.diagnostics));
	expect(portableImageHeader(locked.image).mutablePrimordials).toBe(false);
});

test.each([
	["TypeScript syntax", "let n: number = 1", 1, 6],
	["a static import", "import x from 'y'", 1, 8],
	["a token after a BMP character", "'é'; @", 1, 6],
	["a token after a surrogate pair", "'😀'; @", 1, 7],
	["a token on a later line", "'é';\n 'ü'; @", 2, 7],
])(
	"rejects %s as an early SyntaxError at its UTF-16 position",
	(_, text, line, column) => {
		const result = compile(text);
		expect(result.kind).toBe("rejected");
		if (result.kind !== "rejected") return;
		expect(result.diagnostics).toEqual([
			expect.objectContaining({
				file: "eval",
				line,
				column,
				earlyError: { phase: "parse", name: "SyntaxError" },
			}),
		]);
	},
);

test.each([
	["a var in strict eval code", "'use strict'; var q = 1"],
	["a function in strict eval code", "'use strict'; function q() {}"],
	["an Annex B block function", "{ function g() {} }"],
	["import()", "import('y')"],
])(
	"refuses %s, which is valid but unsupported, without calling it a SyntaxError",
	(_, text) => {
		const result = compile(text);
		expect(result.kind).toBe("rejected");
		if (result.kind !== "rejected") return;
		expect(result.diagnostics.length).toBeGreaterThan(0);
		expect(result.diagnostics.every(({ earlyError }) => earlyError === undefined)).toBe(
			true,
		);
	},
);
