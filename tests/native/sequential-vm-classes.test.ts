import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

it("gives each VM on a thread its own message event and file watcher classes", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-sequential-vm-classes-"));
	try {
		const binary = buildNativeBinary({
			fixture: "tests/local/sequential-vm-classes.mjs",
			name: "sequential-vm-classes",
			mainFile: "runtime/call_cache_test_main.c",
			outDir,
		});
		const oneVm = "true true 42\nfunction\nfunction\n";
		expect(runToStdout(binary, { env: { MAL_HOST_GC: "1" } })).toBe(oneVm + oneVm);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
