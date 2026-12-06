import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN } from "../../src/test-harness.ts";

const fixture = "tests/local/node-inspect-option-names.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-inspect-option-names-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function intrinsicNameCalls(stderr: string, name: string): number {
	const line = stderr
		.split("\n")
		.find((candidate) => candidate.startsWith(`[perf-intrinsic-name] name=${name} `));
	return Number(line?.match(/calls=([0-9]+)/)?.[1] ?? 0);
}

describe("util.inspect default options", () => {
	let binary: string;

	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "node-inspect-option-names",
			mainFile: HOST_MAIN,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
	}, 600_000);

	it("reads the default options without resolving their names on every call", () => {
		const result = spawnSync(binary, [], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf-8",
		});
		expect(result.status, result.stderr).toBe(0);
		const calls = Number(result.stdout.match(/inspect-calls=([0-9]+)/)?.[1]);
		expect(calls).toBeGreaterThan(0);
		expect(result.stdout).toContain(`last=${JSON.stringify("caf\xe9 it's")}`);
		for (const option of [
			"showHidden",
			"depth",
			"maxStringLength",
			"breakLength",
			"compact",
		]) {
			expect(intrinsicNameCalls(result.stderr, option), option).toBeLessThan(calls / 10);
		}
	});
});
