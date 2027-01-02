import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-path-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// Both the native executable and the portable runner exercise the path methods.
// Embedded NULs are valid here because these operations treat paths as strings.
describe("node:path (POSIX)", () => {
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/node-path.mts",
			name: "nodepath-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/node-path.mts",
			name: "nodepath-interpreted",
			mainFile: HOST_MAIN,
			outDir,
			compiled: false,
		});
	});

	it("passes compiled", () => {
		assertResultPass(runToStdout(compiled));
	});

	it("passes interpreted", () => {
		assertResultPass(runToStdout(interpreted));
	});

	it("passes under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertResultPass(runToStdout(compiled, { env: STRESS_ENV }));
	});
});

describe("node:path/posix", () => {
	it("shares path.posix values and survives replacement of the parent alias", () => {
		const fixture = "tests/local/node-path-posix.mjs";
		const expected = nodeReferenceOutput([fixture]).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-path-posix",
			outDir,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env }).trim()).toBe(expected);
		}
	});
});

describe("working directory shared by process and path", () => {
	const fixture = "tests/local/node-path-cwd.mjs";
	let binary: string;

	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "node-path-cwd",
			outDir,
			mainFile: HOST_MAIN,
			nativeStackRoots: "precise",
		});
	});

	it.each([
		["keeps the directory until a successful chdir", "rename"],
		["refreshes the directory in a running worker after chdir", "worker"],
	])("%s", (_description, scenario) => {
		const env = { ...STRESS_ENV, NODE_PATH_CWD_CASE: scenario };
		const expected = nodeReferenceOutput([fixture], {
			env: { ...process.env, NODE_PATH_CWD_CASE: scenario },
		});
		expect(runToStdout(binary, { env })).toBe(expected);
	});
});
