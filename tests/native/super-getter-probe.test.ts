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

const fixture = "tests/local/super-getter-exact-probe.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-super-getter-probe-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("super getters", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "super-getter-probe",
			outDir,
		}));
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it("call the current super getter as the base's accessor is redefined, removed and reparented", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	});
});

it("reads super getters through the current prototype of class, static and literal homes", () => {
	const fixture = "tests/local/super-getter-home-probe.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "super-getter-home-probe",
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	}
}, 600_000);

it("calls super methods across receiver writes and observes prototype changes", () => {
	const fixture = "tests/local/super-method-cache.mjs";
	const env = {
		...process.env,
		SUPER_METHOD_ROUNDS: "97",
	};
	const expected = nodeReferenceOutput([fixture], { env });
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "super-method-cache",
		outDir,
		production: true,
		config: resolveBuildConfig({}),
	});
	for (const binary of [pair.compiled, pair.interpreted])
		for (const stress of [{}, STRESS_ENV])
			expect(runToStdout(binary, { env: { ...env, ...stress } })).toBe(expected);
}, 600_000);
