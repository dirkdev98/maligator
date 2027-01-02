import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/array-learned-room.js";

describe("the arrays that a place makes after its first ones", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-array-learned-room-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let binary: string;

	beforeAll(() => {
		binary = buildNativeBinary({ fixture, name: "array-learned-room", outDir });
	}, 300_000);

	const allocated = (scenario: string) => {
		const { executable, args } = resolveHarnessExecutionInvocation(binary);
		const { status, stderr } = spawnSync(executable, args, {
			env: {
				...process.env,
				ARRAYS: scenario,
				MAL_HOST_GC: "1",
				MAL_GC_STATS: "1",
				MAL_GC_AT_EXIT: "1",
			},
			encoding: "utf8",
			timeout: 60_000,
		});
		expect(status, stderr).toBe(0);
		return Number(/\ballocated_bytes=(\d+)/.exec(stderr)?.[1]);
	};

	it.each([
		["with a heap that is checked at each collection", { MAL_GC_VERIFY: "1" }],
		["with frequent major collections", { MAL_GC_VERIFY: "1", MAL_GC_MAJOR_EVERY: "1" }],
		["under GC stress", STRESS_ENV],
	])("have the same elements as in Node %s", (_, env) => {
		const actual = runToStdout(binary, {
			env: { MAL_HOST_GC: "1", ...env },
			timeoutMs: 60_000,
		});
		expect(actual).toBe(nodeReferenceOutput([fixture]));
	});

	it.each([
		["with ten elements", "with ten elements at once"],
		["that lose their end in a copy and grow again", "that are whole copies"],
		["with two elements after a dozen of fourteen", "with two elements"],
	])("take as much memory %s as %s", (scenario, usual) => {
		expect(allocated(scenario)).toBeLessThan(1.1 * allocated(usual));
	});
});
