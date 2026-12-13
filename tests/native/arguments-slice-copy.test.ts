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
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/arguments-slice-copy.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-arguments-slice-copy-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function argumentObjects(binary: string): number {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, invocation.args, {
		env: { ...process.env, MAL_PERF_STATS: "1" },
		encoding: "utf-8",
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
	const line = result.stderr
		.split("\n")
		.find((candidate) => candidate.startsWith("[perf-arguments-stats]"));
	expect(line).toBeDefined();
	return Number(line?.match(/(?:^|\s)objects=([0-9]+)/)?.[1]);
}

describe.each(["mutable", "locked"] as const)(
	"arguments copies through slice (%s primordials)",
	(primordials) => {
		let compiled: string;
		let interpreted: string;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `arguments-slice-copy-${primordials}`,
				outDir,
				config: preparedNativeEvalConfig({ primordials }),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			}));
			expected = nodeReferenceOutput([fixture]);
		}, 600_000);

		it("copy the incoming values, or the current ones once a mapped formal changed", () => {
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
			}
		});

		it.runIf(primordials === "locked")(
			"copy without building an arguments object",
			() => {
				// 4000 copying calls; the shadowed, arrow, optional and written-formal cases build a few.
				expect(argumentObjects(compiled)).toBeLessThan(20);
			},
		);
	},
);
