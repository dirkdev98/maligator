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

const fixture = "tests/local/record-sort-callback.mjs";
const expectedOutput = (scenario: string) =>
	nodeReference(scenario, () =>
		nodeReferenceOutput([fixture], {
			env: { ...process.env, RECORD_SORT_CASE: scenario },
		}),
	);
const outDir = mkdtempSync(join(tmpdir(), "mal-record-sort-callback-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("record sort callbacks", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "record-sort-callback",
			outDir,
			config: resolveBuildConfig({
				engine: { eval: false, realms: false },
			}),
		});
	});

	it.each([
		{
			scenario: "numericOrders",
			behavior:
				"preserves mixed-direction numeric priorities, ties and the copy boundary",
		},
		{
			scenario: "radixSpecialNumbers",
			behavior: "resumes the generic order after a NaN in a higher-priority field",
		},
		{ scenario: "stable", behavior: "preserves ties and the copy boundary" },
		{ scenario: "large", behavior: "sorts large numeric and String records" },
		{
			scenario: "monotonicRuns",
			behavior: "orders complete and partial monotonic runs",
		},
		{
			scenario: "mixedShapes",
			behavior: "sorts numeric fields from different own layouts",
		},
		{ scenario: "frozen", behavior: "reads frozen numeric records" },
		{ scenario: "identities", behavior: "preserves repeated record identities" },
		{
			scenario: "specialNumbers",
			behavior: "matches generic comparisons for NaN, infinities and signed zero",
		},
		{ scenario: "getters", behavior: "falls back without speculative getter calls" },
		{ scenario: "proxies", behavior: "preserves proxy property access" },
		{ scenario: "inherited", behavior: "falls back for inherited fields" },
		{ scenario: "coercion", behavior: "preserves comparator coercion" },
		{
			scenario: "collection",
			behavior: "observes collection getters before capturing numeric fields",
		},
		{ scenario: "mutation", behavior: "retains comparator mutations" },
		{
			scenario: "exception",
			behavior: "propagates comparison exceptions before writeback",
		},
		{
			scenario: "lateException",
			behavior: "stops comparisons after a later exception without writeback",
		},
		{ scenario: "detached", behavior: "supports detached sort and toSorted calls" },
		{ scenario: "override", behavior: "honors replaced sort methods" },
		{ scenario: "sparse", behavior: "preserves undefined elements and holes" },
		{ scenario: "strings", behavior: "orders String fields by code units" },
		{ scenario: "stringKernel", behavior: "sorts String and numeric fields together" },
		{ scenario: "stringRopes", behavior: "sorts rope String fields" },
		{ scenario: "stringCodeUnits", behavior: "orders astral and unpaired UTF-16 units" },
		{ scenario: "stringStable", behavior: "preserves the order of equal String keys" },
		{ scenario: "stringEquality", behavior: "compares String fields by strict equality" },
		{ scenario: "stringKinds00", behavior: "sorts two Number order-only fields" },
		{ scenario: "stringKinds01", behavior: "sorts String then Number order-only fields" },
		{ scenario: "stringKinds10", behavior: "sorts Number then String order-only fields" },
		{ scenario: "stringKinds11", behavior: "sorts two String order-only fields" },
		{ scenario: "stringMixed", behavior: "falls back for mixed field kinds" },
		{
			scenario: "stringUncertified",
			behavior: "retains arithmetic uses of String fields",
		},
		{ scenario: "stringGetters", behavior: "retains String getter access" },
		{ scenario: "stringProxies", behavior: "retains String proxy access" },
	])("$behavior", ({ scenario }) => {
		const env = { RECORD_SORT_CASE: scenario };
		const expected = expectedOutput(scenario);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env })).toBe(expected);
	});

	it.each([
		"numericOrders",
		"radixSpecialNumbers",
		"stable",
		"large",
		"monotonicRuns",
		"getters",
		"collection",
		"lateException",
		"stringRopes",
		"stringStable",
		"stringGetters",
	])("keeps records rooted through %s collection and sorting", (scenario) => {
		const env = { ...STRESS_ENV, RECORD_SORT_CASE: scenario };
		const expected = expectedOutput(scenario);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env })).toBe(expected);
	});
});
