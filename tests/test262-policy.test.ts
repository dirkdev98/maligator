import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	parseTest262Policy,
	test262FoldedRegressions,
	test262RunsInVariant,
} from "../src/test262/policy.ts";
import type { Test262File } from "../src/test262/types.ts";

function file(path: string, flags: Array<string> = []): Test262File {
	return {
		path,
		frontmatter: { flags },
		content: "",
		result: "UNKNOWN",
	};
}

describe("Test262 runner policy", () => {
	it("rejects a malformed explicit baseline before compiling or executing tests", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-test262-baseline-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const baseline = path.join(directory, "baseline.json");
		writeFileSync(baseline, "{}");
		const run = spawnSync(
			process.execPath,
			["scripts/test262.ts", "--baseline", baseline, "--filter", "unused"],
			{ encoding: "utf8" },
		);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain("invalid Test262 baseline");
		expect(run.stdout).not.toContain("Revision:");
	});
	it.each([
		["--check", "--update-baseline"],
		["--from-report", "missing.json"],
		["--canonical", "--update-baseline", "--variant", "strict"],
		["--canonical", "--update-baseline", "--manifest", "missing.txt"],
		["--canonical", "--update-baseline", "--backend", "native"],
		["--canonical", "--update-baseline", "--corpus", "a".repeat(40)],
	])(
		"rejects ambiguous or partial baseline updates %j before running tests",
		(...args) => {
			const run = spawnSync(process.execPath, ["scripts/test262.ts", ...args], {
				encoding: "utf8",
			});
			expect(run.status).not.toBe(0);
			expect(run.stderr).toContain("--update-baseline");
			expect(run.stdout).not.toContain("[test262]");
		},
	);
	it("defaults to complete and validates explicit policies", () => {
		expect(parseTest262Policy(undefined)).toBe("complete");
		expect(parseTest262Policy("complete")).toBe("complete");
		expect(parseTest262Policy("bail")).toBe("bail");
		expect(() => parseTest262Policy("fast")).toThrow(/only supports/);
	});

	it("models strict and sloppy Test262 flag eligibility", () => {
		expect(test262RunsInVariant(file("default"), "strict")).toBe(true);
		expect(test262RunsInVariant(file("default"), "sloppy")).toBe(true);
		expect(test262RunsInVariant(file("no-strict", ["noStrict"]), "strict")).toBe(false);
		expect(test262RunsInVariant(file("only-strict", ["onlyStrict"]), "sloppy")).toBe(
			false,
		);
		expect(test262RunsInVariant(file("module", ["module"]), "sloppy")).toBe(false);
		expect(test262RunsInVariant(file("raw", ["raw"]), "sloppy")).toBe(true);
		expect(test262RunsInVariant(file("raw", ["raw"]), "strict")).toBe(false);
		expect(test262RunsInVariant(file("raw-module", ["raw", "module"]), "strict")).toBe(
			true,
		);
		expect(test262RunsInVariant(file("raw-module", ["raw", "module"]), "sloppy")).toBe(
			false,
		);
	});

	it("detects folded regressions after strict and sloppy passes", () => {
		expect(
			test262FoldedRegressions(
				new Map([
					["passed", "PASSED"],
					["failed", "FAILED"],
					["skipped", "SKIPPED"],
				]),
				{ passed: "PASSED", failed: "PASSED", skipped: "PASSED" },
			),
		).toEqual(["failed", "skipped"]);
	});
});
