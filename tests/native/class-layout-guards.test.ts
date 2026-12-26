import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("class fields and methods", () => {
	const fixture = "tests/local/class-layout-guards.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-class-layout-guards-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
	});

	it.each([true, false])(
		"stay correct as an instance or its prototype chain changes (compiled: %s)",
		(compiled) => {
			const binary = buildNativeBinary({
				fixture,
				name: `class-layout-guards-${compiled ? "c" : "i"}`,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
		},
		600_000,
	);
});
