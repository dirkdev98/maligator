import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-intl-feat-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Intl services linked by use", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture: "tests/local/intl_formatters.js",
			name: "intl-formatters",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("localizes with the services the program uses", () => {
		assertResultPass(runToStdout(binary));
	});

	it("localizes under GC stress", () => {
		assertResultPass(runToStdout(binary, { env: STRESS_ENV }));
	});

	it("segments words in a program using only Segmenter", () => {
		const segmenterBin = buildNativeBinary({
			fixture: "tests/local/intl_segmenter_only.js",
			name: "intl-segmenter-only",
			mainFile: HOST_MAIN,
			outDir,
		});
		assertResultPass(runToStdout(segmenterBin));
	});
});

it("splits text into segments and keeps the place of each iterator", () => {
	const fixture = "tests/local/intl-segments.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-segments",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(JSON.parse(runToStdout(binary, { env: STRESS_ENV }))).toEqual(
		JSON.parse(expected),
	);
});

it("resolves locale hour cycles", () => {
	const fixture = "tests/local/intl-hour-cycles.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-hour-cycles",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns primary time zones for the explicit region", () => {
	const fixture = "tests/local/intl-time-zones.mjs";
	const expected = nodeReferenceOutput([fixture, "--node-oracle"]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-time-zones",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("selects plural ranges from rounded endpoints", () => {
	const fixture = "tests/local/intl-plural-ranges.mjs";
	const expected = nodeReferenceOutput([fixture, "--node-oracle"]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-plural-ranges",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns the locale's preferred calendars", () => {
	const fixture = "tests/local/intl-calendars.mjs";
	const expected = nodeReferenceOutput([fixture, "--node-oracle"]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-calendars",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns the locale's first day and weekend", () => {
	const fixture = "tests/local/intl-week-info.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-week-info",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("returns the locale's preferred collations and numbering systems", () => {
	const fixture = "tests/local/intl-locale-preferences.mjs";
	const expected = nodeReferenceOutput([fixture, "--node-oracle"]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-locale-preferences",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it("preserves long language subtags and resolves text direction from the script", () => {
	const fixture = "tests/local/intl-text-direction.mjs";
	const expected = nodeReferenceOutput([fixture, "--node-oracle"]);
	const binary = buildNativeBinary({
		fixture,
		name: "intl-text-direction",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});
