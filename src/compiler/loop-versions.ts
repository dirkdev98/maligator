import { TypedArrayKind } from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import { BUILTINS } from "./builtins.ts";
import { converts } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { dominates } from "./dominators.ts";
import { effectsOf } from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import { blocksOfOtherAnswers, blocksWithoutGuesses } from "./granted-tests.ts";
import {
	argumentVectors,
	callsMethod,
	ARRAY_VIEW,
	CalleeTest,
	cellSlot,
	DATA_VIEW,
	FamilyFlag,
	FieldAccess,
	FieldsTest,
	GuessedNumber,
	forEachValueOperand,
	hasLoop,
	hasMethods,
	isBinary,
	isBitwise,
	keepsBigInt,
	isComparison,
	isDeclaredCell,
	isFilledCell,
	lacksFamilyFlag,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
	READ_CONTEXT,
	toGraph,
	ViewTest,
	STRING_VIEW,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { readReaching } from "./reaching-values.ts";
import { Effect, primitiveRuntimeEffects, runtime } from "./runtime-operations.ts";
import { kindsIn, Relation } from "./types.ts";
import { NO_INT32, PRIMITIVE, Type, TYPEOF_ANSWERS } from "./value-types.ts";
import {
	dataViewAccess,
	joinedView,
	expectsByPlace,
	keptElement,
	mayReadPastEnd,
	namedAccess,
	readsAccessor,
	callsCharCodeAt,
	readsCharCodeAt,
} from "./views.ts";

/**
 * A fast version of small loops over arrays and objects. One guard before the loop asks
 * what every access in it would ask again: whether each receiver is a typed array of the
 * expected kind, with memory, or else an Array that keeps every element in its dense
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
 * then a load. The guard does that test for an object from before the loop. An object of
 * another shape ends the copy as a failed guess does. A store to such a field changes neither
 * the shape nor what any other name gives. So a field of an object from before the loop, whose
 * name the loop stores nothing to, has one value for all of it: the guard reads that, and may
 * then look at what it is, as `this.table` in `this.table[i]`.
 *
 * The accessors of a `DataView` read and write such memory too. The guard finds that it has
 * them from its prototype, where the built-ins are fixed, so the copy has no method to read.
 *
 * `charCodeAt` reads a string in the same way: the guard finds the string in one piece. An
 * operation that takes the text of a string may give it other units, so nothing else in such
 * a loop does.
 *
 * The callbacks of array methods run in such a loop as well, which leaves out the elements
 * that are missing. The guard finds that none are, so the copy doesn't ask.
 *
 * A module variable that keeps its value, a captured one and `this` are read once, by the
 * guard. A loop may store to any other variable of the module or of a function around it,
 * which no array or shape notices.
 *
 * The body of a function that the loop calls may be in the loop already, behind a test of
 * the callee with the call for any other one beside it. The guard asks that test for a
 * function from before the loop. A method is read from each object anew, but objects of one
 * shape with one prototype inherit the same one, which the site of the read remembers as
 * well. So the guard asks the site for the method and for that prototype, and the copy only
 * compares the prototype of each object. Either way the copy never gets to the call.
 */

const ARRAY_APPEND = runtime("arrayAppend");
const ARRAY_RESERVE = runtime("arrayReserve");
const GET_ITERATOR = runtime("getIterator");
const ITERATOR_STEP = runtime("iteratorStep");
const ITERATOR_CLOSE = runtime("iteratorClose");
const ITERATOR_CLOSE_QUIETLY = runtime("iteratorCloseQuietly");
const INITIALIZE_CONTEXT = runtime("initializeContext");
const ASSIGN_CONTEXT = runtime("assignContext");
const TYPEOF_NUMBER = TYPEOF_ANSWERS.findIndex(({ answer }) => answer === "number");
const TYPEOF_UNDEFINED = TYPEOF_ANSWERS.findIndex(({ answer }) => answer === "undefined");
const NO_LIMIT = -1;
const CHECKED_ACCESS = -2;
// Encode an inclusive bound v below the access sentinels as INCLUSIVE_LIMIT - v.
const INCLUSIVE_LIMIT = -3;

interface Receiver {
	readonly value: number;
	readonly dynamic: boolean;
	/**
	 * The expected `TypedArrayKind`, `DATA_VIEW` for a receiver whose accessors the loop
	 * calls, `STRING_VIEW` for one whose `charCodeAt` it calls, or `ARRAY_VIEW` when the loop
	 * has no indication of another kind.
	 */
	readonly kind: number;
	/** The reads of its `length` in the loop, or of the `byteLength` of a `DataView`. */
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
	/** Whether the loop does something else for an element that is missing than for `undefined`. */
	skips: boolean;
}

interface Access {
	readonly receiver: Receiver;
	/** The Number that names the element. */
	readonly key: number;
	/**
	 * The value that a branch on the way found the key below, when the key is an index: a
	 * read of a receiver's length in the loop, or a Number from outside it. The guard
	 * compares it with this receiver's length. An inclusive limit must be below the
	 * length. `CHECKED_ACCESS` uses the check of an earlier read of the same key.
	 * An access with no limit compares at the use.
	 */
	readonly limit: number;
	/**
	 * Whether every turn reads the same unit of a string, which nothing can change. The guard
	 * reads that where it finds the key below the length, and no version reads it again.
	 */
	readonly still?: boolean;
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
	/**
	 * Whether it takes the objects that only their place tells to be typed arrays for Arrays, for
	 * a loop whose first copy is for the kinds they are expected to have.
	 */
	readonly strangers: boolean;
	readonly blocks: ReadonlyArray<number>;
	/** The one block outside the loop that jumps to its header. */
	readonly entering: number;
	readonly receivers: ReadonlyArray<Receiver>;
	readonly rows: ReadonlyMap<number, number>;
	readonly accesses: ReadonlyMap<number, Access>;
	/** Values from before the loop that the guard finds to be Numbers, which the copy counts on. */
	readonly numbers: ReadonlyArray<number>;
	/** Whether the copy only runs no code if what follows from `numbers` are Numbers too. */
	readonly assumes: boolean;
	readonly cursor: Cursor | undefined;
	/** The reads in the loop whose results the copy takes for Numbers, each with a guess. */
	readonly taken: ReadonlySet<number>;
	/**
	 * Per access to a field in the loop: the one to the same object that comes before it on
	 * every way and tests the shape for it, or the access itself.
	 */
	readonly fields: ReadonlyMap<number, number>;
	/** Those of the `fields` that read a method, with the test of the callee that each is for. */
	readonly methods: ReadonlyMap<number, number>;
	/** The tests of a callee whose function is from before the loop. */
	readonly callees: ReadonlyArray<number>;
	/**
	 * Per read in the loop of what keeps its value for as long: the first one of the same, which
	 * the guard does for all of them.
	 */
	readonly cells: ReadonlyMap<number, number>;
	/**
	 * Those of the `cells` that read a field. The copy keeps an operation for each, since the
	 * version without guesses has to read it again.
	 */
	readonly kept: ReadonlySet<number>;
	/** Those of the `numbers` that the copy wants as an int32: it compares them or takes their bits. */
	readonly whole: ReadonlySet<number>;
	/** The reads in the loop of an accessor of a `DataView`, for the calls of it. */
	readonly accessors: ReadonlySet<number>;
	/** The reads in the loop of the `charCodeAt` of a string, which the copy leaves out. */
	readonly unitReads: ReadonlySet<number>;
	/** The accesses that test the shape of the same object on every turn, which the guard does. */
	readonly lasting: ReadonlySet<number>;
}

function isStep(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === ITERATOR_STEP;
}

function isLengthRead(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.GetNamed && ir.names[ir.b[index]!] === "length";
}

/**
 * Whether an operation reads a property that an object may have as a field of its own.
 * A read with a hint is of what a call or a literal just made, which is no object that
 * a loop goes over.
 */
function isFieldRead(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.GetNamed && ir.c[index] === 0;
}

/**
 * Whether a key is computed for the access, as in `out[i * 2 + 1] = low`. A loop that stores
 * in such places most likely packs bytes: that is how code converts text, colors and numbers.
 * Of the kinds of typed arrays only this one is common enough to look for without a hint.
 */
function isComputed(ir: FamilyIr, key: number): boolean {
	const op = ir.op[key];
	return op === Op.Add || op === Op.Mul || op === Op.ShiftLeft;
}

/** Whether an operation reads an element, as `GetElement` or for a callback of an array method. */
function isElementRead(op: number | undefined): boolean {
	return op === Op.GetElement || op === Op.PresentElement;
}

/**
 * Whether `test` is the one that leaves out an element which isn't there. The guard of a copy
 * finds the answer.
 */
function isTestOfPresent(ir: FamilyIr, test: number): boolean {
	return ir.op[test] === Op.IsEmpty && ir.op[ir.a[test]!] === Op.PresentElement;
}

/**
 * Whether an operation adds an element to an array that the function makes for a result. It
 * runs no code, and no access in a loop is to that array while nothing else has it.
 */
function appendsToResult(ir: FamilyIr, index: number): boolean {
	if (ir.op[index] !== Op.Runtime || ir.a[index] !== ARRAY_APPEND) return false;
	const array = ir.operands[ir.b[index]!]!;
	return (
		ir.op[array] === Op.Array ||
		(ir.op[array] === Op.Runtime && ir.a[array] === ARRAY_RESERVE)
	);
}

/**
 * Whether an operation stores to a variable that lives outside the function's registers. It
 * runs no code and changes no object, and what a guard reads of variables isn't stored again.
 */
function storesVariable(ir: FamilyIr, index: number): boolean {
	const [op, a] = [ir.op[index], ir.a[index]];
	return (
		op === Op.ModuleAssign ||
		(op === Op.Runtime && (a === ASSIGN_CONTEXT || a === INITIALIZE_CONTEXT))
	);
}

/** Whether an operation reads such a variable. */
function readsVariable(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index];
	return op === Op.ModuleRead || (op === Op.Runtime && ir.a[index] === READ_CONTEXT);
}

/** What tells apart the variables that operations read or store to, or undefined for an unknown one. */
function variableOf(ir: FamilyIr, index: number): string | undefined {
	const [op, a, b] = [ir.op[index], ir.a[index]!, ir.b[index]!];
	if (op === Op.ModuleRead) return `${a} ${cellSlot(ir.c[index]!)}`;
	const inContext = op === Op.Runtime;
	const slot = ir.operands[inContext ? b + 1 : b]!;
	if (ir.op[slot] !== Op.Number) return undefined;
	const at = ir.constants[ir.a[slot]!]!;
	return inContext ? `v${ir.operands[b]!} ${at}` : `${a} ${cellSlot(at)}`;
}

/**
 * A move inside one array, as used by a swap. The original property key is kept where
 * conversion could have run code, but a copy takes it for a Number.
 */
function movedElement(ir: FamilyIr, store: number): number {
	if (ir.op[store] !== Op.SetElement) return -1;
	const value = ir.c[store]!;
	const read = ir.op[value] === Op.GuessNumber ? ir.a[value]! : value;
	return ir.op[read] === Op.GetElement ? read : -1;
}

function numericKey(ir: FamilyIr, access: number): number {
	const key = ir.b[access]!;
	return ir.op[key] === Op.PropertyKey ? ir.b[key]! : key;
}

/** What an operation does with a property that an object may have as a field, or -1. */
function fieldAccess(ir: FamilyIr, index: number): number {
	if (isFieldRead(ir, index)) return FieldAccess.reads;
	const op = ir.op[index];
	if (op !== Op.SetNamed && op !== Op.SetNamedSloppy) return -1;
	return op === Op.SetNamed ? FieldAccess.stores : FieldAccess.storesSloppily;
}

/**
 * Whether an operation gives the same all through a loop in which no code runs: what the
 * function was called on or captured, or a module variable that has its value for good where
 * the read gives one.
 */
function isConstantRead(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index];
	return op === Op.ModuleRead
		? isDeclaredCell(ir.c[index]!)
		: op === Op.CaptureRead || op === Op.This;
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
 * Accesses to fields in one copy. Each keeps a slot in a register or the frame for as long
 * as the loop runs.
 */
const MAX_FIELDS = 12;

/**
 * What a loop may have for every unit of a string that it reads, when it reads nothing else. A
 * longer turn mostly does other things, and such a loop often ends after few of them.
 */
const OPERATIONS_PER_UNIT = 32;

/**
 * What the copy of one loop may have in any function when all that it reads and stores are
 * elements of typed arrays, such as the rounds of a hash: those run for each block of the input
 * and are most of their function, whose share of growth would leave them out for their length.
 */
const MOST_PACKED_OPERATIONS = 400;
/** The accesses from which a loop is one of those. */
const LEAST_PACKED_ACCESSES = 4;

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
		case Op.OnlyUnit:
		case Op.GuessNumber:
		case Op.CaptureRead:
		case Op.ClosureRead:
		case Op.ModuleRead:
		case Op.This:
		case Op.BuiltinCall:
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
function isForNumbers(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	return (
		keepsBigInt(ir, index) ||
		(op === Op.BuiltinCall && BUILTINS[ir.a[index]!]!.owner === "Math") ||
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
	if (op === Op.BuiltinCall)
		return (
			((BUILTINS[a]!.primitive ?? BUILTINS[a]!).effects &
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
		isElementRead(op) ||
		op === Op.SetElement ||
		op === Op.PropertyKey ||
		op === Op.IsCallee ||
		op === Op.ModuleAssign ||
		namedAccess(ir, index) !== undefined ||
		isLengthRead(ir, index) ||
		fieldAccess(ir, index) >= 0 ||
		isQuietOperation(op)
	);
}

/** What the kinds of the operands of an operation say about it, for `effectsOf`. */
export function factsOf(kindsOf: (value: number) => number): EffectFacts {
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
 * Whether an operation that runs no code may take the text of a string. Those that read it as
 * UTF-16 or append to it can give the string other units, or put them elsewhere.
 */
function takesText(ir: FamilyIr, index: number, facts: EffectFacts): boolean {
	const op = ir.op[index]!;
	if (op !== Op.Runtime && op !== Op.BuiltinCall && !converts(op)) return false;
	if (storesVariable(ir, index) || readsVariable(ir, index)) return false;
	let takes = false;
	forEachValueOperand(ir, index, (value) => {
		takes ||= facts.mayBeString(value);
	});
	return takes && !appendsToResult(ir, index);
}

/**
 * Whether no loop that relies on what a guard found can run code, by the types of the family
 * as it is now. A copy that was made on the assumption that some values come out as Numbers is
 * only kept if they did.
 */
function staysQuiet(analysis: FamilyAnalysis, hasKeptRows: boolean): boolean {
	const { ir } = analysis;
	const loops = analysis.loops;
	if (loops === undefined) return false;
	const { innermost } = loops;
	const fast = new Set<number>();
	const readsUnits = new Set<number>();
	const rowReads = hasKeptRows ? new Set<number>() : undefined;
	if (rowReads !== undefined)
		for (let index = 0; index < ir.length; index++) {
			const kept = keptElement(ir, index);
			if (kept >= 0) rowReads.add(kept);
		}

	for (let block = 0; block < ir.blocks; block++)
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index];
			if (rowReads?.has(index)) continue;
			if (
				op !== Op.ViewRead &&
				op !== Op.ViewWrite &&
				op !== Op.PresentRead &&
				op !== Op.AccessorCall &&
				op !== Op.LengthRead &&
				op !== Op.FieldRead &&
				op !== Op.KeptRead &&
				op !== Op.FieldWrite &&
				op !== Op.MethodRead
			)
				continue;
			// A guard reads what the loop keeps right behind the test for it.
			const fields = op === Op.FieldRead ? ir.b[index]! : -1;
			if (
				fields >= 0 &&
				(ir.c[fields]! & FieldsTest.asks) !== 0 &&
				innermost[block] === innermost[analysis.blockOf[fields]!]
			)
				continue;
			if (op === Op.ViewRead && ir.a[index] === STRING_VIEW) {
				const base = ir.operands[ir.b[index]! + 2]!;
				if (innermost[block] === innermost[analysis.blockOf[base]!]) continue;
				readsUnits.add(innermost[block]!);
			}
			if (innermost[block] === 0) return false;
			fast.add(innermost[block]!);
		}
	const unguessed = blocksWithoutGuesses(ir, analysis);
	const types = analysis.speculativeTypes;
	const facts = factsOf((value) => types[value]!);
	for (let block = 0; block < ir.blocks; block++) {
		if (!fast.has(innermost[block]!) || (unguessed?.[block] ?? 0) !== 0) continue;
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++)
			if (
				mayEndGuard(ir, index, types, facts) ||
				(readsUnits.has(innermost[block]!) && takesText(ir, index, facts))
			)
				return false;
	}
	return true;
}

/**
 * Whether code that guesses may go on after an operation that ran code of the program or
 * called a built-in function, which ends what a guard found of an array. `types` are the
 * guessed ones, and `facts` is what they say.
 */
export function mayEndGuard(
	ir: FamilyIr,
	index: number,
	types: Uint8Array,
	facts: EffectFacts,
): boolean {
	switch (ir.op[index]) {
		// These leave for the version without guesses when they did.
		case Op.IsCallee:
		case Op.MethodRead:
		case Op.ViewWrite:
		case Op.PresentRead:
		case Op.LengthRead:
		case Op.AccessorRead:
		case Op.AccessorCall:
		case Op.Fields:
		case Op.FieldRead:
		case Op.KeptRead:
		case Op.FieldWrite:
		case Op.ViewBase:
		case Op.ViewLength:
			return false;
		// One past the end of a string goes on, after converting its key.
		case Op.ViewRead:
			return (
				mayReadPastEnd(ir, index) && types[ir.operands[ir.b[index]! + 1]!] !== Type.number
			);
		case Op.PropertyKey:
			return types[ir.b[index]!] !== Type.number;
		default:
			return !(
				appendsToResult(ir, index) ||
				storesVariable(ir, index) ||
				isQuiet(ir, index, facts)
			);
	}
}

/**
 * Per inner loop, by its header: its blocks, if every operation may be quiet and one of them
 * asks what a guard would. Most loops drop out here, before the types are solved.
 */
function possibleLoops(
	ir: FamilyIr,
	{ innermost, parent, start, end }: NonNullable<FamilyAnalysis["loops"]>,
	isOther: (block: number) => boolean,
): Map<number, Array<number>> {
	const members = new Map<number, Array<number>>();
	// A second view makes it worth sharing the guards of a loop and its one inner loop.
	const triesOuter = (ir.views?.size ?? 0) >= 2;
	const add = (header: number, block: number) => {
		const blocks = members.get(header);
		if (blocks === undefined) members.set(header, [block]);
		else blocks.push(block);
	};
	for (let block = 0; block < ir.blocks; block++) {
		const header = innermost[block]! - 1;
		if (header < 0) continue;
		const size = end[header]! - start[header]!;
		if (size === 1 || (triesOuter && size === 2)) add(header, block);
		if (!triesOuter) continue;
		const outer = parent[header]! - 1;
		if (outer >= 0 && end[outer]! - start[outer]! === 2) add(outer, block);
	}
	for (const [header, blocks] of members) {
		let accessed = 0;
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
					isElementRead(ir.op[index]) ||
					ir.op[index] === Op.SetElement ||
					namedAccess(ir, index) !== undefined ||
					(fieldAccess(ir, index) >= 0 && !isLengthRead(ir, index)) ||
					isStep(ir, index)
				)
					accessed++;
			}
		}
		if (!fits || accessed === 0) members.delete(header);
	}
	return members;
}

/**
 * The loops that get a version, in the order of their headers. A loop qualifies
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
	const { innermost, parent, start, end } = loops;
	const { predecessorStart, predecessors } = analysis.predecessors;
	// The call for another function runs only without guesses, if the copy takes the test. So
	// does what the loop does for a missing element.
	const others = blocksOfOtherAnswers(
		ir,
		analysis,
		(test) =>
			(ir.op[test] === Op.IsCallee
				? ir.c[test] === CalleeTest.calls
				: isTestOfPresent(ir, test)) && innermost[blockOf[test]!] !== 0,
	);
	const isOther = (block: number) => (others?.[block] ?? 0) !== 0;
	const members = possibleLoops(ir, loops, isOther);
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
				return !isLengthRead(ir, ir.a[key]!) && climbs(ir.a[key]!, isInside);
			default:
				return isLengthRead(ir, key);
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
		firstOf: (value: number) => number,
		isReceiver: (value: number) => boolean,
		isGuessed: (value: number) => boolean,
	): number => {
		const counter = ir.op[key] === Op.PropertyKey ? ir.b[key]! : key;
		if (!countsUp(counter)) return NO_LIMIT;
		const { factStart, factBlocks, factRelations, factOthers } = analysis.proofs;
		let found = NO_LIMIT;
		for (let fact = factStart[counter]!; fact < factStart[counter + 1]!; fact++) {
			const limit = factOthers[fact]!;
			const inclusive = factRelations[fact] === Relation.lessEqual;
			if (
				(!inclusive && factRelations[fact] !== Relation.less) ||
				!dominates(dominators, factBlocks[fact]!, block)
			)
				continue;
			if (isInside(limit)) {
				if (!isLengthRead(ir, limit)) continue;
				const of = firstOf(ir.a[limit]!);
				if (!isReceiver(of)) continue;
				if (of === receiver) {
					if (!inclusive) return limit;
					continue;
				}
			} else if (!isNumber(limit) && !isGuessed(firstOf(limit))) continue;
			if (found === NO_LIMIT) found = inclusive ? INCLUSIVE_LIMIT - limit : limit;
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
			// A copied body reads the vector of the function that the guard found.
			const isCopied =
				ir.op[user] === Op.ClosureRead &&
				innermost[blockOf[user]!] === innermost[blockOf[read]!];
			if (user !== found && !isCopied && others[blockOf[user]!] !== found + 1) return -1;
		}
		return found;
	};

	/**
	 * Whether an array is made right before the loop with `header`, and until that ends only
	 * read by what adds to it.
	 */
	const isUnseen = (array: number, entering: number, header: number): boolean => {
		if (blockOf[array] !== entering) return false;
		const { userStart, users } = analysis.uses;
		const { takerStart } = analysis.takers;
		if (takerStart[array] !== takerStart[array + 1]) {
			// A phi that takes it after the loop is what the loop gives.
			const { phiStart, phiJumps } = analysis.phis;
			const { takers } = analysis.takers;
			for (let entry = takerStart[array]!; entry < takerStart[array + 1]!; entry++) {
				const phi = takers[entry]!;
				for (let input = phiStart[phi]!; input < phiStart[phi + 1]!; input++) {
					const from = blockOf[phiJumps[input]!]!;
					if (from === entering || innermost[from] === header + 1) return false;
				}
			}
		}
		for (let use = userStart[array]!; use < userStart[array + 1]!; use++) {
			const user = users[use]!;
			const from = blockOf[user]!;
			if (isOther(from) || (from !== entering && innermost[from] !== header + 1))
				continue;
			if (!appendsToResult(ir, user) || ir.operands[ir.b[user]! + 1] === array)
				return false;
		}
		return true;
	};

	let givenNumbers: Set<string | undefined> | undefined;
	/** Whether the family stores a Number in the variable that `read` is of, as `let sum = 0` does. */
	const holdsNumbers = (read: number): boolean => {
		if (givenNumbers === undefined) {
			givenNumbers = new Set();
			for (let index = 0; index < ir.length; index++) {
				if (!storesVariable(ir, index) && ir.op[index] !== Op.ModuleInitialize) continue;
				const [b, c] = [ir.b[index]!, ir.c[index]!];
				// A store in a context has the name of the variable last, for its errors.
				const value = ir.operands[ir.op[index] === Op.Runtime ? b + 2 : b + c - 1]!;
				if (isNumber(value)) givenNumbers.add(variableOf(ir, index));
			}
		}
		const variable = variableOf(ir, read);
		return variable !== undefined && givenNumbers.has(variable);
	};

	/** Whether only the loop that reads a method uses it. */
	const staysInside = (read: number): boolean => {
		const { userStart, users } = analysis.uses;
		return users
			.subarray(userStart[read], userStart[read + 1])
			.every((call) => innermost[blockOf[call]!] === innermost[blockOf[read]!]);
	};

	const chosen: Array<Version> = [];
	let left = growth.operations;
	let packed = MOST_PACKED_OPERATIONS;
	const candidates = Array.from(members, ([header, blocks]) => ({
		header,
		blocks,
		strangers: false,
	}));
	for (const { header, blocks, strangers } of candidates) {
		if (chosen.length === MAX_VERSIONS) break;
		const nested = end[header]! - start[header]! > 1;
		const contains = (loop: number, block: number) => {
			const inner = innermost[block]!;
			return inner === loop + 1 || (inner > 0 && parent[inner - 1] === loop + 1);
		};
		if (chosen.some((other) => other.header !== header && contains(other.header, header)))
			continue;
		let size = 0;
		for (const block of blocks) size += ir.blockStart[block + 1]! - ir.blockStart[block]!;
		if (size > Math.max(left, packed)) continue;
		let entering = -1;
		let entries = 0;
		const returning: Array<number> = [];
		for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
			const from = predecessors[at]!;
			if (contains(header, from)) returning.push(from);
			else {
				entering = from;
				entries++;
			}
		}
		if (entries !== 1 || ir.op[ir.blockStart[entering + 1]! - 1] !== Op.Jump) continue;
		const receivers = new Map<number, Receiver>();
		const accesses = new Map<number, Access>();
		const cells = new Map<number, number>();
		const rows = new Map<number, number>();
		const firstOf = (value: number) => cells.get(value) ?? rows.get(value) ?? value;
		const kept = new Set<number>();
		const whole = new Set<number>();
		const accessors = new Set<number>();
		const unitReads = new Set<number>();
		const isFromBefore = (value: number) =>
			!contains(header, blockOf[value]!) || cells.has(value) || rows.has(value);
		const isOnEveryTurn = (block: number) =>
			returning.every((from) => dominates(dominators, block, from));
		const storedNames = new Set<string>();
		let lengthStores: Array<number> | undefined;
		/** The objects with an access to a field on every turn. */
		const opens = new Set<number>();
		/** Those taken for a `DataView`, whose `byteLength` is no field. */
		const dataViews = new Set<number>();
		/** Whether a value is taken for a function, which most objects inherit. */
		const isCalled = (value: number) => {
			const { userStart, users } = analysis.uses;
			return users
				.subarray(userStart[value], userStart[value + 1])
				.some((user) => ir.op[user] === Op.IsCallee || callsMethod(ir, user, value));
		};
		for (const block of blocks) {
			if (isOther(block)) continue;
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				const access = fieldAccess(ir, index);
				if (access > FieldAccess.reads) {
					const name = ir.names[ir.b[index]!]!;
					storedNames.add(name);
					if (name === "length") (lengthStores ??= []).push(ir.a[index]!);
				}
				if (access >= 0 && !isLengthRead(ir, index) && isOnEveryTurn(block))
					opens.add(ir.a[index]!);
				if (readsAccessor(ir, analysis.uses, index)) dataViews.add(ir.a[index]!);
				if (!isConstantRead(ir, index)) continue;
				const same = [...cells.values()].find(
					(cell) =>
						ir.op[cell] === ir.op[index] &&
						ir.a[cell] === ir.a[index] &&
						ir.b[cell] === ir.b[index] &&
						ir.c[cell] === ir.c[index],
				);
				cells.set(index, same ?? index);
			}
		}
		// Array length has no shape slot. A loop that writes length can take it for an
		// ordinary field only where the guard finds the read and write sites' slots.
		const writesLength =
			lengthStores === undefined ? undefined : new Set(lengthStores.map(firstOf));
		const readsField = (index: number) =>
			isFieldRead(ir, index) &&
			(!isLengthRead(ir, index) || writesLength?.has(firstOf(ir.a[index]!)) === true);
		for (const block of blocks) {
			if (isOther(block)) continue;
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				if (!readsField(index) || !isFromBefore(ir.a[index]!)) continue;
				const [object, name] = [ir.a[index]!, ir.names[ir.b[index]!]!];
				if (
					![...opens].some((opened) => firstOf(opened) === firstOf(object)) ||
					storedNames.has(name) ||
					dataViews.has(object) ||
					(types[object]! & Type.object) === 0 ||
					readsCharCodeAt(ir, analysis.uses, index) ||
					isCalled(index)
				)
					continue;
				const same = [...kept].find(
					(read) =>
						ir.names[ir.b[read]!] === name && firstOf(ir.a[read]!) === firstOf(object),
				);
				cells.set(index, same === undefined ? index : firstOf(same));
				kept.add(index);
			}
		}
		/** Per value whose methods those are: the kind of view that it is for them. */
		const views = new Map<number, number>();
		/** The fields, by name, that some operation in the loop takes for a Number. */
		const numeric = new Set<number>();
		let swaps: Set<number> | undefined;
		let compared: Set<number> | undefined;
		const ordersElementsOf = (index: number): number => {
			if (!isRelational(ir.op[index]!)) return -1;
			const [left, right] = [ir.a[index]!, ir.b[index]!];
			if (ir.op[left] !== Op.GetElement || ir.op[right] !== Op.GetElement) return -1;
			const receiver = firstOf(ir.a[left]!);
			return receiver === firstOf(ir.a[right]!) ? receiver : -1;
		};
		// Copy only numeric index arithmetic. Everything that can run JS stays at its use.
		const keyFromBefore = (key: number) =>
			isFromBefore(key) ||
			((ir.op[key] === Op.Add || ir.op[key] === Op.Sub) &&
				isFromBefore(ir.a[key]!) &&
				analysis.types[ir.a[key]!] === Type.number &&
				integerOf(ir.b[key]!) !== undefined);
		const keptRows: Array<number> = [];
		const canKeepRow = (read: number): boolean => {
			const { userStart, users } = analysis.uses;
			const { takerStart } = analysis.takers;
			return (
				isFromBefore(ir.a[read]!) &&
				keyFromBefore(ir.b[read]!) &&
				takerStart[read] === takerStart[read + 1] &&
				userStart[read] !== userStart[read + 1] &&
				users
					.subarray(userStart[read], userStart[read + 1])
					.every(
						(user) =>
							(ir.op[user] === Op.GetElement || ir.op[user] === Op.SetElement) &&
							ir.a[user] === read &&
							innermost[blockOf[user]!] === header + 1,
					)
			);
		};
		/** The objects without an expected kind, which a loop that packs takes for bytes. */
		const bytes = new Set<number>();
		let packs = false;
		for (const block of blocks) {
			if (isOther(block)) continue;
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				const op = ir.op[index]!;
				const comparedWith = ordersElementsOf(index);
				if (comparedWith >= 0) (compared ??= new Set()).add(comparedWith);
				const moved = movedElement(ir, index);
				if (moved >= 0) {
					const receiver = firstOf(ir.a[index]!);
					if (firstOf(ir.a[moved]!) === receiver && swaps?.has(receiver) !== true) {
						const from = numericKey(ir, moved);
						const to = numericKey(ir, index);
						for (let other = index - 1; other >= ir.blockStart[block]!; other--) {
							const read = movedElement(ir, other);
							if (
								read >= 0 &&
								firstOf(ir.a[other]!) === receiver &&
								firstOf(ir.a[read]!) === receiver &&
								numericKey(ir, other) === from &&
								numericKey(ir, read) === to
							) {
								(swaps ??= new Set()).add(receiver);
								break;
							}
						}
					}
				}
				if (!nested && op === Op.GetElement && canKeepRow(index)) keptRows.push(index);
				if (!strangers && (op === Op.GetElement || op === Op.SetElement)) {
					const expected = joinedView(ir, analysis.phis, ir.a[index]!);
					if (expected < 0) bytes.add(firstOf(ir.a[index]!));
					packs ||=
						op === Op.SetElement &&
						(expected < 0 || expected === TypedArrayKind.uint8) &&
						isComputed(ir, ir.b[index]!);
				}
				if (readsAccessor(ir, analysis.uses, index) && staysInside(index)) {
					accessors.add(index);
					views.set(firstOf(ir.a[index]!), DATA_VIEW);
				}
				if (readsCharCodeAt(ir, analysis.uses, index) && staysInside(index)) {
					unitReads.add(index);
					views.set(firstOf(ir.a[index]!), STRING_VIEW);
				}
				if (isForNumbers(ir, index))
					forEachValueOperand(ir, index, (value) => {
						if (readsField(value)) numeric.add(ir.b[value]!);
					});
			}
		}
		if (!packs || [...bytes].some((value) => ir.op[value] === Op.Array)) bytes.clear();
		// Several row reads can share the source guard and repay the preheader work.
		if (
			keptRows.length >= 2 &&
			keptRows.every((row) => ir.a[row] === ir.a[keptRows[0]!]!)
		) {
			const sameKey = (left: number, right: number) =>
				left === right ||
				(!isFromBefore(left) &&
					!isFromBefore(right) &&
					ir.op[left] === ir.op[right] &&
					firstOf(ir.a[left]!) === firstOf(ir.a[right]!) &&
					integerOf(ir.b[left]!) === integerOf(ir.b[right]!));
			for (const row of keptRows) {
				const key = ir.b[row]!;
				const same = [...rows.values()].find((read) => sameKey(ir.b[read]!, key));
				rows.set(row, same ?? row);
			}
		}
		const isInside = (value: number) => !isFromBefore(value);
		const viewOf = (value: number) => {
			if (strangers && expectsByPlace(ir, value)) return ARRAY_VIEW;
			return bytes.has(value)
				? TypedArrayKind.uint8
				: joinedView(ir, analysis.phis, value);
		};
		const readsByteLength = (index: number) =>
			ir.op[index] === Op.GetNamed &&
			views.get(firstOf(ir.a[index]!)) === DATA_VIEW &&
			ir.names[ir.b[index]!] === "byteLength";
		const receiverOf = (read: number): Receiver | undefined => {
			const value = firstOf(read);
			const known = receivers.get(value);
			if (known !== undefined) return known;
			const dynamic = isInside(value);
			const expected = views.get(value) ?? viewOf(value);
			// A row can come from an element read on this turn. Its base and length
			// have to follow that read, which cannot be split from an exception check.
			if (
				readFromFrame.has(value) ||
				(dynamic &&
					(nested ||
						expected !== ARRAY_VIEW ||
						ir.op[value] !== Op.GetElement ||
						ir.op[ir.blockStart[blockOf[value]! + 1]! - 1] === Op.Check))
			)
				return undefined;
			const asked = expected === STRING_VIEW ? Type.string : Type.object;
			if (expected < 0 && (types[value]! & asked) === 0) return undefined;
			const kind = expected === -1 ? ARRAY_VIEW : expected;
			const receiver: Receiver = {
				value,
				kind,
				dynamic,
				lengths: [],
				stores: false,
				guessed: false,
				asked: false,
				skips: false,
			};
			receivers.set(value, receiver);
			return receiver;
		};
		let first = ir.blockStart[header]!;
		while (ir.op[first] === Op.Phi) first++;
		const cursor =
			!nested && isStep(ir, first) ? cursorAt(first, entering, receiverOf) : undefined;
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
		 * Whether a value is what the loop reads from an object or a variable, which can be
		 * anything that was stored there.
		 */
		const isUnknownRead = (value: number) =>
			isInside(value) &&
			!isNumber(value) &&
			(value === cursor?.step ||
				readsField(value) ||
				readsVariable(ir, value) ||
				(isElementRead(ir.op[value]) && viewOf(ir.a[value]!) < 0));
		/**
		 * Whether a value is a Number, or with `guesses` may be found to be one: by the guard
		 * if it is from before the loop, and else by the types of the copy. What the loop
		 * reads from an object is taken for one only where its use says so.
		 */
		const asNumber = (value: number, saysSo = false): boolean => {
			if (isNumber(value)) return true;
			if (!guesses || (types[value]! & Type.number) === 0) return false;
			assumes = true;
			if (!isInside(value)) numbers.add(firstOf(value));
			// What the loop starts a variable with decides what it can hold.
			else if (ir.op[value] === Op.Phi && blockOf[value] === header) {
				const jump = ir.blockStart[entering + 1]! - 1;
				return asNumber(ir.operands[ir.b[jump]! + value - ir.blockStart[header]!]!);
			} else if (ir.op[value] === Op.Phi && mayBeRead(value)) {
				// As in `sizes[kind] ?? 0`, where the element itself may be missing.
				if (saysSo) taken.add(value);
				return taken.has(value);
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
		/** Whether a value may be what the loop reads from an object, also by way of a variable. */
		const mayBeRead = (value: number, seen = new Set<number>()): boolean => {
			if (isUnknownRead(value)) return true;
			if (ir.op[value] !== Op.Phi || seen.has(value) || !isInside(value)) return false;
			seen.add(value);
			const { phiStart, phiValues } = analysis.phis;
			return phiValues
				.subarray(phiStart[value], phiStart[value + 1])
				.some((input) => mayBeRead(input, seen));
		};
		/** The receiver that a value is an element of, as the loop reads it. */
		const readOf = (value: number): Receiver | undefined =>
			value < 0
				? undefined
				: value === cursor?.step
					? cursor.receiver
					: isElementRead(ir.op[value])
						? receiverOf(ir.a[value]!)
						: undefined;
		const fields = new Map<number, number>();
		/** The accesses that need the shape of an object which the guard can test. */
		const opened = new Set<number>();
		/** The access that tests the shape of an object for another one to it in `block`. */
		const testedFor = (access: number, block: number): number => {
			let tested = access;
			for (const [other, first] of fields)
				if (
					other === first &&
					firstOf(ir.a[other]!) === firstOf(ir.a[access]!) &&
					(opened.has(other) || dominates(dominators, blockOf[other]!, block))
				)
					tested = other;
			if (!isInside(ir.a[access]!) && (kept.has(access) || isOnEveryTurn(block)))
				opened.add(tested);
			return tested;
		};
		const methods = new Map<number, number>();
		const callees: Array<number> = [];
		// The last store to an element. Blocks come in an order that every turn follows, so a
		// second read of an element gives a Number where the first did, unless it is before this.
		let stored = -1;
		/** Per name: the last store to it, for the reads of fields. */
		const named = new Map<number, number>();
		let fits = true;
		let text = false;
		let accessed = cursor === undefined ? 0 : 1;
		for (const block of blocks) {
			if (isOther(block)) continue;
			for (
				let index = ir.blockStart[block]!;
				fits && index < ir.blockStart[block + 1]!;
				index++
			) {
				const op = ir.op[index]!;
				const [a, b, c] = [ir.a[index]!, ir.b[index]!, ir.c[index]!];
				if (index === cursor?.step || unitReads.has(index)) continue;
				if (rows.has(index)) {
					fits = receiverOf(ir.a[index]!)?.kind === ARRAY_VIEW;
					if (!fits) break;
					continue;
				}

				if (cells.has(index)) {
					if (cells.get(index) !== index || !kept.has(index)) continue;
					fields.set(index, testedFor(index, block));
					fits = fields.size <= MAX_FIELDS;
					accessed++;
					continue;
				}
				const asked = readOf(askedWhetherMissing(ir, index));
				if (asked !== undefined) asked.asked = true;
				askedAbout.add(askedForKind(ir, index));
				if (isElementRead(op) || op === Op.SetElement) {
					const receiver = receiverOf(a);
					// The key of a read-modify-write was converted for this receiver. Without guesses
					// that may run code, so what could be an object there is only converted once.
					const converted =
						ir.op[b] === Op.PropertyKey && firstOf(ir.a[b]!) === firstOf(a);
					const number = converted ? ir.b[b]! : b;
					const key =
						converted && (analysis.types[number]! & Type.object) !== 0 ? b : number;
					if (receiver === undefined || hasMethods(receiver.kind)) fits = false;
					else if (!asNumber(number, true)) fits = false;
					else {
						let limit = receiver.dynamic
							? NO_LIMIT
							: limitOf(
									b,
									block,
									firstOf(a),
									isInside,
									firstOf,
									(value) => receivers.get(value)?.dynamic === false,
									(value) => numbers.has(value),
								);
						if (op === Op.PresentElement) {
							// The loop is of a method that an Array inherits, which its receiver was.
							fits = receiver.kind === ARRAY_VIEW && !receiver.dynamic;
							receiver.skips = true;
						}
						if (isElementRead(op))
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
							// A dense read of the same key either found a slot or left the copy.
							// A store that grows the array leaves the copy as well.
							if (
								limit === NO_LIMIT &&
								receiver.kind === ARRAY_VIEW &&
								((swaps?.has(receiver.value) && compared?.has(receiver.value)) ||
									!climbs(number, isInside))
							)
								for (const [read, earlier] of accesses)
									if (
										ir.op[read] === Op.GetElement &&
										earlier.receiver === receiver &&
										earlier.key === key &&
										dominates(dominators, blockOf[read]!, block)
									) {
										limit = CHECKED_ACCESS;
										break;
									}
							stored = index;
							receiver.stores = true;
							// A typed array converts what it stores, which runs no code for a Number.
							fits =
								!receiver.dynamic &&
								(receiver.kind === ARRAY_VIEW
									? limit !== NO_LIMIT || !climbs(number, isInside)
									: asNumber(c, true));
						}
						accesses.set(index, { receiver, key, limit });
						accessed++;
					}
				} else if (callsCharCodeAt(ir, index)) {
					const [read, string, key] = ir.operands.subarray(b, b + c);
					const receiver = unitReads.has(read!) ? receiverOf(string!) : undefined;
					// The value may be a view of the other kind that the loop asks it for. No access
					// leaves the copy for a key that isn't a Number, and a guess that it is one costs
					// twice the loop as it was when a turn has another.
					fits = receiver?.kind === STRING_VIEW && !mayBeRead(key!) && asNumber(key!);
					if (!fits) continue;
					const limit = limitOf(
						key!,
						block,
						firstOf(string!),
						isInside,
						firstOf,
						(value) => receivers.has(value),
						(value) => numbers.has(value),
					);
					// No handler is where the guard is. A field that the loop keeps can have another
					// string once the loop left the copy, and what follows then has to read that.
					const still =
						!isInside(key!) &&
						!kept.has(string!) &&
						countsUp(key!) &&
						ir.op[ir.blockStart[block + 1]! - 1] !== Op.Check;
					accesses.set(index, {
						receiver: receiver!,
						key: key!,
						limit: still ? NO_LIMIT : limit,
						still,
					});
					accessed++;
				} else if (accessors.has(index)) fits = receiverOf(a)?.kind === DATA_VIEW;
				else if (op === Op.CallMethod) {
					const access = accessors.has(a) ? dataViewAccess(ir, index, types) : undefined;
					fits =
						access !== undefined &&
						asNumber(ir.operands[b + 1]!, true) &&
						(!access.writes || asNumber(ir.operands[b + 2]!, true));
					accessed++;
				} else if (
					(isLengthRead(ir, index) && !readsField(index)) ||
					readsByteLength(index)
				) {
					const receiver = receiverOf(a);
					fits =
						receiver !== undefined &&
						!receiver.dynamic &&
						(receiver.kind === DATA_VIEW) === readsByteLength(index);
					receiver?.lengths.push(index);
				} else if (fieldAccess(ir, index) >= 0) {
					fits = (types[a]! & Type.object) !== 0 && fields.size < MAX_FIELDS;
					if (op !== Op.GetNamed && ir.names[b] === "length")
						fits &&= [...fields.keys()].some(
							(read) =>
								isLengthRead(ir, read) &&
								firstOf(ir.a[read]!) === firstOf(a) &&
								dominates(dominators, blockOf[read]!, block),
						);
					for (const read of fields.keys())
						if (
							op === Op.GetNamed &&
							ir.b[read] === b &&
							firstOf(ir.a[read]!) === firstOf(a) &&
							dominates(dominators, blockOf[read]!, block) &&
							read > (named.get(b) ?? -1) &&
							gaveNumber(read) &&
							canGuess(index)
						)
							repeated.add(index);
					fields.set(index, testedFor(index, block));
					accessed++;
					if (op !== Op.GetNamed) {
						named.set(b, index);
						continue;
					}
					const test = testOfMethod(index);
					if (test >= 0 && isInside(test)) methods.set(index, test);
				} else if (op === Op.IsCallee) {
					fits = c === CalleeTest.calls && (methods.get(b) === index || !isInside(b));
					if (!isInside(b)) callees.push(index);
				} else if (op === Op.PropertyKey)
					// Converting a Number for an object runs no code.
					fits = receiverOf(a) !== undefined && asNumber(b, true);
				else if (op === Op.GuessNumber && kept.has(a) && guesses) {
					// The guard finds a fraction as well, and one that has to be an int32 keeps the
					// loop out of the copy for good.
					numbers.add(firstOf(a));
				} else if (op === Op.GuessNumber) {
					guessed.add(a);
					const read = readOf(a);
					if (
						read !== undefined &&
						(kindsIn(analysis, a, types[a]!, block) & Type.undefined) !== 0
					)
						read.guessed = true;
				} else if (isQuiet(ir, index, facts)) text ||= takesText(ir, index, facts);
				else if (storesVariable(ir, index)) continue;
				else if (appendsToResult(ir, index))
					fits = !nested && isUnseen(ir.operands[b]!, entering, header);
				else if (isQuiet(ir, index, factsInCopy)) {
					assumes = true;
					text ||= takesText(ir, index, factsInCopy);
				} else {
					fits = isQuietForNumbers(op, a);
					// Two unknown values that are added or compared are as likely strings.
					const isNumeric = (value: number) =>
						isNumber(value) ||
						(readsField(value) && numeric.has(ir.b[value]!)) ||
						(readsVariable(ir, value) && holdsNumbers(value));
					const ordersElements = swaps?.has(ordersElementsOf(index)) === true;
					const saysSo =
						ordersElements ||
						isForNumbers(ir, index) ||
						(op === Op.Add && (isNumeric(a) || isNumeric(b))) ||
						(isRelational(op) &&
							(!(isUnknownRead(a) && isUnknownRead(b)) || isNumeric(a) || isNumeric(b)));
					forEachValueOperand(ir, index, (value) => {
						fits &&= asNumber(value, saysSo);
						if (kept.has(value) && (isRelational(op) || isBitwise(op)))
							whole.add(firstOf(value));
					});
				}
			}
			if (!fits) break;
		}
		const asked = [...numbers].filter((value) => !kept.has(value)).length;
		if (!fits || accessed === 0 || asked > MAX_NUMBERS) continue;
		if (nested) {
			// Both loops use the bases that the shared guard found. A loop with no
			// held fields needs more views to repay the second body.
			const typed = new Set<Receiver>();
			let outer = false;
			let inner = false;
			for (const [index, { receiver }] of accesses) {
				if (receiver.kind < 0) continue;
				typed.add(receiver);
				if (innermost[blockOf[index]!] === header + 1) outer = true;
				else inner = true;
			}
			if (!outer || !inner || typed.size < (kept.size === 0 ? 3 : 2)) continue;
		}
		if (
			rows.size > 0 &&
			([...rows.keys()].some((row) => {
				const source = receivers.get(firstOf(ir.a[row]!))!;
				return source.stores || source.asked;
			}) ||
				[...fields.keys()].some((field) => fieldAccess(ir, field) > FieldAccess.reads))
		)
			continue;
		if (unitReads.size > 0 && text) continue;
		// No value is both a Number and an object, so the guard would never lead to the copy.
		const isGuessedNumber = (value: number) => numbers.has(value) || taken.has(value);
		if (
			[...receivers.keys()].some(isGuessedNumber) ||
			[...fields.keys()].some((access) => isGuessedNumber(firstOf(ir.a[access]!)))
		)
			continue;
		if (accessed === unitReads.size && size > OPERATIONS_PER_UNIT * accessed) continue;
		// A program that asks what a value is expects something else as well.
		if ([...taken].some((value) => askedAbout.has(value))) continue;
		if ([...receivers.values()].some(({ dynamic }) => dynamic)) {
			// A class test on each row pays off when the same turn can keep several
			// elements unboxed. A row is itself required to be an object.
			const values = [...accesses].filter(
				([index, { receiver }]) => receiver.kind === ARRAY_VIEW && gaveNumber(index),
			);
			if (
				values.length < 2 ||
				!values.some(([, { receiver }]) => receiver.dynamic) ||
				values.some(([index]) => receivers.get(index)?.dynamic === true)
			)
				continue;
		}
		// What an Array or a typed array has under a name is hardly ever a field of its shape.
		if ([...fields.keys()].some((read) => receivers.has(firstOf(ir.a[read]!)))) continue;
		// A test and what it found per receiver and Number, a comparison per limit, and per
		// field what its site remembers, a test of that, and at most a test of the shape.
		const guards =
			4 * receivers.size +
			6 * new Set(rows.values()).size +
			3 * numbers.size +
			2 * accesses.size +
			4 * fields.size +
			2 * callees.length +
			3 * new Set(cells.values()).size +
			taken.size +
			repeated.size +
			2 +
			(cursor === undefined ? 0 : CURSOR_OPERATIONS);
		if (size + guards > left) {
			const isPacked =
				accesses.size >= LEAST_PACKED_ACCESSES &&
				fields.size === 0 &&
				[...receivers.values()].every(({ kind }) => kind >= 0);
			if (!isPacked || size + guards > packed) continue;
			packed = 0;
		} else left -= size + guards;
		const lasting = [...new Set(fields.values())].filter((access) => opened.has(access));
		// The guard finds any other object in such a place, so the loop has to be as fast for the
		// Array that it is then most likely as without the first copy.
		if (
			!nested &&
			!strangers &&
			[...receivers.values()].some(
				({ value, kind }) => kind >= 0 && (expectsByPlace(ir, value) || bytes.has(value)),
			)
		)
			candidates.push({ header, blocks, strangers: true });
		chosen.push({
			header,
			strangers,
			blocks,
			entering,
			receivers: [...receivers.values()],
			rows,
			accesses,
			numbers: [...numbers],
			assumes,
			cursor,
			taken: new Set([...taken, ...repeated]),
			fields,
			methods,
			callees,
			cells,
			kept,
			whole,
			accessors,
			unitReads,
			lasting: new Set(lasting),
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
		(lacksFamilyFlag(ir, FamilyFlag.elementReads) &&
			lacksFamilyFlag(ir, FamilyFlag.elementWrites) &&
			lacksFamilyFlag(ir, FamilyFlag.namedReads) &&
			lacksFamilyFlag(ir, FamilyFlag.namedWrites) &&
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
		const copies = new Copies(ir, analysis.types, graph, chosen);
		copies.make();
		const find = readReaching(graph, copies.definitions, (message) => {
			throw new Error(`${ir.name}: ${message}`);
		});
		const versioned = analysis.layOut(graph, find);
		const next = analysis.replace(versioned);
		if (
			chosen.every(({ assumes }) => !assumes) ||
			staysQuiet(
				next,
				chosen.some(({ rows }) => rows.size > 0),
			)
		) {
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
	/** The kinds that values have in every version. */
	readonly #types: Uint8Array;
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
	/** Per header: the block with the jump into the loop as it was, where the last guard leads. */
	readonly #ordinary = new Map<number, number>();

	constructor(
		ir: FamilyIr,
		types: Uint8Array,
		graph: Graph,
		versions: ReadonlyArray<Version>,
	) {
		this.#ir = ir;
		this.#types = types;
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
	 * the loop as it was gets over that sooner. A callback isn't called for a missing one.
	 */
	#asks({ kind, lengths, stores, guessed, asked, skips, dynamic }: Receiver): number {
		if (hasMethods(kind)) return 0;
		if (kind !== ARRAY_VIEW) return lengths.length > 0 ? ViewTest.length : 0;
		if (dynamic) return 0;
		if (stores) return ViewTest.stores;
		return this.#ir.fixedBuiltins && asked && !guessed && !skips ? ViewTest.holes : 0;
	}

	/** Copies every loop and puts its guard on the way in. */
	make(): void {
		for (const [number, version] of this.#versions.entries()) this.#copy(number, version);
	}

	#copy(number: number, version: Version) {
		const { header, blocks, receivers, rows, accesses, numbers, cursor } = version;
		const { taken, fields, methods, callees, cells, kept, whole } = version;
		const { accessors, unitReads, lasting } = version;
		const ir = this.#ir;
		const graph = this.#graph;
		const copyOf = this.#copyOf;
		const owner = this.#owner;
		const entering = this.#ordinary.get(header) ?? version.entering;
		const last = graph.blocks[entering]!.pop()!;
		const position = ir.position[last]!;
		const copied = new Map<number, number>();
		for (const block of blocks) copied.set(block, this.#block());

		// What the guard reads once. A module variable that has no value yet gives `undefined`
		// there, where the read in the loop throws.
		const cellReads = new Map<number, number>();
		// What it reads of the fields that keep their value.
		const keptReads = new Map<number, number>();
		const keptRows = new Map<number, number>();
		const rowKeys = new Map<number, number>();
		const newKeys = new Set<number>();
		const early = (value: number) =>
			cellReads.get(value) ??
			keptReads.get(cells.get(value) ?? value) ??
			keptRows.get(rows.get(value) ?? value) ??
			value;
		for (const [cell, first] of cells) {
			if (kept.has(cell)) {
				// Its fields and slot are found below.
				const [object, position] = [early(ir.a[cell]!), ir.position[cell]!];
				if (first === cell)
					keptReads.set(cell, this.#add(Op.FieldRead, object, 0, 0, position));
				continue;
			}
			if (first !== cell) {
				cellReads.set(cell, cellReads.get(first)!);
				continue;
			}
			const [op, from] = [ir.op[cell]!, ir.c[cell]!];
			const mayThrow = op === Op.ModuleRead && from >= 0;
			cellReads.set(
				cell,
				this.#add(
					op,
					ir.a[cell]!,
					ir.b[cell]!,
					mayThrow ? ~from : from,
					ir.position[cell]!,
				),
			);
		}

		for (const row of new Set(rows.values())) {
			const key = ir.b[row]!;
			if (
				blocks.some(
					(block) => ir.blockStart[block]! <= key && key < ir.blockStart[block + 1]!,
				) &&
				!cells.has(key)
			) {
				const position = ir.position[key]!;
				const constant = ir.b[key]!;
				const by = this.#add(Op.Number, ir.a[constant]!, 0, 0, position);
				const index = this.#add(ir.op[key]!, early(ir.a[key]!), by, 0, position);
				newKeys.add(by);
				newKeys.add(index);
				rowKeys.set(row, index);
			} else rowKeys.set(row, early(key));
			keptRows.set(row, this.#add(Op.ViewRead, ARRAY_VIEW, 0, 0, ir.position[row]!));
		}

		// The units of strings that are the same in every turn.
		const stillReads = new Map<number, number>();
		// What the guard finds of each receiver, in the block after its test.
		const bases = new Map<Receiver, number>();
		const lengths = new Map<Receiver, number>();
		/** Per receiver that may have holes: how many of its elements are known to be present. */
		const presents = new Map<Receiver, number>();
		const found = new Map<Receiver, Array<number>>();
		const byValue = new Map<number, Receiver>();
		const receiverOf = (read: number) =>
			byValue.get(cells.get(read) ?? rows.get(read) ?? read);
		for (const receiver of receivers) {
			const { value, kind } = receiver;
			byValue.set(value, receiver);
			const holes = this.#asks(receiver) & ViewTest.holes;
			const asks = receiver.dynamic ? ViewTest.asks : 0;
			const base = this.#add(Op.ViewBase, early(value), kind, asks | holes, position);
			const length = this.#add(Op.ViewLength, early(value), kind, asks, position);
			bases.set(receiver, base);
			lengths.set(receiver, length);
			found.set(receiver, [base, length]);
			if (holes === 0) continue;
			const present = this.#add(Op.ViewLength, early(value), kind, holes, position);
			presents.set(receiver, present);
			found.get(receiver)!.push(present);
		}
		// What stands for a value in the copy once the guard found it to be a Number: its
		// conversion, which does nothing to a Number and is one for the types.
		const converted = new Map<number, number>();
		// What a key counts from is an integer, or the key names no element. Knowing that keeps the
		// counter one, so no turn converts it.
		const integers = new Set<number>();
		const addInteger = (read: number) => {
			const value = cells.get(read) ?? read;
			if (integers.has(value)) return;
			integers.add(value);
			const phi = value - ir.blockStart[header]!;
			if (ir.op[value] === Op.Add || ir.op[value] === Op.Sub) {
				addInteger(ir.a[value]!);
				addInteger(ir.b[value]!);
			} else if (ir.op[value] === Op.Phi && phi >= 0 && phi < ir.c[last]!)
				addInteger(ir.operands[ir.b[last]! + phi]!);
		};
		for (const { key } of accesses.values()) addInteger(key);
		for (const value of numbers)
			converted.set(
				value,
				integers.has(value) || whole.has(value)
					? this.#add(Op.Int32Of, early(value), 1, 0, position)
					: this.#add(Op.ToNumber, early(value), 0, 0, position),
			);
		const fromBefore = (value: number) =>
			converted.get(cells.get(value) ?? value) ?? early(value);
		// Per receiver and limit that isn't its own length: the limit as the guard reads it.
		const limits = new Map<Receiver, Set<number>>();
		for (const { receiver, limit } of accesses.values()) {
			if (limit === NO_LIMIT || limit === CHECKED_ACCESS) continue;
			const inclusive = limit <= INCLUSIVE_LIMIT;
			const bound = inclusive ? INCLUSIVE_LIMIT - limit : limit;
			// A length that the loop reads is what the guard found for its receiver.
			const read = isLengthRead(ir, bound) ? receiverOf(ir.a[bound]!) : undefined;
			const inLoop = read?.lengths.includes(bound) === true;
			if (inLoop && read === receiver) continue;
			const value = inLoop ? lengths.get(read)! : fromBefore(bound);
			const strict = INCLUSIVE_LIMIT - value;
			const known = limits.get(receiver);
			if (known === undefined)
				limits.set(receiver, new Set([inclusive ? strict : value]));
			else if (inclusive) {
				known.delete(value);
				known.add(strict);
			} else if (!known.has(strict)) known.add(value);
		}

		for (const [index, { receiver, key, still }] of accesses) {
			if (still !== true) continue;
			const operands = [early(receiver.value), fromBefore(key), bases.get(receiver)!];
			const [list, count] = [this.#list(operands), operands.length];
			stillReads.set(index, this.#add(Op.ViewRead, STRING_VIEW, list, count, position));
		}
		for (const block of blocks) {
			const body = graph.blocks[copied.get(block)!]!;
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				if (unitReads.has(index)) continue;
				owner[index] = number;
				const read = cellReads.get(index) ?? stillReads.get(index);
				copyOf[index] =
					read ??
					this.#add(
						ir.op[index]!,
						ir.a[index]!,
						ir.b[index]!,
						ir.c[index]!,
						ir.position[index]!,
					);
				if (read === undefined) body.push(copyOf[index]!);
				if (index === ir.blockStart[block + 1]! - 1) continue;
				const others = this.definitions.get(index) ?? new Map<number, number>();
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
		// The element of a typed array at a base is a Number without that.
		const readsNumber = (read: number) =>
			ir.op[read] === Op.GetElement && (accesses.get(read)?.receiver.kind ?? -1) >= 0;
		for (const block of blocks)
			for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++)
				if (ir.op[index] === Op.GuessNumber && readsNumber(ir.a[index]!))
					guesses.set(index, copyOf[ir.a[index]!]!);
		const readsRows = receivers.some(({ dynamic }) => dynamic);
		const guessesRowNumber = (read: number) =>
			readsRows && accesses.get(read)?.receiver.kind === ARRAY_VIEW;
		for (const value of taken) {
			if (readsNumber(value)) continue;
			const read = value === cursor?.step ? counted!.each : copyOf[value]!;
			const guess = this.#add(
				Op.GuessNumber,
				read,
				guessesRowNumber(value) ? GuessedNumber.double : GuessedNumber.int32,
				0,
				ir.position[value]!,
			);
			guesses.set(value, guess);
			const block = blocks.find((block) => value < ir.blockStart[block + 1]!)!;
			const end = ir.blockStart[block + 1]! - 1;
			const body =
				graph.blocks[value === cursor?.step ? counted!.reads : copied.get(block)!]!;
			// The check behind a read is about that read. Another value in such a block is an
			// operand of what may throw there.
			if (value !== cursor?.step && value === end - 1 && ir.op[end] === Op.Check)
				graph.blocks[copied.get(ir.b[end]!)!]!.unshift(guess);
			else {
				const isJoin = ir.op[value] === Op.Phi;
				const after = isJoin
					? body.findLastIndex((at) => graph.op[at] === Op.Phi)
					: body.indexOf(read);
				body.splice(after + 1, 0, guess);
			}
		}
		const inCopy = (value: number) =>
			guesses.get(value) ??
			(value === cursor?.step
				? counted!.each
				: owner[value] === number && !cellReads.has(value)
					? copyOf[value]!
					: fromBefore(value));
		for (const receiver of receivers) {
			if (!receiver.dynamic) continue;
			const value = receiver.value;
			const block = blocks.find((block) => value < ir.blockStart[block + 1]!)!;
			const body = graph.blocks[copied.get(block)!]!;
			const definitions = found.get(receiver)!;
			for (const definition of definitions) graph.a[definition] = inCopy(value);
			body.splice(body.indexOf(inCopy(value)) + 1, 0, ...definitions);
		}
		// What the guard reads from the site of each access to a field: its slot, in the shape
		// that the access which tests for it found at its own site.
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
		const stores = new Set<number>();
		for (const [access, first] of fields)
			if (fieldAccess(ir, access) !== FieldAccess.reads) stores.add(first);
		for (const [read, first] of fields) {
			let shape = shapes.get(first);
			if (shape === undefined) {
				const asked = known.get(first) ?? first;
				shape = this.#add(
					Op.SiteShape,
					known.has(first) ? 0 : 1,
					ir.b[asked]!,
					fieldAccess(ir, asked),
					ir.position[asked]!,
				);
				shapes.set(first, shape);
				const at = this.#add(
					Op.Fields,
					lasting.has(first) ? early(ir.a[first]!) : inCopy(ir.a[first]!),
					shape,
					(inherits.has(first) ? FieldsTest.inCell : 0) |
						(stores.has(first) ? FieldsTest.stores : 0) |
						(lasting.has(first) ? FieldsTest.asks : 0) |
						// A method is the one of a single shape, and an object that the loop
						// keeps has only one.
						(inherits.has(first) || lasting.has(first) ? 0 : FieldsTest.several),
					ir.position[first]!,
				);
				opened.set(first, at);
				if (!lasting.has(first)) {
					const block = blocks.find((block) => first < ir.blockStart[block + 1]!)!;
					const body = graph.blocks[copied.get(block)!]!;
					body.splice(body.indexOf(copyOf[first]!), 0, at);
				}
			}
			const position = ir.position[read]!;
			const test = methods.get(read);
			if (test === undefined) {
				// One site answers for all accesses of its kind to the name in objects of the shape.
				const access = fieldAccess(ir, read);
				const same = [...slots].find(
					([other]) =>
						fields.get(other) === first &&
						ir.b[other] === ir.b[read] &&
						fieldAccess(ir, other) === access,
				);
				slots.set(
					read,
					same?.[1] ?? this.#add(Op.FieldSlot, shape, ir.b[read]!, access, position),
				);
				continue;
			}
			const method = this.#add(Op.SiteMethod, ir.a[test]!, ir.b[read]!, shape, position);
			inherited.set(read, [method, this.#add(Op.MethodHome, method, 0, 0, position)]);
			graph.c[copyOf[test]!] = CalleeTest.found;
		}
		for (const test of callees) graph.c[copyOf[test]!] = CalleeTest.found;
		for (const [read, found] of keptReads) {
			graph.b[found] = opened.get(fields.get(read)!)!;
			graph.c[found] = slots.get(read)!;
		}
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
				if (cellReads.has(index) || unitReads.has(index) || stillReads.has(index))
					continue;
				const copy = copyOf[index]!;
				const op = ir.op[index]!;
				if (kept.has(index)) {
					graph.op[copy] = Op.KeptRead;
					graph.a[copy] = inCopy(ir.a[index]!);
					graph.c[copy] = fromBefore(index);
					continue;
				}
				if (rows.has(index)) {
					const first = rows.get(index)!;
					graph.op[copy] = Op.ViewRead;
					graph.a[copy] = ARRAY_VIEW;
					graph.b[copy] = this.#list([
						inCopy(ir.a[index]!),
						rowKeys.get(first)!,
						keptRows.get(first)!,
					]);
					graph.c[copy] = 3;
					continue;
				}
				const access = accesses.get(index);
				if (access !== undefined) {
					const { receiver, key, limit } = access;
					const object = callsCharCodeAt(ir, index)
						? ir.operands[ir.b[index]! + 1]!
						: ir.a[index]!;
					const operands = [inCopy(object), inCopy(key)];
					if (op === Op.SetElement) operands.push(inCopy(ir.c[index]!));
					operands.push(bases.get(receiver)!);
					if (limit === NO_LIMIT) operands.push(lengths.get(receiver)!);
					const present = presents.get(receiver);
					if (present !== undefined) operands.push(present);
					graph.op[copy] =
						op === Op.SetElement
							? Op.ViewWrite
							: op === Op.PresentElement
								? Op.PresentRead
								: Op.ViewRead;
					graph.a[copy] = op === Op.PresentElement ? ir.c[index]! : receiver.kind;
					graph.b[copy] = this.#list(operands);
					graph.c[copy] = operands.length;
					continue;
				}
				if (accessors.has(index)) {
					graph.op[copy] = Op.AccessorRead;
					graph.a[copy] = inCopy(ir.a[index]!);
					graph.c[copy] = bases.get(receiverOf(ir.a[index]!)!)!;
					continue;
				}
				if (op === Op.CallMethod && accessors.has(ir.a[index]!)) {
					const object = ir.a[ir.a[index]!]!;
					const receiver = receiverOf(object)!;
					const operands = [inCopy(object)];
					for (let entry = 1; entry < ir.c[index]!; entry++)
						operands.push(inCopy(ir.operands[ir.b[index]! + entry]!));
					operands.push(bases.get(receiver)!, lengths.get(receiver)!);
					graph.op[copy] = Op.AccessorCall;
					graph.a[copy] = copyOf[ir.a[index]!]!;
					graph.b[copy] = this.#list(operands);
					graph.c[copy] = operands.length;
					continue;
				}
				if (receiverOf(ir.a[index]!)?.lengths.includes(index)) {
					graph.op[copy] = Op.LengthRead;
					graph.a[copy] = inCopy(ir.a[index]!);
					graph.c[copy] = lengths.get(receiverOf(ir.a[index]!)!)!;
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
				if (fields.has(index) && op !== Op.GetNamed) {
					const operands = [
						opened.get(fields.get(index)!)!,
						slots.get(index)!,
						inCopy(ir.c[index]!),
					];
					graph.op[copy] = Op.FieldWrite;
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
				if (isTestOfPresent(ir, index)) graph.b[copy] = 1;
				if (op === Op.GuessNumber && kept.has(ir.a[index]!)) {
					const read = cells.get(ir.a[index]!)!;
					if (!integers.has(read) && !whole.has(read))
						graph.b[copy] = GuessedNumber.double;
				}
				if (op === Op.GuessNumber && guessesRowNumber(ir.a[index]!))
					graph.b[copy] = GuessedNumber.double;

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
				} else if (
					op === Op.Check &&
					(cellReads.has(index - 1) || unitReads.has(index - 1))
				) {
					// What could throw is before the loop now, or left out.
					graph.op[copy] = Op.Jump;
					graph.a[copy] = target(ir.b[index]!);
					graph.b[copy] = this.#list([]);
					graph.c[copy] = 0;
				} else if (op === Op.Check) {
					graph.b[copy] = target(ir.b[index]!);
					const handler = ir.c[index]!;
					graph.c[copy] = copied.get(handler) ?? this.#handler(handler, inCopy);
				}
			}
		}

		// The jump into the loop goes on from a block of its own, where a guard that fails leads.
		const ordinary = this.#block();
		this.#ordinary.set(header, ordinary);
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
		for (const slot of new Set(slots.values())) test(slot);
		if (cellReads.size > 0) {
			const missing = this.#add(Op.Undefined, 0, 0, 0, position);
			body.push(...new Set(cellReads.values()), missing);
			// The test of a receiver finds that it is an object.
			for (const [cell, value] of cellReads)
				if (
					cells.get(cell) === cell &&
					ir.op[cell] === Op.ModuleRead &&
					!isFilledCell(ir.c[cell]!) &&
					!byValue.has(cell)
				)
					test(this.#add(Op.StrictNe, value, missing, 0, position));
		}
		const hasFields = new Set<number>();
		const askFields = (access: number) => {
			if (hasFields.has(access)) return;
			hasFields.add(access);
			test(opened.get(access)!);
		};
		for (const [read, found] of keptReads) {
			askFields(fields.get(read)!);
			body.push(found);
		}
		for (const [method, home] of inherited.values()) {
			test(method);
			body.push(home);
		}
		for (const index of callees)
			test(
				this.#add(
					Op.IsCallee,
					ir.a[index]!,
					early(ir.b[index]!),
					CalleeTest.calls,
					position,
				),
			);
		if (cursor !== undefined) test(this.#add(Op.IsCursor, cursor.record, 0, 0, position));
		const seenViews = new Set<Receiver>();
		const askView = (receiver: Receiver) => {
			if (receiver.dynamic || seenViews.has(receiver)) return;
			seenViews.add(receiver);
			const { value, kind, lengths: reads } = receiver;
			const at = reads.length > 0 ? ir.position[reads[0]!]! : position;
			test(this.#add(Op.IsView, early(value), kind, this.#asks(receiver), at));
			body.push(...found.get(receiver)!);
		};
		if (keptRows.size > 0) {
			body.push(...newKeys);
			const zero = this.#add(Op.Number, graph.constants.push(0) - 1, 0, 0, position);
			body.push(zero);
			const source = receiverOf(ir.a[keptRows.keys().next().value!]!)!;
			askView(source);
			for (const [row, read] of keptRows) {
				const key = rowKeys.get(row)!;
				const integer = this.#add(Op.Int32Of, key, 1, 0, position);
				body.push(integer);
				test(this.#add(Op.Ge, integer, zero, 0, position));
				test(this.#add(Op.Lt, integer, lengths.get(source)!, 0, position));
				graph.b[read] = this.#list([early(source.value), integer, bases.get(source)!]);
				graph.c[read] = 3;
				body.push(read);
			}
			for (const store of receivers)
				if (store.stores && store.kind === ARRAY_VIEW)
					test(
						this.#add(Op.StrictNe, early(source.value), early(store.value), 0, position),
					);
		}
		for (const receiver of receivers) askView(receiver);
		for (const [value, number] of converted)
			if (integers.has(value) || whole.has(value)) {
				const none = this.#add(
					Op.Number,
					graph.constants.push(NO_INT32) - 1,
					0,
					0,
					position,
				);
				body.push(number, none);
				test(this.#add(Op.StrictNe, number, none, 0, position));
			} else {
				test(this.#add(Op.TypeofIs, early(value), TYPEOF_NUMBER, 0, position));
				body.push(number);
			}
		// Only a Number compares without running code, whatever version this is.
		const tested = new Set<number>([...lengths.values(), ...converted.values()]);
		for (const [receiver, values] of limits)
			for (const bound of values) {
				const inclusive = bound <= INCLUSIVE_LIMIT;
				const limit = inclusive ? INCLUSIVE_LIMIT - bound : bound;
				if (!tested.has(limit) && this.#types[limit] !== Type.number) {
					test(this.#add(Op.TypeofIs, limit, TYPEOF_NUMBER, 0, position));
					tested.add(limit);
				}
				test(
					this.#add(
						inclusive ? Op.Lt : Op.Le,
						limit,
						lengths.get(receiver)!,
						0,
						position,
					),
				);
			}
		for (const [index, read] of stillReads) {
			const { receiver, key } = accesses.get(index)!;
			const length = lengths.get(receiver)!;
			test(this.#add(Op.Lt, fromBefore(key), length, 0, position));
			body.push(read);
		}
		for (const access of lasting) askFields(access);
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
