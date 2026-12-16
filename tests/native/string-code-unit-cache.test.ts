import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-code-unit-cache.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-code-unit-cache-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("cached wide code units", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			outDir,
			name: "code-unit-cache",
			compiled: true,
		});
	});

	it.each([
		["returns one code unit for string indices and charAt", "indexed"],
		["keeps surrogate pairs together during iteration", "iteration"],
		["keeps cached and evicted code units valid across GC", "collection"],
	])("%s", (_description, scenario) => {
		const env = {
			...process.env,
			...STRESS_ENV,
			MAL_HOST_GC: "1",
			MAL_TEST_CODE_UNIT: scenario,
		};
		expect(runToStdout(binary, { env })).toBe(
			nodeReferenceOutput(["--expose-gc", fixture], { env }),
		);
	});
});
