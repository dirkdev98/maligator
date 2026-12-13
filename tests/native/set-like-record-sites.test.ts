import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/set-like-record-sites.js";
const expected = nodeReferenceOutput(["--expose-gc", fixture]);
const outDir = mkdtempSync(join(tmpdir(), "mal-set-like-record-sites-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Set methods read set-like records through cached sites", () => {
	it("observes every shape, prototype change and failure like Node", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			entryGoal: "script",
			entryStrict: false,
			name: "set-like-record-sites",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: false, realms: false },
			}),
		});
		for (const [backend, target] of [
			["compiled", pair.compiled],
			["interpreted", pair.interpreted],
		] as const) {
			for (const env of [{}, { ...STRESS_ENV, MAL_HOST_GC: "1" }]) {
				const invocation = resolveHarnessExecutionInvocation(target);
				const run = spawnSync(invocation.executable, invocation.args, {
					encoding: "utf8",
					timeout: 60_000,
					env: { ...process.env, ...env },
				});
				expect(run.status, `${backend}: ${run.stderr}`).toBe(0);
				expect(run.stdout, backend).toBe(expected);
			}
		}
	});
});
