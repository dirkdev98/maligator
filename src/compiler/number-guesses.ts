import { TypedArrayKind } from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import { operationBytes } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { dominates } from "./dominators.ts";
import { MODULE_BODY } from "./graph.ts";
import {
	countOf,
	FamilyFlag,
	Forwarding,
	GuessedNumber,
	hasFamilyFlag,
	hasLoop,
	isBinary,
	isBitwise,
	isComparison,
	isConstant,
	keepsBigInt,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { kindsIn } from "./types.ts";
import { Type } from "./value-types.ts";
import { callsCharCodeAt, likelyView } from "./views.ts";

/**
 * Guesses which values are Numbers where a loop, or a function without one that does
 * little else, computes with them. A parameter, a property, an element or the result of a
 * call can be anything, so a sum of them can be a string as well: each step asks what its
 * operands are, and boxes what it makes. With one check per value that comes from elsewhere,
 * the steps are arithmetic on Numbers in registers.
 *
 * A wrong guess costs no more than the check: the code goes on without guesses from there
 * until the values are gone that the guess decided on, which the size of the loop or the
 * function bounds.
 */

/** The operations of loops, with those around them, that may be emitted again. */
const MAX_LOOP = 400;
/** Of a loop, for each of its steps that becomes arithmetic on Numbers. */
const MAX_PER_STEP = 36;
/**
 * The steps from which one loop of a function may be emitted again whatever the function has
 * left to grow, and the operations of that loop. Such a loop does most of the work of its
 * function, as that of a parser or an encoder does.
 */
const MANY_STEPS = 10;
const MAX_LOOP_OF_MANY = 1000;
/** The code of a function without a loop that is emitted again, for each of its steps. */
const MAX_BYTES_PER_STEP = 600;
/** How often the search for chains goes over the function before it gives up. */
const MAX_ROUNDS = 8;

/** Whether a function without a loop that has so many steps does little else, and may be emitted again. */
function fitsWhole(ir: FamilyIr, growth: Growth, steps: number): boolean {
	if (steps === 0) return false;
	const limit = Math.min(growth.bytes, MAX_BYTES_PER_STEP * steps);
	let bytes = 0;
	for (let index = 0; index < ir.length && bytes <= limit; index++)
		bytes += operationBytes(ir.op[index]!, true);
	return bytes <= limit;
}

/** Operators that give a Number when both operands are, and something else than a string if not. */
function isArithmetic(op: number): boolean {
	return op === Op.Sub || op === Op.Mul || op === Op.Div || op === Op.Mod;
}

/** Whether an operation gives a Number for Numbers, and never a string. */
function computes(ir: FamilyIr, index: number): boolean {
	return isArithmetic(ir.op[index]!) || keepsBigInt(ir, index);
}

/** The operands of a step that computes. */
function operandsOf(ir: FamilyIr, step: number): readonly [number, number] {
	const left = ir.a[step]!;
	return [left, ir.op[step] === Op.ToNumber ? left : ir.b[step]!];
}

/**
 * Per value: 1 when it is a Number as long as what comes from elsewhere is one. A `+` needs
 * a sign of that, since two unknown operands are as likely strings: an operand that is a
 * Number or the result of arithmetic, or a Number that its result is added to. Undefined
 * when that takes too long to find out.
 */
function numericChains(
	analysis: FamilyAnalysis,
	types: Uint8Array,
): Uint8Array | undefined {
	const { ir } = analysis;
	const { phiStart, phiValues } = analysis.phis;
	const chained = new Uint8Array(ir.length);
	const mayBeNumber = (value: number) => (types[value]! & Type.number) !== 0;
	const isStep = (index: number) =>
		ir.op[index] === Op.Phi || ir.op[index] === Op.Add || computes(ir, index);
	for (let index = 0; index < ir.length; index++)
		if (types[index] === Type.number || (mayBeNumber(index) && isStep(index)))
			chained[index] = 1;
	// A handler takes the exception before anything else runs, so the jumps to it can't ask
	// about what they pass, nor can the ones to a block that joins some of them first. Those
	// phis are values to guess about where they are used.
	const catches = new Uint8Array(ir.blocks);
	for (let found = true; found;) {
		found = false;
		for (let block = ir.blocks - 1; block >= 0; block--) {
			if (catches[block] === 1) continue;
			const start = ir.blockStart[block]!;
			let phis = start;
			while (ir.op[phis] === Op.Phi) phis++;
			let next = phis;
			while (isConstant(ir.op[next]!)) next++;
			const op = ir.op[next];
			if (op !== Op.Exception && !(op === Op.Jump && catches[ir.a[next]!] === 1))
				continue;
			catches[block] = 1;
			found = true;
			for (let phi = start; phi < phis; phi++)
				if (types[phi] !== Type.number) chained[phi] = 0;
		}
	}
	/** Whether a step can count on `value`: a link of a chain, or a value to guess about. */
	const fits = (value: number) =>
		chained[value] === 1 ||
		(mayBeNumber(value) && ir.op[value] !== Op.Add && !computes(ir, value));
	const grounded = new Uint8Array(ir.length);
	for (let round = 0; round < MAX_ROUNDS; round++) {
		let changed = false;
		// Which links follow from a Number, rather than from each other alone.
		grounded.fill(0);
		let grows = true;
		const ground = (value: number) => {
			if (chained[value] === 0 || grounded[value] === 1) return;
			grounded[value] = 1;
			grows = true;
		};
		for (let passes = 0; grows; passes++) {
			if (passes === MAX_ROUNDS) return undefined;
			grows = false;
			for (let index = 0; index < ir.length; index++) {
				if (chained[index] === 0) continue;
				const op = ir.op[index]!;
				if (types[index] === Type.number || computes(ir, index)) ground(index);
				else if (op === Op.Phi) {
					for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
						if (grounded[phiValues[entry]!] === 1) ground(index);
				} else if (grounded[ir.a[index]!] === 1 || grounded[ir.b[index]!] === 1)
					ground(index);
			}
			// What a Number is added to is meant as one.
			for (let index = ir.length - 1; index >= 0; index--)
				if (grounded[index] === 1 && ir.op[index] === Op.Add) {
					ground(ir.a[index]!);
					ground(ir.b[index]!);
				}
		}
		for (let index = 0; index < ir.length; index++) {
			if (chained[index] === 0 || types[index] === Type.number) continue;
			let holds = grounded[index] === 1;
			if (ir.op[index] === Op.Phi)
				for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
					holds &&= fits(phiValues[entry]!);
			else holds &&= operandsOf(ir, index).every(fits);
			if (holds) continue;
			chained[index] = 0;
			changed = true;
		}
		if (!changed) return chained;
	}
	return undefined;
}

/** The least steps with elements for which a function counts on what their places tell. */
const MIN_ELEMENT_STEPS = 8;
/** The code of such a function, for each of those steps. */
const MAX_BYTES_PER_ELEMENT_STEP = 2500;

/** Whether an element most likely comes from a typed array, as far as its place tells. */
function isLikelyNumber(ir: FamilyIr, value: number): boolean {
	return ir.op[value] === Op.GetElement && likelyView(ir, value) >= 0;
}

/**
 * The elements that a family computes with and that most likely come from a typed array. A
 * step on Numbers is so much shorter than one on anything that the versions for both are
 * hardly longer, in a function that takes enough of them. A `+` only counts when its other
 * operand is a Number as well, since the place can hold an Array of strings.
 */
function chooseElements(analysis: FamilyAnalysis): Array<Site> {
	const { ir, blockOf } = analysis;
	const types = analysis.speculativeTypes;
	const results = new Set<number>();
	const isNumeric = (value: number) =>
		types[value] === Type.number || results.has(value) || isLikelyNumber(ir, value);
	const sites: Array<Site> = [];
	let bytes = 0;
	let steps = 0;
	for (let at = 0; at < ir.length; at++) {
		const op = ir.op[at]!;
		bytes += operationBytes(op, true);
		if (!isBinary(op) || isComparison(op)) continue;
		const operands = [ir.a[at]!, ir.b[at]!];
		if (operands.every(isNumeric)) results.add(at);
		else if (op === Op.Add) continue;
		const elements = operands.filter((value) => isLikelyNumber(ir, value));
		if (elements.length > 0) steps++;
		for (const value of elements)
			sites.push({ value, at, entry: -1, block: blockOf[at]! });
	}
	if (steps < MIN_ELEMENT_STEPS || bytes > MAX_BYTES_PER_ELEMENT_STEP * steps) return [];
	// Both versions are there then, so what a word of unknown kind is mixed with asks for it too.
	for (let at = 0; at < ir.length; at++) {
		if (!isBitwise(ir.op[at]!)) continue;
		const operands = [ir.a[at]!, ir.b[at]!];
		for (const [value, other] of [operands, operands.toReversed()] as const)
			if (
				isNumeric(other!) &&
				!isConstant(ir.op[other!]!) &&
				!isNumeric(value!) &&
				(types[value!]! & Type.number) !== 0
			)
				sites.push({ value: value!, at, entry: -1, block: blockOf[at]! });
	}
	return sites;
}

/** The `GuessedNumber` that a guess about `value` is for. */
function guessedNumber(ir: FamilyIr, value: number): number {
	if (!isLikelyNumber(ir, value)) return GuessedNumber.int32;
	switch (likelyView(ir, value)) {
		case TypedArrayKind.uint32:
			return GuessedNumber.uint32;
		case TypedArrayKind.float32:
		case TypedArrayKind.float64:
			return GuessedNumber.double;
		default:
			return GuessedNumber.int32;
	}
}

/** Where a value is taken for a Number: an operand of an operation, or what a jump passes on. */
interface Site {
	readonly value: number;
	/** The operation that reads it. */
	readonly at: number;
	/** The entry in `operands` for a jump, or -1. */
	readonly entry: number;
	/** The block of the step that counts on it. */
	readonly block: number;
}

/** The header of the outermost loop around a block. */
function outermost(
	{ innermost, parent }: NonNullable<FamilyAnalysis["loops"]>,
	block: number,
): number {
	let header = innermost[block]! - 1;
	while (parent[header]! !== 0) header = parent[header]! - 1;
	return header;
}

/**
 * Takes values from elsewhere for Numbers where the loops of a family compute with them, or
 * all of one without loops, with an `Op.GuessNumber` for each. What gets one may be emitted
 * a second time, so it fits in `growth`.
 */
export function guessNumbers(ir: FamilyIr, growth: Growth): FamilyIr {
	const looping = hasLoop(ir);
	let steps = 0;
	if (countOf(ir, FamilyFlag.conversions) > 0 && (looping || ir.name !== MODULE_BODY))
		for (let index = 0; index < ir.length; index++) {
			if (ir.op[index] === Op.Add || computes(ir, index)) steps++;
			if (looping && steps > 0) break;
		}
	const hasElements =
		ir.views !== undefined && ir.op.some((_, index) => isLikelyNumber(ir, index));
	const hasSteps = looping ? steps > 0 : fitsWhole(ir, growth, steps);
	// Most functions end here, before anything is analyzed.
	if (!hasSteps && !hasElements) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const sites = hasElements ? chooseElements(analysis) : [];
	if (hasSteps || (!looping && sites.length > 0))
		sites.push(...chooseSites(analysis, growth, sites.length > 0));
	sites.sort((one, other) => one.at - other.at);
	if (sites.length === 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const { dominators } = analysis;
	/** The guesses about each value, by the block they are in. */
	const guesses = new Map<
		number,
		Array<{ readonly block: number; readonly guess: number }>
	>();
	for (const { value, at, entry } of sites) {
		const { block, before } = placeOf(analysis, value, at);
		const known = guesses.get(value) ?? [];
		guesses.set(value, known);
		let guess = known.find((earlier) =>
			dominates(dominators, earlier.block, block),
		)?.guess;
		if (guess === undefined) {
			graph.a.push(value);
			graph.b.push(guessedNumber(ir, value));
			graph.c.push(0);
			graph.position.push(ir.position[at]!);
			guess = graph.op.push(Op.GuessNumber) - 1;
			const body = graph.blocks[block]!;
			// Right after a read of an element, whose code can then give the Number itself.
			const read = ir.op[value] === Op.GetElement ? body.indexOf(value) + 1 : 0;
			body.splice(read > 0 ? read : body.indexOf(before), 0, guess);
			known.push({ block, guess });
		}
		if (entry >= 0) graph.operands[entry] = guess;
		else {
			if (graph.a[at] === value) graph.a[at] = guess;
			if (graph.b[at] === value && ir.op[at] !== Op.ToNumber) graph.b[at] = guess;
		}
	}
	const guessed = analysis.layOut(graph);
	return withoutKnown(guessed, analysis.replace(guessed));
}

/**
 * Leaves out the guesses about what a step makes of Numbers, now that its operands are taken
 * for them as well.
 */
function withoutKnown(ir: FamilyIr, analysis: FamilyAnalysis): FamilyIr {
	const known: Array<number> = [];
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.GuessNumber) continue;
		const op = ir.op[ir.a[index]!]!;
		if (
			(op === Op.Phi || isBinary(op)) &&
			analysis.speculativeTypes[ir.a[index]!] === Type.number
		)
			known.push(index);
	}
	if (known.length === 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const forward = new Forwarding();
	for (const guess of known) forward.set(guess, ir.a[guess]!);
	const removed = new Set(known);
	for (const [block, body] of graph.blocks.entries())
		graph.blocks[block] = body.filter((index) => !removed.has(index));
	const result = analysis.layOut(graph, forward.find);
	analysis.replace(result).handOver();
	return result;
}

/** The operation to ask in front of whether `value` is a Number, for its use at `at`. */
function placeOf(
	analysis: FamilyAnalysis,
	value: number,
	at: number,
): { readonly block: number; readonly before: number } {
	const { ir, blockOf, dominators, loops } = analysis;
	if (loops === undefined) return { block: blockOf[at]!, before: at };
	const { innermost, parent } = loops;
	const { predecessorStart, predecessors } = analysis.predecessors;
	let block = blockOf[at]!;
	let before = at;
	const contains = (header: number, inner: number) => {
		let loop = innermost[inner]!;
		while (loop !== 0 && loop !== header + 1) loop = parent[loop - 1]!;
		return loop !== 0;
	};
	// Once before each loop that would ask on every turn about a value from outside it.
	for (let loop = innermost[block]!; loop !== 0; loop = parent[loop - 1]!) {
		const header = loop - 1;
		if (contains(header, blockOf[value]!)) break;
		let entering = -1;
		let entries = 0;
		let always = true;
		for (
			let edge = predecessorStart[header]!;
			edge < predecessorStart[header + 1]!;
			edge++
		) {
			const from = predecessors[edge]!;
			if (contains(header, from)) always &&= dominates(dominators, block, from);
			else {
				entering = from;
				entries++;
			}
		}
		if (!always || entries !== 1) break;
		const last = ir.blockStart[entering + 1]! - 1;
		if (ir.op[last] !== Op.Jump) break;
		block = entering;
		before = last;
	}
	return { block, before };
}

/**
 * The values to guess about, by the operations that count on them. `isTwice` says that all of
 * a family without loops is emitted again in any case.
 */
function chooseSites(
	analysis: FamilyAnalysis,
	growth: Growth,
	isTwice: boolean,
): Array<Site> {
	const { ir, blockOf } = analysis;
	const loops = analysis.loops;
	/** Whether a value is made where steps get guesses. */
	const counts = (value: number) =>
		loops === undefined || loops.innermost[blockOf[value]!] !== 0;
	const types = analysis.speculativeTypes;
	const mayBeNumber = (value: number) => (types[value]! & Type.number) !== 0;
	/** Whether a step may need a guess about an operand. Few functions have one. */
	const needsGuess = (index: number) => {
		if ((ir.op[index] !== Op.Add && !computes(ir, index)) || !counts(index)) return false;
		const [left, right] = operandsOf(ir, index);
		return (
			mayBeNumber(left) &&
			mayBeNumber(right) &&
			(types[left] !== Type.number || types[right] !== Type.number)
		);
	};
	if (!ir.op.some((_, index) => needsGuess(index))) return [];
	const chained = numericChains(analysis, types);
	if (chained === undefined) return [];
	const { phiStart, phiValues, phiJumps } = analysis.phis;
	const { userStart, users } = analysis.uses;
	const { takerStart, takers } = analysis.takers;
	/** Whether another step goes on with a result, so that it needn't be boxed. */
	const isUsed = (value: number) => {
		for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++) {
			const user = users[entry]!;
			const op = ir.op[user]!;
			const writes = op === Op.SetElement || op === Op.SetElementSloppy;
			// A typed array takes a Number that isn't boxed as well, and any array does as a key.
			const takesNumber =
				isBinary(op) ||
				keepsBigInt(ir, user) ||
				(writes && ir.c[user] === value) ||
				((writes || op === Op.GetElement) && ir.b[user] === value);
			if (takesNumber && counts(user)) return true;
		}
		for (let entry = takerStart[value]!; entry < takerStart[value + 1]!; entry++)
			if (chained[takers[entry]!] === 1 && counts(takers[entry]!)) return true;
		return false;
	};
	const steps: Array<number> = [];
	const isStep = new Uint8Array(ir.length);
	const take = (value: number) => {
		if (isStep[value] === 1) return;
		isStep[value] = 1;
		steps.push(value);
	};
	for (let index = 0; index < ir.length; index++) {
		if (
			chained[index] === 1 &&
			(ir.op[index] === Op.Add || computes(ir, index)) &&
			counts(index) &&
			isUsed(index)
		)
			take(index);
	}
	const sites: Array<Site> = [];
	const count = (value: number, step: number, at: number, entry: number) => {
		const kinds = types[value]!;
		if (
			kinds === Type.number ||
			kindsIn(analysis, value, kinds, blockOf[at]!) === Type.number
		)
			return;
		const op = ir.op[value]!;
		if (
			chained[value] === 1 &&
			counts(value) &&
			(op === Op.Phi || op === Op.Add || computes(ir, value))
		)
			take(value);
		else sites.push({ value, at, entry, block: blockOf[step]! });
	};
	for (const step of steps) {
		if (ir.op[step] !== Op.Phi) {
			for (const operand of new Set(operandsOf(ir, step))) count(operand, step, step, -1);
			continue;
		}
		const place = step - ir.blockStart[blockOf[step]!]!;
		for (let entry = phiStart[step]!; entry < phiStart[step + 1]!; entry++) {
			const jump = phiJumps[entry]!;
			count(phiValues[entry]!, step, jump, ir.b[jump]! + place);
		}
	}
	if (loops === undefined) {
		const computed = steps.filter((step) => ir.op[step] !== Op.Phi).length;
		return isTwice || fitsWhole(ir, growth, computed) ? sites : [];
	}
	const { innermost, repeats } = loops;
	// What a wrong guess can have emitted again: the loops that the site is in.
	const sizes = new Map<number, number>();
	for (const { block } of sites) sizes.set(outermost(loops, block), 0);
	if (hasFamilyFlag(ir, FamilyFlag.suspend)) {
		// A loop that suspends is none of `loops`, yet what it holds is emitted again as well.
		for (const header of sizes.keys()) {
			let first = header;
			let end = header + 1;
			while (repeats[first - 1] === 1) first--;
			while (repeats[end] === 1) end++;
			sizes.set(header, ir.blockStart[end]! - ir.blockStart[first]!);
		}
	} else {
		for (let block = 0; block < ir.blocks; block++) {
			if (innermost[block] === 0) continue;
			const header = outermost(loops, block);
			const size = sizes.get(header);
			if (size !== undefined)
				sizes.set(header, size + ir.blockStart[block + 1]! - ir.blockStart[block]!);
		}
	}
	const gains = new Map<number, number>();
	const gain = (at: number) => {
		if (innermost[blockOf[at]!] === 0) return;
		const header = outermost(loops, blockOf[at]!);
		gains.set(header, (gains.get(header) ?? 0) + 1);
	};
	for (const step of steps) {
		if (ir.op[step] !== Op.Phi) gain(step);
		// A comparison and an access by an index ask the same of their operands as a step does.
		if (types[step] === Type.number) continue;
		for (let entry = userStart[step]!; entry < userStart[step + 1]!; entry++) {
			const user = users[entry]!;
			const op = ir.op[user]!;
			const takesIndex =
				(op === Op.GetElement || op === Op.SetElement || op === Op.SetElementSloppy) &&
				ir.b[user] === step;
			if (isComparison(op) || takesIndex || callsCharCodeAt(ir, user)) gain(user);
		}
	}
	let left = Math.min(growth.operations, MAX_LOOP);
	let most = MAX_LOOP_OF_MANY;
	for (const [header, size] of [...sizes].sort(([one], [other]) => one - other)) {
		const gained = gains.get(header)!;
		if (size > MAX_PER_STEP * gained) sizes.delete(header);
		else if (size <= left) left -= size;
		else if (gained >= MANY_STEPS && size <= most) most = 0;
		else sizes.delete(header);
	}
	return sites.filter(({ block }) => sizes.has(outermost(loops, block)));
}
