import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/enumeration-positions.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-enumeration-positions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("names from an enumeration", () => {
	it("find the property that the object has when it is used", () => {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "enumeration-positions",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	}, 600_000);
});
