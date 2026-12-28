import type { Op } from "../ir.ts";
import { VerificationError } from "../verify-ssa.ts";
import type { NameTable } from "./names.ts";

/**
 * The high-level IR of one function, between the parser and SSA.
 *
 * Operations are in postfix order: operands come before their operator, so one walk with an
 * operand stack evaluates a body in source order. An operation is a word, with its opcode in
 * the low 8 bits and a signed 24-bit operand above them, and a UTF-16 offset from the start of
 * the function. The sign is for names that the function doesn't declare. A wider signed operand
 * keeps its low bits in the word and its full value in a sparse suffix indexed by operation.
 *
 * Code that runs only sometimes, or again, is a region: a run of operations that one operation
 * starts and another one ends, which can start the next region at once. The first has the
 * distance to the last as its operand. The operations of a region follow each other as they are
 * written, also where they run later than that.
 *
 * Whatever an expression puts on the stack comes from one unbroken run of operations, and only
 * the end of a statement throws a value away. Who needs the source of a value can then find its
 * first operation by walking back. For that, a region in an expression leaves the value that
 * it depends on below its own, until it ends.
 *
 * Only this module and `BodyWriter` know how a body is laid out.
 *
 * The numbers are part of sealed bytes and mean nothing outside HIR. Zero is no operation, so
 * that a cleared word never passes for one.
 */
export const HirOp = Object.freeze({
	// The position of an operator is that of its token, as V8 reports it.
	Add: 1,
	Sub: 2,
	Mul: 3,
	Div: 4,
	Mod: 5,
	Pow: 6,
	BitAnd: 7,
	BitOr: 8,
	BitXor: 9,
	ShiftLeft: 10,
	ShiftRight: 11,
	ShiftRightUnsigned: 12,
	Lt: 13,
	Le: 14,
	Gt: 15,
	Ge: 16,
	Eq: 17,
	Ne: 18,
	StrictEq: 19,
	StrictNe: 20,
	Neg: 21,
	Not: 22,
	ToNumber: 23,
	BitNot: 24,
	TypeOf: 25,
	/** `key in object`. */
	HasProperty: 26,
	InstanceOf: 27,
	Void: 28,
	/** `delete` of what is no reference. */
	DeleteValue: 29,

	/** An integer that fits the operand. */
	SmallInt: 30,
	/** Any other number. */
	Number: 31,
	String: 32,
	/** Its name is the decimal digits. */
	BigInt: 33,
	Boolean: 34,
	Null: 35,
	Undefined: 36,

	// A reference starts out as the operation that reads it, which `flipLast` turns into
	// another one when the source after it or around it turns out to use it in another way.
	ReadBinding: 37,
	/** Reads for `typeof`, for which a name that nothing declares is undefined. */
	ProbeBinding: 38,
	/** The function of a `Call`, for which a known one needs no read. */
	CalleeBinding: 39,
	/** Comes before the value that `SetBinding` assigns, or right before a `DeleteBinding`. */
	BindingTarget: 40,
	/** `delete` of a binding. */
	DeleteBinding: 41,
	/** The declaration of a binding gives it its first value. */
	InitializeBinding: 42,
	/** An assignment, whose value is what it assigns. */
	WriteBinding: 43,
	/**
	 * An assignment that takes its `BindingTarget` too. Strict code throws for a name that
	 * nothing declared before the value was evaluated, even if that declares it.
	 */
	SetBinding: 44,
	/** The assignment of a postfix update, whose value is the old one below the new one. */
	UpdateBinding: 45,
	/** Says where the name is that the next operation assigns, if parentheses are before it. */
	BindingName: 46,

	GetNamed: 47,
	/** Reads a property and leaves the object below its value: a receiver, or to store to. */
	PeekNamed: 48,
	/**
	 * Comes before the value that `SetNamed` assigns, to a property that isn't read. It gives
	 * the names in the SSA the order of the source.
	 */
	NamedTarget: 49,
	/** Store to a property as `WriteBinding` and `UpdateBinding` do to a binding. */
	SetNamed: 50,
	UpdateNamed: 51,

	GetElement: 52,
	/** Reads a property and leaves the object and the key that it converted below its value. */
	PeekElement: 53,
	/** Reads a property and leaves only the object below its value, as the receiver of a call. */
	ElementMethod: 54,
	SetElement: 55,
	UpdateElement: 56,
	/** Takes the object and the key, whether that is a name or not. */
	DeleteProperty: 57,

	/** The new value of `++` or `--` in front of its operand, on the value of that. */
	PrefixUpdate: 58,
	/** The old value, converted to a number, and above it the new one. */
	PostfixUpdate: 59,

	/** Takes the function and then its arguments. */
	Call: 60,
	/** Takes the receiver, the function and then its arguments. */
	CallMethod: 61,
	/** How an error names the constructor that comes before the arguments, for `Construct`. */
	ConstructorText: 62,
	/** Takes the constructor, its arguments and then its `ConstructorText`. */
	Construct: 63,

	/**
	 * Says what the next outer name of the function after it stands for here. A function has one
	 * for each, in their order and right before its `Function`, at the first use in it.
	 */
	Link: 64,
	/** Makes a function. Its operand says which one of those written in this one. */
	Function: 65,
	/**
	 * Gives a function to the binding of its declaration, which is right before this. The two are
	 * where it is written, but run when the `ClosurePlan` says so.
	 */
	DeclareFunction: 66,

	/** Gives the last of two values. Its operand is 1 if the first one is of the same list. */
	Comma: 67,
	/**
	 * Store the value of a logical assignment, which stays where it is. They take what they
	 * store to from below the value that decided about it.
	 */
	AssignNamed: 68,
	AssignElement: 69,

	/** The end of an expression whose value nothing uses. */
	Drop: 70,
	Return: 71,
	Throw: 72,

	/** Goes on with the right operand, or skips it for the value on the left. */
	And: 73,
	Or: 74,
	Coalesce: 75,
	/** Its operand is 1 if the right operand is an assignment to the left one. */
	EndLogical: 76,
	/** `test ? value : value`, where the test comes first. */
	Choose: 77,
	Otherwise: 78,
	EndChoose: 79,
	/** Skips the rest of an optional chain for a value that is null or undefined. */
	Chain: 80,
	/** Does so for another value further on in the chain. */
	ChainLink: 81,
	/** The value of a chain, which is undefined if something skipped the rest of it. */
	EndChain: 82,
	/** The value of a chain that ends in a `DeleteProperty`, right before this. */
	EndDeleteChain: 83,

	If: 84,
	Else: 85,
	EndIf: 86,
	/** The test comes first. */
	While: 87,
	WhileBody: 88,
	EndWhile: 89,
	/** The body comes first. */
	Do: 90,
	DoTest: 91,
	EndDo: 92,
	/** The test comes first, if there is one, and then the update, which runs after the body. */
	For: 93,
	ForTest: 94,
	/** In place of `ForTest` without a test. */
	ForEver: 95,
	ForBody: 96,
	EndFor: 97,
	/** A statement that isn't a loop and that has labels. */
	Label: 98,
	EndLabel: 99,
	/** To the end of a loop or of a statement with a label. */
	Break: 100,
	/** To what a loop does after its body. */
	Continue: 101,
	/** Its right operand is checked by the parser but cannot run. */
	CallAssignment: 102,
	EndCallAssignment: 103,
	/** The increment/decrement bit and whether the update is a prefix. */
	CallUpdate: 104,
	/** Records a guarded method's diagnostic name before its argument evaluates. */
	FastMethodName: 105,
	Try: 150,
	Catch: 151,
	Caught: 152,
	Finally: 153,
	EndTry: 154,
	Pattern: 155,
	PatternSource: 156,
	EndPattern: 157,
	ObjectPattern: 158,
	PatternKey: 159,
	ComputedPatternKey: 160,
	PatternElement: 161,
	PatternRest: 162,
	DefaultValue: 163,
	EndDefault: 164,
	ArrayPattern: 165,
	PatternHole: 166,
	ForIn: 167,
	ForOf: 168,
	ForAwaitOf: 169,
	LoopObject: 170,
	LoopValue: 171,
	LoopTdz: 172,
	LoopBody: 173,
	EndIteration: 174,
	Switch: 175,
	Case: 176,
	CaseBody: 177,
	DefaultBody: 178,
	EndCaseBody: 179,
	EndSwitch: 180,
	Using: 181,
	AwaitUsing: 182,
	EndDisposal: 183,
	PatternName: 184,
	LoopCallTarget: 185,
	LabelName: 186,

	Array: 110,
	ArrayValue: 111,
	ArraySpread: 112,
	ArrayHoles: 113,
	EndArrayValue: 114,
	EndArray: 115,
	Object: 116,
	ObjectField: 117,
	ObjectName: 118,
	ObjectKey: 119,
	EndObjectField: 120,
	EndObject: 121,
	TemplateString: 122,
	Template: 123,
	TemplateText: 124,
	TemplateRaw: 125,
	TemplateInvalid: 126,
	TemplateExpression: 127,
	EndTemplateExpression: 128,
	EndTemplate: 129,
	TaggedTemplate: 130,
	TaggedMethod: 131,
	EndTaggedTemplate: 132,
	EndTaggedMethod: 133,
	RegExpPattern: 134,
	RegExp: 135,
	SharedRegExp: 136,
	ReceiverRegExp: 137,
	SpreadArgument: 138,
	SpreadCallText: 139,
	SpreadCall: 140,
	SpreadMethod: 141,
	SpreadConstruct: 142,
	BeginParameters: 143,
	ParameterInput: 144,
	EndParameters: 145,
	EscapedCalleeBinding: 146,
	EndMethodChain: 147,
	ArrayMethodText: 148,
	RuntimeRegExp: 149,
	/** What the function or the one around an arrow function was called on. */
	This: 190,
	/** `new.target`. */
	NewTarget: 191,
	Await: 192,
	/** Its value is what the generator goes on with. */
	Yield: 193,
	/** `yield*`. */
	YieldDelegate: 194,
	/** Ends the call of a generator, whose parameters have their values by then. */
	StartGenerator: 195,
	/** A `var` without a value that has the name of a parameter, which changes nothing. */
	RepeatParameter: 196,
	/**
	 * The definition of a class, whose elements follow as they are written, though most of them
	 * take effect in another order. The value of its own stays below those of its elements.
	 */
	Class: 197,
	/** Takes the class that it extends. */
	Extends: 198,
	/** Starts the elements. Its operand has `ClassFlag` bits. */
	ClassBody: 199,
	/** The name of the element that comes next, unless that is the constructor or a block. */
	MemberName: 200,
	/** The same for a private name, with its `#`. */
	PrivateMember: 201,
	/** The same for a computed one, which is evaluated with the class. */
	MemberKey: 202,
	EndMemberKey: 203,
	/** Takes a function that the class has or runs. Its operand has `MemberFlag` bits. */
	Member: 204,
	/** A field of each instance without an initializer, which is this long. */
	Field: 205,
	/** Ends the initializer of such a field, which is a function of its own. */
	FieldValue: 206,
	/** Code that the class runs once it is there: the value of a static field, or a block. */
	Static: 207,
	EndStaticField: 208,
	EndStaticBlock: 209,
	/** Gives the class to its own name, at the end of all that it can use that in. */
	ClassName: 210,
	EndClass: 211,
	/** `This` in a derived constructor and its arrow functions, which has no value at first. */
	DerivedThis: 212,
	/** The constructor to call for `super()` and its `new.target`, before its arguments. */
	SuperTarget: 213,
	/** Takes those and an `Array` of its arguments. The result is what `this` is from then on. */
	SuperCall: 214,
	/** `#name`, as the key of the object below it. Only an operation on elements takes it. */
	PrivateKey: 215,
	/** Takes `this` and a key, and makes that the key of a property of `super`. */
	SuperKey: 216,
	/** `delete` of a property of `super`, which always throws. Takes only what it computes. */
	DeleteSuper: 217,
	/** `#name in object`. */
	HasPrivate: 218,
	/** `SuperCall` in the code of an `eval`, whose caller has what gives `this` its value. */
	InheritedSuperCall: 219,
	/**
	 * The `require` that a CommonJS wrapper has, right before the read of its `module` for a
	 * `module.require`. Only the end of the file tells whether the two are the same, so this uses
	 * nothing by itself.
	 */
	RequireName: 236,
	ImportLiteral: 230,
	DynamicImport: 231,
	SourceImport: 232,
	DeferImport: 233,
	ImportMeta: 234,
	JsonImport: 235,
	/** Saves both the callee and its intrinsic identity before arguments can run. */
	EvalCallee: 240,
	EvalCall: 241,
	EvalSpreadCall: 242,
	/** Where a script declares what code outside of it has as well. */
	DeclareScript: 250,
	/** Has the code of `eval` or a script end with this value, unless something after it has one. */
	Complete: 251,
	/** The same for a statement that ends with undefined if nothing in it has a value. */
	CompleteEmpty: 252,
	/** `ReadBinding` where an assignment to the name follows, and an object may have the name. */
	PeekBinding: 253,
	/** Until `EndWith` the properties of this value are names. */
	With: 254,
	EndWith: 255,
} as const);

/**
 * V8 makes a hash table of a literal with 128 or more properties, so that each `HirOp.x` would be
 * a lookup, until something reads one of them from an object that inherits it.
 */
void (Object.create(HirOp) as typeof HirOp).Add;

export type HirOp = (typeof HirOp)[keyof typeof HirOp];

export const FieldKind = {
	data: 0,
	getter: 1,
	setter: 2,
	method: 3,
	prototype: 4,
	spread: 5,
} as const;

export const ClassFlag = {
	/** The code of a computed key has a private name in it, also one of another class. */
	privateInKey: 1,
	/** A direct `eval` is anywhere in it, whose code can use all private names of the class. */
	containsDirectEval: 2,
} as const;

export const MemberKind = {
	constructor: 0,
	method: 1,
	getter: 2,
	setter: 3,
	field: 4,
} as const;

/** What the operand of `Member` has besides its `MemberKind`, which is in the low 3 bits. */
export const MemberFlag = {
	static: 8,
	/** A private method that something in the class reads and doesn't call right there. */
	escapes: 16,
} as const;

export const PatternBinding = { initialize: 0, declareVariable: 1, assign: 2 } as const;

/** What the operand of an operation is. */
export const OperandKind = {
	/** Always zero. */
	none: 0,
	/** The slot of a local. */
	local: 1,
	/** The slot of a local, or `~slot` of a name from outside the function. */
	binding: 2,
	/** The number itself. */
	integer: 3,
	/** An index into the constants of the body. */
	constant: 4,
	/** An index into the names of the body. */
	name: 5,
	/** 0 or 1. */
	boolean: 6,
	/** How many arguments the operation takes, besides what it always does. */
	arguments: 7,
	/** How many arguments lie above what the operation is about. It takes none of them. */
	depth: 8,
	/** How many operations further on the region ends that the operation starts. */
	span: 9,
	/** How many of the statements that a jump can leave are around the operation and inside its own. */
	target: 10,
	/** An index into the functions written in this one. */
	function: 11,
} as const;

export interface Operation {
	readonly name: string;
	/** What it always takes. See `popsOf` for what it takes in all. */
	readonly pops: number;
	readonly pushes: number;
	readonly operand: (typeof OperandKind)[keyof typeof OperandKind];
	/**
	 * What it is in SSA, on nothing but the one or two values it takes. The lowerer has a case
	 * of its own for each operation without it.
	 */
	readonly ssa?: keyof typeof Op;
	/** An operator as it is spelled in the source. */
	readonly symbol?: string;
	/**
	 * If its result isn't always a value to compute with: the operations that can take that,
	 * which they do as the first of what they take.
	 */
	readonly takenBy?: ReadonlyArray<HirOp>;
	/** For the end of a region: the operations that can have started it. */
	readonly ends?: ReadonlyArray<HirOp>;
	/** The operation that has to have started the innermost region around this one. */
	readonly within?: HirOp;
	/** For the start of a region that jumps can leave: whether that is the body of a loop. */
	readonly isLoop?: boolean;
}

type Effect = Omit<Operation, "name">;

const effect = (
	pops: number,
	pushes: number,
	operand: Operation["operand"] = OperandKind.none,
	ssa?: Operation["ssa"],
): Effect => ({ pops, pushes, operand, ssa });

const value = (operand: Operation["operand"]) => effect(0, 1, operand);
const unary = (symbol: string, ssa?: Operation["ssa"]): Effect => ({
	...effect(1, 1, OperandKind.none, ssa),
	symbol,
});
const binary = (symbol: string, ssa?: Operation["ssa"]): Effect => ({
	...effect(2, 1, OperandKind.none, ssa),
	symbol,
});

/** The start of a region. */
const start = (pops: number, pushes: number): Effect =>
	effect(pops, pushes, OperandKind.span);
/** The end of a region that one of `ends` started, which starts another one itself. */
const turn = (pops: number, pushes: number, ...ends: ReadonlyArray<HirOp>): Effect => ({
	...start(pops, pushes),
	ends,
});
const end = (pops: number, pushes: number, ...ends: ReadonlyArray<HirOp>): Effect => ({
	...effect(pops, pushes),
	ends,
});

const effects: Readonly<Record<keyof typeof HirOp, Effect>> = {
	Add: binary("+", "Add"),
	Sub: binary("-", "Sub"),
	Mul: binary("*", "Mul"),
	Div: binary("/", "Div"),
	Mod: binary("%", "Mod"),
	Pow: binary("**", "Pow"),
	BitAnd: binary("&", "BitAnd"),
	BitOr: binary("|", "BitOr"),
	BitXor: binary("^", "BitXor"),
	ShiftLeft: binary("<<", "ShiftLeft"),
	ShiftRight: binary(">>", "ShiftRight"),
	ShiftRightUnsigned: binary(">>>", "ShiftRightUnsigned"),
	Lt: binary("<", "Lt"),
	Le: binary("<=", "Le"),
	Gt: binary(">", "Gt"),
	Ge: binary(">=", "Ge"),
	Eq: binary("==", "Eq"),
	Ne: binary("!=", "Ne"),
	StrictEq: binary("===", "StrictEq"),
	StrictNe: binary("!==", "StrictNe"),
	Neg: unary("-", "Neg"),
	Not: unary("!", "Not"),
	ToNumber: unary("+", "ToNumber"),
	BitNot: unary("~", "BitNot"),
	TypeOf: unary("typeof", "TypeOf"),
	HasProperty: binary("in"),
	InstanceOf: binary("instanceof"),
	Void: unary("void"),
	DeleteValue: unary("delete"),
	SmallInt: value(OperandKind.integer),
	Number: value(OperandKind.constant),
	String: value(OperandKind.name),
	BigInt: value(OperandKind.name),
	Boolean: value(OperandKind.boolean),
	Null: value(OperandKind.none),
	Undefined: value(OperandKind.none),
	ReadBinding: value(OperandKind.binding),
	ProbeBinding: value(OperandKind.binding),
	CalleeBinding: {
		...value(OperandKind.binding),
		takenBy: [HirOp.Call, HirOp.SpreadCall],
	},
	BindingTarget: {
		...value(OperandKind.binding),
		takenBy: [HirOp.SetBinding, HirOp.DeleteBinding],
	},
	DeleteBinding: effect(1, 1, OperandKind.binding),
	InitializeBinding: effect(1, 0, OperandKind.local),
	WriteBinding: effect(1, 1, OperandKind.binding),
	SetBinding: effect(2, 1, OperandKind.binding),
	UpdateBinding: effect(2, 1, OperandKind.binding),
	BindingName: effect(1, 1),
	GetNamed: effect(1, 1, OperandKind.name),
	PeekNamed: effect(1, 2, OperandKind.name),
	NamedTarget: effect(1, 1, OperandKind.name),
	SetNamed: effect(2, 1, OperandKind.name),
	UpdateNamed: effect(3, 1, OperandKind.name),
	GetElement: effect(2, 1, OperandKind.none, "GetElement"),
	PeekElement: effect(2, 3),
	ElementMethod: effect(2, 2),
	SetElement: effect(3, 1),
	UpdateElement: effect(4, 1),
	DeleteProperty: effect(2, 1),
	PrefixUpdate: effect(1, 1, OperandKind.boolean),
	PostfixUpdate: effect(1, 2, OperandKind.boolean),
	Call: effect(1, 1, OperandKind.arguments),
	CallMethod: effect(2, 1, OperandKind.arguments),
	ConstructorText: value(OperandKind.depth),
	Construct: effect(2, 1, OperandKind.arguments),
	Link: effect(0, 0, OperandKind.binding),
	Function: value(OperandKind.function),
	DeclareFunction: effect(1, 0, OperandKind.local),
	Comma: effect(2, 1, OperandKind.boolean),
	AssignNamed: effect(3, 2, OperandKind.name),
	AssignElement: effect(4, 2),
	Drop: effect(1, 0),
	Return: effect(1, 0),
	Throw: effect(1, 0),
	And: { ...start(1, 1), symbol: "&&" },
	Or: { ...start(1, 1), symbol: "||" },
	Coalesce: { ...start(1, 1), symbol: "??" },
	EndLogical: {
		...end(2, 1, HirOp.And, HirOp.Or, HirOp.Coalesce),
		operand: OperandKind.boolean,
	},
	Choose: start(1, 1),
	Otherwise: turn(2, 1, HirOp.Choose),
	EndChoose: end(2, 1, HirOp.Otherwise),
	Chain: start(1, 1),
	ChainLink: { ...effect(1, 1), within: HirOp.Chain },
	EndChain: end(1, 1, HirOp.Chain),
	EndDeleteChain: end(1, 1, HirOp.Chain),
	If: start(1, 0),
	Else: turn(0, 0, HirOp.If),
	EndIf: end(0, 0, HirOp.If, HirOp.Else),
	While: start(0, 0),
	WhileBody: { ...turn(1, 0, HirOp.While), isLoop: true },
	EndWhile: end(0, 0, HirOp.WhileBody),
	Do: { ...start(0, 0), isLoop: true },
	DoTest: turn(0, 0, HirOp.Do),
	EndDo: end(1, 0, HirOp.DoTest),
	For: start(0, 0),
	ForTest: turn(1, 0, HirOp.For),
	ForEver: turn(0, 0, HirOp.For),
	ForBody: { ...turn(0, 0, HirOp.ForTest, HirOp.ForEver), isLoop: true },
	EndFor: end(0, 0, HirOp.ForBody),
	Label: { ...start(0, 0), isLoop: false },
	LabelName: effect(0, 0, OperandKind.name),
	RequireName: effect(0, 0, OperandKind.binding),
	EndLabel: end(0, 0, HirOp.Label),
	Break: effect(0, 0, OperandKind.target),
	Continue: effect(0, 0, OperandKind.target),
	CallAssignment: start(1, 1),
	EndCallAssignment: end(2, 1, HirOp.CallAssignment),
	CallUpdate: effect(1, 1, OperandKind.integer),
	FastMethodName: effect(1, 1, OperandKind.boolean),
	Try: start(0, 0),
	Catch: turn(0, 0, HirOp.Try),
	Caught: effect(0, 1),
	Finally: turn(0, 0, HirOp.Try, HirOp.Catch),
	EndTry: end(0, 0, HirOp.Catch, HirOp.Finally),
	Pattern: start(0, 0),
	PatternSource: turn(0, 0, HirOp.Pattern),
	EndPattern: end(1, 1, HirOp.PatternSource),
	ObjectPattern: { ...effect(0, 0), within: HirOp.Pattern },
	PatternKey: { ...effect(0, 0, OperandKind.name), within: HirOp.Pattern },
	PatternName: { ...effect(0, 0, OperandKind.name), within: HirOp.Pattern },
	ComputedPatternKey: { ...effect(1, 0), within: HirOp.Pattern },
	PatternElement: effect(0, 1),
	PatternRest: effect(0, 1),
	DefaultValue: start(1, 1),
	EndDefault: end(2, 1, HirOp.DefaultValue),
	ArrayPattern: { ...effect(0, 0, OperandKind.integer), within: HirOp.Pattern },
	PatternHole: { ...effect(0, 0), within: HirOp.Pattern },
	ForIn: start(0, 0),
	ForOf: start(0, 0),
	ForAwaitOf: start(0, 0),
	LoopObject: turn(0, 0, HirOp.ForIn, HirOp.ForOf, HirOp.ForAwaitOf),
	LoopValue: effect(0, 1),
	LoopCallTarget: effect(1, 0),
	LoopTdz: { ...effect(0, 0, OperandKind.local), within: HirOp.LoopObject },
	LoopBody: { ...turn(1, 0, HirOp.LoopObject), isLoop: true },
	EndIteration: end(0, 0, HirOp.LoopBody),
	Switch: { ...start(1, 0), isLoop: false },
	Case: { ...start(0, 0), within: HirOp.Switch },
	CaseBody: turn(1, 0, HirOp.Case),
	DefaultBody: { ...start(0, 0), within: HirOp.Switch },
	EndCaseBody: end(0, 0, HirOp.CaseBody, HirOp.DefaultBody),
	EndSwitch: end(0, 0, HirOp.Switch),
	Using: effect(1, 1, OperandKind.integer),
	AwaitUsing: effect(1, 1, OperandKind.integer),
	EndDisposal: effect(0, 0, OperandKind.integer),
	Array: start(0, 1),
	ArrayValue: { ...start(1, 1), within: HirOp.Array },
	ArraySpread: { ...start(1, 1), within: HirOp.Array },
	ArrayHoles: { ...effect(1, 1, OperandKind.integer), within: HirOp.Array },
	EndArrayValue: {
		...end(2, 1, HirOp.ArrayValue, HirOp.ArraySpread),
		operand: OperandKind.boolean,
	},
	EndArray: { ...end(1, 1, HirOp.Array), operand: OperandKind.boolean },
	Object: start(0, 1),
	ObjectField: { ...start(1, 1), within: HirOp.Object },
	ObjectName: { ...effect(1, 1, OperandKind.name), within: HirOp.ObjectField },
	ObjectKey: { ...effect(2, 1), within: HirOp.ObjectField },
	EndObjectField: { ...end(2, 1, HirOp.ObjectField), operand: OperandKind.integer },
	EndObject: end(1, 1, HirOp.Object),
	TemplateString: value(OperandKind.name),
	Template: start(0, 1),
	TemplateText: effect(1, 1, OperandKind.name),
	TemplateRaw: effect(1, 1, OperandKind.name),
	TemplateInvalid: effect(1, 1),
	TemplateExpression: start(1, 1),
	EndTemplateExpression: end(2, 1, HirOp.TemplateExpression),
	EndTemplate: end(1, 1, HirOp.Template),
	TaggedTemplate: start(0, 1),
	TaggedMethod: start(0, 1),
	EndTaggedTemplate: end(2, 1, HirOp.TaggedTemplate),
	EndTaggedMethod: end(3, 1, HirOp.TaggedMethod),
	RegExpPattern: {
		...value(OperandKind.name),
		takenBy: [
			HirOp.RegExp,
			HirOp.SharedRegExp,
			HirOp.ReceiverRegExp,
			HirOp.RuntimeRegExp,
		],
	},
	RegExp: effect(1, 1, OperandKind.name),
	SharedRegExp: effect(1, 1, OperandKind.name),
	ReceiverRegExp: effect(1, 1, OperandKind.name),
	SpreadArgument: effect(1, 1),
	SpreadCallText: effect(1, 1),
	SpreadCall: effect(1, 1, OperandKind.arguments),
	SpreadMethod: effect(2, 1, OperandKind.arguments),
	SpreadConstruct: effect(1, 1, OperandKind.arguments),
	BeginParameters: effect(0, 0, OperandKind.integer),
	ParameterInput: value(OperandKind.integer),
	EndParameters: effect(0, 0),
	EscapedCalleeBinding: {
		...value(OperandKind.binding),
		takenBy: [HirOp.Call, HirOp.SpreadCall],
	},
	EndMethodChain: end(2, 2, HirOp.Chain),
	ArrayMethodText: effect(1, 1),
	RuntimeRegExp: effect(1, 1, OperandKind.name),
	This: value(OperandKind.none),
	/** 1 in the code of a class element, where no call decides it and it is `undefined`. */
	NewTarget: value(OperandKind.boolean),

	Await: effect(1, 1),
	Yield: effect(1, 1),
	YieldDelegate: effect(1, 1),
	StartGenerator: effect(0, 0),
	RepeatParameter: effect(0, 0, OperandKind.local),
	Class: start(0, 1),
	Extends: { ...effect(2, 1), within: HirOp.Class },
	ClassBody: { ...effect(1, 1, OperandKind.integer), within: HirOp.Class },
	MemberName: { ...effect(1, 1, OperandKind.name), within: HirOp.Class },
	PrivateMember: { ...effect(1, 1, OperandKind.name), within: HirOp.Class },
	MemberKey: { ...start(1, 1), within: HirOp.Class },
	EndMemberKey: end(2, 1, HirOp.MemberKey),
	Member: { ...effect(2, 1, OperandKind.integer), within: HirOp.Class },
	Field: { ...effect(1, 1, OperandKind.integer), within: HirOp.Class },
	FieldValue: effect(1, 0),
	Static: { ...start(1, 1), within: HirOp.Class },
	EndStaticField: end(2, 1, HirOp.Static),
	EndStaticBlock: end(1, 1, HirOp.Static),
	ClassName: { ...effect(1, 1, OperandKind.local), within: HirOp.Class },
	EndClass: end(1, 1, HirOp.Class),
	DerivedThis: value(OperandKind.binding),
	SuperTarget: effect(0, 2),
	SuperCall: effect(3, 1, OperandKind.binding),
	PrivateKey: value(OperandKind.name),
	SuperKey: effect(2, 2),
	DeleteSuper: effect(1, 1),
	HasPrivate: binary("in"),
	InheritedSuperCall: effect(3, 1),
	ImportLiteral: value(OperandKind.name),
	DynamicImport: effect(1, 1, OperandKind.arguments),
	SourceImport: effect(1, 1, OperandKind.arguments),
	DeferImport: effect(1, 1, OperandKind.arguments),
	ImportMeta: value(OperandKind.none),
	JsonImport: effect(1, 1),
	EvalCallee: {
		...value(OperandKind.binding),
		takenBy: [HirOp.EvalCall, HirOp.EvalSpreadCall],
	},
	EvalCall: effect(1, 1, OperandKind.arguments),
	EvalSpreadCall: effect(1, 1, OperandKind.arguments),
	DeclareScript: effect(0, 0),
	Complete: effect(1, 0),
	CompleteEmpty: effect(0, 0),
	PeekBinding: value(OperandKind.binding),
	With: start(1, 0),
	EndWith: end(0, 0, HirOp.With),
};

/**
 * Per opcode: its name, what it takes off the operand stack and puts on it, its operand and
 * what it lowers to. The writer sizes the stack with it, and the validator, the disassembler
 * and the lowerer decode with it.
 */
export const OPERATIONS: ReadonlyArray<Operation | undefined> = (() => {
	const table = new Array<Operation | undefined>(256).fill(undefined);
	for (const [name, effect] of Object.entries(effects)) {
		const code = HirOp[name as keyof typeof HirOp];
		if (code < 1 || code >= table.length || table[code] !== undefined)
			throw new Error(`HIR operation ${name} can't have the code ${code}`);
		const { pops, pushes, operand, ssa, symbol, takenBy, ends, within, isLoop } = effect;
		// All rows have all properties, in one order, so that reading one is the same for each row.
		table[code] = {
			name,
			pops,
			pushes,
			operand,
			ssa,
			symbol,
			takenBy,
			ends,
			within,
			isLoop,
		};
	}
	return table;
})();

/** Whether an operation makes blocks, so that not all code around it always runs in order. */
export function isControlFlow(op: number): boolean {
	return (
		(op >= HirOp.And && op <= HirOp.Continue) ||
		(op >= HirOp.Try && op <= HirOp.EndTry) ||
		(op >= HirOp.Await && op <= HirOp.StartGenerator) ||
		(op >= HirOp.ForIn && op <= HirOp.EndSwitch) ||
		op === HirOp.ImportMeta ||
		op === HirOp.DefaultValue ||
		op === HirOp.EndDefault ||
		op === HirOp.EndDisposal ||
		op === HirOp.TaggedTemplate ||
		op === HirOp.TaggedMethod ||
		op === HirOp.EndMethodChain ||
		(op >= HirOp.EvalCallee && op <= HirOp.EvalSpreadCall)
	);
}

/** How many values an operation takes, which for a call depends on its operand. */
export function popsOf({ pops, operand: kind }: Operation, operand: number): number {
	return kind === OperandKind.arguments ? pops + operand : pops;
}

export const MAX_INLINE_OPERAND = 2 ** 23 - 1;
export const MAX_OPERAND = 2 ** 31 - 1;

/** Encodes the operation word, including the low 24 bits of a wide operand. */
export function encode(op: HirOp, operand: number): number {
	return op | (operand << 8);
}

/** The fixed fields a sealed body starts with. */
export const Header = {
	/** The `id` of the name table that the names of the body are in. */
	table: 0,
	/** `BodyFlag` bits. */
	flags: 1,
	/** The function's own name, by its index in the names of the body. It is empty without one. */
	name: 2,
	/** How many leading locals are formal bindings. A parameter prologue describes the inputs. */
	parameters: 3,
	/** Where a stack overflow at the entry of the function is reported. */
	entry: 4,
	/** How many UTF-16 units of source the function spans. */
	length: 5,
	/** The most values on the operand stack at once. */
	stack: 6,
	operations: 7,
	locals: 8,
	/** How many names from outside the function it uses. */
	outers: 9,
	names: 10,
	constants: 11,
	/** How many functions are written in it, not counting those in them. */
	functions: 12,
	/** How many names it has no slot for but that count as used by it. */
	mentions: 13,
	/** How many words its `ClosurePlan` takes, which is 0 without one. */
	plan: 14,
} as const;

export const HEADER_LENGTH = 15;

export const BodyFlag = {
	strict: 1,
	/** It has no `arguments` or `this` of its own, and can't be a constructor. */
	arrow: 2,
	/** With `generator` it is an async generator. */
	async: 4,
	generator: 8,
	/** A method or accessor, which can't be a constructor. */
	method: 16,
	/** A sloppy function that boxes its receiver at entry. */
	boxesReceiver: 32,
	spreadArguments: 64,
	parameterDefaults: 128,
	restParameter: 256,
	/** It has an object of its arguments, which is the local of that kind. */
	arguments: 1024,
	resources: 512,
	parameterPatterns: 2048,
	chainedMethod: 4096,
	arrayMethods: 8192,
	/**
	 * It has `this`, `new.target` or the name `arguments`, itself or in an arrow function. The
	 * production frontend takes that name for the object of the arguments also of a property.
	 */
	readsInvocation: 16384,
	/** This body or one nested inside it makes a call that can be direct eval. */
	containsDirectEval: 32768,
	/** This body or one nested inside it opens a with environment. */
	containsWith: 65536,
	/** Parameter evaluation can add names to the function's outer variable record. */
	evalParameterVariables: 131072,
	/** A direct eval in the body can add names to its variable record. */
	evalBodyVariables: 262144,
	/** The constructor of a class that extends another one, whose `this` is a local. */
	derivedConstructor: 2097152,
	/** The constructor of a class that the source has none for. It has no operations. */
	implicitConstructor: 4194304,
	/** The initializer of a field, which the constructor runs as a part of itself. */
	fieldInitializer: 8388608,
	/** It has a static block of a class, whose `var`s are locals of that. */
	staticBlocks: 16777216,
	/** This body or one nested inside it uses `super`. */
	containsSuper: 33554432,
} as const;

/** The flags that are of one function only, as far as `verifyHir` knows them. */
export const BODY_FLAGS = Object.values(BodyFlag).reduce((all, flag) => all | flag, 0);

export const LocalKind = {
	/** A parameter or a `var`. */
	variable: 0,
	/** Has no value until its declaration is reached. */
	let: 1,
	/** A `let` that only its declaration assigns. */
	const: 2,
	/** Has the function of the last declaration of its name. With a `var` it is a `variable`. */
	function: 3,
	/** The name of a function expression in that itself, which nothing changes. */
	self: 4,
	/** The `var` that sloppy code has for a function in a block, unless something else is one. */
	blockFunction: 5,
	/** The `this` of a derived constructor, which `super()` gives its value. */
	receiver: 6,
	/** The arguments object, which can share a slot with a `var` of the same name. */
	arguments: 7,
} as const;

export type LocalKind = (typeof LocalKind)[keyof typeof LocalKind];

/** The fields of a local. */
export const Local = {
	/**
	 * Its kind in the low 4 bits, then whether something other than its declaration assigns it,
	 * and above that the index of its name in the body.
	 */
	name: 0,
	position: 1,
	/**
	 * Where the block that declares it starts, and -1 without one: a block can start where the
	 * program does.
	 */
	scope: 2,
} as const;

export const LOCAL_LENGTH = 3;

/** The bit for a local that something other than its declaration assigns. */
export const ASSIGNED_LOCAL = 16;

export function encodeLocalName(name: number, kind: LocalKind): number {
	return (name << 5) | kind;
}

export function localKindOf(encoded: number): number {
	return encoded & 15;
}

/** The fields of a name from outside the function. */
export const Outer = {
	/** `OuterFlag` bits in the low 3 bits, and above them the index of its name in the body. */
	name: 0,
	/** Where the function uses it first, also in a function in it. */
	position: 1,
} as const;

export const OUTER_LENGTH = 2;

/** What a function does with a name from outside it, itself or in a function in it. */
export const OuterFlag = {
	/** The function assigns it, not counting those in it. */
	assigned: 1,
	/** It can get another value while a function that uses it exists. */
	shared: 2,
	/** Something that can run uses it. */
	used: 4,
} as const;

/** Whether a local of `kind` is one of its block, which doesn't have a value from the start. */
export function isLexical(kind: number): boolean {
	return kind === LocalKind.let || kind === LocalKind.const;
}

/**
 * The finished HIR of one function, including any wide operands after the closure plan.
 * Positions count from the start of the function and names from
 * the first one it uses, so the same text gives the same body wherever it is in a module. Only
 * the names themselves are numbers of a table that others share, which `detach` replaces by
 * their text.
 *
 * What a name from outside the function stands for depends on the code around it, so that isn't
 * in here. An outer slot is only the index of its name, once for all uses of that. Whoever
 * lowers the body gives an answer for each slot. For a function in another one, the `Link`s
 * around it say which binding of that one the answer is, or which of its own outer slots.
 */
export type SealedBody = Readonly<Int32Array>;

/** A function with those written in it, by the operand of the `Function` that makes each. */
export interface FunctionHir {
	readonly body: SealedBody;
	readonly functions: ReadonlyArray<FunctionHir>;
	/** Where the parser found it, as `Context` in `resident.ts` has it. Lowering has no use for it. */
	readonly context?: number;
}

const double = new Float64Array(1);
const halves = new Int32Array(double.buffer);

export function writeConstant(to: Int32Array, at: number, constant: number): void {
	double[0] = constant;
	to[at] = halves[0]!;
	to[at + 1] = halves[1]!;
}

/** Where each part of a body starts after its operations, and how long it is, by its header. */
function layoutOf(body: SealedBody) {
	const positions = HEADER_LENGTH + body[Header.operations]!;
	const locals = positions + body[Header.operations]!;
	const outers = locals + LOCAL_LENGTH * body[Header.locals]!;
	const names = outers + OUTER_LENGTH * (body[Header.outers]! + body[Header.mentions]!);
	const constants = names + body[Header.names]!;
	const plan = constants + 2 * body[Header.constants]!;
	const length = plan + body[Header.plan]!;
	return { positions, locals, outers, names, constants, plan, length };
}

function fail(rule: string): never {
	throw new VerificationError("the HIR of a function", rule);
}

/** Checks that `body` has the parts that its header says, which a `BodyReader` relies on. */
export function verifyLayout(body: SealedBody): void {
	// A record from storage can be of any type, and only this one has nothing but integers.
	if (!(body instanceof Int32Array)) fail("the body isn't made of 32-bit integers");
	if (body.length < HEADER_LENGTH) fail("the header is cut off");
	for (let field = 0; field < HEADER_LENGTH; field++)
		if (body[field]! < 0) fail(`header field ${field} is negative`);
	const { length } = layoutOf(body);
	if (body.length < length || (body.length - length) % 2 !== 0)
		fail("the tables don't fill the body");
	let previous = -1;
	for (let at = length; at < body.length; at += 2) {
		const pc = body[at]!;
		const operand = body[at + 1]!;
		if (pc <= previous || pc >= body[Header.operations]!)
			fail(`invalid wide operand index ${pc}`);
		const inline = (operand << 8) >> 8;
		if (inline === operand || inline !== body[HEADER_LENGTH + pc]! >> 8)
			fail(`invalid wide operand at @${pc}`);
		previous = pc;
	}
}

/** A body was read with another name table than the one that its names are in. */
export class NameTableError extends Error {
	constructor(body: SealedBody, table: NameTable) {
		super(
			`a body of name table ${body[Header.table]} can't be read with table ${table.id}`,
		);
		this.name = "NameTableError";
	}
}

/** What `BodyReader.nextOf` stops at. Most walks look for few of the operations. */
export function operationSet(operations: ReadonlyArray<number>): Uint8Array {
	const set = new Uint8Array(256);
	for (const op of operations) set[op] = 1;
	return set;
}

/** By operation: the operands that don't fit a word, which a body has from `from` on. */
function wideOperands(body: SealedBody, from: number): ReadonlyMap<number, number> {
	const wide = new Map<number, number>();
	for (let at = from; at < body.length; at += 2) wide.set(body[at]!, body[at + 1]!);
	return wide;
}

/**
 * Decodes a sealed body, one operation at a time. Every function has a few of these, so its fields
 * are only declared and the constructor assigns each one: Maligator defines the fields of a class
 * one by one, which takes seven times as long.
 */
export class BodyReader {
	/**
	 * The current operation, decoded once for all who read it. Before the first one and after the
	 * last one they have no meaning. Only the reader itself sets them.
	 */
	declare pc: number;
	declare op: number;
	declare operand: number;
	declare position: number;
	declare readonly body: SealedBody;
	declare readonly table: NameTable;
	/** Where the operations of the body start, and each part after them. */
	declare readonly start: number;
	declare readonly positions: number;
	declare readonly locals: number;
	declare readonly outers: number;
	declare readonly names: number;
	declare readonly constants: number;
	declare readonly plan: number;
	/** By operation: the operands that don't fit a word. */
	declare readonly wide: ReadonlyMap<number, number> | undefined;

	constructor(body: SealedBody, table: NameTable) {
		if (body[Header.table] !== table.id) throw new NameTableError(body, table);
		const { positions, locals, outers, names, constants, plan, length } = layoutOf(body);
		this.pc = -1;
		this.op = 0;
		this.operand = 0;
		this.position = 0;
		this.body = body;
		this.table = table;
		this.start = HEADER_LENGTH;
		this.positions = positions;
		this.locals = locals;
		this.outers = outers;
		this.names = names;
		this.constants = constants;
		this.plan = plan;
		this.wide = length < body.length ? wideOperands(body, length) : undefined;
	}

	/** Goes on to the next operation, if there is one. */
	next(): boolean {
		const { body } = this;
		const pc = this.pc + 1;
		const at = this.start + pc;
		const word = body[at]!;
		this.pc = pc;
		this.op = word & 0xff;
		this.operand = this.wide === undefined ? word >> 8 : (this.wide.get(pc) ?? word >> 8);
		// There is none after the last operation, and nothing at all if that is where the body ends.
		this.position = body[this.positions + pc]! | 0;
		return at < this.positions;
	}

	/**
	 * Goes on to the next operation of `operations`, a set from `operationSet`, if there is one
	 * before `to`.
	 */
	nextOf(operations: Uint8Array, to?: number): boolean {
		const { body, start } = this;
		const end = to === undefined ? this.positions : start + to;
		let at = start + this.pc + 1;
		while (at < end && operations[body[at]! & 0xff] === 0) at++;
		this.seek(at - start);
		return at < end;
	}

	/** Makes the operation at index `pc` the current one. */
	seek(pc: number): void {
		this.pc = pc - 1;
		this.next();
	}

	header(field: number): number {
		return this.body[field]!;
	}

	localKind(slot: number): number {
		return localKindOf(this.#local(slot, Local.name));
	}

	/** The index in the body of the name of a local. */
	localName(slot: number): number {
		return this.#local(slot, Local.name) >> 5;
	}

	localPosition(slot: number): number {
		return this.#local(slot, Local.position);
	}

	/** Where the scope that declares a local starts, which is 0 for that of the function. */
	localScope(slot: number): number {
		return Math.max(0, this.#local(slot, Local.scope));
	}

	/** Whether the function itself declares a local, and no block in it. */
	isOwnLocal(slot: number): boolean {
		return this.#local(slot, Local.scope) < 0;
	}

	#local(slot: number, field: number): number {
		return this.body[this.locals + LOCAL_LENGTH * slot + field]!;
	}

	/** The index in the body of the name that an outer slot stands for. */
	outerName(slot: number): number {
		return this.body[this.outers + OUTER_LENGTH * slot + Outer.name]! >> 3;
	}

	/** The `OuterFlag` bits of an outer slot, or of a mention, whose slots come after those. */
	outerFlags(slot: number): number {
		return this.body[this.outers + OUTER_LENGTH * slot + Outer.name]! & 7;
	}

	outerPosition(slot: number): number {
		return this.body[this.outers + OUTER_LENGTH * slot + Outer.position]!;
	}

	/** Whether the function itself assigns the local or the outer slot that `operand` is. */
	isAssigned(operand: number): boolean {
		return operand < 0
			? (this.outerFlags(~operand) & OuterFlag.assigned) !== 0
			: (this.#local(operand, Local.name) & ASSIGNED_LOCAL) !== 0;
	}

	/** The words of the `ClosurePlan`, which `planOf` reads. */
	get planWords(): Int32Array {
		return this.body.subarray(this.plan, this.plan + this.header(Header.plan));
	}

	/** The name of the local or the outer slot that `operand` is. */
	bindingName(operand: number): string {
		return this.table.text(this.bindingNumber(operand));
	}

	/** The number of that name in the table of the body. */
	bindingNumber(operand: number): number {
		return this.tableName(
			operand < 0 ? this.outerName(~operand) : this.localName(operand),
		);
	}

	/** The number that the table of the body has for one of its names. */
	tableName(index: number): number {
		return this.body[this.names + index]! >> 1;
	}

	/** Whether an identifier in the function spells the name, and not only a text or a quoted key. */
	isIdentifier(index: number): boolean {
		return (this.body[this.names + index]! & 1) !== 0;
	}

	name(index: number): string {
		return this.table.text(this.tableName(index));
	}

	constant(index: number): number {
		const at = this.constants + 2 * index;
		halves[0] = this.body[at]!;
		halves[1] = this.body[at + 1]!;
		return double[0]!;
	}
}

const NOTHING: ReadonlyArray<string> = [];

/** The name that a function has itself, which is empty without one. */
export function functionName(body: SealedBody, table: NameTable): string {
	return table.text(body[layoutOf(body).names + body[Header.name]!]! >> 1);
}

/** The names from outside the function that `body` needs an answer for, by their slot. */
export function outerNames(body: SealedBody, table: NameTable): ReadonlyArray<string> {
	if (body[Header.outers] === 0) return NOTHING;
	const reader = new BodyReader(body, table);
	const texts: Array<string> = [];
	for (let slot = 0; slot < reader.header(Header.outers); slot++)
		texts.push(reader.bindingName(~slot));
	return texts;
}

/** A body that belongs to no table, for another worker or for storage. */
interface DetachedBody {
	/** The same for the same function text, whichever table it came from. */
	readonly body: SealedBody;
	/** The names of the body, which has none itself, by their index. */
	readonly names: ReadonlyArray<string>;
}

const NO_TABLE = 0;

/** Takes a body out of `table`, which has to be its own. Checks what it needs for that. */
export function detach(body: SealedBody, table: NameTable): DetachedBody {
	verifyLayout(body);
	const reader = new BodyReader(body, table);
	for (let index = 0; index < body[Header.names]!; index++) {
		const name = reader.tableName(index);
		if (name < 0 || name >= table.size) fail(`name ${name} isn't in the table`);
	}
	const names = Array.from({ length: reader.header(Header.names) }, (_, index) =>
		reader.name(index),
	);
	const detached = Int32Array.from(body);
	detached[Header.table] = NO_TABLE;
	for (let at = reader.names; at < reader.constants; at++) detached[at]! &= 1;
	return { body: detached, names };
}

/**
 * Puts the names of a body in `table`. It checks that the parts of the record fit each other,
 * as one from storage can be damaged. `verifyHir` checks what is in them.
 */
export function attach({ body, names }: DetachedBody, table: NameTable): SealedBody {
	verifyLayout(body);
	if (!isNameArray(names)) fail("the names aren't all texts");
	if (names.length !== body[Header.names])
		fail(`${names.length} texts for ${body[Header.names]} names`);
	const attached = Int32Array.from(body);
	attached[Header.table] = table.id;
	const { names: first } = new BodyReader(attached, table);
	for (const [index, text] of names.entries())
		attached[first + index] = (table.intern(text) << 1) | (attached[first + index]! & 1);
	return attached;
}

/** What a copy of a body has at one operation. */
export interface ChangedOperation {
	readonly op: number;
	readonly operand: number;
	readonly position: number;
}

/**
 * A copy of `body` that starts at `entry` and has `changes` at the indices of those operations. No
 * index moves, so facts that name one stay true.
 *
 * It is a body, and not a reader that answers differently, as V8 specializes the code of all users
 * of `BodyReader` for its one class. A second class would slow them down for every other body.
 */
export function withOperations(
	body: SealedBody,
	entry: number,
	changes: ReadonlyMap<number, ChangedOperation>,
): SealedBody {
	const { positions, length } = layoutOf(body);
	const wide = new Map<number, number>();
	for (let at = length; at < body.length; at += 2) wide.set(body[at]!, body[at + 1]!);
	const changed = Array.from(body.subarray(0, length));
	changed[Header.entry] = entry;
	for (const [pc, { op, operand, position }] of changes) {
		const word = encode(op as HirOp, operand);
		changed[HEADER_LENGTH + pc] = word;
		changed[positions + pc] = position;
		if (word >> 8 === operand) wide.delete(pc);
		else wide.set(pc, operand);
	}
	for (const [pc, operand] of [...wide].sort(([left], [right]) => left - right))
		changed.push(pc, operand);
	return Int32Array.from(changed);
}

function isNameArray(names: unknown): boolean {
	if (!Array.isArray(names)) return false;
	for (let index = 0; index < names.length; index++)
		if (typeof names[index] !== "string") return false;
	return true;
}
