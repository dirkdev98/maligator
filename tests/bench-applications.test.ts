import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import type * as BenchCompare from "../scripts/bench-compare.ts";
import type * as PerformanceProcess from "../scripts/performance-process.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

vi.mock("../scripts/bench-compare.ts", async (importOriginal) => {
	const comparison = await importOriginal<typeof BenchCompare>();
	return {
		...comparison,
		performanceSourceIdentity: () => ({
			commit: "fixture",
			digest: "fixture",
			dirty: false,
		}),
	};
});

vi.mock("../scripts/performance-process.ts", async (importOriginal) => {
	const bounded = await importOriginal<typeof PerformanceProcess>();
	return {
		...bounded,
		runBoundedProcess: (file: string, args: ReadonlyArray<string>) =>
			Promise.resolve({
				exitCode: 0,
				stdout: args[0] === "build" ? process.execPath : "fixture output\n",
				stderr:
					file === "/usr/bin/time"
						? "0.01 user 0.01 sys\n1024  maximum resident set size\nMaximum resident set size (kbytes): 1"
						: "[gc-stats] collections=1 total_ms=0.1 max_pause_ms=0.1\n",
			}),
	};
});

test("the applications benchmark can plan with a temporary directory and leaves it empty", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-applications-plan-"));
	try {
		const result = spawnSync(
			process.execPath,
			["scripts/bench-applications.ts", "--workload", "hello-startup", "--plan=json"],
			{ encoding: "utf8", timeout: 5_000, env: { ...process.env, TMPDIR: directory } },
		);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({
			workloads: ["hello-startup"],
			plan: true,
		});
		expect(readdirSync(directory)).toEqual([]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("the applications benchmark cleans scratch when setup cannot identify its source", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-applications-test-"));
	try {
		const result = spawnSync(
			process.execPath,
			["scripts/bench-applications.ts", "--workload", "hello-startup"],
			{
				encoding: "utf8",
				timeout: 5_000,
				env: {
					...process.env,
					GIT_DIR: path.join(directory, "missing-git"),
					TMPDIR: directory,
				},
			},
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(path.join(directory, "missing-git"));
		expect(readdirSync(directory)).toEqual([]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each([false, true])(
	"a failed application build cleans scratch when report writing also fails: %s",
	(unwritable) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-applications-failure-"));
		try {
			const scratch = path.join(directory, "tmp");
			mkdirSync(scratch);
			writeExecutableFixture(
				path.join(directory, "git"),
				`#!/bin/sh
case "$1:$2" in
	rev-parse:--show-toplevel) pwd ;;
	rev-parse:--verify) echo fictional-revision ;;
	ls-files:--cached|status:--porcelain=v1) ;;
	*) exit 2 ;;
esac
`,
			);
			const cli = path.join(directory, "maligator");
			writeExecutableFixture(
				cli,
				'#!/bin/sh\nif [ "$1" = "--version" ]; then echo fixture; exit 0; fi\necho "controlled build failure" >&2\nexit 9\n',
			);
			const report = path.join(directory, "report.json");
			if (unwritable) mkdirSync(report);
			const result = spawnSync(
				process.execPath,
				[
					"scripts/bench-applications.ts",
					"--workload",
					"hello-startup",
					"--cli",
					cli,
					"--output",
					report,
				],
				{
					encoding: "utf8",
					timeout: 5_000,
					env: {
						...process.env,
						PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
						TMPDIR: scratch,
					},
				},
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/controlled build failure/);
			if (unwritable) {
				expect(result.stderr).toMatch(/report could not be written/);
			} else {
				const saved = JSON.parse(readFileSync(report, "utf8")) as {
					complete: boolean;
					failure: string;
				};
				expect(saved.complete).toBe(false);
				expect(saved.failure).toContain("controlled build failure");
			}
			expect(readdirSync(scratch)).toEqual([]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("an unwritable checkpoint after a successful workload reports one publication error", async () => {
	vi.resetModules();
	const { runApplications } = await import("../scripts/bench-applications.ts");
	const directory = mkdtempSync(path.join(tmpdir(), "mal-applications-checkpoint-"));
	try {
		const report = path.join(directory, "report.json");
		mkdirSync(report);
		const failure: unknown = await runApplications([
			"--workload",
			"hello-startup",
			"--cli",
			process.execPath,
			"--samples",
			"1",
			"--output",
			report,
		]).catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "EISDIR", dest: report });
		expect(readdirSync(directory)).toEqual(["report.json"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
