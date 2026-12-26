import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	buildsEvalFixtures,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-vm-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = "tests/local/node-vm.mjs";

describe("node:vm contexts, scripts and compiled functions", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput(["--no-deprecation", fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "node-vm-compiled",
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: true,
			realmsEnabled: true,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "node-vm-interpreted",
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: true,
			realmsEnabled: true,
			compiled: false,
		});
	});

	it("matches Node compiled", () => {
		expect(runToStdout(compiled)).toBe(expected);
	});

	it("matches Node interpreted", () => {
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	});
});

describe("node:v8 flags reaching node:vm contexts", () => {
	let bin: string;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture: "tests/local/node-vm.mts",
			name: "node-vm-v8",
			outDir,
			evalEnabled: true,
			realmsEnabled: true,
		});
	});

	it("runs code in fresh contexts and exposes explicit GC", () => {
		assertResultPass(runToStdout(bin));
	});

	it("keeps context results alive under GC stress", () => {
		assertResultPass(runToStdout(bin, { env: STRESS_ENV }));
	});
});

const contexts = "tests/local/node-vm-contexts.mjs";

/** Forms that Node supports and this runtime refuses. */
const REFUSED_LINES: Record<string, string> = {
	"createContext refuses DONT_CONTEXTIFY": JSON.stringify("ERR_INVALID_ARG_TYPE"),
	"Script.createCachedData produces compiled data": JSON.stringify("ERR_NOT_IMPLEMENTED"),
	"Script accepts cachedData and reports rejection for invalid data":
		JSON.stringify("ERR_NOT_IMPLEMENTED"),
	"Script produces a cache when requested": JSON.stringify("ERR_NOT_IMPLEMENTED"),
	"module-level run methods accept cache options": JSON.stringify([
		"ERR_NOT_IMPLEMENTED",
		"ERR_NOT_IMPLEMENTED",
		"ERR_NOT_IMPLEMENTED",
	]),
};

const contextCases = [
	...readFileSync(contexts, "utf8").matchAll(/^\t"([^"\n]+)":\s*(?:async\s+)?\(\) =>/gm),
]
	.map((match) => match[1]!)
	.filter((name) => !(name in REFUSED_LINES));

const caseLine = (output: string, name: string) =>
	output.split("\n").find((line) => line.startsWith(`${name}\t`));

describe.skipIf(!buildsEvalFixtures())("node:vm contexts over a live object", () => {
	const outputs: Array<string> = [];
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput(["--no-warnings", contexts]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: contexts,
			name: "node-vm-contexts",
			outDir,
			config: preparedNativeEvalConfig(),
		});
		for (const binary of [compiled, interpreted])
			for (const env of [{}, STRESS_ENV, { MAL_EVAL_PLAN_CACHE: "0" }])
				outputs.push(runToStdout(binary, { env, timeoutMs: 120_000 }));
	}, 600_000);

	it.each(contextCases)("%s", (name) => {
		const line = caseLine(expected, name);
		expect(line).toBeDefined();
		for (const output of outputs) expect(caseLine(output, name)).toBe(line);
	});

	it("prints no line besides Node's", () => {
		const names = (output: string) =>
			output.split("\n").map((line) => line.split("\t")[0]);
		for (const output of outputs) expect(names(output)).toEqual(names(expected));
	});

	it.each(Object.entries(REFUSED_LINES))("%s", (name, result) => {
		for (const output of outputs)
			expect(caseLine(output, name)).toBe(`${name}\t${result}`);
	});

	it("shadows a built-in also in a program that locks its own", () => {
		const locked = buildNativeBinary({
			fixture: contexts,
			name: "node-vm-contexts-locked",
			outDir,
			config: preparedNativeEvalConfig({ primordials: "locked" }),
		});
		const name = "a property of the context object shadows a built-in while it exists";
		expect(caseLine(runToStdout(locked), name)).toBe(caseLine(expected, name));
	}, 600_000);
});
