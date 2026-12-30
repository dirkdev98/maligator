import { FamilyAnalysis } from "./analysis.ts";
import { ARRAY_VIEW, hasLoop, Op, POLLED_TURNS, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { numberAt, turnOf, waysInto } from "./turns.ts";

/**
 * Lets the loops that count up to a limit poll once per chunk of turns. A poll at every turn
 * is there because a turn can take long or make garbage. Where a turn does neither, as in
 * most loops over the elements of an array, `NextPoll` says before the loop how far the index
 * may count, and the test of the loop is a `CountsBelow` that looks no further than that.
 *
 * This only leaves out the loops in which an operation does more than that whatever its
 * operands are, as most do that call something. The lowering knows the kinds and polls at
 * every turn where they say that another operation does.
 */
export function pollCountedLoops(ir: FamilyIr): FamilyIr {
	if (!hasLoop(ir)) return ir;
	const found = findCountedLoops(ir);
	if (found.length === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const graph = toGraph(ir);
	for (const { test, index, limit, start, entering, swaps } of found) {
		const body = graph.blocks[entering]!;
		const add = (op: number, a: number, b: number) => {
			graph.a.push(a);
			graph.b.push(b);
			graph.c.push(0);
			graph.position.push(ir.position[test]!);
			const added = graph.op.push(op) - 1;
			body.splice(-1, 0, added);
			return added;
		};
		let next = limit;
		if (!(numberAt(ir, limit) - numberAt(ir, start) <= POLLED_TURNS)) {
			// A constant can have its operation in the loop.
			const before = ir.op[limit] === Op.Number ? add(Op.Number, ir.a[limit]!, 0) : limit;
			next = add(Op.NextPoll, start, before);
		}
		graph.op[test] = Op.CountsBelow;
		graph.a[test] = index;
		graph.b[test] = ir.a[test] === index ? ir.b[test]! : ir.a[test]!;
		graph.c[test] = next;
		if (!swaps) continue;
		[graph.b[test + 1], graph.c[test + 1]] = [ir.c[test + 1]!, ir.b[test + 1]!];
	}
	// The test of a loop gives what it did, and so do the branches on it.
	const counted = analysis.layOut(graph, undefined, []);
	analysis.replace(counted).handOver();
	return counted;
}

/** The end of a loop's header, which asks whether an index is below a limit. */
interface CountTest {
	/** The comparison, with the branch on it right behind it. */
	readonly test: number;
	readonly index: number;
	/** The limit as it is before the loop. */
	readonly limit: number;
	/** Whether the loop goes on where the comparison doesn't hold. */
	readonly swaps: boolean;
	/** Where a turn goes on, and where the loop ends. */
	readonly into: number;
	readonly out: number;
}

interface CountedLoop extends CountTest {
	/** What the index starts with. */
	readonly start: number;
	/** The one block outside the loop that jumps to its header. */
	readonly entering: number;
}

interface Candidate extends CountTest {
	readonly entering: Array<number>;
}

function findCountedLoops(ir: FamilyIr): ReadonlyArray<CountedLoop> {
	const candidates = new Map<number, Candidate | undefined>();
	// From the end, a block that jumps back to a header comes before one that enters the loop.
	for (let block = ir.blocks - 1; block >= 0; block--) {
		const jump = ir.blockStart[block + 1]! - 1;
		if (ir.op[jump] !== Op.Jump) continue;
		const header = ir.a[jump]!;
		let candidate = candidates.get(header);
		if (header > block) {
			candidate?.entering.push(block);
			continue;
		}
		if (candidate === undefined) {
			if (candidates.has(header)) continue;
			const count = countTestAt(ir, header);
			if (count !== undefined) candidate = { ...count, entering: [] };
		}
		if (candidate !== undefined && !stepsUp(ir, jump, header, candidate.index))
			candidate = undefined;
		candidates.set(header, candidate);
	}
	const found: Array<CountedLoop> = [];
	let ways: ReturnType<typeof waysInto> | undefined;
	for (const [header, candidate] of candidates) {
		if (candidate === undefined || candidate.entering.length !== 1) continue;
		const entering = candidate.entering[0]!;
		const start = passedTo(ir, entering, header, candidate.index);
		if (!canStart(ir, candidate, start)) continue;
		const { blocks, slow } = turnOf(ir, header, (ways ??= waysInto(ir)));
		if (slow === undefined && blocks.has(candidate.into) && !blocks.has(candidate.out))
			found.push({ ...candidate, entering, start });
	}
	return found;
}

function countTestAt(ir: FamilyIr, header: number): CountTest | undefined {
	const branch = ir.blockStart[header + 1]! - 1;
	const test = branch - 1;
	const op = ir.op[test];
	if (ir.op[branch] !== Op.Branch || ir.a[branch] !== test) return undefined;
	if (op !== Op.Lt && op !== Op.Ge && op !== Op.Gt && op !== Op.Le) return undefined;
	const isIndexFirst = op === Op.Lt || op === Op.Ge;
	const [index, read] = isIndexFirst
		? [ir.a[test]!, ir.b[test]!]
		: [ir.b[test]!, ir.a[test]!];
	let first = ir.blockStart[header]!;
	const isPhi = ir.op[index] === Op.Phi && index >= first;
	while (ir.op[first] === Op.Phi) first++;
	if (!isPhi || index >= first) return undefined;
	// A poll takes the values as they are before the first operation behind the phis.
	for (let at = first; at < test; at++)
		if (ir.op[at] !== Op.Number && ir.op[at] !== Op.LengthRead) return undefined;
	const limit = ir.op[read] === Op.LengthRead && read >= first ? ir.c[read]! : read;
	// What a turn changes is a phi, or comes after the header.
	const isFromBefore = limit < ir.blockStart[header]! || ir.op[limit] === Op.Number;
	if (!isFromBefore) return undefined;
	const swaps = op === Op.Ge || op === Op.Le;
	const [holds, fails] = [ir.b[branch]!, ir.c[branch]!];
	const [into, out] = swaps ? [fails, holds] : [holds, fails];
	return { test, index, limit, swaps, into, out };
}

/** What the jump that ends `from` passes to a phi of `header`. */
function passedTo(ir: FamilyIr, from: number, header: number, phi: number): number {
	const jump = ir.blockStart[from + 1]! - 1;
	return ir.operands[ir.b[jump]! + phi - ir.blockStart[header]!]!;
}

/** Whether a jump back to `header` passes a value that is one or more past `index`. */
function stepsUp(ir: FamilyIr, jump: number, header: number, index: number): boolean {
	const value = ir.operands[ir.b[jump]! + index - ir.blockStart[header]!]!;
	if (ir.op[value] !== Op.Add) return false;
	const [a, b] = [ir.a[value]!, ir.b[value]!];
	return (a === index || b === index) && numberAt(ir, a === index ? b : a) >= 1;
}

/**
 * Whether the test gives what `index < limit` does. Converting the operands in another order
 * shows only where the index can be an object. And a NaN is neither below a limit nor past
 * it, which no length of an Array is.
 */
function canStart(
	ir: FamilyIr,
	{ test, limit, swaps }: CountTest,
	start: number,
): boolean {
	if (ir.op[test] === Op.Lt) return true;
	if (Number.isNaN(numberAt(ir, start))) return false;
	return !swaps || (ir.op[limit] === Op.ViewLength && ir.b[limit] === ARRAY_VIEW);
}
