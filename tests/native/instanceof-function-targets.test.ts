import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/instanceof-function-targets.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-instanceof-function-targets-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("instanceof against function targets", () => {
	let expected: string;
	let binaries: Record<"compiled" | "interpreted", string>;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "instanceof-function-targets",
			evalEnabled: true,
			outDir,
			nativeStackRoots: "precise",
		});
		binaries = { compiled, interpreted };
	}, 1_200_000);

	it.each(["compiled", "interpreted"] as const)(
		"answer every target kind as Node does in %s mode",
		(mode) => {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binaries[mode], {
						env: { MAL_HOST_GC: "1", ...stress },
						timeoutMs: 120_000,
					}),
				).toBe(expected);
			}
		},
	);
});
