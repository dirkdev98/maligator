import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-realm-clock-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const fixture = "tests/local/realm-clock.mjs";
let pair: BackendPairResult;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "realm-clock",
		outDir,
		mainFile: HOST_MAIN,
		config: resolveBuildConfig({
			engine: { primordials: "mutable", realms: true, eval: false },
		}),
	});
});
describe("clock reads in the executing realm", () => {
	it("returns current timestamps from intact namespaces", () => {
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const stress of [{}, STRESS_ENV]) {
				const start = Date.now();
				const output = runToStdout(binary, {
					env: { ...stress, REALM_CLOCK_CASE: "intact" },
				});
				const end = Date.now();
				const timestamps = JSON.parse(output) as Array<number>;
				expect(timestamps).toHaveLength(3);
				for (const timestamp of timestamps) {
					expect(Number.isInteger(timestamp)).toBe(true);
					expect(timestamp).toBeGreaterThanOrEqual(start);
					expect(timestamp).toBeLessThanOrEqual(end);
				}
			}
		}
	});

	it.each([
		["ignores argument values without coercing them", "ignored-value"],
		["observes replaced methods and every repeated call", "method"],
		["observes a replaced global namespace", "global"],
		["observes a method accessor", "accessor"],
		["retains the captured callee across argument mutation", "captured"],
		["propagates argument throws before calling the clock", "argument-throw"],
		["retains a shadowing parameter", "shadow"],
		["retains a lexical namespace", "lexical"],
	])("%s", (_behavior, mode) => {
		const env = { REALM_CLOCK_CASE: mode };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		for (const binary of [pair.compiled, pair.interpreted])
			for (const stress of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env: { ...env, ...stress } })).toBe(expected);
	});
});
