import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CompileError } from "../src/compiler/diagnostics.ts";
import { analyzeModule } from "../src/compiler/source.ts";
import { sha256 } from "../src/store/store.ts";
import {
	parseTest262Policy,
	test262BatchRegressions,
	test262CompileNegativeVerdict,
	test262FoldedRegressions,
	test262RuntimeVerdict,
	test262RunsInVariant,
} from "../src/test262/policy.ts";
import type { Test262File, Test262Result } from "../src/test262/types.ts";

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

	it("credits a negative compile test only with the expected early error", () => {
		const negative = file("parse-negative");
		negative.frontmatter.negative = { phase: "parse", type: "SyntaxError" };

		expect(
			test262CompileNegativeVerdict(negative, { phase: "parse", name: "SyntaxError" }),
		).toEqual({ passed: true, reason: "" });
		expect(
			test262CompileNegativeVerdict(negative, { phase: "parse", name: "TypeError" })
				?.passed,
		).toBe(false);
		expect(
			test262CompileNegativeVerdict(negative, {
				phase: "resolution",
				name: "SyntaxError",
			})?.passed,
		).toBe(false);
		expect(test262CompileNegativeVerdict(negative, undefined)?.passed).toBe(false);
	});

	it("classifies a strict Script parse rejection as a SyntaxError", () => {
		const compile = () =>
			analyzeModule("strict.js", "entry", "var static = 1;", {
				digest: sha256,
				script: "strict",
			});
		expect(compile).toThrow(CompileError);
		expect(compile).toThrow(
			expect.objectContaining({
				diagnostics: [
					expect.objectContaining({
						earlyError: { phase: "parse", name: "SyntaxError" },
					}),
				],
			}),
		);
	});

	it("uses native constructor evidence for runtime-negative tests", () => {
		const negative = file("runtime-negative");
		negative.frontmatter.negative = { phase: "runtime", type: "TypeError" };

		expect(
			test262RuntimeVerdict(
				negative,
				[
					"Uncaught RangeError: misleading text",
					"##COMPLETION runtime THROW 547970654572726f72",
				],
				1,
			),
		).toEqual({ passed: true, reason: "" });
		expect(
			test262RuntimeVerdict(
				negative,
				["Uncaught TypeError: spoofed string", "##COMPLETION runtime THROW -"],
				1,
			).passed,
		).toBe(false);
		expect(
			test262RuntimeVerdict(negative, ["##COMPLETION runtime NORMAL"], 0).passed,
		).toBe(false);
		expect(
			test262RuntimeVerdict(
				negative,
				["##COMPLETION harness THROW 547970654572726f72"],
				1,
			).passed,
		).toBe(false);
		expect(
			test262RuntimeVerdict(negative, ["Uncaught TypeError: no evidence"], 1).passed,
		).toBe(false);
	});

	it("requires normal completion as well as async success", () => {
		const asyncFile = file("async", ["async"]);
		expect(
			test262RuntimeVerdict(
				asyncFile,
				["Test262:AsyncTestComplete", "##COMPLETION runtime NORMAL"],
				0,
			).passed,
		).toBe(true);
		expect(
			test262RuntimeVerdict(
				asyncFile,
				["Test262:AsyncTestComplete", "##COMPLETION runtime THROW 4572726f72"],
				1,
			).passed,
		).toBe(false);
		expect(
			test262RuntimeVerdict(
				asyncFile,
				["Test262:AsyncTestComplete", "##COMPLETION runtime NORMAL"],
				1,
			).passed,
		).toBe(false);
		expect(
			test262RuntimeVerdict(
				asyncFile,
				[
					"Test262:AsyncTestFailure:Test262Error: failed",
					"Test262:AsyncTestComplete",
					"##COMPLETION runtime NORMAL",
				],
				0,
			).passed,
		).toBe(false);
		expect(
			test262RuntimeVerdict(asyncFile, ["##COMPLETION runtime NORMAL"], 0).passed,
		).toBe(false);
	});

	it("treats every non-pass result for a previous pass as a regression", () => {
		const results: Array<{ path: string; result: Test262Result }> = [
			{ path: "failed", result: "FAILED" },
			{ path: "skipped", result: "SKIPPED" },
			{ path: "crashed", result: "CRASHED" },
			{ path: "timeout", result: "TIMEOUT" },
			{ path: "compile", result: "COMPILE_FAILED" },
			{ path: "passed", result: "PASSED" },
		];
		const files = new Map(results.map(({ path }) => [path, file(path)]));
		const previous = Object.fromEntries(
			results.map(({ path }) => [path, "PASSED"] as const),
		);

		expect(test262BatchRegressions(results, files, previous, "strict")).toEqual([
			"failed",
			"skipped",
			"crashed",
			"timeout",
			"compile",
		]);
	});

	it("ignores intentional variant skips and tests without a passing baseline", () => {
		const noStrict = file("no-strict", ["noStrict"]);
		const newFailure = file("new-failure");
		const files = new Map([
			[noStrict.path, noStrict],
			[newFailure.path, newFailure],
		]);

		expect(
			test262BatchRegressions(
				[
					{ path: noStrict.path, result: "SKIPPED" },
					{ path: newFailure.path, result: "FAILED" },
				],
				files,
				{ "no-strict": "PASSED", "new-failure": "FAILED" },
				"strict",
			),
		).toEqual([]);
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
