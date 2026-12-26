import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test.each(["0", "xyz", "1.5"])(
	"two-function rejects an invalid repeat count (%s)",
	(repeats) => {
		const result = spawnSync(
			process.execPath,
			["bench/poc/two-function/run.ts", "--pack", "unused.json", "--repeats", repeats],
			{ encoding: "utf8", timeout: 5_000 },
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/--repeats must be a positive safe integer/);
	},
);
