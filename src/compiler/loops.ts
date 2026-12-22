import type { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { isComparison, Op } from "./ir.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";
import { mirrored, Relation, relations } from "./types.ts";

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
	/** Per operation: one more than the proof its element access may use, or 0. */
	readonly proofOf: Int32Array;
	/** Per proof: the block that heads its loop. */
	readonly header: Int32Array;
	readonly receiver: Int32Array;
	/** Per proof: the value the array reaches up to, or -1 to leave its length unknown. */
	readonly limit: Int32Array;
	/** Per proof: how many elements past the limit its accesses reach. */
	readonly extra: Int32Array;
}

/** Guards a family may have; accesses beyond them keep their checks. */
const MAX_PROOFS = 32;
/** How many readers and inputs of a counter are looked at before it counts as unknown. */
const MAX_TRIED = 16;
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
 * The natural loops of a family. Both columns hold one more than a header's block, or
 * 0: `innermost` per block, for the smallest loop it is in, a header's own included,
 * and `parent` per header, for the loop around that.
 */
interface Loops {
	readonly innermost: Int32Array;
	readonly parent: Int32Array;
}

/**
 * Finds each block's loops from the innermost header out. A header dominates its loop,
 * so whatever runs in it has passed the header, and before that an edge that entered.
 * A cycle that can be entered elsewhere, as a resumption does, is no loop here.
 */
function findLoops(analysis: FamilyAnalysis, alloc: Allocator): Loops | undefined {
	const { ir } = analysis;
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
		found ??= { innermost: alloc.int32(ir.blocks), parent: alloc.int32(ir.blocks) };
		const { innermost, parent } = found;
		innermost[header] = header + 1;
		while (pending.length > 0) {
			const block = pending.pop()!;
			let loop = innermost[block]!;
			while (loop !== 0 && loop !== header + 1 && parent[loop - 1] !== 0)
				loop = parent[loop - 1]!;
			if (loop === header + 1) continue;
			// A loop found before is inside this one, and is entered at its header only.
			const entered = loop === 0 ? block : loop - 1;
			if (loop === 0) innermost[block] = header + 1;
			else parent[entered] = header + 1;
			for (let at = predecessorStart[entered]!; at < predecessorStart[entered + 1]!; at++)
				pending.push(predecessors[at]!);
		}
	}
	return found;
}

/**
 * Which element accesses a guard before their loop relieves of checks. One pass over
 * the accesses; an access takes the outermost loop its receiver and limit come from
 * outside of, and shares the proof of an earlier access with the same facts.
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
	const checks = () => ({ count, proofOf, header, receiver, limit, extra });
	// Most families have no element access or no loop, and ask nothing further.
	let first = 0;
	while (first < length && !isElementAccess(op[first]!)) first++;
	const loops = first < length ? findLoops(analysis, alloc) : undefined;
	if (loops === undefined) return checks();
	const { innermost, parent } = loops;
	const { blockOf, dominators } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;

	const contains = (header: number, block: number): boolean => {
		for (let loop = innermost[block]!; loop !== 0; loop = parent[loop - 1]!)
			if (loop - 1 === header) return true;
		return false;
	};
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
		for (let at = loop + 1; at !== 0; at = parent[at - 1]!) {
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

	// Where `boundOf` leaves the limit below which it found a counter, and by how much.
	let boundLimit = -1;
	let boundExtra = 0;
	/** Finds a branch in the loop at `header` that let only a counter below a limit into `block`. */
	const boundOf = (counter: number, block: number, header: number): boolean => {
		const { userStart, users } = analysis.uses;
		const end = Math.min(userStart[counter + 1]!, userStart[counter]! + MAX_TRIED);
		for (let use = userStart[counter]!; use < end; use++) {
			const test = users[use]!;
			if (!isComparison(op[test]!)) continue;
			const swapped = b[test] === counter;
			const limit = swapped ? a[test]! : b[test]!;
			// The test keeps the limit alive around the loop, so the guard can read it.
			if (limit === counter || !contains(header, blockOf[test]!)) continue;
			if (!isInvariant(limit, header)) continue;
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
			boundLimit = limit;
			boundExtra = proves === Relation.less ? 0 : 1;
			return true;
		}
		return false;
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
		if (!isElementAccess(op[index]!)) continue;
		const block = blockOf[index]!;
		const object = a[index]!;
		const loop = innermost[block]! - 1;
		if (loop < 0 || isNoView(op[object]!)) continue;
		const outer = outermost(object, loop, -1);
		if (outer < 0) continue;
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
		for (let at = loop; proofOf[index] === 0; at = parent[at]! - 1) {
			if (boundOf(key, block, at)) {
				const around = outermost(boundLimit, at, outer);
				const reach = Math.max(0, past + boundExtra);
				if (around >= 0 && reach <= MAX_EXTRA)
					proofOf[index] = proofFor(around, object, boundLimit, reach);
				break;
			}
			if (at === outer) break;
		}
		if (proofOf[index] === 0) proofOf[index] = proofFor(outer, object, -1, 0);
	}
	return checks();
}
