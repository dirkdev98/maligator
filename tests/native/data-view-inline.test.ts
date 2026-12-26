import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("inline DataView access", () => {
	const fixture = "tests/local/data-view-inline.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-data-view-inline-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
	});

	it.each([true, false])(
		"leaves every view, offset, value and buffer state the builtin rejects to it (compiled: %s)",
		(compiled) => {
			const binary = buildNativeBinary({
				fixture,
				name: `data-view-inline-${compiled ? "c" : "i"}`,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
		},
		600_000,
	);

	it.each([true, false])(
		"reports zero metadata for invalid views and recovers after resizing (compiled: %s)",
		(compiled) => {
			const binary = buildNativeBinary({
				fixture: "tests/local/data-view-metadata.js",
				name: `data-view-metadata-${compiled ? "c" : "i"}`,
				compiled,
				outDir,
			});
			assertResultPass(runToStdout(binary));
			assertResultPass(runToStdout(binary, { env: STRESS_ENV }));
		},
	);
});
