import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	runToStdout,
} from "../../src/test-harness.ts";

describe("shared IEEE-754 binary16 conversion", () => {
	it.each([
		["compiled", true],
		["interpreted", false],
	])(
		"matches Node for binary16 conversions and view copies in %s mode",
		(_name, compiled) => {
			const fixture = "tests/local/float16.js";
			const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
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
