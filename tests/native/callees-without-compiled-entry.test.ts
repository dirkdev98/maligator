import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/callees-without-compiled-entry.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-callees-without-entry-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("calls of classes and of functions made from text", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "callees-without-compiled-entry",
			outDir,
			evalEnabled: true,
		});
	}, 300_000);

	it.each([
		["at the collector's own pace", {}],
		["with a collection at every chance", STRESS_ENV],
	])("get the receiver and arguments that they get in Node %s", (_, env) => {
		expect(runToStdout(binary, { env, timeoutMs: 60_000 })).toBe(
			nodeReferenceOutput([fixture]),
		);
	});
});
