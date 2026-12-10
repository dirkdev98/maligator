import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const nodeFixture = "tests/local/node-http-request-timeouts.mjs";
const serveFixture = "tests/local/http-serve-request-timeouts.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-http-request-timeouts-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const requestTimeout = JSON.stringify(
	"HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n",
);
let expected: string;
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let serveBinary: string;
beforeAll(() => {
	expected = execFileSync(process.execPath, [nodeFixture], {
		encoding: "utf8",
		timeout: 30000,
	});
	pair = buildBackendPairFromOneProgramImage({
		fixture: nodeFixture,
		name: "node-http-request-timeouts",
		mainFile: HOST_MAIN,
		outDir,
	});
	serveBinary = buildNativeBinary({
		fixture: serveFixture,
		name: "http-serve-request-timeouts",
		mainFile: HOST_MAIN,
		outDir,
	});
});

it.each(["compiled", "interpreted"] as const)(
	"answers node:http requests that miss their deadline as Node does with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
	},
);

it("answers node:http requests that miss their deadline under GC stress", () => {
	expect(runToStdout(pair.compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(
		expected,
	);
});

it("answers serve requests that miss their deadline with the same 408", () => {
	expect(runToStdout(serveBinary, { timeoutMs: 30000 })).toBe(
		[`idle connection ${requestTimeout}`, `body stalled ${requestTimeout}`, ""].join(
			"\n",
		),
	);
});
