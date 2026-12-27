import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-arguments-static-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const expected = ["arguments-static PASS"];
const absentFixture = "tests/local/arguments-absent-static.js";

describe("static arguments access", () => {
	let nodeOutput: string;
	let compiled: string;
	let interpreted: string;
	let compiledStress: string;
	let interpretedStress: string;

	beforeAll(() => {
		nodeOutput = nodeReferenceOutput([absentFixture]);
		compiled = buildNativeBinary({
			fixture: "tests/local/arguments-static.js",
			name: "arguments-static",
			compiled: true,
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: true,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/arguments-static.js",
			name: "arguments-static-ni",
			compiled: false,
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: true,
		});
		compiledStress = buildNativeBinary({
			fixture: "tests/local/arguments-static-stress.js",
			name: "arguments-static-stress",
			compiled: true,
			mainFile: HOST_MAIN,
			outDir,
		});
		interpretedStress = buildNativeBinary({
			fixture: "tests/local/arguments-static-stress.js",
			name: "arguments-static-stress-ni",
			compiled: false,
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	for (const [name, binary, stressBinary] of [
		["compiled", () => compiled, () => compiledStress],
		["interpreted", () => interpreted, () => interpretedStress],
	] as const) {
		it(`${name} preserves direct and object arguments semantics`, () => {
			assertExactLines(runToStdout(binary()), expected);
		});
		it(`${name} preserves arguments lifetimes under GC stress`, () => {
			assertExactLines(
				runToStdout(stressBinary(), { env: STRESS_ENV, timeoutMs: 60000 }),
				["arguments-static-stress PASS"],
			);
		});
		it(`${name} preserves overlapping arguments across a call`, () => {
			const binary = buildNativeBinary({
				fixture: "tests/local/arguments-snapshot-costs.js",
				name: `arguments-snapshot-costs-${name}`,
				compiled: name === "compiled",
				mainFile: HOST_MAIN,
				outDir,
			});
			assertExactLines(runToStdout(binary), ["arguments-snapshot-costs PASS"]);
			assertExactLines(runToStdout(binary, { env: STRESS_ENV }), [
				"arguments-snapshot-costs PASS",
			]);
		});
		it(`${name} reads absent static indexes from %Object.prototype%`, () => {
			const binary = buildNativeBinary({
				fixture: absentFixture,
				name: `arguments-absent-static-${name}`,
				compiled: name === "compiled",
				mainFile: HOST_MAIN,
				outDir,
			});
			expect(runToStdout(binary)).toBe(nodeOutput);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(nodeOutput);
		});
	}
});
