import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

const fixture = "tests/local/regexp-discarded-result.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-regexp-discarded-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("discarded regexp exec results", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves exec effects and captured callees under %s primordials",
		(primordials) => {
			const expected = nodeReference(fixture, () => nodeReferenceOutput([fixture]));
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `regexp-discarded-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				for (const stress of [{}, STRESS_ENV]) {
					expect(runToStdout(binary, { env: stress, timeoutMs: 60_000 })).toBe(expected);
				}
			}
		},
	);
});
