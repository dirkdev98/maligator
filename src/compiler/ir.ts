import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";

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
	/** a: index into `bindings`. A closure's read of an owner binding. */
	CaptureRead: 36,
	/**
	 * a: index into `bindings`, b: value, c: a `Captures` vector. Publishes an owner
	 * binding to the closures over that vector.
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
	 * when `object` is a call whose result is, or zero. `object.name`.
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
	 * a: index into `MATH_INTRINSICS`, b: first argument in `operands`, c: argument
	 * count. `Math.<name>(...args)` on the global `Math`, which the optimizer forms
	 * only where reading `Math` and its member later is unobservable. While the
	 * runtime reports every primordial binding unmodified, it computes the builtin
	 * directly; otherwise it reads `Math`, the member, and calls it.
	 */
	MathCall: 55,
	/**
	 * A new capture vector, one slot per binding of the owner's layout. A family has
	 * one for its own bindings, and a `for (let ...)` loop whose head creates closures
	 * over the loop's bindings has one per iteration, so those closures see that
	 * iteration's copies.
	 */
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
	 * a: module body callee, b: name index, or -1 for a cell no binding names, c: slot of
	 * the cell, complemented when an empty one reads as `undefined` like a `var` does.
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
	 * a: callee index, b: value. Whether the value is a function whose code is the
	 * callee's, as a guarded call tests it.
	 */
	IsCallee: 87,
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

/** The `Math` members a `MathCall` names, and how many arguments each converts. */
export const MATH_INTRINSICS = [
	{ name: "sqrt", arity: 1 },
	{ name: "floor", arity: 1 },
	{ name: "ceil", arity: 1 },
	{ name: "trunc", arity: 1 },
	{ name: "round", arity: 1 },
	{ name: "abs", arity: 1 },
	{ name: "max", arity: -1 },
	{ name: "min", arity: -1 },
] as const;

// Match the native concatenation helper's bounded scratch space.
export const STRING_CONCAT_MAX_INPUTS = 64;

/**
 * The operations `Runtime` performs, by index, as `MalPocRuntimeFunction` in the
 * pack's `mal_poc.h` numbers them. Negative arities encode a minimum operand count.
 */
export const RUNTIME = [
	/** `new callee(...arguments)`: callee, source spelling, then the arguments. */
	{ name: "construct", operands: -2 },
	/** `new callee(...array)`: callee, source spelling, then the argument array. */
	{ name: "constructSpread", operands: 3 },
	/** A call with an argument array: callee, receiver, argument array, source spelling. */
	{ name: "callSpread", operands: 4 },
	/** Appends each value after the array's last element: the array, then the values. */
	{ name: "arrayAppend", operands: -1 },
	/** Appends what iterating a value yields after the array's last element: array, iterable, source spelling or undefined for an argument list. */
	{ name: "arraySpread", operands: 3 },
	/**
	 * GetIterator(iterable, sync): an iterator record, the iterator and its `next`
	 * method, which only the other iterator operations read.
	 */
	{ name: "getIterator", operands: 2 },
	/**
	 * IteratorStepValue on a record: the next value, or the empty marker `IsEmpty`
	 * tests for once the iterator is done. The runtime steps a builtin array
	 * iterator without calling its `next` while nothing could observe the difference.
	 */
	{ name: "iteratorStep", operands: 1 },
	/** IteratorClose of a record for a normal completion: calls `return` and checks its result. */
	{ name: "iteratorClose", operands: 1 },
	/**
	 * IteratorClose of a record for a throw completion: calls `return` and discards
	 * what it returns or throws, so the original exception propagates. An isolate's
	 * termination stays pending.
	 */
	{ name: "iteratorCloseQuietly", operands: 1 },
	/**
	 * RequireObjectCoercible for a destructuring pattern: the value, the first
	 * property name the pattern reads, and the source text V8's message names the
	 * value by, each a string or undefined.
	 */
	{ name: "requireDestructurable", operands: 3 },
	/**
	 * CopyDataProperties into a new object, for a rest property: the source, then
	 * the names the pattern listed before the rest, which it leaves out.
	 */
	{ name: "objectRest", operands: -1 },
	{ name: "instanceOf", operands: 2 },
	{ name: "classHeritage", operands: 1 },
	{ name: "classLink", operands: 4 },
	{ name: "defineMethod", operands: 3 },
	{ name: "defineGetter", operands: 3 },
	{ name: "defineSetter", operands: 3 },
	{ name: "defineField", operands: 3 },
	{ name: "superConstruct", operands: -3 },
	{ name: "superConstructSpread", operands: 4 },
	{ name: "superGet", operands: 3 },
	{ name: "superSet", operands: 5 },
	{ name: "requireThis", operands: 1 },
	{ name: "uninitialized", operands: 1 },
	/** A derived constructor's raw result: the value, else for undefined the receiver, empty before super(). */
	{ name: "derivedReturn", operands: 2 },
	{ name: "key", operands: 1 },
	{ name: "getPrototype", operands: 1 },
	{ name: "privateName", operands: 0 },
	{ name: "definePrivate", operands: 3 },
	{ name: "loadPrivate", operands: 2 },
	{ name: "storePrivate", operands: 3 },
	{ name: "hasPrivate", operands: 2 },
	{ name: "newContext", operands: 1 },
	{ name: "rawContext", operands: 2 },
	{ name: "readContext", operands: 3 },
	{ name: "initializeContext", operands: 3 },
	{ name: "assignContext", operands: 4 },
	{ name: "copyContext", operands: 1 },
	{ name: "bigintLiteral", operands: 1 },
	{ name: "literalDefine", operands: 4 },
	{ name: "literalProto", operands: 2 },
	{ name: "assignPrivateMethod", operands: 3 },
	{ name: "hostRead", operands: 1 },
	{ name: "moduleNamespace", operands: 1 },
	{ name: "populateNamespace", operands: 2 },
	{ name: "requireCommonJS", operands: 1 },
	{ name: "requireFunction", operands: 2 },
	{ name: "snapshotCommonJSExport", operands: 2 },
	{ name: "evaluateModule", operands: 1 },
	/** Imports a namespace with its initializer array, or undefined when the host already installed it. */
	{ name: "importModule", operands: 3 },
	{ name: "objectSpread", operands: 2 },
	{ name: "toNumeric", operands: 1 },
	{ name: "numericUpdate", operands: 2 },
	{ name: "privateAccessorGet", operands: 2 },
	{ name: "privateAccessorSet", operands: 3 },
	{ name: "sloppyThis", operands: 1 },
	{ name: "argumentsObject", operands: -3 },
	{ name: "assignConstant", operands: 0 },
	{ name: "bindThis", operands: 3 },
	{ name: "hasProperty", operands: 2 },
	{ name: "deleteProperty", operands: 3 },
	{ name: "deleteSuper", operands: 0 },
	{ name: "globalObject", operands: 0 },
	{ name: "arrayAppendHoles", operands: 2 },
	{ name: "stringCodeUnits", operands: 1 },
	{ name: "regexpLiteral", operands: 2 },
	{ name: "forInKeys", operands: 1 },
	{ name: "forInHas", operands: 3 },
	{ name: "templateObject", operands: 2 },
	{ name: "importMeta", operands: -2 },
	/** The result promise of an async function call, before its body runs. */
	{ name: "asyncStart", operands: 0 },
	/** Settles an async function's result promise: the promise, then the returned value. */
	{ name: "asyncResolve", operands: 2 },
	/** Rejects an async function's result promise: the promise, then the thrown value. */
	{ name: "asyncReject", operands: 2 },
	{ name: "jsonModule", operands: 1 },
	{ name: "getAsyncIterator", operands: 1 },
	{ name: "iteratorInvoke", operands: 4 },
	{ name: "iteratorResult", operands: 1 },
	{ name: "missingIteratorThrow", operands: 0 },
	/**
	 * Makes a CommonJS entry's `module` the main module, before its body runs:
	 * `process.mainModule`, and `require.main` for every `require` created afterwards.
	 */
	{ name: "setMainModule", operands: 1 },
	/**
	 * Evaluates the program's modules through module records, in the evaluation
	 * order of top-level await and deferred imports. The first operand holds each
	 * module's body, or undefined for a module without one, followed by an array of
	 * its module requests in source order: the index of a module it imports, or its
	 * bitwise complement for an `import defer`. The entry comes first. The second
	 * holds each namespace a dynamic or deferred import reads, followed by its
	 * module's index.
	 */
	{ name: "evaluateModuleGraph", operands: 3 },
	{ name: "attachCreatedRequire", operands: 2 },
	/** The deferred namespace of a module, which evaluates it on first property access. */
	{ name: "deferredNamespace", operands: 1 },
	{ name: "newDisposeCapability", operands: 0 },
	{ name: "addDisposableResource", operands: 3 },
	{ name: "disposeScope", operands: 3 },
	{ name: "disposeScopeStep", operands: 3 },
	{ name: "assetHandle", operands: 1 },
	{ name: "importRegisteredModule", operands: 2 },
	{ name: "withObject", operands: 1 },
	{ name: "withHasBinding", operands: 2 },
	{ name: "withGetBinding", operands: 3 },
	{ name: "withSetBinding", operands: 4 },
	{ name: "publishSourceBuiltin", operands: 2 },
	/**
	 * GlobalDeclarationInstantiation of a script: the module body's function value,
	 * then a kind, a name and a cell slot or function value per declaration, as
	 * `MalPocScriptDeclaration` describes.
	 */
	{ name: "scriptDeclarations", operands: -1 },
	/** Sloppy `delete name` of a free identifier, which a global lexical binding refuses. */
	{ name: "deleteGlobal", operands: 1 },
	{ name: "hasModuleNamespace", operands: 1 },
	{ name: "importModuleRequest", operands: 4 },
	/** Converts a substitution with the string hint and leaves Numbers in their unformatted form. */
	{ name: "templatePart", operands: 1 },
	/** Checks the prefix length after a substitution and its following quasi. */
	{ name: "templateLength", operands: 3 },
	/** Builds text from already coerced String or Number parts. */
	{ name: "templateConcat", operands: -2 },
	{ name: "regexpExecCall", operands: 3 },
	{ name: "regexpTestCall", operands: 3 },
	{ name: "stringCharCodeAtCall", operands: 3 },
	/**
	 * Global EvalDeclarationInstantiation: a record for Annex B flags or undefined,
	 * then a kind, name and function value or undefined per declaration, as
	 * `MalPocScriptDeclaration` describes. Only portable plans carry it.
	 */
	{ name: "evalDeclarations", operands: -1 },
	{ name: "isEvalIntrinsic", operands: 1 },
	{ name: "directEval", operands: 4 },
	{ name: "evalModuleRead", operands: 3 },
	{ name: "evalModuleAssign", operands: 4 },
	/** Whether the global environment binds a name, an uninitialized lexical binding included. */
	{ name: "hasGlobal", operands: 1 },
	{ name: "referenceError", operands: 1 },
	/** CreateBytesModule: the `Uint8Array` of a bytes module, from the file's bytes as base64. */
	{ name: "bytesModule", operands: 1 },
	/**
	 * IteratorStep on a record, for a value nobody reads: undefined, or the empty
	 * marker once the iterator is done. It never reads the result's `value`.
	 */
	{ name: "iteratorSkip", operands: 1 },
	/**
	 * The call of a member with one argument, for a result of which only the length is
	 * read. `Object.keys` and `Object.values` of an object they can count without running
	 * code give a marker that holds the count, and `GetNamed` reads its length.
	 */
	{ name: "countedCall", operands: 3 },
] as const;

export type RuntimeName = (typeof RUNTIME)[number]["name"];

const runtimeIndices = new Map(RUNTIME.map((entry, index) => [entry.name, index]));

/** The `RUNTIME` index of a runtime operation. */
export function runtime(name: RuntimeName): number {
	return runtimeIndices.get(name) ?? -1;
}

/** The highest operation code. */
export const LAST_OP = Op.IsCallee;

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
 * result, as `Type` bits. Every argument comes in a register, a missing one as
 * `undefined`, and each backend passes a Number in the representation it keeps Numbers
 * in. A call by any other way reaches the public entry, which takes an argument vector.
 */
export interface Signature {
	readonly parameters: ReadonlyArray<number>;
	readonly returns: number;
}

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
	readonly constantRefs: ReadonlyArray<ConstantRef>;
	/** Property and global names that `Global`, `GetNamed` and `SetNamed` refer to. */
	readonly names: ReadonlyArray<string>;
	/** The property definitions of each object literal, one per value. */
	readonly literals: ReadonlyArray<ReadonlyArray<LiteralProperty>>;
}

/**
 * The source positions a family's code reports in stack traces, one row per
 * distinct position of an operation that may throw, counted from the origin of the
 * declaration that lowered the family (see `POSITION_ROW_SIZE`). Rows depend only
 * on the declaration's text, so moving the declaration keeps them.
 */
export interface PositionTable {
	/** Module source offsets of the rows, ascending, which operations' positions name. */
	readonly offsets: Int32Array;
	/** Per row: lines after the origin's line, then the 1-based column. */
	readonly rows: Int32Array;
	/**
	 * Of the last rows, which operations of copied bodies report: the function each came
	 * from, whose origin it counts from, and one more than the row of the call it replaced.
	 * The runtime shows such a row as a frame of that function above the caller's.
	 */
	readonly copied?: ReadonlyArray<{ readonly symbol: string; readonly caller: number }>;
}

/** The row of the position table at a source offset, or -1 when the table has none. */
export function positionRow(table: PositionTable, offset: number): number {
	let low = 0;
	let high = table.offsets.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (table.offsets[middle]! < offset) low = middle + 1;
		else high = middle;
	}
	return table.offsets[low] === offset ? low : -1;
}

export function isTerminator(op: number): boolean {
	return (
		op === Op.Return ||
		op === Op.Jump ||
		op === Op.Branch ||
		op === Op.Check ||
		op === Op.Throw ||
		op === Op.Suspend
	);
}

/**
 * Whether an operation's code may leave an exception pending: any that calls the
 * runtime, on its fast or its slow path. Lowering ends the block after each such
 * operation in a protected region with a `Check`, so this must hold for every
 * operation whose code tests for a pending exception.
 */
export function mayThrow(op: number): boolean {
	switch (op) {
		// Strict equality compares without running code or allocating.
		case Op.StrictEq:
		case Op.StrictNe:
		case Op.UnitEq:
		case Op.UnitNe:
			return false;
		case Op.Param:
		case Op.Phi:
		case Op.Number:
		case Op.Undefined:
		case Op.Boolean:
		case Op.Not:
		case Op.TypeOf:
		case Op.CaptureRead:
		case Op.CaptureStore:
		case Op.Element:
		case Op.This:
		case Op.Invocation:
		case Op.Exception:
		case Op.String:
		case Op.FunctionValue:
		case Op.IsEmpty:
		case Op.Null:
		case Op.IsNullish:
		case Op.Resuming:
		case Op.Resume:
		case Op.ResumeMode:
		case Op.Restore:
		case Op.CodeUnit:
		case Op.IsCallee:
			return false;
		default:
			return !isTerminator(op);
	}
}

/** Runtime operations that allocate at most one small cell, whatever their operands are. */
const BOUNDED_RUNTIME: ReadonlySet<RuntimeName> = new Set([
	"assignContext",
	"copyContext",
	"initializeContext",
	"newContext",
	"numericUpdate",
	"rawContext",
	"readContext",
	"stringCharCodeAtCall",
	"templatePart",
	"toNumeric",
]);

/**
 * Whether an activation polls for a waiting collection when it returns. Entries and
 * loop headers poll already, but a deep recursion that unwinds reaches neither, so the
 * garbage its frames make on the way up would grow with its depth and its data. That
 * takes a call: a builtin allocates in proportion to its operands, where a family
 * without one leaves only the few small cells its text names.
 */
export function pollsOnReturn(ir: FamilyIr): boolean {
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (
			op === Op.Call ||
			op === Op.CallValue ||
			op === Op.CallMethod ||
			isGuardedCall(op)
		)
			return true;
		if (op === Op.Runtime && !BOUNDED_RUNTIME.has(RUNTIME[ir.a[index]!]!.name))
			return true;
	}
	return false;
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
	return (
		!isTerminator(op) &&
		op !== Op.CaptureStore &&
		op !== Op.SetGlobal &&
		op !== Op.SetNamed &&
		op !== Op.SetNamedSloppy &&
		op !== Op.SetElement &&
		op !== Op.SetElementSloppy
	);
}

export function isModuleBinding(op: number): boolean {
	return op === Op.ModuleRead || op === Op.ModuleInitialize || op === Op.ModuleAssign;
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
const A = 1;
const B = 2;
const C = 4;
const LIST = 8;
const OPERAND_SHAPE = (() => {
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
	])
		shape[op] = A;
	shape[Op.Closure] = shape[Op.IsCallee] = B;
	shape[Op.CaptureStore] = B | C;
	shape[Op.SetGlobal] = C;
	shape[Op.SetNamed] = shape[Op.SetNamedSloppy] = A | C;
	shape[Op.GetElement] = shape[Op.CodeUnit] = A | B;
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
	{ phiStart, phiValues }: PhiIndex,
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
	for (let index = 0; index < count; index++) {
		for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
			takers[takerStart[phiValues[entry]! + 1]!++] = index;
		if (saved !== undefined && ir.op[index] === Op.Restore)
			takers[takerStart[savedValue(ir, saved, index) + 1]!++] = index;
	}
	return { takerStart, takers };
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
	const { op, a, b, c, blocks } = ir;
	const predecessorStart = alloc.int32(blocks + 2);
	for (let block = 0; block < blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (op[last] === Op.Jump) predecessorStart[a[last]! + 2]!++;
		else if (op[last] === Op.Branch || op[last] === Op.Check) {
			predecessorStart[b[last]! + 2]!++;
			predecessorStart[c[last]! + 2]!++;
		}
	}
	for (let block = 2; block <= blocks + 1; block++)
		predecessorStart[block] = predecessorStart[block]! + predecessorStart[block - 1]!;
	const predecessors = alloc.int32(predecessorStart[blocks + 1]!);
	for (let block = 0; block < blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (op[last] === Op.Jump) predecessors[predecessorStart[a[last]! + 1]!++] = block;
		else if (op[last] === Op.Branch || op[last] === Op.Check) {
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
		constantRefs: [],
		names: [],
		literals: [],
		blocks: [],
		edges: [],
		phiInputs: new Map(),
	};
}

function graphSuccessors(graph: Graph, block: number): Array<number> {
	const body = graph.blocks[block]!;
	const last = body[body.length - 1];
	if (last === undefined)
		throw new Error(`${graph.name}: block ${block} has no terminator`);
	switch (graph.op[last]) {
		case Op.Jump:
			return [graph.a[last]!];
		case Op.Branch:
		case Op.Check:
			return [graph.b[last]!, graph.c[last]!];
		default:
			return [];
	}
}

/**
 * Lays a graph out as compact SSA. `replace` forwards removed values (collapsed
 * phis, folded operations) to their replacement. A phi's inputs come from
 * `phiInputs`, aligned with the predecessor edges in `edges`, or, for a graph read
 * back from compact SSA, from the predecessors' existing jump arguments. `placed`
 * receives where each operation of the graph went, or -1 for one that is gone.
 */
export function compact(
	graph: Graph,
	replace: (value: number) => number = (value) => value,
	placed?: (index: Int32Array) => void,
): FamilyIr {
	// Reverse postorder over reachable blocks. The search takes a branch's falsy
	// successor first, so a loop body follows its header and a then-block precedes
	// its else-block. Taking the body first would lay it out after all the code
	// following the loop, and every value the loop carries would then stay live
	// across that code.
	const visited = new Uint8Array(graph.blocks.length);
	const postorder: Array<number> = [];
	const stack: Array<[number, number]> = [[0, 0]];
	visited[0] = 1;
	while (stack.length > 0) {
		const top = stack[stack.length - 1]!;
		const next = graphSuccessors(graph, top[0]);
		if (top[1] < next.length) {
			const successor = next[next.length - 1 - top[1]++]!;
			if (visited[successor] === 0) {
				visited[successor] = 1;
				stack.push([successor, 0]);
			}
		} else {
			postorder.push(top[0]);
			stack.pop();
		}
	}
	const order = postorder.reverse();
	// Predecessor edges in layout order, for phis whose inputs are read back from
	// existing jump arguments; scanning every block per phi block would be quadratic.
	const predecessors = new Map<number, Array<{ from: number; slot: number }>>();
	for (const from of order) {
		graphSuccessors(graph, from).forEach((target, slot) => {
			const list = predecessors.get(target);
			if (list) list.push({ from, slot });
			else predecessors.set(target, [{ from, slot }]);
		});
	}

	const op = [...graph.op];
	const a = [...graph.a];
	const b = [...graph.b];
	const c = [...graph.c];
	const position = [...graph.position];
	const blocks = graph.blocks.map((body) => [...body]);
	const jumpArguments = new Map<number, Array<number>>();
	/** The block that carries a branch edge into a block with phis, keyed by branch block. */
	const edgeBlocks = new Map<number, Array<number>>();

	for (const block of order) {
		const phis = blocks[block]!.filter((index) => op[index] === Op.Phi);
		if (phis.length === 0) continue;
		const fromBuilder = phis.some((phi) => graph.phiInputs.has(phi));
		const incoming: Array<{ from: number; slot: number; edge: number }> = [];
		if (fromBuilder) {
			graph.edges[block]!.forEach((edge, index) => {
				if (visited[edge.from] === 1) incoming.push({ ...edge, edge: index });
			});
		} else {
			for (const { from, slot } of predecessors.get(block) ?? [])
				incoming.push({ from, slot, edge: -1 });
		}
		for (const { from, slot, edge } of incoming) {
			const args = phis.map((phi, phiIndex) => {
				const inputs = graph.phiInputs.get(phi);
				return inputs
					? inputs[edge]!
					: existingJumpArgument(graph, from, block, phiIndex);
			});
			const body = blocks[from]!;
			const last = body[body.length - 1]!;
			if (op[last] === Op.Jump) {
				jumpArguments.set(last, args);
				continue;
			}
			// A branch or exceptional edge: route it through a block that only jumps.
			const edgeBlock = blocks.length;
			op.push(Op.Jump);
			a.push(block);
			b.push(0);
			c.push(0);
			position.push(position[last]!);
			const jump = op.length - 1;
			jumpArguments.set(jump, args);
			blocks.push([jump]);
			if (slot === 0) b[last] = edgeBlock;
			else c[last] = edgeBlock;
			const list = edgeBlocks.get(from) ?? [];
			list.push(edgeBlock);
			edgeBlocks.set(from, list);
		}
	}
	// Edge blocks follow the branch that owns them.
	const layout: Array<number> = [];
	for (const block of order) layout.push(block, ...(edgeBlocks.get(block) ?? []));
	const blockIndex = new Int32Array(blocks.length).fill(-1);
	layout.forEach((block, index) => {
		blockIndex[block] = index;
	});

	const valueIndex = new Int32Array(op.length).fill(-1);
	let length = 0;
	for (const block of layout) {
		for (const index of blocks[block]!) valueIndex[index] = length++;
	}
	placed?.(valueIndex);
	const resolve = (value: number): number => {
		const mapped = valueIndex[replace(value)];
		if (mapped === undefined || mapped < 0)
			throw new Error(`${graph.name}: operand v${value} is not laid out`);
		return mapped;
	};

	const out = {
		op: new Uint8Array(length),
		a: new Int32Array(length),
		b: new Int32Array(length),
		c: new Int32Array(length),
		position: new Int32Array(length),
	};
	const outOperands: Array<number> = [];
	// Only the callees and constants the laid-out operations still name stay in their
	// tables: emission resolves every entry through facts, and a summary lists only
	// the reads and calls of operations, so an entry left behind by code that turned
	// out unreachable would have no fact to resolve it.
	const callees: Array<CalleeRef> = [];
	const calleeIndex = new Map<number, number>();
	const constantRefs: Array<ConstantRef> = [];
	const constantRefIndex = new Map<number, number>();
	const blockStart = new Int32Array(layout.length + 1);
	const tables = { op, a, b, c, operands: graph.operands };
	let at = 0;
	layout.forEach((block, blockPosition) => {
		blockStart[blockPosition] = at;
		for (const index of blocks[block]!) {
			const code = op[index]!;
			let outA = a[index]!;
			let outB = b[index]!;
			let outC = c[index]!;
			if (code === Op.Jump) {
				const args =
					jumpArguments.get(index) ??
					Array.from({ length: outC }, (_, entry) => graph.operands[outB + entry]!);
				outB = outOperands.length;
				for (const value of args) outOperands.push(resolve(value));
				outC = args.length;
				outA = blockIndex[outA]!;
			} else if (code === Op.Branch) {
				outA = resolve(outA);
				outB = blockIndex[outB]!;
				outC = blockIndex[outC]!;
			} else if (code === Op.Check) {
				outB = blockIndex[outB]!;
				outC = blockIndex[outC]!;
			} else {
				const listStart = outOperands.length;
				let isList = false;
				forEachValueOperand(tables, index, (value, slot) => {
					if (slot === "a") outA = resolve(value);
					else if (slot === "b") outB = resolve(value);
					else if (slot === "c") outC = resolve(value);
					else {
						isList = true;
						outOperands.push(resolve(value));
					}
				});
				if (isList || hasOperandList(code)) outB = listStart;
				if (namesCallee(code)) {
					let entry = calleeIndex.get(outA);
					if (entry === undefined) {
						entry = callees.push(graph.callees[outA]!) - 1;
						calleeIndex.set(outA, entry);
					}
					outA = entry;
				} else if (code === Op.ConstantRead) {
					let entry = constantRefIndex.get(outA);
					if (entry === undefined) {
						entry = constantRefs.push(graph.constantRefs[outA]!) - 1;
						constantRefIndex.set(outA, entry);
					}
					outA = entry;
				}
			}
			out.op[at] = code;
			out.a[at] = outA;
			out.b[at] = outB;
			out.c[at] = outC;
			out.position[at] = position[index]!;
			at++;
		}
	});
	blockStart[layout.length] = at;
	return familyIr(graph, {
		length,
		op: out.op,
		a: out.a,
		b: out.b,
		c: out.c,
		position: out.position,
		blocks: layout.length,
		blockStart,
		operands: Int32Array.from(outOperands),
		constants: Float64Array.from(graph.constants),
		callees,
		bindings: graph.bindings,
		closures: graph.closures,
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
		constantRefs: body.constantRefs,
		names: body.names,
		literals: body.literals,
	};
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

/** A graph holding the operations of a compact family, for rewriting passes. */
export function toGraph(ir: FamilyIr): Graph {
	// Copies, not `push(...column)`: a column holds an entry per operation, and spread
	// arguments overflow the stack once a family has about a hundred thousand.
	const graph: Graph = {
		...emptyGraph(ir),
		op: Array.from(ir.op),
		a: Array.from(ir.a),
		b: Array.from(ir.b),
		c: Array.from(ir.c),
		position: Array.from(ir.position),
		operands: Array.from(ir.operands),
		constants: Array.from(ir.constants),
		callees: [...ir.callees],
		bindings: [...ir.bindings],
		closures: [...ir.closures],
		constantRefs: [...ir.constantRefs],
		names: [...ir.names],
		literals: [...ir.literals],
	};
	for (let block = 0; block < ir.blocks; block++) {
		const body: Array<number> = [];
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++)
			body.push(index);
		graph.blocks.push(body);
		graph.edges.push([]);
	}
	return graph;
}

/**
 * The canonical bytes of a family: every operation, operand, constant and name it
 * refers to, without source positions. Two families with equal bytes compile to the
 * same code under equal inputs, so a digest of these bytes identifies the body
 * independently of its siblings and of where it sits in the file.
 */
export function canonicalBytes(ir: FamilyIr): Uint8Array {
	const words: Array<number> = [];
	const text: Array<string> = [];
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
			(ir.sloppy ? 8 : 0),
		ir.length,
		ir.blocks,
	);
	for (let index = 0; index < ir.length; index++)
		words.push(ir.op[index]!, ir.a[index]!, ir.b[index]!, ir.c[index]!);
	for (const start of ir.blockStart) words.push(start);
	words.push(ir.operands.length);
	for (const operand of ir.operands) words.push(operand);
	words.push(ir.constants.length);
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
	const encoder = new TextEncoder();
	const encodedText = encoder.encode(JSON.stringify(text));
	const bytes = new Uint8Array(
		words.length * 4 + ir.constants.byteLength + encodedText.length,
	);
	const view = new DataView(bytes.buffer);
	words.forEach((word, index) => view.setInt32(index * 4, word, true));
	bytes.set(
		new Uint8Array(ir.constants.buffer, ir.constants.byteOffset, ir.constants.byteLength),
		words.length * 4,
	);
	bytes.set(encodedText, words.length * 4 + ir.constants.byteLength);
	return bytes;
}

/**
 * Fixed own-property reads from a rest array or an unmapped arguments object
 * can use the incoming vector. If any index is absent, materialize once: an
 * inherited getter can retain the receiver and change subsequent reads.
 */
export function argumentVectorReads(
	ir: FamilyIr,
	{ users, userStart }: UseIndex,
): ReadonlyMap<number, number> {
	const minimumCounts = new Map<number, number>();
	if (ir.async || ir.generator) return minimumCounts;
	for (let rest = 0; rest < ir.length; rest++) {
		if (ir.op[rest] !== Op.Rest) continue;
		let producer = rest;
		const onlyUser = userStart[rest + 1]! - userStart[rest]! === 1;
		const user = users[userStart[rest]!]!;
		if (
			onlyUser &&
			ir.op[user] === Op.Runtime &&
			RUNTIME[ir.a[user]!]!.name === "argumentsObject" &&
			ir.c[user] === 3 &&
			ir.operands[ir.b[user]!] === rest
		) {
			const mapped = ir.operands[ir.b[user]! + 1]!;
			if (ir.a[rest] !== 0 || ir.op[mapped] !== Op.Boolean || ir.a[mapped] !== 0)
				continue;
			producer = user;
		}
		const base = ir.a[rest]!;
		let minimum = 0;
		const end = userStart[producer + 1]!;
		let at = userStart[producer]!;
		if (at === end) continue;
		for (; at < end; at++) {
			const use = users[at]!;
			const key = ir.b[use]!;
			if (ir.a[use] !== producer) break;
			if (producer !== rest && ir.op[use] === Op.GetNamed && ir.names[key] === "length")
				continue;
			if (ir.op[use] !== Op.GetElement || ir.op[key] !== Op.Number) break;
			const offset = ir.constants[ir.a[key]!]!;
			const count = base + offset + 1;
			if (!Number.isInteger(offset) || offset < 0 || count > 0xfff) break;
			minimum = Math.max(minimum, count);
		}
		if (at === end) {
			minimumCounts.set(rest, minimum);
			minimumCounts.set(producer, minimum);
		}
	}
	return minimumCounts;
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

/** A readable listing for diagnostics and tests. */
export function formatIr(ir: FamilyIr): string {
	const lines = [
		`family ${ir.name} (${ir.kind}, ${ir.params} params, name ${JSON.stringify(ir.functionName)}, length ${ir.functionLength})`,
	];
	for (let block = 0; block < ir.blocks; block++) {
		lines.push(`b${block}:`);
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index]!;
			const parts: Array<string> = [];
			const operandsOf = (start: number, count: number) =>
				Array.from(
					{ length: count },
					(_, entry) => `v${ir.operands[start + entry]}`,
				).join(", ");
			switch (op) {
				case Op.Number:
					parts.push(String(ir.constants[ir.a[index]!]));
					break;
				case Op.Boolean:
					parts.push(ir.a[index] === 1 ? "true" : "false");
					break;
				case Op.Param:
				case Op.Rest:
					parts.push(String(ir.a[index]));
					break;
				case Op.String:
					parts.push(JSON.stringify(ir.names[ir.a[index]!]));
					break;
				case Op.FunctionValue:
					parts.push(JSON.stringify(ir.callees[ir.a[index]!]));
					break;
				case Op.Runtime:
					parts.push(
						`${RUNTIME[ir.a[index]!]!.name}(${operandsOf(ir.b[index]!, ir.c[index]!)})`,
					);
					break;
				case Op.Jump:
					parts.push(`b${ir.a[index]}(${operandsOf(ir.b[index]!, ir.c[index]!)})`);
					break;
				case Op.Branch:
					parts.push(`v${ir.a[index]}, b${ir.b[index]}, b${ir.c[index]}`);
					break;
				case Op.Check:
					parts.push(`b${ir.b[index]}, b${ir.c[index]}`);
					break;
				case Op.IsCallee:
					parts.push(JSON.stringify(ir.callees[ir.a[index]!]), `v${ir.b[index]}`);
					break;
				case Op.ModuleRead:
					parts.push(
						`${JSON.stringify(ir.callees[ir.a[index]!])}, ${ir.names[ir.b[index]!]}, slot ${ir.c[index]}`,
					);
					break;
				case Op.ModuleInitialize:
				case Op.ModuleAssign:
				case Op.Call:
				case Op.GuardedCallValue:
				case Op.GuardedCallMethod:
					parts.push(
						`${JSON.stringify(ir.callees[ir.a[index]!])}(${operandsOf(ir.b[index]!, ir.c[index]!)})`,
					);
					break;
				case Op.Closure:
					parts.push(ir.closures[ir.a[index]!]!, `v${ir.b[index]}`);
					break;
				case Op.Suspend:
					parts.push(
						`point ${ir.a[index]! >>> Suspension.kindBits} kind ${ir.a[index]! & 3}`,
						`(${operandsOf(ir.b[index]!, ir.c[index]!)})`,
					);
					break;
				case Op.Resume:
					parts.push(`${ir.a[index]} slots`);
					break;
				case Op.Restore:
					parts.push(`v${ir.a[index]}`, `slot ${ir.b[index]}`, `point ${ir.c[index]}`);
					break;
				case Op.MathCall:
					parts.push(
						`${MATH_INTRINSICS[ir.a[index]!]!.name}(${operandsOf(ir.b[index]!, ir.c[index]!)})`,
					);
					break;
				case Op.CaptureRead:
					parts.push(ir.bindings[ir.a[index]!]!);
					break;
				case Op.CaptureStore:
					parts.push(ir.bindings[ir.a[index]!]!, `v${ir.b[index]}`, `v${ir.c[index]}`);
					break;
				case Op.ConstantRead:
					parts.push(JSON.stringify(ir.constantRefs[ir.a[index]!]));
					break;
				case Op.Global:
					parts.push(ir.names[ir.a[index]!]!);
					if (ir.b[index] === GlobalRead.typeof) parts.push("typeof");
					break;
				case Op.SetGlobal:
					parts.push(ir.names[ir.a[index]!]!, `v${ir.c[index]}`);
					if (ir.b[index] === GlobalWrite.sloppy) parts.push("sloppy");
					break;
				case Op.GetNamed:
					parts.push(`v${ir.a[index]}`, ir.names[ir.b[index]!]!);
					if (ir.c[index] !== 0) parts.push(`kinds ${ir.c[index]}`);
					break;
				case Op.SetNamed:
				case Op.SetNamedSloppy:
					parts.push(`v${ir.a[index]}`, ir.names[ir.b[index]!]!, `v${ir.c[index]}`);
					break;
				case Op.Object:
					parts.push(
						...ir.literals[ir.a[index]!]!.map(
							(property, entry) =>
								`${property.kind} ${property.name} v${ir.operands[ir.b[index]! + entry]}`,
						),
					);
					break;
				default:
					forEachValueOperand(ir, index, (value) => parts.push(`v${value}`));
					if (op === Op.Destructure || op === Op.Element)
						parts.push(String(op === Op.Element ? ir.b[index] : ir.c[index]));
			}
			lines.push(`  v${index} = ${OP_NAMES[op]} ${parts.join(", ")}`.trimEnd());
		}
	}
	return lines.join("\n");
}
