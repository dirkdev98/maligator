import type { FamilyAnalysis } from "./analysis.ts";
import { dominates, immediateDominators } from "./dominators.ts";
import { mayThrow, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * The accesses that an address needs for each time that it is looked up. That takes as long
 * as the test that it saves one access, so the first pays for it, and it holds a register or a
 * slot for as long as they go on, which the rest has to pay for.
 */
export const MIN_ACCESSES = 1.5;

/** The block that comes with the value of an operation: not the one of a call that threw. */
export function firstBlock(
	ir: FamilyIr,
	{ blockOf }: Pick<FamilyAnalysis, "blockOf">,
	value: number,
): number {
	const block = blockOf[value]!;
	const end = ir.blockStart[block + 1]! - 1;
	return ir.op[end] === Op.Check && mayThrow(ir.op[value]!) ? ir.b[end]! : block;
}

/**
 * Finds the block where one operation saves the most for the accesses that then go by it. It
 * answers for one group of accesses after another, all of which `from` dominates.
 */
export function homeFinder(ir: FamilyIr, analysis: FamilyAnalysis) {
	const { blockOf, dominators } = analysis;
	const forest = analysis.loops;
	const { predecessorStart } = analysis.predecessors;
	const parents = immediateDominators(dominators);
	const depthOf = (block: number) => {
		let depth = 0;
		for (let loop = forest?.innermost[block] ?? 0; loop !== 0; depth++)
			loop = forest!.parent[loop - 1]!;
		return depth;
	};
	const endOf = (block: number) => ir.blockStart[block + 1]! - 1;
	const returns = (block: number) =>
		ir.op[endOf(block)] === Op.Return || ir.op[endOf(block)] === Op.Throw;
	/**
	 * How often a block runs for each time that the one right above it does: four times for
	 * what a loop repeats, and next to nothing for a handler. Of the sides of a branch, the one
	 * that leaves the function or the loop is the rare one, and two that go on are as likely.
	 */
	const turnsOf = (block: number) => {
		const above = parents[block]!;
		const inner = depthOf(above);
		const turns = 4 ** (depthOf(block) - inner);
		if (turns < 1 || predecessorStart[block + 1]! - predecessorStart[block]! !== 1)
			return turns;
		const end = endOf(above);
		if (ir.op[end] === Op.Check) return ir.c[end] === block ? turns / 16 : turns;
		if (ir.op[end] !== Op.Branch) return turns;
		const other = ir.b[end] === block ? ir.c[end]! : ir.b[end]!;
		const leaves = returns(block);
		if (leaves === (returns(other) || depthOf(other) < inner)) return turns / 2;
		return leaves ? turns / 4 : turns;
	};
	// Per block under the top one that may be the home: how often it runs for each time that
	// one does, and how many accesses run with it.
	const runs = new Map<number, number>();
	const reads = new Map<number, number>();
	// Those blocks, each behind the one above it.
	const under: Array<number> = [];
	/**
	 * `counts` is false for an access that gains nothing. The answer is -1 when none pays: no
	 * block has `fewest` accesses for each time that it runs.
	 */
	return (
		accesses: ReadonlyArray<number>,
		from: number,
		counts: (access: number) => boolean = () => true,
		fewest = MIN_ACCESSES,
	): number => {
		let top = blockOf[accesses[0]!]!;
		for (const access of accesses)
			while (!dominates(dominators, top, blockOf[access]!)) top = parents[top]!;
		// Not in what runs again without anything new to find: there one is for all turns, and
		// the accesses of all of them pay for it.
		const least = depthOf(from);
		while (top !== from && depthOf(top) > least) top = parents[top]!;
		runs.clear();
		reads.clear();
		runs.set(top, 1);
		under.length = 0;
		for (const access of accesses) {
			if (!counts(access)) continue;
			const own = blockOf[access]!;
			const known = under.length;
			for (let block = own; !runs.has(block); block = parents[block]!) {
				runs.set(block, 0);
				under.push(block);
			}
			for (let left = known, right = under.length - 1; left < right; left++, right--)
				[under[left], under[right]] = [under[right]!, under[left]!];
			for (let at = known; at < under.length; at++) {
				const block = under[at]!;
				runs.set(block, runs.get(parents[block]!)! * turnsOf(block));
			}
			reads.set(own, (reads.get(own) ?? 0) + runs.get(own)!);
		}
		for (let at = under.length - 1; at >= 0; at--) {
			const above = parents[under[at]!]!;
			reads.set(above, (reads.get(above) ?? 0) + (reads.get(under[at]!) ?? 0));
		}
		// Where it saves most: a block further down leaves out the accesses beside it, and
		// runs less often for the ones that it has.
		let home = -1;
		let saved = 0;
		for (const [block, read] of reads) {
			const own = runs.get(block)!;
			if (depthOf(block) > least) continue;
			if (read < fewest * own || read - own < saved) continue;
			if (read - own === saved && home >= 0 && !dominates(dominators, block, home))
				continue;
			home = block;
			saved = read - own;
		}
		return home;
	};
}
