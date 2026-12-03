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

it("returns the matched URL components, captures and converted inputs", () => {
	const fixture = "tests/local/url-pattern.mjs";
	const node = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	// URLPattern creates group keys in pattern order. Node 26 enumerates this pair in reverse.
	const expected = node.replace(
		'"edition":"paper","id":"abc"',
		'"id":"abc","edition":"paper"',
	);
	const outDir = mkdtempSync(join(tmpdir(), "mal-url-pattern-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name: "url-pattern",
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
