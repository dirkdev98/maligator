import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

describe("reads of merged object literals", () => {
	const fixture = "tests/local/merged-literal-reads.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-merged-literal-reads-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("reads each literal's own fields like the objects in production builds", () => {
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "merged-literal-reads",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env })).toBe(expected);
	});
});
