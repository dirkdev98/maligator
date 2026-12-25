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

const fixture = "tests/local/node-worker-uncaught.mjs";
const eventsByCase = (output: string) =>
	JSON.parse(output) as Record<string, ReadonlyArray<string>>;
const expected = eventsByCase(nodeReferenceOutput([fixture]));
const outDir = mkdtempSync(join(tmpdir(), "mal-node-worker-uncaught-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-worker-uncaught",
		outDir,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["compiled", "normal", {}],
	["compiled", "GC stress", STRESS_ENV],
	["interpreted", "normal", {}],
] as const)("%s, %s", (backend, _, env) => {
	let actual: ReturnType<typeof eventsByCase>;
	beforeAll(() => {
		actual = eventsByCase(runToStdout(binaries[backend], { env, timeoutMs: 60_000 }));
	});
	it.each(Object.keys(expected))("%s", (name) => {
		expect(actual[name]).toEqual(expected[name]);
	});
});

it("gives Node's parent the same failure from a worker without `process` or a file", () => {
	const failures = "tests/local/node-worker-failures.mjs";
	const reference = nodeReferenceOutput([failures]);
	const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture: failures,
		name: "node-worker-failures",
		outDir,
	});
	expect(runToStdout(compiled)).toBe(reference);
	expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(reference);
	expect(runToStdout(interpreted)).toBe(reference);
}, 300_000);
