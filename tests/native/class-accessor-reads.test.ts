import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("class accessor reads", () => {
	const fixture = "tests/local/class-accessor-reads.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-class-accessor-reads-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each([true, false])(
		"match the call for every receiver, callee and element that leaves the read path (compiled: %s)",
		(compiled) => {
			const expected = nodeReferenceOutput([fixture]);
			const binary = buildNativeBinary({
				fixture,
				name: `class-accessor-reads-${compiled ? "c" : "i"}`,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
		},
		600_000,
	);

	it("serve hot accessor calls without calling the method", () => {
		const binary = buildNativeBinary({
			fixture,
			name: "class-accessor-reads-perf",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		const stats = /^\[perf-class-layout-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
		const counter = (name: string) =>
			Number(new RegExp(`\\b${name}=(\\d+)`).exec(stats)?.[1]);
		// Each of the 20,000 steps makes at least four store accessor calls that stay
		// generic; Core inlines the smaller kernel accessors behind a callee guard instead.
		expectMissingOptimization("inline guarded class accessor reads", () => {
			expect(counter("accessor_hits")).toBeGreaterThan(20_000 * 4 * 0.9);
		});
	}, 600_000);
});
