import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";

const fixture = "tests/local/function-own-slot-cache.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-function-own-slot-cache-"));
const expected = "function-own-slot-cache PASS\n";

function field(line: string, name: string): number {
	const match = line.match(new RegExp(`(?:^|\\s)${name}=(\\d+)(?:\\s|$)`));
	if (match === null) throw new Error(`missing numeric counter ${name}: ${line}`);
	return Number(match[1]);
}

describe("function own-slot property cache", () => {
	let compiled: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture,
			name: "function-own-slot-cache",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
	});

	it("preserves callable property semantics under mutation and GC stress", () => {
		expect(
			runToStdout(compiled, {
				env: { MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	});

	it("reads a function's own properties without repeating the general lookup", () => {
		// The steady loops make 10,000 such reads; a site that kept missing would show them here.
		expect(field(icStats(), "load_fallbacks")).toBeLessThan(1_000);
	});

	function icStats(): string {
		const result = spawnSync(compiled, [], {
			env: { ...process.env, MAL_HOST_GC: "1", MAL_PERF_STATS: "1" },
			encoding: "utf-8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toBe(expected);
		const line = result.stderr
			.split("\n")
			.find((candidate) => candidate.startsWith("[perf-ic-stats]"));
		expect(line).toBeDefined();
		return line ?? "";
	}
});
