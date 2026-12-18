import { describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

describe("heap usage diagnostics", () => {
	it("accounts RAW ownership, warm reserves, reuse, major trimming and released blocks", () => {
		const binary = buildNativeBinary({
			fixture: "tests/local/fibertest_stub.js",
			name: "gc-heap-usage",
			mainFile: "tests/fixtures/gc-heap-usage/main.c",
		});
		expect(runToStdout(binary)).toBe("gc-heap-usage PASS\n");
		expect(runToStdout(binary, { env: { MAL_GC_VERIFY: "1" } })).toBe(
			"gc-heap-usage PASS\n",
		);
	});
});
