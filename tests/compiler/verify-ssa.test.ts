import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { countOf, FamilyFlag, Op } from "../../src/compiler/ir.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { sha256 } from "./program.ts";

function familyOf(source: string) {
	return analyzeModule("main.js", "dependency", source, { digest: sha256 }).family("f");
}

test("an exception read is rejected in a family that has no handler", () => {
	const ir = familyOf("export function f() { return; }");
	verifySsa(ir);
	const op = ir.op.with(ir.op.indexOf(Op.Undefined), Op.Exception);
	expect(() => verifySsa({ ...ir, op })).toThrow(
		/exception taken in a block nothing enters/,
	);
});

test("a check is validated in a family that had none", () => {
	const ir = familyOf(
		"export function f(first, second) { while ((first(), second())) {} }",
	);
	verifySsa(ir);
	const op = ir.op.with(ir.op.indexOf(Op.Branch), Op.Check);
	expect(() => verifySsa({ ...ir, op })).toThrow(/may throw before its last operation/);
});

test.each([
	["loop", "export function f(go) { do {} while (go()); }"],
	["phis", "export function f(c, x, y) { return c ? x : y; }"],
	["handlers", "export function f(g) { try { return g(); } catch (e) { return e; } }"],
	["await", "export async function f(g) { return await g(); }"],
	["suspend", "export async function f(g) { return await g(); }"],
	["invocation", "export function f() { return new.target; }"],
	["closures", "export function f(x) { return () => x; }"],
	["rest", "export function f(...args) { return args; }"],
] as const)("rejects an incorrect absence of %s", (fact, source) => {
	const lowered = familyOf(source);
	const ir = fact === "suspend" ? lowerSuspensions(lowered) : lowered;
	verifySsa(ir);
	const found = countOf(ir, FamilyFlag[fact]);
	const census = ir.census.with(FamilyFlag[fact], 0);
	expect(() => verifySsa({ ...ir, census })).toThrow(
		`the census has 0 ${fact} where there are ${found}`,
	);
});

test.each(Object.entries(FamilyFlag))(
	"rejects a census that has one of %s too many",
	(fact, flag) => {
		const ir = familyOf("export function f(c, x, y) { return c ? () => x : () => y; }");
		verifySsa(ir);
		const found = countOf(ir, flag);
		const census = ir.census.with(flag, found + 1);
		expect(() => verifySsa({ ...ir, census })).toThrow(
			`the census has ${found + 1} ${fact} where there are ${found}`,
		);
	},
);

test("rejects a family that nothing counted", () => {
	const ir = familyOf("export function f(c, x, y) { return c ? x : y; }");
	expect(() => verifySsa({ ...ir, census: new Int32Array(0) })).toThrow(
		"the census is missing",
	);
});
