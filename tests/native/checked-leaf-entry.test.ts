import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildNativeBinaryResult,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

describe("checked numeric leaf activation", () => {
	it("enters leaves without trace rows and rejects the current-stack limit inside large caller frames", () => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-checked-leaf-"));
		for (const profileEnabled of [false, true]) {
			const built = buildNativeBinaryResult({
				fixture: "tests/local/checked-leaf-entry.js",
				name: `leaf-observed-${profileEnabled}`,
				mainFile: "runtime/leaf_entry_test_main.c",
				profileEnabled,
				outDir,
			});
			expect(runToStdout(built.binaryPath, { env: STRESS_ENV })).toBe(
				"checked-leaf-fixture PASS\nchecked-leaf-entry PASS\n",
			);
		}
	}, 600_000);
});
