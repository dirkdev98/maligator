import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-fs-mkdtemp.mjs";
const referenceRoot = mkdtempSync(path.join(tmpdir(), "mal-mkdtemp-reference-"));
const fixtureEnv = { MAL_MKDTEMP_ROOT: referenceRoot };
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture], {
		env: { ...process.env, ...fixtureEnv },
	}).trim();
});
afterAll(() => rmSync(referenceRoot, { recursive: true, force: true }));

it.each([
	{ label: "default", config: undefined },
	{
		label: "eval and realms disabled",
		config: resolveBuildConfig({
			engine: { eval: false, realms: false },
		}),
	},
])(
	"creates temporary directories with Node encodings, option effects, callback timing, and async branding ($label)",
	({ config }) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-mkdtemp-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				config,
				name: "node-fs-mkdtemp",
				outDir: directory,
				mainFile: HOST_MAIN,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				for (const env of [{}, STRESS_ENV]) {
					expect(runToStdout(binary, { env: { ...env, ...fixtureEnv } }).trim()).toBe(
						expected,
					);
				}
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
