import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/regexp-loop-runs.mjs";
const expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-loop-runs-"));
const outputs: Array<Record<string, unknown>> = [];

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

beforeAll(() => {
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "regexp-loop-runs",
		outDir,
		config: resolveBuildConfig({
			engine: {
				eval: false,
				realms: false,
				regexp: true,
				intl: { enabled: false },
				temporal: false,
			},
		}),
	});
	const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
		(key) => process.env[key] === "1",
	);
	for (const binary of [pair.compiled, pair.interpreted]) {
		for (const env of sanitized ? [{}] : [{}, STRESS_ENV]) {
			outputs.push(JSON.parse(runToStdout(binary, { env })) as Record<string, unknown>);
		}
	}
});

it.each(Object.entries(expected))("%s", (behavior, result) => {
	for (const output of outputs) expect(output[behavior]).toEqual(result);
});
