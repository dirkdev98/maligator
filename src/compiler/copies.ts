import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import type { CallSites } from "./calls.ts";
import { converts, operationBytes } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import type { MemberReads } from "./constant-objects.ts";
import { recordUse } from "./demand.ts";
import type { RecordUse } from "./demand.ts";
import { isConstruct } from "./effects.ts";
import type { FamilyInputs, ResolvedCall } from "./facts.ts";
import { isLiteral, ITERATED } from "./fields.ts";
import {
	constantValue,
	foldBinary,
	foldTypeofIs,
	foldUnary,
	sameValue,
} from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import { GraphWriter } from "./graph-writer.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	compact,
	COPIED_POSITIONS,
	FamilyFlag,
	familyIr,
	fixedCount,
	forEachValueOperand,
	Forwarding,
	hasOperandList,
	isBinary,
	isComparison,
	isConstant,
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
	toGraph,
} from "./ir.ts";
import type {
	ConstantRef,
	FamilyIr,
	Graph,
	LiteralProperty,
	PositionTable,
} from "./ir.ts";
import { optimize } from "./optimize.ts";
import { makeRecord, readOf } from "./records.ts";
import type { CopiedFields, RecordEdit } from "./records.ts";
import { RUNTIME, runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { Fate } from "./value-answers.ts";
import { Type } from "./value-types.ts";

/**
 * Copies the body of a resolved callee to the place of a call. A copy saves what a direct
 * call costs, so only bodies that come down to a few operations are worth one: functions
 * that call nothing themselves, with what their arguments decide taken out. `copy` and
 * `copyOnce` of the `LimitsProfile` say how many.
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
	/** Whether it is short enough for a call in a loop, whatever that passes. */
	readonly short?: true;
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
	/** Whether `new` can take it too: it always returns nothing, so its receiver is the result. */
	readonly constructs?: true;
	/** The symbols of the functions it names, that of its module's body for a binding. */
	readonly callees?: ReadonlyArray<string>;
	/** The constants it reads, as its own module names them. */
	readonly refs?: ReadonlyArray<ConstantRef>;
	/** What it reads by name of objects that are the same in every run, as its module names them. */
	readonly members?: ReadonlyArray<MemberReads>;
	/**
	 * What its function gets for `refs` and `members`, which the resolution of a call adds.
	 * Until those are in place its size takes them for Numbers.
	 */
	readonly inputs?: BodyInputs;
	/** Whether it reads what its function captured, so a copy needs the function itself. */
	readonly captures?: true;
	/** Per row: lines after the origin's line, then the 1-based column. */
	readonly positions: ReadonlyArray<number>;
	/** The rows of other functions of its declaration, whose bodies run in it. */
	readonly placed?: ReadonlyArray<PlacedRow>;
	/** Left out when it uses no parameter as a record and returns none. */
	readonly records?: RecordUse;
	readonly arguments?: ArgumentReads;
}

/** What a body needs to know of its own module and those that one imports. */
export type BodyInputs = Partial<
	Pick<FamilyInputs, "calls" | "constants" | "moduleReads" | "objects">
>;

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
	/** The body calls or constructs something, which costs more than the call it sits in. */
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
	"templateConcat",
	"templateLength",
	"templatePart",
	"toNumeric",
]);

const NEW_RECEIVER = runtime("newReceiver");
const ASSIGN_CONTEXT = runtime("assignContext");
const ARGUMENTS_OBJECT = runtime("argumentsObject");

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
): CopyRejection | undefined {
	if (ir.async || ir.generator) return "suspension";
	if (ir.kind === "module" || ir.classConstructor === "derived") return "captures";
	// Only a `new` runs it, whose result would depend on what it returns.
	if (ir.classConstructor !== undefined && !returnsNothing(ir)) return "captures";
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		switch (op) {
			case Op.Call: {
				const callee = ir.callees[ir.a[index]!]!;
				return callee.kind === "local" && callee.family === ir.name
					? "recursion"
					: "call";
			}
			case Op.CallValue:
			case Op.CallMethod:
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				return "call";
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
	}
	return returnsJoinedRecord(ir) ? "no gain" : undefined;
}

function returnsNothing(ir: FamilyIr): boolean {
	return ir.op.every(
		(op, index) => op !== Op.Return || ir.op[ir.a[index]!] === Op.Undefined,
	);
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
	let operations = 0;
	let bytes = 0;
	let elements = 0;
	/** The strings that name an assigned binding, which only its error needs. */
	const names = new Set<number>();
	/** The cells that hold a constant object, which nothing reads once its members are known. */
	const objects = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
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
		operations += LEAVES_CODE[op]!;
		const named = placeOfName(op, a, ir.c[index]!);
		if (named >= 0) names.add(ir.operands[ir.b[index]! + named]!);
		let from: ParameterSet = NEVER;
		let numeric: ParameterSet = NEVER;
		if (op === Op.Param) from = numeric = 1 << a;
		else if (isConstant(op) || op === Op.String) from = 0;
		else if (op === Op.ConstantRead) from = numeric = 0;
		else if (
			isBinary(op) ||
			op === Op.Not ||
			op === Op.IsNullish ||
			op === Op.TypeofIs ||
			op === Op.TypeOf
		)
			from = joined(ir, index, computedFrom);
		if (converts(op)) {
			const needs = joined(ir, index, numberWith);
			const converting = placedBytes(op, false);
			if (needs === NEVER) operations++;
			else if (needs !== 0) conversions.push([needs, converting - placedBytes(op, true)]);
			if (!isComparison(op)) numeric = needs;
			bytes += needs === 0 ? placedBytes(op, true) : converting;
		} else if (index >= head) bytes += placedBytes(op, false);
		if (op === Op.GetElement) elements++;
		if (kindsByOperation(ir, index) === Type.number) numeric = 0;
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
		numberWith,
	};
}

/** Which operand of an operation is the name of a variable, which only its error needs, or -1. */
function placeOfName(op: number, a: number, count: number): number {
	if (op === Op.ModuleAssign) return 1;
	return op === Op.Runtime && (a === READ_CONTEXT || a === ASSIGN_CONTEXT)
		? count - 1
		: -1;
}

/** What an operation takes from its operands, all of which come before it. */
function joined(
	ir: FamilyIr,
	index: number,
	known: ReadonlyArray<ParameterSet>,
): ParameterSet {
	let all: ParameterSet = 0;
	forEachValueOperand(ir, index, (value) => (all = union(all, known[value]!)));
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

/** Which calls can take a copy of a body: all of them, or those that decide one of its branches. */
export type CopyTerms = "always" | ReadonlyArray<ParameterSet>;

export function copyTerms(body: CopyableBody | undefined): CopyTerms | undefined {
	return body?.short ? "always" : body?.decides;
}

/**
 * Whether a call can take a copy when some parameters get something else than a constant,
 * for all that can be told without the types of its caller. A call that can't doesn't
 * get the body as an input, so an edit that leaves it that way doesn't reach the caller.
 */
export function mayCopy(terms: CopyTerms, varying: ParameterSet): boolean {
	return terms === "always" || decidesBranch(terms, varying);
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

/**
 * The body a function offers its callers, or undefined when no call of it can gain by a
 * copy of at most `largest` operations. A parameter past the thirtieth has no bit, so such
 * a function offers nothing.
 */
export function copyableBody(
	ir: FamilyIr,
	positions: PositionTable,
	symbolOf: (family: string) => string,
	largest: number,
): CopyableBody | undefined {
	const keep = (reason: CopyRejection) => {
		observer?.body?.(symbolOf(ir.name), reason);
		return undefined;
	};
	if (ir.length > OFFERED_LENGTH || ir.params > OFFERED_PARAMS)
		return keep((observer && bodyRejection(ir)) ?? "size");
	const vector = argumentReads(ir);
	const rejection = bodyRejection(ir, vector);
	if (rejection !== undefined) return keep(rejection);
	const params = Math.max(
		ir.params,
		...(vector?.reads.map(([, argument]) => (argument ?? -1) + 1) ?? []),
	);
	if (params > OFFERED_PARAMS) return keep("arguments");
	const head = headOf(ir);
	const size = sizeOf(ir, head, vector, false);
	if (
		size.operations > SHORTENED * largest ||
		(size.operations > largest && size.decides.length === 0)
	)
		return keep("size");
	const rows = new Table<number>();
	const row: Array<number> = [];
	for (let index = 0; index < ir.length; index++) {
		if (!mayThrow(ir.op[index]!)) {
			row.push(0);
			continue;
		}
		const known = positionRow(positions, ir.position[index]!);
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
	observer?.body?.(symbolOf(ir.name), undefined);
	const records = recordUse(ir);
	// An argument that its object gives is another name for the parameter.
	const usesRecords =
		vector === undefined &&
		(records.returns !== undefined ||
			records.parameters.some((use) => use !== null && use.names.length > 0));
	const members = membersOf(ir);
	return {
		...size,
		...(usesRecords ? { records } : {}),
		...(vector === undefined ? {} : { arguments: vector }),
		params,
		...encode(ir, head, vector, symbolOf),
		row,
		...(size.operations <= largest ? { short: true as const } : {}),
		...(ir.constructible && returnsNothing(ir) ? { constructs: true as const } : {}),
		...(ir.op.includes(Op.CaptureRead) ? { captures: true as const } : {}),
		...(members.length === 0 ? {} : { members }),
		positions: rows.entries.flatMap((row) => [
			positions.rows[2 * row]!,
			positions.rows[2 * row + 1]!,
		]),
		...(placed.length === 0 ? {} : { placed }),
	};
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
	const callees = new Table<string>();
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

/** The symbol of the function that an operation of a body names. */
function symbolOfCallee(
	ir: FamilyIr,
	index: number,
	symbolOf: (family: string) => string,
): string {
	const callee = ir.callees[ir.a[index]!]!;
	if (callee.kind === "local") return symbolOf(callee.family);
	if (callee.kind === "symbol") return callee.symbol;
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
	const graph = toGraph(decode(body));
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
	return {
		...body,
		callees: undefined,
		refs: undefined,
		members: undefined,
		inputs: undefined,
		arguments: vector,
		...sizeOf(ir, head, vector, true),
		...encode(ir, head, vector, () => ""),
		row: Array.from(ir.position),
	};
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
interface Copy {
	readonly symbol: string;
	readonly body: CopyableBody;
	/** Whether code has to compare the function it loaded with the callee. */
	readonly guarded: boolean;
	/** The arguments that decide its branches. */
	readonly constants: Given["constants"];
	/** How many arguments the call passes. */
	readonly passed: number;
	/** The copy that a call takes when it reaches another function than this one. */
	readonly otherwise?: Copy;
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
): ReadonlyMap<number, Copy> {
	const copies = new Map<number, Copy>();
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
	/** What a call gets as copies: one, or one of each function that a method can be. */
	const candidates: Array<{
		readonly at: number;
		/** How many operations a copy may have there. */
		readonly most: number;
		readonly offers: ReadonlyArray<
			Pick<Copy, "symbol" | "body" | "guarded"> & { readonly given: Given }
		>;
	}> = [];
	const isRepeated = (at: number) =>
		isCallback || asked().repeats[blockHolding(ir, at)] === 1;
	const isNumber = (value: number) =>
		(kindsByOperation(ir, value) ?? asked().types[value]) === Type.number;
	for (const target of targets)
		for (const at of sites[target.request]!) {
			const { copy, symbol, alternatives = [] } = target;
			const refused =
				copy?.captures && ir.op[at] === Op.Call ? ("captures" as const) : refuses(at);
			if (copy === undefined || refused !== undefined) {
				report(at, symbol, refused);
				continue;
			}
			const guarded = isGuarded(target, at);
			const offers = [{ symbol, copy }, ...alternatives].map((offer) => ({
				symbol: offer.symbol,
				body: offer.copy,
				guarded,
				given: argumentsOf(ir, at, offer.copy, isNumber),
			}));
			const isLong = offers.some(
				({ body, given }) => operationsWith(body, given.numbers) > largest.once,
			);
			const most = isLong && isRepeated(at) ? largest.repeated : largest.once;
			candidates.push({ at, offers, most });
		}
	if (candidates.length === 0) {
		analysis?.handOver();
		return copies;
	}

	// The place of a call in its caller decides which copies are measured before the
	// revisits run out, so neither workers nor kept records can change the choice.
	candidates.sort((one, other) => one.at - other.at);
	const measured = new Map<string, ReturnType<typeof measure>>();
	const worth: Array<{ growth: Placed; at: number; copy: Copy }> = [];
	const placedOf = (
		at: number,
		symbol: string,
		body: CopyableBody,
		given: Given,
		most: number,
	): Placed | CopyRejection => {
		const { numbers, constants, passed } = given;
		const operations = operationsWith(body, numbers);
		if (operations <= most && body.arguments === undefined) {
			const comparesUnit = [...constants.values()].some((constant) =>
				isUnit(constantValue(...constant)),
			);
			return wholeBody(body, numbers, comparesUnit);
		}
		if (operations > most && !decidesBranch(body.decides, varyingArguments(ir, at)))
			return operations < operationsWith(body, 0) ? "size" : "no gain";
		const key = JSON.stringify([symbol, most, numbers, passed, [...constants]]);
		const left = measured.get(key) ?? measure(body, given, most, revisits);
		measured.set(key, left);
		return left;
	};
	const returnsRecord = new Set(
		candidates.flatMap(({ at, offers }) =>
			offers[0]!.body.records?.returns === undefined ? [] : [at],
		),
	);
	for (const { at, offers, most } of candidates) {
		let copy: Copy | undefined;
		const growth = { operations: 0, bytes: 0 };
		for (const { symbol, body, guarded, given } of offers.toReversed()) {
			const placed = placedOf(at, symbol, body, given, most);
			if (typeof placed === "string") {
				report(at, symbol, placed);
				copy = undefined;
				break;
			}
			const added = growthOf(ir, at, body, placed, guarded);
			growth.operations += added.operations;
			growth.bytes += added.bytes;
			const { constants, passed } = given;
			copy = {
				symbol,
				body,
				guarded,
				constants,
				passed,
				...(copy === undefined ? {} : { otherwise: copy }),
			};
		}
		if (copy === undefined) continue;
		if (
			growth.bytes > largest.convertingBytes &&
			offers.some(({ body, given }) => convertsAnything(body, given.numbers)) &&
			!isRepeated(at) &&
			!savesRecord(ir, at, copy, returnsRecord)
		) {
			report(at, copy.symbol, "no gain");
			continue;
		}
		worth.push({ growth, at, copy });
	}
	analysis?.handOver();
	if (worth.length === 0) return copies;
	const left = { ...limit };
	const total = (part: keyof Placed) =>
		worth.reduce((sum, { growth }) => sum + growth[part], 0);
	if (total("operations") > limit.operations || total("bytes") > limit.bytes) {
		// What a loop repeats goes first, and then the smallest.
		analysis = FamilyAnalysis.begin(ir, "calls", revisits);
		const { repeats, blockOf } = analysis;
		const repeated = (at: number) => repeats[blockOf[at]!]!;
		worth.sort(
			(one, other) =>
				repeated(other.at) - repeated(one.at) ||
				one.growth.operations - other.growth.operations ||
				one.at - other.at,
		);
		analysis.handOver();
	}
	for (const { growth, at, copy } of worth) {
		if (growth.operations > left.operations || growth.bytes > left.bytes) {
			report(at, copy.symbol, "budget");
			continue;
		}
		left.operations -= growth.operations;
		left.bytes -= growth.bytes;
		copies.set(at, copy);
		report(at, copy.symbol, "copied");
	}
	return copies;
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
	const passed = ir.operands.subarray(firstArgument(ir, call), ir.b[call]! + ir.c[call]!);
	return records.parameters.some((use, at) => {
		const value = passed[at];
		if (use === null || use.names.length === 0 || value === undefined) return false;
		return (
			isLiteral(ir.op[value]!) || ir.op[value] === Op.Phi || returnsRecord.has(value)
		);
	});
}

/** What a call passes that its callee's body can be measured with. */
interface Given {
	readonly numbers: ParameterSet;
	/** How many arguments it passes. */
	readonly passed: number;
	/** By parameter: the operation and column `a`, or the text or number it stands for. */
	readonly constants: ReadonlyMap<number, readonly [op: number, value: number | string]>;
}

/** Where the arguments of a call start among the operands. */
function firstArgument(ir: FamilyIr, call: number): number {
	const others = isConstruct(ir, call) ? 2 : ir.op[call] === Op.CallMethod ? 1 : 0;
	return ir.b[call]! + others;
}

function argumentsOf(
	ir: FamilyIr,
	call: number,
	{ params, converts, decides, arguments: vector }: CopyableBody,
	isNumber: (value: number) => boolean,
): Given {
	const start = firstArgument(ir, call);
	const end = ir.b[call]! + ir.c[call]!;
	let converted = converts.reduce((all, [needs]) => all | needs, 0);
	// Which of these a conversion reads can depend on how many there are.
	for (const [, argument] of vector?.reads ?? [])
		if (argument !== null) converted |= 1 << argument;
	const deciding = decides.reduce((all, needs) => all | needs, 0);
	const constants = new Map<number, readonly [number, number | string]>();
	let numbers = 0;
	for (let at = 0; at < params; at++) {
		const value = start + at < end ? ir.operands[start + at]! : undefined;
		const op = value === undefined ? Op.Undefined : ir.op[value]!;
		if (op === Op.Number) numbers |= 1 << at;
		if ((deciding & (1 << at)) !== 0) {
			if (op === Op.Number)
				constants.set(at, [op, numberText(ir.constants[ir.a[value!]!]!)]);
			else if (op === Op.String) constants.set(at, [op, ir.names[ir.a[value!]!]!]);
			else if (isConstant(op))
				constants.set(at, [op, value === undefined ? 0 : ir.a[value]!]);
		}
		if (value !== undefined && op !== Op.Number && (converted & (1 << at)) !== 0)
			if (isNumber(value)) numbers |= 1 << at;
	}
	return { numbers, constants, passed: end - start };
}

/**
 * The parameters that a call gives something else than a constant. No branch that one of
 * them decides goes from a copy in its place.
 */
export function varyingArguments(ir: FamilyIr, call: number): ParameterSet {
	const start = firstArgument(ir, call);
	const end = Math.min(ir.b[call]! + ir.c[call]!, start + OFFERED_PARAMS);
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

function placedBytes(op: number, numeric: boolean): number {
	return operationBytes(op === Op.Return ? Op.Jump : op, numeric);
}

/** What `copyBodies` adds to a family for what is placed of a body. */
function growthOf(
	ir: FamilyIr,
	call: number,
	{ params, head, op, blockStart }: CopyableBody,
	{ operations: placed, bytes }: Placed,
	guarded: boolean,
): Placed {
	const isMethod = ir.op[call] === Op.CallMethod;
	const constructs = isConstruct(ir, call);
	const lacks =
		ir.b[call]! + ir.c[call]! - firstArgument(ir, call) < params ||
		(!isMethod && !constructs && op.slice(0, head).includes(Op.This));
	// Whatever the call doesn't pass is one `undefined` in the caller.
	const missing = lacks ? 1 : 0;
	// The test, its branch, the jump after the call that a miss makes, and the join. The
	// call itself stays, and no longer has a test of its own.
	if (guarded) {
		const tested =
			bytes + operationBytes(Op.Branch, false) + operationBytes(Op.Jump, false);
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
	return {
		// The join takes the place of the call, and each return is a jump to it.
		operations:
			blockStart.length > 2 ? placed + missing : Math.max(0, placed + missing - 2),
		bytes: Math.max(0, bytes - operationBytes(ir.op[call]!, false)),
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
	{ numbers, constants, passed: count }: Given,
	largest: number,
	revisits: OptionalRevisits,
): Placed | "size" | "work" | "arguments" {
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
	const isNumber = (value: number) => {
		if (isKnown(value)) return typeof known.get(value) === "number";
		const needs = body.numberWith[value]!;
		return numeric.has(value) || (needs !== NEVER && (needs & ~numbers) === 0);
	};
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
	while (reached.size > 0) {
		const block = Math.min(...reached);
		reached.delete(block);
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
				reached.add(a);
				operands.forEach((value, at) => {
					const phi = body.blockStart[a]! + at;
					passed.set(phi, [...(passed.get(phi) ?? []), value]);
				});
				placed++;
				bytes += placedBytes(Op.Jump, false);
				continue;
			} else if (op === Op.Branch && isKnown(first!)) {
				reached.add(known.get(first!) ? body.b[index]! : body.c[index]!);
				placed++;
				bytes += placedBytes(Op.Jump, false);
				continue;
			} else if (op === Op.Branch) reached.add(body.b[index]!).add(body.c[index]!);
			else if (folds(op) && operands.every(isKnown)) {
				known.set(
					index,
					op === Op.TypeofIs
						? foldTypeofIs(known.get(first!), body.b[index]!, body.c[index]!)
						: second === undefined
							? foldUnary(op, known.get(first!))
							: foldBinary(op, known.get(first!), known.get(second)),
				);
				continue;
			}
			placed++;
			operations += LEAVES_CODE[op]!;
			const isNumeric = operands.every(isNumber);
			bytes += placedBytes(op, isNumeric);
			if (converts(op)) {
				if (!isNumeric) operations++;
				else if (!isComparison(op)) numeric.add(index);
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
	return { operations: placed, bytes };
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
	let throwing: Uint8Array | undefined;
	return (at) => {
		const block = blockHolding(ir, at);
		throwing ??= blocksThatThrow(ir);
		return throwing[block] === 1 || (runsOnce && analysis().repeats[block] === 0)
			? "no gain"
			: undefined;
	};
}

/** Per block: 1 when it can only end in a throw that no handler of the family takes. */
function blocksThatThrow({ op, a, b, c, blocks, blockStart }: FamilyIr): Uint8Array {
	const throwing = new Uint8Array(blocks);
	for (let block = blocks - 1; block >= 0; block--) {
		const last = blockStart[block + 1]! - 1;
		switch (op[last]) {
			case Op.Throw:
				throwing[block] = 1;
				break;
			case Op.Jump:
				throwing[block] = throwing[a[last]!]!;
				break;
			case Op.Branch:
			case Op.Check:
				throwing[block] = throwing[b[last]!]! & throwing[c[last]!]!;
		}
	}
	return throwing;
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
function decode(body: CopyableBody): FamilyIr {
	return familyIr(
		{
			name: "copy",
			kind: body.captures ? "closure" : "function",
			params: body.params,
			functionName: "",
			functionLength: 0,
			constructible: false,
			entry: 0,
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
			callees: (body.callees ?? []).map((symbol) => ({ kind: "symbol", symbol })),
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
	{ body, constants, passed }: Copy,
	{ given, left }: CopiedFields,
	revisits: OptionalRevisits,
): FamilyIr {
	const ir = decode(body);
	const vector = body.arguments;
	if (
		constants.size === 0 &&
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
	const received: Array<number> = [];
	const records = new Map<number, number>();
	for (let index = 0; index < body.head; index++)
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
		const end = ir.b[call]! + ir.c[call]!;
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
 * Puts each chosen body in the place of its call, whose operations are still unlinked, once
 * `edit` has left out the records that the family does without.
 */
export function copyBodies(
	ir: FamilyIr,
	copies: ReadonlyMap<number, Copy>,
	edit: RecordEdit | undefined,
	revisits: OptionalRevisits,
): CopiedFamily {
	const copier = new BodyCopier(ir, copies, edit, revisits);
	return { ir: copier.run(), positions: copier.positions };
}

/** A call whose place a copy takes, in terms of the family that gets it. */
interface ReplacedCall {
	readonly call: number;
	readonly position: number;
	readonly isMethod: boolean;
	readonly constructs: boolean;
	/** The function that it calls. */
	readonly loaded: number;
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
	readonly #writer: GraphWriter;
	readonly #graph: Graph;
	readonly #copies: ReadonlyMap<number, Copy>;
	readonly #revisits: OptionalRevisits;
	readonly #forward = new Forwarding();
	readonly #fields: ReadonlyMap<number, CopiedFields> | undefined;
	/** The copies that differ in nothing, laid out once. */
	readonly #bodies = new Map<string, FamilyIr>();

	constructor(
		ir: FamilyIr,
		copies: ReadonlyMap<number, Copy>,
		edit: RecordEdit | undefined,
		revisits: OptionalRevisits,
	) {
		this.#ir = ir;
		this.#graph = toGraph(ir);
		this.#writer = new GraphWriter(this.#graph);
		this.#copies = copies;
		this.#revisits = revisits;
		this.#fields = edit?.(this.#graph, this.#forward);
	}

	run(): FamilyIr {
		const { blocks, edges } = this.#graph;
		/** Per block with a copy: the one that has its end now. */
		const ends = new Map<number, number>();
		for (let block = 0; block < this.#ir.blocks; block++) {
			const first = blocks[block]!.findIndex((index) => this.#copies.has(index));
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
			const copy = this.#copies.get(index);
			if (copy === undefined) blocks[last]!.push(index);
			else if (isProtected) {
				const place = () => blocks[this.#replace(this.#describe(index), copy, block)]!;
				this.#writer.placeProtected(block, index, source.slice(at + 1), place);
				break;
			} else last = this.#replace(this.#describe(index), copy, last);
		}
		return last;
	}

	#describe(call: number): ReplacedCall {
		const ir = this.#ir;
		const { operands } = this.#graph;
		const position = ir.position[call]!;
		const isMethod = ir.op[call] === Op.CallMethod;
		const constructs = isConstruct(ir, call);
		const start = ir.b[call]!;
		const loaded = constructs ? ir.operands[start]! : ir.a[call]!;
		const missing = this.#writer.operation(Op.Undefined, position);
		const receiver = constructs
			? this.#writer.operation(Op.Runtime, NOWHERE, NEW_RECEIVER, operands.length, 1)
			: this.#forward.find(isMethod ? ir.operands[start]! : missing);
		if (constructs) operands.push(loaded);
		const fields = this.#fields?.get(call) ?? NO_FIELDS;
		return {
			call,
			position,
			isMethod,
			constructs,
			loaded,
			receiver,
			passed: Array.from(
				ir.operands.subarray(firstArgument(ir, call), start + ir.c[call]!),
			),
			missing,
			fields,
			received: [...fields.given.values()].flatMap((values) => [...values.values()]),
		};
	}

	/**
	 * Puts the bodies of `copy` in the place of a call, at the end of `block`. Returns the
	 * block that goes on after them.
	 */
	#replace(replaced: ReplacedCall, copy: Copy, block: number): number {
		const graph = this.#graph;
		const { call, position, constructs, missing, receiver, fields } = replaced;
		const returned: Array<Returned> = [];
		let body = graph.blocks[block]!;
		let isPlain = !copy.guarded;
		let hasMissing = false;
		for (let taken: Copy | undefined = copy; taken; taken = taken.otherwise) {
			const callee = this.#bodyOf(taken, fields);
			isPlain &&= callee.blocks === 1;
			if (!hasMissing && readsMissing(callee, taken.body.params, replaced)) {
				body.push(missing);
				hasMissing = true;
			}
			let miss: number | undefined;
			if (taken.guarded) {
				const hit = this.#writer.newBlock();
				miss = this.#writer.newBlock();
				this.#guard(replaced, taken.symbol, body, hit, miss);
				body = graph.blocks[hit]!;
			}
			if (constructs) body.push(receiver);
			returned.push(...this.#place(replaced, taken, callee, body));
			if (miss !== undefined) body = graph.blocks[miss]!;
		}
		const results = [call, ...fields.left.map(({ value }) => value)];
		const [only] = returned;
		if (isPlain && only !== undefined) {
			for (const [at, value] of results.entries())
				this.#forward.set(value, only.values[at]!);
			return block;
		}
		// The call that a miss makes is another operation, so `call` can name the result.
		const last = this.#writer.newBlock();
		if (copy.guarded) {
			const { op, a, b, c } = this.#ir;
			const missed = this.#writer.operation(
				op[call]!,
				position,
				a[call],
				b[call],
				c[call],
			);
			body.push(missed);
			returned.push({ block: body, values: [missed] });
		}
		for (const { block: from, values } of returned)
			from.push(this.#writer.jump(last, position, values));
		for (const value of results) {
			const result = this.#writer.operation(Op.Phi, position);
			this.#forward.set(value, result);
			graph.blocks[last]!.push(result);
		}
		return last;
	}

	#bodyOf(copy: Copy, fields: CopiedFields): FamilyIr {
		const key = JSON.stringify([
			copy.symbol,
			copy.body.arguments === undefined ? 0 : copy.passed,
			[...copy.constants],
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
		symbol: string,
		body: Array<number>,
		hit: number,
		miss: number,
	): void {
		const entry = this.#graph.callees.push({ kind: "symbol", symbol }) - 1;
		const test = this.#writer.operation(
			Op.IsCallee,
			position,
			entry,
			loaded,
			constructs ? 1 : 0,
		);
		body.push(test, this.#writer.operation(Op.Branch, position, test, hit, miss));
	}

	#place(
		replaced: ReplacedCall,
		{ symbol, body: { params, placed = [], positions: rows } }: Copy,
		callee: FamilyIr,
		body: Array<number>,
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
		return placeBody(this.#graph, callee, body, {
			receiver,
			argument: (at) =>
				find(at < params ? (passed[at] ?? missing) : received[at - params]!),
			position: (row) => (row === 0 ? NOWHERE : reported + row - 1),
			newBlock: () => this.#writer.newBlock(),
			operation: (op, at) => this.#writer.operation(op, at),
			forward: this.#forward,
			closure: loaded,
			constructs,
		});
	}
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
		/** What a position of the callee becomes. */
		readonly position: (position: number) => number;
		readonly newBlock: () => number;
		readonly operation: (op: number, position: number) => number;
		readonly forward: Forwarding;
		/** Whether the receiver is what the call gives. */
		readonly constructs?: boolean;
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
	const blocks = Array.from({ length: callee.blocks }, (_, block) =>
		block === 0 ? -1 : into.newBlock(),
	);
	for (let block = 0; block < callee.blocks; block++) {
		const target = block === 0 ? body : graph.blocks[blocks[block]!]!;
		for (
			let index = callee.blockStart[block]!;
			index < callee.blockStart[block + 1]!;
			index++
		) {
			const op = callee.op[index]!;
			const value = into.operation(op, into.position(callee.position[index]!));
			const columns = { a: callee.a[index]!, b: callee.b[index]!, c: callee.c[index]! };
			switch (op) {
				case Op.Param:
					into.forward.set(value, into.argument(columns.a));
					continue;
				case Op.This:
					into.forward.set(value, into.receiver);
					continue;
				case Op.CaptureRead:
					if (into.closure === undefined) {
						into.forward.set(value, into.captured!(callee.bindings[columns.a]!));
						continue;
					}
					graph.op[value] = Op.ClosureRead;
					columns.a = into.closure;
					break;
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
	const text = JSON.stringify(entry);
	const known = table.findIndex((other) => JSON.stringify(other) === text);
	return known < 0 ? table.push(entry) - 1 : known;
}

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
	return {
		names: table.names,
		offsets: Int32Array.from([
			...table.offsets,
			...positions.map((_, at) => COPIED_POSITIONS + at),
		]),
		rows: Int32Array.from([
			...table.rows,
			...positions.flatMap(({ line, column }) => [line, column]),
		]),
		copied: [
			...(table.copied ?? []),
			...positions.map(({ symbol, call, constructs }) => ({
				symbol,
				caller:
					call < COPIED_POSITIONS
						? positionRow(table, call) + 1
						: table.offsets.length + call - COPIED_POSITIONS + 1,
				constructs,
			})),
		],
	};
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
