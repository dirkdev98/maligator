import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	assertPassLine,
	buildNativeBinaryResult,
	FIBER_MAIN,
	HTTP_MAIN,
	HTTP2_MAIN,
	NET_MAIN,
	REACTOR_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BuildNativeBinaryResult } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-drivers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// C driver acceptance tests: each links a bespoke *_test_main.c against a trivial
// isolate and prints a "<tag> PASS N/N" line. All but the pure-function HTTP
// parsers also run under collect-at-every-safepoint (they suspend fibers / hold
// live callbacks / sockets across a GC).
const DRIVERS = [
	{ tag: "fibertest", mainFile: FIBER_MAIN, stress: true },
	{ tag: "reactortest", mainFile: REACTOR_MAIN, stress: true },
	{ tag: "nettest", mainFile: NET_MAIN, stress: true },
	{ tag: "httptest", mainFile: HTTP_MAIN, stress: false },
	{ tag: "http2test", mainFile: HTTP2_MAIN, stress: false },
];

describe.each(DRIVERS)("$tag", ({ tag, mainFile, stress }) => {
	// The reactor fixture exercises concurrent jobs even in a one-worker test shard.
	const env = tag === "reactortest" ? { UV_THREADPOOL_SIZE: "2" } : undefined;
	let build: BuildNativeBinaryResult;
	beforeAll(() => {
		build = buildNativeBinaryResult({
			fixture: "tests/local/fibertest_stub.js",
			name: tag,
			mainFile,
			outDir,
			evalEnabled: false,
		});
	});

	it("passes compiled", () => {
		assertPassLine(runToStdout(build.binaryPath, { env }), tag);
	});

	it.runIf(stress)("passes under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertPassLine(
			runToStdout(build.binaryPath, { env: { ...STRESS_ENV, ...env } }),
			tag,
		);
	});
});
