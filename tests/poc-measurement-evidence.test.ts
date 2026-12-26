import { expect, test } from "vitest";
import { watchParitySample } from "../bench/poc/large-edits/fixture.ts";

test.each([
	[1, 1, "full"],
	[1, 2, "full"],
	[2, 2, "full"],
	[2, 20, undefined],
	[20, 20, "full"],
	[20, 21, "single"],
	[21, 21, "full"],
] as const)(
	"checks edit %d of %d against the appropriate oracle inputs",
	(edit, total, expected) => {
		expect(watchParitySample(edit, total, 20)).toBe(expected);
	},
);
