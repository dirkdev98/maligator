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

it("canonicalizes Locale keywords and preserves explicitly empty values", () => {
	const fixture = "tests/local/intl-locale-keywords.mjs";
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const outDir = mkdtempSync(join(tmpdir(), "mal-intl-locale-keywords-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name: "intl-locale-keywords",
			intlFeatures: ["list-format"],
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
