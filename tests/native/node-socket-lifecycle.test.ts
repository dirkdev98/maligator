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

const fixture = "tests/local/node-socket-lifecycle.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-socket-lifecycle-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("net and tls socket lifecycle", () => {
	let expected: string;
	let binaries: { compiled: string; interpreted: string };

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-socket-lifecycle",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("matches Node's close order, refused writes and servername", () => {
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			expect(runToStdout(binary, { timeoutMs: 30000 })).toBe(expected);
		}
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(runToStdout(binaries.compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(
			expected,
		);
	});
});
