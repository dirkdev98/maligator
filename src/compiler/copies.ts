import { FamilyAnalysis } from "./analysis.ts";
import type { CallSites } from "./calls.ts";
import type { ResolvedCall } from "./facts.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	compact,
	familyIr,
	forEachValueOperand,
	hasOperandList,
	isBinary,
	isComparison,
	isConstant,
	LAST_OP,
	mayThrow,
	Op,
	positionRow,
	RUNTIME,
	successors,
	toGraph,
} from "./ir.ts";
import type {
	FamilyIr,
	Graph,
	LiteralProperty,
	PositionTable,
	RuntimeName,
} from "./ir.ts";
import { optimize } from "./optimize.ts";
import { kindsByOperation, Type } from "./types.ts";

/**
 * Copies the body of a resolved callee to the place of a call. A copy saves what a direct
 * call costs, so only bodies that come down to a few operations are worth one: functions
 * that call nothing themselves, with what their arguments decide taken out.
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

/** What a body costs where it is copied. */
interface Size {
	/**
	 * The operations that leave code behind, those that convert a value nothing is known
	 * of twice, since their code takes both paths into account.
	 */
	readonly operations: number;
	/** Per conversion counted once in `operations`: the parameters that have to be Numbers. */
	readonly converts: ReadonlyArray<ParameterSet>;
	/** Per branch: the parameters that decide it when they are constant. */
	readonly decides: ReadonlyArray<ParameterSet>;
}

/** A function's body as its callers' inputs carry it, in a JSON-safe form. */
export interface CopyableBody extends Size {
	readonly params: number;
	/** Per operation: its code, `a`, `b`, `c`, and one more than the row it reports, or zero. */
	readonly code: ReadonlyArray<number>;
	readonly blockStart: ReadonlyArray<number>;
	readonly operands: ReadonlyArray<number>;
	/** As text, since JSON has no -0, NaN or infinities. */
	readonly constants: ReadonlyArray<string>;
	readonly names: ReadonlyArray<string>;
	readonly literals: ReadonlyArray<ReadonlyArray<LiteralProperty>>;
	/** Per row: lines after the origin's line, then the 1-based column. */
	readonly positions: ReadonlyArray<number>;
}

/** Why a call of a resolved function stays a call. */
export type CopyRejection =
	/** The function calls itself. */
	| "recursion"
	/** The body calls or constructs something, which costs more than the call it sits in. */
	| "call"
	/** The body, or what the arguments leave of it, is worth more than a call. */
	| "size"
	/**
	 * The body is worth more than a call and nothing about the arguments shortens it, it
	 * returns one of several records, which only a private entry takes apart, or the call
	 * runs once, which never pays for compiling the copy.
	 */
	| "no gain"
	/** The caller has grown by its share. */
	| "budget"
	/** The body reads or creates state of the module or function it is in. */
	| "captures"
	/** The body can observe its argument vector or how it was called. */
	| "arguments"
	/** The body catches, or the caller has a handler around the call. */
	| "handler"
	/** The body can be left and resumed. */
	| "suspension";

/**
 * What a direct call costs, in operations: moving the arguments, both frame records, the
 * entry check and unwinding take as many instructions as this many operations.
 */
const CALL_OPERATIONS = 8;
/** A longer body never comes down to `CALL_OPERATIONS`, whatever its arguments are. */
const OFFERED_OPERATIONS = 32;
/** Bounds the scan of a function that offers nothing. */
const OFFERED_LENGTH = 96;
/** Every function may grow by this much, and a longer one by a tenth. */
const GROWTH = 8;

const LEAVES_CODE = new Uint8Array(LAST_OP + 1).fill(1);
for (const op of [
	Op.Param,
	Op.This,
	Op.Phi,
	Op.Number,
	Op.Boolean,
	Op.Undefined,
	Op.Null,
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
	"bigintLiteral",
	"deleteProperty",
	"globalObject",
	"hasProperty",
	"instanceOf",
	"key",
	"literalDefine",
	"literalProto",
	"numericUpdate",
	"objectRest",
	"objectSpread",
	"regexpExecCall",
	"regexpLiteral",
	"regexpTestCall",
	"requireDestructurable",
	"sloppyThis",
	"stringCharCodeAtCall",
	"stringCodeUnits",
	"templateConcat",
	"templateLength",
	"templatePart",
	"toNumeric",
]);

const CALL_RUNTIME: ReadonlySet<RuntimeName> = new Set([
	"callSpread",
	"construct",
	"constructSpread",
	"countedCall",
	"superConstruct",
	"superConstructSpread",
]);

/** What keeps a function from offering its body, whatever its size. */
export function bodyRejection(ir: FamilyIr): CopyRejection | undefined {
	if (ir.async || ir.generator) return "suspension";
	if (ir.kind === "module" || ir.classConstructor !== undefined) return "captures";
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
			case Op.Rest:
			case Op.Invocation:
				return "arguments";
			case Op.Check:
			case Op.Exception:
				return "handler";
			case Op.Captures:
			case Op.CaptureRead:
			case Op.CaptureStore:
			case Op.Closure:
			case Op.ConstantRead:
			case Op.FunctionValue:
			case Op.ModuleRead:
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				return "captures";
			case Op.Runtime: {
				const { name } = RUNTIME[ir.a[index]!]!;
				if (PLAIN_RUNTIME.has(name)) break;
				if (CALL_RUNTIME.has(name)) return "call";
				return name === "argumentsObject" || name === "directEval"
					? "arguments"
					: "captures";
			}
		}
	}
	return returnsJoinedRecord(ir) ? "no gain" : undefined;
}

/**
 * Whether a function returns a phi that may be a literal it made. A caller cannot take
 * the record of a copy apart behind that phi, so a private entry is the better call.
 */
function returnsJoinedRecord(ir: FamilyIr): boolean {
	let joins = false;
	let records = false;
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] === Op.Return) joins ||= ir.op[ir.a[index]!] === Op.Phi;
		else if (ir.op[index] === Op.Jump)
			for (const value of ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!))
				records ||= ir.op[value] === Op.Object;
	}
	return joins && records;
}

/** Whether an operation's code converts its operands unless they are Numbers. */
function converts(op: number): boolean {
	return (
		(isBinary(op) && op !== Op.StrictEq && op !== Op.StrictNe) ||
		op === Op.Neg ||
		op === Op.BitNot ||
		op === Op.ToNumber
	);
}

/** The union of two sets, for a value that depends on both. */
function union(one: ParameterSet, other: ParameterSet): ParameterSet {
	return one === NEVER || other === NEVER ? NEVER : one | other;
}

function sizeOf(ir: FamilyIr): Size {
	/** Per value: the parameters it is computed from without reading any state. */
	const computedFrom: Array<ParameterSet> = [];
	/** Per value: the parameters that have to be Numbers for it to be one. */
	const numberWith: Array<ParameterSet> = [];
	const conversions: Array<ParameterSet> = [];
	const decides = new Set<ParameterSet>();
	let operations = 0;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		operations += LEAVES_CODE[op]!;
		let from: ParameterSet = NEVER;
		let numeric: ParameterSet = NEVER;
		if (op === Op.Param) from = numeric = 1 << a;
		else if (isConstant(op) || op === Op.String) from = 0;
		else if (isBinary(op) || op === Op.Not || op === Op.IsNullish || op === Op.TypeOf)
			from = joined(ir, index, computedFrom);
		if (converts(op)) {
			const needs = joined(ir, index, numberWith);
			if (needs === NEVER) operations++;
			else if (needs !== 0) conversions.push(needs);
			if (!isComparison(op)) numeric = needs;
		}
		if (kindsByOperation(ir, index) === Type.number) numeric = 0;
		computedFrom.push(from);
		numberWith.push(numeric);
		if (op === Op.Branch && computedFrom[a]! > 0) decides.add(computedFrom[a]!);
	}
	return { operations, converts: conversions, decides: [...decides] };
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
		(sum, needs) => ((needs & ~numbers) === 0 ? sum : sum + 1),
		operations,
	);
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
			return ["b", "names"];
	}
	return undefined;
}

/**
 * The body a function offers its callers, or undefined when no call of it can gain by a
 * copy. A parameter past the thirtieth has no bit, so such a function offers nothing.
 */
export function copyableBody(
	ir: FamilyIr,
	positions: PositionTable,
	symbol: () => string,
): CopyableBody | undefined {
	const keep = (reason: CopyRejection) => {
		observer?.kept?.(symbol(), reason);
		return undefined;
	};
	if (ir.length > OFFERED_LENGTH || ir.params > 30)
		return keep((observer && bodyRejection(ir)) ?? "size");
	const rejection = bodyRejection(ir);
	if (rejection !== undefined) return keep(rejection);
	const size = sizeOf(ir);
	if (
		size.operations > OFFERED_OPERATIONS ||
		(size.operations > CALL_OPERATIONS && size.decides.length === 0)
	)
		return keep("size");
	const code: Array<number> = [];
	const tables = {
		names: new Table<string>(),
		constants: new Table<string>(),
		literals: new Table<ReadonlyArray<LiteralProperty>>(),
	};
	const rows = new Table<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const operation = { a: ir.a[index]!, b: ir.b[index]!, c: ir.c[index]! };
		const table = tableOf(op);
		if (table !== undefined) {
			const [column, name] = table;
			const at = operation[column];
			operation[column] =
				name === "constants"
					? tables.constants.add(
							Object.is(ir.constants[at], -0) ? "-0" : String(ir.constants[at]),
						)
					: name === "names"
						? tables.names.add(ir.names[at]!)
						: tables.literals.add(ir.literals[at]!);
		}
		let row = 0;
		if (mayThrow(op)) {
			const known = positionRow(positions, ir.position[index]!);
			// Without a row, a trace would name the caller alone.
			if (known < 0) return undefined;
			row = rows.add(known) + 1;
		}
		code.push(op, operation.a, operation.b, operation.c, row);
	}
	return {
		...size,
		params: ir.params,
		code,
		blockStart: Array.from(ir.blockStart),
		operands: Array.from(ir.operands),
		constants: tables.constants.entries,
		names: tables.names.entries,
		literals: tables.literals.entries,
		positions: rows.entries.flatMap((row) => [
			positions.rows[2 * row]!,
			positions.rows[2 * row + 1]!,
		]),
	};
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
	/**
	 * Whether the optimizer finds something in its place: a branch that an argument decides
	 * or a record that the caller only reads. Any other body is as short as it gets.
	 */
	readonly simplifies: boolean;
}

/** What became of one call of a resolved function. */
export interface CopyDecision {
	readonly caller: string;
	readonly callee: string;
	/** Its source offset. */
	readonly position: number;
	/** Undefined when the callee offers no body, for the reason its module reported. */
	readonly outcome: "copied" | CopyRejection | undefined;
}

export interface CopyObserver {
	/** Every resolved call of a family that is planned. */
	readonly call: (decision: CopyDecision) => void;
	/** Every function of an analyzed module that offers no body. */
	readonly kept?: (symbol: string, reason: CopyRejection) => void;
}

let observer: CopyObserver | undefined;

/** Diagnostic mode: gives the one reason of every call and body from now on. */
export function observeCopies(observe: CopyObserver | undefined): void {
	observer = observe;
}

/**
 * Decides which resolved calls of a family get a copy: the ones whose copy comes down to
 * less than the call, the smallest first, until the family has grown by its share.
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
		symbolOf,
	}: {
		readonly isGuarded: (target: ResolvedCall, at: number) => boolean;
		/** The symbol of a function of the module, by the name of its family. */
		readonly symbolOf: (family: string) => string;
	},
): ReadonlyMap<number, Copy> {
	const copies = new Map<number, Copy>();
	const report = (at: number, callee: string, outcome: CopyDecision["outcome"]) =>
		observer?.call({ caller: ir.name, callee, position: ir.position[at]!, outcome });
	const refuses = refusedCopies(ir);
	if (observer !== undefined) {
		// A call by name whose callee offers nothing has no target.
		const named = new Set(targets.flatMap(({ request }) => sites[request]!));
		for (let at = 0; at < ir.length; at++) {
			if (ir.op[at] !== Op.Call || named.has(at)) continue;
			const callee = ir.callees[ir.a[at]!]!;
			if (callee.kind === "local") report(at, symbolOf(callee.family), refuses(at));
		}
	}
	const candidates: Array<Omit<Copy, "simplifies"> & { at: number; given: Given }> = [];
	let analysis: FamilyAnalysis | undefined;
	const isNumber = (value: number) => {
		const kinds = kindsByOperation(ir, value);
		if (kinds !== undefined) return kinds === Type.number;
		analysis ??= FamilyAnalysis.begin(ir, "calls");
		return analysis.types[value] === Type.number;
	};
	for (const target of targets)
		for (const at of sites[target.request]!) {
			const { copy: body, symbol } = target;
			const refused = refuses(at);
			if (body === undefined || refused !== undefined) {
				report(at, symbol, refused);
				continue;
			}
			candidates.push({
				at,
				symbol,
				body,
				guarded: isGuarded(target, at),
				given: argumentsOf(ir, at, body, isNumber),
			});
		}
	// Measuring a copy runs the optimizer, which needs the worker's one live analysis.
	analysis?.handOver();
	if (candidates.length === 0) return copies;

	const measured = new Map<string, number>();
	const worth: Array<{ operations: number; at: number; copy: Copy }> = [];
	for (const { at, given, symbol, body, guarded } of candidates) {
		const { numbers, constants } = given;
		let operations = operationsWith(body, numbers);
		if (operations > CALL_OPERATIONS) {
			const known = [...constants.keys()].reduce((all, at) => all | (1 << at), 0);
			if (body.decides.every((needs) => (needs & ~known) !== 0)) {
				const shorter = operations < operationsWith(body, 0);
				report(at, symbol, shorter ? "size" : "no gain");
				continue;
			}
			const key = JSON.stringify([symbol, numbers, [...constants]]);
			const before = measured.get(key);
			operations = before ?? operationsLeft(body, given);
			if (before === undefined) measured.set(key, operations);
			if (operations > CALL_OPERATIONS) {
				report(at, symbol, "size");
				continue;
			}
		}
		const simplifies = constants.size > 0 || body.literals.length > 0;
		worth.push({ operations, at, copy: { symbol, body, guarded, simplifies } });
	}
	let left = Math.max(
		GROWTH,
		Math.floor(ir.op.reduce((sum, op) => sum + LEAVES_CODE[op]!, 0) / 10),
	);
	worth.sort((one, other) => one.operations - other.operations || one.at - other.at);
	for (const { operations, at, copy } of worth) {
		// A guarded call stays next to its copy, behind the test.
		const growth = copy.guarded ? operations + 1 : Math.max(0, operations - 1);
		if (growth > left) {
			report(at, copy.symbol, "budget");
			continue;
		}
		left -= growth;
		copies.set(at, copy);
		report(at, copy.symbol, "copied");
	}
	return copies;
}

/** What a call passes that its callee's body can be measured with. */
interface Given {
	readonly numbers: ParameterSet;
	/** By parameter: the operation and column `a`, or the text or number it stands for. */
	readonly constants: ReadonlyMap<number, readonly [op: number, value: number | string]>;
}

function argumentsOf(
	ir: FamilyIr,
	call: number,
	{ params, converts, decides }: CopyableBody,
	isNumber: (value: number) => boolean,
): Given {
	const start = ir.b[call]! + (ir.op[call] === Op.CallMethod ? 1 : 0);
	const end = ir.b[call]! + ir.c[call]!;
	const converted = converts.reduce((all, needs) => all | needs, 0);
	const deciding = decides.reduce((all, needs) => all | needs, 0);
	const constants = new Map<number, readonly [number, number | string]>();
	let numbers = 0;
	for (let at = 0; at < params; at++) {
		const value = start + at < end ? ir.operands[start + at]! : undefined;
		const op = value === undefined ? Op.Undefined : ir.op[value]!;
		if (op === Op.Number) numbers |= 1 << at;
		if ((deciding & (1 << at)) !== 0) {
			if (op === Op.Number) constants.set(at, [op, String(ir.constants[ir.a[value!]!])]);
			else if (op === Op.String) constants.set(at, [op, ir.names[ir.a[value!]!]!]);
			else if (isConstant(op))
				constants.set(at, [op, value === undefined ? 0 : ir.a[value]!]);
		}
		if (value !== undefined && op !== Op.Number && (converted & (1 << at)) !== 0)
			if (isNumber(value)) numbers |= 1 << at;
	}
	return { numbers, constants };
}

/** What a body costs with the branches gone that its constant arguments decide. */
function operationsLeft(body: CopyableBody, { numbers, constants }: Given): number {
	const graph = toGraph(decode(body));
	for (let index = 0; index < graph.op.length; index++) {
		if (graph.op[index] !== Op.Param) continue;
		const constant = constants.get(graph.a[index]!);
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
	return operationsWith(sizeOf(optimize(compact(graph))), numbers);
}

/**
 * Why a call at a place in a family can take no copy, whatever it calls: a handler covers
 * it, or it runs once, since it is in a module body and no loop repeats it.
 */
export function refusedCopies(
	ir: FamilyIr,
): (at: number) => "handler" | "no gain" | undefined {
	const isChecked = (block: number) => ir.op[ir.blockStart[block + 1]! - 1] === Op.Check;
	if (ir.kind !== "module" && ir.name !== COMMONJS_WRAPPER)
		return (at) => (isChecked(blockHolding(ir, at)) ? "handler" : undefined);
	// A loop lies between its header and the last block that jumps back to it.
	const end = new Int32Array(ir.blocks).fill(-1);
	for (let block = 0; block < ir.blocks; block++)
		for (const target of successors(ir, block)) end[target] = block;
	const repeats = new Uint8Array(ir.blocks);
	for (let block = 0, last = -1; block < ir.blocks; block++) {
		if (end[block]! >= block) last = Math.max(last, end[block]!);
		if (block <= last) repeats[block] = 1;
	}
	return (at) => {
		const block = blockHolding(ir, at);
		if (isChecked(block)) return "handler";
		return repeats[block] === 0 ? "no gain" : undefined;
	};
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

/** A body as SSA of its own. Its positions are its rows, plus one. */
function decode(body: CopyableBody): FamilyIr {
	const length = body.code.length / 5;
	const column = (at: number) =>
		Int32Array.from({ length }, (_, index) => body.code[5 * index + at]!);
	return familyIr(
		{
			name: "copy",
			kind: "function",
			params: body.params,
			functionName: "",
			functionLength: 0,
			constructible: false,
			entry: 0,
		},
		{
			length,
			op: Uint8Array.from(column(0)),
			a: column(1),
			b: column(2),
			c: column(3),
			position: column(4),
			blocks: body.blockStart.length - 1,
			blockStart: Int32Array.from(body.blockStart),
			operands: Int32Array.from(body.operands),
			constants: Float64Array.from(body.constants, Number),
			callees: [],
			bindings: [],
			closures: [],
			constantRefs: [],
			names: body.names,
			literals: body.literals,
		},
	);
}

/** Positions of copied operations count from here, above every offset of a source file. */
const COPIED_POSITIONS = 2 ** 30;
/** The position of a copied operation that never reports one. */
const NOWHERE = 2 ** 31 - 1;

/** A position of a copy, by its place among those of the family. */
interface CopiedPosition {
	readonly symbol: string;
	readonly line: number;
	readonly column: number;
	/** The source offset of the call it replaced. */
	readonly call: number;
}

/** A family with the bodies of its callees in place, and what its copies report. */
export interface CopiedFamily {
	readonly ir: FamilyIr;
	readonly positions: ReadonlyArray<CopiedPosition>;
	/** `separate`, with the records the copies make in place of the calls that did. */
	readonly separate: ReadonlyMap<number, ReadonlyArray<string>>;
	/** Whether to optimize the family again. */
	readonly simplifies: boolean;
}

/** Puts each chosen body in the place of its call, whose operations are still unlinked. */
export function copyBodies(
	ir: FamilyIr,
	copies: ReadonlyMap<number, Copy>,
	separate: ReadonlyMap<number, ReadonlyArray<string>>,
): CopiedFamily {
	const graph = toGraph(ir);
	const positions: Array<CopiedPosition> = [];
	const forward = new Map<number, number>();
	const find = (value: number): number => {
		let found = value;
		for (let next = forward.get(found); next !== undefined; next = forward.get(found))
			found = next;
		return found;
	};
	const records = new Map(separate);
	const operation = (op: number, position: number, a = 0, b = 0, c = 0) => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const newBlock = () => {
		graph.edges.push([]);
		return graph.blocks.push([]) - 1;
	};
	for (let block = 0; block < ir.blocks; block++) {
		const source = graph.blocks[block]!;
		if (!source.some((index) => copies.has(index))) continue;
		let body: Array<number> = [];
		graph.blocks[block] = body;
		for (const call of source) {
			const copy = copies.get(call);
			if (copy === undefined) {
				body.push(call);
				continue;
			}
			const position = ir.position[call]!;
			const isMethod = ir.op[call] === Op.CallMethod;
			const start = ir.b[call]!;
			const missing = operation(Op.Undefined, position);
			const passed = Array.from(ir.operands.subarray(start, start + ir.c[call]!));
			const receiver = isMethod ? passed.shift()! : missing;
			const callee = decode(copy.body);
			if (
				callee.op.some((op, at) =>
					op === Op.This ? !isMethod : op === Op.Param && callee.a[at]! >= passed.length,
				)
			)
				body.push(missing);
			let miss: number | undefined;
			if (copy.guarded) {
				const hit = newBlock();
				miss = newBlock();
				const entry = graph.callees.push({ kind: "symbol", symbol: copy.symbol }) - 1;
				const test = operation(Op.IsCallee, position, entry, ir.a[call]);
				body.push(test, operation(Op.Branch, position, test, hit, miss));
				body = graph.blocks[hit]!;
			}
			const returned = placeBody(graph, callee, copy, position, body, {
				receiver,
				argument: (at) => passed[at] ?? missing,
				newBlock,
				operation,
				forward,
				positions,
			});
			const names = separate.get(call);
			if (names !== undefined) {
				records.delete(call);
				for (const { value } of returned) records.set(value, names);
			}
			const [only] = returned;
			if (miss === undefined && callee.blocks === 1 && only !== undefined) {
				forward.set(call, only.value);
				continue;
			}
			// The call that a miss makes is another operation, so `call` can name the result.
			const next = newBlock();
			if (miss !== undefined) {
				const loaded = operation(ir.op[call]!, position, ir.a[call], start, ir.c[call]);
				graph.blocks[miss]!.push(loaded);
				returned.push({ block: graph.blocks[miss]!, value: loaded });
			}
			for (const { block: from, value } of returned)
				from.push(operation(Op.Jump, position, next, graph.operands.push(value) - 1, 1));
			const result = operation(Op.Phi, position);
			forward.set(call, result);
			body = graph.blocks[next]!;
			body.push(result);
		}
	}
	const placed = new Map<number, ReadonlyArray<string>>();
	const copied = compact(graph, find, (index) => {
		for (const [value, names] of records)
			if (index[value]! >= 0) placed.set(index[value]!, names);
	});
	const simplifies = [...copies.values()].some((copy) => copy.simplifies);
	return { ir: copied, positions, separate: placed, simplifies };
}

/** Where a copy ends: the block, still without its last operation, and what it returns. */
interface Returned {
	readonly block: Array<number>;
	readonly value: number;
}

/**
 * Adds the operations of `callee` to a graph, its first block at the end of `body`, with
 * the receiver and arguments of the call in place of its own.
 */
function placeBody(
	graph: Graph,
	callee: FamilyIr,
	{ symbol, body: { positions: rows } }: Copy,
	call: number,
	body: Array<number>,
	into: {
		readonly receiver: number;
		readonly argument: (at: number) => number;
		readonly newBlock: () => number;
		readonly operation: (op: number, position: number) => number;
		readonly forward: Map<number, number>;
		readonly positions: Array<CopiedPosition>;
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
	/** Per row of the callee: where the copy's position for it is. */
	const reported = into.positions.length;
	for (let at = 0; at < rows.length; at += 2)
		into.positions.push({ symbol, line: rows[at]!, column: rows[at + 1]!, call });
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
			const row = callee.position[index]!;
			const value = into.operation(
				op,
				row === 0 ? NOWHERE : COPIED_POSITIONS + reported + row - 1,
			);
			const columns = { a: callee.a[index]!, b: callee.b[index]!, c: callee.c[index]! };
			switch (op) {
				case Op.Param:
					into.forward.set(value, into.argument(columns.a));
					continue;
				case Op.This:
					into.forward.set(value, into.receiver);
					continue;
				case Op.Return:
					returned.push({ block: target, value: base + columns.a });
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
				default: {
					forEachValueOperand(callee, index, (_, slot) => {
						if (typeof slot === "string") columns[slot] += base;
					});
					if (hasOperandList(op)) columns.b += operands;
					const table = tableOf(op);
					if (table !== undefined) columns[table[0]] += tables[table[1]];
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
		offsets: Int32Array.from([
			...table.offsets,
			...positions.map((_, at) => COPIED_POSITIONS + at),
		]),
		rows: Int32Array.from([
			...table.rows,
			...positions.flatMap(({ line, column }) => [line, column]),
		]),
		copied: positions.map(({ symbol, call }) => ({
			symbol,
			caller: positionRow(table, call) + 1,
		})),
	};
}

/** The source offset a diagnostic about an operation names: the call, for a copied one. */
export function sourcePosition(
	position: number,
	positions: ReadonlyArray<CopiedPosition>,
): number {
	return position < COPIED_POSITIONS
		? position
		: (positions[position - COPIED_POSITIONS]?.call ?? 0);
}
