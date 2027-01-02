import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-match-exists.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-match-exists-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("null-tested literal match", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({ fixture, outDir, name: "match-exists", compiled: true });
	});

	it.each([
		["reports whether the literal matched", "result"],
		["preserves legacy captures and contexts on success and failure", "legacy"],
		["calls an overridden String match method", "string-match"],
		["reads the result of a match that JSON.parse turned into", "json-parse"],
		["calls an overridden Symbol.match method", "symbol-match"],
		["calls an overridden exec and converts its lastIndex", "exec"],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, MAL_TEST_MATCH_EXISTS: scenario };
		expect(runToStdout(binary, { env })).toBe(nodeReferenceOutput([fixture], { env }));
	});
});
