import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/interpreter-dense-array.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-interpreter-dense-array-"));

describe("dense Array accesses", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "compiled-dense-array",
			compiled: true,
			evalEnabled: false,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "interpreter-dense-array",
			compiled: false,
			evalEnabled: false,
			outDir,
		});
	}, 600_000);

	it("preserves guarded for-of semantics in compiled code", () => {
		expect(runToStdout(compiled, { env: { MAL_HOST_GC: "1" } })).toBe(expected);
	});

	it("keeps the compiled dense iterator cursor rooted under GC stress", () => {
		expect(
			runToStdout(compiled, {
				env: { MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	});

	it("keeps dense barriers and loop-backedge safepoints sound under GC stress", () => {
		expect(
			runToStdout(interpreted, {
				env: { MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	});

	it("preserves guarded for-of semantics in interpreted code", () => {
		expect(runToStdout(interpreted, { env: { MAL_HOST_GC: "1" } })).toBe(expected);
	});
});
