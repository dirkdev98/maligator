import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("class accessor reads", () => {
	const fixture = "tests/local/class-accessor-reads.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-class-accessor-reads-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
	});

	it.each([true, false])(
		"match the call for every receiver, callee and element (compiled: %s)",
		(compiled) => {
			const binary = buildNativeBinary({
				fixture,
				name: `class-accessor-reads-${compiled ? "c" : "i"}`,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
		},
		600_000,
	);
});
