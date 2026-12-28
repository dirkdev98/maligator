import type { HELPERS } from "./abi.ts";
import { ANY, Type } from "./value-types.ts";

/**
 * The most operands one string concatenation takes. The runtime stages them in fixed
 * buffers of this size and aborts on more, so pack preparation checks that both agree.
 */
export const MAX_STRING_CONCAT_INPUTS = 64;

/**
 * What an operation may do besides producing its value. Everything that leaves
 * operations out, reuses their values or keeps values alive across them goes by this one
 * definition. The bits are independent: an array literal collects and does nothing else,
 * and a closure's write to a binding never collects.
 */
export const Effect = {
	/** May end in an exception without running other code first. */
	throws: 1,
	/** Changes a binding, a property or the pending exception. */
	writes: 2,
	/**
	 * May run code outside the operation: a getter, a setter, a proxy trap, a
	 * conversion, a callee or, across a suspension, other jobs. That code can change
	 * every object the program reaches.
	 */
	reenters: 4,
	/**
	 * Its value depends on state that a write can change: a binding, a property, the
	 * pending exception or the words another operation left in the frame. An earlier
	 * value stands in for it only while a fact about that state holds.
	 */
	reads: 8,
	/**
	 * May allocate, which is where the collector may run. No program can tell, so an
	 * unread allocation still need not run, but what is live has to be a root.
	 */
	collects: 16,
} as const;

/** What an operation nobody described may do. */
export const UNKNOWN =
	Effect.throws | Effect.writes | Effect.reenters | Effect.reads | Effect.collects;

/** The types an operation gives, or how they follow from those of its first operand. */
export type ResultRule = number | ((input: number) => number);

/**
 * One way in which an operation is performed. Its description covers this way alone; what
 * holds for the operation is the union over all of them.
 */
export interface OperationPath {
	/** Machine code without a call, or the function of the pack that is called, by role. */
	readonly by:
		| "inline"
		| keyof typeof HELPERS
		| "evalDeclarations"
		| "registeredNamespace";
	/** What it is taken for. The path without one, if any, covers the rest. */
	readonly when?: string;
	/** The only engine that takes it. */
	readonly engine?: "native" | "portable";
	/**
	 * How the function gets the operands, when it takes all of them as they are: as
	 * arguments, or as the operation's index, a vector and a count.
	 */
	readonly passes?: "arguments" | "vector";
	readonly returns: ResultRule;
	/** `Effect` bits: what the program or the collector can notice. */
	readonly effects: number;
	/**
	 * Whether an exception is pending afterwards. A failed allocation leaves one too, which
	 * `effects` leaves out: an unread allocation need not run.
	 */
	readonly exception: "never" | "possible" | "always";
	/** The runtime polls for a collection once code of the program returned to it. */
	readonly polls: boolean;
}

/** How many operands an operation takes: `least`, then whole groups up to `most`. */
export interface OperandCount {
	readonly least: number;
	readonly most: number;
	readonly group: number;
}

export function takesOperands(
	{ least, most, group }: OperandCount,
	count: number,
): boolean {
	return count >= least && count <= most && (count - least) % group === 0;
}

function exactly(count: number): OperandCount {
	return { least: count, most: count, group: 1 };
}

function atLeast(least: number, { most = Infinity, group = 1 } = {}): OperandCount {
	return { least, most, group };
}

type Paths = ReadonlyArray<OperationPath>;

interface RuntimeOperation {
	readonly name: string;
	readonly operands: OperandCount;
	readonly paths: Paths;
}

/** What a path may do that nobody narrowed down: anything, and it need not poll. */
const ANYTHING = {
	returns: ANY,
	effects: UNKNOWN,
	exception: "possible",
	polls: false,
} as const;

/** The dispatcher of the pack, `mal_poc_runtime`. */
const DISPATCHER = { ...ANYTHING, by: "runtime", passes: "vector" } as const;

function dispatched(returns: ResultRule): Paths {
	return [{ ...DISPATCHER, returns }];
}

/** A helper of its own, in both engines. */
function direct(by: keyof typeof HELPERS, returns: ResultRule): Paths {
	return [{ ...ANYTHING, by, passes: "arguments", returns }];
}

/** Creating an error runs no code of the program. */
const RAISES = Effect.throws | Effect.collects;

/**
 * An access of a private field. Neither a proxy nor an accessor answers for one, so it
 * runs no code of the program.
 */
function privateField(
	by: keyof typeof HELPERS,
	returns: ResultRule,
	effect: number,
): Paths {
	return [{ ...ANYTHING, by, passes: "arguments", returns, effects: RAISES | effect }];
}

/** A new object, which runs no code of the program. */
function created(by: keyof typeof HELPERS): Paths {
	return [
		{
			...ANYTHING,
			by,
			passes: "arguments",
			returns: Type.object,
			effects: Effect.collects,
		},
	];
}

/** Machine code that answers the common case itself. */
function inline(
	when: string,
	returns: ResultRule,
	effects: number = Effect.reads,
): OperationPath {
	return {
		by: "inline",
		when,
		engine: "native",
		returns,
		effects,
		exception: "never",
		polls: false,
	};
}

/** A call of its own helper by machine code, and the dispatcher in the portable engine. */
function allocated(
	by: "newContext" | "copyContext" | "newReceiver",
	effects: number,
): Paths {
	const makes = { ...ANYTHING, returns: Type.object, effects };
	return [
		{ ...makes, by, engine: "native", passes: "arguments" },
		{ ...makes, by: "runtime", engine: "portable", passes: "vector" },
	];
}

/** A construction, which has a short path of its own in machine code. */
function constructed(by: "arrayFrom" | "construct" | "superConstruct"): Paths {
	const makes = { ...ANYTHING, passes: "vector", returns: Type.object } as const;
	return [
		{ ...makes, by, engine: "native" },
		{ ...makes, by: "runtime", engine: "portable" },
	];
}

/** An operation whose last argument is a spread, for which machine code has its own helpers. */
function spread(returns: ResultRule): Paths {
	return [
		{ ...ANYTHING, by: "spread", passes: "vector", returns, engine: "native" },
		{ ...ANYTHING, by: "runtime", passes: "vector", returns, engine: "portable" },
		spreadRest(returns),
	];
}

function spreadRest(returns: ResultRule): OperationPath {
	return {
		...ANYTHING,
		by: "spreadRest",
		when: "it passes on a rest array that nothing else needs",
		engine: "native",
		returns,
	};
}

/** A definition, for which a key that is a constant gets a cache of its own in machine code. */
function defined(): Paths {
	return [
		{
			...ANYTHING,
			by: "define",
			when: "plain data under a constant key",
			engine: "native",
			returns: Type.undefined,
			polls: true,
		},
		...dispatched(Type.undefined),
	];
}

/** The slot of a capture context, which is no JavaScript object: only operations see it. */
const KNOWN_SLOT = "the index of the slot is a constant";
/** A store that has to tell the collector. */
const BARRIER: OperationPath = {
	by: "captureStore",
	when: "the collector has to know about the store",
	engine: "native",
	returns: Type.undefined,
	effects: Effect.writes,
	exception: "never",
	polls: false,
};
/** Reading or assigning an uninitialized binding throws a new ReferenceError. */
const UNINITIALIZED: OperationPath = {
	by: "throwUninitialized",
	when: "the binding is uninitialized",
	engine: "native",
	returns: 0,
	effects: RAISES,
	exception: "always",
	polls: false,
};

/** ToNumeric gives a BigInt only for a BigInt, or for what an object converts to. */
function numeric(input: number): number {
	return (
		((input & ~(Type.bigint | Type.symbol)) !== 0 ? Type.number : 0) |
		((input & (Type.bigint | Type.object)) !== 0 ? Type.bigint : 0)
	);
}

/** An update keeps the type of the numeric value it changes. */
function sameNumeric(input: number): number {
	return input & (Type.number | Type.bigint);
}

/** The operands of a declaration: its kind, its name and what it declares. */
const DECLARATION = 3;

const OPERATIONS = [
	/** `new callee(...arguments)`: callee, source spelling, then the arguments. */
	{ name: "construct", operands: atLeast(2), paths: constructed("construct") },
	/** `new callee(...array)`: callee, source spelling, then the argument array. */
	{ name: "constructSpread", operands: exactly(3), paths: dispatched(Type.object) },
	/** A call with an argument array: callee, receiver, argument array, source spelling. */
	{ name: "callSpread", operands: exactly(4), paths: dispatched(ANY) },
	/**
	 * `callee(...leading, ...iterable)`: callee, receiver, source spelling, iterable, then the
	 * leading arguments.
	 */
	{ name: "callIterable", operands: atLeast(4), paths: spread(ANY) },
	/** As `callIterable` for `new`: callee, source spelling, iterable, the leading arguments. */
	{ name: "constructIterable", operands: atLeast(3), paths: spread(Type.object) },
	/** As `callIterable` for `super()`: parent, new.target, receiver, iterable, the leading arguments. */
	{ name: "superConstructIterable", operands: atLeast(4), paths: spread(Type.object) },
	/** Appends each value after the array's last element: the array, then the values. */
	{
		name: "arrayAppend",
		operands: atLeast(1),
		paths: [
			...dispatched(Type.undefined),
			{
				...ANYTHING,
				by: "arrayAppend",
				when: "it is one value",
				engine: "native",
				returns: Type.undefined,
				effects: RAISES,
			},
		],
	},
	/** Appends what iterating a value yields after the array's last element: array, iterable, source spelling or undefined for an argument list. */
	{ name: "arraySpread", operands: exactly(3), paths: dispatched(Type.undefined) },
	/**
	 * GetIterator(iterable, sync): an iterator record, the iterator and its `next`
	 * method, which only the other iterator operations read.
	 */
	{
		name: "getIterator",
		operands: exactly(1),
		paths: [
			inline("an Array is iterated as it was made", ANY),
			...direct("getIterator", Type.object),
			{
				...ANYTHING,
				by: "openIterator",
				when: "the frame holds the record",
				engine: "native",
			},
		],
	},
	/**
	 * IteratorStepValue on a record: the next value, or the empty marker `IsEmpty`
	 * tests for once the iterator is done. The runtime steps a builtin array
	 * iterator without calling its `next` while nothing could observe the difference.
	 */
	{
		name: "iteratorStep",
		operands: exactly(1),
		paths: [
			inline("an array iterator is active", ANY, Effect.reads | Effect.writes),
			...direct("iteratorStep", ANY),
			{
				...ANYTHING,
				by: "iteratorStepEntry",
				when: "an array pattern with its record in the frame is the only reader",
				engine: "native",
			},
		],
	},
	/** IteratorClose of a record for a normal completion: calls `return` and checks its result. */
	{
		name: "iteratorClose",
		operands: exactly(1),
		paths: [
			inline("no `return` can be found", Type.undefined, Effect.reads),
			...direct("iteratorClose", Type.undefined),
		],
	},
	/**
	 * IteratorClose of a record for a throw completion: calls `return` and discards
	 * what it returns or throws, so the original exception propagates. An isolate's
	 * termination stays pending.
	 */
	{
		name: "iteratorCloseQuietly",
		operands: exactly(1),
		paths: direct("iteratorCloseQuietly", Type.undefined),
	},
	/**
	 * RequireObjectCoercible for a destructuring pattern: the value, the first
	 * property name the pattern reads, and the source text V8's message names the
	 * value by, each a string or undefined.
	 */
	{
		name: "requireDestructurable",
		operands: exactly(3),
		paths: [
			inline("the value is neither undefined nor null", Type.undefined, 0),
			{ ...DISPATCHER, returns: Type.undefined, effects: RAISES },
		],
	},
	/**
	 * CopyDataProperties into a new object, for a rest property: the source, then
	 * the names the pattern listed before the rest, which it leaves out.
	 */
	{ name: "objectRest", operands: atLeast(1), paths: dispatched(Type.object) },
	{
		name: "instanceOf",
		operands: exactly(2),
		paths: [
			inline("the constructor tests the ordinary way", Type.boolean),
			{ ...ANYTHING, by: "instanceOf", engine: "native", returns: Type.boolean },
			{ ...DISPATCHER, engine: "portable", returns: Type.boolean },
		],
	},
	{
		name: "classHeritage",
		operands: exactly(1),
		paths: dispatched(Type.object | Type.null),
	},
	{ name: "classLink", operands: exactly(4), paths: dispatched(Type.undefined) },
	{ name: "defineMethod", operands: exactly(3), paths: dispatched(Type.undefined) },
	{ name: "defineGetter", operands: exactly(3), paths: dispatched(Type.undefined) },
	{ name: "defineSetter", operands: exactly(3), paths: dispatched(Type.undefined) },
	{ name: "defineField", operands: exactly(3), paths: defined() },
	{ name: "superConstruct", operands: atLeast(3), paths: constructed("superConstruct") },
	/** `super(...array)`: parent, new.target, receiver, then the argument array. */
	{
		name: "superConstructSpread",
		operands: exactly(4),
		paths: [...dispatched(Type.object), spreadRest(Type.object)],
	},
	{ name: "superGet", operands: exactly(3), paths: dispatched(ANY) },
	{ name: "superSet", operands: exactly(5), paths: dispatched(Type.undefined) },
	{ name: "requireThis", operands: exactly(1), paths: dispatched(ANY) },
	{ name: "uninitialized", operands: exactly(1), paths: dispatched(Type.undefined) },
	/** A derived constructor's raw result: the value, else for undefined the receiver, empty before super(). */
	{ name: "derivedReturn", operands: exactly(2), paths: dispatched(ANY) },
	{
		name: "key",
		operands: exactly(1),
		paths: dispatched(Type.string | Type.symbol | Type.number),
	},
	{
		name: "getPrototype",
		operands: exactly(1),
		paths: [
			{
				by: "getPrototype",
				passes: "arguments",
				engine: "native",
				returns: Type.object | Type.null,
				effects: Effect.reads,
				exception: "never",
				polls: false,
			},
			{
				...DISPATCHER,
				engine: "portable",
				returns: Type.object | Type.null,
				effects: Effect.reads,
				exception: "never",
			},
		],
	},
	{ name: "privateName", operands: exactly(0), paths: dispatched(Type.symbol) },
	{
		name: "definePrivate",
		operands: exactly(3),
		paths: privateField("definePrivate", Type.undefined, Effect.writes),
	},
	{
		name: "loadPrivate",
		operands: exactly(2),
		paths: [
			inline("the object has a slot for the name", ANY),
			...privateField("loadPrivate", ANY, Effect.reads),
		],
	},
	{
		name: "storePrivate",
		operands: exactly(3),
		paths: [
			inline("the object has a slot for the name", Type.undefined, Effect.writes),
			{
				...inline("a store that marks", Type.undefined, Effect.writes),
				by: "storeField",
			},
			...privateField("storePrivate", Type.undefined, Effect.writes),
		],
	},
	{
		name: "hasPrivate",
		operands: exactly(2),
		paths: [
			inline("the object has a slot for the name", Type.boolean),
			...privateField("hasPrivate", Type.boolean, Effect.reads),
		],
	},
	{
		name: "newContext",
		operands: exactly(1),
		paths: allocated("newContext", Effect.collects),
	},
	{
		name: "rawContext",
		operands: exactly(2),
		paths: [
			inline(KNOWN_SLOT, ANY),
			{ ...DISPATCHER, effects: Effect.reads, exception: "never" },
		],
	},
	{
		name: "readContext",
		operands: exactly(3),
		paths: [
			inline(KNOWN_SLOT, ANY),
			UNINITIALIZED,
			{ ...DISPATCHER, effects: Effect.reads | Effect.throws | Effect.collects },
		],
	},
	{
		name: "initializeContext",
		operands: exactly(3),
		paths: [
			inline(KNOWN_SLOT, Type.undefined, Effect.writes),
			BARRIER,
			{
				...DISPATCHER,
				returns: Type.undefined,
				effects: Effect.writes,
				exception: "never",
			},
		],
	},
	{
		name: "assignContext",
		operands: exactly(4),
		paths: [
			inline(KNOWN_SLOT, Type.undefined, Effect.reads | Effect.writes),
			BARRIER,
			UNINITIALIZED,
			{
				...DISPATCHER,
				returns: Type.undefined,
				effects: Effect.reads | Effect.throws | Effect.writes | Effect.collects,
			},
		],
	},
	{
		name: "copyContext",
		operands: exactly(1),
		paths: allocated("copyContext", Effect.reads | Effect.collects),
	},
	/**
	 * The object that a constructor fills in, for one that `IsCallee` found to have settled
	 * its size. Finding the prototype runs no code.
	 */
	{
		name: "newReceiver",
		operands: exactly(1),
		paths: [
			...(["newInstance", "learnInstance"] as const).map((by): OperationPath => ({
				by,
				when: "the constructor goes on to store fields that its sites know",
				engine: "native",
				returns: Type.object,
				effects: 0,
				exception: "never",
				polls: false,
			})),
			...allocated("newReceiver", Effect.collects),
		],
	},
	{ name: "bigintLiteral", operands: exactly(1), paths: dispatched(Type.bigint) },
	/** Defines a property of an object literal: the object, a key, a value and the kind, 0 for plain data. */
	{ name: "literalDefine", operands: exactly(4), paths: defined() },
	{ name: "literalProto", operands: exactly(2), paths: dispatched(Type.undefined) },
	/** Throws for a use of a private method or accessor: its name, and a `PrivateRefusal`. */
	{ name: "refusePrivate", operands: exactly(2), paths: dispatched(Type.undefined) },
	{ name: "hostRead", operands: exactly(1), paths: dispatched(ANY) },
	{
		name: "moduleNamespace",
		operands: exactly(1),
		paths: [
			...dispatched(Type.object),
			{
				...ANYTHING,
				by: "registeredNamespace",
				when: "code registered at run time names a module of its own",
				engine: "portable",
				returns: Type.object,
			},
		],
	},
	{ name: "populateNamespace", operands: exactly(2), paths: dispatched(Type.undefined) },
	{ name: "requireCommonJS", operands: exactly(1), paths: dispatched(ANY) },
	{ name: "requireFunction", operands: exactly(2), paths: dispatched(Type.object) },
	{ name: "snapshotCommonJSExport", operands: exactly(2), paths: dispatched(ANY) },
	{ name: "evaluateModule", operands: exactly(1), paths: dispatched(Type.undefined) },
	/** Imports a namespace with its initializer array, or undefined when the host already installed it. */
	{ name: "importModule", operands: exactly(3), paths: dispatched(Type.object) },
	{ name: "objectSpread", operands: exactly(2), paths: dispatched(Type.undefined) },
	{
		name: "toNumeric",
		operands: exactly(1),
		paths: [inline("the operand is a Number", numeric, 0), ...dispatched(numeric)],
	},
	{
		name: "numericUpdate",
		operands: exactly(2),
		paths: [inline("an int32 stays one", sameNumeric, 0), ...dispatched(sameNumeric)],
	},
	/** Throws unless an object has a private name: the object, the name, and whether for a write. */
	{
		name: "requirePrivate",
		operands: exactly(3),
		paths: [
			inline("the object has a slot for the name", Type.undefined),
			...privateField("requirePrivate", Type.undefined, Effect.reads),
		],
	},
	{ name: "sloppyThis", operands: exactly(1), paths: dispatched(Type.object) },
	{
		name: "argumentsObject",
		operands: atLeast(3),
		paths: [
			// Leaves a placeholder. A use that needs the object after all builds it there.
			inline("the uses can read the incoming arguments", Type.object, 0),
			...dispatched(Type.object),
		],
	},
	{ name: "assignConstant", operands: exactly(0), paths: dispatched(Type.undefined) },
	{ name: "bindThis", operands: exactly(3), paths: dispatched(Type.undefined) },
	{
		name: "hasProperty",
		operands: exactly(2),
		paths: direct("hasProperty", Type.boolean),
	},
	{ name: "deleteProperty", operands: exactly(3), paths: dispatched(Type.boolean) },
	{ name: "deleteSuper", operands: exactly(0), paths: dispatched(Type.undefined) },
	{ name: "globalObject", operands: exactly(0), paths: dispatched(Type.object) },
	{ name: "arrayAppendHoles", operands: exactly(2), paths: dispatched(Type.undefined) },
	{ name: "stringCodeUnits", operands: exactly(1), paths: dispatched(Type.string) },
	{ name: "regexpLiteral", operands: exactly(2), paths: dispatched(Type.object) },
	/**
	 * A RegExp literal that no program code can get hold of, when its last operand is a
	 * string: every evaluation then gives one object. Otherwise as `regexpLiteral`.
	 */
	{
		name: "regexpShared",
		operands: exactly(3),
		paths: [
			{
				...ANYTHING,
				by: "regexpShared",
				passes: "arguments",
				returns: Type.object,
				effects: RAISES,
			},
		],
	},
	{ name: "forInKeys", operands: exactly(1), paths: dispatched(Type.object) },
	{ name: "forInHas", operands: exactly(3), paths: direct("forInHas", Type.boolean) },
	{ name: "templateObject", operands: exactly(2), paths: dispatched(Type.object) },
	{
		name: "importMeta",
		operands: atLeast(2, { group: 3, most: 5 }),
		paths: dispatched(Type.object),
	},
	/** The result promise of an async function call, before its body runs. */
	{ name: "asyncStart", operands: exactly(0), paths: dispatched(Type.object) },
	/** Settles an async function's result promise: the promise, then the returned value. */
	{ name: "asyncResolve", operands: exactly(2), paths: dispatched(Type.undefined) },
	/** Rejects an async function's result promise: the promise, then the thrown value. */
	{ name: "asyncReject", operands: exactly(2), paths: dispatched(Type.undefined) },
	{ name: "jsonModule", operands: exactly(1), paths: dispatched(ANY) },
	{ name: "getAsyncIterator", operands: exactly(1), paths: dispatched(Type.object) },
	{ name: "iteratorInvoke", operands: exactly(4), paths: dispatched(ANY) },
	{ name: "iteratorResult", operands: exactly(1), paths: dispatched(Type.object) },
	{
		name: "missingIteratorThrow",
		operands: exactly(0),
		paths: dispatched(Type.undefined),
	},
	/**
	 * Makes a CommonJS entry's `module` the main module, before its body runs:
	 * `process.mainModule`, and `require.main` for every `require` created afterwards.
	 */
	{ name: "setMainModule", operands: exactly(1), paths: dispatched(Type.undefined) },
	/**
	 * Evaluates the program's modules through module records, in the evaluation
	 * order of top-level await and deferred imports. The first operand holds each
	 * module's body, or undefined for a module without one, followed by an array of
	 * its module requests in source order: the index of a module it imports, or its
	 * bitwise complement for an `import defer`. The entry comes first. The second
	 * holds each namespace a dynamic or deferred import reads, followed by its
	 * module's index.
	 */
	{
		name: "evaluateModuleGraph",
		operands: exactly(3),
		paths: dispatched(Type.undefined),
	},
	{ name: "attachCreatedRequire", operands: exactly(2), paths: dispatched(ANY) },
	/** The deferred namespace of a module, which evaluates it on first property access. */
	{ name: "deferredNamespace", operands: exactly(1), paths: dispatched(Type.object) },
	{ name: "newDisposeCapability", operands: exactly(0), paths: dispatched(Type.object) },
	{ name: "addDisposableResource", operands: exactly(3), paths: dispatched(ANY) },
	{ name: "disposeScope", operands: exactly(3), paths: dispatched(Type.undefined) },
	{ name: "disposeScopeStep", operands: exactly(3), paths: dispatched(ANY) },
	{
		name: "assetHandle",
		operands: exactly(1),
		// In an object of its own, which only a program with assets links.
		paths: [{ ...ANYTHING, by: "assetHandle", passes: "vector", returns: Type.object }],
	},
	{
		name: "importRegisteredModule",
		operands: exactly(2),
		paths: dispatched(Type.object),
	},
	{ name: "withObject", operands: exactly(1), paths: dispatched(Type.object) },
	{ name: "withHasBinding", operands: exactly(2), paths: dispatched(Type.boolean) },
	{ name: "withGetBinding", operands: exactly(3), paths: dispatched(ANY) },
	{ name: "withSetBinding", operands: exactly(4), paths: dispatched(Type.undefined) },
	{
		name: "publishSourceBuiltin",
		operands: exactly(2),
		paths: dispatched(Type.undefined),
	},
	/**
	 * GlobalDeclarationInstantiation of a script: the module body's function value,
	 * then a kind, a name and a cell slot or function value per declaration, as
	 * `MalPocScriptDeclaration` describes.
	 */
	{
		name: "scriptDeclarations",
		operands: atLeast(1, { group: DECLARATION }),
		paths: dispatched(Type.undefined),
	},
	/** Sloppy `delete name` of a free identifier, which a global lexical binding refuses. */
	{ name: "deleteGlobal", operands: exactly(1), paths: dispatched(Type.boolean) },
	{ name: "hasModuleNamespace", operands: exactly(1), paths: dispatched(Type.boolean) },
	{ name: "importModuleRequest", operands: exactly(4), paths: dispatched(Type.object) },
	/** Converts a substitution with the string hint and leaves Numbers in their unformatted form. */
	{
		name: "templatePart",
		operands: exactly(1),
		paths: [
			inline("the operand is a String or a Number", Type.string | Type.number, 0),
			{
				...ANYTHING,
				by: "toString",
				when: "anything else is converted",
				engine: "native",
				passes: "arguments",
				returns: Type.string,
				polls: true,
			},
			{ ...DISPATCHER, engine: "portable", returns: Type.string | Type.number },
		],
	},
	/** Checks the prefix length after a substitution and its following quasi. */
	{ name: "templateLength", operands: exactly(3), paths: dispatched(Type.number) },
	/** Builds text from already coerced String or Number parts. */
	{
		name: "templateConcat",
		operands: atLeast(2, { most: MAX_STRING_CONCAT_INPUTS }),
		paths: dispatched(Type.string),
	},
	{ name: "regexpExecCall", operands: exactly(3), paths: direct("regexpExecCall", ANY) },
	{ name: "regexpTestCall", operands: exactly(3), paths: direct("regexpTestCall", ANY) },
	{
		name: "stringCharCodeAtCall",
		operands: exactly(3),
		paths: [
			...direct("stringCharCodeAtCall", ANY),
			inline("a string has a unit at the index", Type.number, 0),
			{
				by: "codeUnit",
				when: "the string has no storage of its own",
				engine: "native",
				returns: ANY,
				effects: 0,
				exception: "never",
				polls: false,
			},
		],
	},
	/**
	 * Global EvalDeclarationInstantiation: a record for Annex B flags or undefined,
	 * then a kind, name and function value or undefined per declaration, as
	 * `MalPocScriptDeclaration` describes. Only portable plans carry it.
	 */
	{
		name: "evalDeclarations",
		operands: atLeast(1, { group: DECLARATION }),
		paths: [
			{
				...ANYTHING,
				by: "evalDeclarations",
				engine: "portable",
				returns: Type.undefined,
			},
		],
	},
	{ name: "isEvalIntrinsic", operands: exactly(1), paths: dispatched(Type.boolean) },
	{ name: "directEval", operands: exactly(4), paths: dispatched(ANY) },
	{ name: "evalModuleRead", operands: exactly(3), paths: dispatched(ANY) },
	{ name: "evalModuleAssign", operands: exactly(4), paths: dispatched(Type.undefined) },
	/** Whether the global environment binds a name, an uninitialized lexical binding included. */
	{ name: "hasGlobal", operands: exactly(1), paths: dispatched(Type.boolean) },
	{ name: "referenceError", operands: exactly(1), paths: dispatched(Type.undefined) },
	{ name: "syntaxError", operands: exactly(1), paths: dispatched(Type.undefined) },
	/** CreateBytesModule: the `Uint8Array` of a bytes module, from the file's bytes as base64. */
	{ name: "bytesModule", operands: exactly(1), paths: dispatched(Type.object) },
	/**
	 * IteratorStep on a record, for a value nobody reads: undefined, or the empty
	 * marker once the iterator is done. It never reads the result's `value`.
	 */
	{
		name: "iteratorSkip",
		operands: exactly(1),
		paths: [
			inline("an array iterator is active", ANY, Effect.reads | Effect.writes),
			...direct("iteratorSkip", ANY),
		],
	},
	/**
	 * The call of a member with one argument, for a result of which only the length is
	 * read. `Object.keys` and `Object.values` of an object they can count without running
	 * code give a marker that holds the count, and `GetNamed` reads its length.
	 */
	{ name: "countedCall", operands: exactly(3), paths: direct("countedCall", ANY) },
	/**
	 * The call of a member with one argument, for a result that the next operation takes an
	 * iterator of and nothing else reads. `Object.keys` gives a list it shares between calls.
	 */
	{ name: "iteratedCall", operands: exactly(3), paths: direct("iteratedCall", ANY) },
	/**
	 * An object literal that starts with a spread: the source, then how many properties
	 * the literal goes on with, for which the copy leaves room.
	 */
	{ name: "cloneObject", operands: exactly(2), paths: dispatched(Type.object) },
	/** An array of all values that the iterator of a record has left. */
	{
		name: "iteratorRest",
		operands: exactly(1),
		paths: direct("iteratorRest", Type.object),
	},
	/** `getIterator` of what the original `Object.entries` gives for its operand. */
	{
		name: "entriesIterator",
		operands: exactly(1),
		paths: direct("entriesIterator", Type.object),
	},
	/** A new array that takes a count of elements without growing. */
	{ name: "arrayReserve", operands: exactly(1), paths: created("arrayReserve") },
	/**
	 * How many elements a loop in the place of a call goes over: the function that was read
	 * from the receiver, the receiver, and the callback method of arrays that the loop stands
	 * for, by its place in the runtime's list. A negative number when the call has to be made,
	 * since either is something else or a subclass decides what the result is.
	 */
	{
		name: "arrayLoop",
		operands: exactly(3),
		paths: [
			{
				by: "arrayLoop",
				passes: "arguments",
				returns: Type.number,
				effects: Effect.reads,
				exception: "never",
				polls: false,
			},
		],
	},
	/**
	 * The start of an array literal up to its first spread: what is spread, its source
	 * spelling, how many elements the literal goes on with, for which the array leaves room,
	 * then the elements before the spread.
	 */
	{ name: "arrayFrom", operands: atLeast(3), paths: constructed("arrayFrom") },
] as const satisfies ReadonlyArray<RuntimeOperation>;

export type RuntimeName = (typeof OPERATIONS)[number]["name"];

/**
 * The operations `Op.Runtime` performs, by index, as `MalPocRuntimeFunction` in the
 * pack's `mal_poc.h` numbers them. The order is the encoding of portable images too.
 *
 * A row is the one description of what an operation takes, gives and may do. The passes
 * read the union over its paths, the code generators may only call what a path names, and
 * the switches of the pack don't compile when they perform other operations than the rows
 * say. `exits.ts` describes the helpers on its own, and refuses the call where a row and
 * its helper differ.
 */
export const RUNTIME: ReadonlyArray<RuntimeOperation & { readonly name: RuntimeName }> =
	OPERATIONS;

const runtimeIndices = new Map(RUNTIME.map((entry, index) => [entry.name, index]));

/** The `RUNTIME` index of a runtime operation. */
export function runtime(name: RuntimeName): number {
	return runtimeIndices.get(name) ?? -1;
}

const SINGLE_ARGUMENT_METHODS: ReadonlyMap<string, RuntimeName> = new Map<
	string,
	RuntimeName
>([
	["exec", "regexpExecCall"],
	["test", "regexpTestCall"],
	["charCodeAt", "stringCharCodeAtCall"],
]);

/** The names that `singleArgumentMethodCall` has an operation for. */
export const singleArgumentMethods: ReadonlyArray<string> = [
	...SINGLE_ARGUMENT_METHODS.keys(),
];

/**
 * The operation that stands in for the call of a method named `name` with exactly one
 * argument and no spread, if there is one. It takes the method that was read, the receiver
 * and the argument, and tries the built-in method before it calls what was read.
 */
export function singleArgumentMethodCall(name: string): RuntimeName | undefined {
	return SINGLE_ARGUMENT_METHODS.get(name);
}

/** The paths of an operation that `engine` can take. */
export function pathsOf(
	{ paths }: RuntimeOperation,
	engine: "native" | "portable",
): ReadonlyArray<OperationPath> {
	return paths.filter((path) => (path.engine ?? engine) === engine);
}
