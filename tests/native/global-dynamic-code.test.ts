import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-global-dynamic-code-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// The product default: locked primordials and one realm, with the run-time compiler.
const config = resolveBuildConfig({ engine: { eval: true } });
const dynamicFixture = "tests/local/global-dynamic-code.mjs";

function expectNodeOutput(
	fixture: string,
	name: string,
	env: NodeJS.ProcessEnv = {},
): void {
	const pair = buildBackendPairFromOneProgramImage({ fixture, name, outDir, config });
	compareWithNode(fixture, pair, env);
}

function compareWithNode(
	fixture: string,
	pair: ReturnType<typeof buildBackendPairFromOneProgramImage>,
	env: NodeJS.ProcessEnv,
): void {
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary, { env })).toBe(expected);
		expect(
			runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 180_000 }),
		).toBe(expected);
	}
}

describe("run-time code and compiled source scopes", () => {
	let dynamicPair: ReturnType<typeof buildBackendPairFromOneProgramImage> | undefined;
	function buildDynamicFixture() {
		return (dynamicPair ??= buildBackendPairFromOneProgramImage({
			fixture: dynamicFixture,
			name: "global-dynamic-code",
			outDir,
			config,
		}));
	}
	it(
		"keeps mapped arguments attached to parameters across sloppy eval scopes",
		() =>
			expectNodeOutput(
				"tests/local/direct-eval-mapped-arguments.cjs",
				"direct-eval-mapped-arguments",
			),
		scaledNativeRunTimeoutMs(600_000, STRESS_ENV),
	);
	it(
		"runs a strict CommonJS function's direct eval",
		() =>
			expectNodeOutput(
				"tests/local/direct-eval-strict-function.cjs",
				"direct-eval-strict-function",
			),
		scaledNativeRunTimeoutMs(600_000, STRESS_ENV),
	);
	it(
		"sees only the global object and the values the program hands it",
		() => compareWithNode(dynamicFixture, buildDynamicFixture(), {}),
		scaledNativeRunTimeoutMs(600_000, STRESS_ENV),
	);

	it(
		"requires function constructor parameters and bodies to be valid on their own",
		() =>
			compareWithNode(dynamicFixture, buildDynamicFixture(), {
				MAL_FIXTURE_DYNAMIC_FUNCTION_BOUNDARIES: "1",
			}),
		scaledNativeRunTimeoutMs(600_000, STRESS_ENV),
	);

	it(
		"reads and writes the locals, captures and private fields a direct eval names",
		() => expectNodeOutput("tests/local/direct-eval-module.mjs", "direct-eval-module"),
		scaledNativeRunTimeoutMs(600_000, STRESS_ENV),
	);

	it(
		"lets each direct eval reach its own scopes",
		() => expectNodeOutput("tests/local/direct-eval-scope/main.mjs", "direct-eval-scope"),
		scaledNativeRunTimeoutMs(600_000, STRESS_ENV),
	);

	it(
		"lets sloppy CommonJS eval reach its wrapper bindings",
		() => expectNodeOutput("tests/local/direct-eval-cjs/main.cjs", "direct-eval-cjs"),
		scaledNativeRunTimeoutMs(600_000, STRESS_ENV),
	);
});
