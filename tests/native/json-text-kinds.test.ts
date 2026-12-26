import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/json-text-kinds.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-json-text-kinds-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const environment = { ...process.env, MAL_PERF_STATS: "1" };

describe("JSON text across Latin-1, BMP, astral and unpaired code units", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "json-text-kinds",
			environment,
		});
	});

	it("stringifies escape edges, unpaired surrogates, replacers, toJSON and spacing like Node", () => {
		const env = { JSON_TEXT_CASE: "stringify" };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		const invocation = resolveHarnessExecutionInvocation(pair.compiled);
		const staged = spawnSync(invocation.executable, invocation.args, {
			env: { ...environment, ...env },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(undefined, { ...environment, ...env }),
		});
		if (staged.error !== undefined) throw staged.error;
		expect(staged.status, staged.stderr).toBe(0);
		expect(staged.stdout).toBe(expected);
		// Small records take the staged flat-record path; the rest exercise its fallbacks.
		expect(Number(/\bflat_records=(\d+)/.exec(staged.stderr)?.[1])).toBeGreaterThan(0);
		expect(runToStdout(pair.interpreted, { env })).toBe(expected);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		}
	});
});
