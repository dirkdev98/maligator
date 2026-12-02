import { parseModule } from "meriyah";
import { generate } from "./generator.ts";
import type { Program } from "./generator.ts";
import { programText } from "./program.ts";
import type { CaseResult } from "./runner.ts";

export async function shrink(
	seed: number,
	original: Program,
	result: CaseResult,
	compare: (candidate: Program) => Promise<CaseResult | undefined>,
) {
	if (result.verdict !== "divergence" || !result.signature)
		throw new Error("Reduction needs a stable divergent observation");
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
			if (observed?.verdict === "divergence" && observed.signature === result.signature) {
				best = candidate;
				bestResult = observed;
				break;
			}
		}
	}
	parseModule(best.source);
	return { program: best, result: bestResult };
}
