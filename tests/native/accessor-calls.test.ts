import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/accessor-calls.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-accessor-calls-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("class accessor calls", () => {
	it("probe for the hinted accessor and keep ordinary semantics for every other receiver", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "accessor-calls",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("resolves same-name getters from constructed, literal, super and static-initializer receivers", () => {
		const fixture = "tests/local/receiver-getters.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "receiver-getters",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	}, 600000);
	it("probes setters of constructed, inherited and this receivers outside loops", () => {
		const fixture = "tests/local/receiver-setters.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "receiver-setters",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	}, 600000);
	it("probes the shared getter names that dispatched getters carry into a loop", () => {
		const fixture = "tests/local/dispatched-getter-reads.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "dispatched-getter-reads",
			config: resolveBuildConfig({}),
			production: true,
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("keeps a getter loop's hoisted reads exact when the getter, receiver or captured record changes", () => {
		const fixture = "tests/local/getter-loop-invariants.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "getter-loop-invariants",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("keeps a getter loop exact when its helper's object-literal record or activation changes", () => {
		const fixture = "tests/local/getter-helper-literal-record.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "getter-helper-literal-record",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("enters the accessors that a site knows, until one of them, its receiver or a prototype changes", () => {
		const fixture = "tests/local/accessor-entries.cjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "accessor-entries",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("enters the own accessors of a site only as far as each object has them", () => {
		const fixture = "tests/local/own-accessor-halves.cjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "own-accessor-halves",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
});
