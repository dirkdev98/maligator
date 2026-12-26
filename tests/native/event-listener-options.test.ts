import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/event-listener-options.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-event-listener-options-"));
let binaries: { compiled: string; interpreted: string };
const scenarios = [
	["abort", "ends a listener with its signal"],
	["during", "skips a listener whose signal aborts during the dispatch"],
	["foreign", "follows a signal of another implementation"],
	["invalid", "rejects a wrong signal, options or listener"],
	["collected", "keeps a listener but neither a dead target nor an aborted listener"],
	["capture", "tells listeners apart by capture"],
	["passive", "ignores a cancellation from a passive listener"],
	["getters", "reads the options before it converts the type"],
] as const;
const references = new Map<(typeof scenarios)[number][0], string>();
beforeAll(() => {
	for (const [scenario] of scenarios)
		references.set(
			scenario,
			nodeReferenceOutput(["--expose-gc", fixture], {
				env: { ...process.env, EVENT_LISTENER_CASE: scenario },
			}),
		);
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "event-listener-options",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)(
	"addEventListener options in %s code",
	(backend) => {
		it.each(scenarios)("%s: %s, as in Node", (scenario) => {
			const env = { ...process.env, EVENT_LISTENER_CASE: scenario };
			const run = { env: { ...env, ...STRESS_ENV, MAL_HOST_GC: "1" } };
			expect(runToStdout(binaries[backend], run)).toBe(references.get(scenario));
		});
	},
);
