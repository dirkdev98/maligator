import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(
	path.join(os.tmpdir(), "mal-interpreter-call-cache-p1-item9-"),
);
const expected = ["interpreter-call-cache-p1-item9 PASS"];
const compilerStressEnv = { MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" };

describe("calls across portable and native code with eval", () => {
	let interpreted: string;
	let mixed: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/interpreter-call-cache-p1-item9.js",
			name: "interpreter-call-cache-p1-item9",
			outDir,
			evalEnabled: true,
			realmsEnabled: true,
		});
		interpreted = pair.interpreted;
		mixed = pair.compiled;
	});

	it("preserves portable calls across eval registration and fallback dispatch", () => {
		assertExactLines(
			runToStdout(interpreted, { env: { MAL_HOST_GC: "1" }, timeoutMs: 60_000 }),
			expected,
		);
	});

	it("calls native functions from portable eval code", () => {
		assertExactLines(
			runToStdout(mixed, { env: { MAL_HOST_GC: "1" }, timeoutMs: 60_000 }),
			expected,
		);
	});

	it("keeps callee identities safe under GC stress", () => {
		assertExactLines(
			runToStdout(interpreted, {
				env: { MAL_HOST_GC: "1", ...compilerStressEnv },
				timeoutMs: 60_000,
			}),
			expected,
		);
	});
});
