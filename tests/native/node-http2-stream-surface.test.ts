import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-http2-stream-surface.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-http2-stream-surface-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Http2Stream and session surface", () => {
	let binaries: { compiled: string; interpreted: string };
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "http2-stream-surface",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("matches Node's stream ids, reset codes, cork, originSet and settings order", () => {
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
		}
	});
});
