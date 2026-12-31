import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/commonjs-switch/main.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-switch-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		name: "commonjs-switch",
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, primordials: "locked" },
		}),
	});
}, 120_000);

test.each([
	["finds the case of each constant", "constants"],
	["reads an enum again once a member changed", "enum"],
	["reads an export again once it was replaced", "replaced"],
	["calls a getter that replaced a member", "getter"],
	["reads the next member after a comparison that ran code", "conversion"],
])("a switch over the constants of another CommonJS module %s", (_behavior, scenario) => {
	const env = { ...process.env, SWITCH_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], { env });
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary, { env })).toBe(expected);
});
