import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/promise-all-fixed.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-promise-all-fixed-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Promise combinators with a fixed input literal", () => {
	const binaries = { locked: [] as Array<string>, mutable: [] as Array<string> };
	beforeAll(() => {
		for (const primordials of ["locked", "mutable"] as const) {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				outDir,
				name: `promise-all-fixed-${primordials}`,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			binaries[primordials] = [pair.compiled, pair.interpreted];
		}
	});

	it.each([
		[
			"retains inputs through settlement before destructuring in literal order",
			"ordered",
			false,
		],
		["assimilates a thenable through the ordinary Promise.all call", "thenable", false],
		["iterates the rebuilt array with a replacement iterator", "iterator", true],
		[
			"passes an ordinary array and Promise receiver to a replacement method",
			"patched",
			true,
		],
		["calls the method captured before evaluating the array elements", "capture", true],
		["settles race with the first promise to settle", "race-pending", false],
		["lets the first queued rejection win race", "race-rejection", false],
		["leaves a race of no promises pending", "race-empty", false],
		["assimilates a thenable on the race fallback", "race-thenable", false],
		["calls the captured race after evaluating one input", "race-capture-one", true],
		["calls the captured race after evaluating two inputs", "race-capture-two", true],
		["uses the iterator installed by a race input", "race-iterator", true],
		["observes hooks enabled during race input evaluation", "race-argument-hooks", false],
		["observes hooks enabled after race reaction registration", "race-late-hooks", false],
	] as const)("%s", (_description, scenario, patchesPrimordials) => {
		const env = { MAL_TEST_FIXED_ALL: scenario };
		const oracle = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		const modes = patchesPrimordials
			? (["mutable"] as const)
			: (["mutable", "locked"] as const);
		for (const mode of modes) {
			for (const binary of binaries[mode]) {
				expect(runToStdout(binary, { env })).toBe(oracle);
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(oracle);
			}
		}
	});
});
