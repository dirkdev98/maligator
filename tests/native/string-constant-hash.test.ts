import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-constant-hash.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-constant-hash-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("emitted string constant hashes", () => {
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture,
			name: "string-constant-hash",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "string-constant-hash-interpreted",
			compiled: false,
			outDir,
		});
	}, 600_000);

	it("finds constant property and Map keys through equal strings built at run time", () => {
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});
});
