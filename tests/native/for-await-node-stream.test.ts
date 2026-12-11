import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/for-await-node-stream.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-for-await-node-stream-"));
const readPatchesFirst = { READ_PATCHES_FIRST: "1" };
let binaries: Array<string>;
let expected: string;
let expectedReadPatchesFirst: string;

beforeAll(() => {
	const node = (env: NodeJS.ProcessEnv) =>
		execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
			env: { ...process.env, ...env },
		});
	expected = node({});
	expectedReadPatchesFirst = node(readPatchesFirst);
	// The fixture patches Object.prototype.then and Promise.prototype.constructor.
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "for-await-node-stream",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
	});
	binaries = [pair.compiled, pair.interpreted];
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("awaits each node:stream request with Node's settlement and microtask order", () => {
	for (const binary of binaries) {
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: readPatchesFirst })).toBe(expectedReadPatchesFirst);
	}
});

it("keeps loops awaiting node:stream requests alive across collections", () => {
	for (const binary of binaries)
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
			expected,
		);
});
