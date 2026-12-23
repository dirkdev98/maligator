import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/interpreter-number-fast-paths.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-interpreter-number-fast-paths-"));
const worlds = {
	locked: resolveBuildConfig({}),
	open: resolveBuildConfig({
		engine: { primordials: "mutable", eval: true, realms: true },
	}),
};

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("number operands", () => {
	const binaries = new Map<
		string,
		ReturnType<typeof buildBackendPairFromOneProgramImage>
	>();

	beforeAll(() => {
		for (const [world, config] of Object.entries(worlds)) {
			binaries.set(
				world,
				buildBackendPairFromOneProgramImage({
					fixture,
					name: `interpreter-number-fast-paths-${world}`,
					outDir,
					config,
				}),
			);
		}
	}, 1_200_000);

	it("matches Node for unary, Math, DataView and typed-array length operands and their fallbacks", () => {
		for (const fallbacks of ["0", "1"]) {
			const env = { MAL_TEST_NUMBER_FALLBACKS: fallbacks };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const [world, pair] of binaries)
				for (const backend of ["compiled", "interpreted"] as const)
					expect(
						runToStdout(pair[backend], { env }),
						`${world} ${backend} fallbacks=${fallbacks}`,
					).toBe(expected);
		}
	});
});
