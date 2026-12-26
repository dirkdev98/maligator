import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";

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
		expect(result.stderr).toMatch(/not a git repository/);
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
			writeFileSync(
				path.join(directory, "git"),
				`#!/bin/sh
case "$1:$2" in
	rev-parse:--show-toplevel) pwd ;;
	rev-parse:--verify) echo fictional-revision ;;
	ls-files:--cached|status:--porcelain=v1) ;;
	*) exit 2 ;;
esac
`,
				{ mode: 0o755 },
			);
			const cli = path.join(directory, "maligator");
			writeFileSync(
				cli,
				'#!/bin/sh\nif [ "$1" = "--version" ]; then echo fixture; exit 0; fi\necho "controlled build failure" >&2\nexit 9\n',
				{ mode: 0o755 },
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
