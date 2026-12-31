import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/native-frame-maps.mjs";

it("needs none of the frame words that the collector overwrites", () => {
	const binary = buildNativeBinary({
		fixture,
		name: "native-frame-maps",
		evalEnabled: false,
	});
	const { executable, args } = resolveHarnessExecutionInvocation(binary);
	const env = { ...process.env, ...STRESS_ENV, MAL_HOST_GC: "1", MAL_GC_STATS: "1" };
	const result = spawnSync(executable, args, {
		encoding: "utf8",
		env,
		timeout: scaledNativeRunTimeoutMs(15_000, env),
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(nodeReferenceOutput(["--expose-gc", fixture]));
	expect(
		Number(result.stderr.match(/\bcompiled_root_slots_skipped=(\d+)/)?.[1] ?? 0),
	).toBeGreaterThan(0);
});
