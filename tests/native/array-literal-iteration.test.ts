import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/array-literal-iteration.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-literal-iteration-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("private array literal iteration", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-literal-iteration",
			outDir,
			config: resolveBuildConfig({}),
		});
	}, 600000);
	function usesIterator(name: string) {
		const { runtime, native } = pair.programImage;
		const fn = native.functions.find(
			(fn) =>
				String.fromCharCode(
					...(runtime.stringConstants[fn.body.nameStringIndex] ?? []),
				) === name,
		);
		expect(fn).toBeDefined();
		return fn!.body.instructions.some((op) => op.opcode === "GET_ITERATOR");
	}
	it("iterates a private literal without its iterator and keeps every exit and binding", () => {
		expect(usesIterator("sum")).toBe(false);
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("destructures a private literal directly from its evaluated elements", () => {
		expect(usesIterator("unpack")).toBe(false);
	});
});
