import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/worker-listener-compaction/main.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-worker-listener-compaction-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "worker-listener-compaction",
		mainFile: HOST_MAIN,
		outDir,
	});
}, 300_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	["order", "keeps persistent and once listeners in registration order"],
	["recursive", "removes a once listener before recursive emission"],
	["edits", "keeps the active snapshot when a listener edits registrations"],
])("%s: %s", (scenario) => {
	const expected = nodeReferenceOutput([fixture, scenario]);
	expect(
		execFileSync(binary, [scenario], {
			encoding: "utf8",
			env: { ...process.env, ...STRESS_ENV },
			timeout: 60_000,
			killSignal: "SIGKILL",
		}),
	).toBe(expected);
});
