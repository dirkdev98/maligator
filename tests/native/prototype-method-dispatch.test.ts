import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/prototype-method-dispatch.js";
const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
const outDir = mkdtempSync(join(tmpdir(), "mal-prototype-method-dispatch-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("methods assigned to a constructor's prototype", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "prototype-method-dispatch",
		});
	}, 1_200_000);

	const guardedNames = (caller: string) => {
		const { runtime } = pair.programImage;
		const name = (functionIndex: number) =>
			String.fromCodePoint(
				...(runtime.stringConstants[runtime.functions[functionIndex]!.nameStringIndex] ??
					[]),
			);
		const index = runtime.functions.findIndex((_fn, at) => name(at) === caller);
		return runtime.functions[index]!.instructions.flatMap((instruction) =>
			instruction.opcode === "CALL"
				? (instruction.guardedFunctionIndices ?? []).map(name)
				: [],
		);
	};

	it("guards a loop's method call on every function assigned to the prototype name", () => {
		expect(guardedNames("count")).toEqual(expect.arrayContaining(["match", "prefix"]));
	});

	it("guards a method call outside a loop when the guess reads only its parameters and argument count", () => {
		expect(guardedNames("handleOne")).toContain("handle");
	});

	it.each(["compiled", "interpreted"] as const)(
		"follows own, foreign, reassigned, throwing and non-callable methods like Node on the %s backend",
		(backend) => {
			expect(runToStdout(pair[backend])).toBe(expected);
			expect(runToStdout(pair[backend], { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
		},
	);
});
