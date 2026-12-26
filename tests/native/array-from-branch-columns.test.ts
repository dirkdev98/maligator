import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/array-from-branch-columns.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-array-branch-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let precise: string;
const scenarios = [
	"left",
	"right",
	"single",
	"global",
	"method",
	"subclass",
	"published",
	"sequential-left",
	"sequential-right",
	"external",
	"second-traversal",
	"iterator",
	"abrupt",
];
const expected = new Map<string, string>();
beforeAll(() => {
	for (const scenario of scenarios)
		expected.set(
			scenario,
			nodeReferenceOutput([fixture], {
				env: { ...process.env, ARRAY_BRANCH_CASE: scenario },
			}),
		);
	const config = resolveBuildConfig({
		engine: {
			primordials: "mutable",
			eval: false,
			realms: false,
			regexp: false,
			intl: { enabled: false },
			temporal: false,
		},
	});
	const common = {
		fixture,
		outDir,
		config,
	};
	pair = buildBackendPairFromOneProgramImage({ ...common, name: "array-branch" });
	precise = buildNativeBinary({
		...common,
		name: "array-branch-precise",
		nativeStackRoots: "precise",
	});
});
function run(binary: string, scenario: string, expected: string, stress = false) {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const environment = {
		ARRAY_BRANCH_CASE: scenario,
		...(stress ? STRESS_ENV : {}),
	};
	const result = spawnSync(invocation.executable, invocation.args, {
		encoding: "utf8",
		env: { ...process.env, ...environment },
		timeout: scaledNativeRunTimeoutMs(15000, environment),
	});
	expect(result.status, result.stderr || result.signal || "no exit status").toBe(0);
	expect(result.stdout).toBe(expected);
}
describe("Array.from records selected by a branch", () => {
	it.each(scenarios)("preserves the %s records and their observers", (scenario) => {
		for (const binary of [pair.compiled, pair.interpreted, precise])
			run(binary, scenario, expected.get(scenario)!);
	});
	it.each(["left", "right", "single", "method", "sequential-left"])(
		"roots %s through GC stress",
		(scenario) => {
			for (const binary of [pair.compiled, pair.interpreted, precise])
				run(binary, scenario, expected.get(scenario)!, true);
		},
	);
});
