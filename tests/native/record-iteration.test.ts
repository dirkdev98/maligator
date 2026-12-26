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
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

const fixture = "tests/local/record-iteration.mjs";
const expectedOutput = (scenario: string) =>
	nodeReference(scenario, () =>
		nodeReferenceOutput([fixture], {
			env: { ...process.env, RECORD_ITERATION_CASE: scenario },
		}),
	);
const outDir = mkdtempSync(join(tmpdir(), "mal-record-iteration-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("nested record iteration", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "record-iteration",
			outDir,
			config: resolveBuildConfig({
				engine: { eval: false, realms: false },
			}),
		});
	});
	it.each([
		["ordinary", "updates nested fields and reduces active records"],
		["aliases", "observes earlier writes through nested aliases"],
		["cycles", "preserves cycles in the record graph"],
		["nullish", "uses defaults for null and undefined profiles"],
		["getters", "runs late getters after each update exactly once"],
		["coercion", "coerces late values after each update exactly once"],
		["proxy", "preserves proxy access order"],
		["inherited", "preserves inherited reads and fresh own writes"],
		["frozen", "throws at the original nonwritable store"],
		["specialNumbers", "preserves NaN, infinities and signed zero"],
		["changedKinds", "allows a carried value to change kind between iterations"],
		["sparse", "throws on the original missing element"],
	])("%s: %s", (scenario) => {
		const env = { RECORD_ITERATION_CASE: scenario };
		const expected = expectedOutput(scenario);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env })).toBe(expected);
	});
	it.each(["ordinary", "aliases", "getters"])(
		"keeps %s records rooted at iteration boundaries",
		(scenario) => {
			const env = { ...STRESS_ENV, RECORD_ITERATION_CASE: scenario };
			const expected = expectedOutput(scenario);
			for (const binary of [pair.compiled, pair.interpreted])
				expect(runToStdout(binary, { env })).toBe(expected);
		},
	);
});
