import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-stream-writable-need-drain.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-stream-need-drain-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("writableNeedDrain", () => {
	let binaries: { compiled: string; interpreted: string };
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "stream-need-drain",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("matches Node for Writable, Duplex and socket writes through drain, end and destroy", () => {
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	});
});
