import { mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-direct-known-call-"));
const expected = ["direct-known-call PASS"];

/**
 * Every call collects under stress and scans the whole stack, so the time an overflow
 * takes grows with the square of the stack's size.
 */
function onSmallStack(binary: string): string {
	const script = `${binary}-small-stack`;
	writeFileSync(script, `#!/bin/sh\nulimit -s 1024\nexec "${binary}"\n`, { mode: 0o755 });
	return script;
}

describe("structural direct script-function calls", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/direct-known-call.js",
			name: "direct-known-call-compiled",
			compiled: true,
			mainFile: "runtime/direct_call_test_main.c",
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/direct-known-call.js",
			name: "direct-known-call-interpreted",
			compiled: false,
			mainFile: "runtime/direct_call_test_main.c",
			outDir,
		});
	}, 600_000);

	it("preserves captures, this/callee identity, argument order, and overflow", () => {
		assertExactLines(runToStdout(compiled), expected);
		assertExactLines(runToStdout(onSmallStack(compiled), { env: STRESS_ENV }), expected);
	});

	it("enters interpreted targets directly and falls back on guard failure", () => {
		assertExactLines(runToStdout(interpreted), expected);
		assertExactLines(
			runToStdout(onSmallStack(interpreted), { env: STRESS_ENV }),
			expected,
		);
	});
});
