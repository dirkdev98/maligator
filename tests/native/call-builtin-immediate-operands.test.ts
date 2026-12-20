import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-builtin-immediates-"));
const expected = ["call-builtin-immediate-operands PASS"];

describe("direct builtin immediate operands", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/call-builtin-immediate-operands.js",
			name: "call-builtin-immediate-operands",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		compiled = pair.compiled;
		interpreted = pair.interpreted;
	}, 600_000);

	it("preserves allocation and throw behavior in native output", () => {
		for (const binary of [compiled]) {
			assertExactLines(
				runToStdout(binary, {
					env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
					timeoutMs: 60_000,
				}),
				expected,
			);
		}
	});

	it("preserves allocation and throw behavior in portable output", () => {
		assertExactLines(
			runToStdout(interpreted, {
				env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				timeoutMs: 60_000,
			}),
			expected,
		);
	});
});
