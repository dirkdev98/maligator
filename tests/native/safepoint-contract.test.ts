import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/safepoint-contract.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-safepoint-contract-"));

describe("execution safepoint contract", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "safepoint-contract-compiled",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "safepoint-contract-interpreted",
			compiled: false,
			profileEnabled: true,
			outDir,
		});
	}, 600_000);

	it("survives calls, exceptional edges, and loop polls in native code", () => {
		expect(
			runToStdout(compiled, {
				env: { MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	});

	it("survives the same contract through the portable interpreter", () => {
		expect(
			runToStdout(interpreted, {
				env: { MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	});
});
