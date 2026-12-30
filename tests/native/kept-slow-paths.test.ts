import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/kept-slow-paths.mjs";
const receivers = "tests/local/site-receivers.mjs";

describe.each([
	{ nativeStackRoots: "conservative", realms: false },
	{ nativeStackRoots: "conservative", realms: true },
	{ nativeStackRoots: "precise", realms: false },
] as const)(
	"slow paths with $nativeStackRoots roots (realms: $realms)",
	({ nativeStackRoots, realms }) => {
		it("preserves values across a throwing, collecting or reentrant accessor and a version exit", () => {
			const binaryPath = buildNativeBinary({
				fixture,
				name: `kept-slow-paths-${nativeStackRoots}-${realms}`,
				nativeStackRoots,
				config: resolveBuildConfig({ engine: { realms } }),
			});
			expect(
				runToStdout(binaryPath, {
					env: { MAL_HOST_GC: "1", MAL_GC_VERIFY: "1" },
				}),
			).toBe(nodeReferenceOutput(["--expose-gc", fixture]));
		});

		it("reads the field that each object has, whatever its site read before", () => {
			const binaryPath = buildNativeBinary({
				fixture: receivers,
				name: `site-receivers-${nativeStackRoots}-${realms}`,
				nativeStackRoots,
				config: resolveBuildConfig({ engine: { realms } }),
			});
			const expected = nodeReferenceOutput([receivers]);
			expect(runToStdout(binaryPath, {})).toBe(expected);
			expect(runToStdout(binaryPath, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
				expected,
			);
		});
	},
);
