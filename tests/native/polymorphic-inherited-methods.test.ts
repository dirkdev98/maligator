import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/polymorphic-inherited-methods.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-polymorphic-inherited-methods-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		outDir,
		name: "polymorphic-inherited-methods",
		production: true,
	});
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	"prototype replacement invalidates an alternate row",
	"an inherited getter receives the current receiver",
	"own shadowing takes precedence after a shape change",
])("%s", (scenario) => {
	const env = { INHERITED_METHOD_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	expect(runToStdout(binary, { env })).toBe(expected);
	expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
});
