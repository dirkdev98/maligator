import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";

const expected = ["record-result-entries PASS"];

describe("record result entries", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-record-results-"));
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/record-result-entries.mjs",
			name: "record-result-entries",
			mainFile: HOST_MAIN,
			// Calls stay exact only without eval; realms keep the callee-realm materializer honest.
			config: resolveBuildConfig({ engine: { realms: true } }),
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
	});

	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("creates a record object only where an observer needs it", () => {
		const result = spawnSync(compiled, [], {
			encoding: "utf8",
			env: { ...process.env, MAL_PERF_STATS: "1" },
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		const counter = (name: string) =>
			Number(new RegExp(`${name}=(\\d+)`).exec(result.stderr)?.[1] ?? -1);
		expectMissingOptimization("skip results the caller does not consume", () => {
			expect(counter("direct_entry_hits")).toBeGreaterThan(0);
			// Eleven observed tokens, the returned and the thrown token, three handed-on records,
			// two observed union records, sixteen records a callee keeps, which its caller then
			// shares, twenty records pushed in pairs, one rejected context literal, four kept
			// spans, one position charCodeAt coerces and one kept integer record. Other values
			// and records passed to record parameters never create one.
			expect(counter("record_materializations")).toBe(61);
		});
	});

	for (const [backend, binary] of [
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)
		it(`${backend} keeps record identity, exceptions and heap fields under GC stress`, () => {
			assertExactLines(
				runToStdout(binary(), { env: { MAL_HOST_GC: "1", ...STRESS_ENV } }),
				expected,
			);
		});
});
