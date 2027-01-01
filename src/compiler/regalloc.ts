import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { RegClass } from "./liveness.ts";
import type { Liveness } from "./liveness.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";

/**
 * Linear-scan register allocation over SSA, without interval splitting: a value
 * either holds one register wherever it is live, or lives in its frame slot
 * throughout. Its live ranges can have holes, in which another value may hold that
 * register.
 *
 * A value live across a call keeps a callee-saved register or its slot. One that crosses
 * only misses may have any register, since the site then calls an entry of the helper that
 * saves the others. Both rules also keep heap references visible to the runtime: its
 * collector spills callee-saved registers before it scans native stacks, where a boxed value
 * is a root in the words that saved a register, and in a frame slot that the code still needs
 * after the call (see `describeFrame`).
 */

/**
 * How a family's values are placed between operations. `spill-only` keeps every
 * value in its frame slot and assigns no register: the simplest correct frame. `narrow`
 * and `narrow-spill-only` do the same with the few registers of x64, and overwrite what an
 * operation may change. The allocator's code is differentially tested against all of them,
 * never a production choice.
 */
export type AllocationMode =
	| "linear-scan"
	| "spill-only"
	| "narrow"
	| "narrow-spill-only"
	| "loop-homes";

/** How many times more uses for its length a value needs to evict one with a longer life. */
const OFTEN = 4;

/**
 * How often per operation that it runs a function has to go to its frame for a second
 * allocation, which takes the compiler as long as the first. Most functions with a value in the
 * frame run far more code than that.
 */
const OFTEN_IN_FRAME = 0.15;

/**
 * How much of the cost of the first allocation the second one may have to be taken. The costs
 * come from how deep loops are nested, which says little about two allocations close together.
 */
const CLEARLY_CHEAPER = 0.9;

/** What a value takes away that is live in no crowded place: less than any other. */
const LEAST_RELIEF = 1e-9;

/** `location` of a value that lives in its frame slot. */
export const IN_SLOT = -1;
/** `location` of a value that needs none: no uses, or rematerialized at each use. */
export const NO_LOCATION = -2;
/** Double registers are numbered from here in `location`. */
export const DOUBLE_BASE = 32;

/** The allocatable registers of one class, in the order they are tried. */
interface RegisterPool {
	readonly all: ReadonlyArray<number>;
	/** The ones that keep their value across a call. */
	readonly kept: ReadonlyArray<number>;
	readonly keptFirst: ReadonlyArray<number>;
	/** Both as a bit per register number. */
	readonly allMask: number;
	readonly keptMask: number;
}

/** The registers of a target that hold values between operations. Any pool can be empty. */
export interface RegisterFile {
	readonly general: RegisterPool;
	readonly double: RegisterPool;
}

function mask(registers: ReadonlyArray<number>): number {
	let bits = 0;
	for (const register of registers) bits |= 1 << register;
	return bits;
}

/** A pool of the registers a call may change, tried first, and the ones it keeps. */
export function registerPool(
	lost: ReadonlyArray<number>,
	kept: ReadonlyArray<number>,
): RegisterPool {
	const all = [...lost, ...kept];
	return {
		all,
		kept,
		keptFirst: [...kept, ...lost],
		allMask: mask(all),
		keptMask: mask(kept),
	};
}

/** `registers` without the general `register`, for something that isn't a value. */
export function withoutGeneral(registers: RegisterFile, register: number): RegisterFile {
	const { all, kept } = registers.general;
	const lost = all.filter((other) => !kept.includes(other) && other !== register);
	return {
		...registers,
		general: registerPool(
			lost,
			kept.filter((other) => other !== register),
		),
	};
}

/** Whether a value at `location` is in a register that a call may change. */
export function lostInCalls(
	{ general, double }: RegisterFile,
	location: number,
): boolean {
	if (location < 0) return false;
	const { allMask, keptMask } = location >= DOUBLE_BASE ? double : general;
	return (((allMask & ~keptMask) >>> (location % DOUBLE_BASE)) & 1) !== 0;
}

export interface Allocation {
	/** Per value: a general register, `DOUBLE_BASE` + a double register, or a sentinel. */
	readonly location: Int16Array;
	/** Per value: the location of its `shadowClass` representation, or `NO_LOCATION`. */
	readonly shadow: Int16Array;
	/** The general registers kept by calls that the code writes, so its frame keeps them too. */
	readonly savedGeneral: ReadonlyArray<number>;
	readonly savedDouble: ReadonlyArray<number>;
}

/**
 * What an operation asks of the values live across it. `miss` calls a helper only out of
 * line, off the expected path.
 */
export const CallClass = { none: 0, miss: 1, call: 2 } as const;
export type CallClass = (typeof CallClass)[keyof typeof CallClass];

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
	/** Whether a value gets a slot whatever is free, since code updates it in place. */
	readonly inMemory?: (value: number) => boolean;
	readonly mode?: AllocationMode;
	readonly reservedGeneral?: { readonly register: number; readonly before: Int32Array };
}

/**
 * Assigns registers in order of first live position. A shadow is allocated like a
 * value of its own with the value's ranges, right after the value itself.
 *
 * Where not every value gets one, a second allocation decides by pressure which of them goes
 * without. That makes room for many short values in place of one that is live across them, but
 * gives up long ones that are read on every path of a loop with many branches, so the cheaper
 * of both is taken.
 */
export function allocate(
	ir: FamilyIr,
	live: Liveness,
	regClass: Uint8Array,
	calls: Uint8Array,
	registers: RegisterFile,
	options: AllocateOptions = {},
	alloc: Allocator = fresh,
): Allocation {
	const first = scan(ir, live, regClass, calls, registers, options, undefined, alloc);
	if (options.mode === "spill-only" || !first.location.includes(IN_SLOT)) return first;
	const { costs, operations } = frameCosts(ir, live, alloc);
	const costOf = ({ location, savedGeneral, savedDouble }: Allocation) => {
		// The entry saves each of these and every way out restores it.
		let cost = 2 * (savedGeneral.length + savedDouble.length);
		for (let value = 0; value < location.length; value++)
			if (location[value] === IN_SLOT && options.inMemory?.(value) !== true)
				cost += costs[value]!;
		return cost;
	};
	const cost = costOf(first);
	if (cost < OFTEN_IN_FRAME * operations) return first;
	const second = scan(ir, live, regClass, calls, registers, options, costs, alloc);
	return costOf(second) < CLEARLY_CHEAPER * cost ? second : first;
}

/**
 * Per value, what its slot costs in the unit of `Liveness.weight`: each read and the write. And
 * how many operations the function runs, in the same unit.
 */
function frameCosts(
	ir: FamilyIr,
	{ weight, blockWeight }: Liveness,
	alloc: Allocator,
): { readonly costs: Float64Array; readonly operations: number } {
	const costs = alloc.float64(ir.length);
	let operations = 0;
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		operations += (end - start) * blockWeight[block]!;
		for (let value = start; value < end; value++)
			costs[value] = weight[value]! + blockWeight[block]!;
	}
	return { costs, operations };
}

/** One pass of `allocate`. With `costs`, pressure decides which values go without a register. */
function scan(
	ir: FamilyIr,
	live: Liveness,
	regClass: Uint8Array,
	calls: Uint8Array,
	registers: RegisterFile,
	options: AllocateOptions,
	costs: Float64Array | undefined,
	alloc: Allocator,
): Allocation {
	const count = ir.length;
	const { end, rangeIndex, ranges, weight } = live;
	const { shadowClass, preferred, reservedGeneral } = options;
	// Prefix counts make a live range's crossings two subtractions.
	const callsBefore = alloc.int32(count + 1);
	const missesBefore = alloc.int32(count + 1);
	for (let index = 0; index < count; index++) {
		callsBefore[index + 1] =
			callsBefore[index]! + Number(calls[index] === CallClass.call);
		missesBefore[index + 1] =
			missesBefore[index]! + Number(calls[index] === CallClass.miss);
	}
	const crossings = (value: number): CallClass => {
		let result: CallClass = CallClass.none;
		for (let index = rangeIndex[value]!; index < rangeIndex[value + 1]!; index += 2) {
			const first = (ranges[index]! + 1) >>> 1;
			const end = (ranges[index + 1]! + 1) >>> 1;
			if (callsBefore[end]! > callsBefore[first]!) return CallClass.call;
			if (missesBefore[end]! > missesBefore[first]!) result = CallClass.miss;
		}
		return result;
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
		const call = crossings(value);
		crosses[value] = call;
		const home = group(value);
		const shadowHome = group(count + value);
		if (call > groupCalls[home]!) groupCalls[home] = call;
		if (call > groupCalls[shadowHome]!) groupCalls[shadowHome] = call;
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
	 * Collects the holders in `heap` that overlap `value` into the start of `found`, stopping
	 * at the first unless `all`, and drops holders whose ranges all ended. With `evict`, the
	 * holders found leave the heap. Returns how many there are.
	 */
	const conflicts = (heap: Holders, value: number, all: boolean, evict: boolean) => {
		let conflicting = 0;
		let popped = 0;
		const last = end[value]!;
		while (heap.key.length > 0 && heap.key[0]! <= last) {
			const item = popHolder(heap);
			const other = valueOf(item);
			if (end[other]! < position) continue;
			const overlapping = overlaps(value, other);
			if (overlapping) found[conflicting++] = item;
			if (!overlapping || !evict) tested[popped++] = item;
			if (overlapping && !all) break;
		}
		// Testing moved each holder's cursor, so its key only grows.
		for (let entry = 0; entry < popped; entry++) {
			const item = tested[entry]!;
			pushHolder(heap, ranges[unexpired[valueOf(item)]!]!, item);
		}
		return conflicting;
	};
	/** Per class: the weight of what got no register so far, and what evictions made up for. */
	const denied = [0, 0, 0];
	const madeUp = [0, 0, 0];
	/** Per item: what `denied` was when it got its register. */
	const deniedBefore = alloc.float64(2 * count);
	/**
	 * What it costs to evict `item` for the value `by`. An item with a long life and few uses
	 * for it would keep whole rows of short values out, so what had to go without a register
	 * while it held one counts against it. Where less of its life is left than has passed, as
	 * much less of that can still come. Items that are used about as often as `by` count in
	 * full, or they would evict each other in turns.
	 */
	const costOf = (item: number, kind: number, by: number) => {
		const value = valueOf(item);
		const uses = weight[value]!;
		const unmet = denied[kind]! - Math.max(madeUp[kind]!, deniedBefore[item]!);
		const passed = position - 2 * value;
		const left = end[value]! - position;
		if (
			unmet <= 0 ||
			OFTEN * uses * (end[by]! - position) >= weight[by]! * (passed + left)
		)
			return uses;
		return uses - unmet * Math.min(1, left / passed);
	};
	const crowds: Array<Float64Array | undefined> = [];
	/**
	 * Prefix sums over the operations of a class of how often code runs one where more values
	 * are live than have a register. With `crossing`, also where more of those that cross calls
	 * are live than there are registers that calls keep.
	 */
	const crowdOf = (kind: number, crossing: boolean): Float64Array => {
		const key = 2 * kind + Number(crossing);
		const known = crowds[key];
		if (known !== undefined) return known;
		const pool = kind === RegClass.double ? registers.double : registers.general;
		const more = alloc.int32(count + 2);
		const moreCrossing = alloc.int32(count + 2);
		for (const classes of [regClass, shadowClass]) {
			if (classes === undefined) continue;
			for (let value = 0; value < count; value++) {
				if (classes[value] !== kind || options.inMemory?.(value) === true) continue;
				for (let range = rangeIndex[value]!; range < rangeIndex[value + 1]!; range += 2) {
					const from = (ranges[range]! + 1) >>> 1;
					const to = (ranges[range + 1]! + 2) >>> 1;
					more[from]!++;
					more[to]!--;
					if (crosses[value] !== CallClass.call) continue;
					moreCrossing[from]!++;
					moreCrossing[to]!--;
				}
			}
		}
		const sums = alloc.float64(count + 1);
		let held = 0;
		let heldCrossing = 0;
		for (let block = 0; block < ir.blocks; block++) {
			const often = live.blockWeight[block]!;
			for (let site = ir.blockStart[block]!; site < ir.blockStart[block + 1]!; site++) {
				held += more[site]!;
				heldCrossing += moreCrossing[site]!;
				const isCrowded =
					held > pool.all.length || (crossing && heldCrossing > pool.kept.length);
				sums[site + 1] = sums[site]! + (isCrowded ? often : 0);
			}
		}
		crowds[key] = sums;
		return sums;
	};
	/** How much pressure it takes away to put a value in its slot. */
	const reliefOf = (value: number, kind: number): number => {
		const sums = crowdOf(kind, crosses[value] === CallClass.call);
		let relief = 0;
		for (let range = rangeIndex[value]!; range < rangeIndex[value + 1]!; range += 2)
			relief += sums[(ranges[range + 1]! + 2) >>> 1]! - sums[(ranges[range]! + 1) >>> 1]!;
		// Registers can run out where no more values are live than there are.
		return Math.max(relief, LEAST_RELIEF);
	};
	const registerOf = (at: number) => (at >= DOUBLE_BASE ? at - DOUBLE_BASE : at);
	const isFree = (held: Array<Holders | undefined>, register: number, value: number) => {
		const heap = held[register];
		return heap === undefined || conflicts(heap, value, false, false) === 0;
	};
	/** The kept registers in use, per class: the entry saves them already. */
	const saved = [0, 0, 0];
	const assign = (item: number, kind: number, crossing: CallClass) => {
		const value = valueOf(item);
		const calls = crossing === CallClass.call;
		const held = holders[kind]!;
		const pool = kind === RegClass.double ? registers.double : registers.general;
		let allowed = calls ? pool.keptMask : pool.allMask;
		if (!calls && kind === RegClass.general && reservedGeneral !== undefined) {
			const { register, before } = reservedGeneral;
			for (let range = rangeIndex[value]!; range < rangeIndex[value + 1]!; range += 2)
				if (before[(ranges[range + 1]! >>> 1) + 1]! > before[ranges[range]! >>> 1]!) {
					allowed &= ~(1 << register);
					break;
				}
		}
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
			? pool.kept
			: groupCalls[home] === CallClass.call && ir.op[value] === Op.Phi
				? pool.keptFirst
				: pool.all;
		// Saving a register once per call of the function is cheaper than at every miss, and
		// one that is saved already costs nothing.
		if (chosen < 0 && crossing === CallClass.miss) {
			for (const register of pool.kept) {
				if (((saved[kind]! >>> register) & 1) !== 0 && isFree(held, register, value)) {
					chosen = register;
					break;
				}
			}
		}
		if (chosen < 0) {
			for (const register of candidates) {
				if (usable(register)) {
					chosen = register;
					break;
				}
			}
		}
		if (chosen < 0) {
			// Every allowed register is taken: evict the items in the way of the cheapest one if
			// together they cost less than this one weighs, or for the pressure they take away.
			let best = -1;
			let bestWeight =
				costs === undefined ? weight[value]! : costs[value]! / reliefOf(value, kind);
			let bestUses = 0;
			for (const register of candidates) {
				if (((allowed >>> register) & 1) === 0) continue;
				let total = 0;
				let uses = 0;
				let relief = 0;
				const heap = held[register];
				const overlapping = heap === undefined ? 0 : conflicts(heap, value, true, false);
				for (let entry = 0; entry < overlapping; entry++) {
					const other = valueOf(found[entry]!);
					uses += weight[other]!;
					if (costs === undefined) total += costOf(found[entry]!, kind, value);
					else {
						total += costs[other]!;
						relief += reliefOf(other, kind);
					}
				}
				if (costs !== undefined) total /= relief;
				if (total < bestWeight) {
					best = register;
					bestWeight = total;
					bestUses = uses;
				}
			}
			if (best >= 0) {
				chosen = best;
				const evicted = conflicts(held[best]!, value, true, true);
				for (let entry = 0; entry < evicted; entry++) setPlace(found[entry]!, IN_SLOT);
				madeUp[kind] = Math.min(denied[kind]!, madeUp[kind]! + bestUses);
			} else denied[kind]! += weight[value]!;
		}
		if (chosen < 0) setPlace(item, IN_SLOT);
		else {
			pushHolder(
				(held[chosen] ??= { key: [], item: [] }),
				ranges[unexpired[value]!]!,
				item,
			);
			deniedBefore[item] = denied[kind]!;
			saved[kind]! |= (1 << chosen) & pool.keptMask;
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
			if (options.inMemory?.(value) === true) continue;
			position = 2 * value + 1;
			const crossing = crosses[value] as CallClass;
			if (kind !== RegClass.none) assign(value, kind, crossing);
			if (second !== RegClass.none) assign(count + value, second, crossing);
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
				savedDouble |= (1 << (at - DOUBLE_BASE)) & registers.double.keptMask;
			else if (at >= 0) savedGeneral |= (1 << at) & registers.general.keptMask;
		}
	};
	settle(location, regClass);
	if (shadowClass !== undefined) settle(shadow, shadowClass);
	return {
		location,
		shadow,
		savedGeneral: registers.general.kept.filter(
			(register) => ((savedGeneral >>> register) & 1) !== 0,
		),
		savedDouble: registers.double.kept.filter(
			(register) => ((savedDouble >>> register) & 1) !== 0,
		),
	};
}

/** The frame slots of a body: a number below `count` for each value that has one, or -1. */
export interface FrameSlots {
	readonly count: number;
	readonly of: Int32Array;
}

/**
 * Gives the values `inSlot` names a frame slot, which values share when the span from the
 * definition of one to its last read ends before the definition of the next. A frame has
 * to stay small whatever the size of the body, since it bounds how deep a function can
 * recurse. The slots of `parameters` are taken from the entry on.
 *
 * A result never takes the slot of an operand of its own operation. Code may commit a
 * result before a slow path reads an operand again, which costs a register to notice and
 * would go unnoticed here.
 */
export function assignSlots(
	live: Liveness,
	inSlot: (value: number) => boolean,
	parameters: ReadonlyArray<number>,
	alloc: Allocator = fresh,
): FrameSlots {
	const of = alloc.int32(live.end.length).fill(-1);
	// The slots in use, by where their values end, and the free ones by number, so that
	// the values of a short body end up next to each other.
	const taken: Holders = { key: [], item: [] };
	const free: Holders = { key: [], item: [] };
	let count = 0;
	const take = (value: number, end: number) => {
		const slot = free.key.length > 0 ? popHolder(free) : count++;
		of[value] = slot;
		pushHolder(taken, end, slot);
	};
	for (const value of parameters) take(value, Math.max(live.end[value]!, 2 * value + 1));
	for (let value = 0; value < of.length; value++) {
		if (of[value]! >= 0 || !inSlot(value)) continue;
		while (taken.key.length > 0 && taken.key[0]! < 2 * value) {
			const slot = popHolder(taken);
			pushHolder(free, slot, slot);
		}
		take(value, live.end[value]!);
	}
	return { count, of };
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
