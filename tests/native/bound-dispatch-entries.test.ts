import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/bound-dispatch-entries.cjs";

describe.each(["locked", "mutable"] as const)(
	"bound functions called where the callee differs, with %s primordials",
	(primordials) => {
		it("get the receiver and arguments that they were bound to before those of the call", () => {
			const binaryPath = buildNativeBinary({
				fixture,
				name: `bound-dispatch-entries-${primordials}`,
				config: resolveBuildConfig({
					engine: { primordials, realms: primordials === "mutable" },
				}),
			});
			expect(
				runToStdout(binaryPath, { env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } }),
			).toBe(nodeReferenceOutput([fixture]));
		});
	},
);
