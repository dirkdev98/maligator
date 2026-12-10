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

const directory = mkdtempSync(path.join(tmpdir(), "mal-fs-filehandle-"));
const fixture = "tests/local/node-fs-promises-filehandle.mjs";
let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;

beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], {
		env: { ...process.env, TMPDIR: directory },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-fs-promises-filehandle",
		outDir: directory,
		mainFile: HOST_MAIN,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

for (const backend of ["compiled", "interpreted"] as const) {
	it.each([
		{ mode: "normal", env: {} },
		{ mode: "GC stress", env: STRESS_ENV },
	])(
		`${backend} matches Node's fs/promises FileHandle behaviour under $mode`,
		({ env }) => {
			expect(runToStdout(binaries[backend], { env: { ...env, TMPDIR: directory } })).toBe(
				expected,
			);
		},
	);
}
