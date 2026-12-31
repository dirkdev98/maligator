import type { FamilyAnalysis } from "./analysis.ts";
import {
	definesValue,
	FamilyFlag,
	guardedObject,
	isAddress,
	isConstant,
	isKeptLayout,
	keptBy,
	lacksFamilyFlag,
	Op,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { loopDepths } from "./loops.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";

/** Register class of a value's representation. */
export const RegClass = { none: 0, general: 1, double: 2 } as const;

/**
 * Where values are live and how costly a slot would be. None of it depends on
 * register classes, so the versions of one body share it. A class only adds which of
 * the values compete for the same registers, and that one of class `none` needs no place at
 * all, so whoever hands out places skips it.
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
	/** Per value: how often code reads it, without the reads that guesses save. */
	readonly weight: Float64Array;
	/** Per block: what one read in it counts in `weight`, by how deep it is nested. */
	readonly blockWeight: Int32Array;
}

/** Whether `value` is live just after `position`, as `ranges` define it. */
export function liveAfter(live: Liveness, value: number, position: number): boolean {
	const { rangeIndex, ranges } = live;
	for (let index = rangeIndex[value]!; index < rangeIndex[value + 1]!; index += 2)
		if (ranges[index]! <= position && ranges[index + 1]! > position) return true;
	return false;
}

/**
 * Per block: 1 when a `marked` value is live into it, as one of its phis or otherwise.
 */
export function markedLiveIn(
	ir: FamilyIr,
	live: Liveness,
	blockOf: Int32Array,
	marked: Uint8Array,
	alloc: Allocator = fresh,
): Uint8Array {
	const { rangeIndex } = live;
	const found = alloc.uint8(ir.blocks);
	for (let value = 0; value < ir.length; value++) {
		if (marked[value] !== 1 || rangeIndex[value] === rangeIndex[value + 1]) continue;
		const home = blockOf[value]!;
		if (ir.op[value] === Op.Phi) found[home] = 1;
		forEachLiveIn(ir, live, value, home, (block) => (found[block] = 1));
	}
	return found;
}

/**
 * Calls `visit` with each block that `value` is live into, in order. A phi isn't live into its
 * own block. `home` is the block of the value.
 */
export function forEachLiveIn(
	ir: FamilyIr,
	{ rangeIndex, ranges }: Liveness,
	value: number,
	home: number,
	visit: (block: number) => void,
): void {
	let block = home + 1;
	for (let at = rangeIndex[value]!; at < rangeIndex[value + 1]!; at += 2) {
		const from = ranges[at]!;
		const to = ranges[at + 1]!;
		// A block in the middle of a range starts inside it, so only gaps are stepped over.
		while (block < ir.blocks && 2 * ir.blockStart[block]! < from) block++;
		for (; block < ir.blocks && 2 * ir.blockStart[block]! <= to; block++) visit(block);
	}
}

/**
 * Puts the first `count` of `blocks` in order, all of which `marks` has as `mark`. Few have to
 * be sorted most of the time. Of many, the marks tell them apart from those in between, which
 * costs less than sorting unless they are far apart.
 */
function orderBlocks(
	blocks: Int32Array,
	count: number,
	marks: Int32Array,
	mark: number,
): void {
	if (count <= 16) {
		for (let next = 1; next < count; next++) {
			const block = blocks[next]!;
			let at = next - 1;
			for (; at >= 0 && blocks[at]! > block; at--) blocks[at + 1] = blocks[at]!;
			blocks[at + 1] = block;
		}
		return;
	}
	let first = blocks[0]!;
	let last = first;
	for (let at = 1; at < count; at++) {
		first = Math.min(first, blocks[at]!);
		last = Math.max(last, blocks[at]!);
	}
	if (last - first > 16 * count) blocks.subarray(0, count).sort();
	else
		for (let block = first, at = 0; block <= last; block++)
			if (marks[block] === mark) blocks[at++] = block;
}

/**
 * Live ranges of every value that `isLive` picks by its operation: all but constants, which
 * code generation makes where it needs them. They come from walking back
 * from every use to the definition, so a value read inside a loop stays live around the
 * whole loop. They are kept per block, so a value has holes where no path to a use passes:
 * a loop phi read in the body and after the loop is dead through the rest of the body.
 */
export function liveness(
	analysis: Pick<FamilyAnalysis, "ir" | "blockOf" | "uses" | "predecessors">,
	alloc: Allocator = fresh,
	isLive: (op: number) => boolean = isPlaced,
): Liveness {
	const { ir } = analysis;
	const count = ir.length;
	const blocks = ir.blocks;
	const blockStart = ir.blockStart;
	const { userStart, users } = analysis.uses;

	const end = alloc.int32(count).fill(-1);
	const weight = alloc.float64(count);
	const rangeIndex = alloc.int32(count + 1);
	let ranges = alloc.int32(Math.max(16, 2 * count));
	let used = 0;
	const addresses = addressesOf(ir, alloc);
	/** Where `value` is needed last, which the readers of its addresses do as well. */
	const lastReadOf = (value: number, lastUse: number): number => {
		let last = 2 * users[lastUse - 1]!;
		if (addresses === undefined) return last;
		for (let at = addresses.first[value]!; at >= 0; at = addresses.next[at]!)
			if (userStart[at] !== userStart[at + 1])
				last = Math.max(last, readBy(at, users[userStart[at + 1]! - 1]!));
		return last;
	};
	/**
	 * Where a reader of an address needs the value of that. A read of a kept slot only learns that
	 * it has to ask by name from what it loaded, so it needs the value behind its own birth.
	 */
	const readBy = (address: number, user: number): number =>
		2 * user +
		Number(ir.op[address] === Op.Layout && isKeptLayout(ir.names[ir.b[address]!]!));
	if (blocks === 1) {
		for (let value = 0; value < count; value++) {
			rangeIndex[value] = used;
			const guarded = guardedObject(ir, value);
			if (guarded >= 0) weight[guarded]!--;
			const first = userStart[value]!;
			const last = userStart[value + 1]!;
			if (first === last || !isLive(ir.op[value]!)) continue;
			end[value] = lastReadOf(value, last);
			ranges[used++] = 2 * value + 1;
			ranges[used++] = end[value]!;
			weight[value] = last - first;
		}
		rangeIndex[count] = used;
		return { end, rangeIndex, ranges, weight, blockWeight: alloc.int32(1).fill(1) };
	}

	const { blockOf } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const blockWeight = loopDepths(analysis, alloc);
	// One use weighs 4 to the power of how deep its block is nested, up to 6.
	for (let block = 0; block < blocks; block++)
		blockWeight[block] = 4 ** Math.min(blockWeight[block]!, 6);
	// Per block, the value it was last marked for: touched at all, live in, live out.
	const touchedFor = alloc.int32(blocks).fill(-1);
	const liveInFor = alloc.int32(blocks).fill(-1);
	const liveOutFor = alloc.int32(blocks).fill(-1);
	const lastRead = alloc.int32(blocks);
	const touched = alloc.int32(blocks);
	const stack = alloc.int32(blocks);
	for (let value = 0; value < count; value++) {
		rangeIndex[value] = used;
		// What an operation reads comes before it, so the weight of that is complete.
		const guarded = guardedObject(ir, value);
		if (guarded >= 0) weight[guarded]! -= blockWeight[blockOf[value]!]!;
		const firstUse = userStart[value]!;
		const lastUse = userStart[value + 1]!;
		if (firstUse === lastUse || !isLive(ir.op[value]!)) continue;
		const home = blockOf[value]!;
		if (used + 2 * blocks + 2 > ranges.length) {
			const grown = alloc.int32(Math.max(2 * ranges.length, used + 2 * blocks + 2));
			grown.set(ranges.subarray(0, used));
			ranges = grown;
		}
		// Uses are ordered by site, and the definition dominates every use.
		const last = lastReadOf(value, lastUse);
		if (blockOf[last >>> 1] === home) {
			ranges[used++] = 2 * value + 1;
			ranges[used++] = last;
			end[value] = last;
			weight[value] = (lastUse - firstUse) * blockWeight[home]!;
			continue;
		}

		let touchedCount = 0;
		let total = 0;
		touchedFor[home] = value;
		lastRead[home] = -1;
		touched[touchedCount++] = home;
		// After its own readers those of its addresses, which only read it where they miss.
		let address = value;
		let until = lastUse;
		for (let use = firstUse; ; use++) {
			while (use === until && addresses !== undefined) {
				address = address === value ? addresses.first[value]! : addresses.next[address]!;
				if (address < 0) break;
				use = userStart[address]!;
				until = userStart[address + 1]!;
			}
			if (use === until) break;
			const user = users[use]!;
			const block = blockOf[user]!;
			if (address === value) total += blockWeight[block]!;
			if (touchedFor[block] !== value) {
				touchedFor[block] = value;
				lastRead[block] = -1;
				touched[touchedCount++] = block;
			}
			const read = address === value ? 2 * user : readBy(address, user);
			if (read > lastRead[block]!) lastRead[block] = read;
			if (block === home || liveInFor[block] === value) continue;
			// Live into `block` and out of every predecessor on the way back to the definition.
			liveInFor[block] = value;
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
					stack[top++] = predecessor;
				}
			}
		}
		weight[value] = total;
		orderBlocks(touched, touchedCount, touchedFor, value);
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
	return { end, rangeIndex, ranges, weight, blockWeight };
}

/** The addresses that keep a value: the `first` one per value and the `next` one after each. */
interface Addresses {
	readonly first: Int32Array;
	readonly next: Int32Array;
}

/** Nothing for a family without any. */
function addressesOf(ir: FamilyIr, alloc: Allocator): Addresses | undefined {
	if (lacksFamilyFlag(ir, FamilyFlag.addresses)) return undefined;
	const first = alloc.int32(ir.length).fill(-1);
	const next = alloc.int32(ir.length).fill(-1);
	for (let address = ir.length - 1; address >= 0; address--) {
		if (!isAddress(ir.op[address]!)) continue;
		const kept = keptBy(ir, address);
		if (kept < 0) continue;
		next[address] = first[kept]!;
		first[kept] = address;
	}
	return { first, next };
}

function isPlaced(op: number): boolean {
	return definesValue(op) && !isConstant(op);
}
