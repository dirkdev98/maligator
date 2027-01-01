import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-cells-filled-once-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["an array's first reference", "array-first-reference"],
	["the variables of a loop's turn", "loop-contexts"],
	["a generator at its first yield", "generator-first-yield"],
])("%s", (_, name) => {
	const fixture = `tests/local/${name}.cjs`;
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({ fixture, name, outDir, evalEnabled: true });
	}, 300_000);

	it.each([
		["at the collector's own pace", {}],
		["with frequent major collections", { MAL_GC_VERIFY: "1", MAL_GC_MAJOR_EVERY: "1" }],
		["with a collection at every chance", STRESS_ENV],
	])("is the same as in Node %s", (_, env) => {
		expect(runToStdout(binary, { env, timeoutMs: 60_000 })).toBe(
			nodeReferenceOutput([fixture]),
		);
	});
});
