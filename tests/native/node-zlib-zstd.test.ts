import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

it("compresses and decompresses Zstandard through every node:zlib API shape like Node", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-zlib-zstd-test-"));
	const fixture = "tests/local/node-zlib-zstd.mjs";
	try {
		const expected = execFileSync(process.execPath, ["--no-deprecation", fixture], {
			encoding: "utf8",
		});
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-zlib-zstd",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				expect(runToStdout(binary, { env })).toBe(expected);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
