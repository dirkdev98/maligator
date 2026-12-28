import type { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { hasLoop, isComparison, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";
import { mirrored, Relation, relations } from "./types.ts";
import { readsViewLength } from "./views.ts";

/**
 * The checks of element accesses that one guard before a loop answers for all its
 * iterations. A proof is a set of facts about one receiver that hold from the guard
 * until the loop is left, whatever runs in between:
 *
 * - The receiver is one SSA value defined outside the loop, so it is the same object
 *   in every iteration. That it is a typed array over fixed, unshared memory, of which
 *   kind and with how many elements, never changes for an object. No effect ends it.
 * - With a limit, the array has at least `limit + extra` elements. The limit is one SSA
 *   value from outside the loop too, and a branch on the way to every access that uses
 *   the proof found its counter below it.
 *
 * What an effect can change is whether the buffer still has its memory: a detach or a
 * transfer in anything the loop calls takes it away. A proof says nothing about it, so
 * each access loads the data pointer and tests it right before it uses it. Nor does it
 * say that the key is an array index, which stays part of the access.
 *
 * A backend evaluates the guard on the edges into the loop and keeps the answer for
 * the activation. An access under a proof that failed takes the ordinary path, at its
 * own place in the iteration, so nothing runs twice or is left out.
 */
export interface LoopChecks {
	/** How many proofs there are. The columns below may be longer. */
	readonly count: number;
	/** Per operation: one more than the proof its access may use, or 0. */
	readonly proofOf: Int32Array;
	/** Per proof: the block that heads its loop. */
	readonly header: Int32Array;
	readonly receiver: Int32Array;
	/** Per proof: the value the array reaches up to, or -1 to leave its length unknown. */
	readonly limit: Int32Array;
	/** Per proof: how many elements past the limit its accesses reach. */
	readonly extra: Int32Array;
	/** How many loops the search climbed, also in vain. */
	readonly steps: number;
}

/** Guards a family may have; accesses beyond them keep their checks. */
const MAX_PROOFS = 32;
/** How many readers and inputs of a counter are looked at before it counts as unknown. */
const MAX_TRIED = 16;
/**
 * How many loops the search may climb per operation of the family. Every access climbs
 * out of its loops, so as many nested loops as accesses would cost their product. An
 * access after the last step keeps its checks.
 */
const SEARCH_STEPS = 4;
/** The largest distance between a counter and a key that a guard adds to its limit. */
const MAX_EXTRA = 4095;

function isElementAccess(op: number): boolean {
	return (
		op === Op.GetElement ||
		op === Op.UnitElement ||
		op === Op.SetElement ||
		op === Op.SetElementSloppy
	);
}

function isUpperBound(relation: Relation | undefined): boolean {
	return relation === Relation.less || relation === Relation.lessEqual;
}

/** Whether an operation's value is never a typed array. */
function isNoView(op: number): boolean {
	switch (op) {
		case Op.Array:
		case Op.Object:
		case Op.Rest:
		case Op.Closure:
		case Op.FunctionValue:
		case Op.String:
		case Op.ToString:
		case Op.TypeOf:
		case Op.Number:
		case Op.Boolean:
		case Op.Undefined:
		case Op.Null:
			return true;
		default:
			return false;
	}
}

/**
 * Per block: 1 when it lies between the header of a loop and the last block that jumps back
 * to it. Blocks are in reverse postorder, so every block of a loop does, however it is entered.
 */
export function repeatedBlocks(
	analysis: FamilyAnalysis,
	alloc: Allocator = fresh,
): Uint8Array {
	const { ir } = analysis;
	const repeats = alloc.uint8(ir.blocks);
	if (!hasLoop(ir)) return repeats;
	const { predecessorStart, predecessors } = analysis.predecessors;
	for (let block = 0, last = -1; block < ir.blocks; block++) {
		const end = predecessorStart[block + 1]!;
		// Predecessors are in order, so the last one is the furthest that jumps back.
		if (end > predecessorStart[block]!) last = Math.max(last, predecessors[end - 1]!);
		if (block <= last) repeats[block] = 1;
	}
	return repeats;
}

/** Per operation of code that runs once: 1 unless the operation is in a loop. */
export function operationsRunOnce(ir: FamilyIr, alloc: Allocator): Uint8Array {
	const once = alloc.uint8(ir.length);
	if (!hasLoop(ir)) return once.fill(1);
	// In reverse postorder a loop is between its header and the last block that jumps back.
	let header = ir.blocks;
	for (let block = ir.blocks - 1; block >= 0; block--) {
		const end = ir.blockStart[block + 1]!;
		const last = end - 1;
		const op = ir.op[last];
		if (op === Op.Jump)
			header = Math.min(header, ir.a[last]! <= block ? ir.a[last]! : header);
		else if (op === Op.Branch || op === Op.Check)
			for (const to of [ir.b[last]!, ir.c[last]!])
				if (to <= block) header = Math.min(header, to);
		if (block < header) once.fill(1, ir.blockStart[block], end);
	}
	return once;
}

/**
 * The natural loops of a family. `innermost` and `parent` hold one more than a header's
 * block, or 0: per block, for the smallest loop it is in, a header's own included, and
 * per header, for the loop around that. The loops are numbered so that a loop and those
 * inside it are the numbers from its header's `start` up to its `end`.
 */
export interface Loops {
	readonly innermost: Int32Array;
	readonly parent: Int32Array;
	readonly start: Int32Array;
	readonly end: Int32Array;
}

/**
 * Finds each block's loops from the innermost header out. A header dominates its loop,
 * so whatever runs in it has passed the header, and before that an edge that entered.
 * A cycle that can be entered elsewhere, as a resumption does, is no loop here.
 */
export function findLoops(
	analysis: FamilyAnalysis,
	alloc: Allocator = fresh,
): Loops | undefined {
	const { ir } = analysis;
	if (!hasLoop(ir)) return undefined;
	const { predecessorStart, predecessors } = analysis.predecessors;
	let found: Loops | undefined;
	const pending: Array<number> = [];
	for (let header = ir.blocks - 1; header >= 0; header--) {
		for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
			const from = predecessors[at]!;
			// Blocks are in reverse postorder, so only a back edge comes from a later one.
			if (from >= header && dominates(analysis.dominators, header, from))
				pending.push(from);
		}
		if (pending.length === 0) continue;
		found ??= {
			innermost: alloc.int32(ir.blocks),
			parent: alloc.int32(ir.blocks),
			start: alloc.int32(ir.blocks),
			end: alloc.int32(ir.blocks),
		};
		const { innermost, parent, start: outer } = found;
		innermost[header] = header + 1;
		while (pending.length > 0) {
			const block = pending.pop()!;
			// The outermost loop around the block so far. `start` holds a way there that every
			// climb halves, so a deep nest is not climbed again for each edge out of it.
			let loop = innermost[block]!;
			while (loop !== 0 && outer[loop - 1] !== 0) {
				const next = outer[loop - 1]!;
				if (outer[next - 1] !== 0) outer[loop - 1] = outer[next - 1]!;
				loop = outer[loop - 1]!;
			}
			if (loop === header + 1) continue;
			// A loop found before is inside this one, and is entered at its header only.
			const entered = loop === 0 ? block : loop - 1;
			if (loop === 0) innermost[block] = header + 1;
			else parent[entered] = outer[entered] = header + 1;
			for (let at = predecessorStart[entered]!; at < predecessorStart[entered + 1]!; at++)
				pending.push(predecessors[at]!);
		}
	}
	if (found !== undefined) numberLoops(found);
	return found;
}

/** Whether `block` is in the innermost loop around `other`, which any block is without one. */
export function isInLoopOf(
	loops: Loops | undefined,
	block: number,
	other: number,
): boolean {
	const around = loops ? loops.innermost[other]! - 1 : -1;
	if (loops === undefined || around < 0) return true;
	const inner = loops.innermost[block]! - 1;
	return (
		inner >= 0 &&
		loops.start[around]! <= loops.start[inner]! &&
		loops.start[inner]! < loops.end[around]!
	);
}

/** Fills `start` and `end`. An outer loop's header comes before those of its inner loops. */
function numberLoops({ innermost, parent, start, end }: Loops): void {
	const isHeader = (block: number) => innermost[block] === block + 1;
	// First `end` counts the loops in each loop, itself included.
	for (let block = innermost.length - 1; block >= 0; block--) {
		if (!isHeader(block)) continue;
		end[block]!++;
		if (parent[block] !== 0) end[parent[block]! - 1]! += end[block]!;
	}
	// Then it is where the next loop inside starts, which leaves it past the last one.
	let next = 0;
	for (let block = 0; block < innermost.length; block++) {
		if (!isHeader(block)) continue;
		const around = parent[block]! - 1;
		start[block] = around < 0 ? next : end[around]!;
		if (around < 0) next += end[block]!;
		else end[around]! += end[block]!;
		end[block] = start[block]! + 1;
	}
}

/**
 * Which accesses to elements, and to the length of a typed array, a guard before their
 * loop relieves of checks. One pass over the accesses; an access takes the outermost loop
 * its receiver and limit come from outside of, and shares the proof of an earlier access
 * with the same facts.
 */
export function analyzeLoopChecks(
	analysis: FamilyAnalysis,
	alloc: Allocator = fresh,
): LoopChecks {
	const { ir } = analysis;
	const { op, a, b, c, length } = ir;
	const proofOf = alloc.int32(length);
	const header = alloc.int32(MAX_PROOFS);
	const receiver = alloc.int32(MAX_PROOFS);
	const limit = alloc.int32(MAX_PROOFS);
	const extra = alloc.int32(MAX_PROOFS);
	let count = 0;
	let steps = 0;
	const checks = () => ({ count, proofOf, header, receiver, limit, extra, steps });
	const isAccess = (index: number) =>
		isElementAccess(op[index]!) || readsViewLength(ir, index);
	// Most families have no access or no loop, and ask nothing further.
	let first = 0;
	while (first < length && !isAccess(first)) first++;
	const loops = first < length ? findLoops(analysis, alloc) : undefined;
	if (loops === undefined) return checks();
	const { innermost, parent, start, end } = loops;
	const { blockOf, dominators } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;

	const contains = (header: number, block: number): boolean => {
		const loop = innermost[block]! - 1;
		return loop >= 0 && start[header]! <= start[loop]! && start[loop]! < end[header]!;
	};
	/** Counts one step to a loop around another, when the search may still take it. */
	const mayClimb = () => steps < SEARCH_STEPS * length && ++steps > 0;
	/** Whether `value` is the same throughout the loop at `header`. */
	const isInvariant = (value: number, header: number) =>
		op[value] === Op.Number || !contains(header, blockOf[value]!);

	// Per header: 1 when a guard fits before its loop, 2 when it does not, 0 until asked.
	const guardable = alloc.uint8(ir.blocks);
	/** A guard goes into the block of every edge that enters, which has to lead there only. */
	const isGuardable = (header: number): boolean => {
		if (guardable[header] !== 0) return guardable[header] === 1;
		let fits = true;
		for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
			const from = predecessors[at]!;
			if (op[ir.blockStart[from + 1]! - 1] !== Op.Jump && !contains(header, from))
				fits = false;
		}
		guardable[header] = fits ? 1 : 2;
		return fits;
	};
	/** The outermost loop from `loop` out, up to `last`, that a guard on `value` fits before. */
	const outermost = (value: number, loop: number, last: number): number => {
		let found = -1;
		for (let at = loop + 1; at !== 0 && mayClimb(); at = parent[at - 1]!) {
			if (!isInvariant(value, at - 1)) break;
			if (isGuardable(at - 1)) found = at - 1;
			if (at - 1 === last) break;
		}
		return found;
	};

	const integerOf = (value: number): number | undefined => {
		if (op[value] !== Op.Number) return undefined;
		const constant = ir.constants[a[value]!]!;
		return Number.isInteger(constant) ? constant : undefined;
	};
	/**
	 * Whether `value` is an induction variable of integers: a phi that starts at integer
	 * constants and only moves by integer constants. Rounding keeps such a Number an
	 * integer, so `value < limit` leaves a whole step between the two.
	 */
	const isCounter = (value: number): boolean => {
		if (op[value] !== Op.Phi) return false;
		const { phiStart, phiValues } = analysis.phis;
		if (phiStart[value + 1]! - phiStart[value]! > MAX_TRIED) return false;
		for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++) {
			const input = phiValues[entry]!;
			if (input === value || integerOf(input) !== undefined) continue;
			if (op[input] !== Op.Add && op[input] !== Op.Sub) return false;
			if (a[input] !== value || integerOf(b[input]!) === undefined) return false;
		}
		return true;
	};

	/** The smallest loop from `loop` out that `block` is in as well, or -1 when out of steps. */
	const commonLoop = (loop: number, block: number): number => {
		let at = loop;
		while (!contains(at, block)) {
			if (!mayClimb()) return -1;
			at = parent[at]! - 1;
		}
		return at;
	};

	// Where `boundOf` leaves the limit below which it found a counter, by how much, and the
	// smallest loop that holds both the test and the access.
	let boundLimit = -1;
	let boundExtra = 0;
	let boundLoop = -1;
	/**
	 * Finds a branch that let only a counter below a limit into `block`, a block of `loop`.
	 * The branch is in the loop at `outer` as well, and the nearest one counts.
	 */
	const boundOf = (
		counter: number,
		block: number,
		loop: number,
		outer: number,
	): boolean => {
		const { userStart, users } = analysis.uses;
		const last = Math.min(userStart[counter + 1]!, userStart[counter]! + MAX_TRIED);
		boundLoop = -1;
		for (let use = userStart[counter]!; use < last; use++) {
			const test = users[use]!;
			if (!isComparison(op[test]!)) continue;
			const swapped = b[test] === counter;
			const limit = swapped ? a[test]! : b[test]!;
			if (limit === counter || !contains(outer, blockOf[test]!)) continue;
			const branch =
				userStart[test + 1]! - userStart[test]! === 1 ? users[userStart[test]!]! : -1;
			if (branch < 0 || op[branch] !== Op.Branch) continue;
			// A guarded limit and a counter that is an array index are no NaN, so a false
			// comparison means its converse.
			const [whenTrue, whenFalse] = relations(op[test]!).map((relation) =>
				relation !== undefined && swapped ? mirrored[relation] : relation,
			);
			const proves = isUpperBound(whenTrue) ? whenTrue : whenFalse;
			if (!isUpperBound(proves)) continue;
			const below = proves === whenTrue ? b[branch]! : c[branch]!;
			if (predecessorStart[below + 1]! - predecessorStart[below]! !== 1) continue;
			if (!dominates(dominators, below, block)) continue;
			// The test keeps the limit alive around this loop, so the guard can read it.
			const around = commonLoop(loop, blockOf[test]!);
			if (around < 0) break;
			if (!isInvariant(limit, around)) continue;
			if (boundLoop >= 0 && start[around]! <= start[boundLoop]!) continue;
			boundLoop = around;
			boundLimit = limit;
			boundExtra = proves === Relation.less ? 0 : 1;
		}
		return boundLoop >= 0;
	};

	const proofFor = (
		loop: number,
		object: number,
		bound: number,
		past: number,
	): number => {
		for (let proof = count - 1; proof >= 0; proof--)
			if (
				receiver[proof] === object &&
				header[proof] === loop &&
				limit[proof] === bound &&
				extra[proof] === past
			)
				return proof + 1;
		if (count === MAX_PROOFS) return 0;
		header[count] = loop;
		receiver[count] = object;
		limit[count] = bound;
		extra[count] = past;
		return ++count;
	};
	for (let index = first; index < length; index++) {
		if (!isAccess(index)) continue;
		const block = blockOf[index]!;
		const object = a[index]!;
		const loop = innermost[block]! - 1;
		if (loop < 0 || isNoView(op[object]!)) continue;
		const outer = outermost(object, loop, -1);
		if (outer < 0) continue;
		if (op[index] === Op.GetNamed) {
			proofOf[index] = proofFor(outer, object, -1, 0);
			continue;
		}
		let key = b[index]!;
		let past = 0;
		// A read-modify-write converts its key once. A counter that is an array index is
		// its own property key.
		if (op[key] === Op.PropertyKey && isCounter(b[key]!)) key = b[key]!;
		if (op[key] === Op.Add || op[key] === Op.Sub) {
			const distance = integerOf(b[key]!);
			if (distance !== undefined && isCounter(a[key]!)) {
				past = op[key] === Op.Add ? distance : -distance;
				key = a[key]!;
			} else if (op[key] === Op.Add && isCounter(b[key]!)) {
				const constant = integerOf(a[key]!);
				if (constant !== undefined) {
					past = constant;
					key = b[key]!;
				}
			}
		}
		if (boundOf(key, block, loop, outer)) {
			const around = outermost(boundLimit, boundLoop, outer);
			const reach = Math.max(0, past + boundExtra);
			if (around >= 0 && reach <= MAX_EXTRA)
				proofOf[index] = proofFor(around, object, boundLimit, reach);
		}
		if (proofOf[index] === 0) proofOf[index] = proofFor(outer, object, -1, 0);
	}
	return checks();
}
