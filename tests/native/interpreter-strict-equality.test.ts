import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/interpreter-strict-equality.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-interpreter-strict-equality-"));

describe("strict equality", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "interpreter-strict-equality-compiled",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "interpreter-strict-equality-interpreted",
			compiled: false,
			outDir,
		});
	}, 600_000);

	it("matches Node for strict equality value and string semantics", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
		}
	});

	it("preserves strict equality roots under GC stress on both backends", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	});
});
