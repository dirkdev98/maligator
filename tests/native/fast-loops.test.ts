import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

// Some of these loops only get a fast version where the program can't replace a built-in.
const config = resolveBuildConfig({ engine: { primordials: "locked" } });

/** What the fixture prints under Node when it only runs what `STATE` names. */
const inNode = (fixture: string, STATE: string) =>
	nodeReferenceOutput([fixture], { env: { ...process.env, STATE } });

describe.each(["conservative", "precise"] as const)(
	"fast loops with %s roots",
	(nativeStackRoots) => {
		it.each([
			["call the method that each object has or inherits by then", "loop-methods.mjs"],
			["store to the field that each object has by then", "loop-field-writes.cjs"],
			["read and write the bytes that each view has by then", "loop-data-views.mjs"],
			["use what an object from before the loop has by then", "loop-held-objects.mjs"],
		])("%s", (_, file) => {
			const fixture = `tests/local/${file}`;
			const binary = buildNativeBinary({
				fixture,
				name: `${file.replace(".", "-")}-${nativeStackRoots}`,
				nativeStackRoots,
				config,
			});
			const states = inNode(fixture, "names")
				.split("\n")
				.filter((line) => line.startsWith("state "))
				.map((line) => line.slice("state ".length));
			expect(states).not.toEqual([]);
			for (const STATE of states)
				expect(runToStdout(binary, { env: { ...STRESS_ENV, STATE } })).toBe(
					inNode(fixture, STATE),
				);
		});

		it.each([
			[
				"read the module variables that have a value by then",
				"loop-module-variables.mjs",
			],
			["see what changed while their function was suspended", "loops-in-coroutines.mjs"],
			["count up to any limit", "loop-count-limits.mjs"],
			["swap array elements after comparing them", "loop-index-swaps.mjs"],
			["keep the typed arrays of a probing loop", "loop-table-collisions.mjs"],
			["count through typed arrays in both loops", "loop-index-counters.mjs"],
			["read each row as it is on that turn", "loop-array-rows.mjs"],
			["keep rows from an unchanged source array", "loop-kept-rows.mjs"],
			["keep what they use through a collection between turns", "loop-long-counts.mjs"],
		])("%s", (_, file) => {
			const fixture = `tests/local/${file}`;
			const binary = buildNativeBinary({
				fixture,
				name: `${file.replace(".", "-")}-${nativeStackRoots}`,
				nativeStackRoots,
				config,
			});
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(
				nodeReferenceOutput([fixture]),
			);
		});
	},
);
