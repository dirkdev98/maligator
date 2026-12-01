import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const directory = mkdtempSync(path.join(tmpdir(), "mal-node-fs-dir-read-"));
const fixture = "tests/local/node-fs-dir-read.cjs";
let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;

beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-fs-dir-read",
		outDir: directory,
		mainFile: HOST_MAIN,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it.each([
	["order", "delivers buffered directory reads on ticks and refills on I/O completion"],
	["close", "finishes outstanding directory reads before closing the handle"],
])("%s: %s", (scenario) => {
	const fixtureEnv = { DIR_READ_CASE: scenario, TMPDIR: directory };
	const expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env: { ...process.env, ...fixtureEnv },
	});
	for (const binary of [binaries.compiled, binaries.interpreted]) {
		for (const env of [{}, STRESS_ENV]) {
			expect(runToStdout(binary, { env: { ...env, ...fixtureEnv } })).toBe(expected);
		}
	}
});
