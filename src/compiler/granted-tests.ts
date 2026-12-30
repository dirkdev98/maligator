import type { FamilyAnalysis } from "./analysis.ts";
import { immediateDominators } from "./dominators.ts";
import { CalleeTest, FamilyFlag, lacksFamilyFlag, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

type Graph = Pick<FamilyAnalysis, "predecessors" | "dominators">;

/**
 * Per block: one more than the last test that every way to the block needs to go the other
 * way, of the tests that `counts`, or 0. Undefined without such a block. That is a function
 * that is no `IsCallee` or a missing element that an `IsEmpty` finds. Beside a copy of a
 * callee's body, those are the blocks of the call for any other function.
 */
export function blocksOfOtherAnswers(
	ir: FamilyIr,
	analysis: Graph,
	counts: (test: number) => boolean,
): Int32Array | undefined {
	if (
		lacksFamilyFlag(ir, FamilyFlag.guards) &&
		lacksFamilyFlag(ir, FamilyFlag.elementReads)
	)
		return undefined;
	let found: Int32Array | undefined;
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Branch) continue;
		const test = ir.a[last]!;
		const asksEmpty = ir.op[test] === Op.IsEmpty;
		if ((!asksEmpty && ir.op[test] !== Op.IsCallee) || !counts(test)) continue;
		const other = asksEmpty ? ir.b[last]! : ir.c[last]!;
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
 * `blocksOfOtherAnswers` for the tests that a guard took over, so for the blocks that only
 * code without guesses gets to.
 */
export function blocksWithoutGuesses(
	ir: FamilyIr,
	analysis: Graph,
): Int32Array | undefined {
	return blocksOfOtherAnswers(ir, analysis, (test) =>
		ir.op[test] === Op.IsEmpty ? ir.b[test] === 1 : ir.c[test] === CalleeTest.found,
	);
}

/**
 * Where the branch that ends a block goes for another answer than the one a guard found, or
 * -1. Code with guesses never goes there if that is the only way to it.
 */
export function declinedWay(ir: FamilyIr, block: number): number {
	const last = ir.blockStart[block + 1]! - 1;
	if (ir.op[last] !== Op.Branch) return -1;
	const test = ir.a[last]!;
	if (ir.op[test] === Op.IsCallee)
		return ir.c[test] === CalleeTest.found ? ir.c[last]! : -1;
	return ir.op[test] === Op.IsEmpty && ir.b[test] === 1 ? ir.b[last]! : -1;
}
