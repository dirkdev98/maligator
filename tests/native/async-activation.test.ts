import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/async-activation.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-async-activation-"));
const binaries: Array<string> = [];
const mutableBinaries: Array<string> = [];
let expected: string;
let mutableExpected: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	for (const primordials of ["locked", "mutable"] as const) {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: `async-activation-${primordials}`,
			mainFile: HOST_MAIN,
			outDir,
			config: resolveBuildConfig({ engine: { primordials } }),
		});
		binaries.push(pair.compiled, pair.interpreted);
	}
	const mutableFixture = "tests/local/async-activation-mutable.mjs";
	mutableExpected = nodeReferenceOutput([mutableFixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture: mutableFixture,
		name: "async-activation-mutations",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({
			engine: { primordials: "mutable" },
		}),
	});
	mutableBinaries.push(pair.compiled, pair.interpreted);
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("preserves completion and microtask ordering before and after the first suspension", () => {
	for (const binary of binaries) expect(runToStdout(binary)).toBe(expected);
});

it("retains lazy activations and inline or pooled snapshots through collections", () => {
	for (const binary of binaries)
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
			expected,
		);
});

it("observes constructor getters and replacement resolve methods during await", () => {
	for (const binary of mutableBinaries) {
		expect(runToStdout(binary)).toBe(mutableExpected);
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
			mutableExpected,
		);
	}
});

it("releases a pending activation's receiver once no resume reads `this`", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/async-receiver-lifetime.mjs",
		name: "async-receiver-lifetime",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({ engine: { eval: true } }),
		// Conservative roots scan a suspended generator's whole fiber stack, where a C
		// frame can still hold the receiver depending on the compiler's layout.
		nativeStackRoots: "precise",
	});
	const lifetimes = [
		"ignores this: released ignored",
		"reads this before await: released label",
		"reads this: retained label",
		"reads this in arrow: retained label",
		"reads this in eval: retained label",
		"reads this in catch: retained label",
		"reads this through super: retained super",
		"generator ignores this: released ignored",
		"generator reads this: retained label",
	];
	for (const env of [{}, STRESS_ENV])
		expect(runToStdout(binary, { env: { ...env, MAL_HOST_GC: "1" } })).toBe(
			`${lifetimes.join("\n")}\n`,
		);
});
