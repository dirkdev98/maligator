import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/relative-index-conversion.js";

describe("relative index conversion", () => {
	it("clamps string, typed array and bound length indices like Node", () => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-relative-index-"));
		try {
			const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: "relative-index-conversion",
				mainFile: HOST_MAIN,
				outDir,
				config: resolveBuildConfig({
					engine: { primordials: "locked", eval: false, realms: false },
				}),
			});
			for (const binary of [compiled, interpreted])
				expect(runToStdout(binary, { timeoutMs: 60000 })).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});
});
