import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

it("dispatches colliding collection and user methods through their receivers", () => {
	const fixture = "tests/local/collection-method-names.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-collection-methods-"));
	try {
		const compiled = buildNativeBinary({
			fixture,
			name: "collection-methods",
			compiled: true,
			outDir,
		});
		expect(runToStdout(compiled)).toBe(
			execFileSync(process.execPath, [fixture], { encoding: "utf8" }),
		);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
