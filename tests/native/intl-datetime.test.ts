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

const fixture = "tests/local/intl-datetime.js";
const referenceOutput = cacheNodeReference((scenario: string) =>
	nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, DATETIME_SCENARIO: scenario, TZ: "UTC", MAL_HOST_GC: "1" },
		maxBuffer: 8 * 1024 * 1024,
	}),
);

const outDir = mkdtempSync(join(tmpdir(), "mal-intl-datetime-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const environments = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
	(key) => process.env[key] === "1",
)
	? [{}]
	: [{}, STRESS_ENV];
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "intl-datetime",
		mainFile: HOST_MAIN,
		outDir,
	});
});
describe.each(["compiled", "interpreted"] as const)("%s DateTimeFormat", (backend) => {
	it("canonicalizes explicit Unicode option values", () => {
		for (const stress of environments)
			expect(
				runToStdout(pair[backend], {
					env: { TZ: "UTC", DATETIME_SCENARIO: "canonical_options", ...stress },
				}).trim(),
			).toBe('["ok"]');
	});
	it("requires an ASCII sign for time zone offsets", () => {
		expect(
			runToStdout(pair[backend], {
				env: { DATETIME_SCENARIO: "time_zone_ascii_offset" },
			}).trim(),
		).toBe('["RangeError"]');
	});
	it("labels distinct flexible day periods and shares equal ones in a range", () => {
		for (const stress of environments)
			expect(
				runToStdout(pair[backend], {
					env: { DATETIME_SCENARIO: "day_period_range", ...stress },
				}).trim(),
			).toBe('["ok"]');
	});
	// V8 keeps the extension key, and leaves these options out of a Temporal value's defaults.
	it("lets hour12 replace a locale's hour cycle, also for a Temporal value's default fields", () => {
		expect(
			runToStdout(pair[backend], { env: { DATETIME_SCENARIO: "hour12_alone" } }).trim(),
		).toBe('["ja","午後1:45:06","1:45:06 pm","13:45:06"]');
	});
	it("formats the whole range of Temporal, which is wider than that of Date", () => {
		expect(
			runToStdout(pair[backend], { env: { DATETIME_SCENARIO: "own_limits" } }).trim(),
		).toBe('["4/19/271822","9/13/275760, 11:59:00 PM"]');
	});
	// Node.js reports the zone that a link leads to.
	it("reports a time zone by the name that was asked for", () => {
		expect(
			runToStdout(pair[backend], { env: { DATETIME_SCENARIO: "zone_links" } }).trim(),
		).toBe('["GMT","Etc/UTC","Asia/Calcutta","US/Eastern"]');
	});
	it.each([
		{
			scenario: "styles",
			behavior: "partitions styled dates and times into locale fields",
		},
		{
			scenario: "calendars",
			behavior: "preserves calendar fields and supplementary digits",
		},
		{
			scenario: "locale_methods",
			behavior: "keeps Date locale methods consistent with formatter preferences",
		},
		{
			scenario: "time_zones",
			behavior: "uses named and fixed-offset zones for formatting",
		},
		{
			scenario: "locale_protocol",
			behavior: "collects Date locale preferences once through getters",
		},
		{
			scenario: "locale_invalid",
			behavior: "validates styles after handling invalid Date values",
		},
		{
			scenario: "options",
			behavior: "applies supported options before locale extension preferences",
		},
		{
			scenario: "option_coercion",
			behavior: "collects calendar and digit options before styles",
		},
		{
			scenario: "invalid_options",
			behavior: "rejects malformed calendar and numbering options",
		},
		{
			scenario: "resolved",
			behavior: "reports the selected calendar and numbering system",
		},
		{
			scenario: "clipping",
			behavior: "clips timestamps before converting to civil fields",
		},
		{
			scenario: "invalid",
			behavior: "rejects timestamps outside the numeric date domain",
		},
		{ scenario: "brand", behavior: "checks the receiver before coercing the timestamp" },
		{
			scenario: "coercion",
			behavior: "retains formatter plans across collecting coercions",
		},
		{
			scenario: "range_coercion",
			behavior: "coerces both range endpoints before validating time",
		},
		{
			scenario: "read_order",
			behavior: "reads each option once and in order",
		},
		{
			scenario: "option_errors",
			behavior: "rejects unknown values and styles next to components",
		},
		{
			scenario: "date_methods",
			behavior: "gives each Date locale method its own default fields",
		},
		{
			scenario: "locale_keys",
			behavior: "applies and reports the Unicode extension keys of a locale",
		},
		{
			scenario: "temporal",
			behavior: "formats the fields that a Temporal object has",
		},
		{
			scenario: "temporal_hour_width",
			behavior: "gives a Temporal value's hour the width of the locale beside a zone too",
		},
		{
			scenario: "temporal_range",
			behavior: "formats ranges of two values of the same type",
		},
		{
			scenario: "temporal_duration",
			behavior: "formats a Temporal.Duration as DurationFormat does",
		},
	])("$behavior", ({ scenario }) => {
		const env = { DATETIME_SCENARIO: scenario, TZ: "UTC", MAL_HOST_GC: "1" };
		const expected = referenceOutput(scenario);
		for (const stress of environments)
			expect(runToStdout(pair[backend], { env: { ...env, ...stress } })).toBe(expected);
	});
});
