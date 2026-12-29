import { describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/kept-slow-paths.mjs";

describe.each(["conservative", "precise"] as const)(
	"slow paths with %s roots",
	(nativeStackRoots) => {
		it("preserves values across a throwing, collecting or reentrant accessor and a version exit", () => {
			const binaryPath = buildNativeBinary({
				fixture,
				name: `kept-slow-paths-${nativeStackRoots}`,
				nativeStackRoots,
			});
			expect(
				runToStdout(binaryPath, {
					env: { MAL_HOST_GC: "1", MAL_GC_VERIFY: "1" },
				}),
			).toBe(nodeReferenceOutput(["--expose-gc", fixture]));
		});
	},
);
