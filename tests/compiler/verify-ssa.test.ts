import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { countOf, FamilyFlag, Op, ViewTest } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse, sha256 } from "./program.ts";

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

test("a collection between a resumption and the values it restores is rejected", () => {
	const ir = lowerSuspensions(
		familyOf(
			"export async function f(g) { const x = g(); await g(); await g(); return x; }",
		),
	);
	verifySsa(ir);
	const op = ir.op.with(ir.op.indexOf(Op.StrictEq, ir.op.indexOf(Op.Resume)), Op.Eq);
	expect(() => verifySsa({ ...ir, op })).toThrow(/may collect the slots/);
});

test("rejects a family that nothing counted", () => {
	const ir = familyOf("export function f(c, x, y) { return c ? x : y; }");
	expect(() => verifySsa({ ...ir, census: new Int32Array(0) })).toThrow(
		"the census is missing",
	);
});

const STORES = `export function use(to, n) {
	for (let i = 0; i < n; i++) to[i] = i
	return to
}`;
const MEASURES = `export function use(n) {
	const a = new Float64Array(n)
	for (let i = 0; i < a.length; i++) a[i] = i
	return a
}`;

/** Makes the first guard of a fast loop ask `asked` of its view instead. */
const asking = (asked: number) => (ir: FamilyIr) => ({
	...ir,
	c: ir.c.with(ir.op.indexOf(Op.IsView), asked),
});

test.each<readonly [string, string, (ir: FamilyIr) => FamilyIr, message: string]>([
	["stores to an Array that may be frozen", STORES, asking(0), "can be stored to"],
	[
		"takes elements that may be missing for present",
		STORES,
		asking(ViewTest.holes),
		"is of kind",
	],
	["reads a length that may not be the array's own", MEASURES, asking(0), "its length"],
	[
		"is entered when the guard fails",
		STORES,
		(ir) => {
			const branch = ir.op.indexOf(Op.IsView) + 1;
			const [passed, failed] = [ir.b[branch]!, ir.c[branch]!];
			return { ...ir, b: ir.b.with(branch, failed), c: ir.c.with(branch, passed) };
		},
		"is of kind",
	],
])("rejects a fast loop that %s", (_, source, broken, message) => {
	const { ir } = planUse({ "main.js": source });
	verifySsa(ir);
	expect(() => verifySsa(broken(ir))).toThrow(message);
});

test("rejects a read from a function that the test found to be another one", () => {
	const { ir } = planUse({
		"main.js": `const Box = (() => class { #held = 1; get() { return this.#held } })()
const box = new Box()
export function use() { return box.get() }`,
	});
	verifySsa(ir);
	const branch = ir.op.indexOf(Op.IsCallee) + 1;
	const [found, other] = [ir.b[branch]!, ir.c[branch]!];
	const b = ir.b.with(branch, other);
	const c = ir.c.with(branch, found);
	expect(() => verifySsa({ ...ir, b, c })).toThrow("nothing found what function");
});
