import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-mixed-programs-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	[
		"converted keys over arrays and typed arrays",
		"tests/local/indexed-operand-facts.mjs",
	],
	[
		"generators, classes, switches and exceptions",
		"tests/local/native-function-split.js",
	],
])(
	"one program mixing %s matches Node",
	(_, fixture) => {
		const expected = nodeReferenceOutput([fixture]);
		const binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: path.parse(fixture).name,
			outDir,
		});
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	},
	600_000,
);
