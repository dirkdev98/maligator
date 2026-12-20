import { describe, expect, test } from "vitest";
import {
	growthRatio,
	judge,
	schedulingAllowanceMs,
} from "../bench/poc/workloads/criteria.ts";
import type { Bound } from "../bench/poc/workloads/criteria.ts";

describe("workload criteria", () => {
	test.each([
		{ inProcessMs: 10, allowanceMs: 2 },
		{ inProcessMs: 100, allowanceMs: 5 },
	])(
		"default scheduling may add $allowanceMs ms over $inProcessMs ms in-process",
		({ inProcessMs, allowanceMs }) => {
			expect(schedulingAllowanceMs(inProcessMs)).toBeCloseTo(allowanceMs);
		},
	);

	test("growth is measured after the empty program's fixed cost", () => {
		// 4x the work over a 100 ms fixed cost: 140 -> 260 is 4x, not the raw 1.86x.
		expect(growthRatio(140, 260, 100)).toBe(4);
	});

	test.each<{ bound: Bound; value: number; pass: boolean }>([
		{ bound: "max", value: 5, pass: true },
		{ bound: "max", value: 5.01, pass: false },
		{ bound: "min", value: 5, pass: true },
		{ bound: "min", value: 4.99, pass: false },
		{ bound: "equal", value: 5, pass: true },
		{ bound: "equal", value: 6, pass: false },
		{ bound: "max", value: Number.NaN, pass: false },
	])("a $bound bound of 5 judges $value as pass: $pass", ({ bound, value, pass }) => {
		const criterion = {
			workload: "w",
			id: "c",
			source: "B4",
			rule: "r",
			limit: 5,
			bound,
			unit: "x",
		};
		expect(judge(criterion, value).pass).toBe(pass);
	});
});
