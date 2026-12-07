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
} from "../../src/test-harness.ts";

describe("templates over Numbers", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-template-number-length-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("measures every Number spelling like the built string in production builds", () => {
		const fixture = "tests/local/template-number-length.js";
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "template-number-length",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	});
});
