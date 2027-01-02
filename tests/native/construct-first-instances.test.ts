import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/construct-first-instances.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-construct-first-instances-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** A counter of the collector at the end of a run. */
function counter(binary: string, name: string, variables: Record<string, string>) {
	const { executable, args } = resolveHarnessExecutionInvocation(binary);
	const { status, stderr } = spawnSync(executable, args, {
		env: {
			...process.env,
			...variables,
			MAL_HOST_GC: "1",
			MAL_GC_STATS: "1",
			MAL_GC_AT_EXIT: "1",
		},
		encoding: "utf8",
		timeout: 60_000,
	});
	expect(status, stderr).toBe(0);
	const count = new RegExp(`\\b${name}=(\\d+)`).exec(stderr)?.[1];
	expect(count).toBeDefined();
	return Number(count);
}

/** How many objects outgrow their cells in a run that makes `instances` of each class. */
const outgrown = (binary: string, instances: number) =>
	counter(binary, "object_slot_grow_migrations", { FIRST_INSTANCES: String(instances) });

describe("the first instances of a class that get fields after their construction", () => {
	let binaries: Record<"compiled" | "interpreted", string>;

	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "construct-first-instances",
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
		[1, "compiled"],
		[1, "interpreted"],
		[20, "compiled"],
		[20, "interpreted"],
	] as const)("stay in their cells (%i of them, %s mode)", (instances, mode) => {
		expect(outgrown(binaries[mode], instances)).toBe(outgrown(binaries[mode], 0));
	});
});

describe("the instances of a class after the first", () => {
	let binaries: Record<"compiled" | "interpreted", string>;
	const allocated = (mode: keyof typeof binaries, scenario: string) =>
		counter(binaries[mode], "allocated_bytes", { LATER_INSTANCES: scenario });

	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/construct-later-instances.js",
			name: "construct-later-instances",
			outDir,
		});
	}, 600_000);

	it.each([
		["one of the first needed far more", "one of them large", "alike"],
		["Reflect.construct names a derived class", "of a derived class", "of the class"],
		[
			"the prototype doesn't name the constructor",
			"of a constructor that its prototype doesn't name",
			"of a constructor",
		],
	] as const)("take no more memory when %s", (_, scenario, usual) => {
		for (const mode of ["compiled", "interpreted"] as const)
			expect(allocated(mode, scenario), mode).toBeLessThan(1.1 * allocated(mode, usual));
	});
});
