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

const fixture = "tests/local/literal-room.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-literal-room-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("objects that other code gives more fields", () => {
	let binaries: Record<"compiled" | "interpreted", string>;

	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "literal-room",
			outDir,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"are the same as in Node, also under GC stress (%s mode)",
		(mode) => {
			const expected = nodeReferenceOutput([fixture]);
			for (const stress of [{}, STRESS_ENV]) {
				const env = { MAL_HOST_GC: "1", ...stress };
				expect(runToStdout(binaries[mode], { env, timeoutMs: 60_000 })).toBe(expected);
			}
		},
	);

	it.each([
		["options", "compiled"],
		["options", "interpreted"],
		["records", "compiled"],
		["records", "interpreted"],
		["created", "compiled"],
	] as const)(
		"stay in their cells once the first ones needed room (%s, %s mode)",
		(part, mode) => {
			const { made, outgrown } = outgrownOf(binaries[mode], part);
			expect(outgrown).toBeLessThan(made / 8);
		},
	);

	it("get no room for what few of them need", () => {
		const { made, outgrown } = outgrownOf(binaries.compiled, "rare");
		expect(outgrown).toBeGreaterThanOrEqual(made / 40);
	});
});

/** How many objects a part of the fixture makes, and how many of them outgrow their cells. */
function outgrownOf(binary: string, part: string) {
	const { executable, args } = resolveHarnessExecutionInvocation(binary);
	const { status, stdout, stderr } = spawnSync(executable, args, {
		env: {
			...process.env,
			LITERAL_ROOM_CASE: part,
			MAL_HOST_GC: "1",
			MAL_GC_STATS: "1",
			MAL_GC_AT_EXIT: "1",
		},
		encoding: "utf8",
		timeout: 60_000,
	});
	expect(status, stderr).toBe(0);
	return {
		made: Number(new RegExp(`^${part} (\\d+) `, "m").exec(stdout)?.[1]),
		outgrown: Number(/object_slot_grow_migrations=(\d+)/.exec(stderr)?.[1]),
	};
}
