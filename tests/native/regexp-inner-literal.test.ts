import { execFileSync } from "node:child_process";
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

const fixture = "tests/local/regexp-inner-literal.mjs";
const expected = JSON.parse(
	execFileSync(process.execPath, [fixture], { encoding: "utf8" }),
) as Record<string, unknown>;
// Every case runs once per backend; GC stress samples them to stay within the run timeout.
const stressSample = { ...STRESS_ENV, REGEXP_INNER_LITERAL_STRIDE: "13" };
describe("RegExp inner-literal start scanning", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-inner-literal-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	const outputs: Array<Record<string, unknown>> = [];
	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "regexp-inner-literal",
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
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of sanitized ? [{}] : [{}, stressSample])
				outputs.push(JSON.parse(runToStdout(binary, { env })) as Record<string, unknown>);
	});
	it("runs every case", () => {
		expect(Object.keys(outputs[0]!)).toEqual(Object.keys(expected));
	});
	it.each(Object.keys(expected))("preserves %s", (key) => {
		for (const output of outputs)
			if (key in output) expect(output[key]).toEqual(expected[key]);
	});
});
