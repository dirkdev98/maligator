import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/data-view-region.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-data-view-region-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

describe.each(["locked", "mutable"] as const)(
	"DataView accessor loops with %s primordials",
	(primordials) => {
		let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;

		beforeAll(() => {
			pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `data-view-region-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
		}, 600_000);

		it("matches Node for every type, byte order, window and replaced accessor", () => {
			for (const binary of [pair.compiled, pair.interpreted])
				expect(runToStdout(binary)).toBe(expected);
		});

		it("matches Node across GC stress", () => {
			expect(runToStdout(pair.compiled, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
				expected,
			);
		});
	},
);
