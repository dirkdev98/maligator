import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/iterator-result-properties.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-iterator-result-properties-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe.each(["conservative", "precise"] as const)("%s roots", (nativeStackRoots) => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: `iterator-results-${nativeStackRoots}`,
			nativeStackRoots,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: false, realms: false },
			}),
		});
	});

	it.each([
		{
			scenario: "shapes",
			behavior: "reads current values across changing iterator-result layouts",
		},
		{
			scenario: "getters",
			behavior: "reads value after done getters and skips it when iteration completes",
		},
		{ scenario: "proxies", behavior: "preserves iterator-result Proxy access order" },
		{
			scenario: "protocols",
			behavior: "preserves specialized iterators and their overridden next methods",
		},
		{
			scenario: "calls",
			behavior: "preserves iterator next receivers, arguments and callable fallbacks",
		},
		{
			scenario: "completion",
			behavior:
				"applies ToBoolean to done, rejects primitive results and closes iterators on early exit",
		},
		{
			scenario: "builtin-results",
			behavior:
				"creates a fresh ordinary `{ value, done }` object for every builtin iterator step",
		},
		{ scenario: "abrupt", behavior: "propagates iterator-result getter exceptions" },
		{
			scenario: "map-mutation",
			behavior:
				"keeps Map key and value iteration live across deletion, growth and collection",
		},
		{
			scenario: "map-protocols",
			behavior:
				"preserves captured Map iterator protocols, external advancement and exhaustion",
		},
	] as const)("$behavior", ({ scenario }) => {
		const env = { ITERATOR_RESULT_CASE: scenario };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env })).toBe(expected);
			expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		}
	});
});

it("reads `{ value, done }` results of user iterators without a property lookup", () => {
	const environment = { ...process.env, MAL_PERF_STATS: "1" };
	const binary = buildNativeBinary({
		fixture,
		name: "iterator-results-stats",
		outDir,
		environment,
	});
	const env = { ...environment, ITERATOR_RESULT_CASE: "completion" };
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, invocation.args, {
		env,
		encoding: "utf8",
		timeout: scaledNativeRunTimeoutMs(60_000),
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(nodeReferenceOutput([fixture], { env }));
	const reads = Number(/\biterator_result_inline_reads=(\d+)/.exec(result.stderr)?.[1]);
	expect(reads).toBeGreaterThan(0);
}, 600_000);
