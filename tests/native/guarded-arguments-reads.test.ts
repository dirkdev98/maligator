import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/guarded-arguments-reads.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-guarded-arguments-reads-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		outDir,
		name: "guarded-arguments-reads",
		production: true,
	});
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	"fixed indexes and length read the original invocation",
	"length-only reads include zero arguments",
	"argument values survive a reentrant call",
	"a missing index can expose and mutate the arguments receiver",
	"an escaping mapped object aliases until the index is deleted",
])("%s", (scenario) => {
	const env = { ARGUMENTS_READ_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	expect(runToStdout(binary, { env })).toBe(expected);
	expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
});
