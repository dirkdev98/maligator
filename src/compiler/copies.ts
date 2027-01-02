import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import { builtinOfCodes } from "./builtins.ts";
import type { CallRequest, CallSites, ResultFact } from "./calls.ts";
import {
	converts,
	givesInteger,
	integersIn,
	MOVE_BYTES,
	operationBytes,
	MEAN_BYTES,
} from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import type { MemberReads } from "./constant-objects.ts";
import { recordUse } from "./demand.ts";
import type { RecordUse } from "./demand.ts";
import { isConstruct } from "./effects.ts";
import { passedTo } from "./entries.ts";
import type { TakenRecord } from "./entries.ts";
import type { CallTarget, FamilyInputs, ResolvedCall, ResolvedTargets } from "./facts.ts";
import { isLiteral, ITERATED, literalNames, madeOf } from "./fields.ts";
import { constantValue, foldBinary, foldUnary, sameValue } from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import { GraphWriter } from "./graph-writer.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	compact,
	ClosureCall,
	COPIED_POSITIONS,
	FamilyFlag,
	CalleeTest,
	fillsReceiver,
	familyIr,
	fixedCount,
	forEachValueOperand,
	Forwarding,
	hasFamilyFlag,
	hasLoop,
	hasOperandList,
	isBinary,
	isComparison,
	isConstant,
	isGuardedCall,
	lacksFamilyFlag,
	LAST_OP,
	mayThrow,
	memberRead,
	namesCallee,
	numberText,
	Op,
	PLACED_POSITIONS,
	positionRow,
	READ_CONTEXT,
	successors,
	toGraph,
} from "./ir.ts";
import type {
	CalleeRef,
	ConstantRef,
	FamilyIr,
	Graph,
	LiteralProperty,
	PositionTable,
	Signature,
} from "./ir.ts";
import { asksKind } from "./late-objects.ts";
import { keptByInstances, keptByLiterals, movedPlacements } from "./layouts.ts";
import type { LimitsProfile } from "./limits.ts";
import { moduleConstantAt } from "./module-data.ts";
import { optimize } from "./optimize.ts";
import { passesLiterals } from "./passed-literals.ts";
import {
	blocksThatThrow,
	isReplacedCall,
	quickPaths,
	REPLACED_CALL,
	testedNumber,
	testedNumbers,
	TYPEOF_NUMBER,
} from "./quick-paths.ts";
import { makeRecord, readOf } from "./records.ts";
import type { CopiedFields, RecordEdit } from "./records.ts";
import { RUNTIME, runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { Fate } from "./value-answers.ts";
import { ANY, Type } from "./value-types.ts";

/**
 * Copies the body of a resolved callee to the place of a call. A copy saves what a direct
 * call costs, so only bodies that come down to a few operations are worth one: functions
 * that call nothing themselves, with what their arguments decide taken out. `copy` and
 * `copyOnce` of the `LimitsProfile` say how many. Where a function does call others or is
 * longer on some of its paths, a copy has the rest, which `quickPaths` finds.
 *
 * A function offers its body in its summary. Resolving a call puts that offer in the
 * caller's inputs, so the caller's record key covers what it copies, and any worker can
 * make the copy without the module the body comes from.
 *
 * Nothing observable changes. The copy runs its operations where the call stood, a
 * position of the copy names the function it came from and the call it replaced, and a
 * guarded call still tests the function it loaded, and calls it when it is another one.
 */

/** Parameters of a function, a bit each. */
type ParameterSet = number;
/** The set of a value that no parameter decides. */
const NEVER: ParameterSet = -1;
/** Stands for how many arguments a call passes, which each one that has a body decides. */
const ARGUMENT_COUNT: ParameterSet = 1 << 30;

/** How many operations of a body a copy may have, by whether a loop repeats the call. */
export interface CopySizes {
	readonly once: number;
	readonly repeated: number;
	/** The bytes that one may add outside a loop when it converts what can be anything. */
	readonly convertingBytes: number;
	/** The bytes that one may add when it lacks paths of its function. */
	readonly partialBytes: { readonly once: number; readonly repeated: number };
	/** How many operations a body may have that makes calls of its own. */
	readonly calling: {
		readonly always: number;
		/** The same for a constructor whose object a loop works on. */
		readonly filling: number;
		readonly seldom: { readonly once: number; readonly repeated: number };
	};
	/** How many operations a body may have that runs a function which its call makes. */
	readonly running: number;
	/** How many operations of the usual size such bodies and those functions may add together. */
	readonly runningGrowth: number;
}

export function copySizes(limits: LimitsProfile): CopySizes {
	return {
		once: limits.copyOnce,
		repeated: limits.copy,
		convertingBytes: limits.copyConverting,
		partialBytes: { once: limits.copyPartialOnce, repeated: limits.copyPartial },
		calling: {
			always: limits.calling,
			filling: limits.filling,
			seldom: { once: limits.callingSeldomOnce, repeated: limits.callingSeldom },
		},
		running: limits.running,
		runningGrowth: limits.runningGrowth,
	};
}

/** How many operations a body may have that makes calls, by whether a loop repeats the call of it. */
function mostCalling(
	{ calling: { always, seldom } }: CopySizes,
	calling: "always" | "seldom",
	isRepeated: boolean,
): number {
	return calling === "always" ? always : seldom[isRepeated ? "repeated" : "once"];
}

/** What a body costs where it is copied. */
interface Size {
	/**
	 * The operations that leave code behind, those that convert a value nothing is known
	 * of twice, since their code takes both paths into account.
	 */
	readonly operations: number;
	/** The estimated code of all of it, with every conversion that depends on the arguments. */
	readonly bytes: number;
	/**
	 * Per conversion counted once in `operations`: the parameters that have to be Numbers for
	 * it to go, and the code it takes along.
	 */
	readonly converts: ReadonlyArray<readonly [needs: ParameterSet, bytes: number]>;
	/** The reads of an element, which read a code unit too where one is compared. */
	readonly elements: number;
	/** Per branch: the parameters that decide it when they are constant. */
	readonly decides: ReadonlyArray<ParameterSet>;
	/** The same for each operation whose value nothing has to compute then. */
	readonly settles: ReadonlyArray<ParameterSet>;
}

/** A function's body as its callers' inputs carry it, in a JSON-safe form. */
export interface CopyableBody extends Size {
	readonly params: number;
	/** How many operations at its front only name its parameters and receiver. */
	readonly head: number;
	readonly op: ReadonlyArray<number>;
	readonly a: ReadonlyArray<number>;
	readonly b: ReadonlyArray<number>;
	readonly c: ReadonlyArray<number>;
	/** Per operation: one more than the row it reports, or zero. */
	readonly row: ReadonlyArray<number>;
	/** Per operation: the parameters that have to be Numbers for its value to be one. */
	readonly numberWith: ReadonlyArray<ParameterSet>;
	readonly blockStart: ReadonlyArray<number>;
	/** The calls it is short enough for, whatever they pass. */
	readonly short?: "all" | "repeated";
	/**
	 * Per block: the operations that finding out what is left of the body visits. Constants
	 * aren't among them, so that walk has nothing to look at that it doesn't pay for.
	 */
	readonly visited: ReadonlyArray<ReadonlyArray<number>>;
	readonly operands: ReadonlyArray<number>;
	/** By `numberText`. */
	readonly constants: ReadonlyArray<string>;
	readonly names: ReadonlyArray<string>;
	readonly literals: ReadonlyArray<ReadonlyArray<LiteralProperty>>;
	/**
	 * The functions it names, that of its module's body for a binding: the symbol alone, or
	 * what `inputs` tell of a call as well.
	 */
	readonly callees?: ReadonlyArray<string | CalleeRef>;
	/** The constants it reads, as its own module names them. */
	readonly refs?: ReadonlyArray<ConstantRef>;
	/** The calls it makes of what its own module may know, in the terms of that. */
	readonly asks?: ReadonlyArray<BodyCalls>;
	/** What it reads by name of objects that are the same in every run, as its module names them. */
	readonly members?: ReadonlyArray<MemberReads>;
	/**
	 * What its function gets for `refs`, `members` and `asks`, which the resolution of a call adds.
	 * Until those are in place its size takes them for Numbers.
	 */
	readonly inputs?: BodyInputs;
	/** Whether it lacks paths of its function, for which it makes the call that a copy replaces. */
	readonly leaves?: true;
	/** Whether it reads what its function captured, so a copy needs the function itself. */
	readonly captures?: true;
	/**
	 * The parameters that it calls. Only a call that makes the function for one of them takes
	 * such a body: the copy then runs that function without an object for it.
	 */
	readonly runs?: ParameterSet;
	/**
	 * It makes calls of its own, which cost it nothing more in a copy than in its function:
	 * always, as far as this knows, or seldom, when it can return without them.
	 */
	readonly calling?: "always" | "seldom";
	/** What its calls reach by the row that each reports, once `inputs` are in place. */
	readonly within?: ReadonlyArray<readonly [row: number, reached: ResolvedTargets]>;
	/** Per row: lines after the origin's line, then the 1-based column. */
	readonly positions: ReadonlyArray<number>;
	/** Per literal of a body that lacks some paths: its operation here, and in the function. */
	readonly makers?: ReadonlyArray<readonly [at: number, original: number]>;
	/** The rows of other functions of its declaration, whose bodies run in it. */
	readonly placed?: ReadonlyArray<PlacedRow>;
	/** Left out when it uses no parameter as a record and returns none. */
	readonly records?: RecordUse;
	readonly arguments?: ArgumentReads;
}

/** What a body needs to know of its own module and those that one imports. */
export type BodyInputs = Partial<
	Pick<
		FamilyInputs,
		"calls" | "constants" | "moduleReads" | "objects" | "placements" | "targets"
	>
>;

/** The calls of a body that load the same function. */
interface BodyCalls extends Pick<
	CallRequest,
	| "callee"
	| "exact"
	| "certain"
	| "constructs"
	| "reads"
	| "varying"
	| "repeated"
	| "consumes"
> {
	readonly calls: ReadonlyArray<number>;
}

/** A row of a function that runs in the one that a body is of. */
interface PlacedRow {
	readonly row: number;
	readonly symbol: string;
	/** The row of the call that it runs for. */
	readonly caller: number;
}

/** What a body reads from its argument vector without exposing it. */
interface ArgumentReads {
	/** How many formal parameters precede the vector. */
	readonly base: number;
	/** The operations that make the vector. */
	readonly made: ReadonlyArray<number>;
	/** Per operation that reads it: which argument, or null for how many there are. */
	readonly reads: ReadonlyArray<readonly [index: number, argument: number | null]>;
}

/** Why a call of a resolved function stays a call. */
export type CopyRejection =
	/** The function calls itself. */
	| "recursion"
	/**
	 * The body calls or constructs something, which costs more than the call it sits in, on
	 * every path or before the others are known to be taken.
	 */
	| "call"
	/** The body, or what the arguments leave of it, is longer than a copy may be. */
	| "size"
	/**
	 * The body is longer than a copy may be and nothing about the arguments shortens it, it
	 * returns one of several records, which only a private entry takes apart, or the call
	 * runs once, which never pays for compiling the copy.
	 */
	| "no gain"
	/** The caller has grown by its share. */
	| "budget"
	/** Finding out how short the copy gets takes more revisits than the caller has left. */
	| "work"
	/**
	 * The body creates state of the module or function it is in, or reads it where the call has
	 * no function to read it from.
	 */
	| "captures"
	/**
	 * The body can observe its argument vector or how it was called, or it reads an argument
	 * that the call doesn't pass.
	 */
	| "arguments"
	/** The body catches. */
	| "handler"
	/** The body can be left and resumed. */
	| "suspension"
	/**
	 * A builtin makes the call, from its own loop. The caller has no place for a copy
	 * without a loop that repeats all that the builtin observes, so the builtin calls the
	 * entry that the function has for it.
	 */
	| "builtin";

/** How many times as long as a copy a body can be that its arguments may shorten to one. */
const SHORTENED = 2;
/** Bounds the scan of a function that offers nothing. */
const OFFERED_LENGTH = 96;
/** The parameters that have a bit in a set. */
const OFFERED_PARAMS = 30;

const LEAVES_CODE = new Uint8Array(LAST_OP + 1).fill(1);
for (const op of [
	Op.Param,
	Op.This,
	Op.Phi,
	Op.Number,
	Op.Boolean,
	Op.Undefined,
	Op.Null,
	Op.ConstantRead,
	Op.Jump,
	// A copy continues after the call instead.
	Op.Return,
])
	LEAVES_CODE[op] = 0;

/**
 * Runtime operations that see nothing of the function they are in and call no function
 * of the program by name. An operation added later is left out until it is listed.
 */
const PLAIN_RUNTIME: ReadonlySet<RuntimeName> = new Set([
	"arrayAppend",
	"arrayAppendHoles",
	"assignContext",
	"bigintLiteral",
	"cloneObject",
	"defineField",
	"definePrivate",
	"deleteProperty",
	"globalObject",
	"hasPrivate",
	"hasProperty",
	"initializeContext",
	"instanceOf",
	"key",
	"literalDefine",
	"literalProto",
	"loadPrivate",
	"numericUpdate",
	"objectRest",
	"objectSpread",
	"regexpExecCall",
	"regexpLiteral",
	"regexpShared",
	"readContext",
	"regexpTestCall",
	"requireDestructurable",
	"requirePrivate",
	"sloppyThis",
	"storePrivate",
	"stringCharCodeAtCall",
	"stringCodeUnits",
	"tableElement",
	"templateConcat",
	"templateLength",
	"templatePart",
	"toNumeric",
]);

const NEW_RECEIVER = runtime("newReceiver");
const TABLE_ELEMENT = runtime("tableElement");
const ASSIGN_CONTEXT = runtime("assignContext");
const ARGUMENTS_OBJECT = runtime("argumentsObject");
const CONSTRUCT = runtime("construct");

const CALL_RUNTIME: ReadonlySet<RuntimeName> = new Set([
	"callIterable",
	"callSpread",
	"construct",
	"constructIterable",
	"constructSpread",
	"countedCall",
	"iteratedCall",
	"superConstruct",
	"superConstructIterable",
	"superConstructSpread",
]);

/** The reads that a body can take directly from the arguments it was called with. */
function argumentReads(ir: FamilyIr): ArgumentReads | undefined {
	if (ir.async || ir.generator || lacksFamilyFlag(ir, FamilyFlag.rest)) return undefined;
	const rest = ir.op.indexOf(Op.Rest);
	if (rest < 0) return undefined;
	const base = ir.a[rest]!;
	const fates = FamilyAnalysis.answer(ir, "calls", "fates");
	const use = fates.onlySite(rest);
	let vector = rest;
	if (
		use !== undefined &&
		ir.op[use] === Op.Runtime &&
		ir.a[use] === ARGUMENTS_OBJECT &&
		ir.operands[ir.b[use]!] === rest
	) {
		if (
			base !== 0 ||
			ir.c[use] !== 3 ||
			ir.op[ir.operands[ir.b[use]! + 1]!] !== Op.Boolean
		)
			return undefined;
		vector = use;
	}
	const reads: Array<ArgumentReads["reads"][number]> = [];
	for (const { site, name, flags } of fates.of(vector)) {
		if ((flags & Fate.read) === 0 || name === undefined) return undefined;
		if (ir.op[site] === Op.GetNamed && name === "length") reads.push([site, null]);
		else if (ir.op[site] === Op.GetElement) {
			const count = fixedCount(ir, ir.b[site]!, base);
			if (count === undefined) return undefined;
			reads.push([site, count - 1]);
		} else return undefined;
	}
	return reads.length === 0
		? undefined
		: { base, made: vector === rest ? [rest] : [rest, vector], reads };
}

/** What keeps a function from offering its body, whatever its size. */
export function bodyRejection(
	ir: FamilyIr,
	reads = argumentReads(ir),
	/** Whether a copy can have an operation that calls something. */
	isRun: (index: number) => boolean = () => false,
): CopyRejection | undefined {
	const kind = kindRejection(ir);
	if (kind !== undefined) return kind;
	for (let index = 0; index < ir.length; index++) {
		if (isRun(index)) continue;
		const rejection = operationRejection(ir, index, reads);
		if (rejection !== undefined) return rejection;
	}
	return returnsJoinedRecord(ir) ? "no gain" : undefined;
}

/** The parameter that an operation calls as a function. */
function parameterRun(
	{ op, a }: Pick<CopyableBody | FamilyIr, "op" | "a">,
	index: number,
): number | undefined {
	const called = a[index]!;
	return op[index] === Op.CallValue && op[called] === Op.Param ? a[called]! : undefined;
}

/** Why no copy can have any part of a function, if that is so. */
function kindRejection(ir: FamilyIr): CopyRejection | undefined {
	if (ir.async || ir.generator) return "suspension";
	if (ir.kind === "module" || ir.classConstructor === "derived") return "captures";
	// Only a `new` runs it, whose result would depend on what it returns.
	if (ir.classConstructor !== undefined && !fillsReceiver(ir)) return "captures";
	return undefined;
}

/** Why no copy can have an operation, if that is so. */
function operationRejection(
	ir: FamilyIr,
	index: number,
	reads: ArgumentReads | undefined,
): CopyRejection | undefined {
	const op = ir.op[index]!;
	switch (op) {
		case Op.Call: {
			const callee = ir.callees[ir.a[index]!]!;
			return callee.kind === "local" && callee.family === ir.name ? "recursion" : "call";
		}
		case Op.CallValue:
		case Op.CallMethod:
		case Op.GuardedCallValue:
		case Op.GuardedCallMethod:
			return "call";
		case Op.BuiltinCall:
			// What tests codes makes a string of one on its rare paths, such as to match a pattern for
			// all of Unicode. Callers are better off with a copy of the quick ones.
			if (builtinOfCodes(ir.a[index]!)) return "call";
			break;
		case Op.Invocation:
			return "arguments";
		case Op.Rest:
			if (reads?.made.includes(index)) break;
			return "arguments";
		case Op.Check:
		case Op.Exception:
			return "handler";
		case Op.Captures:
		case Op.ClosureRead:
		case Op.CaptureStore:
		case Op.Closure:
			return "captures";
		case Op.ConstantRead: {
			const { namespace, dynamic } = ir.constantRefs[ir.a[index]!]!;
			if (namespace || dynamic) return "captures";
			break;
		}
		case Op.Runtime: {
			const { name } = RUNTIME[ir.a[index]!]!;
			if (PLAIN_RUNTIME.has(name)) break;
			if (CALL_RUNTIME.has(name)) return "call";
			if (reads?.made.includes(index)) break;
			return name === "argumentsObject" || name === "directEval"
				? "arguments"
				: "captures";
		}
	}
	return undefined;
}

/**
 * Whether a function returns a phi of literals it made, or of objects it made and something
 * else. A caller cannot take the record of a copy apart behind that phi, so a private entry
 * is the better call. No entry hands over the elements of what is not always an array.
 */
function returnsJoinedRecord(ir: FamilyIr): boolean {
	if (lacksFamilyFlag(ir, FamilyFlag.phis)) return false;
	if (lacksFamilyFlag(ir, FamilyFlag.objects) && lacksFamilyFlag(ir, FamilyFlag.arrays))
		return false;
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Return || ir.op[ir.a[index]!] !== Op.Phi) continue;
		let objects = false;
		let onlyLiterals = true;
		FamilyAnalysis.visitPhi(ir, "calls", ir.a[index]!, (input) => {
			objects ||= ir.op[input] === Op.Object;
			onlyLiterals &&= isLiteral(ir.op[input]!);
			return true;
		});
		if (objects || onlyLiterals) return true;
	}
	return false;
}

/** The paths of a function that a copy can take when it can't take all of them. */
function quickBody(ir: FamilyIr): FamilyIr | undefined {
	if (kindRejection(ir) !== undefined) return undefined;
	const quick = quickPaths(
		ir,
		(index) => operationRejection(ir, index, undefined) !== undefined,
	);
	if (quick === undefined || returnsJoinedRecord(quick)) return undefined;
	// What a path returns meets the result of the call behind the copy, so no caller takes a
	// record apart that one makes.
	return quick.op.some(
		(op, index) => op === Op.Return && isLiteral(quick.op[quick.a[index]!]!),
	)
		? undefined
		: quick;
}

/** Whether a function makes a string of a code, and has quick paths that don't. */
export function testsCodes(ir: FamilyIr): boolean {
	return (
		hasFamilyFlag(ir, FamilyFlag.builtinCalls) &&
		ir.op.some((op, index) => op === Op.BuiltinCall && builtinOfCodes(ir.a[index]!)) &&
		quickBody(ir) !== undefined
	);
}

/** The union of two sets, for a value that depends on both. */
function union(one: ParameterSet, other: ParameterSet): ParameterSet {
	return one === NEVER || other === NEVER ? NEVER : one | other;
}

function sizeOf(
	ir: FamilyIr,
	head: number,
	vector: ArgumentReads | undefined,
	/** Whether what it reads of modules is in place. */
	isLinked: boolean,
): Size & Pick<CopyableBody, "numberWith"> {
	const passed = new Map(vector?.reads);
	/** Per value: the parameters it is computed from without reading any state. */
	const computedFrom: Array<ParameterSet> = [];
	/** Per value: the parameters that have to be Numbers for it to be one. */
	const numberWith: Array<ParameterSet> = [];
	const conversions: Array<readonly [ParameterSet, number]> = [];
	const decides = new Set<ParameterSet>();
	const settles = new Set<ParameterSet>();
	let operations = 0;
	let bytes = 0;
	let elements = 0;
	/** The strings that name an assigned binding, which only its error needs. */
	const names = new Set<number>();
	/** The cells that hold a constant object, which nothing reads once its members are known. */
	const objects = new Set<number>();
	const tested = testedNumbers(ir);
	let block = 0;
	for (let index = 0; index < ir.length; index++) {
		if (index === ir.blockStart[block + 1]) block++;
		const numbers = tested?.[block];
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		if (!isLinked && memberRead(ir, index)?.declared) {
			if (ir.op[a] === Op.ModuleRead) objects.add(a);
			computedFrom.push(0);
			numberWith.push(0);
			continue;
		}
		const argument = vector?.made.includes(index) ? null : passed.get(index);
		if (argument !== undefined) {
			// A copy has the argument itself, and a constant for how many there are.
			computedFrom.push(argument === null ? ARGUMENT_COUNT : 1 << argument);
			numberWith.push(argument === null ? 0 : 1 << argument);
			continue;
		}
		// The branch on a test for a Number is part of what the test takes.
		const isTested = op === Op.Branch && testedNumber(ir, a) !== undefined;
		if (!isTested) operations += LEAVES_CODE[op]!;
		const named = placeOfName(op, a, ir.c[index]!);
		if (named >= 0) names.add(ir.operands[ir.b[index]! + named]!);
		let from: ParameterSet = NEVER;
		let numeric: ParameterSet = NEVER;
		if (op === Op.Param) from = numeric = 1 << a;
		else if (isConstant(op) || op === Op.String) from = 0;
		else if (op === Op.ConstantRead) from = numeric = 0;
		else if (folds(op) || op === Op.TypeOf || isTableRead(ir, index))
			from = joined(ir, index, computedFrom);
		const test = testedNumber(ir, index);
		const goesWith = test === undefined ? NEVER : numberWith[test.value]!;
		if (converts(op)) {
			const needs = joined(ir, index, numberWith, numbers);
			const integers = integersIn(ir, index);
			const converting = placedBytes(op, false, integers);
			const converted = placedBytes(op, true, integers);
			if (needs === NEVER) operations++;
			else if (needs !== 0) conversions.push([needs, converting - converted]);
			if (!isComparison(op)) numeric = needs;
			bytes += needs === 0 ? converted : converting;
		} else if (goesWith > 0) {
			// The test goes with a parameter that is one.
			operations--;
			conversions.push([goesWith, placedBytes(op, false)]);
			bytes += placedBytes(op, false);
		} else if (index >= head && !isTested) bytes += placedBytes(op, false);
		if (op === Op.GetElement) elements++;
		if (kindsByOperation(ir, index) === Type.number) numeric = 0;
		if (from > 0 && (folds(op) || isTableRead(ir, index))) settles.add(from);
		computedFrom.push(from);
		numberWith.push(numeric);
		if (op === Op.Branch && computedFrom[a]! > 0) decides.add(computedFrom[a]!);
	}
	return {
		operations: operations - names.size - objects.size,
		bytes:
			bytes -
			names.size * operationBytes(Op.String, false) -
			objects.size * operationBytes(Op.ModuleRead, false),
		converts: conversions,
		elements,
		decides: [...decides],
		settles: [...settles],
		numberWith,
	};
}

/** Which operand of an operation is the name of a variable, which only its error needs, or -1. */
function placeOfName(op: number, a: number, count: number): number {
	if (op === Op.ModuleAssign) return 1;
	const at = a === READ_CONTEXT ? 2 : a === ASSIGN_CONTEXT ? 3 : count;
	return op === Op.Runtime && at < count ? at : -1;
}

/** What an operation takes from its operands, all of which come before it. */
function joined(
	ir: FamilyIr,
	index: number,
	known: ReadonlyArray<ParameterSet>,
	/** The values that take nothing. */
	free?: ReadonlySet<number>,
): ParameterSet {
	let all: ParameterSet = 0;
	forEachValueOperand(ir, index, (value) => {
		if (!free?.has(value)) all = union(all, known[value]!);
	});
	return all;
}

/** What a body costs once `numbers` are Numbers. */
function operationsWith({ operations, converts }: Size, numbers: ParameterSet): number {
	return converts.reduce(
		(sum, [needs]) => ((needs & ~numbers) === 0 ? sum : sum + 1),
		operations,
	);
}

/** Whether a body computes with values that can be anything, each of which it then converts. */
function convertsAnything(
	{ op, numberWith }: CopyableBody,
	numbers: ParameterSet,
): boolean {
	return op.some((code, index) => {
		if (!converts(code) || isComparison(code)) return false;
		const needs = numberWith[index]!;
		return needs === NEVER || (needs & ~numbers) !== 0;
	});
}

/** Which calls can take a copy of a body: all of them, or those that one of these holds for. */
export type CopyTerms =
	| "always"
	| {
			/** Whether a loop repeating the call will do. */
			readonly repeated?: true;
			/** Per branch: the parameters that have to be constant to decide it. */
			readonly decides: ReadonlyArray<ParameterSet>;
	  };

export function copyTerms(body: CopyableBody | undefined): CopyTerms | undefined {
	if (body === undefined) return undefined;
	const { short, decides } = body;
	if (short === "all") return "always";
	return { ...(short === undefined ? {} : { repeated: true }), decides };
}

/**
 * Whether a call can take a copy when some parameters get something else than a constant,
 * for all that can be told without the types of its caller. A call that can't doesn't
 * get the body as an input, so an edit that leaves it that way doesn't reach the caller.
 */
export function mayCopy(
	terms: CopyTerms,
	varying: ParameterSet,
	isRepeated: boolean,
): boolean {
	return (
		terms === "always" ||
		(isRepeated && terms.repeated === true) ||
		decidesBranch(terms.decides, varying)
	);
}

/** Whether constants for all but the `varying` parameters decide a branch of a body. */
function decidesBranch(
	decides: ReadonlyArray<ParameterSet>,
	varying: ParameterSet,
): boolean {
	return decides.some((needs) => (needs & varying) === 0);
}

/** Per operation with one: the column that is an index into a side table. */
function tableOf(
	op: number,
): readonly ["a" | "b", "names" | "constants" | "literals"] | undefined {
	switch (op) {
		case Op.Number:
			return ["a", "constants"];
		case Op.Object:
			return ["a", "literals"];
		case Op.String:
		case Op.Global:
		case Op.SetGlobal:
			return ["a", "names"];
		case Op.GetNamed:
		case Op.SetNamed:
		case Op.SetNamedSloppy:
		case Op.ModuleRead:
			return ["b", "names"];
	}
	return undefined;
}

/** The bodies that a function offers its callers. */
export interface OfferedBodies {
	/** Left out when no call of it can gain by a copy. */
	readonly copy?: CopyableBody;
	/**
	 * One that also calls what isn't known to be short: with `runs` for the calls that make a
	 * function which it calls, and otherwise of such a function.
	 */
	readonly runner?: CopyableBody;
}

/** A parameter past the thirtieth has no bit, so a function with one offers nothing. */
export function offeredBodies(
	ir: FamilyIr,
	positions: PositionTable,
	symbolOf: (family: string) => string,
	largest: CopySizes,
	/** What the calls of the family ask, and the operations that do. */
	requests: ReadonlyArray<CallRequest>,
	sites: CallSites,
	/** Whether a call gets the function where its declaration makes it. */
	isPassed: boolean,
): OfferedBodies {
	const offer = offeredPaths(ir, largest.repeated);
	observer?.body?.(symbolOf(ir.name), typeof offer === "string" ? offer : undefined);
	const copy =
		typeof offer === "string"
			? undefined
			: copyableBody(
					offer,
					offer.paths === ir ? undefined : ir,
					positions,
					symbolOf,
					largest,
				);
	const running =
		copy === undefined || copy.leaves ? runningPaths(ir, largest, isPassed) : undefined;
	const runner =
		running && copyableBody(running, undefined, positions, symbolOf, largest);
	const asks = runner === undefined ? [] : asksOf(ir, requests, sites);
	const reads =
		copy === undefined || copy.leaves
			? []
			: asksOf(
					ir,
					requests.map((request) => (request.reads ? request : undefined)),
					sites,
				);
	return {
		...(copy === undefined
			? {}
			: { copy: reads.length === 0 ? copy : { ...copy, asks: reads } }),
		...(runner === undefined
			? {}
			: { runner: asks.length === 0 ? runner : { ...runner, asks } }),
	};
}

/** Where `paths` has the literals of `ir`, which keep their entries when others go. */
function makersOf(paths: FamilyIr, ir: FamilyIr): Pick<CopyableBody, "makers"> {
	const literals = new Map<number, number>();
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Object) literals.set(ir.a[index]!, index);
	const makers: Array<readonly [number, number]> = [];
	for (let index = 0; index < paths.length; index++) {
		if (paths.op[index] !== Op.Object) continue;
		const original = literals.get(paths.a[index]!);
		if (original !== undefined) makers.push([index, original]);
	}
	return makers.length === 0 ? {} : { makers };
}

/** The calls of a body that find out which function they reach, and the reads that run a getter. */
function asksOf(
	ir: FamilyIr,
	requests: ReadonlyArray<CallRequest | undefined>,
	sites: CallSites,
): ReadonlyArray<BodyCalls> {
	return requests.flatMap((asked, request): ReadonlyArray<BodyCalls> => {
		if (asked === undefined) return [];
		const { callee, exact, certain, constructs, varying, repeated, consumes } = asked;
		if (asked.reads)
			return [
				{
					callee,
					reads: true,
					...(repeated ? { repeated } : {}),
					calls: sites[request]!,
				},
			];
		const calls = (sites[request] ?? []).filter(
			(at) =>
				(isAsking(ir.op[at]!) || ir.op[at] === Op.Call || isConstruct(ir, at)) &&
				parameterRun(ir, at) === undefined,
		);
		return calls.length === 0
			? []
			: [
					{
						callee,
						...(exact ? { exact } : {}),
						...(certain ? { certain } : {}),
						...(constructs ? { constructs } : {}),
						...(varying === undefined ? {} : { varying }),
						...(repeated ? { repeated } : {}),
						...(consumes === undefined ? {} : { consumes }),
						calls,
					},
				];
	});
}

/** The paths that a function offers, or undefined when no call of it can gain by a copy. */
function copyableBody(
	{ paths, size, vector, params, runs, calling }: Offered,
	/** The function, when that has other paths. */
	leaves: FamilyIr | undefined,
	positions: PositionTable,
	symbolOf: (family: string) => string,
	largest: CopySizes,
): CopyableBody | undefined {
	const rows = new Table<number>();
	const row: Array<number> = [];
	for (let index = 0; index < paths.length; index++) {
		if (!mayThrow(paths.op[index]!) || isReplacedCall(paths, index)) {
			row.push(0);
			continue;
		}
		const known = positionRow(positions, paths.position[index]!);
		// Without a row, a trace would name the caller alone.
		if (known < 0) return undefined;
		row.push(rows.add(known) + 1);
	}
	const placed: Array<PlacedRow> = [];
	const { copied = [] } = positions;
	const own = positions.offsets.length - copied.length;
	// The rows of their callers are added on the way.
	for (let row = 0; row < rows.entries.length; row++) {
		const entry = rows.entries[row]!;
		if (entry < own) continue;
		const { symbol, caller } = copied[entry - own]!;
		placed.push({ row, symbol, caller: rows.add(caller - 1) });
	}
	const records = recordUse(paths);
	// An argument that its object gives is another name for the parameter, and a call that
	// is made after all needs the object.
	const usesRecords =
		vector === undefined &&
		leaves === undefined &&
		(records.returns !== undefined ||
			records.parameters.some((use) => use !== null && use.names.length > 0));
	const members = membersOf(paths);
	const isLinked = members.length === 0 && !paths.op.includes(Op.ConstantRead);
	const short =
		runs === undefined
			? shortFor(size, leaves !== undefined, isLinked, largest)
			: calling !== undefined && size.operations > mostCalling(largest, calling, false)
				? "repeated"
				: undefined;
	// What its arguments don't make shorter is of no use to any call.
	if (runs === undefined && short === undefined && size.decides.length === 0)
		return undefined;
	return {
		...size,
		...(usesRecords ? { records } : {}),
		...(vector === undefined ? {} : { arguments: vector }),
		params,
		...encode(paths, headOf(paths), vector, symbolOf),
		row,
		...(short === undefined ? {} : { short }),
		...(leaves === undefined
			? {}
			: { leaves: true as const, ...makersOf(paths, leaves) }),
		...(paths.op.includes(Op.CaptureRead) ? { captures: true as const } : {}),
		...(runs ? { runs } : {}),
		...(calling === undefined ? {} : { calling }),
		...(members.length === 0 ? {} : { members }),
		positions: rows.entries.flatMap((row) => [
			positions.rows[2 * row]!,
			positions.rows[2 * row + 1]!,
		]),
		...(placed.length === 0 ? {} : { placed }),
	};
}

/**
 * The calls that a body is short enough for when their arguments are all Numbers, which is
 * the best they can be. What a body reads of modules can still make it shorter.
 */
function shortFor(
	{ operations, bytes, converts }: Size,
	leaves: boolean,
	isLinked: boolean,
	{ once, repeated, partialBytes }: CopySizes,
): CopyableBody["short"] {
	if (operations > repeated) return undefined;
	if (!isLinked) return "all";
	const least = leaves ? converts.reduce((sum, [, less]) => sum - less, bytes) : 0;
	if (least > partialBytes.repeated) return undefined;
	return operations > once || least > partialBytes.once ? "repeated" : "all";
}

/** Paths of a function that a copy can take. */
interface Offered {
	readonly paths: FamilyIr;
	readonly size: ReturnType<typeof sizeOf>;
	readonly vector: ArgumentReads | undefined;
	readonly params: number;
	readonly runs?: ParameterSet;
	readonly calling?: "always" | "seldom";
}

/** The calls that find out which function they load. */
function isAsking(op: number): boolean {
	return op === Op.CallValue || op === Op.CallMethod;
}

/**
 * All of a function that runs one it gets as an argument, or that a call gets to run it,
 * when it is short enough. It may call others too: what its caller makes for the call costs
 * more than those do without the facts that the function itself has of what they return.
 */
function runningPaths(
	ir: FamilyIr,
	sizes: CopySizes,
	isPassed: boolean,
): Offered | undefined {
	const { params } = ir;
	if (ir.length > OFFERED_LENGTH || params > OFFERED_PARAMS) return undefined;
	const runs = parametersRun(ir);
	const isRun = (index: number) => {
		const op = ir.op[index]!;
		if (op === Op.Call) {
			const callee = ir.callees[ir.a[index]!]!;
			return callee.kind === "local" && callee.family !== ir.name;
		}
		return isAsking(op) || (op === Op.Runtime && ir.a[index] === CONSTRUCT);
	};
	const isCalling = () => ir.op.subarray(0, ir.length).some((_, at) => isRun(at));
	if (runs === 0 && !isPassed && !isCalling()) return undefined;
	const vector = argumentReads(ir);
	if (vector !== undefined || bodyRejection(ir, vector, isRun) !== undefined)
		return undefined;
	const size = sizeOf(ir, headOf(ir), undefined, false);
	const offered = { paths: ir, size, vector: undefined, params, runs };
	if (runs !== 0) return size.operations > sizes.running ? undefined : offered;
	const calling = returnsWithout(ir, isRun) ? "seldom" : "always";
	const most = Math.max(
		mostCalling(sizes, calling, true),
		isPassed ? sizes.repeated : 0,
		givesFields(ir) ? sizes.calling.filling : 0,
	);
	return size.operations > most ? undefined : { ...offered, calling };
}

/** Whether a function is a constructor that stores to the object it gets. */
function givesFields(ir: FamilyIr): boolean {
	return (
		fillsReceiver(ir) &&
		ir.op.some(
			(op, index) =>
				(op === Op.SetNamed || op === Op.SetNamedSloppy) &&
				ir.op[ir.a[index]!] === Op.This,
		)
	);
}

/**
 * Whether a loop works on the object that a `new` outside of it makes, which the fields of that
 * object can then be values for.
 */
export function feedsLoop(
	{ ir, loops, uses, blockOf }: FamilyAnalysis,
	call: number,
): boolean {
	if (loops === undefined || !isConstruct(ir, call)) return false;
	const around = loops.innermost[blockOf[call]!]!;
	for (let at = uses.userStart[call]!; at < uses.userStart[call + 1]!; at++) {
		const user = uses.users[at]!;
		const inner = loops.innermost[blockOf[user]!]!;
		if (ir.op[user] === Op.GetNamed && inner !== 0 && inner !== around) return true;
	}
	return false;
}

/** Whether a function can return without an operation that `isCall` names. */
function returnsWithout(ir: FamilyIr, isCall: (index: number) => boolean): boolean {
	const seen = new Uint8Array(ir.blocks);
	seen[0] = 1;
	const reached = [0];
	for (const block of reached) {
		const last = ir.blockStart[block + 1]! - 1;
		let index = ir.blockStart[block]!;
		while (index <= last && !isCall(index)) index++;
		if (index <= last) continue;
		if (ir.op[last] === Op.Return) return true;
		for (const next of successors(ir, block)) {
			if (seen[next] === 0) reached.push(next);
			seen[next] = 1;
		}
	}
	return false;
}

/** The parameters that a function calls, and does nothing else with that needs a function. */
function parametersRun(ir: FamilyIr): ParameterSet {
	if (lacksFamilyFlag(ir, FamilyFlag.valueCalls)) return 0;
	let runs = 0;
	for (let index = 0; index < ir.length; index++) {
		const run = parameterRun(ir, index);
		if (run !== undefined) runs |= 1 << run;
	}
	for (let index = 0; index < ir.length && runs !== 0; index++) {
		// What asks something else than its kind needs the function itself.
		if (asksKind(ir, index)) continue;
		const isRun = parameterRun(ir, index) !== undefined;
		forEachValueOperand(ir, index, (value, slot) => {
			if (ir.op[value] === Op.Param && !(isRun && slot === "a"))
				runs &= ~(1 << ir.a[value]!);
		});
	}
	return runs;
}

/** What a function offers: all of its paths, or the quick ones when that is too much. */
function offeredPaths(ir: FamilyIr, largest: number): CopyRejection | Offered {
	if (ir.length > OFFERED_LENGTH || ir.params > OFFERED_PARAMS)
		return (observer && bodyRejection(ir)) ?? "size";
	const isTooLong = ({ operations, decides }: Size) =>
		operations > SHORTENED * largest || (operations > largest && decides.length === 0);
	const vector = argumentReads(ir);
	let rejection = bodyRejection(ir, vector);
	if (rejection === undefined) {
		const params = Math.max(
			ir.params,
			...(vector?.reads.map(([, argument]) => (argument ?? -1) + 1) ?? []),
		);
		if (params > OFFERED_PARAMS) return "arguments";
		const size = sizeOf(ir, headOf(ir), vector, false);
		if (!isTooLong(size)) return { paths: ir, size, vector, params };
		rejection = "size";
	}
	const paths = quickBody(ir);
	if (paths === undefined) return rejection;
	const size = sizeOf(paths, headOf(paths), undefined, false);
	return isTooLong(size)
		? rejection
		: { paths, size, vector: undefined, params: ir.params };
}

/** How many operations at the front of a function only name its parameters and receiver. */
function headOf(ir: FamilyIr): number {
	return ir.op.findIndex((op) => op !== Op.Param && op !== Op.This);
}

/** What a function reads by name of objects that a declaration of a module holds. */
function membersOf(ir: FamilyIr): ReadonlyArray<MemberReads> {
	const members = new Map<string, MemberReads & { readonly fields: Array<string> }>();
	for (let index = 0; index < ir.length; index++) {
		const read = memberRead(ir, index);
		if (read?.declared !== true) continue;
		const { specifier, name, field } = read;
		const key = `${specifier ?? ""}\t${name}`;
		const known = members.get(key);
		if (known === undefined) members.set(key, { specifier, name, fields: [field] });
		else if (!known.fields.includes(field)) known.fields.push(field);
	}
	return [...members.values()];
}

/** The operations of a body and the tables they index, in the form that inputs take. */
function encode(
	ir: FamilyIr,
	head: number,
	vector: ArgumentReads | undefined,
	symbolOf: (family: string) => string,
): Pick<
	CopyableBody,
	| "head"
	| "op"
	| "a"
	| "b"
	| "c"
	| "blockStart"
	| "visited"
	| "operands"
	| "constants"
	| "names"
	| "literals"
	| "callees"
	| "refs"
> {
	const a: Array<number> = [];
	const b: Array<number> = [];
	const c: Array<number> = [];
	const visited: Array<Array<number>> = [];
	const tables = {
		names: new Table<string>(),
		constants: new Table<string>(),
		literals: new Table<ReadonlyArray<LiteralProperty>>(),
	};
	const callees = new Table<string | CalleeRef>();
	const refs = new Table<ConstantRef>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const operation = { a: ir.a[index]!, b: ir.b[index]!, c: ir.c[index]! };
		const table = tableOf(op);
		if (namesCallee(op)) operation.a = callees.add(symbolOfCallee(ir, index, symbolOf));
		else if (op === Op.ConstantRead)
			operation.a = refs.add(ir.constantRefs[operation.a]!);
		// A copy knows the slot alone.
		else if (op === Op.CaptureRead) operation.a = operation.b;
		// An unnamed cell has no entry.
		if (table !== undefined && operation[table[0]] >= 0) {
			const [column, name] = table;
			const at = operation[column];
			operation[column] =
				name === "constants"
					? tables.constants.add(numberText(ir.constants[at]!))
					: name === "names"
						? tables.names.add(ir.names[at]!)
						: tables.literals.add(ir.literals[at]!);
		}
		a.push(operation.a);
		b.push(operation.b);
		c.push(operation.c);
		if (ir.blockStart[visited.length] === index) visited.push([]);
		if (
			index >= head &&
			!isConstant(op) &&
			op !== Op.String &&
			!vector?.made.includes(index)
		)
			visited.at(-1)!.push(index);
	}
	return {
		head,
		op: Array.from(ir.op),
		a,
		b,
		c,
		blockStart: Array.from(ir.blockStart),
		visited,
		operands: Array.from(ir.operands),
		constants: tables.constants.entries,
		names: tables.names.entries,
		literals: tables.literals.entries,
		...(callees.entries.length === 0 ? {} : { callees: callees.entries }),
		...(refs.entries.length === 0 ? {} : { refs: refs.entries }),
	};
}

/** The function that an operation of a body names. */
function symbolOfCallee(
	ir: FamilyIr,
	index: number,
	symbolOf: (family: string) => string,
): string | CalleeRef {
	const callee = ir.callees[ir.a[index]!]!;
	if (callee.kind === "local") return symbolOf(callee.family);
	if (callee.kind === "symbol")
		return isGuardedCall(ir.op[index]!) ? callee : callee.symbol;
	throw new Error(`${ir.name}: v${index} names an import, which no body has`);
}

/**
 * A body once `link` has put in place what it reads of modules, in its own graph. That tells
 * its size, which was a guess before, and can decide some of its branches.
 */
export function linkedBody(
	body: CopyableBody,
	link: (graph: Graph) => void,
): CopyableBody {
	const graph = toGraph(readCopyBody(body));
	link(graph);
	const used = new Set<number>();
	for (let index = 0; index < graph.op.length; index++)
		forEachValueOperand(graph, index, (value) => used.add(value));
	for (const [index, op] of graph.op.entries())
		if (op === Op.ModuleRead && graph.c[index]! < 0 && !used.has(index))
			graph.op[index] = Op.Undefined;
	let ir = compact(graph);
	if (hasConstantOperation(ir)) ir = optimize(ir);
	const vector = body.arguments && argumentReads(ir);
	const head = headOf(ir);
	const placements = movedPlacements(ir, body.inputs?.placements);
	return {
		...body,
		callees: undefined,
		refs: undefined,
		asks: undefined,
		members: undefined,
		makers: undefined,
		inputs: placements && { placements },
		...withinOf(body),
		arguments: vector,
		...sizeOf(ir, head, vector, true),
		...encode(ir, head, vector, () => ""),
		row: Array.from(ir.position),
	};
}

/**
 * What the calls of a body reach, by the row that each reports. Of a body that isn't there for
 * its calls, that is what its reads run.
 */
function withinOf({
	asks = [],
	calling,
	inputs,
	row,
}: CopyableBody): Pick<CopyableBody, "within"> {
	const within = (inputs?.targets ?? []).flatMap(({ request, ...reached }) =>
		calling || reached.reads
			? asks[request]!.calls.map((call) => [row[call]!, reached] as const)
			: [],
	);
	return within.length === 0 && !calling ? {} : { within };
}

/** Has the calls of a body name what they reach, as its own function does. */
export function linkAsks(
	{ op, a, b, c, callees, operands }: Graph,
	asks: ReadonlyArray<BodyCalls>,
	targets: ReadonlyArray<ResolvedCall>,
): void {
	for (const { request, targets: reached, certain = false, fills, reads } of targets) {
		if (reads) continue;
		const [target] = reached;
		// A built-in has none, and keeps the call of the function that was read. So does a `new`.
		if (target === undefined || fills !== undefined) continue;
		const { exact, calls } = asks[request]!;
		const named = directCallee(target, certain, certain || exact === true);
		for (const call of calls) {
			if (op[call] === Op.Call) {
				a[call] = entryOf(callees, named);
				continue;
			}
			const start = b[call]!;
			const passed = operands.slice(start, start + c[call]!);
			b[call] = operands.length;
			c[call] = operands.push(a[call]!, ...passed) - b[call];
			op[call] = op[call] === Op.CallMethod ? Op.GuardedCallMethod : Op.GuardedCallValue;
			a[call] = entryOf(callees, named);
		}
	}
}

/** Whether nothing but constants decides an operation or a branch. */
function hasConstantOperation(ir: FamilyIr): boolean {
	return ir.op.some((op, index) => {
		if (!folds(op) && op !== Op.Branch) return false;
		let constant = true;
		forEachValueOperand(ir, index, (value) => {
			const operand = ir.op[value]!;
			constant &&= isConstant(operand) || operand === Op.String;
		});
		return constant;
	});
}

class Table<Entry> {
	readonly entries: Array<Entry> = [];

	add(entry: Entry): number {
		const known = this.entries.indexOf(entry);
		return known < 0 ? this.entries.push(entry) - 1 : known;
	}
}

/** A call that a copy of its callee's body replaces. */
export interface Copy {
	readonly symbol: string;
	/** As `CallTarget` says. */
	readonly own?: true;
	readonly body: CopyableBody;
	/** Whether code has to compare the function it loaded with the callee. */
	readonly guarded: boolean;
	/** For a guarded `new`: the call can load no other function, so only its size is asked. */
	readonly certain?: true;
	/** Whether the test also lets a constructor through that is settling the size of its objects. */
	readonly settling?: true;
	/** The arguments that decide its branches. */
	readonly constants: Given["constants"];
	/** The parameters that are Numbers for certain, of those that it tests for one. */
	readonly numbers: ParameterSet;
	/**
	 * The parameters that are a Number or a BigInt and that the body converts. The copy is for
	 * Numbers, and a call that passes a BigInt is made.
	 */
	readonly expected: ParameterSet;
	/** How many arguments the call passes. */
	readonly passed: number;
}

/**
 * A call of the private entry that returns the fields of an object. The caller makes that
 * object of them, as if it had copied the part of the callee that does. So it can leave the
 * object out, or make it on the paths that need it, like that of a literal of its own.
 */
export interface SplitCall {
	/** The function that the call names or loads. */
	readonly symbol: string;
	readonly split: NonNullable<CallTarget["entry"]>;
	/** Whether code has to compare the function it loaded with the callee. */
	readonly guarded: boolean;
}

/** What becomes of a call that can reach several functions, or that gets fields. */
export interface Chain {
	/**
	 * For each function that the call is compared with before it is made: the copy to go on with,
	 * the call of its entry, or the function to call.
	 */
	readonly steps: ReadonlyArray<Copy | SplitCall | CallTarget>;
	/** The function that the call which is left most likely reaches. */
	readonly rest: CallTarget | undefined;
}

/** A `new` that makes the object itself and calls the constructor with it. */
export interface Construction {
	readonly symbol: string;
	/** Whether a stack trace has to be told that the callee was constructing. */
	readonly traced: boolean;
	/** Whether the call can load no other function. */
	readonly certain: boolean;
}

/** What becomes of the calls of a family, by their places. */
export interface PlacedCalls {
	readonly copies: ReadonlyMap<number, Copy>;
	readonly constructions: ReadonlyMap<number, Construction>;
	/** Of the calls that can reach several functions or get fields, instead of a copy. */
	readonly chains: ReadonlyMap<number, Chain>;
	/**
	 * The functions of the family that a copy runs, by name. With a `copy` it runs that, for
	 * which it needs neither the function nor the vector with what that captures.
	 */
	readonly made: ReadonlyMap<string, CallTarget>;
	/** What the bodies that run such functions add, for which the family gets a share of its own. */
	readonly running: Growth;
}

export const NO_PLACED_CALLS: PlacedCalls = {
	copies: new Map(),
	constructions: new Map(),
	chains: new Map(),
	made: new Map(),
	running: { operations: 0, bytes: 0 },
};

function bytesOf(...ops: ReadonlyArray<number>): number {
	return ops.reduce((sum, op) => sum + operationBytes(op, false), 0);
}

/** The test and its branch, the new object, the call and the jump after the one that a miss makes. */
const CONSTRUCTION_GROWTH: Placed = {
	operations: 5,
	bytes: bytesOf(Op.Branch, Op.Runtime, Op.GuardedCallMethod, Op.Jump),
};

/** The test for one more function that a call can reach, its branch, the call and the jump. */
const STEP_GROWTH: Placed = {
	operations: 4,
	bytes: bytesOf(Op.Branch, Op.GuardedCallMethod, Op.Jump),
};

/** A call of an entry for fields, with what makes the object of them and ends the block. */
function splitGrowth({ split, guarded }: SplitCall): Placed {
	const { fields, partial, takes = [] } = split;
	const taken = takes.reduce((sum, { names }) => sum + names.length - 1, 0);
	const further = Math.max(0, fields.length - 1) + Number(partial === true) + taken;
	const tests = Number(partial === true) + Number(guarded);
	return {
		operations: 3 + further + 2 * tests,
		bytes:
			bytesOf(Op.GuardedCallMethod, Op.Jump) +
			further * MOVE_BYTES +
			tests * bytesOf(Op.Branch, Op.Jump),
	};
}

/** What became of one call of a resolved function, or of one that passes it to a builtin. */
export interface CopyDecision {
	readonly caller: string;
	readonly callee: string;
	/** Its source offset. */
	readonly position: number;
	/**
	 * Undefined when the caller's inputs have no body for the call: the callee offers none,
	 * for the reason its module reported, or nothing about the arguments shortens it.
	 */
	readonly outcome: "copied" | CopyRejection | undefined;
}

export interface CopyObserver {
	/** Every resolved call of a family that is planned, those a builtin makes included. */
	readonly call: (decision: CopyDecision) => void;
	/** Every function of an analyzed module: why it offers no body, if it doesn't. */
	readonly body?: (symbol: string, reason: CopyRejection | undefined) => void;
}

let observer: CopyObserver | undefined;

/** Diagnostic mode: gives the one reason of every call and body from now on. */
export function observeCopies(observe: CopyObserver | undefined): void {
	observer = observe;
}

/**
 * Decides which resolved calls of a family get a copy: the ones whose copy comes down to as
 * many operations as `largest` allows there, the smallest first, until the family has grown
 * by its share.
 *
 * A frame of a private entry names the public function, so the runtime looks its
 * positions up in that function's table. The choice therefore reads nothing that only one
 * of the two knows: `ir` is the body they share, without the signature of an entry.
 */
export function chooseCopies(
	ir: FamilyIr,
	sites: CallSites,
	targets: ReadonlyArray<ResolvedCall>,
	{
		isGuarded,
		calleeOf,
		callbacks,
		isCallback,
		largest,
		growth: limit,
	}: {
		readonly isGuarded: (target: ResolvedCall, at: number) => boolean;
		/** The symbol that an entry of the family's `callees` links to. */
		readonly calleeOf: (index: number) => string;
		/** The functions that the family passes to builtins, and the calls that do. */
		readonly callbacks: () => ReadonlyArray<readonly [symbol: string, at: number]>;
		/** Whether a builtin calls the family from its own loop. */
		readonly isCallback: boolean;
		readonly largest: CopySizes;
		/** What the copies may add to the family together. */
		readonly growth: Growth;
	},
	revisits: OptionalRevisits,
): PlacedCalls {
	if (targets.length === 0 && observer === undefined) return NO_PLACED_CALLS;
	const copies = new Map<number, Copy>();
	const constructions = new Map<number, Construction>();
	const chains = new Map<number, Chain>();
	const made = new Map<string, CallTarget>();
	const running = { operations: 0, bytes: 0 };
	const placed: PlacedCalls = { copies, constructions, chains, made, running };
	const report = (at: number, callee: string, outcome: CopyDecision["outcome"]) =>
		observer?.call({ caller: ir.name, callee, position: ir.position[at]!, outcome });
	let analysis: FamilyAnalysis | undefined;
	const asked = () => (analysis ??= FamilyAnalysis.begin(ir, "calls", revisits));
	const refuses = refusedCopies(ir, asked);
	if (observer !== undefined) {
		// A call by name without a body to copy has no target.
		const named = new Set(targets.flatMap(({ request }) => sites[request]!));
		for (let at = 0; at < ir.length; at++) {
			if (ir.op[at] !== Op.Call || named.has(at)) continue;
			report(at, calleeOf(ir.a[at]!), refuses(at));
		}
		for (const [symbol, at] of callbacks()) report(at, symbol, "builtin");
	}
	/** What a body that runs a function of the family gets for it, by the name of the function. */
	const functions = new Map(targets.flatMap((target) => target.made ?? []));
	/** The calls of functions that offer a body. */
	const candidates: Array<{
		readonly at: number;
		readonly guarded: boolean;
		readonly certain: true | undefined;
		/** Whether a loop works on what the call makes. */
		readonly feeds: boolean;
		readonly offers: ReadonlyArray<Offer>;
	}> = [];
	/** The functions that each call which can reach several of them is compared with. */
	const compared = new Map<number, ReadonlyArray<CallTarget>>();
	/** Each `new` that can call its constructor, which a copy of that one goes before. */
	const entered = new Map<number, Construction>();
	/** Per call: the functions it can reach that have an entry which returns their fields. */
	const splits = new Map<number, ReadonlyArray<SplitCall>>();
	const isRepeated = (at: number) =>
		isCallback || asked().repeats[blockHolding(ir, at)] === 1;
	/** Whether the family itself runs once, where a longer copy never pays for its code. */
	const runsOnce = ir.kind === "module" || ir.name === COMMONJS_WRAPPER;
	const isNumber = (value: number) =>
		(kindsByOperation(ir, value) ?? asked().types[value]) === Type.number;
	for (const target of targets) {
		const { targets: reached, fills, certain } = target;
		if (
			observer === undefined &&
			fills === undefined &&
			reached.length === 1 &&
			reached[0]!.copy === undefined &&
			!reached[0]!.entry?.split
		)
			continue;
		for (const at of sites[target.request]!) {
			const refusal = refuses(at);
			if (reached.length > 1) {
				if (refusal === undefined) compared.set(at, reached);
				else chains.set(at, { steps: [], rest: reached[0] });
			}
			if (refusal === undefined) {
				const guarded = isGuarded(target, at);
				const passes = (takes: ReadonlyArray<TakenRecord> = []) =>
					takes.length === 0 || passesLiterals(asked(), at, firstArgument(ir, at), takes);
				const found = reached.flatMap(({ symbol, entry }): ReadonlyArray<SplitCall> =>
					entry?.split && passes(entry.takes) ? [{ symbol, split: entry, guarded }] : [],
				);
				if (found.length > 0) splits.set(at, found);
			}
			const offers: Array<Offer> = [];
			const feeds =
				fills !== undefined &&
				reached.some(({ copy }) => copy !== undefined) &&
				feedsLoop(asked(), at);
			for (const { symbol, own, copy, entry } of reached) {
				const refused =
					copy?.captures && ir.op[at] === Op.Call ? ("captures" as const) : refusal;
				if (fills !== undefined && refused === undefined)
					entered.set(at, {
						symbol,
						traced: fills === "function",
						certain: certain === true,
					});
				if (copy === undefined || refused !== undefined) {
					report(at, symbol, refused);
					continue;
				}
				// The call that such a copy may make needs each record as an object, which an entry
				// does without.
				if (
					(copy.leaves && (hasRecordEntry(entry) || passesLiteral(ir, at))) ||
					(copy.calling && (hasRecordEntry(entry) || entry?.split))
				) {
					report(at, symbol, "no gain");
					continue;
				}
				const passed = argumentsOf(ir, at, copy, isNumber);
				// Where the call is made for any other function, it is made for a BigInt as well.
				const given = isGuarded(target, at)
					? { ...passed, numbers: passed.numbers | passed.expected }
					: { ...passed, expected: 0 };
				const isLong = operationsWith(copy, given.numbers) > largest.once;
				// A call that needs no guard costs little next to its closure, so without a loop
				// around it a long copy is mostly code.
				const isMostlyCode =
					copy.runs !== undefined &&
					(functionsRun(ir, at, copy.runs).size === 0 ||
						(isLong && (runsOnce || !isGuarded(target, at)) && !isRepeated(at)));
				if (isMostlyCode) {
					report(at, symbol, "no gain");
					continue;
				}
				const most =
					copy.runs !== undefined
						? largest.running
						: copy.calling
							? feeds
								? largest.calling.filling
								: mostCalling(largest, copy.calling, isRepeated(at))
							: isLong && isRepeated(at)
								? largest.repeated
								: largest.once;
				offers.push({ symbol, own, body: copy, given, most });
			}
			if (offers.length > 0)
				candidates.push({
					at,
					guarded: isGuarded(target, at),
					certain,
					feeds,
					offers,
				});
		}
	}
	if (candidates.length + entered.size + compared.size + splits.size === 0) {
		analysis?.handOver();
		return placed;
	}

	// The place of a call in its caller decides which copies are measured before the
	// revisits run out, so neither workers nor kept records can change the choice.
	candidates.sort((one, other) => one.at - other.at);
	const measured = new Map<string, ReturnType<typeof measure>>();
	const worth: Array<Worth> = [];
	/** The calls whose copies run a function of the family. */
	const runners: Array<Worth> = [];
	/** The calls whose copies make calls themselves, which get the room that the others leave. */
	const callers: Array<Worth> = [];
	const placedOf = (
		at: number,
		{ symbol, body, given, most }: Offer,
	): Placed | CopyRejection => {
		const { numbers, integers, constants, passed } = given;
		const operations = operationsWith(body, numbers);
		const isWhole = operations <= most && body.arguments === undefined;
		// What bitwise operations take depends on what each of their operands is.
		const isBitwise = integers !== 0 && body.op.some(givesInteger);
		if (
			!isWhole &&
			operations > most &&
			!decidesBranch(body.decides, varyingArguments(ir, at))
		)
			return operations < operationsWith(body, 0) ? "size" : "no gain";
		if (!isWhole || isBitwise) {
			const key = JSON.stringify([
				symbol,
				most,
				numbers,
				integers,
				passed,
				[...constants],
			]);
			const left = measured.get(key) ?? measure(body, given, most, revisits);
			measured.set(key, left);
			if (!isWhole || typeof left !== "string") return left;
		}
		const comparesUnit = [...constants.values()].some((constant) =>
			isUnit(constantValue(...constant)),
		);
		return wholeBody(body, numbers, comparesUnit);
	};
	const returnsRecord = new Set(
		candidates.flatMap(({ at, offers }) =>
			offers[0]!.body.records?.returns === undefined ? [] : [at],
		),
	);
	const { once, repeated: oncePerRound } = largest.partialBytes;
	for (const { at, offers, guarded, certain, feeds } of candidates) {
		const chosen: Array<Copy> = [];
		let growth = NO_GROWTH;
		for (const offer of offers) {
			const { symbol, own, body, given } = offer;
			const placed = placedOf(at, offer);
			if (typeof placed === "string") {
				report(at, symbol, placed);
				continue;
			}
			const added = growthOf(ir, at, body, placed, guarded);
			const { constants, numbers, expected, passed } = given;
			const copy: Copy = {
				symbol,
				...(own ? { own } : {}),
				body,
				guarded,
				...(certain ? { certain } : {}),
				...(feeds ? { settling: true as const } : {}),
				constants,
				numbers: numbers === 0 ? 0 : numbers & testedParameters(body),
				expected,
				passed,
			};
			if (
				// The call runs one of several bodies, and the others are only code.
				(compared.has(at) && added.bytes > 2 * STEP_GROWTH.bytes) ||
				(added.bytes > largest.convertingBytes &&
					body.runs === undefined &&
					convertsAnything(body, numbers) &&
					!isRepeated(at) &&
					!savesRecord(ir, at, copy, returnsRecord)) ||
				(added.bytes > once &&
					body.leaves &&
					(added.bytes > oncePerRound || !isRepeated(at)))
			) {
				report(at, symbol, "no gain");
				continue;
			}
			chosen.push(copy);
			growth = sumOf(growth, added);
		}
		if (chosen.length === 0) continue;
		const called = (compared.get(at)?.length ?? chosen.length) - chosen.length;
		const runs = chosen.some(({ body }) => body.runs !== undefined);
		const calls = chosen.some(({ body }) => body.calling);
		(runs ? runners : calls ? callers : worth).push({
			growth: sumOf(growth, STEP_GROWTH, called - 1),
			at,
			chosen,
		});
	}
	analysis?.handOver();
	const room = { ...limit };
	const takes = ({ operations, bytes }: Placed, from = room): boolean => {
		if (operations > from.operations || bytes > from.bytes) return false;
		from.operations -= operations;
		from.bytes -= bytes;
		return true;
	};
	/** In the order in which they get their room. */
	const ordered = (list: Array<Worth>, most: Growth): ReadonlyArray<Worth> => {
		const total = (part: keyof Placed) =>
			list.reduce((sum, { growth }) => sum + growth[part], 0);
		if (total("operations") <= most.operations && total("bytes") <= most.bytes)
			return list;
		// What a loop repeats goes first, and then the smallest.
		const { repeats, blockOf } = (analysis = FamilyAnalysis.begin(ir, "calls", revisits));
		const repeated = (at: number) => repeats[blockOf[at]!]!;
		list.sort(
			(one, other) =>
				repeated(other.at) - repeated(one.at) ||
				one.growth.operations - other.growth.operations ||
				one.at - other.at,
		);
		analysis.handOver();
		return list;
	};
	const splitsAt = (at: number) =>
		(splits.get(at) ?? []).filter((split) => takes(splitGrowth(split)));
	const place = ({ growth, at, chosen }: Worth, from: typeof room): boolean => {
		const fits = takes(growth, from);
		for (const { symbol } of chosen) report(at, symbol, fits ? "copied" : "budget");
		if (!fits) return false;
		const reached = compared.get(at);
		if (reached === undefined) copies.set(at, chosen[0]!);
		else if (isGetterRead(ir, at)) chains.set(at, { steps: chosen, rest: undefined });
		else chains.set(at, chainOf(reached, chosen, splitsAt(at)));
		return true;
	};
	for (const copy of ordered(worth, limit)) place(copy, room);
	for (const copy of ordered(callers, { ...room })) place(copy, room);
	const own = largest.runningGrowth;
	const allowed = { operations: own, bytes: own * MEAN_BYTES };
	const share = { ...allowed };
	for (const copy of ordered(runners, allowed)) {
		if (!place(copy, share)) continue;
		for (const { body } of copy.chosen)
			for (const [parameter, value] of functionsRun(ir, copy.at, body.runs ?? 0)) {
				const family = ir.closures[ir.a[value]!]!;
				const target = functions.get(family);
				if (target === undefined || made.get(family)?.copy !== undefined) continue;
				const { copy: inner, ...called } = target;
				const runs = body.op.filter(
					(_, index) => parameterRun(body, index) === parameter,
				);
				const fits =
					inner !== undefined &&
					inner.leaves === undefined &&
					operationsWith(inner, 0) <= largest.repeated &&
					takes(sumOf(NO_GROWTH, wholeBody(inner, 0, false), runs.length), share);
				made.set(family, fits ? target : called);
			}
	}
	running.operations = allowed.operations - share.operations;
	running.bytes = allowed.bytes - share.bytes;
	// A copy also saves the call, so these get the room that no copy takes.
	for (const [at, construction] of entered)
		if (!copies.has(at) && takes(CONSTRUCTION_GROWTH))
			constructions.set(at, construction);
	for (const [at, reached] of compared) {
		if (chains.has(at) || isGetterRead(ir, at)) continue;
		const fits = takes(sumOf(NO_GROWTH, STEP_GROWTH, reached.length - 1));
		const left = fits ? reached : reached.slice(0, 1);
		chains.set(at, chainOf(left, [], fits ? splitsAt(at) : []));
	}
	for (const at of splits.keys()) {
		if (compared.has(at) || copies.has(at)) continue;
		const [split] = splitsAt(at);
		if (split !== undefined) chains.set(at, { steps: [split], rest: undefined });
	}
	return placed;
}

/** The copies that a call gets, with what they add. */
interface Worth {
	readonly growth: Placed;
	readonly at: number;
	readonly chosen: ReadonlyArray<Copy>;
}

/** A body that a function offers one call, which takes at most `most` operations of it. */
interface Offer {
	readonly symbol: string;
	readonly own: true | undefined;
	readonly body: CopyableBody;
	readonly given: Given;
	readonly most: number;
}

const NO_GROWTH: Placed = { operations: 0, bytes: 0 };

/** `growth` with another one that comes `times` times, if at all. */
function sumOf(growth: Placed, added: Placed, times = 1): Placed {
	const count = Math.max(0, times);
	return {
		operations: growth.operations + count * added.operations,
		bytes: growth.bytes + count * added.bytes,
	};
}

/**
 * Compares a call with each function it can reach. The last one without a copy or an entry
 * for fields needs no test before the call that is left, which makes one itself. Without such
 * a function, the call is left to a copy that some of its own paths leave for it.
 */
function chainOf(
	reached: ReadonlyArray<CallTarget>,
	copies: ReadonlyArray<Copy>,
	splits: ReadonlyArray<SplitCall>,
): Chain {
	const copyOf = ({ symbol }: CallTarget) =>
		copies.find((copy) => copy.symbol === symbol);
	const placedOf = (target: CallTarget) =>
		copyOf(target) ?? splits.find(({ symbol }) => symbol === target.symbol);
	const last = reached.findLast((target) => placedOf(target) === undefined);
	return {
		steps: reached.flatMap((target) =>
			target === last ? [] : [placedOf(target) ?? target],
		),
		rest: last ?? reached.findLast((target) => copyOf(target)?.body.leaves),
	};
}

/**
 * The functions that a call makes for the parameters in `runs`, by parameter. A function that
 * can tell which object it was called as is no such one.
 */
function functionsRun(
	ir: FamilyIr,
	call: number,
	runs: ParameterSet,
): ReadonlyMap<number, number> {
	const start = firstArgument(ir, call);
	const passed = ir.operands.subarray(start, argumentsEnd(ir, call));
	const made = new Map<number, number>();
	for (const [parameter, value] of passed.entries())
		if (
			parameter < OFFERED_PARAMS &&
			(runs & (1 << parameter)) !== 0 &&
			passesEnvironment(ir, value)
		)
			made.set(parameter, value);
	return made;
}

/** Whether a record that a call passes or gets may not have to be made with a copy in its place. */
function savesRecord(
	ir: FamilyIr,
	call: number,
	{ body: { records }, guarded }: Copy,
	/** The calls whose own copies give a record. */
	returnsRecord: ReadonlySet<number>,
): boolean {
	if (guarded || records === undefined) return false;
	if (records.returns !== undefined) return true;
	const passed = ir.operands.subarray(firstArgument(ir, call), argumentsEnd(ir, call));
	return records.parameters.some((use, at) => {
		const value = passed[at];
		if (use === null || use.names.length === 0 || value === undefined) return false;
		return (
			isLiteral(ir.op[value]!) || ir.op[value] === Op.Phi || returnsRecord.has(value)
		);
	});
}

/** The parameters that a body tests for a Number. */
function testedParameters(body: CopyableBody): ParameterSet {
	return body.op.reduce((all, _, index) => {
		const test = testedNumber(body, index);
		return test !== undefined && body.op[test.value] === Op.Param
			? all | (1 << body.a[test.value]!)
			: all;
	}, 0);
}

/** Whether an entry takes or gives the fields of a record. */
function hasRecordEntry(entry: CallTarget["entry"]): boolean {
	return entry !== undefined && (entry.takes !== undefined || entry.fields.length > 0);
}

function passesLiteral(ir: FamilyIr, call: number): boolean {
	return ir.operands
		.subarray(firstArgument(ir, call), argumentsEnd(ir, call))
		.some((value) => isLiteral(ir.op[value]!));
}

/** What a call passes that its callee's body can be measured with. */
interface Given {
	readonly numbers: ParameterSet;
	/** What is a Number unless it is a BigInt, of what a conversion reads. */
	readonly expected: ParameterSet;
	/** What `operationBytes` takes for integers. */
	readonly integers: ParameterSet;
	/** How many arguments it passes. */
	readonly passed: number;
	/** By parameter: the operation and column `a`, or the text or number it stands for. */
	readonly constants: ReadonlyMap<number, readonly [op: number, value: number | string]>;
}

/** Whether what a copy takes the place of is no call but a read that may run a getter. */
const isGetterRead = (ir: FamilyIr, call: number): boolean => ir.op[call] === Op.GetNamed;

/** Where the arguments of a call start among the operands. A getter gets none. */
export function firstArgument(ir: FamilyIr, call: number): number {
	if (isGetterRead(ir, call)) return 0;
	const others = isConstruct(ir, call) ? 2 : ir.op[call] === Op.CallMethod ? 1 : 0;
	return ir.b[call]! + others;
}

/** Where they end. */
const argumentsEnd = (ir: FamilyIr, call: number): number =>
	isGetterRead(ir, call) ? 0 : ir.b[call]! + ir.c[call]!;

function argumentsOf(
	ir: FamilyIr,
	call: number,
	{ params, converts, decides, settles, arguments: vector }: CopyableBody,
	isNumber: (value: number) => boolean,
): Given {
	const start = firstArgument(ir, call);
	const end = argumentsEnd(ir, call);
	let converted = converts.reduce((all, [needs]) => all | needs, 0);
	// Which of these a conversion reads can depend on how many there are.
	for (const [, argument] of vector?.reads ?? [])
		if (argument !== null) converted |= 1 << argument;
	const varying = varyingArguments(ir, call);
	// A constant that settles nothing would only give another body to go through.
	const useful = [...decides, ...settles].reduce(
		(all, needs) => ((needs & varying) === 0 ? all | needs : all),
		0,
	);
	const constants = new Map<number, readonly [number, number | string]>();
	let numbers = 0;
	let expected = 0;
	let integers = 0;
	for (let at = 0; at < params; at++) {
		const value = start + at < end ? ir.operands[start + at]! : undefined;
		const op = value === undefined ? Op.Undefined : ir.op[value]!;
		if (op === Op.Number) numbers |= 1 << at;
		if (op === Op.Number || givesInteger(op)) integers |= 1 << at;
		if ((useful & (1 << at)) !== 0) {
			if (op === Op.Number)
				constants.set(at, [op, numberText(ir.constants[ir.a[value!]!]!)]);
			else if (op === Op.String) constants.set(at, [op, ir.names[ir.a[value!]!]!]);
			else if (isConstant(op))
				constants.set(at, [op, value === undefined ? 0 : ir.a[value]!]);
		}
		if (value !== undefined && op !== Op.Number && (converted & (1 << at)) !== 0)
			if (isNumber(value)) numbers |= 1 << at;
			else if (givesInteger(op)) expected |= 1 << at;
	}
	return { numbers, expected, integers, constants, passed: end - start };
}

/**
 * The parameters that a call gives something else than a constant. No branch that one of
 * them decides goes from a copy in its place.
 */
export function varyingArguments(ir: FamilyIr, call: number): ParameterSet {
	const start = firstArgument(ir, call);
	const end = Math.min(argumentsEnd(ir, call), start + OFFERED_PARAMS);
	let varying = 0;
	for (let at = start; at < end; at++) {
		const op = ir.op[ir.operands[at]!]!;
		if (!isConstant(op) && op !== Op.String) varying |= 1 << (at - start);
	}
	return varying;
}

/** What an operation without a list of operands reads at most. A longer list costs visits. */
const UNLISTED_OPERANDS = 3;

/** Operations of a copy, its returns counted as the jumps they become, and their code. */
interface Placed {
	readonly operations: number;
	readonly bytes: number;
}

/** All of a body, for one that is short enough as it is. */
function wholeBody(
	{ op, head, bytes, converts, elements }: CopyableBody,
	numbers: ParameterSet,
	comparesUnit: boolean,
): Placed {
	const units = comparesUnit ? elements : 0;
	return {
		operations: op.length - head + units,
		bytes: converts.reduce(
			(sum, [needs, less]) => ((needs & ~numbers) === 0 ? sum - less : sum),
			bytes + units * operationBytes(Op.CodeUnit, false),
		),
	};
}

/** Whether a comparison with a constant is one of code units, which another operation reads. */
function isUnit(constant: ConstantValue): boolean {
	return typeof constant === "string" && constant.length === 1;
}

function placedBytes(op: number, numeric: boolean, integers = 0): number {
	return operationBytes(op === Op.Return ? Op.Jump : op, numeric, integers);
}

/** What `copyBodies` adds to a family for what is placed of a body. */
function growthOf(
	ir: FamilyIr,
	call: number,
	{ params, head, op, blockStart, leaves }: CopyableBody,
	{ operations: placed, bytes }: Placed,
	guarded: boolean,
): Placed {
	const isGetter = isGetterRead(ir, call);
	const isMethod = isGetter || ir.op[call] === Op.CallMethod;
	const constructs = isConstruct(ir, call);
	const lacks =
		argumentsEnd(ir, call) - firstArgument(ir, call) < params ||
		(!isMethod && !constructs && op.slice(0, head).includes(Op.This));
	// Whatever the call doesn't pass is one `undefined` in the caller.
	const missing = lacks ? 1 : 0;
	// The test, its branch, the jump after the call that a miss makes, and the join. The
	// call itself stays, and no longer has a test of its own.
	if (guarded) {
		const tested =
			bytes + operationBytes(Op.Branch, false) + operationBytes(Op.Jump, false);
		if (isGetter)
			return {
				operations: placed + missing + 5,
				bytes: tested + operationBytes(Op.SiteGetter, false),
			};
		// A construction has no test of its own to lose, and its copy makes the receiver.
		if (constructs)
			return {
				operations: placed + missing + 5,
				bytes: tested + operationBytes(Op.Runtime, false),
			};
		return {
			operations: placed + missing + 4,
			bytes: Math.max(
				0,
				tested +
					operationBytes(ir.op[call]!, false) -
					operationBytes(isMethod ? Op.GuardedCallMethod : Op.GuardedCallValue, false),
			),
		};
	}
	// The call stays, and the body counts it.
	if (leaves) return { operations: placed + missing + 1, bytes };
	const added = bytes - operationBytes(ir.op[call]!, false);
	// However many of these a function gets, it doesn't become longer than with the calls.
	if (added <= 0) return { operations: 0, bytes: 0 };
	return {
		// The join takes the place of the call, and each return is a jump to it.
		operations:
			blockStart.length > 2 ? placed + missing : Math.max(0, placed + missing - 2),
		bytes: added,
	};
}

/**
 * What is left of a body with the branches gone that its constant arguments decide, or
 * why a call of it stays one: more than `largest` operations are left, or no revisits.
 *
 * One walk in layout order over the blocks that those constants leave, which ends as soon
 * as the answer is known. Where it differs from what `optimize` leaves of the body it says
 * more, so that a copy never outgrows its caller's share: a value that only a dropped
 * branch reads still counts, and a loop counts as too long.
 */
function measure(
	body: CopyableBody,
	{ numbers, integers, constants, passed: count }: Given,
	largest: number,
	revisits: OptionalRevisits,
): Placed | "size" | "work" | "arguments" | "no gain" {
	const known = new Map<number, ConstantValue>();
	const numeric = new Set<number>();
	/** Per phi: the values that the jumps so far pass it. */
	const passed = new Map<number, Array<number>>();
	/** Per phi that is one value, whichever jump it was reached by: that value. */
	const forward = new Map<number, number>();
	const isKnown = (value: number) => {
		if (known.has(value)) return true;
		const op = body.op[value]!;
		const a = body.a[value]!;
		const constant =
			op === Op.Param
				? constants.get(a)
				: op === Op.Number
					? ([op, body.constants[a]!] as const)
					: op === Op.String
						? ([op, body.names[a]!] as const)
						: isConstant(op)
							? ([op, a] as const)
							: undefined;
		if (constant !== undefined) known.set(value, constantValue(...constant));
		return constant !== undefined;
	};
	/** Per block: what tests on every way there found to be Numbers. */
	const tested = new Map<number, ReadonlySet<number>>();
	let here: ReadonlySet<number> = new Set();
	const isNumber = (value: number) => {
		if (isKnown(value)) return typeof known.get(value) === "number";
		const needs = body.numberWith[value]!;
		return (
			numeric.has(value) ||
			here.has(value) ||
			(needs !== NEVER && (needs & ~numbers) === 0)
		);
	};
	/** A BigInt goes with no Number, except in a sum that is a text. */
	const givesNumber = (op: number, operands: ReadonlyArray<number>) =>
		op !== Op.Add && operands.some(isNumber);
	const isInteger = (value: number) =>
		(isKnown(value) && isNumber(value)) ||
		givesInteger(body.op[value]!) ||
		(body.op[value] === Op.Param && (integers & (1 << body.a[value]!)) !== 0);
	const written = new Set<number>();
	const vector = new Map(body.arguments?.reads);
	const length = Math.max(0, count - (body.arguments?.base ?? 0));
	/** The reads of an element that also read a code unit. */
	const split = new Set<number>();
	let operations = 0;
	let placed = 0;
	let bytes = 0;
	/** A constant is an operation once something reads it. */
	const read = (value: number) => {
		if (!isKnown(value) || written.has(value)) return;
		written.add(value);
		placed++;
		if (typeof known.get(value) !== "string") return;
		operations++;
		bytes += operationBytes(Op.String, false);
	};
	const reached = new Set([0]);
	const reach = (block: number, found = here) => {
		const known = reached.has(block) ? tested.get(block)! : found;
		reached.add(block);
		const both =
			known === found ? known : new Set([...known].filter((value) => found.has(value)));
		tested.set(block, both);
	};
	let returns = false;
	while (reached.size > 0) {
		const block = Math.min(...reached);
		reached.delete(block);
		here = tested.get(block) ?? here;
		for (const index of body.visited[block]!) {
			if (!revisits.spend()) return "work";
			const op = body.op[index]!;
			const further = hasOperandList(op) ? body.c[index]! - UNLISTED_OPERANDS : 0;
			if (further > 0 && !revisits.spend(further)) return "work";
			const a = body.a[index]!;
			const argument = vector.get(index);
			if (argument !== undefined) {
				// The object would look for another one on its prototype.
				if (argument !== null && argument >= count) return "arguments";
				const constant = argument === null ? undefined : constants.get(argument);
				if (argument === null) known.set(index, length);
				else if (constant !== undefined) known.set(index, constantValue(...constant));
				continue;
			}
			const operands: Array<number> = [];
			if (op === Op.Phi) operands.push(...passed.get(index)!);
			else
				forEachValueOperand(body, index, (value) =>
					operands.push(forward.get(value) ?? value),
				);
			const [first, second] = operands;
			if (op === Op.Phi) {
				const isFirst = (value: number) =>
					value === first ||
					(isKnown(value) &&
						isKnown(first!) &&
						sameValue(known.get(value), known.get(first!)));
				if (operands.every(isFirst)) {
					forward.set(index, first!);
					continue;
				}
			} else if (op === Op.Jump) {
				// Its phis took what enters the loop for all they are.
				if (a <= block) return "size";
				reach(a);
				operands.forEach((value, at) => {
					const phi = body.blockStart[a]! + at;
					passed.set(phi, [...(passed.get(phi) ?? []), value]);
				});
				placed++;
				bytes += placedBytes(Op.Jump, false);
				continue;
			} else if (op === Op.Branch && isKnown(first!)) {
				reach(known.get(first!) ? body.b[index]! : body.c[index]!);
				placed++;
				bytes += placedBytes(Op.Jump, false);
				continue;
			} else if (op === Op.Branch) {
				const test = testedNumber(body, a);
				const found = test && new Set([...here, forward.get(test.value) ?? test.value]);
				reach(body.b[index]!, test?.answer === true ? found : here);
				reach(body.c[index]!, test?.answer === false ? found : here);
			} else if (testedNumber(body, index) !== undefined && isNumber(first!)) {
				known.set(index, testedNumber(body, index)!.answer);
				continue;
			} else if (folds(op) && operands.every(isKnown)) {
				known.set(
					index,
					second === undefined
						? foldUnary(op, known.get(first!), body.b[index], body.c[index])
						: foldBinary(op, known.get(first!), known.get(second)),
				);
				continue;
			} else if (isTableRead(body, index) && operands.every(isKnown)) {
				const found = moduleConstantAt(String(known.get(first!)), known.get(second!));
				if (found !== undefined) {
					known.set(index, found.value);
					continue;
				}
			}
			if (op === Op.Return) returns ||= !callsAgain(body, first!);
			placed++;
			if (op === Op.Branch && testedNumber(body, a) !== undefined) continue;
			operations += LEAVES_CODE[op]!;
			const isNumeric = operands.every(isNumber);
			bytes += placedBytes(op, isNumeric, operands.filter(isInteger).length);
			if (converts(op)) {
				if (!isNumeric) operations++;
				if (!isComparison(op) && (isNumeric || givesNumber(op, operands)))
					numeric.add(index);
			}
			if (
				(op === Op.StrictEq || op === Op.StrictNe) &&
				operands.some((value) => isKnown(value) && isUnit(known.get(value)))
			)
				for (const value of operands)
					if (body.op[value] === Op.GetElement && !split.has(value)) {
						split.add(value);
						placed++;
						operations++;
						bytes += operationBytes(Op.CodeUnit, false);
					}
			const named = placeOfName(op, a, body.c[index]!);
			if (named >= 0) operands.splice(named, 1);
			operands.forEach(read);
			if (operations > largest) return "size";
		}
	}
	return returns ? { operations: placed, bytes } : "no gain";
}

/** Whether an operation of a body makes the call that a copy replaces. */
function callsAgain({ op, a, callees }: CopyableBody, index: number): boolean {
	return op[index] === Op.Call && callees![a[index]!] === REPLACED_CALL;
}

/** Whether an operation with constant operands is a constant. */
function folds(op: number): boolean {
	return (
		isBinary(op) ||
		op === Op.Neg ||
		op === Op.Not ||
		op === Op.BitNot ||
		op === Op.ToNumber ||
		op === Op.ToString ||
		op === Op.IsNullish ||
		op === Op.TypeofIs
	);
}

/** Whether an operation looks a key up in constants, one of which it is for a constant key. */
function isTableRead(
	{ op, a }: { readonly op: ArrayLike<number>; readonly a: ArrayLike<number> },
	index: number,
): boolean {
	return op[index] === Op.Runtime && a[index] === TABLE_ELEMENT;
}

/**
 * Why a call at a place in a family can take no copy, whatever it calls: it runs once, since
 * it is in a module body and no loop repeats it, or it is on the way to a throw, which costs
 * far more than the call.
 */
export function refusedCopies(
	ir: FamilyIr,
	analysis: () => FamilyAnalysis,
): (at: number) => "no gain" | undefined {
	const runsOnce = ir.kind === "module" || ir.name === COMMONJS_WRAPPER;
	if (runsOnce && !hasLoop(ir)) return () => "no gain";
	let throwing: Uint8Array | undefined;
	return (at) => {
		const block = blockHolding(ir, at);
		throwing ??= blocksThatThrow(ir);
		return throwing[block] === 1 || (runsOnce && analysis().repeats[block] === 0)
			? "no gain"
			: undefined;
	};
}

/** Whether a handler of the family runs when the operation at a place throws. */
export function isProtected(ir: FamilyIr, at: number): boolean {
	return ir.op[ir.blockStart[blockHolding(ir, at) + 1]! - 1] === Op.Check;
}

/** The block of an operation. */
function blockHolding(ir: FamilyIr, index: number): number {
	let low = 0;
	let high = ir.blocks;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (ir.blockStart[middle + 1]! <= index) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** A name for each slot up to the last that a body reads. */
function slotsOf({ captures, op, a }: CopyableBody): Array<string> {
	if (captures === undefined) return [];
	const last = op.reduce((max, code, at) => {
		return code === Op.CaptureRead ? Math.max(max, a[at]!) : max;
	}, 0);
	return Array.from({ length: last + 1 }, (_, slot) => String(slot));
}

/** A body as SSA of its own. Its positions are its rows, plus one. */
export function readCopyBody(body: CopyableBody): FamilyIr {
	return familyIr(
		{
			name: "copy",
			kind: body.captures ? "closure" : "function",
			params: body.params,
			functionName: "",
			functionLength: 0,
			constructible: false,
			entry: 0,
			kept: keptByLiterals(body, body.inputs?.placements),
		},
		{
			length: body.op.length,
			op: Uint8Array.from(body.op),
			a: Int32Array.from(body.a),
			b: Int32Array.from(body.b),
			c: Int32Array.from(body.c),
			position: Int32Array.from(body.row),
			blocks: body.blockStart.length - 1,
			blockStart: Int32Array.from(body.blockStart),
			operands: Int32Array.from(body.operands),
			constants: Float64Array.from(body.constants, Number),
			callees: (body.callees ?? []).map((callee) =>
				typeof callee === "string" ? { kind: "symbol", symbol: callee } : callee,
			),
			bindings: slotsOf(body),
			closures: [],
			vectors: [],
			constantRefs: body.refs ?? [],
			names: body.names,
			literals: body.literals,
		},
	);
}

const NO_FIELDS: CopiedFields = { given: new Map(), left: [] };

/**
 * The body of a copy without the branches that its constant arguments decide, and with the
 * fields of the records that its caller does without. The values of those come in as
 * further parameters, and each return gives those that the caller goes on with after its
 * own value. It gets its walk here, before it is in place, so that its caller doesn't need
 * another one, and what that looks at again counts as the caller's. A record that the walk
 * can't take apart is made here, and nothing else changes.
 */
function specialized(
	{ body, constants, numbers, passed }: Copy,
	{ given, left }: CopiedFields,
	revisits: OptionalRevisits,
): FamilyIr {
	const ir = readCopyBody(body);
	const vector = body.arguments;
	if (
		constants.size === 0 &&
		numbers === 0 &&
		given.size === 0 &&
		left.length === 0 &&
		vector === undefined
	)
		return ir;
	const graph = toGraph(ir);
	const operation = (op: number, a: number, b = 0, c = 0) => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(0);
		return graph.op.push(op) - 1;
	};
	if (numbers !== 0)
		for (let index = 0; index < ir.length; index++) {
			const test = testedNumber(ir, index);
			if (test === undefined || ir.op[test.value] !== Op.Param) continue;
			if ((numbers & (1 << ir.a[test.value]!)) === 0) continue;
			graph.op[index] = Op.Boolean;
			graph.a[index] = Number(test.answer);
		}
	const received: Array<number> = [];
	const records = new Map<number, number>();
	// A sloppy function converts its receiver before it names its parameters.
	for (let index = 0; index < ir.blockStart[1]!; index++)
		if (ir.op[index] === Op.Param) records.set(ir.a[index]!, index);
	for (const [parameter, fields] of given) {
		const names = [...fields.keys()];
		const values = names.map(() => {
			const value = operation(Op.Param, body.params + received.length);
			received.push(value);
			return value;
		});
		const record = records.get(parameter);
		if (record === undefined) continue;
		const iterated = body.records?.parameters[parameter]?.names.includes(ITERATED);
		makeRecord(graph, record, { names, ...(iterated ? { iterated } : {}) }, values);
	}
	const forward = new Forwarding();
	const length = Math.max(0, passed - (vector?.base ?? 0));
	for (const [index, argument] of vector?.reads ?? []) {
		if (argument === null) {
			graph.op[index] = Op.Number;
			graph.a[index] = graph.constants.push(length) - 1;
			continue;
		}
		let parameter = records.get(argument);
		if (parameter === undefined) {
			parameter = operation(Op.Param, argument);
			records.set(argument, parameter);
			received.push(parameter);
		}
		// What the call doesn't pass is only read behind branches that its count decides.
		forward.set(index, parameter);
	}
	for (const [parameter, index] of records) {
		const constant = constants.get(parameter);
		if (constant === undefined) continue;
		const [op, value] = constant;
		graph.op[index] = op;
		graph.a[index] =
			op === Op.Number
				? graph.constants.push(Number(value)) - 1
				: op === Op.String
					? graph.names.push(String(value)) - 1
					: Number(value);
	}
	graph.blocks[0] = [...received, ...graph.blocks[0]!];
	if (vector !== undefined) {
		const gone = new Set(vector.made);
		for (const [index, argument] of vector.reads) if (argument !== null) gone.add(index);
		for (const [at, block] of graph.blocks.entries())
			graph.blocks[at] = block.filter((index) => !gone.has(index));
	}
	if (left.length > 0)
		for (const block of graph.blocks) {
			const end = block.pop()!;
			if (graph.op[end] === Op.Return) {
				const returned = graph.a[end]!;
				const values = left.map(({ parameter, name }) => {
					const record = parameter === undefined ? returned : records.get(parameter)!;
					const [op, key] = readOf(graph, name);
					return operation(op, record, key);
				});
				block.push(...values);
				// Nothing reads a record that the caller has the fields of.
				if (left.some(({ parameter }) => parameter === undefined))
					graph.a[end] = values[0]!;
				graph.b[end] = graph.operands.length;
				graph.c[end] = values.length;
				graph.operands.push(...values);
			}
			block.push(end);
		}
	return optimize(compact(graph, forward.find), { revisits });
}

/** The position of a copied operation that never reports one. */
const NOWHERE = 2 ** 31 - 1;

/** A position of a copy, by its place among those of the family. */
interface CopiedPosition {
	readonly symbol: string;
	readonly line: number;
	readonly column: number;
	/** The position of the call it replaced. */
	readonly call: number;
	/** Whether that call is a `new`. */
	readonly constructs: boolean;
}

/** A family with the bodies of its callees in place, and what its copies report. */
export interface CopiedFamily {
	readonly ir: FamilyIr;
	readonly positions: ReadonlyArray<CopiedPosition>;
	/**
	 * Whether a body reads what its caller has put in an environment, which it now has without
	 * that. Nothing else may need the environment, nor the objects in it.
	 */
	readonly readsOwn: boolean;
	/** What the calls in its last copies reach, by position. */
	readonly within: ReadonlyMap<number, ResolvedTargets>;
}

/** The records that go into chosen copies or come out of them, as `takeApart` asks for them. */
export function copiedRecords(
	ir: FamilyIr,
	copies: ReadonlyMap<number, Copy>,
): { readonly copied: ReadonlyMap<number, RecordUse>; readonly passed: Set<number> } {
	const copied = new Map<number, RecordUse>();
	const passed = new Set<number>();
	const hasLiterals = copies.size > 0 && ir.op.some(isLiteral);
	for (const [call, { body, guarded }] of copies) {
		// The call that a miss makes needs the object.
		if (body.records === undefined || guarded) continue;
		// A handler has to find in it what the body had written when it threw.
		const writes = body.records.parameters.some(
			(use) => use !== null && use.written.length > 0,
		);
		if (writes && isProtected(ir, call)) continue;
		copied.set(call, body.records);
		if (body.records.returns !== undefined) passed.add(call);
		const first = firstArgument(ir, call);
		const end = argumentsEnd(ir, call);
		for (const [parameter, use] of body.records.parameters.entries()) {
			if (first + parameter >= end) break;
			const value = ir.operands[first + parameter]!;
			const isRecord = isLiteral(ir.op[value]!) || ir.op[value] === Op.Phi;
			if (use !== null && hasLiterals && isRecord) passed.add(value);
		}
	}
	return { copied, passed };
}

/**
 * Puts each chosen body in the place of its call, once `edit` has left out the records that
 * the family does without. `unlinked` is the family that the copies were chosen in, where a
 * call still names the function that it loaded. The call that stays is the one of `ir`.
 */
export function copyBodies(
	ir: FamilyIr,
	unlinked: FamilyIr,
	calls: PlacedCalls,
	edit: RecordEdit | undefined,
	revisits: OptionalRevisits,
): CopiedFamily {
	const { made } = calls;
	const outer = new BodyCopier(ir, unlinked, calls, edit, revisits);
	const copied = outer.run();
	const copies = copiesWithin(copied, made);
	if (copies.size === 0) return outer.familyOf(copied);
	const placed = { ...NO_PLACED_CALLS, copies };
	const further = copyFurther(outer.familyOf(copied), copied, placed, revisits);
	return { ...further, within: new Map([...outer.within, ...further.within]) };
}

/** Puts bodies in the place of calls that the copies of a family make. */
export function copyFurther(
	{ ir, positions, readsOwn }: CopiedFamily,
	unlinked: FamilyIr,
	calls: PlacedCalls,
	revisits: OptionalRevisits,
): CopiedFamily {
	const inner = new BodyCopier(ir, unlinked, calls, undefined, revisits);
	inner.positions.push(...positions);
	inner.readsOwn = readsOwn;
	return inner.familyOf(inner.run());
}

/** The calls in the copies of a family that run a function which it makes and has the body of. */
function copiesWithin(
	ir: FamilyIr,
	made: PlacedCalls["made"],
): ReadonlyMap<number, Copy> {
	const copies = new Map<number, Copy>();
	if (made.size === 0) return copies;
	for (let call = 0; call < ir.length; call++) {
		const loaded = ir.a[call]!;
		if (ir.op[call] !== Op.CallValue || ir.position[call]! < COPIED_POSITIONS) continue;
		if (ir.op[loaded] !== Op.Closure) continue;
		const { symbol, copy } = made.get(ir.closures[ir.a[loaded]!]!) ?? {};
		if (symbol === undefined || copy === undefined) continue;
		copies.set(call, {
			symbol,
			body: copy,
			guarded: false,
			constants: new Map(),
			numbers: 0,
			expected: 0,
			passed: ir.c[call]!,
		});
	}
	return copies;
}

/** A call whose place a copy takes, in terms of the family that gets it. */
interface ReplacedCall {
	readonly call: number;
	readonly position: number;
	readonly isMethod: boolean;
	readonly constructs: boolean;
	/** The function that it calls. */
	readonly loaded: number;
	/** Whether the copy has to load that itself, for a read that may run a getter. */
	readonly loads: boolean;
	readonly receiver: number;
	readonly passed: ReadonlyArray<number>;
	/** What stands for a parameter that nothing is passed for. */
	readonly missing: number;
	readonly fields: CopiedFields;
	/** The values of the fields in `fields.given`, which a copy reads behind its parameters. */
	readonly received: ReadonlyArray<number>;
}

class BodyCopier {
	readonly positions: Array<CopiedPosition> = [];
	readonly #ir: FamilyIr;
	readonly #unlinked: FamilyIr;
	readonly #writer: GraphWriter;
	readonly #graph: Graph;
	readonly #calls: PlacedCalls;
	readonly #revisits: OptionalRevisits;
	readonly #canPassEnvironment: boolean;
	readonly #forward = new Forwarding();
	readonly #fields: ReadonlyMap<number, CopiedFields> | undefined;
	/** The copies that differ in nothing, laid out once. */
	readonly #bodies = new Map<string, FamilyIr>();
	#captured: ReadonlyMap<number, ReadonlyMap<string, number | undefined>> | undefined;
	#read: Uint8Array | undefined;
	readsOwn = false;
	readonly within = new Map<number, ResolvedTargets>();

	constructor(
		ir: FamilyIr,
		unlinked: FamilyIr,
		calls: PlacedCalls,
		edit: RecordEdit | undefined,
		revisits: OptionalRevisits,
	) {
		this.#canPassEnvironment = canPassEnvironment(ir);
		this.#ir = ir;
		this.#unlinked = unlinked;
		this.#graph = toGraph(ir);
		this.#writer = new GraphWriter(this.#graph);
		this.#calls = calls;
		this.#revisits = revisits;
		this.#fields = edit?.(this.#graph, this.#forward);
	}

	familyOf(ir: FamilyIr): CopiedFamily {
		const { positions, readsOwn, within } = this;
		return { ir, positions, readsOwn, within };
	}

	run(): FamilyIr {
		const { blocks, edges } = this.#graph;
		/** Per block with a copy: the one that has its end now. */
		const ends = new Map<number, number>();
		for (let block = 0; block < this.#ir.blocks; block++) {
			const first = blocks[block]!.findIndex((index) => this.#isPlaced(index));
			if (first < 0) continue;
			const last = this.#copyInto(block, first);
			if (last !== block) ends.set(block, last);
		}
		// The phis of fields name the block that each value comes from.
		if (ends.size > 0)
			for (const entering of edges)
				for (const [at, { from, slot }] of entering.entries())
					entering[at] = { from: ends.get(from) ?? from, slot };
		return compact(this.#graph, this.#forward.find);
	}

	#isPlaced(index: number): boolean {
		const { copies, constructions, chains } = this.#calls;
		return (
			copies.has(index) ||
			constructions.has(index) ||
			(chains.get(index)?.steps.length ?? 0) > 0
		);
	}

	/** Replaces the calls of a block from its operation at `first` on. Returns the block it ends in. */
	#copyInto(block: number, first: number): number {
		const { op } = this.#ir;
		const { blocks } = this.#graph;
		const source = blocks[block]!;
		const isProtected = op[source.at(-1)!] === Op.Check;
		// A copy splits the block, and only its first part may read parameters. A constructor
		// with initializers reads its own behind their calls.
		const behind = source
			.splice(first)
			.sort(
				(left, right) => Number(op[right] === Op.Param) - Number(op[left] === Op.Param),
			);
		source.push(...behind);
		blocks[block] = [];
		let last = block;
		for (const [at, index] of source.entries()) {
			if (!this.#isPlaced(index)) blocks[last]!.push(index);
			else if (isProtected) {
				const place = () => blocks[this.#place(index, block)]!;
				this.#writer.placeProtected(block, index, source.slice(at + 1), place);
				break;
			} else last = this.#place(index, last);
		}
		return last;
	}

	/** Puts what takes the place of a call at the end of `block`. Returns the block that goes on. */
	#place(call: number, block: number): number {
		const { copies, constructions, chains } = this.#calls;
		const replaced = this.#describe(call);
		const construction = constructions.get(call);
		if (construction !== undefined) return this.#construct(replaced, construction, block);
		const copy = copies.get(call);
		return this.#replace(replaced, copy ? [copy] : chains.get(call)!.steps, block);
	}

	/** Calls a constructor with its new object, or makes the call when the test for it fails. */
	#construct(
		replaced: ReplacedCall,
		{ symbol, traced, certain }: Construction,
		block: number,
	): number {
		const { blocks, callees, operands } = this.#graph;
		const { call, position, loaded, receiver, passed } = replaced;
		const [hit, miss, last] = [
			this.#writer.newBlock(),
			this.#writer.newBlock(),
			this.#writer.newBlock(),
		];
		this.#guard(
			replaced,
			{ symbol, ...(certain ? { certain: true as const } : {}) },
			blocks[block]!,
			hit,
			miss,
		);
		const callee =
			callees.push({
				kind: "symbol",
				symbol,
				certain: true,
				...(traced ? { constructs: true } : {}),
			}) - 1;
		const entered = this.#writer.operation(
			Op.GuardedCallMethod,
			position,
			callee,
			operands.length,
			passed.length + 2,
		);
		operands.push(loaded, receiver, ...passed);
		blocks[hit]!.push(receiver, entered, this.#writer.jump(last, position, [receiver]));
		const missed = this.#again(call, position, blocks[miss]!);
		blocks[miss]!.push(this.#writer.jump(last, position, [missed]));
		const result = this.#writer.operation(Op.Phi, position);
		this.#forward.set(call, result);
		blocks[last]!.push(result);
		return last;
	}

	/**
	 * Makes the call at the end of `block`. It is another operation there, so `call` can name
	 * the result, and gets a text of its own for the name that a failing `new` reports.
	 */
	#again(call: number, position: number, block: Array<number>): number {
		const { op, a, b, c } = this.#ir;
		const { operands } = this.#graph;
		let start = b[call]!;
		const name = isConstruct(this.#unlinked, call) ? operands[start + 1]! : -1;
		if (op[name] === Op.String) {
			const [callee, ...passed] = operands.slice(start, start + c[call]!);
			start = operands.length;
			const text = this.#writer.operation(Op.String, NOWHERE, a[name]);
			block.push(text);
			operands.push(callee!, text, ...passed.slice(1));
		}
		const again = this.#writer.operation(op[call]!, position, a[call], start, c[call]);
		block.push(again);
		return again;
	}

	#describe(call: number): ReplacedCall {
		const ir = this.#unlinked;
		const { operands } = this.#graph;
		const position = ir.position[call]!;
		const loads = isGetterRead(ir, call);
		const isMethod = loads || ir.op[call] === Op.CallMethod;
		const constructs = isConstruct(ir, call);
		const start = ir.b[call]!;
		const loaded = loads
			? this.#writer.operation(Op.SiteGetter, position, ir.a[call], start)
			: constructs
				? ir.operands[start]!
				: ir.a[call]!;
		const missing = this.#writer.operation(Op.Undefined, position);
		const receiver = constructs
			? this.#writer.operation(Op.Runtime, NOWHERE, NEW_RECEIVER, operands.length, 1)
			: this.#forward.find(
					loads ? ir.a[call]! : isMethod ? ir.operands[start]! : missing,
				);
		if (constructs) operands.push(loaded);
		const fields = this.#fields?.get(call) ?? NO_FIELDS;
		return {
			call,
			position,
			isMethod,
			constructs,
			loaded,
			loads,
			receiver,
			passed: Array.from(
				ir.operands.subarray(firstArgument(ir, call), argumentsEnd(ir, call)),
			),
			missing,
			fields,
			received: [...fields.given.values()].flatMap((values) => [...values.values()]),
		};
	}

	/**
	 * Has a call go through `steps`, at the end of `block`. Returns the block that goes on after
	 * them.
	 */
	#replace(
		replaced: ReplacedCall,
		steps: ReadonlyArray<Copy | SplitCall | CallTarget>,
		block: number,
	): number {
		const graph = this.#graph;
		const { call, position, constructs, missing, receiver, fields } = replaced;
		const returned: Array<Returned> = [];
		/** The block that makes the call, for the functions and the paths that no copy has. */
		let calls: number | undefined;
		let body = graph.blocks[block]!;
		let isPlain = true;
		let hasMissing = false;
		if (replaced.loads) body.push(replaced.loaded);
		for (const [at, step] of steps.entries()) {
			const callee = "body" in step ? this.#bodyOf(step, fields) : undefined;
			if (
				callee &&
				!hasMissing &&
				"body" in step &&
				readsMissing(callee, step.body.params, replaced)
			) {
				body.push(missing);
				hasMissing = true;
			}
			let miss: number | undefined;
			if (!("body" in step || "split" in step) || step.guarded) {
				const hit = this.#writer.newBlock();
				miss =
					at === steps.length - 1
						? (calls ??= this.#writer.newBlock())
						: this.#writer.newBlock();
				this.#guard(replaced, step, body, hit, miss);
				body = graph.blocks[hit]!;
				if ("body" in step) body = this.#requireNumbers(replaced, step, body, miss);
			}
			isPlain &&=
				miss === undefined &&
				("split" in step ? step.split.partial !== true : callee?.blocks === 1);
			if (constructs) {
				if ("body" in step) this.#keepSlots(step, replaced, body);
				body.push(receiver);
			}
			if ("split" in step) returned.push(...this.#callSplit(replaced, step, body));
			else if ("body" in step) {
				const leave = () => (calls ??= this.#writer.newBlock());
				returned.push(...this.#placeBody(replaced, step, callee!, body, leave));
			} else
				returned.push({
					block: body,
					values: [this.#callDirectly(replaced, step, body)],
				});
			if (miss !== undefined) body = graph.blocks[miss]!;
		}
		const results = [call, ...fields.left.map(({ value }) => value)];
		const [only] = returned;
		if (isPlain && only !== undefined) {
			for (const [at, value] of results.entries())
				this.#forward.set(value, only.values[at]!);
			return block;
		}
		// A phi that nothing reads would still take a register on every way there.
		const isRead = this.#isRead(call);
		if (!isRead) results.shift();
		const last = this.#writer.newBlock();
		if (calls !== undefined) {
			const remaining = graph.blocks[calls]!;
			const missed = this.#again(call, position, remaining);
			returned.push({ block: remaining, values: [missed] });
		}
		for (const { block: from, values } of returned)
			from.push(this.#writer.jump(last, position, isRead ? values : values.slice(1)));
		for (const value of results) {
			const result = this.#writer.operation(Op.Phi, position);
			this.#forward.set(value, result);
			graph.blocks[last]!.push(result);
		}
		return last;
	}

	/** Whether the family reads what a call returns. */
	#isRead(call: number): boolean {
		if (this.#read === undefined) {
			const read = (this.#read = new Uint8Array(this.#ir.length));
			for (let index = 0; index < read.length; index++)
				forEachValueOperand(this.#ir, index, (value) => (read[value] = 1));
		}
		return this.#read[call] === 1;
	}

	/** Has the receiver that a copied constructor fills in keep the slots that its own does. */
	#keepSlots(
		{ body: { inputs } }: Copy,
		{ receiver, loaded }: ReplacedCall,
		body: Array<number>,
	): void {
		const names = keptByInstances(inputs?.placements);
		if (names === undefined) return;
		const { b, c, names: texts, operands } = this.#graph;
		const text = this.#writer.operation(Op.String, NOWHERE, texts.push(names) - 1);
		body.push(text);
		b[receiver] = operands.length;
		c[receiver] = operands.push(loaded, text) - b[receiver];
	}

	/** Calls `target` at the end of `body`, where the call is known to reach it. */
	#callDirectly(
		{ position, isMethod, loaded, receiver, passed }: ReplacedCall,
		target: CallTarget,
		body: Array<number>,
	): number {
		const { callees, operands } = this.#graph;
		const callee = entryOf(callees, directCallee(target, true, true));
		const first = operands.length;
		operands.push(loaded, ...(isMethod ? [receiver] : []), ...passed);
		const called = this.#writer.operation(
			isMethod ? Op.GuardedCallMethod : Op.GuardedCallValue,
			position,
			callee,
			first,
			operands.length - first,
		);
		body.push(called);
		return called;
	}

	/** Calls the entry for fields at the end of `body`, and makes the object when it gets them. */
	#callSplit(
		replaced: ReplacedCall,
		{ split: { symbol, fields, whole, partial, signature, takes = [] } }: SplitCall,
		body: Array<number>,
	): Array<Returned> {
		const { call, position, isMethod, loaded, receiver, passed } = replaced;
		const ir = this.#unlinked;
		const { blocks, callees, operands } = this.#graph;
		const isNamed = ir.op[call] === Op.Call;
		const environment =
			!isNamed && this.#canPassEnvironment && passesEnvironment(ir, loaded);
		const kinds = [...fields.map(([, each]) => each), ...(partial ? [Type.boolean] : [])];
		const callee = entryOf(callees, {
			kind: "symbol",
			symbol,
			...(isNamed ? {} : { certain: true as const }),
			...(environment ? { environment } : {}),
			...(kinds.length === 0
				? { returns: signature?.returns ?? ANY }
				: { returns: kinds[0]!, fields: kinds }),
			...(signature === undefined ? {} : { entry: { symbol, signature } }),
		});
		const missing = this.#writer.operation(Op.Undefined, position);
		const given = passedTo(passed.length, takes).map(([parameter, field]) =>
			field === undefined
				? passed[parameter]!
				: (this.#fieldOf(passed[parameter]!, field) ?? missing),
		);
		if (given.includes(missing)) body.push(missing);
		const first = operands.length;
		if (!isNamed) operands.push(environment ? ir.b[loaded]! : loaded);
		if (isMethod) operands.push(receiver);
		operands.push(...given);
		const called = this.#writer.operation(
			isNamed ? Op.Call : isMethod ? Op.GuardedCallMethod : Op.GuardedCallValue,
			position,
			callee,
			first,
			operands.length - first,
		);
		if (kinds.length === 0) {
			body.push(called);
			return [{ block: body, values: [called] }];
		}
		const results = kinds.map((_, at) =>
			at === 0 ? called : this.#writer.operation(Op.Element, position, called, at),
		);
		body.push(...results);
		let made = body;
		const returned: Array<Returned> = [];
		if (partial) {
			const [hit, miss] = [this.#writer.newBlock(), this.#writer.newBlock()];
			body.push(this.#writer.operation(Op.Branch, position, results.at(-1), hit, miss));
			made = blocks[hit]!;
			returned.push({ block: blocks[miss]!, values: [called] });
		}
		const record = madeOf(whole!);
		const object = this.#writer.operation(Op.Object, position);
		makeRecord(
			this.#graph,
			object,
			record,
			record.names.map((name) => results[fields.findIndex(([field]) => field === name)]!),
		);
		made.push(object);
		return [{ block: made, values: [object] }, ...returned];
	}

	/** What a literal of the family holds under a name, or undefined for one that it lacks. */
	#fieldOf(literal: number, name: string): number | undefined {
		const ir = this.#unlinked;
		const at = literalNames(ir, literal)!.indexOf(name);
		return at < 0 ? undefined : ir.operands[ir.b[literal]! + at]!;
	}

	#bodyOf(copy: Copy, fields: CopiedFields): FamilyIr {
		const key = JSON.stringify([
			copy.symbol,
			copy.body.arguments === undefined ? 0 : copy.passed,
			[...copy.constants],
			copy.numbers,
			Array.from(fields.given, ([parameter, values]) => [parameter, ...values.keys()]),
			fields.left.map(({ parameter = -1, name }) => [parameter, name]),
		]);
		let callee = this.#bodies.get(key);
		if (callee === undefined)
			this.#bodies.set(key, (callee = specialized(copy, fields, this.#revisits)));
		return callee;
	}

	/** Ends `body` with the test whether the call reaches the function of `symbol`. */
	#guard(
		{ position, loaded, constructs }: ReplacedCall,
		{
			symbol,
			own,
			certain,
			settling,
		}: Pick<Copy, "symbol" | "own" | "certain" | "settling">,
		body: Array<number>,
		hit: number,
		miss: number,
	): void {
		const entry =
			this.#graph.callees.push({ kind: "symbol", symbol, ...(own ? { own } : {}) }) - 1;
		const test = this.#writer.operation(
			Op.IsCallee,
			position,
			entry,
			loaded,
			!constructs
				? CalleeTest.calls
				: settling
					? CalleeTest.settling
					: certain
						? CalleeTest.settled
						: CalleeTest.constructs,
		);
		body.push(test, this.#writer.operation(Op.Branch, position, test, hit, miss));
	}

	/** Goes to `miss` from `body` when a parameter that the copy takes for a Number is none. */
	#requireNumbers(
		{ position, passed }: ReplacedCall,
		{ expected }: Copy,
		body: Array<number>,
		miss: number,
	): Array<number> {
		for (const [at, value] of passed.entries()) {
			if ((expected & (1 << at)) === 0) continue;
			const test = this.#writer.operation(Op.TypeofIs, position, value, TYPEOF_NUMBER);
			const next = this.#writer.newBlock();
			body.push(test, this.#writer.operation(Op.Branch, position, test, next, miss));
			body = this.#graph.blocks[next]!;
		}
		return body;
	}

	#placeBody(
		replaced: ReplacedCall,
		{ symbol, body: { params, placed = [], positions: rows, runs, within = [] } }: Copy,
		callee: FamilyIr,
		body: Array<number>,
		leave: () => number,
	): Array<Returned> {
		const { position, constructs, loaded, missing, passed, received, receiver } =
			replaced;
		const { find } = this.#forward;
		// Where the positions of this copy start among those of the family.
		const reported = COPIED_POSITIONS + this.positions.length;
		for (let at = 0; at < rows.length; at += 2) {
			const inner = placed.find(({ row }) => 2 * row === at);
			this.positions.push({
				symbol: inner?.symbol ?? symbol,
				line: rows[at]!,
				column: rows[at + 1]!,
				call: inner === undefined ? position : reported + inner.caller,
				constructs: inner === undefined && constructs,
			});
		}
		for (const [row, reached] of within) this.within.set(reported + row - 1, reached);
		const base = this.#graph.op.length;
		const returned = placeBody(this.#graph, callee, body, {
			receiver,
			argument: (at) =>
				find(at < params ? (passed[at] ?? missing) : received[at - params]!),
			position: (row) => (row === 0 ? NOWHERE : reported + row - 1),
			newBlock: () => this.#writer.newBlock(),
			operation: (op, at) => this.#writer.operation(op, at),
			forward: this.#forward,
			closure: loaded,
			holds: (slot) => this.#heldBy(loaded, slot),
			constructs,
			leave,
		});
		if (runs !== undefined) this.#runPassed(callee, base, replaced.call, runs);
		return returned;
	}

	/**
	 * What a function that the family makes captured in a slot. The family fills a vector where
	 * it makes that, so all but a function that captures itself has its values by then.
	 */
	#heldBy(closure: number, slot: number): number | undefined {
		const { op, a, b, vectors } = this.#ir;
		if (op[closure] !== Op.Closure) return undefined;
		const vector = b[closure]!;
		const binding = vectors[a[vector]!]![slot]!;
		const store = this.#stores().get(vector)?.get(binding);
		if (store === undefined || store > closure) return undefined;
		this.readsOwn = true;
		return b[store];
	}

	/** Per vector: the one store of each binding, for those in the block that makes it. */
	#stores(): ReadonlyMap<number, ReadonlyMap<string, number | undefined>> {
		if (this.#captured !== undefined) return this.#captured;
		const { op, a, c, blocks, blockStart, bindings } = this.#ir;
		const stores = new Map<number, Map<string, number | undefined>>();
		for (let block = 0; block < blocks; block++)
			for (let at = blockStart[block]!; at < blockStart[block + 1]!; at++) {
				if (op[at] === Op.Captures) stores.set(at, new Map());
				if (op[at] !== Op.CaptureStore) continue;
				const [vector, binding] = [c[at]!, bindings[a[at]!]!];
				const filled = stores.get(vector);
				const isOnly = vector >= blockStart[block]! && !filled?.has(binding);
				filled?.set(binding, isOnly ? at : undefined);
			}
		return (this.#captured = stores);
	}

	/**
	 * Has a copy from `base` on call the functions that its caller makes for it by name, with
	 * their environment. Only a path that needs one of them as an object still makes that.
	 */
	#runPassed(callee: FamilyIr, base: number, replaced: number, runs: ParameterSet): void {
		if (!this.#canPassEnvironment) return;
		const { op, a, b, c, callees, operands } = this.#graph;
		const ir = this.#unlinked;
		const passed = functionsRun(ir, replaced, runs);
		for (let index = 0; index < callee.length; index++) {
			const closure = passed.get(parameterRun(callee, index) ?? -1);
			if (closure === undefined) continue;
			const target = this.#calls.made.get(ir.closures[ir.a[closure]!]!);
			// `copiesWithin` looks for the ones with a body.
			if (target === undefined || target.copy !== undefined) continue;
			const call = base + index;
			const start = b[call]!;
			const given = operands.slice(start, start + c[call]!);
			op[call] = Op.GuardedCallValue;
			const named = { ...directCallee(target, true, true), environment: true as const };
			a[call] = entryOf(callees, named);
			b[call] = operands.length;
			c[call] = operands.push(ir.b[closure]!, ...given) - b[call];
		}
	}
}

/**
 * Whether a call of a family can pass the environment of a function in its place. A function
 * outlives a suspension between its making and the call, but its environment doesn't.
 */
export function canPassEnvironment(ir: FamilyIr): boolean {
	return lacksFamilyFlag(ir, FamilyFlag.await) && lacksFamilyFlag(ir, FamilyFlag.suspend);
}

/** Whether a closure is only called, so that nothing makes its function object. */
export function passesEnvironment({ op, c }: FamilyIr, loaded: number): boolean {
	return op[loaded] === Op.Closure && c[loaded] === ClosureCall.environment;
}

/**
 * What a call names to reach `target`. `certain` says that it can reach nothing else, and
 * `gives` that the family counts on what the target returns.
 */
export function directCallee(
	{ symbol, direct, own, result, entry, version }: CallTarget,
	certain: boolean,
	gives: boolean,
): CalleeRef {
	const numeric = numericEntry(entry);
	const returned = returnedBy({ result, entry });
	return {
		kind: "symbol",
		symbol,
		...(version === undefined ? {} : { version }),
		...(direct === undefined ? {} : { direct }),
		...(own ? { own } : {}),
		...(gives && returned !== undefined ? { returns: returned.kinds } : {}),
		...(returned?.view === undefined ? {} : { view: returned.view }),
		...(certain ? { certain } : {}),
		...(numeric === undefined ? {} : { entry: numeric }),
	};
}

/** What a call that names `target` gets when it reaches that. */
export function returnedBy({
	entry,
	result,
}: Pick<CallTarget, "entry" | "result">): ResultFact | undefined {
	return givesNumber(entry) ? { kinds: Type.number } : result;
}

/**
 * Whether the function itself also gives a Number for the arguments of a call that its entry
 * suits, whatever other calls return.
 */
export function givesNumber(entry: CallTarget["entry"]): boolean {
	return numericEntry(entry)?.signature.returns === Type.number;
}

/**
 * The entry of a target that a call can name with its arguments as they are, and that returns
 * what the function does. What one for the fields of a record gives rests on those, and a call
 * that has to pass the object can find anything in them. One that gives fields returns the
 * first of those, where the function returns the object.
 */
function numericEntry(
	entry: CallTarget["entry"],
): { readonly symbol: string; readonly signature: Signature } | undefined {
	return entry?.signature !== undefined &&
		entry.fields.length === 0 &&
		entry.takes === undefined
		? { symbol: entry.symbol, signature: entry.signature }
		: undefined;
}

/** Whether a body reads a receiver or one of its `params` parameters that the call doesn't pass. */
function readsMissing(
	callee: FamilyIr,
	params: number,
	{ isMethod, constructs, passed }: ReplacedCall,
): boolean {
	return callee.op.some((op, at) => {
		if (op === Op.This) return !isMethod && !constructs;
		const parameter = callee.a[at]!;
		return op === Op.Param && parameter >= passed.length && parameter < params;
	});
}

/**
 * Where a copy ends: the block, still without its last operation, and what it returns,
 * followed by the fields that it leaves.
 */
export interface Returned {
	readonly block: Array<number>;
	readonly values: ReadonlyArray<number>;
}

/**
 * Adds the operations of `callee` to a graph, its first block at the end of `body`, with
 * the receiver and arguments of the call in place of its own. A callee of the same module
 * may also name other functions and constants, and read what its maker published.
 */
export function placeBody(
	graph: Graph,
	callee: FamilyIr,
	body: Array<number>,
	into: {
		readonly receiver: number;
		readonly argument: (at: number) => number;
		/** What a read of a captured binding gives, or the function to read it from. */
		readonly captured?: (binding: string) => number;
		readonly closure?: number;
		/** The value that this function has in a slot of what it captured, where that is known. */
		readonly holds?: (slot: number) => number | undefined;
		/** What a position of the callee becomes. */
		readonly position: (position: number) => number;
		readonly newBlock: () => number;
		readonly operation: (op: number, position: number) => number;
		readonly forward: Forwarding;
		/** Whether the receiver is what the call gives. */
		readonly constructs?: boolean;
		/** The block that makes the call which the callee replaces. */
		readonly leave?: () => number;
	},
): Array<Returned> {
	const returned: Array<Returned> = [];
	const base = graph.op.length;
	const operands = graph.operands.length;
	for (const value of callee.operands) graph.operands.push(base + value);
	const tables = {
		constants: graph.constants.length,
		names: graph.names.length,
		literals: graph.literals.length,
	};
	for (const constant of callee.constants) graph.constants.push(constant);
	for (const name of callee.names) graph.names.push(name);
	for (const literal of callee.literals) graph.literals.push(literal);
	if (callee.kept !== undefined) {
		graph.kept ??= new Map();
		for (const [literal, names] of callee.kept)
			graph.kept.set(tables.literals + literal, names);
	}
	const { leave } = into;
	const leaves = (index: number) => leave !== undefined && isReplacedCall(callee, index);
	const blocks = Array.from({ length: callee.blocks }, (_, block) => {
		if (block === 0) return -1;
		return leaves(callee.blockStart[block]!) ? leave!() : into.newBlock();
	});
	for (let block = 0; block < callee.blocks; block++) {
		const target = block === 0 ? body : graph.blocks[blocks[block]!]!;
		// What follows the replaced call only returns what that gives.
		let hasLeft = block > 0 && leaves(callee.blockStart[block]!);
		for (
			let index = callee.blockStart[block]!;
			index < callee.blockStart[block + 1]!;
			index++
		) {
			const op = callee.op[index]!;
			// Its place tells a value of the callee, so one that goes nowhere takes one too.
			const value = into.operation(op, into.position(callee.position[index]!));
			if (hasLeft) continue;
			if (leaves(index)) {
				hasLeft = true;
				graph.op[value] = Op.Jump;
				graph.a[value] = leave!();
				target.push(value);
				continue;
			}
			const columns = { a: callee.a[index]!, b: callee.b[index]!, c: callee.c[index]! };
			switch (op) {
				case Op.Param:
					into.forward.set(value, into.argument(columns.a));
					continue;
				case Op.This:
					into.forward.set(value, into.receiver);
					continue;
				case Op.CaptureRead: {
					const held =
						into.closure === undefined
							? into.captured!(callee.bindings[columns.a]!)
							: into.holds?.(columns.b);
					if (held !== undefined) {
						into.forward.set(value, held);
						continue;
					}
					graph.op[value] = Op.ClosureRead;
					columns.a = into.closure!;
					break;
				}
				case Op.Return:
					returned.push({
						block: target,
						values: [
							into.constructs ? into.receiver : base + columns.a,
							...Array.from(
								callee.operands.subarray(columns.b, columns.b + columns.c),
								(returns) => base + returns,
							),
						],
					});
					continue;
				case Op.Jump:
					columns.a = blocks[columns.a]!;
					columns.b += operands;
					break;
				case Op.Branch:
					columns.a += base;
					columns.b = blocks[columns.b]!;
					columns.c = blocks[columns.c]!;
					break;
				case Op.Check:
					columns.b = blocks[columns.b]!;
					columns.c = blocks[columns.c]!;
					break;
				default: {
					forEachValueOperand(callee, index, (_, slot) => {
						if (typeof slot === "string") columns[slot] += base;
					});
					if (hasOperandList(op)) columns.b += operands;
					if (namesCallee(op))
						columns.a = entryOf(graph.callees, callee.callees[columns.a]!);
					else if (op === Op.ConstantRead)
						columns.a = entryOf(graph.constantRefs, callee.constantRefs[columns.a]!);
					const table = tableOf(op);
					if (table !== undefined && columns[table[0]] >= 0)
						columns[table[0]] += tables[table[1]];
				}
			}
			graph.a[value] = columns.a;
			graph.b[value] = columns.b;
			graph.c[value] = columns.c;
			target.push(value);
		}
	}
	return returned;
}

/** Where a table that holds each entry once has an equal one, after adding it if it had none. */
function entryOf<Entry extends object>(table: Array<Entry>, entry: Entry): number {
	let known = knownEntries.get(table);
	if (known === undefined) knownEntries.set(table, (known = { read: 0, at: new Map() }));
	// Others add entries of their own.
	for (; known.read < table.length; known.read++) {
		const text = JSON.stringify(table[known.read]);
		if (!known.at.has(text)) known.at.set(text, known.read);
	}
	return known.at.get(JSON.stringify(entry)) ?? table.push(entry) - 1;
}

const knownEntries = new WeakMap<
	ReadonlyArray<object>,
	{ read: number; readonly at: Map<string, number> }
>();

/**
 * The position table of a family whose copies report `positions`. It keeps the rows that
 * no operation reports any more, since a private entry and its public function may differ
 * in those and have to have the same table.
 */
export function withCopiedPositions(
	table: PositionTable,
	positions: ReadonlyArray<CopiedPosition>,
): PositionTable {
	if (positions.length === 0) return table;
	const offsets = new Int32Array(table.offsets.length + positions.length);
	const rows = new Int32Array(table.rows.length + 2 * positions.length);
	const copied = table.copied?.slice() ?? [];
	offsets.set(table.offsets);
	rows.set(table.rows);
	for (let at = 0; at < positions.length; at++) {
		const { line, column, symbol, call, constructs } = positions[at]!;
		offsets[table.offsets.length + at] = COPIED_POSITIONS + at;
		rows[table.rows.length + 2 * at] = line;
		rows[table.rows.length + 2 * at + 1] = column;
		copied.push({
			symbol,
			caller:
				call < COPIED_POSITIONS
					? positionRow(table, call) + 1
					: table.offsets.length + call - COPIED_POSITIONS + 1,
			constructs,
		});
	}
	return { names: table.names, offsets, rows, copied };
}

/** The source offset a diagnostic about an operation names: the call, for one of another body. */
export function sourcePosition(
	position: number,
	positions: ReadonlyArray<CopiedPosition>,
	{ offsets, copied = [] }: PositionTable,
): number {
	let at = position;
	while (at >= COPIED_POSITIONS) at = positions[at - COPIED_POSITIONS]?.call ?? 0;
	while (at >= PLACED_POSITIONS) {
		const { caller } = copied[offsets.indexOf(at) - offsets.length + copied.length] ?? {};
		at = caller === undefined ? 0 : (offsets[caller - 1] ?? 0);
	}
	return at;
}
