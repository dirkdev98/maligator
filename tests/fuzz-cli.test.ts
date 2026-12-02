import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { generate } from "../scripts/fuzz/generator.ts";
import { revision } from "../scripts/fuzz/replay.ts";
import { digest } from "../scripts/fuzz/runner.ts";
import type { CaseResult } from "../scripts/fuzz/runner.ts";

it("replays the same signed-zero observation through Node and each Maligator CLI configuration", () => {
	const stdout = execFileSync(
		process.execPath,
		[
			"scripts/fuzz.ts",
			"replay",
			"--seed",
			"42",
			"--generator",
			revision(),
			"--digest",
			digest(generate(42).source),
		],
		// Each configuration can compile its runtime archive cold, about a minute on CI.
		{ encoding: "utf8", timeout: 400_000 },
	);
	const result = JSON.parse(stdout) as CaseResult;
	expect(result.groups).toEqual([["node", "production", "interpreted", "development"]]);
	for (const outcome of Object.values(result.outcomes)) {
		expect(outcome.runs).toBe(2);
		expect(outcome.output).toContain("after.input=number:-0\n");
	}
}, 420_000);
