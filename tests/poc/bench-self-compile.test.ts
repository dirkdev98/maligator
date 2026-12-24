import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import type { SelfCompileMetrics } from "../../scripts/bench-self-compile.ts";
import { buildsNative, removeProjects, scratchRoot } from "./support.ts";

afterAll(removeProjects);

// The lane itself refuses a build that differs from the executable that made it.
test.runIf(buildsNative)(
	"the self-compile benchmark times the CLI building itself, compiled and on Node",
	{ timeout: 20 * 60_000 },
	() => {
		const snapshot = path.join(scratchRoot(), "snapshot.json");
		execFileSync(process.execPath, [
			"scripts/bench.ts",
			"self-compile",
			"--runs",
			"1",
			"--json-out",
			snapshot,
		]);
		const { selfCompile } = JSON.parse(readFileSync(snapshot, "utf8")) as {
			selfCompile: SelfCompileMetrics;
		};
		expect(selfCompile.samples.maligator).toHaveLength(1);
		expect(selfCompile.samples.node).toHaveLength(1);
		expect(selfCompile.maligatorMs).toBeGreaterThan(0);
		expect(selfCompile.nodeMs).toBeGreaterThan(0);
	},
);
