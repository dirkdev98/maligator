import { ITERATOR_RECORD_WORDS } from "./abi.ts";
import {
	forEachValueOperand,
	isAddress,
	keptBy,
	leavesFields,
	mayThrow,
	Op,
	outputRegionWords,
	successors,
	Suspension,
	takesCaptures,
	takesCell,
} from "./ir.ts";
import type { ArgumentVectors, FamilyIr, PhiIndex } from "./ir.ts";
import type { Liveness } from "./liveness.ts";

/** Project allocation ranges onto the read positions at which a family may collect. */
export function liveRootCandidates(
	live: Liveness,
	reads: ReadonlyArray<number>,
): ReadonlyMap<number, ReadonlyArray<number>> {
	const rows = reads.map((): Array<number> => []);
	for (let value = 0; value < live.end.length; value++) {
		for (
			let range = live.rangeIndex[value]!;
			range < live.rangeIndex[value + 1]!;
			range += 2
		) {
			const first = live.ranges[range]!;
			const last = live.ranges[range + 1]!;
			let lo = 0;
			let hi = reads.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (reads[mid]! < first) lo = mid + 1;
				else hi = mid;
			}
			for (let row = lo; row < reads.length && reads[row]! <= last; row++)
				rows[row]!.push(value);
		}
	}
	return new Map(reads.map((read, index) => [read, rows[index]!]));
}

/** Which SSA values hold raw MalEnv pointers, including loop-carried capture vectors. */
export function captureVectors(
	ir: FamilyIr,
	{ phiStart, phiValues }: PhiIndex,
): Uint8Array {
	const vectors = new Uint8Array(ir.length);
	const pending: Array<number> = [];
	for (let value = 0; value < ir.length; value++) {
		if (ir.op[value] === Op.CaptureStore) pending.push(ir.c[value]!);
		if (ir.op[value] === Op.Closure) pending.push(ir.b[value]!);
	}
	if (takesCaptures(ir)) pending.push(0);
	while (pending.length > 0) {
		const value = pending.pop()!;
		if (vectors[value]) continue;
		vectors[value] = 1;
		for (let edge = phiStart[value]!; edge < phiStart[value + 1]!; edge++)
			pending.push(phiValues[edge]!);
	}
	return vectors;
}

/**
 * Some inputs bypass SSA locations: entry metadata, iterator records and results in
 * frame regions. A successful producer replaces its output range.
 * Its exception edge observes the inputs to the producer.
 */
function implicitRootReads(
	ir: FamilyIr,
	reads: ReadonlySet<number>,
	uses: (index: number) => ReadonlyArray<number>,
	definitions: (index: number) => readonly [number, number] | undefined,
): ReadonlyMap<number, ReadonlySet<number>> {
	const input = Array.from({ length: ir.blocks }, () => new Set<number>());
	const rows = new Map<number, ReadonlySet<number>>();
	let changed = true;
	while (changed) {
		changed = false;
		for (let block = ir.blocks - 1; block >= 0; block--) {
			const first = ir.blockStart[block]!;
			const last = ir.blockStart[block + 1]! - 1;
			const caught = ir.op[last] === Op.Check ? ir.c[last]! : -1;
			const live = new Set<number>();
			for (const target of successors(ir, block))
				if (target !== caught) for (const root of input[target]!) live.add(root);
			for (let index = last; index >= first; index--) {
				const defined = definitions(index);
				if (defined) {
					const [start, count] = defined;
					for (let slot = start; slot < start + count * 8; slot += 8) live.delete(slot);
				}
				if (caught >= 0 && mayThrow(ir.op[index]!))
					for (const root of input[caught]!) live.add(root);
				for (const root of uses(index)) live.add(root);
				if (reads.has(2 * index)) rows.set(2 * index, new Set(live));
			}
			if (live.size !== input[block]!.size) {
				input[block] = live;
				changed = true;
			}
		}
	}
	return rows;
}

export interface RootInputs {
	/** The argument vector, unless every parameter comes in a register. */
	readonly args: number | undefined;
	readonly env: number;
	readonly thisValue: number;
	readonly newTarget: number;
	readonly callee: number;
	readonly entryState: number;
	/** The portable runner copies its snapshot to a frame region before restoring values. */
	readonly copiesSnapshot?: true;
	readonly region: (producer: number) => number;
	/** The operations whose iterator record is in the frame. */
	readonly iterators?: ReadonlySet<number>;
}

export function frameInputRoots(
	ir: FamilyIr,
	reads: ReadonlySet<number>,
	frame: RootInputs,
	vectors?: ArgumentVectors,
): ReadonlyMap<number, ReadonlySet<number>> {
	/** What a use of the incoming vector reads, and with it what it builds the object from. */
	const vectorOf = (value: number): ReadonlyArray<number> => {
		const vector = vectors?.of.get(value);
		if (frame.args === undefined || vector === undefined) return [];
		return vector.built && vector.object?.sloppy
			? [frame.args, frame.callee]
			: [frame.args];
	};
	return implicitRootReads(
		ir,
		reads,
		(index) => {
			const a = ir.a[index]!;
			// An access through the address of `this` reads that word itself where it misses.
			if (isAddress(ir.op[a]!) && takesCell(ir, index) && keptBy(ir, a) < 0)
				return [frame.thisValue];
			switch (ir.op[index]) {
				case Op.Param:
				case Op.Rest:
					return frame.args === undefined ? [] : [frame.args];
				case Op.GetElement:
					return vectorOf(a);
				case Op.CallMethod:
					return vectorOf(vectors?.calls.get(index) ?? -1);
				case Op.This:
					return [frame.thisValue];
				case Op.CaptureRead:
					return [frame.env];
				case Op.Invocation:
					return [a === 0 ? frame.newTarget : frame.callee];
				case Op.Element:
					// The field a call left in the argument vector is read before anything
					// can collect.
					return leavesFields(ir.op[a]!) ? [] : [frame.region(a) + 8 * ir.b[index]!];
				case Op.Restore:
					return [
						frame.copiesSnapshot ? frame.region(a) + 8 * ir.b[index]! : frame.entryState,
					];
				case Op.Resuming:
				case Op.Resume:
					return [frame.entryState];
				case Op.Resumed:
					return [frame.newTarget];
				case Op.Suspend:
					return [
						frame.thisValue,
						frame.env,
						ir.generator && (a & 3) !== Suspension.start
							? frame.entryState
							: frame.callee,
					];
				case Op.Return:
					return ir.generator ? [frame.entryState] : [];
				case Op.Runtime: {
					// The words of a record are the iterable and a number, or the iterator and `next`.
					const record = ir.c[index]! > 0 ? ir.operands[ir.b[index]!]! : -1;
					if (!frame.iterators?.has(record)) return [];
					return [frame.region(record), frame.region(record) + 8];
				}
				default:
					return [];
			}
		},
		(index) => {
			const op = ir.op[index]!;
			if (frame.iterators?.has(index))
				return [frame.region(index), ITERATOR_RECORD_WORDS];
			const outputs = outputRegionWords(ir, index);
			if (outputs !== undefined) return [frame.region(index), outputs];
			if (op === Op.Resume && frame.copiesSnapshot)
				return [frame.region(index), ir.a[index]!];
			return undefined;
		},
	);
}

/**
 * Allocation reserves locations across an entire Check block for values the
 * exception edge can read. A safepoint only needs that edge's values at the
 * throwing operation. Check each narrower GC row against the allocated range.
 */
export function exactRootCandidates(
	ir: FamilyIr,
	located: Uint8Array,
	rows: ReadonlyMap<number, ReadonlyArray<number>>,
): ReadonlyMap<number, ReadonlyArray<number>> {
	const expected = implicitRootReads(
		ir,
		new Set(rows.keys()),
		(index) => {
			const uses: Array<number> = [];
			forEachValueOperand(ir, index, (value) => {
				if (located[value]) uses.push(value);
				// An access needs the value of its address where its site knows no such shape.
				const kept = isAddress(ir.op[value]!) ? keptBy(ir, value) : -1;
				if (kept >= 0 && located[kept]) uses.push(kept);
			});
			return uses;
		},
		(index) => (located[index] ? [index, 1] : undefined),
	);
	const result = new Map<number, ReadonlyArray<number>>();
	for (const [read, allocated] of rows) {
		const live = expected.get(read)!;
		const exact = allocated.filter((value) => live.has(value));
		if (exact.length !== live.size || new Set(exact).size !== live.size)
			throw new Error(
				`${ir.name}: root map at v${read / 2} includes values without allocated homes`,
			);
		result.set(read, exact);
	}
	return result;
}
