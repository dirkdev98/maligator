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

const fixture = "tests/local/node-stream-prototype-pipe-resume.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-stream-prototype-pipe-resume-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Node stream parity", () => {
	let binaries: { compiled: string; interpreted: string };
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "stream-prototype-pipe-resume",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it.each([
		["exposes callable default prototype hooks", "prototypes"],
		[
			"dispatches through subclass write, transform, final and push hooks",
			"transformOverrides",
		],
		["registers and cleans up pipe lifecycle listeners", "pipeLifecycle"],
		["emits a coalesced resume on the tick that starts flow", "resumeTiming"],
		[
			"reads ahead to the high-water mark while waiting for drain",
			"readAheadWhilePaused",
		],
	])("%s", (_description, scenario) => {
		const env = { STREAM_PARITY_CASE: scenario };
		const expected = execFileSync(process.execPath, [fixture], {
			env: { ...process.env, ...env },
			encoding: "utf8",
		});
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			expect(runToStdout(binary, { env })).toBe(expected);
			expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		}
	});
});
