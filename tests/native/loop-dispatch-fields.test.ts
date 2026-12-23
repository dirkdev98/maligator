import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/loop-dispatch-fields.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-loop-dispatch-fields-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const expected = nodeReferenceOutput([fixture]);

describe("numeric loops over guessed methods and class instance fields", () => {
	it.each([
		["locked", {}],
		["mutable", { engine: { primordials: "mutable" as const } }],
	])(
		"call each receiver's own method and read each element's own field with %s primordials",
		(name, config) => {
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `loop-dispatch-fields-${name}`,
				config: resolveBuildConfig(config),
				outDir,
			});
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
					expected,
				);
			}
		},
		600_000,
	);
});
