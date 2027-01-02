import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/array-from-iterator-method.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-from-iterator-method-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("builtin @@iterator lookups", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-from-iterator-method",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
			nativeStackRoots: "precise",
		}));
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it("read own, replaced and shadowing @@iterator methods of builtin iterators", () => {
		expect(runToStdout(interpreted)).toBe(expected);
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	});

	it("answer Array.from's @@iterator lookup on a builtin iterator from the watched lookup cache", () => {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(60_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
		const stats = /^\[perf-map-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
		const lookups = Number(/\biterator_method_cached_lookups=(\d+)/.exec(stats)?.[1]);
		// The steady loop makes two Array.from calls on fresh builtin iterators per step.
		expect(lookups).toBeGreaterThanOrEqual(2 * 100);
	});
});
