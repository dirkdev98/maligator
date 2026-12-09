import { execFileSync } from "node:child_process";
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

const fixture = "tests/local/node-resource-timing.mjs";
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
		const expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
			env: { ...process.env, ...env },
			timeout: 10000,
		});
		expect(runToStdout(pair[backend], { env, timeoutMs: 10000 })).toBe(expected);
	});
});
