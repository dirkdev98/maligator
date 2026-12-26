import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/finite-numeric-sort.mjs";
const referenceOutput = cacheNodeReference(
	(scenario: "default" | "default-window" | "fallback") =>
		nodeReferenceOutput([fixture], {
			env: {
				...process.env,
				...(scenario === "fallback" ? STRESS_ENV : {}),
				...(scenario === "default" ? {} : { FINITE_SORT_CASE: scenario }),
			},
		}),
);

describe.each([false, true])("finite numeric sorts (realms=%s)", (realms) => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	const outDir = mkdtempSync(join(tmpdir(), "mal-finite-numeric-sort-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: `finite-numeric-sort-${realms}`,
			outDir,
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({
				engine: { eval: false, realms, primordials: "mutable" },
			}),
		});
	});

	it("sorts typed arrays like Node and copies only from toSorted", () => {
		const expected = referenceOutput("default").trim();
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary).trim()).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV }).trim()).toBe(expected);
		}
	});

	it("sorts BigInt subarrays without touching the elements around them", () => {
		const env = { ...process.env, FINITE_SORT_CASE: "default-window" };
		const expected = referenceOutput("default-window");
		expect(runToStdout(pair.compiled, { env })).toBe(expected);
	});

	it("retains NaN, BigInt, replacement and throwing comparator behavior", () => {
		const env = { ...STRESS_ENV, FINITE_SORT_CASE: "fallback" };
		const expected = referenceOutput("fallback").trim();
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env }).trim()).toBe(expected);
	});
});
