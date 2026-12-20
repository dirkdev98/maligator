import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

function compileAndCompare(fixture: string) {
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-unreachable-method-bodies-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "unreachable-method-bodies",
			config: resolveBuildConfig({}),
			outDir,
		});
		expect(runToStdout(pair.compiled)).toBe(expected);
		expect(runToStdout(pair.interpreted)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}

it("preserves the identities of class methods whose bodies cannot run", () => {
	compileAndCompare("tests/local/unreachable-method-bodies.mjs");
});

it("keeps host reads of a method made enumerable by a Proxy descriptor trap", () => {
	compileAndCompare("tests/local/proxy-method-descriptor.mjs");
});
