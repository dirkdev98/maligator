import { mkdtempSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	buildsEvalFixtures,
	HOST_MAIN,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-primordials-locked-"));
const config = resolveBuildConfig({
	engine: {
		primordials: "locked",
		eval: true,
		realms: true,
		regexp: true,
		temporal: true,
		intl: { enabled: true },
	},
});

describe("engine.primordials: locked", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/primordials-locked.js",
			name: "primordials-locked-compiled",
			mainFile: HOST_MAIN,
			outDir,
			config,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/primordials-locked.js",
			name: "primordials-locked-interpreted",
			compiled: false,
			mainFile: HOST_MAIN,
			outDir,
			config,
		});
	});

	it("enforces the same contract in compiled and interpreted code", () => {
		assertResultPass(runToStdout(compiled));
		assertResultPass(runToStdout(interpreted));
	});

	it(
		"holds under GC stress",
		() => {
			assertResultPass(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 180_000 }));
			assertResultPass(runToStdout(interpreted, { env: STRESS_ENV, timeoutMs: 180_000 }));
		},
		scaledNativeRunTimeoutMs(360_000, STRESS_ENV) + 10_000,
	);
});

const additions = "tests/local/locked-additions.js";
const refusals = "tests/local/locked-refusals.js";
const worlds = "tests/local/locked-additions-worlds.mjs";

function runBoth(pair: BackendPairResult, env?: NodeJS.ProcessEnv): Array<string> {
	return [pair.compiled, pair.interpreted].map((binary) =>
		runToStdout(binary, { env, timeoutMs: 60_000 }),
	);
}

describe.each(["strict", "sloppy"] as const)(
	"a %s script on locked built-ins",
	(mode) => {
		const buildScript = (fixture: string) =>
			buildBackendPairFromOneProgramImage({
				fixture,
				name: `${path.basename(fixture, ".js")}-${mode}`,
				entryGoal: "script",
				entryStrict: mode === "strict",
				outDir,
				config: resolveBuildConfig({}),
			});

		it(
			"adds, changes and removes properties as in Node",
			() => {
				const directive = mode === "strict" ? '"use strict";' : "";
				const expected = nodeReferenceOutput([
					"-e",
					"require('node:vm').runInThisContext(process.argv[1])",
					directive + readFileSync(additions, "utf8"),
				]);
				const pair = buildScript(additions);
				expect(runBoth(pair)).toEqual([expected, expected]);
				expect(runBoth(pair, STRESS_ENV)).toEqual([expected, expected]);
			},
			scaledNativeRunTimeoutMs(120_000, STRESS_ENV),
		);

		it(
			"names each change that the lock refuses",
			() => {
				const pair = buildScript(refusals);
				const [compiled, interpreted] = runBoth(pair);
				expect(compiled).toBe(readFileSync("tests/local/locked-refusals.txt", "utf8"));
				expect(interpreted).toBe(compiled);
				expect(runBoth(pair, STRESS_ENV)).toEqual([compiled, compiled]);
			},
			scaledNativeRunTimeoutMs(120_000, STRESS_ENV),
		);
	},
);

it.runIf(buildsEvalFixtures())(
	"code compiled at run time meets the same lock",
	() => {
		const evaluator = buildNativeBinary({
			fixture: "tests/local/eval-script.cjs",
			name: "locked-additions-eval",
			outDir,
			config: resolveBuildConfig({ engine: { eval: true } }),
		});
		const evaluate = (fixture: string) =>
			runToStdout(evaluator, { env: { EVAL_SCRIPT: fixture }, timeoutMs: 60_000 });
		expect(evaluate(additions)).toBe(
			nodeReferenceOutput(["tests/local/eval-script.cjs"], {
				env: { ...process.env, EVAL_SCRIPT: additions },
			}),
		);
		expect(evaluate(refusals)).toBe(
			readFileSync("tests/local/locked-refusals.txt", "utf8"),
		);
	},
	240_000,
);

describe("additions to locked built-ins across realms and isolates", () => {
	it.runIf(buildsEvalFixtures())(
		"show where Node shows them",
		() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture: worlds,
				name: "locked-additions-worlds",
				outDir,
				config: resolveBuildConfig({ engine: { eval: true } }),
			});
			const expected = nodeReferenceOutput([worlds]);
			expect(runBoth(pair)).toEqual([expected, expected]);
		},
		240_000,
	);
});
