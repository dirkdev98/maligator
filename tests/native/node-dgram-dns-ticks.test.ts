import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-dgram-dns-ticks.cjs";
const outDir = mkdtempSync(path.join(tmpdir(), "mal-dgram-dns-ticks-"));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-dgram-dns-ticks",
		outDir,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	[
		"answers literal DNS callbacks on ticks before promise reactions and resolver I/O",
		"dns",
	],
	[
		"reads the numeric datagram on the lookup tick and reports the send on the next",
		"numeric-send",
	],
	["reports a connected send on the first tick after send returns", "connected-send"],
	[
		"reports an oversized datagram error on the first tick after send returns",
		"send-size-error",
	],
	[
		"delivers send lookup errors to callbacks and error listeners on the next tick",
		"send-error",
	],
	["removes the connect listener when the lookup error callback runs", "connect-error"],
	["emits close after a pending implicit bind and before promises", "close-during-bind"],
])("%s", (_description, scenario) => {
	const env = { TICK_CASE: scenario };
	const expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env: { ...process.env, ...env },
		timeout: 10_000,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		for (const gc of [{}, STRESS_ENV]) {
			expect(runToStdout(binary, { env: { ...gc, ...env }, timeoutMs: 15_000 })).toBe(
				expected,
			);
		}
	}
});
