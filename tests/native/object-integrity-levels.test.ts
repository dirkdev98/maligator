import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/object-integrity-levels.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-object-integrity-levels-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("freezing an object and asking whether it is frozen", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({ fixture, name: "object-integrity-levels", outDir });
	}, 300_000);

	it.each([
		["at the collector's own pace", {}],
		["with a collection at every chance", STRESS_ENV],
	])("gives what Node gives for every kind of object %s", (_, env) => {
		expect(runToStdout(binary, { env, timeoutMs: 60_000 })).toBe(
			nodeReferenceOutput([fixture]),
		);
	});
});
