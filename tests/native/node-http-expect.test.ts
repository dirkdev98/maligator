import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-expect.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-expect-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-expect",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("answers Expect headers with Node's interim responses and events", () => {
	const oracle = nodeReferenceOutput([fixture], { timeout: 30000 });
	for (const env of [{}, STRESS_ENV]) expect(runToStdout(binary, { env })).toBe(oracle);
});
