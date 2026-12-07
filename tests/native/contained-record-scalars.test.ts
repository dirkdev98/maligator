import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import type { ProgramImage } from "../../src/compiler/target/program-image.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/contained-record-scalars.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-contained-record-scalars-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const RECORD_ALLOCATIONS = ["CREATE_OBJECT_SHAPED", "INSTANTIATE_LITERAL_TEMPLATE"];

function allocatesRecord(image: ProgramImage, name: string): boolean {
	const fn = image.runtime.functions.find(
		(candidate) =>
			String.fromCharCode(
				...(image.runtime.stringConstants[candidate.nameStringIndex] ?? []),
			) === name,
	);
	if (fn === undefined) throw new Error(`No function ${name} in the program image`);
	return fn.instructions.some((instruction) =>
		RECORD_ALLOCATIONS.includes(instruction.opcode),
	);
}

describe("counter records a loop updates inside a try", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	let programImage: ProgramImage;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		({ compiled, interpreted, programImage } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "contained-record-scalars",
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		}));
	}, 600_000);

	it("allocates no record for counters keyed by the type of a number", () => {
		expect(allocatesRecord(programImage, "typedTotals")).toBe(false);
	});

	it("allocates no record when code that may throw follows an update", () => {
		expect(allocatesRecord(programImage, "interruptedTallies")).toBe(false);
	});

	it("matches Node on both backends, including updates before a throw", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("matches Node under collection stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	});
});
