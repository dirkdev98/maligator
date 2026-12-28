import { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { countOf, FamilyFlag, isBitwise, Op, toGraph } from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { NO_INT32 } from "./value-types.ts";

/** From how many integers on a value is worth making an int32 of. */
const NARROWED = 3;
/** From how many integers on a search takes fewer comparisons than asking for each. */
const SEARCHED = 8;
/** How many integers a search leaves to ask for one by one. */
const LEAF = 3;

/** A test for strict equality of a value and an integer. */
interface Case {
	readonly test: number;
	readonly literal: number;
	readonly integer: number;
}

/**
 * Compares a value of unknown kind with several integers as an int32, as a `switch` or a
 * chain of `===` does. Telling what kind of value it is takes most of such a comparison, so
 * that happens once, with `Int32Of`. A long chain then becomes a binary search, which no
 * program can tell from asking in order, since a comparison runs no code.
 */
export function narrowSwitches(ir: FamilyIr): FamilyIr {
	if (countOf(ir, FamilyFlag.strictEquality) < NARROWED) return ir;
	const cases = new Map<number, Array<Case>>();
	let isWorthwhile = false;
	for (let test = 0; test < ir.length; test++) {
		if (ir.op[test] !== Op.StrictEq && ir.op[test] !== Op.StrictNe) continue;
		const literal = ir.op[ir.a[test]!] === Op.Number ? ir.a[test]! : ir.b[test]!;
		const integer = integerOf(ir, literal);
		if (integer === undefined) continue;
		const value = literal === ir.a[test] ? ir.b[test]! : ir.a[test]!;
		const known = cases.get(value);
		if (known === undefined) cases.set(value, [{ test, literal, integer }]);
		else {
			known.push({ test, literal, integer });
			isWorthwhile ||= known.length >= NARROWED;
		}
	}
	if (!isWorthwhile) return ir;
	const several = [...cases].filter(
		([value, { length }]) =>
			// An int32 is one already, but a search needs it to be nothing else.
			length >= (isInt32(ir.op[value]!) ? SEARCHED : NARROWED),
	);
	if (several.length === 0) return ir;

	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { blockOf, dominators } = analysis;
	const graph = toGraph(ir);
	let changed = false;
	for (const [value, all] of several) {
		let left = all;
		while (left.length >= NARROWED) {
			const { test } = left[0]!;
			const first = blockOf[test]!;
			const reached = left.filter((one) =>
				dominates(dominators, first, blockOf[one.test]!),
			);
			left = left.filter((one) => !reached.includes(one));
			if (reached.length < NARROWED) continue;
			const int32 = append(graph, Op.Int32Of, value, 0, 0, ir.position[test]!);
			const body = graph.blocks[first]!;
			body.splice(body.indexOf(test), 0, int32);
			for (const one of reached) {
				graph.a[one.test] = int32;
				graph.b[one.test] = one.literal;
			}
			search(graph, analysis, int32, reached);
			changed = true;
		}
	}
	if (!changed) {
		analysis.handOver();
		return ir;
	}
	const tests = several.flatMap(([, all]) => all.map(({ test }) => test));
	const narrowed = analysis.layOut(graph, undefined, tests);
	analysis.replace(narrowed).handOver();
	return narrowed;
}

/** Whether the only Number an operation gives is an int32. */
function isInt32(op: number): boolean {
	return op === Op.BitNot || (isBitwise(op) && op !== Op.ShiftRightUnsigned);
}

/** The integer of a literal, unless `Int32Of` gives it for other values as well. */
function integerOf(ir: FamilyIr, literal: number): number | undefined {
	if (ir.op[literal] !== Op.Number) return undefined;
	const value = ir.constants[ir.a[literal]!]!;
	return (value | 0) === value && value !== NO_INT32 ? value : undefined;
}

function append(
	graph: Graph,
	op: number,
	a: number,
	b: number,
	c: number,
	position: number,
): number {
	graph.a.push(a);
	graph.b.push(b);
	graph.c.push(c);
	graph.position.push(position);
	return graph.op.push(op) - 1;
}

/** Turns the chains that ask for enough integers in a row into searches. */
function search(
	graph: Graph,
	analysis: FamilyAnalysis,
	int32: number,
	cases: ReadonlyArray<Case>,
): void {
	if (cases.length < SEARCHED) return;
	const { ir, blockOf } = analysis;
	const { userStart } = analysis.uses;
	const { predecessorStart } = analysis.predecessors;
	const byBlock = new Map<number, Case>();
	for (const one of cases) {
		const { test } = one;
		const branch = test + 1;
		if (
			ir.op[test] === Op.StrictEq &&
			ir.op[branch] === Op.Branch &&
			ir.a[branch] === test &&
			userStart[test + 1]! - userStart[test]! === 1
		)
			byBlock.set(blockOf[test]!, one);
	}
	/** Whether a block does nothing but ask, and only when the one before it got no. */
	const onlyAsks = (block: number) => {
		if (predecessorStart[block + 1]! - predecessorStart[block]! !== 1) return false;
		for (let index = ir.blockStart[block]!; index < byBlock.get(block)!.test; index++)
			if (ir.op[index] !== Op.Number) return false;
		return true;
	};
	const taken = new Set<number>();
	for (const [head] of byBlock) {
		if (taken.has(head)) continue;
		const chain: Array<Case> = [];
		const integers = new Set<number>();
		let block = head;
		for (;;) {
			const next = byBlock.get(block);
			if (next === undefined || integers.has(next.integer)) break;
			if (block !== head && !onlyAsks(block)) break;
			taken.add(block);
			integers.add(next.integer);
			chain.push(next);
			block = ir.c[next.test + 1]!;
		}
		if (chain.length < SEARCHED) continue;
		const body = graph.blocks[head]!;
		body.length -= 2;
		// What is left of the other blocks are Numbers, which any later block can use.
		for (const { test } of chain.slice(1))
			for (let index = ir.blockStart[blockOf[test]!]!; index < test; index++)
				body.push(index);
		divide(
			graph,
			analysis,
			int32,
			chain.toSorted((a, b) => a.integer - b.integer),
			{
				block: head,
				otherwise: block,
			},
		);
	}
}

/** Fills the end of `block` with a search among `cases`, which goes to `otherwise` for others. */
function divide(
	graph: Graph,
	analysis: FamilyAnalysis,
	int32: number,
	cases: ReadonlyArray<Case>,
	{ block, otherwise }: { readonly block: number; readonly otherwise: number },
): void {
	const { ir } = analysis;
	const position = ir.position[cases[0]!.test]!;
	const newBlock = () => graph.blocks.push([]) - 1;
	const body = graph.blocks[block]!;
	if (cases.length > LEAF) {
		const middle = cases.length >> 1;
		const below = append(graph, Op.Lt, int32, cases[middle]!.literal, 0, position);
		const [left, right] = [newBlock(), newBlock()];
		body.push(below, append(graph, Op.Branch, below, left, right, position));
		divide(graph, analysis, int32, cases.slice(0, middle), { block: left, otherwise });
		divide(graph, analysis, int32, cases.slice(middle), { block: right, otherwise });
		return;
	}
	const [{ test }, ...others] = cases as [Case, ...Array<Case>];
	const next = others.length > 0 ? newBlock() : otherwise;
	const branch = test + 1;
	graph.c[branch] = next;
	body.push(test, branch);
	if (others.length > 0)
		divide(graph, analysis, int32, others, { block: next, otherwise });
}
