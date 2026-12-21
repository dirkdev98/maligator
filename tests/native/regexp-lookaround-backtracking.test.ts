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

const fixture = "tests/local/regexp-lookaround-backtracking.mjs";
const expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-lookaround-"));
const outputs: Array<Record<string, unknown>> = [];

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

beforeAll(() => {
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "regexp-lookaround-backtracking",
		outDir,
		config: resolveBuildConfig({
			engine: { eval: false, realms: false },
		}),
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		outputs.push(JSON.parse(runToStdout(binary)) as Record<string, unknown>);
	}
});

it.each(Object.entries(expected))("%s", (key, result) => {
	for (const output of outputs) expect(output[key]).toEqual(result);
});
