import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/pack-call-compare.cjs";

describe("pack calls and comparisons", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-pack-call-compare-"));
	let expected: Record<string, unknown>;
	let outputs: Array<Record<string, unknown>>;

	beforeAll(() => {
		expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "pack-call-compare",
			outDir,
			nativeStackRoots: "precise",
			config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
		});
		outputs = [compiled, interpreted].flatMap((binary) =>
			[{}, STRESS_ENV].map(
				(env) => JSON.parse(runToStdout(binary, { env })) as Record<string, unknown>,
			),
		);
	});

	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each([
		["arguments", "passes omitted, extra and forwarded arguments"],
		["replacement", "uses the current callee after replacing a warmed prototype method"],
		["receiver", "passes the receiver to builtin type checks and coercions"],
		["throwing", "propagates a builtin throw and resumes after the catch"],
		["strings", "compares flat, sliced and concatenated strings by content"],
		["nullish", "skips coercion around null and undefined"],
		["addition", "concatenates strings and handles mixed and numeric addition"],
		[
			"numbersAndBigInts",
			"compares NaN, signed zeros and BigInts by their language rules",
		],
	])("%s %s", (key) => {
		for (const output of outputs) expect(output).toHaveProperty(key, expected[key]);
	});
});
