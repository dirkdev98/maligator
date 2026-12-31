import type { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { isBrief } from "./effects.ts";
import { ARRAY_VIEW, FamilyFlag, hasFamilyFlag, Op } from "./ir.ts";
import { looksElsewhere } from "./views.ts";

/** How many operations between a read and a store are looked at before it counts as unknown. */
const MAX_BETWEEN = 200;
/**
 * What can run code of the program, which can put anything anywhere, and still go on in the
 * code that guesses. An access that `looksElsewhere` can as well.
 */
const GOES_ON: ReadonlySet<number> = new Set([
	Op.AccessorCall,
	Op.MethodRead,
	Op.PresentRead,
]);

/**
 * Whether the `ViewWrite` at `store`, in code that guesses, goes over an element of an Array
 * that is a Number: a read of the same element came before it, a guess found a Number there,
 * and nothing since can have put a reference in its place.
 *
 * Neither has a loop around it that the other hasn't, and there is none between them, whose
 * code can come after the store in the order of the blocks. As the read dominates the store, no
 * way from the last read to the store goes back to where a loop around both starts, so
 * everything on it is between the two.
 *
 * `isTested` tells whether a guess has a test. One that nothing uses may have none.
 */
export function goesOverNumber(
	analysis: Pick<FamilyAnalysis, "blockOf" | "dominators" | "ir" | "loops" | "uses">,
	store: number,
	kindsOf: (value: number) => number,
	mayBeHeap: (value: number) => boolean,
	isTested: (guess: number) => boolean,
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
		// A loop that suspends is none of `loops`.
		hasFamilyFlag(ir, FamilyFlag.suspend) ||
		looksElsewhere(ir, read) ||
		!usersOf(read).some(
			(user) => op[user] === Op.GuessNumber && isTested(user) && precedes(user),
		)
	)
		return false;
	for (let block = blockOf[read]!; block < blockOf[store]!; block++)
		if (loops?.innermost[block] !== loops?.innermost[blockOf[store]!]) return false;
	for (let index = read + 1; index < store; index++) {
		if (GOES_ON.has(op[index]!)) return false;
		const isAccess = op[index] === Op.ViewRead || op[index] === Op.ViewWrite;
		if (isAccess && looksElsewhere(ir, index)) return false;
		const writesReference =
			op[index] === Op.ViewWrite &&
			a[index] === ARRAY_VIEW &&
			mayBeHeap(operands[b[index]! + 2]!);
		if (writesReference || !isBrief(ir, index, kindsOf)) return false;
	}
	return true;
}
