import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/canonical-typed-dispatch.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-canonical-typed-dispatch-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("indirect calls with mixed argument types", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "canonical-typed-dispatch",
			outDir,
			config: preparedNativeEvalConfig(),
		}));
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it("matches Node for Number and every other argument shape", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	});
});
