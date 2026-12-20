import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/explicit-resource-exits.mjs";
const outDir = mkdtempSync(path.join(tmpdir(), "mal-explicit-resource-exits-"));
let programs: BackendPairResult;

beforeAll(() => {
	programs = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		name: "resource-exits",
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	[
		"suppresses the injected generator exception with the disposal exception",
		"generator-throw",
	],
	["replaces a generator return with a disposal exception", "generator-return"],
	[
		"suppresses the injected async generator exception with the disposal rejection",
		"async-generator-throw",
	],
	["awaits disposal before an async generator returns", "async-generator-return"],
	["disposes each iteration before advancing or closing its iterator", "iteration-exit"],
	[
		"awaits each iteration's disposal before advancing or closing its async iterator",
		"async-iteration-exit",
	],
])("%s", (_description, exit) => {
	const env = { RESOURCE_EXIT_CASE: exit };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const program of [programs.compiled, programs.interpreted]) {
		expect(runToStdout(program, { env })).toBe(expected);
		expect(runToStdout(program, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
	}
});
