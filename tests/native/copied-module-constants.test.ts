import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/copied-module-constants/main.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-copied-module-constants-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		name: "copied-module-constants",
		config: resolveBuildConfig({}),
	});
}, 120_000);

describe.each(["compiled", "interpreted"] as const)(
	"a small function of another module, in %s code,",
	(backend) => {
		test.each([
			["primitives", "compares and computes with the constants of its own module"],
			["objects", "reads the constant objects of its own module"],
			["a changed object", "sees what the program writes to an object of constants"],
			["variables", "sees what the program assigns to an exported or own variable"],
			["functions", "compares with the functions of any module"],
			["an object that is made later", "fails as long as its object isn't there"],
		] as const)("%s: %s", (scenario, _) => {
			const env = { COPIED_CONSTANT_CASE: scenario };
			expect(runToStdout(pair[backend], { env })).toBe(
				nodeReferenceOutput([fixture], { env: { ...process.env, ...env } }),
			);
		});
	},
);
