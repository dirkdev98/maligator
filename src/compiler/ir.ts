import { BUILTIN_RESULT_WORDS } from "./abi.ts";
import { DISPATCHED_ARGUMENTS, doubleBits, PositionName } from "./abi.ts";
import type { DirectEntry } from "./direct-entry.ts";
import type { KindEntry } from "./kind-entry.ts";
import {
	Operand,
	operandUse,
	resultIsFresh,
	runtime,
	RUNTIME,
} from "./runtime-operations.ts";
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
	/** a, b: operands. JS `+`. c: one for `++` and two for `--`, as `keepsBigInt` has it. */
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
	/** a: operand. b: one for an explicit Number conversion, which accepts BigInt, or two for ToNumeric. */
	ToNumber: 28,
	/** a: operand. `~`. */
	BitNot: 29,
	/** a: operand. `typeof`, which never runs user code. */
	TypeOf: 30,
	/** a: callee index, b: first entry in `operands`, c: argument count. */
	Call: 32,
	/** a: callee value, b: first entry in `operands`, c: argument count. */
	CallValue: 33,
	/** a: index into `closures`, b: a `Captures` vector, c: its `ClosureCall` mode. */
	Closure: 35,
	/** a: index into `bindings`, b: slot, c: kinds excluded by the maker. */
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
	 * a: an operation with frame results, b: element index. Or a: a Call of a private entry that is
	 * right before it, but for others of its elements, b: a field after the first.
	 */
	Element: 41,
	/** The receiver of a method, getter or setter. a: a `Receiver`. */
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
	 * a: operand, b: one when a guard found that it isn't. Whether it is the runtime's empty
	 * marker, which no JavaScript value is: an uninitialized binding holds it, and
	 * `iteratorStep` returns it when done. Code that guesses goes on without a test where a
	 * guard found the answer, so what only the marker leads to runs in the version without
	 * guesses alone.
	 */
	IsEmpty: 65,
	Null: 66,
	/**
	 * a: operand, c: one to ask for any other value. Whether it is null or undefined, as `?.`,
	 * `??` and a loose comparison with either test.
	 */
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
	 * a: callee index, b: value, c: a `CalleeTest`. Whether the value is a function whose code
	 * is the callee's, as a guarded call tests it.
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
	 * a: operand, b: 1 if the result stands for the operand, so that -0 has none. The int32 that
	 * the operand is strictly equal to, or `NO_INT32`. Nothing is converted, so a string of
	 * digits has none.
	 */
	Int32Of: 90,
	/**
	 * a: an Array, b: an index, c: one to read a missing element as undefined. The element
	 * as the callback methods of arrays find it: the empty marker when neither the array nor
	 * its prototypes have the index, or what a plain read gives.
	 */
	PresentElement: 91,
	/**
	 * a: operand, b: a `TypedArrayKind`, `ARRAY_VIEW`, `DATA_VIEW` or `STRING_VIEW`, c: bits of
	 * `ViewTest`.
	 * Whether the operand is a typed array of that kind whose bytes compiled code may access,
	 * over a buffer that has its memory, or an Array whose dense store has a place for every
	 * index below its length, each with an element unless `ViewTest.holes` allows for holes,
	 * or a `DataView` over writable memory that has every member from its prototype, or a string
	 * in one piece. Each with fewer than 2^31 elements, bytes or units. Runs no code.
	 */
	IsView: 92,
	/**
	 * a: an array that an `IsView` on the way here held for, b: the kind it asked for,
	 * c: `ViewTest.holes` if it asked that. The address of its first element, which is no
	 * value of the language. It holds until code of the program or a built-in function runs:
	 * only those detach a buffer, move its bytes, give an Array another store or another
	 * prototype, and the collector moves nothing. For a string it also says how wide the units
	 * are, and it ends where an operation takes the text of any string: some read it as UTF-16,
	 * which replaces its units.
	 *
	 * With `ViewTest.asks` for c no `IsView` came before: code that guesses asks here, and
	 * another object has no element there, as its `ViewLength` says. For an Array it finds a
	 * dense prefix without holes. The other version asks nothing. An access leaves for that
	 * version when the runtime may end the base. With `ViewTest.ends` as well it ends by itself.
	 */
	ViewBase: 93,
	/**
	 * As `ViewBase`. How many elements it has, which holds as long. With `ViewTest.holes`
	 * for c: how many of them, counted from the first, are known to be present, which is all
	 * of them or none. With `ViewTest.asks` it comes right behind the `ViewBase` that asked,
	 * and is 0 where that found another object.
	 */
	ViewLength: 94,
	/**
	 * a: a `TypedArrayKind` or `ARRAY_VIEW`, b: first entry in `operands`: an array of
	 * that kind, a key, the array's `ViewBase`, unless the key is known to be an index
	 * below it, its `ViewLength`, and for a base with `ViewTest.holes` the `ViewLength`
	 * of the elements that are known to be present, c: entry count. With the key again behind
	 * the first `ViewLength`, or a Number that is an index not below the key, code that guesses
	 * compares that one and leaves unless it finds the element. `array[key]`, as
	 * `GetElement` reads it. Code that guesses reads the element at the base for a key that
	 * is an index, where past those known to be present a missing one is `undefined`, and
	 * leaves for the version without guesses after any other read, since that may have run
	 * code that ends what the base stands for. That version reads as `GetElement` does and
	 * ignores the base.
	 *
	 * Past the length of a base with `ViewTest.asks`, code that guesses looks for the elements
	 * of an Array or another typed array first when only the place told what to expect. So
	 * the element needn't be one of that kind then. One that leaves without its element, or
	 * that has no `ViewLength` since another one did, only finds one of that kind.
	 *
	 * For a row that was read before the loop, the earlier `ViewRead` takes the place of
	 * the base and length. The other version reads the array and key at each access.
	 *
	 * With `STRING_VIEW` for a it is `string.charCodeAt(key)` for a key that is a Number. Code
	 * that guesses reads the unit at the base, and goes on with NaN after a key past the end.
	 * Only a string gets here, so it gives a Number in every version, unless the string is of a
	 * `KeptRead`: without guesses that may give something else, whose own method is called.
	 */
	ViewRead: 95,
	/**
	 * As `ViewRead`, with the value to store after the key. `array[key] = value` in strict
	 * code. A typed array ignores an index past its end. An Array grows there, which ends
	 * its base, so code that guesses leaves for the version without guesses after it.
	 */
	ViewWrite: 96,
	/**
	 * a: an array, b: the index of `length` in `names`, c: the array's `ViewLength`.
	 * `array.length`, as `GetNamed` reads it. Code that guesses takes the `ViewLength`,
	 * which the `IsView` found to be what the read gives. The version without guesses
	 * reads as `GetNamed` does.
	 */
	LengthRead: 97,
	/**
	 * a: operand. The operand, which code in a loop computes with. Code that guesses takes it
	 * for a Number, and leaves for the version without guesses when it isn't one. That
	 * version has the operand as it is.
	 * b: the `GuessedNumber` that it most likely is. Any other Number is no wrong guess.
	 */
	GuessNumber: 98,
	/**
	 * a: the record of a `getIterator`. Whether it goes over an Array by index: a step reads
	 * the length and then the element, and nothing else of the program runs for it. Runs
	 * no code.
	 */
	IsCursor: 99,
	/**
	 * a: one for the shape that inherits the name, b: an index into `names`, c: a `FieldAccess`.
	 * The shape that the site of such an access to that name remembers to have the name as a
	 * field of its own, or to find a value for on its prototypes, or zero for none: a word that
	 * is no value of the language. Shapes last as long as the program, so it holds for good.
	 */
	SiteShape: 100,
	/**
	 * a: a `SiteShape`, b: an index into `names`, c: a `FieldAccess`. Which word an object of
	 * that shape has the name at, counted from where its fields start, as the site of such an
	 * access to that name remembers it. A site that stores only remembers a field that can be
	 * written. Zero where the site remembers another shape or none. It is zero as well where
	 * the site has met several, unless the `Fields` for the shape may meet `several` too: a
	 * loop that goes through the site would not stay with one.
	 */
	FieldSlot: 101,
	/**
	 * a: an object, b: a `SiteShape`, c: what else it has to be, the bits of `FieldsTest`.
	 * Where the fields of the object count from, which is no value of the language and holds
	 * until a property is added to the object. For fields in the object that is its own
	 * address. Code that guesses leaves for the version without guesses for anything but an
	 * object of that shape, or gives 0 to the branch behind it where that `asks`. That version
	 * has no use for it, and takes the way that the branch takes for 0.
	 *
	 * Where it may be of `several` shapes, code that guesses takes on the shape of an object
	 * whose slots the sites of all its `FieldSlot`s remember: from there on, the `SiteShape`
	 * and those slots are of that shape. Nothing else may read them, so that the slots which
	 * an access finds are always of the object that its `Fields` tested last.
	 */
	Fields: 102,
	/**
	 * a: an object, b: its `Fields`, c: a `FieldSlot` of the shape those were found for, which
	 * has the name. `object.name`, as `GetNamed` reads it. Code that guesses loads the word
	 * at the slot. The version without guesses reads as `GetNamed` does.
	 */
	FieldRead: 103,
	/**
	 * a: callee index, b: an index into `names`, c: a `SiteShape`. The function that an object of
	 * that shape inherits by the name, as the site of a read of the name remembers it, or
	 * undefined when it remembers something else or a function with other code than the callee's.
	 */
	SiteMethod: 104,
	/**
	 * a: a `SiteMethod` that gave a function, right after it. The prototype that an object of the
	 * shape has to have to inherit that function: a word that is no value of the language. Both
	 * hold until code of the program or a built-in function runs.
	 */
	MethodHome: 105,
	/**
	 * a: an object, b: first entry in `operands`: its `Fields`, a `MethodHome` and the
	 * `SiteMethod` of that, for the shape of the fields, c: entry count. `object.name` for the
	 * name of the `SiteMethod`, as `GetNamed` reads it. Code that guesses only looks at the
	 * prototype of the object, and leaves for the version without guesses after the read when
	 * that isn't the `MethodHome`. The value has no place of its own there, as it is the
	 * `SiteMethod`: code that guesses uses that instead. See `CalleeTest.found`.
	 */
	MethodRead: 106,
	/**
	 * a: one to read a missing element as undefined, b: first entry in `operands`: the Array, a
	 * key, the array's `ViewBase`, and its `ViewLength` unless the key is known to be an index
	 * below that, c: entry count. As `ViewRead`, for the element that `PresentElement` gives.
	 * The guard found no element missing, so code that guesses never gets the empty marker.
	 */
	PresentRead: 107,
	/**
	 * a: an object, b: first entry in `operands`: its `Fields`, asked for stores, a `FieldSlot`
	 * of the shape those were found for, which says how it stores, and a value, c: entry count.
	 * `object.name = value`, as `SetNamed` or `SetNamedSloppy` does. Code that guesses stores
	 * the word at the slot. The version without guesses does what those do.
	 */
	FieldWrite: 108,
	/**
	 * a: a `DataView`, b: the index of the name of an accessor in `names`, c: the view's
	 * `ViewBase`. `view.getInt8`, as `GetNamed` reads it, for `AccessorCall`s alone. Code that
	 * guesses knows it from the `IsView`: only asked where the built-ins are fixed.
	 */
	AccessorRead: 109,
	/**
	 * a: an `AccessorRead`, b: first entry in `operands`: its view, the arguments, the view's
	 * `ViewBase` and `ViewLength`, c: entry count. The call of that method, as `CallMethod` does
	 * it. Code that guesses accesses the bytes at the base, and leaves for the version without
	 * guesses after any other call, since that may have run code that ends what the base
	 * stands for. That version ignores the base.
	 */
	AccessorCall: 110,
	/**
	 * a: a function, b: slot, c: kinds excluded by its maker. What a `CaptureRead` in that
	 * function would give. Only for a place that nothing reaches with another function than one
	 * whose vector has the slot: behind the `IsCallee` of a copied body, or in the place of a
	 * certain call.
	 */
	ClosureRead: 111,
	/**
	 * a: what the index of a loop starts with, b: the limit it counts up to, right before the
	 * loop. Up to where the index can count before the loop has to poll: a word that is no
	 * value of the language, and that code which guesses moves on after each poll. Only the
	 * `CountsBelow` of that loop reads it.
	 */
	NextPoll: 112,
	/**
	 * a: the index of a loop, b: its limit, c: the `NextPoll`, or the limit when that is no
	 * more than `POLLED_TURNS` away from the start. `index < limit`, as `Lt` gives it, for the
	 * branch that leaves the loop. Code that guesses and has the index as an int32 only looks
	 * at the limit when the index gets to the `NextPoll`, and polls there instead of at every
	 * turn. `verifyCounts` has what a turn of such a loop can't do.
	 */
	CountsBelow: 113,
	/**
	 * a: a value. The address of the object that it is, or that of a cell which is no object's
	 * for anything else: a word that is no value of the language. An object keeps its address
	 * and a value never turns into another, so it holds wherever the value does and nothing
	 * ends it. A named access takes it for its object in place of the value, and then has to
	 * find out neither what the value is nor where. The cell of nothing has a shape that no
	 * site remembers and no flag that code looks for, so such an access asks the runtime, with
	 * the value.
	 */
	Cell: 114,
	/**
	 * a: a value or its `Cell`, b: the text of a layout in `names`. The address of the object
	 * where it has that layout and nothing else follows it, and 0 where it doesn't: one test for
	 * all the accesses that read it, which find their field at a fixed place. They keep their
	 * name and their site for an object that is another.
	 *
	 * An object keeps the fields of a layout where they are until something runs that may
	 * change any object. Code that calls such a thing gives 0 to what is still to be read, so
	 * it is no matter for correctness where one is, only for what it saves.
	 *
	 * Of a `KEPT` layout it holds for good, and gives an object with nothing but vacant slots
	 * instead of 0. An access asks for its property by name where it finds the slot vacant. With 1
	 * as c, for `this`, it is what the function `receives` by its `DirectEntry`: the caller may
	 * have said so. With 2 it follows the read of a field that only holds such objects, and what
	 * isn't an object, so a value that came out of the slot isn't looked up. With 3 it is what
	 * the function receives as well, taken at the entry from the register that it comes in.
	 */
	Layout: 115,
	/** a: builtin identity, b: loaded call target, c: its receiver for a forwarding test. */
	IsBuiltin: 116,
	/**
	 * a: an object, b: an index into `names`, c: what the guard before the loop read there, or
	 * its conversion to the Number that the guard found it to be. `object.name`, as `GetNamed`
	 * reads it. Nothing in the loop stores to a field with the name, so code that guesses
	 * takes c. The version without guesses reads as `GetNamed` does, since there other code
	 * may run in the loop and store to it.
	 */
	KeptRead: 117,
	/**
	 * a: a value, b: an index into `names`, c: 1 for a method in place of a getter. The getter or
	 * the object that the value inherits by the name, as the site of the `GetNamed` at the same
	 * position remembers it, or undefined when that site remembers something else. Runs no code.
	 */
	SiteGetter: 118,
	/**
	 * a: an object, b: an index into `names`, c: a `FieldAccess`. What the site of the access
	 * right behind it knows before that: that a store only adds a field to the object, nothing
	 * yet, or something else. Runs no code. Its value is for a `SiteKept` alone.
	 */
	SiteTurn: 119,
	/**
	 * a: the object and b: the name of a `SiteTurn`, c: that one. Whether the access between the
	 * two ran no code of the program: a store that only added a field, or a read of what the
	 * object inherits. The site says so afterwards when it knew nothing before and no other run
	 * of the function came to the same place in between.
	 */
	SiteKept: 120,
	/**
	 * a: a function that an object inherits, or `Undefined` for none so far. That function until
	 * something runs that may change what an object inherits: code that calls such a thing gives
	 * 0 to this and to each phi of it that is still to be read, which is no function. So it can
	 * go around a loop in place of a question to a site. Only phis and `HeldMethod` read it.
	 */
	MethodHeld: 121,
	/**
	 * a: a `MethodHeld` or a phi of them. What that has here, for an `IsCallee` with
	 * `CalleeTest.held`, and a function for what runs where that holds.
	 */
	HeldMethod: 122,
	/**
	 * The vector of this closure, as a raw pointer. Only ever the first operation. Each
	 * `CaptureRead` then reads it, which isn't among its operands.
	 */
	OwnCaptures: 123,
	/**
	 * a: an object, which a `Layout` can take the place of, b: an index into `names`. What
	 * `object.name` is while that `Layout` finds the object to have the name as a field of plain
	 * data that can be written, and the empty marker when it doesn't or when there is none. Runs
	 * no code, so a guard before a loop can ask for what the loop reads.
	 */
	ProvenRead: 124,
	/**
	 * a: a value, b: the `CodeUnit` of `a` when that is a `UnitElement`, and otherwise `a` again.
	 * The code unit of a string that has just one, and -1 for any other value. Comparing it is
	 * comparing the value with a string of one unit.
	 */
	OnlyUnit: 125,
	/**
	 * a: operand, which most likely is a string. Code that guesses leaves for the version without
	 * guesses when it isn't one. That version has the operand as it is.
	 */
	GuessString: 126,
	/** a: byte count. b, c: base, length and index of the source and of the target. */
	TryCopyBytes: 127,
} as const;

/** The turns of a loop between two polls where a `NextPoll` counts them: some microseconds. */
export const POLLED_TURNS = 1024;

/** What a loop does with a field whose site its guard asks. */
export const FieldAccess = {
	reads: 0,
	stores: 1,
	/** Without an error for a property that can't be written. */
	storesSloppily: 2,
} as const;

/** What `Fields` asks of an object besides its shape. */
export const FieldsTest = {
	/** That its fields are in the object itself. */
	inCell: 1,
	/** That nothing but the object has to know of a store to one of them. */
	stores: 2,
	/** Not that it is of the shape: any that the sites of its slots know will do. */
	several: 4,
	/** The branch right behind it takes the other way for an object that doesn't have them. */
	asks: 8,
} as const;

/** What a `GuessNumber` most likely gives, which decides how to keep it. */
export const GuessedNumber = {
	int32: 0,
	uint32: 1,
	double: 2,
	/** An int32 that counts or is a place. Any other value is a wrong guess. */
	index: 3,
} as const;

/** What an `IsCallee` asks. */
export const CalleeTest = {
	/** Whether a call reaches the callee. */
	calls: 0,
	/**
	 * Whether a construction does. The function also has to have settled the size of what it
	 * constructs, which only happens while it runs.
	 */
	constructs: 1,
	/** As `constructs`, of a value that can hold no other function than the callee. */
	settled: 3,
	/**
	 * As `constructs`, of a function that can still be settling that size, for a place that runs
	 * too seldom to wait until it has. What it constructs here counts as one of those that the
	 * function learns from, without what code other than the constructor itself adds to it.
	 */
	settling: 4,
	/** As `calls`, of a `HeldMethod`, which is the callee if it is a function. */
	held: 5,
	/**
	 * As `calls`, where a guard before the loop found that it does or a `MethodRead` gave the
	 * function. Code that guesses goes on without a test, so what only the other way leads to
	 * runs in the version without guesses alone.
	 */
	found: 2,
} as const;

/** Whether a direct native call can give the closure's code its environment alone. */
export const ClosureCall = {
	functionObject: 0,
	environment: 1,
} as const;

/** What the operations on a view have for a kind when the view is of the elements of an Array. */
export const ARRAY_VIEW = -1;
/** The same for the bytes of a `DataView`. */
export const DATA_VIEW = -2;
/** The same for the units of a string. */
export const STRING_VIEW = -3;

/** Whether compiled code reads views of `kind` by the methods of their prototype. */
export function hasMethods(kind: number): boolean {
	return kind === DATA_VIEW || kind === STRING_VIEW;
}

/** What an `IsView` asks besides the kind. */
export const ViewTest = {
	/**
	 * Of a typed array: reading `length` finds the intrinsic getter, as the site of some
	 * `GetNamed` of the operand remembers it.
	 */
	length: 1,
	/** Of an Array: its elements can be stored to. */
	stores: 2,
	/**
	 * Of an Array: elements may be missing, in which case its prototype is the realm's
	 * `Array.prototype`. Only asked where the built-ins are fixed, so that a missing element
	 * reads as `undefined`: no prototype of such an Array can get an element.
	 */
	holes: 4,
	/** Of a typed array, asked by its `ViewBase` itself. */
	asks: 8,
	/**
	 * With `asks`, in every version: after whatever may have run code there are no elements at
	 * the base any more, as its `ViewLength` says from then on. An access that finds none there
	 * looks for itself and goes on, whatever the element turns out to be.
	 */
	ends: 16,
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

/** Where a `This` has the receiver from. */
export const Receiver = {
	/** The frame, which has it for as long as the call runs. */
	inFrame: 0,
	/** Its register, at the entry. From there on it is a value like any other. */
	taken: 1,
} as const;

/** The highest operation code. */
export const LAST_OP = Op.TryCopyBytes;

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
			readonly version?: KindEntry;
			readonly direct?: DirectEntry;
			readonly symbol: string;
			/** A guard most likely finds it in the object itself instead of in a prototype. */
			readonly own?: true;
			/** The `Type` bits of what a call of it returns, when they are known. */
			readonly returns?: number;
			/** The `TypedArrayKind` of what a call most likely returns: every access checks it. */
			readonly view?: number;
			/** A guarded call loads no other function, so it needs no guard and `returns` holds. */
			readonly certain?: true;
			/** A certain call passes a capture vector in place of its function object. */
			readonly environment?: true;
			/** A guarded call is a `new`, which a stack trace can't tell from the function itself. */
			readonly constructs?: true;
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
	/** A namespace member, which can be absent or ambiguous. */
	readonly optional?: true;
	/** The namespace used as the receiver of this method. */
	readonly receiver?: true;
	/** Imported binding's local name in a TDZ error. */
	readonly local?: string;
}

/** What a constant reference reads, as interning and body digests tell references apart. */
export function constantRefKind(ref: ConstantRef): number {
	if (ref.dynamic) return 3;
	if (ref.deferred) return 4;
	if (ref.receiver) return 6;
	if (ref.namespace) return 2;
	if (ref.optional) return 5;
	return ref.specifier === null ? 0 : 1;
}

type FamilyKind = "module" | "function" | "closure";

/** Whether arrays and property tables have `name` as a number. */
export function isArrayIndex(name: string): boolean {
	const index = Number(name);
	return (
		Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === name
	);
}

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
	/** Facts proved by the declaration's stores for successful context reads, by operation. */
	readonly contextKinds?: ReadonlyMap<number, number> | undefined;
	/**
	 * The `TypedArrayKind` of the array that its module most often puts in a place this family
	 * reads, by `placeOf`. Only a plan knows them.
	 */
	readonly views?: ReadonlyMap<string, number> | undefined;
	/**
	 * Per entry of `literals` whose objects keep slots for names from the start: those names, by
	 * `layoutText`. Without one an object has its fields in the order of the definitions.
	 */
	readonly kept?: ReadonlyMap<number, string> | undefined;
}

export const READ_CONTEXT = runtime("readContext");

/**
 * What a family is counted by, as places in its `census`: classes of operations, of which one
 * can be in several, and two counts of its edges. A pass that looks for a class asks whether
 * there is any before it walks, so a class holds every operation that such a pass acts on.
 */
export const FamilyFlag = {
	/** The values that jumps pass to phis. */
	phiArguments: 0,
	/** Edges to the block that they leave or to an earlier one. */
	loop: 1,
	phis: 2,
	/** `Check` and `Exception`. */
	handlers: 3,
	await: 4,
	suspend: 5,
	invocation: 6,
	closures: 7,
	rest: 8,
	calls: 9,
	valueCalls: 10,
	methodCalls: 11,
	/** What compares a value with what is expected: guarded calls, `IsCallee` and `GuessNumber`. */
	guards: 12,
	constructions: 13,
	mathCalls: 14,
	builtinCalls: 15,
	/** Every `Runtime` operation, those with a class of their own included. */
	runtime: 16,
	objects: 17,
	arrays: 18,
	captures: 19,
	/** What makes the object of a constructor, and what has that keep slots. */
	receivers: 20,
	classes: 21,
	/** The other runtime operations whose result is an object that nobody has yet. */
	allocations: 22,
	namedReads: 23,
	namedWrites: 24,
	/** Reads by a computed key, those of a single code unit included. */
	elementReads: 25,
	elementWrites: 26,
	moduleReads: 27,
	moduleWrites: 28,
	globals: 29,
	captureReads: 30,
	captureStores: 31,
	constantReads: 32,
	functionValues: 33,
	strictEquality: 34,
	/** What may convert an operand with code of the program. */
	conversions: 35,
	/** What `mayThrow` holds for. */
	throws: 36,
	/** Binding accesses and operations that can expose contexts. */
	contextAccesses: 37,
	branches: 38,
	contextReads: 39,
	layouts: 40,
	/** `Cell` and `Layout`. */
	addresses: 41,
	typeofs: 42,
} as const;

export type FamilyFlag = (typeof FamilyFlag)[keyof typeof FamilyFlag];

const CENSUS_SIZE = FamilyFlag.typeofs + 1;

interface FamilyFacts {
	/** Per `FamilyFlag`: how many there are. One column, as most families are small and stay. */
	readonly census: Int32Array;
}

export interface FamilyIr extends FamilyHeader, FamilyFacts {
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

/** A region of outputs that an operation leaves in the caller's frame. */
export function outputRegionWords(ir: FamilyIr, index: number): number | undefined {
	if (ir.op[index] === Op.Destructure) return ir.c[index];
	if (ir.op[index] === Op.Runtime) {
		const operation = ir.a[index];
		if (operation === ITERATOR_DELEGATE) return 1;
		if (operation === BUILTIN_RESULT_CALL) return BUILTIN_RESULT_WORDS;
		if (operation === DELEGATE_START || operation === DELEGATE_CALL) return 2;
		if (operation === DESTRUCTURE_GENERATOR_CALL)
			return ir.constants[ir.a[ir.operands[ir.b[index]! + 3]!]!];
	}
	return undefined;
}

const ITERATOR_DELEGATE = runtime("iteratorDelegate");
const DELEGATE_START = runtime("delegateStart");
const DELEGATE_CALL = runtime("delegateCall");
const DESTRUCTURE_GENERATOR_CALL = runtime("destructureGeneratorCall");
const BUILTIN_RESULT_CALL = runtime("builtinResultCall");

/** How many of a class there are. */
export function countOf(ir: FamilyIr, flag: FamilyFlag): number {
	return ir.census[flag]!;
}

/** Whether there are none of a class, so that no walk can find one. */
export function lacksFamilyFlag(ir: FamilyIr, flag: FamilyFlag): boolean {
	if (ir.census[flag]! > 0) return false;
	skippedScan?.(flag);
	return true;
}

export function hasFamilyFlag(ir: FamilyIr, flag: FamilyFlag): boolean {
	return !lacksFamilyFlag(ir, flag);
}

let skippedScan: ((flag: FamilyFlag) => void) | undefined;

/** Counts the answers that a class is absent, within an analysis observer's lifetime. */
export function observeStructuralSkips(observe: typeof skippedScan): void {
	skippedScan = observe;
}

/** Visits creation sites in laid-out order, including repeated uses of a table entry. */
export function visitClosures(ir: FamilyIr, visit: (site: number) => void): void {
	if (lacksFamilyFlag(ir, FamilyFlag.closures)) return;
	for (let from = 0, left = countOf(ir, FamilyFlag.closures); left > 0; left--) {
		const site = ir.op.indexOf(Op.Closure, from);
		visit(site);
		from = site + 1;
	}
}

/**
 * The source positions a family's code reports in stack traces, one row per
 * distinct position of an operation that may throw, counted from the family it
 * came from (see `encodePositions`). Moving a family with its origin keeps its rows.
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
 * From here on a position stands for an entry of the family's `PlacedPositions`: an operation
 * of another function of the declaration, whose body runs in this one. No file is this long.
 */
export const PLACED_POSITIONS = 2 ** 29;
/** From here on one stands for a row of a body that was copied out of its declaration. */
export const COPIED_POSITIONS = 2 ** 30;

/**
 * The row of the position table at a source offset, or -1 when the table has none. The search
 * starts at `near`, the row of the operation before, which has the same position most of the time.
 */
export function positionRow(table: PositionTable, offset: number, near = 0): number {
	const { offsets } = table;
	if (offsets[near] === offset) return near;
	let low = 0;
	let high = offsets.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (offsets[middle]! < offset) low = middle + 1;
		else high = middle;
	}
	return offsets[low] === offset ? low : -1;
}

interface NameSite {
	readonly kind: number;
	/** With an operand, the position comes from the source offset stored in that operand. */
	readonly operand?: number;
}

const NO_NAMES: ReadonlyArray<NameSite> = [];
const CALL_NAME = [{ kind: PositionName.called }];
const ITERATION_NAME = [{ kind: PositionName.iterated }];
const PRIVATE_NAME = [{ kind: PositionName.private }];
const GENERATOR_CALL_NAME = { kind: PositionName.called, operand: 2 };
const GENERATOR_ITERATION_NAMES = [...ITERATION_NAME, GENERATOR_CALL_NAME];
const GENERATOR_ARRAY_FROM_NAMES = [...CALL_NAME, GENERATOR_CALL_NAME];

/** The runtime operations that leave their TypeError names to the position table. */
const NAMED_RUNTIME: ReadonlyMap<number, ReadonlyArray<NameSite>> = new Map(
	RUNTIME.flatMap(
		({ name }, index): Array<readonly [number, ReadonlyArray<NameSite>]> => {
			switch (name) {
				case "builtinResultCall":
				case "builtinResultDiscard":
				case "regexpExecCall":
				case "regexpTestCall":
				case "stringCharCodeAtCall":
				case "definePropertyFields":
					return [[index, CALL_NAME]];
				case "loadPrivate":
				case "storePrivate":
				case "hasPrivate":
				case "requirePrivate":
					return [[index, PRIVATE_NAME]];
				case "arraySpread":
				case "callIterable":
				case "constructIterable":
				case "superConstructIterable":
				case "getIterator":
				case "getAsyncIterator":
				case "delegateStart":
					return [[index, ITERATION_NAME]];
				case "delegateCall":
				case "spreadGeneratorCall":
				case "iteratorGeneratorCall":
				case "destructureGeneratorCall":
					return [[index, GENERATOR_ITERATION_NAMES]];
				case "arrayFromGeneratorCall":
					return [[index, GENERATOR_ARRAY_FROM_NAMES]];
				default:
					return [];
			}
		},
	),
);

/** Which TypeError names an operation can report. */
export function nameSites(ir: FamilyIr, index: number): ReadonlyArray<NameSite> {
	const op = ir.op[index]!;
	if (op === Op.Runtime) return NAMED_RUNTIME.get(ir.a[index]!) ?? NO_NAMES;
	if (
		op === Op.CallValue ||
		op === Op.CallMethod ||
		op === Op.AccessorCall ||
		isGuardedCall(op)
	)
		return CALL_NAME;
	if (namesPrivateField(ir, index)) return PRIVATE_NAME;
	return op === Op.Destructure ? ITERATION_NAME : NO_NAMES;
}

export function namePosition(ir: FamilyIr, index: number, { operand }: NameSite): number {
	if (operand === undefined) return ir.position[index]!;
	const source = ir.operands[ir.b[index]! + operand]!;
	if (ir.op[source] !== Op.Number) throw new Error("a name position must be constant");
	return ir.constants[ir.a[source]!]!;
}

/** What the passes ask about nearly every operation, as bits per operation. */
export const Trait = { terminator: 1, throws: 2, value: 4, callee: 8 } as const;

export const TRAITS = (() => {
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
		Op.ClosureRead,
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
		Op.IsBuiltin,
		Op.TypeofIs,
		Op.ModuleInitialize,
		Op.Int32Of,
		Op.OnlyUnit,
		Op.IsView,
		Op.IsCursor,
		Op.ViewBase,
		Op.ViewLength,
		Op.GuessNumber,
		Op.GuessString,
		Op.SiteShape,
		Op.FieldSlot,
		Op.Fields,
		Op.SiteMethod,
		Op.SiteGetter,
		Op.SiteTurn,
		Op.SiteKept,
		Op.MethodHeld,
		Op.HeldMethod,
		Op.ProvenRead,
		Op.TryCopyBytes,
		Op.MethodHome,
		Op.NextPoll,
		Op.Cell,
		Op.Layout,
		Op.OwnCaptures,
	])
		traits[op] = Trait.value;
	for (const op of [
		Op.SetGlobal,
		Op.SetNamed,
		Op.SetNamedSloppy,
		Op.SetElement,
		Op.SetElementSloppy,
		Op.ViewWrite,
		Op.FieldWrite,
	])
		traits[op] = Trait.throws;
	traits[Op.CaptureStore] = 0;
	for (let op: number = Op.Param; op <= LAST_OP; op++)
		if (
			op === Op.Call ||
			op === Op.IsCallee ||
			isGuardedCall(op) ||
			op === Op.FunctionValue ||
			op === Op.SiteMethod ||
			isModuleBinding(op)
		)
			traits[op]! |= Trait.callee;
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

/** How many fields a direct or guarded call receives after the first, in its argument vector. */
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
export const REGISTER_ARGUMENTS = DISPATCHED_ARGUMENTS;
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
		!hasFamilyFlag(ir, FamilyFlag.rest) &&
		!hasFamilyFlag(ir, FamilyFlag.invocation) &&
		returnedFields(ir) === 0
	);
}

/**
 * Whether a `new` can make the object itself and call the function with it as the receiver.
 * That object is always the result then, and nothing in the function asks for `new.target`.
 */
export function fillsReceiver(ir: FamilyIr): boolean {
	const { op, a } = ir;
	return (
		ir.constructible &&
		ir.classConstructor !== "derived" &&
		op.every((code, index) => {
			if (code === Op.Invocation) return a[index] !== 0;
			if (code !== Op.Return) return true;
			const returned = op[a[index]!];
			return returned === Op.Undefined || returned === Op.This;
		})
	);
}

/** The operations that read a parameter. */
export function parametersOf({ op }: FamilyIr): Array<number> {
	const found: Array<number> = [];
	for (let at = op.indexOf(Op.Param); at >= 0; at = op.indexOf(Op.Param, at + 1))
		found.push(at);
	return found;
}

/** Whether what a closure captured is the value of its first operation, for every read. */
export function takesCaptures({ op }: Pick<FamilyIr, "op">): boolean {
	return op[0] === Op.OwnCaptures;
}

/** Whether an operation takes the receiver from the register that it comes in. */
export function takesReceiver(
	{ op, a }: { readonly op: ArrayLike<number>; readonly a: ArrayLike<number> },
	index: number,
): boolean {
	return op[index] === Op.This && a[index] === Receiver.taken;
}

/**
 * How many operations at the start take something from a register that only holds it there.
 * Nothing may come before them.
 */
export function takenAtEntry(ir: FamilyIr): number {
	const lead = Number(takesCaptures(ir));
	return Math.max(lead + Number(takesReceiver(ir, lead)), takenLayout(ir) + 1);
}

/** Whether a body reads every parameter before it does anything else. */
export function parametersLead(ir: FamilyIr): boolean {
	let lead = takenAtEntry(ir);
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

/** The context reads a registered symbol of a single spelling or its initial undefined. */
export const CONTEXT_FIXED_SYMBOL = 1 << 8;

export function contextReadKinds(facts: number): number {
	return facts & ANY;
}

export function validContextFacts(facts: number): boolean {
	if (!Number.isInteger(facts)) return false;
	const kinds = contextReadKinds(facts);
	if (facts === kinds) return kinds > 0 && kinds < ANY;
	return (
		facts === (kinds | CONTEXT_FIXED_SYMBOL) && (kinds & ~Type.undefined) === Type.symbol
	);
}

const SETTLED_CELL = 1 << 30;
const FILLED_CELL = 1 << 29;
/** The largest slot takes as many bits, which is what the row of a module body has for it. */
const CELL_SLOT_BITS = 17;
const CELL_KINDS_SHIFT = 20;
/** Of one more than the kind of a typed array: the low bits below the kinds, and the last above. */
const CELL_VIEW_LOW_BITS = CELL_KINDS_SHIFT - CELL_SLOT_BITS;
const CELL_VIEW_HIGH = 1 << 28;

/** In the place of the kind of a typed array: a `TextEncoder`, which makes bytes of text. */
export const ENCODER_VIEW = 14;

/** In the place of the kinds of a cell: all it gets is one built-in function, of locked ones. */
export const LOCKED_FUNCTION = 0;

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
	/** The `Type` bits of what it gets, without the `undefined` of an empty one, or `LOCKED_FUNCTION`. */
	readonly kinds?: number | undefined;
	/** The `TypedArrayKind` of what its declaration most likely gives it, or `ENCODER_VIEW`. */
	readonly view?: number | undefined;
}

/**
 * What a `ModuleRead` or the interface of an export calls a module cell. That is the
 * complement of its slot, with what else is known of it, where a read can't throw.
 */
export function moduleCell(
	slot: number,
	{ hoisted, settled, filled, kinds = ANY, view = -1 }: CellFacts,
): number {
	const cell =
		slot |
		(((view + 1) & ((1 << CELL_VIEW_LOW_BITS) - 1)) << CELL_SLOT_BITS) |
		((view + 1) >> CELL_VIEW_LOW_BITS === 0 ? 0 : CELL_VIEW_HIGH) |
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
	const held = kinds === LOCKED_FUNCTION ? Type.object : kinds;
	return cell < 0 && !isFilledCell(cell) ? held | Type.undefined : held;
}

/** Whether a read of the cell that doesn't throw always gives the same locked built-in function. */
export function isLockedCell(cell: number): boolean {
	return (
		(ANY & ~(cellBits(cell) >> CELL_KINDS_SHIFT)) === LOCKED_FUNCTION &&
		(cell >= 0 || isFilledCell(cell))
	);
}

/** The `TypedArrayKind` of the array that the cell most likely holds, `ENCODER_VIEW` or -1. */
export function cellView(cell: number): number {
	const bits = cellBits(cell);
	const low = (bits >> CELL_SLOT_BITS) & ((1 << CELL_VIEW_LOW_BITS) - 1);
	return (low | ((bits & CELL_VIEW_HIGH) === 0 ? 0 : 1 << CELL_VIEW_LOW_BITS)) - 1;
}

/** The flag of a captured variable that only ever holds one built-in function, of locked ones. */
const CAPTURED_LOCKED_FUNCTION = ANY + 1;
/** One more than any mask that `captureKindMask` makes. */
export const CAPTURE_MASKS = 2 * CAPTURED_LOCKED_FUNCTION;

/** Encodes the kinds the maker can store, with zero reserved for an unrestricted read. */
export function captureKindMask(kinds: number, isLocked = false): number {
	if (kinds === 0) return 0;
	return (ANY & ~kinds) | (isLocked ? CAPTURED_LOCKED_FUNCTION : 0);
}

export function captureKinds(excluded: number): number {
	return ANY & ~excluded;
}

export function capturesLockedFunction(excluded: number): boolean {
	return (excluded & CAPTURED_LOCKED_FUNCTION) !== 0;
}

/** A settled cell whose value, where a read gives one, is that of its declaration. */
export function isDeclaredCell(cell: number): boolean {
	return isFilledCell(cell) || (cell >= 0 && isSettledCell(cell));
}

/** A read by name of what an import or a cell of the module holds. */
interface MemberRead {
	/** Null for a cell of the same module. */
	readonly specifier: string | null;
	readonly name: string;
	readonly field: string;
	/** Whether the binding has the one value that its declaration gives it. */
	readonly declared: boolean;
}

/** What an operation reads by name of a binding, if that is what it does. */
export function memberRead(ir: FamilyIr, index: number): MemberRead | undefined {
	if (ir.op[index] !== Op.GetNamed) return undefined;
	const receiver = ir.a[index]!;
	const field = ir.names[ir.b[index]!]!;
	if (ir.op[receiver] === Op.ConstantRead) {
		const { specifier, name, namespace, dynamic } = ir.constantRefs[ir.a[receiver]!]!;
		return specifier === null || namespace || dynamic
			? undefined
			: { specifier, name, field, declared: true };
	}
	if (ir.op[receiver] !== Op.ModuleRead) return undefined;
	const name = ir.names[ir.b[receiver]!]!;
	return { specifier: null, name, field, declared: isDeclaredCell(ir.c[receiver]!) };
}

export function cellSlot(cell: number): number {
	return cellBits(cell) & ((1 << CELL_SLOT_BITS) - 1);
}

/** The same cell as the runtime takes it, which doesn't know about settled ones. */
export function runtimeCell(cell: number): number {
	return cell < 0 ? ~cellSlot(cell) : cellSlot(cell);
}

export function isGuardedCall(op: number): boolean {
	return op === Op.GuardedCallValue || op === Op.GuardedCallMethod;
}

/** Whether an operation names a callee that can leave several results for `Element`. */
export function leavesFields(op: number): boolean {
	return op === Op.Call || isGuardedCall(op);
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
	return (TRAITS[op]! & Trait.callee) !== 0;
}

export function isBinary(op: number): boolean {
	return op >= Op.Add && op <= Op.StrictNe;
}

/**
 * Whether an operation is one of the two that `++` and `--` take of a value that is guessed to
 * be a Number: a conversion that leaves a BigInt one, or a `+` that adds 1 or -1 of the kind
 * that its left operand is. With a Number they are the plain operations.
 */
export function keepsBigInt(
	{ op, b, c }: Readonly<Record<"op" | "b" | "c", ArrayLike<number>>>,
	index: number,
): boolean {
	return (
		(op[index] === Op.ToNumber && b[index] === 2) ||
		(op[index] === Op.Add && c[index] !== 0)
	);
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
		Op.IsView,
		Op.IsCursor,
		Op.ViewBase,
		Op.ViewLength,
		Op.GuessNumber,
		Op.GuessString,
		Op.ClosureRead,
		Op.SiteGetter,
		Op.SiteTurn,
		Op.MethodHeld,
		Op.HeldMethod,
		Op.ProvenRead,
	])
		shape[op] = A;
	shape[Op.Closure] = shape[Op.IsCallee] = B;
	shape[Op.IsBuiltin] = B | C;
	shape[Op.FieldSlot] = shape[Op.MethodHome] = A;
	shape[Op.Cell] = shape[Op.Layout] = A;
	shape[Op.SiteMethod] = C;
	shape[Op.Fields] = A | B;
	shape[Op.MethodRead] = shape[Op.FieldWrite] = A | LIST;
	shape[Op.FieldRead] = A | B | C;
	shape[Op.SiteKept] = A | C;
	shape[Op.CaptureStore] = B | C;
	shape[Op.SetGlobal] = C;
	shape[Op.SetNamed] = shape[Op.SetNamedSloppy] = A | C;
	shape[Op.GetElement] = shape[Op.PresentElement] = shape[Op.CodeUnit] = A | B;
	shape[Op.UnitEq] = shape[Op.UnitNe] = shape[Op.OnlyUnit] = A | B;
	shape[Op.UnitElement] = A | B | C;
	shape[Op.LengthRead] = shape[Op.AccessorRead] = shape[Op.KeptRead] = A | C;
	shape[Op.PropertyKey] = A | B;
	shape[Op.NextPoll] = A | B;
	shape[Op.CountsBelow] = A | B | C;
	shape[Op.SetElement] = shape[Op.SetElementSloppy] = A | B | C;
	shape[Op.CallValue] = A | LIST;
	shape[Op.CallMethod] = shape[Op.AccessorCall] = A | LIST;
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
		Op.ViewRead,
		Op.ViewWrite,
		Op.PresentRead,
		Op.TryCopyBytes,
	])
		shape[op] = LIST;
	return shape;
})();

/**
 * The object that operation `index` reaches into by what a guard found out about it, or -1.
 * Code that guesses needs the object itself only out of line, if at all.
 */
export function guardedObject(ir: FamilyIr, index: number): number {
	const op = ir.op[index]!;
	if (op < Op.ViewRead) return -1;
	switch (op) {
		case Op.LengthRead:
		case Op.FieldRead:
		case Op.KeptRead:
		case Op.MethodRead:
		case Op.AccessorRead:
			return ir.a[index]!;
		case Op.ViewWrite:
			// A store of a value that the collector follows looks at the Array as well.
			if (ir.a[index] === ARRAY_VIEW) return -1;
			break;
		case Op.ViewRead:
		case Op.PresentRead:
		case Op.AccessorCall:
			break;
		default:
			return -1;
	}
	return ir.operands[ir.b[index]!]!;
}

/** Whether an operation is an assignment to a property by its name. */
export function isStore(op: number): boolean {
	return op === Op.SetNamed || op === Op.SetNamedSloppy;
}

/**
 * Whether an operation is a named access that starts at the shape of its object, so that it
 * can have a `Cell` for that. The length is that of a string or an Array first, and a read
 * that says more of its object or its result is one that the types ask about.
 */
export function takesCell(
	ir: Pick<FamilyIr, "op" | "b" | "c" | "names">,
	index: number,
): boolean {
	const op = ir.op[index];
	if (isStore(op!) || op === Op.Layout || op === Op.ProvenRead) return true;
	return op === Op.GetNamed && ir.c[index] === 0 && ir.names[ir.b[index]!] !== "length";
}

/** Whether an operation gives the address of an object, of which `receiverOf` is the value. */
export function isAddress(op: number): boolean {
	return op === Op.Cell || op === Op.Layout;
}

/**
 * Stands for any private name in a layout. What a class adds has its own text for each, which
 * starts with this as well. A property can have this name too, and isn't found there.
 */
export const PRIVATE_FIELD = "#";

/**
 * Comes before the name of a private field of a class that is evaluated once, which then is a
 * constant like the name of any property. What follows is unique in the program, and the runtime
 * turns it into one private symbol. An access with it only finds own fields, and throws when
 * there is none.
 */
const CONSTANT_PRIVATE = "\u0005#";
/** What follows. A property whose name only starts like one is no private field. */
const PRIVATE_NAME_TEXT = /^[^@]+@[\w:]+\.\d+$/u;

/** The constant name of the private field `name`, with its `#`, of the class that `owner` is unique to. */
export function constantPrivateName(name: string, owner: string): string {
	return `${CONSTANT_PRIVATE}${name.slice(1)}@${owner}`;
}

export function isConstantPrivateName(name: string): boolean {
	return (
		name.startsWith(CONSTANT_PRIVATE) &&
		PRIVATE_NAME_TEXT.test(name.slice(CONSTANT_PRIVATE.length))
	);
}

/** Whether an access with a name has one of a private field, and so runs no other code. */
export function namesPrivateField(
	ir: {
		readonly op: ArrayLike<number>;
		readonly b: ArrayLike<number>;
		readonly names: ReadonlyArray<string>;
	},
	index: number,
): boolean {
	const op = ir.op[index]!;
	return (
		(op === Op.GetNamed || op === Op.SetNamed) &&
		isConstantPrivateName(ir.names[ir.b[index]!]!)
	);
}

/** The text of a layout in the names of a family: no name of a field has a comma. */
export function layoutText(names: ReadonlyArray<string>): string {
	return names.join(",");
}

/**
 * Comes before the names of a layout whose slots the object keeps for them, which no name is
 * like. An object has such a layout from birth and for as long as it lives. Each of its slots
 * has the value of its name or is vacant, whatever happened to the object: see
 * `mal_object_kept_slots`. So whoever saw once that a value has it can count on that for good.
 */
export const KEPT = "\u0001";

export function isKeptLayout(layout: string): boolean {
	return layout.startsWith(KEPT);
}

/**
 * Comes after the last name that a maker keeps a slot for, and says which objects its fields
 * can hold: `id:name=id;name=id`, with the id of each layout. A field of such a type never has
 * an object that lacks that layout, while it can have anything else. The runtime sees to it:
 * an object that gets another one leaves its kept slots. Nothing follows it in the layout of
 * a maker without any, which no other needs to name.
 *
 * A class keeps its slots behind those of its parent, so the names of that and its mark come
 * first in the layout. The last mark says the types of all fields before it.
 */
export const CLOSED = "\u0002";

/**
 * Comes last where a layout is only the start of some, and lists fields of it as `name;name`
 * that have a type in none of those. So a store to one of them can go by the layout. No object
 * has that layout as soon as one that starts with it has a type for such a field, which only
 * the program as a whole tells.
 */
export const FREE = "\u0003";

export const freeText = (names: Iterable<string>): string => FREE + [...names].join(";");

/**
 * Comes before the layout of what a constructor or a literal makes, for the numbers that the
 * layouts of a program get. Only an object can have a number, so the others need none.
 */
export const MADE = "\u0004";

/** Whether a store to a field can go by the layout when the value is right for `fieldTypes`. */
export function writesBy(layout: string, name: string): boolean {
	const names = layout.split(",");
	const last = names.at(-1)!;
	return (
		names.lastIndexOf(name) < names.findLastIndex((each) => each.startsWith(CLOSED)) ||
		(last.startsWith(FREE) && last.slice(FREE.length).split(";").includes(name))
	);
}

/** What a field holds as long as its object keeps the slot for it. */
export interface FieldType {
	/** The `layoutId` of its object. */
	readonly id: string;
	/** Whether it can have what is no object as well. */
	readonly isOptional: boolean;
}

const OPTIONAL = "?";

export function closingText(
	id: string,
	types: Iterable<readonly [string, FieldType]>,
): string {
	const fields = [...types].map(
		([name, type]) => `${name}=${type.isOptional ? OPTIONAL : ""}${type.id}`,
	);
	return `${CLOSED}${id}:${fields.join(";")}`;
}

/** Whether it has all names that some maker keeps slots for. */
export const isClosedLayout = (layout: string): boolean =>
	layout.startsWith(CLOSED, layout.lastIndexOf(",") + 1);

/** What a layout says of the types of its fields, up to the last part that is whole. */
function closing(layout: string): string {
	const at = layout.lastIndexOf(CLOSED);
	if (at < 0) return "";
	const end = layout.indexOf(",", at);
	return layout.slice(at + CLOSED.length, end < 0 ? undefined : end);
}

/** The id of a layout that others name in the types of their fields, or empty. */
export const layoutId = (layout: string): string =>
	isClosedLayout(layout) ? closing(layout).split(":", 1)[0]! : "";

/** The part of the names that a maker keeps slots for which are those of its parent. */
export function inheritedPart(names: string): string {
	const last = names.lastIndexOf(CLOSED);
	const mark = last <= 0 ? -1 : names.lastIndexOf(CLOSED, last - 1);
	return mark < 0 ? "" : names.slice(0, names.indexOf(",", mark));
}

const NO_TYPES: ReadonlyMap<string, FieldType> = new Map();
const typesOf = new Map<string, ReadonlyMap<string, FieldType>>();
const MOST_TYPES = 1_024;

/** The types of the fields of a layout, by name. */
export function fieldTypes(layout: string): ReadonlyMap<string, FieldType> {
	const text = closing(layout);
	const start = text.indexOf(":");
	if (start < 0 || start === text.length - 1) return NO_TYPES;
	let types = typesOf.get(text);
	if (types === undefined) {
		types = new Map(
			text
				.slice(start + 1)
				.split(";")
				.map((pair) => {
					const at = pair.indexOf("=");
					const isOptional = pair.startsWith(OPTIONAL, at + 1);
					const id = pair.slice(at + (isOptional ? 2 : 1));
					return [pair.slice(0, at), { id, isOptional }];
				}),
		);
		if (typesOf.size < MOST_TYPES) typesOf.set(text, types);
	}
	return types;
}

/** The names of a `layoutText`, by slot. */
export function layoutNames(layout: string): ReadonlyArray<string> {
	return layout
		.split(",")
		.filter((name) => ![KEPT, CLOSED, FREE].some((mark) => name.startsWith(mark)));
}

/** Where an object with that layout has field `name`, counted from its first field, or -1. */
export function slotIn(layout: string, name: string): number {
	return name === PRIVATE_FIELD ? -1 : layoutNames(layout).indexOf(name);
}

/** The value that an access is on: its operand, or what that is the address of. */
export function receiverOf(
	ir: { readonly op: ArrayLike<number>; readonly a: ArrayLike<number> },
	operand: number,
): number {
	while (isAddress(ir.op[operand]!)) operand = ir.a[operand]!;
	return operand;
}

/** Per value: 1 for a `MethodHeld` and the phis that one gets to. Undefined without any. */
export function heldMethods(ir: FamilyIr): Uint8Array | undefined {
	if (!ir.op.includes(Op.MethodHeld)) return undefined;
	const held = new Uint8Array(ir.length);
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.MethodHeld) held[index] = 1;
	for (let changed = true; changed;) {
		changed = false;
		for (let block = 0; block < ir.blocks; block++) {
			const last = ir.blockStart[block + 1]! - 1;
			if (ir.op[last] !== Op.Jump) continue;
			for (let at = 0; at < ir.c[last]!; at++) {
				const phi = ir.blockStart[ir.a[last]!]! + at;
				if (held[ir.operands[ir.b[last]! + at]!] === 0 || held[phi] === 1) continue;
				held[phi] = 1;
				changed = true;
			}
		}
	}
	return held;
}

/**
 * The value that a `Cell` or a `Layout` keeps for the accesses that read it, which need it
 * where the shape is none that their site knows: it is live as long as the address. None, -1,
 * for a receiver in the frame.
 */
export function keptBy(
	ir: { readonly op: ArrayLike<number>; readonly a: ArrayLike<number> },
	address: number,
): number {
	const value = receiverOf(ir, address);
	return ir.op[value] === Op.This && !takesReceiver(ir, value) ? -1 : value;
}

/** Whether an operation is a `Layout` that the caller may have found for the receiver. */
export function isReceivedLayout({ op, c }: FamilyIr, index: number): boolean {
	return op[index] === Op.Layout && (c[index] === 1 || c[index] === 3);
}

/** The `Layout` that is taken from its register at the entry, or -1. */
export function takenLayout({ op, c }: Pick<FamilyIr, "op" | "c">): number {
	// Only the captures and the receiver come first.
	for (let index = 0; index < 3; index++)
		if (op[index] === Op.Layout && c[index] === 3) return index;
	return -1;
}

/** The layout that a call passes on what it knows of its receiver for, if it asks for one. */
export function receivedBy(
	{ op, a, callees }: FamilyIr,
	call: number,
): string | undefined {
	if (op[call] !== Op.GuardedCallMethod) return undefined;
	const callee = callees[a[call]!]!;
	return callee.kind === "symbol" ? callee.direct?.receives : undefined;
}

/** Whether each object with the kept layout `layout` has `asked` as well. */
export function knowsLayout(layout: string, asked: string): boolean {
	return layout === asked || layout.startsWith(`${asked},`);
}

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

// Lookups derived from a family, which passes ask of its `FamilyAnalysis`. Each list
// is a column with a start index per owner: owner `k`'s entries run from `start[k]`
// up to, not including, `start[k + 1]`.

export interface PhiIndex {
	/**
	 * Per operation: for a phi, each value it receives and the jump that passes it.
	 * All three columns are empty when there are no phis.
	 */
	readonly phiStart: Int32Array;
	readonly phiValues: Int32Array;
	readonly phiJumps: Int32Array;
}

const EMPTY_COLUMN = new Int32Array(0);
export const NO_PHIS: PhiIndex = {
	phiStart: EMPTY_COLUMN,
	phiValues: EMPTY_COLUMN,
	phiJumps: EMPTY_COLUMN,
};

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

export function indexPhis(
	ir: FamilyIr,
	alloc: Allocator = fresh,
	work?: { visits: number },
): PhiIndex {
	if (lacksFamilyFlag(ir, FamilyFlag.phis)) return NO_PHIS;
	const count = ir.length;
	const phiStart = alloc.int32(count + 2);
	const inputs = countOf(ir, FamilyFlag.phiArguments);
	// Once every argument is accounted for, the rest of the blocks cannot feed a phi.
	let visited = 0;
	for (let left = inputs; visited < ir.blocks && left > 0; visited++) {
		const last = ir.blockStart[visited + 1]! - 1;
		if (ir.op[last] !== Op.Jump || ir.c[last] === 0) continue;
		const target = ir.blockStart[ir.a[last]!]!;
		const passed = ir.c[last]!;
		for (let entry = 0; entry < passed; entry++) phiStart[target + entry + 2]!++;
		left -= passed;
	}
	for (let index = 2; index <= count + 1; index++)
		phiStart[index] = phiStart[index]! + phiStart[index - 1]!;
	const phiValues = alloc.int32(inputs);
	const phiJumps = alloc.int32(inputs);
	for (let block = 0; block < visited; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump || ir.c[last] === 0) continue;
		const target = ir.blockStart[ir.a[last]!]!;
		for (let entry = 0; entry < ir.c[last]!; entry++) {
			const at = phiStart[target + entry + 1]!++;
			phiValues[at] = ir.operands[ir.b[last]! + entry]!;
			phiJumps[at] = last;
		}
	}
	if (work !== undefined) work.visits += 2 * visited + count + 2 * inputs;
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
	const ofCaptures = takesCaptures(ir) ? countOf(ir, FamilyFlag.captureReads) : 0;
	userStart[2]! += ofCaptures;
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
	for (let index = 0, left = ofCaptures; left > 0; index++) {
		if (op[index] !== Op.CaptureRead) continue;
		users[userStart[1]!++] = index;
		left--;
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
	if (phiValues.length === 0 && saved === undefined)
		return { takerStart, takers: EMPTY_COLUMN, takerJumps: EMPTY_COLUMN };
	for (const value of phiValues) takerStart[value + 2]!++;
	if (saved !== undefined)
		for (let index = 0; index < count; index++)
			if (ir.op[index] === Op.Restore) takerStart[savedValue(ir, saved, index) + 2]!++;
	for (let value = 2; value <= count + 1; value++)
		takerStart[value] = takerStart[value]! + takerStart[value - 1]!;
	const takers = alloc.int32(takerStart[count + 1]!);
	const takerJumps = alloc.int32(takerStart[count + 1]!);
	for (let index = 0; index < count; index++) {
		for (let entry = phiStart[index] ?? 0; entry < (phiStart[index + 1] ?? 0); entry++) {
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
	if (ir.op[0] !== Op.Resuming || lacksFamilyFlag(ir, FamilyFlag.suspend))
		return undefined;
	const start: Array<number> = [];
	// A suspension leaves the function, so it ends its block.
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Suspend)
			start[ir.a[last]! >>> Suspension.kindBits] = ir.b[last]! + 2;
	}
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

/** Whether a function in reverse postorder has an edge back to its own or an earlier block. */
export function hasLoop(ir: FamilyIr): boolean {
	return hasFamilyFlag(ir, FamilyFlag.loop);
}

/** How many of the edges that leave a block by its last operation lead back to it or before it. */
function backEdges(op: number, a: number, b: number, c: number, block: number): number {
	if (op === Op.Jump) return a <= block ? 1 : 0;
	if (op !== Op.Branch && op !== Op.Check) return 0;
	return (b <= block ? 1 : 0) + (c <= block ? 1 : 0);
}

export function successors(
	ir: Pick<FamilyIr, "op" | "a" | "b" | "c" | "blockStart">,
	block: number,
): ReadonlyArray<number> {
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

/** Whether two families have the same blocks with the same edges between them. */
export function sameEdges(one: FamilyIr, other: FamilyIr): boolean {
	if (one.blocks !== other.blocks) return false;
	for (let block = 0; block < one.blocks; block++) {
		const last = one.blockStart[block + 1]! - 1;
		const end = other.blockStart[block + 1]! - 1;
		const ways = waysOut(one.op[last]!);
		if (ways !== waysOut(other.op[end]!)) return false;
		if (ways === 1 && one.a[last] !== other.a[end]) return false;
		if (ways === 2 && (one.b[last] !== other.b[end] || one.c[last] !== other.c[end]))
			return false;
	}
	return true;
}

/** Whether a family makes the object of any literal. */
export function hasLiterals(ir: FamilyIr): boolean {
	return hasFamilyFlag(ir, FamilyFlag.objects) || hasFamilyFlag(ir, FamilyFlag.arrays);
}

/** The block of each operation. */
export function blockOf(ir: FamilyIr, alloc: Allocator = fresh): Int32Array {
	const { blockStart } = ir;
	const block = alloc.int32(ir.length);
	// Most blocks have a few operations, for which a call of `fill` costs more than a loop.
	for (let index = 0, at = 0; index < ir.blocks; index++)
		for (const end = blockStart[index + 1]!; at < end; at++) block[at] = index;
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
	kept?: Map<number, string> | undefined;
	/** Per block: phis first, then the body ending in exactly one terminator. */
	readonly blocks: Array<Array<number>>;
	/** Predecessor edges of each block, in the order phi inputs list them. */
	readonly edges: Array<Array<{ readonly from: number; readonly slot: number }>>;
	/** Incoming values of each phi, by predecessor edge, before `compact` turns them into jump arguments. */
	readonly phiInputs: Map<number, Array<number>>;
}

type OperationColumns = Readonly<
	Record<
		"op" | "a" | "b" | "c" | "position" | "operands" | "constants",
		ArrayLike<number>
	>
>;

/** Where a draft keeps the links and routes that are separate from its operation columns. */
export const Row = {
	/**
	 * The operation after it in its block. In what ends a block: one more than the route of
	 * its first way out.
	 */
	next: 0,
	/**
	 * Of a phi that is gone: one more than the value in its place. In a jump: one more than
	 * the number of its edge, if the phis it feeds have their inputs by edge. In a branch: one
	 * more than the route of its second way out.
	 */
	forward: 1,
	shift: 1,
} as const;

/** Where a row of a `Draft` has what of a block. */
export const BlockRow = {
	first: 0,
	last: 1,
	/** The last of the phis it starts with, or -1. */
	lastPhi: 2,
	firstEdge: 3,
	lastEdge: 4,
	edges: 5,
	/** The phis whose inputs are known by edge: where their list starts in `phis`, and how many. */
	phis: 6,
	phiCount: 7,
	index: 8,
	/** While the blocks are put in order: one more than the ways out left to take, or 0. */
	left: 9,
	/** While the blocks are put in order: the block that it was reached from. */
	above: 10,
	/** Fields from here on are the builder's. */
	size: 24,
	builder: 11,
} as const;

/** Where a row of a `Draft` has what of an edge. */
export const EdgeRow = { from: 0, slot: 1, next: 2, size: 3 } as const;

/** No operation, block or edge. */
export const NONE = -1;

/** Above this many integers a column of a draft goes with it instead of waiting for the next one. */
const LARGEST_KEPT = 1 << 20;

/**
 * A family under construction. The layout reads its operation columns as it does a
 * rewriting graph, and its links and routes live in separate reusable rows.
 */
export class Draft {
	static readonly #idle: Array<Draft> = [];

	op = new Int32Array(256);
	a = new Int32Array(256);
	b = new Int32Array(256);
	c = new Int32Array(256);
	position = new Int32Array(256);
	rows = new Int32Array(256 << Row.shift);
	length = 0;
	blockRows = new Int32Array(32 * BlockRow.size);
	blocks = 0;
	edgeRows = new Int32Array(64 * EdgeRow.size);
	edges = 0;
	operands = new Int32Array(512);
	operandCount = 0;
	constants = new Float64Array(64);
	constantCount = 0;
	/** The inputs of phis, each a range in the order of its block's edges. */
	inputs = new Int32Array(128);
	inputCount = 0;
	/** Per block, a range of pairs giving the input offset and count of each live phi. */
	phiRows = new Int32Array(128);
	phiCount = 0;
	/** Builder phis still live in the blocks' leading lists. */
	unpackedPhis = false;
	/** For `layOut` only. */
	order = new Int32Array(32);
	starts = new Int32Array(32);
	sequence = new Int32Array(256);
	/** Where each input operation goes, or `NONE` if it was left out. */
	places = new Int32Array(256);
	routes = new Int32Array(32);
	named = new Int32Array(32);
	/**
	 * How often the layout has each row of `CENSUS_CLASSES`, and which rows. A family has few
	 * different operations, so the classes of each are read once. All zero between layouts.
	 */
	occurrences = new Int32Array(CENSUS_CLASSES.length);
	occurring = new Int32Array(CENSUS_CLASSES.length);

	/** An empty draft. Families nest, so each open one has its own. */
	static take(): Draft {
		const draft = Draft.#idle.pop() ?? new Draft();
		draft.length = 0;
		draft.blocks = 0;
		draft.edges = 0;
		draft.operandCount = 0;
		draft.constantCount = 0;
		draft.inputCount = 0;
		draft.phiCount = 0;
		draft.unpackedPhis = false;
		return draft;
	}

	/** Hands the columns to the next family. Nothing may use the draft after this. */
	release(): void {
		if (
			// An operation takes two integers here and six in the columns that grow along.
			this.rows.length * 4 <= LARGEST_KEPT &&
			this.blockRows.length <= LARGEST_KEPT &&
			this.operands.length <= LARGEST_KEPT &&
			this.constants.length <= LARGEST_KEPT &&
			this.inputs.length <= LARGEST_KEPT
		)
			Draft.#idle.push(this);
	}

	/** Adds an operation, at the end of `block` if there is one. */
	add(
		op: number,
		a: number,
		b: number,
		c: number,
		position: number,
		block: number,
	): number {
		const index = this.length++;
		if (index === this.op.length) this.#enlarge(index + 1);
		this.op[index] = op;
		this.a[index] = a;
		this.b[index] = b;
		this.c[index] = c;
		this.position[index] = position;
		const { rows } = this;
		const row = index << Row.shift;
		rows[row + Row.next] = 0;
		rows[row + Row.forward] = 0;
		if (block === NONE) return index;
		const { blockRows } = this;
		const into = block * BlockRow.size;
		const last = blockRows[into + BlockRow.last]!;
		if (last === NONE) blockRows[into + BlockRow.first] = index;
		else rows[(last << Row.shift) + Row.next] = index;
		blockRows[into + BlockRow.last] = index;
		return index;
	}

	#enlarge(needed: number): void {
		this.op = grown(this.op, needed);
		this.a = grown(this.a, needed);
		this.b = grown(this.b, needed);
		this.c = grown(this.c, needed);
		this.position = grown(this.position, needed);
		// A rewrite can have left more rows than this operation needs, yet fewer than fit now.
		const rows = this.op.length << Row.shift;
		if (rows > this.rows.length) this.rows = grown(this.rows, rows);
	}

	/** Rewrites keep their operation columns and only need the draft's routing state. */
	routeGraph({ op, blocks }: Graph): void {
		this.length = op.length;
		if (this.length << Row.shift > this.rows.length)
			this.rows = grown(this.rows, this.length << Row.shift);
		const { rows } = this;
		for (let block = 0; block < blocks.length; block++) {
			const last = blocks[block]!.at(-1);
			this.addBlock();
			if (last === undefined) continue;
			this.blockRows[block * BlockRow.size + BlockRow.last] = last;
			const row = last << Row.shift;
			rows[row + Row.next] = 0;
			rows[row + Row.forward] = 0;
		}
	}

	/** Adds a block without operations or edges. */
	addBlock(): number {
		const block = this.blocks++;
		const row = block * BlockRow.size;
		if (row + BlockRow.size > this.blockRows.length)
			this.blockRows = grown(this.blockRows, row + BlockRow.size);
		const { blockRows } = this;
		blockRows[row + BlockRow.first] = NONE;
		blockRows[row + BlockRow.last] = NONE;
		blockRows[row + BlockRow.lastPhi] = NONE;
		blockRows[row + BlockRow.firstEdge] = NONE;
		blockRows[row + BlockRow.lastEdge] = NONE;
		blockRows[row + BlockRow.edges] = 0;
		blockRows[row + BlockRow.phis] = 0;
		blockRows[row + BlockRow.phiCount] = 0;
		blockRows[row + BlockRow.left] = 0;
		return block;
	}

	/** Adds a way into `block`, after those that it has. */
	addEdge(block: number, from: number, slot: number): void {
		const edge = this.edges++;
		const row = edge * EdgeRow.size;
		if (row + EdgeRow.size > this.edgeRows.length)
			this.edgeRows = grown(this.edgeRows, row + EdgeRow.size);
		const { edgeRows, blockRows } = this;
		edgeRows[row + EdgeRow.from] = from;
		edgeRows[row + EdgeRow.slot] = slot;
		edgeRows[row + EdgeRow.next] = NONE;
		const into = block * BlockRow.size;
		const last = blockRows[into + BlockRow.lastEdge]!;
		if (last === NONE) blockRows[into + BlockRow.firstEdge] = row;
		else edgeRows[last + EdgeRow.next] = row;
		blockRows[into + BlockRow.lastEdge] = row;
		blockRows[into + BlockRow.edges] = blockRows[into + BlockRow.edges]! + 1;
	}

	addOperand(value: number): void {
		if (this.operandCount === this.operands.length)
			this.operands = grown(this.operands, this.operandCount + 1);
		this.operands[this.operandCount++] = value;
	}

	addConstant(value: number): number {
		if (this.constantCount === this.constants.length) {
			const constants = new Float64Array(this.constantCount * 2);
			constants.set(this.constants);
			this.constants = constants;
		}
		this.constants[this.constantCount] = value;
		return this.constantCount++;
	}

	/** Makes room for `count` inputs and returns where they start. */
	addInputs(count: number): number {
		const start = this.inputCount;
		this.inputCount += count;
		if (this.inputCount > this.inputs.length)
			this.inputs = grown(this.inputs, this.inputCount);
		return start;
	}

	/** Records the inputs of a live phi of `block`, in that block's phi order. */
	addPhi(block: number, inputs: number, count: number): void {
		const at = this.phiCount * 2;
		if (at === this.phiRows.length) this.phiRows = grown(this.phiRows, at + 2);
		const row = block * BlockRow.size;
		if (this.blockRows[row + BlockRow.phiCount] === 0)
			this.blockRows[row + BlockRow.phis] = this.phiCount;
		this.blockRows[row + BlockRow.phiCount]!++;
		this.phiCount++;
		this.phiRows[at] = inputs;
		this.phiRows[at + 1] = count;
	}
}

/** A larger copy of a column, with room for `needed` integers. */
export function grown(column: Int32Array, needed: number): Int32Array<ArrayBuffer> {
	const larger = new Int32Array(Math.max(needed, column.length * 2));
	larger.set(column);
	return larger;
}

/** What a family has besides its integers. */
type FamilyTables = Pick<
	FamilyIr,
	"callees" | "bindings" | "closures" | "vectors" | "constantRefs" | "names" | "literals"
>;

/**
 * Puts the reachable blocks at the end of `draft.order` in reverse postorder and returns where
 * they start. The search takes a branch's falsy successor first, so a loop body follows its
 * header and a then-block precedes its else-block. Taking the body first would lay it out after
 * all the code following the loop, and every value the loop carries would then stay live across
 * that code.
 */
function reversePostorder(
	name: string,
	draft: Draft,
	{ op, a, b, c }: OperationColumns,
): number {
	const { blockRows, blocks } = draft;
	if (draft.order.length < blocks) draft.order = grown(draft.order, blocks);
	const { order } = draft;
	const reach = (block: number, above: number) => {
		if (block >>> 0 >= blocks) throw new Error(`${name}: no block ${block}`);
		const row = block * BlockRow.size;
		const last = blockRows[row + BlockRow.last]!;
		if (last === NONE) throw new Error(`${name}: block ${block} has no terminator`);
		blockRows[row + BlockRow.left] = waysOut(op[last]!) + 1;
		blockRows[row + BlockRow.above] = above;
	};
	let start = blocks;
	reach(0, NONE);
	for (let block = 0; block !== NONE;) {
		const row = block * BlockRow.size;
		const way = blockRows[row + BlockRow.left]! - 1;
		if (way === 0) {
			order[--start] = block;
			block = blockRows[row + BlockRow.above]!;
			continue;
		}
		blockRows[row + BlockRow.left] = way;
		const last = blockRows[row + BlockRow.last]!;
		const successor = (way === 2 ? c : op[last] === Op.Jump ? a : b)[last]!;
		if (
			successor >>> 0 < blocks &&
			blockRows[successor * BlockRow.size + BlockRow.left] !== 0
		)
			continue;
		reach(successor, block);
		block = successor;
	}
	return start;
}

function waysOut(terminator: number): number {
	if (terminator === Op.Jump) return 1;
	return terminator === Op.Branch || terminator === Op.Check ? 2 : 0;
}

/** Where a row of `Draft.routes` has what of a block that only jumps. */
const RouteRow = { branch: 0, target: 1, edge: 2, index: 3, size: 4 } as const;

/**
 * Tells what enters a block with phis from where: a jump gets the number of its edge, and a
 * branch or `Check` a block that only jumps, as nothing else can pass a phi its inputs. Returns
 * how many such blocks there are.
 */
function routeEdges(draft: Draft, start: number, { op, b, c }: OperationColumns): number {
	const { rows, blockRows, edgeRows, order, blocks } = draft;
	let routes = 0;
	for (let at = start; at < blocks; at++) {
		const block = order[at]!;
		const into = block * BlockRow.size;
		if (draft.unpackedPhis) {
			const last = blockRows[into + BlockRow.lastPhi]!;
			if (last !== NONE)
				for (let phi = blockRows[into]!; ;) {
					const row = phi << Row.shift;
					if (rows[row + Row.forward] === 0) draft.addPhi(block, b[phi]!, c[phi]!);
					if (phi === last) break;
					phi = rows[row + Row.next]!;
				}
		}
		if (blockRows[into + BlockRow.phiCount] === 0) continue;
		let edge = 0;
		for (
			let way = blockRows[into + BlockRow.firstEdge]!;
			way !== NONE;
			way = edgeRows[way + EdgeRow.next]!, edge++
		) {
			const from = edgeRows[way + EdgeRow.from]! * BlockRow.size;
			if (blockRows[from + BlockRow.left] === 0) continue;
			const last = blockRows[from + BlockRow.last]!;
			const row = last << Row.shift;
			if (op[last] === Op.Jump) {
				rows[row + Row.forward] = edge + 1;
				continue;
			}
			const route = routes * RouteRow.size;
			if (route === draft.routes.length) draft.routes = grown(draft.routes, route + 1);
			draft.routes[route + RouteRow.branch] = last;
			draft.routes[route + RouteRow.target] = block;
			draft.routes[route + RouteRow.edge] = edge;
			routes++;
			rows[row + (edgeRows[way + EdgeRow.slot] === 0 ? Row.next : Row.forward)] = routes;
		}
	}
	return routes;
}

/**
 * A word per opcode, followed by a word per runtime operation. Each six-bit field
 * holds one class; zero ends the word. Phi arguments are counted on the edges.
 */
export const CENSUS_CLASSES = (() => {
	const rows = new Uint32Array(LAST_OP + 1 + RUNTIME.length);
	const join = (row: number, flag: FamilyFlag) => {
		const previous = rows[row]!;
		if (flag === 0 || flag > 63 || previous >>> 24 !== 0)
			throw new Error("the operation's classes do not fit its census row");
		rows[row] = (previous << 6) | flag;
	};
	const ops: ReadonlyArray<readonly [FamilyFlag, ReadonlyArray<OpCode>]> = [
		[FamilyFlag.phis, [Op.Phi]],
		[FamilyFlag.branches, [Op.Branch]],
		[FamilyFlag.handlers, [Op.Check, Op.Exception]],
		[FamilyFlag.await, [Op.Await]],
		[FamilyFlag.suspend, [Op.Suspend]],
		[FamilyFlag.invocation, [Op.Invocation]],
		[FamilyFlag.closures, [Op.Closure]],
		[FamilyFlag.rest, [Op.Rest]],
		[FamilyFlag.calls, [Op.Call]],
		[FamilyFlag.valueCalls, [Op.CallValue]],
		[FamilyFlag.methodCalls, [Op.CallMethod, Op.AccessorCall]],
		[
			FamilyFlag.guards,
			[
				Op.GuardedCallValue,
				Op.GuardedCallMethod,
				Op.IsCallee,
				Op.GuessNumber,
				Op.GuessString,
				Op.Fields,
			],
		],
		[FamilyFlag.mathCalls, [Op.MathCall]],
		[FamilyFlag.builtinCalls, [Op.BuiltinCall]],
		[FamilyFlag.objects, [Op.Object]],
		[FamilyFlag.arrays, [Op.Array]],
		[FamilyFlag.captures, [Op.Captures]],
		[
			FamilyFlag.namedReads,
			[
				Op.GetNamed,
				Op.LengthRead,
				Op.FieldRead,
				Op.KeptRead,
				Op.MethodRead,
				Op.AccessorRead,
				Op.ProvenRead,
			],
		],
		[FamilyFlag.namedWrites, [Op.SetNamed, Op.SetNamedSloppy, Op.FieldWrite]],
		[
			FamilyFlag.elementReads,
			[
				Op.GetElement,
				Op.UnitElement,
				Op.PresentElement,
				Op.CodeUnit,
				Op.ViewRead,
				Op.PresentRead,
			],
		],
		[FamilyFlag.elementWrites, [Op.SetElement, Op.SetElementSloppy, Op.ViewWrite]],
		[FamilyFlag.moduleReads, [Op.ModuleRead]],
		[FamilyFlag.moduleWrites, [Op.ModuleInitialize, Op.ModuleAssign]],
		[FamilyFlag.globals, [Op.Global, Op.SetGlobal]],
		[FamilyFlag.captureReads, [Op.CaptureRead]],
		[FamilyFlag.captureStores, [Op.CaptureStore]],
		[FamilyFlag.constantReads, [Op.ConstantRead]],
		[FamilyFlag.functionValues, [Op.FunctionValue]],
		[FamilyFlag.strictEquality, [Op.StrictEq, Op.StrictNe]],
		[FamilyFlag.typeofs, [Op.TypeOf]],
		[FamilyFlag.layouts, [Op.Layout]],
		[FamilyFlag.addresses, [Op.Cell, Op.Layout]],
	];
	for (const [flag, members] of ops) for (const op of members) join(op, flag);
	for (let op: number = Op.Param; op <= LAST_OP; op++) {
		if (op === Op.Runtime) continue;
		const isStrict = op === Op.StrictEq || op === Op.StrictNe;
		if (
			(isBinary(op) && !isStrict) ||
			op === Op.Neg ||
			op === Op.BitNot ||
			op === Op.ToNumber ||
			op === Op.ToString ||
			op === Op.PropertyKey ||
			op === Op.CountsBelow
		)
			join(op, FamilyFlag.conversions);
		if (mayThrow(op)) join(op, FamilyFlag.throws);
	}
	for (const [operation, { name, operands, paths }] of RUNTIME.entries()) {
		const row = LAST_OP + 1 + operation;
		join(row, FamilyFlag.runtime);
		if (name.startsWith("construct") || name.startsWith("superConstruct"))
			join(row, FamilyFlag.constructions);
		else if (name === "classLink") join(row, FamilyFlag.classes);
		else if (name === "newReceiver" || name === "keepSlots")
			join(row, FamilyFlag.receivers);
		else if (
			resultIsFresh(operation) &&
			paths.some(
				({ returns }) => typeof returns !== "number" || (returns & Type.object) !== 0,
			)
		)
			join(row, FamilyFlag.allocations);
		// Past its least operands, one more group stands for every other.
		const described = Math.min(operands.most, operands.least + operands.group);
		for (let operand = 0; operand < described; operand++)
			if ((operandUse(operation, operand) & Operand.converts) !== 0) {
				join(row, FamilyFlag.conversions);
				break;
			}
		if (mayThrow(Op.Runtime)) join(row, FamilyFlag.throws);
		if (
			name === "initializeContext" ||
			name === "assignContext" ||
			name === "readContext" ||
			name === "readSealedContext" ||
			name === "rawContext" ||
			name === "directEval" ||
			name === "argumentsObject"
		)
			join(row, FamilyFlag.contextAccesses);
		if (name === "readContext" || name === "readSealedContext" || name === "rawContext")
			join(row, FamilyFlag.contextReads);
	}
	return rows;
})();

/** Counts an operation in `census`, or takes it out with -1 for `by`. */
function tally(census: Int32Array, op: number, a: number, by = 1): void {
	for (
		let classes = CENSUS_CLASSES[op === Op.Runtime ? LAST_OP + 1 + a : op]!;
		classes !== 0;
		classes >>>= 6
	)
		census[classes & 63]! += by;
}

/**
 * Decides where the operations of the blocks from `start` in the order of `draft` go, with the
 * `routed` blocks that joins need, so that the columns can be made at their size. Leaves where
 * each block starts in `starts`, with the end after the last, and returns the operand count.
 *
 * This and `writeOperations` hold the loops of `layOut` apart from what its callers pass, as
 * those come in several shapes, for each of which an engine optimizes the function again.
 */
function placeOperations(
	draft: Draft,
	start: number,
	routed: number,
	{ op, a, c }: OperationColumns,
	bodies: Graph["blocks"] | undefined,
): number {
	const { rows, blockRows, order, routes, starts, places } = draft;
	let { sequence } = draft;
	let length = 0;
	let operandCount = 0;
	let laidOut = 0;
	for (let at = start; at < draft.blocks; at++) {
		const block = order[at]!;
		const blockRow = block * BlockRow.size;
		starts[laidOut] = length;
		blockRows[blockRow + BlockRow.index] = laidOut++;
		const last = blockRows[blockRow + BlockRow.last]!;
		if (bodies === undefined)
			for (let index = blockRows[blockRow]!; ;) {
				const row = index << Row.shift;
				const code = op[index]!;
				if (code !== Op.Phi || rows[row + Row.forward] === 0) {
					sequence[length] = index;
					places[index] = length++;
					if ((OPERAND_SHAPE[code]! & LIST) !== 0) operandCount += c[index]!;
				}
				if (index === last) break;
				index = rows[row + Row.next]!;
			}
		else {
			const body = bodies[block]!;
			// A pass can lay one operation out twice.
			if (length + body.length + routed > sequence.length)
				sequence = draft.sequence = grown(sequence, length + body.length + routed);
			for (let entry = 0; entry < body.length; entry++) {
				const index = body[entry]!;
				sequence[length] = index;
				places[index] = length++;
				if ((OPERAND_SHAPE[op[index]!]! & LIST) !== 0) operandCount += c[index]!;
			}
		}
		if (routed === 0 && draft.phiCount === 0) continue;
		const row = last << Row.shift;
		const code = op[last];
		if (code === Op.Jump) {
			if (rows[row + Row.forward] !== 0) {
				operandCount +=
					blockRows[a[last]! * BlockRow.size + BlockRow.phiCount]! - c[last]!;
			}
		} else if (code === Op.Branch || code === Op.Check) {
			// These blocks follow the one that owns them, in the order they were made.
			const one = rows[row + Row.next]!;
			const other = rows[row + Row.forward]!;
			for (const route of one < other ? [one, other] : [other, one]) {
				if (route === 0) continue;
				const routeRow = (route - 1) * RouteRow.size;
				starts[laidOut] = length;
				routes[routeRow + RouteRow.index] = laidOut++;
				sequence[length++] = -route;
				operandCount +=
					blockRows[
						routes[routeRow + RouteRow.target]! * BlockRow.size + BlockRow.phiCount
					]!;
			}
		}
	}
	starts[laidOut] = length;
	return operandCount;
}

/** The columns of a family that `writeOperations` fills. */
interface Columns {
	readonly op: Uint8Array;
	readonly a: Int32Array;
	readonly b: Int32Array;
	readonly c: Int32Array;
	readonly position: Int32Array;
	readonly blockStart: Int32Array;
	readonly operands: Int32Array;
	readonly census: Int32Array;
}

/**
 * Writes the operations of `draft` in the order that `placeOperations` found, and adds the
 * callees and constants that they name to `callees` and `constantRefs`.
 */
function writeOperations(
	name: string,
	draft: Draft,
	replace: ((value: number) => number) | undefined,
	columns: Columns,
	{ op, a: inA, b: inB, c: inC, position, operands }: OperationColumns,
	namedCallees: ReadonlyArray<CalleeRef>,
	namedConstants: ReadonlyArray<ConstantRef>,
	callees: Array<CalleeRef>,
	constantRefs: Array<ConstantRef>,
): void {
	const { rows, blockRows, routes, sequence } = draft;
	const { blockStart, census, op: outOp, a: outA, b: outB, c: outC } = columns;
	const { position: outPosition, operands: outOperands } = columns;
	const { length } = outOp;
	let operand = 0;
	const { named, occurrences, occurring } = draft;
	const tabled = namedCallees.length + namedConstants.length;
	for (let entry = 0; entry < tabled; entry++) named[entry] = NONE;
	let kinds = 0;
	for (let at = 0; at < length; at++) {
		const index = sequence[at]!;
		if (index < 0) {
			const route = (-index - 1) * RouteRow.size;
			const target = routes[route + RouteRow.target]!;
			outOp[at] = Op.Jump;
			outA[at] = blockRows[target * BlockRow.size + BlockRow.index]!;
			outB[at] = operand;
			const edge = routes[route + RouteRow.edge]!;
			operand = passInputs(name, draft, target, edge, replace, outOperands, operand);
			outC[at] = operand - outB[at]!;
			census[FamilyFlag.phiArguments]! += outC[at]!;
			if (blockStart[outA[at]!]! <= at) census[FamilyFlag.loop]!++;
			outPosition[at] = position[routes[route + RouteRow.branch]!]!;
			continue;
		}
		const row = index << Row.shift;
		const code = op[index]!;
		let a = inA[index]!;
		outOp[at] = code;
		outPosition[at] = position[index]!;
		const counted = code === Op.Runtime ? LAST_OP + 1 + a : code;
		if (occurrences[counted]!++ === 0) occurring[kinds++] = counted;
		// Its fields hold what the draft needs to know of it.
		if (code === Op.Phi) continue;
		let b = inB[index]!;
		let c = inC[index]!;
		const shape = OPERAND_SHAPE[code]!;
		if ((shape & A) !== 0) a = placeOf(name, draft, a, replace);
		if ((shape & LIST) !== 0) {
			const from = operand;
			const edge = code === Op.Jump ? rows[row + Row.forward]! : 0;
			if (edge !== 0)
				operand = passInputs(name, draft, a, edge - 1, replace, outOperands, operand);
			else
				for (let item = b, end = b + c; item < end; item++)
					outOperands[operand++] = placeOf(name, draft, operands[item]!, replace);
			b = from;
			c = operand - from;
		} else {
			if ((shape & B) !== 0) b = placeOf(name, draft, b, replace);
			if ((shape & C) !== 0) c = placeOf(name, draft, c, replace);
		}
		if (code === Op.Jump) {
			a = blockRows[a * BlockRow.size + BlockRow.index]!;
			census[FamilyFlag.phiArguments]! += c;
			// A block that starts up to here is this one or comes before it.
			if (blockStart[a]! <= at) census[FamilyFlag.loop]!++;
		} else if (code === Op.Branch || code === Op.Check) {
			const truthy = rows[row + Row.next]!;
			const falsy = rows[row + Row.forward]!;
			b =
				truthy === 0
					? blockRows[b * BlockRow.size + BlockRow.index]!
					: routes[(truthy - 1) * RouteRow.size + RouteRow.index]!;
			c =
				falsy === 0
					? blockRows[c * BlockRow.size + BlockRow.index]!
					: routes[(falsy - 1) * RouteRow.size + RouteRow.index]!;
			if (blockStart[b]! <= at) census[FamilyFlag.loop]!++;
			if (blockStart[c]! <= at) census[FamilyFlag.loop]!++;
		} else if (namesCallee(code)) {
			if (named[a] === NONE) named[a] = callees.push(namedCallees[a]!) - 1;
			a = named[a]!;
		} else if (code === Op.ConstantRead) {
			const entry = namedCallees.length + a;
			if (named[entry] === NONE) named[entry] = constantRefs.push(namedConstants[a]!) - 1;
			a = named[entry]!;
		}
		outA[at] = a;
		outB[at] = b;
		outC[at] = c;
	}
	for (let kind = 0; kind < kinds; kind++) {
		const counted = occurring[kind]!;
		for (let classes = CENSUS_CLASSES[counted]!; classes !== 0; classes >>>= 6)
			census[classes & 63]! += occurrences[counted]!;
		occurrences[counted] = 0;
	}
}

/**
 * Lays a draft out as compact SSA. A rewrite supplies its operation columns and block
 * bodies. `replace` forwards removed values to their replacement.
 *
 * Construction and rewrites that move operations both end here. Facts follow the
 * emitted instructions and edges because dead blocks and routed joins can change them.
 */
export function layOut(
	header: FamilyHeader,
	isSloppy: boolean,
	draft: Draft,
	tables: FamilyTables,
	operations: OperationColumns = draft,
	bodies?: Graph["blocks"],
	replace?: (value: number) => number,
	constantCount = draft.constantCount,
): FamilyIr {
	const start = reversePostorder(header.name, draft, operations);
	const routed =
		draft.unpackedPhis || draft.phiCount > 0 ? routeEdges(draft, start, operations) : 0;
	const blocks = draft.blocks - start + routed;
	if (draft.starts.length <= blocks) draft.starts = grown(draft.starts, blocks + 1);
	if (draft.sequence.length < draft.length + routed)
		draft.sequence = grown(draft.sequence, draft.length + routed);
	if (draft.places.length < draft.length)
		draft.places = grown(draft.places, draft.length);
	draft.places.fill(NONE, 0, draft.length);
	const operandCount = placeOperations(draft, start, routed, operations, bodies);
	const { starts, sequence } = draft;
	const length = starts[blocks]!;
	const constantBytes = constantCount * 8;
	const integers = 4 * length + blocks + 1 + operandCount + CENSUS_SIZE;
	const buffer = new ArrayBuffer(constantBytes + integers * 4 + length);
	const constants = new Float64Array(buffer, 0, constantCount);
	const outA = new Int32Array(buffer, constantBytes, length);
	const outB = new Int32Array(buffer, constantBytes + 4 * length, length);
	const outC = new Int32Array(buffer, constantBytes + 8 * length, length);
	const outPosition = new Int32Array(buffer, constantBytes + 12 * length, length);
	const blockStart = new Int32Array(buffer, constantBytes + 16 * length, blocks + 1);
	const outOperands = new Int32Array(
		buffer,
		constantBytes + 16 * length + 4 * (blocks + 1),
		operandCount,
	);
	const census = new Int32Array(
		buffer,
		constantBytes + (integers - CENSUS_SIZE) * 4,
		CENSUS_SIZE,
	);
	const outOp = new Uint8Array(buffer, constantBytes + integers * 4, length);
	for (let index = 0; index < constantCount; index++)
		constants[index] = operations.constants[index]!;
	for (let block = 0; block <= blocks; block++) blockStart[block] = starts[block]!;

	// Only the callees and constants the laid-out operations still name stay in their
	// tables: emission resolves every entry through facts, and a summary lists only
	// the reads and calls of operations, so an entry left behind by code that turned
	// out unreachable would have no fact to resolve it.
	const callees: Array<CalleeRef> = [];
	const constantRefs: Array<ConstantRef> = [];
	const tabled = tables.callees.length + tables.constantRefs.length;
	if (draft.named.length < tabled) draft.named = grown(draft.named, tabled);
	writeOperations(
		header.name,
		draft,
		replace,
		{
			op: outOp,
			a: outA,
			b: outB,
			c: outC,
			position: outPosition,
			blockStart,
			operands: outOperands,
			census,
		},
		operations,
		tables.callees,
		tables.constantRefs,
		callees,
		constantRefs,
	);
	const body = {
		length,
		op: outOp,
		a: outA,
		b: outB,
		c: outC,
		position: outPosition,
		blocks,
		blockStart,
		operands: outOperands,
		constants,
		callees,
		bindings: tables.bindings,
		closures: tables.closures,
		vectors: tables.vectors,
		constantRefs,
		names: tables.names,
		literals: tables.literals,
	};
	if (header.contextKinds === undefined)
		return familyIr(header, body, { census }, isSloppy);
	const contextKinds = new Map<number, number>();
	for (let at = 0; at < length; at++) {
		if (outOp[at] !== Op.Runtime || outA[at] !== READ_CONTEXT) continue;
		const kinds = header.contextKinds.get(sequence[at]!);
		if (kinds !== undefined) contextKinds.set(at, kinds);
	}
	return familyIr(
		{ ...header, contextKinds: contextKinds.size === 0 ? undefined : contextKinds },
		body,
		{ census },
		isSloppy,
	);
}

/** The number that `value` gets, or what `replace` has for it. */
function placeOf(
	name: string,
	draft: Draft,
	value: number,
	replace: ((value: number) => number) | undefined,
): number {
	const found = replace === undefined ? value : replace(value);
	const place = found >>> 0 < draft.length ? draft.places[found]! : NONE;
	return place < 0 ? placeOfForwarded(name, draft, found, value) : place;
}

/**
 * The same for a phi of a builder that something stands for. Those can make a chain, which is
 * only followed for a value that is still used, and once, as the phis on it get the number too.
 */
function placeOfForwarded(
	name: string,
	{ op, rows, places, length, unpackedPhis }: Draft,
	found: number,
	value: number,
): number {
	const row = found << Row.shift;
	let place: number = NONE;
	if (unpackedPhis && found >>> 0 < length && op[found] === Op.Phi)
		for (let at = row; rows[at + Row.forward] !== 0;) {
			const next = rows[at + Row.forward]! - 1;
			at = next << Row.shift;
			place = places[next]!;
			if (place !== NONE || op[next] !== Op.Phi) break;
		}
	if (place < 0) throw new Error(`${name}: operand v${value} is not laid out`);
	for (let at = found; places[at] === NONE;) {
		places[at] = place;
		at = rows[(at << Row.shift) + Row.forward]! - 1;
	}
	return place;
}

/**
 * Passes the phis of `target` what they take from its edge number `edge`, from `at` in `out`.
 * Returns where that ends.
 */
function passInputs(
	name: string,
	draft: Draft,
	target: number,
	edge: number,
	replace: ((value: number) => number) | undefined,
	out: Int32Array,
	at: number,
): number {
	const { blockRows, phiRows, inputs } = draft;
	const row = target * BlockRow.size;
	const first = blockRows[row + BlockRow.phis]! * 2;
	const end = first + blockRows[row + BlockRow.phiCount]! * 2;
	for (let entry = first; entry < end; entry += 2) {
		// An edge that came after the block was sealed has no input.
		const isKnown = edge < phiRows[entry + 1]!;
		const input = isKnown ? inputs[phiRows[entry]! + edge]! : NONE;
		out[at++] = placeOf(name, draft, input, replace);
	}
	return at;
}

/**
 * Lays a graph out as compact SSA. `replace` forwards removed values (collapsed
 * phis, folded operations) to their replacement. A phi's inputs come from
 * `phiInputs`, aligned with the predecessor edges in `edges`, or, for a graph read
 * back from compact SSA, from the predecessors' existing jump arguments.
 * Layout can change every operation and block ID, also if the graph is that of compact SSA
 * and nothing in it changed, so no derived index survives. `places` gets the new ID of each
 * operation, or -1 for one that is gone.
 */
export function compact(
	graph: Graph,
	replace?: (value: number) => number,
	places?: Int32Array,
): FamilyIr {
	const draft = Draft.take();
	draft.routeGraph(graph);
	if (graph.phiInputs.size > 0)
		for (let block = 0; block < graph.blocks.length; block++)
			addJoin(graph, draft, block);
	const ir = layOut(
		graph,
		graph.sloppy === true,
		draft,
		graph,
		graph,
		graph.blocks,
		replace,
		graph.constants.length,
	);
	if (places !== undefined)
		places.set(draft.places.subarray(0, Math.min(places.length, draft.length)));
	draft.release();
	return ir;
}

/** Collects what enters `block` for each of its phis, if the graph has inputs of any. */
function addJoin(graph: Graph, draft: Draft, block: number): void {
	const { op, phiInputs } = graph;
	const phis = graph.blocks[block]!.filter((index) => op[index] === Op.Phi);
	if (!phis.some((phi) => phiInputs.has(phi))) return;
	const edges = graph.edges[block]!;
	for (const { from, slot } of edges) draft.addEdge(block, from, slot);
	for (const [at, phi] of phis.entries()) {
		const known = phiInputs.get(phi);
		const start = draft.addInputs(edges.length);
		for (const [edge, { from }] of edges.entries())
			draft.inputs[start + edge] = known
				? known[edge]!
				: existingJumpArgument(graph, from, block, at);
		draft.addPhi(block, start, edges.length);
	}
}

type FamilyColumns = Omit<FamilyIr, keyof FamilyHeader | keyof FamilyFacts>;

/** Counts the operations and edges of columns that come without facts, as from a copy record. */
function measureFamily({
	length,
	op,
	a,
	b,
	c,
	blocks,
	blockStart,
}: FamilyColumns): FamilyFacts {
	const census = new Int32Array(CENSUS_SIZE);
	for (let index = 0; index < length; index++) tally(census, op[index]!, a[index]!);
	for (let block = 0; block < blocks; block++) {
		const last = blockStart[block + 1]! - 1;
		const code = op[last]!;
		if (code === Op.Jump) census[FamilyFlag.phiArguments]! += c[last]!;
		census[FamilyFlag.loop]! += backEdges(code, a[last]!, b[last]!, c[last]!, block);
	}
	return { census };
}

/**
 * The facts of `ir` once the operations `changed` are what `op` and `a` have for them. No edge
 * and nothing that a jump passes may differ.
 */
export function recounted(
	ir: FamilyIr,
	op: Uint8Array,
	a: Int32Array,
	changed: Iterable<number>,
): FamilyFacts {
	const census = ir.census.slice();
	for (const index of changed) {
		tally(census, ir.op[index]!, ir.a[index]!, -1);
		tally(census, op[index]!, a[index]!);
	}
	return { census };
}

/**
 * The one shape of the objects whose columns every pass reads. It's a class and not an
 * object literal because of where V8 allocates it. Most families live long while a module is
 * lowered, after which V8 puts everything that such a literal makes straight into the old
 * heap. The versions that a later rewrite replaces would then keep their columns until a full
 * collection. V8 doesn't do so for `new`.
 */
class Family implements FamilyIr {
	declare readonly name: FamilyIr["name"];
	declare readonly kind: FamilyIr["kind"];
	declare readonly params: FamilyIr["params"];
	declare readonly functionName: FamilyIr["functionName"];
	declare readonly functionLength: FamilyIr["functionLength"];
	declare readonly constructible: FamilyIr["constructible"];
	declare readonly classConstructor: FamilyIr["classConstructor"];
	declare readonly async: FamilyIr["async"];
	declare readonly generator: FamilyIr["generator"];
	declare readonly sloppy: FamilyIr["sloppy"];
	declare readonly fixedBuiltins: FamilyIr["fixedBuiltins"];
	declare readonly moduleEntry: FamilyIr["moduleEntry"];
	declare readonly entry: FamilyIr["entry"];
	declare readonly signature: FamilyIr["signature"];
	declare readonly contextKinds: FamilyIr["contextKinds"];
	declare readonly views: FamilyIr["views"];
	declare readonly kept: FamilyIr["kept"];
	declare readonly census: FamilyIr["census"];
	declare readonly length: FamilyIr["length"];
	declare readonly op: FamilyIr["op"];
	declare readonly a: FamilyIr["a"];
	declare readonly b: FamilyIr["b"];
	declare readonly c: FamilyIr["c"];
	declare readonly position: FamilyIr["position"];
	declare readonly blocks: FamilyIr["blocks"];
	declare readonly blockStart: FamilyIr["blockStart"];
	declare readonly operands: FamilyIr["operands"];
	declare readonly constants: FamilyIr["constants"];
	declare readonly callees: FamilyIr["callees"];
	declare readonly bindings: FamilyIr["bindings"];
	declare readonly closures: FamilyIr["closures"];
	declare readonly vectors: FamilyIr["vectors"];
	declare readonly constantRefs: FamilyIr["constantRefs"];
	declare readonly names: FamilyIr["names"];
	declare readonly literals: FamilyIr["literals"];
	/** What its analyses leave for the next one, which goes when the family does. */
	#left: object | undefined;

	constructor(
		header: FamilyHeader,
		body: FamilyColumns,
		facts: FamilyFacts,
		isSloppy: boolean,
	) {
		this.name = header.name;
		this.kind = header.kind;
		this.params = header.params;
		this.functionName = header.functionName;
		this.functionLength = header.functionLength;
		this.constructible = header.constructible;
		this.classConstructor = header.classConstructor;
		this.async = header.async === true;
		this.generator = header.generator === true;
		this.sloppy = isSloppy;
		this.fixedBuiltins = header.fixedBuiltins === true;
		this.moduleEntry = header.moduleEntry === true;
		this.entry = header.entry;
		this.signature = header.signature;
		this.contextKinds = header.contextKinds;
		this.views = header.views;
		this.kept = header.kept;
		this.census = facts.census;
		this.length = body.length;
		this.op = body.op;
		this.a = body.a;
		this.b = body.b;
		this.c = body.c;
		this.position = body.position;
		this.blocks = body.blocks;
		this.blockStart = body.blockStart;
		this.operands = body.operands;
		this.constants = body.constants;
		this.callees = body.callees;
		this.bindings = body.bindings;
		this.closures = body.closures;
		this.vectors = body.vectors;
		this.constantRefs = body.constantRefs;
		this.names = body.names;
		this.literals = body.literals;
	}

	static leftWith(ir: FamilyIr): object | undefined {
		return #left in ir ? ir.#left : undefined;
	}

	static leaveWith(ir: FamilyIr, left: object | undefined): void {
		if (#left in ir) ir.#left = left;
	}
}

/** What `leaveWith` put with a family last. */
export function leftWith(ir: FamilyIr): object | undefined {
	return Family.leftWith(ir);
}

/** Puts something with a family that is gone when the family is. */
export function leaveWith(ir: FamilyIr, left: object | undefined): void {
	Family.leaveWith(ir, left);
}

/**
 * Makes every `FamilyIr`. A rewrite supplies the previous facts if it keeps the operations,
 * the edges and what jumps pass, or what `recounted` makes of them.
 */
export function familyIr(
	header: FamilyHeader,
	body: FamilyColumns,
	facts = measureFamily(body),
	isSloppy = header.sloppy === true,
): FamilyIr {
	return new Family(header, body, facts, isSloppy);
}

/** What a block that the graph was read with passes to a phi, or `NONE` if it doesn't jump there. */
function existingJumpArgument(
	graph: Graph,
	predecessor: number,
	block: number,
	phi: number,
): number {
	const last = graph.blocks[predecessor]!.at(-1)!;
	if (graph.op[last] !== Op.Jump || graph.a[last] !== block) return NONE;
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

/** A graph holding the operations of a compact family. A rewrite that rebuilds a block
 * can leave its original body out, so only blocks it keeps need their operation lists.
 */
export function toGraph(ir: FamilyIr, rebuilt?: Uint8Array): Graph {
	const blocks: Array<Array<number>> = [];
	const edges: Graph["edges"] = [];
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const body = new Array<number>(
			rebuilt?.[block] ? 0 : ir.blockStart[block + 1]! - start,
		);
		for (let entry = 0; entry < body.length; entry++) body[entry] = start + entry;
		blocks.push(body);
		edges.push([]);
	}
	return {
		name: ir.name,
		kind: ir.kind,
		params: ir.params,
		functionName: ir.functionName,
		functionLength: ir.functionLength,
		constructible: ir.constructible,
		classConstructor: ir.classConstructor,
		async: ir.async === true,
		generator: ir.generator === true,
		sloppy: ir.sloppy === true,
		fixedBuiltins: ir.fixedBuiltins === true,
		moduleEntry: ir.moduleEntry === true,
		entry: ir.entry,
		signature: ir.signature,
		contextKinds: ir.contextKinds,
		views: ir.views,
		kept: ir.kept === undefined ? undefined : new Map(ir.kept),
		op: Array.from(ir.op),
		a: Array.from(ir.a),
		b: Array.from(ir.b),
		c: Array.from(ir.c),
		position: Array.from(ir.position),
		operands: Array.from(ir.operands),
		constants: Array.from(ir.constants),
		callees: ir.callees.slice(),
		bindings: ir.bindings.slice(),
		closures: ir.closures.slice(),
		vectors: ir.vectors.slice(),
		constantRefs: ir.constantRefs.slice(),
		names: ir.names.slice(),
		literals: ir.literals.slice(),
		blocks,
		edges,
		phiInputs: new Map(),
	};
}

/**
 * The operations of `ir` that its `graph` turned into others, or that read another value there.
 * Leaves out what the inputs of phis became, and values that a layout replaces.
 */
export function rewrittenOperations(ir: FamilyIr, graph: Graph): Array<number> {
	const found: Array<number> = [];
	const { op, a, b, c, operands } = ir;
	for (let index = 0; index < ir.length; index++) {
		const code = op[index]!;
		const count = c[index]!;
		if (
			graph.op[index] !== code ||
			graph.a[index] !== a[index] ||
			graph.c[index] !== count
		) {
			found.push(index);
			continue;
		}
		const from = b[index]!;
		const to = graph.b[index]!;
		if ((OPERAND_SHAPE[code]! & LIST) === 0) {
			if (from !== to) found.push(index);
			continue;
		}
		for (let entry = 0; entry < count; entry++)
			if (graph.operands[to + entry] !== operands[from + entry]) {
				found.push(index);
				break;
			}
	}
	return found;
}

const TEXT_ENCODER = new TextEncoder();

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
	for (const [literal, names] of ir.kept ?? []) {
		words.push(literal);
		string(names);
	}
	if (ir.contextKinds !== undefined)
		for (const [site, kinds] of ir.contextKinds) words.push(site, kinds);
	const encodedText = TEXT_ENCODER.encode(JSON.stringify(text));
	const { constants } = ir;
	const columns = [ir.a, ir.b, ir.c, ir.blockStart, ir.operands];
	let size = 1 + words.length;
	for (const column of columns) size += column.length;
	const constantsAt = size * 4;
	const operationsAt = constantsAt + constants.byteLength;
	const textAt = operationsAt + ir.length;
	const bytes = new Uint8Array(textAt + encodedText.length);
	const body = new Int32Array(bytes.buffer, 0, size);
	body[0] = words.length;
	body.set(words, 1);
	let at = 1 + words.length;
	for (const column of columns) {
		body.set(column, at);
		at += column.length;
	}
	bytes.set(
		new Uint8Array(constants.buffer, constants.byteOffset, constants.byteLength),
		constantsAt,
	);
	for (let index = 0; index < constants.length; index++)
		if (Number.isNaN(constants[index]!))
			new DataView(bytes.buffer).setBigUint64(
				constantsAt + index * 8,
				doubleBits(NaN),
				true,
			);
	bytes.set(ir.op, operationsAt);
	bytes.set(encodedText, textAt);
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

const NO_ARGUMENT_VECTORS: ArgumentVectors = { of: new Map(), calls: new Map() };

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
	if (ir.async || ir.generator || lacksFamilyFlag(ir, FamilyFlag.rest))
		return NO_ARGUMENT_VECTORS;
	const of = new Map<number, ArgumentVector>();
	const calls = new Map<number, number>();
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
	return { of, calls };
}

/** Whether `use` does nothing with the method that `read` gives but call it on its object. */
export function callsMethod(ir: FamilyIr, use: number, read: number): boolean {
	if (ir.op[use] !== Op.CallMethod || ir.a[use] !== read) return false;
	const operands = ir.operands.subarray(ir.b[use], ir.b[use]! + ir.c[use]!);
	return operands[0] === receiverOf(ir, ir.a[read]!) && !operands.includes(read);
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
		const at =
			RUNTIME[ir.a[use]!]!.name === "applyList"
				? 2
				: isObject
					? -1
					: spreadOperand(ir, use);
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

/** How many code units a String literal has, where the encoding of its text keeps them all. */
export function literalLength(ir: FamilyIr, value: number): number | undefined {
	if (ir.op[value] !== Op.String) return undefined;
	const text = ir.names[ir.a[value]!]!;
	return text.isWellFormed() ? text.length : undefined;
}

export function literalCodeUnit(ir: FamilyIr, value: number): number | undefined {
	if (ir.op[value] !== Op.String) return undefined;
	const text = ir.names[ir.a[value]!]!;
	if (text.length !== 1) return undefined;
	const unit = text.charCodeAt(0);
	// The literal pool encodes UTF-8. Leave isolated surrogates to the ordinary literal path.
	return unit >= 0xd800 && unit <= 0xdfff ? undefined : unit;
}
