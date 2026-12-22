import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/object-map-set-builtins.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-object-map-set-builtins-"));

describe("Object Map and Set builtins", () => {
	let lockedCompiled: string;
	let lockedInterpreted: string;
	let mutableCompiled: string;

	beforeAll(() => {
		const locked = buildBackendPairFromOneProgramImage({
			fixture,
			name: "object-map-set-builtins-locked",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		lockedCompiled = locked.compiled;
		lockedInterpreted = locked.interpreted;
		mutableCompiled = buildNativeBinary({
			fixture,
			name: "object-map-set-builtins-mutable",
			outDir,
			compiled: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
	}, 600_000);

	it("preserves locked compiled and interpreted semantics", () => {
		for (const binary of [lockedCompiled, lockedInterpreted]) {
			const output = runToStdout(binary, { env: { MAL_HOST_GC: "1" } });
			assertResultPass(output);
			expect(output).toContain("MODE locked");
		}
	});

	it("matches Node for live collection cursors and mutable iterator fallbacks", () => {
		const expected = nodeReferenceOutput([fixture], { timeout: 10_000 });
		const { executable, args } = resolveHarnessExecutionInvocation(mutableCompiled);
		const result = spawnSync(executable, args, {
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, ...STRESS_ENV, MAL_HOST_GC: "1", MAL_PERF_STATS: "1" },
		});
		expect(result.status, String(result.error ?? result.stderr)).toBe(0);
		assertResultPass(result.stdout);
		expect(result.stdout).toBe(expected);
		const count = (counter: string) =>
			Number(new RegExp(`\\b${counter}=(\\d+)`).exec(result.stderr)?.[1]);
		expect(count("map_scalar_drains")).toBeGreaterThan(0);
		expectMissingOptimization("retain cursors for live collection iterators", () => {
			expect(count("retained_map_cursors")).toBeGreaterThan(0);
			expect(count("retained_set_cursors")).toBeGreaterThan(0);
		});
		expectMissingOptimization(
			"destructure collection entries without materializing pairs",
			() => {
				expect(count("entry_pair_hits")).toBeGreaterThan(0);
			},
		);
	});

	it("keeps reflection grouping and collection values live under GC stress", () => {
		for (const binary of [lockedCompiled, lockedInterpreted]) {
			const output = runToStdout(binary, {
				env: { ...STRESS_ENV, MAL_HOST_GC: "1" },
				timeoutMs: 60_000,
			});
			assertResultPass(output);
		}
	});
});
