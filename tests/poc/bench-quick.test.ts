import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import { buildsNative, removeProjects, scratchRoot } from "./support.ts";

afterAll(removeProjects);

test.runIf(buildsNative)(
	"the quick benchmark reports paired times of the checkout and its last commit",
	{ timeout: 20 * 60_000 },
	() => {
		const output = scratchRoot();
		execFileSync(process.execPath, [
			"scripts/bench-quick.ts",
			"--pairs",
			"1",
			"--budget-seconds",
			"1000",
			"--output",
			output,
		]);
		for (const workload of ["compiler-app", "app-batch"]) {
			const report = JSON.parse(
				readFileSync(path.join(output, `${workload}.json`), "utf8"),
			) as { complete: boolean; pairs: Array<Record<string, { wallMs: number }>> };
			expect(report.complete, workload).toBe(true);
			expect(report.pairs, workload).toHaveLength(1);
			expect(report.pairs[0]!.baseline!.wallMs, workload).toBeGreaterThan(0);
			expect(report.pairs[0]!.candidate!.wallMs, workload).toBeGreaterThan(0);
		}
	},
);
