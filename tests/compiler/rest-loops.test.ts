import { expect, test } from "vitest";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { FamilyFlag, hasFamilyFlag, Op } from "../../src/compiler/ir.ts";

function loweredCopy(body: string) {
	const lowered = lowerModule(
		"copy.mjs",
		"dependency",
		`export function copy(first) { ${body} }`,
		{},
	);
	return lowered.declarations.find(({ name }) => name === "copy")!.families.get("copy")!
		.ir;
}

test.each([
	[
		"a TypeScript loop with an offset",
		"var result = []; for (var i = 1; i < arguments.length; i++) result[i - 1] = arguments[i]; return result;",
		1,
	],
	[
		"a Babel loop with a clamped Array length",
		"for (var n = arguments.length, a = new Array(n > 2 ? n - 2 : 0), i = 2; i < n; i++) a[i - 2] = arguments[i]; return a;",
		2,
	],
	[
		"a minified loop with a cached length and Array called without new",
		"var i,n,a; for(i=0,n=arguments.length,a=Array(n);i!==n;++i)a[i]=arguments[i];return a;",
		0,
	],
	[
		"a zero-based counter with a length reduced by the start offset",
		"let a = [], n = arguments.length - 1; for (let i = 0; i < n; i++) a[i] = arguments[i + 1]; return a;",
		1,
	],
] as const)("returns the incoming argument suffix for %s", (_, body, start) => {
	const ir = loweredCopy(body);
	const returned = ir.a[ir.op.indexOf(Op.Return)]!;
	expect(ir.op[returned]).toBe(Op.Rest);
	expect(ir.a[returned]).toBe(start);
	expect(hasFamilyFlag(ir, FamilyFlag.loop)).toBe(false);
});

test("keeps the loop when an inequality can pass an empty argument vector's length", () => {
	const ir = loweredCopy(
		"var a = []; for (var i = 1; i !== arguments.length; i++) a[i - 1] = arguments[i]; return a;",
	);
	expect(hasFamilyFlag(ir, FamilyFlag.loop)).toBe(true);
});
