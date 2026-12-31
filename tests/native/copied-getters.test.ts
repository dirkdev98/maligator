import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/copied-getters.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-copied-getters-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function oracle(selected: string): string {
	return nodeReferenceOutput([fixture], {
		env: { ...process.env, COPIED_GETTERS_CASE: selected },
	});
}

const listed: unknown = JSON.parse(oracle("list"));
if (!Array.isArray(listed) || !listed.every((entry) => typeof entry === "string"))
	throw new Error("Expected a list of fixture cases");
const cases: Array<string> = listed;

describe("reads that a getter answers", () => {
	let pair: BackendPairResult;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "copied-getters",
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
	}, 600_000);

	it.each(cases)("give %s", (selected) => {
		const expected = oracle(selected);
		for (const binary of [pair.compiled, pair.interpreted])
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(binary, { env: { COPIED_GETTERS_CASE: selected, ...stress } }),
				).toBe(expected);
	});
});
