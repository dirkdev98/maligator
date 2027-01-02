import { FamilyAnalysis } from "./analysis.ts";
import { immediateDominators } from "./dominators.ts";
import { blocksWithoutGuesses } from "./granted-tests.ts";
import {
	ARRAY_VIEW,
	FamilyFlag,
	Forwarding,
	lacksFamilyFlag,
	Op,
	STRING_VIEW,
	toGraph,
	ViewTest,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { FIXED_ELEMENTS } from "./machine.ts";
import { leastAndMost } from "./types.ts";
import { endsItself, looksElsewhere } from "./views.ts";

/** The accesses of a block whose own keys the array may lack from which on it likely has all. */
const MIN_UNCERTAIN = 4;

/**
 * One comparison with the length of an array for several accesses whose keys have bounds:
 * `state[0]` to `state[15]`, or `box[0x300 | (word & 0xff)]`. Code that guesses leaves after
 * most reads that find no element. So once one found that a certain index has an element,
 * the accesses after it whose key is at most that index have one as well.
 *
 * The first access of a block compares the largest index that these reads need whatever
 * their keys turn out to be, in place of its own key. In an array without that index one of
 * them leaves in any case, so to leave early costs nothing. That isn't so for the largest
 * index that a mask allows: a table of 128 can do for `table[word & 0xff]`. Nor for one
 * that only a store needs, which a typed array ignores past its end. Those count when a
 * block has enough of them, as a round of a cipher does, whose arrays then hold them all.
 */
export function shareBounds(ir: FamilyIr): FamilyIr {
	if (
		lacksFamilyFlag(ir, FamilyFlag.elementReads) &&
		lacksFamilyFlag(ir, FamilyFlag.elementWrites)
	)
		return ir;
	const byLength = boundedAccesses(ir);
	if (byLength.size === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { blockOf } = analysis;
	const parents = immediateDominators(analysis.dominators);
	const unguessed = blocksWithoutGuesses(ir, analysis);
	/** By an access that leaves without an element: the index that it compares, or -1 for its key. */
	const compared = new Map<number, number>();
	const proven = new Set<number>();
	for (const all of byLength.values()) {
		const blocks = new Map<number, Array<Access>>();
		for (const access of all) {
			const block = blockOf[access.index]!;
			if (unguessed?.[block]) continue;
			const known = blocks.get(block);
			if (known === undefined) blocks.set(block, [access]);
			else known.push(access);
		}
		const above = (block: number): number => {
			let parent = parents[block]!;
			while (parent >= 0 && !blocks.has(parent)) parent = parents[parent]!;
			return parent;
		};
		/** By block: the least that any key can be at most in the blocks it dominates. */
		const below = new Map<number, number>();
		for (const [block, accesses] of [...blocks].reverse()) {
			const parent = above(block);
			let most = Math.min(below.get(block) ?? Infinity, below.get(parent) ?? Infinity);
			for (const access of accesses) most = Math.min(most, access.most);
			below.set(parent, most);
		}
		/** By block: the largest index that is known to have an element after it. */
		const present = new Map<number, number>();
		for (const [block, accesses] of blocks) {
			let needed = -1;
			for (const { least, leaves } of accesses)
				if (leaves) needed = Math.max(needed, least);
			const uncertain = accesses.filter(({ most }) => most > needed);
			if (uncertain.length >= MIN_UNCERTAIN)
				needed = Math.max(...uncertain.map(({ most }) => most));
			const isProvable = (most: number) => most <= needed;
			const lastProvable = isProvable(below.get(block) ?? Infinity)
				? Infinity
				: accesses.findLastIndex(({ most }) => isProvable(most));
			let found = present.get(above(block)) ?? -1;
			for (const [at, { index, least, most, leaves }] of accesses.entries()) {
				if (most <= found) proven.add(index);
				else if (at < lastProvable && isProvable(most)) {
					compared.set(index, needed);
					found = needed;
				} else if (leaves && found >= 0) {
					compared.set(index, -1);
					found = Math.max(found, least);
				}
			}
			present.set(block, found);
		}
	}
	if (compared.size === 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	for (const index of proven) graph.c[index]!--;
	for (const [index, largest] of compared) {
		const start = ir.b[index]!;
		const key = ir.operands[start + 1]!;
		let standIn = key;
		const isOwn = ir.op[key] === Op.Number && ir.constants[ir.a[key]!] === largest;
		if (largest >= 0 && !isOwn) {
			const body = graph.blocks[blockOf[index]!]!;
			standIn = graph.op.push(Op.Number) - 1;
			graph.a.push(graph.constants.push(largest) - 1);
			graph.b.push(0);
			graph.c.push(0);
			graph.position.push(ir.position[index]!);
			body.splice(body.indexOf(index), 0, standIn);
		}
		graph.b[index] = graph.operands.length;
		graph.operands.push(...ir.operands.subarray(start, start + ir.c[index]!), standIn);
		graph.c[index]!++;
	}
	// A read of a typed array gives an element or leaves, so there is no Number to guess.
	const isNumber = (index: number) =>
		(proven.has(index) || compared.has(index)) && ir.a[index] !== ARRAY_VIEW;
	const numbers = new Forwarding();
	for (const [block, body] of graph.blocks.entries())
		graph.blocks[block] = body.filter((index) => {
			const read = graph.a[index]!;
			if (graph.op[index] !== Op.GuessNumber || !isNumber(read)) return true;
			numbers.set(index, read);
			return false;
		});
	const changed = analysis.layOut(graph, numbers.find);
	analysis.replace(changed).handOver();
	return changed;
}

interface Access {
	readonly index: number;
	/** What its key can be, at the least and at the most. */
	readonly least: number;
	readonly most: number;
	/** Whether code that guesses doesn't go on after it when there is no such element. */
	readonly leaves: boolean;
}

/** The accesses with such a key, by the length that they compare it with, when there are several. */
function boundedAccesses(ir: FamilyIr): ReadonlyMap<number, ReadonlyArray<Access>> {
	const byLength = new Map<number, Array<Access>>();
	const guessed = new Set<number>();
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.GuessNumber) guessed.add(ir.a[index]!);
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if ((op !== Op.ViewRead && op !== Op.ViewWrite) || ir.a[index] === STRING_VIEW)
			continue;
		const first = ir.b[index]!;
		const hints = first + (op === Op.ViewRead ? 2 : 3);
		const base = ir.operands[hints]!;
		if (ir.c[index] !== hints + 2 - first || ir.c[base] === ViewTest.holes) continue;
		// The accesses between them may end the look, so each of these asks for itself.
		if (endsItself(ir, base)) continue;
		const [least, most] = leastAndMost(ir, ir.operands[first + 1]!);
		if (least < 0 || most >= FIXED_ELEMENTS) continue;
		const length = ir.operands[hints + 1]!;
		const leaves =
			op === Op.ViewRead && (guessed.has(index) || !looksElsewhere(ir, index));
		const access = { index, least, most, leaves };
		const known = byLength.get(length);
		if (known === undefined) byLength.set(length, [access]);
		else known.push(access);
	}
	for (const [length, accesses] of byLength)
		if (accesses.length === 1) byLength.delete(length);
	return byLength;
}
