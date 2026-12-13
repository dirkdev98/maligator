import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/object-to-string-tags.mjs";
const PERF_ENV = { ...process.env, MAL_PERF_STATS: "1" };

function commonReceivers(binary: string, env: NodeJS.ProcessEnv): number {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, invocation.args, {
		env: { ...PERF_ENV, ...env },
		encoding: "utf-8",
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
	const line = result.stderr
		.split("\n")
		.find((candidate) => candidate.startsWith("[perf-object-to-string-stats]"));
	return Number(line?.match(/common=([0-9]+)/)?.[1]);
}

it("tags common and exotic receivers like Node, also after a watched prototype gains a tag", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-object-to-string-tags-"));
	try {
		const cases = [
			{ primordials: "locked", env: {} },
			{ primordials: "mutable", env: { MAL_TEST_CASE: "mutate" } },
		] as const;
		for (const { primordials, env } of cases) {
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `object-to-string-tags-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
				environment: PERF_ENV,
			});
			for (const binary of [interpreted, compiled]) {
				expect(runToStdout(binary, { env })).toBe(expected);
				expect(commonReceivers(binary, env)).toBeGreaterThan(0);
			}
			expect(runToStdout(compiled, { env: { ...STRESS_ENV, ...env } })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);
