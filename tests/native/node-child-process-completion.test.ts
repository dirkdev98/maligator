import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-child-process-completion.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-child-completion-"));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-child-process-completion",
		outDir,
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, regexp: false, intl: { enabled: false } },
		}),
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	["delivers the exit status and close for each parallel child", "parallel"],
	["keeps the loop alive for a re-referenced child", "unref"],
	["ends while a child whose pipes are unreferenced still runs", "unref-pipes"],
	["reports the terminating signal and null exit code", "signal"],
	["delivers all exec output before close", "output"],
])("%s", (_name, mode) => {
	const env = { MAL_CHILD_COMPLETION_CASE: mode };
	const expected = nodeReferenceOutput([fixture], {
		env: { ...process.env, ...env },
		timeout: 10_000,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary, { env: { MAL_GC_VERIFY: "1", ...env } })).toBe(expected);
	}
});
