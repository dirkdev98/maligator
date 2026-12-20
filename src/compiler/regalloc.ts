import { forEachValueOperand, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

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

export interface Allocation extends Liveness {
	/** Per value: a general register, `DOUBLE_BASE` + a double register, or a sentinel. */
	readonly location: Int16Array;
	/** Callee-saved general registers the code writes, which the frame preserves. */
	readonly savedGeneral: ReadonlyArray<number>;
	readonly savedDouble: ReadonlyArray<number>;
}

/**
 * Where values are live and how costly a slot would be. None of it depends on
 * register classes, so the versions of one body share it.
 *
 * Positions: operation `i` reads its operands at `2i` and defines its value at
 * `2i + 1`; a call it makes happens between the two. A range [from, to] holds the
 * value from `from` up to and including `to`, so a value defined at `2i + 1` may
 * take the register of one whose last read is at `2i`.
 */
export interface Liveness {
	/** Per value: its first and last live position; `end` is -1 for a value never used. */
	readonly start: Int32Array;
	readonly end: Int32Array;
	/** Per value: its live ranges as increasing [from, to] pairs. */
	readonly ranges: ReadonlyArray<Int32Array | undefined>;
	readonly weight: Float64Array;
}

/** Whether `value` is live just after `position`, as `ranges` define it. */
export function liveAfter(live: Liveness, value: number, position: number): boolean {
	const ranges = live.ranges[value];
	if (!ranges) return false;
	for (let index = 0; index < ranges.length; index += 2)
		if (ranges[index]! <= position && ranges[index + 1]! > position) return true;
	return false;
}

/** Live ranges of every value whose `regClass` is not `none`. */
export function liveness(ir: FamilyIr, regClass: Uint8Array): Liveness {
	const blocks = ir.blocks;
	const blockOf = new Int32Array(ir.length);
	for (let block = 0; block < blocks; block++)
		blockOf.fill(block, ir.blockStart[block], ir.blockStart[block + 1]);
	const predecessors: Array<Array<number>> = Array.from({ length: blocks }, () => []);
	for (let block = 0; block < blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		const op = ir.op[last]!;
		if (op === Op.Jump) predecessors[ir.a[last]!]!.push(block);
		else if (op === Op.Branch) {
			predecessors[ir.b[last]!]!.push(block);
			if (ir.c[last] !== ir.b[last]) predecessors[ir.c[last]!]!.push(block);
		}
	}
	const depth = loopDepths(ir, predecessors);

	// Uses grouped by value, so the block marks below hold for one value at a time.
	const firstUse = new Int32Array(ir.length + 1);
	for (let index = 0; index < ir.length; index++)
		forEachValueOperand(ir, index, (value) => {
			if (regClass[value] !== RegClass.none)
				firstUse[value + 1] = firstUse[value + 1]! + 1;
		});
	for (let value = 0; value < ir.length; value++)
		firstUse[value + 1] = firstUse[value + 1]! + firstUse[value]!;
	const users = new Int32Array(firstUse[ir.length]!);
	const filled = firstUse.slice(0, ir.length);
	for (let index = 0; index < ir.length; index++)
		forEachValueOperand(ir, index, (value) => {
			if (regClass[value] !== RegClass.none) users[filled[value]!++] = index;
		});

	const start = new Int32Array(ir.length);
	const end = new Int32Array(ir.length).fill(-1);
	for (let index = 0; index < ir.length; index++) start[index] = 2 * index + 1;
	const ranges: Array<Int32Array | undefined> = [];
	const weight = new Float64Array(ir.length);
	const blockStart = (block: number) => 2 * ir.blockStart[block]!;
	const blockEnd = (block: number) => 2 * ir.blockStart[block + 1]!;
	// Per block, the value it was last marked for: touched at all, live in, live out.
	const touchedFor = new Int32Array(blocks).fill(-1);
	const liveInFor = new Int32Array(blocks).fill(-1);
	const liveOutFor = new Int32Array(blocks).fill(-1);
	const lastRead = new Int32Array(blocks);
	const touched: Array<number> = [];
	const stack: Array<number> = [];
	for (let value = 0; value < ir.length; value++) {
		if (firstUse[value] === firstUse[value + 1]) continue;
		const home = blockOf[value]!;
		touched.length = 0;
		const touch = (block: number) => {
			if (touchedFor[block] === value) return;
			touchedFor[block] = value;
			lastRead[block] = -1;
			touched.push(block);
		};
		touch(home);
		for (let use = firstUse[value]!; use < firstUse[value + 1]!; use++) {
			const user = users[use]!;
			const block = blockOf[user]!;
			weight[value] = weight[value]! + 4 ** Math.min(depth[block]!, 6);
			touch(block);
			lastRead[block] = Math.max(lastRead[block]!, 2 * user);
			if (block === home || liveInFor[block] === value) continue;
			// Live into `block` and out of every predecessor on the way back to the definition.
			liveInFor[block] = value;
			stack.push(block);
			while (stack.length > 0) {
				for (const predecessor of predecessors[stack.pop()!]!) {
					touch(predecessor);
					liveOutFor[predecessor] = value;
					if (predecessor === home || liveInFor[predecessor] === value) continue;
					liveInFor[predecessor] = value;
					stack.push(predecessor);
				}
			}
		}
		touched.sort((left, right) => left - right);
		const pairs: Array<number> = [];
		for (const block of touched) {
			const from = liveInFor[block] === value ? blockStart(block) : 2 * value + 1;
			const to = liveOutFor[block] === value ? blockEnd(block) : lastRead[block]!;
			if (to < from) continue;
			if (pairs.length > 0 && pairs[pairs.length - 1]! >= from) {
				pairs[pairs.length - 1] = Math.max(pairs[pairs.length - 1]!, to);
			} else pairs.push(from, to);
		}
		ranges[value] = Int32Array.from(pairs);
		start[value] = pairs[0]!;
		end[value] = pairs[pairs.length - 1]!;
	}
	return { start, end, ranges, weight };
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
].map((pool) => ({ ...pool, allMask: mask(pool.all), calleeMask: mask(pool.callee) }));

/**
 * Assigns registers in order of first live position. `preferred`, another version's
 * locations, is a hint after the phi hints: a value that keeps its register across
 * versions needs no move when an exit switches between them.
 */
export function allocate(
	ir: FamilyIr,
	live: Liveness,
	regClass: Uint8Array,
	mayCall: Uint8Array,
	preferred?: Int16Array,
): Allocation {
	const { start, end, ranges, weight } = live;
	// Calls before each operation, so a range's crossings are one subtraction.
	const callsBefore = new Int32Array(ir.length + 1);
	for (let index = 0; index < ir.length; index++)
		callsBefore[index + 1] = callsBefore[index]! + mayCall[index]!;
	const crossesCall = (value: number) => {
		const own = ranges[value]!;
		for (let index = 0; index < own.length; index += 2) {
			if (
				callsBefore[Math.ceil(own[index + 1]! / 2)]! >
				callsBefore[Math.ceil(own[index]! / 2)]!
			)
				return true;
		}
		return false;
	};
	const overlaps = (left: number, right: number) => {
		const a = ranges[left]!;
		const b = ranges[right]!;
		let i = 0;
		let j = 0;
		while (i < a.length && j < b.length) {
			if (a[i + 1]! < b[j]!) i += 2;
			else if (b[j + 1]! < a[i]!) j += 2;
			else return true;
		}
		return false;
	};

	// A phi and the values its jumps pass prefer one register, so the jump moves nothing.
	const hints: Array<Array<number>> = [];
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Jump) continue;
		for (let entry = 0; entry < ir.c[index]!; entry++) {
			const phi = ir.blockStart[ir.a[index]!]! + entry;
			const value = ir.operands[ir.b[index]! + entry]!;
			if (regClass[phi] !== regClass[value] || regClass[phi] === RegClass.none) continue;
			(hints[phi] ??= []).push(value);
			(hints[value] ??= []).push(phi);
		}
	}

	const location = new Int16Array(ir.length).fill(NO_LOCATION);
	const order: Array<number> = [];
	for (let index = 0; index < ir.length; index++) {
		if (regClass[index] !== RegClass.none && end[index]! >= 0) order.push(index);
	}
	order.sort((left, right) => start[left]! - start[right]!);
	// The values holding each register, per class. Values share a register when
	// their ranges do not overlap; one whose ranges all ended is dropped lazily.
	const holders: Array<Array<Array<number> | undefined>> = [[], [], []];
	const registerOf = (value: number) => {
		const at = location[value]!;
		return at >= DOUBLE_BASE ? at - DOUBLE_BASE : at;
	};
	for (const value of order) {
		const position = start[value]!;
		const kind = regClass[value]!;
		const held = holders[kind]!;
		const pool = POOLS[kind]!;
		const calls = crossesCall(value);
		const allowed = calls ? pool.calleeMask : pool.allMask;
		const holding = (register: number): Array<number> => {
			const list = held[register];
			if (!list) return [];
			let kept = 0;
			for (const other of list) if (end[other]! >= position) list[kept++] = other;
			list.length = kept;
			return list;
		};
		const free = (register: number) =>
			register >= 0 &&
			((allowed >>> register) & 1) !== 0 &&
			!holding(register).some((other) => overlaps(value, other));
		let chosen = -1;
		for (const other of hints[value] ?? []) {
			if (location[other]! >= 0 && free(registerOf(other))) {
				chosen = registerOf(other);
				break;
			}
		}
		if (chosen < 0 && preferred && preferred[value]! >= 0) {
			const at = preferred[value]!;
			const register = at >= DOUBLE_BASE ? at - DOUBLE_BASE : at;
			if (at >= DOUBLE_BASE === (kind === RegClass.double) && free(register))
				chosen = register;
		}
		if (chosen < 0) {
			for (const register of calls ? pool.callee : pool.all) {
				if (free(register)) {
					chosen = register;
					break;
				}
			}
		}
		if (chosen < 0) {
			// Every allowed register is taken: evict the values in the way of the
			// cheapest one if together they weigh less.
			let best = -1;
			let bestWeight = Infinity;
			let victims: Array<number> = [];
			for (const register of calls ? pool.callee : pool.all) {
				const inWay = holding(register).filter((other) => overlaps(value, other));
				const total = inWay.reduce((sum, other) => sum + weight[other]!, 0);
				if (total < bestWeight) {
					best = register;
					bestWeight = total;
					victims = inWay;
				}
			}
			if (best >= 0 && bestWeight < weight[value]!) {
				chosen = best;
				for (const victim of victims) location[victim] = IN_SLOT;
				held[best] = held[best]!.filter((other) => !victims.includes(other));
			}
		}
		if (chosen < 0) location[value] = IN_SLOT;
		else {
			(held[chosen] ??= []).push(value);
			location[value] = kind === RegClass.double ? DOUBLE_BASE + chosen : chosen;
		}
	}
	const savedGeneral = new Set<number>();
	const savedDouble = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const at = location[index]!;
		if (at < 0) {
			if (regClass[index] !== RegClass.none && end[index]! >= 0 && at === NO_LOCATION)
				location[index] = IN_SLOT;
			continue;
		}
		if (at >= DOUBLE_BASE) {
			if (DOUBLE_CALLEE.includes(at - DOUBLE_BASE)) savedDouble.add(at - DOUBLE_BASE);
		} else if (GENERAL_CALLEE.includes(at)) savedGeneral.add(at);
	}
	return {
		location,
		start,
		end,
		ranges,
		weight,
		savedGeneral: [...savedGeneral].sort((left, right) => left - right),
		savedDouble: [...savedDouble].sort((left, right) => left - right),
	};
}

/** Loop nesting depth of each block, from natural loops of its back edges. */
function loopDepths(
	ir: FamilyIr,
	predecessors: ReadonlyArray<ReadonlyArray<number>>,
): Int32Array {
	const depth = new Int32Array(ir.blocks);
	const mark = new Int32Array(ir.blocks).fill(-1);
	let loop = 0;
	for (let latch = 0; latch < ir.blocks; latch++) {
		const last = ir.blockStart[latch + 1]! - 1;
		const op = ir.op[last]!;
		const targets =
			op === Op.Jump ? [ir.a[last]!] : op === Op.Branch ? [ir.b[last]!, ir.c[last]!] : [];
		for (const header of targets) {
			// Blocks are in reverse postorder, so only a back edge targets an earlier block.
			if (header > latch) continue;
			mark[header] = loop;
			depth[header] = depth[header]! + 1;
			const stack = [latch];
			while (stack.length > 0) {
				const block = stack.pop()!;
				if (mark[block] === loop) continue;
				mark[block] = loop;
				depth[block] = depth[block]! + 1;
				stack.push(...predecessors[block]!);
			}
			loop++;
		}
	}
	return depth;
}
