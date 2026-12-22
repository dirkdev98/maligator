import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/instanceof-function-targets.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-instanceof-function-targets-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("instanceof against function targets", () => {
	let expected: string;
	let binaries: Record<"compiled" | "interpreted", string>;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "instanceof-function-targets",
			evalEnabled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		binaries = { compiled, interpreted };
	}, 1_200_000);

	it.each(["compiled", "interpreted"] as const)(
		"answer every target kind as Node does in %s mode",
		(mode) => {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binaries[mode], {
						env: { MAL_HOST_GC: "1", ...stress },
						timeoutMs: 120_000,
					}),
				).toBe(expected);
			}
		},
	);

	it.each(["compiled", "interpreted"] as const)(
		"decide ordinary function targets without the full operator in %s mode",
		(mode) => {
			const invocation = resolveHarnessExecutionInvocation(binaries[mode]);
			const result = spawnSync(invocation.executable, invocation.args, {
				env: { ...process.env, MAL_PERF_STATS: "1" },
				encoding: "utf8",
				timeout: 120_000,
			});
			expect(result.status, result.stderr).toBe(0);
			const report = result.stderr
				.split("\n")
				.find((line) => line.startsWith("[perf-instanceof-stats]"));
			expect(Number(report?.match(/ default_hits=(\d+)/)?.[1])).toBeGreaterThan(0);
		},
	);
});
