import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-private-fields-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	[
		"loops see the private fields that they, constructors and resumed readers add or change",
		"private-field-loops",
	],
	[
		"element accesses through private fields keep the checks for holes, accessors, sparse storage and freezing",
		"private-field-arrays",
	],
	[
		"only an object that its class gave a private field has it, and nothing else shows it",
		"private-field-places",
	],
])(
	"%s",
	(_, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name,
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { timeoutMs: 60_000 })).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	},
	600_000,
);
