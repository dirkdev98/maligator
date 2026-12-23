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

const fixture = "tests/local/lazy-capture-environment.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-lazy-capture-environment-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([true, false])(
	"conditionally captured bindings with eval=%s",
	(evalEnabled) => {
		let compiled: string;
		let interpreted: string;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: "lazy-capture-environment",
				evalEnabled,
				outDir,
			}));
			expected = nodeReferenceOutput([fixture]);
		}, 600_000);

		it("stay consistent before, across and after their first capture", () => {
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
			}
		});
	},
);
