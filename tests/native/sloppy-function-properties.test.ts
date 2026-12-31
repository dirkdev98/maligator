import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const LEGACY_PAIR = [null, null, ["arguments", "caller"]];
const INHERITED_THROWER = ["TypeError", "TypeError", []];

/**
 * What each function answers for `caller`, `arguments` and its own keys. Node answers
 * the reads alike from an accessor on `Function.prototype`, which the specification
 * defines as `%ThrowTypeError%`, so there the pair has to be the function's own.
 */
const FUNCTIONS: Readonly<Record<string, ReadonlyArray<unknown>>> = {
	"a declaration": LEGACY_PAIR,
	"an expression": LEGACY_PAIR,
	"Function()": LEGACY_PAIR,
	"new Function() in strict code": LEGACY_PAIR,
	"direct eval": LEGACY_PAIR,
	"indirect eval": LEGACY_PAIR,
	"a function with a directive": INHERITED_THROWER,
	"a function in strict code": INHERITED_THROWER,
	"direct eval in strict code": INHERITED_THROWER,
	"Function() with a directive": INHERITED_THROWER,
	"an arrow": INHERITED_THROWER,
	"a method": INHERITED_THROWER,
	"a generator": INHERITED_THROWER,
	"an async function": INHERITED_THROWER,
	"a class": INHERITED_THROWER,
	"a bound function": INHERITED_THROWER,
	"a native function": INHERITED_THROWER,
};

describe("properties of sloppy functions", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-sloppy-function-properties-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let results: Record<"native" | "portable", Record<string, Array<unknown>>>;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/sloppy-function-properties.cjs",
			name: "sloppy-function-properties",
			outDir,
			evalEnabled: true,
		});
		const observe = (binary: string) => {
			const byCase: Record<string, Array<unknown>> = {};
			for (const line of runToStdout(binary).trim().split("\n")) {
				const [name, result] = JSON.parse(line) as [string, unknown];
				(byCase[name] ??= []).push(result);
			}
			return byCase;
		};
		results = { native: observe(pair.compiled), portable: observe(pair.interpreted) };
	});

	describe.each(["native", "portable"] as const)("%s", (product) => {
		it.each(Object.entries(FUNCTIONS))("%s", (name, expected) => {
			expect(results[product][name]).toEqual(expected);
		});

		it.each([
			[
				"lists the pair before the prototype",
				"own keys",
				["length", "name", "arguments", "caller", "prototype"],
			],
			[
				"keeps the pair read-only and hidden",
				"descriptor",
				{ value: null, writable: false, enumerable: false, configurable: false },
			],
			["throws for a strict write", "strict write", "TypeError"],
			["ignores a sloppy write", "sloppy write", null],
			["leaves the pair out of for-in", "for-in", []],
			["gives instances neither property", "instance", []],
			["never names a caller", "read while the function runs", null],
			[
				"keeps a prototype that nothing read when it becomes read-only",
				"prototype made read-only",
				[true, true, false],
			],
		] as const)("%s", (_rule, name, expected) => {
			expect(results[product][name]).toEqual([expected]);
		});
	});
});
