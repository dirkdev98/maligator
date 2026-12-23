import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertPassLine,
	buildNativeBinary,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-tiny-string-cache-"));
const fixture = "tests/local/tiny-string-cache.js";
const mainFile = "runtime/test262_main.c";
const baseTimeoutMs = 60_000;
const stressEnv = { ...STRESS_ENV, MAL_HOST_GC: "1" };

function run(binary: string, env: NodeJS.ProcessEnv = {}): void {
	const environment = { ...process.env, MAL_TEST262: "1", ...env };
	const result = spawnSync(binary, [], {
		env: environment,
		encoding: "utf-8",
		timeout: scaledNativeRunTimeoutMs(baseTimeoutMs, environment),
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr || result.stdout).toBe(0);
	assertPassLine(result.stdout, "tiny-string-cache");
}

describe("bounded tiny-string cache", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture,
			name: "tiny-string-cache",
			compiled: true,
			mainFile,
			outDir,
			realmsEnabled: true,
			evalEnabled: true,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "tiny-string-cache-ni",
			compiled: false,
			mainFile,
			outDir,
			realmsEnabled: true,
			evalEnabled: true,
		});
	});

	it("preserves string, property, collection, and Realm semantics in compiled code", () => {
		run(compiled);
	});

	it("preserves the same semantics in interpreted code", () => {
		run(interpreted);
	});

	it(
		"keeps cached representatives live under verified GC stress",
		() => {
			run(compiled, stressEnv);
		},
		scaledNativeRunTimeoutMs(baseTimeoutMs, {
			...process.env,
			MAL_TEST262: "1",
			...stressEnv,
		}),
	);

	it("replaces rooted representatives safely during automatic major GC", () => {
		run(compiled, {
			MAL_HOST_GC: "1",
			MAL_GC_THRESHOLD: "262144",
			MAL_GC_VERIFY: "1",
			MAL_GC_MAJOR_EVERY: "1",
		});
	});
});
