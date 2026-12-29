import { expect, test } from "vitest";
import { familyBytes } from "../../src/compiler/code-size.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { analyzeProgram } from "./program.ts";

/** What code is estimated to take and what the backend emits for the function `f`. */
function sizes(source: string): { estimated: number; emitted: number } {
	const module = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
		"main.js",
	)!;
	const program = solveProgram(
		"main.js",
		new Map([["main.js", module.outline]]),
		resolveSpecifier,
	);
	const summary = module.outline.families.find(({ name }) => name === "f")!;
	const inputs = familyInputs(
		module.outline,
		summary,
		false,
		programScope(program),
	)!.inputs;
	const target = { arch: "arm64", minimumOs: "15.0", sdk: "15.0" } as const;
	return {
		estimated: familyBytes(planFamily(module, "f", inputs).ir),
		emitted: emitFamily(module, "f", inputs, target).text.length,
	};
}

test.each<readonly [string, string]>([
	["reads by name", "(p) { return [p.a, p.b, p.c, p.d, p.e, p.f] }"],
	["reads of elements", "(p, at) { return [p[at], p[at + 1], p[at - 1]] }"],
	["arithmetic on any values", "(a, b) { return (a * b + a) * (b - a) }"],
	[
		"arithmetic on Numbers",
		"(x, y) { const a = +x, b = +y; return (a * b + a) * (b - a) }",
	],
	["calls", "(g, h) { g(1); h.a(g); return g(h.b(2), 3) }"],
	["writes", "(p, value) { p.a = value; p.b = value; p[value] = 1; return p }"],
	["branches", "(p, q) { return p.a ? q.b : q.c ? p.d : p === q ? p.e : q }"],
])("the code of %s is estimated within a factor of two", (_, body) => {
	const { estimated, emitted } = sizes(`export function f${body}`);
	expect(emitted / estimated).toBeGreaterThan(0.5);
	expect(emitted / estimated).toBeLessThan(2);
});

test("what follows a loop has its code once, also when a read in the loop may give no Number", () => {
	const size = (read: string, after: number) =>
		sizes(`export function f(go) {
	const crates = new Float64Array(8);
	for (let i = 0; i < 9; i++) go(${read});
	${"go(1, 2);".repeat(after)}
}`).emitted;
	const following = (read: string) => size(read, 40) - size(read, 0);
	expect(following("crates[i] * 2")).toBeLessThan(1.2 * following("i"));
});
