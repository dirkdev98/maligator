import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-url-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// The URL object holds an ada-url Rust handle freed by a GC finalizer, so the
// STRESS run exercises that lifecycle.
describe("WHATWG URL / URLSearchParams", () => {
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/url.js",
			name: "urltest-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/url.js",
			name: "urltest-interpreted",
			compiled: false,
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("passes compiled", () => {
		assertResultPass(runToStdout(compiled));
	});

	it("passes compiled under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertResultPass(runToStdout(compiled, { env: STRESS_ENV }));
	});

	it("passes interpreted", () => {
		assertResultPass(runToStdout(interpreted));
	});

	it("passes interpreted under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertResultPass(runToStdout(interpreted, { env: STRESS_ENV }));
	});
});

it.each([
	["called directly", "url-static-methods"],
	["reached through an instance constructor", "url-static-alias"],
])(
	"retains URL statics %s in a closed production build",
	(_description, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const binary = buildNativeBinary({
			fixture,
			name,
			outDir,
			production: true,
			toolchainBridge: false,
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		});
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	},
	120_000,
);
