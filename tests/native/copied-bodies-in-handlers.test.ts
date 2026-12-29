import { describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/copied-bodies-in-handlers.mjs";

describe.each(["conservative", "precise"] as const)(
	"copied bodies under a handler with %s roots",
	(nativeStackRoots) => {
		it("throw what and where their functions would", () => {
			const binaryPath = buildNativeBinary({
				fixture,
				name: `copied-bodies-in-handlers-${nativeStackRoots}`,
				nativeStackRoots,
			});
			expect(
				runToStdout(binaryPath, { env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } }),
			).toBe(nodeReferenceOutput([fixture]));
		});
	},
);
