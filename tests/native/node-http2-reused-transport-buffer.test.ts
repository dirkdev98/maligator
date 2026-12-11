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

const fixture = "tests/local/node-http2-reused-transport-buffer.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-http2-reused-transport-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("node:http2 over a script-implemented transport", () => {
	let binaries: { compiled: string; interpreted: string };
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "http2-reused-transport-buffer",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("keeps received DATA intact when the transport reuses its pushed buffer", () => {
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
		}
	});
});
