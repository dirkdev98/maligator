import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/commonjs-enums.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-enums-"));
const expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
const outputs: Array<Record<string, unknown>> = [];

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

beforeAll(() => {
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "commonjs-enums",
		outDir,
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, primordials: "locked" },
		}),
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		outputs.push(JSON.parse(runToStdout(binary)) as Record<string, unknown>);
	}
});

it.each(Object.entries(expected))("%s", (which, value) => {
	for (const output of outputs) expect(output[which]).toEqual(value);
});
