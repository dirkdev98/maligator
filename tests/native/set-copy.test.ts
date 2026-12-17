import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/set-copy.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-set-copy-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("constructing a Set from a Set", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "set-copy",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({ engine: { primordials: "mutable", eval: false } }),
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it.each([
			{ kind: "members", title: "copies live members in insertion order" },
			{ kind: "iterator", title: "honors an own iterator getter" },
			{ kind: "next", title: "honors a replaced iterator next method" },
			{ kind: "adder", title: "copies after the captured adder getter runs" },
		] as const)(`$title in ${mode}`, ({ kind }) => {
			const env = { ...process.env, SET_COPY_CASE: kind };
			const expected = nodeReferenceOutput(["--expose-gc", fixture], { env });
			const invocation = resolveHarnessExecutionInvocation(pair[mode]);
			const result = spawnSync(invocation.executable, invocation.args, {
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(60_000),
				env: {
					...env,
					...STRESS_ENV,
					MAL_HOST_GC: "1",
					MAL_GC_VERIFY: "1",
					MAL_PERF_STATS: "1",
				},
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(expected);
			if (kind === "members") {
				expect(
					Number(result.stderr.match(/\bdeferred_collection_iterators=(\d+)/)?.[1] ?? 0),
				).toBeGreaterThan(0);
			}
		});
	}
});
