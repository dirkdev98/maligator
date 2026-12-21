import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("preserves dynamic call bindings and exceptions across compiled and fallback targets", () => {
	const fixture = "tests/local/call-dispatch-tail.js";
	const expected = nodeReferenceOutput(["--expose-gc", fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-call-dispatch-tail-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "call-dispatch-tail",
			mainFile: HOST_MAIN,
			outDir,
		});
		for (const backend of ["compiled", "interpreted"] as const) {
			const binary = pair[backend];
			expect(runToStdout(binary, { env: { MAL_HOST_GC: "1" } }), backend).toBe(expected);
			expect(
				runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } }),
				`${backend} with GC stress`,
			).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
