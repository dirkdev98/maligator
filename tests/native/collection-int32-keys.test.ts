import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/collection-int32-keys.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-collection-int32-keys-"));

const tag = "collection-int32-keys";
function lookupsPerTable(stdout: string): number {
	const count = Number(stdout.match(/^lookups per table: (\d+)$/m)?.[1]);
	expect(Number.isSafeInteger(count), stdout).toBe(true);
	expect(count, stdout).toBeGreaterThan(0);
	return count;
}

function storageLookups(stderr: string, prefix: string): number {
	const line = stderr.split("\n").find((candidate) => candidate.startsWith(prefix)) ?? "";
	return Number(line.match(/(?:^|\s)int32_lookups=([0-9]+)/)?.[1] ?? -1);
}

describe("Map and Set lookups of int32 keys", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "collection-int32-keys",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
	}, 600_000);

	it("keep SameValueZero, widening, deletion and insertion order", () => {
		for (const binary of [compiled, interpreted])
			assertPassLine(runToStdout(binary), tag);
	});

	it("survive GC stress", () => {
		for (const binary of [compiled, interpreted])
			assertPassLine(runToStdout(binary, { env: STRESS_ENV }), tag);
	});

	it("compare numeric queries in mixed inline tables by their canonical bits", () => {
		const result = spawnSync(compiled, [], {
			env: { ...process.env, MAL_PERF_STATS: "1", MAL_PERF_CONTROL: "1" },
			encoding: "utf8",
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(nodeReferenceOutput([fixture]));
		const misses = result.stderr.match(/\bkey_non_string_misses=(\d+)/);
		expect(misses).not.toBeNull();
		expect(Number(misses![1])).toBeLessThan(lookupsPerTable(result.stdout));
	});

	it("probe int32 storage directly for int32 keys", () => {
		const result = spawnSync(compiled, [], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf-8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		assertPassLine(result.stdout, tag);
		const rounds = lookupsPerTable(result.stdout);
		// On the hashed int32 tables alone, each lookup round makes two Map gets, a has and
		// a set, and a Set has and add.
		expect(storageLookups(result.stderr, "[perf-map-storage]")).toBeGreaterThanOrEqual(
			4 * rounds,
		);
		expect(storageLookups(result.stderr, "[perf-set-storage]")).toBeGreaterThanOrEqual(
			2 * rounds,
		);
	});
});
