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

const fixture = "tests/local/for-await-async-generator.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-for-await-async-generator-"));
let binaries: Array<string>;
let expected: string;

beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	// The fixture patches Object.prototype.then and Promise.prototype.constructor.
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "for-await-async-generator",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
	});
	binaries = [pair.compiled, pair.interpreted];
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("awaits each async generator request with Node's settlement and microtask order", () => {
	for (const binary of binaries) expect(runToStdout(binary)).toBe(expected);
});

it("keeps loops awaiting async generator requests alive across collections", () => {
	for (const binary of binaries)
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
			expected,
		);
});
