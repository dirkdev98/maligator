import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/collection-subclass-iteration.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-collection-subclass-iteration-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("iterating a subclass of Map or Set", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "collection-subclass-iteration",
			outDir,
			nativeStackRoots: "precise",
		});
	}, 300_000);

	it.each([
		["at the collector's own pace", {}],
		["with a collection at every chance", STRESS_ENV],
	])("follows every change to the class %s", (_, env) => {
		expect(runToStdout(binary, { env, timeoutMs: 60_000 })).toBe(
			nodeReferenceOutput([fixture]),
		);
	});
});
