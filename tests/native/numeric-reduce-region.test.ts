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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/numeric-reduce-region.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-numeric-reduce-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("numeric reduction invocation", () => {
	it.each(["mutable", "locked"] as const)(
		"resumes boxed values without replay and keeps live captures under %s primordials",
		(primordials) => {
			const expected = nodeReferenceOutput([fixture]);
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `numeric-reduce-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, {
							env: { MAL_HOST_GC: "1", ...stress },
							timeoutMs: 60_000,
						}),
					).toBe(expected);
		},
		600_000,
	);
});
