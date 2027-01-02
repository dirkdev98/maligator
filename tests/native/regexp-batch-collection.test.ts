import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

const fixture = "tests/local/regexp-batch-collection.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-batch-collection-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("RegExp match collection", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves replacement, captures and final matcher state under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `regexp-batch-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				nativeStackRoots: "precise",
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			const expected = nodeReference(fixture, () => nodeReferenceOutput([fixture]));
			for (const target of [pair.compiled, pair.interpreted]) {
				expect(
					runToStdout(target, {
						env: { ...STRESS_ENV, MAL_HOST_GC: "1" },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
			}
		},
	);
});
