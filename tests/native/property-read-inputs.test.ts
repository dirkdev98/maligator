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

const fixture = "tests/local/property-read-inputs.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-property-inputs-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("property reads as conditions and operands", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves typeof, truthiness, wide reference reads and fallback order under %s primordials",
		(primordials) => {
			const expected = nodeReferenceOutput(["--expose-gc", fixture], {
				env: { ...process.env, MAL_PRIMORDIALS: primordials },
				timeout: 30000,
			});
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `property-inputs-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const [backend, target] of [
				["compiled", pair.compiled],
				["interpreted", pair.interpreted],
			] as const) {
				const invocation = resolveHarnessExecutionInvocation(target);
				const run = spawnSync(invocation.executable, invocation.args, {
					encoding: "utf8",
					timeout: 60000,
					env: {
						...process.env,
						MAL_PRIMORDIALS: primordials,
						MAL_HOST_GC: "1",
						...STRESS_ENV,
					},
				});
				const context = `${primordials} ${backend}`;
				expect(run.status, `${context}: ${run.stderr}`).toBe(0);
				expect(run.stdout, context).toBe(expected);
			}
		},
		600000,
	);
});
