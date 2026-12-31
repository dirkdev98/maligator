import type { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { isBrief } from "./effects.ts";
import { ARRAY_VIEW, Op } from "./ir.ts";

/** How many operations between a read and a store are looked at before it counts as unknown. */
const MAX_BETWEEN = 200;

/**
 * Whether the `ViewWrite` at `store`, in code that guesses, goes over an element of an Array
 * that is a Number: a read of the same element came before it, a guess found a Number there,
 * and nothing since can have put a reference in its place.
 *
 * Neither has a loop around it that the other hasn't. As the read dominates the store, no way
 * from the last read to the store goes back to where such a loop starts, so everything on it is
 * between the two.
 */
export function goesOverNumber(
	analysis: Pick<FamilyAnalysis, "blockOf" | "dominators" | "ir" | "loops" | "uses">,
	store: number,
	kindsOf: (value: number) => number,
	mayBeHeap: (value: number) => boolean,
): boolean {
	const { blockOf, dominators, ir, loops, uses } = analysis;
	const { a, b, op, operands } = ir;
	const [array, key] = [operands[b[store]!]!, operands[b[store]! + 1]!];
	const precedes = (index: number) =>
		index < store && dominates(dominators, blockOf[index]!, blockOf[store]!);
	const isRead = (user: number) =>
		op[user] === Op.ViewRead &&
		a[user] === ARRAY_VIEW &&
		operands[b[user]!] === array &&
		operands[b[user]! + 1] === key &&
		store - user <= MAX_BETWEEN &&
		precedes(user) &&
		loops?.innermost[blockOf[user]!] === loops?.innermost[blockOf[store]!];
	const usersOf = (value: number) =>
		uses.users.subarray(uses.userStart[value], uses.userStart[value + 1]);
	const read = usersOf(key).findLast(isRead);
	if (
		read === undefined ||
		!usersOf(read).some((user) => op[user] === Op.GuessNumber && precedes(user))
	)
		return false;
	for (let index = read + 1; index < store; index++) {
		const writesReference =
			op[index] === Op.ViewWrite &&
			a[index] === ARRAY_VIEW &&
			mayBeHeap(operands[b[index]! + 2]!);
		if (writesReference || !isBrief(ir, index, kindsOf)) return false;
	}
	return true;
}
