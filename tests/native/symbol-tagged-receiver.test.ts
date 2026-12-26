import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-symbol-tagged-receiver-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function field(line: string, name: string): number {
	const value = line.match(new RegExp(`(?:^|\\s)${name}=([0-9]+)(?=\\s|$)`))?.[1];
	if (value === undefined) throw new Error(`Missing or invalid ${name} in ${line}`);
	return Number(value);
}

describe("receivers tagged with a public symbol", () => {
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/symbol-tagged-receiver.js",
			name: "symbol-tagged-receiver",
			mainFile: HOST_MAIN,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`preserves property order and mutation semantics in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			assertResultPass(runToStdout(binary));
			assertResultPass(runToStdout(binary, { env: STRESS_ENV }));
		});
	}

	it("keeps string stores and inherited loads after the tag on their site caches", () => {
		const result = spawnSync(compiled, [], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf-8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		assertResultPass(result.stdout);
		const line = result.stderr
			.split("\n")
			.find((candidate) => candidate.startsWith("[perf-ic-stats]"));
		expect(line).toBeDefined();
		// Each of the fixture's 20,000 requests stores and loads its tag twice through
		// the generic keyed path. The three string stores and the inherited getter and
		// method loads after the tag must hit their site caches; when a symbol-only
		// overflow table pushes them off, both counts reach five per request.
		const requests = 20_000;
		expect(field(line ?? "", "store_fallbacks")).toBeLessThan(2.5 * requests);
		expect(field(line ?? "", "load_fallbacks")).toBeLessThan(2.5 * requests);
	});
});
