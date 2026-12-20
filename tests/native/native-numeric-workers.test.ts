import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("polling numeric C workers", () => {
	it("preserves IEEE results, caller roots, sticky termination and activation balance", () => {
		const fixture = "tests/local/native-numeric-workers.js";
		const outDir = mkdtempSync(join(tmpdir(), "mal-numeric-workers-"));
		try {
			const expected = `${nodeReferenceOutput([fixture])}numeric-worker-termination PASS\n`;
			const binary = buildNativeBinary({
				fixture,
				name: "numeric-workers",
				mainFile: "runtime/numeric_worker_test_main.c",
				outDir,
				config: resolveBuildConfig({}),
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 600_000);
});
