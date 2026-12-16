import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";

it("preserves Numbers across parked awaits, yields and rejection", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-coroutine-number-spills-"));
	try {
		const binary = buildNativeBinary({
			fixture: "tests/local/coroutine-number-spills.js",
			name: "coroutine-number-spills",
			compiled: true,
			outDir,
		});
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } }).trim()).toBe(
			"coroutine-number-spills PASS",
		);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);
