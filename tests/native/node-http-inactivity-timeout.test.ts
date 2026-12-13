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
			"expiry",
			"default-destroy",
			"zero",
			"activity",
			"stalled-write",
			"stalled-late-timer",
			"latched",
			"persistence",
			"socket-options",
			"events",
			"keep-alive",
			"socket-idle",
			"tls",
		])("preserves %s behavior", (selection) => {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binaries[backend], {
						timeoutMs: 20_000,
						env: { ...stress, MAL_TEST_HTTP_TIMEOUT_CASE: selection },
					}),
				).toContain("HTTP INACTIVITY PASS");
			}
		});
	},
);
