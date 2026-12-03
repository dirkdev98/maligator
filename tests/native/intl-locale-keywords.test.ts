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

it.each([
	[
		"canonicalizes Locale keywords and preserves explicitly empty values",
		"intl-locale-keywords",
	],
	[
		"canonicalizes and deduplicates locale IDs with CLDR extension aliases",
		"intl-locale-aliases",
	],
])("%s", (_description, name) => {
	const fixture = `tests/local/${name}.mjs`;
	const expected = execFileSync(process.execPath, [fixture, "--node-oracle"], {
		encoding: "utf8",
	});
	const outDir = mkdtempSync(join(tmpdir(), "mal-intl-locale-keywords-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name,
			intlFeatures: ["list-format"],
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
