import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/table-names-to-shape.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-table-names-to-shape-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("an object that got to a table and is read by names of the source", () => {
	let expected: string;
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "table-names-to-shape",
			outDir,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"keeps its behavior in %s code",
		(backend) => {
			expect(runToStdout(binaries[backend])).toBe(expected);
			expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toBe(expected);
		},
	);

	it("answers most reads without its table", () => {
		const instrumented = buildNativeBinary({
			fixture,
			name: "table-names-to-shape-perf",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const { stdout, stderr } = spawnSync(instrumented, [], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: 60_000,
		});
		expect(stdout).toBe(expected);
		const reads = Number(stderr.match(/load_own_table_hits=(\d+)/)?.[1]);
		// One object has an accessor, which keeps its names in the table for 1,000 reads, and
		// one has more names than a shape holds.
		expect(reads).toBeLessThan(3000);
	});
});
