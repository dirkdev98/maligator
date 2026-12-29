import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/array-index-store-paths.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-index-store-paths-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("array index stores through one compiled site", () => {
	let expected: string;
	let binaries: { compiled: string; interpreted: string };

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-index-store-paths",
			outDir,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"match Node for overwrites, appends, holes, non-index keys and guarded receivers (%s)",
		(backend) => {
			expect(runToStdout(binaries[backend])).toBe(expected);
			expect(
				runToStdout(binaries[backend], { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } }),
			).toBe(expected);
		},
	);
});
