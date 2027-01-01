import type { FamilyAnalysis } from "./analysis.ts";
import { forEachValueOperand, isAddress, keptBy, Op, successors } from "./ir.ts";
import { DOUBLE_BASE, IN_SLOT, NO_LOCATION } from "./regalloc.ts";
import type { RegisterFile } from "./regalloc.ts";

export const REGION_BARRIER = -1;

export interface LoopHomes {
	readonly location: Int16Array;
	readonly cold: Int16Array;
	readonly extraValues: ReadonlyArray<number>;
}

export interface RegionalHomes {
	readonly blocks: ReadonlyArray<LoopHomes | undefined>;
	readonly needsSlot: Uint8Array;
	readonly saved: number;
	/** How many accesses to the frame they save, in the unit of `Liveness.weight`. */
	readonly gain: number;
}

interface Options {
	readonly registers: RegisterFile;
	readonly extra: number;
	readonly mask: (index: number) => number;
	readonly fixed: (value: number) => boolean;
	readonly handed: ReadonlyMap<number, number> | undefined;
	readonly hand: (homes: Int16Array) => void;
	readonly forced: boolean;
}

interface Interval {
	readonly value: number;
	readonly ranges: ReadonlyArray<number>;
}

interface Candidate extends Interval {
	/** How often the loop needs it, for the time that it is live there. */
	readonly density: number;
	readonly isMetadata: boolean;
	readonly isCarried: boolean;
}

const MIN_SPILLED_READS = 3;
const MAX_REGIONS = 4;
const MAX_OPERATIONS = 16_384;
const PRIORITIES = 64;

/** An occupancy query visits only the two boundary paths and their siblings. */
class Occupied {
	readonly #width: number;
	readonly #cover: Int32Array;
	readonly #inside: Int32Array;

	constructor(length: number) {
		this.#width = 2 ** (32 - Math.clz32(length - 1));
		this.#cover = new Int32Array(2 * this.#width);
		this.#inside = new Int32Array(2 * this.#width);
	}

	at(from: number, to: number): number {
		let used = 0;
		let first = this.#width + from;
		let last = this.#width + to;
		for (let left = first, right = last; left > 0; left >>= 1, right >>= 1)
			used |= this.#cover[left]! | this.#cover[right]!;
		for (; first <= last; first >>= 1, last >>= 1) {
			if ((first & 1) !== 0) used |= this.#inside[first++]!;
			if ((last & 1) === 0) used |= this.#inside[last--]!;
		}
		return used;
	}

	add(from: number, to: number, reg: number): void {
		const bit = 1 << reg;
		const cover = (node: number) => {
			this.#cover[node]! |= bit;
			while (node > 0 && (this.#inside[node]! & bit) === 0) {
				this.#inside[node]! |= bit;
				node >>= 1;
			}
		};
		let first = this.#width + from;
		let last = this.#width + to;
		for (; first <= last; first >>= 1, last >>= 1) {
			if ((first & 1) !== 0) cover(first++);
			if ((last & 1) === 0) cover(last--);
		}
	}
}

/** What goes around the loop comes first, and then what is needed most for its length. */
function byPriority(candidates: ReadonlyArray<Candidate>): ReadonlyArray<Candidate> {
	const order = new Array<Array<Candidate> | undefined>(2 * PRIORITIES);
	for (const candidate of candidates) {
		const { density, isMetadata, isCarried } = candidate;
		if (density === 0) continue;
		const rank =
			Math.floor(4 * Math.log2(density)) + PRIORITIES / 2 + (isMetadata ? 12 : 0);
		const priority =
			Math.max(0, Math.min(PRIORITIES - 1, rank)) + (isCarried ? PRIORITIES : 0);
		(order[priority] ??= []).push(candidate);
	}
	return order.reverse().flatMap((some) => some ?? []);
}

/**
 * Where more is live at once than there are registers, what is needed least for its length
 * goes without one. The others then come in the order in which they begin, so that each
 * finds a register, and what is left of those goes to the ones without.
 */
function byPressure(
	candidates: ReadonlyArray<Candidate>,
	taken: ReadonlyArray<Interval>,
	available: number,
): ReadonlyArray<Candidate> {
	let registers = 0;
	for (let left = available; left !== 0; left &= left - 1) registers++;
	const pieces: Array<{ from: number; to: number; of: Candidate | undefined }> = [];
	const split = (ranges: ReadonlyArray<number>, of: Candidate | undefined) => {
		for (let at = 0; at < ranges.length; at += 2)
			pieces.push({ from: ranges[at]!, to: ranges[at + 1]!, of });
	};
	for (const { ranges } of taken) split(ranges, undefined);
	for (const candidate of candidates)
		if (candidate.density > 0) split(candidate.ranges, candidate);
	pieces.sort((left, right) => left.from - right.from);
	const without = new Set<Candidate>();
	let active: typeof pieces = [];
	for (const piece of pieces) {
		if (piece.of !== undefined && without.has(piece.of)) continue;
		active = active.filter(
			({ to, of }) => to >= piece.from && (of === undefined || !without.has(of)),
		);
		active.push(piece);
		if (active.length <= registers) continue;
		let least: Candidate | undefined;
		for (const { of } of active)
			if (of !== undefined && (least === undefined || of.density < least.density))
				least = of;
		if (least !== undefined) without.add(least);
	}
	return [
		...candidates.filter((each) => each.density > 0 && !without.has(each)),
		...[...without].sort((left, right) => right.density - left.density),
	];
}

function throughMemory(from: number, to: number): number {
	if (from === IN_SLOT) return to === IN_SLOT ? 2 : 1;
	return from < 0 || from !== to ? 1 : 0;
}

/** Estimate entry amortization from a literal increasing counter, when available. */
function expectedTurns({ ir, phis }: FamilyAnalysis, header: number): number {
	const branch = ir.blockStart[header + 1]! - 1;
	const compare = ir.a[branch]!;
	const op = ir.op[compare];
	const counts = op === Op.Lt || op === Op.Le || op === Op.CountsBelow;
	if (ir.op[branch] !== Op.Branch || !counts) return 4;
	const counter = ir.a[compare]!;
	const limit = ir.b[compare]!;
	if (ir.op[counter] !== Op.Phi || ir.op[limit] !== Op.Number) return 4;
	const { phiStart, phiValues, phiJumps } = phis;
	const literal = (value: number) => ir.constants[ir.a[value]!]!;
	let seed = -Infinity;
	let step = 0;
	for (let at = phiStart[counter]!; at < phiStart[counter + 1]!; at++) {
		const value = phiValues[at]!;
		if (phiJumps[at]! < counter) {
			if (ir.op[value] !== Op.Number) return 4;
			seed = Math.max(seed, literal(value));
		} else {
			const change = ir.b[value]!;
			if (
				ir.op[value] !== Op.Add ||
				ir.a[value] !== counter ||
				ir.op[change] !== Op.Number
			)
				return 4;
			const amount = literal(change);
			if (!(amount > 0)) return 4;
			step = Math.max(step, amount);
		}
	}
	const turns = Math.ceil((literal(limit) - seed + Number(op === Op.Le)) / step);
	return Number.isFinite(turns) ? Math.min(64, Math.max(1, turns)) : 4;
}

/**
 * Recolor the pieces of SSA lives that run in a natural loop. An unaudited block keeps
 * ordinary homes. Its incident edges carry the same moves as entering or leaving a loop.
 */
export function loopHomes(
	analysis: FamilyAnalysis,
	ordinary: Int16Array,
	{ registers, extra, mask, fixed, handed, hand, forced }: Options,
): RegionalHomes | undefined {
	const { ir, loops, scratch } = analysis;
	if (loops === undefined || ir.length > MAX_OPERATIONS) return undefined;
	const { innermost, parent } = loops;
	const { rangeIndex, ranges } = analysis.liveness;
	const blockOf = analysis.blockOf;
	const pressure = scratch.uint8(ir.blocks);
	const depths = scratch.uint8(ir.blocks);
	const destinations = scratch.uint8(ir.blocks);

	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Check) destinations[ir.c[last]!] = 1;
		const header = innermost[block]! - 1;
		if (header < 0) continue;
		if (header === block) {
			const outer = parent[block]! - 1;
			depths[block] = outer < 0 ? 1 : Math.min(6, depths[outer]! + 1);
		}
		if (forced || pressure[header]! >= MIN_SPILLED_READS) continue;
		for (let site = ir.blockStart[block]!; site <= last; site++) {
			forEachValueOperand(ir, site, (operand) => {
				if (pressure[header]! >= MIN_SPILLED_READS) return;
				const value = isAddress(ir.op[operand]!) ? keptBy(ir, operand) : operand;
				if (ordinary[value] === IN_SLOT && !fixed(value)) pressure[header]!++;
			});
			if (pressure[header]! >= MIN_SPILLED_READS) break;
		}
	}
	if (!forced && !pressure.includes(MIN_SPILLED_READS)) return undefined;

	const groups = new Map<number, Array<number>>();
	const reserved = scratch.int32(ir.blocks);
	for (let block = 0; block < ir.blocks; block++) {
		const header = innermost[block]! - 1;
		if (header < 0 || destinations[block] !== 0 || (!forced && pressure[header] === 0))
			continue;
		let clobbered = 0;
		const end = ir.blockStart[block + 1]!;
		for (
			let site = ir.blockStart[block]!;
			site < end && clobbered !== REGION_BARRIER;
			site++
		)
			clobbered |= mask(site);
		if (clobbered === REGION_BARRIER) continue;
		reserved[header]! |= clobbered;
		let group = groups.get(header);
		if (group === undefined) groups.set(header, (group = []));
		group.push(block);
	}

	const { allMask, keptMask } = registers.general;
	const blocks = new Array<LoopHomes | undefined>(ir.blocks).fill(undefined);
	const needsSlot = scratch.uint8(ir.length);
	let saved = 0;
	let gain = 0;
	let plans = 0;
	let attempts = 0;

	for (const [header, group] of groups) {
		if (!forced && attempts === MAX_REGIONS) break;
		const unavailable = reserved[header]!;
		const extraMask = extra & ~unavailable;
		if (group[0] !== header || (extra !== 0 && extraMask === 0 && !forced)) continue;
		attempts++;
		const start = ir.blockStart[header]!;
		const end = ir.blockStart[group.at(-1)! + 1]!;
		const base = 2 * start;
		const limit = 2 * end - 1;
		const members = scratch.uint8(ir.blocks);
		const windows: Array<number> = [];
		const nextWindow = scratch.int32(ir.blocks).fill(-1);
		const weight = scratch.float64(ir.length);
		const affinity = new Map<number, Array<number>>();
		const prefer = (value: number, partner: number) => {
			let partners = affinity.get(value);
			if (partners === undefined) affinity.set(value, (partners = []));
			partners.push(partner);
		};
		for (const block of group) {
			members[block] = 1;
			const first = ir.blockStart[block]!;
			const end = ir.blockStart[block + 1]!;
			if (windows.at(-1) === 2 * first - 1) windows[windows.length - 1] = 2 * end - 1;
			else windows.push(2 * first, 2 * end - 1);
			nextWindow[block] = windows.length - 2;
			const count = 4 ** (depths[header]! - 1);
			for (let site = first; site < end; site++)
				forEachValueOperand(ir, site, (operand) => {
					const value = isAddress(ir.op[operand]!) ? keptBy(ir, operand) : operand;
					weight[value]! += count;
				});
			const jump = end - 1;
			if (ir.op[jump] !== Op.Jump) continue;
			const destination = ir.blockStart[ir.a[jump]!]!;
			const args = ir.b[jump]!;
			for (let phi = 0; phi < ir.c[jump]!; phi++) {
				const value = ir.operands[args + phi]!;
				prefer(value, destination + phi);
				prefer(destination + phi, value);
				weight[destination + phi]! += count;
			}
		}
		for (let block = group.at(-1)! - 1; block >= 0; block--)
			if (nextWindow[block] === -1) nextWindow[block] = nextWindow[block + 1]!;

		const candidates: Array<Candidate> = [];
		const taken: Array<Interval> = [];
		// Intersecting a live range with disjoint windows can produce more pieces than
		// the input contains. Bound that optional work independently of the size limit.
		let intersections = 4 * ir.length + ranges.length;
		let spilled = 0;
		for (let value = 0; value < end && intersections >= 0; value++) {
			const home = ordinary[value]!;
			if (home === NO_LOCATION || home >= DOUBLE_BASE || handed?.has(value)) continue;
			const first = rangeIndex[value]!;
			const stop = rangeIndex[value + 1]!;
			if (first === stop || ranges[stop - 1]! < base) continue;
			let span = 0;
			const interval: Array<number> = [];
			for (let at = first; at < stop && intersections >= 0; at += 2) {
				const low = ranges[at]!;
				if (low > limit) break;
				const high = ranges[at + 1]!;
				let part = nextWindow[blockOf[low >> 1]!]!;
				for (; part >= 0 && part < windows.length && windows[part]! <= high; part += 2) {
					if (--intersections < 0) break;
					const from = Math.max(low, windows[part]!);
					const to = Math.min(high, windows[part + 1]!);
					interval.push(from - base, to - base);
					span += to - from + 1;
				}
			}
			if (span === 0) continue;
			if (fixed(value)) {
				if (home >= 0) taken.push({ value, ranges: interval });
				continue;
			}
			const uses = weight[value]!;
			if (uses > 0 && home === IN_SLOT) spilled++;
			candidates.push({
				value,
				ranges: interval,
				density: uses / span,
				isMetadata:
					value < start &&
					(ir.op[value] === Op.ViewBase || ir.op[value] === Op.ViewLength),
				// A slot for a header phi pays for the back edge as well as its ordinary uses.
				isCarried: blockOf[value] === header && ir.op[value] === Op.Phi,
			});
		}
		if (intersections < 0 || (!forced && spilled < MIN_SPILLED_READS)) continue;

		const available = (allMask | extraMask) & ~unavailable;
		/** Gives every candidate a register that is free for as long as it lives, in this order. */
		const assign = (ordered: ReadonlyArray<Candidate>): Int16Array => {
			const local = new Int16Array(ordinary);
			const occupied = new Occupied(limit - base + 1);
			for (const { value, ranges: spans } of taken)
				for (let at = 0; at < spans.length; at += 2)
					occupied.add(spans[at]!, spans[at + 1]!, ordinary[value]!);
			for (const { value } of candidates) local[value] = IN_SLOT;
			for (const { value, ranges: spans } of ordered) {
				let busy = 0;
				for (let at = 0; at < spans.length; at += 2)
					busy |= occupied.at(spans[at]!, spans[at + 1]!);
				const open = available & ~busy;
				if (open === 0) continue;
				const usable = (reg: number) =>
					reg >= 0 && reg < DOUBLE_BASE && (open & (1 << reg)) !== 0;
				let chosen = -1;
				for (const partner of affinity.get(value) ?? [])
					if (usable(local[partner]!)) {
						chosen = local[partner]!;
						break;
					}
				if (chosen < 0 && usable(ordinary[value]!)) chosen = ordinary[value]!;
				if (chosen < 0) {
					const free = open & ~extraMask || open;
					chosen = 31 - Math.clz32(free & -free);
				}
				local[value] = chosen;
				for (let at = 0; at < spans.length; at += 2)
					occupied.add(spans[at]!, spans[at + 1]!, chosen);
			}
			hand(local);
			return local;
		};
		const turns = expectedTurns(analysis, header);
		/** How many accesses to the frame homes save in all turns, and what moving to them costs. */
		const profitOf = (local: Int16Array) => {
			const edges = scratch.int32(2 * ir.length + 2);
			let copies = 0;
			for (let block = 0; block < ir.blocks; block++) {
				const inside = members[block] !== 0;
				const edge = ir.blockStart[block + 1]! - 1;
				for (const destination of successors(ir, block)) {
					const enters = members[destination] !== 0;
					const insideLoop =
						innermost[block] === header + 1 && innermost[destination] === header + 1;
					const frequency = insideLoop ? turns : 1;
					if (inside !== enters) edges[2 * ir.blockStart[destination]! + 1]! += frequency;
					if ((!inside && !enters) || ir.op[edge] !== Op.Jump) continue;
					const sources = inside ? local : ordinary;
					const targets = enters ? local : ordinary;
					const start = ir.blockStart[destination]!;
					const args = ir.b[edge]!;
					for (let at = 0; at < ir.c[edge]!; at++) {
						const phi = start + at;
						if (targets[phi] === NO_LOCATION) continue;
						const input = ir.operands[args + at]!;
						copies +=
							frequency *
							(throughMemory(sources[input]!, targets[phi]!) -
								throughMemory(ordinary[input]!, ordinary[phi]!));
					}
				}
			}
			for (let at = 1; at < edges.length; at++) edges[at]! += edges[at - 1]!;
			let accesses = 0;
			for (let value = 0; value < local.length; value++) {
				if (local[value] === ordinary[value]) continue;
				const uses = weight[value]! / 4 ** (depths[header]! - 1);
				if (ordinary[value] === IN_SLOT) accesses += turns * uses;
				else if (local[value] === IN_SLOT) accesses -= turns * uses;
				for (let at = rangeIndex[value]!; at < rangeIndex[value + 1]!; at += 2)
					copies += edges[ranges[at + 1]! + 1]! - edges[ranges[at]!]!;
			}
			return { accesses, copies };
		};
		let local = assign(byPriority(candidates));
		if (!forced) {
			let profit = profitOf(local);
			const other = assign(byPressure(candidates, taken, available));
			const otherProfit = profitOf(other);
			if (otherProfit.accesses - otherProfit.copies > profit.accesses - profit.copies)
				[local, profit] = [other, otherProfit];
			const { accesses, copies } = profit;
			if (accesses <= 8 + Math.max(0, copies) * 1.5) continue;
			gain += (accesses - copies) * 4 ** (depths[header]! - 1);
		}

		const cold = new Int16Array(local);
		const extraValues: Array<number> = [];
		for (let value = 0; value < local.length; value++) {
			const home = local[value]!;
			if (home >= 0 && home < DOUBLE_BASE) {
				saved |= (1 << home) & keptMask;
				if ((extraMask & (1 << home)) !== 0) {
					cold[value] = IN_SLOT;
					extraValues.push(value);
				}
			}
			if (cold[value] === IN_SLOT) needsSlot[value] = 1;
		}
		const homes = { location: local, cold, extraValues };
		for (const block of group) blocks[block] = homes;
		plans++;
	}
	return plans > 0 ? { blocks, needsSlot, saved, gain } : undefined;
}
