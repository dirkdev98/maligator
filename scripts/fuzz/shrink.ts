import { parseModule } from "meriyah";
import { generate } from "./generator.ts";
import type { Program } from "./generator.ts";
import { confirmation, screens } from "./perf.ts";
import type { Phase } from "./perf.ts";
import { programText } from "./program.ts";
import { classify } from "./runner.ts";
import type { CaseResult } from "./runner.ts";

// Compares observations without the shape, so a reduction may drop a shape the
// divergence doesn't need and the finding then takes the plain shape's signature.
function shapeless(program: Program, result: CaseResult) {
	return classify({ ...program, shape: undefined }, result.outcomes).signature;
}

export async function shrink(
	seed: number,
	original: Program,
	result: CaseResult,
	compare: (candidate: Program) => Promise<CaseResult | undefined>,
) {
	if (result.verdict !== "divergence" || !result.signature)
		throw new Error("Reduction needs a stable divergent observation");
	const target = shapeless(original, result);
	let best = original;
	let bestResult = result;
	// Family and operation identify the observation being reduced.
	for (let i = best.choices.length - 1; i >= (original.fixedChoices ?? 2); i--) {
		for (let value = 0; value < best.choices[i]!; value++) {
			const choices = [...best.choices];
			choices[i] = value;
			const candidate = generate(seed, choices);
			const observed =
				programText(candidate) === programText(best)
					? bestResult
					: await compare(candidate);
			if (
				observed?.verdict === "divergence" &&
				shapeless(candidate, observed) === target
			) {
				best = candidate;
				bestResult = observed;
				break;
			}
		}
	}
	parseModule(best.source);
	return { program: best, result: bestResult };
}

/**
 * Drops the shape choices a confirmed slowdown doesn't need: all of them at once, then each
 * from the last. One slow operation then files one issue rather than one per shape, while a
 * slowdown that only a shape shows keeps that shape and its own signature.
 */
export async function shrinkSlowdown(
	seed: number,
	original: Program,
	result: CaseResult,
	phase: Phase,
	compare: (candidate: Program) => Promise<CaseResult | undefined>,
) {
	let best = original;
	let bestResult = result;
	const slots = original.shapeChoices ?? [];
	for (const zeroed of [slots, ...[...slots].reverse().map((slot) => [slot])]) {
		if (zeroed.every((slot) => best.choices[slot] === 0)) continue;
		const choices = [...best.choices];
		for (const slot of zeroed) choices[slot] = 0;
		const candidate = generate(seed, choices);
		const observed = await compare(candidate);
		const m = observed?.measurement;
		if (
			observed?.verdict === "agreement" &&
			m &&
			screens(m.screen, phase) &&
			confirmation(m, phase) === "cliff"
		) {
			best = candidate;
			bestResult = observed;
		}
	}
	return { program: best, result: bestResult };
}
