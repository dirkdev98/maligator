import type { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import {
	isBinary,
	isBitwise,
	isComparison,
	isGuardedCall,
	Op,
	RUNTIME,
	Suspension,
} from "./ir.ts";
import type { RuntimeName } from "./ir.ts";
import type { FamilyIr, PhiIndex, PredecessorIndex } from "./ir.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";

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

/** Types whose conversions neither run code nor throw: no BigInt, Symbol or object. */
export const PRIMITIVE =
	Type.number | Type.boolean | Type.undefined | Type.null | Type.string;

/** What each `Runtime` operation produces. */
const RUNTIME_TYPES: Readonly<
	Record<Exclude<RuntimeName, "toNumeric" | "numericUpdate">, number>
> = {
	construct: Type.object,
	constructSpread: Type.object,
	callSpread: ANY,
	arrayAppend: Type.undefined,
	arraySpread: Type.undefined,
	getIterator: Type.object,
	// A value, or the empty marker, which code only tests with `IsEmpty`.
	iteratorStep: ANY,
	iteratorSkip: ANY,
	iteratorClose: Type.undefined,
	iteratorCloseQuietly: Type.undefined,
	requireDestructurable: Type.undefined,
	objectRest: Type.object,
	instanceOf: Type.boolean,
	classHeritage: Type.object | Type.null,
	classLink: Type.undefined,
	defineMethod: Type.undefined,
	defineGetter: Type.undefined,
	defineSetter: Type.undefined,
	defineField: Type.undefined,
	superConstruct: Type.object,
	superConstructSpread: Type.object,
	superGet: ANY,
	superSet: Type.undefined,
	requireThis: ANY,
	uninitialized: Type.undefined,
	derivedReturn: ANY,
	key: Type.string | Type.symbol | Type.number,
	getPrototype: Type.object | Type.null,
	privateName: Type.symbol,
	definePrivate: Type.undefined,
	loadPrivate: ANY,
	storePrivate: Type.undefined,
	hasPrivate: Type.boolean,
	newContext: Type.object,
	rawContext: ANY,
	readContext: ANY,
	initializeContext: Type.undefined,
	assignContext: Type.undefined,
	copyContext: Type.object,
	bigintLiteral: Type.bigint,
	literalDefine: Type.undefined,
	literalProto: Type.undefined,
	assignPrivateMethod: Type.undefined,
	hostRead: ANY,
	moduleNamespace: Type.object,
	populateNamespace: Type.undefined,
	requireCommonJS: ANY,
	requireFunction: Type.object,
	snapshotCommonJSExport: ANY,
	evaluateModule: Type.undefined,
	importModule: Type.object,
	importRegisteredModule: Type.object,
	importModuleRequest: Type.object,
	objectSpread: Type.undefined,
	privateAccessorGet: ANY,
	privateAccessorSet: Type.undefined,
	sloppyThis: Type.object,
	argumentsObject: Type.object,
	assignConstant: Type.undefined,
	bindThis: Type.undefined,
	hasProperty: Type.boolean,
	deleteProperty: Type.boolean,
	deleteSuper: Type.undefined,
	globalObject: Type.object,
	arrayAppendHoles: Type.undefined,
	stringCodeUnits: Type.string,
	regexpLiteral: Type.object,
	forInKeys: Type.object,
	forInHas: Type.boolean,
	templateObject: Type.object,
	importMeta: Type.object,
	asyncStart: Type.object,
	asyncResolve: Type.undefined,
	asyncReject: Type.undefined,
	getAsyncIterator: Type.object,
	iteratorInvoke: ANY,
	iteratorResult: Type.object,
	missingIteratorThrow: Type.undefined,
	jsonModule: ANY,
	setMainModule: Type.undefined,
	evaluateModuleGraph: Type.undefined,
	attachCreatedRequire: ANY,
	deferredNamespace: Type.object,
	newDisposeCapability: Type.object,
	addDisposableResource: ANY,
	disposeScope: Type.undefined,
	disposeScopeStep: ANY,
	assetHandle: Type.object,
	withObject: Type.object,
	withHasBinding: Type.boolean,
	withGetBinding: ANY,
	withSetBinding: Type.undefined,
	publishSourceBuiltin: Type.undefined,
	scriptDeclarations: Type.undefined,
	deleteGlobal: Type.boolean,
	hasModuleNamespace: Type.boolean,
	templatePart: Type.string | Type.number,
	templateLength: Type.number,
	templateConcat: Type.string,
	regexpExecCall: ANY,
	regexpTestCall: ANY,
	stringCharCodeAtCall: ANY,
	countedCall: ANY,
	evalDeclarations: Type.undefined,
	isEvalIntrinsic: Type.boolean,
	directEval: ANY,
	evalModuleRead: ANY,
	evalModuleAssign: Type.undefined,
	hasGlobal: Type.boolean,
	referenceError: Type.undefined,
	bytesModule: Type.object,
};
const NUMBER = Type.number;
/** Primitives whose ToNumeric is a Number and never runs code. */
const NUMBER_LIKE = Type.number | Type.boolean | Type.undefined | Type.null;
/** Operands whose ToNumeric cannot produce a BigInt. */
const NOT_NUMERIC_BIGINT = NUMBER_LIKE | Type.string;

/**
 * Forward type inference over SSA to a fixed point. Phis start empty and only
 * widen, so loop-carried values keep the narrowest type every definition allows.
 *
 * With `speculate`, a `MathCall` is typed Number and a guarded call what its callee
 * returns: code generation leaves the speculative code when a fallback call returned
 * anything else. Without it, the fallback's result may be any value.
 *
 * One pass in order gives most values their final types, since a definition comes before
 * its uses. Only a phi can receive a value from further on, and a restored slot one that
 * its suspension saves further on. From those `widen` follows the values that change.
 *
 * Passes read types from their `FamilyAnalysis`, which keeps the two answers apart
 * and solves each at most once per revision.
 */
export function inferTypes(
	ir: FamilyIr,
	indices: Indices,
	speculate: boolean,
	alloc: Allocator,
	work: SolverWork,
): Uint8Array {
	const types = alloc.uint8(ir.length);
	work.bytes += types.byteLength;
	const { phis } = indices;
	const slots = ir.op[0] === Op.Resuming ? savedSlots(ir, work) : NO_SLOTS;
	for (let index = 0; index < ir.length; index++)
		types[index] = kindsOf(ir, index, phis, slots, types, speculate);
	work.visits += ir.length;
	widen(ir, indices, slots, types, speculate, alloc, work);
	return types;
}

/**
 * What a solve cost: the operations and blocks it looked at, the edges it followed and the
 * words of its list, and the bytes of its columns.
 */
export interface SolverWork {
	visits: number;
	bytes: number;
}

/** What type inference asks of a family's analysis, the uses only when a type widens. */
export type Indices = Pick<FamilyAnalysis, "phis" | "uses">;

/** Per suspension of a resumed body: who restores a slot, and where the operands it saves start. */
interface SavedSlots {
	readonly restores: ReadonlyArray<ReadonlyArray<number>>;
	readonly start: ReadonlyArray<number>;
}

const NO_SLOTS: SavedSlots = { restores: [], start: [] };

function savedSlots(ir: FamilyIr, work: SolverWork): SavedSlots {
	const restores: Array<Array<number>> = [];
	const start: Array<number> = [];
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] === Op.Suspend) {
			const suspension = ir.a[index]! >>> Suspension.kindBits;
			restores[suspension] ??= [];
			start[suspension] = ir.b[index]! + 2;
		} else if (ir.op[index] === Op.Restore) (restores[ir.c[index]!] ??= []).push(index);
	}
	work.visits += ir.length;
	return { restores, start };
}

/** The value that the slot `restore` reads had when its suspension saved it. */
function savedValue(ir: FamilyIr, { start }: SavedSlots, restore: number): number {
	return ir.operands[start[ir.c[restore]!]! + ir.b[restore]!]!;
}

/** The kinds of the value of operation `index`, given the `types` of what it reads. */
function kindsOf(
	ir: FamilyIr,
	index: number,
	{ phiStart, phiValues }: PhiIndex,
	slots: SavedSlots,
	types: Uint8Array,
	speculate: boolean,
): number {
	const op = ir.op[index];
	if (op === Op.Phi) {
		let kinds = 0;
		for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
			kinds |= types[phiValues[entry]!]!;
		return kinds;
	}
	if (op === Op.Restore) return types[savedValue(ir, slots, index)]!;
	return typeOf(ir, index, types, speculate);
}

/** Whether an operation hands its operands to phis or restored slots. */
function passesValues(op: number): boolean {
	return op === Op.Jump || op === Op.Suspend;
}

/**
 * Evaluates again what reads a value whose type widened, until nothing does. The list is a
 * bit per operation, taken in order and from the start again for a loop, so each value goes
 * through the very types that evaluating every operation in turn would give it. That matters
 * for `+`, whose result can depend on the order in which its operands become known.
 */
function widen(
	ir: FamilyIr,
	indices: Indices,
	slots: SavedSlots,
	types: Uint8Array,
	speculate: boolean,
	alloc: Allocator,
	work: SolverWork,
): void {
	const list = alloc.int32((ir.length + 31) >>> 5);
	work.bytes += list.byteLength;
	/** How many operations the list holds, and the first of its words that has one. */
	let listed = 0;
	let first = 0;
	const revisit = (index: number) => {
		const word = index >>> 5;
		if ((list[word]! & (1 << index)) !== 0) return;
		list[word]! |= 1 << index;
		if (listed++ === 0 || word < first) first = word;
	};
	/** Lists the phis or restored slots that a jump or suspension passes a type they lack. */
	const pass = (index: number) => {
		if (ir.op[index] === Op.Jump) {
			const phi = ir.blockStart[ir.a[index]!]!;
			for (let entry = 0; entry < ir.c[index]!; entry++) {
				const value = ir.operands[ir.b[index]! + entry]!;
				if ((types[value]! & ~types[phi + entry]!) !== 0) revisit(phi + entry);
			}
			work.visits += ir.c[index]!;
			return;
		}
		const restores = slots.restores[ir.a[index]! >>> Suspension.kindBits]!;
		for (const restore of restores)
			if ((types[savedValue(ir, slots, restore)]! & ~types[restore]!) !== 0)
				revisit(restore);
		work.visits += restores.length;
	};
	/** Whether a jump or suspension passes `value` on to a place between the two. */
	const passesBack = (value: number, index: number): boolean => {
		if (ir.op[index] === Op.Jump) {
			const phi = ir.blockStart[ir.a[index]!]!;
			return phi < index && phi + ir.c[index]! - 1 > value;
		}
		const restores = slots.restores[ir.a[index]! >>> Suspension.kindBits]!;
		return restores.length > 0 && restores[0]! < index && restores.at(-1)! > value;
	};

	work.visits += ir.blocks;
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (passesValues(ir.op[last]!) && passesBack(-1, last)) pass(last);
	}
	while (listed > 0) {
		let word = first;
		first = list.length;
		for (; listed > 0 && word < list.length; word++) {
			work.visits++;
			// What this word lists behind the operation at hand waits for the next round.
			let ahead = -1;
			for (let bits; (bits = list[word]! & ahead) !== 0;) {
				const bit = 31 - Math.clz32(bits & -bits);
				ahead = -2 << bit;
				list[word]! &= ~(1 << bit);
				listed--;
				const index = 32 * word + bit;
				work.visits++;
				if (passesValues(ir.op[index]!)) {
					pass(index);
					continue;
				}
				const kinds = kindsOf(ir, index, indices.phis, slots, types, speculate);
				if ((kinds & ~types[index]!) === 0) continue;
				types[index]! |= kinds;
				const { userStart, users } = indices.uses;
				const end = userStart[index + 1]!;
				work.visits += end - userStart[index]!;
				for (let entry = userStart[index]!; entry < end; entry++) {
					const user = users[entry]!;
					// A jump passes all its values at its own turn, unless one comes back before it.
					if (passesValues(ir.op[user]!) && passesBack(index, user)) pass(user);
					else if (passesValues(ir.op[user]!) || readsKinds(ir, user)) revisit(user);
				}
			}
		}
	}
}

/**
 * The Numbers worth speculating to stay int32: integral constants in range other
 * than -0, and `+`, `-`, `*`, `%`, negation, ToNumber and phis over such values.
 * Starting from every candidate and removing the ones with another input keeps loop
 * counters and accumulators int32 unless something else flows in. The bitwise
 * operators and `~` stay candidates whatever their operands, since ToInt32 makes any
 * Number result int32; only `>>>` can leave the range, and a BigInt result leaves
 * the speculative code. Unlike `Type`, this is a speculation: code generation checks
 * every result for overflow, -0 and NaN and leaves the speculative code when one
 * occurs.
 */
export function inferInt32(
	ir: FamilyIr,
	indices: Indices,
	alloc: Allocator = fresh,
): Uint8Array {
	const int32 = alloc.uint8(ir.length);
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.Number) {
			const value = ir.constants[ir.a[index]!]!;
			int32[index] = (value | 0) === value && !Object.is(value, -0) ? 1 : 0;
		} else if (needsInt32Inputs(op) || op === Op.BitNot || isBitwise(op))
			int32[index] = 1;
	}
	const { phiStart, phiValues } = indices.phis;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (int32[index] === 0 || !needsInt32Inputs(op)) continue;
		if (op === Op.Phi) {
			for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
				if (int32[phiValues[entry]!] === 0) int32[index] = 0;
		} else if (int32[ir.a[index]!] === 0) int32[index] = 0;
		else if (op !== Op.Neg && op !== Op.ToNumber && int32[ir.b[index]!] === 0)
			int32[index] = 0;
	}
	// Definitions come before their uses except over a jump back, so only a loop's phi can
	// have read an input that was removed after it. Each value is removed once, so what
	// follows looks at each use at most once.
	const removed: Array<number> = [];
	const remove = (value: number) => {
		if (int32[value] === 0) return;
		int32[value] = 0;
		removed.push(value);
	};
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump || ir.a[last]! > block) continue;
		const phi = ir.blockStart[ir.a[last]!]!;
		for (let passed = 0; passed < ir.c[last]!; passed++)
			if (int32[ir.operands[ir.b[last]! + passed]!] === 0) remove(phi + passed);
	}
	if (removed.length === 0) return int32;
	const { userStart, users } = indices.uses;
	for (let value = removed.pop(); value !== undefined; value = removed.pop()) {
		for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++) {
			const user = users[entry]!;
			if (needsInt32Inputs(ir.op[user]!)) remove(user);
			else if (ir.op[user] === Op.Jump) {
				const phi = ir.blockStart[ir.a[user]!]!;
				for (let passed = 0; passed < ir.c[user]!; passed++)
					if (ir.operands[ir.b[user]! + passed] === value) remove(phi + passed);
			}
		}
	}
	return int32;
}

/** Whether a result of `op` can only be speculated int32 when every input is. */
function needsInt32Inputs(op: number): boolean {
	switch (op) {
		case Op.Add:
		case Op.Sub:
		case Op.Mul:
		case Op.Mod:
		case Op.Neg:
		case Op.ToNumber:
		case Op.Phi:
			return true;
		default:
			return false;
	}
}

/** The exits a speculated int32 operation may need, as bits of `Int32Facts.hazards`. */
export const Hazard = {
	/** The exact result can leave the int32 range. */
	overflow: 1,
	/** The result can be -0. For `%`, set whenever the dividend can be negative. */
	negativeZero: 2,
	/** A `%` divisor can be zero, making the result NaN. */
	zeroDivisor: 4,
	/** An operand of a bitwise operator can convert to a BigInt, making the result one. */
	bigint: 8,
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
export function analyzeInt32(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	int32: Uint8Array,
	alloc: Allocator = fresh,
): Int32Facts {
	const count = ir.length;
	const hazards = alloc.uint8(count);
	const nonNegative = alloc.uint8(count);
	// Constants keep their own bounds; anything else needs the analysis.
	const tracked: Array<number> = [];
	let operations = 0;
	for (let index = 0; index < count; index++) {
		if (int32[index] === 0) continue;
		tracked.push(index);
		if (ir.op[index] !== Op.Number) operations++;
		else if (ir.constants[ir.a[index]!]! >= 0) nonNegative[index] = 1;
	}
	if (operations === 0) return { hazards, nonNegative };
	const low = alloc.float64(count).fill(Infinity);
	const high = alloc.float64(count).fill(-Infinity);
	const facts = branchFacts(ir, analysis.predecessors, int32);
	const block = analysis.blockOf;
	const tree = facts.size > 0 ? analysis.dominators : undefined;
	const { phiStart, phiValues, phiJumps } = analysis.phis;

	// `bounds` and `exact` leave their result here instead of allocating a pair per call.
	let boundMin = 0;
	let boundMax = 0;
	/** The bounds of `value` where operation `at` reads it; empty when low > high. */
	const bounds = (value: number, at: number) => {
		let min = low[value]!;
		let max = high[value]!;
		const list = facts.get(value);
		if (list !== undefined && min <= max) {
			for (const fact of list) {
				const otherMin = low[fact.other]!;
				const otherMax = high[fact.other]!;
				if (otherMin > otherMax || !dominates(tree!, fact.block, block[at]!)) continue;
				if (fact.relation === Relation.less) max = Math.min(max, otherMax - 1);
				else if (fact.relation === Relation.lessEqual) max = Math.min(max, otherMax);
				else if (fact.relation === Relation.greater) min = Math.max(min, otherMin + 1);
				else if (fact.relation === Relation.greaterEqual) min = Math.max(min, otherMin);
				else {
					min = Math.max(min, otherMin);
					max = Math.min(max, otherMax);
				}
			}
		}
		boundMin = min;
		boundMax = max;
	};

	/**
	 * `bounds`, except that a bitwise operator converts an operand that is not
	 * speculated int32 with ToInt32, which may give any int32.
	 */
	const operandBounds = (value: number, at: number) => {
		if (int32[value] === 0 && (isBitwise(ir.op[at]!) || ir.op[at] === Op.BitNot)) {
			boundMin = INT32_MIN;
			boundMax = INT32_MAX;
		} else bounds(value, at);
	};

	let exactMin = 0;
	let exactMax = 0;
	/** The exact bounds of operation `index` from its operands, before clamping. */
	const exact = (index: number) => {
		const op = ir.op[index]!;
		exactMin = Infinity;
		exactMax = -Infinity;
		if (op === Op.Number) {
			exactMin = exactMax = ir.constants[ir.a[index]!]!;
			return;
		}
		if (op === Op.Phi) {
			for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++) {
				bounds(phiValues[entry]!, phiJumps[entry]!);
				if (boundMin > boundMax) continue;
				exactMin = Math.min(exactMin, boundMin);
				exactMax = Math.max(exactMax, boundMax);
			}
			return;
		}
		operandBounds(ir.a[index]!, index);
		const aMin = boundMin;
		const aMax = boundMax;
		if (aMin > aMax) return;
		if (op === Op.ToNumber) {
			exactMin = aMin;
			exactMax = aMax;
			return;
		}
		if (op === Op.Neg) {
			exactMin = -aMax;
			exactMax = -aMin;
			return;
		}
		if (op === Op.BitNot) {
			exactMin = -aMax - 1;
			exactMax = -aMin - 1;
			return;
		}
		operandBounds(ir.b[index]!, index);
		const bMin = boundMin;
		const bMax = boundMax;
		if (bMin > bMax) return;
		if (isBitwise(op)) {
			bitwiseBounds(op, aMin, aMax, bMin, bMax);
			exactMin = bitwiseMin;
			exactMax = bitwiseMax;
			return;
		}
		switch (op) {
			case Op.Add:
				exactMin = aMin + bMin;
				exactMax = aMax + bMax;
				return;
			case Op.Sub:
				exactMin = aMin - bMax;
				exactMax = aMax - bMin;
				return;
			case Op.Mul: {
				const p1 = aMin * bMin;
				const p2 = aMin * bMax;
				const p3 = aMax * bMin;
				const p4 = aMax * bMax;
				exactMin = Math.min(p1, p2, p3, p4);
				exactMax = Math.max(p1, p2, p3, p4);
				return;
			}
			default: {
				// The magnitude stays below the divisor's and the dividend's; the sign
				// follows the dividend. A zero divisor exits instead.
				const limit = Math.max(Math.abs(bMin), Math.abs(bMax)) - 1;
				if (limit < 0) return;
				exactMin = aMin >= 0 ? 0 : Math.max(aMin, -limit);
				exactMax = aMax <= 0 ? 0 : Math.min(aMax, limit);
			}
		}
	};

	/** `exact`, clamped to the int32 range; empty when nothing is left. */
	const clamped = (index: number) => {
		exact(index);
		exactMin = Math.max(exactMin, INT32_MIN);
		exactMax = Math.min(exactMax, INT32_MAX);
		if (exactMin > exactMax) {
			exactMin = Infinity;
			exactMax = -Infinity;
		}
	};

	const growth = alloc.uint8(count);
	for (let changed = true; changed;) {
		changed = false;
		for (const index of tracked) {
			clamped(index);
			if (exactMin > exactMax) continue;
			let nextMin = Math.min(exactMin, low[index]!);
			let nextMax = Math.max(exactMax, high[index]!);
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
	// Constants hold their own value already.
	for (let round = 0; round < 2; round++) {
		for (const index of tracked) {
			if (ir.op[index] === Op.Number) continue;
			clamped(index);
			low[index] = exactMin;
			high[index] = exactMax;
		}
	}

	for (const index of tracked) {
		if (low[index]! >= 0) nonNegative[index] = 1;
		const op = ir.op[index]!;
		if (op === Op.Number || op === Op.Phi || op === Op.ToNumber) continue;
		operandBounds(ir.a[index]!, index);
		const aMin = boundMin;
		const aMax = boundMax;
		let bMin = 0;
		let bMax = 0;
		if (op !== Op.Neg && op !== Op.BitNot) {
			operandBounds(ir.b[index]!, index);
			bMin = boundMin;
			bMax = boundMax;
		}
		// An operand without int32 values means the speculative code never gets here:
		// the operand's own operation exits, or a branch rules the block out. An empty
		// result from int32 operands is different: no int32 result exists, as for a
		// zero divisor, so the operation always exits and still needs that exit.
		if (aMin > aMax || bMin > bMax) continue;
		exact(index);
		if (exactMin < INT32_MIN || exactMax > INT32_MAX) hazards[index]! |= Hazard.overflow;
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

let bitwiseMin = 0;
let bitwiseMax = 0;
/**
 * Bounds on a bitwise operator's result from int32 bounds on its operands, left in
 * `bitwiseMin` and `bitwiseMax`. Only `>>>` can exceed the int32 range: by a count
 * that may be 0 modulo 32, a negative operand stays as large as 2^32 - 1.
 */
function bitwiseBounds(
	op: number,
	aMin: number,
	aMax: number,
	bMin: number,
	bMax: number,
): void {
	const count = bMin === bMax ? bMin & 31 : -1;
	bitwiseMin = INT32_MIN;
	bitwiseMax = INT32_MAX;
	switch (op) {
		case Op.BitAnd:
			// A non-negative side clears the sign and bounds the result.
			if (aMin >= 0 || bMin >= 0) {
				bitwiseMin = 0;
				bitwiseMax = Math.min(aMin >= 0 ? aMax : INT32_MAX, bMin >= 0 ? bMax : INT32_MAX);
			}
			return;
		case Op.BitOr:
		case Op.BitXor:
			if (aMin >= 0 && bMin >= 0) {
				bitwiseMin = op === Op.BitOr ? Math.max(aMin, bMin) : 0;
				bitwiseMax = 2 ** bitLength(Math.max(aMax, bMax)) - 1;
			}
			return;
		case Op.ShiftLeft:
			if (
				count >= 0 &&
				aMin * 2 ** count >= INT32_MIN &&
				aMax * 2 ** count <= INT32_MAX
			) {
				bitwiseMin = aMin * 2 ** count;
				bitwiseMax = aMax * 2 ** count;
			}
			return;
		case Op.ShiftRight:
			if (count >= 0) {
				bitwiseMin = Math.floor(aMin / 2 ** count);
				bitwiseMax = Math.floor(aMax / 2 ** count);
			} else {
				bitwiseMin = Math.min(aMin, 0);
				bitwiseMax = Math.max(aMax, 0);
			}
			return;
		default:
			if (aMin >= 0) {
				bitwiseMin = count >= 0 ? Math.floor(aMin / 2 ** count) : 0;
				bitwiseMax = count >= 0 ? Math.floor(aMax / 2 ** count) : aMax;
			} else {
				bitwiseMin = 0;
				bitwiseMax = count > 0 ? 2 ** (32 - count) - 1 : 2 ** 32 - 1;
			}
	}
}

/** The number of bits a non-negative int32 needs. */
function bitLength(value: number): number {
	return 32 - Math.clz32(value);
}

/** What a comparison proves about one value against another. */
export const Relation = {
	less: 0,
	lessEqual: 1,
	greater: 2,
	greaterEqual: 3,
	equal: 4,
} as const;
export type Relation = (typeof Relation)[keyof typeof Relation];

interface BranchFact {
	/** The fact holds in the blocks this block dominates. */
	readonly block: number;
	readonly relation: Relation;
	readonly other: number;
}

/** Per relation: what it says about the other operand. */
export const mirrored: ReadonlyArray<Relation> = [
	Relation.greater,
	Relation.greaterEqual,
	Relation.less,
	Relation.lessEqual,
	Relation.equal,
];

/** What each branch on an int32 comparison says about its operands, per value. */
function branchFacts(
	ir: FamilyIr,
	{ predecessorStart }: PredecessorIndex,
	int32: Uint8Array,
): Map<number, Array<BranchFact>> {
	const facts = new Map<number, Array<BranchFact>>();
	const add = (
		target: number,
		left: number,
		right: number,
		relation: Relation | undefined,
	) => {
		if (
			relation === undefined ||
			predecessorStart[target + 1]! - predecessorStart[target]! !== 1
		)
			return;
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

/**
 * What comparison `op` proves about its left operand against the right one when it holds
 * and when it fails, for operands that are not NaN.
 */
export function relations(op: number): [Relation | undefined, Relation | undefined] {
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

function returnedKinds(ir: FamilyIr, call: number): number {
	const callee = ir.callees[ir.a[call]!]!;
	return (callee.kind === "symbol" ? callee.returns : undefined) ?? ANY;
}

/**
 * Whether code that assumes the speculative types needs another version to leave for
 * when operation `index` turns out to give something else.
 */
export function speculatesResult(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index];
	if (op === Op.MathCall) return true;
	if (!isGuardedCall(op!)) return false;
	const callee = ir.callees[ir.a[index]!]!;
	return callee.kind === "symbol" && callee.returns !== undefined;
}

/** Whether any result of a family is a guess, so that its two kinds of types can differ. */
export function guessesResults(ir: FamilyIr): boolean {
	if (ir.op.includes(Op.MathCall)) return true;
	return (
		ir.callees.some(
			(callee) => callee.kind === "symbol" && callee.returns !== undefined,
		) && ir.op.some((_, index) => speculatesResult(ir, index))
	);
}

const NO_TYPES = new Uint8Array();

/** Whether the kinds of a value depend on those of the values its operation reads. */
function readsKinds(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	switch (op) {
		case Op.Phi:
		case Op.Neg:
		case Op.BitNot:
			return true;
		case Op.Runtime: {
			const { name } = RUNTIME[ir.a[index]!]!;
			return name === "toNumeric" || name === "numericUpdate";
		}
		default:
			return isBinary(op) && !isComparison(op) && op !== Op.ShiftRightUnsigned;
	}
}

/** The kinds of a value when its operation decides them whatever it reads. */
export function kindsByOperation(ir: FamilyIr, index: number): number | undefined {
	return readsKinds(ir, index) ? undefined : typeOf(ir, index, NO_TYPES, false);
}

/** The kinds of the value that an operation other than a phi or `Restore` makes of `types`. */
export function typeOf(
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
		case Op.Resume:
		case Op.ResumeMode:
		case Op.CodeUnit:
			return NUMBER;
		case Op.Boolean:
		case Op.Not:
		case Op.Resuming:
		case Op.IsEmpty:
		case Op.IsNullish:
		case Op.Lt:
		case Op.Le:
		case Op.Gt:
		case Op.Ge:
		case Op.Eq:
		case Op.Ne:
		case Op.StrictEq:
		case Op.StrictNe:
		case Op.UnitEq:
		case Op.UnitNe:
		case Op.IsCallee:
			return Type.boolean;
		case Op.Undefined:
		case Op.ModuleInitialize:
		case Op.ModuleAssign:
			return Type.undefined;
		case Op.Null:
			return Type.null;
		case Op.Array:
		case Op.Object:
		case Op.Closure:
		case Op.Rest:
		case Op.FunctionValue:
			return Type.object;
		case Op.String:
		case Op.ToString:
			return Type.string;
		case Op.Runtime: {
			const name = RUNTIME[ir.a[index]!]!.name;
			if (name === "toNumeric") {
				const input = types[ir.operands[ir.b[index]!]!]!;
				return (
					((input & (NOT_NUMERIC_BIGINT | Type.object)) !== 0 ? NUMBER : 0) |
					((input & (Type.bigint | Type.object)) !== 0 ? Type.bigint : 0)
				);
			}
			if (name === "numericUpdate")
				return types[ir.operands[ir.b[index]!]!]! & (NUMBER | Type.bigint);
			return RUNTIME_TYPES[name];
		}
		case Op.Neg:
		case Op.BitNot:
			return (left & ~NOT_NUMERIC_BIGINT) === 0 ? NUMBER : NUMBER | Type.bigint;
		case Op.ShiftRightUnsigned:
			return NUMBER;
		case Op.TypeOf:
			return Type.string;
		case Op.Add:
			if ((left & ~NUMBER_LIKE) === 0 && (right & ~NUMBER_LIKE) === 0) return NUMBER;
			// A string on either side makes `+` concatenate whatever the other converts to.
			if (left === Type.string || right === Type.string) return Type.string;
			return NUMBER | Type.string | Type.bigint;
		case Op.Sub:
		case Op.Mul:
		case Op.Div:
		case Op.Mod:
		case Op.Pow:
		case Op.BitAnd:
		case Op.BitOr:
		case Op.BitXor:
		case Op.ShiftLeft:
		case Op.ShiftRight:
			// A Number on either side makes a BigInt on the other throw instead.
			return (left & ~NOT_NUMERIC_BIGINT) === 0 || (right & ~NOT_NUMERIC_BIGINT) === 0
				? NUMBER
				: NUMBER | Type.bigint;
		case Op.MathCall:
			return speculate ? NUMBER : ANY;
		case Op.Call:
			return returnedKinds(ir, index);
		case Op.Param:
			return ir.signature?.parameters[ir.a[index]!] ?? ANY;
		case Op.Element: {
			const producer = ir.a[index]!;
			if (ir.op[producer] !== Op.Call) return ANY;
			const callee = ir.callees[ir.a[producer]!]!;
			return (callee.kind === "symbol" && callee.fields?.[ir.b[index]!]) || ANY;
		}
		case Op.GuardedCallValue:
		case Op.GuardedCallMethod:
			return speculate ? returnedKinds(ir, index) : ANY;
		case Op.GetNamed:
			return ir.c[index] === 0 || (isGuardedCall(ir.op[ir.a[index]!]!) && !speculate)
				? ANY
				: ir.c[index]!;
		default:
			return ANY;
	}
}
