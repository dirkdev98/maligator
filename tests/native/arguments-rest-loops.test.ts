import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { runArgumentsProbe } from "../helpers/arguments-probe.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/arguments-rest-loops.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-arguments-rest-loops-"));

let locked: BackendPairResult;
beforeAll(() => {
	locked = buildBackendPairFromOneProgramImage({
		fixture,
		name: "arguments-rest-loops",
		outDir,
		nativeStackRoots: "precise",
		production: true,
		config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		environment: { ...process.env, MAL_PERF_STATS: "1" },
	});
}, 600_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("copies the incoming suffix without allocating an arguments object", () => {
	const expected = nodeReferenceOutput([fixture]);
	const probe = runArgumentsProbe(locked.compiled);
	expect(probe.stdout).toBe(expected);
	expect(probe.objects).toBeLessThan(12);
	for (const binary of [locked.compiled, locked.interpreted])
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});

it.each([
	["bounds", "preserves the final counter and cached length"],
	["before", "copies argument mutations and deleted indices as own elements"],
	["during", "observes mutations to arguments before later iterations"],
	["after", "keeps the result independent of subsequent argument writes"],
	["mapped", "copies the current value of a mapped formal"],
	["holes", "preserves holes in an array longer than the copy"],
	["published", "keeps writes to a destination made visible before the copy"],
])("%s: %s", (scenario) => {
	const env = { REST_LOOP_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const binary of [locked.compiled, locked.interpreted])
		expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
});

it("calls an inherited setter and a replacement Array in a mutable runtime", () => {
	const binary = buildNativeBinary({
		fixture,
		name: "arguments-rest-loops-mutable",
		outDir,
		nativeStackRoots: "precise",
		production: true,
		config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
	});
	const env = { REST_LOOP_CASE: "mutable" };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
}, 600_000);
