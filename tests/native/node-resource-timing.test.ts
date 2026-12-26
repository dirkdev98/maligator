import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-resource-timing.mjs";
const referenceOutput = cacheNodeReference((scenario: string) =>
	nodeReferenceOutput([fixture], {
		env: { ...process.env, RESOURCE_TIMING_CASE: scenario },
		timeout: 10000,
	}),
);

const outDir = mkdtempSync(join(tmpdir(), "mal-resource-timing-"));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-resource-timing",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({ engine: { eval: false } }),
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)("%s resource timing", (backend) => {
	it.each([
		["entry", "records and clears a resource timing entry by name"],
		["surface", "defines Node's accessors, methods and brand errors"],
		["observer", "delivers buffered and live resource entries to observers"],
		["overflow", "delivers overflow when the buffer-full listener clears space"],
	])("%s %s", (scenario) => {
		const env = { RESOURCE_TIMING_CASE: scenario };
		const expected = referenceOutput(scenario);
		expect(runToStdout(pair[backend], { env, timeoutMs: 10000 })).toBe(expected);
	});
});
