import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/local-class-members.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-local-class-members-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("members of a class defined in their calling function", () => {
	it("inline behind an environment guard and keep every other closure's bindings", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "local-class-members",
			outDir,
		});
		const { runtime, native } = pair.programImage;
		const counters = native.functions.find(
			(fn) =>
				String.fromCharCode(
					...(runtime.stringConstants[fn.body.nameStringIndex] ?? []),
				) === "counters",
		);
		// The method and the static method each run inline after their guard.
		expect(
			counters?.body.instructions.filter(
				(instruction) => instruction.opcode === "GUARD_CLOSURE_ENVIRONMENT",
			).length,
		).toBeGreaterThanOrEqual(2);
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
});
