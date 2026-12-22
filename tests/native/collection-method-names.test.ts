import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, HOST_MAIN } from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("dispatches colliding collection and user methods through their receivers", () => {
	const fixture = "tests/local/collection-method-names.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-collection-methods-"));
	try {
		const compiled = buildNativeBinary({
			fixture,
			name: "collection-methods",
			production: true,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			environment: { ...process.env, MAL_PERF_STATS: "1" },
			outDir,
		});
		const result = spawnSync(compiled, [], {
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, MAL_PERF_STATS: "1" },
		});
		expect(result.status, result.stderr).toBe(0);
		const expected = nodeReferenceOutput([fixture]);
		expect(result.stdout).toBe(expected);
		const copies = expected.split("\n").filter((line) => line.startsWith("copy "));
		const observed = result.stderr.match(
			/^\[perf-typed-array-set-stats\] direct=(\d+)$/m,
		);
		expectMissingOptimization("call TypedArray set without the generic entry", () => {
			expect(Number(observed?.[1])).toBe(copies.length);
		});
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
