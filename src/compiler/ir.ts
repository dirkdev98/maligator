import { doubleBits, PositionName } from "./abi.ts";
import { RUNTIME } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";
import { ANY, Type } from "./value-types.ts";

/**
 * Compact SSA for one function family: a control-flow graph whose blocks own a
 * contiguous range of operations, phis first and one terminator last. Every
 * operation defines the value with its own index. A phi is a block parameter; its
 * incoming values are the arguments of the predecessors' jumps, and a branch or a
 * `Check` never targets a block with phis, so every join is fed by explicit jump
 * arguments. A thrown exception reaches a handler only through a `Check` edge.
 * Operands live in packed numeric columns; only names and constants use side tables.
 */

export const Op = {
	/** a: parameter index. Missing arguments read as undefined. Entry block only. */
	Param: 1,
	/** A block parameter, fed by the jump arguments of each predecessor. */
	Phi: 2,
	/** a: index into `constants`. */
	Number: 3,
	Undefined: 4,
	/** a: 0 or 1. */
	Boolean: 5,
	/** a, b: operands. JS `+`. */
	Add: 6,
	Sub: 7,
	Mul: 8,
	Div: 9,
	Mod: 10,
	/** `**`. */
	Pow: 11,
	/** `&`, `|`, `^`, `<<`, `>>` and `>>>`: ToNumeric on both operands, then int32 or BigInt arithmetic. */
	BitAnd: 12,
	BitOr: 13,
	BitXor: 14,
	ShiftLeft: 15,
	ShiftRight: 16,
	ShiftRightUnsigned: 17,
	Lt: 18,
	Le: 19,
	Gt: 20,
	Ge: 21,
	Eq: 22,
	Ne: 23,
	StrictEq: 24,
	StrictNe: 25,
	/** a: operand. Unary `-`. */
	Neg: 26,
	/** a: operand. `!`, which never runs user code. */
	Not: 27,
	/** a: operand. b: one for an explicit Number conversion, which accepts BigInt. */
	ToNumber: 28,
	/** a: operand. `~`. */
	BitNot: 29,
	/** a: operand. `typeof`, which never runs user code. */
	TypeOf: 30,
	/** a: callee index, b: first entry in `operands`, c: argument count. */
	Call: 32,
	/** a: callee value, b: first entry in `operands`, c: argument count. */
	CallValue: 33,
	/** a: index into `closures`, b: a `Captures` vector. A new closure over that vector. */
	Closure: 35,
	/** a: index into `bindings`, b: slot. A closure's read of its vector. */
	CaptureRead: 36,
	/**
	 * a: index into `bindings`, b: value, c: a `Captures` vector. Publishes an owner
	 * binding to the closures over that vector, or does nothing when none of them reads it.
	 */
	CaptureStore: 37,
	/** a: index into `constantRefs`. Resolved through facts before emission. */
	ConstantRead: 38,
	/** b: first entry in `operands`, c: element count. An array literal. */
	Array: 39,
	/**
	 * a: iterable, b: a bit per elision, c: element count. Array destructuring through
	 * the iterator protocol.
	 */
	Destructure: 40,
	/**
	 * a: a Destructure value, b: element index. Or a: a Call of a private entry that is
	 * right before it, but for others of its elements, b: a field after the first.
	 */
	Element: 41,
	/** The receiver of a method, getter or setter. */
	This: 42,
	/**
	 * a: index into `names`, b: `GlobalRead` mode. A free identifier, read from the
	 * global object: a missing one throws a ReferenceError, or reads as undefined
	 * under `typeof`.
	 */
	Global: 43,
	/**
	 * a: index into `names`, b: `GlobalWrite` mode, c: value. Assignment to a free
	 * identifier. Strict code gets a ReferenceError when the global object lacks the
	 * name when the value is stored, as V8 checks it, and a TypeError when the
	 * property is read-only; sloppy code creates the property and ignores a rejected
	 * write. A global lexical binding takes the value before the global object.
	 */
	SetGlobal: 44,
	/**
	 * a: object, b: index into `names`, c: the `Type` bits the member is known to have
	 * when `object` is a call whose result is, the complement of the number that the member
	 * is while the object is as its literal made it, or zero. `object.name`.
	 */
	GetNamed: 45,
	/** a: object, b: index into `names`, c: value. `object.name = value` in strict code. */
	SetNamed: 46,
	/** a: object, b: key. `object[key]`. */
	GetElement: 47,
	/** a: object, b: key, c: value. `object[key] = value` in strict code. */
	SetElement: 48,
	/**
	 * a: object, b: key. Throws for a null or undefined object, then applies
	 * ToPropertyKey, so a read-modify-write of `object[key]` converts the key once.
	 */
	PropertyKey: 49,
	/** a: index into `literals`, b: first entry in `operands`, c: value count. An object literal. */
	Object: 50,
	/** a: callee value, b: first entry in `operands`, the receiver then the arguments, c: entry count. */
	CallMethod: 51,
	/**
	 * a: returned value, b: first entry in `operands`, c: count of the further fields a
	 * private entry returns, which it leaves in the argument vector of its caller.
	 */
	Return: 52,
	/** a: target block, b: first argument in `operands`, c: argument count. */
	Jump: 53,
	/** a: condition, b: block when truthy, c: block when falsy. */
	Branch: 54,
	/**
	 * a: index into `BUILTINS`, b: first argument in `operands`, c: argument
	 * count. `Math.<name>(...args)` in a program that may replace it, which the optimizer forms
	 * only where reading `Math` and its member later is unobservable. While the
	 * runtime reports every primordial binding unmodified, it computes the builtin
	 * directly; otherwise it reads `Math`, the member, and calls it.
	 */
	MathCall: 55,
	/** a: index into `vectors`. A new capture vector, which closures can share. */
	Captures: 56,
	/**
	 * Ends a block of a protected region: continues at block `b` when the block's
	 * operations completed, or at handler block `c` with the exception still pending.
	 * The block's last operation that is not a constant is the only one that may
	 * throw, so the handler sees the values of the block wherever it throws, and the
	 * handler never reads that operation's own value.
	 */
	Check: 57,
	/** a: thrown value. Leaves the function with the exception pending; no handler of the family covers it. */
	Throw: 58,
	/**
	 * Takes the pending exception: its value is the thrown value, and no exception
	 * is pending afterwards. The first operation after the phis of a block that only
	 * exceptional edges enter. An isolate's termination is no JavaScript exception:
	 * it stays pending and leaves the function instead.
	 */
	Exception: 59,
	/** a: index into `names`. The string with that text, interned once per site. */
	String: 60,
	/** a: operand. ToString, as a template literal applies it to each substitution. */
	ToString: 61,
	/**
	 * a: index into `RUNTIME`, b: first entry in `operands`, c: operand count. An
	 * operation the runtime performs, with the operands that entry describes.
	 */
	Runtime: 62,
	/** a: parameter index. A new array of the arguments from that index on: a rest parameter. */
	Rest: 63,
	/** a: index into `callees`. The one function object of a declared function. */
	FunctionValue: 64,
	/**
	 * a: operand. Whether it is the runtime's empty marker, which no JavaScript value
	 * is: an uninitialized binding holds it, and `iteratorStep` returns it when done.
	 */
	IsEmpty: 65,
	Null: 66,
	/** a: operand. Whether it is null or undefined, as `?.` and `??` test. */
	IsNullish: 67,
	/**
	 * a: module body callee, b: name index, or -1 for a cell no binding names, c: the
	 * `moduleCell`.
	 */
	ModuleRead: 68,
	/** a: module body callee; operands: signed slot and value. */
	ModuleInitialize: 69,
	/** a: module body callee; operands: signed slot, binding name and value. */
	ModuleAssign: 70,
	/** a: zero for new.target, one for the currently executing function. */
	Invocation: 71,
	/**
	 * a: operand, b: suspension kind. Lowered to a `Suspend` and a resume block
	 * before code generation.
	 */
	Await: 72,
	/**
	 * Leaves the activation. a: point number followed by the suspension kind in
	 * its low bits, b: operand list start, c: operand count. The list starts with
	 * the value and the async function's result promise (if any), then live slots.
	 */
	Suspend: 73,
	/** Whether the call resumes a suspended activation. The entry block's first operation. */
	Resuming: 74,
	/**
	 * Takes back the slots the last `Suspend` saved and reads as the number of its
	 * point. a: how many slots the family's largest suspension saves.
	 */
	Resume: 75,
	/** a: the `Resume` value, b: slot, c: point. The value suspension `c` saved in slot `b`. */
	Restore: 76,
	/** The sent value. a: zero to propagate a throw resumption, one to read it. */
	Resumed: 77,
	/** Same operands as SetNamed. A rejected [[Set]] completes normally. */
	SetNamedSloppy: 78,
	/** Same operands as SetElement. A rejected [[Set]] completes normally. */
	SetElementSloppy: 79,
	/** The completion mode passed by the resumer. */
	ResumeMode: 80,
	/**
	 * a: object, b: key. The UTF-16 code unit `object[key]` reads when the object is a
	 * string and the key an int32 index below its length, otherwise -1. Strings are
	 * immutable and an in-range index is an own data property, so the read runs no
	 * code and the unit stays valid for the same object and key.
	 */
	CodeUnit: 81,
	/**
	 * a: object, b: key, c: their `CodeUnit`. `object[key]`, as `GetElement` reads it;
	 * a unit other than -1 already is the one-unit string the read returns.
	 */
	UnitElement: 82,
	/**
	 * a: a `CodeUnit`, b: its `UnitElement`, c: a UTF-16 code unit. Whether the element
	 * is strictly equal to the one-unit string of `c`, which a `CodeUnit` other than -1
	 * answers by itself.
	 */
	UnitEq: 83,
	/** Same operands as UnitEq. The negation. */
	UnitNe: 84,
	/**
	 * a: callee index, b: first entry in `operands`: the loaded function, then the
	 * arguments, c: entry count. Calls the loaded function, and its code directly when it
	 * is the callee's, so any other function runs as in `CallValue`. Both guarded calls
	 * read what the call they replace reads, in the same order.
	 */
	GuardedCallValue: 85,
	/** As `GuardedCallValue` for a `CallMethod`, whose receiver follows the function. */
	GuardedCallMethod: 86,
	/**
	 * a: callee index, b: value, c: 1 when it is constructed. Whether the value is a function
	 * whose code is the callee's, as a guarded call tests it. For a construction it also has
	 * to have settled the size of what it constructs, which only happens while it runs.
	 */
	IsCallee: 87,
	/**
	 * a: operand, b: which of the `TYPEOF_ANSWERS`, c: one to ask for any other answer.
	 * What comparing `typeof` of the operand with that string gives.
	 */
	TypeofIs: 88,
	/**
	 * a: index into `BUILTINS`, b: first argument in `operands`, c: argument count. A call
	 * of a built-in function that the program can't replace, so nothing reads it.
	 */
	BuiltinCall: 89,
	/**
	 * a: operand. The int32 that the operand is strictly equal to, or `NO_INT32`. Nothing
	 * is converted, so a string of digits has none.
	 */
	Int32Of: 90,
	/**
	 * a: an Array, b: an index, c: one to read a missing element as undefined. The element
	 * as the callback methods of arrays find it: the empty marker when neither the array nor
	 * its prototypes have the index, or what a plain read gives.
	 */
	PresentElement: 91,
} as const;

/** How a `Global` treats a name the global object lacks. */
export const GlobalRead = {
	/** Throws a ReferenceError, as evaluating an unresolvable reference does. */
	strict: 0,
	/** Reads undefined, as `typeof` of an unresolvable reference does. */
	typeof: 1,
} as const;

/** How a `SetGlobal` treats a name the global object lacks or cannot write. */
export const GlobalWrite = {
	strict: 0,
	sloppy: 1,
} as const;

/** The binary operators of the language that lower to one operation, by source token. */
export const BINARY_OPERATORS: Readonly<Record<string, OpCode>> = {
	"+": Op.Add,
	"-": Op.Sub,
	"*": Op.Mul,
	"/": Op.Div,
	"%": Op.Mod,
	"**": Op.Pow,
	"&": Op.BitAnd,
	"|": Op.BitOr,
	"^": Op.BitXor,
	"<<": Op.ShiftLeft,
	">>": Op.ShiftRight,
	">>>": Op.ShiftRightUnsigned,
	"<": Op.Lt,
	"<=": Op.Le,
	">": Op.Gt,
	">=": Op.Ge,
	"==": Op.Eq,
	"!=": Op.Ne,
	"===": Op.StrictEq,
	"!==": Op.StrictNe,
};

/** The highest operation code. */
export const LAST_OP = Op.PresentElement;

export const Suspension = {
	await: 0,
	start: 1,
	yield: 2,
	delegate: 3,
	kindBits: 2,
} as const;

export const ResumeMode = { next: 0, throw: 1, return: 2 } as const;

export type OpCode = (typeof Op)[keyof typeof Op];

export const OP_NAMES: Readonly<Record<number, string>> = Object.fromEntries(
	Object.entries(Op).map(([name, code]) => [code, name]),
);

/**
 * What a private entry and its callers agree on: the kinds of each parameter and of the
 * result, as `Type` bits. The first `SIGNATURE_REGISTERS` arguments come in registers and the
 * others in a vector of the caller, a missing one as `undefined`, and each backend passes a
 * Number in the representation it keeps Numbers in. A call by any other way reaches the public
 * entry, which takes an argument vector.
 */
export interface Signature {
	readonly parameters: ReadonlyArray<number>;
	/** Of an entry that returns fields: the kinds of the first. */
	readonly returns: number;
	/** The kinds of the other fields, which it leaves in the vector. */
	readonly further?: ReadonlyArray<number>;
}

/** An entry has a register for this many arguments on every target. */
export const SIGNATURE_REGISTERS = 4;

/** A direct call target: an import binding resolved through facts, or a family of the same module. */
export type CalleeRef =
	| { readonly kind: "import"; readonly specifier: string; readonly imported: string }
	| { readonly kind: "local"; readonly family: string }
	| {
			readonly kind: "symbol";
			readonly symbol: string;
			/** The `Type` bits of what a call of it returns, when they are known. */
			readonly returns?: number;
			/**
			 * In a private entry: the `Type` bits of each field it returns. The first is
			 * its value; `Element` reads the others.
			 */
			readonly fields?: ReadonlyArray<number>;
			/**
			 * The private entry that native code calls instead of `symbol`. A guard still
			 * compares the loaded function with `symbol`.
			 */
			readonly entry?: { readonly symbol: string; readonly signature: Signature };
	  };

/** A module constant: an import binding, or a constant of the same module when `specifier` is null. */
export interface ConstantRef {
	readonly specifier: string | null;
	readonly name: string;
	readonly namespace?: true;
	/** With `namespace`: the deferred namespace an `import defer` binds. */
	readonly deferred?: true;
	readonly dynamic?: true;
	/** Imported binding's local name in a TDZ error. */
	readonly local?: string;
}

/** What a constant reference reads, as interning and body digests tell references apart. */
export function constantRefKind(ref: ConstantRef): number {
	if (ref.dynamic) return 3;
	if (ref.deferred) return 4;
	if (ref.namespace) return 2;
	return ref.specifier === null ? 0 : 1;
}

export type FamilyKind = "module" | "function" | "closure";

/**
 * One property definition of an object literal, applied in order: a data property,
 * an accessor half whose value is the getter or setter, or the literal's
 * `__proto__: value`, which sets the prototype when the value is an object or null.
 */
export interface LiteralProperty {
	readonly kind: "data" | "getter" | "setter" | "prototype";
	/** The property name; empty for `prototype`. */
	readonly name: string;
}

/**
 * What a family is besides its operations. Lowering may leave a flag out, but every
 * `Graph` and `FamilyIr` holds all of them, in one order: the passes read the columns of
 * all families in their hottest loops, which stay fast while there is one object shape.
 */
export interface FamilyHeader {
	readonly name: string;
	readonly kind: FamilyKind;
	readonly params: number;
	/**
	 * The function object's own `name` and `length`: the name NamedEvaluation gives
	 * it, empty when it gets none, and the parameters before the first default. Only
	 * a closure's become observable; they count toward the body like its operations.
	 */
	readonly functionName: string;
	readonly functionLength: number;
	/** Whether `new` may call the function object: a function declaration's may, an arrow's may not. */
	readonly constructible: boolean;
	readonly classConstructor?: "base" | "derived" | undefined;
	/** An async function, whose calls return its result promise. */
	readonly async?: boolean;
	readonly generator?: boolean;
	/**
	 * A constructor in sloppy code, whose function object owns `arguments` and `caller`.
	 * Unset for other sloppy functions, which are indistinguishable from strict ones.
	 */
	readonly sloppy?: boolean;
	/** Whether the program can't replace a built-in function in the object that has it. */
	readonly fixedBuiltins?: boolean;
	/**
	 * The launcher of an ES module entry, which Node evaluates inside a promise job:
	 * the jobs its evaluation queues run before any `process.nextTick` callback.
	 */
	readonly moduleEntry?: boolean;
	/** The source offset a stack overflow at the function's entry check reports. */
	readonly entry: number;
	/** In a private entry: how its callers pass the arguments and take the result. */
	readonly signature?: Signature | undefined;
}

export interface FamilyIr extends FamilyHeader {
	readonly length: number;
	readonly op: Uint8Array;
	readonly a: Int32Array;
	readonly b: Int32Array;
	readonly c: Int32Array;
	/** Source offset of each operation, for diagnostics raised after lowering. */
	readonly position: Int32Array;
	readonly blocks: number;
	/** Block `k` owns operations `[blockStart[k], blockStart[k + 1])`; block 0 is the entry. */
	readonly blockStart: Int32Array;
	readonly operands: Int32Array;
	readonly constants: Float64Array;
	readonly callees: ReadonlyArray<CalleeRef>;
	/** Owner binding keys: captured reads in a closure, published bindings in an owner. */
	readonly bindings: ReadonlyArray<string>;
	/** Child closure families this family creates. */
	readonly closures: ReadonlyArray<string>;
	/** Per kind of capture vector that it makes: the owner binding in each slot. */
	readonly vectors: ReadonlyArray<ReadonlyArray<string>>;
	readonly constantRefs: ReadonlyArray<ConstantRef>;
	/** Property and global names that `Global`, `GetNamed` and `SetNamed` refer to. */
	readonly names: ReadonlyArray<string>;
	/** The property definitions of each object literal, one per value. */
	readonly literals: ReadonlyArray<ReadonlyArray<LiteralProperty>>;
}

/**
 * The source positions a family's code reports in stack traces, one row per
 * distinct position of an operation that may throw, counted from the origin of the
 * declaration that lowered the family (see `encodePositions`). Rows depend only
 * on the declaration's text, so moving the declaration keeps them.
 */
export interface PositionTable {
	/** Module source offsets of the rows, ascending, which operations' positions name. */
	readonly offsets: Int32Array;
	/** Per row: lines after the origin's line, then the 1-based column and initializer bits. */
	readonly rows: Int32Array;
	/** What operations at some rows use, for their TypeErrors, by ascending row. */
	readonly names: ReadonlyArray<{
		readonly row: number;
		/** One of `PositionName`. */
		readonly kind: number;
		readonly text: string;
	}>;
	/**
	 * Of the last rows, which operations of copied bodies report: the function each came
	 * from, whose origin it counts from, and one more than the row of the call it replaced.
	 * The runtime shows such a row as a frame of that function above the caller's.
	 */
	readonly copied?: ReadonlyArray<{
		readonly symbol: string;
		readonly caller: number;
		/** Whether that call is a `new`. */
		readonly constructs: boolean;
	}>;
}

/**
 * The position of an operation that stands for no source. No offset of a file equals it, so
 * it has no row wherever the declaration sits.
 */
export const NO_SOURCE = -1;

/**
 * An operation of a callback that runs in the function that passes it has its source offset
 * plus this, so that a trace can tell the two functions apart. No file is that long, and
 * positions of copies from elsewhere are higher still.
 */
export const CALLBACK_POSITIONS = 2 ** 29;

/** The source offset of an operation, whichever function of the declaration it is from. */
export function sourceOffsetOf(position: number): number {
	return position < CALLBACK_POSITIONS ? position : position - CALLBACK_POSITIONS;
}

/** The row of the position table at a source offset, or -1 when the table has none. */
export function positionRow(table: PositionTable, offset: number): number {
	const { offsets } = table;
	let low = 0;
	let high = offsets.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (offsets[middle]! < offset) low = middle + 1;
		else high = middle;
	}
	return offsets[low] === offset ? low : -1;
}

/** The runtime operations that leave the name for their TypeError to the position table. */
const NAMED_RUNTIME: ReadonlyMap<number, number> = new Map(
	RUNTIME.flatMap(({ name }, index): Array<readonly [number, number]> => {
		switch (name) {
			case "regexpExecCall":
			case "regexpTestCall":
			case "stringCharCodeAtCall":
				return [[index, PositionName.called]];
			case "loadPrivate":
			case "storePrivate":
			case "hasPrivate":
			case "requirePrivate":
				return [[index, PositionName.private]];
			case "arraySpread":
			case "callIterable":
			case "constructIterable":
			case "superConstructIterable":
			case "getIterator":
			case "getAsyncIterator":
				return [[index, PositionName.iterated]];
			default:
				return [];
		}
	}),
);

/** Which `PositionName` the TypeError of an operation shows, if it has one. */
export function namedKind(
	ir: Pick<FamilyIr, "op" | "a">,
	index: number,
): number | undefined {
	const op = ir.op[index]!;
	if (op === Op.Runtime) return NAMED_RUNTIME.get(ir.a[index]!);
	if (op === Op.CallValue || op === Op.CallMethod || isGuardedCall(op))
		return PositionName.called;
	return op === Op.Destructure ? PositionName.iterated : undefined;
}

/** What the passes ask about nearly every operation, as bits per operation. */
const Trait = { terminator: 1, throws: 2, value: 4 } as const;

const TRAITS = (() => {
	const traits = new Uint8Array(LAST_OP + 1).fill(Trait.throws | Trait.value);
	for (const op of [Op.Return, Op.Jump, Op.Branch, Op.Check, Op.Throw, Op.Suspend])
		traits[op] = Trait.terminator;
	for (const op of [
		// Strict equality compares without running code or allocating.
		Op.StrictEq,
		Op.StrictNe,
		Op.UnitEq,
		Op.UnitNe,
		Op.Param,
		Op.Phi,
		Op.Number,
		Op.Undefined,
		Op.Boolean,
		Op.Not,
		Op.TypeOf,
		Op.CaptureRead,
		Op.Element,
		Op.This,
		Op.Invocation,
		Op.Exception,
		Op.String,
		Op.FunctionValue,
		Op.IsEmpty,
		Op.Null,
		Op.IsNullish,
		Op.Resuming,
		Op.Resume,
		Op.ResumeMode,
		Op.Restore,
		Op.CodeUnit,
		Op.IsCallee,
		Op.TypeofIs,
		Op.ModuleInitialize,
		Op.Int32Of,
	])
		traits[op] = Trait.value;
	for (const op of [
		Op.SetGlobal,
		Op.SetNamed,
		Op.SetNamedSloppy,
		Op.SetElement,
		Op.SetElementSloppy,
	])
		traits[op] = Trait.throws;
	traits[Op.CaptureStore] = 0;
	return traits;
})();

export function isTerminator(op: number): boolean {
	return (TRAITS[op]! & Trait.terminator) !== 0;
}

/**
 * Whether an operation's code may leave an exception pending: any that calls the
 * runtime, on its fast or its slow path. Lowering ends the block after each such
 * operation in a protected region with a `Check`, so this must hold for every
 * operation whose code tests for a pending exception.
 */
export function mayThrow(op: number): boolean {
	return (TRAITS[op]! & Trait.throws) !== 0;
}

/** How many fields a `Call` receives after the first, in its argument vector. */
export function furtherFields(ir: FamilyIr, call: number): number {
	const callee = ir.callees[ir.a[call]!]!;
	return callee.kind === "symbol" ? Math.max(0, (callee.fields?.length ?? 0) - 1) : 0;
}

/**
 * A direct call of any function passes up to this many arguments in registers. It tells so
 * by the complement of their count, which is negative, in the place of the count, and
 * leaves out the vector and `new.target`. Every function takes both forms, so no caller has
 * to know what it calls; the runtime always passes a vector.
 */
export const REGISTER_ARGUMENTS = 3;
export const IN_REGISTERS: Signature = {
	parameters: new Array<number>(REGISTER_ARGUMENTS).fill(0xff),
	returns: 0xff,
};

export function passesInRegisters(count: number): boolean {
	return count <= REGISTER_ARGUMENTS;
}

/**
 * Whether a function reads nothing of its arguments but what a direct call can pass in
 * registers, and reads that before anything can collect or reuse a register. Any other
 * function writes such arguments to a vector of its own.
 */
export function readsRegistersAlone(ir: FamilyIr): boolean {
	const { op } = ir;
	return (
		ir.kind !== "module" &&
		op[0] !== Op.Resuming &&
		parametersLead(ir) &&
		parametersOf(ir).every((index) => ir.a[index]! < REGISTER_ARGUMENTS) &&
		!op.includes(Op.Rest) &&
		!op.includes(Op.Invocation) &&
		returnedFields(ir) === 0
	);
}

/** The operations that read a parameter. */
export function parametersOf({ op }: FamilyIr): Array<number> {
	const found: Array<number> = [];
	for (let at = op.indexOf(Op.Param); at >= 0; at = op.indexOf(Op.Param, at + 1))
		found.push(at);
	return found;
}

/** Whether a body reads every parameter before it does anything else. */
export function parametersLead(ir: FamilyIr): boolean {
	let lead = 0;
	while (ir.op[lead] === Op.Param || isConstant(ir.op[lead]!)) lead++;
	return !ir.op.includes(Op.Param, lead);
}

/** A number as text that `Number` reads back, since JSON has no -0, NaN or infinities. */
export function numberText(value: number): string {
	return Object.is(value, -0) ? "-0" : String(value);
}

/** Whether code materializes a value where it is read, so that its operation leaves none. */
export function isConstant(op: number): boolean {
	return op === Op.Number || op === Op.Boolean || op === Op.Undefined || op === Op.Null;
}

/** How a call passes its arguments to a private entry; undefined for the public entry. */
export function calledSignature(ir: FamilyIr, call: number): Signature | undefined {
	const callee = ir.callees[ir.a[call]!]!;
	return callee.kind === "symbol" ? callee.entry?.signature : undefined;
}

/** How many fields every return of a private entry leaves after the first. */
export function returnedFields(ir: FamilyIr): number {
	return ir.c[ir.op.indexOf(Op.Return)] ?? 0;
}

/** Whether an operation defines a value that other operations may read. */
export function definesValue(op: number): boolean {
	return (TRAITS[op]! & Trait.value) !== 0;
}

export function isModuleBinding(op: number): boolean {
	return op === Op.ModuleRead || op === Op.ModuleInitialize || op === Op.ModuleAssign;
}

const SETTLED_CELL = 1 << 30;
const FILLED_CELL = 1 << 29;
/** Above the largest slot, for which the row of a module body has 17 bits. */
const CELL_KINDS_SHIFT = 20;

/** What is known of a module cell besides its slot. */
export interface CellFacts {
	/** Whether it reads as `undefined` while it is empty, like a `var` does. */
	readonly hoisted: boolean;
	/**
	 * Whether it only gets its value from its declaration, so that a read that doesn't throw
	 * gives the value for good. One that is hoisted too may read as `undefined` first and
	 * get several values, but all from module-level code, which can't run during a function
	 * that doesn't pause.
	 */
	readonly settled?: boolean | undefined;
	/** Whether no code can read it before its only declaration gave it a value. */
	readonly filled?: boolean | undefined;
	/** The `Type` bits of what it gets, without the `undefined` of an empty one. */
	readonly kinds?: number | undefined;
}

/**
 * What a `ModuleRead` or the interface of an export calls a module cell. That is the
 * complement of its slot, with what else is known of it, where a read can't throw.
 */
export function moduleCell(
	slot: number,
	{ hoisted, settled, filled, kinds = ANY }: CellFacts,
): number {
	const cell =
		slot |
		(settled ? SETTLED_CELL : 0) |
		(filled ? FILLED_CELL : 0) |
		((ANY & ~kinds) << CELL_KINDS_SHIFT);
	return hoisted || filled ? ~cell : cell;
}

function cellBits(cell: number): number {
	return cell < 0 ? ~cell : cell;
}

export function isSettledCell(cell: number): boolean {
	return (cellBits(cell) & SETTLED_CELL) !== 0;
}

/** Whether a read of the cell finds the value of its declaration, whenever it runs. */
export function isFilledCell(cell: number): boolean {
	return (cellBits(cell) & FILLED_CELL) !== 0;
}

/** The `Type` bits of what a read of the cell gives. */
export function cellKinds(cell: number): number {
	const kinds = ANY & ~(cellBits(cell) >> CELL_KINDS_SHIFT);
	return cell < 0 && !isFilledCell(cell) ? kinds | Type.undefined : kinds;
}

/** A settled cell whose value, where a read gives one, is that of its declaration. */
export function isDeclaredCell(cell: number): boolean {
	return isFilledCell(cell) || (cell >= 0 && isSettledCell(cell));
}

export function cellSlot(cell: number): number {
	return cellBits(cell) & ((1 << CELL_KINDS_SHIFT) - 1);
}

/** The same cell as the runtime takes it, which doesn't know about settled ones. */
export function runtimeCell(cell: number): number {
	return cell < 0 ? ~cellSlot(cell) : cellSlot(cell);
}

export function isGuardedCall(op: number): boolean {
	return op === Op.GuardedCallValue || op === Op.GuardedCallMethod;
}

/**
 * The operands of a guarded call before its arguments: the loaded function, then a
 * method's receiver.
 */
export function guardedPrefix(op: number): number {
	return op === Op.GuardedCallValue ? 1 : 2;
}

/** The entry of a graph's callees for a symbol, so that a module has one name in it. */
export function symbolCallee({ callees }: Graph, symbol: string): number {
	const known = callees.findIndex(
		(callee) => callee.kind === "symbol" && callee.symbol === symbol,
	);
	return known < 0 ? callees.push({ kind: "symbol", symbol }) - 1 : known;
}

/** Whether column `a` of an operation is an index into `callees`. */
export function namesCallee(op: number): boolean {
	return (
		op === Op.Call ||
		op === Op.IsCallee ||
		isGuardedCall(op) ||
		op === Op.FunctionValue ||
		isModuleBinding(op)
	);
}

export function isBinary(op: number): boolean {
	return op >= Op.Add && op <= Op.StrictNe;
}

export function isComparison(op: number): boolean {
	return op >= Op.Lt && op <= Op.StrictNe;
}

/** `&`, `|`, `^` and the shifts, whose Number results are int32, or uint32 for `>>>`. */
export function isBitwise(op: number): boolean {
	return op >= Op.BitAnd && op <= Op.ShiftRightUnsigned;
}

/** The columns of an operation that hold value operands: `a`, `b`, `c`, and the `operands` list `b` starts with `c` entries. */
export const OperandColumn = { a: 1, b: 2, c: 4, list: 8 } as const;
const { a: A, b: B, c: C, list: LIST } = OperandColumn;

/** Per operation: the `OperandColumn`s that hold its value operands. */
export const OPERAND_SHAPE = (() => {
	const shape = new Uint8Array(LAST_OP + 1);
	for (let op = Op.Add; op <= Op.StrictNe; op++) shape[op] = A | B;
	for (const op of [
		Op.Neg,
		Op.Not,
		Op.ToNumber,
		Op.BitNot,
		Op.TypeOf,
		Op.Destructure,
		Op.Element,
		Op.GetNamed,
		Op.Branch,
		Op.Throw,
		Op.ToString,
		Op.IsEmpty,
		Op.IsNullish,
		Op.Await,
		Op.Restore,
		Op.TypeofIs,
		Op.Int32Of,
	])
		shape[op] = A;
	shape[Op.Closure] = shape[Op.IsCallee] = B;
	shape[Op.CaptureStore] = B | C;
	shape[Op.SetGlobal] = C;
	shape[Op.SetNamed] = shape[Op.SetNamedSloppy] = A | C;
	shape[Op.GetElement] = shape[Op.PresentElement] = shape[Op.CodeUnit] = A | B;
	shape[Op.UnitEq] = shape[Op.UnitNe] = A | B;
	shape[Op.UnitElement] = A | B | C;
	shape[Op.PropertyKey] = A | B;
	shape[Op.SetElement] = shape[Op.SetElementSloppy] = A | B | C;
	shape[Op.CallValue] = A | LIST;
	shape[Op.CallMethod] = A | LIST;
	shape[Op.Return] = A | LIST;
	for (const op of [
		Op.Call,
		Op.GuardedCallValue,
		Op.GuardedCallMethod,
		Op.Array,
		Op.Object,
		Op.Jump,
		Op.MathCall,
		Op.BuiltinCall,
		Op.Runtime,
		Op.ModuleInitialize,
		Op.ModuleAssign,
		Op.Suspend,
	])
		shape[op] = LIST;
	return shape;
})();

/** Calls `visit` with every value operand of operation `index`, and its slot for rewriting. */
export function forEachValueOperand(
	ir: {
		readonly op: ArrayLike<number>;
		readonly a: ArrayLike<number>;
		readonly b: ArrayLike<number>;
		readonly c: ArrayLike<number>;
		readonly operands: ArrayLike<number>;
	},
	index: number,
	visit: (value: number, slot: OperandSlot) => void,
): void {
	const shape = OPERAND_SHAPE[ir.op[index]!] ?? 0;
	if ((shape & A) !== 0) visit(ir.a[index]!, "a");
	if ((shape & B) !== 0) visit(ir.b[index]!, "b");
	if ((shape & C) !== 0) visit(ir.c[index]!, "c");
	if ((shape & LIST) !== 0) {
		const end = ir.b[index]! + ir.c[index]!;
		for (let entry = ir.b[index]!; entry < end; entry++)
			visit(ir.operands[entry]!, { list: entry });
	}
}

/** A list of operands up to this long is quicker to go through again than to index. */
export const SHORT_LIST = 16;

/**
 * Finds the places where the operations of a family read a value. Whoever follows many
 * values into one operation asks it about each of them, so a long list of operands is
 * gone through once for all.
 */
export class ReadPlaces {
	readonly #ir: FamilyIr;
	/** Per operation with a long list: the entries that hold each value. */
	readonly #entries = new Map<number, ReadonlyMap<number, ReadonlyArray<number>>>();

	constructor(ir: FamilyIr) {
		this.#ir = ir;
	}

	/** Calls `visit` with each place where an operation reads `value`. */
	forEach(index: number, value: number, visit: (slot: OperandSlot) => void): void {
		const { op, a, b, c, operands } = this.#ir;
		const shape = OPERAND_SHAPE[op[index]!] ?? 0;
		if ((shape & A) !== 0 && a[index] === value) visit("a");
		if ((shape & B) !== 0 && b[index] === value) visit("b");
		if ((shape & C) !== 0 && c[index] === value) visit("c");
		if ((shape & LIST) === 0) return;
		if (c[index]! > SHORT_LIST)
			for (const entry of this.#entriesOf(index).get(value) ?? []) visit({ list: entry });
		else
			for (let entry = b[index]!, end = entry + c[index]!; entry < end; entry++)
				if (operands[entry] === value) visit({ list: entry });
	}

	#entriesOf(index: number): ReadonlyMap<number, ReadonlyArray<number>> {
		const known = this.#entries.get(index);
		if (known !== undefined) return known;
		const { b, c, operands } = this.#ir;
		const entries = new Map<number, Array<number>>();
		for (let entry = b[index]!, end = entry + c[index]!; entry < end; entry++) {
			const same = entries.get(operands[entry]!);
			if (same === undefined) entries.set(operands[entry]!, [entry]);
			else same.push(entry);
		}
		this.#entries.set(index, entries);
		return entries;
	}
}

// Lookups derived from a family, which passes ask of its `FamilyAnalysis`. Each list
// is a column with a start index per owner: owner `k`'s entries run from `start[k]`
// up to, not including, `start[k + 1]`.

export interface PhiIndex {
	/** Per operation: for a phi, each value it receives and the jump that passes it. */
	readonly phiStart: Int32Array;
	readonly phiValues: Int32Array;
	readonly phiJumps: Int32Array;
}

export interface UseIndex {
	/** Per value: the operations that read it, increasing, once per read. */
	readonly userStart: Int32Array;
	readonly users: Int32Array;
}

export interface TakerIndex {
	/**
	 * Per value: the phis that jumps hand it to and the slots that are restored from it,
	 * increasing, once per time. It leads from a value to what follows from it without a
	 * look at all the others that the same jump or suspension passes.
	 */
	readonly takerStart: Int32Array;
	readonly takers: Int32Array;
	/** The jump that hands it to each, or -1 for a slot. */
	readonly takerJumps: Int32Array;
}

export interface PredecessorIndex {
	/** Per block: the block of each edge into it, so a branch with one target twice counts twice. */
	readonly predecessorStart: Int32Array;
	readonly predecessors: Int32Array;
}

// Each list below is filled in two passes over a start column two longer than its
// owners: the first counts owner k's entries into start[k + 2], so that after the
// running sum start[k + 1] is where k's entries begin. The second places each entry
// at start[k + 1]++, which leaves start[k + 1] where k's entries end, so the column
// ends up with the usual meaning and no cursor array or copy is needed.

export function indexPhis(ir: FamilyIr, alloc: Allocator = fresh): PhiIndex {
	const count = ir.length;
	const phiStart = alloc.int32(count + 2);
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump) continue;
		const target = ir.blockStart[ir.a[last]!]!;
		for (let entry = 0; entry < ir.c[last]!; entry++) phiStart[target + entry + 2]!++;
	}
	for (let index = 2; index <= count + 1; index++)
		phiStart[index] = phiStart[index]! + phiStart[index - 1]!;
	const phiValues = alloc.int32(phiStart[count + 1]!);
	const phiJumps = alloc.int32(phiStart[count + 1]!);
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump) continue;
		const target = ir.blockStart[ir.a[last]!]!;
		for (let entry = 0; entry < ir.c[last]!; entry++) {
			const at = phiStart[target + entry + 1]!++;
			phiValues[at] = ir.operands[ir.b[last]! + entry]!;
			phiJumps[at] = last;
		}
	}
	return { phiStart, phiValues, phiJumps };
}

export function indexUses(ir: FamilyIr, alloc: Allocator = fresh): UseIndex {
	const count = ir.length;
	const { op, a, b, c, operands } = ir;
	const userStart = alloc.int32(count + 2);
	for (let index = 0; index < count; index++) {
		const shape = OPERAND_SHAPE[op[index]!] ?? 0;
		if ((shape & A) !== 0) userStart[a[index]! + 2]!++;
		if ((shape & B) !== 0) userStart[b[index]! + 2]!++;
		if ((shape & C) !== 0) userStart[c[index]! + 2]!++;
		if ((shape & LIST) !== 0)
			for (let entry = b[index]!, end = entry + c[index]!; entry < end; entry++)
				userStart[operands[entry]! + 2]!++;
	}
	for (let value = 2; value <= count + 1; value++)
		userStart[value] = userStart[value]! + userStart[value - 1]!;
	const users = alloc.int32(userStart[count + 1]!);
	for (let index = 0; index < count; index++) {
		const shape = OPERAND_SHAPE[op[index]!] ?? 0;
		if ((shape & A) !== 0) users[userStart[a[index]! + 1]!++] = index;
		if ((shape & B) !== 0) users[userStart[b[index]! + 1]!++] = index;
		if ((shape & C) !== 0) users[userStart[c[index]! + 1]!++] = index;
		if ((shape & LIST) !== 0)
			for (let entry = b[index]!, end = entry + c[index]!; entry < end; entry++)
				users[userStart[operands[entry]! + 1]!++] = index;
	}
	return { userStart, users };
}

export function indexTakers(
	ir: FamilyIr,
	{ phiStart, phiValues, phiJumps }: PhiIndex,
	alloc: Allocator = fresh,
): TakerIndex {
	const count = ir.length;
	const saved = savedOperands(ir);
	const takerStart = alloc.int32(count + 2);
	for (const value of phiValues) takerStart[value + 2]!++;
	if (saved !== undefined)
		for (let index = 0; index < count; index++)
			if (ir.op[index] === Op.Restore) takerStart[savedValue(ir, saved, index) + 2]!++;
	for (let value = 2; value <= count + 1; value++)
		takerStart[value] = takerStart[value]! + takerStart[value - 1]!;
	const takers = alloc.int32(takerStart[count + 1]!);
	const takerJumps = alloc.int32(takerStart[count + 1]!);
	for (let index = 0; index < count; index++) {
		for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++) {
			const at = takerStart[phiValues[entry]! + 1]!++;
			takers[at] = index;
			takerJumps[at] = phiJumps[entry]!;
		}
		if (saved !== undefined && ir.op[index] === Op.Restore) {
			const at = takerStart[savedValue(ir, saved, index) + 1]!++;
			takers[at] = index;
			takerJumps[at] = -1;
		}
	}
	return { takerStart, takers, takerJumps };
}

/** Per suspension point of a resumable body: where the operands that it saves start. */
export type SavedOperands = ReadonlyArray<number>;

export function savedOperands(ir: FamilyIr): SavedOperands | undefined {
	if (ir.op[0] !== Op.Resuming) return undefined;
	const start: Array<number> = [];
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Suspend)
			start[ir.a[index]! >>> Suspension.kindBits] = ir.b[index]! + 2;
	return start;
}

/** The value that the slot `restore` reads had when its suspension saved it. */
export function savedValue(ir: FamilyIr, saved: SavedOperands, restore: number): number {
	return ir.operands[saved[ir.c[restore]!]! + ir.b[restore]!]!;
}

export function indexPredecessors(
	ir: FamilyIr,
	alloc: Allocator = fresh,
): PredecessorIndex {
	const { op, a, b, c, blocks, blockStart } = ir;
	const predecessorStart = alloc.int32(blocks + 2);
	for (let block = 0; block < blocks; block++) {
		const last = blockStart[block + 1]! - 1;
		const code = op[last];
		if (code === Op.Jump) predecessorStart[a[last]! + 2]!++;
		else if (code === Op.Branch || code === Op.Check) {
			predecessorStart[b[last]! + 2]!++;
			predecessorStart[c[last]! + 2]!++;
		}
	}
	for (let block = 2; block <= blocks + 1; block++)
		predecessorStart[block] = predecessorStart[block]! + predecessorStart[block - 1]!;
	const predecessors = alloc.int32(predecessorStart[blocks + 1]!);
	for (let block = 0; block < blocks; block++) {
		const last = blockStart[block + 1]! - 1;
		const code = op[last];
		if (code === Op.Jump) predecessors[predecessorStart[a[last]! + 1]!++] = block;
		else if (code === Op.Branch || code === Op.Check) {
			predecessors[predecessorStart[b[last]! + 1]!++] = block;
			predecessors[predecessorStart[c[last]! + 1]!++] = block;
		}
	}
	return { predecessorStart, predecessors };
}

export type OperandSlot = "a" | "b" | "c" | { readonly list: number };

/** Operations whose `b` names an operand list, even an empty one. */
export function hasOperandList(op: number): boolean {
	return ((OPERAND_SHAPE[op] ?? 0) & LIST) !== 0;
}

/** Whether a function has a loop: a block that jumps back. */
export function hasLoop(ir: FamilyIr): boolean {
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Jump && ir.a[last]! <= block) return true;
	}
	return false;
}

export function successors(ir: FamilyIr, block: number): ReadonlyArray<number> {
	const last = ir.blockStart[block + 1]! - 1;
	switch (ir.op[last]) {
		case Op.Jump:
			return [ir.a[last]!];
		case Op.Branch:
		case Op.Check:
			return [ir.b[last]!, ir.c[last]!];
		default:
			return [];
	}
}

/** The block of each operation. */
export function blockOf(ir: FamilyIr, alloc: Allocator = fresh): Int32Array {
	const block = alloc.int32(ir.length);
	for (let index = 0; index < ir.blocks; index++)
		block.fill(index, ir.blockStart[index], ir.blockStart[index + 1]);
	return block;
}

/**
 * A mutable family under construction or rewriting. Blocks list their operations in
 * order; `compact` lays them out in reverse postorder, drops unreachable blocks,
 * splits branch and `Check` edges into blocks with phis and renumbers every reference.
 */
export interface Graph extends FamilyHeader {
	/** Set when the body is complete, since a directive in it can make the function strict. */
	sloppy: boolean;
	readonly op: Array<number>;
	readonly a: Array<number>;
	readonly b: Array<number>;
	readonly c: Array<number>;
	readonly position: Array<number>;
	readonly operands: Array<number>;
	readonly constants: Array<number>;
	readonly callees: Array<CalleeRef>;
	readonly bindings: Array<string>;
	readonly closures: Array<string>;
	readonly vectors: Array<ReadonlyArray<string>>;
	readonly constantRefs: Array<ConstantRef>;
	readonly names: Array<string>;
	readonly literals: Array<ReadonlyArray<LiteralProperty>>;
	/** Per block: phis first, then the body ending in exactly one terminator. */
	readonly blocks: Array<Array<number>>;
	/** Predecessor edges of each block, in the order phi inputs list them. */
	readonly edges: Array<Array<{ readonly from: number; readonly slot: number }>>;
	/** Incoming values of each phi, by predecessor edge, before `compact` turns them into jump arguments. */
	readonly phiInputs: Map<number, Array<number>>;
}

export function emptyGraph(header: FamilyHeader): Graph {
	return {
		name: header.name,
		kind: header.kind,
		params: header.params,
		functionName: header.functionName,
		functionLength: header.functionLength,
		constructible: header.constructible,
		classConstructor: header.classConstructor,
		async: header.async === true,
		generator: header.generator === true,
		sloppy: header.sloppy === true,
		fixedBuiltins: header.fixedBuiltins === true,
		moduleEntry: header.moduleEntry === true,
		entry: header.entry,
		signature: header.signature,
		op: [],
		a: [],
		b: [],
		c: [],
		position: [],
		operands: [],
		constants: [],
		callees: [],
		bindings: [],
		closures: [],
		vectors: [],
		constantRefs: [],
		names: [],
		literals: [],
		blocks: [],
		edges: [],
		phiInputs: new Map(),
	};
}

/** The last operation of `block`, which ends it. */
function terminatorOf(graph: Graph, block: number): number {
	const body = graph.blocks[block]!;
	const last = body[body.length - 1];
	if (last === undefined)
		throw new Error(`${graph.name}: block ${block} has no terminator`);
	return last;
}

/**
 * The reachable blocks in reverse postorder. The search takes a branch's falsy successor
 * first, so a loop body follows its header and a then-block precedes its else-block.
 * Taking the body first would lay it out after all the code following the loop, and every
 * value the loop carries would then stay live across that code.
 */
function reversePostorder(graph: Graph, reached: Uint8Array): Array<number> {
	const { op, a, b, c } = graph;
	const order: Array<number> = [];
	const stack = [0];
	/** Per block on the stack: its successors that are left to visit. */
	const left = [waysOut(op[terminatorOf(graph, 0)]!)];
	reached[0] = 1;
	while (stack.length > 0) {
		const top = stack.length - 1;
		const block = stack[top]!;
		const way = left[top]!;
		if (way === 0) {
			order.push(block);
			stack.pop();
			left.pop();
			continue;
		}
		left[top] = way - 1;
		const last = terminatorOf(graph, block);
		const successor = way === 2 ? c[last]! : op[last] === Op.Jump ? a[last]! : b[last]!;
		if (reached[successor] === 1) continue;
		reached[successor] = 1;
		stack.push(successor);
		left.push(waysOut(op[terminatorOf(graph, successor)]!));
	}
	return order.reverse();
}

function waysOut(terminator: number): number {
	if (terminator === Op.Jump) return 1;
	return terminator === Op.Branch || terminator === Op.Check ? 2 : 0;
}

const identityValue = (value: number): number => value;

function isIndex(value: number, length: number): boolean {
	return value === value >>> 0 && value < length;
}

/** When the graph's numbering survives compaction, only the typed columns need packing. */
function compactInOrder(
	graph: Graph,
	order?: ReadonlyArray<number>,
): FamilyIr | undefined {
	const { op, a, b, c, position, blocks, operands, callees, constantRefs } = graph;
	const { length } = op;
	if (order !== undefined && order.length !== blocks.length) return;
	if (
		a.length !== length ||
		b.length !== length ||
		c.length !== length ||
		position.length !== length
	)
		return;

	let next = 0;
	for (let block = 0; block < blocks.length; block++) {
		if (order !== undefined && order[block] !== block) return;
		const body = blocks[block]!;
		// Inserting at entry gives an operation a new index but an earlier position in its block.
		for (let entry = 0; entry < body.length; entry++) if (body[entry] !== next++) return;
	}
	if (next !== length) return;

	let operand = 0;
	let callee = 0;
	let constantRef = 0;
	for (let index = 0; index < length; index++) {
		const code = op[index]!;
		if (code === Op.Phi) return;
		const shape = OPERAND_SHAPE[code]!;
		const first = a[index]!;
		const second = b[index]!;
		const third = c[index]!;
		if ((shape & A) !== 0 && !isIndex(first, length)) return;
		if ((shape & B) !== 0 && !isIndex(second, length)) return;
		if ((shape & C) !== 0 && !isIndex(third, length)) return;
		if (code === Op.Jump && !isIndex(first, blocks.length)) return;
		if (
			(code === Op.Branch || code === Op.Check) &&
			(!isIndex(second, blocks.length) || !isIndex(third, blocks.length))
		)
			return;
		// The canonical pool visits every list in layout order, including empty lists.
		if ((shape & LIST) !== 0) {
			if (second !== operand || !isIndex(third, operands.length - operand + 1)) return;
			const end = operand + third;
			for (; operand < end; operand++) if (!isIndex(operands[operand]!, length)) return;
		}
		// Compaction orders these tables by first use and removes unreferenced entries.
		if (namesCallee(code)) {
			if (!isIndex(first, callee + 1) || callees[first] === undefined) return;
			if (first === callee) callee++;
		} else if (code === Op.ConstantRead) {
			if (!isIndex(first, constantRef + 1) || constantRefs[first] === undefined) return;
			if (first === constantRef) constantRef++;
		}
	}
	if (
		operand !== operands.length ||
		callee !== callees.length ||
		constantRef !== constantRefs.length
	)
		return;

	const blockStart = new Int32Array(blocks.length + 1);
	for (let block = 0; block < blocks.length; block++)
		blockStart[block + 1] = blockStart[block]! + blocks[block]!.length;
	return familyIr(graph, {
		length,
		op: new Uint8Array(op),
		a: new Int32Array(a),
		b: new Int32Array(b),
		c: new Int32Array(c),
		position: new Int32Array(position),
		blocks: blocks.length,
		blockStart,
		operands: new Int32Array(operands),
		constants: new Float64Array(graph.constants),
		callees: callees.slice(),
		bindings: graph.bindings,
		closures: graph.closures,
		vectors: graph.vectors,
		constantRefs: constantRefs.slice(),
		names: graph.names,
		literals: graph.literals,
	});
}

/**
 * Lays a graph out as compact SSA. `replace` forwards removed values (collapsed
 * phis, folded operations) to their replacement. A phi's inputs come from
 * `phiInputs`, aligned with the predecessor edges in `edges`, or, for a graph read
 * back from compact SSA, from the predecessors' existing jump arguments. `placed`
 * receives where each operation of the graph went, or -1 for one that is gone.
 *
 * Every pass that changes a family ends here, so it works on plain columns: an array or
 * a callback per operation or block would cost more than the rest of the layout.
 */
export function compact(
	graph: Graph,
	replace: (value: number) => number = identityValue,
	placed?: (index: Int32Array) => void,
): FamilyIr {
	const { op, a, b, c, position, operands, blocks, phiInputs } = graph;
	const canKeepOrder =
		replace === identityValue && placed === undefined && phiInputs.size === 0;
	const straightLine =
		canKeepOrder && blocks.length === 1 && waysOut(op[terminatorOf(graph, 0)]!) === 0;
	if (straightLine) {
		const packed = compactInOrder(graph);
		if (packed !== undefined) return packed;
	}
	const reached = new Uint8Array(blocks.length);
	const order = reversePostorder(graph, reached);
	if (canKeepOrder && !straightLine) {
		const packed = compactInOrder(graph, order);
		if (packed !== undefined) return packed;
	}

	/** What a jump passes on, where that isn't its own list. */
	const jumpArguments = new Map<number, ReadonlyArray<number>>();
	/** The blocks that carry an edge of a branch into a block with phis; see `routed`. */
	const edges: Array<{ branch: number; target: number; passes: ReadonlyArray<number> }> =
		[];
	/** Per branch and way out of it, `2 * branch + slot`: its entry in `edges`. */
	const routed = new Map<number, number>();
	if (phiInputs.size > 0)
		for (const block of order) {
			const phis = blocks[block]!.filter((index) => op[index] === Op.Phi);
			if (!phis.some((phi) => phiInputs.has(phi))) continue;
			graph.edges[block]!.forEach(({ from, slot }, edge) => {
				if (reached[from] === 0) return;
				const passes = phis.map((phi, at) => {
					const inputs = phiInputs.get(phi);
					return inputs ? inputs[edge]! : existingJumpArgument(graph, from, block, at);
				});
				const last = terminatorOf(graph, from);
				if (op[last] === Op.Jump) jumpArguments.set(last, passes);
				// A branch or exceptional edge: route it through a block that only jumps.
				else
					routed.set(
						2 * last + slot,
						edges.push({ branch: last, target: block, passes }) - 1,
					);
			});
		}

	const valueIndex = new Int32Array(op.length).fill(-1);
	const blockIndex = new Int32Array(blocks.length);
	const edgeIndex = new Int32Array(edges.length);
	/** Edge blocks follow the branch that owns them, in the order they were made. */
	const edgesOf = (last: number): ReadonlyArray<number> => {
		if (edges.length === 0) return [];
		return [routed.get(2 * last), routed.get(2 * last + 1)]
			.filter((edge) => edge !== undefined)
			.sort((one, other) => one - other);
	};
	let length = 0;
	let count = 0;
	for (const block of order) {
		const body = blocks[block]!;
		blockIndex[block] = count++;
		for (let entry = 0; entry < body.length; entry++) valueIndex[body[entry]!] = length++;
		if (edges.length > 0)
			for (const edge of edgesOf(body[body.length - 1]!)) {
				edgeIndex[edge] = count++;
				length++;
			}
	}
	placed?.(valueIndex);
	const resolve = (value: number): number => {
		const mapped = valueIndex[replace(value)];
		if (mapped === undefined || mapped < 0)
			throw new Error(`${graph.name}: operand v${value} is not laid out`);
		return mapped;
	};

	const outOp = new Uint8Array(length);
	const outA = new Int32Array(length);
	const outB = new Int32Array(length);
	const outC = new Int32Array(length);
	const outPosition = new Int32Array(length);
	const outOperands: Array<number> = [];
	const blockStart = new Int32Array(count + 1);
	// Only the callees and constants the laid-out operations still name stay in their
	// tables: emission resolves every entry through facts, and a summary lists only
	// the reads and calls of operations, so an entry left behind by code that turned
	// out unreachable would have no fact to resolve it.
	const callees: Array<CalleeRef> = [];
	const calleeIndex = new Map<number, number>();
	const constantRefs: Array<ConstantRef> = [];
	const constantRefIndex = new Map<number, number>();
	let at = 0;
	let laidOut = 0;
	for (const block of order) {
		blockStart[laidOut++] = at;
		const body = blocks[block]!;
		for (let entry = 0; entry < body.length; entry++) {
			const index = body[entry]!;
			const code = op[index]!;
			let first = a[index]!;
			let second = b[index]!;
			let third = c[index]!;
			const shape = OPERAND_SHAPE[code]!;
			if (code === Op.Jump) {
				const passes = jumpArguments.get(index);
				const start = outOperands.length;
				if (passes) for (const value of passes) outOperands.push(resolve(value));
				else
					for (let item = second, end = second + third; item < end; item++)
						outOperands.push(resolve(operands[item]!));
				first = blockIndex[first]!;
				second = start;
				third = outOperands.length - start;
			} else if (code === Op.Branch || code === Op.Check) {
				if (code === Op.Branch) first = resolve(first);
				const truthy = routed.get(2 * index);
				const falsy = routed.get(2 * index + 1);
				second = truthy === undefined ? blockIndex[second]! : edgeIndex[truthy]!;
				third = falsy === undefined ? blockIndex[third]! : edgeIndex[falsy]!;
			} else {
				if ((shape & A) !== 0) first = resolve(first);
				if ((shape & LIST) !== 0) {
					const start = outOperands.length;
					for (let item = second, end = second + third; item < end; item++)
						outOperands.push(resolve(operands[item]!));
					second = start;
				} else {
					if ((shape & B) !== 0) second = resolve(second);
					if ((shape & C) !== 0) third = resolve(third);
				}
				if (namesCallee(code)) {
					let named = calleeIndex.get(first);
					if (named === undefined) {
						named = callees.push(graph.callees[first]!) - 1;
						calleeIndex.set(first, named);
					}
					first = named;
				} else if (code === Op.ConstantRead) {
					let named = constantRefIndex.get(first);
					if (named === undefined) {
						named = constantRefs.push(graph.constantRefs[first]!) - 1;
						constantRefIndex.set(first, named);
					}
					first = named;
				}
			}
			outOp[at] = code;
			outA[at] = first;
			outB[at] = second;
			outC[at] = third;
			outPosition[at] = position[index]!;
			at++;
		}
		if (edges.length > 0)
			for (const edge of edgesOf(body[body.length - 1]!)) {
				const { branch, target, passes } = edges[edge]!;
				blockStart[laidOut++] = at;
				outOp[at] = Op.Jump;
				outA[at] = blockIndex[target]!;
				outB[at] = outOperands.length;
				for (const value of passes) outOperands.push(resolve(value));
				outC[at] = passes.length;
				outPosition[at] = position[branch]!;
				at++;
			}
	}
	blockStart[count] = at;
	return familyIr(graph, {
		length,
		op: outOp,
		a: outA,
		b: outB,
		c: outC,
		position: outPosition,
		blocks: count,
		blockStart,
		operands: new Int32Array(outOperands),
		constants: new Float64Array(graph.constants),
		callees,
		bindings: graph.bindings,
		closures: graph.closures,
		vectors: graph.vectors,
		constantRefs,
		names: graph.names,
		literals: graph.literals,
	});
}

/**
 * Creates every `FamilyIr`, from one literal: V8 then compiles the passes for a single
 * hidden class, where a copy by spread would add another and deoptimize them all.
 */
export function familyIr(
	header: FamilyHeader,
	body: Omit<FamilyIr, keyof FamilyHeader>,
): FamilyIr {
	return {
		name: header.name,
		kind: header.kind,
		params: header.params,
		functionName: header.functionName,
		functionLength: header.functionLength,
		constructible: header.constructible,
		classConstructor: header.classConstructor,
		async: header.async === true,
		generator: header.generator === true,
		sloppy: header.sloppy === true,
		fixedBuiltins: header.fixedBuiltins === true,
		moduleEntry: header.moduleEntry === true,
		entry: header.entry,
		signature: header.signature,
		length: body.length,
		op: body.op,
		a: body.a,
		b: body.b,
		c: body.c,
		position: body.position,
		blocks: body.blocks,
		blockStart: body.blockStart,
		operands: body.operands,
		constants: body.constants,
		callees: body.callees,
		bindings: body.bindings,
		closures: body.closures,
		vectors: body.vectors,
		constantRefs: body.constantRefs,
		names: body.names,
		literals: body.literals,
	};
}

/**
 * Whether two revisions of one family are the same but for their headers, which it leaves
 * to the caller. Table entries that are equal but not identical count as a difference.
 */
export function sameBody(one: FamilyIr, other: FamilyIr): boolean {
	return (
		one.length === other.length &&
		one.blocks === other.blocks &&
		sameIntegers(one.op, other.op) &&
		sameIntegers(one.a, other.a) &&
		sameIntegers(one.b, other.b) &&
		sameIntegers(one.c, other.c) &&
		sameIntegers(one.position, other.position) &&
		sameIntegers(one.blockStart, other.blockStart) &&
		sameIntegers(one.operands, other.operands) &&
		sameEntries(one.constants, other.constants) &&
		sameEntries(one.callees, other.callees) &&
		sameEntries(one.bindings, other.bindings) &&
		sameEntries(one.closures, other.closures) &&
		sameEntries(one.vectors, other.vectors) &&
		sameEntries(one.constantRefs, other.constantRefs) &&
		sameEntries(one.names, other.names) &&
		sameEntries(one.literals, other.literals)
	);
}

/** Apart from `sameEntries`, whose loop is slow for the many kinds of arrays it sees. */
function sameIntegers<Column extends Int32Array | Uint8Array>(
	one: Column,
	other: Column,
): boolean {
	const { length } = one;
	if (length !== other.length) return false;
	for (let index = 0; index < length; index++)
		if (one[index] !== other[index]) return false;
	return true;
}

/** Compares with `Object.is`, since 0 and -0 are different constants and NaN is one. */
function sameEntries<Entry>(one: ArrayLike<Entry>, other: ArrayLike<Entry>): boolean {
	if (one.length !== other.length) return false;
	for (let index = 0; index < one.length; index++)
		if (!Object.is(one[index], other[index])) return false;
	return true;
}

function existingJumpArgument(
	graph: Graph,
	predecessor: number,
	block: number,
	phi: number,
): number {
	const body = graph.blocks[predecessor]!;
	const last = body[body.length - 1]!;
	if (graph.op[last] !== Op.Jump || graph.a[last] !== block)
		throw new Error(`${graph.name}: phi input from block ${predecessor} has no jump`);
	return graph.operands[graph.b[last]! + phi]!;
}

/** What a rewriting pass replaced each value by. */
export class Forwarding {
	readonly #by = new Map<number, number>();

	set(value: number, by: number): void {
		this.#by.set(value, by);
	}

	/**
	 * What stands for a value in the end. Replacements that were replaced themselves make a
	 * chain, so each value on it leads straight to its end from then on.
	 */
	readonly find = (value: number): number => {
		let found = value;
		for (let next = this.#by.get(found); next !== undefined; next = this.#by.get(found))
			found = next;
		for (let at = value; at !== found;) {
			const next = this.#by.get(at)!;
			this.#by.set(at, found);
			at = next;
		}
		return found;
	};
}

/**
 * Adds `column` to `to`, which can grow. Every pass copies all columns of a family, and a
 * loop does that some ten times faster than spreading or `Array.from`, which iterate a
 * typed array.
 */
function addAll<Entry>(to: Array<Entry>, column: ArrayLike<Entry>): void {
	const { length } = column;
	for (let index = 0; index < length; index++) to.push(column[index]!);
}

/** A graph holding the operations of a compact family, for rewriting passes. */
export function toGraph(ir: FamilyIr): Graph {
	const graph = emptyGraph(ir);
	addAll(graph.op, ir.op);
	addAll(graph.a, ir.a);
	addAll(graph.b, ir.b);
	addAll(graph.c, ir.c);
	addAll(graph.position, ir.position);
	addAll(graph.operands, ir.operands);
	addAll(graph.constants, ir.constants);
	addAll(graph.callees, ir.callees);
	addAll(graph.bindings, ir.bindings);
	addAll(graph.closures, ir.closures);
	addAll(graph.vectors, ir.vectors);
	addAll(graph.constantRefs, ir.constantRefs);
	addAll(graph.names, ir.names);
	addAll(graph.literals, ir.literals);
	for (let block = 0; block < ir.blocks; block++) {
		const body: Array<number> = [];
		const end = ir.blockStart[block + 1]!;
		for (let index = ir.blockStart[block]!; index < end; index++) body.push(index);
		graph.blocks.push(body);
		graph.edges.push([]);
	}
	return graph;
}

/**
 * The canonical bytes of a family: every operation, operand, constant and name it
 * refers to, without source positions. Two families with equal bytes compile to the
 * same code under equal inputs, so a digest of these bytes identifies the body
 * independently of its siblings and of where it sits in the file. `words` and `text` hold
 * what else the bytes should tell apart, and take on the family's own.
 */
export function canonicalBytes(
	ir: FamilyIr,
	words: Array<number> = [],
	text: Array<string> = [],
): Uint8Array {
	const string = (value: string) => {
		words.push(text.length);
		text.push(value);
	};
	string(ir.name);
	string(ir.kind);
	string(ir.functionName);
	words.push(
		ir.params,
		ir.functionLength,
		ir.constructible ? 1 : 0,
		ir.classConstructor === "derived" ? 2 : ir.classConstructor === "base" ? 1 : 0,
		(ir.async ? 1 : 0) |
			(ir.generator ? 2 : 0) |
			(ir.moduleEntry ? 4 : 0) |
			(ir.sloppy ? 8 : 0) |
			(ir.fixedBuiltins ? 16 : 0),
		ir.length,
		ir.blocks,
		ir.operands.length,
		ir.constants.length,
	);
	for (const callee of ir.callees) {
		if (callee.kind === "import") {
			string("import");
			string(callee.specifier);
			string(callee.imported);
		} else if (callee.kind === "local") {
			string("local");
			string(callee.family);
		} else {
			string("symbol");
			string(callee.symbol);
		}
	}
	words.push(ir.bindings.length);
	for (const binding of ir.bindings) string(binding);
	words.push(ir.closures.length);
	for (const closure of ir.closures) string(closure);
	words.push(ir.vectors.length);
	for (const vector of ir.vectors) {
		words.push(vector.length);
		for (const binding of vector) string(binding);
	}
	words.push(ir.constantRefs.length);
	for (const ref of ir.constantRefs) {
		string(ref.specifier ?? "");
		words.push(constantRefKind(ref));
		string(ref.name);
		string(ref.local ?? "");
	}
	words.push(ir.names.length);
	for (const name of ir.names) string(name);
	words.push(ir.literals.length);
	for (const literal of ir.literals) {
		words.push(literal.length);
		for (const property of literal) {
			string(property.kind);
			string(property.name);
		}
	}
	const encodedText = new TextEncoder().encode(JSON.stringify(text));
	const columns = [ir.op, ir.a, ir.b, ir.c, ir.blockStart, ir.operands];
	let size = 1 + words.length;
	for (const column of columns) size += column.length;
	const bytes = new Uint8Array(size * 4 + ir.constants.byteLength + encodedText.length);
	const body = new Int32Array(bytes.buffer, 0, size);
	body[0] = words.length;
	body.set(words, 1);
	let at = 1 + words.length;
	for (const column of columns) {
		body.set(column, at);
		at += column.length;
	}
	const constants = new DataView(bytes.buffer, size * 4);
	for (const [index, constant] of ir.constants.entries())
		constants.setBigUint64(index * 8, doubleBits(constant), true);
	bytes.set(encodedText, size * 4 + ir.constants.byteLength);
	return bytes;
}

/** An arguments object that is only built when a use needs it. */
export interface ArgumentsObject {
	/** Whether it has a `callee`, as one of sloppy code does. */
	readonly sloppy: boolean;
}

/** How the uses of a rest array or an arguments object get by without it. */
export interface ArgumentVector {
	/** With fewer incoming arguments than this it is built up front. */
	readonly minimum: number;
	/**
	 * Whether a use may find out that it needs the object after all. That use builds it in
	 * the place of this value, where later uses find it, so the value has to be in memory.
	 */
	readonly built: boolean;
	/** Nothing for a rest array. */
	readonly object?: ArgumentsObject;
}

export interface ArgumentVectors {
	/** By the value that stands for the arguments, and for an object by its `Rest` as well. */
	readonly of: ReadonlyMap<number, ArgumentVector>;
	/** The calls through `call` or `apply` that take such a value, by their index. */
	readonly calls: ReadonlyMap<number, number>;
}

/** Which operand an operation passes on as the last arguments, by its name. */
const SPREAD_OPERANDS: Readonly<Partial<Record<RuntimeName, number>>> = {
	callIterable: 3,
	constructIterable: 2,
	superConstructIterable: 3,
	superConstructSpread: 3,
};
/** Which operand of the runtime operation `index` is a list or iterable of last arguments. */
export function spreadOperand(ir: FamilyIr, index: number): number {
	return SPREAD_OPERANDS[RUNTIME[ir.a[index]!]!.name] ?? -1;
}

/** The greatest count of arguments that a fixed read may ask for. */
const MAX_FIXED_COUNT = 0xfff;

/**
 * Finds the rest arrays and arguments objects whose uses can read the incoming vector.
 *
 * A fixed index that is absent has the object built up front, as an inherited getter can
 * retain the receiver and change subsequent reads. `present` says which reads only run once
 * a test of the length found their argument, by those of the length. A computed index, `f.apply(x, arguments)`
 * and `slice.call(arguments)` only turn out to need the object when they run, for an index
 * past the end or a method that isn't the original one. A rest array has the first and the
 * second of these uses, and `f(...rest)`, which builds it when Arrays iterate in another way.
 *
 * An object that maps parameters has their cells as further operands. The front end leaves
 * those out where no write can pass through the object in either direction.
 */
export function argumentVectors(
	ir: FamilyIr,
	{ users, userStart }: UseIndex,
	present: (lengths: ReadonlyArray<number>, read: number, count: number) => boolean,
): ArgumentVectors {
	const of = new Map<number, ArgumentVector>();
	const calls = new Map<number, number>();
	const found = { of, calls };
	if (ir.async || ir.generator) return found;
	for (let rest = 0; rest < ir.length; rest++) {
		if (ir.op[rest] !== Op.Rest) continue;
		let producer = rest;
		let sloppy = false;
		const user = users[userStart[rest]!]!;
		if (
			userStart[rest + 1]! - userStart[rest]! === 1 &&
			ir.op[user] === Op.Runtime &&
			RUNTIME[ir.a[user]!]!.name === "argumentsObject" &&
			ir.operands[ir.b[user]!] === rest
		) {
			const kind = ir.operands[ir.b[user]! + 1]!;
			if (ir.a[rest] !== 0 || ir.c[user] !== 3 || ir.op[kind] !== Op.Boolean) continue;
			producer = user;
			sloppy = ir.a[kind] === 1;
		}
		const base = ir.a[rest]!;
		const forwarded: Array<number> = [];
		const lengths: Array<number> = [];
		const fixed: Array<{ read: number; count: number }> = [];
		let built = false;
		const end = userStart[producer + 1]!;
		let at = userStart[producer]!;
		if (at === end) continue;
		for (; at < end; at++) {
			const use = users[at]!;
			const key = ir.b[use]!;
			if (forwardsArguments(ir, use, producer, producer !== rest)) {
				forwarded.push(use);
				built = true;
				continue;
			}
			if (ir.a[use] !== producer) break;
			if (ir.op[use] === Op.GetNamed && ir.names[key] === "length") {
				lengths.push(use);
				continue;
			}
			if (ir.op[use] !== Op.GetElement || key === producer) break;
			const count = fixedCount(ir, key, base);
			if (count !== undefined) fixed.push({ read: use, count });
			else if (producer !== rest) built = true;
			else break;
		}
		if (at < end) continue;
		let minimum = 0;
		for (const { read, count } of fixed)
			if (count > minimum && !present(lengths, read, count - base)) minimum = count;
		const vector: ArgumentVector =
			producer === rest ? { minimum, built } : { minimum, built, object: { sloppy } };
		of.set(rest, vector);
		of.set(producer, vector);
		for (const call of forwarded) calls.set(call, producer);
	}
	return found;
}

/** How many arguments there have to be for the read of a fixed index `key` to find one. */
export function fixedCount(ir: FamilyIr, key: number, base: number): number | undefined {
	if (ir.op[key] !== Op.Number) return undefined;
	const offset = ir.constants[ir.a[key]!]!;
	const count = base + offset + 1;
	return Number.isInteger(offset) && offset >= 0 && count <= MAX_FIXED_COUNT
		? count
		: undefined;
}

/**
 * Whether `use` is `f.apply(x, value)`, `f(...value)` for a rest array, or, for an arguments object, `f.call(value)` with at
 * most one operand after it.
 */
function forwardsArguments(
	ir: FamilyIr,
	use: number,
	value: number,
	isObject: boolean,
): boolean {
	const operands = ir.operands.subarray(ir.b[use], ir.b[use]! + ir.c[use]!);
	if (ir.op[use] === Op.Runtime) {
		const at = isObject ? -1 : spreadOperand(ir, use);
		return at > 0 && operands.indexOf(value) === at && operands.lastIndexOf(value) === at;
	}
	if (ir.op[use] !== Op.CallMethod) return false;
	const method = ir.a[use]!;
	if (ir.op[method] !== Op.GetNamed) return false;
	const name = ir.names[ir.b[method]!];
	const position =
		name === "apply" && operands.length === 3
			? 2
			: isObject && name === "call" && operands.length <= 3
				? 1
				: -1;
	return (
		position > 0 &&
		operands.indexOf(value) === position &&
		operands.lastIndexOf(value) === position
	);
}

/** A comparison against these literals needs only a boxed word or nullish check. */
export function equalityImmediate(op: number, strict: boolean): boolean {
	return op === Op.Null || op === Op.Undefined || (strict && op === Op.Boolean);
}

export function literalCodeUnit(ir: FamilyIr, value: number): number | undefined {
	if (ir.op[value] !== Op.String) return undefined;
	const text = ir.names[ir.a[value]!]!;
	if (text.length !== 1) return undefined;
	const unit = text.charCodeAt(0);
	// The literal pool encodes UTF-8. Leave isolated surrogates to the ordinary literal path.
	return unit >= 0xd800 && unit <= 0xdfff ? undefined : unit;
}
