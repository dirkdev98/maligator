import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/prototype-method-dispatch.js";
const expected = nodeReferenceOutput([fixture]);
const outDir = mkdtempSync(join(tmpdir(), "mal-prototype-method-dispatch-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("methods assigned to a constructor's prototype", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "prototype-method-dispatch",
		});
	}, 1_200_000);

	it.each(["compiled", "interpreted"] as const)(
		"follows own, foreign, reassigned, throwing and non-callable methods like Node on the %s backend",
		(backend) => {
			expect(runToStdout(pair[backend])).toBe(expected);
			expect(runToStdout(pair[backend], { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
		},
	);
});
