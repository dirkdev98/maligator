import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-commonjs-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("CommonJS loader runtime", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/commonjs.cjs",
			name: "commonjs-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/commonjs.cjs",
			name: "commonjs-interpreted",
			mainFile: HOST_MAIN,
			outDir,
			compiled: false,
		});
	});

	it.each(["compiled", "interpreted"])(
		"loads modules with Node's caching, cycles, paths and entry identity (%s)",
		(mode) => {
			const stdout = runToStdout(mode === "compiled" ? compiled : interpreted);
			const lines = stdout.split("\n");
			expect(lines).toContain("entry true . true commonjs.cjs");
			expect(lines).toContain(
				"dependency false commonjs-filenames.cjs true commonjs.cjs",
			);
			assertResultPass(stdout);
		},
	);
});
