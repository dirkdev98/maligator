import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-builtin-missing-properties-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = "tests/local/builtin-missing-properties.mjs";

describe("static names missing from builtin prototype chains", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		// `ShadowRealm.prototype.evaluate` compiles its source at run time.
		const config = preparedNativeEvalConfig();
		expected = nodeReferenceOutput([
			"--no-deprecation",
			"--harmony-shadow-realm",
			fixture,
		]);
		compiled = buildNativeBinary({
			fixture,
			name: "builtin-missing-properties-compiled",
			config,
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "builtin-missing-properties-interpreted",
			config,
			mainFile: HOST_MAIN,
			outDir,
			compiled: false,
		});
	});

	it("matches Node compiled", () => {
		expect(runToStdout(compiled, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node interpreted", () => {
		expect(runToStdout(interpreted, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	});
});
