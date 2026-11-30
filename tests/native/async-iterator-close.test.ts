import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-async-iterator-close-"));
const fixture = "tests/local/async-iterator-close.js";
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("AsyncIteratorClose", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
			timeout: 20000,
		});
		assertPassLine(expected, "async-iterator-close");
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "async-iterator-close",
			outDir,
		}));
	});

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)("matches Node through %s iteration and close", (_name, binary) => {
		expect(runToStdout(binary())).toBe(expected);
	});

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)("retains close state under %s GC stress", (_name, binary) => {
		expect(runToStdout(binary(), { env: STRESS_ENV })).toBe(expected);
	});
});
