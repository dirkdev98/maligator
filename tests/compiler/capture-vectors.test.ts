import { describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { Op } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse, sha256 } from "./program.ts";

/**
 * Closures that find the same values in their names share the vector that holds them, also
 * when one of them uses more names than the other.
 */

/** The names in each vector that `make` allocates. */
function vectorsOf(source: string): Array<ReadonlyArray<string>> {
	const ir = analyzeModule("main.js", "entry", source, { digest: sha256 }).family("make");
	verifySsa(ir);
	return [...ir.op.keys()]
		.filter((index) => ir.op[index] === Op.Captures)
		.map((index) => ir.vectors[ir.a[index]!]!.map((name) => name.split(":").at(-1)!));
}

type Case = readonly [name: string, body: string];

describe("closures of a scope share one vector", () => {
	test.each<Case>([
		["over the same names", "return [() => a + b, () => b - a]"],
		["over some of the same names", "return [() => a, () => b, () => a + b]"],
		["that call each other", "const f = () => g(a), g = () => f(b); return f"],
		["on a path that the first one is on", "const f = () => a; return b ? () => a : f"],
		["in one round of a loop", "for (const c of a) b(() => c, () => [c, b])"],
		["after protected code", "const f = () => a; try { b(f) } catch { return () => a }"],
	])("%s", (_name, body) => {
		expect(vectorsOf(`export function make(a, b) { ${body} }`)).toHaveLength(1);
	});

	test("in a coroutine that doesn't wait between them", () => {
		const body = "await b; a(() => b); if (b) a(() => [a, b]); await a";
		expect(vectorsOf(`export async function make(a, b) { ${body} }`)).toHaveLength(1);
	});
});

describe("a closure gets a vector of its own", () => {
	test.each<Case>([
		["on another path", "return b ? () => a : () => [a, b]"],
		[
			"in the handler of what made the first",
			"try { b(() => a) } catch { return () => a }",
		],
		[
			"for a value that each round of a loop has",
			"b(() => a); for (const c of a) b(() => c)",
		],
	])("%s", (_name, body) => {
		const source = `export function make(a, b) { ${body} }`;
		expect(vectorsOf(source).length).toBeGreaterThan(1);
	});

	test.each<Case>([
		["when a coroutine waits before it", "a(() => b); await b; a(() => b)"],
		["when a coroutine may wait before it", "a(() => b); if (b) await b; a(() => b)"],
	])("%s", (_name, body) => {
		const source = `export async function make(a, b) { ${body} }`;
		expect(vectorsOf(source)).toHaveLength(2);
	});
});

test.each(["16 * 1024", "-1", "1 << 4 | ~2"])(
	"a closure repeats a number that is written as %s",
	(number) => {
		const body = `const size = ${number}; return () => size`;
		expect(vectorsOf(`export function make() { ${body} }`).flat()).toEqual([]);
	},
);

test("a copied call uses its captured record without making either object", () => {
	const { ir } = planUse({
		"main.js": `export function use(value) {
			const record = { x: value };
			const read = () => record.x;
			function invoke(f) { return f(); }
			return invoke(read);
		}`,
	});
	verifySsa(ir);
	expect(
		[...ir.op].filter(
			(op) => op === Op.Object || op === Op.Closure || op === Op.Captures,
		),
	).toEqual([]);
});

test("a callback passed to a wrapper only makes a function on the publication path", () => {
	const callSequence = Array.from(
		{ length: 30 },
		(_, index) => `total += read(next, ${index});`,
	).join("\n");
	const { ir } = planUse({
		"main.js": `export function use(next, read, publish, escapes) {
			const callback = () => {
				let total = 0;
				${callSequence}
				return total;
			};
			function invoke(f) { return f(); }
			if (escapes) publish(callback);
			return invoke(callback);
		}`,
	});
	verifySsa(ir);
	expect(ir.op.subarray(0, ir.blockStart[1]).includes(Op.Closure)).toBe(false);
	expect(ir.op.includes(Op.Closure)).toBe(true);
});
