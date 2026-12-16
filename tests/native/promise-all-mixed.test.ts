import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/promise-all-mixed.mjs";
const hookFixture = "tests/local/promise-all-hooks.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-promise-all-mixed-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Promise.all with mixed inputs", () => {
	let binary: string;
	let hooks: string;
	beforeAll(() => {
		const config = resolveBuildConfig({ engine: { primordials: "mutable" } });
		binary = buildNativeBinary({
			fixture,
			outDir,
			name: "promise-all-mixed",
			config,
			compiled: true,
		});
		hooks = buildNativeBinary({
			fixture: hookFixture,
			outDir,
			name: "promise-all-hooks",
			config,
			compiled: true,
		});
	});

	it.each([
		[
			"fulfills primitives in input order and resumes after queued microtasks",
			"fulfilled",
		],
		["waits for a pending promise alongside primitives", "pending"],
		["rejects in reaction order when two input promises reject", "rejected"],
		["observes a thenable's getter before its assimilation job", "thenable"],
		["calls then on a promise subclass", "subclass"],
		["passes each input through the replacement resolve method", "patch-resolve"],
		["calls the replacement then method for wrapped primitives", "patch-then"],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, ...STRESS_ENV, MAL_TEST_PROMISE_ALL: scenario };
		expect(runToStdout(binary, { env })).toBe(nodeReferenceOutput([fixture], { env }));
	});

	it.each([
		["reports promise initialization to enabled async hooks", "promise-init"],
		["reports queued reactions to async hooks enabled after the call", "late-hooks"],
		["settles typed reaction promises exposed to late hooks", "late-typed-hooks"],
		["settles generic reaction promises exposed to late hooks", "late-generic-hooks"],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, ...STRESS_ENV, MAL_TEST_PROMISE_ALL: scenario };
		expect(runToStdout(hooks, { env })).toBe(nodeReferenceOutput([hookFixture], { env }));
	});
});
