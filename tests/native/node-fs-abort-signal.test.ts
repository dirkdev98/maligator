import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-fs-abort-signal.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-fs-abort-signal-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-fs-abort-signal",
		mainFile: HOST_MAIN,
		outDir,
	});
});

it.each([
	["leaves the file alone when the signal of a read or write has aborted", "aborted"],
	["rejects a read or write whose signal aborts before it finishes", "during"],
	["reads and writes with a signal that doesn't abort", "live"],
	["rejects a signal option that isn't an AbortSignal", "invalid"],
])("%s", (_behaviour, mode) => {
	const env = { FS_ABORT_CASE: mode };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const binary of [pair.compiled, pair.interpreted])
		for (const stress of [{}, STRESS_ENV])
			expect(runToStdout(binary, { env: { ...env, ...stress } })).toBe(expected);
});
