import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("stores a name in objects of more shapes than its site keeps", () => {
	const fixture = "tests/local/named-store-rows.cjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-named-store-rows-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "named-store-rows",
			outDir,
		});
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
