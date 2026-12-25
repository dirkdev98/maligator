import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-require-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["the current CommonJS require binding", "main.cjs"],
	["module.require", "module-require/main.cjs"],
])("a load through %s", (_loader, entry) => {
	const fixture = `tests/local/commonjs-require/${entry}`;
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let nodeOutput: string;

	beforeAll(() => {
		nodeOutput = nodeReferenceOutput([fixture]);
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: entry.replaceAll(/\W/g, "-"),
			outDir,
			config: resolveBuildConfig({ engine: { eval: false } }),
		});
	});

	it.each(["compiled", "interpreted"] as const)("matches Node when %s", (backend) => {
		expect(runToStdout(pair[backend])).toBe(nodeOutput);
	});
});
