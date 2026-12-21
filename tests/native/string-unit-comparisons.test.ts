import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-unit-comparisons.js";
const expected = JSON.parse(nodeReferenceOutput(["--expose-gc", fixture])) as Record<
	string,
	unknown
>;
const outDir = mkdtempSync(join(tmpdir(), "mal-string-unit-comparisons-"));
const outputs: Array<{ name: string; results: Record<string, unknown> }> = [];

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

beforeAll(() => {
	// The fixture installs indexed getters on String.prototype.
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "string-unit-comparisons",
		mainFile: HOST_MAIN,
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { primordials: "mutable", eval: false, realms: false },
		}),
		outDir,
	});
	for (const backend of ["compiled", "interpreted"] as const) {
		for (const [mode, env] of [
			["normal", { MAL_HOST_GC: "1" }],
			["GC stress", { ...STRESS_ENV, MAL_HOST_GC: "1" }],
		] as const) {
			outputs.push({
				name: `${backend}, ${mode}`,
				results: JSON.parse(runToStdout(pair[backend], { env })) as Record<
					string,
					unknown
				>,
			});
		}
	}
});

it.each(Object.entries(expected))("%s", (behavior, result) => {
	for (const { name, results } of outputs)
		expect(results[behavior], name).toEqual(result);
});
