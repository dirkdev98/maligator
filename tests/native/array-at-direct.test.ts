import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";

const fixture = "tests/local/array-at-direct.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-at-direct-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("guarded direct Array.prototype.at", () => {
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture,
			name: "array-at-direct",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "array-at-direct-interpreted",
			compiled: false,
			outDir,
		});
	}, 600_000);

	it("preserves index conversion, holes, overrides, and generic receivers", () => {
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	});
});
