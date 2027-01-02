import { describe, expect, test } from "vitest";
import { FamilyAnalysis } from "../../src/compiler/analysis.ts";
import { dominates } from "../../src/compiler/dominators.ts";
import { isGuardedCall, Op } from "../../src/compiler/ir.ts";
import { findLoops } from "../../src/compiler/loops.ts";
import { RUNTIME } from "../../src/compiler/runtime-operations.ts";
import { countPaths } from "./paths.ts";
import { planUse } from "./program.ts";

/**
 * A function makes its closures, what they share and its other fresh values where something
 * first needs them. A way through it that needs none makes none.
 */

/** Per way through `use`: what it hands to unknown code and what it allocates. */
function pathsOf(source: string) {
	const { ir } = planUse({ "main.js": source });
	const op = (index: number) => ir.op[index]!;
	return countPaths(ir, {
		calls: (index) => op(index) === Op.CallValue || isGuardedCall(op(index)),
		births: (index) =>
			[Op.Captures, Op.Closure, Op.Rest, Op.Array, Op.Object, Op.TypeOf].some(
				(birth) => birth === op(index),
			) ||
			(op(index) === Op.Runtime && RUNTIME[ir.a[index]!]!.name === "newContext"),
	});
}

type Case = readonly [name: string, source: string];

describe("a way through a function that calls nothing makes nothing", () => {
	test.each<Case>([
		[
			"past a closure that one arm uses",
			"export function use(a, flag, observe) { const f = () => a; if (flag) observe(f); return a }",
		],
		[
			"past functions that are declared after an early return",
			"export function use(a, flag, observe) { if (!flag) return a; let n = 0; observe(next); function next() { return n++ < a ? again() : n } function again() { return next() } }",
		],
		[
			"past variables that a later closure writes to",
			"export function use(a, flag, observe) { let n = a, m; if (!flag) return a; observe(() => [n++, m = n]); return n }",
		],
		[
			"past a rest array",
			"export function use(flag, observe, ...rest) { if (!flag) return 0; observe(rest); return rest.length }",
		],
		[
			"past a literal with a method over what is private",
			"export function use(a, flag, observe) { let n = 0; const p = { next() { return n += a } }; if (flag) observe(p); return a }",
		],
		[
			"past the text of a typeof that only a message in the last branch uses",
			"export function use(a, flag, observe) { const type = typeof a; if (type === 'string') return 1; if (type === 'number') return 2; observe('no ' + type) }",
		],
		[
			"in a round of a loop that has no use for its closure",
			"export function use(list, observe) { for (let i = 0; i < 9; i++) { const f = () => i; if (list[i]) observe(f) } return list }",
		],
	])("%s", (_name, source) => {
		const paths = pathsOf(source);
		const quiet = paths.filter(({ calls }) => calls === 0);
		expect(quiet.length).toBeGreaterThan(0);
		expect(Math.max(...quiet.map(({ births }) => births))).toBe(0);
		const calling = paths.filter(({ calls }) => calls > 0);
		expect(calling.length).toBeGreaterThan(0);
		for (const { births } of calling) expect(births).toBeGreaterThan(0);
	});

	test("where nothing uses closures but each other", () => {
		const paths = pathsOf(
			"export function use(a, flag, observe) { const f = () => g(), g = () => (a ? f() : g()); if (flag) observe(a); return a }",
		);
		expect(paths.length).toBeGreaterThan(1);
		for (const { births } of paths) expect(births).toBe(0);
	});
});

describe("a closure stays where it is made", () => {
	test("ahead of a loop, of which each round uses the same one", () => {
		const { ir } = planUse({
			"main.js":
				"export function use(a, n, observe) { const f = () => a; for (let i = 0; i < n; i++) observe(f); return a }",
		});
		const closures = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Closure);
		expect(closures).toHaveLength(1);
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		try {
			const observer = ir.op.indexOf(Op.CallValue);
			expect(observer).toBeGreaterThanOrEqual(0);
			const loops = findLoops(analysis)!;
			const header = loops.innermost[analysis.blockOf[observer]!]! - 1;
			const birth = analysis.blockOf[closures[0]!]!;
			expect(header).toBeGreaterThanOrEqual(0);
			expect(loops.innermost[birth]).toBe(0);
			expect(dominates(analysis.dominators, birth, header)).toBe(true);
		} finally {
			analysis.finish();
		}
	});

	test("outside protected code, whose handler doesn't expect it to fail", () => {
		const paths = pathsOf(
			"export function use(a, flag, observe) { const f = () => a; try { if (flag) observe(f) } catch { return 0 } return a }",
		);
		expect(paths.length).toBeGreaterThan(1);
		for (const { births } of paths) expect(births).toBe(2);
	});

	test("ahead of a suspension, which the vector that it shares does not survive", () => {
		const paths = pathsOf(
			"export async function use(a, observe) { const f = () => a, g = () => [a]; observe(f); await a; return g }",
		);
		const resumed = paths.filter(({ calls }) => calls === 0);
		expect(resumed.length).toBeGreaterThan(0);
		for (const { births } of resumed) expect(births).toBe(0);
	});
});
