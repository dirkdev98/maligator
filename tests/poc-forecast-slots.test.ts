import { expect, test } from "vitest";
import { resolvedCompileSlots } from "../bench/poc/forecast/model.ts";

test.each([
	[{ helpers: 1, coordinatorCompiles: true }, 2],
	[{ helpers: 3, coordinatorCompiles: true }, 4],
	[{ helpers: 3, coordinatorCompiles: false }, 3],
	[{ helpers: 0, coordinatorCompiles: true }, 1],
] as const)(
	"counts the participants that can compile in a resolved schedule %j",
	(schedule, slots) => {
		expect(resolvedCompileSlots(schedule)).toBe(slots);
	},
);

test("cannot compute slot capacity from a trace without a schedule", () => {
	expect(() => resolvedCompileSlots(undefined)).toThrow(/missing the resolved/);
});
