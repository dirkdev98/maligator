import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("preserves captured lexical state across iterations, exceptions and suspension", () => {
	const fixture = "tests/local/captured-contexts.js";
	const expected = nodeReferenceOutput(["--expose-gc", fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-contexts-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-contexts",
			mainFile: HOST_MAIN,
			nativeStackRoots: "precise",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const backend of ["compiled", "interpreted"] as const) {
			const binary = pair[backend];
			expect(runToStdout(binary, { env: { MAL_HOST_GC: "1" } }), backend).toBe(expected);
			expect(
				runToStdout(binary, {
					env: { ...STRESS_ENV, MAL_HOST_GC: "1" },
					timeoutMs: 60_000,
				}),
				`${backend} with GC stress`,
			).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);
