import { execFileSync } from "node:child_process";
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

const outDir = mkdtempSync(join(tmpdir(), "mal-finished-legacy-"));
const fixture = "tests/local/node-stream-finished-legacy.mjs";
const destroyEnv = { MAL_TEST_FINISHED_CASE: "destroy" };
let binaries: { compiled: string; interpreted: string };
let expectedDestroy: string;
beforeAll(() => {
	expectedDestroy = execFileSync(process.execPath, [fixture], {
		env: { ...process.env, ...destroyEnv },
		encoding: "utf8",
		timeout: 10_000,
	});
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "finished-legacy",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)(
	"stream.finished legacy streams in %s code",
	(backend) => {
		it.each(["legacy", "errors", "http"])("handles %s completion", (selection) => {
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(binaries[backend], {
						env: { ...stress, MAL_TEST_FINISHED_CASE: selection },
					}),
				).toContain("LEGACY FINISHED PASS");
		});
		it("matches Node when destroy and readable listener removal defer events", () => {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binaries[backend], { env: { ...stress, ...destroyEnv } }),
				).toBe(expectedDestroy);
			}
		});
	},
);
