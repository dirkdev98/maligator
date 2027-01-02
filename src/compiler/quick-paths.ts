import { converts } from "./code-size.ts";
import { effectsOf } from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import { GraphWriter } from "./graph-writer.ts";
import { compact, forEachValueOperand, isComparison, Op, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { optimize } from "./optimize.ts";
import { Effect } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { ANY, PRIMITIVE, Type, TYPEOF_ANSWERS } from "./value-types.ts";

/**
 * The paths of a function that a copy of it can take. Most functions that are too long to copy,
 * or that call others, do so on some of their paths only: an assertion makes its message when
 * it fails, and a cache computes what it lacks. A copy has the other paths, and makes the call
 * that it replaces after all when the function would go on with one that it doesn't have.
 *
 * The function then starts again, so whatever a copy runs before that has to be repeatable:
 * nothing it does can be observed, nor change what the function does next. Arithmetic is when
 * its operands are Numbers, which a test in front of it makes sure of.
 */

/** The symbol of the call that a copy of a body replaces, for the body to make after all. */
export const REPLACED_CALL = "";

export const TYPEOF_NUMBER = TYPEOF_ANSWERS.findIndex(
	({ answer }) => answer === "number",
);
const RARE = new Set(
	["symbol", "bigint"].map((type) =>
		TYPEOF_ANSWERS.findIndex(({ answer }) => answer === type),
	),
);

/** Whether an operation of a body makes the call that its copy replaces. */
export function isReplacedCall(
	{ op, a, callees }: Pick<FamilyIr, "op" | "a" | "callees">,
	index: number,
): boolean {
	if (op[index] !== Op.Call) return false;
	const callee = callees[a[index]!]!;
	return callee.kind === "symbol" && callee.symbol === REPLACED_CALL;
}

/**
 * A function without the paths that hold an operation which `isRefused` says no copy can have,
 * and without those that end in a throw. Undefined when that leaves nothing to copy.
 */
export function quickPaths(
	ir: FamilyIr,
	isRefused: (index: number) => boolean,
): FamilyIr | undefined {
	const isMissing = (block: number) => {
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++)
			if (isRefused(index)) return true;
		return false;
	};
	// Most functions call another one, or do what counts, before their first branch.
	if (ir.blocks < 2 || isMissing(0)) return undefined;
	const missing = blocksThatThrow(ir);
	for (let block = 0; block < ir.blocks; block++)
		if (missing[block] === 0 && isMissing(block)) missing[block] = 1;
	const leads = leadsToMissing(ir, missing);
	if (leads[0] === 0 || !returnsWithout(ir, missing)) return undefined;

	const graph = toGraph(ir);
	const writer = new GraphWriter(graph);
	const callee = graph.callees.push({ kind: "symbol", symbol: REPLACED_CALL }) - 1;
	const replaced = writer.newBlock();
	const call = writer.operation(Op.Call, 0, callee, graph.operands.length, 0);
	graph.blocks[replaced] = [call, writer.operation(Op.Return, 0, call)];
	forEachBlock(ir, (block, numbers) => {
		if (missing[block] === 1) return;
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Jump) {
			if (missing[ir.a[last]!] === 1) {
				graph.a[last] = replaced;
				graph.c[last] = 0;
			}
		} else if (ir.op[last] === Op.Branch) {
			if (missing[ir.b[last]!] === 1) graph.b[last] = replaced;
			if (missing[ir.c[last]!] === 1) graph.c[last] = replaced;
		}
		if (leads[block] === 0) return;
		let body: Array<number> = [];
		const operations = graph.blocks[block]!;
		graph.blocks[block] = body;
		for (const index of operations) {
			if (converts(ir.op[index]!)) {
				forEachValueOperand(ir, index, (value) => {
					if (numbers.has(value) || isNumber(ir, value)) return;
					numbers.add(value);
					const position = ir.position[index]!;
					const next = writer.newBlock();
					const test = writer.operation(Op.TypeofIs, position, value, TYPEOF_NUMBER);
					body.push(test, writer.operation(Op.Branch, position, test, next, replaced));
					body = graph.blocks[next]!;
				});
				if (!isComparison(ir.op[index]!)) numbers.add(index);
			}
			body.push(index);
		}
	});
	return optimize(compact(graph));
}

/**
 * Whether a function can return on a path without the blocks that are missing. One that only
 * a symbol or a bigint takes doesn't count: hardly any call passes one, so all others would
 * make the test twice.
 */
function returnsWithout(ir: FamilyIr, missing: Uint8Array): boolean {
	const { op, a, b, c, blockStart } = ir;
	const passed = missing.slice();
	const pending = [0];
	for (const block of pending) {
		if (passed[block] === 1) continue;
		passed[block] = 1;
		const last = blockStart[block + 1]! - 1;
		if (op[last] === Op.Return) return true;
		if (op[last] === Op.Jump) pending.push(a[last]!);
		else if (op[last] === Op.Branch) {
			const test = a[last]!;
			const isRare = op[test] === Op.TypeofIs && RARE.has(b[test]!);
			if (!isRare || c[test] !== 0) pending.push(b[last]!);
			if (!isRare || c[test] === 0) pending.push(c[last]!);
		}
	}
	return false;
}

/**
 * Marks the blocks from which a copy may get to one that is missing. One of them with an
 * operation that isn't repeatable is missing itself.
 */
function leadsToMissing(ir: FamilyIr, missing: Uint8Array): Uint8Array {
	const leads = new Uint8Array(ir.blocks);
	const { op, a, b, c, blockStart } = ir;
	const reaches = (block: number) => missing[block]! | leads[block]!;
	for (let changed = true; changed;) {
		changed = false;
		for (let block = ir.blocks - 1; block >= 0; block--) {
			if (reaches(block) === 1) continue;
			const last = blockStart[block + 1]! - 1;
			if (op[last] === Op.Jump ? reaches(a[last]!) === 0 : op[last] !== Op.Branch)
				continue;
			if (op[last] === Op.Branch && (reaches(b[last]!) | reaches(c[last]!)) === 0)
				continue;
			changed = true;
			leads[block] = 1;
			for (let index = blockStart[block]!; index < last; index++)
				if (!isRepeatable(ir, index)) missing[block] = 1;
		}
	}
	return leads;
}

/** Whether nothing can tell that an operation ran, once what it converts are Numbers. */
function isRepeatable(ir: FamilyIr, index: number): boolean {
	const kindsOf = (value: number) => kindsByOperation(ir, value) ?? ANY;
	if (converts(ir.op[index]!)) {
		let numbers = true;
		forEachValueOperand(ir, index, (value) => {
			numbers &&= (kindsOf(value) & Type.number) !== 0;
		});
		return numbers;
	}
	const facts: EffectFacts = {
		isPrimitive: (value) => (kindsOf(value) & ~PRIMITIVE) === 0,
		mayBeString: (value) => (kindsOf(value) & Type.string) !== 0,
	};
	return (effectsOf(ir, index, facts) & (Effect.writes | Effect.reenters)) === 0;
}

function isNumber(ir: FamilyIr, value: number): boolean {
	return kindsByOperation(ir, value) === Type.number;
}

/**
 * Visits the blocks of a function in order, each with the values that a test on every way
 * there found to be Numbers. The visitor adds those that hold where the block ends.
 */
function forEachBlock(
	ir: FamilyIr,
	visit: (block: number, numbers: Set<number>) => void,
): void {
	const { op, a, b, c, blockStart } = ir;
	const entering = new Map<number, Set<number>>();
	// A loop starts with what holds before it, which every way back to its start passed.
	const pass = (from: number, to: number, numbers: Set<number>) => {
		if (to <= from) return;
		const known = entering.get(to);
		if (known === undefined) entering.set(to, numbers);
		else for (const value of known) if (!numbers.has(value)) known.delete(value);
	};
	for (let block = 0; block < ir.blocks; block++) {
		const numbers = entering.get(block) ?? new Set();
		visit(block, numbers);
		const last = blockStart[block + 1]! - 1;
		if (op[last] === Op.Jump) pass(block, a[last]!, new Set(numbers));
		else if (op[last] === Op.Branch) {
			const tested = testedNumber(ir, a[last]!);
			for (const [target, answer] of [
				[b[last]!, true],
				[c[last]!, false],
			] as const)
				pass(
					block,
					target,
					new Set(tested?.answer === answer ? [...numbers, tested.value] : numbers),
				);
		}
	}
}

/** Per block of a function that tests for a Number: what it found to be one on every way there. */
export function testedNumbers(
	ir: FamilyIr,
): ReadonlyArray<ReadonlySet<number>> | undefined {
	if (!ir.op.includes(Op.TypeofIs)) return undefined;
	const tested: Array<ReadonlySet<number>> = [];
	forEachBlock(ir, (block, numbers) => (tested[block] = numbers));
	return tested;
}

/** The value that an operation tests for a Number, and what it answers for one. */
export function testedNumber(
	{ op, a, b, c }: Record<"op" | "a" | "b" | "c", ArrayLike<number>>,
	index: number,
): { readonly value: number; readonly answer: boolean } | undefined {
	return op[index] === Op.TypeofIs && b[index] === TYPEOF_NUMBER
		? { value: a[index]!, answer: c[index] === 0 }
		: undefined;
}

/** Per block: 1 when it can only end in a throw that no handler of the family takes. */
export function blocksThatThrow({
	op,
	a,
	b,
	c,
	blocks,
	blockStart,
}: FamilyIr): Uint8Array {
	const throwing = new Uint8Array(blocks);
	for (let block = blocks - 1; block >= 0; block--) {
		const last = blockStart[block + 1]! - 1;
		switch (op[last]) {
			case Op.Throw:
				throwing[block] = 1;
				break;
			case Op.Jump:
				throwing[block] = throwing[a[last]!]!;
				break;
			case Op.Branch:
			case Op.Check:
				throwing[block] = throwing[b[last]!]! & throwing[c[last]!]!;
		}
	}
	return throwing;
}
