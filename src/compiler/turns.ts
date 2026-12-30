import { isBrief } from "./effects.ts";
import { declinedWay } from "./granted-tests.ts";
import { Op, successors } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { Type } from "./value-types.ts";

/** What runs between two visits of the header of a loop. */
export interface Turn {
	readonly blocks: ReadonlySet<number>;
	/**
	 * An operation that can keep a turn from being short: one that runs code of the program or
	 * makes garbage even if its operands are Numbers, or the end of a turn of a loop inside,
	 * which polls by itself.
	 */
	readonly slow: number | undefined;
}

/** Per block: the blocks that go there. */
export function waysInto(ir: FamilyIr): ReadonlyArray<ReadonlyArray<number>> {
	const ways = Array.from({ length: ir.blocks }, (): Array<number> => []);
	for (let block = 0; block < ir.blocks; block++)
		for (const to of successors(ir, block)) ways[to]!.push(block);
	return ways;
}

/**
 * A turn of the loop at `header`, whose blocks can be anywhere behind that. What only runs
 * after a guard found another answer isn't in it: code that guesses leaves the loop there.
 */
export function turnOf(
	ir: FamilyIr,
	header: number,
	ways: ReadonlyArray<ReadonlyArray<number>>,
): Turn {
	const blocks = new Set([header, ...ways[header]!.filter((from) => from >= header)]);
	for (const block of blocks)
		if (block !== header) for (const from of ways[block]!) blocks.add(from);
	const reached = new Set([header]);
	for (const block of reached) {
		const end = ir.blockStart[block + 1]!;
		for (let index = ir.blockStart[block]!; index < end; index++)
			if (!isBrief(ir, index, () => Type.number)) return { blocks, slow: index };
		const declined = declinedWay(ir, block);
		for (const to of successors(ir, block)) {
			if (!blocks.has(to) || (to === declined && ways[to]!.length === 1)) continue;
			if (to <= block && to !== header) return { blocks, slow: end - 1 };
			reached.add(to);
		}
	}
	return { blocks, slow: undefined };
}

/** The Number that a value always is, or NaN. */
export function numberAt(ir: FamilyIr, value: number): number {
	return ir.op[value] === Op.Number ? ir.constants[ir.a[value]!]! : Number.NaN;
}
