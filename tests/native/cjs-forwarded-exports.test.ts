import { expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const directory = "tests/local/cjs-forwarded-exports";

it("snapshots names from the resolved CommonJS re-export graph after evaluation", () => {
	const fixture = `${directory}/named.mjs`;
	const binary = buildNativeBinary({ fixture, name: "cjs-forwarded-exports" });
	expect(runToStdout(binary)).toBe(nodeReferenceOutput([fixture]));
});

it("rejects a name assigned through a computed CommonJS export key", () => {
	expect(() =>
		buildNativeBinary({
			fixture: `${directory}/missing.mjs`,
			name: "cjs-undetected-export",
		}),
	).toThrow('"fixture-forwarded-exports" has no export `undetected`');
});
