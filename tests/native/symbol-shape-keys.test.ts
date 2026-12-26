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

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-symbol-shape-keys-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function field(line: string, name: string): number {
	const value = line.match(new RegExp(`(?:^|\\s)${name}=([0-9]+)(?=\\s|$)`))?.[1];
	if (value === undefined) throw new Error(`Missing or invalid ${name} in ${line}`);
	return Number(value);
}

function inlineCacheStats(binary: string, requests: number): string {
	const result = spawnSync(binary, [String(requests)], {
		env: { ...process.env, MAL_PERF_STATS: "1" },
		encoding: "utf-8",
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
	assertResultPass(result.stdout);
	const line = result.stderr
		.split("\n")
		.find((candidate) => candidate.startsWith("[perf-ic-stats]"));
	expect(line).toBeDefined();
	return line ?? "";
}

describe("public symbol keys in shapes", () => {
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/symbol-shape-keys.js",
			name: "symbol-shape-keys",
			mainFile: HOST_MAIN,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`keeps own-keys order and property semantics in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			assertResultPass(runToStdout(binary));
			assertResultPass(runToStdout(binary, { env: STRESS_ENV }));
		});
	}

	it("serves a per-request symbol tag from the site caches", () => {
		// Each request saves, sets, reads and restores its tag: five stores and three
		// loads, which all take the complete keyed path when the tag lives in an
		// overflow table. The fixture's other sections take that path on purpose, so
		// only what the requests add counts.
		const requests = 20_000;
		const idle = inlineCacheStats(compiled, 0);
		const busy = inlineCacheStats(compiled, requests);
		for (const counter of ["store_plain_generic", "load_plain_generic"]) {
			expect(field(busy, counter) - field(idle, counter)).toBeLessThan(0.25 * requests);
		}
	});
});
