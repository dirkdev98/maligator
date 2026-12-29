import type { FamilyAnalysis } from "./analysis.ts";
import { immediateDominators } from "./dominators.ts";
import { CalleeTest, FamilyFlag, lacksFamilyFlag, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

type Graph = Pick<FamilyAnalysis, "predecessors" | "dominators">;

/**
 * Per block: one more than the last `IsCallee` whose failure every way to the block needs, of
 * the tests that `counts`, or 0. Undefined without such a block. Beside a copy of a callee's
 * body, those are the blocks of the call for any other function.
 */
export function blocksOfOtherCallees(
	ir: FamilyIr,
	analysis: Graph,
	counts: (test: number) => boolean,
): Int32Array | undefined {
	if (lacksFamilyFlag(ir, FamilyFlag.guards)) return undefined;
	let found: Int32Array | undefined;
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		const test = ir.a[last]!;
		if (ir.op[last] !== Op.Branch || ir.op[test] !== Op.IsCallee || !counts(test))
			continue;
		const other = ir.c[last]!;
		const { predecessorStart } = analysis.predecessors;
		if (predecessorStart[other + 1]! - predecessorStart[other]! !== 1) continue;
		found ??= new Int32Array(ir.blocks);
		found[other] = test + 1;
	}
	if (found === undefined) return undefined;
	// A block comes after the one that dominates it.
	const parents = immediateDominators(analysis.dominators);
	for (let block = 1; block < ir.blocks; block++)
		if (found[block] === 0 && parents[block]! >= 0)
			found[block] = found[parents[block]!]!;
	return found;
}

/**
 * `blocksOfOtherCallees` for the tests that a guard took over, so for the blocks that only
 * code without guesses gets to.
 */
export function blocksWithoutGuesses(
	ir: FamilyIr,
	analysis: Graph,
): Int32Array | undefined {
	return blocksOfOtherCallees(ir, analysis, (test) => ir.c[test] === CalleeTest.found);
}
