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

describe("portable exact roots at generator frame migrations", () => {
	let binary: string;
	let incrementalBinary: string;

	beforeAll(() => {
		const result = buildNativeBinaryResult({
			fixture: "tests/local/safepoint-satb-exact-roots.js",
			name: "safepoint-satb-exact-roots",
			compiled: false,
			entryGoal: "script",
			mainFile: HOST_MAIN,
			outDir,
		});
		binary = result.binaryPath;
		incrementalBinary = buildNativeBinaryResult({
			fixture: "tests/local/safepoint-satb-incremental.js",
			name: "safepoint-satb-incremental",
			compiled: false,
			entryGoal: "script",
			mainFile: "tests/fixtures/safepoint-satb-incremental/main.c",
			outDir,
		}).binaryPath;
	}, 600_000);

	it("does not retain dead generator registers across verified GC cycles", () => {
		expect(
			runToStdout(binary, {
				env: { MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	});

	it("excludes a stale dead register when resuming during incremental marking", () => {
		expect(runToStdout(incrementalBinary, { env: { MAL_GC_VERIFY: "1" } })).toBe(
			"safepoint-satb-incremental PASS\n",
		);
	});
});
