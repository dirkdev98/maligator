import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-client-error-socket.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-client-error-socket-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;
beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 30000,
	});
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-client-error-socket",
		mainFile: HOST_MAIN,
		outDir,
	});
});
it.each(["compiled", "interpreted"] as const)(
	"finishes an answered clientError socket and keeps an ignored one open as Node does with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
	},
);
