import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it.each(["mutable", "locked"] as const)(
	"preserves %s trailing-spread calls and captured rest lifetimes",
	(primordials) => {
		const fixture = "tests/local/trailing-spread-calls.mjs";
		const expected = nodeReferenceOutput([fixture]);
		const outDir = mkdtempSync(join(tmpdir(), "mal-trailing-spread-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "trailing-spread",
				outDir,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false, intl: { enabled: false } },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
					expected,
				);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);

it("spreads empty arrays with inherited indices without allocating an iterator", () => {
	const fixture = "tests/local/empty-spread-suffix.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-empty-spread-"));
	try {
		const binary = buildNativeBinary({
			fixture,
			outDir,
			name: "empty-spread",
			compiled: true,
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable", eval: false } }),
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const { executable, args } = resolveHarnessExecutionInvocation(binary);
		const counts = ["1", "32"].map((repeats) => {
			const measured = spawnSync(executable, [...args, repeats], {
				encoding: "utf8",
				env: { ...process.env, MAL_PERF_STATS: "1" },
			});
			expect(measured.status, measured.stderr).toBe(0);
			expect(measured.stdout).toBe(nodeReferenceOutput([fixture, repeats]));
			const match = /\biterator_objects=(\d+)/.exec(measured.stderr);
			expect(match).not.toBeNull();
			return Number(match![1]);
		});
		expectMissingOptimization("spread dense arrays without allocating iterators", () => {
			expect(counts[1]).toBe(counts[0]);
		});
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("observes custom iterators and callability for dynamic Array spreads", () => {
	const fixture = "tests/local/dynamic-spread-call.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-dynamic-spread-"));
	try {
		const binary = buildNativeBinary({
			fixture,
			outDir,
			name: "dynamic-spread-call",
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
		for (const mode of [
			"empty",
			"holey",
			"own",
			"subclass",
			"prototype",
			"next",
			"noncallable",
			"noncallable-own",
		]) {
			const measured = spawnSync(binary, [mode], { encoding: "utf8" });
			expect(measured.status, measured.stderr).toBe(0);
			expect(measured.stdout, mode).toBe(nodeReferenceOutput([fixture, mode]));
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
