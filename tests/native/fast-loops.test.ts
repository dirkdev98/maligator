import { describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

/** What the fixture prints under Node when it only runs what `STATE` names. */
const inNode = (fixture: string, STATE: string) =>
	nodeReferenceOutput([fixture], { env: { ...process.env, STATE } });

describe.each(["conservative", "precise"] as const)(
	"fast loops with %s roots",
	(nativeStackRoots) => {
		it.each([
			["call the method that each object has or inherits by then", "loop-methods.mjs"],
			["store to the field that each object has by then", "loop-field-writes.cjs"],
		])("%s", (_, file) => {
			const fixture = `tests/local/${file}`;
			const binary = buildNativeBinary({
				fixture,
				name: `${file.replace(".", "-")}-${nativeStackRoots}`,
				nativeStackRoots,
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

		it("read the module variables that have a value by then", () => {
			const fixture = "tests/local/loop-module-variables.mjs";
			const binary = buildNativeBinary({
				fixture,
				name: `loop-module-variables-${nativeStackRoots}`,
				nativeStackRoots,
			});
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(
				nodeReferenceOutput([fixture]),
			);
		});
	},
);
