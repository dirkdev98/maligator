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
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
import {
	buildGuardPair,
	expectGuardNodeParity,
	guardFixture,
} from "../helpers/primordial-binding-guards.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-primordial-binding-guards-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const evalFixture = "tests/local/primordial-binding-guards-eval.mjs";

const runtimeCodeCases = [
	"eval-let",
	"eval-var",
	"eval-function",
	"sloppy-assign",
	"with-statement",
	"script-let",
] as const;

describe("global primordial calls behind the primordial-bindings guard", () => {
	describe("with untouched bindings", () => {
		let locked: BackendPairResult;
		beforeAll(() => {
			locked = buildGuardPair(
				outDir,
				"guards-locked",
				guardFixture,
				resolveBuildConfig({}),
			);
		});

		it("matches Node with locked primordials", () => {
			expectGuardNodeParity(locked, guardFixture, "intact");
		});
	});

	describe.each([false, true])("rebound by run-time code with realms=%s", (realms) => {
		let pair: BackendPairResult;
		beforeAll(() => {
			pair = buildGuardPair(
				outDir,
				"guards-runtime-code",
				evalFixture,
				resolveBuildConfig({
					engine: { primordials: "mutable", eval: true, realms },
				}),
			);
		});
		for (const mode of runtimeCodeCases)
			it(`observes the ${mode} case like Node`, () =>
				expectGuardNodeParity(pair, evalFixture, mode));
	});
});

describe("pure namespace calls in the executing realm", () => {
	let pair: BackendPairResult;
	let boundaries: BackendPairResult;
	const pilot = "tests/local/realm-namespace-pilot.mjs";
	beforeAll(() => {
		pair = buildGuardPair(
			outDir,
			"realm-namespace-pilot",
			pilot,
			resolveBuildConfig({
				engine: { primordials: "mutable", realms: true },
			}),
		);
		boundaries = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/realm-namespace-boundaries.js",
			entryGoal: "script",
			entryStrict: false,
			mainFile: "tests/fixtures/realm-namespace-boundaries/main.c",
			name: "realm-namespace-boundaries",
			outDir,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", realms: true, eval: false },
			}),
		});
	});
	it.each([
		"intact",
		"object",
		"mathReentry",
		"numberReentry",
		"extraArgument",
		"globalMath",
		"globalNumber",
		"method",
		"lexical",
		"shadow",
		"throw",
	])("preserves %s observations", (scenario) => {
		const env = { REALM_NAMESPACE_CASE: scenario };
		const expected = nodeReferenceOutput([pilot], { env: { ...process.env, ...env } });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env })).toBe(expected);
			expect(runToStdout(binary, { env: { ...STRESS_ENV, ...env } })).toBe(expected);
		}
	});
	it("uses owned foreign namespaces and their error prototypes after mutation", () => {
		for (const binary of [boundaries.compiled, boundaries.interpreted])
			expect(runToStdout(binary, { env: { ...STRESS_ENV } })).toBe(
				"realm-namespace-boundaries PASS\n",
			);
	});
});
