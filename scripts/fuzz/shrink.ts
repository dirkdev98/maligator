import { requireModuleSyntax } from "../../src/compiler/frontend/entries-syntax.ts";
import { generate, sides } from "./generator.ts";
import type { Program } from "./generator.ts";
import { confirmation, screens } from "./perf.ts";
import type { Phase } from "./perf.ts";
import { programText } from "./program.ts";
import { classify } from "./runner.ts";
import type { CaseResult } from "./runner.ts";

const sidedLabel = new RegExp(`^(before|after)\\.(?:${sides.join("|")})\\.`, "gm");
const unsided = (text: string) => text.replace(sidedLabel, "$1.");

// Compares observations without the shape and without naming the operations or the part
// that observed them, so a reduction may drop a shape or an operation the divergence
// doesn't need, and the finding then takes the signature of what remains.
function reductionKey(program: Program, result: CaseResult) {
	const outcomes = Object.fromEntries(
		Object.entries(result.outcomes).map(([engine, outcome]) => [
			engine,
			{
				...outcome,
				output: unsided(outcome.output),
				hotOutput:
					outcome.hotOutput === undefined ? undefined : unsided(outcome.hotOutput),
			},
		]),
	) as CaseResult["outcomes"];
	return classify(
		{
			...program,
			shape: undefined,
			family: "",
			operation: "",
			labels: program.labels.map(unsided),
		},
		outcomes,
	).signature;
}

export async function shrink(
	seed: number,
	original: Program,
	result: CaseResult,
	compare: (candidate: Program) => Promise<CaseResult | undefined>,
) {
	if (result.verdict !== "divergence" || !result.signature)
		throw new Error("Reduction needs a stable divergent observation");
	const target = reductionKey(original, result);
	let best = original;
	let bestResult = result;
	// Families and operations identify the observation being reduced; dropping an
	// operation goes through its drop choice instead.
	const operationSlots = new Set(original.operationChoices);
	for (let i = best.choices.length - 1; i >= (original.fixedChoices ?? 2); i--) {
		if (operationSlots.has(i)) continue;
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
				reductionKey(candidate, observed) === target
			) {
				best = candidate;
				bestResult = observed;
				break;
			}
		}
	}
	requireModuleSyntax(best.source, "case.js");
	return { program: best, result: bestResult };
}

/**
 * Drops the operations and shape choices a confirmed slowdown doesn't need: each operation
 * from the last, then all shape choices at once, then each from the last. A size choice
 * that zeroing can't drop then steps up from its smallest value, so scaffolding and
 * receiver sites shrink to the smallest size that still shows the slowdown. One slow
 * operation then files one issue rather than one per shape or companion operation, while
 * a slowdown that only a shape or a combination shows keeps it and its own signature.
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
	const attempt = async (choices: Array<number>) => {
		const candidate = generate(seed, choices);
		// A choice the program doesn't use, such as the size of an undrawn helper, needs
		// no measurement.
		if (programText(candidate) === programText(best)) {
			best = candidate;
			return true;
		}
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
			return true;
		}
		return false;
	};
	const slots = original.shapeChoices ?? [];
	const drops = [...(original.dropChoices ?? [])].reverse().map((slot) => [slot]);
	for (const zeroed of [...drops, slots, ...[...slots].reverse().map((slot) => [slot])]) {
		if (zeroed.every((slot) => best.choices[slot] === 0)) continue;
		const choices = [...best.choices];
		for (const slot of zeroed) choices[slot] = 0;
		await attempt(choices);
	}
	for (const slot of original.sizeChoices ?? []) {
		for (let value = 1; value < best.choices[slot]!; value++)
			if (await attempt(best.choices.with(slot, value))) break;
	}
	return { program: best, result: bestResult };
}
