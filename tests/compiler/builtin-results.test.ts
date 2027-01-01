import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { planUse } from "./program.ts";

test.each([
	["with a literal is asked only for what is read", "if (text.match(/a+/)) return 1;", 1],
	[
		"with a pattern only known at run time is asked only for what is read",
		"return text.match(pattern)[1];",
		1,
	],
	[
		"method that an object calls on itself stays an ordinary call",
		"if (this.match(pattern)) return 1;",
		0,
	],
])("a match %s", (_, body, projected) => {
	const { ir } = planUse({
		"main.js": `export function use(text, pattern) { ${body} }`,
	});
	const calls = [...ir.op.keys()].filter(
		(at) => ir.op[at] === Op.Runtime && ir.a[at] === runtime("builtinResultCall"),
	);
	expect(calls).toHaveLength(projected);
});
