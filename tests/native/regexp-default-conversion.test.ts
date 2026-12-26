import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/regexp-default-conversion.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-default-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["sloppy", false],
	["strict", true],
] as const)("a RegExp literal in a destructuring default of a %s Script", (_, strict) => {
	let products: Record<"native" | "portable", string>;

	beforeAll(() => {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: `regexp-default-${strict ? "strict" : "sloppy"}`,
			entryGoal: "script",
			entryStrict: strict,
			outDir,
		});
		products = { native: compiled, portable: interpreted };
	});

	it.each([
		["native", {}],
		["native", STRESS_ENV],
		["portable", {}],
		["portable", STRESS_ENV],
	] as const)(
		"converts between generator steps and closes once in the %s product with %o",
		(product, env) => {
			expect(JSON.parse(runToStdout(products[product], { env }))).toEqual({
				strict,
				converted: { log: ["first", "number", "second", "finally"], outcome: [7, 2] },
				thrown: { log: ["first", "number", "finally"], outcome: "RangeError: convert" },
			});
		},
	);
});
