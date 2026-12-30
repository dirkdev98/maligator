import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/quick-paths/main.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-quick-paths-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["conservative", "precise"] as const)(
	"a call that runs the quick paths of its function itself, with %s roots,",
	(nativeStackRoots) => {
		let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
		beforeAll(() => {
			pair = buildBackendPairFromOneProgramImage({
				fixture,
				outDir,
				name: `quick-paths-${nativeStackRoots}`,
				nativeStackRoots,
				config: resolveBuildConfig({}),
			});
		}, 120_000);

		test.each([
			["numbers", "checks values of every kind, and converts each object once"],
			["handlers", "throws into the handler around the call"],
			["getters", "reads a property once, whatever that runs"],
			["state", "sees what the function changed on its other paths"],
			["constructors", "checks before it makes an object"],
			["methods", "calls the method that is there by then"],
			["closures", "calls it with what it captured, and another function in its place"],
			["recursion", "ends where the function itself does"],
			["suspended", "checks again after its caller waited"],
		] as const)("%s: %s", (scenario, _) => {
			const env = { QUICK_PATH_CASE: scenario };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary, { env })).toBe(expected);
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		});
	},
);
