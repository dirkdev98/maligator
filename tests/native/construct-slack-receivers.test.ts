import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/construct-slack-receivers.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-construct-slack-receivers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("receivers whose fields arrive through calls during construction", () => {
	let expected: string;
	let binaries: Record<"compiled" | "interpreted", string>;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "construct-slack-receivers",
			outDir,
		});
		binaries = { compiled, interpreted };
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"keep Node's fields, prototypes and results under GC stress in %s mode",
		(mode) => {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binaries[mode], {
						env: { MAL_HOST_GC: "1", ...stress },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
			}
		},
	);

	it.each([
		["an apply-forwarding", "vectors", "compiled"],
		["an apply-forwarding", "vectors", "interpreted"],
		["a branching", "branching", "compiled"],
		["a branching", "branching", "interpreted"],
		["a derived", "declared", "compiled"],
		["a derived", "declared", "interpreted"],
		["a rewritten", "rewritten", "compiled"],
		["a rewritten", "rewritten", "interpreted"],
		["a caller-completed", "completed", "compiled"],
		["a caller-completed", "completed", "interpreted"],
	] as const)(
		"have room for the fields of %s constructor (%s, %s mode)",
		(_, construction, mode) => {
			const { constructed, growth } = growthOf(binaries[mode], construction);
			expect(constructed).toBeGreaterThan(1000);
			// Without a reservation every wide instance migrates its slots once.
			expect(growth).toBeLessThan(constructed / 8);
		},
	);

	it.each(["compiled", "interpreted"] as const)(
		"stay small when few instances get more fields (%s mode)",
		(mode) => {
			const { constructed, growth } = growthOf(binaries[mode], "rare");
			expect(growth).toBeGreaterThanOrEqual(constructed / 40);
		},
	);
});

/** How many instances a part of the fixture makes, and how many of them outgrow their cells. */
function growthOf(binary: string, construction: string) {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, invocation.args, {
		env: {
			...process.env,
			CONSTRUCT_SLACK_CASE: construction,
			MAL_HOST_GC: "1",
			MAL_GC_STATS: "1",
			MAL_GC_AT_EXIT: "1",
		},
		encoding: "utf8",
		timeout: 60_000,
	});
	expect(result.status, result.stderr).toBe(0);
	const constructed = Number(
		new RegExp(`^${construction} (\\d+) `, "m").exec(result.stdout)?.[1],
	);
	const growth = Number(result.stderr.match(/object_slot_grow_migrations=(\d+)/)?.[1]);
	return { constructed, growth };
}
