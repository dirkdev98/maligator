import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-http-inactivity-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/node-http-inactivity-timeout.mjs",
		name: "http-inactivity",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)(
	"HTTP socket inactivity in %s code",
	(backend) => {
		it.each([
			{ mode: "normal", env: {} },
			{ mode: "GC stress", env: STRESS_ENV },
		])("preserves socket inactivity behavior with $mode", ({ env }) => {
			expect(
				runToStdout(binaries[backend], {
					timeoutMs: 20_000,
					env: { ...env, MAL_TEST_HTTP_TIMEOUT_CASE: undefined },
				}),
			).toContain("HTTP INACTIVITY PASS");
		});
	},
);
