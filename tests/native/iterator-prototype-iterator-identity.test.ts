import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";

const fixture = "tests/local/iterator-prototype-iterator-identity.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-iterator-prototype-iterator-"));

describe("Iterator.prototype[Symbol.iterator] receiver identity", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		compiled = buildNativeBinary({
			fixture,
			name: "iterator-identity-compiled",
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "iterator-identity-interpreted",
			outDir,
			compiled: false,
		});
	}, 600_000);
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("returns every receiver, direct or inherited, and honours overrides", () => {
		expect(runToStdout(compiled)).toBe(expected);
	});

	it("matches the interpreter", () => {
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("keeps receivers alive under GC stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	});
});
