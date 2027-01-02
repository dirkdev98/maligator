import { beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/typed-array-conversion.mjs";
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "typed-array-conversion",
		evalEnabled: false,
	});
});

it.each([
	["converts every numeric kind pair at a target offset", "numeric"],
	["copies all 64 bits between the BigInt kinds", "bigint"],
	["snapshots overlapping cross-kind set sources", "set-overlap"],
	["reads overlapping cross-kind slice sources in order", "slice-overlap"],
	["converts elements over shared backings", "shared"],
	["converts elements in a typed-array constructor", "constructor"],
	["converts a slice into the species element kind", "species"],
	["converts a numeric typed array into Buffer bytes", "buffer"],
	["honors a typed array's overridden iterator in from", "iterator"],
	["converts numeric arguments to each typed-array kind in of", "of-numeric"],
	["exposes preceding writes during argument coercion in of", "of-coercion"],
])("%s", (_behavior, selector) => {
	const env = { ...process.env, MAL_TA_CONVERSION_CASE: selector };
	expect(runToStdout(binary, { env })).toBe(nodeReferenceOutput([fixture], { env }));
});
