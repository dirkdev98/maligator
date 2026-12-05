import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/contained-array-stack.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-contained-array-stack-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("contained fresh Array stack operations", () => {
	let expected: string;
	let lockedCompiled: string;
	let lockedInterpreted: string;
	let mutableCompiled: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const locked = buildBackendPairFromOneProgramImage({
			fixture,
			name: "contained-array-stack-locked",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		lockedCompiled = locked.compiled;
		lockedInterpreted = locked.interpreted;
		mutableCompiled = buildNativeBinary({
			fixture,
			name: "contained-array-stack-mutable",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
	}, 600_000);

	it("preserves locked compiled and interpreted behavior", () => {
		for (const binary of [lockedCompiled, lockedInterpreted]) {
			expect(runToStdout(binary)).toBe(expected);
		}
	});

	it("keeps pushed object values live under GC stress", () => {
		expect(runToStdout(lockedCompiled, { env: STRESS_ENV })).toBe(expected);
	});

	it("retains mutable-world and escaping behavior", () => {
		expect(runToStdout(mutableCompiled)).toBe(expected);
	});
});
