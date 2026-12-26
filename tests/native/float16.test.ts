import { beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/float16.js";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

describe("shared IEEE-754 binary16 conversion", () => {
	it.each([
		["compiled", true],
		["interpreted", false],
	])(
		"matches Node for binary16 conversions and view copies in %s mode",
		(_name, compiled) => {
			const binary = buildNativeBinary({
				fixture,
				name: `float16-${compiled ? "compiled" : "interpreted"}`,
				compiled,
			});
			const actual = runToStdout(binary);
			assertResultPass(actual);
			expect(actual).toBe(expected);
		},
	);
});
