import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe.each([
	["conservative", "locked"],
	["precise", "locked"],
	["precise", "mutable"],
] as const)("with %s roots and %s built-ins", (nativeStackRoots, primordials) => {
	it.each([
		[
			"takes elements from whatever comes where a module only puts typed arrays",
			"typed-array-places",
		],
		[
			"looks at a typed array again after what can take its memory",
			"shared-typed-arrays",
		],
		["reads a string by its units however it is kept", "loop-strings"],
		["looks at a string again after a key that ran code", "loop-string-keys"],
		["takes one value for a string and for a `DataView`", "loop-string-or-view"],
		["keeps the sign of a counter that starts below zero", "loop-negative-counters"],
		["reads a field again where a loop may have changed it", "loop-kept-fields"],
		["finds what a method named like one of `Buffer` really gave", "loop-named-buffers"],
		["leaves a long round over typed arrays wherever a guess fails", "packed-rounds"],
		["finds what a table lacks that a round of a cipher counts on", "table-rounds"],
		["takes whatever comes for what a method reads of its receiver", "guessed-fields"],
		["stores a number over an element that it just read", "numbers-over-elements"],
		["never takes the bits of a NaN for another value", "nan-payloads"],
		["adds what is wider than an int32 to what came right before", "digest-rounds"],
		["finds the length of whatever comes to a place", "lengths-by-place"],
		["takes fields out of whatever comes", "destructured-receivers"],
		["adds and removes the last element of whatever comes", "array-ends"],
		["takes whatever comes for the tables of loops in loops", "nested-table-loops"],
	])("%s", (_behaviour, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const binary = buildNativeBinary({
			fixture,
			name: `${name}-${nativeStackRoots}-${primordials}`,
			nativeStackRoots,
			config: resolveBuildConfig({ engine: { primordials } }),
		});
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	});
});
