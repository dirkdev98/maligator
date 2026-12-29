import { FamilyAnalysis } from "./analysis.ts";
import { blocksOfOtherCallees, blocksWithoutGuesses } from "./callee-tests.ts";
import type { Growth } from "./code-size.ts";
import { dominates } from "./dominators.ts";
import { effectsOf } from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import {
	argumentVectors,
	ARRAY_VIEW,
	CalleeTest,
	FamilyFlag,
	forEachValueOperand,
	hasFamilyFlag,
	hasLoop,
	isBinary,
	isComparison,
	lacksFamilyFlag,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
	toGraph,
	ViewTest,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { readReaching } from "./reaching-values.ts";
import { Effect, primitiveRuntimeEffects, runtime } from "./runtime-operations.ts";
import { kindsIn, Relation } from "./types.ts";
import { PRIMITIVE, Type, TYPEOF_ANSWERS } from "./value-types.ts";
import { expectedView } from "./views.ts";

/**
 * A fast version of small inner loops over arrays. One guard before the loop asks what
 * every access in it would ask again: whether each receiver is a typed array of the kind
 * its `new` names, with memory, or else an Array that keeps every element in its dense
 * store. Where it holds, the loop runs as a copy whose accesses read and write at an
 * address that was looked up once. Where it doesn't, the loop runs as it was.
 *
 * What the guard found holds until code of the program or a built-in function runs, so
 * only a loop in which nothing can is copied. The types that decide this are the
 * guessed ones: code that guesses leaves for the version without guesses where a guess
 * fails, and that version trusts no base (see `Op.ViewRead`). So an iteration that
 * goes wrong in the middle goes on there, after what already ran.
 *
 * A `for-of` over such an Array is a loop by index too: each step of an Array's own
 * iterator reads the length and then the element at a counter. The copy keeps that
 * counter itself and leaves the record of the iteration as it was opened.
 *
 * A read of a property by name is part of most such loops. Its site remembers a shape that
 * has the name as a field, and where. The guard asks each site for that once, and the copy
 * tests the shape of an object once for all the reads of it that follow, each of which is
 * then a load. An object of another shape ends the copy as a failed guess does.
 *
 * The body of a function that the loop calls may be in the loop already, behind a test of
 * the callee with the call for any other one beside it. The guard asks that test for a
 * function from before the loop. A method is read from each object anew, but objects of one
 * shape with one prototype inherit the same one, which the site of the read remembers as
 * well. So the guard asks the site for the method and for that prototype, and the copy only
 * compares the prototype of each object. Either way the copy never gets to the call.
 */

const GET_ITERATOR = runtime("getIterator");
const ITERATOR_STEP = runtime("iteratorStep");
const ITERATOR_CLOSE = runtime("iteratorClose");
const ITERATOR_CLOSE_QUIETLY = runtime("iteratorCloseQuietly");
const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");
const TYPEOF_NUMBER = TYPEOF_ANSWERS.findIndex(({ answer }) => answer === "number");
const TYPEOF_UNDEFINED = TYPEOF_ANSWERS.findIndex(({ answer }) => answer === "undefined");

interface Receiver {
	readonly value: number;
	/**
	 * The `TypedArrayKind` that its `new` names, or `ARRAY_VIEW`: a receiver that nothing
	 * names a kind for is taken for an Array.
	 */
	readonly kind: number;
	/** The reads of its `length` in the loop. */
	readonly lengths: Array<number>;
	/** Whether the loop stores to its elements. */
	stores: boolean;
	/**
	 * Whether a guess in the loop takes an element of it for a Number where the element may
	 * still be `undefined`, as a missing one reads.
	 */
	guessed: boolean;
	/** Whether the loop asks of an element of it whether it is missing. */
	asked: boolean;
}

interface Access {
	readonly receiver: Receiver;
	/** The Number that names the element. */
	readonly key: number;
	/**
	 * The value that a branch on the way found the key below, when the key is an index: a
	 * read of a receiver's length in the loop, or a Number from outside it. The guard
	 * finds it at most the length of this receiver. Or -1, and the access compares.
	 */
	readonly limit: number;
}

/**
 * An iteration that the header of a loop steps and whose copy counts for itself. Nothing
 * can tell: the record is opened anew for every time the loop is entered and only this
 * step moves it, and while the built-ins are fixed, ending the iteration of an Array
 * calls nothing that could ask where it stood.
 */
interface Cursor {
	/** The `getIterator` that the guard asks whether it goes over an Array by index. */
	readonly record: number;
	/** The step, which the test for the end and the branch on it follow. */
	readonly step: number;
	readonly receiver: Receiver;
}

interface Version {
	readonly header: number;
	readonly blocks: ReadonlyArray<number>;
	/** The one block outside the loop that jumps to its header. */
	readonly entering: number;
	readonly receivers: ReadonlyArray<Receiver>;
	readonly accesses: ReadonlyMap<number, Access>;
	/** Values from before the loop that the guard finds to be Numbers, which the copy counts on. */
	readonly numbers: ReadonlyArray<number>;
	/** Whether the copy only runs no code if what follows from `numbers` are Numbers too. */
	readonly assumes: boolean;
	readonly cursor: Cursor | undefined;
	/** The reads in the loop whose results the copy takes for Numbers, each with a guess. */
	readonly taken: ReadonlySet<number>;
	/**
	 * Per read of a field in the loop: the read of the same object that comes before it on
	 * every way and tests the shape for it, or the read itself.
	 */
	readonly fields: ReadonlyMap<number, number>;
	/** Those of the `fields` that read a method, with the test of the callee that each is for. */
	readonly methods: ReadonlyMap<number, number>;
	/** The tests of a callee whose function is from before the loop. */
	readonly callees: ReadonlyArray<number>;
}

function isStep(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === ITERATOR_STEP;
}

function isLengthRead(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.GetNamed && ir.names[ir.b[index]!] === "length";
}

/**
 * Whether an operation reads a property that an object may have as a field of its own.
 * Arrays, typed arrays and strings have no such `length`, and a read with a hint is of
 * what a call or a literal just made, which is no object that a loop goes over.
 */
function isFieldRead(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.GetNamed && ir.c[index] === 0 && !isLengthRead(ir, index);
}

/** The value that an operation asks about its kind, or -1. */
function askedForKind(ir: FamilyIr, index: number): number {
	return ir.op[index] === Op.TypeofIs ? ir.a[index]! : askedWhetherMissing(ir, index);
}

/** The value that an operation asks of whether it is `undefined`, or -1. */
function askedWhetherMissing(ir: FamilyIr, index: number): number {
	const [a, b] = [ir.a[index]!, ir.b[index]!];
	switch (ir.op[index]) {
		case Op.IsNullish:
			return a;
		case Op.TypeofIs:
			return b === TYPEOF_UNDEFINED ? a : -1;
		case Op.StrictEq:
		case Op.StrictNe:
			return ir.op[b] === Op.Undefined ? a : ir.op[a] === Op.Undefined ? b : -1;
		default:
			return -1;
	}
}

/** Loops of one family that get a version. Each is searched for in all of the family. */
const MAX_VERSIONS = 4;
/** Values that one guard asks to be Numbers. */
const MAX_NUMBERS = 4;
/** Blocks with one way in between a `getIterator` and the loop that steps it. */
const MAX_BLOCKS_BEFORE = 4;
/** What a copy that counts for itself adds to its loop and its guard. */
const CURSOR_OPERATIONS = 10;
/**
 * Reads of fields in one copy. Each keeps a slot in a register or the frame for as long
 * as the loop runs.
 */
const MAX_FIELDS = 8;

/** Operations that run no code of the program and call no built-in function, given primitives. */
function isQuietOperation(op: number): boolean {
	switch (op) {
		case Op.Number:
		case Op.Undefined:
		case Op.Boolean:
		case Op.Null:
		case Op.String:
		case Op.Neg:
		case Op.Not:
		case Op.ToNumber:
		case Op.BitNot:
		case Op.TypeOf:
		case Op.IsEmpty:
		case Op.IsNullish:
		case Op.TypeofIs:
		case Op.Int32Of:
		case Op.GuessNumber:
		case Op.CaptureRead:
		case Op.Runtime:
			return true;
		default:
			return isBinary(op);
	}
}

function isRelational(op: number): boolean {
	return op === Op.Lt || op === Op.Le || op === Op.Gt || op === Op.Ge;
}

/** Operators that a program hardly uses on anything but Numbers, whatever their operands are. */
function isForNumbers(op: number, a: number): boolean {
	return (
		(op === Op.Runtime && (a === TO_NUMERIC || a === NUMERIC_UPDATE)) ||
		op === Op.Neg ||
		op === Op.ToNumber ||
		op === Op.BitNot ||
		(isBinary(op) && op !== Op.Add && !isComparison(op))
	);
}

/** Whether an operation that isn't quiet for its operands as they are is so once they are Numbers. */
function isQuietForNumbers(op: number, a: number): boolean {
	if (op === Op.Runtime)
		return (
			((primitiveRuntimeEffects(a) ?? Effect.reenters) &
				(Effect.reenters | Effect.writes)) ===
			0
		);
	return op === Op.Neg || op === Op.ToNumber || op === Op.BitNot || isBinary(op);
}

/**
 * Whether an operation can be in a loop with a version, whatever its operands are. The
 * types are only asked about a loop that has nothing else.
 */
function mayBeQuiet(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	return (
		op === Op.Phi ||
		op === Op.Jump ||
		op === Op.Branch ||
		op === Op.Check ||
		op === Op.GetElement ||
		op === Op.SetElement ||
		op === Op.PropertyKey ||
		op === Op.IsCallee ||
		isLengthRead(ir, index) ||
		isFieldRead(ir, index) ||
		isQuietOperation(op)
	);
}

/** What the kinds of the operands of an operation say about it, for `effectsOf`. */
function factsOf(kindsOf: (value: number) => number): EffectFacts {
	return {
		isPrimitive: (value) => (kindsOf(value) & ~PRIMITIVE) === 0,
		mayBeString: (value) => (kindsOf(value) & Type.string) !== 0,
	};
}

/** Whether an operation that is no access to an element can run code of the program. */
function isQuiet(ir: FamilyIr, index: number, facts: EffectFacts): boolean {
	const op = ir.op[index]!;
	return (
		op === Op.Phi ||
		op === Op.Jump ||
		op === Op.Branch ||
		op === Op.Check ||
		(isQuietOperation(op) &&
			(effectsOf(ir, index, facts) & (Effect.reenters | Effect.writes)) === 0)
	);
}

/**
 * Whether no loop with an access at a base can run code, by the types of the family as it
 * is now. A copy that was made on the assumption that some values come out as Numbers is
 * only kept if they did.
 */
function staysQuiet(analysis: FamilyAnalysis): boolean {
	const { ir } = analysis;
	const loops = analysis.loops;
	if (loops === undefined) return false;
	const { innermost } = loops;
	const fast = new Set<number>();
	for (let block = 0; block < ir.blocks; block++)
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index];
			if (op !== Op.ViewRead && op !== Op.ViewWrite && op !== Op.LengthRead) continue;
			if (innermost[block] === 0) return false;
			fast.add(innermost[block]!);
		}
	const unguessed = blocksWithoutGuesses(ir, analysis);
	const loads = (op: number | undefined) =>
		op === Op.IsCallee ||
		op === Op.MethodRead ||
		op === Op.ViewRead ||
		op === Op.ViewWrite ||
		op === Op.LengthRead ||
		op === Op.Fields ||
		op === Op.FieldRead;
	const types = analysis.speculativeTypes;
	const facts = factsOf((value) => types[value]!);
	for (let block = 0; block < ir.blocks; block++) {
		if (!fast.has(innermost[block]!) || (unguessed?.[block] ?? 0) !== 0) continue;
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index];
			if (loads(op)) continue;
			if (
				op === Op.PropertyKey
					? types[ir.b[index]!] !== Type.number
					: !isQuiet(ir, index, facts)
			)
				return false;
		}
	}
	return true;
}

/**
 * The inner loops that get a version, in the order of their headers. A loop qualifies
 * when one block enters it, nothing in it can run other code, and every access to an
 * element in it is to an object from outside the loop. A store to an Array past its end
 * gives it another store, so each has to be at an index that is known to be below the
 * length.
 */
function chooseLoops(
	analysis: FamilyAnalysis,
	growth: Growth,
	guesses: boolean,
): Array<Version> {
	const { ir, blockOf, dominators } = analysis;
	const loops = analysis.loops;
	if (loops === undefined) return [];
	const { innermost, start, end } = loops;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const members = new Map<number, Array<number>>();
	for (let block = 0; block < ir.blocks; block++) {
		const header = innermost[block]! - 1;
		if (header < 0 || end[header]! - start[header]! !== 1) continue;
		const blocks = members.get(header);
		if (blocks === undefined) members.set(header, [block]);
		else blocks.push(block);
	}
	// The call for another function runs only without guesses, if the copy takes the test.
	const others = blocksOfOtherCallees(
		ir,
		analysis,
		(test) => ir.c[test] === CalleeTest.calls && innermost[blockOf[test]!] !== 0,
	);
	const isOther = (block: number) => (others?.[block] ?? 0) !== 0;
	for (const [header, blocks] of members) {
		let elements = 0;
		let fits = true;
		for (const block of blocks) {
			if (isOther(block)) continue;
			for (
				let index = ir.blockStart[block]!;
				fits && index < ir.blockStart[block + 1]!;
				index++
			) {
				fits = mayBeQuiet(ir, index);
				if (
					ir.op[index] === Op.GetElement ||
					ir.op[index] === Op.SetElement ||
					isStep(ir, index)
				)
					elements++;
			}
		}
		if (!fits || elements === 0) members.delete(header);
	}
	if (members.size === 0) return [];
	// Asking what these are would build an array that the uses in the loop get by without.
	const { of: readFromFrame } = argumentVectors(ir, analysis.uses, () => true);
	const types = analysis.speculativeTypes;
	const facts = factsOf((value) => types[value]!);
	/** The kinds of a value in a copy, where a phi takes nothing from a call for another callee. */
	const kindsInCopy = (value: number): number => {
		if (others === undefined || ir.op[value] !== Op.Phi) return types[value]!;
		const { phiStart, phiValues, phiJumps } = analysis.phis;
		let kinds = 0;
		for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++)
			if (!isOther(blockOf[phiJumps[entry]!]!)) kinds |= types[phiValues[entry]!]!;
		return kinds;
	};
	const factsInCopy = factsOf(kindsInCopy);
	const isNumber = (value: number) => types[value] === Type.number;
	const integerOf = (value: number): number | undefined => {
		if (ir.op[value] !== Op.Number) return undefined;
		const constant = ir.constants[ir.a[value]!]!;
		return Number.isInteger(constant) ? constant : undefined;
	};
	/** Whether `value` counts up from integers that aren't negative, so it stays such an integer. */
	const countsUp = (value: number): boolean => {
		if (ir.op[value] !== Op.Phi) return false;
		const { phiStart, phiValues } = analysis.phis;
		for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++) {
			const input = phiValues[entry]!;
			if (input === value || (integerOf(input) ?? -1) >= 0) continue;
			if (ir.op[input] !== Op.Add) return false;
			const [left, right] = [ir.a[input]!, ir.b[input]!];
			const step = left === value ? right : right === value ? left : -1;
			if (step < 0 || (integerOf(step) ?? -1) < 0) return false;
		}
		return true;
	};
	/** Whether every turn of the loop that a phi is of takes something off it. */
	const countsDown = (value: number, isInside: (value: number) => boolean): boolean => {
		const { phiStart, phiValues } = analysis.phis;
		let counts = false;
		for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++) {
			const input = phiValues[entry]!;
			if (input === value || !isInside(input)) continue;
			const by = integerOf(ir.b[input]!) ?? 0;
			const isLess =
				(ir.op[input] === Op.Sub && by > 0) || (ir.op[input] === Op.Add && by < 0);
			if (!isLess || ir.a[input] !== value) return false;
			counts = true;
		}
		return counts;
	};
	/**
	 * Whether a key may go up with the turns of a loop. A store at such a key is how a
	 * program appends to an Array, which gives it another store.
	 */
	const climbs = (key: number, isInside: (value: number) => boolean): boolean => {
		if (!isInside(key)) return false;
		switch (ir.op[key]) {
			case Op.Phi:
				return !countsDown(key, isInside);
			case Op.Add:
				return climbs(ir.a[key]!, isInside) || climbs(ir.b[key]!, isInside);
			case Op.Sub:
				return climbs(ir.a[key]!, isInside);
			default:
				return false;
		}
	};
	/**
	 * The value that a branch which every way to `block` took found `key` below, or -1. One
	 * that is the length of `receiver` needs no look by the guard, so it comes first.
	 */
	const limitOf = (
		key: number,
		block: number,
		receiver: number,
		isInside: (value: number) => boolean,
		isReceiver: (value: number) => boolean,
		isGuessed: (value: number) => boolean,
	): number => {
		const counter = ir.op[key] === Op.PropertyKey ? ir.b[key]! : key;
		if (!countsUp(counter)) return -1;
		const { factStart, factBlocks, factRelations, factOthers } = analysis.proofs;
		let found = -1;
		for (let fact = factStart[counter]!; fact < factStart[counter + 1]!; fact++) {
			const limit = factOthers[fact]!;
			if (
				factRelations[fact] !== Relation.less ||
				!dominates(dominators, factBlocks[fact]!, block)
			)
				continue;
			if (isInside(limit)) {
				if (!isLengthRead(ir, limit) || !isReceiver(ir.a[limit]!)) continue;
				if (ir.a[limit] === receiver) return limit;
			} else if (!isNumber(limit) && !isGuessed(limit)) continue;
			if (found < 0) found = limit;
		}
		return found;
	};
	/**
	 * The iteration that the loop steps at `step`, the first operation of its header, if a
	 * copy can count for it: the header only steps and leaves at the end, the element is
	 * read only where a step gave one, and the record only by this step and by what ends
	 * the iteration.
	 */
	const cursorAt = (
		step: number,
		entering: number,
		receiverOf: (value: number) => Receiver | undefined,
	): Cursor | undefined => {
		const branch = step + 2;
		const record = ir.operands[ir.b[step]!]!;
		if (
			!ir.fixedBuiltins ||
			ir.op[step + 1] !== Op.IsEmpty ||
			ir.a[step + 1] !== step ||
			ir.op[branch] !== Op.Branch ||
			ir.a[branch] !== step + 1 ||
			ir.op[record] !== Op.Runtime ||
			ir.a[record] !== GET_ITERATOR
		)
			return undefined;
		const [out, into] = [ir.b[branch]!, ir.c[branch]!];
		const ways = (block: number) =>
			predecessorStart[block + 1]! - predecessorStart[block]!;
		if (innermost[out] === innermost[blockOf[step]!] || ways(into) !== 1)
			return undefined;
		const { userStart, users } = analysis.uses;
		for (let use = userStart[step]!; use < userStart[step + 1]!; use++) {
			const user = users[use]!;
			if (user !== step + 1 && !dominates(dominators, into, blockOf[user]!))
				return undefined;
		}
		for (let use = userStart[record]!; use < userStart[record + 1]!; use++) {
			const user = users[use]!;
			if (user === step) continue;
			const ends = ir.a[user] === ITERATOR_CLOSE || ir.a[user] === ITERATOR_CLOSE_QUIETLY;
			if (ir.op[user] !== Op.Runtime || !ends) return undefined;
		}
		// The counter of the copy starts at the first element, so every way into the loop
		// has to come from where the iteration was opened.
		let from = entering;
		for (let before = 0; from !== blockOf[record]; before++) {
			if (before === MAX_BLOCKS_BEFORE || ways(from) !== 1) return undefined;
			from = predecessors[predecessorStart[from]!]!;
		}
		const receiver = receiverOf(ir.operands[ir.b[record]!]!);
		return receiver?.kind === ARRAY_VIEW ? { record, step, receiver } : undefined;
	};

	/**
	 * The test of a callee that the method which `read` gives is for, or -1: nothing else may
	 * read it but the call for another function.
	 */
	const testOfMethod = (read: number): number => {
		const { userStart, users } = analysis.uses;
		const { takerStart } = analysis.takers;
		if (others === undefined || takerStart[read] !== takerStart[read + 1]) return -1;
		let found = -1;
		for (let use = userStart[read]!; use < userStart[read + 1]!; use++) {
			const user = users[use]!;
			if (ir.op[user] === Op.IsCallee && !isOther(blockOf[user]!)) {
				if (found >= 0) return -1;
				found = user;
			}
		}
		for (let use = userStart[read]!; use < userStart[read + 1]!; use++) {
			const user = users[use]!;
			if (user !== found && others[blockOf[user]!] !== found + 1) return -1;
		}
		return found;
	};

	const chosen: Array<Version> = [];
	let left = growth.operations;
	for (const [header, blocks] of members) {
		if (chosen.length === MAX_VERSIONS) break;
		let size = 0;
		for (const block of blocks) size += ir.blockStart[block + 1]! - ir.blockStart[block]!;
		if (size > left) continue;
		let entering = -1;
		let entries = 0;
		for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
			const from = predecessors[at]!;
			if (innermost[from] === header + 1) continue;
			entering = from;
			entries++;
		}
		if (entries !== 1 || ir.op[ir.blockStart[entering + 1]! - 1] !== Op.Jump) continue;
		const receivers = new Map<number, Receiver>();
		const accesses = new Map<number, Access>();
		const isInside = (value: number) => innermost[blockOf[value]!] === header + 1;
		const receiverOf = (value: number): Receiver | undefined => {
			const known = receivers.get(value);
			if (known !== undefined) return known;
			if (isInside(value) || readFromFrame.has(value)) return undefined;
			const expected = expectedView(ir, value);
			if (expected < 0 && (types[value]! & Type.object) === 0) return undefined;
			const kind = expected < 0 ? ARRAY_VIEW : expected;
			const receiver: Receiver = {
				value,
				kind,
				lengths: [],
				stores: false,
				guessed: false,
				asked: false,
			};
			receivers.set(value, receiver);
			return receiver;
		};
		let first = ir.blockStart[header]!;
		while (ir.op[first] === Op.Phi) first++;
		const cursor = isStep(ir, first) ? cursorAt(first, entering, receiverOf) : undefined;
		// A step that the copy can't take runs code.
		if (isStep(ir, first) && cursor === undefined) continue;
		const numbers = new Set<number>();
		const taken = new Set<number>();
		// Reads with a guess of their own.
		const guessed = new Set<number>();
		// Reads that give what an earlier one gave, which was a Number.
		const repeated = new Set<number>();
		const gaveNumber = (read: number) =>
			taken.has(read) || guessed.has(read) || repeated.has(read);
		const askedAbout = new Set<number>();
		let assumes = false;
		/**
		 * Whether there is a place for a guess about what a read gives. Nothing comes between
		 * one that may throw and the check for that, so it goes in the block after those.
		 */
		const canGuess = (read: number): boolean => {
			const end = ir.blockStart[blockOf[read]! + 1]! - 1;
			if (ir.op[end] !== Op.Check) return true;
			const next = ir.b[end]!;
			return (
				innermost[next] === header + 1 &&
				predecessorStart[next + 1]! - predecessorStart[next]! === 1
			);
		};
		/**
		 * Whether a value is what the loop reads from an object, which can be anything that
		 * was stored there.
		 */
		const isUnknownRead = (value: number) =>
			isInside(value) &&
			!isNumber(value) &&
			(value === cursor?.step ||
				isFieldRead(ir, value) ||
				(ir.op[value] === Op.GetElement && expectedView(ir, ir.a[value]!) < 0));
		/**
		 * Whether a value is a Number, or with `guesses` may be found to be one: by the guard
		 * if it is from before the loop, and else by the types of the copy. What the loop
		 * reads from an object is taken for one only where its use says so.
		 */
		const asNumber = (value: number, saysSo = false): boolean => {
			if (isNumber(value)) return true;
			if (!guesses || (types[value]! & Type.number) === 0) return false;
			assumes = true;
			if (!isInside(value)) numbers.add(value);
			// What the loop starts a variable with decides what it can hold.
			else if (ir.op[value] === Op.Phi && blockOf[value] === header) {
				const jump = ir.blockStart[entering + 1]! - 1;
				return asNumber(ir.operands[ir.b[jump]! + value - ir.blockStart[header]!]!);
			} else if (isUnknownRead(value)) {
				if (repeated.has(value)) return true;
				if (!saysSo || !canGuess(value)) return taken.has(value);
				taken.add(value);
				// A missing element is no Number.
				const receiver = readOf(value);
				if (receiver !== undefined) receiver.guessed = true;
			}
			return true;
		};
		/** The receiver that a value is an element of, as the loop reads it. */
		const readOf = (value: number): Receiver | undefined =>
			value < 0
				? undefined
				: value === cursor?.step
					? cursor.receiver
					: ir.op[value] === Op.GetElement
						? receiverOf(ir.a[value]!)
						: undefined;
		const fields = new Map<number, number>();
		const methods = new Map<number, number>();
		const callees: Array<number> = [];
		// The last store to an element. Blocks come in an order that every turn follows, so a
		// second read of an element gives a Number where the first did, unless it is before this.
		let stored = -1;
		let fits = true;
		let elements = cursor === undefined ? 0 : 1;
		for (const block of blocks) {
			if (isOther(block)) continue;
			for (
				let index = ir.blockStart[block]!;
				fits && index < ir.blockStart[block + 1]!;
				index++
			) {
				const op = ir.op[index]!;
				const [a, b, c] = [ir.a[index]!, ir.b[index]!, ir.c[index]!];
				if (index === cursor?.step) continue;
				const asked = readOf(askedWhetherMissing(ir, index));
				if (asked !== undefined) asked.asked = true;
				askedAbout.add(askedForKind(ir, index));
				if (op === Op.GetElement || op === Op.SetElement) {
					const receiver = receiverOf(a);
					// The key of a read-modify-write was converted for this receiver. Without guesses
					// that may run code, so what could be an object there is only converted once.
					const converted = ir.op[b] === Op.PropertyKey && ir.a[b] === a;
					const number = converted ? ir.b[b]! : b;
					const key =
						converted && (analysis.types[number]! & Type.object) !== 0 ? b : number;
					if (receiver === undefined || !asNumber(number, true)) fits = false;
					else {
						const limit = limitOf(
							b,
							block,
							a,
							isInside,
							(value) => receivers.has(value),
							(value) => numbers.has(value),
						);
						if (op === Op.GetElement)
							for (const [read, earlier] of accesses)
								if (
									read > stored &&
									gaveNumber(read) &&
									earlier.receiver === receiver &&
									earlier.key === key &&
									dominates(dominators, blockOf[read]!, block) &&
									canGuess(index)
								)
									repeated.add(index);
						if (op === Op.SetElement) {
							stored = index;
							receiver.stores = true;
							// A typed array converts what it stores, which runs no code for a Number.
							fits =
								receiver.kind === ARRAY_VIEW
									? limit >= 0 || !climbs(number, isInside)
									: asNumber(c, true);
						}
						accesses.set(index, { receiver, key, limit });
						elements++;
					}
				} else if (isLengthRead(ir, index)) {
					const receiver = receiverOf(a);
					fits = receiver !== undefined;
					receiver?.lengths.push(index);
				} else if (isFieldRead(ir, index)) {
					fits = (types[a]! & Type.object) !== 0 && fields.size < MAX_FIELDS;
					let tested = index;
					for (const [read, first] of fields)
						if (ir.a[read] === a && dominates(dominators, blockOf[read]!, block)) {
							if (read === first) tested = read;
							// No store in the loop is to a property that has a name.
							if (ir.b[read] === b && gaveNumber(read) && canGuess(index))
								repeated.add(index);
						}
					fields.set(index, tested);
					const test = testOfMethod(index);
					if (test >= 0 && isInside(test)) methods.set(index, test);
				} else if (op === Op.IsCallee) {
					fits = c === CalleeTest.calls && (methods.get(b) === index || !isInside(b));
					if (!isInside(b)) callees.push(index);
				} else if (op === Op.PropertyKey)
					// Converting a Number for an object runs no code.
					fits = receiverOf(a) !== undefined && asNumber(b, true);
				else if (op === Op.GuessNumber) {
					guessed.add(a);
					const read = readOf(a);
					if (
						read !== undefined &&
						(kindsIn(analysis, a, types[a]!, block) & Type.undefined) !== 0
					)
						read.guessed = true;
				} else if (isQuiet(ir, index, facts)) continue;
				else if (isQuiet(ir, index, factsInCopy)) assumes = true;
				else {
					fits = isQuietForNumbers(op, a);
					// Two unknown values that are added or compared are as likely strings.
					const saysSo =
						isForNumbers(op, a) ||
						(op === Op.Add && (isNumber(a) || isNumber(b))) ||
						(isRelational(op) && !(isUnknownRead(a) && isUnknownRead(b)));
					forEachValueOperand(ir, index, (value) => {
						fits &&= asNumber(value, saysSo);
					});
				}
			}
			if (!fits) break;
		}
		if (!fits || elements === 0 || numbers.size > MAX_NUMBERS) continue;
		// A program that asks what a value is expects something else as well.
		if ([...taken].some((value) => askedAbout.has(value))) continue;
		// What an Array or a typed array has under a name is hardly ever a field of its shape.
		if ([...fields.keys()].some((read) => receivers.has(ir.a[read]!))) continue;
		// A test and what it found per receiver and Number, a comparison per limit, and per
		// field what its site remembers, a test of that, and at most a test of the shape.
		const guards =
			4 * receivers.size +
			3 * numbers.size +
			2 * accesses.size +
			4 * fields.size +
			2 * callees.length +
			taken.size +
			repeated.size +
			2 +
			(cursor === undefined ? 0 : CURSOR_OPERATIONS);
		if (size + guards > left) continue;
		left -= size + guards;
		chosen.push({
			header,
			blocks,
			entering,
			receivers: [...receivers.values()],
			accesses,
			numbers: [...numbers],
			assumes,
			cursor,
			taken: new Set([...taken, ...repeated]),
			fields,
			methods,
			callees,
		});
	}
	return chosen;
}

/** Whether a family has a loop that a copy could count for. */
function stepsIterations(ir: FamilyIr): boolean {
	if (!ir.fixedBuiltins || lacksFamilyFlag(ir, FamilyFlag.runtime)) return false;
	for (let index = 0; index < ir.length; index++) if (isStep(ir, index)) return true;
	return false;
}

/**
 * Gives the loops that qualify a fast version. `growth` is what the family may still
 * grow by, and a copy takes as many operations as its loop has.
 */
export function versionLoops(ir: FamilyIr, growth: Growth): FamilyIr {
	if (
		!hasLoop(ir) ||
		ir.async === true ||
		ir.generator === true ||
		hasFamilyFlag(ir, FamilyFlag.await) ||
		hasFamilyFlag(ir, FamilyFlag.suspend) ||
		(lacksFamilyFlag(ir, FamilyFlag.elementReads) &&
			lacksFamilyFlag(ir, FamilyFlag.elementWrites) &&
			!stepsIterations(ir))
	)
		return ir;
	// A copy that assumes Numbers is checked against the types of the family it is in. If
	// one doesn't hold, the loops that assume nothing get their versions alone.
	for (const guesses of [true, false]) {
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		const chosen = chooseLoops(analysis, growth, guesses);
		if (chosen.length === 0) {
			analysis.handOver();
			return ir;
		}
		const graph = toGraph(ir);
		const copies = new Copies(ir, graph, chosen);
		copies.make();
		const find = readReaching(graph, copies.definitions, (message) => {
			throw new Error(`${ir.name}: ${message}`);
		});
		const versioned = analysis.layOut(graph, find);
		const next = analysis.replace(versioned);
		if (chosen.every(({ assumes }) => !assumes) || staysQuiet(next)) {
			next.handOver();
			return versioned;
		}
		next.finish();
	}
	return ir;
}

/** Writes the copies of loops into the graph of their family. */
class Copies {
	readonly #ir: FamilyIr;
	readonly #graph: Graph;
	readonly #versions: ReadonlyArray<Version>;
	/** Per value of a loop with a version: the value that the copy has for it. */
	readonly #copyOf: Int32Array;
	/** Per value: the version whose loop defines it, or -1. */
	readonly #owner: Int32Array;
	/**
	 * Per value of a loop with a version: the blocks of the copy, which end with the
	 * copy's value in its place. Code after the loop reads whichever of the two ran.
	 */
	readonly definitions = new Map<number, Map<number, number>>();

	constructor(ir: FamilyIr, graph: Graph, versions: ReadonlyArray<Version>) {
		this.#ir = ir;
		this.#graph = graph;
		this.#versions = versions;
		this.#copyOf = new Int32Array(ir.length).fill(-1);
		this.#owner = new Int32Array(ir.length).fill(-1);
	}

	#add(op: number, a: number, b: number, c: number, position: number): number {
		const graph = this.#graph;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	}

	#block(): number {
		this.#graph.edges.push([]);
		return this.#graph.blocks.push([]) - 1;
	}

	#list(values: ReadonlyArray<number>): number {
		const { operands } = this.#graph;
		const first = operands.length;
		for (const value of values) operands.push(value);
		return first;
	}

	/**
	 * The bits of `ViewTest` that the guard asks of a receiver. An Array that the loop only
	 * reads may have holes where the loop asks whether an element is missing: its reads
	 * then compare once more, which an Array without holes pays for too, so a loop that
	 * shows no sign of expecting them goes without. Nor where a hole would end the copy: a
	 * guess that an element is a Number fails for the `undefined` that a hole reads as, and
	 * the loop as it was gets over that sooner.
	 */
	#asks({ kind, lengths, stores, guessed, asked }: Receiver): number {
		if (kind !== ARRAY_VIEW) return lengths.length > 0 ? ViewTest.length : 0;
		if (stores) return ViewTest.stores;
		return this.#ir.fixedBuiltins && asked && !guessed ? ViewTest.holes : 0;
	}

	/** Copies every loop and puts its guard on the way in. */
	make(): void {
		for (const [number, version] of this.#versions.entries()) this.#copy(number, version);
	}

	#copy(number: number, version: Version) {
		const { header, blocks, entering, receivers, accesses, numbers, cursor } = version;
		const { taken, fields, methods, callees } = version;
		const ir = this.#ir;
		const graph = this.#graph;
		const copyOf = this.#copyOf;
		const owner = this.#owner;
		const last = graph.blocks[entering]!.pop()!;
		const position = ir.position[last]!;
		const copied = new Map<number, number>();
		for (const block of blocks) copied.set(block, this.#block());

		// What the guard finds of each receiver, in the block after its test.
		const bases = new Map<Receiver, number>();
		const lengths = new Map<Receiver, number>();
		/** Per receiver that may have holes: how many of its elements are known to be present. */
		const presents = new Map<Receiver, number>();
		const found = new Map<Receiver, Array<number>>();
		const byValue = new Map<number, Receiver>();
		for (const receiver of receivers) {
			const { value, kind } = receiver;
			byValue.set(value, receiver);
			const holes = this.#asks(receiver) & ViewTest.holes;
			const base = this.#add(Op.ViewBase, value, kind, holes, position);
			const length = this.#add(Op.ViewLength, value, kind, 0, position);
			bases.set(receiver, base);
			lengths.set(receiver, length);
			found.set(receiver, [base, length]);
			if (holes === 0) continue;
			const present = this.#add(Op.ViewLength, value, kind, holes, position);
			presents.set(receiver, present);
			found.get(receiver)!.push(present);
		}
		// What stands for a value in the copy once the guard found it to be a Number: its
		// conversion, which does nothing to a Number and is one for the types.
		const converted = new Map<number, number>();
		// A limit is most likely an integer, and comparing it as one every turn costs less.
		const bounds = new Set(Array.from(accesses.values(), ({ limit }) => limit));
		for (const value of numbers) {
			const op = bounds.has(value) ? Op.GuessNumber : Op.ToNumber;
			converted.set(value, this.#add(op, value, 0, 0, position));
		}
		const fromBefore = (value: number) => converted.get(value) ?? value;
		// Per receiver and limit that isn't its own length: the limit as the guard reads it.
		const limits = new Map<Receiver, Set<number>>();
		for (const { receiver, limit } of accesses.values()) {
			if (limit < 0) continue;
			// A length that the loop reads is what the guard found for its receiver.
			const read = isLengthRead(ir, limit) ? byValue.get(ir.a[limit]!) : undefined;
			const inLoop = read?.lengths.includes(limit) === true;
			if (inLoop && read === receiver) continue;
			const value = inLoop ? lengths.get(read)! : fromBefore(limit);
			const known = limits.get(receiver);
			if (known === undefined) limits.set(receiver, new Set([value]));
			else known.add(value);
		}

		for (const block of blocks) {
			const body = graph.blocks[copied.get(block)!]!;
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				owner[index] = number;
				copyOf[index] = this.#add(
					ir.op[index]!,
					ir.a[index]!,
					ir.b[index]!,
					ir.c[index]!,
					ir.position[index]!,
				);
				body.push(copyOf[index]!);
				if (index === ir.blockStart[block + 1]! - 1) continue;
				const others = new Map<number, number>();
				for (const copy of copied.values()) others.set(copy, copyOf[index]!);
				this.definitions.set(index, others);
			}
		}
		const counted =
			cursor === undefined
				? undefined
				: this.#count(
						cursor,
						copied.get(header)!,
						copied,
						bases.get(cursor.receiver)!,
						lengths.get(cursor.receiver)!,
						presents.get(cursor.receiver),
					);
		// What stands for a read in the copy that takes it for a Number, right after it.
		const guesses = new Map<number, number>();
		for (const value of taken) {
			const read = value === cursor?.step ? counted!.each : copyOf[value]!;
			const guess = this.#add(Op.GuessNumber, read, 0, 0, ir.position[value]!);
			guesses.set(value, guess);
			const block = blocks.find((block) => value < ir.blockStart[block + 1]!)!;
			const end = ir.blockStart[block + 1]! - 1;
			const body =
				graph.blocks[value === cursor?.step ? counted!.reads : copied.get(block)!]!;
			if (value !== cursor?.step && ir.op[end] === Op.Check)
				graph.blocks[copied.get(ir.b[end]!)!]!.unshift(guess);
			else body.splice(body.indexOf(read) + 1, 0, guess);
		}
		const inCopy = (value: number) =>
			guesses.get(value) ??
			(value === cursor?.step
				? counted!.each
				: owner[value] === number
					? copyOf[value]!
					: fromBefore(value));
		// What the guard reads from the site of each read of a field: its slot, in the shape
		// that the read which tests for it found at its own site.
		const shapes = new Map<number, number>();
		const slots = new Map<number, number>();
		// Per read of a method: what its site remembers, and the prototype that goes with it.
		const inherited = new Map<number, readonly [method: number, home: number]>();
		// Per read that tests a shape: where the fields of its object are.
		const opened = new Map<number, number>();
		// Which sites know a shape by a field of it. A read of a method is the last to ask.
		const known = new Map<number, number>();
		for (const [read, first] of fields)
			if (!methods.has(read) && !known.has(first)) known.set(first, read);
		const inherits = new Set(Array.from(methods.keys(), (read) => fields.get(read)!));
		for (const [read, first] of fields) {
			let shape = shapes.get(first);
			if (shape === undefined) {
				const asked = known.get(first) ?? first;
				shape = this.#add(
					Op.SiteShape,
					known.has(first) ? 0 : 1,
					ir.b[asked]!,
					0,
					ir.position[asked]!,
				);
				shapes.set(first, shape);
				const at = this.#add(
					Op.Fields,
					inCopy(ir.a[first]!),
					shape,
					inherits.has(first) ? 1 : 0,
					ir.position[first]!,
				);
				opened.set(first, at);
				const block = blocks.find((block) => first < ir.blockStart[block + 1]!)!;
				const body = graph.blocks[copied.get(block)!]!;
				body.splice(body.indexOf(copyOf[first]!), 0, at);
			}
			const position = ir.position[read]!;
			const test = methods.get(read);
			if (test === undefined) {
				slots.set(read, this.#add(Op.FieldSlot, shape, ir.b[read]!, 0, position));
				continue;
			}
			const method = this.#add(Op.SiteMethod, shape, ir.b[read]!, ir.a[test]!, position);
			inherited.set(read, [method, this.#add(Op.MethodHome, method, 0, 0, position)]);
			graph.c[copyOf[test]!] = CalleeTest.found;
		}
		for (const test of callees) graph.c[copyOf[test]!] = CalleeTest.found;
		const target = (block: number) => copied.get(block) ?? block;
		for (const block of blocks) {
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				// The step, the test for the end and the branch on it are in place.
				if (cursor !== undefined && index >= cursor.step && index <= cursor.step + 2)
					continue;
				const copy = copyOf[index]!;
				const op = ir.op[index]!;
				const access = accesses.get(index);
				if (access !== undefined) {
					const { receiver, key, limit } = access;
					const operands = [receiver.value, inCopy(key)];
					if (op === Op.SetElement) operands.push(inCopy(ir.c[index]!));
					operands.push(bases.get(receiver)!);
					if (limit < 0) operands.push(lengths.get(receiver)!);
					const present = presents.get(receiver);
					if (present !== undefined) operands.push(present);
					graph.op[copy] = op === Op.SetElement ? Op.ViewWrite : Op.ViewRead;
					graph.a[copy] = receiver.kind;
					graph.b[copy] = this.#list(operands);
					graph.c[copy] = operands.length;
					continue;
				}
				if (isLengthRead(ir, index)) {
					graph.op[copy] = Op.LengthRead;
					graph.c[copy] = lengths.get(byValue.get(ir.a[index]!)!)!;
					continue;
				}
				const method = inherited.get(index);
				if (method !== undefined) {
					const operands = [opened.get(fields.get(index)!)!, method[1], method[0]];
					graph.op[copy] = Op.MethodRead;
					graph.a[copy] = inCopy(ir.a[index]!);
					graph.b[copy] = this.#list(operands);
					graph.c[copy] = operands.length;
					continue;
				}
				if (fields.has(index)) {
					graph.op[copy] = Op.FieldRead;
					graph.a[copy] = inCopy(ir.a[index]!);
					graph.b[copy] = opened.get(fields.get(index)!)!;
					graph.c[copy] = slots.get(index)!;
					continue;
				}
				const shape = OPERAND_SHAPE[op]!;
				if ((shape & OperandColumn.a) !== 0) graph.a[copy] = inCopy(ir.a[index]!);
				if ((shape & OperandColumn.b) !== 0) graph.b[copy] = inCopy(ir.b[index]!);
				if ((shape & OperandColumn.c) !== 0) graph.c[copy] = inCopy(ir.c[index]!);
				if ((shape & OperandColumn.list) !== 0) {
					const first = ir.b[index]!;
					const passed: Array<number> = [];
					for (let entry = 0; entry < ir.c[index]!; entry++)
						passed.push(inCopy(ir.operands[first + entry]!));
					if (counted !== undefined && op === Op.Jump && ir.a[index] === header)
						passed.push(counted.next);
					graph.b[copy] = this.#list(passed);
					graph.c[copy] = passed.length;
				}
				if (op === Op.Jump) graph.a[copy] = target(ir.a[index]!);
				else if (op === Op.Branch) {
					graph.b[copy] = target(ir.b[index]!);
					graph.c[copy] = target(ir.c[index]!);
				} else if (op === Op.Check) {
					graph.b[copy] = target(ir.b[index]!);
					graph.c[copy] = this.#handler(ir.c[index]!, inCopy);
				}
			}
		}

		// The jump into the loop goes on from a block of its own, where a guard that fails leads.
		const ordinary = this.#block();
		graph.blocks[ordinary]!.push(last);
		// Each test ends a block, which starts with what the tests before it found.
		let body = graph.blocks[entering]!;
		const test = (asked: number) => {
			const next = this.#block();
			body.push(asked, this.#add(Op.Branch, asked, next, ordinary, position));
			body = graph.blocks[next]!;
		};
		// The sites come first: one that has nothing yet, as in the first run, costs the least.
		for (const shape of shapes.values()) body.push(shape);
		for (const slot of slots.values()) test(slot);
		for (const [method, home] of inherited.values()) {
			test(method);
			body.push(home);
		}
		for (const index of callees)
			test(
				this.#add(Op.IsCallee, ir.a[index]!, ir.b[index]!, CalleeTest.calls, position),
			);
		if (cursor !== undefined) test(this.#add(Op.IsCursor, cursor.record, 0, 0, position));
		for (const receiver of receivers) {
			const { value, kind } = receiver;
			test(this.#add(Op.IsView, value, kind, this.#asks(receiver), position));
			body.push(...found.get(receiver)!);
		}
		for (const [value, number] of converted) {
			test(this.#add(Op.TypeofIs, value, TYPEOF_NUMBER, 0, position));
			body.push(number);
		}
		// Only a Number compares without running code, whatever version this is.
		const tested = new Set<number>([...lengths.values(), ...converted.values()]);
		for (const [receiver, values] of limits)
			for (const limit of values) {
				if (!tested.has(limit) && ir.op[limit] !== Op.Number) {
					test(this.#add(Op.TypeofIs, limit, TYPEOF_NUMBER, 0, position));
					tested.add(limit);
				}
				test(this.#add(Op.Le, limit, lengths.get(receiver)!, 0, position));
			}
		const passed: Array<number> = [];
		for (let entry = 0; entry < ir.c[last]!; entry++)
			passed.push(fromBefore(ir.operands[ir.b[last]! + entry]!));
		if (cursor !== undefined) {
			const zero = this.#add(Op.Number, graph.constants.push(0) - 1, 0, 0, position);
			body.push(zero);
			passed.push(zero);
		}
		body.push(
			this.#add(
				Op.Jump,
				copied.get(header)!,
				this.#list(passed),
				passed.length,
				position,
			),
		);
	}

	/**
	 * Where what throws in the copy of a loop goes, for the block that the loop leaves to.
	 * A block that only passes the handler what the loop had then is on one way out of the
	 * loop, so the copy gets one of its own, which passes what the copy has.
	 */
	#handler(block: number, inCopy: (value: number) => number): number {
		const ir = this.#ir;
		const jump = ir.blockStart[block]!;
		if (ir.op[jump] !== Op.Jump) return block;
		const passed: Array<number> = [];
		for (let entry = 0; entry < ir.c[jump]!; entry++)
			passed.push(inCopy(ir.operands[ir.b[jump]! + entry]!));
		const passes = this.#block();
		this.#graph.blocks[passes]!.push(
			this.#add(
				Op.Jump,
				ir.a[jump]!,
				this.#list(passed),
				passed.length,
				ir.position[jump]!,
			),
		);
		return passes;
	}

	/**
	 * Makes the copy of a loop count the elements it takes: the copy of its header compares
	 * a counter with the length where the loop steps, and a block of its own reads the
	 * element before the body. `header` is that copy. Returns the element, the counter for
	 * the next turn and that block.
	 */
	#count(
		{ record, step, receiver }: Cursor,
		header: number,
		copied: ReadonlyMap<number, number>,
		base: number,
		length: number,
		present: number | undefined,
	): { readonly each: number; readonly next: number; readonly reads: number } {
		const ir = this.#ir;
		const graph = this.#graph;
		const copyOf = this.#copyOf;
		const position = ir.position[step]!;
		const [stepped, ended, branch] = [
			copyOf[step]!,
			copyOf[step + 1]!,
			copyOf[step + 2]!,
		];
		const counter = this.#add(Op.Phi, 0, 0, 0, position);
		const first = graph.blocks[header]!;
		first.splice(first.indexOf(stepped), 0, counter);

		const read = [receiver.value, counter, base];
		if (present !== undefined) read.push(present);
		const each = this.#add(
			Op.ViewRead,
			ARRAY_VIEW,
			this.#list(read),
			read.length,
			position,
		);
		const one = this.#add(Op.Number, graph.constants.push(1) - 1, 0, 0, position);
		const next = this.#add(Op.Add, counter, one, 0, position);
		const reads = this.#block();
		const into = copied.get(ir.c[step + 2]!)!;
		graph.blocks[reads]!.push(each, one, next, this.#add(Op.Jump, into, 0, 0, position));
		// The loop that ends lets go of the Array, as its last step does where it runs.
		const ends = this.#block();
		graph.blocks[ends]!.push(
			this.#add(Op.Runtime, ITERATOR_CLOSE, this.#list([record]), 1, position),
			this.#add(Op.Jump, ir.b[step + 2]!, 0, 0, position),
		);

		const name = graph.names.indexOf("length");
		graph.op[stepped] = Op.LengthRead;
		graph.a[stepped] = receiver.value;
		graph.b[stepped] = name >= 0 ? name : graph.names.push("length") - 1;
		graph.c[stepped] = length;
		graph.op[ended] = Op.Ge;
		graph.a[ended] = counter;
		graph.b[ended] = stepped;
		graph.a[branch] = ended;
		graph.b[branch] = ends;
		graph.c[branch] = reads;

		// Past the loop, the step is read only after a block of the body, where the copy has
		// the element for it.
		const places = this.definitions.get(step)!;
		for (const block of copied.values()) places.set(block, each);
		places.delete(header);
		places.set(reads, each);
		return { each, next, reads };
	}
}
