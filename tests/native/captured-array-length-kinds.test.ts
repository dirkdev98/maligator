import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/captured-array-length-kinds.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-captured-array-length-kinds-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("length of a captured binding read by typeof", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-array-length-kinds",
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		}));
	}, 600_000);

	it("matches Node for Arrays, replaced bindings, Proxies, subclasses and the TDZ", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});
});
