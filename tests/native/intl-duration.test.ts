import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/intl-duration.js";
const referenceOutput = cacheNodeReference((scenario: string) =>
	nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, DURATION_SCENARIO: scenario, MAL_HOST_GC: "1" },
		maxBuffer: 8 * 1024 * 1024,
	}),
);

const outDir = mkdtempSync(join(tmpdir(), "mal-intl-duration-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const gcEnvironments = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
	(key) => process.env[key] === "1",
)
	? [{}]
	: [{}, STRESS_ENV];
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "intl-duration",
		mainFile: HOST_MAIN,
		outDir,
	});
});
describe.each(["compiled", "interpreted"] as const)("%s DurationFormat", (backend) => {
	it("validates exact aggregate bounds and preserves valid wide subsecond fields", () => {
		for (const gcEnv of gcEnvironments)
			expect(
				runToStdout(pair[backend], {
					env: { DURATION_SCENARIO: "bounds", ...gcEnv },
				}).trim(),
			).toBe("ok");
	});
	it("preserves pinned unit-list separators and field attribution", () => {
		for (const gcEnv of gcEnvironments)
			expect(
				runToStdout(pair[backend], {
					env: { DURATION_SCENARIO: "pinned_parts", ...gcEnv },
				}).trim(),
			).toBe("ok");
	});
	it.each(["protocol", "parts"])(
		"observes %s through the public formatter",
		(scenario) => {
			const env = { DURATION_SCENARIO: scenario, MAL_HOST_GC: "1" };
			const expected = referenceOutput(scenario);
			for (const gcEnv of gcEnvironments)
				expect(runToStdout(pair[backend], { env: { ...env, ...gcEnv } })).toBe(expected);
		},
	);
});
