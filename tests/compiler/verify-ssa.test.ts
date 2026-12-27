import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { Op } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { sha256 } from "./program.ts";

function familyOf(source: string) {
	return analyzeModule("main.js", "dependency", source, { digest: sha256 }).family("f");
}

test("an exception read is rejected in a family that has no handler", () => {
	const ir = familyOf("export function f() { return; }");
	verifySsa(ir);
	ir.op[ir.op.indexOf(Op.Undefined)] = Op.Exception;

	expect(() => verifySsa(ir)).toThrow(/exception taken in a block nothing enters/);
});

test("a check is validated in a family that had none", () => {
	const ir = familyOf(
		"export function f(first, second) { while ((first(), second())) {} }",
	);
	verifySsa(ir);
	ir.op[ir.op.indexOf(Op.Branch)] = Op.Check;

	expect(() => verifySsa(ir)).toThrow(/may throw before its last operation/);
});
