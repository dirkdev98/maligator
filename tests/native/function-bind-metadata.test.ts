import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/function-bind-metadata.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-function-bind-metadata-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "function-bind-metadata",
		mainFile: HOST_MAIN,
		outDir,
		environment: { ...process.env, MAL_PERF_STATS: "1" },
		evalEnabled: false,
		realmsEnabled: false,
		intlEnabled: false,
		temporalEnabled: false,
	});
});

it.each(["compiled", "interpreted"] as const)(
	"matches Node for bound length, name and their observable reads with %s execution",
	(backend) => {
		for (const env of [{}, STRESS_ENV])
			expect(runToStdout(pair[backend], { env, timeoutMs: 60_000 })).toBe(expected);
	},
);

it("binds unmodified closures from their definition without property lookups", () => {
	const invocation = resolveHarnessExecutionInvocation(pair.compiled);
	const result = spawnSync(invocation.executable, invocation.args, {
		env: { ...process.env, MAL_PERF_STATS: "1" },
		encoding: "utf8",
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
	expect(result.stdout).toBe(expected);
	const binds = Number(result.stdout.match(/^loop (\d+)/m)?.[1]);
	const pristine = Number(
		result.stderr.match(/\[perf-bound-calls\].* pristine_binds=(\d+)/)?.[1],
	);
	expect(pristine).toBeGreaterThanOrEqual(binds);
});
