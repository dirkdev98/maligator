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
export const slowdownThreshold = 3;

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
	const ratios = pairs
		.map((pair) => phaseRatio(pair, phase))
		.filter((ratio) => ratio !== undefined);
	if (ratios.length !== pairs.length) return "inconclusive";
	const node = pairs.map((pair) => pair.node[phase]);
	const production = pairs.map((pair) => pair.production[phase]);
	// Stable samples let the paired ratios decide. Noisy samples still decide when even
	// the least favorable pairing of one engine's sample with the other's stays on the
	// same side of the threshold, so a noisy Node runner cannot keep a fixed case open.
	const stable = [node, production].every(
		(samples) => Math.max(...samples) <= 1.5 * Math.min(...samples),
	);
	if (
		ratios.every((ratio) => ratio >= slowdownThreshold) &&
		(stable || Math.min(...production) >= slowdownThreshold * Math.max(...node))
	)
		return "cliff";
	if (
		ratios.every((ratio) => ratio < slowdownThreshold) &&
		(stable || Math.max(...production) < slowdownThreshold * Math.min(...node))
	)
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
