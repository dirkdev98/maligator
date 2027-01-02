import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertPassLine, buildNativeBinary, STRESS_ENV } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-split-fresh-array-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function run(binary: string, env: NodeJS.ProcessEnv = {}): void {
	const result = spawnSync(binary, [], {
		env: { ...process.env, ...env },
		encoding: "utf-8",
		timeout: 60000,
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr || result.stdout).toBe(0);
	assertPassLine(result.stdout, "string-split-fresh-array");
}

describe("String.prototype.split fresh dense results", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/string-split-fresh-array.js",
			name: "string-split-fresh-array",
			compiled: true,
			nativeStackRoots: "precise",
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/string-split-fresh-array.js",
			name: "string-split-fresh-array-ni",
			compiled: false,
			outDir,
		});
	});

	it("preserves split result and protocol semantics in compiled code", () => {
		run(compiled);
	});

	it("preserves split result and protocol semantics in interpreted code", () => {
		run(interpreted);
	});

	it("keeps dense result elements live under GC stress", () => {
		run(compiled, { ...STRESS_ENV, MAL_HOST_GC: "1" });
	});

	it("publishes dense result elements safely under automatic major GC", () => {
		run(compiled, {
			MAL_HOST_GC: "1",
			MAL_GC_THRESHOLD: "262144",
			MAL_GC_VERIFY: "1",
			MAL_GC_MAJOR_EVERY: "1",
		});
	});
});
