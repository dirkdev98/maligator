import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/fetch-content-codings.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-fetch-content-codings-"));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;
beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 20000,
	});
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "fetch-content-codings",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({ engine: { eval: false } }),
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)(
	"%s fetch content codings",
	(backend) => {
		it("decodes stacked content codings the way Node's fetch does", () => {
			expect(runToStdout(pair[backend], { timeoutMs: 20000 })).toBe(expected);
		});
	},
);
