import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-deep-equal.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-deep-equal-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Node deep equality engine", () => {
	let expected: string;
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-deep-equal",
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: false,
			realmsEnabled: false,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)("matches Node when %s", (variant) => {
		expect(runToStdout(binaries[variant])).toBe(expected);
	});
});
