import type { FamilyAnalysis } from "./analysis.ts";
import { FamilyFlag, hasFamilyFlag, isComparison, isConstant, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { outermost } from "./loops.ts";
import { landingBlocks } from "./protected-regions.ts";
import { isInt32Operator, kindsIn } from "./types.ts";
import { Type } from "./value-types.ts";
import { unitPlace } from "./views.ts";

/** Where a value is taken for a Number: an operand of an operation, or what a jump passes on. */
export interface Site {
	readonly value: number;
	/** The operation that reads it. */
	readonly at: number;
	/** The entry in `operands` for a jump, or -1. */
	readonly entry: number;
	/** The block of the step that counts on it. */
	readonly block: number;
}

/** What of a family may be emitted again for the sake of its counters. */
interface CounterLimits {
	/** The operations of all such loops. */
	readonly operations: number;
	/** Those of one loop besides, when it has at least `gaining` that an integer makes shorter. */
	readonly largest: number;
	readonly gaining: number;
}

/** The operations of a loop that may be emitted again for each that an integer makes shorter. */
const MAX_PER_USE = 36;
/** How many values lead to one counter before the search gives up. */
const MAX_LINKS = 32;

/**
 * The Numbers that the counters of loops start from or move on by, where nothing tells that
 * they are integers: what a field or a function gave is a Number once something asked, but one
 * with a fraction as far as that tells. Every access by such a counter asks for the integer
 * in it. A guess about the few values that it comes from asks once.
 *
 * A counter is what a loop takes for the place of an element or of a unit of a string. Anything
 * else may well have a fraction. What isn't known to be a Number at all gets no guess: few
 * loops would gain by it, and every one of them would be emitted again. A `length` is the
 * exception, which the loops that count down to the start begin with.
 */
export function chooseCounters(
	analysis: FamilyAnalysis,
	{ operations, largest, gaining }: CounterLimits,
): Array<Site> {
	const { ir, blockOf, loops } = analysis;
	if (loops === undefined || hasFamilyFlag(ir, FamilyFlag.suspend)) return [];
	const { innermost } = loops;
	const counters = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		if (innermost[blockOf[index]!] === 0) continue;
		const place = placeIn(ir, index);
		if (place >= 0 && !isConstant(ir.op[place]!)) counters.add(place);
	}
	if (counters.size === 0) return [];
	const found = new Map<number, { readonly sites: Array<Site>; gains: number }>();
	const seen = new Set<number>();
	const lands = landingBlocks(ir);
	for (const counter of counters) {
		if (seen.has(counter)) continue;
		// One made from where an earlier loop stopped is no variable of the loop that uses it.
		const header = outermost(loops, blockOf[counter]!);
		if (header < 0) continue;
		const sites = sourcesOf(analysis, lands, counter, seen);
		if (sites === undefined || sites.length === 0) continue;
		const known = found.get(header);
		if (known === undefined) found.set(header, { sites, gains: 0 });
		else known.sites.push(...sites);
	}
	if (found.size === 0) return [];
	const sizes = new Map<number, number>();
	for (let block = 0; block < ir.blocks; block++) {
		if (innermost[block] === 0) continue;
		const header = outermost(loops, block);
		const loop = found.get(header);
		if (loop === undefined) continue;
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		sizes.set(header, (sizes.get(header) ?? 0) + end - start);
		for (let index = start; index < end; index++)
			if (seen.has(index) || isComparison(ir.op[index]!) || placeIn(ir, index) >= 0)
				loop.gains++;
	}
	let left = operations;
	let most = largest;
	const sites: Array<Site> = [];
	for (const [header, loop] of found) {
		const size = sizes.get(header)!;
		if (size > MAX_PER_USE * loop.gains) continue;
		if (size <= left) left -= size;
		else if (loop.gains >= gaining && size <= most) most = 0;
		else continue;
		sites.push(...loop.sites);
	}
	return sites;
}

/** The place of the element or of the unit of a string that an operation is about, or -1. */
function placeIn(ir: FamilyIr, index: number): number {
	switch (ir.op[index]) {
		case Op.GetElement:
		case Op.SetElement:
		case Op.SetElementSloppy:
			return ir.b[index]!;
		case Op.Runtime:
		case Op.BuiltinCall:
			return unitPlace(ir, index);
		default:
			return -1;
	}
}

/**
 * The Numbers that decide whether a value is an integer, or undefined where it likely isn't,
 * where it isn't the variable of a loop or where a handler gets one of them, since nothing can
 * be asked in front of the jumps to the blocks in `lands`. `seen` gets the values in between.
 */
function sourcesOf(
	analysis: FamilyAnalysis,
	lands: Uint8Array,
	counter: number,
	seen: Set<number>,
): Array<Site> | undefined {
	const { ir, blockOf, loops } = analysis;
	const types = analysis.speculativeTypes;
	const { phiStart, phiValues, phiJumps } = analysis.phis;
	const sites: Array<Site> = [];
	const links = new Set<number>();
	const waiting = [counter];
	let isVariable = false;
	const read = (value: number, at: number, entry: number): boolean => {
		const op = ir.op[value]!;
		switch (op) {
			case Op.Phi:
			case Op.Add:
			case Op.Sub:
			case Op.Mul:
				if (types[value] !== Type.number) return true;
				if (!links.has(value)) waiting.push(value);
				return true;
			case Op.Number: {
				const constant = ir.constants[ir.a[value]!]!;
				return Number.isInteger(constant) && !Object.is(constant, -0);
			}
			case Op.Div:
			case Op.Mod:
				return false;
			case Op.GuessNumber:
			case Op.NextPoll:
			case Op.ViewLength:
				return true;
		}
		if (isInt32Operator(op) || unitPlace(ir, value) >= 0) return true;
		const kinds = kindsIn(analysis, value, types[value]!, blockOf[at]!);
		const isLength = op === Op.GetNamed && ir.names[ir.b[value]!] === "length";
		if (kinds !== Type.number && !isLength) return true;
		if (entry >= 0 && lands[ir.a[at]!] === 1) return false;
		sites.push({ value, at, entry, block: blockOf[at]! });
		return true;
	};
	while (waiting.length > 0) {
		const value = waiting.pop()!;
		if (links.has(value)) continue;
		links.add(value);
		if (links.size > MAX_LINKS) return undefined;
		const op = ir.op[value]!;
		if (op === Op.Phi) {
			const place = value - ir.blockStart[blockOf[value]!]!;
			for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++) {
				const jump = phiJumps[entry]!;
				isVariable ||= phiValues[entry]! > value;
				if (!read(phiValues[entry]!, jump, ir.b[jump]! + place)) return undefined;
			}
		} else if (op === Op.Add || op === Op.Sub || op === Op.Mul) {
			if (!read(ir.a[value]!, value, -1) || !read(ir.b[value]!, value, -1))
				return undefined;
		} else return undefined;
	}
	if (!isVariable || loops === undefined) return undefined;
	for (const link of links) seen.add(link);
	return sites;
}
