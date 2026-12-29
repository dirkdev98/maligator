import { describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/loop-methods.mjs";

describe.each(["conservative", "precise"] as const)(
	"loops that call a small function with %s roots",
	(nativeStackRoots) => {
		it("call whatever the object of each turn has or inherits by then", () => {
			const binaryPath = buildNativeBinary({
				fixture,
				name: `loop-methods-${nativeStackRoots}`,
				nativeStackRoots,
			});
			expect(
				runToStdout(binaryPath, { env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } }),
			).toBe(nodeReferenceOutput([fixture]));
		});
	},
);
