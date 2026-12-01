import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-next-tick.cjs";
const outDir = mkdtempSync(path.join(tmpdir(), "mal-next-tick-"));
let binaries: { compiled: string; interpreted: string };

beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-next-tick",
		outDir,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)("%s nextTick", (backend) => {
	describe.each([
		{ mode: "normal", env: {} },
		{ mode: "GC stress", env: STRESS_ENV },
	])("$mode", ({ env }) => {
		it.each([
			[
				"nested",
				"drains nested ticks before promises and preserves the await checkpoint",
			],
			["throw", "delivers a script exception before the script's ticks and promises"],
			["host", "drains ticks between I/O, timer and immediate callbacks"],
			["callbacks", "orders stream and readline callbacks before abort microtasks"],
			["rejection", "drains jobs before reporting each batch of unhandled rejections"],
		])("%s: %s", (scenario) => {
			const expected = execFileSync(process.execPath, [fixture], {
				encoding: "utf8",
				env: { ...process.env, TICK_CASE: scenario },
			});
			expect(
				runToStdout(binaries[backend], { env: { ...env, TICK_CASE: scenario } }),
			).toBe(expected);
		});
	});
});
