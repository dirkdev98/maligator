import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/native-callback-discovery.js";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-callback-discovery-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("builtin-only callback entry discovery", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves canonical fallback and captures with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `callback-discovery-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { eval: false, realms: false, primordials },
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
