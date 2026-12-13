import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-writable-length.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-writable-length-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture], { timeout: 30000 });
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-writable-length",
		mainFile: HOST_MAIN,
		outDir,
	});
});
it.each(["compiled", "interpreted"] as const)(
	"counts unsent bytes, heads and chunk framing in writableLength as Node does with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
	},
);
