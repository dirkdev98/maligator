import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/builtin-dispatched-calls.cjs";

describe("built-in functions that a call site doesn't know", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "builtin-dispatched-calls",
			outDir: mkdtempSync(path.join(os.tmpdir(), "mal-builtin-dispatched-calls-")),
		});
	}, 300_000);

	it("answer, convert and throw as they do in Node", () => {
		expect(runToStdout(binary)).toBe(nodeReferenceOutput([fixture]));
	});

	it("keep what they are given and return when every allocation collects", () => {
		expect(runToStdout(binary, { env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } })).toBe(
			nodeReferenceOutput([fixture]),
		);
	});
});
