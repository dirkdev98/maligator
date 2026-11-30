import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-constructor-derived-call-"));
const fixture = "tests/local/constructor-derived-call.mjs";
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("constructor receivers", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "constructor-derived-call",
			mainFile: HOST_MAIN,
			outDir,
		}));
	}, 600_000);

	it("matches Node on constructor dispatch, field order, and replacement receivers", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("keeps constructor, prototype, and replacement values rooted", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
		expect(runToStdout(interpreted, { env: STRESS_ENV })).toBe(expected);
	});
});
