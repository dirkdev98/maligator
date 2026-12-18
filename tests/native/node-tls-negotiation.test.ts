import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-tls-negotiation-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = "tests/local/node-tls-negotiation.mjs";

describe("node:tls negotiation options and sessions", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput(["--no-deprecation", fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "node-tls-negotiation-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "node-tls-negotiation-interpreted",
			mainFile: HOST_MAIN,
			outDir,
			compiled: false,
		});
	});

	it("matches Node compiled", () => {
		expect(runToStdout(compiled, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node interpreted", () => {
		expect(runToStdout(interpreted, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	});

	// Option strings reach the policy as UTF-8 copies without a terminator. glibc fills each
	// fresh malloc block with the complement of MALLOC_PERTURB_, here ':', so a scan past a
	// copy's length reads separators every time instead of whatever the heap left there.
	it.runIf(process.platform === "linux")(
		"matches Node when fresh malloc blocks are filled with ':'",
		() => {
			expect(
				runToStdout(compiled, { env: { MALLOC_PERTURB_: "197" }, timeoutMs: 30000 }),
			).toBe(expected);
		},
	);
});
