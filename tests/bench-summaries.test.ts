import { expect, test } from "vitest";
import { summarizeFfiRounds, summarizeWorkerPairs } from "../scripts/bench-summaries.ts";

test("FFI summaries average both middle rounds for every measured metric", () => {
	expect(
		summarizeFfiRounds(
			[
				{ output: { elapsedMs: 3 }, peakRssBytes: 1200, cpuMs: 9, cpuPercent: 70 },
				{ output: { elapsedMs: 1 }, peakRssBytes: 1000, cpuMs: 3, cpuPercent: 50 },
			],
			10_000,
		),
	).toEqual({
		nsPerIterationMedian: 200,
		peakRssBytesMedian: 1100,
		cpuMsMedian: 6,
		cpuPercentMedian: 60,
	});
});

test.each([
	[[1.2, 0.8], 1],
	[[1.2, 0.8, 0.9], 0.9],
] as const)(
	"worker pair summaries report the midpoint without reordering raw samples (%j)",
	(ratios, medianRatio) => {
		expect(summarizeWorkerPairs("serial-compute", [...ratios])).toEqual({
			workload: "serial-compute",
			ratios,
			medianRatio,
		});
	},
);
