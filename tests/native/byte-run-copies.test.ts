import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/byte-run-copies.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-byte-run-copies-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let compiled: string;
beforeAll(() => {
	compiled = buildNativeBinary({
		fixture,
		name: "byte-run-copies",
		outDir,
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { primordials: "locked", realms: false, eval: false },
		}),
	});
});

it.each([
	["copies unaligned slices between Uint8Array and Buffer", "unaligned"],
	["propagates earlier stores through overlapping views", "overlap"],
	["keeps the in-range stores when the run crosses a view boundary", "shortView"],
	["reads undefined from a detached source", "detached"],
	["uses the current length of a resizable view", "resizable"],
	["rechecks the destination after a getter transfers its backing", "detachDuringRead"],
	["converts wider source elements as numbers", "wideSource"],
	["preserves offset coercion and proxy writes in order", "coercion"],
])("%s", (_behavior, scenario) => {
	const env = { MAL_TEST_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	expect(runToStdout(compiled, { env: { ...STRESS_ENV, ...env } })).toBe(expected);
});
