import { int32Of } from "./abi.ts";
import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { builtinOf, BUILTINS } from "./builtins.ts";
import { dominates } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import { opcodeResultKinds } from "./effects.ts";
import { blocksWithoutGuesses } from "./granted-tests.ts";
import {
	CalleeTest,
	captureKinds,
	cellKinds,
	contextReadKinds,
	countOf,
	FamilyFlag,
	GuessedNumber,
	hasFamilyFlag,
	hasLoop,
	isBinary,
	keepsBigInt,
	isBitwise,
	isComparison,
	isConstant,
	isGuardedCall,
	lacksFamilyFlag,
	leavesFields,
	Op,
	READ_CONTEXT,
	savedOperands,
	savedValue,
	Suspension,
	STRING_VIEW,
} from "./ir.ts";
import type { FamilyIr, PhiIndex, SavedOperands } from "./ir.ts";
import {
	numeric,
	runtime,
	runtimeResultRule,
	sameNumeric,
} from "./runtime-operations.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";
import {
	ANY,
	NO_INT32,
	NULLISH,
	PRIMITIVE,
	Type,
	TYPEOF_ANSWERS,
} from "./value-types.ts";
import {
	canLoadCharCodeAt,
	expectedRange,
	expectedStore,
	givesUnit,
	mayReadPastEnd,
	outlivesLook,
	readsKeptString,
	storesBits,
} from "./views.ts";

const NUMBER = Type.number;
const ARRAY_LOOP = runtime("arrayLoop");
/** Primitives whose ToNumeric is a Number and never runs code. */
const NUMBER_LIKE = Type.number | Type.boolean | Type.undefined | Type.null;
/** Operands whose ToNumeric cannot produce a BigInt. */
const NOT_NUMERIC_BIGINT = NUMBER_LIKE | Type.string;

/** The kinds of every value, with what it takes to go on after a rewrite. */
export interface SolvedTypes {
	/**
	 * What one pass in order makes of them while it knows nothing of the values that a loop
	 * or a suspension brings back. That follows from each operation and those before it alone.
	 */
	readonly first: Uint8Array;
	/**
	 * The kinds that hold, which are `first` if nothing that is brought back widens those.
	 * Undefined when that has still to be found out.
	 */
	readonly kinds: Uint8Array | undefined;
	/** The operations evaluated again to get from one to the other. */
	readonly revisits: number;
	/**
	 * The operations that a rewrite changed since `first` was right. It may be wrong for those,
	 * for phis and restored slots, and for what reads any of them. Undefined when it is right.
	 */
	readonly changed: Int32Array | undefined;
	/**
	 * The operations that read a value whose kinds some branch tests, increasing. A rewrite can
	 * add or remove such a branch, or move one of these to another block, and what `first` says
	 * of them then changes although they read what they did. Phis and restored slots are left
	 * out, as above, and once something changed, these are among that.
	 */
	readonly tested: Int32Array;
}

/**
 * Forward type inference over SSA to a fixed point. Phis start empty and only
 * widen, so loop-carried values keep the narrowest type every definition allows.
 *
 * These are the kinds of a value anywhere. An operation gets those of its operands as they are
 * in its own block, a phi those that its input has at the jump, and a restored slot those that
 * the saved value has where it is saved, by what `Proofs` says. That doesn't depend on any
 * kinds, so it leaves the solve monotone.
 *
 * With `speculate`, a `MathCall` is typed Number and a guarded call what its callee
 * returns: code generation leaves the speculative code when a fallback call returned
 * anything else. Without it, the fallback's result may be any value. A phi then takes nothing
 * from the blocks that only code without guesses gets to, and a restored slot has its types
 * without guesses.
 *
 * One pass in order gives most values their final types, since a definition comes before
 * its uses. Only a phi can receive a value from further on, and a restored slot one that
 * its suspension saves further on. From those `widen` follows the values that change.
 *
 * `left` is what a rewrite left of an earlier solve. The pass then evaluates what changed and
 * what that reaches. The result is that of a solve from nothing, so nobody can tell from the
 * types or from what they took from a quota which of the two it was. Widening starts over for
 * that reason: which types an addition goes through depends on what widens around it.
 *
 * Whoever needs the types gets the narrowest ones, however long that takes. A caller that
 * could do without them passes the `revisits` that pay for what `widen` evaluates. When
 * those run out, `assumeAny` gives types that hold all the same, but say less.
 *
 * Passes read types from their `FamilyAnalysis`, which keeps the two answers apart
 * and solves each at most once per revision.
 */
export function solveTypes(
	ir: FamilyIr,
	indices: Indices,
	speculate: boolean,
	alloc: Allocator,
	work: SolverWork,
	revisits?: OptionalRevisits,
	left?: SolvedTypes,
	/** With `speculate`, of a function that suspends: the types without. */
	settled?: Uint8Array,
): SolvedTypes {
	const first = alloc.uint8(ir.length);
	work.bytes += first.byteLength;
	const saved = savedSlots(ir, settled);
	const places = Places.of(ir, indices, work, speculate);
	if (left === undefined) {
		const { phis } = indices;
		for (let index = 0; index < ir.length; index++)
			first[index] = kindsOf(ir, index, phis, saved, first, speculate, places);
		work.visits += phis.phiValues.length;
		work.visits += saved === undefined ? ir.length : 2 * ir.length;
	} else {
		first.set(left.first);
		work.visits += words(first);
		if (left.changed !== undefined)
			follow(ir, indices, saved, first, left.changed, speculate, places, alloc, work);
	}
	// An answer that was right as it is keeps its list, as nothing was evaluated for another.
	const tested =
		left !== undefined && left.changed === undefined
			? left.tested
			: (places?.takeReaders() ?? NO_OPERATIONS);
	// Without a jump back or a suspension, every value comes before what takes it.
	if (saved === undefined && !hasLoop(ir))
		return { first, kinds: first, revisits: 0, changed: undefined, tested };
	const { types, unsettled } = widen(
		ir,
		indices,
		saved,
		first,
		speculate,
		places,
		alloc,
		work,
		revisits,
	);
	if (unsettled.length > 0) {
		work.finished = false;
		const before = work.visits;
		assumeAny(ir, indices, saved, types, speculate, places, alloc, work, unsettled);
		work.safety = work.visits - before;
	}
	return { first, kinds: types, revisits: work.revisits, changed: undefined, tested };
}

const NO_OPERATIONS = new Int32Array();

/**
 * The kinds that values have where they are read, for a family in which a branch tests any or
 * keeps speculative code away from some blocks.
 */
class Places {
	readonly #ir: FamilyIr;
	readonly #analysis: Indices;
	readonly #proofs: Proofs;
	readonly #work: SolverWork;
	/** Per block: whether speculative code never gets there, by not being 0. */
	readonly #skipped: Int32Array | undefined;
	/** Most tested values are never read for their kinds, so these are only asked for then. */
	#blockOf: Int32Array | undefined;
	#tree: DominatorTree | undefined;
	/** What asked about a tested value, but for phis and restored slots, in the order it did. */
	#readers: Array<number> | undefined = [];

	private constructor(
		ir: FamilyIr,
		analysis: Indices,
		work: SolverWork,
		proofs: Proofs,
		skipped: Int32Array | undefined,
	) {
		this.#ir = ir;
		this.#analysis = analysis;
		this.#proofs = proofs;
		this.#work = work;
		this.#skipped = skipped;
	}

	/** Undefined when every value has the same kinds everywhere. */
	static of(
		ir: FamilyIr,
		analysis: Indices,
		work: SolverWork,
		speculate: boolean,
	): Places | undefined {
		const { proofs } = analysis;
		const skipped = speculate ? blocksWithoutGuesses(ir, analysis) : undefined;
		return proofs.testsKinds || skipped !== undefined
			? new Places(ir, analysis, work, proofs, skipped)
			: undefined;
	}

	/** `kindsWhere`, which leaves out the call when every value has the same kinds everywhere. */
	kindsAt(types: Uint8Array, value: number, reader: number): number {
		// Other readers there would have to be evaluated again when a rewrite moves the blocks.
		if (this.#skipped !== undefined && this.#ir.op[reader] === Op.Jump) {
			const block = (this.#blockOf ??= this.#analysis.blockOf)[reader]!;
			if (this.#skipped[block] !== 0) return 0;
		}
		const { factStart, factBlocks, factKinds } = this.#proofs;
		let kinds = types[value]!;
		const end = factStart[value + 1]!;
		let isTested = false;
		for (let fact = factStart[value]!; fact < end; fact++) {
			const left = factKinds[fact]!;
			this.#work.visits++;
			if (left === ANY) continue;
			isTested = true;
			if ((kinds & ~left) === 0) continue;
			const block = (this.#blockOf ??= this.#analysis.blockOf)[reader]!;
			const tree = (this.#tree ??= this.#analysis.dominators);
			if (dominates(tree, factBlocks[fact]!, block)) kinds &= left;
		}
		const readers = this.#readers;
		if (isTested && readers !== undefined && readsKinds(this.#ir, reader))
			if (readers.at(-1) !== reader) readers.push(reader);
		return kinds;
	}

	/** Calls `visit` for each value that some branch tests for its kinds. */
	forEachTested(visit: (value: number) => void): void {
		const { factKinds, factValues } = this.#proofs;
		let last = -1;
		this.#work.visits += factKinds.length;
		for (let fact = 0; fact < factKinds.length; fact++) {
			if (factKinds[fact] === ANY || factValues[fact] === last) continue;
			last = factValues[fact]!;
			visit(last);
		}
	}

	/** Ends the list of who read a tested value, which one evaluation in order fills. */
	takeReaders(): Int32Array {
		const readers = Int32Array.from(this.#readers!);
		this.#readers = undefined;
		return readers;
	}
}

/**
 * Evaluates again what the operations `changed` may have changed in `types`, which one pass in
 * order gave before that. Phis and restored slots are always among those: which of their
 * inputs come from further on can differ after any rewrite, and there are few.
 */
function follow(
	ir: FamilyIr,
	indices: Indices,
	saved: SavedSlots | undefined,
	types: Uint8Array,
	changed: Int32Array,
	speculate: boolean,
	places: Places | undefined,
	alloc: Allocator,
	work: SolverWork,
): void {
	const list = new OperationList(ir.length, alloc);
	work.bytes += list.bytes;
	if (!lacksFamilyFlag(ir, FamilyFlag.phis)) {
		work.visits += ir.blocks;
		for (let block = 0; block < ir.blocks; block++)
			for (let phi = ir.blockStart[block]!; ir.op[phi] === Op.Phi; phi++) list.add(phi);
	}
	if (saved !== undefined) {
		work.visits += ir.length;
		for (let index = 0; index < ir.length; index++)
			if (ir.op[index] === Op.Restore) list.add(index);
	}
	for (const index of changed) {
		const { userStart, users } = indices.uses;
		list.add(index);
		// A guess goes by which operation makes an operand, and by what a constructor is read
		// from, so another operation changes it without changing any kinds.
		for (let entry = userStart[index]!; entry < userStart[index + 1]!; entry++) {
			const user = users[entry]!;
			list.add(user);
			if (ir.op[user] !== Op.Runtime) continue;
			for (let next = userStart[user]!; next < userStart[user + 1]!; next++)
				list.add(users[next]!);
		}
	}
	// `changed` has the readers of what was tested before the rewrite.
	places?.forEachTested((value) => {
		const { userStart, users } = indices.uses;
		work.visits += userStart[value + 1]! - userStart[value]!;
		for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++)
			if (readsKinds(ir, users[entry]!)) list.add(users[entry]!);
	});
	const { phis } = indices;
	// Whatever reads a value or takes it here comes after it, so one round gets to all of it.
	for (let index = list.next(0); index >= 0; index = list.next(index + 1)) {
		work.visits++;
		if (ir.op[index] === Op.Phi)
			work.visits += phis.phiStart[index + 1]! - phis.phiStart[index]!;
		const kinds = kindsOf(ir, index, phis, saved, types, speculate, places);
		if (kinds === types[index]) continue;
		types[index] = kinds;
		const { userStart, users } = indices.uses;
		work.visits += userStart[index + 1]! - userStart[index]!;
		for (let entry = userStart[index]!; entry < userStart[index + 1]!; entry++)
			if (readsKinds(ir, users[entry]!)) list.add(users[entry]!);
	}
	work.visits += list.visits;
}

/**
 * What a solve cost: the operations and blocks it looked at, the edges it followed, what it
 * put on its list and the words of its columns that it cleared and read, and their bytes.
 */
export interface SolverWork {
	visits: number;
	/** The visits that took back what was assumed, once the revisits had run out. */
	safety: number;
	/** The operations evaluated again, which is what a quota pays for. */
	revisits: number;
	/** What it would have taken from a quota that has as much, when it went on without. */
	needed: number;
	bytes: number;
	/** Whether the answer is the narrowest, or its revisits ran out before that. */
	finished: boolean;
}

export function noWork(): SolverWork {
	return { visits: 0, safety: 0, revisits: 0, needed: 0, bytes: 0, finished: true };
}

/**
 * What type inference asks of a family's analysis: `uses` and `takers` only when a type widens
 * or after a rewrite, and the last two only when a branch tests the kinds of a value.
 */
type Indices = Pick<
	FamilyAnalysis,
	"phis" | "uses" | "takers" | "proofs" | "blockOf" | "dominators" | "predecessors"
>;

/**
 * The kinds of the value of operation `index`, given the `types` of what it reads. A phi and a
 * restored slot leave out what they take from further on, which `forEachLate` gives.
 */
function kindsOf(
	ir: FamilyIr,
	index: number,
	{ phiStart, phiValues, phiJumps }: PhiIndex,
	saved: SavedSlots | undefined,
	types: Uint8Array,
	speculate: boolean,
	places: Places | undefined,
): number {
	const op = ir.op[index];
	if (op === Op.Phi) {
		let kinds = 0;
		for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++) {
			const value = phiValues[entry]!;
			if (value < index) kinds |= kindsWhere(places, types, value, phiJumps[entry]!);
		}
		return kinds;
	}
	if (op === Op.Restore) {
		if (saved!.settled !== undefined) return saved!.settled[index]!;
		const value = savedValue(ir, saved!.operands, index);
		return value < index
			? kindsWhere(places, types, value, saved!.suspends[ir.c[index]!]!)
			: 0;
	}
	return typeOf(ir, index, types, speculate, places);
}

/**
 * Calls `visit` for each value that a jump back passes to a phi, with that jump. One pass in
 * order meets the value first when it comes before the phi, as a constant from outside the
 * loop does.
 */
function forEachJumpBack(
	ir: FamilyIr,
	visit: (value: number, phi: number, jump: number) => void,
): void {
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump || ir.a[last]! > block) continue;
		const phi = ir.blockStart[ir.a[last]!]!;
		for (let entry = 0; entry < ir.c[last]!; entry++)
			visit(ir.operands[ir.b[last]! + entry]!, phi + entry, last);
	}
}

/**
 * Calls `visit` for each value that a phi or a restored slot may take from further on, with
 * the jump that passes it or the suspension that saves it. Without those, one pass in order
 * settles everything.
 */
function forEachLate(
	ir: FamilyIr,
	saved: SavedSlots | undefined,
	work: SolverWork,
	visit: (value: number, taker: number, giver: number) => void,
): void {
	work.visits += ir.blocks;
	forEachJumpBack(ir, (value, phi, jump) => {
		work.visits++;
		visit(value, phi, jump);
	});
	if (saved === undefined) return;
	work.visits += ir.length;
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Restore)
			visit(savedValue(ir, saved.operands, index), index, saved.suspends[ir.c[index]!]!);
}

/**
 * Makes the types hold that a solve left too narrow. Only what the `unsettled` operations
 * reach can still widen. Of that, what takes a value from further on may be anything, and
 * with that known, one evaluation in order widens the rest enough.
 */
function assumeAny(
	ir: FamilyIr,
	indices: Indices,
	saved: SavedSlots | undefined,
	types: Uint8Array,
	speculate: boolean,
	places: Places | undefined,
	alloc: Allocator,
	work: SolverWork,
	unsettled: Array<number>,
): void {
	const reached = alloc.uint8(ir.length);
	work.bytes += reached.byteLength;
	work.visits += words(reached) + unsettled.length;
	const reach = (index: number) => {
		if (reached[index] === 1) return;
		reached[index] = 1;
		unsettled.push(index);
	};
	for (const index of unsettled) reached[index] = 1;
	const { userStart, users } = indices.uses;
	const { takerStart, takers } = indices.takers;
	for (const index of unsettled) {
		for (let entry = userStart[index]!; entry < userStart[index + 1]!; entry++)
			if (readsKinds(ir, users[entry]!)) reach(users[entry]!);
		for (let entry = takerStart[index]!; entry < takerStart[index + 1]!; entry++)
			reach(takers[entry]!);
		work.visits += 1 + userStart[index + 1]! - userStart[index]!;
		work.visits += takerStart[index + 1]! - takerStart[index]!;
	}
	forEachLate(ir, saved, work, (value, taker) => {
		if (value > taker && reached[taker] === 1) types[taker] = ANY;
	});
	const { phis } = indices;
	for (let index = 0; index < ir.length; index++) {
		if (reached[index] === 0) continue;
		types[index]! |= kindsOf(ir, index, phis, saved, types, speculate, places);
		if (ir.op[index] === Op.Phi)
			work.visits += phis.phiStart[index + 1]! - phis.phiStart[index]!;
	}
	work.visits += ir.length;
}

/**
 * What `types` says of `value` where operation `reader` takes it. That is the jump for a phi and
 * the suspension for a restored slot, which nothing that happens after it can change.
 */
function kindsWhere(
	places: Pick<Places, "kindsAt"> | undefined,
	types: Uint8Array,
	value: number,
	reader: number,
): number {
	return places === undefined ? types[value]! : places.kindsAt(types, value, reader);
}

/** By suspension point: the operation that suspends there and where what it saves starts. */
interface SavedSlots {
	readonly suspends: ReadonlyArray<number>;
	readonly operands: SavedOperands;
	/**
	 * When solving with guesses: the types without. A function resumes in the code that relies
	 * on its guesses, whichever code it was in when it suspended.
	 */
	readonly settled: Uint8Array | undefined;
}

function savedSlots(
	ir: FamilyIr,
	settled: Uint8Array | undefined,
): SavedSlots | undefined {
	const operands = savedOperands(ir);
	if (operands === undefined) return undefined;
	const suspends: Array<number> = [];
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Suspend) suspends[ir.a[last]! >>> Suspension.kindBits] = last;
	}
	return { suspends, operands, settled };
}

/** How many words clearing a column takes. */
function words(column: Uint8Array): number {
	return (column.length + 3) >>> 2;
}

/**
 * Operations to look at: a bit for each, so that one is on it once, however often it was
 * put there. Counts what is put on it and the words that it clears and reads.
 */
class OperationList {
	visits: number;
	readonly bytes: number;
	readonly #list: Int32Array;
	/** A bit per word of the list that holds any, so that a round skips the others. */
	readonly #words: Int32Array;

	constructor(operations: number, alloc: Allocator) {
		this.#list = alloc.int32((operations + 31) >>> 5);
		this.#words = alloc.int32((this.#list.length + 31) >>> 5);
		this.visits = this.#list.length + this.#words.length;
		this.bytes = this.#list.byteLength + this.#words.byteLength;
	}

	has(index: number): boolean {
		this.visits++;
		return (this.#list[index >>> 5]! & (1 << index)) !== 0;
	}

	add(index: number): void {
		this.visits++;
		const word = index >>> 5;
		this.#list[word]! |= 1 << index;
		this.#words[word >>> 5]! |= 1 << word;
	}

	/** Takes the first operation from `from` on off the list. Returns -1 without one. */
	next(from: number): number {
		const list = this.#list;
		const words = this.#words;
		let word = from >>> 5;
		let listed = 0;
		if (word < list.length) {
			listed = list[word]! & (-1 << from);
			this.visits++;
		}
		if (listed === 0) {
			let group = ++word >>> 5;
			if (group >= words.length) return -1;
			let filled = words[group]! & (-1 << word);
			this.visits++;
			while (filled === 0) {
				if (++group >= words.length) return -1;
				filled = words[group]!;
				this.visits++;
			}
			word = 32 * group + lowestBit(filled);
			listed = list[word]!;
			this.visits++;
		}
		const bit = lowestBit(listed);
		list[word]! &= ~(1 << bit);
		if (list[word] === 0) words[word >>> 5]! &= ~(1 << word);
		return 32 * word + bit;
	}

	/** `next` behind `index`, or from the start again when only earlier ones are left. */
	after(index: number): number {
		const further = this.next(index + 1);
		return further < 0 ? this.next(0) : further;
	}

	clear(): void {
		this.visits += this.#list.length + this.#words.length;
		this.#list.fill(0);
		this.#words.fill(0);
	}
}

/**
 * Evaluates again what reads a value whose type widened, until nothing does or `revisits`
 * can't pay for the next one. Leaves `first` as it is and returns the types, with the
 * operations that it didn't get to. They are taken in order and from the start again for a
 * loop, so each value goes through the very types that evaluating every operation in turn
 * would give it. That matters for `+`, whose result can depend on the order in which its
 * operands become known.
 */
function widen(
	ir: FamilyIr,
	indices: Indices,
	saved: SavedSlots | undefined,
	first: Uint8Array,
	speculate: boolean,
	places: Places | undefined,
	alloc: Allocator,
	work: SolverWork,
	revisits: OptionalRevisits | undefined,
): { readonly types: Uint8Array; readonly unsettled: Array<number> } {
	const list = new OperationList(ir.length, alloc);
	/** What a phi or restored slot takes when its turn comes, without reading its other inputs. */
	const arriving = alloc.uint8(ir.length);
	work.bytes += list.bytes + arriving.byteLength;
	work.visits += words(arriving);
	let types = first;
	/** Lists a phi or restored slot when it lacks a type of the value it takes. */
	const take = (value: number, taker: number, giver: number) => {
		const kinds = kindsWhere(places, types, value, giver);
		if ((kinds & ~types[taker]!) === 0) return;
		arriving[taker]! |= kinds;
		list.add(taker);
	};

	const unsettled: Array<number> = [];
	forEachLate(ir, saved, work, take);
	const start = list.next(0);
	if (start >= 0) {
		types = alloc.uint8(ir.length);
		types.set(first);
		work.bytes += types.byteLength;
		work.visits += words(types);
	}
	for (let index = start; index >= 0; index = list.after(index)) {
		if (revisits?.spend() === false) {
			unsettled.push(index);
			for (let left = list.next(0); left >= 0; left = list.next(left + 1))
				unsettled.push(left);
			break;
		}
		work.visits++;
		work.revisits++;
		const taken = arriving[index]!;
		const kinds = taken === 0 ? typeOf(ir, index, types, speculate, places) : taken;
		if ((kinds & ~types[index]!) !== 0) {
			types[index]! |= kinds;
			const { userStart, users } = indices.uses;
			for (let entry = userStart[index]!; entry < userStart[index + 1]!; entry++)
				if (readsKinds(ir, users[entry]!)) list.add(users[entry]!);
			const { takerStart, takers, takerJumps } = indices.takers;
			for (let entry = takerStart[index]!; entry < takerStart[index + 1]!; entry++) {
				const taker = takers[entry]!;
				const jump = takerJumps[entry]!;
				take(index, taker, jump < 0 ? saved!.suspends[ir.c[taker]!]! : jump);
			}
			work.visits += userStart[index + 1]! - userStart[index]!;
			work.visits += takerStart[index + 1]! - takerStart[index]!;
		}
	}
	work.visits += list.visits;
	return { types, unsettled };
}

function lowestBit(bits: number): number {
	return 31 - Math.clz32(bits & -bits);
}

// Answers are read-only but their consumers index by SSA value, so even an empty
// answer needs a zero at every operation. Earlier views can outlive a grown buffer.
let zeroInt32 = new Uint8Array(0);
const zeroInt32Buffers = new WeakSet<ArrayBufferLike>();

function withoutInt32(length: number): Uint8Array {
	if (length > zeroInt32.length) {
		zeroInt32 = new Uint8Array(Math.max(length, 2 * zeroInt32.length));
		zeroInt32Buffers.add(zeroInt32.buffer);
	}
	return zeroInt32.subarray(0, length);
}

/** How an integer is kept in a general register, per value of `inferInt32`. */
export const Integer = {
	/** Not at all. */
	none: 0,
	/** As an int32, or not at all when the bounds don't hold. */
	int32: 1,
	/** As an int64, since it may be past an int32, but never past what a double holds exactly. */
	wide: 2,
} as const;

/**
 * The largest magnitude up to which a double has every integer. The next one is also what a
 * larger result rounds to, as the sums and products of magnitudes do.
 */
const MAX_EXACT = Number.MAX_SAFE_INTEGER;
/** The largest magnitude of a wide value that a phi takes, which bounds what follows from it. */
const MAX_WIDE_PHI = 2 ** 32;
/** How many operations a look at what reads an integer, or at what it is made of, goes over. */
const WIDE_BUDGET = 32;

/**
 * The largest magnitude that an integer can have as far as its operation and operands tell,
 * where `kept` says how each is kept.
 */
function magnitude(
	ir: FamilyIr,
	kept: Uint8Array,
	value: number,
	budget: { left: number },
): number {
	if (--budget.left < 0) return Infinity;
	const op = ir.op[value]!;
	const a = ir.a[value]!;
	const b = ir.b[value]!;
	const constant = (operand: number) =>
		ir.op[operand] === Op.Number ? ir.constants[ir.a[operand]!]! : undefined;
	switch (op) {
		case Op.Number:
			return Math.abs(constant(value)!);
		case Op.Phi:
			return kept[value] === Integer.int32 ? 2 ** 31 : MAX_WIDE_PHI;
		case Op.BitAnd: {
			const mask = constant(b) ?? constant(a) ?? -1;
			return mask >= 0 ? Math.min(mask, 2 ** 31) : 2 ** 31;
		}
		case Op.ShiftRightUnsigned:
			return 2 ** (32 - ((constant(b) ?? 0) & 31));
		case Op.Mod:
			return Math.abs(constant(b) ?? 2 ** 31);
		case Op.Add:
		case Op.Sub:
			return magnitude(ir, kept, a, budget) + magnitude(ir, kept, b, budget);
		case Op.Mul:
			return magnitude(ir, kept, a, budget) * magnitude(ir, kept, b, budget);
	}
	if (op === Op.GuessNumber) return kept[value] === Integer.wide ? 2 ** 32 : 2 ** 31;
	const range = isRead(op) || op === Op.Runtime ? expectedRange(ir, value) : undefined;
	return range === undefined ? 2 ** 31 : Math.max(-range[0], range[1]);
}

/**
 * Whether the exact result of a `+`, `-` or `*` of integers is worth keeping where it leaves
 * the int32 range: all that reads it, through other such operations, takes its low bits or
 * its remainder. `h * 31 + c | 0` needs no doubles then, however often it wraps around.
 */
function widens(
	ir: FamilyIr,
	analysis: Indices,
	kept: Uint8Array,
	index: number,
): boolean {
	const { userStart, users } = analysis.uses;
	const { takerStart } = analysis.takers;
	const budget = { left: WIDE_BUDGET };
	const isTaken = (value: number): boolean => {
		if (takerStart[value] !== takerStart[value + 1]) return false;
		if (!(magnitude(ir, kept, value, { left: WIDE_BUDGET }) <= MAX_EXACT)) return false;
		for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++) {
			if (--budget.left < 0) return false;
			const user = users[entry]!;
			const op = ir.op[user]!;
			if (takesBits(ir, user)) continue;
			if (op === Op.Mod && ir.b[user] !== value) continue;
			if (
				op === Op.Div &&
				ir.a[user] === value &&
				truncatingDivisionShift(ir, analysis, user)
			)
				continue;
			if (isExactArithmetic(op) && isTaken(user)) continue;
			const store = expectedStore(ir, user);
			if (store?.value !== value || !storesBits(store.kind)) return false;
		}
		return true;
	};
	return isExactArithmetic(ir.op[index]!) && isTaken(index);
}

/**
 * Whether a `+`, `-` or `*` of integers may wrap around to an int32: all that reads it takes
 * its low bits, itself or through other such operations. A version with doubles can go on
 * from the wrapped value, which it gets as a uint32. That can be twice as large as the exact
 * result, so the limit is half of what a double has exactly. It is only right to go on with
 * integers, so what those others add to it can't be a fraction that an exit found later.
 */
function wrapsAround(
	ir: FamilyIr,
	analysis: Indices,
	kept: Uint8Array,
	index: number,
): boolean {
	const { userStart, users } = analysis.uses;
	const { takerStart } = analysis.takers;
	const budget = { left: WIDE_BUDGET };
	const isSettled = (value: number) =>
		value < index || isConstant(ir.op[value]!) || takesBits(ir, value);
	const isTaken = (value: number): boolean => {
		if (takerStart[value] !== takerStart[value + 1]) return false;
		if (!(magnitude(ir, kept, value, { left: WIDE_BUDGET }) <= MAX_EXACT / 2))
			return false;
		for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++) {
			if (--budget.left < 0) return false;
			const user = users[entry]!;
			if (takesBits(ir, user)) continue;
			if (!isExactArithmetic(ir.op[user]!) || kept[user] === Integer.none) return false;
			const other = ir.a[user] === value ? ir.b[user]! : ir.a[user]!;
			if ((other !== value && !isSettled(other)) || !isTaken(user)) return false;
		}
		return true;
	};
	return isExactArithmetic(ir.op[index]!) && isTaken(index);
}

/** Whether `op` gives an integer for integers, which a double has as long as it is small enough. */
function isExactArithmetic(op: number): boolean {
	return op === Op.Add || op === Op.Sub || op === Op.Mul;
}

/**
 * Whether a uint32 is compared or names an element, itself or as the phi that takes it. Most
 * of those are lengths and counters, so they are better off as an int32 with an exit.
 */
function isCounted(ir: FamilyIr, analysis: Indices, value: number): boolean {
	const { userStart, users } = analysis.uses;
	const { takerStart, takers } = analysis.takers;
	const counts = (read: number) => {
		for (let entry = userStart[read]!; entry < userStart[read + 1]!; entry++) {
			const user = users[entry]!;
			const op = ir.op[user]!;
			if (isComparison(op) || op === Op.CountsBelow) return true;
			if (
				(op === Op.GetElement || op === Op.SetElement || op === Op.SetElementSloppy) &&
				ir.b[user] === read
			)
				return true;
			if (
				(op === Op.ViewRead ||
					op === Op.ViewWrite ||
					op === Op.PresentRead ||
					op === Op.AccessorCall) &&
				ir.operands[ir.b[user]! + 1] === read
			)
				return true;
		}
		return false;
	};
	if (counts(value)) return true;
	for (let entry = takerStart[value]!; entry < takerStart[value + 1]!; entry++)
		if (counts(takers[entry]!)) return true;
	return false;
}

/** How to keep what a `>>>` or a read of binary data gives, which may be a uint32. */
function uint32Of(ir: FamilyIr, analysis: Indices, index: number, op: number): number {
	if (op === Op.ShiftRightUnsigned) {
		const by = ir.b[index]!;
		const drops = ir.op[by] === Op.Number && (ir.constants[ir.a[by]!]! & 31) !== 0;
		return drops || isReadAsBits(ir, analysis, index) || isCounted(ir, analysis, index)
			? Integer.int32
			: Integer.wide;
	}
	const range = expectedRange(ir, index);
	if (range === undefined) return Integer.none;
	if (range[1] <= INT32_MAX) return Integer.int32;
	if (range[1] !== UINT32_MAX) return Integer.none;
	return isReadAsBits(ir, analysis, index) ? Integer.int32 : Integer.wide;
}

/** Whether a phi can take a wide value: its bounds follow from the operation alone. */
function passesWide(ir: FamilyIr, kept: Uint8Array, value: number): boolean {
	return (
		!isExactArithmetic(ir.op[value]!) &&
		magnitude(ir, kept, value, { left: 1 }) <= MAX_WIDE_PHI
	);
}

/**
 * How to keep the result of an operation that `needsIntegerInputs`, from `kept`, which says
 * that of the others. An input that isn't known yet counts for an int32 with `ahead`.
 */
function integerOf(
	ir: FamilyIr,
	analysis: Indices,
	kept: Uint8Array,
	index: number,
	op: number,
	ahead: boolean,
): number {
	if (op === Op.Phi) {
		const { phiStart, phiValues } = analysis.phis;
		let integer: number = Integer.int32;
		for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++) {
			const value = phiValues[entry]!;
			// The jump back will check a candidate whose inputs are still ahead.
			if (ahead && value >= index && needsIntegerInputs(ir.op[value]!)) continue;
			if (kept[value] === Integer.none) return Integer.none;
			if (kept[value] === Integer.int32) continue;
			if (!passesWide(ir, kept, value)) return Integer.none;
			integer = Integer.wide;
		}
		return integer;
	}
	const left = kept[ir.a[index]!]!;
	if (op === Op.Neg || op === Op.ToNumber)
		return left === Integer.int32 ? left : Integer.none;
	const right = kept[ir.b[index]!]!;
	if (left === Integer.none || right === Integer.none) return Integer.none;
	if (op === Op.Mod)
		return right === Integer.int32
			? Integer.int32
			: ir.op[ir.b[index]!] === Op.Number
				? Integer.wide
				: Integer.none;
	if (left === Integer.int32 && right === Integer.int32) return Integer.int32;
	return widens(ir, analysis, kept, index) ? Integer.wide : Integer.none;
}

/**
 * The Numbers worth speculating to stay int32: integral constants in range other
 * than -0, and `+`, `-`, `*`, `%`, negation, ToNumber and phis over such values.
 * Starting from every candidate and removing the ones with another input keeps loop
 * counters and accumulators int32 unless something else flows in. The bitwise
 * operators and `~` stay candidates whatever their operands, since ToInt32 makes any
 * Number result int32; only `>>>` can leave the range, and a BigInt result leaves
 * the speculative code. So does a read of binary data that gives something else than the
 * integer it was expected to. Unlike `Type`, this is a speculation: code generation checks
 * every result for overflow, -0 and NaN and leaves the speculative code when one
 * occurs.
 *
 * Some are integers that an int32 can't hold, which `Integer.wide` keeps without an exit: a
 * uint32, and what is only used for its low bits or its remainder.
 *
 * Each value that goes after the pass takes one of `revisits`: a loop's phi that a jump back
 * passes something else, and what follows from it. When none is left, the others go all the
 * same: keeping one would be wrong, and as each value goes once, that takes less than
 * another pass.
 */
export function inferInt32(
	ir: FamilyIr,
	analysis: Indices,
	revisits: OptionalRevisits,
	alloc: Allocator = fresh,
	work: SolverWork = noWork(),
): Uint8Array {
	let int32: Uint8Array | undefined;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.Number) {
			const value = ir.constants[ir.a[index]!]!;
			if (!Number.isInteger(value) || Object.is(value, -0)) continue;
			if ((value | 0) !== value) {
				if (Math.abs(value) > MAX_EXACT) continue;
				int32 ??= alloc.uint8(ir.length);
				int32[index] = Integer.wide;
				continue;
			}
		} else if (
			isRead(op) ||
			op === Op.ShiftRightUnsigned ||
			(mayGiveUnit(op) && givesUnit(ir, index))
		) {
			const integer = uint32Of(ir, analysis, index, op);
			if (integer === Integer.none) continue;
			int32 ??= alloc.uint8(ir.length);
			int32[index] = integer;
			continue;
		} else if (op === Op.GuessNumber) {
			const guessed = ir.b[index]!;
			const usesBits =
				guessed !== GuessedNumber.int32 &&
				guessed !== GuessedNumber.index &&
				guessUsesBits(ir, analysis, index);
			if (guessed === GuessedNumber.double && !usesBits) continue;
			int32 ??= alloc.uint8(ir.length);
			int32[index] =
				guessed === GuessedNumber.uint32 && !usesBits ? Integer.wide : Integer.int32;
			continue;
		} else if (
			!isInt32Operator(op) &&
			op !== Op.Int32Of &&
			op !== Op.OnlyUnit &&
			op !== Op.NextPoll &&
			!isBitwiseCall(ir, index) &&
			!(op === Op.Runtime && ir.a[index] === ARRAY_LOOP)
		)
			continue;
		int32 ??= alloc.uint8(ir.length);
		int32[index] = Integer.int32;
	}
	work.visits = ir.length;
	// Each reachable phi has an input from an earlier block. With no seed, that
	// input and every other earlier value are ruled out in the forward pass.
	if (int32 === undefined) return withoutInt32(ir.length);
	work.bytes = int32.byteLength;
	work.visits += ir.length + analysis.phis.phiValues.length;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (needsIntegerInputs(op))
			int32[index] = integerOf(ir, analysis, int32, index, op, true);
	}
	if (!hasLoop(ir) || lacksFamilyFlag(ir, FamilyFlag.phis))
		return withoutIdleGuesses(ir, analysis, int32);
	// Definitions come before their uses except over a jump back, so only a loop's phi can
	// have read an input that was decided after it. The pass ends with those phis, and what
	// follows from them is extra. Each value goes from an int32 to a wide one and from there
	// to none, so that looks at each use twice at most.
	const lowered: Array<number> = [];
	const values = int32;
	work.visits += ir.blocks;
	/** What was visited when the quota ran out. */
	let paidFor: number | undefined;
	const decide = (value: number) => {
		if (values[value] === Integer.none) return;
		const integer = integerOf(ir, analysis, values, value, ir.op[value]!, false);
		if (integer === values[value]) return;
		work.needed++;
		if (revisits.spend()) work.revisits++;
		else paidFor ??= work.visits;
		values[value] = integer;
		lowered.push(value);
	};
	forEachJumpBack(ir, (value, phi) => {
		work.visits++;
		if (values[value] !== Integer.int32) decide(phi);
	});
	if (lowered.length > 0) {
		const { userStart, users } = analysis.uses;
		const { takerStart, takers } = analysis.takers;
		while (lowered.length > 0) {
			const value = lowered.pop()!;
			work.visits += 1 + userStart[value + 1]! - userStart[value]!;
			work.visits += takerStart[value + 1]! - takerStart[value]!;
			for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++)
				if (needsIntegerInputs(ir.op[users[entry]!]!)) decide(users[entry]!);
			for (let entry = takerStart[value]!; entry < takerStart[value + 1]!; entry++)
				decide(takers[entry]!);
		}
	}
	if (paidFor !== undefined) work.safety = work.visits - paidFor;
	return withoutIdleGuesses(ir, analysis, int32);
}

/**
 * Leaves out the guesses that no int32 follows from. What computes with one takes doubles
 * then, and a double that turns up would only end the version with int32 values.
 */
function withoutIdleGuesses(
	ir: FamilyIr,
	analysis: Indices,
	int32: Uint8Array,
): Uint8Array {
	if (lacksFamilyFlag(ir, FamilyFlag.guards)) return int32;
	const { userStart, users } = analysis.uses;
	const { takerStart, takers } = analysis.takers;
	const isIdle = (guess: number) => {
		for (let entry = userStart[guess]!; entry < userStart[guess + 1]!; entry++) {
			const user = users[entry]!;
			if (ir.op[user] === Op.NextPoll) continue;
			if (isComparison(ir.op[user]!) || ir.op[user] === Op.CountsBelow) {
				const other = ir.a[user] === guess ? ir.b[user]! : ir.a[user]!;
				if (int32[other] !== Integer.none) return false;
			} else if (int32[user] !== Integer.none) return false;
		}
		for (let entry = takerStart[guess]!; entry < takerStart[guess + 1]!; entry++)
			if (int32[takers[entry]!] !== Integer.none) return false;
		return true;
	};
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.GuessNumber && isIdle(index)) int32[index] = 0;
	return int32;
}

/** Whether `op` can be a read of binary data, which `expectedRange` knows about. */
function isRead(op: number): boolean {
	return (
		op === Op.GetElement ||
		op === Op.CallMethod ||
		op === Op.AccessorCall ||
		op === Op.GetNamed ||
		op === Op.ViewRead ||
		op === Op.ViewLength ||
		op === Op.LengthRead ||
		op === Op.KeptRead ||
		op === Op.FieldSlot
	);
}

/** Whether `op` can be a call for a unit of a string, which `givesUnit` knows about. */
function mayGiveUnit(op: number): boolean {
	return op === Op.Runtime || op === Op.BuiltinCall;
}

/** Whether everything that reads `value` applies ToInt32 to it, and so only sees its bits. */
function isReadAsBits(ir: FamilyIr, analysis: Indices, value: number): boolean {
	const { takerStart } = analysis.takers;
	if (takerStart[value] !== takerStart[value + 1]) return false;
	const { userStart, users } = analysis.uses;
	for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++) {
		const user = users[entry]!;
		if (takesBits(ir, user)) continue;
		const store = expectedStore(ir, user);
		if (store?.value !== value || !storesBits(store.kind)) return false;
	}
	return true;
}

/**
 * A Number guess can keep just its ToInt32 result in every numeric version when all
 * uses reduce it themselves. Stores can fall back to writing the original value.
 */
export function guessUsesBits(ir: FamilyIr, analysis: Indices, guess: number): boolean {
	const { takerStart } = analysis.takers;
	if (takerStart[guess] !== takerStart[guess + 1]) return false;
	const { userStart, users } = analysis.uses;
	const first = userStart[guess]!;
	const end = userStart[guess + 1]!;
	if (first === end) return false;
	for (let entry = first; entry < end; entry++)
		if (!takesBits(ir, users[entry]!)) return false;
	return true;
}

/** Shift for a positive power-of-two divisor when the quotient is used only as bits. */
export function truncatingDivisionShift(
	ir: FamilyIr,
	analysis: Indices,
	index: number,
): number {
	const by = ir.b[index]!;
	if (ir.op[by] !== Op.Number) return 0;
	const divisor = ir.constants[ir.a[by]!]!;
	const shift = Math.log2(divisor);
	if (!Number.isInteger(shift) || shift < 1 || shift > 53 || 2 ** shift !== divisor)
		return 0;
	const { userStart } = analysis.uses;
	return userStart[index + 1]! - userStart[index]! <= WIDE_BUDGET &&
		guessUsesBits(ir, analysis, index)
		? shift
		: 0;
}

/** Whether `op` converts its operands with ToInt32 or ToUint32. */
export function isInt32Operator(op: number): boolean {
	return isBitwise(op) || op === Op.BitNot;
}

const IMUL = builtinOf("Math", "imul", 2);
const CLZ32 = builtinOf("Math", "clz32", 1);

/** Whether an operation calls a function of `Math` that converts as the bitwise operators do. */
function isBitwiseCall(ir: FamilyIr, index: number): boolean {
	return (
		ir.op[index] === Op.BuiltinCall && (ir.a[index] === IMUL || ir.a[index] === CLZ32)
	);
}

/** Whether an operation only sees the low 32 bits of its operands, and gives such bits. */
function takesBits(ir: FamilyIr, index: number): boolean {
	return isInt32Operator(ir.op[index]!) || isBitwiseCall(ir, index);
}

/** Whether a result of `op` can only be kept as an integer when every input is. */
function needsIntegerInputs(op: number): boolean {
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

/** Whether `op` bounds its result by one operand however large the other one is. */
function boundsAnyResult(op: number): boolean {
	return (
		op === Op.Mod ||
		op === Op.BitAnd ||
		op === Op.ShiftRight ||
		op === Op.ShiftRightUnsigned
	);
}

/** How a value that a loop passes to its phi follows from that phi. */
interface Steps {
	/** What the first of `links` starts from: the phi, any bounds, or a value not known yet. */
	readonly from: "phi" | "bounds" | "unknown";
	readonly links: ReadonlyArray<number>;
	readonly up: boolean;
	readonly down: boolean;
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
const UINT32_MAX = 2 ** 32 - 1;

export interface Int32Facts {
	/** The `Hazard` bits of each speculated int32 operation. */
	readonly hazards: Uint8Array;
	/** Speculated int32 values that are never negative. */
	readonly nonNegative: Uint8Array;
	/** Speculated int32 values that hold the bits of a uint32, or of a result that wrapped around. */
	readonly wrapped: Uint8Array;
	/** The integers that may not fit in an int32, which take an int64. */
	readonly wide: Uint8Array;
	/** The least and the most that each value can be. Undefined where only constants are integers. */
	readonly bounds?: { readonly low: Float64Array; readonly high: Float64Array };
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
 *
 * An operation that `wrapsAround` or `widens` has no exit where its exact bounds are past an
 * int32: it is one of the `wrapped` or, with those bounds, of the `wide` integers for it.
 *
 * A definition comes before its uses, so one pass in order settles every value that no
 * jump back reaches. A loop's phi starts with a guess, which holds once the jumps back
 * turn out to pass nothing outside it. Until then whatever follows from it may be wrong.
 * `revisits` pays for each operation looked at out of turn: ahead of it for a guess, and
 * again after a wrong one. When it runs out before every guess holds, `assumeNothing`
 * replaces all that a guess may have reached. Once they hold, every bound covers every
 * value, and so does any bound computed from those: what is left of `revisits` narrows
 * bounds and can run out anywhere.
 *
 * With `numbers`, the types of the values, a limit may be any Number that a guard found to
 * be at most the length of an array.
 */
export function analyzeInt32(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	int32: Uint8Array,
	revisits: OptionalRevisits,
	alloc: Allocator = fresh,
	work: SolverWork = noWork(),
	numbers?: Uint8Array,
): Int32Facts {
	if (zeroInt32Buffers.has(int32.buffer))
		return { hazards: int32, nonNegative: int32, wrapped: int32, wide: int32 };
	const count = ir.length;
	const hazards = alloc.uint8(count);
	const nonNegative = alloc.uint8(count);
	const wrapped = alloc.uint8(count);
	const wide = alloc.uint8(count);
	const constants: Array<number> = [];
	const tracked: Array<number> = [];
	for (let index = 0; index < count; index++) {
		if (int32[index] === 0) continue;
		if (ir.op[index] !== Op.Number) tracked.push(index);
		else {
			constants.push(index);
			if (ir.constants[ir.a[index]!]! >= 0) nonNegative[index] = 1;
		}
	}
	work.visits = count;
	work.bytes = 4 * count;
	// Constants keep their own bounds; anything else needs the analysis.
	if (tracked.length === 0) return { hazards, nonNegative, wrapped, wide };
	const low = alloc.float64(count).fill(Infinity);
	const high = alloc.float64(count).fill(-Infinity);
	for (const index of constants) low[index] = high[index] = ir.constants[ir.a[index]!]!;
	work.bytes += low.byteLength + high.byteLength;
	// Clearing the bounds, each block's end for its branch and for its jump, and at the end
	// the values that aren't constants.
	work.visits += 2 * count + constants.length + 2 * ir.blocks + tracked.length;
	const pay = (visits = 1) => {
		if (!revisits.spend(visits)) {
			work.finished = false;
			return false;
		}
		work.revisits += visits;
		return true;
	};
	const { factStart, factBlocks, factTests, factRelations, factOthers } = analysis.proofs;
	const block = analysis.blockOf;
	/** Whether a fact relates its value to an int32. If that is one too, neither can be NaN. */
	const comparesInt32 = (fact: number) =>
		factRelations[fact] !== NO_RELATION && int32[factOthers[fact]!] === 1;
	const tree = factOthers.some((_, fact) => comparesInt32(fact))
		? analysis.dominators
		: undefined;
	const { phiStart, phiValues, phiJumps } = analysis.phis;

	// `bounds` and `evaluate` leave their result here instead of allocating a pair per call.
	let boundMin = 0;
	let boundMax = 0;
	/**
	 * Whether a fact has its value below a Number that isn't above the length of an array
	 * where operation `at` is. Both were asked and answered with yes, so neither is NaN.
	 */
	const isBelowLength = (fact: number, at: number) => {
		const limit = factOthers[fact]!;
		const says = (known: number) =>
			(factTests[known]! & 1) === 1 &&
			(factRelations[known] === Relation.less ||
				factRelations[known] === Relation.lessEqual) &&
			dominates(analysis.dominators, factBlocks[known]!, block[at]!);
		if (numbers?.[limit] !== Type.number || factRelations[fact] !== Relation.less)
			return false;
		if (!says(fact)) return false;
		for (let known = factStart[limit]!; known < factStart[limit + 1]!; known++)
			if (ir.op[factOthers[known]!] === Op.ViewLength && says(known)) return true;
		return false;
	};
	/** How far the pass got. What `guess` finds further on may not be evaluated yet. */
	let reached = 0;
	/**
	 * The bounds of `value` where operation `at` reads it; empty when low > high. That is
	 * also what a comparison with an operand without int32 values leaves, since the
	 * speculative code never gets past that operand. Ignoring such an operand would widen
	 * `value` when the operand's bounds narrow to nothing.
	 */
	const bounds = (value: number, at: number) => {
		let min = low[value]!;
		let max = high[value]!;
		const end = min <= max ? factStart[value + 1]! : 0;
		work.visits++;
		for (let fact = factStart[value]!; fact < end; fact++) {
			work.visits++;
			if (!comparesInt32(fact)) {
				if (numbers !== undefined && isBelowLength(fact, at))
					max = Math.min(max, INT32_MAX - 1);
				continue;
			}
			const other = factOthers[fact]!;
			const otherMin = low[other]!;
			const otherMax = high[other]!;
			if (otherMin > otherMax && other > reached) continue;
			if (!dominates(tree!, factBlocks[fact]!, block[at]!)) continue;
			const relation = factRelations[fact]!;
			if (relation === Relation.less) max = Math.min(max, otherMax - 1);
			else if (relation === Relation.lessEqual) max = Math.min(max, otherMax);
			else if (relation === Relation.greater) min = Math.max(min, otherMin + 1);
			else if (relation === Relation.greaterEqual) min = Math.max(min, otherMin);
			else {
				min = Math.max(min, otherMin);
				max = Math.min(max, otherMax);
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
		if (int32[value] === 0 && isInt32Operator(ir.op[at]!)) {
			boundMin = INT32_MIN;
			boundMax = INT32_MAX;
			return;
		}
		bounds(value, at);
		if (boundMin >= INT32_MIN && boundMax <= INT32_MAX) return;
		if (boundMin > boundMax || !isInt32Operator(ir.op[at]!)) return;
		boundMin = INT32_MIN;
		boundMax = INT32_MAX;
	};

	let exactMin = 0;
	let exactMax = 0;
	const bits = new Map<number, boolean>();
	/** `isReadAsBits`, which looks at the readers of a value once however often it is narrowed. */
	const readAsBits = (index: number) => {
		let known = bits.get(index);
		if (known === undefined) bits.set(index, (known = isReadAsBits(ir, analysis, index)));
		return known;
	};
	const widening = new Map<number, boolean>();
	const mayWiden = (index: number) => {
		if (int32[index] === Integer.wide) return true;
		let known = widening.get(index);
		if (known === undefined)
			widening.set(index, (known = widens(ir, analysis, int32, index)));
		return known;
	};
	const wrapping = new Map<number, boolean>();
	const mayWrap = (index: number) => {
		let known = wrapping.get(index);
		if (known === undefined)
			wrapping.set(index, (known = wrapsAround(ir, analysis, int32, index)));
		return known;
	};
	const wrap = (index: number) => {
		wrapped[index] = 1;
		exactMin = INT32_MIN;
		exactMax = INT32_MAX;
	};
	/**
	 * The exact bounds of operation `index` from its operands, before clamping, and the
	 * hazards other than overflow. An operand without int32 values means the speculative
	 * code never gets here: the operand's own operation exits, or a branch rules the block
	 * out. An empty result from int32 operands is different: no int32 result exists, as for
	 * a zero divisor, so the operation always exits and still needs that exit.
	 */
	const exact = (index: number) => {
		const op = ir.op[index]!;
		exactMin = Infinity;
		exactMax = -Infinity;
		hazards[index] = 0;
		wrapped[index] = 0;
		wide[index] = 0;
		if (op === Op.Phi && int32[index] === Integer.wide) {
			// A loop could widen these step by step, and what flows in has its limit already.
			exactMin = -MAX_WIDE_PHI;
			exactMax = MAX_WIDE_PHI;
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
		if (isRead(op) || (mayGiveUnit(op) && givesUnit(ir, index))) {
			[exactMin, exactMax] = expectedRange(ir, index)!;
			// The pass that picks the values only takes such a read when its bits do.
			if (exactMax > INT32_MAX && int32[index] === Integer.int32) wrap(index);
			return;
		}
		if (op === Op.BuiltinCall && ir.a[index] === CLZ32) {
			exactMin = 0;
			exactMax = 32;
			return;
		}
		if (isBitwiseCall(ir, index) || op === Op.NextPoll || op === Op.Int32Of) {
			exactMin = INT32_MIN;
			exactMax = INT32_MAX;
			return;
		}
		if (op === Op.OnlyUnit) {
			exactMin = -1;
			exactMax = 0xffff;
			return;
		}
		if (op === Op.Runtime) {
			exactMin = -1;
			exactMax = INT32_MAX;
			return;
		}
		if (op === Op.GuessNumber) {
			// Nothing says that the operand is such an integer, so the operation always has its exit.
			if (int32[index] === Integer.wide) {
				hazards[index] = Hazard.overflow;
				exactMin = INT32_MIN;
				exactMax = UINT32_MAX;
				return;
			}
			exactMin = INT32_MIN - 1;
			exactMax = INT32_MAX + 1;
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
		const aZero = aMin <= 0 && aMax >= 0;
		if (op === Op.Neg) {
			exactMin = -aMax;
			exactMax = -aMin;
			if (aZero) hazards[index] = Hazard.negativeZero;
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
			if (exactMax > INT32_MAX && readAsBits(index)) wrap(index);
			return;
		}
		const bZero = bMin <= 0 && bMax >= 0;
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
				if (((aZero && bMin < 0) || (bZero && aMin < 0)) && !readAsBits(index))
					hazards[index] = Hazard.negativeZero;
				return;
			}
			default: {
				hazards[index] =
					(aMin < 0 ? Hazard.negativeZero : 0) | (bZero ? Hazard.zeroDivisor : 0);
				// The magnitude stays below the divisor's and the dividend's; the sign
				// follows the dividend. A zero divisor exits instead.
				const limit = Math.max(Math.abs(bMin), Math.abs(bMax)) - 1;
				if (limit < 0) return;
				exactMin = aMin >= 0 ? 0 : Math.max(aMin, -limit);
				exactMax = aMax <= 0 ? 0 : Math.min(aMax, limit);
			}
		}
	};

	/** All hazards of operation `index`, and its bounds clamped to the int32 range. */
	const evaluate = (index: number) => {
		work.visits++;
		exact(index);
		if (exactMin > exactMax) return;
		if (exactMin >= INT32_MIN && exactMax <= INT32_MAX) return;
		if (mayWrap(index)) {
			hazards[index] = 0;
			wrap(index);
			return;
		}
		if (mayWiden(index)) {
			wide[index] = 1;
			return;
		}
		hazards[index]! |= Hazard.overflow;
		exactMin = Math.max(exactMin, INT32_MIN);
		exactMax = Math.min(exactMax, INT32_MAX);
		if (exactMin <= exactMax) return;
		exactMin = Infinity;
		exactMax = -Infinity;
	};
	const settle = (index: number) => {
		evaluate(index);
		low[index] = exactMin;
		high[index] = exactMax;
	};

	/** The phis that get a value from a jump back, with how often each was narrowed. */
	const loops = new Map<number, number>();
	/** Those with a side at the limit because nothing was known about it. */
	const unknown: Array<number> = [];
	/** Where the outermost loop at this point of the pass starts, and the last jump back. */
	let loopStart = 0;
	let loopEnd = -1;

	/** Whether the bounds of `value` are known where the loop of `phi` starts. */
	const enters = (value: number, phi: number) =>
		value < phi || int32[value] === 0 || ir.op[value] === Op.Number;

	/**
	 * Guesses the bounds of a loop's phi: those of what enters the loop, widened by what the
	 * jumps back will pass. That isn't evaluated yet, so this looks ahead at how it follows
	 * from the phi (`stepsTo`). A step goes as far as a branch before the jump lets it, or
	 * to the limit, and other operations count for what they make of the bounds so far. The
	 * bounds this leaves on later operations last until the pass gets there. Without
	 * revisits left for that, the phi can be any int32.
	 */
	const guess = (phi: number) => {
		low[phi] = INT32_MIN;
		high[phi] = INT32_MAX;
		if (revisits.left === 0) {
			work.finished = false;
			return;
		}
		let min = Infinity;
		let max = -Infinity;
		const include = (value: number, jump: number, up = true, down = true) => {
			bounds(value, jump);
			if (boundMin > boundMax) return;
			if (down) min = Math.min(min, boundMin);
			if (up) max = Math.max(max, boundMax);
		};

		const passed: Array<Steps & { readonly jump: number }> = [];
		// What reaches the phi, maybe through other phis.
		const phis = new Set([phi]);
		const seen = new Set<number>();
		for (const target of phis) {
			for (let entry = phiStart[target]!; entry < phiStart[target + 1]!; entry++) {
				const value = phiValues[entry]!;
				const jump = phiJumps[entry]!;
				work.visits++;
				if (enters(value, phi)) include(value, jump);
				else if (value !== phi && !seen.has(value)) {
					seen.add(value);
					const isPhi = ir.op[value] === Op.Phi;
					const inputs = isPhi ? phiStart[value + 1]! - phiStart[value]! : 1;
					if (!pay(Math.max(1, inputs - 1))) return;
					if (isPhi) phis.add(value);
					else {
						const steps = stepsTo(value, phi);
						if (steps === undefined) return;
						passed.push({ ...steps, jump });
					}
				}
			}
		}

		const apply = ({ links, jump, up, down }: (typeof passed)[number]) => {
			for (const link of links) settle(link);
			include(links.at(-1)!, jump, up, down);
		};
		const from = (kind: Steps["from"]) => passed.filter((steps) => steps.from === kind);
		const start = (moves: ReadonlyArray<Steps>) => {
			low[phi] = moves.some(({ down }) => down) ? INT32_MIN : min;
			high[phi] = moves.some(({ up }) => up) ? INT32_MAX : max;
		};
		for (const steps of from("bounds")) {
			start([]);
			apply(steps);
		}
		start([...from("phi"), ...from("unknown")]);
		from("phi").forEach(apply);
		start(from("unknown"));
		if (from("unknown").length > 0) unknown.push(phi);
	};

	/**
	 * How `value` follows from the phi of a loop it is in: the operations in between, in
	 * order, which only move the phi `up` or `down`, or which make their own bounds of it, or
	 * which start from something unknown. Undefined when there are no revisits left.
	 */
	const stepsTo = (value: number, phi: number): Steps | undefined => {
		const links: Array<number> = [];
		let up = false;
		let down = false;
		let steps = true;
		let base = value;
		const fromUnknown = (): Steps => ({
			from: "unknown",
			links: [],
			up: up || !down,
			down,
		});
		while (base !== phi && !enters(base, phi)) {
			if (links.length > 0 && !pay()) return undefined;
			work.visits++;
			const op = ir.op[base]!;
			if (op === Op.Phi || op === Op.Mul || op === Op.Runtime) return fromUnknown();
			const left = ir.a[base]!;
			const right = ir.b[base]!;
			links.push(base);
			if (isRead(op) || isBitwiseCall(ir, base)) {
				steps = false;
				break;
			}
			if (boundsAnyResult(op)) {
				for (const operand of [left, right]) {
					if (operand === phi || enters(operand, phi)) continue;
					low[operand] = 0;
					high[operand] = INT32_MAX;
				}
				steps = false;
				break;
			}
			if (op === Op.Neg || op === Op.BitNot || op === Op.ToNumber) {
				if (op !== Op.ToNumber) steps = false;
				base = left;
				continue;
			}
			base = enters(right, phi) || left === phi ? left : right;
			const by = base === left ? right : left;
			if (op === Op.Add || (op === Op.Sub && base === left)) {
				if (enters(by, phi)) bounds(by, links.at(-1)!);
				else boundMin = boundMax = 1;
				if (op === Op.Add ? boundMax > 0 : boundMin < 0) up = true;
				if (op === Op.Add ? boundMin < 0 : boundMax > 0) down = true;
			} else if (op !== Op.BitOr || low[by] !== 0 || high[by] !== 0 || int32[base] === 0)
				steps = false;
			if (!enters(by, phi)) return fromUnknown();
		}
		links.reverse();
		return steps && base === phi
			? { from: "phi", links, up, down }
			: { from: "bounds", links, up: true, down: true };
	};

	/** The operations to look at again. */
	const list = new OperationList(count, alloc);
	/** Whether an operation stays as it was although what it reads changed. */
	let unpaid = false;
	const revisit = (index: number) => {
		if (int32[index] === 0 || index > reached || list.has(index)) return;
		if (!pay()) {
			unpaid = true;
			return;
		}
		list.add(index);
	};
	/** Lists what reads `value`, operations only in the blocks that a given `dominator` dominates. */
	const revisitReaders = (value: number, dominator?: number) => {
		const { userStart, users } = analysis.uses;
		work.visits += 1 + userStart[value + 1]! - userStart[value]!;
		for (let entry = userStart[value]!; entry < userStart[value + 1]!; entry++) {
			const user = users[entry]!;
			// Terminators have no bounds, and `takers` leads to what a jump passes values to.
			if (dominator === undefined || dominates(tree!, dominator, block[user]!))
				revisit(user);
		}
		const { takerStart, takers } = analysis.takers;
		work.visits += takerStart[value + 1]! - takerStart[value]!;
		for (let entry = takerStart[value]!; entry < takerStart[value + 1]!; entry++)
			revisit(takers[entry]!);
	};
	/**
	 * Evaluates what is listed and what reads a value that this changes, in order and from
	 * the start again for a loop. Every cycle passes a loop's phi, which ends it: a wrong
	 * guess goes to the limit at once, and `narrows` moves a phi twice at most.
	 */
	const update = (narrows: boolean) => {
		for (let index = list.next(0); index >= 0; index = list.after(index)) {
			evaluate(index);
			const narrowed = loops.get(index);
			if (narrowed !== undefined && narrows) {
				if (narrowed === 2) continue;
				exactMin = Math.max(exactMin, low[index]!);
				exactMax = Math.min(exactMax, high[index]!);
			} else if (narrowed !== undefined) {
				exactMin = exactMin < low[index]! ? INT32_MIN : low[index]!;
				exactMax = exactMax > high[index]! ? INT32_MAX : high[index]!;
			}
			if (exactMin === low[index] && exactMax === high[index]) continue;
			if (narrowed !== undefined && narrows) loops.set(index, narrowed + 1);
			else if (narrowed !== undefined) unknown.push(index);
			low[index] = exactMin;
			high[index] = exactMax;
			revisitReaders(index);
			for (let fact = factStart[index]!; fact < factStart[index + 1]!; fact++)
				if (comparesInt32(fact) && ir.op[factOthers[fact]!] !== Op.Number)
					revisitReaders(factOthers[fact]!, factBlocks[fact]);
			if (unpaid && !narrows) return;
		}
	};

	/**
	 * Gives up every guess that isn't known to hold and what follows from it, which is all in
	 * the outermost loop at this point. A bound left from a wrong guess would drop an exit
	 * that the code needs, so this doesn't depend on `revisits`. With each phi at the limits
	 * one look at an operation is enough, and as nothing guesses after it, it runs once.
	 */
	const assumeNothing = () => {
		const before = work.visits + list.visits;
		list.clear();
		unpaid = false;
		const inside = tracked.filter((index) => index >= loopStart && index <= reached);
		for (const index of inside) {
			low[index] = INT32_MIN;
			high[index] = INT32_MAX;
		}
		for (const index of inside) if (!loops.has(index)) settle(index);
		work.visits += tracked.length + 2 * inside.length;
		work.safety += work.visits + list.visits - before;
	};

	let next = 0;
	for (let at = 0; at < ir.blocks; at++) {
		const jump = ir.blockStart[at + 1]! - 1;
		for (; next < tracked.length && tracked[next]! < jump; next++) {
			const index = tracked[next]!;
			reached = index;
			let back = -1;
			if (ir.op[index] === Op.Phi) {
				work.visits += phiStart[index + 1]! - phiStart[index]!;
				for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
					if (phiJumps[entry]! > index) back = Math.max(back, phiJumps[entry]!);
			}
			if (back === -1) {
				settle(index);
				continue;
			}
			if (index > loopEnd) loopStart = index;
			loopEnd = Math.max(loopEnd, back);
			if (int32[index] === Integer.wide) {
				settle(index);
				continue;
			}
			loops.set(index, 0);
			guess(index);
		}
		if (ir.op[jump] !== Op.Jump || ir.a[jump]! > at) continue;
		const phi = ir.blockStart[ir.a[jump]!]!;
		for (let passed = 0; passed < ir.c[jump]!; passed++) {
			if (int32[phi + passed] === 0) continue;
			bounds(ir.operands[ir.b[jump]! + passed]!, jump);
			if (boundMin > boundMax) continue;
			if (boundMin < low[phi + passed]! || boundMax > high[phi + passed]!)
				revisit(phi + passed);
		}
		if (!unpaid) update(false);
		if (unpaid) assumeNothing();
	}
	for (const phi of unknown) revisit(phi);
	update(true);
	for (const index of tracked) if (low[index]! >= 0) nonNegative[index] = 1;
	work.visits += list.visits;
	work.bytes += list.bytes;
	return { hazards, nonNegative, wrapped, wide, bounds: { low, high } };
}

/**
 * Whether a bitwise operator may give a BigInt, where `integers` says which of the values are
 * integers. Only an object or a BigInt converts to one, and `>>>` throws for it instead.
 */
export function mayGiveBigInt(
	analysis: FamilyAnalysis,
	types: Uint8Array,
	integers: Uint8Array,
	index: number,
): boolean {
	const { ir } = analysis;
	const op = ir.op[index]!;
	if (!isInt32Operator(op) || op === Op.ShiftRightUnsigned) return false;
	const mayBeBigInt = (value: number) =>
		integers[value] === Integer.none &&
		!isConstant(ir.op[value]!) &&
		(kindsAt(analysis, types, value, index) & (Type.object | Type.bigint)) !== 0;
	return mayBeBigInt(ir.a[index]!) || (op !== Op.BitNot && mayBeBigInt(ir.b[index]!));
}

/** Rounds of ruling out what may leave the int32 range without a guess. */
const MAX_CERTAIN_ROUNDS = 4;

/** Whether an operation gives an int32 where its inputs are, or else only for some Numbers. */
function mayBeCertain(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	return (
		op === Op.Number ||
		needsIntegerInputs(op) ||
		isRead(op) ||
		isInt32Operator(op) ||
		isBitwiseCall(ir, index) ||
		op === Op.Int32Of ||
		op === Op.OnlyUnit ||
		op === Op.NextPoll
	);
}

/** The most that a step of a counter adds, which takes long to get past an int32. */
const MAX_COUNTER_STEP = 16;

/** Whether an operation only moves a value by a small constant. */
export function isCounterStep(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index];
	if (op !== Op.Add && op !== Op.Sub) return false;
	const step = ir.b[index]!;
	return (
		ir.op[step] === Op.Number && Math.abs(ir.constants[ir.a[step]!]!) <= MAX_COUNTER_STEP
	);
}

/** What `certainInt32` finds. */
export interface CertainInt32 {
	readonly values: Uint8Array;
	readonly nonNegative: Uint8Array;
	readonly overflows: Uint8Array;
	readonly bounds: Int32Facts["bounds"];
}

/**
 * Which of the `integers` that code speculates on are int32s without that: in the version
 * for doubles, where any other Number may be anything. A counter below the length of an
 * array is one, whatever the loop adds up. Of the `hazards` of the speculation only a
 * result that is a BigInt counts, as the others follow from the bounds, which differ here.
 * `types` are those of the values in both versions. Undefined when no variable of a loop
 * is among them, as converting anything else costs little.
 *
 * With `mayLeave` a counter is also one where nothing bounds it: `overflows` then says which
 * of its steps have to leave for the version without guesses past the int32 range.
 */
export function certainInt32(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	integers: Uint8Array,
	hazards: Uint8Array,
	types: Uint8Array,
	revisits: OptionalRevisits,
	mayLeave = false,
	alloc: Allocator = fresh,
): CertainInt32 | undefined {
	const { phiStart, phiValues } = analysis.phis;
	const values = alloc.uint8(ir.length);
	for (let index = 0; index < ir.length; index++)
		if (
			integers[index] === Integer.int32 &&
			(hazards[index]! & Hazard.bigint) === 0 &&
			mayBeCertain(ir, index)
		)
			values[index] = Integer.int32;
	/** Rules out what has an input that isn't certain, and says whether a loop has a variable left. */
	const settle = (): boolean => {
		let variables = false;
		for (let changed = true; changed;) {
			changed = false;
			variables = false;
			for (let index = 0; index < ir.length; index++) {
				const op = ir.op[index]!;
				if (values[index] === Integer.none) continue;
				let holds: boolean;
				// An operand that isn't certain may be a BigInt, which the speculation rules out.
				if (isInt32Operator(op)) holds = !mayGiveBigInt(analysis, types, values, index);
				else if (!needsIntegerInputs(op)) continue;
				else if (op === Op.Phi) {
					holds = true;
					let steps = false;
					for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++) {
						const value = phiValues[entry]!;
						holds &&= values[value] !== Integer.none;
						steps ||= value > index;
					}
					variables ||= holds && steps;
				} else
					holds =
						values[ir.a[index]!] !== Integer.none &&
						(op === Op.Neg ||
							op === Op.ToNumber ||
							values[ir.b[index]!] !== Integer.none);
				if (holds) continue;
				values[index] = Integer.none;
				changed = true;
			}
		}
		return variables;
	};
	for (let round = 0; round < MAX_CERTAIN_ROUNDS; round++) {
		if (!settle()) return undefined;
		const facts = analyzeInt32(ir, analysis, values, revisits, alloc, noWork(), types);
		let holds = true;
		for (let index = 0; index < ir.length; index++)
			if (
				(facts.hazards[index] !== 0 &&
					!(
						mayLeave &&
						facts.hazards[index] === Hazard.overflow &&
						isCounterStep(ir, index)
					)) ||
				facts.wrapped[index] !== 0 ||
				facts.wide[index] !== 0
			) {
				values[index] = Integer.none;
				holds = false;
			}
		if (holds)
			return {
				values,
				nonNegative: facts.nonNegative,
				overflows: facts.hazards,
				bounds: facts.bounds,
			};
	}
	return undefined;
}

/**
 * Marks which of the values that are int32s for `certain` the speculation counts on tighter
 * bounds of, its own or those of what the value is compared to. They hold because of its
 * exits, so a version that went on after one can't share code that needs them.
 */
export function markNarrowed(
	ir: FamilyIr,
	{ proofs, phis }: FamilyAnalysis,
	int32: Uint8Array,
	speculated: Int32Facts,
	certain: CertainInt32,
	marked: Uint8Array,
	alloc: Allocator = fresh,
): void {
	const tight = speculated.bounds;
	if (tight === undefined || certain.bounds === undefined)
		throw new Error(`${ir.name}: a variable that is certain has no bounds`);
	const { low, high } = certain.bounds;
	const { values } = certain;
	const { factStart, factRelations, factOthers } = proofs;
	const isTighter = (value: number) =>
		tight.low[value]! > low[value]! || tight.high[value]! < high[value]!;
	/** Whether a comparison tells the speculation more about a value than `certain` has. */
	const isToldMore = (value: number) => {
		for (let fact = factStart[value]!; fact < factStart[value + 1]!; fact++) {
			const relation = factRelations[fact]!;
			const other = factOthers[fact]!;
			if (relation === NO_RELATION || int32[other] !== Integer.int32) continue;
			if (values[other] !== Integer.none && !isTighter(other)) continue;
			const isLess = relation === Relation.less || relation === Relation.lessEqual;
			const isGreater =
				relation === Relation.greater || relation === Relation.greaterEqual;
			const least = tight.low[other]! + Number(relation === Relation.greater);
			const most = tight.high[other]! - Number(relation === Relation.less);
			if ((!isLess && least > low[value]!) || (!isGreater && most < high[value]!))
				return true;
		}
		return false;
	};
	const narrowed: Array<number> = [];
	for (let value = 0; value < ir.length; value++)
		if (values[value] !== Integer.none && (isTighter(value) || isToldMore(value)))
			narrowed.push(value);
	if (narrowed.length === 0) return;

	const needed = alloc.uint8(ir.length);
	const stack: Array<number> = [];
	const need = (value: number) => {
		if (int32[value] === Integer.none || needed[value] === 1) return;
		needed[value] = 1;
		stack.push(value);
	};
	for (let value = 0; value < ir.length; value++) {
		if (int32[value] === Integer.none || isConstant(ir.op[value]!)) continue;
		const isCertain = values[value] !== Integer.none;
		if (speculated.nonNegative[value]! > (isCertain ? certain.nonNegative[value]! : 0))
			need(value);
		else if (!isCertain && lacksExit(ir.op[value]!, speculated.hazards[value]!))
			need(value);
	}
	while (stack.length > 0) {
		const value = stack.pop()!;
		if (ir.op[value] === Op.Phi)
			for (let entry = phis.phiStart[value]!; entry < phis.phiStart[value + 1]!; entry++)
				need(phis.phiValues[entry]!);
		else if (needsIntegerInputs(ir.op[value]!) || isInt32Operator(ir.op[value]!)) {
			need(ir.a[value]!);
			if (isBinary(ir.op[value]!)) need(ir.b[value]!);
		}
		for (let fact = factStart[value]!; fact < factStart[value + 1]!; fact++)
			if (factRelations[fact] !== NO_RELATION) need(factOthers[fact]!);
	}
	for (const value of narrowed) if (needed[value] === 1) marked[value] = 1;
}

/** Whether the bounds of its operands spare an operation an exit that it could need. */
function lacksExit(op: number, hazards: number): boolean {
	const possible =
		op === Op.Add || op === Op.Sub || op === Op.ShiftRightUnsigned
			? Hazard.overflow
			: op === Op.Mul || op === Op.Neg
				? Hazard.overflow | Hazard.negativeZero
				: op === Op.Mod
					? Hazard.negativeZero | Hazard.zeroDivisor
					: 0;
	return (possible & ~hazards) !== 0;
}

/** How far `leastAndMost` looks back, since the operands of operands can grow without end. */
const BITWISE_DEPTH = 4;

/**
 * The least and the most that a value can be by a constant or the bitwise operations that
 * make it, whatever they are given. Any int32 when that says nothing, which also goes for a
 * result of `>>>` past int32, since the next operator reads that one as negative.
 */
export function leastAndMost(
	ir: FamilyIr,
	value: number,
	depth = BITWISE_DEPTH,
): readonly [number, number] {
	const op = ir.op[value]!;
	if (op === Op.Number) {
		const constant = int32Of(ir.constants[ir.a[value]!]!);
		if (constant !== undefined) return [constant, constant];
	} else if (depth > 0 && isBitwise(op)) {
		const [aMin, aMax] = leastAndMost(ir, ir.a[value]!, depth - 1);
		const [bMin, bMax] = leastAndMost(ir, ir.b[value]!, depth - 1);
		bitwiseBounds(op, aMin, aMax, bMin, bMax);
		if (bitwiseMax <= INT32_MAX) return [bitwiseMin, bitwiseMax];
	}
	return [INT32_MIN, INT32_MAX];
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
				// Neither has a bit that no operand has, nor counts one twice.
				bitwiseMax = Math.min(2 ** bitLength(Math.max(aMax, bMax)) - 1, aMax + bMax);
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

/** Per relation: what it says about the other operand. */
export const mirrored: ReadonlyArray<Relation> = [
	Relation.greater,
	Relation.greaterEqual,
	Relation.less,
	Relation.lessEqual,
	Relation.equal,
];

/** What a fact has for a relation when it compares its value with nothing. */
export const NO_RELATION = 0xff;

/**
 * What the branches of a family prove. A branch proves its condition in the block it leads to
 * if that has no other way in, and so in every block which that one dominates. Neither guesses
 * nor kinds decide any of it, so it holds in each version of the body. An edge, a test, a
 * literal in one or the condition of a branch that changes ends it.
 */
export interface Proofs {
	/**
	 * Per block: the test that the only way in answered, as twice its operation, plus one if it
	 * was truthy. Or -1. A test is never a `Not`, which only turns the answer around.
	 */
	readonly conditions: Int32Array;
	/** Per value: where the facts about it start, those from outer branches first. */
	readonly factStart: Int32Array;
	readonly factValues: Int32Array;
	/** The block that each holds in, with all that this dominates. */
	readonly factBlocks: Int32Array;
	/** The test it comes from, as in `conditions`. */
	readonly factTests: Int32Array;
	/** The kinds that the value may have left there. */
	readonly factKinds: Uint8Array;
	/**
	 * The `Relation` of the value to that in `factOthers`, or `NO_RELATION`. It is one between
	 * Numbers that aren't NaN: whoever reads it has to know that both are.
	 */
	readonly factRelations: Uint8Array;
	readonly factOthers: Int32Array;
	/** Whether any fact is about kinds. */
	readonly testsKinds: boolean;
}

/** For a family without a branch. Reading a fact or a condition from it finds none. */
export const NO_PROOFS: Proofs = {
	conditions: new Int32Array(),
	factStart: new Int32Array(),
	factValues: new Int32Array(),
	factBlocks: new Int32Array(),
	factTests: new Int32Array(),
	factKinds: new Uint8Array(),
	factRelations: new Uint8Array(),
	factOthers: new Int32Array(),
	testsKinds: false,
};

/**
 * How many facts are kept about one value, so that reading it takes the same time however
 * often the function tests it.
 */
const FACTS_PER_VALUE = 16;

export function findProofs(
	ir: FamilyIr,
	analysis: Pick<FamilyAnalysis, "predecessors">,
	alloc: Allocator,
	cost: { visits: number; bytes: number },
): Proofs {
	let branches = countOf(ir, FamilyFlag.branches);
	if (branches === 0) return NO_PROOFS;
	const { predecessorStart } = analysis.predecessors;
	const conditions = alloc.int32(ir.blocks).fill(-1);
	const factStart = alloc.int32(ir.length + 1);
	const found: Array<{
		readonly value: number;
		readonly block: number;
		readonly test: number;
		readonly kinds: number;
		readonly relation: number;
		readonly other: number;
	}> = [];
	const hasRoom = (value: number) => factStart[value]! < FACTS_PER_VALUE;
	const isLiteral = (value: number) => literalKinds(ir.op[value]!) !== 0;
	let testsKinds = false;
	const add = (
		value: number,
		block: number,
		test: number,
		kinds: number,
		relation: number,
		other: number,
	) => {
		factStart[value]!++;
		found.push({ value, block, test, kinds, relation, other });
		testsKinds ||= kinds !== ANY;
	};
	const onlyWayIn = (block: number) =>
		predecessorStart[block + 1]! - predecessorStart[block]! === 1;
	// A suspension between a test and its branch saves the answer and not what it was about, so
	// `lowerSuspensions` would take back these kinds after a caller was told of them.
	const mayForget = hasFamilyFlag(ir, FamilyFlag.await);
	let block = 0;
	for (; branches > 0 && block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Branch) continue;
		branches--;
		const truthy = ir.b[last]!;
		const falsy = ir.c[last]!;
		const provesTruthy = onlyWayIn(truthy);
		const provesFalsy = onlyWayIn(falsy);
		if (!provesTruthy && !provesFalsy) continue;
		let tested = ir.a[last]!;
		let holds = true;
		for (; ir.op[tested] === Op.Not; tested = ir.a[tested]!) holds = !holds;
		const asked =
			!mayForget || tested >= ir.blockStart[block]! ? kindTestOf(ir, tested) : undefined;
		const compared = comparisonOf(ir, tested);
		const left = compared?.left ?? -1;
		const right = compared?.right ?? -1;
		const leftIsLiteral = compared !== undefined && isLiteral(left);
		const rightIsLiteral = compared !== undefined && isLiteral(right);
		const askedIsLiteral = asked !== undefined && isLiteral(asked.value);
		for (let edge = 0; edge < 2; edge++) {
			if (!(edge === 0 ? provesTruthy : provesFalsy)) continue;
			const target = edge === 0 ? truthy : falsy;
			const isTruthy = edge === 0 ? holds : !holds;
			const test = 2 * tested + Number(isTruthy);
			conditions[target] = test;
			const kinds = (isTruthy ? asked?.holds : asked?.fails) ?? ANY;
			const relation = isTruthy ? compared?.whenTrue : compared?.whenFalse;
			const isCompared =
				relation !== undefined && (asked?.value === left || asked?.value === right);
			if (
				asked !== undefined &&
				kinds !== ANY &&
				!isCompared &&
				!askedIsLiteral &&
				hasRoom(asked.value)
			)
				add(asked.value, target, test, kinds, NO_RELATION, -1);
			if (relation === undefined) continue;
			// A relation takes a slot from both operands, since both can make their readers revisit it.
			if (!(leftIsLiteral || hasRoom(left)) || !(rightIsLiteral || hasRoom(right)))
				continue;
			if (!leftIsLiteral)
				add(left, target, test, asked?.value === left ? kinds : ANY, relation, right);
			if (!rightIsLiteral && hasRoom(right))
				add(
					right,
					target,
					test,
					asked?.value === right ? kinds : ANY,
					mirrored[relation]!,
					left,
				);
		}
	}
	cost.visits += block + 2 * found.length;
	cost.bytes += conditions.byteLength;
	if (found.length === 0) return { ...NO_PROOFS, conditions };
	cost.bytes += factStart.byteLength;
	const proofs: Proofs = {
		conditions,
		factStart,
		factValues: alloc.int32(found.length),
		factBlocks: alloc.int32(found.length),
		factTests: alloc.int32(found.length),
		factKinds: alloc.uint8(found.length),
		factRelations: alloc.uint8(found.length),
		factOthers: alloc.int32(found.length),
		testsKinds,
	};
	// First where the facts of each value end, and from the last fact on where they start.
	for (let value = 1; value <= ir.length; value++)
		factStart[value]! += factStart[value - 1]!;
	for (let entry = found.length - 1; entry >= 0; entry--) {
		const fact = found[entry]!;
		const at = --factStart[fact.value]!;
		proofs.factValues[at] = fact.value;
		proofs.factBlocks[at] = fact.block;
		proofs.factTests[at] = fact.test;
		proofs.factKinds[at] = fact.kinds;
		proofs.factRelations[at] = fact.relation;
		proofs.factOthers[at] = fact.other;
	}
	cost.visits += ir.length;
	cost.bytes += 18 * found.length;
	return proofs;
}

/**
 * Whether `findProofs` still makes the same of what operation `index` gives, after a rewrite
 * that left alone which values it reads.
 */
export function provesSame(from: FamilyIr, to: FamilyIr, index: number): boolean {
	const before = from.op[index]!;
	const after = to.op[index]!;
	return (
		!isAsked(before) &&
		!isAsked(after) &&
		opcodeResultKinds(before) === opcodeResultKinds(after)
	);
}

/** Whether more of an operation than the kinds it always gives decides what a branch proves. */
function isAsked(op: number): boolean {
	switch (op) {
		case Op.Branch:
		case Op.Not:
		case Op.TypeOf:
		case Op.TypeofIs:
		case Op.IsNullish:
		case Op.IsCallee:
		case Op.UnitEq:
		case Op.UnitNe:
		case Op.Int32Of:
		case Op.OnlyUnit:
		case Op.BuiltinCall:
		case Op.Await:
			return true;
		default:
			return isComparison(op) || op === Op.CountsBelow || literalKinds(op) !== 0;
	}
}

/** The kinds of a literal that a program can compare with, or 0 for any other operation. */
function literalKinds(op: number): number {
	return isConstant(op) || op === Op.String ? opcodeResultKinds(op) : 0;
}

/** A value whose kinds a test asks for, with those left when it is truthy and when it isn't. */
interface KindTest {
	readonly value: number;
	readonly holds: number;
	readonly fails: number;
}

const NOT_NULLISH = ANY & ~NULLISH;

function negated({ value, holds, fails }: KindTest): KindTest {
	return { value, holds: fails, fails: holds };
}

/** What `test`, the condition of a branch, says about the kinds of a value. */
function kindTestOf(ir: FamilyIr, test: number): KindTest | undefined {
	const op = ir.op[test]!;
	const a = ir.a[test]!;
	const b = ir.b[test]!;
	switch (op) {
		case Op.IsNullish: {
			const asked = { value: a, holds: NULLISH, fails: NOT_NULLISH };
			return ir.c[test] === 1 ? negated(asked) : asked;
		}
		case Op.TypeofIs: {
			const asked = typeofTest(a, TYPEOF_ANSWERS[b]!.answer);
			return asked && (ir.c[test] === 1 ? negated(asked) : asked);
		}
		case Op.StrictEq:
		case Op.Eq:
			return equalityTest(ir, a, b, op === Op.Eq);
		case Op.StrictNe:
		case Op.Ne: {
			const asked = equalityTest(ir, a, b, op === Op.Ne);
			return asked && negated(asked);
		}
		case Op.UnitEq:
			return { value: b, holds: Type.string, fails: ANY };
		case Op.UnitNe:
			return { value: b, holds: ANY, fails: Type.string };
		case Op.IsCallee:
			return { value: b, holds: Type.object, fails: ANY };
		case Op.BuiltinCall: {
			const { name, owner } = BUILTINS[a]!;
			// Those of `Number` are false for anything else, and a Proxy of an Array is an object.
			const holds =
				owner === "Number" ? NUMBER : name === "isArray" ? Type.object : undefined;
			if (holds !== undefined && ir.c[test]! > 0)
				return { value: ir.operands[b]!, holds, fails: ANY };
			break;
		}
	}
	if (opcodeResultKinds(op) === Type.boolean) return undefined;
	// Of the falsy values, `0`, `-0`, `NaN`, `""`, `0n` and `false` have truthy ones beside them.
	return { value: test, holds: NOT_NULLISH, fails: ANY & ~(Type.object | Type.symbol) };
}

/**
 * What comparing `typeof` of a value with `answer` says. Another answer only rules out the
 * kinds that always give this one: an object can be a function, but null is always "object".
 */
function typeofTest(value: number, answer: string): KindTest | undefined {
	let holds = 0;
	let others = 0;
	for (const entry of TYPEOF_ANSWERS)
		if (entry.answer === answer) holds |= entry.types;
		else others |= entry.types;
	// No value gives any other string.
	return holds === 0 ? undefined : { value, holds, fails: ANY & ~(holds & ~others) };
}

function equalityTest(
	ir: FamilyIr,
	left: number,
	right: number,
	isLoose: boolean,
): KindTest | undefined {
	const isSecond = literalKinds(ir.op[right]!) !== 0;
	const literal = isSecond ? right : left;
	const value = isSecond ? left : right;
	const kinds = literalKinds(ir.op[literal]!);
	if (kinds === 0) return undefined;
	if (ir.op[value] === Op.TypeOf && ir.op[literal] === Op.String)
		return typeofTest(ir.a[value]!, ir.names[ir.a[literal]!]!);
	const isNullish = (kinds & NULLISH) !== 0;
	if (isLoose && isNullish) return { value, holds: NULLISH, fails: NOT_NULLISH };
	// Any other primitive may be what the value converts to, which these never do.
	if (isLoose) return { value, holds: NOT_NULLISH & ~Type.symbol, fails: ANY };
	// `narrowSwitches` compares this instead of the value itself, which proves as much.
	if (
		ir.op[value] === Op.Int32Of &&
		ir.op[literal] === Op.Number &&
		ir.constants[ir.a[literal]!] !== NO_INT32
	)
		return { value: ir.a[value]!, holds: NUMBER, fails: ANY };
	if (
		ir.op[value] === Op.OnlyUnit &&
		ir.op[literal] === Op.Number &&
		ir.constants[ir.a[literal]!]! >= 0
	)
		return { value: ir.a[value]!, holds: Type.string, fails: ANY };
	// Only the literals that are all there is of their kind leave out that kind.
	return { value, holds: kinds, fails: isNullish ? ANY & ~kinds : ANY };
}

/** How operands that can both be Numbers relate on each edge. */
function comparisonOf(ir: FamilyIr, test: number) {
	const code = ir.op[test] === Op.CountsBelow ? Op.Lt : ir.op[test]!;
	if (!isComparison(code)) return undefined;
	const [whenTrue, whenFalse] = relations(code);
	const left = ir.a[test]!;
	const right = ir.b[test]!;
	const canBeNumber = (value: number) => {
		const kinds = opcodeResultKinds(ir.op[value]!);
		return kinds === 0 || (kinds & NUMBER) !== 0;
	};
	return canBeNumber(left) && canBeNumber(right)
		? { left, right, whenTrue, whenFalse }
		: undefined;
}

/**
 * Which of its `kinds` a value can have in `block`, by the branches that lead there. None are
 * left in code that can't run.
 */
export function kindsIn(
	analysis: Pick<FamilyAnalysis, "proofs" | "dominators">,
	value: number,
	kinds: number,
	block: number,
): number {
	const { factStart, factBlocks, factKinds } = analysis.proofs;
	const end = factStart[value + 1]!;
	let left = kinds;
	for (let fact = factStart[value]!; fact < end; fact++)
		if (
			(left & ~factKinds[fact]!) !== 0 &&
			dominates(analysis.dominators, factBlocks[fact]!, block)
		)
			left &= factKinds[fact]!;
	return left;
}

/**
 * The kinds that a value of these `types` can have where operation `index` reads it. The code
 * of that operation may go by them. How a value is kept can't, as that is the same everywhere.
 */
export function kindsAt(
	analysis: FamilyAnalysis,
	types: Uint8Array,
	value: number,
	index: number,
): number {
	return analysis.proofs.testsKinds
		? kindsIn(analysis, value, types[value]!, analysis.blockOf[index]!)
		: types[value]!;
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

/** From `block` on, and in all that it dominates, there are at least `count`. */
export interface CountFact {
	readonly block: number;
	readonly count: number;
}

/**
 * What the branches on `length`, a value that is never negative, say about the least it can
 * be: those on whether it is zero and on how it compares with an integer. It is no NaN either,
 * so that is all these relations need.
 */
export function leastCounts(
	ir: FamilyIr,
	{ proofs }: Pick<FamilyAnalysis, "proofs">,
	length: number,
): Array<CountFact> {
	const { factStart, factBlocks, factTests, factRelations, factOthers } = proofs;
	const counts: Array<CountFact> = [];
	const leastOf = (fact: number): number => {
		if (factTests[fact] === 2 * length + 1) return 1;
		const relation = factRelations[fact]!;
		const other = factOthers[fact]!;
		if (relation === NO_RELATION || ir.op[other] !== Op.Number) return 0;
		const constant = ir.constants[ir.a[other]!]!;
		if (!Number.isInteger(constant)) return 0;
		if (relation === Relation.greater) return constant + 1;
		return relation === Relation.greaterEqual || relation === Relation.equal
			? constant
			: 0;
	};
	for (let fact = factStart[length]!; fact < factStart[length + 1]!; fact++) {
		const count = leastOf(fact);
		if (count > 0) counts.push({ block: factBlocks[fact]!, count });
	}
	return counts;
}

function returnedKinds(ir: FamilyIr, call: number): number {
	const callee = ir.callees[ir.a[call]!]!;
	return (callee.kind === "symbol" ? callee.returns : undefined) ?? ANY;
}

function resultCertain(ir: FamilyIr, call: number): boolean {
	const callee = ir.callees[ir.a[call]!]!;
	return callee.kind === "symbol" && callee.certain === true;
}

/**
 * Whether code that assumes the speculative types needs another version to leave for
 * when operation `index` turns out to give something else.
 */
export function speculatesResult(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index];
	if (mayGiveUnit(op!)) return givesUnit(ir, index);
	// An access that finds no element at its base leaves for the other version, whatever
	// the element is expected to be.
	if (
		op === Op.MathCall ||
		op === Op.ViewRead ||
		op === Op.ViewWrite ||
		op === Op.PresentRead ||
		op === Op.AccessorCall ||
		op === Op.Fields ||
		op === Op.GuessNumber ||
		op === Op.GuessString
	)
		return !mayReadPastEnd(ir, index) && !outlivesLook(ir, index);
	// The length of what an `IsView` held for is a Number in every version, and so is the
	// slot that a site remembers.
	if (op === Op.ViewLength || op === Op.FieldSlot) return false;
	if (isRead(op!)) return expectedRange(ir, index) !== undefined;
	if (!isGuardedCall(op!)) return false;
	const callee = ir.callees[ir.a[index]!]!;
	return callee.kind === "symbol" && callee.returns !== undefined && !callee.certain;
}

/** Whether any result of a family is a guess, so that its two kinds of types can differ. */
export function guessesResults(ir: FamilyIr): boolean {
	if (
		lacksFamilyFlag(ir, FamilyFlag.mathCalls) &&
		lacksFamilyFlag(ir, FamilyFlag.guards) &&
		lacksFamilyFlag(ir, FamilyFlag.elementReads) &&
		lacksFamilyFlag(ir, FamilyFlag.elementWrites) &&
		lacksFamilyFlag(ir, FamilyFlag.namedReads) &&
		lacksFamilyFlag(ir, FamilyFlag.methodCalls) &&
		lacksFamilyFlag(ir, FamilyFlag.builtinCalls)
	)
		return false;
	for (let index = 0; index < ir.length; index++)
		if (
			speculatesResult(ir, index) ||
			(ir.op[index] === Op.IsCallee && ir.c[index] === CalleeTest.found)
		)
			return true;
	return false;
}

const NO_TYPES = new Uint8Array();

/** Whether the kinds of a value depend on those of the values its operation reads. */
function readsKinds(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	switch (op) {
		case Op.Phi:
		case Op.Neg:
		case Op.BitNot:
		case Op.GuessNumber:
		case Op.GuessString:
			return true;
		case Op.ToNumber:
			return keepsBigInt(ir, index);
		case Op.Runtime: {
			return typeof runtimeResultRule(ir.a[index]!) === "function";
		}
		default:
			return isBinary(op) && !isComparison(op) && op !== Op.ShiftRightUnsigned;
	}
}

function callsSymbolConstructor(ir: FamilyIr, index: number): boolean {
	if (!ir.fixedBuiltins) return false;
	const callee = ir.a[index]!;
	const op = ir.op[index]!;
	if (op === Op.CallValue)
		return ir.op[callee] === Op.Global && ir.names[ir.a[callee]!] === "Symbol";
	if (
		op !== Op.CallMethod ||
		ir.op[callee] !== Op.GetNamed ||
		ir.names[ir.b[callee]!] !== "for"
	)
		return false;
	const owner = ir.a[callee]!;
	return ir.op[owner] === Op.Global && ir.names[ir.a[owner]!] === "Symbol";
}

/** The registry spelling proved by a locked call with a literal argument. */
export function registeredSymbolName(ir: FamilyIr, index: number): string | undefined {
	if (ir.op[index] !== Op.CallMethod || !callsSymbolConstructor(ir, index))
		return undefined;
	if (ir.c[index] === 1) return "undefined";
	const argument = ir.operands[ir.b[index]! + 1]!;
	return ir.op[argument] === Op.String ? ir.names[ir.a[argument]!] : undefined;
}

/** The kinds of a value when its operation decides them whatever it reads. */
export function kindsByOperation(ir: FamilyIr, index: number): number | undefined {
	const kinds = opcodeResultKinds(ir.op[index]!);
	if (kinds !== 0 && kinds !== ANY) return kinds;
	return readsKinds(ir, index) ? undefined : typeOf(ir, index, NO_TYPES, false);
}

/** The kinds that a value can have at most, whatever its operation reads. */
export function kindsAtMost(ir: FamilyIr, index: number): number {
	const op = ir.op[index]!;
	return kindsByOperation(ir, index) ?? (isBinary(op) ? binaryKinds(op, ANY, ANY) : ANY);
}

/**
 * The kinds of the value that an operation other than a phi or `Restore` makes of `types`,
 * which `places` cuts down to those that its operands have at the operation.
 */
export function typeOf(
	ir: FamilyIr,
	index: number,
	types: Uint8Array,
	speculate: boolean,
	places?: Pick<Places, "kindsAt">,
): number {
	const op = ir.op[index]!;
	if ((op === Op.CallValue || op === Op.CallMethod) && callsSymbolConstructor(ir, index))
		return Type.symbol;
	const kinds = opcodeResultKinds(op);
	if (kinds === ANY && op === Op.This) return receiverKinds(ir);
	if (kinds !== 0) return kinds;
	const a = ir.a[index]!;
	if (keepsBigInt(ir, index)) {
		const given = kindsWhere(places, types, a, index);
		return op === Op.Add ? sameNumeric(given) : numeric(given);
	}
	if (isBinary(op))
		return binaryKinds(
			op,
			kindsWhere(places, types, a, index),
			kindsWhere(places, types, ir.b[index]!, index),
		);
	switch (op) {
		case Op.Runtime: {
			if (a === READ_CONTEXT) return contextReadKinds(ir.contextKinds?.get(index) ?? ANY);
			if (speculate && canLoadCharCodeAt(ir, index)) return NUMBER;
			const result = runtimeResultRule(a);
			return typeof result === "number"
				? result
				: result(kindsWhere(places, types, ir.operands[ir.b[index]!]!, index));
		}
		case Op.Neg:
		case Op.BitNot:
			return (kindsWhere(places, types, a, index) & ~NOT_NUMERIC_BIGINT) === 0
				? NUMBER
				: NUMBER | Type.bigint;
		case Op.ToNumber:
			return NUMBER;
		case Op.ConstantRead:
			// Only a primitive initializer makes a constant that its own module reads this way.
			return ir.constantRefs[ir.a[index]!]!.specifier === null ? PRIMITIVE : ANY;
		case Op.ModuleRead:
			return cellKinds(ir.c[index]!);
		case Op.CaptureRead:
		case Op.ClosureRead:
			return captureKinds(ir.c[index]!);
		case Op.MathCall:
			return speculate ? NUMBER : ANY;
		case Op.GuessNumber:
			return speculate ? NUMBER : kindsWhere(places, types, a, index);
		case Op.GuessString:
			return speculate ? Type.string : kindsWhere(places, types, a, index);
		case Op.BuiltinCall:
			return BUILTINS[ir.a[index]!]!.returns;
		case Op.ViewRead:
			return (ir.a[index] === STRING_VIEW && !readsKeptString(ir, index)) ||
				(speculate && expectedRange(ir, index) !== undefined)
				? NUMBER
				: ANY;
		case Op.GetElement:
		case Op.CallMethod:
		case Op.AccessorCall:
		case Op.LengthRead:
		case Op.KeptRead:
			return speculate && expectedRange(ir, index) !== undefined ? NUMBER : ANY;
		case Op.Call:
			return returnedKinds(ir, index);
		case Op.Param:
			return ir.signature?.parameters[ir.a[index]!] ?? ANY;
		case Op.Element: {
			const producer = ir.a[index]!;
			if (!leavesFields(ir.op[producer]!)) return ANY;
			const callee = ir.callees[ir.a[producer]!]!;
			return (callee.kind === "symbol" && callee.fields?.[ir.b[index]!]) || ANY;
		}
		case Op.GuardedCallValue:
		case Op.GuardedCallMethod:
			return speculate || resultCertain(ir, index) ? returnedKinds(ir, index) : ANY;
		case Op.GetNamed:
			if (speculate && expectedRange(ir, index) !== undefined) return NUMBER;
			return ir.c[index]! <= 0 ||
				(isGuardedCall(ir.op[a]!) && !speculate && !resultCertain(ir, a))
				? ANY
				: ir.c[index]!;
		default:
			return ANY;
	}
}

/** The kinds of an arithmetic or bitwise operator other than `>>>`, whose result is a Number. */
function binaryKinds(op: number, left: number, right: number): number {
	if (op !== Op.Add)
		// A Number on either side makes a BigInt on the other throw instead.
		return (left & ~NOT_NUMERIC_BIGINT) === 0 || (right & ~NOT_NUMERIC_BIGINT) === 0
			? NUMBER
			: NUMBER | Type.bigint;
	if ((left & ~NUMBER_LIKE) === 0 && (right & ~NUMBER_LIKE) === 0) return NUMBER;
	// A string on either side makes `+` concatenate whatever the other converts to.
	if (left === Type.string || right === Type.string) return Type.string;
	// A BigInt comes from a BigInt operand, or from what an object converts to.
	return ((left | right) & ~NOT_NUMERIC_BIGINT) === 0
		? NUMBER | Type.string
		: NUMBER | Type.string | Type.bigint;
}

/**
 * The kinds of `this`. Only `new` and `super` run a base constructor, and both make its object
 * before that, which stays its receiver whatever it returns. A derived one starts without a
 * receiver, which a read before `super` returns has to find out, and any other function gets
 * what its caller passes.
 */
function receiverKinds(ir: FamilyIr): number {
	return ir.classConstructor === "base" ? Type.object : ANY;
}
