import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

describe("native-host physical root planner", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-root-planner-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/native-root-planner.js",
			name: "native-root-planner",
			mainFile: HOST_MAIN,
			outDir,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it.each(["compiled", "interpreted"])(
		"preserves root boundaries, collision rejection and growing suspension transports when %s",
		(backend) => {
			const binary = backend === "compiled" ? compiled : interpreted;
			assertExactLines(runToStdout(binary), ["native-root-planner PASS"]);
			// Collecting at every safepoint brings the interpreted run near the 60 s default on macOS runners.
			assertExactLines(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 180_000 }), [
				"native-root-planner PASS",
			]);
		},
	);
});
