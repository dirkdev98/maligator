import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProgramImage } from "../../src/compiler/target/program-image.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/construct-receiver-scalars.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-construct-receiver-scalars-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function functionOpcodes(image: ProgramImage, name: string): ReadonlyArray<string> {
	const fn = image.runtime.functions.find(
		(candidate) =>
			String.fromCharCode(
				...(image.runtime.stringConstants[candidate.nameStringIndex] ?? []),
			) === name,
	);
	if (fn === undefined) throw new Error(`No function ${name} in the program image`);
	return fn.instructions.map((instruction) => instruction.opcode);
}

describe("class instances that only their own fields observe", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	let programImage: ProgramImage;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		({ compiled, interpreted, programImage } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "construct-receiver-scalars",
			outDir,
		}));
	}, 600_000);

	it("allocates no receiver for instances read only through defined fields", () => {
		const allocating = [
			"moduleLevelPairs",
			"nestedBoxes",
			"chainedFields",
			"throwingInitializer",
		].filter((name) =>
			functionOpcodes(programImage, name).includes("CREATE_BASE_CONSTRUCT_RECEIVER"),
		);
		expect(allocating).toEqual([]);
	});

	it("matches Node on both backends, including escaping and early-read instances", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("matches Node under collection stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	});
});
