import { dominates, dominatorTree } from "../../src/compiler/dominators.ts";
import {
	blockOf,
	forEachValueOperand,
	indexPhis,
	indexPredecessors,
	isBitwise,
	isComparison,
	Op,
	Suspension,
} from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { RUNTIME } from "../../src/compiler/runtime-operations.ts";
import {
	Hazard,
	mirrored,
	Relation,
	relations,
	typeOf,
} from "../../src/compiler/types.ts";
import type { Int32Facts } from "../../src/compiler/types.ts";
import { expectedRange, expectedStore, storesBits } from "../../src/compiler/views.ts";

/**
 * The types of `ir` by evaluating every operation in turn until a whole round changes
 * nothing. `inferTypes` promises the same answer for every value while it evaluates only
 * what a change reaches.
 */
export function solvedTypes(ir: FamilyIr, speculate = false): Uint8Array {
	const { phiStart, phiValues } = indexPhis(ir);
	/** Where the values start that each suspension saves. */
	const savedBy = new Map<number, number>();
	for (const [index, op] of ir.op.entries())
		if (op === Op.Suspend)
			savedBy.set(ir.a[index]! >>> Suspension.kindBits, ir.b[index]! + 2);
	const types = new Uint8Array(ir.length);
	const evaluate = (index: number): number => {
		if (ir.op[index] === Op.Phi)
			return phiValues
				.subarray(phiStart[index], phiStart[index + 1])
				.reduce((kinds, value) => kinds | types[value]!, 0);
		if (ir.op[index] === Op.Restore)
			return types[ir.operands[savedBy.get(ir.c[index]!)! + ir.b[index]!]!]!;
		return typeOf(ir, index, types, speculate);
	};
	for (let changed = true; changed;) {
		changed = false;
		for (let index = 0; index < ir.length; index++) {
			const kinds = types[index]! | evaluate(index);
			if (kinds === types[index]) continue;
			types[index] = kinds;
			changed = true;
		}
	}
	return types;
}

/** Per value: whether every operation that uses it applies ToInt32 to it. */
function readAsBits(ir: FamilyIr): ReadonlyArray<boolean> {
	const bits = Array.from(ir.op, () => true);
	for (const [user, op] of ir.op.entries())
		forEachValueOperand(ir, user, (value) => {
			const store = expectedStore(ir, user);
			const stored = store?.value === value && storesBits(store.kind);
			if (!isBitwise(op) && op !== Op.BitNot && !stored) bits[value] = false;
		});
	return bits;
}

/**
 * The values `inferInt32` may speculate on, by removing values with another input until a
 * whole round removes none. `inferInt32` promises the same set while it follows only what
 * a loop removes late.
 */
export function solvedInt32(ir: FamilyIr): Uint8Array {
	const { phiStart, phiValues } = indexPhis(ir);
	const inputs = (index: number): ReadonlyArray<number> => {
		switch (ir.op[index]) {
			case Op.Phi:
				return [...phiValues.subarray(phiStart[index], phiStart[index + 1])];
			case Op.Neg:
			case Op.ToNumber:
				return [ir.a[index]!];
			case Op.Add:
			case Op.Sub:
			case Op.Mul:
			case Op.Mod:
				return [ir.a[index]!, ir.b[index]!];
			default:
				return [];
		}
	};
	const bits = readAsBits(ir);
	const int32 = Uint8Array.from(ir.op, (op, index) => {
		const range = expectedRange(ir, index);
		if (range !== undefined)
			return range[1] <= INT32[1] || (range[1] === UINT32_MAX && bits[index]) ? 1 : 0;
		if (op === Op.Number)
			return Object.is(ir.constants[ir.a[index]!]! | 0, ir.constants[ir.a[index]!]!)
				? 1
				: 0;
		const isLength = op === Op.Runtime && RUNTIME[ir.a[index]!]!.name === "arrayLoop";
		return inputs(index).length > 0 || op === Op.BitNot || isBitwise(op) || isLength
			? 1
			: 0;
	});
	for (let changed = true; changed;) {
		changed = false;
		for (let index = 0; index < ir.length; index++) {
			if (int32[index] === 0 || inputs(index).every((value) => int32[value] === 1))
				continue;
			int32[index] = 0;
			changed = true;
		}
	}
	return int32;
}

type Bounds = readonly [low: number, high: number];
const INT32: Bounds = [-(2 ** 31), 2 ** 31 - 1];
const UINT32_MAX = 2 ** 32 - 1;
const NOTHING: Bounds = [Infinity, -Infinity];

function hull(bounds: ReadonlyArray<Bounds>): Bounds {
	return [
		Math.min(...bounds.map(([low]) => low)),
		Math.max(...bounds.map(([, high]) => high)),
	];
}

function within([low, high]: Bounds, [least, most]: Bounds): Bounds {
	const bounds: Bounds = [Math.max(low, least), Math.min(high, most)];
	return bounds[0] <= bounds[1] ? bounds : NOTHING;
}

/** What a bitwise operator makes of any two values within the bounds of its operands. */
function bitwise(op: number, left: Bounds, right: Bounds): Bounds {
	const count = right[0] === right[1] ? right[0] & 31 : undefined;
	const positive = [left, right].filter(([low]) => low >= 0);
	const scaled = (scale: number) => left.map((bound) => Math.floor(bound * scale));
	switch (op) {
		case Op.BitAnd:
			return positive.length === 0
				? INT32
				: [0, Math.min(...positive.map(([, high]) => high))];
		case Op.BitOr:
		case Op.BitXor: {
			if (positive.length < 2) return INT32;
			const bits = Math.max(left[1], right[1]).toString(2).length;
			const most = Math.max(left[1], right[1]) === 0 ? 0 : 2 ** bits - 1;
			return [op === Op.BitOr ? Math.max(left[0], right[0]) : 0, most];
		}
		case Op.ShiftLeft: {
			const [low, high] = scaled(2 ** (count ?? 0)) as [number, number];
			return count !== undefined && low >= INT32[0] && high <= INT32[1]
				? [low, high]
				: INT32;
		}
		case Op.ShiftRight:
			if (count === undefined) return hull([left, [0, 0]]);
			return scaled(2 ** -count) as [number, number];
		default:
			if (left[0] < 0) return [0, 2 ** (32 - (count ?? 0)) - 1];
			return count === undefined
				? [0, left[1]]
				: (scaled(2 ** -count) as [number, number]);
	}
}

/**
 * What `analyzeInt32` may prove at most, by evaluating every operation in rounds until no
 * bounds grow, with those of a phi at the int32 limits from the third time on, and twice
 * more to narrow. This looks at everything as often as it takes, where `analyzeInt32` has a
 * quota and may prove less.
 */
export function solvedRanges(ir: FamilyIr, int32: Uint8Array): Int32Facts {
	const { phiStart, phiValues, phiJumps } = indexPhis(ir);
	const { predecessorStart } = indexPredecessors(ir);
	const block = blockOf(ir);
	const tree = dominatorTree(ir);
	const known: Array<Bounds> = Array.from(ir.op, () => NOTHING);
	const bits = readAsBits(ir);
	const isWrapped = (index: number, [, high]: Bounds) => high > INT32[1] && bits[index]!;
	const facts: Array<{
		value: number;
		block: number;
		relation: Relation;
		other: number;
	}> = [];
	for (let at = 0; at < ir.blocks; at++) {
		const last = ir.blockStart[at + 1]! - 1;
		const test = ir.a[last]!;
		if (ir.op[last] !== Op.Branch || !isComparison(ir.op[test]!)) continue;
		const [left, right] = [ir.a[test]!, ir.b[test]!];
		if (int32[left] === 0 || int32[right] === 0) continue;
		for (const [way, relation] of relations(ir.op[test]!).entries()) {
			const target = way === 0 ? ir.b[last]! : ir.c[last]!;
			if (relation === undefined) continue;
			if (predecessorStart[target + 1]! - predecessorStart[target]! !== 1) continue;
			facts.push(
				{ value: left, block: target, relation, other: right },
				{ value: right, block: target, relation: mirrored[relation]!, other: left },
			);
		}
	}
	/** The bounds of `value` where operation `at` reads it. */
	const read = (value: number, at: number): Bounds => {
		if (int32[value] === 0) return INT32;
		let bounds = known[value]!;
		if (bounds === NOTHING) return NOTHING;
		for (const fact of facts) {
			if (fact.value !== value) continue;
			if (!dominates(tree, fact.block, block[at]!)) continue;
			// The code never gets past the operation that has no int32 result.
			if (known[fact.other] === NOTHING) return NOTHING;
			const [low, high] = known[fact.other]!;
			bounds = within(
				bounds,
				{
					[Relation.less]: [-Infinity, high - 1] as const,
					[Relation.lessEqual]: [-Infinity, high] as const,
					[Relation.greater]: [low + 1, Infinity] as const,
					[Relation.greaterEqual]: [low, Infinity] as const,
					[Relation.equal]: [low, high] as const,
				}[fact.relation],
			);
		}
		return bounds;
	};
	/** The bounds of a result before it has to be an int32, and the exits that this takes. */
	const evaluate = (index: number): { bounds: Bounds; hazards: number } => {
		const op = ir.op[index]!;
		const result = (bounds: Bounds, hazards = 0) => ({
			bounds,
			hazards:
				hazards |
				(bounds !== NOTHING && (bounds[0] < INT32[0] || bounds[1] > INT32[1])
					? Hazard.overflow
					: 0),
		});
		if (op === Op.Number) {
			const value = ir.constants[ir.a[index]!]!;
			return result([value, value]);
		}
		if (op === Op.Phi) {
			const entries = Array.from(
				phiValues.subarray(phiStart[index], phiStart[index + 1]),
				(value, entry) => read(value, phiJumps[phiStart[index]! + entry]!),
			);
			return result(hull([NOTHING, ...entries]));
		}
		const range = expectedRange(ir, index);
		if (range !== undefined) return result(isWrapped(index, range) ? INT32 : range);
		// The length of an array to loop over, or -1.
		if (op === Op.Runtime) return result([-1, INT32[1]]);
		const left = read(ir.a[index]!, index);
		if (left === NOTHING) return result(NOTHING);
		const zero = ([low, high]: Bounds) => low <= 0 && high >= 0;
		if (op === Op.ToNumber) return result(left);
		if (op === Op.Neg)
			return result([-left[1], -left[0]], zero(left) ? Hazard.negativeZero : 0);
		if (op === Op.BitNot) return result([-left[1] - 1, -left[0] - 1]);
		const right = read(ir.b[index]!, index);
		if (right === NOTHING) return result(NOTHING);
		if (isBitwise(op)) {
			const bounds = bitwise(op, left, right);
			return result(isWrapped(index, bounds) ? INT32 : bounds);
		}
		switch (op) {
			case Op.Add:
				return result([left[0] + right[0], left[1] + right[1]]);
			case Op.Sub:
				return result([left[0] - right[1], left[1] - right[0]]);
			case Op.Mul: {
				const products = left.flatMap((one) => right.map((other) => one * other));
				const negativeZero = (zero(left) && right[0] < 0) || (zero(right) && left[0] < 0);
				return result(
					[Math.min(...products), Math.max(...products)],
					negativeZero ? Hazard.negativeZero : 0,
				);
			}
			default: {
				const hazards =
					(left[0] < 0 ? Hazard.negativeZero : 0) |
					(zero(right) ? Hazard.zeroDivisor : 0);
				const most = Math.max(...right.map(Math.abs)) - 1;
				if (most < 0) return result(NOTHING, hazards);
				return result(
					[
						left[0] >= 0 ? 0 : Math.max(left[0], -most),
						left[1] <= 0 ? 0 : Math.min(left[1], most),
					],
					hazards,
				);
			}
		}
	};

	const tracked = [...int32.keys()].filter((index) => int32[index] === 1);
	const growth = new Uint32Array(ir.length);
	for (let changed = true; changed;) {
		changed = false;
		for (const index of tracked) {
			const before = known[index]!;
			let after = hull([before, within(evaluate(index).bounds, INT32)]);
			if (after[0] === before[0] && after[1] === before[1]) continue;
			if (ir.op[index] === Op.Phi && before !== NOTHING && ++growth[index]! > 2)
				after = [
					after[0] < before[0] ? INT32[0] : after[0],
					after[1] > before[1] ? INT32[1] : after[1],
				];
			known[index] = after;
			changed = true;
		}
	}
	for (let round = 0; round < 2; round++)
		for (const index of tracked) known[index] = within(evaluate(index).bounds, INT32);
	return {
		hazards: Uint8Array.from(ir.op, (_, index) =>
			int32[index] === 1 ? evaluate(index).hazards : 0,
		),
		nonNegative: Uint8Array.from(ir.op, (_, index) =>
			int32[index] === 1 && known[index]![0] >= 0 ? 1 : 0,
		),
		wrapped: Uint8Array.from(ir.op, (_, index) => {
			if (int32[index] === 0 || !bits[index]) return 0;
			const range = expectedRange(ir, index);
			if (range !== undefined) return range[1] > INT32[1] ? 1 : 0;
			if (ir.op[index] !== Op.ShiftRightUnsigned) return 0;
			const left = read(ir.a[index]!, index);
			const right = read(ir.b[index]!, index);
			if (left === NOTHING || right === NOTHING) return 0;
			return bitwise(Op.ShiftRightUnsigned, left, right)[1] > INT32[1] ? 1 : 0;
		}),
	};
}
