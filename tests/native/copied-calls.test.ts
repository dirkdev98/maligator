import { describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/copied-calls.mjs";

describe.each(["conservative", "precise"] as const)(
	"copied bodies that make calls with %s roots",
	(nativeStackRoots) => {
		it("reach the functions that their own would, as those change", () => {
			const binaryPath = buildNativeBinary({
				fixture,
				name: `copied-calls-${nativeStackRoots}`,
				nativeStackRoots,
			});
			const expected = nodeReferenceOutput([fixture]);
			expect(runToStdout(binaryPath)).toBe(expected);
			expect(
				runToStdout(binaryPath, { env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } }),
			).toBe(expected);
		});
	},
);
