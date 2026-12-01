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

const fixture = "tests/local/mixin-method-dispatch.cjs";
const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
const outDir = mkdtempSync(join(tmpdir(), "mal-mixin-method-dispatch-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("methods of mixin objects and required module functions", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "mixin-method-dispatch",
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

	it("guards `this` calls in a mixin method on the functions the same object holds", () => {
		expect(guardedNames("send")).toEqual(
			expect.arrayContaining(["lookup", "assign", "setHeader"]),
		);
	});

	it.each([
		["measureOne", "measure"],
		["measureNamed", "measure"],
		["shoutOne", "shout"],
	])("guards %s's call on the required module's %s", (caller, callee) => {
		expect(guardedNames(caller)).toContain(callee);
	});

	it.each(["compiled", "interpreted"] as const)(
		"follows own, replaced, collection, throwing and non-callable callees like Node on the %s backend",
		(backend) => {
			expect(runToStdout(pair[backend])).toBe(expected);
			expect(runToStdout(pair[backend], { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
		},
	);
});
