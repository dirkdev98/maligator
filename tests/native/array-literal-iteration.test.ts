import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/array-literal-iteration.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-literal-iteration-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("for-of over array literals", () => {
	it("iterates a private literal without its iterator and keeps every exit and binding", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-literal-iteration",
			outDir,
			// Locked primordials make the literal's Array iterator unobservable.
			config: resolveBuildConfig({}),
		});
		const { runtime, native } = pair.programImage;
		const sum = native.functions.find(
			(fn) =>
				String.fromCharCode(
					...(runtime.stringConstants[fn.body.nameStringIndex] ?? []),
				) === "sum",
		);
		expect(sum).toBeDefined();
		expect(sum!.body.instructions.some((op) => op.opcode === "GET_ITERATOR")).toBe(false);
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
});
