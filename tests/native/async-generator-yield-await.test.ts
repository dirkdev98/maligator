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

const fixture = "tests/local/async-generator-yield-await.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-async-generator-yield-await-"));
let binaries: Array<string>;
let expected: string;

beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	// The fixture patches Object.prototype.then to observe each iterator result's Resolve.
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "async-generator-yield-await",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
	});
	binaries = [pair.compiled, pair.interpreted];
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("awaits yielded operands with Node's settlement and microtask order", () => {
	for (const binary of binaries) expect(runToStdout(binary)).toBe(expected);
});

it("keeps awaited yield operands alive across collections", () => {
	for (const binary of binaries)
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
			expected,
		);
});
