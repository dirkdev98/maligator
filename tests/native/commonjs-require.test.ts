import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/commonjs-require/main.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-require-"));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let nodeOutput: string;

beforeAll(() => {
	nodeOutput = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "commonjs-require",
		outDir,
		config: resolveBuildConfig({ engine: { eval: false } }),
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each(["compiled", "interpreted"] as const)(
	"loads through the current CommonJS require binding on the %s backend",
	(backend) => {
		expect(runToStdout(pair[backend])).toBe(nodeOutput);
	},
);
