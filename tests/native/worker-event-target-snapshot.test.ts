import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/worker-event-target-snapshot/main.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-worker-event-target-snapshot-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "worker-event-target-snapshot",
		mainFile: HOST_MAIN,
		outDir,
	});
}, 300_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	["3", "delivers a small snapshot through listener edits under GC stress"],
	["5", "delivers a heap-sized snapshot through listener edits under GC stress"],
	["throw", "reports a callback error during message dispatch"],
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
