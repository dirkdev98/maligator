import { BUILTINS } from "../../src/compiler/builtins.ts";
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
import { ANY, NO_INT32, Type, TYPEOF_ANSWERS } from "../../src/compiler/value-types.ts";
import { expectedRange, expectedStore, storesBits } from "../../src/compiler/views.ts";

/** Values of every kind, among which each test that a program can write has its answers. */
const SAMPLES: ReadonlyArray<readonly [kind: number, value: unknown]> = [
	[Type.undefined, undefined],
	[Type.null, null],
	[Type.boolean, false],
	[Type.boolean, true],
	[Type.number, 0],
	[Type.number, 1],
	[Type.number, NaN],
	[Type.string, ""],
	[Type.string, "1"],
	[Type.bigint, 0n],
	[Type.bigint, 1n],
	[Type.symbol, Symbol("sample")],
	[Type.object, { valueOf: () => 0 }],
	[Type.object, { valueOf: () => 1 }],
	[Type.object, () => 1],
];

const LITERALS: ReadonlyMap<number, number> = new Map<number, number>([
	[Op.Undefined, Type.undefined],
	[Op.Null, Type.null],
	[Op.Boolean, Type.boolean],
	[Op.Number, Type.number],
	[Op.String, Type.string],
]);

/** What `test` can give while `value` is `sample` and what it says nothing of is anything. */
function outcomes(
	ir: FamilyIr,
	test: number,
	value: number,
	sample: unknown,
): ReadonlyArray<unknown> {
	if (test === value) return [sample];
	const [a, b, c] = [ir.a[test]!, ir.b[test]!, ir.c[test]!];
	const asks = (op: number) => [a, b].some((operand) => ir.op[operand] === op);
	const asksTypeof = asks(Op.TypeOf);
	const literalOf = (operand: number) => ir.constants[ir.a[operand]!]!;
	const given = (operand: number): ReadonlyArray<unknown> => {
		const op = ir.op[operand]!;
		if (operand === value) return [sample];
		if (op === Op.TypeOf) return given(ir.a[operand]!).map((operand) => typeof operand);
		// A Number is any int32 or none, and other values are none.
		if (op === Op.Int32Of)
			return given(ir.a[operand]!).flatMap((of) =>
				typeof of === "number"
					? [literalOf(operand === a ? b : a), NO_INT32]
					: [NO_INT32],
			);
		// A string is any one unit or none, and other values are none.
		if (op === Op.OnlyUnit)
			return given(ir.a[operand]!).flatMap((of) =>
				typeof of === "string" ? [literalOf(operand === a ? b : a), -1] : [-1],
			);
		// Which literal of its kind it is only counts beside these two.
		if (op === Op.String && asksTypeof) return [ir.names[ir.a[operand]!]];
		if (op === Op.Number && (asks(Op.Int32Of) || asks(Op.OnlyUnit)))
			return [literalOf(operand)];
		const kind = LITERALS.get(op);
		return SAMPLES.filter(([other]) => kind === undefined || other === kind).map(
			([, operand]) => operand,
		);
	};
	const compared = (compare: (left: unknown, right: unknown) => boolean) =>
		given(a).flatMap((left) => given(b).map((right) => compare(left, right)));
	switch (ir.op[test]) {
		case Op.StrictEq:
			return compared((left, right) => left === right);
		case Op.StrictNe:
			return compared((left, right) => left !== right);
		case Op.Eq:
			return compared((left, right) => left == right);
		case Op.Ne:
			return compared((left, right) => left != right);
		case Op.IsNullish:
			return given(a).map(
				(operand) => (operand === undefined || operand === null) !== (c === 1),
			);
		case Op.TypeofIs:
			return given(a).map(
				(operand) => (typeof operand === TYPEOF_ANSWERS[b]!.answer) !== (c === 1),
			);
		case Op.UnitEq:
		case Op.UnitNe:
			// Whichever of the strings it is compared with.
			return given(b).flatMap((operand) => [
				(ir.op[test] === Op.UnitNe) === (typeof operand !== "string"),
				ir.op[test] === Op.UnitNe,
			]);
		case Op.IsCallee:
			return given(b).flatMap((operand) => [typeof operand === "function", false]);
		case Op.BuiltinCall: {
			const { name, owner } = BUILTINS[a]!;
			const [operand] = given(ir.operands[b]!);
			if (owner === "Number") return [typeof operand === "number", false];
			if (name === "isArray") return [typeof operand === "object" && !!operand, false];
			break;
		}
	}
	return [true, false];
}

/**
 * The kinds that each value can have in a block: those of a sample with which every branch on
 * the way there could go the way it went. `solveTypes` has a table for this and gets to the
 * same kinds.
 */
export function kindsByPlace(
	ir: FamilyIr,
): (kinds: number, value: number, block: number) => number {
	const { predecessorStart } = indexPredecessors(ir);
	const tree = dominatorTree(ir);
	const left: Array<{ value: number; block: number; kinds: number }> = [];
	for (let at = 0; at < ir.blocks; at++) {
		const last = ir.blockStart[at + 1]! - 1;
		if (ir.op[last] !== Op.Branch) continue;
		let test = ir.a[last]!;
		let isNegated = false;
		for (; ir.op[test] === Op.Not; test = ir.a[test]!) isNegated = !isNegated;
		// What a suspension keeps of a test before it is no more than the answer.
		if (ir.op.includes(Op.Await) && test < ir.blockStart[at]!) continue;
		const tested = new Set([test]);
		forEachValueOperand(ir, test, (value) => {
			tested.add(value);
			const op = ir.op[value];
			if (op === Op.TypeOf || op === Op.Int32Of || op === Op.OnlyUnit)
				tested.add(ir.a[value]!);
		});
		for (const [block, isTruthy] of [
			[ir.b[last]!, !isNegated],
			[ir.c[last]!, isNegated],
		] as const) {
			if (predecessorStart[block + 1]! - predecessorStart[block]! !== 1) continue;
			for (const value of tested) {
				const kinds = SAMPLES.filter(([, sample]) =>
					outcomes(ir, test, value, sample).some((given) => !!given === isTruthy),
				).reduce((all, [kind]) => all | kind, 0);
				if (kinds !== ANY) left.push({ value, block, kinds });
			}
		}
	}
	return (kinds, value, block) =>
		left
			.filter((fact) => fact.value === value && dominates(tree, fact.block, block))
			.reduce((all, fact) => all & fact.kinds, kinds);
}

/**
 * The types of `ir` by evaluating every operation in turn until a whole round changes
 * nothing. `solveTypes` promises the same answer for every value while it evaluates only
 * what a change reaches.
 */
export function solvedTypes(ir: FamilyIr, speculate = false): Uint8Array {
	const { phiStart, phiValues, phiJumps } = indexPhis(ir);
	const block = blockOf(ir);
	const kindsIn = kindsByPlace(ir);
	const places = {
		kindsAt: (types: Uint8Array, value: number, reader: number) =>
			kindsIn(types[value]!, value, block[reader]!),
	};
	const suspends = new Map<number, number>();
	for (const [index, op] of ir.op.entries())
		if (op === Op.Suspend) suspends.set(ir.a[index]! >>> Suspension.kindBits, index);
	const types = new Uint8Array(ir.length);
	const evaluate = (index: number): number => {
		if (ir.op[index] === Op.Phi)
			return phiValues
				.subarray(phiStart[index], phiStart[index + 1])
				.reduce(
					(kinds, value, entry) =>
						kinds | places.kindsAt(types, value, phiJumps[phiStart[index]! + entry]!),
					0,
				);
		if (ir.op[index] === Op.Restore) {
			const suspend = suspends.get(ir.c[index]!)!;
			const saved = ir.operands[ir.b[suspend]! + 2 + ir.b[index]!]!;
			return places.kindsAt(types, saved, suspend);
		}
		return typeOf(ir, index, types, speculate, places);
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
	for (let user = 0; user < ir.length; user++)
		forEachValueOperand(ir, user, (value) => {
			const store = expectedStore(ir, user);
			const stored = store?.value === value && storesBits(store.kind);
			if (!takesBits(ir, user) && !stored) bits[value] = false;
		});
	return bits;
}

const isImul = (ir: FamilyIr, index: number) =>
	ir.op[index] === Op.BuiltinCall && BUILTINS[ir.a[index]!]!.name === "imul";
const takesBits = (ir: FamilyIr, index: number) =>
	isBitwise(ir.op[index]!) || ir.op[index] === Op.BitNot || isImul(ir, index);
const isExact = (op: number) => op === Op.Add || op === Op.Sub || op === Op.Mul;

/** What `inferInt32` says of a value that isn't kept as an int32, but as an int64. */
const WIDE = 2;

/**
 * Whether the exact result of `index`, past an int32 or not, is kept: when it and what is
 * computed with it are safe integers, and in the end only the bits or a remainder count.
 */
function widens(ir: FamilyIr, int32: Uint8Array, index: number): boolean {
	const magnitude = (value: number): number => {
		const [a, b] = [ir.a[value]!, ir.b[value]!];
		const constant = (at: number) =>
			ir.op[at] === Op.Number ? ir.constants[ir.a[at]!]! : undefined;
		switch (ir.op[value]) {
			case Op.Number:
				return Math.abs(constant(value)!);
			case Op.Phi:
				return int32[value] === WIDE ? 2 ** 32 : 2 ** 31;
			case Op.Add:
			case Op.Sub:
				return magnitude(a) + magnitude(b);
			case Op.Mul:
				return magnitude(a) * magnitude(b);
			case Op.Mod:
				return Math.abs(constant(b) ?? 2 ** 31);
			case Op.ShiftRightUnsigned:
				return 2 ** (32 - ((constant(b) ?? 0) & 31));
			case Op.BitAnd: {
				const mask = constant(b) ?? constant(a) ?? -1;
				return mask < 0 ? 2 ** 31 : Math.min(mask, 2 ** 31);
			}
		}
		return Math.max(...(expectedRange(ir, value) ?? [2 ** 31]).map(Math.abs));
	};
	const isTaken = (value: number): boolean => {
		if (!isExact(ir.op[value]!) || magnitude(value) > Number.MAX_SAFE_INTEGER)
			return false;
		let taken = true;
		for (const [user, op] of ir.op.entries())
			forEachValueOperand(ir, user, (operand) => {
				if (operand !== value || takesBits(ir, user)) return;
				const store = expectedStore(ir, user);
				if (store?.value === value && storesBits(store.kind)) return;
				taken &&= op === Op.Mod ? ir.b[user] !== value : isTaken(user);
			});
		return taken;
	};
	return isTaken(index);
}

/** Whether a phi can be past an int32 for this value, which its operation bounds then. */
function isUint32(ir: FamilyIr, value: number): boolean {
	const op = ir.op[value]!;
	if (op === Op.Number) return Math.abs(ir.constants[ir.a[value]!]!) <= 2 ** 32;
	return !isExact(op);
}

/** The values that are compared or name an element, also through a phi. */
function counted(ir: FamilyIr): ReadonlyArray<boolean> {
	const { phiStart, phiValues } = indexPhis(ir);
	const found = Array.from(ir.op, () => false);
	for (const [user, op] of ir.op.entries()) {
		if (isComparison(op)) found[ir.a[user]!] = found[ir.b[user]!] = true;
		else if (op === Op.GetElement || op === Op.SetElement || op === Op.SetElementSloppy)
			found[ir.b[user]!] = true;
		else if (op === Op.ViewRead || op === Op.ViewWrite)
			found[ir.operands[ir.b[user]! + 1]!] = true;
	}
	const own = [...found];
	for (const [phi, op] of ir.op.entries())
		if (op === Op.Phi && own[phi]!)
			for (const value of phiValues.subarray(phiStart[phi], phiStart[phi + 1]))
				found[value] = true;
	return found;
}

/**
 * The values `inferInt32` may speculate on and how, by lowering values from an int32 to an
 * int64 and from there to a double for what goes into them, until a whole round lowers none.
 * `inferInt32` promises the same set while it follows only what a loop lowers late.
 */
export function solvedInt32(ir: FamilyIr): Uint8Array {
	const { phiStart, phiValues } = indexPhis(ir);
	const bits = readAsBits(ir);
	const counts = counted(ir);
	const seed = (op: number, index: number): number => {
		const range = expectedRange(ir, index);
		if (range !== undefined)
			return range[1] <= INT32[1]
				? 1
				: range[1] !== UINT32_MAX
					? 0
					: bits[index]
						? 1
						: WIDE;
		if (op === Op.Number) {
			const value = ir.constants[ir.a[index]!]!;
			if (Object.is(value | 0, value)) return 1;
			return Number.isSafeInteger(value) && !Object.is(value, -0) ? WIDE : 0;
		}
		if (op === Op.ShiftRightUnsigned) {
			const by = ir.b[index]!;
			const drops = ir.op[by] === Op.Number && (ir.constants[ir.a[by]!]! & 31) !== 0;
			return drops || bits[index] || counts[index] ? 1 : WIDE;
		}
		const isLength = op === Op.Runtime && RUNTIME[ir.a[index]!]!.name === "arrayLoop";
		return takesBits(ir, index) || isLength || isDerived(op) ? 1 : 0;
	};
	const isDerived = (op: number) =>
		isExact(op) || op === Op.Mod || op === Op.Neg || op === Op.ToNumber || op === Op.Phi;
	const int32 = Uint8Array.from(ir.op, seed);
	const derived = (index: number): number => {
		const op = ir.op[index]!;
		if (op === Op.Phi) {
			const values = [...phiValues.subarray(phiStart[index], phiStart[index + 1])];
			if (values.some((value) => int32[value] === 0)) return 0;
			const wide = values.filter((value) => int32[value] === WIDE);
			return wide.length === 0
				? 1
				: wide.every((value) => isUint32(ir, value))
					? WIDE
					: 0;
		}
		const [left, right] = [int32[ir.a[index]!]!, int32[ir.b[index]!]!];
		if (op === Op.Neg || op === Op.ToNumber) return left === 1 ? 1 : 0;
		if (left === 0 || right === 0) return 0;
		if (op === Op.Mod)
			return right === 1 ? 1 : ir.op[ir.b[index]!] === Op.Number ? WIDE : 0;
		return left === 1 && right === 1 ? 1 : widens(ir, int32, index) ? WIDE : 0;
	};
	for (let changed = true; changed;) {
		changed = false;
		for (const [index, op] of ir.op.entries()) {
			if (int32[index] === 0 || !isDerived(op)) continue;
			const kept = derived(index);
			if (kept === int32[index]) continue;
			int32[index] = kept;
			changed = true;
		}
	}
	return int32;
}

type Bounds = readonly [low: number, high: number];
const INT32: Bounds = [-(2 ** 31), 2 ** 31 - 1];
const EXACT: Bounds = [-(2 ** 53), 2 ** 53];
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
	/** What each result is limited to, with an exit for anything else. */
	const limits = Array.from(ir.op, (op, index) =>
		int32[index] === WIDE ||
		(isExact(op) && int32[index] === 1 && widens(ir, int32, index))
			? EXACT
			: INT32,
	);
	const known: Array<Bounds> = Array.from(ir.op, () => NOTHING);
	const bits = readAsBits(ir);
	const isWrapped = (index: number, [, high]: Bounds) =>
		int32[index] === 1 && high > INT32[1] && bits[index]!;
	const facts: Array<{
		value: number;
		block: number;
		relation: Relation;
		other: number;
	}> = [];
	for (let at = 0; at < ir.blocks; at++) {
		const last = ir.blockStart[at + 1]! - 1;
		if (ir.op[last] !== Op.Branch) continue;
		let test = ir.a[last]!;
		let isNegated = false;
		for (; ir.op[test] === Op.Not; test = ir.a[test]!) isNegated = !isNegated;
		if (!isComparison(ir.op[test]!)) continue;
		const [left, right] = [ir.a[test]!, ir.b[test]!];
		if (int32[left] !== 1 || int32[right] !== 1) continue;
		for (const [way, relation] of relations(ir.op[test]!).entries()) {
			const target = (way === 0) === isNegated ? ir.c[last]! : ir.b[last]!;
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
		if (takesBits(ir, at) && (bounds[0] < INT32[0] || bounds[1] > INT32[1])) return INT32;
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
				(within(bounds, limits[index]!).join() === bounds.join() ? 0 : Hazard.overflow),
		});
		if (op === Op.Number) {
			const value = ir.constants[ir.a[index]!]!;
			return result([value, value]);
		}
		if (op === Op.Phi && int32[index] === WIDE) return result([-(2 ** 32), 2 ** 32]);
		if (isImul(ir, index)) return result(INT32);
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
				const negativeZero =
					!bits[index]! && ((zero(left) && right[0] < 0) || (zero(right) && left[0] < 0));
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

	const tracked = [...int32.keys()].filter((index) => int32[index] !== 0);
	const growth = new Uint32Array(ir.length);
	for (let changed = true; changed;) {
		changed = false;
		for (const index of tracked) {
			const before = known[index]!;
			let after = hull([before, within(evaluate(index).bounds, limits[index]!)]);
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
		for (const index of tracked)
			known[index] = within(evaluate(index).bounds, limits[index]!);
	return {
		hazards: Uint8Array.from(ir.op, (_, index) =>
			int32[index] === 0 ? 0 : evaluate(index).hazards,
		),
		nonNegative: Uint8Array.from(ir.op, (_, index) =>
			int32[index] !== 0 && known[index]![0] >= 0 ? 1 : 0,
		),
		wrapped: Uint8Array.from(ir.op, (_, index) => {
			if (int32[index] !== 1 || !bits[index]) return 0;
			const range = expectedRange(ir, index);
			if (range !== undefined) return range[1] > INT32[1] ? 1 : 0;
			if (ir.op[index] !== Op.ShiftRightUnsigned) return 0;
			const left = read(ir.a[index]!, index);
			const right = read(ir.b[index]!, index);
			if (left === NOTHING || right === NOTHING) return 0;
			return bitwise(Op.ShiftRightUnsigned, left, right)[1] > INT32[1] ? 1 : 0;
		}),
		wide: Uint8Array.from(ir.op, (op, index) => {
			const [low, high] = known[index]!;
			return op !== Op.Number && low <= high && (low < INT32[0] || high > INT32[1])
				? 1
				: 0;
		}),
	};
}
