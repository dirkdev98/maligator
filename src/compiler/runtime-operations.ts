import {
	BUFFER_READ_CALLBACK,
	DATA_VIEW_CALLBACKS,
	HELPERS,
	KEEP_DOUBLE,
	KEEP_GENERAL,
	KEPT_HELPERS,
	keptEntry,
	MATH_CALLBACKS,
	MATH_ENTRIES,
	SHARED_CODE,
} from "./abi.ts";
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
 *
 * An assertion build of the runtime holds an operation to `reenters` and `collects`, and
 * to what its row says of exceptions. `reads` and `writes` rest on reading its C code.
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

/**
 * Uses of one operand beyond taking its value. Reentry can affect anything that
 * program code can already reach, even an operand with no use bits. Conversions
 * and calls performed by that code belong to its own operations. A result that
 * can carry an operand's identity needs `returns` regardless of how the operation
 * got that result, including from code it entered.
 *
 * A missing bit is a promise that passes build on. An assertion build of the runtime holds
 * an operation to `converts` and `returns` by the identity of its operands, and to `fresh`
 * for the value it returns. It holds one to `calls` only where no operand may be called:
 * through an operand that may be, the operation finds and calls any function, also one
 * that a second operand passes, and an identity can't tell the two apart. What a builtin
 * does that the operation calls or steps is that builtin's. Reads and stores happen all
 * over the runtime and not at one boundary, so `reads`, `changes` and `keeps` rest on
 * reading the C code of the operation.
 */
export const Operand = {
	/** Reads properties, elements or internal slots. */
	reads: 1,
	/** May convert it or obtain and consume its iterator. */
	converts: 2,
	/** Writes properties, elements or internal slots. */
	changes: 4,
	/** May keep it past the operation. */
	keeps: 8,
	/** May return this very object. */
	returns: 16,
	/** May invoke it or hand it to code that can invoke it. */
	calls: 32,
} as const;

export const ANY_OPERAND = 63;

/** Operand uses in order, followed by a repeating group for variadic operations. */
export interface OperandUses {
	readonly prefix: ReadonlyArray<number>;
	readonly repeat?: ReadonlyArray<number>;
}

/**
 * How generated code observes the runtime's completion. After `return` the function has nothing
 * left to do but that, or to pass an exception on to its caller.
 */
export type ExitAnswer = "none" | "test" | "leave" | "flag" | "terminated" | "return";

/** The types an operation gives, or how they follow from those of its first operand. */
export type ResultRule = number | ((input: number) => number);

export interface OperationRow {
	readonly returns: ResultRule;
	readonly effects: number;
	/** Unlike `Effect.throws`, includes exceptions from allocation failure. */
	readonly exception: "never" | "possible" | "always";
	/**
	 * The function that makes the call needs no poll of its own for it as it returns: the
	 * runtime polls once code of the program returned to it, or no poll could collect then.
	 */
	readonly polls: boolean;
	readonly use: OperandUses;
	/** Every successful result is primitive or a newly allocated, unpublished object. */
	readonly fresh: boolean;
	/** The caller has no live values to publish, or the helper roots them itself. */
	readonly rooted?: boolean;
	/** Whether the caller stores a source position for a possible stack trace. */
	readonly traces?: boolean;
	readonly answer?: ExitAnswer;
	/**
	 * A refinement when each operand marked `converts` has a type in `PRIMITIVE`.
	 * The outer row describes calls whose operands haven't been proven to qualify.
	 */
	readonly primitive?: {
		readonly effects: number;
		readonly exception: OperationRow["exception"];
		readonly use: OperandUses;
	};
}

/**
 * One implementation of an operation. Passes use the union of paths unless they
 * have proved a stronger condition at the operation.
 */
export interface OperationPath extends OperationRow {
	readonly by: "inline" | HelperRole | "evalDeclarations" | "registeredNamespace";
	readonly when?: string;
	readonly engine?: "native" | "portable";
	readonly passes?: "arguments" | "vector";
	/** The helper assists a path but its own result is not the SSA result. */
	readonly auxiliary?: true;
}

/** How a row's completion is handled unless its calling convention says otherwise. */
const EXCEPTION_ANSWERS = { never: "none", possible: "test", always: "leave" } as const;

export function operationAnswer(row: OperationRow): ExitAnswer {
	return row.answer ?? EXCEPTION_ANSWERS[row.exception];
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

/** The last operand can be left out. */
function optionally(most: number): OperandCount {
	return { least: most - 1, most, group: 1 };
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

export type HelperRole = keyof typeof HELPERS;

const R = Operand.reads;
const M = Operand.changes;
const K = Operand.keeps;
const A = Operand.returns;
const C = Operand.converts;
const F = Operand.calls;
const U = ANY_OPERAND;

// An object used as the receiver of a conversion or accessor can observe itself in user code.
const EXPOSED = R | M | K | F;
const COERCED = EXPOSED | C;
const RAISES = Effect.throws | Effect.collects;
const READS = Effect.reads;
const WRITES = Effect.writes;
const ALLOCATES = Effect.collects;
const LOOKUP = RAISES | READS | Effect.reenters;
const MUTATION = LOOKUP | WRITES;

function uses(
	prefix: ReadonlyArray<number> = [],
	repeat?: ReadonlyArray<number>,
): OperandUses {
	return repeat === undefined ? { prefix } : { prefix, repeat };
}

export function useOf(
	{ prefix, repeat }: OperandUses,
	operand: number,
	otherwise: number,
): number {
	return (
		prefix[operand] ?? repeat?.[(operand - prefix.length) % repeat.length] ?? otherwise
	);
}

function row(
	returns: ResultRule,
	effects: number,
	use: OperandUses,
	options: Partial<OperationRow> = {},
): OperationRow {
	return {
		returns,
		effects,
		exception:
			(effects & (Effect.throws | Effect.reenters | Effect.collects)) !== 0
				? "possible"
				: "never",
		polls: false,
		use,
		fresh: ((typeof returns === "number" ? returns : returns(ANY)) & Type.object) === 0,
		...options,
	};
}

function dispatch(behavior: OperationRow): OperationPath {
	return {
		...behavior,
		by: "runtime",
		passes: "vector",
		// Native dispatcher sites handle the shared completion protocol.
		answer: "test",
	};
}

function dispatched(
	returns: ResultRule,
	effects: number,
	use: OperandUses,
	options?: Partial<OperationRow>,
): Paths {
	return [dispatch(row(returns, effects, use, options))];
}

function helper(
	by: HelperRole,
	behavior: OperationRow,
	passes: "arguments" | "vector" = "arguments",
): OperationPath {
	return { ...behavior, by, passes };
}

function direct(
	by: HelperRole,
	returns: ResultRule,
	effects: number,
	use: OperandUses,
	options?: Partial<OperationRow>,
): Paths {
	return [helper(by, row(returns, effects, use, options))];
}

function inline(
	when: string,
	returns: ResultRule,
	effects: number,
	use: OperandUses,
	fresh?: boolean,
): OperationPath {
	return {
		...row(returns, effects, use, fresh === undefined ? undefined : { fresh }),
		by: "inline",
		when,
		engine: "native",
	};
}

function acrossEngines(
	by: HelperRole,
	behavior: OperationRow,
	passes: "arguments" | "vector" = "arguments",
): Paths {
	return [
		{ ...helper(by, behavior, passes), engine: "native" },
		{ ...dispatch(behavior), engine: "portable" },
	];
}

function constructed(by: "construct" | "superConstruct", use: OperandUses): Paths {
	// Even a base constructor may return an existing object.
	return [
		...acrossEngines(by, row(Type.object, UNKNOWN, use), "vector"),
		withoutObject(use),
	];
}

function withoutObject(use: OperandUses): OperationPath {
	return {
		...row(Type.undefined, UNKNOWN, use),
		by: "constructed",
		auxiliary: true,
		when: "a class that extends another returned no object",
		engine: "native",
	};
}

function spread(returns: ResultRule, use: OperandUses): Paths {
	const behavior = row(returns, UNKNOWN, use);
	return [...acrossEngines("spread", behavior, "vector"), spreadRest(behavior)];
}

function spreadRest(behavior: OperationRow): OperationPath {
	return {
		...behavior,
		by: "spreadRest",
		when: "it passes on a rest array that nothing else needs",
		engine: "native",
	};
}

/**
 * Both `defineField` and `literalDefine` can define on what `super()` returned, which can be
 * any object. The trap of a Proxy gets the value, and an element of a typed array and the
 * length of an array convert it.
 */
const DEFINITION = row(Type.undefined, MUTATION, uses([EXPOSED, 0, COERCED]));
const DEFINED: Paths = [
	{
		...DEFINITION,
		polls: true,
		by: "define",
		when: "plain data under a constant key",
		engine: "native",
	},
	dispatch(DEFINITION),
];

const COPIED = row(Type.object, LOOKUP, uses([EXPOSED, 0], [0, K]), { fresh: true });

const KNOWN_SLOT = "the index of the slot is a constant";
const CAPTURE_STORE = row(Type.undefined, WRITES, uses([M, 0, K]));
const BARRIER: OperationPath = {
	...CAPTURE_STORE,
	by: "captureStore",
	when: "the collector has to know about the store",
	engine: "native",
};
const THROW_UNINITIALIZED = row(0, RAISES, uses([0]), { exception: "always" });
const UNINITIALIZED: OperationPath = {
	...THROW_UNINITIALIZED,
	by: "throwUninitialized",
	when: "the binding is uninitialized",
	engine: "native",
};

/** ToNumeric gives a BigInt only for a BigInt, or for what an object converts to. */
export function numeric(input: number): number {
	return (
		((input & ~(Type.bigint | Type.symbol)) !== 0 ? Type.number : 0) |
		((input & (Type.bigint | Type.object)) !== 0 ? Type.bigint : 0)
	);
}

/** An update keeps the type of the numeric value it changes. */
export function sameNumeric(input: number): number {
	return input & (Type.number | Type.bigint);
}

/** The operands of a declaration: its kind, its name and what it declares. */
const DECLARATION = 3;

const STRING_CONVERSION = row(Type.string, LOOKUP, uses([COERCED]), { polls: true });

const STRING_LENGTH_ERROR = row(0, RAISES, uses(), { exception: "always" });

const OPERATIONS = [
	/** `new callee(...arguments)`: callee, source spelling, then the arguments. */
	{
		name: "construct",
		operands: atLeast(2),
		paths: constructed("construct", uses([U, 0], [U])),
	},
	/** `new callee(...array)`: callee, source spelling, then the argument array. */
	{
		name: "constructSpread",
		operands: exactly(3),
		paths: dispatched(Type.object, UNKNOWN, uses([U, 0, U])),
	},
	/** A call with an argument array: callee, receiver, argument array, source spelling. */
	{
		name: "callSpread",
		operands: exactly(4),
		paths: dispatched(ANY, UNKNOWN, uses([U, U, U, 0])),
	},
	/**
	 * `callee(...leading, ...iterable)`: callee, receiver, source spelling, iterable, then the
	 * leading arguments.
	 */
	{
		name: "callIterable",
		operands: atLeast(4),
		paths: spread(ANY, uses([U, U, 0, U], [U])),
	},
	/** As `callIterable` for `new`: callee, source spelling, iterable, the leading arguments. */
	{
		name: "constructIterable",
		operands: atLeast(3),
		paths: [
			...spread(Type.object, uses([U, 0, U], [U])),
			withoutObject(uses([U, 0, U], [U])),
		],
	},
	/** As `callIterable` for `super()`: parent, new.target, receiver, iterable, the leading arguments. */
	{
		name: "superConstructIterable",
		operands: atLeast(4),
		paths: [
			...spread(Type.object, uses([U, U, U, U], [U])),
			withoutObject(uses([U, U, U, U], [U])),
		],
	},
	/** Appends each value after the array's last element: the array, then the values. */
	{
		name: "arrayAppend",
		operands: atLeast(1),
		paths: [
			...dispatched(Type.undefined, RAISES | READS | WRITES, uses([R | M], [K])),
			{
				...row(Type.undefined, RAISES | READS | WRITES, uses([R | M, K])),
				by: "arrayAppend",
				when: "it is one value",
				engine: "native",
			},
		],
	},
	/** Appends what iterating a value yields after the array's last element: array, iterable, source spelling or undefined for an argument list. */
	{
		name: "arraySpread",
		operands: exactly(3),
		paths: dispatched(Type.undefined, MUTATION, uses([R | M, COERCED, 0])),
	},
	/**
	 * GetIterator(iterable, sync): an iterator record, the iterator and its `next`
	 * method, which only the other iterator operations read.
	 */
	{
		name: "getIterator",
		operands: exactly(1),
		paths: [
			inline("an Array is iterated as it was made", ANY, READS, uses([R | K])),
			...direct("getIterator", Type.object, LOOKUP, uses([COERCED]), { fresh: true }),
			{
				...row(Type.undefined, LOOKUP, uses([COERCED])),
				by: "openIterator",
				auxiliary: true,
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
			inline("an array iterator is active", ANY, READS | WRITES, uses([R | M])),
			...direct("iteratorStep", ANY, MUTATION, uses([R | M])),
			{
				...row(ANY, MUTATION, uses([R | M])),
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
			inline("no `return` can be found", Type.undefined, READS, uses([R])),
			...direct("iteratorClose", Type.undefined, LOOKUP, uses([R])),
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
		paths: direct("iteratorCloseQuietly", Type.undefined, MUTATION, uses([R])),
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
			inline(
				"the value is neither undefined nor null",
				Type.undefined,
				0,
				uses([0, 0, 0]),
			),
			{
				...row(Type.undefined, ALLOCATES, uses(), { exception: "never" }),
				by: "string",
				auxiliary: true,
				when: "only the message of the error needs the names",
				engine: "native",
			},
			...dispatched(Type.undefined, RAISES, uses([0, 0, 0])),
		],
	},
	/**
	 * CopyDataProperties into a new object, for a rest property: the source, then
	 * the names the pattern listed before the rest, which it leaves out.
	 */
	{
		name: "objectRest",
		operands: atLeast(1),
		paths: dispatched(Type.object, LOOKUP, uses([EXPOSED], [0]), { fresh: true }),
	},
	{
		name: "instanceOf",
		operands: exactly(2),
		paths: [
			inline("the constructor tests the ordinary way", Type.boolean, READS, uses([R, R])),
			{
				...row(Type.boolean, LOOKUP, uses([EXPOSED, EXPOSED])),
				by: "instanceOf",
				engine: "native",
			},
			{
				...dispatch(row(Type.boolean, LOOKUP, uses([EXPOSED, EXPOSED]))),
				engine: "portable",
			},
		],
	},
	{
		name: "classHeritage",
		operands: exactly(1),
		paths: dispatched(Type.object | Type.null, LOOKUP, uses([EXPOSED | A])),
	},
	{
		name: "classLink",
		operands: exactly(4),
		paths: dispatched(
			Type.undefined,
			READS | WRITES | ALLOCATES,
			uses([R | M, R | M, R | K, R | K]),
			{ exception: "never" },
		),
	},
	{
		name: "defineMethod",
		operands: exactly(3),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([R | M, 0, M | K])),
	},
	{
		name: "defineGetter",
		operands: exactly(3),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([R | M, 0, M | K])),
	},
	{
		name: "defineSetter",
		operands: exactly(3),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([R | M, 0, M | K])),
	},
	{ name: "defineField", operands: exactly(3), paths: DEFINED },
	{
		name: "superConstruct",
		operands: atLeast(3),
		paths: constructed("superConstruct", uses([U, U, 0], [U])),
	},
	/** `super(...array)`: parent, new.target, receiver, then the argument array. */
	{
		name: "superConstructSpread",
		operands: exactly(4),
		paths: [
			...dispatched(Type.object, UNKNOWN, uses([U, U, 0, U])),
			spreadRest(row(Type.object, UNKNOWN, uses([U, U, 0, U]))),
			withoutObject(uses([U, U, 0, U])),
		],
	},
	{
		name: "superGet",
		operands: exactly(3),
		// A getter can return the key, which its own conversion gave to program code.
		paths: dispatched(ANY, LOOKUP, uses([EXPOSED | A, COERCED | A, EXPOSED | A])),
	},
	{
		name: "superSet",
		operands: exactly(5),
		paths: dispatched(
			Type.undefined,
			MUTATION,
			uses([EXPOSED, COERCED, EXPOSED, COERCED, 0]),
		),
	},
	{
		name: "requireThis",
		operands: exactly(1),
		paths: dispatched(ANY, RAISES, uses([A])),
	},
	{
		name: "uninitialized",
		operands: exactly(1),
		paths: dispatched(0, RAISES, uses([0]), { exception: "always" }),
	},
	/** A derived constructor's raw result: the value, else for undefined the receiver, empty before super(). */
	{
		name: "derivedReturn",
		operands: exactly(2),
		paths: dispatched(ANY, 0, uses([A, A])),
	},
	{
		name: "key",
		operands: exactly(1),
		paths: dispatched(Type.string | Type.symbol | Type.number, LOOKUP, uses([COERCED]), {
			primitive: {
				effects: ALLOCATES,
				exception: "possible",
				use: uses([0]),
			},
		}),
	},
	{
		name: "getPrototype",
		operands: exactly(1),
		paths: acrossEngines("getPrototype", row(Type.object | Type.null, READS, uses([R]))),
	},
	{
		name: "privateName",
		operands: exactly(0),
		paths: dispatched(Type.symbol, ALLOCATES, uses()),
	},
	{
		name: "definePrivate",
		operands: exactly(3),
		paths: direct("definePrivate", Type.undefined, RAISES | WRITES, uses([R | M, 0, K])),
	},
	{
		name: "loadPrivate",
		operands: exactly(2),
		paths: [
			inline("the object has a slot for the name", ANY, READS, uses([R | A, 0])),
			...direct("loadPrivate", ANY, RAISES | READS, uses([R | A, 0])),
		],
	},
	{
		name: "storePrivate",
		operands: exactly(3),
		paths: [
			inline(
				"the object has a slot for the name",
				Type.undefined,
				WRITES,
				uses([M, 0, K]),
			),
			{
				...inline("a store that marks", Type.undefined, WRITES, uses([M, 0, K])),
				by: "storeField",
			},
			...direct(
				"storePrivate",
				Type.undefined,
				RAISES | READS | WRITES,
				uses([R | M, 0, K]),
			),
		],
	},
	{
		name: "hasPrivate",
		operands: exactly(2),
		paths: [
			inline("the object has a slot for the name", Type.boolean, READS, uses([R, 0])),
			...direct("hasPrivate", Type.boolean, RAISES | READS, uses([R, 0])),
		],
	},
	{
		name: "newContext",
		operands: exactly(1),
		paths: acrossEngines(
			"newContext",
			row(Type.object, ALLOCATES, uses([0]), { fresh: true }),
		),
	},
	{
		name: "rawContext",
		operands: exactly(2),
		paths: [
			inline(KNOWN_SLOT, ANY, READS, uses([R | A, 0])),
			...dispatched(ANY, READS, uses([R | A, 0])),
		],
	},
	/** The context, the slot, and the name of the variable if it can be uninitialized. */
	{
		name: "readContext",
		operands: optionally(3),
		paths: [
			inline(KNOWN_SLOT, ANY, READS, uses([R | A, 0, 0])),
			UNINITIALIZED,
			...dispatched(ANY, RAISES | READS, uses([R | A, 0, 0])),
		],
	},
	{
		name: "initializeContext",
		operands: exactly(3),
		paths: [
			inline(KNOWN_SLOT, Type.undefined, WRITES, uses([M, 0, K])),
			BARRIER,
			dispatch(CAPTURE_STORE),
		],
	},
	/** The context, the slot, the value, and the name if it can be uninitialized. */
	{
		name: "assignContext",
		operands: optionally(4),
		paths: [
			inline(KNOWN_SLOT, Type.undefined, READS | WRITES, uses([R | M, 0, K, 0])),
			BARRIER,
			UNINITIALIZED,
			...dispatched(Type.undefined, RAISES | READS | WRITES, uses([R | M, 0, K, 0])),
		],
	},
	{
		name: "copyContext",
		operands: exactly(1),
		paths: acrossEngines(
			"copyContext",
			row(Type.object, READS | ALLOCATES, uses([R | K]), { fresh: true }),
		),
	},
	/**
	 * Lets the object that a constructor fills in keep slots for the names in a `layoutText`,
	 * if it is a new one that has room for them.
	 */
	{
		name: "keepSlots",
		operands: exactly(2),
		paths: [
			inline(
				"the object is new or can't keep them",
				Type.undefined,
				WRITES,
				uses([M, 0]),
			),
			{
				...row(Type.undefined, ALLOCATES | WRITES, uses([M, 0]), { exception: "never" }),
				by: "keepSlots",
				when: "the isolate has no such object yet",
				engine: "native",
			},
			{
				...row(Type.undefined, ALLOCATES | WRITES, uses([M, 0]), { exception: "never" }),
				by: "keepMoreSlots",
				when: "a parent left the object in another shape than the last one",
				engine: "native",
			},
			{
				...row(Type.undefined, READS, uses([R, 0])),
				by: "learnFields",
				auxiliary: true,
				when: "the site doesn't know what the stores after it lead to",
				engine: "native",
			},
		],
	},
	/**
	 * The object that a constructor fills in, for one that `IsCallee` found to have settled
	 * its size, and the names that it keeps slots for, if any. An accessor-backed prototype can
	 * run code on the fallback.
	 */
	{
		name: "newReceiver",
		operands: optionally(2),
		paths: [
			{
				...row(Type.object, READS, uses([R | K]), { fresh: true }),
				by: "newInstance",
				when: "the constructor's prototype and shape match the site",
				engine: "native",
			},
			{
				...row(Type.object, LOOKUP, uses([EXPOSED, 0]), { fresh: true }),
				by: "newKeptReceiver",
				when: "the object keeps slots and the site doesn't know its layout",
				engine: "native",
			},
			...acrossEngines(
				"newReceiver",
				row(Type.object, LOOKUP, uses([EXPOSED]), { fresh: true }),
			),
		],
	},
	{
		name: "bigintLiteral",
		operands: exactly(1),
		paths: dispatched(Type.bigint, ALLOCATES, uses([0])),
	},
	/**
	 * Defines a property of an object literal, or a class field with a computed key whose
	 * function or class takes its name from that key: the object, the key, the value and the
	 * kind, 0 for plain data.
	 */
	{ name: "literalDefine", operands: exactly(4), paths: DEFINED },
	{
		name: "literalProto",
		operands: exactly(2),
		paths: dispatched(Type.undefined, READS | ALLOCATES | WRITES, uses([R | M, R | K]), {
			exception: "never",
		}),
	},
	/** Throws for a use of a private method or accessor: its name, and a `PrivateRefusal`. */
	{
		name: "refusePrivate",
		operands: exactly(2),
		paths: dispatched(0, RAISES, uses([0, 0]), { exception: "always" }),
	},
	{ name: "hostRead", operands: exactly(1), paths: dispatched(ANY, READS, uses([0])) },
	{
		name: "moduleNamespace",
		operands: exactly(1),
		paths: [
			...dispatched(Type.object, RAISES | READS | WRITES, uses([0])),
			{
				...row(Type.object, RAISES | READS | WRITES, uses([0])),
				by: "registeredNamespace",
				when: "code registered at run time names a module of its own",
				engine: "portable",
			},
		],
	},
	{
		name: "populateNamespace",
		operands: exactly(2),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([M, R | K])),
	},
	{
		name: "requireCommonJS",
		operands: atLeast(1, { most: 2 }),
		paths: dispatched(ANY, UNKNOWN, uses([U, U])),
	},
	{
		name: "requireFunction",
		operands: exactly(2),
		paths: dispatched(Type.object, LOOKUP, uses([R | K, EXPOSED]), { fresh: true }),
	},
	{
		name: "snapshotCommonJSExport",
		operands: exactly(2),
		paths: dispatched(ANY, MUTATION, uses([EXPOSED | A, 0])),
	},
	{
		name: "evaluateModule",
		operands: exactly(1),
		paths: dispatched(Type.undefined, UNKNOWN, uses([U])),
	},
	/** Imports a namespace with its initializer array, or undefined when the host already installed it. */
	{
		name: "importModule",
		operands: exactly(3),
		paths: dispatched(Type.object, UNKNOWN, uses([U, U, U])),
	},
	{
		name: "objectSpread",
		operands: exactly(2),
		paths: dispatched(Type.undefined, MUTATION, uses([M, EXPOSED])),
	},
	{
		name: "toNumeric",
		operands: exactly(1),
		paths: [
			inline("the operand is a Number", numeric, 0, uses([0])),
			...dispatched(numeric, LOOKUP, uses([COERCED]), {
				primitive: {
					effects: ALLOCATES,
					exception: "possible",
					use: uses([0]),
				},
			}),
		],
	},
	{
		name: "numericUpdate",
		operands: exactly(2),
		paths: [
			inline("an int32 stays one", sameNumeric, 0, uses([0, 0])),
			...dispatched(sameNumeric, RAISES, uses([0, 0])),
		],
	},
	/** Throws unless an object has a private name: the object, the name, and whether for a write. */
	{
		name: "requirePrivate",
		operands: exactly(3),
		paths: [
			inline(
				"the object has a slot for the name",
				Type.undefined,
				READS,
				uses([R, 0, 0]),
			),
			...direct("requirePrivate", Type.undefined, RAISES | READS, uses([R, 0, 0])),
		],
	},
	{
		name: "sloppyThis",
		operands: exactly(1),
		paths: [
			inline("the value is an object", Type.object, 0, uses([A])),
			...dispatched(Type.object, READS | ALLOCATES, uses([A])),
		],
	},
	{
		name: "argumentsObject",
		operands: atLeast(3),
		paths: [
			// A use that needs the object after all builds it there.
			inline(
				"the uses can read the incoming arguments",
				Type.object,
				0,
				uses([0, 0, 0], [0]),
				true,
			),
			...dispatched(Type.object, READS | ALLOCATES, uses([R | K, 0, K], [K]), {
				fresh: true,
			}),
		],
	},
	{
		name: "assignConstant",
		operands: exactly(0),
		paths: dispatched(0, RAISES, uses([]), { exception: "always" }),
	},
	{
		name: "bindThis",
		operands: exactly(3),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([R | M, 0, K])),
	},
	{
		name: "hasProperty",
		operands: exactly(2),
		paths: direct("hasProperty", Type.boolean, LOOKUP, uses([COERCED, EXPOSED])),
	},
	{
		name: "deleteProperty",
		operands: exactly(3),
		paths: dispatched(Type.boolean, MUTATION, uses([EXPOSED, COERCED, 0])),
	},
	{
		name: "deleteSuper",
		operands: exactly(0),
		paths: dispatched(0, RAISES, uses([]), { exception: "always" }),
	},
	{
		name: "globalObject",
		operands: exactly(0),
		paths: dispatched(Type.object, READS, uses([])),
	},
	{
		name: "arrayAppendHoles",
		operands: exactly(2),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([R | M, 0])),
	},
	{
		name: "stringCodeUnits",
		operands: exactly(1),
		paths: dispatched(Type.string, RAISES, uses([0])),
	},
	{
		name: "regexpLiteral",
		operands: exactly(2),
		paths: dispatched(Type.object, RAISES, uses([0, 0]), { fresh: true }),
	},
	/**
	 * A RegExp literal that no program code can get hold of, when its last operand is a
	 * string: every evaluation then gives one object. Otherwise as `regexpLiteral`.
	 */
	{
		name: "regexpShared",
		operands: exactly(3),
		paths: direct("regexpShared", Type.object, RAISES | READS | WRITES, uses([0, 0, 0])),
	},
	{
		name: "forInKeys",
		operands: exactly(1),
		paths: dispatched(Type.object, LOOKUP, uses([EXPOSED])),
	},
	{
		name: "forInHas",
		operands: exactly(3),
		paths: direct("forInHas", Type.boolean, LOOKUP, uses([EXPOSED, R, 0])),
	},
	{
		name: "templateObject",
		operands: exactly(2),
		paths: dispatched(
			Type.object,
			ALLOCATES | READS | WRITES,
			uses([R | M | A, R | M | K]),
		),
	},
	{
		name: "importMeta",
		operands: atLeast(2, { group: 3, most: 5 }),
		paths: dispatched(Type.object, LOOKUP, uses([R, 0], [U, U, U]), { fresh: true }),
	},
	/** The result promise of an async function call, before its body runs. */
	{
		name: "asyncStart",
		operands: exactly(0),
		paths: dispatched(Type.object, ALLOCATES, uses([]), { fresh: true }),
	},
	/** Settles an async function's result promise: the promise, then the returned value. */
	{
		name: "asyncResolve",
		operands: exactly(2),
		paths: dispatched(Type.undefined, MUTATION, uses([R | M | K, EXPOSED])),
	},
	/** Rejects an async function's result promise: the promise, then the thrown value. */
	{
		name: "asyncReject",
		operands: exactly(2),
		paths: dispatched(Type.undefined, UNKNOWN, uses([R | M | K, U])),
	},
	{
		name: "jsonModule",
		operands: exactly(1),
		paths: dispatched(ANY, UNKNOWN, uses([0])),
	},
	{
		name: "getAsyncIterator",
		operands: exactly(1),
		paths: dispatched(Type.object, LOOKUP, uses([COERCED]), { fresh: true }),
	},
	{
		name: "iteratorInvoke",
		operands: exactly(4),
		paths: dispatched(ANY, MUTATION, uses([R | M, 0, U, 0])),
	},
	{
		name: "iteratorResult",
		operands: exactly(1),
		paths: dispatched(Type.object, RAISES, uses([A])),
	},
	{
		name: "missingIteratorThrow",
		operands: exactly(0),
		paths: dispatched(0, RAISES, uses([]), { exception: "always" }),
	},
	/**
	 * Makes a CommonJS entry's `module` the main module, before its body runs:
	 * `process.mainModule`, and `require.main` for every `require` created afterwards.
	 */
	{
		name: "setMainModule",
		operands: exactly(1),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([K])),
	},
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
		paths: dispatched(Type.undefined, UNKNOWN, uses([U, U, U])),
	},
	{
		name: "attachCreatedRequire",
		operands: exactly(2),
		paths: dispatched(ANY, UNKNOWN, uses([U, U])),
	},
	/** The deferred namespace of a module, which evaluates it on first property access. */
	{
		name: "deferredNamespace",
		operands: exactly(1),
		paths: dispatched(Type.object, RAISES | READS | WRITES, uses([0])),
	},
	{
		name: "newDisposeCapability",
		operands: exactly(0),
		paths: dispatched(Type.object, ALLOCATES, uses([]), { fresh: true }),
	},
	{
		name: "addDisposableResource",
		operands: exactly(3),
		paths: dispatched(ANY, MUTATION, uses([R | M, U, 0])),
	},
	{
		name: "disposeScope",
		operands: exactly(3),
		paths: dispatched(Type.undefined, UNKNOWN, uses([R | M, 0, U])),
	},
	{
		name: "disposeScopeStep",
		operands: exactly(3),
		paths: dispatched(ANY, UNKNOWN, uses([R | M, 0, U])),
	},
	{
		name: "assetHandle",
		operands: exactly(1),
		// In an object of its own, which only a program with assets links.
		paths: [helper("assetHandle", row(Type.object, MUTATION, uses([0])), "vector")],
	},
	{
		name: "importRegisteredModule",
		operands: exactly(2),
		paths: dispatched(Type.object, UNKNOWN, uses([COERCED, 0])),
	},
	{
		name: "withObject",
		operands: exactly(1),
		paths: dispatched(Type.object, RAISES, uses([A])),
	},
	{
		name: "withHasBinding",
		operands: exactly(2),
		paths: dispatched(Type.boolean, LOOKUP, uses([EXPOSED, 0])),
	},
	{
		name: "withGetBinding",
		operands: exactly(3),
		paths: dispatched(ANY, LOOKUP, uses([EXPOSED | A, 0, 0])),
	},
	{
		name: "withSetBinding",
		operands: exactly(4),
		paths: dispatched(Type.undefined, MUTATION, uses([EXPOSED, 0, COERCED, 0])),
	},
	{
		name: "publishSourceBuiltin",
		operands: exactly(2),
		paths: dispatched(Type.undefined, RAISES | WRITES, uses([0, K])),
	},
	/**
	 * GlobalDeclarationInstantiation of a script: the module body's function value,
	 * then a kind, a name and a cell slot or function value per declaration, as
	 * `MalPocScriptDeclaration` describes.
	 */
	{
		name: "scriptDeclarations",
		operands: atLeast(1, { group: DECLARATION }),
		paths: dispatched(Type.undefined, UNKNOWN, uses([U], [0, 0, U])),
	},
	/** Sloppy `delete name` of a free identifier, which a global lexical binding refuses. */
	{
		name: "deleteGlobal",
		operands: exactly(1),
		paths: dispatched(Type.boolean, MUTATION, uses([0])),
	},
	{
		name: "hasModuleNamespace",
		operands: exactly(1),
		paths: dispatched(Type.boolean, READS | ALLOCATES, uses([0])),
	},
	{
		name: "importModuleRequest",
		operands: exactly(4),
		paths: dispatched(Type.object, UNKNOWN, uses([COERCED, U, 0, 0])),
	},
	/** Converts a substitution with the string hint and leaves Numbers in their unformatted form. */
	{
		name: "templatePart",
		operands: exactly(1),
		paths: [
			inline(
				"the operand is a String or a Number",
				Type.string | Type.number,
				0,
				uses([0]),
			),
			{
				...helper("toString", STRING_CONVERSION),
				when: "anything else is converted",
				engine: "native",
			},
			{
				...dispatch({ ...STRING_CONVERSION, returns: Type.string | Type.number }),
				engine: "portable",
			},
		],
	},
	/** Checks the prefix length after a substitution and its following quasi. */
	{
		name: "templateLength",
		operands: exactly(3),
		paths: dispatched(Type.number, RAISES, uses([0, 0, 0])),
	},
	/** Builds text from already coerced String or Number parts. */
	{
		name: "templateConcat",
		operands: atLeast(2, { most: MAX_STRING_CONCAT_INPUTS }),
		paths: dispatched(Type.string, RAISES, uses([], [0])),
	},
	{
		name: "regexpExecCall",
		operands: exactly(3),
		paths: [
			...direct("regexpExecCall", ANY, UNKNOWN, uses([U, U, U])),
			{
				...row(ANY, UNKNOWN, uses([0, U, U])),
				by: "regexpExec",
				when: "nothing read the method before the call",
				engine: "native",
			},
		],
	},
	{
		name: "regexpTestCall",
		operands: exactly(3),
		paths: [
			...direct("regexpTestCall", ANY, UNKNOWN, uses([U, U, U])),
			{
				...row(ANY, UNKNOWN, uses([0, U, U])),
				by: "regexpTest",
				when: "nothing read the method before the call",
				engine: "native",
			},
		],
	},
	{
		name: "stringCharCodeAtCall",
		operands: exactly(3),
		paths: [
			...direct("stringCharCodeAtCall", ANY, UNKNOWN, uses([U, U, U])),
			inline("a string has a unit at the index", Type.number, 0, uses([0, 0, 0])),
			{
				...row(Type.number, 0, uses([0, 0, 0])),
				by: "codeUnit",
				when: "the string has no storage of its own",
				engine: "native",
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
				// In a `node:vm` context a function is assigned to the sandbox, which can have a
				// setter or be a Proxy.
				...row(Type.undefined, UNKNOWN, uses([R | M], [0, 0, U])),
				by: "evalDeclarations",
				engine: "portable",
			},
		],
	},
	{
		name: "isEvalIntrinsic",
		operands: exactly(1),
		paths: dispatched(Type.boolean, READS, uses([0])),
	},
	{
		name: "directEval",
		operands: exactly(4),
		paths: dispatched(ANY, UNKNOWN, uses([U, 0, U, U])),
	},
	{
		name: "evalModuleRead",
		operands: exactly(3),
		paths: dispatched(ANY, RAISES | READS, uses([R, 0, 0])),
	},
	{
		name: "evalModuleAssign",
		operands: exactly(4),
		paths: dispatched(Type.undefined, RAISES | READS | WRITES, uses([R, 0, 0, K])),
	},
	/** Whether the global environment binds a name, an uninitialized lexical binding included. */
	{
		name: "hasGlobal",
		operands: exactly(1),
		paths: dispatched(Type.boolean, LOOKUP, uses([0])),
	},
	{
		name: "referenceError",
		operands: exactly(1),
		paths: dispatched(0, RAISES, uses([0]), { exception: "always" }),
	},
	{
		name: "syntaxError",
		operands: exactly(1),
		paths: dispatched(0, RAISES, uses([0]), { exception: "always" }),
	},
	/** CreateBytesModule: the `Uint8Array` of a bytes module, from the file's bytes as base64. */
	{
		name: "bytesModule",
		operands: exactly(1),
		paths: dispatched(Type.object, RAISES, uses([0]), { fresh: true }),
	},
	/**
	 * IteratorStep on a record, for a value nobody reads: undefined, or the empty
	 * marker once the iterator is done. It never reads the result's `value`.
	 */
	{
		name: "iteratorSkip",
		operands: exactly(1),
		paths: [
			inline("an array iterator is active", ANY, READS | WRITES, uses([R | M])),
			...direct("iteratorSkip", ANY, MUTATION, uses([R | M])),
		],
	},
	/**
	 * The call of a member with one argument, for a result of which only the length is
	 * read. `Object.keys` and `Object.values` of an object they can count without running
	 * code give a marker that holds the count, and `GetNamed` reads its length.
	 */
	{
		name: "countedCall",
		operands: exactly(3),
		paths: direct("countedCall", ANY, UNKNOWN, uses([U, U, U])),
	},
	/**
	 * The call of a member with one argument, for a result that the next operation takes an
	 * iterator of and nothing else reads. `Object.keys` gives a list it shares between calls.
	 */
	{
		name: "iteratedCall",
		operands: exactly(3),
		paths: direct("iteratedCall", ANY, UNKNOWN, uses([U, U, U])),
	},
	/**
	 * An object literal that starts with a spread: the source, how many properties the
	 * literal goes on with, for which the copy leaves room, then the constant names and the
	 * values that it defines on the copy. A value that isn't there yet is `undefined` until a
	 * `literalDefine` gives it, which then finds the property in its place.
	 */
	{
		name: "cloneObject",
		operands: atLeast(2, { group: 2 }),
		paths: [
			{ ...COPIED, by: "cloneObject", engine: "native" },
			{ ...dispatch(COPIED), engine: "portable" },
		],
	},
	/** An array of all values that the iterator of a record has left. */
	{
		name: "iteratorRest",
		operands: exactly(1),
		paths: direct("iteratorRest", Type.object, MUTATION, uses([R | M]), { fresh: true }),
	},
	/** `getIterator` of what the original `Object.entries` gives for its operand. */
	{
		name: "entriesIterator",
		operands: exactly(1),
		paths: direct("entriesIterator", Type.object, LOOKUP, uses([EXPOSED]), {
			fresh: true,
		}),
	},
	/** A new array that takes a count of elements without growing. */
	{
		name: "arrayReserve",
		operands: exactly(1),
		paths: direct("arrayReserve", Type.object, ALLOCATES, uses([0]), { fresh: true }),
	},
	/**
	 * How many elements a loop in the place of a call goes over: the function that was read
	 * from the receiver, the receiver, and the callback method of arrays that the loop stands
	 * for, by its place in the runtime's list. A negative number when the call has to be made,
	 * since either is something else or a subclass decides what the result is.
	 */
	{
		name: "arrayLoop",
		operands: exactly(3),
		paths: direct("arrayLoop", Type.number, READS, uses([0, R, 0])),
	},
	/**
	 * The start of an array literal up to its first spread: what is spread, its source
	 * spelling, how many elements the literal goes on with, for which the array leaves room,
	 * then the elements before the spread.
	 */
	{
		name: "arrayFrom",
		operands: atLeast(3),
		paths: acrossEngines(
			"arrayFrom",
			row(Type.object, LOOKUP, uses([COERCED, 0, 0], [K]), { fresh: true }),
			"vector",
		),
	},
	{
		name: "iteratorDelegate",
		operands: exactly(3),
		paths: [
			{ ...row(Type.number, MUTATION, uses([R | M, 0, U])), by: "iteratorDelegate" },
		],
	},
	{
		name: "materializeModuleData",
		operands: atLeast(1),
		paths: dispatched(ANY, RAISES, uses([0], [K]), { fresh: true }),
	},
	{
		name: "requireBuiltin",
		operands: exactly(1),
		paths: dispatched(ANY, UNKNOWN, uses([0])),
	},
	{
		name: "prepareCommonJSExports",
		operands: exactly(5),
		paths: dispatched(Type.undefined, Effect.writes, uses([0, R, 0, 0, K])),
	},
	{
		name: "definePropertyFields",
		operands: atLeast(3, { most: 11 }),
		paths: dispatched(ANY, UNKNOWN, uses([U, U, 0], [U])),
	},
	{
		name: "constructModuleCollection",
		operands: exactly(4),
		paths: dispatched(Type.object, UNKNOWN, uses([U, 0, 0, 0])),
	},
	{
		name: "preparedViewSafe",
		operands: exactly(0),
		paths: direct("preparedViewSafe", Type.boolean, READS, uses([])),
	},
	{
		name: "preparedViewData",
		operands: exactly(2),
		paths: direct("preparedViewData", Type.object, RAISES, uses([0, 0]), { fresh: true }),
	},
	/** Calls the target with an array-like list: target, receiver, list, forwarding builtin. */
	{
		name: "applyList",
		operands: exactly(4),
		paths: [
			...dispatched(ANY, UNKNOWN, uses([U, U, U, R])),
			{
				...row(ANY, UNKNOWN, uses([U, U, U, R])),
				by: "applyArguments",
				when: "it forwards the incoming arguments object",
				engine: "native",
			},
			{
				...row(ANY, UNKNOWN, uses([U, U, U, R])),
				by: "applyRest",
				when: "it forwards the incoming rest array",
				engine: "native",
			},
		],
	},
	{
		name: "delegateStart",
		operands: exactly(1),
		paths: [{ ...row(Type.number, UNKNOWN, uses([U])), by: "delegateStart" }],
	},
	{
		name: "delegateCall",
		operands: atLeast(3),
		paths: [helper("delegateCall", row(Type.number, UNKNOWN, uses([], [U])), "vector")],
	},
	{
		name: "spreadGeneratorCall",
		operands: atLeast(6),
		paths: [
			{
				...row(ANY, UNKNOWN, uses([], [U])),
				by: "spreadGeneratorCall",
				passes: "vector",
				engine: "native",
			},
		],
	},
	{
		name: "iteratorGeneratorCall",
		operands: atLeast(3),
		paths: [
			{
				...row(Type.object, UNKNOWN, uses([], [U])),
				by: "iteratorGeneratorCall",
				passes: "vector",
				engine: "native",
			},
		],
	},
	{
		name: "destructureGeneratorCall",
		operands: atLeast(5),
		paths: [
			{
				...row(Type.undefined, UNKNOWN, uses([], [U])),
				by: "destructureGeneratorCall",
				passes: "vector",
				engine: "native",
			},
		],
	},
	{
		name: "arrayFromGeneratorCall",
		operands: atLeast(5),
		paths: [
			{
				...row(Type.object, UNKNOWN, uses([], [U])),
				by: "arrayFromGeneratorCall",
				passes: "vector",
				engine: "native",
			},
		],
	},
	{
		name: "generatorFirstRun",
		operands: exactly(0),
		paths: [
			{
				...row(Type.boolean, READS, uses([])),
				by: "generatorFirstRun",
				engine: "native",
			},
		],
	},
	{
		name: "appendOwnedText",
		operands: exactly(2),
		paths: acrossEngines(
			"appendOwnedText",
			row(Type.string | Type.number | Type.bigint, UNKNOWN, uses([U, U])),
		),
	},
	{
		name: "readSealedContext",
		operands: optionally(3),
		paths: dispatched(ANY, RAISES | READS | WRITES, uses([R | A, 0, 0])),
	},
	{
		name: "builtinResultCall",
		operands: exactly(4),
		paths: [
			{ ...row(ANY, UNKNOWN, uses([U, U, U, 0])), by: "builtinResultCall" },
			{ ...row(ANY, UNKNOWN, uses([U, U, U, 0])), by: "callMethod", engine: "native" },
		],
	},
	{
		name: "builtinResultRead",
		operands: exactly(4),
		paths: [
			{
				...row(ANY, UNKNOWN, uses([0, A, U, 0])),
				by: "builtinResultRead",
				engine: "portable",
			},
			{ ...row(ANY, UNKNOWN, uses([0, A, U, 0])), by: "getNamed", engine: "native" },
			{ ...row(ANY, UNKNOWN, uses([0, A, U, 0])), by: "getElement", engine: "native" },
		],
	},
	{
		name: "builtinResultWhole",
		operands: exactly(3),
		paths: direct(
			"builtinResultWhole",
			ANY,
			Effect.collects | Effect.throws,
			uses([A, R, 0]),
		),
	},
	{
		name: "builtinResultDiscard",
		operands: exactly(4),
		paths: [
			{ ...row(Type.undefined, UNKNOWN, uses([U, U, U, U])), by: "builtinResultDiscard" },
		],
	},
	{
		name: "tableElement",
		operands: exactly(2),
		paths: direct("tableElement", ANY, LOOKUP, uses([0, COERCED | A])),
	},
	{
		name: "enumeratedRead",
		operands: { least: 3, most: 4, group: 1 },
		paths: [
			inline(
				"the compact object's shape has the indexed data field",
				ANY,
				READS,
				uses([R, 0, 0, 0]),
			),
			...acrossEngines(
				"enumeratedRead",
				row(ANY, LOOKUP, uses([EXPOSED | A, COERCED | A, R, R])),
			),
			{
				...helper(
					"getElement",
					row(ANY, LOOKUP, uses([EXPOSED | A, COERCED | A]), { polls: true }),
				),
				when: "the for-in shape hint misses or the site has exhausted its ordinal misses",
				engine: "native",
			},
		],
	},
	{
		name: "enumeratedTest",
		operands: exactly(4),
		paths: [
			inline(
				"the ordinary object's shape has the indexed property",
				Type.boolean,
				READS,
				uses([R, 0, 0, 0]),
			),
			...direct("enumeratedTest", Type.boolean, LOOKUP, uses([COERCED, COERCED, 0, 0]), {
				polls: true,
			}),
		],
	},
	{
		name: "enumeratedWrite",
		operands: exactly(5),
		paths: direct(
			"enumeratedWrite",
			Type.undefined,
			MUTATION,
			uses([EXPOSED, COERCED, 0, COERCED, 0]),
			{ polls: true },
		),
	},
	{
		name: "tryInstallModuleData",
		operands: atLeast(3),
		paths: dispatched(
			Type.boolean,
			RAISES | READS | WRITES,
			uses([R, R | M, 0], [R | K]),
		),
	},
	{
		name: "frameTextAppend",
		operands: exactly(3),
		paths: [
			{
				...helper(
					"frameTextAppend",
					row(Type.string | Type.undefined, UNKNOWN, uses([U, U, 0])),
				),
				engine: "native",
			},
		],
	},
	{
		name: "frameTextFinish",
		operands: exactly(2),
		paths: [
			{
				...helper(
					"frameTextFinish",
					row(Type.string, READS | WRITES | ALLOCATES, uses([A | M, 0])),
				),
				engine: "native",
			},
		],
	},
	/** Assigns the first operands normally, then sets the last source's named values in key order. */
	{
		name: "assignLiteral",
		operands: atLeast(4),
		paths: [
			{
				...helper("assignLiteral", row(Type.object, UNKNOWN, uses([], [U]))),
				engine: "native",
			},
			{ ...dispatch(row(Type.object, UNKNOWN, uses([0], [U]))), engine: "portable" },
		],
	},
	{
		name: "joinAroundNumber",
		operands: exactly(5),
		paths: [
			{
				...helper("joinAroundNumber", row(Type.string, RAISES, uses([0, 0, 0, 0, 0]))),
				engine: "native",
			},
			{
				...STRING_LENGTH_ERROR,
				by: "stringLengthError",
				engine: "native",
				auxiliary: true,
			},
		],
	},
] as const satisfies ReadonlyArray<RuntimeOperation>;

export type RuntimeName = (typeof OPERATIONS)[number]["name"];

/**
 * The operations `Op.Runtime` performs, by index, as `MalPocRuntimeFunction` in the
 * pack's `mal_poc.h` numbers them. The order is the encoding of portable images too.
 *
 * A row is the one description of what an operation takes, gives and may do. The passes
 * read the union over its paths, the code generators may only call what a path names, and
 * the switches of the pack don't compile when they perform other operations than the rows
 * say.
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

/** An entry that specializes the pack's dispatcher at one operation. */
export function runtimeEntrySymbol(name: RuntimeName): string {
	return `_mal_poc_runtime_${name}`;
}

export const NATIVE_RUNTIME_ENTRIES: ReadonlyMap<string, number> = new Map(
	RUNTIME.flatMap((operation, index) =>
		pathsOf(operation, "native").some(({ by }) => by === "runtime")
			? [[runtimeEntrySymbol(operation.name), index] as const]
			: [],
	),
);

/** Everything an object may name without depending on another family. */
export const HELPER_SYMBOLS: ReadonlySet<string> = new Set([
	...Object.entries(HELPERS).flatMap(([role, symbol]) =>
		role === "runtime" ? [] : [symbol],
	),
	...NATIVE_RUNTIME_ENTRIES.keys(),
	...Object.values(SHARED_CODE),
	...KEPT_HELPERS.flatMap((symbol) => [
		keptEntry(symbol, KEEP_GENERAL)!,
		keptEntry(symbol, KEEP_DOUBLE)!,
		keptEntry(symbol, KEEP_DOUBLE, true)!,
	]),
	...Object.values(MATH_CALLBACKS),
	...MATH_ENTRIES.values(),
	...Object.values(DATA_VIEW_CALLBACKS),
	BUFFER_READ_CALLBACK,
]);

const joinedEffects = Uint8Array.from(RUNTIME, ({ paths }) =>
	paths.reduce((effects, path) => effects | path.effects, 0),
);

export function runtimeEffects(operation: number): number {
	return joinedEffects[operation] ?? UNKNOWN;
}

const primitiveEffects = RUNTIME.map(({ paths }) =>
	paths.some((path) => path.primitive !== undefined)
		? paths.reduce((all, path) => all | (path.primitive?.effects ?? path.effects), 0)
		: undefined,
);

/** The effects with a proof of non-throwing primitive conversions, if a row refines them. */
export function primitiveRuntimeEffects(operation: number): number | undefined {
	return primitiveEffects[operation];
}

const joinedResults: ReadonlyArray<ResultRule> = RUNTIME.map(({ paths }) => {
	let kinds = 0;
	const rules = new Set<(input: number) => number>();
	for (const { returns, auxiliary } of paths) {
		if (auxiliary) continue;
		if (typeof returns === "number") kinds |= returns;
		else rules.add(returns);
	}
	const byInput = [...rules];
	if (byInput.length === 0) return kinds;
	return (input) => byInput.reduce((all, rule) => all | rule(input), kinds);
});

export function runtimeResultRule(operation: number): ResultRule {
	return joinedResults[operation] ?? ANY;
}

const runtimeThrows = RUNTIME.map(({ paths }) =>
	paths.some(({ exception }) => exception !== "never"),
);

export function runtimeMayThrow(operation: number): boolean {
	return runtimeThrows[operation] ?? true;
}

const freshResults = RUNTIME.map(({ paths }) =>
	paths.every(({ fresh, auxiliary }) => auxiliary || fresh),
);

export function resultIsFresh(operation: number): boolean {
	return freshResults[operation] ?? false;
}

const joinedUses = RUNTIME.map(({ operands: { least, most, group }, paths }) => {
	const fixed = Math.max(least, ...paths.map((path) => path.use.prefix.length));
	const count = Math.min(fixed, most);
	const at = (operand: number) =>
		paths.reduce((bits, path) => bits | useOf(path.use, operand, 0), 0);
	return uses(
		Array.from({ length: count }, (_, operand) => at(operand)),
		count < most
			? Array.from({ length: group }, (_, operand) => at(count + operand))
			: undefined,
	);
});

/** Union of the paths for a zero-based operand. Reentry still affects reachable objects. */
export function operandUse(operation: number, operand: number): number {
	const entry = RUNTIME[operation];
	if (
		entry === undefined ||
		!Number.isInteger(operand) ||
		operand < 0 ||
		operand >= entry.operands.most
	)
		return ANY_OPERAND;
	return useOf(joinedUses[operation]!, operand, 0);
}

/** A general call can run any callee, including code reachable through a proxy. */
export const UNKNOWN_CALL = row(ANY, UNKNOWN, uses([], [U]));

const POLLING_LOOKUP = { polls: true } as const;
const RETURNS_TO_CALLER = { answer: "return" } as const;

/**
 * Helpers whose semantics are shared with an opcode or an ABI seam with no runtime
 * operation. Operand entries follow the semantic arguments, with vectors expanded
 * and VM, site, output-buffer and count arguments omitted.
 */
// An object literal has the `toString` it inherits, which the type would read as the row of
// that helper. Its row is a path of a runtime operation.
const STANDALONE_HELPERS: Partial<Record<Exclude<HelperRole, "toString">, OperationRow>> =
	{
		binary: row(ANY & ~Type.object, LOOKUP, uses([COERCED, COERCED]), POLLING_LOOKUP),
		strictEquals: row(Type.boolean, 0, uses([0, 0])),
		ownPropertyTest: row(Type.boolean, LOOKUP, uses([COERCED, COERCED]), POLLING_LOOKUP),
		typeof: row(Type.string, ALLOCATES, uses([0]), { exception: "never" }),
		stringEqualsCodeUnit: row(Type.boolean, 0, uses([0, 0])),
		negate: row(Type.number | Type.bigint, LOOKUP, uses([COERCED]), POLLING_LOOKUP),
		unary: row(
			Type.number | Type.bigint | Type.string,
			LOOKUP,
			uses([COERCED]),
			POLLING_LOOKUP,
		),
		toNumber: row(Type.number, LOOKUP, uses([COERCED]), POLLING_LOOKUP),
		number: row(Type.number, LOOKUP, uses([COERCED]), POLLING_LOOKUP),
		exceptionPending: row(Type.boolean, READS, uses(), {
			exception: "possible",
			answer: "none",
			traces: false,
		}),
		closure: row(Type.object, ALLOCATES, uses([K]), { fresh: true }),
		captures: row(Type.object, ALLOCATES, uses(), { fresh: true }),
		array: row(Type.object, ALLOCATES, uses([], [K]), { fresh: true }),
		emptyArray: row(Type.object, ALLOCATES, uses(), { fresh: true }),
		destructure: row(Type.undefined, LOOKUP, uses([COERCED]), POLLING_LOOKUP),
		destructureSkipping: row(Type.undefined, LOOKUP, uses([COERCED]), POLLING_LOOKUP),
		global: row(ANY, LOOKUP, uses(), POLLING_LOOKUP),
		globalTypeof: row(ANY, LOOKUP, uses(), POLLING_LOOKUP),
		setGlobal: row(Type.undefined, MUTATION, uses([COERCED]), POLLING_LOOKUP),
		setGlobalSloppy: row(Type.undefined, MUTATION, uses([COERCED]), POLLING_LOOKUP),
		// A getter that the read finds in its cache returns without a poll. A poll would
		// collect what the activations of such getters allocate without a call of their
		// own, which is little: a call makes the getter poll as it returns.
		getNamed: row(ANY, LOOKUP, uses([EXPOSED | A]), POLLING_LOOKUP),
		getFixed: row(ANY, LOOKUP, uses([EXPOSED | A]), POLLING_LOOKUP),
		setNamed: row(Type.undefined, MUTATION, uses([EXPOSED, COERCED]), POLLING_LOOKUP),
		setNamedSloppy: row(
			Type.undefined,
			MUTATION,
			uses([EXPOSED, COERCED]),
			POLLING_LOOKUP,
		),
		getElement: row(ANY, LOOKUP, uses([EXPOSED | A, COERCED | A]), POLLING_LOOKUP),
		setFixedSymbol: row(
			Type.undefined,
			MUTATION,
			uses([EXPOSED, COERCED, COERCED]),
			POLLING_LOOKUP,
		),
		presentElement: row(ANY, LOOKUP, uses([EXPOSED | A, COERCED | A, 0]), POLLING_LOOKUP),
		setElement: row(
			Type.undefined,
			MUTATION,
			uses([EXPOSED, COERCED, COERCED]),
			POLLING_LOOKUP,
		),
		setElementSloppy: row(
			Type.undefined,
			MUTATION,
			uses([EXPOSED, COERCED, COERCED]),
			POLLING_LOOKUP,
		),
		propertyKey: row(
			Type.string | Type.symbol | Type.number,
			LOOKUP,
			uses([0, COERCED]),
			POLLING_LOOKUP,
		),
		object: row(Type.object, ALLOCATES, uses([], [K]), { fresh: true }),
		callDispatched: UNKNOWN_CALL,
		callMethod: UNKNOWN_CALL,
		objectCreate: UNKNOWN_CALL,
		native: UNKNOWN_CALL,
		argumentsElement: row(ANY, LOOKUP, uses([EXPOSED | A, COERCED | A]), POLLING_LOOKUP),
		applyArguments: UNKNOWN_CALL,
		applyRest: UNKNOWN_CALL,
		callWithArguments: UNKNOWN_CALL,
		throw: row(0, WRITES, uses([K]), { exception: "always", traces: false }),
		catch: row(ANY, READS | WRITES, uses(), {
			exception: "possible",
			answer: "terminated",
			traces: false,
		}),
		enter: row(Type.boolean, RAISES, uses(), { answer: "flag" }),
		loopBoundary: row(Type.boolean, RAISES, uses(), { answer: "flag" }),
		// The exception it is called for stays, and the function that calls it only returns.
		leaveThrown: row(Type.undefined, READS | WRITES, uses(), {
			exception: "always",
			answer: "none",
			rooted: true,
			traces: false,
		}),
		stackOverflow: row(0, RAISES, uses(), {
			exception: "always",
			rooted: true,
			traces: false,
		}),
		leave: row(ANY, READS | ALLOCATES, uses([A]), {
			...RETURNS_TO_CALLER,
			rooted: true,
			traces: false,
		}),
		leaveFields: row(ANY, READS | ALLOCATES, uses([A], [R]), {
			...RETURNS_TO_CALLER,
			rooted: true,
			traces: false,
		}),
		string: row(Type.string, ALLOCATES, uses(), { exception: "never" }),
		moduleRead: row(ANY, RAISES | READS, uses(), { answer: "leave" }),
		functionValue: row(Type.object, ALLOCATES, uses(), { exception: "never" }),
		await: row(Type.object | Type.undefined, MUTATION, uses([], [U]), {
			...RETURNS_TO_CALLER,
			polls: true,
		}),
		firstGeneratorYield: row(Type.undefined, MUTATION, uses([], [U]), {
			...RETURNS_TO_CALLER,
			polls: true,
		}),
		// Completing an async generator takes up its next request, whose job keeps it.
		generatorComplete: row(Type.undefined, MUTATION, uses([R | M | K, U]), {
			...RETURNS_TO_CALLER,
			polls: true,
		}),
		yield: row(Type.undefined, WRITES, uses([R | M], [K])),
		resume: row(Type.number, READS | WRITES, uses([R | M])),
	};

/** These helpers get their operation's index and perform exactly its selected path. */
export const RUNTIME_DISPATCHERS: ReadonlySet<HelperRole> = new Set([
	"runtime",
	"spread",
	"spreadRest",
]);

/**
 * Helper contracts indexed by ABI role. Dispatcher and builtin claims use the
 * per-operation index in their ABIs, so there is no unconditional helper claim.
 */
export const HELPER_ROWS: ReadonlyMap<HelperRole, OperationRow> = (() => {
	const rows = new Map<HelperRole, OperationRow>();
	for (const { paths } of RUNTIME) {
		for (const path of paths) {
			const { by } = path;
			if (
				by === "inline" ||
				by === "evalDeclarations" ||
				by === "registeredNamespace" ||
				RUNTIME_DISPATCHERS.has(by)
			)
				continue;
			if (!rows.has(by)) rows.set(by, path);
		}
	}
	for (const [role, behavior] of Object.entries(STANDALONE_HELPERS))
		rows.set(role as HelperRole, behavior);
	for (const role of Object.keys(HELPERS) as Array<HelperRole>)
		if (!rows.has(role) && !RUNTIME_DISPATCHERS.has(role) && role !== "builtin")
			throw new Error(`Missing operation row for helper ${role}`);
	return rows;
})();
