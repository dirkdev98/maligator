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

const fixture = "tests/local/numeric-fusion-chains.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-numeric-fusion-chains-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("numeric fusion chains", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves primitive chains and coercive fallbacks with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "numeric-fusion-chains",
				outDir,
				mainFile: HOST_MAIN,
				nativeStackRoots: "precise",
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			const expected = nodeReferenceOutput([fixture]);
			for (const binary of [pair.compiled, pair.interpreted])
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		},
		600000,
	);

	it("keeps a large body's fused int32 chains exact as its input turns into a double, -0 or a numeric string", () => {
		const fixture = "tests/local/numeric-fusion-large-body.js";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "numeric-fusion-large-body",
			outDir,
			production: true,
			config: resolveBuildConfig({}),
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	}, 600000);
});
