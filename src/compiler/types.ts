import { blockOf, isComparison, Op, successors } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * The JavaScript types a value may hold, as a bit set. Code generation keeps a value
 * typed exactly `NUMBER` as an unboxed double, so every rule below must be sound:
 * a value whose set lacks a type never holds it.
 */
export const Type = {
	number: 1,
	boolean: 2,
	undefined: 4,
	null: 8,
	string: 16,
	object: 32,
	bigint: 64,
	symbol: 128,
} as const;

export const ANY = 0xff;
const NUMBER = Type.number;
/** Primitives whose ToNumeric is a Number and never runs code. */
const NUMBER_LIKE = Type.number | Type.boolean | Type.undefined | Type.null;
/** Operands whose ToNumeric cannot produce a BigInt. */
const NOT_NUMERIC_BIGINT = NUMBER_LIKE | Type.string;

/**
 * Forward type inference over SSA to a fixed point. Phis start empty and only
 * widen, so loop-carried values keep the narrowest type every definition allows.
 *
 * With `speculate`, a `MathCall` is typed Number: code generation checks the
 * fallback call's result and leaves the speculative code when it is anything else.
 * Without it, the fallback's result may be any value.
 */
export function inferTypes(ir: FamilyIr, speculate: boolean): Uint8Array {
	const types = new Uint8Array(ir.length);
	const inputs = phiInputs(ir);
	for (let changed = true; changed;) {
		changed = false;
		for (let index = 0; index < ir.length; index++) {
			const next =
				ir.op[index] === Op.Phi
					? (inputs[index] ?? []).reduce((union, input) => union | types[input]!, 0)
					: typeOf(ir, index, types, speculate);
			const merged = next | types[index]!;
			if (merged !== types[index]) {
				types[index] = merged;
				changed = true;
			}
		}
	}
	return types;
}

/**
 * The Numbers worth speculating to stay int32: integral constants in range other
 * than -0, and `+`, `-`, `*`, `%`, negation, ToNumber and phis over such values.
 * Starting from every candidate and removing the ones with another input keeps loop
 * counters and accumulators int32 unless something else flows in. Unlike `Type`,
 * this is a speculation: code generation checks every result for overflow, -0 and
 * NaN and leaves the speculative code when one occurs.
 */
export function inferInt32(ir: FamilyIr): Uint8Array {
	const int32 = new Uint8Array(ir.length);
	for (let index = 0; index < ir.length; index++) {
		switch (ir.op[index]) {
			case Op.Number: {
				const value = ir.constants[ir.a[index]!]!;
				int32[index] = (value | 0) === value && !Object.is(value, -0) ? 1 : 0;
				break;
			}
			case Op.Add:
			case Op.Sub:
			case Op.Mul:
			case Op.Mod:
			case Op.Neg:
			case Op.ToNumber:
			case Op.Phi:
				int32[index] = 1;
		}
	}
	const inputs = phiInputs(ir);
	for (let changed = true; changed;) {
		changed = false;
		for (let index = 0; index < ir.length; index++) {
			if (int32[index] === 0 || ir.op[index] === Op.Number) continue;
			let keep: boolean;
			switch (ir.op[index]) {
				case Op.Phi:
					keep = (inputs[index] ?? []).every((input) => int32[input] === 1);
					break;
				case Op.Neg:
				case Op.ToNumber:
					keep = int32[ir.a[index]!] === 1;
					break;
				default:
					keep = int32[ir.a[index]!] === 1 && int32[ir.b[index]!] === 1;
			}
			if (!keep) {
				int32[index] = 0;
				changed = true;
			}
		}
	}
	return int32;
}

/** The exits a speculated int32 operation may need, as bits of `Int32Facts.hazards`. */
export const Hazard = {
	/** The exact result can leave the int32 range. */
	overflow: 1,
	/** The result can be -0. For `%`, set whenever the dividend can be negative. */
	negativeZero: 2,
	/** A `%` divisor can be zero, making the result NaN. */
	zeroDivisor: 4,
} as const;

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

export interface Int32Facts {
	/** The `Hazard` bits of each speculated int32 operation. */
	readonly hazards: Uint8Array;
	/** Speculated int32 values that are never negative. */
	readonly nonNegative: Uint8Array;
}

/**
 * Which exits each speculated int32 operation needs, and which int32 values are never
 * negative, from inclusive bounds on every int32 value. Code generation drops the
 * exits an operation lacks, so the bounds must cover every value the speculative
 * code can produce; they may assume each int32 operand stays int32, since its own
 * operation exits otherwise.
 *
 * A branch on a comparison of two int32 values bounds both in the blocks its
 * successor dominates, when that successor has no other predecessor. This is what
 * proves `for (let j = 0; j < 3; j = j + 1)` never overflows, which matters beyond
 * the checks themselves: an operation without exits never needs the doubles version.
 * Loop phis widen to the int32 limits after a few rounds, and two descending rounds
 * then recover the bounds the branch conditions imply.
 */
export function analyzeInt32(ir: FamilyIr, int32: Uint8Array): Int32Facts {
	const hazards = new Uint8Array(ir.length);
	const nonNegative = new Uint8Array(ir.length);
	if (!int32.includes(1)) return { hazards, nonNegative };
	const low = new Float64Array(ir.length).fill(Infinity);
	const high = new Float64Array(ir.length).fill(-Infinity);
	const block = blockOf(ir);
	const predecessors = blockPredecessors(ir);
	const idom = immediateDominators(ir, predecessors);
	const facts = branchFacts(ir, int32, predecessors);
	const inputs = phiJumps(ir);

	/** The bounds of `value` where operation `at` reads it; empty when low > high. */
	const bounds = (value: number, at: number): [number, number] => {
		let min = low[value]!;
		let max = high[value]!;
		const list = facts.get(value);
		if (list === undefined || min > max) return [min, max];
		for (const fact of list) {
			const otherMin = low[fact.other]!;
			const otherMax = high[fact.other]!;
			if (otherMin > otherMax || !dominates(idom, fact.block, block[at]!)) continue;
			if (fact.relation === Relation.less) max = Math.min(max, otherMax - 1);
			else if (fact.relation === Relation.lessEqual) max = Math.min(max, otherMax);
			else if (fact.relation === Relation.greater) min = Math.max(min, otherMin + 1);
			else if (fact.relation === Relation.greaterEqual) min = Math.max(min, otherMin);
			else {
				min = Math.max(min, otherMin);
				max = Math.min(max, otherMax);
			}
		}
		return [min, max];
	};

	/** The exact bounds of operation `index` from its operands, before clamping. */
	const exact = (index: number): [number, number] => {
		const op = ir.op[index]!;
		if (op === Op.Number) {
			const value = ir.constants[ir.a[index]!]!;
			return [value, value];
		}
		if (op === Op.Phi) {
			let min = Infinity;
			let max = -Infinity;
			for (const [value, jump] of inputs[index] ?? []) {
				const [inputMin, inputMax] = bounds(value, jump);
				if (inputMin > inputMax) continue;
				min = Math.min(min, inputMin);
				max = Math.max(max, inputMax);
			}
			return [min, max];
		}
		const [aMin, aMax] = bounds(ir.a[index]!, index);
		if (aMin > aMax) return [Infinity, -Infinity];
		if (op === Op.ToNumber) return [aMin, aMax];
		if (op === Op.Neg) return [-aMax, -aMin];
		const [bMin, bMax] = bounds(ir.b[index]!, index);
		if (bMin > bMax) return [Infinity, -Infinity];
		switch (op) {
			case Op.Add:
				return [aMin + bMin, aMax + bMax];
			case Op.Sub:
				return [aMin - bMax, aMax - bMin];
			case Op.Mul: {
				const products = [aMin * bMin, aMin * bMax, aMax * bMin, aMax * bMax];
				return [Math.min(...products), Math.max(...products)];
			}
			default: {
				// The magnitude stays below the divisor's and the dividend's; the sign
				// follows the dividend. A zero divisor exits instead.
				const limit = Math.max(Math.abs(bMin), Math.abs(bMax)) - 1;
				if (limit < 0) return [Infinity, -Infinity];
				return [
					aMin >= 0 ? 0 : Math.max(aMin, -limit),
					aMax <= 0 ? 0 : Math.min(aMax, limit),
				];
			}
		}
	};

	const clamped = (index: number): [number, number] => {
		const [min, max] = exact(index);
		const clampedMin = Math.max(min, INT32_MIN);
		const clampedMax = Math.min(max, INT32_MAX);
		return clampedMin <= clampedMax ? [clampedMin, clampedMax] : [Infinity, -Infinity];
	};

	const growth = new Uint8Array(ir.length);
	for (let changed = true; changed;) {
		changed = false;
		for (let index = 0; index < ir.length; index++) {
			if (int32[index] === 0) continue;
			const [min, max] = clamped(index);
			if (min > max) continue;
			let nextMin = Math.min(min, low[index]!);
			let nextMax = Math.max(max, high[index]!);
			if (nextMin === low[index] && nextMax === high[index]) continue;
			if (
				ir.op[index] === Op.Phi &&
				low[index]! <= high[index]! &&
				++growth[index]! > 2
			) {
				if (nextMin < low[index]!) nextMin = INT32_MIN;
				if (nextMax > high[index]!) nextMax = INT32_MAX;
			}
			low[index] = nextMin;
			high[index] = nextMax;
			changed = true;
		}
	}
	// Any round from bounds that cover every result again covers every result.
	for (let round = 0; round < 2; round++) {
		for (let index = 0; index < ir.length; index++) {
			if (int32[index] === 0) continue;
			[low[index], high[index]] = clamped(index);
		}
	}

	for (let index = 0; index < ir.length; index++) {
		if (int32[index] === 0) continue;
		if (low[index]! >= 0) nonNegative[index] = 1;
		const op = ir.op[index]!;
		if (op === Op.Number || op === Op.Phi || op === Op.ToNumber) continue;
		const [min, max] = exact(index);
		if (min > max) continue;
		if (min < INT32_MIN || max > INT32_MAX) hazards[index]! |= Hazard.overflow;
		const [aMin, aMax] = bounds(ir.a[index]!, index);
		const [bMin, bMax] = op === Op.Neg ? [0, 0] : bounds(ir.b[index]!, index);
		const aZero = aMin <= 0 && aMax >= 0;
		const bZero = bMin <= 0 && bMax >= 0;
		if (op === Op.Neg && aZero) hazards[index]! |= Hazard.negativeZero;
		if (op === Op.Mul && ((aZero && bMin < 0) || (bZero && aMin < 0)))
			hazards[index]! |= Hazard.negativeZero;
		if (op === Op.Mod && aMin < 0) hazards[index]! |= Hazard.negativeZero;
		if (op === Op.Mod && bZero) hazards[index]! |= Hazard.zeroDivisor;
	}
	return { hazards, nonNegative };
}

const Relation = {
	less: 0,
	lessEqual: 1,
	greater: 2,
	greaterEqual: 3,
	equal: 4,
} as const;
type Relation = (typeof Relation)[keyof typeof Relation];

interface BranchFact {
	/** The fact holds in the blocks this block dominates. */
	readonly block: number;
	readonly relation: Relation;
	readonly other: number;
}

const mirrored: ReadonlyArray<Relation> = [
	Relation.greater,
	Relation.greaterEqual,
	Relation.less,
	Relation.lessEqual,
	Relation.equal,
];

/** What each branch on an int32 comparison says about its operands, per value. */
function branchFacts(
	ir: FamilyIr,
	int32: Uint8Array,
	predecessors: ReadonlyArray<ReadonlyArray<number>>,
): Map<number, Array<BranchFact>> {
	const facts = new Map<number, Array<BranchFact>>();
	const add = (
		target: number,
		left: number,
		right: number,
		relation: Relation | undefined,
	) => {
		if (relation === undefined || predecessors[target]!.length !== 1) return;
		(facts.get(left) ?? facts.set(left, []).get(left)!).push({
			block: target,
			relation,
			other: right,
		});
		(facts.get(right) ?? facts.set(right, []).get(right)!).push({
			block: target,
			relation: mirrored[relation]!,
			other: left,
		});
	};
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Branch) continue;
		const condition = ir.a[last]!;
		const left = ir.a[condition]!;
		const right = ir.b[condition]!;
		if (!isComparison(ir.op[condition]!) || int32[left] === 0 || int32[right] === 0)
			continue;
		// Int32 operands are never NaN, so a false comparison means its converse.
		const [whenTrue, whenFalse] = relations(ir.op[condition]!);
		add(ir.b[last]!, left, right, whenTrue);
		add(ir.c[last]!, left, right, whenFalse);
	}
	return facts;
}

function relations(op: number): [Relation | undefined, Relation | undefined] {
	switch (op) {
		case Op.Lt:
			return [Relation.less, Relation.greaterEqual];
		case Op.Le:
			return [Relation.lessEqual, Relation.greater];
		case Op.Gt:
			return [Relation.greater, Relation.lessEqual];
		case Op.Ge:
			return [Relation.greaterEqual, Relation.less];
		case Op.Eq:
		case Op.StrictEq:
			return [Relation.equal, undefined];
		default:
			return [undefined, Relation.equal];
	}
}

function blockPredecessors(ir: FamilyIr): Array<Array<number>> {
	const predecessors: Array<Array<number>> = Array.from({ length: ir.blocks }, () => []);
	for (let block = 0; block < ir.blocks; block++)
		for (const successor of successors(ir, block)) predecessors[successor]!.push(block);
	return predecessors;
}

/** Immediate dominators by Cooper, Harvey and Kennedy's iteration over reverse postorder. */
function immediateDominators(
	ir: FamilyIr,
	predecessors: ReadonlyArray<ReadonlyArray<number>>,
): Int32Array {
	const postorder: Array<number> = [];
	const visited = new Uint8Array(ir.blocks);
	const stack: Array<{ block: number; next: number }> = [{ block: 0, next: 0 }];
	visited[0] = 1;
	while (stack.length > 0) {
		const top = stack[stack.length - 1]!;
		const next = successors(ir, top.block)[top.next++];
		if (next === undefined) {
			postorder.push(top.block);
			stack.pop();
		} else if (visited[next] === 0) {
			visited[next] = 1;
			stack.push({ block: next, next: 0 });
		}
	}
	const rank = new Int32Array(ir.blocks);
	postorder.forEach((block, index) => (rank[block] = index));
	const idom = new Int32Array(ir.blocks).fill(-1);
	idom[0] = 0;
	const intersect = (left: number, right: number) => {
		while (left !== right) {
			while (rank[left]! < rank[right]!) left = idom[left]!;
			while (rank[right]! < rank[left]!) right = idom[right]!;
		}
		return left;
	};
	for (let changed = true; changed;) {
		changed = false;
		for (let index = postorder.length - 2; index >= 0; index--) {
			const block = postorder[index]!;
			let next = -1;
			for (const predecessor of predecessors[block]!)
				if (idom[predecessor] !== -1)
					next = next === -1 ? predecessor : intersect(predecessor, next);
			if (idom[block] !== next) {
				idom[block] = next;
				changed = true;
			}
		}
	}
	return idom;
}

function dominates(idom: Int32Array, dominator: number, block: number): boolean {
	for (;;) {
		if (block === dominator) return true;
		if (block <= 0) return false;
		block = idom[block]!;
	}
}

/** The values each phi receives, with the jump that passes each one. */
function phiJumps(ir: FamilyIr): Array<Array<[number, number]>> {
	const inputs: Array<Array<[number, number]>> = [];
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump) continue;
		const target = ir.a[last]!;
		for (let entry = 0; entry < ir.c[last]!; entry++) {
			const phi = ir.blockStart[target]! + entry;
			(inputs[phi] ??= []).push([ir.operands[ir.b[last]! + entry]!, last]);
		}
	}
	return inputs;
}

/** The values each phi receives, one per incoming jump. */
function phiInputs(ir: FamilyIr): Array<Array<number>> {
	const inputs: Array<Array<number>> = [];
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump) continue;
		const target = ir.a[last]!;
		for (let entry = 0; entry < ir.c[last]!; entry++) {
			const phi = ir.blockStart[target]! + entry;
			(inputs[phi] ??= []).push(ir.operands[ir.b[last]! + entry]!);
		}
	}
	return inputs;
}

function typeOf(
	ir: FamilyIr,
	index: number,
	types: Uint8Array,
	speculate: boolean,
): number {
	const op = ir.op[index]!;
	const left = types[ir.a[index]!]!;
	const right = types[ir.b[index]!]!;
	switch (op) {
		case Op.Number:
		case Op.ToNumber:
			return NUMBER;
		case Op.Boolean:
		case Op.Not:
		case Op.Lt:
		case Op.Le:
		case Op.Gt:
		case Op.Ge:
		case Op.Eq:
		case Op.Ne:
		case Op.StrictEq:
		case Op.StrictNe:
			return Type.boolean;
		case Op.Undefined:
		case Op.ConsoleLog:
			return Type.undefined;
		case Op.ProcessArgv:
			return Type.string | Type.undefined;
		case Op.Array:
		case Op.Object:
		case Op.Closure:
			return Type.object;
		case Op.Neg:
			return (left & ~NOT_NUMERIC_BIGINT) === 0 ? NUMBER : NUMBER | Type.bigint;
		case Op.Add:
			if ((left & ~NUMBER_LIKE) === 0 && (right & ~NUMBER_LIKE) === 0) return NUMBER;
			return NUMBER | Type.string | Type.bigint;
		case Op.Sub:
		case Op.Mul:
		case Op.Div:
		case Op.Mod:
			// A Number on either side makes a BigInt on the other throw instead.
			return (left & ~NOT_NUMERIC_BIGINT) === 0 || (right & ~NOT_NUMERIC_BIGINT) === 0
				? NUMBER
				: NUMBER | Type.bigint;
		case Op.MathCall:
			return speculate ? NUMBER : ANY;
		default:
			return ANY;
	}
}
