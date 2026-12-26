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

const fixture = "tests/local/intl-unit.js";
const referenceOutput = cacheNodeReference((scenario: string) =>
	parseRows(
		nodeReferenceOutput(["--expose-gc", fixture], {
			env: { ...process.env, UNIT_SCENARIO: scenario, MAL_HOST_GC: "1" },
			maxBuffer: 8 * 1024 * 1024,
		}),
	),
);

function parseRows(output: string): Array<unknown> {
	const parsed: unknown = JSON.parse(output);
	if (!Array.isArray(parsed)) throw new Error("Unit fixture output must be an array");
	return parsed;
}
const outDir = mkdtempSync(join(tmpdir(), "mal-intl-unit-"));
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
		name: "intl-unit",
		mainFile: HOST_MAIN,
		outDir,
	});
});
describe.each(["compiled", "interpreted"] as const)("%s unit formatting", (backend) => {
	it("preserves the percent denominator from pinned CLDR patterns", () => {
		for (const gcEnv of gcEnvironments)
			expect(
				parseRows(
					runToStdout(pair[backend], { env: { UNIT_SCENARIO: "pinned", ...gcEnv } }),
				),
			).toEqual(["ok"]);
	});
	it.each([
		{
			scenario: "matrix",
			behavior: "formats the advertised unit set and compound labels",
		},
		{ scenario: "options", behavior: "coerces unit options in order during collection" },
		{
			scenario: "coercion",
			behavior: "coerces input once when numeric output buffers grow",
		},
		{ scenario: "resolved", behavior: "returns fresh resolved unit options" },
		{ scenario: "invalid", behavior: "rejects malformed unit options" },
	])("$behavior", ({ scenario }) => {
		const env = { UNIT_SCENARIO: scenario, MAL_HOST_GC: "1" };
		const expected = referenceOutput(scenario);
		for (const gcEnv of gcEnvironments) {
			const actual = parseRows(runToStdout(pair[backend], { env: { ...env, ...gcEnv } }));
			expect(actual).toHaveLength(expected.length);
			const differences = actual.flatMap((row: unknown, index: number) =>
				JSON.stringify(row) === JSON.stringify(expected[index])
					? []
					: [{ expected: expected[index], actual: row }],
			);
			expect(
				differences.slice(0, 20),
				`${differences.length} unit-output differences`,
			).toEqual([]);
		}
	});
});
