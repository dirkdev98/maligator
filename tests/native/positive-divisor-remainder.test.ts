import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/positive-divisor-remainder.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-positive-divisor-remainder-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("remainder by a positive int32 divisor", () => {
	it("keeps signed zero, fractions and out-of-range dividends exact on boxed and f64 operands", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "positive-divisor-remainder",
			config: resolveBuildConfig({}),
			production: true,
			outDir,
		});
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	}, 600000);
});
