import type { FamilyAnalysis } from "./analysis.ts";
import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";

/**
 * Linear-scan register allocation over SSA, without interval splitting: a value
 * either holds one register wherever it is live, or lives in its frame slot
 * throughout. Liveness comes from walking back from every use to the definition,
 * so a value read inside a loop stays live around the whole loop. It is kept per
 * block, so a value has holes where no path to a use passes: a loop phi read in
 * the body and after the loop is dead through the rest of the body, and the
 * body's values may share its register.
 *
 * A value live across an operation that may call keeps a callee-saved register or
 * its slot. That rule is also what keeps heap references visible to the runtime:
 * its collector scans native stacks conservatively and spills callee-saved
 * registers before it scans, so a boxed value in a callee-saved register or a
 * frame slot is a root, and one in a caller-saved register never outlives a call.
 */

/**
 * How a family's values are placed between operations. `spill-only` keeps every
 * value in its frame slot and assigns no register: the simplest correct frame, which
 * the allocator's code is differentially tested against, never a production choice.
 */
export type AllocationMode = "linear-scan" | "spill-only";

/** Register class of a value's representation. */
export const RegClass = { none: 0, general: 1, double: 2 } as const;

/** `location` of a value that lives in its frame slot. */
export const IN_SLOT = -1;
/** `location` of a value that needs none: no uses, or rematerialized at each use. */
export const NO_LOCATION = -2;
/** Double registers are numbered from here in `location`. */
export const DOUBLE_BASE = 32;

const GENERAL_CALLER = [8, 12, 13, 14, 15];
const GENERAL_CALLEE = [20, 21, 22, 23, 24, 25, 26, 27, 28];
const DOUBLE_CALLER = [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27];
const DOUBLE_CALLEE = [8, 9, 10, 11, 12, 13, 14, 15];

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

/** Live ranges of every value whose `regClass` is not `none`. */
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

/** Pool membership as a bit per register number. */
function mask(registers: ReadonlyArray<number>): number {
	let bits = 0;
	for (const register of registers) bits |= 1 << register;
	return bits;
}

const POOLS = [
	{ all: [] as ReadonlyArray<number>, callee: [] as ReadonlyArray<number> },
	{ all: [...GENERAL_CALLER, ...GENERAL_CALLEE], callee: GENERAL_CALLEE },
	{ all: [...DOUBLE_CALLER, ...DOUBLE_CALLEE], callee: DOUBLE_CALLEE },
].map((pool) => ({
	...pool,
	calleeFirst: [
		...pool.callee,
		...pool.all.filter((register) => !pool.callee.includes(register)),
	],
	allMask: mask(pool.all),
	calleeMask: mask(pool.callee),
}));
const GENERAL_CALLEE_MASK = mask(GENERAL_CALLEE);
const DOUBLE_CALLEE_MASK = mask(DOUBLE_CALLEE);

export interface Allocation {
	/** Per value: a general register, `DOUBLE_BASE` + a double register, or a sentinel. */
	readonly location: Int16Array;
	/** Per value: the location of its `shadowClass` representation, or `NO_LOCATION`. */
	readonly shadow: Int16Array;
	/** Callee-saved general registers the code writes, which the frame preserves. */
	readonly savedGeneral: ReadonlyArray<number>;
	readonly savedDouble: ReadonlyArray<number>;
}

export interface AllocateOptions {
	/**
	 * Per value: the class of a second representation that needs its own location
	 * for the same live ranges, or `none`. Two versions of a body that differ only
	 * in some values' representations share one allocation this way, so every other
	 * value has the same place in both.
	 */
	readonly shadowClass?: Uint8Array;
	/**
	 * Another version's locations, a hint after the phi hints: a value that keeps
	 * its register across versions needs no move when an exit switches between them.
	 */
	readonly preferred?: Int16Array;
	readonly mode?: AllocationMode;
}

/**
 * Assigns registers in order of first live position. A shadow is allocated like a
 * value of its own with the value's ranges, right after the value itself.
 */
export function allocate(
	ir: FamilyIr,
	live: Liveness,
	regClass: Uint8Array,
	mayCall: Uint8Array,
	options: AllocateOptions = {},
	alloc: Allocator = fresh,
): Allocation {
	const count = ir.length;
	const { end, rangeIndex, ranges, weight } = live;
	const { shadowClass, preferred } = options;
	// Calls before each operation, so a range's crossings are one subtraction.
	const callsBefore = alloc.int32(count + 1);
	for (let index = 0; index < count; index++)
		callsBefore[index + 1] = callsBefore[index]! + mayCall[index]!;
	const crossesCall = (value: number) => {
		for (let index = rangeIndex[value]!; index < rangeIndex[value + 1]!; index += 2) {
			if (
				callsBefore[Math.ceil(ranges[index + 1]! / 2)]! >
				callsBefore[Math.ceil(ranges[index]! / 2)]!
			)
				return true;
		}
		return false;
	};

	// Items are values below `count` and their shadows from `count` up.
	const location = alloc.int16(count).fill(NO_LOCATION);
	const shadow = alloc.int16(count).fill(NO_LOCATION);
	const valueOf = (item: number) => (item < count ? item : item - count);
	const placeOf = (item: number) =>
		item < count ? location[item]! : shadow[item - count]!;
	const setPlace = (item: number, at: number) => {
		if (item < count) location[item] = at;
		else shadow[item - count] = at;
	};
	// Values are placed in definition order, at `position`, where all their ranges
	// start, so a holder's ranges that end before it can never overlap again. Each
	// value keeps a cursor past those: one live across a long body has a range per
	// block, and merging from its first range on every test is quadratic.
	let position = 0;
	const unexpired = alloc.int32(count);
	unexpired.set(rangeIndex.subarray(0, count));
	/** Whether `left`, starting at `position`, and the earlier `right` share a position. */
	const overlaps = (left: number, right: number) => {
		let i = rangeIndex[left]!;
		const iEnd = rangeIndex[left + 1]!;
		let j = unexpired[right]!;
		const jEnd = rangeIndex[right + 1]!;
		while (j < jEnd && ranges[j + 1]! < position) j += 2;
		unexpired[right] = j;
		while (i < iEnd && j < jEnd) {
			if (ranges[i + 1]! < ranges[j]!) i += 2;
			else if (ranges[j + 1]! < ranges[i]!) j += 2;
			else return true;
		}
		return false;
	};

	// A phi and the values its jumps pass prefer one register, so the jump moves
	// nothing. Each item's hints are a chain through `hintNext`, in jump order.
	//
	// Hinted items also form groups, under `groupOf`. A hint helps only once its
	// partner has a register, and the value a branch passes to a join phi is placed
	// before that phi, which alone links it to the loop phi: a member none of whose
	// partners has a register yet tries the group's first one. In a group with a
	// member that crosses a call, a phi that crosses none tries callee-saved
	// registers first, or it takes a caller-saved one the member that crosses cannot
	// share, and every back edge moves.
	const groupOf = alloc.int32(2 * count).fill(-1);
	const group = (item: number) => {
		let at = item;
		while (groupOf[at]! >= 0) {
			const up = groupOf[at]!;
			if (groupOf[up]! >= 0) groupOf[at] = groupOf[up]!;
			at = up;
		}
		return at;
	};
	const hintHead = alloc.int32(2 * count).fill(-1);
	const hintTail = alloc.int32(2 * count).fill(-1);
	const hintItem: Array<number> = [];
	const hintNext: Array<number> = [];
	const link = (from: number, to: number) => {
		const at = hintItem.length;
		hintItem.push(to);
		hintNext.push(-1);
		if (hintTail[from]! >= 0) hintNext[hintTail[from]!] = at;
		else hintHead[from] = at;
		hintTail[from] = at;
	};
	const hint = (left: number, right: number) => {
		link(left, right);
		link(right, left);
		const leftGroup = group(left);
		const rightGroup = group(right);
		if (leftGroup !== rightGroup) groupOf[rightGroup] = leftGroup;
	};
	for (let index = 0; index < count; index++) {
		if (ir.op[index] !== Op.Jump) continue;
		for (let entry = 0; entry < ir.c[index]!; entry++) {
			const phi = ir.blockStart[ir.a[index]!]! + entry;
			const value = ir.operands[ir.b[index]! + entry]!;
			if (regClass[phi] === regClass[value] && regClass[phi] !== RegClass.none)
				hint(phi, value);
			if (
				shadowClass !== undefined &&
				shadowClass[phi] === shadowClass[value] &&
				shadowClass[phi] !== RegClass.none
			)
				hint(count + phi, count + value);
		}
	}

	const crosses = alloc.uint8(count);
	const groupCalls = alloc.uint8(2 * count);
	const groupPlace = alloc.int16(2 * count).fill(NO_LOCATION);
	for (let value = 0; value < count; value++) {
		if (end[value]! < 0) continue;
		if (
			regClass[value] === RegClass.none &&
			(shadowClass?.[value] ?? RegClass.none) === RegClass.none
		)
			continue;
		if (!crossesCall(value)) continue;
		crosses[value] = 1;
		groupCalls[group(value)] = 1;
		groupCalls[group(count + value)] = 1;
	}

	// The items holding each register, per class. Items share a register when their
	// ranges do not overlap. A holder whose next range starts after the value being
	// placed ends cannot overlap it, so only the top of each heap is tested: every
	// value a handler reads can keep a range at the far end of a long protected body,
	// and testing those against each value placed in between would be quadratic.
	const holders: Array<Array<Holders | undefined>> = [[], [], []];
	const tested: Array<number> = [];
	const found: Array<number> = [];
	/**
	 * Collects the holders in `heap` that overlap `value` into `found`, stopping at
	 * the first unless `all`, and drops holders whose ranges all ended. With `evict`,
	 * the holders found leave the heap.
	 */
	const conflicts = (heap: Holders, value: number, all: boolean, evict: boolean) => {
		found.length = 0;
		const last = end[value]!;
		while (heap.key.length > 0 && heap.key[0]! <= last) {
			const item = popHolder(heap);
			const other = valueOf(item);
			if (end[other]! < position) continue;
			const overlapping = overlaps(value, other);
			if (overlapping) found.push(item);
			if (!overlapping || !evict) tested.push(item);
			if (overlapping && !all) break;
		}
		// Testing moved each holder's cursor, so its key only grows.
		for (const item of tested) pushHolder(heap, ranges[unexpired[valueOf(item)]!]!, item);
		tested.length = 0;
		return found.length;
	};
	const registerOf = (at: number) => (at >= DOUBLE_BASE ? at - DOUBLE_BASE : at);
	const isFree = (held: Array<Holders | undefined>, register: number, value: number) => {
		const heap = held[register];
		return heap === undefined || conflicts(heap, value, false, false) === 0;
	};
	const assign = (item: number, kind: number, calls: boolean) => {
		const value = valueOf(item);
		const held = holders[kind]!;
		const pool = POOLS[kind]!;
		const allowed = calls ? pool.calleeMask : pool.allMask;
		const usable = (register: number) =>
			((allowed >>> register) & 1) !== 0 && isFree(held, register, value);
		const home = group(item);
		let chosen = -1;
		let partnerPlaced = false;
		for (let entry = hintHead[item]!; entry >= 0; entry = hintNext[entry]!) {
			const at = placeOf(hintItem[entry]!);
			if (at < 0) continue;
			partnerPlaced = true;
			if (usable(registerOf(at))) {
				chosen = registerOf(at);
				break;
			}
		}
		if (!partnerPlaced && groupPlace[home]! >= 0 && usable(registerOf(groupPlace[home]!)))
			chosen = registerOf(groupPlace[home]!);
		if (chosen < 0 && preferred !== undefined && item < count && preferred[item]! >= 0) {
			const at = preferred[item]!;
			if (at >= DOUBLE_BASE === (kind === RegClass.double) && usable(registerOf(at)))
				chosen = registerOf(at);
		}
		const candidates = calls
			? pool.callee
			: groupCalls[home] === 1 && ir.op[value] === Op.Phi
				? pool.calleeFirst
				: pool.all;
		if (chosen < 0) {
			for (const register of candidates) {
				if (isFree(held, register, value)) {
					chosen = register;
					break;
				}
			}
		}
		if (chosen < 0) {
			// Every allowed register is taken: evict the items in the way of the
			// cheapest one if together they weigh less.
			let best = -1;
			let bestWeight = Infinity;
			for (const register of candidates) {
				let total = 0;
				const heap = held[register];
				const overlapping = heap === undefined ? 0 : conflicts(heap, value, true, false);
				for (let entry = 0; entry < overlapping; entry++)
					total += weight[valueOf(found[entry]!)]!;
				if (total < bestWeight) {
					best = register;
					bestWeight = total;
				}
			}
			if (best >= 0 && bestWeight < weight[value]!) {
				chosen = best;
				const evicted = conflicts(held[best]!, value, true, true);
				for (let entry = 0; entry < evicted; entry++) setPlace(found[entry]!, IN_SLOT);
			}
		}
		if (chosen < 0) setPlace(item, IN_SLOT);
		else {
			pushHolder(
				(held[chosen] ??= { key: [], item: [] }),
				ranges[unexpired[value]!]!,
				item,
			);
			const at = kind === RegClass.double ? DOUBLE_BASE + chosen : chosen;
			setPlace(item, at);
			if (groupPlace[home]! < 0) groupPlace[home] = at;
		}
	};
	// A spill-only frame assigns nothing; `settle` gives every live value its slot.
	if (options.mode !== "spill-only") {
		for (let value = 0; value < count; value++) {
			if (end[value]! < 0) continue;
			const kind = regClass[value]!;
			const second = shadowClass?.[value] ?? RegClass.none;
			if (kind === RegClass.none && second === RegClass.none) continue;
			position = 2 * value + 1;
			const calls = crosses[value] === 1;
			if (kind !== RegClass.none) assign(value, kind, calls);
			if (second !== RegClass.none) assign(count + value, second, calls);
		}
	}

	let savedGeneral = 0;
	let savedDouble = 0;
	const settle = (places: Int16Array, classes: Uint8Array | undefined) => {
		for (let value = 0; value < count; value++) {
			const at = places[value]!;
			if (at === NO_LOCATION) {
				if (classes !== undefined && classes[value] !== RegClass.none && end[value]! >= 0)
					places[value] = IN_SLOT;
			} else if (at >= DOUBLE_BASE)
				savedDouble |= (1 << (at - DOUBLE_BASE)) & DOUBLE_CALLEE_MASK;
			else if (at >= 0) savedGeneral |= (1 << at) & GENERAL_CALLEE_MASK;
		}
	};
	settle(location, regClass);
	if (shadowClass !== undefined) settle(shadow, shadowClass);
	return {
		location,
		shadow,
		savedGeneral: GENERAL_CALLEE.filter(
			(register) => ((savedGeneral >>> register) & 1) !== 0,
		),
		savedDouble: DOUBLE_CALLEE.filter(
			(register) => ((savedDouble >>> register) & 1) !== 0,
		),
	};
}

/**
 * The items holding one register: a binary min-heap on where each one's remaining
 * ranges start, or on an earlier position its ranges have since moved past.
 */
interface Holders {
	readonly key: Array<number>;
	readonly item: Array<number>;
}

function pushHolder(heap: Holders, key: number, item: number): void {
	const { key: keys, item: items } = heap;
	let at = keys.length;
	keys.push(key);
	items.push(item);
	while (at > 0) {
		const parent = (at - 1) >> 1;
		if (keys[parent]! <= key) break;
		keys[at] = keys[parent]!;
		items[at] = items[parent]!;
		at = parent;
	}
	keys[at] = key;
	items[at] = item;
}

function popHolder(heap: Holders): number {
	const { key: keys, item: items } = heap;
	const top = items[0]!;
	const key = keys.pop()!;
	const item = items.pop()!;
	const size = keys.length;
	if (size === 0) return top;
	let at = 0;
	for (;;) {
		let child = 2 * at + 1;
		if (child >= size) break;
		if (child + 1 < size && keys[child + 1]! < keys[child]!) child++;
		if (keys[child]! >= key) break;
		keys[at] = keys[child]!;
		items[at] = items[child]!;
		at = child;
	}
	keys[at] = key;
	items[at] = item;
	return top;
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
	const weights = alloc.float64(ir.blocks);
	for (let block = 0; block < ir.blocks; block++)
		weights[block] = 4 ** Math.min(depth[block]!, 6);
	return weights;
}
