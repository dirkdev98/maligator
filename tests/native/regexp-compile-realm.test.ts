import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

it("checks the RegExp receiver's allocation realm before converting arguments", () => {
	const fixture = "tests/local/regexp-compile-realm.mjs";
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-compile-realm-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name: "regexp-compile-realm",
			evalEnabled: true,
			realmsEnabled: true,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
