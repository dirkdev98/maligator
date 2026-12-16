import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/promise-all-fixed.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-promise-all-fixed-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Promise.all with a fixed input literal", () => {
	let locked: string;
	let mutable: string;
	beforeAll(() => {
		locked = buildNativeBinary({
			fixture,
			outDir,
			name: "promise-all-fixed-locked",
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
			compiled: true,
		});
		mutable = buildNativeBinary({
			fixture,
			outDir,
			name: "promise-all-fixed-mutable",
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			compiled: true,
		});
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
	] as const)("%s", (_description, scenario, patchesPrimordials) => {
		const env = { ...process.env, ...STRESS_ENV, MAL_TEST_FIXED_ALL: scenario };
		const oracle = nodeReferenceOutput([fixture], { env });
		expect(runToStdout(mutable, { env })).toBe(oracle);
		if (!patchesPrimordials) expect(runToStdout(locked, { env })).toBe(oracle);
	});
});
