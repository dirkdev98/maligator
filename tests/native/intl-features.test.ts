import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MaligatorIntlFeature } from "../../src/public-api.d.ts";
import {
	assertResultPass,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-intl-feat-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const CORE = [
	"collator",
	"number-format",
	"date-time-format",
	"plural-rules",
	"list-format",
] satisfies Array<MaligatorIntlFeature>;

describe("engine.intl.features (service subset)", () => {
	let subsetBin: string;
	beforeAll(() => {
		subsetBin = buildNativeBinary({
			fixture: "tests/local/intl_features_subset.js",
			name: "intl-features-subset",
			mainFile: HOST_MAIN,
			outDir,
			intlFeatures: CORE,
		});
	});

	it("selected services localize; dropped services are absent", () => {
		assertResultPass(runToStdout(subsetBin));
	});

	it("holds under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertResultPass(runToStdout(subsetBin, { env: STRESS_ENV }));
	});

	it("dropping Segmenter + experimental trio is much smaller than full Intl", () => {
		const fullBin = buildNativeBinary({
			fixture: "tests/local/intl_features_subset.js",
			name: "intl-features-full",
			mainFile: HOST_MAIN,
			outDir,
		});
		const subsetSize = statSync(subsetBin).size;
		const fullSize = statSync(fullBin).size;
		// Segmenter's LSTM data alone is ~12 MB; allow generous slack.
		expect(fullSize - subsetSize).toBeGreaterThan(4_000_000);
	});

	it("builds Segmenter without unrelated Intl services", () => {
		const segmenterBin = buildNativeBinary({
			fixture: "tests/local/intl_segmenter_only.js",
			name: "intl-segmenter-only",
			mainFile: HOST_MAIN,
			outDir,
			intlFeatures: ["segmenter"],
		});
		assertResultPass(runToStdout(segmenterBin));
	});
	describe.each(["relative-time-format", "duration-format"] as const)(
		"only %s enabled",
		(feature) => {
			let binary: string;
			beforeAll(() => {
				binary = buildNativeBinary({
					fixture: "tests/local/intl_isolated_parts.mjs",
					name: `intl-isolated-${feature}`,
					mainFile: HOST_MAIN,
					outDir,
					intlFeatures: [feature],
				});
			}, 600_000);
			it("formats parts", () => {
				assertResultPass(runToStdout(binary));
			});
			it("formats parts under GC stress", () => {
				assertResultPass(runToStdout(binary, { env: STRESS_ENV }));
			});
		},
	);
});

it("resolves locale hour cycles without the DateTimeFormat service", () => {
	const fixture = "tests/local/intl-hour-cycles.mjs";
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	const binary = buildNativeBinary({
		fixture,
		name: "intl-hour-cycles",
		mainFile: HOST_MAIN,
		outDir,
		intlFeatures: ["list-format"],
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns primary time zones for the explicit region without DateTimeFormat", () => {
	const fixture = "tests/local/intl-time-zones.mjs";
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const binary = buildNativeBinary({
		fixture,
		name: "intl-time-zones",
		mainFile: HOST_MAIN,
		outDir,
		intlFeatures: ["list-format"],
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("selects plural ranges from rounded endpoints without NumberFormat", () => {
	const fixture = "tests/local/intl-plural-ranges.mjs";
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const binary = buildNativeBinary({
		fixture,
		name: "intl-plural-ranges",
		mainFile: HOST_MAIN,
		outDir,
		intlFeatures: ["plural-rules"],
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns the locale's preferred calendars with only ListFormat enabled", () => {
	const fixture = "tests/local/intl-calendars.mjs";
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const binary = buildNativeBinary({
		fixture,
		name: "intl-calendars",
		mainFile: HOST_MAIN,
		outDir,
		intlFeatures: ["list-format"],
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns the locale's first day and weekend with only ListFormat enabled", () => {
	const fixture = "tests/local/intl-week-info.mjs";
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	const binary = buildNativeBinary({
		fixture,
		name: "intl-week-info",
		mainFile: HOST_MAIN,
		outDir,
		intlFeatures: ["list-format"],
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns the locale's preferred collations and numbering systems with only ListFormat enabled", () => {
	const fixture = "tests/local/intl-locale-preferences.mjs";
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const binary = buildNativeBinary({
		fixture,
		name: "intl-locale-preferences",
		mainFile: HOST_MAIN,
		outDir,
		intlFeatures: ["list-format"],
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("preserves long language subtags and resolves text direction from the script", () => {
	const fixture = "tests/local/intl-text-direction.mjs";
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const binary = buildNativeBinary({
		fixture,
		name: "intl-text-direction",
		mainFile: HOST_MAIN,
		outDir,
		intlFeatures: ["list-format"],
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});
