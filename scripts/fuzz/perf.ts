import { createHash } from "node:crypto";
import { maxPhaseIterations } from "./generator.ts";
import type { Program } from "./generator.ts";

export const phases = ["before", "after"] as const;
export type Phase = (typeof phases)[number];
export function phaseLabel(phase: Phase, transition = "the transition"): string {
	return phase === "before" ? `warm, before ${transition}` : `after ${transition}`;
}
export type PhaseValues = Record<Phase, number>;
export interface Pair {
	node: PhaseValues;
	production: PhaseValues;
}
export interface Measurement {
	iterations: PhaseValues;
	screen: Pair;
	pairs: Array<Pair>;
}

export const confirmationPairs = 4;
const minimumNodeMs = 1;
export const slowdownThreshold = 3.5;

export function validIterations(counts: PhaseValues | undefined): boolean {
	return (
		!!counts &&
		phases.every(
			(p) =>
				Number.isSafeInteger(counts[p]) &&
				counts[p] >= 1 &&
				counts[p] <= maxPhaseIterations,
		)
	);
}

export function phaseRatio(pair: Pair, phase: Phase): number | undefined {
	const node = pair.node[phase];
	const production = pair.production[phase];
	if (
		!Number.isFinite(node) ||
		node < minimumNodeMs ||
		!Number.isFinite(production) ||
		production <= 0
	)
		return;
	return production / node;
}

export function screens(pair: Pair, phase: Phase): boolean {
	return (phaseRatio(pair, phase) ?? 0) >= slowdownThreshold;
}

export function confirmation(
	measurement: Measurement | undefined,
	phase: Phase,
): "cliff" | "under" | "inconclusive" {
	if (
		!measurement ||
		measurement.pairs.length !== confirmationPairs ||
		!validIterations(measurement.iterations)
	)
		return "inconclusive";
	const { pairs } = measurement;
	for (const engine of ["node", "production"] as const) {
		const samples = pairs.map((pair) => pair[engine][phase]);
		if (Math.max(...samples) > 1.5 * Math.min(...samples)) return "inconclusive";
	}
	const ratios = pairs.map((pair) => phaseRatio(pair, phase));
	if (ratios.every((ratio) => ratio !== undefined && ratio >= slowdownThreshold))
		return "cliff";
	if (ratios.every((ratio) => ratio !== undefined && ratio < slowdownThreshold))
		return "under";
	return "inconclusive";
}

export function perfSignature(program: Program, phase: Phase): string {
	if (!program.transitionKind) throw new Error("Missing performance transition kind");
	return createHash("sha256")
		.update(
			JSON.stringify([
				"fuzz-perf",
				program.family,
				program.operation,
				phase,
				program.transitionKind,
			]),
		)
		.digest("hex");
}
