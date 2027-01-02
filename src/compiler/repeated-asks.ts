import { FamilyAnalysis } from "./analysis.ts";
import { FOLLOWS, STARTS_BLOCK } from "./cells.ts";
import { operationBytes } from "./code-size.ts";
import { dominates } from "./dominators.ts";
import {
	FamilyFlag,
	forEachValueOperand,
	GuessedNumber,
	hasFamilyFlag,
	isAddress,
	isBitwise,
	isConstant,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { STRING_METHODS } from "./likely-strings.ts";
import { forEachLiveIn, markedLiveIn } from "./liveness.ts";
import { kindsIn, speculatesResult } from "./types.ts";
import { Type } from "./value-types.ts";
import { unitPlace } from "./views.ts";

/**
 * Guesses what kind a value has that a function asks for again and again. The reader of a text
 * takes the unit at an index, compares that index with the length and adds one to it: every
 * step asks whether the text is a string and the index an int32, and has code for when it
 * isn't. With one guess in front, the steps have neither.
 *
 * A wrong guess costs the check and goes on in the version without guesses, for as long as
 * the value is asked about. That code is what the guesses have to pay for, with the code that
 * the steps no longer have.
 */

/** The asks from which one in front of them is worth its check. */
const MIN_ASKS = 3;
/** The code that one ask less is worth: what it takes, and a bit more since it runs faster. */
const ASK_BYTES = 128;

/** An operation that asks whether a value is of some kind. */
interface Ask {
	readonly at: number;
	/** How often it asks, with the call of a method that it reads. */
	readonly times: number;
	/** Whether a program hardly does this with a value of another kind. */
	readonly tells: boolean;
}

interface Guess {
	readonly value: number;
	readonly kind: typeof Type.string | typeof Type.number;
	readonly asks: ReadonlyArray<Ask>;
	/** The block of the first ask, and the others that lead from there to the last ones. */
	readonly blocks: ReadonlySet<number>;
	/** Those, and where a sum with the value lives on, which is as certain as the value. */
	readonly needs: ReadonlySet<number>;
}

const isWorth = (asks: ReadonlyArray<Ask>) =>
	timesOf(asks) >= MIN_ASKS && asks.some(({ tells }) => tells);
const timesOf = (asks: ReadonlyArray<Ask>) =>
	asks.reduce((sum, { times }) => sum + times, 0);

/** Asks once for the kind of a value where the function would ask several times. */
export function guessRepeatedAsks(ir: FamilyIr): FamilyIr {
	if (ir.kind === "module" || hasFamilyFlag(ir, FamilyFlag.suspend)) return ir;
	const asked = repeatedAsks(ir);
	// Most functions end here, before anything is analyzed.
	if (asked.length === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const found = new Map<number, Guess>();
	for (const { value, kind, asks } of asked) {
		const guess = found.has(value) ? undefined : guessFor(analysis, value, kind, asks);
		if (guess !== undefined) found.set(value, guess);
	}
	const guesses = affordable(analysis, [...found.values()]);
	if (guesses.length === 0) {
		analysis.handOver();
		return ir;
	}
	const { blockOf } = analysis;
	const { userStart, users } = analysis.uses;
	const graph = toGraph(ir);
	for (const { value, kind, asks, blocks } of guesses) {
		const first = asks[0]!.at;
		const home = blockOf[first]!;
		const before = placeIn(ir, home, blockOf[value] === home ? value : -1);
		graph.a.push(value);
		graph.b.push(kind === Type.number ? GuessedNumber.index : 0);
		graph.c.push(0);
		graph.position.push(ir.position[first]!);
		const guess =
			graph.op.push(kind === Type.number ? Op.GuessNumber : Op.GuessString) - 1;
		const body = graph.blocks[home]!;
		body.splice(body.indexOf(before), 0, guess);
		for (const user of users.subarray(userStart[value], userStart[value + 1])) {
			const block = blockOf[user]!;
			if (!blocks.has(block) || (block === home && user < before)) continue;
			if (comparesUnit(ir, user)) continue;
			forEachValueOperand(ir, user, (operand, slot) => {
				if (operand !== value) return;
				if (typeof slot === "string") graph[slot][user] = guess;
				else graph.operands[slot.list] = guess;
			});
		}
	}
	const guessed = analysis.layOut(graph);
	analysis.replace(guessed).handOver();
	return guessed;
}

/** Whether an operation takes the unit that an element was read with, and so that read itself. */
function comparesUnit(ir: FamilyIr, user: number): boolean {
	const op = ir.op[user];
	return (
		op === Op.UnitEq ||
		op === Op.UnitNe ||
		(op === Op.OnlyUnit && ir.a[user] !== ir.b[user])
	);
}

/**
 * The operation of a block that a guess comes before: as early as it can, so that a store of the
 * value knows its kind as well. `value` is in the block, or -1.
 */
function placeIn(ir: FamilyIr, block: number, value: number): number {
	const start = ir.blockStart[block]!;
	const end = ir.blockStart[block + 1]!;
	// A handler takes its exception before anything else runs.
	const taken = ir.op.subarray(start, end).indexOf(Op.Exception);
	let before = Math.max(start, value + 1, start + taken + 1);
	while (STARTS_BLOCK.has(ir.op[before]!) || FOLLOWS.has(ir.op[before]!)) before++;
	return before;
}

/** The values that a function asks often enough about to be of a kind, with all that do, in order. */
function repeatedAsks(
	ir: FamilyIr,
): ReadonlyArray<Pick<Guess, "value" | "kind" | "asks">> {
	const strings = new Map<number, Array<Ask>>();
	const numbers = new Map<number, Array<Ask>>();
	const add = (found: typeof strings, value: number, ask: Ask) => {
		const op = ir.op[value]!;
		// A class can have methods by the names that strings have, and an address is an object's.
		if (isConstant(op) || op === Op.This || isAddress(op)) return;
		const asks = found.get(value);
		if (asks === undefined) found.set(value, [ask]);
		else asks.push(ask);
	};
	const isLength = (value: number) =>
		ir.op[value] === Op.GetNamed && ir.names[ir.b[value]!] === "length";
	const isWhole = (value: number) =>
		ir.op[value] === Op.Number && Number.isInteger(ir.constants[ir.a[value]!]);
	for (let at = 0; at < ir.length; at++) {
		const op = ir.op[at]!;
		const a = ir.a[at]!;
		const b = ir.b[at]!;
		switch (op) {
			case Op.GetNamed:
				if (isLength(at)) add(strings, a, { at, times: 1, tells: false });
				else if (STRING_METHODS.has(ir.names[b]!))
					add(strings, a, { at, times: 2, tells: true });
				break;
			case Op.Add:
			case Op.Sub:
				if (isWhole(b)) add(numbers, a, { at, times: 1, tells: true });
				else if (isWhole(a)) add(numbers, b, { at, times: 1, tells: true });
				break;
			case Op.Lt:
			case Op.Le:
			case Op.Gt:
			case Op.Ge:
				add(numbers, a, { at, times: 1, tells: isLength(b) });
				add(numbers, b, { at, times: 1, tells: isLength(a) });
				break;
			case Op.ToNumber:
				add(numbers, a, { at, times: 1, tells: false });
				break;
			case Op.GetElement:
			case Op.SetElement:
			case Op.SetElementSloppy:
				add(numbers, b, { at, times: 1, tells: false });
				break;
			default: {
				const place = unitPlace(ir, at);
				if (place >= 0) add(numbers, place, { at, times: 1, tells: true });
				else if (isBitwise(op)) {
					add(numbers, a, { at, times: 1, tells: false });
					add(numbers, b, { at, times: 1, tells: false });
				}
			}
		}
	}
	const repeated = (found: typeof strings, kind: Guess["kind"]) =>
		[...found].flatMap(([value, asks]) => (isWorth(asks) ? { value, kind, asks } : []));
	return [...repeated(strings, Type.string), ...repeated(numbers, Type.number)];
}

/** The guess in front of the asks that one of them leads to, if those are worth it. */
function guessFor(
	analysis: FamilyAnalysis,
	value: number,
	kind: Guess["kind"],
	asks: ReadonlyArray<Ask>,
): Guess | undefined {
	const { ir, blockOf, dominators } = analysis;
	const { userStart, users } = analysis.uses;
	// What the guard of a loop found is of the value itself.
	for (let use = userStart[value]!; use < userStart[value + 1]!; use++)
		if (ir.op[users[use]!] === Op.IsView) return undefined;
	const kinds = analysis.speculativeTypes[value]!;
	const unsettled = asks.filter(({ at }) => {
		const known = kindsIn(analysis, value, kinds, blockOf[at]!);
		return known !== kind && (known & kind) !== 0;
	});
	for (const { at } of unsettled) {
		const home = blockOf[at]!;
		const behind = unsettled.filter((ask) =>
			dominates(dominators, home, blockOf[ask.at]!),
		);
		if (!isWorth(behind)) continue;
		const blocks = new Set([home]);
		const { predecessorStart, predecessors } = analysis.predecessors;
		const ways = behind.map((ask) => blockOf[ask.at]!);
		while (ways.length > 0) {
			const block = ways.pop()!;
			if (blocks.has(block)) continue;
			blocks.add(block);
			ways.push(
				...predecessors.subarray(predecessorStart[block], predecessorStart[block + 1]),
			);
		}
		return {
			value,
			kind,
			asks: behind,
			blocks,
			needs: withSums(analysis, behind, blocks),
		};
	}
	return undefined;
}

/** `blocks` with those that a sum of `asks` is live into, also as what a variable holds. */
function withSums(
	{ ir, blockOf, liveness, takers: { takerStart, takers } }: FamilyAnalysis,
	asks: ReadonlyArray<Ask>,
	blocks: ReadonlySet<number>,
): ReadonlySet<number> {
	const needs = new Set(blocks);
	const sums = new Set(
		asks.map(({ at }) => at).filter((at) => ir.op[at] === Op.Add || ir.op[at] === Op.Sub),
	);
	for (const sum of sums) {
		const home = blockOf[sum]!;
		needs.add(home);
		forEachLiveIn(ir, liveness, sum, home, (block) => needs.add(block));
		for (let taker = takerStart[sum]!; taker < takerStart[sum + 1]!; taker++)
			sums.add(takers[taker]!);
	}
	return needs;
}

/** The guesses that save as much code as the version without them takes for their blocks. */
function affordable(
	analysis: FamilyAnalysis,
	guesses: ReadonlyArray<Guess>,
): ReadonlyArray<Guess> {
	if (guesses.length === 0) return guesses;
	const { ir, blockOf, types, speculativeTypes } = analysis;
	const marked = new Uint8Array(ir.length);
	for (let value = 0; value < ir.length; value++)
		if (types[value] !== speculativeTypes[value] || speculatesResult(ir, value))
			marked[value] = 1;
	// What the version without guesses has code for already, because of another guess.
	const apart = markedLiveIn(ir, analysis.liveness, blockOf, marked);
	for (let value = 0; value < ir.length; value++)
		if (marked[value] === 1) apart[blockOf[value]!] = 1;
	const bytes = Int32Array.from({ length: ir.blocks }, (_, block) => {
		let sum = 0;
		if (apart[block] === 0)
			for (let at = ir.blockStart[block]!; at < ir.blockStart[block + 1]!; at++)
				sum += operationBytes(ir.op[at]!, false);
		return sum;
	});
	// They share their blocks, so what one costs is only what no other needs.
	const takers = new Int32Array(ir.blocks);
	// All that need a block, combined with xor: which one it is once there is one left.
	const taker = new Int32Array(ir.blocks);
	const own = guesses.map(({ asks }) => -timesOf(asks) * ASK_BYTES);
	let cost = own.reduce((sum, one) => sum + one, 0);
	for (const [index, { needs }] of guesses.entries())
		for (const block of needs) {
			if (takers[block]!++ === 0) cost += bytes[block]!;
			taker[block]! ^= index;
		}
	for (let block = 0; block < ir.blocks; block++)
		if (takers[block] === 1) own[taker[block]!]! += bytes[block]!;

	// A long function has thousands of guesses, so the dearest comes from a tree that has the
	// dearer of every two.
	const count = guesses.length;
	const dearest = new Int32Array(count * 2);
	const settle = (node: number) => {
		const [one, other] = [dearest[node * 2]!, dearest[node * 2 + 1]!];
		dearest[node] = own[other]! > own[one]! ? other : one;
	};
	for (let index = 0; index < count; index++) dearest[count + index] = index;
	for (let node = count - 1; node > 0; node--) settle(node);
	const priced = (index: number, price: number) => {
		own[index] = price;
		for (let node = (count + index) >> 1; node > 0; node >>= 1) settle(node);
	};
	while (cost > 0) {
		const index = dearest[1]!;
		cost -= own[index]!;
		priced(index, -Infinity);
		for (const block of guesses[index]!.needs) {
			taker[block]! ^= index;
			if (--takers[block]! === 1)
				priced(taker[block]!, own[taker[block]!]! + bytes[block]!);
		}
	}
	return guesses.filter((_, index) => own[index] !== -Infinity);
}
