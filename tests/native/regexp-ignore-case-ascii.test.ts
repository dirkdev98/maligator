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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/regexp-ignore-case-ascii.mjs";
const expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
// Every case runs once per backend; GC stress samples them to stay within the run timeout.
const stressSample = { ...STRESS_ENV, REGEXP_IGNORE_CASE_ASCII_STRIDE: "7" };
describe("RegExp ignore-case on ASCII subjects", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-ignore-case-ascii-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	const keys = Object.keys(expected);
	const outputs: Array<{ output: Record<string, unknown>; keys: Array<string> }> = [];
	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "regexp-ignore-case-ascii",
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
		const sampledKeys = keys.filter(
			(_, index) => index % Number(stressSample.REGEXP_IGNORE_CASE_ASCII_STRIDE) === 0,
		);
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of sanitized ? [{}] : [{}, stressSample]) {
				const output = JSON.parse(runToStdout(binary, { env })) as Record<
					string,
					unknown
				>;
				outputs.push({ output, keys: env === stressSample ? sampledKeys : keys });
			}
		}
	});
	it("runs every case", () => {
		for (const { output, keys } of outputs) expect(Object.keys(output)).toEqual(keys);
	});
	it.each(keys)("preserves %s", (key) => {
		for (const { output, keys } of outputs)
			if (keys.includes(key)) expect(output[key]).toEqual(expected[key]);
	});
});
