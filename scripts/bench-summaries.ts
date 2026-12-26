import { median } from "../bench/poc/controls/command.ts";

interface FfiRound {
	readonly output: { readonly elapsedMs: number };
	readonly peakRssBytes: number;
	readonly cpuMs: number;
	readonly cpuPercent: number;
}

export function summarizeFfiRounds(rounds: ReadonlyArray<FfiRound>, iterations: number) {
	return {
		nsPerIterationMedian: median(
			rounds.map(({ output }) => (output.elapsedMs * 1e6) / iterations),
		),
		peakRssBytesMedian: median(rounds.map(({ peakRssBytes }) => peakRssBytes)),
		cpuMsMedian: median(rounds.map(({ cpuMs }) => cpuMs)),
		cpuPercentMedian: median(rounds.map(({ cpuPercent }) => cpuPercent)),
	};
}

export function summarizeWorkerPairs(workload: string, ratios: ReadonlyArray<number>) {
	return { workload, ratios, medianRatio: median(ratios) };
}
