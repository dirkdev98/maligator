import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/iterator-next-direct-calls.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-iterator-next-direct-calls-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["conservative", "precise"] as const)("%s roots", (nativeStackRoots) => {
	it("keeps the record's next for sloppy, replaced, throwing and alternating next methods", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: `iterator-next-${nativeStackRoots}`,
			nativeStackRoots,
		});
		const env = { ITERATOR_NEXT_CASE: "semantics" };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env })).toBe(expected);
			expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		}
	}, 600_000);
});

it("steps a script next without probing the call cache", () => {
	const environment = { ...process.env, MAL_PERF_STATS: "1" };
	const binary = buildNativeBinary({
		fixture,
		name: "iterator-next-stats",
		outDir,
		environment,
	});
	const probesFor = (length: number) => {
		const env = {
			...environment,
			ITERATOR_NEXT_CASE: "steps",
			ITERATOR_NEXT_LENGTH: String(length),
		};
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			env,
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(60_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(nodeReferenceOutput([fixture], { env }));
		return Number(/\[perf-call-cache-stats\] probes=(\d+)/.exec(result.stderr)?.[1]);
	};
	const short = probesFor(1);
	const long = probesFor(41);
	expect(Number.isFinite(short)).toBe(true);
	// The fixture runs 100 loops; the longer ones take 4,000 more steps.
	expectMissingOptimization("call known functions without the generic entry", () => {
		expect(long - short).toBeLessThan(100);
	});
}, 600_000);

it("runs a foreign-realm next in its own realm and returns to the loop's realm", () => {
	const realmFixture = "tests/local/iterator-next-realms.js";
	const expected = nodeReferenceOutput([
		"--expose-gc",
		"-e",
		`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")};}};require(${JSON.stringify(join(process.cwd(), realmFixture))});`,
	]);
	for (const compiled of [true, false]) {
		const binary = buildNativeBinary({
			fixture: realmFixture,
			name: `iterator-next-realms-${compiled}`,
			compiled,
			mainFile: "runtime/test262_main.c",
			outDir,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", realms: true, eval: true },
			}),
		});
		expect(
			runToStdout(binary, {
				env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	}
}, 600_000);
