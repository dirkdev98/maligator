import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";

test.each([
	[
		"computed method key before static field",
		"function change() { this[0] = 4 } function f(a) { class Shelf { static x = a; [change.call(arguments)]() {} } return Shelf.x } f(1)",
		4,
	],
	[
		"destructuring source before default",
		"function change() { this[0] = 4; return [] } function f(a) { let [x = a] = change.call(arguments); return x } f(1)",
		4,
	],
	[
		"case test before default body",
		"function change() { this[0] = 4; return 0 } function f(a) { let x; switch (1) { default: x = a; break; case change.call(arguments): } return x } f(1)",
		4,
	],
	[
		"block alias with the parameter's name",
		"function f(a) { { let a = arguments; a[0] = 42 } return a } f(1)",
		42,
	],
	[
		"arguments assigned to the parameter itself",
		"function f(a) { var a = arguments; return a[0] === a } f(1)",
		true,
	],
])("shares the parameter with its arguments object for %s", (_, source, result) => {
	expect(runInNewContext(source)).toBe(result);
	const lowered = lowerCandidateModule("shelf.js", "dependency", source, {
		script: "sloppy",
		evalPolicy: true,
	});
	const ir = lowered.declarations.find(({ name }) => name === "f")!.families.get("f")!.ir;
	const argumentsObject = ir.op.findIndex(
		(op, index) => op === Op.Runtime && ir.a[index] === runtime("argumentsObject"),
	);
	expect(argumentsObject).toBeGreaterThanOrEqual(0);
	const firstMapping = ir.operands[ir.b[argumentsObject]! + 3]!;
	expect(ir.c[argumentsObject]).toBe(4);
	expect(ir.op[firstMapping]).toBe(Op.Runtime);
	expect(ir.a[firstMapping]).toBe(runtime("newContext"));
});
