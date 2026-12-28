import type { FamilyAnalysis } from "./analysis.ts";
import { hasLoop, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";

/** Register class of a value's representation. */
export const RegClass = { none: 0, general: 1, double: 2 } as const;

/**
 * Where values are live and how costly a slot would be. None of it depends on
 * register classes, so the versions of one body share it.
 *
 * Positions: operation `i` reads its operands at `2i` and defines its value at
 * `2i + 1`; a call it makes happens between the two. A range [from, to] holds the
 * value from `from` up to and including `to`, so a value defined at `2i + 1` may
 * take the register of one whose last read is at `2i`.
 *
 * Every live range of value `v` starts at or after its definition `2v + 1`: the
 * definition dominates every position the value is live at, and blocks are in
 * reverse postorder. Value order is therefore the order of first live positions.
 */
export interface Liveness {
	/** Per value: its last live position, or -1 for a value never used. */
	readonly end: Int32Array;
	/**
	 * The increasing [from, to] pairs of value `v` are `ranges` from
	 * `rangeIndex[v]` up to, not including, `rangeIndex[v + 1]`.
	 */
	readonly rangeIndex: Int32Array;
	readonly ranges: Int32Array;
	readonly weight: Float64Array;
	/** Per block: whether a `marked` value is live into it, as one of its phis or otherwise. */
	readonly markedLiveIn: Uint8Array;
}

/** Whether `value` is live just after `position`, as `ranges` define it. */
export function liveAfter(live: Liveness, value: number, position: number): boolean {
	const { rangeIndex, ranges } = live;
	for (let index = rangeIndex[value]!; index < rangeIndex[value + 1]!; index += 2)
		if (ranges[index]! <= position && ranges[index + 1]! > position) return true;
	return false;
}

/**
 * Live ranges of every value whose `regClass` is not `none`. They come from walking back
 * from every use to the definition, so a value read inside a loop stays live around the
 * whole loop. They are kept per block, so a value has holes where no path to a use passes:
 * a loop phi read in the body and after the loop is dead through the rest of the body.
 */
export function liveness(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	regClass: Uint8Array,
	marked: Uint8Array | undefined,
	alloc: Allocator = fresh,
): Liveness {
	const count = ir.length;
	const blocks = ir.blocks;
	const blockStart = ir.blockStart;
	const { blockOf } = analysis;
	const { userStart, users } = analysis.uses;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const blockWeight = loopWeights(ir, predecessorStart, predecessors, alloc);

	const end = alloc.int32(count).fill(-1);
	const weight = alloc.float64(count);
	const rangeIndex = alloc.int32(count + 1);
	let ranges = alloc.int32(Math.max(16, 2 * count));
	let used = 0;
	const markedLiveIn = alloc.uint8(blocks);
	// Per block, the value it was last marked for: touched at all, live in, live out.
	const touchedFor = alloc.int32(blocks).fill(-1);
	const liveInFor = alloc.int32(blocks).fill(-1);
	const liveOutFor = alloc.int32(blocks).fill(-1);
	const lastRead = alloc.int32(blocks);
	const touched = alloc.int32(blocks);
	const stack = alloc.int32(blocks);
	for (let value = 0; value < count; value++) {
		rangeIndex[value] = used;
		const firstUse = userStart[value]!;
		const lastUse = userStart[value + 1]!;
		if (firstUse === lastUse || regClass[value] === RegClass.none) continue;
		const home = blockOf[value]!;
		const isMarked = marked !== undefined && marked[value] === 1;
		if (isMarked && ir.op[value] === Op.Phi) markedLiveIn[home] = 1;
		if (used + 2 * blocks + 2 > ranges.length) {
			const grown = alloc.int32(Math.max(2 * ranges.length, used + 2 * blocks + 2));
			grown.set(ranges.subarray(0, used));
			ranges = grown;
		}
		let local = true;
		let read = -1;
		let total = 0;
		for (let use = firstUse; use < lastUse; use++) {
			const user = users[use]!;
			const block = blockOf[user]!;
			total += blockWeight[block]!;
			if (block !== home) local = false;
			else if (2 * user > read) read = 2 * user;
		}
		weight[value] = total;
		if (local) {
			// Every use follows the definition in its own block.
			ranges[used++] = 2 * value + 1;
			ranges[used++] = read;
			end[value] = read;
			continue;
		}

		let touchedCount = 0;
		touchedFor[home] = value;
		lastRead[home] = -1;
		touched[touchedCount++] = home;
		for (let use = firstUse; use < lastUse; use++) {
			const user = users[use]!;
			const block = blockOf[user]!;
			if (touchedFor[block] !== value) {
				touchedFor[block] = value;
				lastRead[block] = -1;
				touched[touchedCount++] = block;
			}
			if (2 * user > lastRead[block]!) lastRead[block] = 2 * user;
			if (block === home || liveInFor[block] === value) continue;
			// Live into `block` and out of every predecessor on the way back to the definition.
			liveInFor[block] = value;
			if (isMarked) markedLiveIn[block] = 1;
			let top = 0;
			stack[top++] = block;
			while (top > 0) {
				const next = stack[--top]!;
				for (let at = predecessorStart[next]!; at < predecessorStart[next + 1]!; at++) {
					const predecessor = predecessors[at]!;
					if (touchedFor[predecessor] !== value) {
						touchedFor[predecessor] = value;
						lastRead[predecessor] = -1;
						touched[touchedCount++] = predecessor;
					}
					liveOutFor[predecessor] = value;
					if (predecessor === home || liveInFor[predecessor] === value) continue;
					liveInFor[predecessor] = value;
					if (isMarked) markedLiveIn[predecessor] = 1;
					stack[top++] = predecessor;
				}
			}
		}
		touched.subarray(0, touchedCount).sort();
		const firstPair = used;
		for (let entry = 0; entry < touchedCount; entry++) {
			const block = touched[entry]!;
			const from = liveInFor[block] === value ? 2 * blockStart[block]! : 2 * value + 1;
			// A live-out range ends before the next block's first read, which may
			// belong to a different control-flow path.
			const to =
				liveOutFor[block] === value ? 2 * blockStart[block + 1]! - 1 : lastRead[block]!;
			if (to < from) continue;
			if (used > firstPair && ranges[used - 1]! + 1 >= from) {
				if (to > ranges[used - 1]!) ranges[used - 1] = to;
			} else {
				ranges[used++] = from;
				ranges[used++] = to;
			}
		}
		end[value] = ranges[used - 1]!;
	}
	rangeIndex[count] = used;
	return { end, rangeIndex, ranges, weight, markedLiveIn };
}

/**
 * The weight of one use in each block: 4 to the power of its loop nesting depth,
 * up to 6, from natural loops of its back edges.
 */
function loopWeights(
	ir: FamilyIr,
	predecessorStart: Int32Array,
	predecessors: Int32Array,
	alloc: Allocator,
): Float64Array {
	const weights = alloc.float64(ir.blocks);
	if (!hasLoop(ir)) return weights.fill(1);
	const depth = alloc.int32(ir.blocks);
	const mark = alloc.int32(ir.blocks).fill(-1);
	const stack: Array<number> = [];
	let loop = 0;
	for (let latch = 0; latch < ir.blocks; latch++) {
		const last = ir.blockStart[latch + 1]! - 1;
		const op = ir.op[last]!;
		const targets = op === Op.Jump ? 1 : op === Op.Branch || op === Op.Check ? 2 : 0;
		for (let target = 0; target < targets; target++) {
			const header =
				target === 0 ? (op === Op.Jump ? ir.a[last]! : ir.b[last]!) : ir.c[last]!;
			// Blocks are in reverse postorder, so only a back edge targets an earlier block.
			if (header > latch) continue;
			mark[header] = loop;
			depth[header]!++;
			stack.push(latch);
			while (stack.length > 0) {
				const block = stack.pop()!;
				if (mark[block] === loop) continue;
				mark[block] = loop;
				depth[block]!++;
				for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++)
					stack.push(predecessors[at]!);
			}
			loop++;
		}
	}
	for (let block = 0; block < ir.blocks; block++)
		weights[block] = 4 ** Math.min(depth[block]!, 6);
	return weights;
}
