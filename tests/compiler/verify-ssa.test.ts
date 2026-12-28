import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { FamilyFlag, indexPhis, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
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
	expect(() => verifySsa({ ...ir, flags: ir.flags & ~FamilyFlag[fact] })).toThrow(
		`structural flag ${fact} disagrees with the operations`,
	);
});

test("checks phi argument and closure site counts independently of their flags", () => {
	const ir = familyOf("export function f(c, x, y) { return c ? () => x : () => y; }");
	verifySsa(ir);
	expect(() => verifySsa({ ...ir, phiArguments: 0 })).toThrow(
		"structural phi argument count",
	);
	expect(() => verifySsa({ ...ir, closureSites: 0 })).toThrow(
		"structural closure site count",
	);
});

test("unknown facts do not justify skipping a phi index", () => {
	const ir = familyOf("export function f(c, x, y) { return c ? x : y; }");
	const unknown = {
		...ir,
		flags: undefined,
		phiArguments: undefined,
	} as unknown as FamilyIr;
	const { phiValues } = indexPhis(ir);
	expect(phiValues.length).toBeGreaterThan(0);
	expect(indexPhis(unknown).phiValues).toEqual(phiValues);
	expect(() => verifySsa(unknown)).toThrow("structural flags are unknown");
});
