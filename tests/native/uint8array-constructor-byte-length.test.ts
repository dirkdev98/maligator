import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/uint8array-constructor-byte-length.mjs";

describe("Uint8Array constructor byte length", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-uint8array-constructor-byte-length-"));
	let binaries: Array<string>;
	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "uint8array-constructor-byte-length",
			outDir,
			evalEnabled: false,
			realmsEnabled: false,
		});
		binaries = [pair.compiled, pair.interpreted];
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	const scenarios = nodeReferenceOutput([fixture], {
		env: { ...process.env, MAL_VIEW_EXTENT_CASE: "list" },
	})
		.trim()
		.split("\n");
	it.each(scenarios)("%s", (scenario) => {
		const env = { MAL_VIEW_EXTENT_CASE: scenario };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		for (const binary of binaries) {
			expect(runToStdout(binary, { env })).toBe(expected);
			expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		}
	});
});
