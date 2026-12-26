import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/math-number-native.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-math-number-native-"));
const exactOperations = new Set([
	"min",
	"max",
	"abs",
	"floor",
	"ceil",
	"round",
	"trunc",
	"sqrt",
	"sign",
	"fround",
]);
const exactLines = (output: string) =>
	output.split("\n").filter((line) => exactOperations.has(line.split(" ")[0]!));

describe("native numeric Math emission", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	let compiledOutput: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "math-number-native",
			config: resolveBuildConfig({}),
			outDir,
		});
		({ compiled, interpreted } = pair);
		compiledOutput = runToStdout(compiled);
	});

	it("matches Node for exact operations at rounding and signed-zero boundaries", () => {
		expect(exactLines(compiledOutput)).toEqual(exactLines(expected));
	});

	it("matches the interpreter for all numeric Math operations and GC stress", () => {
		const reference = runToStdout(interpreted);
		expect(compiledOutput).toBe(reference);
		expect(runToStdout(compiled, { env: { MAL_HOST_GC: "1", ...STRESS_ENV } })).toBe(
			reference,
		);
	});
});
