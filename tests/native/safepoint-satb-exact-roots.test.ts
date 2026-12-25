import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-safepoint-satb-exact-roots-"));
const expected = "safepoint-satb-exact-roots PASS\n";

describe("portable exact roots across generator suspensions", () => {
	let binary: string;
	let incrementalBinary: string;

	beforeAll(() => {
		const result = buildNativeBinaryResult({
			fixture: "tests/local/safepoint-satb-exact-roots.js",
			name: "safepoint-satb-exact-roots",
			compiled: false,
			nativeStackRoots: "precise",
			entryGoal: "script",
			mainFile: HOST_MAIN,
			outDir,
		});
		binary = result.binaryPath;
		incrementalBinary = buildNativeBinaryResult({
			fixture: "tests/local/safepoint-satb-incremental.js",
			name: "safepoint-satb-incremental",
			compiled: false,
			nativeStackRoots: "precise",
			entryGoal: "script",
			mainFile: "tests/fixtures/safepoint-satb-incremental/main.c",
			outDir,
		}).binaryPath;
	}, 600_000);

	it("does not retain values dead at a yield across verified GC cycles", () => {
		expect(
			runToStdout(binary, {
				env: { MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	});

	it("collects a value dead at the yield when the generator resumes during incremental marking", () => {
		// A minor would free the target whatever the frame saved, so make each cycle a major.
		// Helpers could finish marking before the generator resumes, however much is left.
		const env = { MAL_GC_HELPERS: "0", MAL_GC_MAJOR_EVERY: "1", MAL_GC_VERIFY: "1" };
		expect(runToStdout(incrementalBinary, { env })).toBe(
			"safepoint-satb-incremental PASS\n",
		);
	});
});
