import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/maligator-http-stream-error.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-maligator-http-stream-error-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "maligator-http-stream-error",
		mainFile: HOST_MAIN,
		outDir,
	});
});

// maligator:http has no Node counterpart.
const expected = [
	"stream errors after the head: complete=false logged=[Error: broken stream] error option=[]",
	"stream yields a string after the head: complete=false logged=[TypeError: a response body chunk must be a Uint8Array] error option=[]",
	"client leaves mid-body: complete=false logged=[] error option=[]",
	"slow body cancelled",
	"",
].join("\n");

it.each(["compiled", "interpreted"] as const)(
	"logs a response body that fails after its head with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
	},
);
