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

describe("compact native shadow roots", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-root-storage-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture: "tests/local/native-root-storage.js",
			name: "native-root-storage",
			mainFile: HOST_MAIN,
			outDir,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it.each(["compiled", "interpreted"])(
		"preserves private call results, exceptions, and disjoint lifetimes when %s",
		(backend) => {
			const binary = backend === "compiled" ? compiled : interpreted;
			for (const mode of [{}, STRESS_ENV])
				assertExactLines(runToStdout(binary, { env: { MAL_HOST_GC: "1", ...mode } }), [
					"native-root-storage PASS",
				]);
		},
	);
});
