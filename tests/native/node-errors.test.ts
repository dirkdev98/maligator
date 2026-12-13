import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	NODE_REFERENCE_TIMEOUT_MS,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const fixture = "tests/local/node-coded-errors.cjs";
const outDir = mkdtempSync(path.join(tmpdir(), "mal-node-coded-errors-"));
let binaries: { compiled: string; interpreted: string };

beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-coded-errors",
		outDir,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)("%s Node errors", (backend) => {
	it("matches Node's error classes, strings, stack headers and inspection", () => {
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toBe(expected);
	});

	it("prints the Node error header and throwing frame on an uncaught exception", () => {
		const expected = spawnSync(process.execPath, [fixture, "uncaught"], {
			encoding: "utf8",
			timeout: NODE_REFERENCE_TIMEOUT_MS,
		});
		const header = expected.stderr.match(/^Error \[ERR_UNHANDLED_ERROR\]: .+$/m)?.[0];
		expect(header).toBeDefined();
		const invocation = resolveHarnessExecutionInvocation(binaries[backend]);
		const result = spawnSync(invocation.executable, [...invocation.args, "uncaught"], {
			encoding: "utf8",
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`Uncaught ${header}\n    at unhandled`);
	});
});
