import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/rest-iteration.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-rest-iteration-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
function expected(scenario: string) {
	return nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, REST_ITERATION_CASE: scenario },
	});
}

describe("private rest iteration", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let precise: string;
	let mutable: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		const shared = { fixture, outDir };
		const config = resolveBuildConfig({
			engine: { eval: false, realms: false },
		});
		pair = buildBackendPairFromOneProgramImage({
			...shared,
			name: "rest-iteration",
			config,
		});
		precise = buildNativeBinary({
			...shared,
			name: "rest-iteration-precise",
			config,
			nativeStackRoots: "precise",
		});
		mutable = buildBackendPairFromOneProgramImage({
			...shared,
			name: "rest-iteration-mutable",
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: false, realms: true },
			}),
		});
	});
	it.each([
		["numbers", "preserves empty rest and IEEE Number arithmetic"],
		["arithmetic", "preserves subtraction and multiplication order and boundaries"],
		[
			"numeric operators",
			"preserves arithmetic and bitwise Number conversion boundaries",
		],
		["arithmetic coercion", "coerces subtraction and multiplication operands once"],
		["coercion", "coerces each value once in iteration order"],
		["throw", "propagates coercion and mixed BigInt exceptions"],
		["gc", "retains future rest objects through collection"],
		["exits", "releases argument roots on break and return"],
		["repeated", "restarts an inner rest iterator on each outer iteration"],
		["escape", "observes writes and escaped rest arrays"],
		["forward", "unlinks virtual and forwarded argument roots in reverse order"],
		["delayed", "retains rest values across fused numeric loop polls"],
		["joins", "preserves different values carried by branch and continue edges"],
		["catch", "reads the value from a catch and continues the loop"],
	])("%s: %s", (scenario) => {
		const oracle = expected(scenario);
		for (const binary of [
			pair.compiled,
			pair.interpreted,
			precise,
			mutable.compiled,
			mutable.interpreted,
		])
			expect(
				runToStdout(binary, {
					env: { ...STRESS_ENV, REST_ITERATION_CASE: scenario, MAL_HOST_GC: "1" },
				}),
			).toBe(oracle);
	});
	it("observes a mutable iterator and its return method", () => {
		const oracle = expected("mutable");
		for (const binary of [mutable.compiled, mutable.interpreted])
			expect(
				runToStdout(binary, {
					env: { ...STRESS_ENV, REST_ITERATION_CASE: "mutable", MAL_HOST_GC: "1" },
				}),
			).toBe(oracle);
	});
});
