import { COMMONJS_WRAPPER, CommonJSParameter } from "../graph.ts";
import { EMBED_SOURCE_MODULE } from "../node-host.ts";
import { aliasedRequest } from "../request-names.ts";
import type { RequestAliases } from "../request-names.ts";
import { Binder, CONFLICT, ScopeKind, UNRESOLVED } from "./binder.ts";
import { PrivateNames } from "./classes-private.ts";
import { BodyRoom, Checkpoints, Integers } from "./columns.ts";
import { SharedNames } from "./entries-script.ts";
import type { EvalContext } from "./entries-script.ts";
import {
	MethodKind,
	methodKind,
	ReceiverSpelling,
	validateRegExp,
} from "./expressions-shape.ts";
import {
	ExpressionMode,
	ExpressionResume,
	ExpressionStack,
	ExpressionStage,
	Grammar,
} from "./expressions-stack.ts";
import {
	BodyFlag,
	BodyReader,
	ClassFlag,
	FieldKind,
	Header,
	HirOp,
	isControlFlow,
	LocalKind,
	MAX_INLINE_OPERAND,
	MemberFlag,
	MemberKind,
	OPERATIONS,
	PatternBinding,
} from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import { DEFAULT_LOCAL, importDataType, ModuleSyntax, NO_SLOT } from "./module-syntax.ts";
import type {
	DynamicImport,
	EmbedCallSpan,
	ImportPhase,
	ModuleStatement,
	ModuleTypeSyntax,
	ProgramBody,
	WrittenDeclarator,
} from "./module-syntax.ts";
import { fixedName, NameTable } from "./names.ts";
import { CountingScanner } from "./parse-work.ts";
import type { ParseWork } from "./parse-work.ts";
import { patternedFormals } from "./patterns.ts";
import { Rejection } from "./rejection.ts";
import { Context, DEPTH_SHIFT, Role, WITHIN } from "./resident.ts";
import type { ResidentBodies, ResidentFunction } from "./resident.ts";
import { Scanner, SkimMode } from "./scanner.ts";
import { lastEvalFunction, PatternProbe } from "./statements-scan.ts";
import {
	isContextualKeyword,
	isIdentifierOrKeyword,
	isReservedWord,
	isStrictReservedWord,
	keywordName,
	Token,
	TokenFlag,
	wordToken,
} from "./tokens.ts";
import { MemberModifier, TypeEdits, TypeSyntax } from "./type-syntax.ts";
import type { ErasedExpression, TypeResult, TypeTask } from "./type-syntax.ts";
import { BodyWriter, limit } from "./writer.ts";

const THIS = keywordName(Token.This);
const LET = keywordName(Token.Let);
const REQUIRE = keywordName(Token.Require);
const EMPTY = fixedName("");
const ARGUMENTS = fixedName("arguments");
const EVAL = fixedName("eval");
const PROTO = fixedName("__proto__");
const CREATE_REQUIRE = fixedName("createRequire");
const GET_BUILTIN_MODULE = fixedName("getBuiltinModule");

/** Whether strict code can't declare or assign `name`. */
function isRestricted(name: number): boolean {
	return name === EVAL || name === ARGUMENTS;
}

export interface ParseOptions {
	readonly goal: "module" | "script";
	readonly commonJS?: boolean;
	readonly runtimeImports?: boolean;
	readonly aliases?: RequestAliases;
	readonly dialect?: "javascript" | "typescript";
	/** Whether a script is strict without saying so. A module always is. */
	readonly strict?: boolean;
	/** For a script that is the code of `eval`: what that can use of the place that calls it. */
	readonly eval?: EvalContext;
	/** Whether a bare call of eval can use the caller's environment. */
	readonly directEval?: boolean;
	/** Whether the program that runs a script gets the value of its last statement. */
	readonly completes?: boolean;
	/** Whether it is the text of a function that `Function` makes, whose name binds nothing. */
	readonly isDynamicFunction?: boolean;
	/**
	 * The table to take names from and to add them to. With the one of an earlier version of
	 * the source, a function that didn't change has an equal body.
	 */
	readonly names: NameTable;
	/** Gets what the parse did, for a build that is traced. */
	readonly work?: ParseWork;
	/** What this one can take from the version before it, whose `names` it has to share. */
	readonly resident?: ResidentBodies;
	/** Collects lexical statement boundaries for module analysis. */
	readonly statementBoundaries?: boolean;
	/** Collects source sites for module analysis of writes to locked globals. */
	readonly lockedWriteSites?: boolean;
}

export interface ParsedFunction extends FunctionHir {
	/** The offset in the source that the positions of `body` count from. */
	readonly start: number;
	readonly end: number;
	readonly exportedAs?: number;
}

export interface TemplateSite {
	/** The start of the tagged expression, which orders the site relative to its children. */
	readonly position: number;
	readonly quasi: number;
}

/** Source offsets are relative to the body, and operation indices form a half-open range. */
export type StatementBoundary = readonly [
	list: number,
	start: number,
	end: number,
	from: number,
	to: number,
];
export type LockedWriteBoundary = readonly [pc: number, start: number, end: number];

export interface ParsedProgram {
	/** The table that the bodies are attached to. */
	readonly names: NameTable;
	/** The function declarations, in source order. */
	readonly functions: ReadonlyArray<ParsedFunction>;
	readonly program: ProgramBody;
	readonly typeEdits?: TypeEdits;
	readonly templateSites?: ReadonlyArray<TemplateSite>;
	readonly statementBoundaries?: ReadonlyMap<
		SealedBody,
		ReadonlyArray<StatementBoundary>
	>;
	readonly lockedWriteSites?: ReadonlyMap<SealedBody, ReadonlyArray<LockedWriteBoundary>>;
}

/**
 * Parses `text` and binds its names in one pass over its tokens. Only a source without any
 * error has HIR: the first one found is the result otherwise.
 */
export function parseProgram(
	text: string,
	options: ParseOptions,
): ParsedProgram | Rejection {
	return parse(text, options, false, false);
}

/**
 * `embeds` says that a statement further on imports the module whose calls are embeds, and
 * `isExact` that the source has an error, which the first parse can have run past.
 */
function parse(
	text: string,
	options: ParseOptions,
	embeds: boolean,
	isExact: boolean,
): ParsedProgram | Rejection {
	const memory = spareMemory ?? new ParseMemory();
	// A parse that doesn't get to its end leaves it as it is then, which nothing can go on with.
	spareMemory = undefined;
	try {
		const parsed = new Parser(text, options, memory, embeds, isExact).program();
		retainParserSourceFacts(parsed);
		if (memory.release(parsed.names)) spareMemory = memory;
		return parsed;
	} catch (error) {
		if (error instanceof LateEmbedImport) return parse(text, options, true, isExact);
		if (error instanceof Rejection)
			return memory.patterns.hasGuessed ? parse(text, options, embeds, true) : error;
		throw error;
	}
}

/**
 * Nothing noted the calls ahead of an import that makes some of them embeds. That is no reason to
 * note the calls of every source, or to search each for what hardly any of them has.
 */
class LateEmbedImport extends Error {}

/**
 * What an expression is besides a value, in parentheses or not. All but the first two say that
 * its last operation is the one that the source around it may have to change.
 */
const Shape = {
	value: 0,
	/** An optional chain that ends in a property access, which only `delete` changes. */
	optional: 1,
	/** A name, which `#name` still holds. */
	name: 2,
	/** `object.name`. */
	named: 3,
	/** `object[key]`. */
	element: 4,
	call: 5,
	/** An arrow function outside of parentheses, which no operator can follow. */
	arrow: 6,
	/** `object.#name` or `super.name`, whose operations are those of `object[key]`. */
	special: 7,
} as const;
type Shape = (typeof Shape)[keyof typeof Shape];

/** What the code at the current token runs for, if that is no call of the function around it. */
const Initializer = {
	none: 0,
	/** An instance of a class, to get the value of a field. */
	field: 1,
	/** The class itself. */
	staticField: 2,
	staticBlock: 3,
} as const;
type Initializer = (typeof Initializer)[keyof typeof Initializer];

/** A class around the current token. */
interface WrittenClass {
	readonly start: number;
	/** The operation that starts it. */
	readonly index: number;
	readonly isDerived: boolean;
	/** `ClassFlag` bits. */
	flags: number;
	hasConstructor: boolean;
	/** How many captures there were before its elements, and before and after each of its keys. */
	readonly marks: Array<number>;
}

interface StaticBlockState {
	readonly initializer: Initializer;
	readonly targets: Array<number>;
	readonly labels: Map<number, number>;
	readonly inParameters: boolean;
	readonly shared: SharedNames | undefined;
	readonly completes: boolean;
}

const FIELD_MEMBERS: Readonly<Record<number, number>> = {
	[FieldKind.data]: MemberKind.field,
	[FieldKind.getter]: MemberKind.getter,
	[FieldKind.setter]: MemberKind.setter,
	[FieldKind.method]: MemberKind.method,
};

const CallFlag = {
	method: 1,
	async: 2,
	construct: 4,
	regExpArgument: 8,
	spread: 16,
	itemSpread: 32,
	arrayMethod: 64,
	optional: 128,
	directEval: 256,
	fastMethod: 512,
} as const;

/** Whether `mode`, which is that of `#objectFieldKind`, is of a getter or a setter. */
function isAccessor(mode: number): boolean {
	const kind = mode & 7;
	return kind === FieldKind.getter || kind === FieldKind.setter;
}

/** Whether an expression of `shape` can't be assigned, whatever the mode. */
function isValue(shape: Shape): boolean {
	return shape <= Shape.optional;
}

/** How many of those a function counts for, as it is an expression with statements in it. */
const FUNCTION_LEVELS = 2;

/** Operators by how tightly they bind. */
const Precedence = {
	/** Not of an operator: everything that waits for its last operand has it. */
	none: 0,
	/** Also of a conditional that waits for what comes after its `:`. */
	assignment: 1,
	conditional: 2,
	/** Both `||` and `??`, which can't be in the same expression without parentheses. */
	or: 3,
	and: 4,
	bitOr: 5,
	bitXor: 6,
	bitAnd: 7,
	equality: 8,
	relational: 9,
	shift: 10,
	additive: 11,
	multiplicative: 12,
	exponent: 13,
	unary: 14,
} as const;

const TOKEN_KINDS = 256;
const PRECEDENCE = new Uint8Array(TOKEN_KINDS);
/**
 * The operation of each binary operator, and of each assignment that computes its value. The one
 * of a logical operator starts the region of its right operand.
 */
const BINARY = new Array<HirOp | undefined>(TOKEN_KINDS).fill(undefined);
for (const [token, precedence, op] of [
	[Token.BarBar, Precedence.or, HirOp.Or],
	[Token.QuestionQuestion, Precedence.or, HirOp.Coalesce],
	[Token.AmpersandAmpersand, Precedence.and, HirOp.And],
	[Token.Bar, Precedence.bitOr, HirOp.BitOr],
	[Token.Caret, Precedence.bitXor, HirOp.BitXor],
	[Token.Ampersand, Precedence.bitAnd, HirOp.BitAnd],
	[Token.EqualsEquals, Precedence.equality, HirOp.Eq],
	[Token.ExclamationEquals, Precedence.equality, HirOp.Ne],
	[Token.EqualsEqualsEquals, Precedence.equality, HirOp.StrictEq],
	[Token.ExclamationEqualsEquals, Precedence.equality, HirOp.StrictNe],
	[Token.LessThan, Precedence.relational, HirOp.Lt],
	[Token.LessThanEquals, Precedence.relational, HirOp.Le],
	[Token.GreaterThan, Precedence.relational, HirOp.Gt],
	[Token.GreaterThanEquals, Precedence.relational, HirOp.Ge],
	[Token.In, Precedence.relational, HirOp.HasProperty],
	[Token.Instanceof, Precedence.relational, HirOp.InstanceOf],
	[Token.LessThanLessThan, Precedence.shift, HirOp.ShiftLeft],
	[Token.GreaterThanGreaterThan, Precedence.shift, HirOp.ShiftRight],
	[Token.GreaterThanGreaterThanGreaterThan, Precedence.shift, HirOp.ShiftRightUnsigned],
	[Token.Plus, Precedence.additive, HirOp.Add],
	[Token.Minus, Precedence.additive, HirOp.Sub],
	[Token.Asterisk, Precedence.multiplicative, HirOp.Mul],
	[Token.Slash, Precedence.multiplicative, HirOp.Div],
	[Token.Percent, Precedence.multiplicative, HirOp.Mod],
	[Token.AsteriskAsterisk, Precedence.exponent, HirOp.Pow],
] as const) {
	PRECEDENCE[token] = precedence;
	BINARY[token] = op;
}
PRECEDENCE[Token.Question] = Precedence.conditional;
PRECEDENCE.fill(Precedence.assignment, Token.Equals, Token.QuestionQuestionEquals + 1);
for (const [token, op] of [
	[Token.PlusEquals, HirOp.Add],
	[Token.MinusEquals, HirOp.Sub],
	[Token.AsteriskEquals, HirOp.Mul],
	[Token.AsteriskAsteriskEquals, HirOp.Pow],
	[Token.SlashEquals, HirOp.Div],
	[Token.PercentEquals, HirOp.Mod],
	[Token.LessThanLessThanEquals, HirOp.ShiftLeft],
	[Token.GreaterThanGreaterThanEquals, HirOp.ShiftRight],
	[Token.GreaterThanGreaterThanGreaterThanEquals, HirOp.ShiftRightUnsigned],
	[Token.AmpersandEquals, HirOp.BitAnd],
	[Token.BarEquals, HirOp.BitOr],
	[Token.CaretEquals, HirOp.BitXor],
	[Token.AmpersandAmpersandEquals, HirOp.And],
	[Token.BarBarEquals, HirOp.Or],
	[Token.QuestionQuestionEquals, HirOp.Coalesce],
] as const)
	BINARY[token] = op;
// What waits after `#name in`, whose name is no operand of its own.
BINARY[Token.PrivateName] = HirOp.HasPrivate;

/** The operation of each unary operator that is one operation on the value of its operand. */
const UNARY = new Uint8Array(TOKEN_KINDS);
for (const [token, op] of [
	[Token.Minus, HirOp.Neg],
	[Token.Plus, HirOp.ToNumber],
	[Token.Exclamation, HirOp.Not],
	[Token.Tilde, HirOp.BitNot],
	[Token.Typeof, HirOp.TypeOf],
	[Token.Void, HirOp.Void],
] as const)
	UNARY[token] = op;

/** By precedence, 1 for an operator that waits for an equal one after it. */
const GROUPS_RIGHT = new Uint8Array(Precedence.unary + 1);
GROUPS_RIGHT[Precedence.exponent] = 1;
GROUPS_RIGHT[Precedence.conditional] = 1;
GROUPS_RIGHT[Precedence.assignment] = 1;

/** By token, 1 for one that starts an operand which more has to be known of. */
const OPENS_FORM = new Uint8Array(TOKEN_KINDS);
for (const token of [
	Token.OpenParen,
	Token.OpenBracket,
	Token.OpenBrace,
	Token.TemplateHead,
	Token.New,
	Token.Yield,
	Token.LessThan,
	Token.LessThanLessThan,
	Token.PrivateName,
])
	OPENS_FORM[token] = 1;
/** By token, 1 for one that few operands go on with. */
const CONTINUES_FORM = new Uint8Array(TOKEN_KINDS);
for (const token of [
	Token.Exclamation,
	Token.LessThan,
	Token.LessThanLessThan,
	Token.QuestionDot,
	Token.NoSubstitutionTemplate,
	Token.TemplateHead,
	Token.PlusPlus,
	Token.MinusMinus,
])
	CONTINUES_FORM[token] = 1;
/** By token, 1 for one that is an operand and starts nothing longer that only `#primary` knows. */
const ONE_TOKEN = new Uint8Array(TOKEN_KINDS);
for (const token of [
	Token.Identifier,
	Token.NumericLiteral,
	Token.StringLiteral,
	Token.NoSubstitutionTemplate,
	Token.True,
	Token.False,
	Token.Null,
	Token.This,
])
	ONE_TOKEN[token] = 1;
/** By ASCII code unit, 1 for one that no expression goes on with, though a comma can. */
const ENDS_PART = new Uint8Array(128);
for (const ch of ")]};,") ENDS_PART[ch.charCodeAt(0)] = 1;
/** How many entries the driver keeps of a form while it reads a part of it. */
const FORM_WORDS = 11;
/** The mode to read a part of a form in, by what goes on after it. */
const PART_MODE = new Uint8Array(ExpressionResume.patternValue + 1);
PART_MODE[ExpressionResume.group] = ExpressionMode.parenthesized;
PART_MODE[ExpressionResume.constructor] = ExpressionMode.constructor;
PART_MODE[ExpressionResume.element] = ExpressionMode.comma;
PART_MODE[ExpressionResume.objectKey] = ExpressionMode.comma;
PART_MODE[ExpressionResume.template] = ExpressionMode.comma;
/** A constant, as V8 drops code that reads a property for the first time. */
const ASSERTION = ExpressionStage.assertion;

const NO_HEAD = -1;
const JumpRegion = { label: 0, loop: 1, selection: 2 } as const;
const LoopFlag = { lexical: 1, resource: 2, awaits: 4, startsWithLet: 8 } as const;
const IMPORT_PHASES = [undefined, "source", "defer"] as const satisfies ReadonlyArray<
	ImportPhase | undefined
>;
type ResourceOp = typeof HirOp.Using | typeof HirOp.AwaitUsing;
/** Where a name would be, for a function that doesn't call itself anything. */
const NO_NAME = -1;
/** The slot of what a script declares for code outside of it, which is no local. */
const SHARED = -2;
const NO_FUNCTIONS: ReadonlyArray<FunctionHir> = [];
const NO_BOUNDARIES: ReadonlyArray<StatementBoundary> = [];
const NO_WRITE_SITES: ReadonlyArray<LockedWriteBoundary> = [];
let residentBoundaries: WeakMap<SealedBody, ReadonlyArray<StatementBoundary>> | undefined;
let residentWriteSites:
	| WeakMap<SealedBody, ReadonlyArray<LockedWriteBoundary>>
	| undefined;

/** Makes optional source facts available when a later parse reuses a sealed body. */
export function retainParserSourceFacts({
	statementBoundaries,
	lockedWriteSites,
}: ParsedProgram): void {
	if (statementBoundaries !== undefined) {
		const resident = (residentBoundaries ??= new WeakMap());
		for (const [body, rows] of statementBoundaries) resident.set(body, rows);
	}
	if (lockedWriteSites !== undefined) {
		const resident = (residentWriteSites ??= new WeakMap());
		for (const [body, rows] of lockedWriteSites) resident.set(body, rows);
	}
}

function sameRows(
	rows: ReadonlyArray<ReadonlyArray<number>>,
	before: ReadonlyArray<ReadonlyArray<number>> | undefined,
): boolean {
	return (
		before?.length === rows.length &&
		before.every((row, index) =>
			row.every((value, field) => value === rows[index]![field]),
		)
	);
}

const RESTRICTED = "Unexpected eval or arguments in strict mode";
const INVALID_ASSIGNMENT = "Invalid left-hand side in assignment";

/** What belongs to one of the functions around the current token. */
class OpenFunction {
	readonly writer: BodyWriter;
	/** Those written in it so far. */
	functions: Array<FunctionHir> | undefined;
	isArrow = false;
	isMethod = false;
	/** Whether it is a constructor or method of a class, which can use `super`. */
	isMember = false;
	isConstructor = false;
	/** The `FieldKind` of the member that it is, if that is an accessor. */
	accessor = 0;
	/** Its `BodyFlag` bits for what it has to do with classes. */
	classFlags = 0;
	/** What the code at the current token runs for, if it is of a class and not of a call. */
	initializer: Initializer = Initializer.none;
	/** Its `BodyFlag` bits for how its calls run: `async` and `generator`. */
	kind = 0;
	/** Whether the current token is one of its parameters. */
	inParameters = false;
	/** Whether it uses `this` or `super`, itself or in an arrow function. */
	usesReceiver = false;
	/** `Context` bits: of the code around it, how deeply it is nested, and what is in it. */
	context = 0;
	/** What it was in the version before. */
	before: ResidentFunction | undefined;
	/** How many edits for type syntax there were before it. */
	typeEdits = 0;
	/** Whether that has `new.target` or an arrow function in it reads what `readsInvocation` says. */
	readsInvocation = false;
	/** How many parameters it has so far, which are its first locals. */
	parameters = 0;
	/** How many `with` statements in it are around the current token. */
	openWiths = 0;
	/** Whether it or an arrow function in it declares something called `arguments`. */
	mentionsArguments = false;
	/** Whether it has a function with that name, whose uses don't get to `Binder.awaits`. */
	declaresArguments = false;
	/** Whether something else has that name in all of its code. */
	hidesArguments = false;
	/** The `var` with that name, which is the object as well. */
	argumentsSlot = UNRESOLVED;
	spreadArguments = false;
	chainedMethod = false;
	arrayMethods = false;
	parameterFlags = 0;
	duplicateParameter: Rejection | undefined;
	escapedCalls: Map<number, Array<number>> | undefined;
	bodyStart = 0;
	/** Whether its own code awaits something. */
	suspends = false;
	strict = false;
	/**
	 * In a sloppy function: the first thing in it that strict code doesn't allow, which its
	 * own "use strict" turns into an error afterwards.
	 */
	sloppyOnly: Rejection | undefined;
	/** Where its entry is, which starts out as its first statement. */
	entry = 0;
	/** Per statement around the current token that a jump can leave: whether it is a loop. */
	targets: Array<number> = [];
	/** By the name of each label around the current token: the index of its statement in those. */
	labels = new Map<number, number>();
	/** Per open scope that can have resources: where it starts, and the last one that it has. */
	readonly resourceScopes = new Integers();
	readonly patternMarks = new Integers();
	statementBoundaries: Array<StatementBoundary> | undefined;
	lockedWriteSites: Array<LockedWriteBoundary> | undefined;
	hasResources = false;

	constructor(names: NameTable) {
		this.writer = new BodyWriter(names);
	}

	/** Lets go of everything that is of one parse. */
	release(): void {
		this.begin(0, 0, false, false, 0);
		this.writer.attach(noNames);
	}

	begin(
		name: number,
		start: number,
		isArrow: boolean,
		strict: boolean,
		kind: number,
	): void {
		this.writer.begin(name, start);
		this.functions = undefined;
		this.isArrow = isArrow;
		this.isMethod = false;
		this.isMember = false;
		this.isConstructor = false;
		this.accessor = 0;
		this.classFlags = 0;
		this.initializer = Initializer.none;
		this.kind = kind;
		this.inParameters = false;
		this.usesReceiver = false;
		this.context = 0;
		this.before = undefined;
		this.readsInvocation = false;
		this.parameters = 0;
		this.mentionsArguments = false;
		this.declaresArguments = false;
		this.hidesArguments = false;
		this.argumentsSlot = UNRESOLVED;
		this.spreadArguments = false;
		this.chainedMethod = false;
		this.arrayMethods = false;
		this.parameterFlags = 0;
		this.duplicateParameter = undefined;
		this.escapedCalls = undefined;
		this.bodyStart = start;
		this.suspends = false;
		this.hasResources = false;
		this.statementBoundaries = undefined;
		this.lockedWriteSites = undefined;
		this.resourceScopes.length = 0;
		this.patternMarks.length = 0;
		this.strict = strict;
		this.sloppyOnly = undefined;
	}
}

/** How many functions a parse can leave to the next one, and how large each of them can be. */
const SPARE_FUNCTIONS = 16;
const SPARE_OPERATIONS = 1 << 12;
const SPARE_NAMES = 1 << 14;
const SPARE_LINES = 1 << 14;

const noNames = new NameTable(0);

/**
 * What a parse writes to while it runs, without what it returns. One leaves it to the next, as
 * making all of it costs more than parsing a small file.
 */
class ParseMemory {
	readonly binder = new Binder();
	/** By depth, each for one function after another. */
	readonly open: Array<OpenFunction> = [];
	readonly checkpoints = new Checkpoints();
	readonly waiting = new ExpressionStack();
	readonly continuations = new ExpressionStack();
	readonly patterns = new PatternProbe();
	readonly lineStarts = new Integers();

	/** Says that its parse is complete. Returns whether another one can have it. */
	release(names: NameTable): boolean {
		if (
			this.binder.size > SPARE_NAMES ||
			this.waiting.size > SPARE_OPERATIONS ||
			this.continuations.size > SPARE_OPERATIONS ||
			this.lineStarts.values.length > SPARE_LINES
		)
			return false;
		this.binder.reset(names.size);
		if (this.open.length > SPARE_FUNCTIONS) this.open.length = SPARE_FUNCTIONS;
		for (const [depth, each] of this.open.entries())
			if (each.writer.size > SPARE_OPERATIONS)
				this.open[depth] = new OpenFunction(noNames);
			else each.release();
		return true;
	}
}

let spareMemory: ParseMemory | undefined;

/** Emits operations from the token stream and resumes suspended grammar at its child boundaries. */
interface ParseCursor {
	readonly pos: number;
	readonly token: Token;
	readonly tokenStart: number;
	readonly previousEnd: number;
	readonly flags: number;
	readonly name: number;
	readonly lineEnd: number;
}

const ERASED_GRAMMAR = {
	assignment: 0,
	heritage: 1,
	"arrow-body": 2,
	"async-arrow-body": 3,
} satisfies Record<ErasedExpression, number>;

/** Erases the declarations of a module that leave no code. Each says whether there was one. */
interface ModuleErasures extends ModuleTypeSyntax {
	tryImportDeclaration(start: number, prologue?: boolean): boolean;
	tryExportDeclaration(start: number, isDefault: boolean, prologue?: boolean): boolean;
}

function isExportedClass(item: ModuleStatement): boolean {
	return item.kind === "declaration" && item.classDeclaration === true && item.exported;
}

interface SuspendedType {
	readonly expression: ErasedExpression;
	resume(exception?: { readonly error: unknown }): number;
	restore: (() => void) | undefined;
	key: number;
}

class Parser {
	#suspendedTypes: Array<SuspendedType> | undefined;
	#typeVerdict = false;
	#typedAsync:
		| { readonly probe: TypeTask<boolean>; readonly name: number; readonly start: number }
		| undefined;
	#formalNextPrologue = 0;
	#formalNextArity = 0;
	#erasedEnds: Map<number, ParseCursor> | undefined;
	#returnTypes: Map<number, ParseCursor> | undefined;
	#physicalLines: Array<number> | undefined;
	readonly #scanner: Scanner;
	#work: ParseWork | undefined;
	#types: TypeSyntax | undefined;
	#typeEdits: TypeEdits | undefined;
	#names: NameTable;
	#binder: Binder;
	/** By depth, each for one function after another. */
	#open: Array<OpenFunction>;
	readonly #room: BodyRoom;
	/** How many functions are around the current token. */
	#functionDepth = 0;
	/** The innermost of them. */
	#current: OpenFunction;
	/** That of `#current`. */
	#writer: BodyWriter;
	readonly #checkpoints: Checkpoints;
	#patternProbe: PatternProbe;
	/**
	 * Per operator that still waits for its last operand: where its first one starts, its token
	 * and position, and its precedence. For an assignment, what it stores to comes before that:
	 * the operation that stores, the name or operand of that, where V8 reads the target, and
	 * where the last operation of the target is.
	 */
	readonly #waiting: ExpressionStack;
	readonly #continuations: ExpressionStack;
	/** The shape of the expression that just completed. */
	#shape: Shape = Shape.value;
	#closedFunction: FunctionHir | undefined;
	#formalCount = 0;
	/** What the driver reads next for a form, and where that goes on after it. */
	#suspendedForm = 0;
	#suspendedStep: number = Grammar.done;
	// The expression with parts that is being read. A frame keeps it while a part is.
	#formStart = 0;
	#formFlags = 0;
	#formAt = 0;
	#formCount = 0;
	#calleeAt = 0;
	/** Whether there was a `?.` in it. */
	#chain = 0;
	#arrowStart = 0;
	#arrowToken: Token | undefined;
	#arrowName = 0;
	#arrowEnd = 0;
	#arrowFrom = 0;
	#arrowKind = 0;
	#methodMode = 0;
	#classes: Array<WrittenClass> | undefined;
	#staticBlocks: Array<StaticBlockState> | undefined;
	#declarationBindings: Array<Array<number>> | undefined;
	#patternNames: Array<Array<number> | undefined> | undefined;
	#iterationNames: Array<Array<number>> | undefined;
	#labelGroups: Array<Array<number>> | undefined;
	/** The nesting context for for-head restrictions and resident function reuse. */
	#depth = 0;
	#erasedNewTarget = false;
	/** The depth of the `for` head that has an expression before its first `;`, while that is read. */
	#headDepth = NO_HEAD;
	#privateNames: PrivateNames | undefined;
	/** The operation that gives `this` for the property of `super` that was read last. */
	#superAt = 0;
	/** Where the last statement starts that is an expression, or a label. */
	#expressionStatementAt = -1;

	/** The numbers of `this`, `arguments` and an empty name in the table. */
	#requireName: number;
	#moduleName: number;
	#receiverSpelling: ReceiverSpelling | undefined;

	// What there is to know of the expression that ended last, besides its shape.
	/** Where it starts and ends, without parentheses around all of it. */
	#start = 0;
	#end = 0;
	/** The name that was read last, by its number in the table. */
	#name = 0;
	#escapedName = false;
	/** After a property access: where V8 reads the property to update it. */
	#readAt = 0;
	/** After a property access: where V8 stores a prefix update of it. */
	#storeAt = 0;
	/** After a property access by name: where its `.` is. */
	#dotAt = 0;
	/** After a logical operator or an assignment: where the operator is. */
	#operatorAt = 0;

	#functions: Array<ParsedFunction> = [];
	readonly #module: boolean;
	#commonJS: boolean;
	#runtimeImports: boolean;
	#aliases: RequestAliases | undefined;
	readonly #moduleSyntax: ModuleSyntax;
	#moduleErasures: ModuleErasures | undefined;
	#exportDeclaration = false;
	#dynamicImports: Array<DynamicImport> | undefined;
	#moduleDeclarators: Array<WrittenDeclarator> | undefined;
	#repeatedVariables: Array<{ slot: number; start: number }> | undefined;
	#enumSyntax: true | undefined;
	#embedCalls: Map<number, EmbedCallSpan> | undefined;
	#importMeta: number | undefined;
	#templateSites: Array<TemplateSite> | undefined;
	#resident: ResidentBodies | undefined;
	#statementBoundaries: Map<SealedBody, ReadonlyArray<StatementBoundary>> | undefined;
	#lockedWriteSites: Map<SealedBody, ReadonlyArray<LockedWriteBoundary>> | undefined;
	#statementListAt = -1;
	/** What the function that opens next was in the version before. */
	#found: ResidentFunction | undefined;
	#mayHaveArrow: boolean | undefined;
	/** Whether the code around all functions is strict. */
	readonly #strictProgram: boolean;
	#eval: EvalContext | undefined;
	#directEval: boolean;
	#lastEvalFunction: number | undefined;
	/** Whether an object may have the names used here, which each use then has to look up. */
	#isDynamic: boolean;
	/** Whether a statement outside of functions can give the program its value. */
	#completes: boolean;
	#isDynamicFunction: boolean;
	/** In a script whose `var`s and functions are those of code outside of it. */
	#shared: SharedNames | undefined;

	constructor(
		text: string,
		{
			goal,
			strict = false,
			names,
			dialect,
			commonJS = false,
			runtimeImports = false,
			aliases,
			eval: evalContext,
			directEval = evalContext !== undefined,
			completes = false,
			isDynamicFunction = false,
			work,
			resident,
			statementBoundaries,
			lockedWriteSites,
		}: ParseOptions,
		memory: ParseMemory,
		embeds: boolean,
		isExact: boolean,
	) {
		this.#binder = memory.binder;
		this.#open = memory.open;
		this.#checkpoints = memory.checkpoints;
		this.#waiting = memory.waiting;
		this.#continuations = memory.continuations;
		this.#patternProbe = memory.patterns;
		this.#patternProbe.reset(dialect === "typescript", isExact);
		// Of a version after another one there are only the bodies that changed. Others rarely have
		// more words than this, where one more takes a second room.
		this.#room = new BodyRoom(resident === undefined ? (3 * text.length) >>> 2 : 0);
		for (const { writer } of this.#open) writer.attach(names, this.#room);
		this.#names = names;
		this.#requireName = commonJS ? REQUIRE : NO_NAME;
		this.#moduleName = commonJS ? keywordName(Token.Module) : NO_NAME;
		this.#current = this.#open[0] ?? this.#addFunction();
		this.#writer = this.#current.writer;
		this.#module = goal === "module";
		this.#commonJS = commonJS;
		this.#runtimeImports = runtimeImports;
		this.#aliases = aliases;
		if (
			embeds ||
			(this.#module &&
				aliases !== undefined &&
				Object.values(aliases).some(
					(entry) =>
						(typeof entry === "string" ? entry : entry.import) === EMBED_SOURCE_MODULE,
				))
		)
			this.#embedCalls = new Map();
		this.#resident = resident;
		if (statementBoundaries) this.#statementBoundaries = new Map();
		if (lockedWriteSites) this.#lockedWriteSites = new Map();
		this.#found = resident?.root;
		this.#strictProgram = this.#module || strict;
		this.#eval = evalContext;
		this.#directEval = directEval;
		this.#completes = completes;
		// A later eval can supply the target of an earlier assignment on the next call.
		this.#isDynamic =
			evalContext?.hasObjects === true ||
			(directEval &&
				!this.#strictProgram &&
				(text.includes("eval") || text.includes("\\u")));
		this.#isDynamicFunction = isDynamicFunction;
		if (!this.#module && !commonJS) this.#shared = new SharedNames();
		this.#work = work;
		const scannerOptions = {
			module: this.#module,
			names,
			lineStarts: memory.lineStarts,
			onError: (message: string, start: number, end: number) => {
				throw new Rejection("syntax", message, start, end);
			},
		};
		this.#scanner =
			work === undefined
				? new Scanner(text, scannerOptions)
				: new CountingScanner(text, scannerOptions, work);
		this.#moduleSyntax = new ModuleSyntax(this.#scanner, names, aliases);
		if (dialect === "typescript") this.#openTypeSyntax(this.#patternProbe);
	}

	/** Goes on in `open`, which is around the current token from here on. */
	#enter(open: OpenFunction): void {
		this.#current = open;
		this.#writer = open.writer;
	}

	#addFunction(): OpenFunction {
		const added = new OpenFunction(this.#names);
		added.writer.attach(this.#names, this.#room);
		this.#open.push(added);
		return added;
	}

	#openTypeSyntax(patterns: PatternProbe): void {
		const edits = (this.#typeEdits = new TypeEdits());
		const checkpoints = this.#checkpoints;
		const scanner = this.#scanner;
		this.#patternProbe = patterns;
		this.#types = new TypeSyntax({
			scanner,
			mark: () => {
				const start = checkpoints.length;
				checkpoints.push(edits.length);
				scanner.mark(checkpoints);
				checkpoints.push(start);
			},
			reset: () => {
				checkpoints.pop();
				scanner.rewind(checkpoints);
				edits.rewind(checkpoints.pop());
			},
			commit: () => (checkpoints.length = checkpoints.pop()),
			erase: (start, end, replacement, before) =>
				edits.add(start, end, replacement, before),
			parenFollower: () => patterns.afterParen(scanner, checkpoints, this.#skimMode()),
			skipBrackets: (block) =>
				patterns.skipBrackets(
					scanner,
					block === undefined
						? this.#skimMode()
						: block === "async-arrow-body"
							? SkimMode.await
							: 0,
				),
			rememberReturnType: (start) =>
				(this.#returnTypes ??= new Map()).set(start, this.#cursor()),
			resumeReturnType: (start) => {
				const returns = this.#returnTypes;
				const end = returns?.get(start);
				if (end === undefined || returns === undefined) return false;
				returns.delete(start);
				this.#resumeCursor(end);
				return true;
			},
			reject: (kind, message, start, end) => {
				throw new Rejection(kind, message, start, end, true);
			},
		});
	}

	#runType(result: TypeResult<boolean>): boolean {
		return typeof result === "boolean" ? result : this.#runTypeTask(result);
	}

	#runTypeTask(task: TypeTask<boolean>): boolean {
		let value = false;
		const base = this.#continuations.length;
		const step = this.#typeStep(task, (result) => {
			value = result;
			return Grammar.done;
		});
		if (step !== Grammar.done) this.#drive(step, base);
		return value;
	}

	#typeStep<T extends boolean | void>(
		task: TypeResult<T>,
		resume?: (result: T) => number,
	): number {
		if (!isTypeTask(task)) return resume?.(task) ?? Grammar.done;
		return this.#startType(task, resume);
	}

	#startType<T>(task: TypeTask<T>, resume?: (result: T) => number): number {
		const first = task.next();
		if (first.done) return resume?.(first.value) ?? Grammar.done;
		const next = (exception?: { readonly error: unknown }): number => {
			const result = exception === undefined ? task.next() : task.throw(exception.error);
			if (result.done) return resume?.(result.value) ?? Grammar.done;
			return this.#suspendType(result.value, next);
		};
		return this.#suspendType(first.value, next);
	}

	#suspendType(
		expression: ErasedExpression,
		resume: (exception?: { readonly error: unknown }) => number,
	): number {
		(this.#suspendedTypes ??= []).push({
			expression,
			resume,
			restore: undefined,
			key: 0,
		});
		return Grammar.erasedExpression;
	}

	#startErasedExpression(): number {
		const suspended = this.#suspendedTypes!.at(-1)!;
		const scanner = this.#scanner;
		const strict = this.#strict;
		const receiver = this.#receiverDepth;
		const patterns = this.#skimMode() === 0 ? this.#patternProbe : undefined;
		const newTarget =
			receiver !== 0 ||
			this.#open[receiver]!.initializer !== Initializer.none ||
			this.#commonJS ||
			this.#eval?.newTarget === true ||
			this.#erasedNewTarget;
		const key =
			scanner.tokenStart * 16 +
			ERASED_GRAMMAR[suspended.expression] +
			(strict ? 4 : 0) +
			(newTarget ? 8 : 0);
		const known = this.#erasedEnds?.get(key);
		if (known !== undefined) {
			this.#suspendedTypes?.pop();
			this.#resumeCursor(known);
			return suspended.resume();
		}
		suspended.key = key;
		suspended.restore = this.#enterErasedContext(newTarget, patterns);
		const isAsync = suspended.expression === "async-arrow-body";
		this.#openFunction(
			EMPTY,
			scanner.tokenStart,
			isAsync || suspended.expression === "arrow-body",
			strict,
			isAsync ? BodyFlag.async : 0,
		);
		// The committed parse checks the actual class context for a speculative arrow body.
		this.#current.isMember = true;
		this.#current.classFlags = BodyFlag.derivedConstructor;
		this.#privateNames = new PrivateNames(this.#names);
		this.#privateNames.open();
		this.#continuations.push(Grammar.endErasedExpression);
		return suspended.expression === "heritage"
			? ExpressionMode.heritage
			: ExpressionMode.assignment;
	}

	#endErasedExpression(): number {
		const suspended = this.#suspendedTypes!.pop()!;
		// A lookahead can visit the same erased expression again during the committed parse.
		(this.#erasedEnds ??= new Map()).set(suspended.key, this.#cursor());
		suspended.restore!();
		return suspended.resume();
	}

	#cursor(): ParseCursor {
		const { pos, token, tokenStart, previousEnd, flags, name, lineStarts } =
			this.#scanner;
		return {
			pos,
			token,
			tokenStart,
			previousEnd,
			flags,
			name,
			lineEnd: lineStarts.last(),
		};
	}

	#resumeCursor(end: ParseCursor): void {
		const scanner = this.#scanner;
		const lastLine = scanner.lineStarts.last();
		if (lastLine < end.lineEnd) {
			const lines = (this.#physicalLines ??= Array.from(
				scanner.text.matchAll(/\r\n|[\r\n\u2028\u2029]/g),
				(match) => match.index + match[0].length,
			));
			let low = 0;
			let high = lines.length;
			while (low < high) {
				const middle = (low + high) >>> 1;
				if (lines[middle]! <= lastLine) low = middle + 1;
				else high = middle;
			}
			for (let at = low; at < lines.length && lines[at]! <= end.lineEnd; at++)
				scanner.lineStarts.push(lines[at]!);
		}
		scanner.pos = end.pos;
		scanner.token = end.token;
		scanner.tokenStart = end.tokenStart;
		scanner.previousEnd = end.previousEnd;
		scanner.flags = end.flags;
		scanner.name = end.name;
	}

	#unwindErasedExpression(error: unknown): number {
		for (;;) {
			const suspended = this.#suspendedTypes?.pop();
			if (suspended === undefined) throw error;
			suspended.restore?.();
			try {
				return suspended.resume({ error });
			} catch (next) {
				error = next;
			}
		}
	}

	/** Erased code uses the same expression driver without publishing runtime records. */
	#enterErasedContext(
		newTarget: boolean,
		patterns: PatternProbe | undefined,
	): () => void {
		const frameBase = this.#continuations.length;
		const operatorBase = this.#waiting.length;
		const checkpointBase = this.#checkpoints.length;
		const work = this.#work;
		const types = this.#types;
		const typeEdits = this.#typeEdits;
		const binder = this.#binder;
		const open = this.#open;
		const functionDepth = this.#functionDepth;
		const current = this.#current;
		const patternProbe = this.#patternProbe;
		const shape = this.#shape;
		const closedFunction = this.#closedFunction;
		const formalCount = this.#formalCount;
		const arrowStart = this.#arrowStart;
		const arrowToken = this.#arrowToken;
		const arrowName = this.#arrowName;
		const arrowEnd = this.#arrowEnd;
		const arrowFrom = this.#arrowFrom;
		const arrowKind = this.#arrowKind;
		const methodMode = this.#methodMode;
		const classes = this.#classes;
		const staticBlocks = this.#staticBlocks;
		const declarationBindings = this.#declarationBindings;
		const patternNames = this.#patternNames;
		const iterationNames = this.#iterationNames;
		const labelGroups = this.#labelGroups;
		const depth = this.#depth;
		const erasedNewTarget = this.#erasedNewTarget;
		const headDepth = this.#headDepth;
		const privateNames = this.#privateNames;
		const superAt = this.#superAt;
		const expressionStatementAt = this.#expressionStatementAt;
		const requireName = this.#requireName;
		const moduleName = this.#moduleName;
		const receiverSpelling = this.#receiverSpelling;
		const start = this.#start;
		const end = this.#end;
		const name = this.#name;
		const escapedName = this.#escapedName;
		const readAt = this.#readAt;
		const storeAt = this.#storeAt;
		const dotAt = this.#dotAt;
		const operatorAt = this.#operatorAt;
		const functions = this.#functions;
		const commonJS = this.#commonJS;
		const runtimeImports = this.#runtimeImports;
		const aliases = this.#aliases;
		const exportDeclaration = this.#exportDeclaration;
		const dynamicImports = this.#dynamicImports;
		const moduleDeclarators = this.#moduleDeclarators;
		const repeatedVariables = this.#repeatedVariables;
		const enumSyntax = this.#enumSyntax;
		const embedCalls = this.#embedCalls;
		const importMeta = this.#importMeta;
		const templateSites = this.#templateSites;
		const resident = this.#resident;
		const statementBoundaries = this.#statementBoundaries;
		const lockedWriteSites = this.#lockedWriteSites;
		const statementListAt = this.#statementListAt;
		const found = this.#found;
		const evalContext = this.#eval;
		const directEval = this.#directEval;
		const isDynamic = this.#isDynamic;
		const completes = this.#completes;
		const isDynamicFunction = this.#isDynamicFunction;
		const shared = this.#shared;
		this.#work = undefined;
		this.#types = undefined;
		this.#typeEdits = undefined;
		this.#binder = new Binder();
		this.#open = [];
		this.#functionDepth = 0;
		this.#shape = Shape.value;
		this.#closedFunction = undefined;
		this.#formalCount = 0;
		this.#arrowStart = 0;
		this.#arrowToken = undefined;
		this.#arrowName = 0;
		this.#arrowEnd = 0;
		this.#arrowFrom = 0;
		this.#arrowKind = 0;
		this.#methodMode = 0;
		this.#classes = undefined;
		this.#staticBlocks = undefined;
		this.#declarationBindings = undefined;
		this.#patternNames = undefined;
		this.#iterationNames = undefined;
		this.#labelGroups = undefined;
		this.#depth = 0;
		this.#erasedNewTarget = newTarget;
		this.#headDepth = NO_HEAD;
		this.#privateNames = undefined;
		this.#superAt = 0;
		this.#expressionStatementAt = -1;
		this.#requireName = NO_NAME;
		this.#moduleName = NO_NAME;
		this.#receiverSpelling = undefined;
		this.#start = 0;
		this.#end = 0;
		this.#name = 0;
		this.#escapedName = false;
		this.#readAt = 0;
		this.#storeAt = 0;
		this.#dotAt = 0;
		this.#operatorAt = 0;
		this.#functions = [];
		this.#commonJS = false;
		this.#runtimeImports = false;
		this.#aliases = undefined;
		this.#exportDeclaration = false;
		this.#dynamicImports = undefined;
		this.#moduleDeclarators = undefined;
		this.#repeatedVariables = undefined;
		this.#enumSyntax = undefined;
		this.#embedCalls = undefined;
		this.#importMeta = undefined;
		this.#templateSites = undefined;
		this.#resident = undefined;
		this.#statementBoundaries = undefined;
		this.#lockedWriteSites = undefined;
		this.#statementListAt = -1;
		this.#found = undefined;
		this.#eval = undefined;
		this.#directEval = false;
		this.#isDynamic = false;
		this.#completes = false;
		this.#isDynamicFunction = false;
		this.#shared = this.#module ? undefined : new SharedNames();
		this.#enter(new OpenFunction(this.#names));
		this.#open.push(this.#current);
		// Nobody asks this one whether it guessed, so it may not.
		this.#openTypeSyntax(patterns ?? new PatternProbe(true, true));
		return () => {
			this.#continuations.length = frameBase;
			this.#waiting.length = operatorBase;
			this.#checkpoints.length = checkpointBase;
			this.#work = work;
			this.#types = types;
			this.#typeEdits = typeEdits;
			this.#binder = binder;
			this.#open = open;
			this.#functionDepth = functionDepth;
			this.#enter(current);
			this.#patternProbe = patternProbe;
			this.#shape = shape;
			this.#closedFunction = closedFunction;
			this.#formalCount = formalCount;
			this.#arrowStart = arrowStart;
			this.#arrowToken = arrowToken;
			this.#arrowName = arrowName;
			this.#arrowEnd = arrowEnd;
			this.#arrowFrom = arrowFrom;
			this.#arrowKind = arrowKind;
			this.#methodMode = methodMode;
			this.#classes = classes;
			this.#staticBlocks = staticBlocks;
			this.#declarationBindings = declarationBindings;
			this.#patternNames = patternNames;
			this.#iterationNames = iterationNames;
			this.#labelGroups = labelGroups;
			this.#depth = depth;
			this.#erasedNewTarget = erasedNewTarget;
			this.#headDepth = headDepth;
			this.#privateNames = privateNames;
			this.#superAt = superAt;
			this.#expressionStatementAt = expressionStatementAt;
			this.#requireName = requireName;
			this.#moduleName = moduleName;
			this.#receiverSpelling = receiverSpelling;
			this.#start = start;
			this.#end = end;
			this.#name = name;
			this.#escapedName = escapedName;
			this.#readAt = readAt;
			this.#storeAt = storeAt;
			this.#dotAt = dotAt;
			this.#operatorAt = operatorAt;
			this.#functions = functions;
			this.#commonJS = commonJS;
			this.#runtimeImports = runtimeImports;
			this.#aliases = aliases;
			this.#exportDeclaration = exportDeclaration;
			this.#dynamicImports = dynamicImports;
			this.#moduleDeclarators = moduleDeclarators;
			this.#repeatedVariables = repeatedVariables;
			this.#enumSyntax = enumSyntax;
			this.#embedCalls = embedCalls;
			this.#importMeta = importMeta;
			this.#templateSites = templateSites;
			this.#resident = resident;
			this.#statementBoundaries = statementBoundaries;
			this.#lockedWriteSites = lockedWriteSites;
			this.#statementListAt = statementListAt;
			this.#found = found;
			this.#eval = evalContext;
			this.#directEval = directEval;
			this.#isDynamic = isDynamic;
			this.#completes = completes;
			this.#isDynamicFunction = isDynamicFunction;
			this.#shared = shared;
		};
	}

	get #strict(): boolean {
		return this.#current.strict;
	}

	program(): ParsedProgram {
		const scanner = this.#scanner;
		const wrapper = this.#commonJS ? this.#names.intern(COMMONJS_WRAPPER) : EMPTY;
		this.#openFunction(wrapper, 0, false, this.#strictProgram);
		let parameters = 0;
		if (this.#commonJS)
			for (const name of Object.keys(CommonJSParameter)) {
				this.#parameter(Token.Identifier, this.#names.intern(name), 0, 0);
				parameters++;
			}
		if (this.#module) this.#current.kind = BodyFlag.async;
		scanner.scan();
		if (this.#shared !== undefined)
			this.#writer.emit(HirOp.DeclareScript, 0, scanner.tokenStart);
		this.#openResources(scanner.tokenStart);
		const statements: Array<ModuleStatement> = [];
		const directives: Array<number> = [];
		for (;;) {
			const start = scanner.tokenStart;
			if (
				(this.#mayEraseDeclaration() && this.#runType(this.#skipTypeDeclaration(true))) ||
				this.#skipTypeModulePrologue()
			) {
				this.#advanceErasedStatement(start);
				continue;
			}
			if (!this.#at(Token.StringLiteral)) break;
			const { tokenEnd } = scanner;
			const from = this.#writer.length;
			this.#binder.startStatement(this.#writer, start);
			const directive = this.#directive();
			statements.push({
				kind: "statement",
				start,
				end: scanner.previousEnd,
				from,
				to: this.#writer.length,
				exported: false,
			});
			if (this.#statementBoundaries !== undefined) this.#recordStatement(-1, start, from);
			if (!directive) break;
			directives.push(this.#names.intern(scanner.text.slice(start + 1, tokenEnd - 1)));
		}
		if (this.#strict && this.#current.sloppyOnly) throw this.#current.sloppyOnly;
		if (this.#eval !== undefined && this.#strict) this.#shared = undefined;
		this.#binder.sharesVariables = this.#shared !== undefined;
		this.#binder.makesAllFirst = this.#eval !== undefined;
		while (!this.#at(Token.EndOfFile)) {
			if (!this.#mayEraseDeclaration() || !this.#runType(this.#skipTypeDeclaration()))
				this.#moduleItem(statements);
		}
		this.#closeResources();
		const { writer, functions = NO_FUNCTIONS, strict, suspends } = this.#current;
		const entry = statements[0]?.start ?? 0;
		const end = scanner.tokenEnd;
		let body: FunctionHir["body"];
		if (this.#commonJS) {
			this.#current.entry = entry;
			body = this.#closeFunction(parameters, end).body;
		} else {
			this.#binder.closeFunction(writer, NO_NAME, 0);
			body = writer.seal({
				flags:
					(strict ? BodyFlag.strict : 0) |
					(suspends ? BodyFlag.async : 0) |
					(this.#current.spreadArguments ? BodyFlag.spreadArguments : 0) |
					(this.#current.chainedMethod ? BodyFlag.chainedMethod : 0) |
					(this.#current.arrayMethods ? BodyFlag.arrayMethods : 0) |
					(this.#current.hasResources ? BodyFlag.resources : 0) |
					this.#current.classFlags,
				parameters: 0,
				entry,
				end,
				functions: functions.length,
			});
			this.#sealStatementBoundaries(body, this.#current.statementBoundaries);
			this.#sealWriteSites(body, this.#current.lockedWriteSites);
		}
		const reader = new BodyReader(body, this.#names);
		if (this.#moduleSyntax.exportsLocals || statements.some(isExportedClass))
			this.#checkExports(reader, statements);
		if (this.#eval?.isInitializer) this.#rejectArguments(reader);
		const templateSites = this.#templateSites?.sort(
			(a, b) => a.position - b.position || b.quasi - a.quasi,
		);
		const meta = this.#importMeta;
		const laterSite =
			meta === undefined
				? undefined
				: templateSites?.findIndex(({ position }) => position > meta);
		return {
			names: this.#names,
			functions: this.#functions,
			typeEdits: this.#typeEdits,
			templateSites,
			statementBoundaries: this.#statementBoundaries,
			lockedWriteSites: this.#lockedWriteSites,
			program: {
				body,
				functions,
				statements,
				directives,
				links: this.#moduleSyntax.links,
				declarators: this.#moduleDeclarators,
				repeatedVariables: this.#repeatedVariables,
				enumSyntax: this.#enumSyntax,
				lineStarts: scanner.lineStarts.copy(),
				dynamicImports: this.#dynamicImports,
				importMeta: meta,
				importMetaSiteIndex:
					meta === undefined
						? undefined
						: laterSite === undefined || laterSite < 0
							? (templateSites?.length ?? 0)
							: laterSite,
				templates: templateSites?.map(({ quasi }) => quasi),
				topLevelAwait: suspends ? true : undefined,
				loaderSyntax: (this.#current.context & Context.loader) !== 0 ? true : undefined,
				embedCalls: this.#embedCalls && [...this.#embedCalls],
				capturedSlots: this.#binder.capturedSlots,
				shared: this.#shared?.declarations,
			},
		};
	}

	/** Rejects an export of something that the module doesn't declare. A class exports itself here. */
	#checkExports(reader: BodyReader, statements: ReadonlyArray<ModuleStatement>): void {
		const locals = new Set<number>();
		let statement = 0;
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			if (!reader.isOwnLocal(slot)) continue;
			const name = reader.tableName(reader.localName(slot));
			locals.add(name);
			const start = reader.localPosition(slot);
			while (statements[statement] && statements[statement]!.end <= start) statement++;
			const item = statements[statement];
			if (item !== undefined && isExportedClass(item) && item.start <= start) {
				const binding = { name, start, end: start + this.#names.text(name).length };
				this.#moduleSyntax.exportName(binding, binding);
			}
		}
		this.#moduleSyntax.finish(locals);
	}

	/** An initializer has no `arguments`, also not in the arrow functions of its direct `eval`. */
	#rejectArguments(reader: BodyReader): void {
		for (let slot = 0; slot < reader.header(Header.outers); slot++) {
			if (reader.bindingName(~slot) !== "arguments") continue;
			const start = reader.outerPosition(slot);
			throw new Rejection(
				"syntax",
				"'arguments' is not allowed in a class initializer",
				start,
				start + "arguments".length,
			);
		}
	}

	#mayEraseDeclaration(): boolean {
		if (this.#types === undefined) return false;
		switch (this.#scanner.token) {
			case Token.Type:
			case Token.Interface:
			case Token.Namespace:
			case Token.Module:
			case Token.Declare:
			case Token.Const:
			case Token.Enum:
			case Token.Function:
			case Token.Async:
			case Token.At:
				return true;
			default:
				return false;
		}
	}

	#skipTypeDeclaration(prologue = false): TypeResult<boolean> {
		const types = this.#types!;
		if (this.#at(Token.At)) types.rejectRuntimeSyntax();
		return this.#at(Token.Function) || this.#at(Token.Async)
			? types.tryFunctionOverload()
			: types.tryDeclaration(prologue);
	}

	#typeModuleHooks(): ModuleErasures | undefined {
		const types = this.#types;
		if (types === undefined) return undefined;
		return (this.#moduleErasures ??= {
			tryTypeSpecifier: (importing) => types.tryTypeSpecifier(importing),
			tryImportDeclaration: (start, prologue) =>
				types.tryImportDeclaration(start, prologue),
			tryExportDeclaration: (start, isDefault, prologue) =>
				this.#runType(types.tryExportDeclaration(start, isDefault, prologue)),
		});
	}

	#skipTypeModulePrologue(): boolean {
		if (this.#types === undefined) return false;
		const scanner = this.#scanner;
		const { token, tokenStart: start } = scanner;
		const importing = token === Token.Import && this.#moduleSyntax.staticImport();
		if (!importing && token !== Token.Export) return false;
		const types = this.#typeModuleHooks()!;
		const mark = this.#checkpoints.length;
		scanner.mark(this.#checkpoints);
		this.#keyword();
		const erased = importing
			? types.tryImportDeclaration(start, true)
			: types.tryExportDeclaration(start, this.#accept(Token.Default), true);
		if (erased) this.#checkpoints.length = mark;
		else scanner.rewind(this.#checkpoints);
		return erased;
	}

	/** Has a scope start after the types from `start` on, unless a semicolon is left of those. */
	#advanceErasedStatement(start: number): void {
		const { tokenStart: next, previousEnd } = this.#scanner;
		if (!this.#typeEdits!.erases(start, previousEnd)) return;
		if (this.#current.entry === start) this.#current.entry = next;
		const scopes = this.#current.resourceScopes;
		if (scopes.length > 0 && scopes.last(2) === start)
			scopes.values[scopes.length - 2] = next;
	}

	#moduleItem(statements: Array<ModuleStatement>): void {
		const scanner = this.#scanner;
		const syntax = this.#moduleSyntax;
		const { tokenStart: itemStart, tokenEnd: itemEnd } = scanner;
		let exported = false;
		let defaultExport = false;
		let defaultName = NO_NAME;
		if (this.#at(Token.Import) && syntax.staticImport()) {
			this.#keyword();
			const types = this.#typeModuleHooks();
			if (types?.tryImportDeclaration(itemStart)) return;
			if (!this.#module)
				throw new Rejection(
					"syntax",
					"Cannot use import statement outside a module",
					itemStart,
					itemEnd,
				);
			const item = syntax.readImport(itemStart, types);
			if (
				item.request.specifier === EMBED_SOURCE_MODULE &&
				this.#embedCalls === undefined
			) {
				// A function that the module declares has a body of its own.
				if (this.#writer.length > 0 || this.#functions.length > 0)
					throw new LateEmbedImport();
				this.#embedCalls = new Map();
				this.#current.context |= Context.embeds;
			}
			for (const {
				local: { name, start, end },
			} of item.bindings) {
				const slot = this.#writer.local(name, LocalKind.const, start);
				if (this.#binder.declare(name, slot)) throw this.#redeclared(name, start, end);
			}
			syntax.links.push(item);
			this.#semicolon();
			return;
		}
		if (this.#at(Token.Export)) {
			this.#keyword();
			exported = true;
			const types = this.#typeModuleHooks();
			if (this.#at(Token.Default)) {
				const { tokenStart: start, tokenEnd: end } = scanner;
				defaultName = scanner.name;
				this.#keyword();
				if (types?.tryExportDeclaration(itemStart, true)) return;
				if (!this.#module)
					throw new Rejection("syntax", "Unexpected token 'export'", itemStart, itemEnd);
				syntax.exportName({ name: defaultName, start, end }, undefined);
				defaultExport = true;
			} else {
				if (types?.tryExportDeclaration(itemStart, false)) return;
				if (!this.#module)
					throw new Rejection("syntax", "Unexpected token 'export'", itemStart, itemEnd);
				if (this.#at(Token.Asterisk) || this.#at(Token.OpenBrace)) {
					syntax.links.push(syntax.readExportList(itemStart, types));
					this.#semicolon();
					return;
				}
			}
		}
		if (
			!this.#commonJS &&
			this.#eval === undefined &&
			(this.#at(Token.Function) || (this.#at(Token.Async) && syntax.asyncFunction()))
		) {
			const from = this.#writer.length;
			this.#topLevelFunction(exported, defaultName);
			if (this.#statementBoundaries !== undefined)
				this.#recordStatement(-1, itemStart, from);
			return;
		}
		this.#types?.tryAbstractClass();
		const { token, tokenStart: start } = scanner;
		const resource = this.#resourceOp();
		const classDeclaration =
			token === Token.Class && (!defaultExport || this.#namesClass());
		if (resource === HirOp.AwaitUsing && this.#module) this.#current.suspends = true;
		const declaration =
			token === Token.Const ||
			token === Token.Var ||
			token === Token.Class ||
			resource !== undefined ||
			(token === Token.Let && this.#startsDeclaration());
		if (exported && !defaultExport && (!declaration || resource !== undefined))
			throw this.#unexpected();
		const from = this.#writer.length;
		this.#binder.startStatement(this.#writer, start);
		if (defaultExport && classDeclaration) this.#classDeclaration();
		else if (defaultExport) {
			const name = this.#names.intern(DEFAULT_LOCAL);
			const slot = this.#writer.local(name, LocalKind.const, start);
			const isClass = token === Token.Class;
			if (isClass) this.#classExpression();
			else this.#assignment();
			(this.#moduleDeclarators ??= []).push({
				slot,
				start: itemStart,
				end: scanner.previousEnd,
				from,
				to: this.#writer.length,
			});
			if (!isClass) this.#semicolon();
			this.#initialize(slot, name, start);
		} else {
			this.#exportDeclaration = exported && !classDeclaration;
			this.#statement();
			this.#exportDeclaration = false;
		}
		statements.push({
			kind: defaultExport ? "default" : declaration ? "declaration" : "statement",
			start: defaultExport && !classDeclaration ? itemStart : start,
			end: scanner.previousEnd,
			from,
			to: this.#writer.length,
			exported,
			classDeclaration: classDeclaration ? true : undefined,
		});
		if (this.#statementBoundaries !== undefined)
			this.#recordStatement(-1, itemStart, from);
	}

	#topLevelFunction(exported: boolean, defaultName: number): void {
		const base = this.#continuations.length;
		this.#drive(this.#startTopLevelFunction(exported, defaultName), base);
	}

	#startTopLevelFunction(exported: boolean, defaultName: number): number {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		const kind = this.#functionKeyword();
		const { token, tokenStart: nameStart, tokenEnd: nameEnd } = scanner;
		const anonymous =
			defaultName !== NO_NAME &&
			(this.#at(Token.OpenParen) ||
				(this.#types !== undefined && this.#at(Token.LessThan)));
		const name = anonymous ? this.#names.intern(DEFAULT_LOCAL) : this.#bindingName();
		if (this.#module) {
			const slot = this.#writer.local(name, LocalKind.function, nameStart);
			if (this.#binder.declare(name, slot))
				throw this.#redeclared(name, nameStart, nameEnd);
		} else this.#declare(LocalKind.function, name, nameStart, nameEnd);
		if (exported && defaultName === NO_NAME) {
			const binding = { name, start: nameStart, end: nameEnd };
			this.#moduleSyntax.exportName(binding, binding);
		}
		const written = this.#reuse(name, start, Role.declaration, kind);
		const exportedAs = exported
			? defaultName === NO_NAME
				? name
				: defaultName
			: NO_NAME;
		if (written === undefined) {
			this.#openFunction(name, start, false, undefined, kind);
			if (!anonymous) this.#checkName(token, name, nameStart, nameEnd);
			this.#continuations.push(start, exportedAs, Grammar.endTopLevelFunction);
			return this.#startRestOfFunction(start, NO_NAME);
		}
		return this.#endTopLevelFunction(written, start, exportedAs);
	}

	#endTopLevelFunction(written: FunctionHir, start: number, exportedAs: number): number {
		const { body, functions, context } = written;
		this.#functions.push({
			start,
			end: this.#scanner.previousEnd,
			body,
			functions,
			context,
			exportedAs: exportedAs === NO_NAME ? undefined : exportedAs,
		});
		return Grammar.done;
	}

	/** Takes the words that start a function. Returns its `kind`. */
	#functionKeyword(): number {
		const isAsync = this.#accept(Token.Async);
		this.#keyword();
		const isGenerator = this.#accept(Token.Asterisk);
		return (isAsync ? BodyFlag.async : 0) | (isGenerator ? BodyFlag.generator : 0);
	}

	/** Takes a declaration of a function in another one. */
	#functionDeclaration(): number {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		const kind = this.#functionKeyword();
		const { token, name, tokenStart: nameStart, tokenEnd: nameEnd } = scanner;
		this.#bindingName();
		const isPlain = !this.#strict && kind === 0;
		let local = name;
		let slot = this.#declare(LocalKind.function, name, nameStart, nameEnd, isPlain);
		if (slot === SHARED) {
			// It is made here all the same, for which no use of its name may find the local.
			local = this.#names.intern(`<shared> ${this.#names.text(name)}`);
			slot = this.#declareLocal(LocalKind.function, local, nameStart, nameEnd);
			this.#writer.hideName(local);
		}
		this.#enterNesting(FUNCTION_LEVELS);
		const written = this.#reuse(name, start, Role.declaration, kind);
		if (written === undefined) {
			this.#openFunction(name, start, false, undefined, kind);
			this.#checkName(token, name, nameStart, nameEnd);
			this.#continuations.push(start, slot, local, nameStart);
			this.#continuations.push(Number(isPlain), Grammar.endFunctionDeclaration);
			return this.#startRestOfFunction(start, NO_NAME);
		}
		return this.#endFunctionDeclaration(written, start, slot, local, nameStart, isPlain);
	}

	#endFunctionDeclaration(
		written: FunctionHir,
		start: number,
		slot: number,
		local: number,
		nameStart: number,
		isPlain: boolean,
	): number {
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
		this.#writer.emit(HirOp.DeclareFunction, slot, start);
		this.#binder.declareFunction(this.#writer, local, nameStart, isPlain);
		if (local === ARGUMENTS && this.#replacesArguments()) this.#binder.makeFirst(local);
		return Grammar.done;
	}

	/** Whether a function declared here has the place of the object that a call makes first. */
	#replacesArguments(): boolean {
		return (
			!this.#current.isArrow &&
			!this.#binder.isInBlock &&
			(this.#functionDepth > 1 || this.#commonJS) &&
			(this.#current.parameterFlags & BodyFlag.parameterDefaults) === 0
		);
	}

	#functionExpression(): number {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		const kind = this.#functionKeyword();
		const { name } = scanner;
		const hasName =
			!this.#at(Token.OpenParen) &&
			!(this.#types !== undefined && this.#at(Token.LessThan));
		this.#enterNesting(FUNCTION_LEVELS);
		const ownName = hasName ? name : EMPTY;
		const role = hasName ? Role.named : Role.declaration;
		const written = this.#reuse(ownName, start, role, kind);
		if (written === undefined) {
			this.#openFunction(ownName, start, false, undefined, kind);
			if (hasName) this.#bindingName();
			// The text around the parameters and the body puts it right after the first parenthesis.
			const bindsName = hasName && !(this.#isDynamicFunction && start === 1);
			this.#continuations.push(start, Grammar.endFunctionExpression);
			return this.#startRestOfFunction(start, bindsName ? name : NO_NAME);
		}
		return this.#endFunctionExpression(written, start);
	}

	#endFunctionExpression(written: FunctionHir, start: number): number {
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
		this.#start = start;
		this.#end = this.#scanner.previousEnd;
		this.#shape = Shape.value;
		return Grammar.done;
	}

	/**
	 * Has an arrow function be read, from the type parameters or `(` at the current token on. For
	 * one without parentheses the caller has taken its parameter: `name`, the `token` that is from
	 * `from` to `end`.
	 */
	#queueArrow(
		start: number,
		token?: Token,
		name = NO_NAME,
		end = 0,
		from = start,
		kind = 0,
	): number {
		this.#arrowStart = start;
		this.#arrowToken = token;
		this.#arrowName = name;
		this.#arrowEnd = end;
		this.#arrowFrom = from;
		this.#arrowKind = kind;
		return this.#suspend(ExpressionResume.operand, Grammar.arrow);
	}

	#asyncTypedIdentifier(): number {
		const { probe, start, name } = this.#typedAsync!;
		this.#typedAsync = undefined;
		return this.#typeStep(probe, (arrow) => {
			if (arrow) {
				this.#queueArrow(start, undefined, NO_NAME, 0, start, BodyFlag.async);
				return Grammar.arrow;
			}
			this.#name = name;
			this.#escapedName = false;
			this.#use(HirOp.ReadBinding, name, start);
			this.#shape = Shape.name;
			return Grammar.done;
		});
	}

	#arrow(): number {
		const start = this.#arrowStart;
		const token = this.#arrowToken;
		const kind = this.#arrowKind;
		const isInHead = this.#headDepth === this.#depth;
		this.#enterNesting(FUNCTION_LEVELS);
		const same = this.#reuse(EMPTY, start, Role.arrow, kind | BodyFlag.arrow);
		if (same !== undefined) return this.#endArrow(same, start);
		this.#openFunction(EMPTY, start, true, undefined, kind);
		this.#current.inParameters = true;
		if (token === undefined) {
			this.#continuations.push(start, Number(isInHead), Grammar.arrowHead);
			return this.#types !== undefined && this.#at(Token.LessThan)
				? this.#typedFormals(this.#types)
				: this.#startFormals((kind & BodyFlag.async) === 0 ? start : undefined);
		}
		this.#parameter(token, this.#arrowName, this.#arrowFrom, this.#arrowEnd);
		return this.#arrowBody(start, isInHead, 1);
	}

	#typedFormals(types: TypeSyntax): number {
		const { tokenStart } = this.#scanner;
		return this.#typeStep(types.arrowTypeParameters(), (isMoved) =>
			this.#startFormals(isMoved ? tokenStart : undefined),
		);
	}

	#typedArrowBody(
		types: TypeSyntax,
		start: number,
		isInHead: boolean,
		parameters: number,
	): number {
		return this.#typeStep(types.arrowReturn(this.#scanner.previousEnd - 1), () =>
			this.#arrowBody(start, isInHead, parameters),
		);
	}

	#arrowBody(start: number, isInHead: boolean, parameters: number): number {
		const scanner = this.#scanner;
		this.#current.inParameters = false;
		this.#expect(Token.EqualsGreaterThan);
		this.#beginFunctionBody();
		this.#binder.enterScope(this.#writer, scanner.tokenStart);
		const hasParameterPrologue = this.#current.parameterFlags !== 0;
		if (this.#accept(Token.OpenBrace)) {
			this.#current.context |= Context.braces;
			this.#continuations.push(
				start,
				parameters,
				Number(hasParameterPrologue),
				Grammar.arrowBlock,
			);
			return this.#startFunctionList(start);
		}
		// The body is still in the head of a `for`, where it can't have an `in`.
		const headDepth = this.#headDepth;
		if (isInHead) this.#headDepth = this.#depth;
		this.#continuations.push(start, parameters, Number(hasParameterPrologue), headDepth);
		this.#continuations.push(Grammar.arrowValue);
		return ExpressionMode.assignment;
	}

	#endArrow(written: FunctionHir, start: number): number {
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
		this.#start = start;
		this.#end = this.#scanner.previousEnd;
		this.#shape = Shape.arrow;
		return Grammar.done;
	}

	/**
	 * Where V8 reports the entry of an arrow function that has the expression just read, of
	 * `shape`, for its body: at the operator that makes its value. A chain of one operator is
	 * one operation to V8, which it has at the start.
	 */
	#expressionEntry(shape: Shape): number {
		if (shape === Shape.named || shape === Shape.special) return this.#dotAt;
		if (shape === Shape.element) return this.#lastPosition();
		if (shape !== Shape.value) return this.#start;
		const writer = this.#writer;
		const last = writer.length - 1;
		const op = writer.op(last);
		switch (op) {
			case HirOp.EndLogical: {
				// The operation that starts the right operand is right after the left one.
				const start = writer.startOf(last - 1) - 1;
				const isChain =
					writer.op(start - 1) === HirOp.EndLogical &&
					writer.operand(start - 1) === 0 &&
					writer.op(writer.startOf(start - 2) - 1) === writer.op(start);
				return isChain ? this.#start : this.#operatorAt;
			}
			case HirOp.WriteBinding:
			case HirOp.SetBinding:
			case HirOp.SetNamed:
			case HirOp.SetElement:
				return writer.op(last - 1) === HirOp.PrefixUpdate
					? this.#start
					: this.#operatorAt;
			case HirOp.EndPattern:
			case HirOp.EndCallAssignment:
				return this.#operatorAt;
			default: {
				const { pops, symbol } = OPERATIONS[op]!;
				if (symbol === undefined || pops !== 2) return this.#start;
				const before = OPERATIONS[writer.op(writer.startOf(last - 1) - 1)]!;
				// `#name in value` has an operation of its own, but the operator is the same.
				const isChain = before.pops === 2 && before.symbol === symbol;
				return isChain ? this.#start : this.#lastPosition();
			}
		}
	}

	/** The `Context` bits for what a function here takes from the code around it. */
	#surroundings(isArrow: boolean, strict: boolean): number {
		const context =
			(Math.min(this.#depth, 0x7fff_ffff >>> DEPTH_SHIFT) << DEPTH_SHIFT) |
			(strict ? Context.strict : 0) |
			(this.#embedCalls === undefined ? 0 : Context.embeds) |
			(this.#isDynamic ? Context.dynamic : 0);
		// An erased expression is parsed on its own, so no function is open around its arrow function.
		if (!isArrow || this.#functionDepth === 0) return context;
		const { classFlags, initializer, isMember } = this.#open[this.#receiverDepth]!;
		return (
			context |
			(this.#isIn(BodyFlag.async) || this.#isInStaticBlock ? Context.await : 0) |
			(this.#isIn(BodyFlag.generator) ? Context.yield : 0) |
			(initializer !== Initializer.none
				? Context.initializer
				: (isMember ? Context.member : 0) |
					((classFlags & BodyFlag.derivedConstructor) !== 0 ? Context.derived : 0))
		);
	}

	/**
	 * Takes the function from `start` on over from the version before and goes on after it, if
	 * nothing can have given it another HIR. The function that opens next is what was found
	 * otherwise. `kind` has the `BodyFlag` bits for what is in front of the function.
	 */
	#reuse(
		name: number,
		start: number,
		role: Role,
		kind: number,
		strict = this.#strict,
	): FunctionHir | undefined {
		const resident = this.#resident;
		if (resident === undefined) return undefined;
		const found = (this.#found = resident.find(this.#current.before, name, role, start));
		if (found === undefined) return undefined;
		const context = this.#surroundings(role === Role.arrow, strict);
		if (!resident.isSame(found, start, context, kind)) return undefined;
		const { written } = found;
		// A persisted body may predate the request for syntax boundaries.
		if (this.#statementBoundaries !== undefined && !residentBoundaries?.has(written.body))
			return undefined;
		if (this.#lockedWriteSites !== undefined && !residentWriteSites?.has(written.body))
			return undefined;
		if (
			this.#privateNames?.isOpen === true &&
			// An `eval` in it sees the private names of the classes around it.
			(written.body[Header.flags]! & BodyFlag.containsDirectEval) !== 0
		)
			return undefined;
		if ((written.context! & Context.privateNames) !== 0) {
			this.#privateNames ??= new PrivateNames(this.#names, this.#eval?.privateNames);
			resident.usePrivateNames(written, start, this.#privateNames, this.#writer);
		}
		this.#found = undefined;
		const scanner = this.#scanner;
		scanner.skipTo(start + written.body[Header.length]!, resident.take(found, start));
		scanner.scan();
		const sites = resident.sites(found, start);
		if (sites !== undefined) {
			for (const site of sites.templates) (this.#templateSites ??= []).push(site);
			for (const site of sites.dynamicImports) (this.#dynamicImports ??= []).push(site);
			for (const [position, span] of sites.embedCalls)
				this.#embedCalls!.set(position, span);
			this.#importMeta ??= sites.importMeta;
		}
		if (this.#typeEdits !== undefined) resident.retype(found, start, this.#typeEdits);
		if (this.#statementBoundaries !== undefined || this.#lockedWriteSites !== undefined)
			this.#recallSourceFacts(written);
		this.#binder.recall(new BodyReader(written.body, this.#names), start);
		this.#passOn(written);
		return written;
	}

	/** Has the current function know what `written` in it says of the code around that. */
	#passOn({ body, context = 0 }: FunctionHir): void {
		const current = this.#current;
		const flags = body[Header.flags]!;
		current.kind |=
			flags &
			(BodyFlag.containsDirectEval | BodyFlag.containsWith | BodyFlag.containsSuper);
		if ((flags & BodyFlag.containsDirectEval) !== 0) this.#binder.markEval();
		current.context |= context & WITHIN;
		if ((flags & BodyFlag.arrow) === 0) return;
		if ((context & Context.receiver) !== 0) {
			// The `this` of a class is no input of the function around it.
			if (current.initializer === Initializer.none) current.usesReceiver = true;
			else current.readsInvocation = true;
		}
		if ((context & Context.arguments) !== 0) current.mentionsArguments = true;
		if ((flags & BodyFlag.readsInvocation) !== 0) current.readsInvocation = true;
	}

	/** Goes on in a function from `start`, whose code is strict if that around it is. */
	#openFunction(
		name: number,
		start: number,
		isArrow: boolean,
		strict = this.#strict,
		kind = 0,
	): void {
		const context = this.#surroundings(isArrow, strict);
		const depth = this.#functionDepth++;
		this.#enter(this.#open[depth] ?? this.#addFunction());
		this.#current.begin(name, start, isArrow, strict, kind);
		this.#current.context = context;
		this.#current.before = this.#found;
		this.#current.typeEdits = this.#typeEdits?.length ?? 0;
		this.#found = undefined;
		this.#binder.openFunction(this.#writer, start);
	}

	/** Takes a function, which is open, after its name. `self` is that of an expression. */
	#startRestOfFunction(start: number, self: number): number {
		const types = this.#types;
		if (
			types !== undefined &&
			this.#at(Token.LessThan) &&
			!this.#current.isConstructor &&
			this.#current.accessor === 0
		)
			return this.#openTypeParameters(types, start, self);
		return this.#openFormals(start, self);
	}

	#openTypeParameters(types: TypeSyntax, start: number, self: number): number {
		return this.#typeStep(types.typeParameters(), () => this.#openFormals(start, self));
	}

	#openFormals(start: number, self: number): number {
		const parametersStart = this.#scanner.tokenStart;
		this.#current.inParameters = true;
		this.#continuations.push(start, self, parametersStart, Grammar.functionBody);
		return this.#startFormals();
	}

	#startFunctionBody(start: number, self: number, parametersStart: number): number {
		const parameters = this.#formalCount;
		this.#current.inParameters = false;
		const types = this.#types;
		const typed =
			types !== undefined &&
			this.#at(Token.Colon) &&
			!this.#current.isConstructor &&
			this.#current.accessor !== FieldKind.setter &&
			types.annotation("return");
		return typeof typed === "boolean"
			? this.#openFunctionBody(start, self, parametersStart, parameters)
			: this.#typedFunctionBody(typed, start, self, parametersStart, parameters);
	}

	// A closure has V8 keep what it uses on the heap for each call of the method that it is in, so
	// the ones for a type with an expression in it are in methods of their own.
	#typedFunctionBody(
		type: TypeTask<boolean>,
		start: number,
		self: number,
		parametersStart: number,
		parameters: number,
	): number {
		return this.#typeStep(type, () =>
			this.#openFunctionBody(start, self, parametersStart, parameters),
		);
	}

	#openFunctionBody(
		start: number,
		self: number,
		parametersStart: number,
		parameters: number,
	): number {
		const scanner = this.#scanner;
		this.#beginFunctionBody();
		if ((this.#current.kind & BodyFlag.generator) !== 0)
			this.#writer.emit(HirOp.StartGenerator, 0, scanner.tokenStart);
		this.#binder.enterScope(this.#writer, scanner.tokenStart);
		this.#expect(Token.OpenBrace);
		this.#current.context |= Context.braces;
		this.#continuations.push(start, self, parametersStart, parameters);
		this.#continuations.push(Grammar.endFunction);
		return this.#startFunctionList(parametersStart);
	}

	#endFunction(
		start: number,
		self: number,
		parametersStart: number,
		parameters: number,
	): number {
		const scanner = this.#scanner;
		if (this.#current.parameterFlags !== 0) this.#current.entry = parametersStart;
		this.#closedFunction = this.#closeFunction(parameters, scanner.tokenEnd, self, start);
		scanner.scan();
		return Grammar.done;
	}

	#startFunctionList(start: number): number {
		// Where V8 reports it: at the first statement, or at the parameters without one.
		this.#current.entry = this.#at(Token.CloseBrace) ? start : this.#scanner.tokenStart;
		this.#openResources(this.#scanner.tokenStart);
		this.#continuations.push(start, Grammar.endFunctionList);
		this.#openBoundaryList(this.#scanner.previousEnd - 1);
		return this.#functionDirective();
	}

	#endFunctionList(start: number): number {
		this.#closeResources();
		if (this.#current.entry === this.#scanner.tokenStart) this.#current.entry = start;
		return Grammar.done;
	}

	#startList(at: number): number {
		this.#openResources(this.#scanner.tokenStart);
		this.#continuations.push(Grammar.endResources);
		this.#openBoundaryList(at);
		return Grammar.statementList;
	}

	#listItem(inCase: boolean): number {
		if (
			this.#at(Token.CloseBrace) ||
			(inCase && (this.#at(Token.Case) || this.#at(Token.Default)))
		)
			return Grammar.done;
		const start = this.#scanner.tokenStart;
		this.#binder.startStatement(this.#writer, start);
		this.#continuations.push(inCase ? Grammar.clauseList : Grammar.statementList);
		if (this.#statementBoundaries !== undefined)
			this.#continuations.push(
				this.#statementListAt,
				start,
				this.#writer.length,
				Grammar.statementBoundary,
			);
		return inCase ? Grammar.clauseStatement : Grammar.statement;
	}

	#openBoundaryList(at: number): void {
		if (this.#statementBoundaries === undefined) return;
		this.#continuations.push(this.#statementListAt, Grammar.endBoundaryList);
		this.#statementListAt = at;
	}

	#recordStatement(list: number, start: number, from: number): void {
		const writer = this.#writer;
		if (
			from === writer.length &&
			this.#typeEdits?.erases(start, this.#scanner.previousEnd)
		)
			return;
		const origin = writer.start;
		(this.#current.statementBoundaries ??= []).push([
			list === -1 ? -1 : list - origin,
			start - origin,
			this.#scanner.previousEnd - origin,
			from,
			writer.length,
		]);
	}

	#sealStatementBoundaries(body: SealedBody, rows = NO_BOUNDARIES): void {
		this.#statementBoundaries?.set(body, rows);
	}

	#recallSourceFacts(root: FunctionHir): void {
		const written = [root];
		for (const { body, functions } of written) {
			this.#statementBoundaries?.set(body, residentBoundaries!.get(body)!);
			this.#lockedWriteSites?.set(body, residentWriteSites!.get(body)!);
			for (const child of functions) written.push(child);
		}
	}

	#sealWriteSites(body: SealedBody, rows = NO_WRITE_SITES): void {
		this.#lockedWriteSites?.set(body, rows);
	}

	#noteWriteSite(start: number, end: number): void {
		const writer = this.#writer;
		const origin = writer.start;
		(this.#current.lockedWriteSites ??= []).push([
			writer.length - 1,
			start - origin,
			end - origin,
		]);
	}

	/** Seals the function up to `end`. A function expression from `start` calls itself `self`. */
	#closeFunction(
		parameters: number,
		end: number,
		self = NO_NAME,
		start = 0,
	): FunctionHir {
		const { writer, functions = NO_FUNCTIONS, isArrow, strict, entry } = this.#current;
		const { isMethod, kind } = this.#current;
		const seesEval =
			(kind & BodyFlag.containsDirectEval) !== 0 &&
			(this.#functionDepth > 1 || this.#commonJS);
		const usesReceiver = this.#current.usesReceiver || seesEval;
		if (this.#current.declaresArguments) {
			if (this.#binder.hasUse(ARGUMENTS)) this.#current.mentionsArguments = true;
			if (this.#replacesArguments()) this.#binder.replaceFirst(ARGUMENTS);
		}
		const mentionsArguments = this.#current.mentionsArguments || seesEval;
		const { escapedCalls, bodyStart } = this.#current;
		if (escapedCalls !== undefined) {
			// Tail discovery is screened by the decoded name's raw spelling. That of a type doesn't
			// count: the identity of a declaration has its text without them.
			const { text } = this.#scanner;
			const body = (this.#typeEdits?.erase(text) ?? text).slice(bodyStart, end);
			for (const [name, calls] of escapedCalls)
				if (body.includes(this.#names.text(name)))
					for (const at of calls) writer.changeOperation(at, HirOp.CalleeBinding);
		}
		const binder = this.#binder;
		const spellsReceiver = writer.isIdentifier(THIS);
		const { classFlags } = this.#current;
		// The value of a field has none, which the code of an `eval` in it finds out as well.
		const hasArguments =
			!isArrow &&
			(classFlags & BodyFlag.fieldInitializer) === 0 &&
			this.#declareArguments(seesEval);
		if ((classFlags & BodyFlag.derivedConstructor) !== 0) {
			binder.closeBody(writer);
			const receiver = writer.local(THIS, LocalKind.receiver, writer.start);
			binder.declareReceiver(THIS, receiver, writer.start);
		}
		binder.declareBlockFunctions(writer);
		const selfSlot = self === NO_NAME ? 0 : writer.local(self, LocalKind.self, start);
		binder.closeFunction(writer, self, selfSlot);
		// That of a derived constructor has a slot like a name does, also in the functions between.
		if (!spellsReceiver) writer.hideName(THIS);

		const readsInvocation =
			this.#current.readsInvocation || usesReceiver || writer.isIdentifier(ARGUMENTS);
		const boxesReceiver =
			!isArrow &&
			!strict &&
			(usesReceiver || this.#hasReceiverSpelling(writer.start, end));
		const body = writer.seal({
			flags:
				(strict ? BodyFlag.strict : 0) |
				(readsInvocation ? BodyFlag.readsInvocation : 0) |
				(isArrow ? BodyFlag.arrow : 0) |
				(isMethod ? BodyFlag.method : 0) |
				(boxesReceiver ? BodyFlag.boxesReceiver : 0) |
				(hasArguments ? BodyFlag.arguments : 0) |
				(this.#current.spreadArguments ? BodyFlag.spreadArguments : 0) |
				(this.#current.chainedMethod ? BodyFlag.chainedMethod : 0) |
				(this.#current.arrayMethods ? BodyFlag.arrayMethods : 0) |
				(this.#current.hasResources ? BodyFlag.resources : 0) |
				this.#current.parameterFlags |
				this.#current.classFlags |
				kind,
			parameters:
				(this.#current.parameterFlags & BodyFlag.parameterPatterns) === 0
					? parameters
					: this.#current.parameters,
			entry,
			end,
			functions: functions.length,
		});
		const { before, statementBoundaries, lockedWriteSites } = this.#current;
		const context =
			this.#current.context |
			(usesReceiver ? Context.receiver : 0) |
			(mentionsArguments ? Context.arguments : 0);
		const written = { body, functions, context };
		// The first one stays, so that there always is one.
		if (--this.#functionDepth > 0) this.#enter(this.#open[this.#functionDepth - 1]!);
		this.#passOn(written);
		// The code of a file is always parsed, and only in CommonJS a function here.
		if (this.#work !== undefined && this.#functionDepth > 0) this.#work.parsedBodies++;
		const retained =
			before === undefined ||
			(this.#statementBoundaries !== undefined &&
				!sameRows(
					statementBoundaries ?? NO_BOUNDARIES,
					residentBoundaries?.get(before.written.body),
				)) ||
			(this.#lockedWriteSites !== undefined &&
				!sameRows(
					lockedWriteSites ?? NO_WRITE_SITES,
					residentWriteSites?.get(before.written.body),
				))
				? written
				: this.#resident!.settle(before, written);
		if (retained !== written) this.#room.giveBack(body.length);
		this.#sealStatementBoundaries(retained.body, statementBoundaries);
		this.#sealWriteSites(retained.body, lockedWriteSites);
		return retained;
	}

	#hasReceiverSpelling(start: number, end: number): boolean {
		const spelling = (this.#receiverSpelling ??= new ReceiverSpelling(
			this.#scanner.text,
		));
		const edits = this.#typeEdits;
		// Boxing follows the control's raw source screen, even for an unused receiver.
		return spelling.includes(
			start,
			end,
			edits !== undefined && edits.length > this.#current.typeEdits
				? edits.columns.ranges
				: undefined,
		);
	}

	/**
	 * Declares the object of the arguments for a function that has a use for it, once all of its
	 * blocks are closed. As in the production frontend, a declaration of that name counts as one.
	 * Returns whether there is an object.
	 */
	#declareArguments(seesEval = false): boolean {
		const { writer, mentionsArguments, hidesArguments, argumentsSlot } = this.#current;
		const binder = this.#binder;
		const name = ARGUMENTS;
		if (hidesArguments) {
			if (argumentsSlot !== UNRESOLVED)
				writer.becomeVariable(argumentsSlot, writer.localPosition(argumentsSlot));
			return false;
		}
		binder.closeBody(writer);
		if (!seesEval && !mentionsArguments && !binder.awaits(name)) return false;
		if (argumentsSlot === UNRESOLVED) {
			const { start } = writer;
			const slot = writer.local(name, LocalKind.arguments, start);
			binder.declareArguments(name, slot, start);
		}
		return true;
	}

	/** Makes the function that closed last, which is `written` from `start` in this one. */
	#closure(written: FunctionHir, start: number): void {
		const binder = this.#binder;
		const open = this.#current;
		const { outers } = binder;
		for (let slot = 0; slot < outers; slot++)
			this.#use(HirOp.Link, binder.outerName(slot), binder.outerPosition(slot));
		binder.capture(open.writer, start);
		const index = (open.functions ??= []).push(written) - 1;
		limit(index + 1, "functions", start);
		open.writer.emit(HirOp.Function, index, start);
	}

	/** Declares the parameters, from `(` to `)`. Without its types the `(` is at `start`. */
	#startFormals(start = this.#scanner.tokenStart): number {
		this.#expect(Token.OpenParen);
		const types = this.#types;
		if (
			types !== undefined &&
			this.#at(Token.This) &&
			!this.#current.isArrow &&
			!this.#current.isConstructor &&
			this.#current.accessor === 0
		)
			return this.#startTypedFormals(types, start);
		return this.#formals(start, 0, -1, -1);
	}

	#startTypedFormals(types: TypeSyntax, start: number): number {
		return this.#typeStep(types.tryThisParameter(), () =>
			this.#formals(start, 0, -1, -1),
		);
	}

	#formals(start: number, count: number, prologue: number, arity: number): number {
		const scanner = this.#scanner;
		const current = this.#current;
		while (!this.#at(Token.CloseParen)) {
			if (current.isConstructor) this.#types?.rejectParameterProperty();
			const position = scanner.tokenStart;
			const rest = this.#accept(Token.DotDotDot);
			if (this.#atPattern()) {
				if (prologue < 0) prologue = this.#startParameters(count, start);
				current.parameterFlags |= BodyFlag.parameterPatterns;
				this.#continuations.push(start, count, prologue, arity);
				this.#continuations.push(position, Number(rest), Grammar.formalPattern);
				return this.#pattern(LocalKind.variable);
			}
			const { token, name, tokenStart, tokenEnd } = scanner;
			if (!this.#isIdentifier()) throw this.#unexpected();
			scanner.scan();
			const types = this.#types;
			const optional = current.accessor === 0 && types?.tryOptional() === true;
			const typed = types !== undefined && this.#at(Token.Colon) && types.annotation();
			if (typeof typed !== "boolean")
				return this.#typedFormal(
					typed,
					token,
					name,
					tokenStart,
					tokenEnd,
					position,
					rest,
					optional,
					start,
					count,
					prologue,
					arity,
				);
			const next = this.#formalName(
				token,
				name,
				tokenStart,
				tokenEnd,
				position,
				rest,
				optional,
				start,
				count,
				prologue,
				arity,
			);
			if (next !== Grammar.formalsAfterType) return next;
			prologue = this.#formalNextPrologue;
			arity = this.#formalNextArity;
			count++;
		}
		return this.#endFormals(count, prologue, arity);
	}

	#typedFormal(
		type: TypeTask<boolean>,
		token: Token,
		name: number,
		tokenStart: number,
		tokenEnd: number,
		position: number,
		rest: boolean,
		optional: boolean,
		start: number,
		count: number,
		prologue: number,
		arity: number,
	): number {
		return this.#typeStep(type, () => {
			const next = this.#formalName(
				token,
				name,
				tokenStart,
				tokenEnd,
				position,
				rest,
				optional,
				start,
				count,
				prologue,
				arity,
			);
			if (next !== Grammar.formalsAfterType) return next;
			this.#continuations.push(
				start,
				count + 1,
				this.#formalNextPrologue,
				this.#formalNextArity,
			);
			return Grammar.formalsAfterType;
		});
	}

	#formalName(
		token: Token,
		name: number,
		tokenStart: number,
		tokenEnd: number,
		position: number,
		rest: boolean,
		optional: boolean,
		start: number,
		count: number,
		prologue: number,
		arity: number,
	): number {
		const current = this.#current;
		const writer = this.#writer;
		const scanner = this.#scanner;
		if (optional && this.#at(Token.Equals))
			throw this.#invalid("An optional parameter cannot have an initializer");
		const hasDefault = this.#at(Token.Equals);
		if (rest && (hasDefault || optional))
			throw this.#invalid("A rest parameter cannot have a default or be optional");
		if ((rest || hasDefault) && prologue < 0)
			prologue = this.#startParameters(count, start);
		if ((rest || hasDefault) && arity < 0) arity = count;
		if (rest) current.parameterFlags |= BodyFlag.restParameter;
		if (hasDefault) current.parameterFlags |= BodyFlag.parameterDefaults;
		this.#parameter(token, name, tokenStart, tokenEnd);
		if (current.parameterFlags !== 0) {
			writer.emit(HirOp.ParameterInput, count, position);
			if (hasDefault) {
				scanner.scan();
				writer.open(HirOp.DefaultValue, position);
				this.#continuations.push(start, count, prologue, arity);
				this.#continuations.push(name, position, Grammar.formalDefault);
				return ExpressionMode.assignment;
			}
			this.#initialize(current.parameters - 1, name, position);
		}
		if (rest && !this.#at(Token.CloseParen))
			throw this.#invalid("A rest parameter must be last");
		if (!this.#accept(Token.Comma)) return this.#endFormals(count + 1, prologue, arity);
		this.#formalNextPrologue = prologue;
		this.#formalNextArity = arity;
		return Grammar.formalsAfterType;
	}

	#formalPattern(
		start: number,
		count: number,
		prologue: number,
		arity: number,
		position: number,
		rest: boolean,
	): number {
		const types = this.#types;
		const optional = this.#current.accessor === 0 && types?.tryOptional() === true;
		if (types !== undefined && this.#at(Token.Colon))
			return this.#typeStep(types.annotation(), () =>
				this.#formalPatternInput(start, count, prologue, arity, position, rest, optional),
			);
		return this.#formalPatternInput(
			start,
			count,
			prologue,
			arity,
			position,
			rest,
			optional,
		);
	}

	#formalPatternInput(
		start: number,
		count: number,
		prologue: number,
		arity: number,
		position: number,
		rest: boolean,
		optional: boolean,
	): number {
		const hasDefault = this.#at(Token.Equals);
		if (optional && hasDefault)
			throw this.#invalid("An optional parameter cannot have an initializer");
		if (rest && optional) throw this.#invalid("A rest parameter cannot be optional");
		if (rest && hasDefault) throw this.#invalid("A rest parameter cannot have a default");
		if (rest) this.#current.parameterFlags |= BodyFlag.restParameter;
		if ((hasDefault || rest) && arity < 0) arity = count;
		this.#patternInput(position);
		this.#writer.emit(HirOp.ParameterInput, count++, position);
		if (hasDefault) {
			this.#continuations.push(start, count, prologue, arity);
			this.#continuations.push(position, Number(rest), Grammar.formalPatternValue);
			return this.#patternDefault(position);
		}
		return this.#endFormalPattern(start, count, prologue, arity, position, rest);
	}

	#endFormalPattern(
		start: number,
		count: number,
		prologue: number,
		arity: number,
		position: number,
		rest: boolean,
	): number {
		this.#endPattern();
		this.#writer.emit(HirOp.Drop, 0, position);
		if (rest && !this.#at(Token.CloseParen))
			throw this.#invalid("A rest parameter must be last");
		return this.#accept(Token.Comma)
			? this.#formals(start, count, prologue, arity)
			: this.#endFormals(count, prologue, arity);
	}

	#endFormalDefault(
		start: number,
		count: number,
		prologue: number,
		arity: number,
		name: number,
		position: number,
	): number {
		this.#writer.close(HirOp.EndDefault);
		this.#initialize(this.#current.parameters - 1, name, position);
		return this.#accept(Token.Comma)
			? this.#formals(start, count + 1, prologue, arity)
			: this.#endFormals(count + 1, prologue, arity);
	}

	#endFormals(count: number, prologue: number, arity: number): number {
		const current = this.#current;
		this.#expect(Token.CloseParen);
		if (prologue >= 0) this.#writer.settle(prologue, arity < 0 ? count : arity);
		if (current.parameterFlags !== 0 && current.duplicateParameter)
			throw current.duplicateParameter;
		// A class name in a default can occupy a slot between parameters.
		if (current.parameterFlags !== 0 && current.parameters !== count)
			current.parameterFlags |= BodyFlag.parameterPatterns;
		this.#formalCount = count;
		return Grammar.done;
	}

	#startParameters(count: number, position: number): number {
		const writer = this.#writer;
		const pc = writer.length;
		writer.emit(HirOp.BeginParameters, count, position);
		for (let slot = 0; slot < count; slot++) {
			const at = writer.localPosition(slot);
			writer.emit(HirOp.ParameterInput, slot, at);
			writer.emit(HirOp.InitializeBinding, slot, at);
		}
		return pc;
	}

	#beginFunctionBody(): void {
		const current = this.#current;
		const at = this.#scanner.tokenStart;
		current.bodyStart = at;
		if (current.parameterFlags === 0) return;
		const writer = this.#writer;
		writer.emit(HirOp.EndParameters, 0, at);
		if ((current.parameterFlags & BodyFlag.parameterDefaults) !== 0)
			this.#binder.openBody(writer, at);
	}

	/** Declares the parameter `name`, which was the token from `start` to `end`. */
	#parameter(token: Token, name: number, start: number, end: number): void {
		const binder = this.#binder;
		this.#checkName(token, name, start, end);
		const slot = this.#writer.local(name, LocalKind.variable, start, binder.localScope);
		this.#current.parameters = slot + 1;
		if (name === ARGUMENTS) {
			if (this.#current.isArrow) this.#current.mentionsArguments = true;
			else this.#current.hidesArguments = true;
		}
		if (!binder.declare(name, slot, start)) return;
		const message = "Duplicate parameter name not allowed in this context";
		if (this.#current.isArrow || this.#current.isMethod)
			throw new Rejection("syntax", message, start, end);
		this.#current.duplicateParameter ??= new Rejection("syntax", message, start, end);
		this.#rejectStrict(message, start, end);
	}

	/** Takes the name that a declaration binds. */
	#bindingName(): number {
		const { token, name, tokenStart, tokenEnd } = this.#scanner;
		if (!this.#isIdentifier()) throw this.#unexpected();
		this.#checkName(token, name, tokenStart, tokenEnd);
		this.#scanner.scan();
		return name;
	}

	/** Rejects a `name` to declare, which is the token from `start` to `end`, in strict code. */
	#checkName(token: Token, name: number, start: number, end: number): void {
		if (isStrictReservedWord(token))
			this.#rejectStrict("Unexpected strict mode reserved word", start, end);
		if (isRestricted(name)) this.#rejectStrict(RESTRICTED, start, end);
	}

	#functionDirective(): number {
		const start = this.#scanner.tokenStart;
		// Where the parameters don't allow a directive, a string behind a type isn't one.
		const inPrologue = this.#current.parameterFlags === 0;
		const erased = this.#mayEraseDeclaration() && this.#skipTypeDeclaration(inPrologue);
		return erased === false
			? this.#stringDirective()
			: this.#erasedDirective(erased, start, inPrologue);
	}

	#erasedDirective(
		result: TypeResult<boolean>,
		start: number,
		inPrologue: boolean,
	): number {
		return this.#typeStep(result, (erased) => {
			if (!erased) return this.#stringDirective();
			this.#advanceErasedStatement(start);
			if (this.#statementBoundaries !== undefined)
				this.#recordStatement(this.#statementListAt, start, this.#writer.length);
			return inPrologue ? Grammar.functionDirectiveTypes : this.#afterDirectives();
		});
	}

	#stringDirective(): number {
		if (!this.#at(Token.StringLiteral)) return this.#afterDirectives();
		const { tokenStart, tokenEnd } = this.#scanner;
		this.#binder.startStatement(this.#writer, tokenStart);
		this.#continuations.push(
			tokenStart,
			tokenEnd,
			this.#writer.length,
			this.#typeEdits?.length ?? -1,
		);
		this.#continuations.push(Grammar.directive);
		if (this.#statementBoundaries !== undefined)
			this.#continuations.push(
				this.#statementListAt,
				tokenStart,
				this.#writer.length,
				Grammar.statementBoundary,
			);
		return Grammar.statement;
	}

	#afterDirectives(): number {
		const { strict, sloppyOnly } = this.#current;
		if (strict && sloppyOnly) throw sloppyOnly;
		return Grammar.statementList;
	}

	/** Takes a statement that starts with a string. Returns whether it is a directive. */
	#directive(): boolean {
		const { tokenStart, tokenEnd } = this.#scanner;
		const before = this.#writer.length;
		const beforeTypes = this.#typeEdits?.length ?? -1;
		this.#statement();
		return this.#endDirective(tokenStart, tokenEnd, before, beforeTypes);
	}

	#endDirective(
		tokenStart: number,
		tokenEnd: number,
		before: number,
		beforeTypes: number,
	): boolean {
		const edits = this.#typeEdits;
		// A string alone is two operations: its value and the end of the statement.
		if (this.#writer.length - before !== 2) return false;
		if (edits !== undefined && edits.length !== beforeTypes) {
			edits.add(tokenStart, tokenStart, "(");
			edits.add(tokenEnd, tokenEnd, ")");
			return false;
		}
		if (this.#scanner.text.slice(tokenStart + 1, tokenEnd - 1) === "use strict") {
			if (this.#current.parameterFlags !== 0)
				throw new Rejection(
					"syntax",
					"Illegal 'use strict' directive in a function with non-simple parameters",
					tokenStart,
					tokenEnd,
				);
			this.#current.strict = true;
		}
		return true;
	}

	/** Takes a statement, which a statement that has it for a part doesn't let be a declaration. */
	#statement(): void {
		this.#drive(Grammar.statement);
	}

	#startStatement(isPart: boolean, inCase: boolean): number {
		const scanner = this.#scanner;
		const { token, tokenStart: start, tokenEnd: end } = scanner;
		const erased = !isPart && this.#mayEraseDeclaration() && this.#skipTypeDeclaration();
		return erased === false
			? this.#statementAfterTypes(isPart, inCase, token, start, end)
			: this.#erasedStatement(erased, inCase, token, start, end);
	}

	#erasedStatement(
		result: TypeResult<boolean>,
		inCase: boolean,
		token: Token,
		start: number,
		end: number,
	): number {
		return this.#typeStep(result, (erased) => {
			if (!erased) return this.#statementAfterTypes(false, inCase, token, start, end);
			this.#advanceErasedStatement(start);
			return Grammar.done;
		});
	}

	#statementAfterTypes(
		isPart: boolean,
		inCase: boolean,
		token: Token,
		start: number,
		end: number,
	): number {
		const scanner = this.#scanner;
		if (!isPart && this.#types?.tryAbstractClass()) {
			if (this.#current.entry === start) this.#current.entry = scanner.tokenStart;
			return this.#startClassDeclaration();
		}
		switch (token) {
			case Token.OpenBrace:
				return this.#startBlock();
			case Token.Semicolon:
				scanner.scan();
				return Grammar.done;
			case Token.Var:
				return this.#declaration(LocalKind.variable);
			case Token.Const:
			case Token.Class:
				if (isPart) throw this.#unexpected();
				if (token === Token.Class) return this.#startClassDeclaration();
				return this.#declaration(LocalKind.const);
			case Token.Let:
				if (!this.#startsDeclaration(isPart)) {
					if (this.#strict && !(scanner.flags & TokenFlag.Escaped)) {
						const message =
							"`let` declaration not allowed here and `let` cannot be a regular var name in strict mode";
						if (isReservedWord(scanner.scan())) throw this.#invalid(message);
						throw new Rejection("syntax", message, start, end);
					}
					break;
				}
				if (isPart)
					throw this.#invalid(
						"Lexical declaration cannot appear in a single-statement context",
					);
				return this.#declaration(LocalKind.let);
			case Token.Using:
			case Token.Await: {
				const resource = isPart ? undefined : this.#resourceOp();
				if (resource === undefined) break;
				if (this.#isOfProgram && !this.#module && !this.#commonJS) {
					this.#keyword();
					throw this.#invalid("Unexpected token: 'identifier'");
				}
				if (inCase)
					throw this.#invalid("A resource declaration in a switch clause needs a block");
				return this.#declaration(LocalKind.const, resource);
			}
			case Token.Function:
				if (isPart) throw this.#functionAsPart();
				return this.#functionDeclaration();
			case Token.Async:
				if (!this.#moduleSyntax.asyncFunction()) break;
				if (isPart)
					throw this.#invalid(
						"Async functions can only be declared at the top level or inside a block.",
					);
				return this.#functionDeclaration();
			case Token.If:
				return this.#if();
			case Token.While:
				this.#completeEmpty(start);
				return this.#while();
			case Token.Do:
				this.#completeEmpty(start);
				return this.#doWhile();
			case Token.For:
				this.#completeEmpty(start);
				return this.#for();
			case Token.Break:
				this.#jump(HirOp.Break);
				return Grammar.done;
			case Token.Continue:
				this.#jump(HirOp.Continue);
				return Grammar.done;
			case Token.Return:
				if (
					(this.#functionDepth === 1 && !this.#commonJS) ||
					this.#current.initializer !== Initializer.none
				)
					throw this.#invalid("Illegal return statement");
				this.#keyword();
				if (this.#endsStatement()) {
					this.#writer.emit(HirOp.Undefined, 0, start);
					return this.#endValueStatement(HirOp.Return, start);
				}
				this.#continuations.push(start, Grammar.returnValue);
				return ExpressionMode.comma;
			case Token.Throw:
				this.#keyword();
				if (scanner.hasPrecedingLineBreak())
					throw new Rejection("syntax", "Illegal newline after throw", start, end);
				this.#continuations.push(start, Grammar.throwValue);
				return ExpressionMode.comma;
			case Token.Try:
				return this.#tryStatement(start);
			case Token.Switch:
				this.#completeEmpty(start);
				return this.#switchStatement(start);
			case Token.Debugger:
				this.#keyword();
				this.#semicolon();
				return Grammar.done;
			case Token.With:
				if (this.#strict)
					throw this.#invalid("Strict mode code may not include a with statement");
				return this.#with(start);
		}
		this.#expressionStatementAt = start;
		this.#continuations.push(start, end, Number(isPart), token);
		this.#continuations.push(Grammar.expressionStatement);
		return ExpressionMode.comma;
	}

	#endExpressionStatement(
		start: number,
		end: number,
		isPart: boolean,
		token: Token,
	): number {
		if (
			this.#shape === Shape.name &&
			isIdentifierOrKeyword(token) &&
			this.#at(Token.Colon)
		) {
			return this.#labeled(start, end, isPart);
		}
		const isValue = this.#completes && this.#functionDepth === 1;
		return this.#endValueStatement(isValue ? HirOp.Complete : HirOp.Drop, start);
	}

	#endValueStatement(op: HirOp, start: number): number {
		this.#semicolon();
		this.#writer.emit(op, 0, start);
		return Grammar.done;
	}

	/** Says that a statement of the program ends with undefined, unless something in it has a value. */
	#completeEmpty(start: number): void {
		if (this.#completes && this.#functionDepth === 1)
			this.#writer.emit(HirOp.CompleteEmpty, 0, start);
	}

	#tryStatement(start: number): number {
		this.#keyword();
		if (!this.#at(Token.OpenBrace)) throw this.#unexpected();
		this.#writer.open(HirOp.Try, start);
		this.#continuations.push(Grammar.tryBody);
		return this.#startBlock();
	}

	#afterTryBody(): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		if (this.#at(Token.Catch)) {
			const catchStart = scanner.tokenStart;
			this.#keyword();
			writer.turn(HirOp.Catch);
			const hasParam = this.#accept(Token.OpenParen);
			this.#binder.openScope(
				writer,
				catchStart,
				hasParam && !this.#atPattern() ? ScopeKind.catchName : ScopeKind.catchPattern,
			);
			if (hasParam) {
				const { tokenStart, tokenEnd } = scanner;
				if (this.#atPattern()) {
					this.#continuations.push(tokenStart, Grammar.catchPattern);
					return this.#pattern(LocalKind.let, undefined, true);
				}
				const name = this.#bindingName();
				const slot = this.#declare(LocalKind.let, name, tokenStart, tokenEnd);
				writer.emit(HirOp.Caught, 0, tokenStart);
				this.#initialize(slot, name, tokenStart);
			}
			return this.#catchBlock(hasParam);
		}
		return this.#finally(false);
	}

	#catchBlock(hasParam: boolean): number {
		const types = this.#types;
		if (hasParam && types !== undefined && this.#at(Token.Colon))
			return this.#typeStep(types.annotation(), () => this.#openCatchBlock(true));
		return this.#openCatchBlock(hasParam);
	}

	#openCatchBlock(hasParam: boolean): number {
		if (hasParam) {
			this.#expect(Token.CloseParen);
		}
		if (!this.#at(Token.OpenBrace)) throw this.#unexpected();
		this.#continuations.push(Grammar.catchBody);
		return this.#startBlock();
	}

	#finally(hasCatch: boolean): number {
		if (this.#at(Token.Finally)) {
			this.#keyword();
			if (!this.#at(Token.OpenBrace)) throw this.#unexpected();
			this.#writer.turn(HirOp.Finally);
			this.#continuations.push(Grammar.endTry);
			return this.#startBlock();
		} else if (!hasCatch) throw this.#invalid("Missing catch or finally after try");
		this.#writer.close(HirOp.EndTry);
		return Grammar.done;
	}

	/** Only some statements of sloppy code can have a function for a part. */
	#functionAsPart(): Rejection {
		if (this.#strict)
			return this.#invalid(
				"In strict mode code, functions can only be declared at top level or inside a block",
			);
		const { tokenStart, tokenEnd } = this.#scanner;
		this.#keyword();
		if (this.#at(Token.Asterisk))
			return this.#invalid(
				"Generators can only be declared at the top level or inside a block.",
			);
		return new Rejection(
			"syntax",
			"In non-strict mode code, functions can only be declared at top level, inside a block, or as the body of an if statement",
			tokenStart,
			tokenEnd,
		);
	}

	/** Takes a statement that is a part of another one. */
	#startPart(): number {
		if (this.#at(Token.OpenBrace)) return this.#startBlock();
		this.#enterNesting();
		this.#continuations.push(Grammar.endPart);
		return Grammar.singleStatement;
	}

	#conditionalPart(): number {
		if (!this.#at(Token.Function) || this.#strict) return this.#startPart();
		const at = this.#scanner.tokenStart;
		this.#binder.openScope(this.#writer, at);
		this.#binder.startStatement(this.#writer, at);
		this.#continuations.push(Grammar.endConditionalFunction);
		return this.#sloppyStatementFunction();
	}

	#sloppyStatementFunction(): number {
		if (this.#strict) throw this.#functionAsPart();
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		const generator = scanner.scan() === Token.Asterisk;
		scanner.rewind(this.#checkpoints);
		if (generator) throw this.#functionAsPart();
		if (
			this.#shared !== undefined &&
			this.#eval === undefined &&
			this.#functionDepth === 1 &&
			!this.#binder.isInBlock
		)
			return this.#startTopLevelFunction(false, NO_NAME);
		return this.#functionDeclaration();
	}

	#startBlock(): number {
		this.#enterNesting();
		const at = this.#scanner.tokenStart;
		this.#binder.openScope(this.#writer, at);
		this.#scanner.scan();
		this.#continuations.push(Grammar.endBlock);
		return this.#startList(at);
	}

	#endBlock(): number {
		this.#binder.closeScope(this.#writer);
		this.#scanner.scan();
		this.#depth--;
		return Grammar.done;
	}

	#declaration(kind: LocalKind, resource?: ResourceOp): number {
		this.#continuations.push(Grammar.declarationEnd);
		return this.#declarations(kind, resource);
	}

	#switchStatement(start: number): number {
		this.#keyword();
		this.#continuations.push(start, Grammar.switchTest);
		return this.#startTest();
	}

	#afterSwitchTest(start: number): number {
		const writer = this.#writer;
		const entered = this.#end;
		this.#expect(Token.OpenBrace);
		this.#enterNesting();
		this.#binder.openScope(writer, start, ScopeKind.switch);
		const head = writer.length;
		writer.open(HirOp.Switch, start);
		this.#current.targets.push(JumpRegion.selection);
		return this.#switchClause(head, entered, false);
	}

	#switchClause(head: number, entered: number, defaultSeen: boolean): number {
		const writer = this.#writer;
		const binder = this.#binder;
		if (this.#accept(Token.CloseBrace)) {
			this.#current.targets.pop();
			writer.close(HirOp.EndSwitch);
			binder.closeScope(writer);
			this.#depth--;
			return Grammar.done;
		}
		const at = this.#scanner.tokenStart;
		binder.startClause(writer);
		if (this.#at(Token.Case)) {
			this.#keyword();
			writer.open(HirOp.Case, at);
			this.#continuations.push(head, entered, Number(defaultSeen), binder.captures);
			this.#continuations.push(Grammar.switchCase);
			return ExpressionMode.comma;
		}
		if (!this.#at(Token.Default)) throw this.#unexpected();
		if (defaultSeen)
			throw this.#invalid("More than one default clause in switch statement");
		this.#keyword();
		writer.open(HirOp.DefaultBody, at);
		return this.#switchClauseBody(head, entered, true);
	}

	#switchClauseBody(head: number, entered: number, defaultSeen: boolean): number {
		const at = this.#scanner.tokenStart;
		this.#expect(Token.Colon);
		this.#continuations.push(head, entered, Number(defaultSeen), Grammar.switchClause);
		this.#continuations.push(Grammar.switchClauseBody);
		this.#openBoundaryList(at);
		return Grammar.clauseList;
	}

	/** Takes a declaration up to where it ends, which in the head of a `for` is at another place. */
	#declarations(kind: LocalKind, resource?: ResourceOp): number {
		const scanner = this.#scanner;
		const statement = scanner.tokenStart;
		if (resource === HirOp.AwaitUsing) {
			if (!this.#awaits())
				throw this.#invalid("Unexpected await using outside an async body");
			this.#keyword();
		}
		this.#keyword();
		return this.#nextDeclaration(kind, statement, resource);
	}

	#nextDeclaration(kind: LocalKind, statement: number, resource?: ResourceOp): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		do {
			const start = scanner.tokenStart;
			if (this.#atPattern()) {
				if (resource !== undefined)
					throw this.#invalid("A resource declaration needs a binding name");
				const patternStart = writer.length;
				const bindings =
					this.#isOfProgram && !this.#commonJS ? new Array<number>() : undefined;
				if (bindings !== undefined) (this.#declarationBindings ??= []).push(bindings);
				this.#continuations.push(kind, statement, start, patternStart);
				this.#continuations.push(
					Number(bindings !== undefined),
					Grammar.declarationPattern,
				);
				return this.#pattern(kind, bindings);
			}
			const end = scanner.tokenEnd;
			if (kind !== LocalKind.variable && this.#at(Token.Let))
				throw this.#invalid("let is disallowed as a lexically bound name");
			const name = this.#bindingName();
			const types = this.#types;
			const definite = types?.tryDefiniteAssignment() === true;
			const typed = types !== undefined && this.#at(Token.Colon) && types.annotation();
			if (typeof typed !== "boolean")
				return this.#typedDeclarator(
					typed,
					kind,
					statement,
					resource,
					name,
					start,
					end,
					definite,
				);
			const next = this.#bindDeclarator(
				kind,
				statement,
				resource,
				name,
				start,
				end,
				definite,
				typed,
			);
			if (next !== Grammar.done) return next;
		} while (this.#accept(Token.Comma));
		return Grammar.done;
	}

	#typedDeclarator(
		type: TypeTask<boolean>,
		kind: LocalKind,
		statement: number,
		resource: ResourceOp | undefined,
		name: number,
		start: number,
		end: number,
		definite: boolean,
	): number {
		return this.#typeStep(type, (annotated) => {
			const next = this.#bindDeclarator(
				kind,
				statement,
				resource,
				name,
				start,
				end,
				definite,
				annotated,
			);
			if (next !== Grammar.done || !this.#accept(Token.Comma)) return next;
			this.#continuations.push(
				kind,
				statement,
				resource ?? 0,
				Grammar.nextDeclarationAfterType,
			);
			return Grammar.done;
		});
	}

	#bindDeclarator(
		kind: LocalKind,
		statement: number,
		resource: ResourceOp | undefined,
		name: number,
		start: number,
		end: number,
		definite: boolean,
		annotated: boolean,
	): number {
		const writer = this.#writer;
		if (definite && (kind === LocalKind.const || this.#at(Token.Equals)))
			throw this.#invalid("Unexpected definite assignment assertion");
		if (annotated && this.#atIteration())
			throw this.#invalid("An iteration binding cannot have a type annotation");
		const slot = this.#declare(kind, name, start, end);
		const from = writer.length;
		if (this.#accept(Token.Equals)) {
			const isTarget = this.#isOnObject(slot)
				? kind === LocalKind.variable
				: slot === SHARED && this.#strict;
			if (isTarget) this.#use(HirOp.BindingTarget, name, start);
			this.#continuations.push(kind, statement, resource ?? 0, start);
			this.#continuations.push(slot, name, from, Number(isTarget));
			this.#continuations.push(Grammar.declarationValue);
			return ExpressionMode.assignment;
		} else if (kind === LocalKind.const && !this.#atIteration()) {
			throw this.#invalid("Missing initializer in const declaration");
		} else if (kind !== LocalKind.variable) {
			writer.emit(HirOp.Undefined, 0, start);
			this.#initialize(slot, name, start);
		} else if (slot !== SHARED && slot < this.#current.parameters) {
			writer.emit(HirOp.RepeatParameter, slot, start);
		}
		this.#recordDeclarator(kind, statement, resource, slot, start, start, from, from);
		return Grammar.done;
	}

	#endDeclarationValue(
		kind: LocalKind,
		statement: number,
		resource: ResourceOp | undefined,
		start: number,
		slot: number,
		name: number,
		from: number,
		isTarget: boolean,
	): number {
		const writer = this.#writer;
		const to = writer.length;
		const entry = this.#start;
		if (resource !== undefined) this.#registerResource(resource, start);
		if (isTarget || (kind === LocalKind.variable && this.#binder.isCaught(name))) {
			this.#use(isTarget ? HirOp.SetBinding : HirOp.WriteBinding, name, start);
			this.#binder.assigned(writer, name, this.#scanner.previousEnd);
			writer.emit(HirOp.Drop, 0, start);
		} else this.#initialize(slot, name, start);
		this.#recordDeclarator(kind, statement, resource, slot, start, entry, from, to);
		return this.#accept(Token.Comma)
			? this.#nextDeclaration(kind, statement, resource)
			: Grammar.done;
	}

	#recordDeclarator(
		kind: LocalKind,
		statement: number,
		resource: ResourceOp | undefined,
		slot: number,
		start: number,
		entry: number,
		from: number,
		to: number,
	): void {
		const writer = this.#writer;
		if (slot !== SHARED && this.#isOfProgram && !this.#commonJS) {
			const enumCall =
				kind === LocalKind.variable &&
				from < to &&
				writer.op(from) === HirOp.Function &&
				writer.op(to - 1) === HirOp.Call;
			(this.#moduleDeclarators ??= []).push({
				slot,
				start,
				end: this.#scanner.previousEnd,
				from,
				to,
				resource: resource === undefined ? undefined : true,
				enumCallStart: enumCall ? entry : undefined,
			});
			if (enumCall || (kind === LocalKind.variable && from === to))
				this.#enumSyntax = true;
		}
		// Where V8 reports the entry if a declaration comes first.
		if (this.#current.entry === statement) this.#current.entry = entry;
	}

	#declarationPatternInput(
		kind: LocalKind,
		statement: number,
		start: number,
		patternStart: number,
		hasBindings: boolean,
	): number {
		const types = this.#types;
		if (types !== undefined && this.#at(Token.Colon))
			return this.#typeStep(types.annotation(), () =>
				this.#initializePatternDeclaration(
					kind,
					statement,
					start,
					patternStart,
					hasBindings,
				),
			);
		return this.#initializePatternDeclaration(
			kind,
			statement,
			start,
			patternStart,
			hasBindings,
		);
	}

	#initializePatternDeclaration(
		kind: LocalKind,
		statement: number,
		start: number,
		patternStart: number,
		hasBindings: boolean,
	): number {
		if (this.#atIteration()) throw this.#unsupported("An iteration binding pattern");
		if (!this.#accept(Token.Equals))
			throw this.#invalid("Missing initializer in destructuring declaration");
		this.#patternInput(this.#scanner.tokenStart);
		this.#continuations.push(kind, statement, start, patternStart);
		this.#continuations.push(
			this.#writer.length,
			Number(hasBindings),
			Grammar.declarationPatternValue,
		);
		return ExpressionMode.assignment;
	}

	#endDeclarationPattern(
		kind: LocalKind,
		statement: number,
		start: number,
		patternStart: number,
		from: number,
		hasBindings: boolean,
	): number {
		const writer = this.#writer;
		const to = writer.length;
		this.#endPattern();
		writer.emit(HirOp.Drop, 0, start);
		const bindings = hasBindings ? this.#declarationBindings!.pop()! : undefined;
		if (bindings !== undefined) {
			const pattern: Array<readonly [number, number]> = [];
			for (let pc = patternStart; pc < from - 1; pc++) {
				const op = writer.op(pc);
				if (op === HirOp.DefaultValue) {
					const end = pc + writer.operand(pc);
					pattern.push([pc + 1, end]);
					pc = end;
				} else if (op === HirOp.ComputedPatternKey)
					pattern.push([writer.startOf(pc), pc]);
			}
			const extent = {
				start,
				end: this.#scanner.previousEnd,
				first: patternStart,
				from,
				to,
				pattern,
			};
			if (bindings.length === 0)
				(this.#moduleDeclarators ??= []).push({ slot: NO_SLOT, ...extent });
			for (const name of bindings) {
				const slot = this.#binder.ownSlot(name);
				if (slot >= 0) (this.#moduleDeclarators ??= []).push({ slot, ...extent });
			}
		}
		if (this.#current.entry === statement) this.#current.entry = this.#start;
		return this.#accept(Token.Comma)
			? this.#nextDeclaration(kind, statement)
			: Grammar.done;
	}

	#resourceOp(inLoop = false): ResourceOp | undefined {
		if (this.#at(Token.Using))
			return this.#startsDeclaration(false, inLoop) ? HirOp.Using : undefined;
		if (!this.#at(Token.Await)) return undefined;
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.scan();
		const follows =
			this.#at(Token.Using) &&
			!scanner.hasPrecedingLineBreak() &&
			this.#startsDeclaration();
		scanner.rewind(this.#checkpoints);
		return follows ? HirOp.AwaitUsing : undefined;
	}

	#openResources(at: number): void {
		const scopes = this.#current.resourceScopes;
		scopes.push(this.#writer.length);
		scopes.push(at);
		scopes.push(-1);
	}

	#registerResource(op: ResourceOp, position: number): void {
		const scopes = this.#current.resourceScopes;
		if (scopes.length === 0) throw this.#unsupported("A resource scope at module level");
		const writer = this.#writer;
		const previous = scopes.last();
		scopes.values[scopes.length - 1] = writer.length;
		writer.emit(op, previous + 1, position);
		this.#current.hasResources = true;
	}

	#closeResources(): void {
		const scopes = this.#current.resourceScopes;
		let registration = scopes.pop();
		const at = scopes.pop();
		const begin = scopes.pop();
		if (registration < 0) return;
		const writer = this.#writer;
		const end = writer.length;
		limit(end, "operations", at);
		while (registration >= 0) registration = writer.settle(registration, end) - 1;
		writer.emit(HirOp.EndDisposal, begin, at);
	}

	#atPattern(binding = true): boolean {
		return (
			(this.#at(Token.OpenBrace) || this.#at(Token.OpenBracket)) &&
			(binding ||
				!this.#patternProbe.continues(this.#scanner, this.#checkpoints, this.#skimMode()))
		);
	}

	/** Leaves the outer pattern region open for its input. Nested targets bind in source order. */
	#pattern(
		kind: LocalKind | undefined,
		names?: Array<number>,
		catchBinding = false,
	): number {
		const writer = this.#writer;
		const binder = this.#binder;
		const marks = this.#current.patternMarks;
		marks.push(binder.captures);
		marks.push(binder.held);
		marks.push(writer.length);
		marks.push(0);
		(this.#patternNames ??= []).push(names);
		this.#continuations.push(Grammar.patternDone);
		return this.#patternItems(kind, catchBinding, this.#openPattern(kind));
	}

	#patternItems(
		kind: LocalKind | undefined,
		catchBinding: boolean,
		pattern: number,
	): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const array = writer.op(pattern) === HirOp.ArrayPattern;
		const close = array ? Token.CloseBracket : Token.CloseBrace;
		while (array && this.#accept(Token.Comma))
			writer.emit(HirOp.PatternHole, 0, writer.position(pattern));
		if (this.#accept(close)) return Grammar.done;
		const { token, tokenStart: start, tokenEnd: end, name } = scanner;
		const rest = this.#accept(Token.DotDotDot);
		const load = rest ? HirOp.PatternRest : HirOp.PatternElement;
		if (!array && !rest && this.#accept(Token.OpenBracket)) {
			if (this.#current.inParameters)
				this.#current.parameterFlags |= BodyFlag.parameterDefaults;
			const first = writer.length === pattern + 1;
			this.#enterNesting();
			this.#continuations.push(kind ?? -1, Number(catchBinding), pattern, Number(first));
			this.#continuations.push(Grammar.patternKey);
			return ExpressionMode.assignment;
		}
		if (!array && !rest) {
			const shorthand = this.#isIdentifier();
			let key: number;
			if (isIdentifierOrKeyword(token)) key = name;
			else {
				this.#rejectOctal();
				const text =
					token === Token.StringLiteral
						? scanner.stringValue()
						: token === Token.NumericLiteral
							? String(scanner.numberValue())
							: token === Token.BigIntLiteral
								? scanner.bigIntValue().toString()
								: undefined;
				if (text === undefined) throw this.#unexpected();
				key = this.#names.intern(text);
			}
			this.#noteLoaderProperty(key);
			if (isIdentifierOrKeyword(token))
				writer.emit(HirOp.PatternName, writer.name(key, start), start);
			else writer.emit(HirOp.PatternKey, writer.text(key, start), start);
			scanner.scan();
			if (!this.#accept(Token.Colon)) {
				if (!shorthand) throw this.#unexpected();
				this.#checkName(token, name, start, end);
				this.#resumePattern(kind, catchBinding, pattern, load);
				return this.#patternTarget(
					kind,
					load,
					start,
					name,
					end,
					this.#patternNames!.at(-1),
					catchBinding,
				);
			}
		}
		return this.#patternItemTarget(
			kind,
			catchBinding,
			pattern,
			load,
			rest ? start : scanner.tokenStart,
			array,
		);
	}

	#endPatternKey(
		kind: LocalKind | undefined,
		catchBinding: boolean,
		pattern: number,
		first: boolean,
	): number {
		const writer = this.#writer;
		const keyAt = this.#start;
		this.#depth--;
		if (first) writer.movePosition(pattern, keyAt);
		this.#expect(Token.CloseBracket);
		this.#expect(Token.Colon);
		if (writer.op(writer.length - 1) === HirOp.String)
			this.#noteLoaderProperty(writer.tableName(writer.operand(writer.length - 1)));
		writer.emit(HirOp.ComputedPatternKey, 0, keyAt);
		return this.#patternItemTarget(
			kind,
			catchBinding,
			pattern,
			HirOp.PatternElement,
			this.#scanner.tokenStart,
			false,
		);
	}

	#patternItemTarget(
		kind: LocalKind | undefined,
		catchBinding: boolean,
		pattern: number,
		load: HirOp,
		at: number,
		array: boolean,
	): number {
		const frames = this.#continuations;
		this.#resumePattern(kind, catchBinding, pattern, load);
		if (this.#atPattern(kind !== undefined)) {
			if (load === HirOp.PatternRest && !array)
				throw this.#invalid("Invalid object rest target");
			frames.push(this.#scanner.tokenStart, at, load, this.#writer.length);
			frames.push(Grammar.patternChild);
			frames.push(
				kind ?? -1,
				Number(catchBinding),
				this.#openPattern(kind),
				Grammar.patternItems,
			);
			return Grammar.done;
		}
		return this.#patternTarget(
			kind,
			load,
			at,
			NO_NAME,
			0,
			this.#patternNames!.at(-1),
			catchBinding,
		);
	}

	#resumePattern(
		kind: LocalKind | undefined,
		catchBinding: boolean,
		pattern: number,
		load: HirOp,
	): void {
		this.#continuations.push(kind ?? -1, Number(catchBinding), pattern, load);
		this.#continuations.push(Grammar.patternElement);
	}

	#patternChildInput(targetAt: number, at: number, load: HirOp, head: number): number {
		const writer = this.#writer;
		const input = this.#binder.captures;
		writer.turn(HirOp.PatternSource, at);
		writer.emit(load, 0, at);
		if (load !== HirOp.PatternRest && this.#at(Token.Equals)) {
			this.#continuations.push(targetAt, head, input, Grammar.patternChildValue);
			return this.#patternDefault(targetAt);
		}
		return this.#endPatternChild(targetAt, head, input);
	}

	#endPatternChild(targetAt: number, head: number, input: number): number {
		this.#binder.ahead(input, head, targetAt);
		this.#writer.close(HirOp.EndPattern);
		this.#writer.emit(HirOp.Drop, 0, targetAt);
		return Grammar.done;
	}

	#patternInput(position: number, iteration?: Token): void {
		const marks = this.#current.patternMarks;
		if (marks.pop() !== 0) {
			const message =
				iteration === Token.Of
					? "Invalid left-hand side in for-of"
					: iteration === Token.In
						? "Invalid left-hand side in for-in"
						: INVALID_ASSIGNMENT;
			throw this.#invalid(message);
		}
		marks.push(this.#binder.captures);
		this.#writer.turn(HirOp.PatternSource, position);
	}

	#endPattern(): void {
		const marks = this.#current.patternMarks;
		const input = marks.pop();
		const head = marks.pop();
		const held = marks.pop();
		const mark = marks.pop();
		const writer = this.#writer;
		if (this.#types !== undefined && writer.op(head + 1) === HirOp.ArrayPattern) {
			const source = head + writer.operand(head);
			const at = writer.position(source);
			// A generic arrow's opening paren survives erasure at the start of the iterable.
			if (this.#start > at && this.#scanner.text.charCodeAt(at) === 60)
				writer.movePosition(source, this.#start);
		}
		this.#binder.ahead(input, head, writer.position(head));
		this.#binder.release(mark, held);
		writer.close(HirOp.EndPattern);
	}

	#patternSeparator(close: Token, load: HirOp): void {
		if (this.#at(close) || (load !== HirOp.PatternRest && this.#accept(Token.Comma)))
			return;
		throw this.#unexpected();
	}

	#openPattern(kind: LocalKind | undefined): number {
		const writer = this.#writer;
		const start = this.#scanner.tokenStart;
		const array = this.#at(Token.OpenBracket);
		writer.open(HirOp.Pattern, start);
		this.#scanner.scan();
		const pattern = writer.length;
		const functionVar =
			kind === LocalKind.variable &&
			!this.#current.inParameters &&
			(this.#functionDepth !== 1 ||
				!this.#module ||
				this.#commonJS ||
				this.#current.initializer !== Initializer.none);
		if (array)
			writer.emit(
				HirOp.ArrayPattern,
				kind === undefined
					? PatternBinding.assign
					: functionVar
						? PatternBinding.declareVariable
						: PatternBinding.initialize,
				start,
			);
		else
			writer.emit(
				HirOp.ObjectPattern,
				0,
				this.#at(Token.CloseBrace) ? start : this.#scanner.tokenStart,
			);
		return pattern;
	}

	#patternTarget(
		kind: LocalKind | undefined,
		load: HirOp,
		at: number,
		name = NO_NAME,
		end = 0,
		names?: Array<number>,
		catchBinding = false,
	): number {
		const targetAt = name === NO_NAME ? this.#scanner.tokenStart : at;
		if (kind !== undefined) {
			let store: HirOp = HirOp.InitializeBinding;
			let key: number;
			const token = name === NO_NAME ? this.#scanner.token : wordToken(name);
			if (name === NO_NAME) {
				end = this.#scanner.tokenEnd;
				name = this.#bindingName();
			}
			if (!catchBinding && kind !== LocalKind.variable && name === LET)
				throw new Rejection(
					"syntax",
					"let is disallowed as a lexically bound name",
					targetAt,
					end,
				);
			if (this.#current.inParameters) {
				this.#parameter(token, name, targetAt, end);
				key = this.#current.parameters - 1;
			} else key = this.#declare(kind, name, targetAt, end);
			// A parameter gets its first value, whatever else has its name by then.
			const isTarget = this.#isOnObject(key)
				? kind === LocalKind.variable && !this.#current.inParameters
				: key === SHARED && this.#strict;
			if (isTarget && load !== HirOp.LoopValue) {
				store = HirOp.SetBinding;
				key = name;
				this.#use(HirOp.BindingTarget, name, targetAt);
			} else if (
				isTarget ||
				key === SHARED ||
				(kind === LocalKind.variable && this.#binder.isCaught(name))
			) {
				store = HirOp.WriteBinding;
				key = name;
			}
			names?.push(name);
			return this.#patternValue(load, at, targetAt, store, key, name, false);
		}
		if (name !== NO_NAME)
			return this.#patternReference(Shape.name, load, at, targetAt, name);
		if (
			this.#types !== undefined &&
			(this.#at(Token.LessThan) || this.#at(Token.LessThanLessThan))
		)
			return this.#typeStep(this.#types.angleAssertion());
		this.#continuations.push(load, at, targetAt, Grammar.patternReference);
		return ExpressionMode.heritage;
	}

	#patternReference(
		shape: Shape,
		load: HirOp,
		at: number,
		targetAt: number,
		name: number,
	): number {
		const parenthesized =
			name === NO_NAME &&
			shape === Shape.name &&
			this.#scanner.text[this.#scanner.previousEnd - 1] === ")";
		const types = this.#types;
		if (name === NO_NAME && types?.atAssertion())
			return this.#typeStep(types.tryAssertion(), () =>
				this.#assertedPatternReference(
					shape,
					load,
					at,
					targetAt,
					name,
					parenthesized,
					true,
				),
			);
		return this.#assertedPatternReference(
			shape,
			load,
			at,
			targetAt,
			name,
			parenthesized,
			false,
		);
	}

	#assertedPatternReference(
		shape: Shape,
		load: HirOp,
		at: number,
		targetAt: number,
		name: number,
		parenthesized: boolean,
		asserted: boolean,
	): number {
		const writer = this.#writer;
		const defaultAt = targetAt;
		let store: HirOp;
		let key: number;
		if (name === NO_NAME) {
			if (asserted && (shape === Shape.call || this.#at(Token.Equals)))
				throw this.#invalid(INVALID_ASSIGNMENT);
			if (shape === Shape.call) {
				if (load !== HirOp.LoopValue) {
					this.#patternCall(load, targetAt);
					return Grammar.done;
				}
				if (!this.#strict) {
					writer.emit(HirOp.LoopCallTarget, 0, this.#start);
					return Grammar.done;
				}
				throw this.#invalid(
					this.#at(Token.In)
						? "Invalid left-hand side in for-in"
						: "Invalid left-hand side in for-of",
				);
			}
			this.#checkTarget(shape, INVALID_ASSIGNMENT);
			targetAt = this.#start;
		}
		if (shape === Shape.name) {
			if (name === NO_NAME) {
				name = this.#name;
				const operand = writer.takeBack();
				this.#binder.withdraw(name, writer.length, operand);
			}
			store =
				load !== HirOp.LoopValue && this.#needsTarget(name)
					? HirOp.SetBinding
					: HirOp.WriteBinding;
			if (store === HirOp.SetBinding) this.#use(HirOp.BindingTarget, name, targetAt);
			key = name;
		} else if (shape === Shape.named) {
			writer.flip(HirOp.NamedTarget, this.#lastPosition());
			store = HirOp.SetNamed;
			key = writer.operand(writer.length - 1);
		} else if (shape === Shape.element || shape === Shape.special) {
			writer.takeBack();
			store = HirOp.SetElement;
			key = 0;
		} else throw this.#invalid(INVALID_ASSIGNMENT);
		return this.#patternValue(
			load,
			at,
			targetAt,
			store,
			key,
			name,
			parenthesized,
			defaultAt,
		);
	}

	#patternValue(
		load: HirOp,
		at: number,
		targetAt: number,
		store: HirOp,
		key: number,
		name: number,
		parenthesized: boolean,
		defaultAt = targetAt,
	): number {
		const writer = this.#writer;
		const hasDefault = load === HirOp.PatternElement && this.#at(Token.Equals);
		writer.emit(load, 0, load === HirOp.PatternElement && !hasDefault ? targetAt : at);
		if (hasDefault) {
			this.#continuations.push(load, defaultAt, targetAt, store);
			this.#continuations.push(key, name, Number(parenthesized), Grammar.patternStore);
			return this.#patternDefault(defaultAt);
		}
		const storeAt =
			load === HirOp.LoopValue &&
			at < targetAt &&
			this.#scanner.text.charCodeAt(at) !== 40
				? at
				: targetAt;
		return this.#endPatternTarget(
			load,
			storeAt,
			targetAt,
			store,
			key,
			name,
			parenthesized,
		);
	}

	#endPatternTarget(
		load: HirOp,
		storeAt: number,
		targetAt: number,
		store: HirOp,
		key: number,
		name: number,
		parenthesized: boolean,
	): number {
		const writer = this.#writer;
		if (store === HirOp.WriteBinding || store === HirOp.SetBinding) {
			if (storeAt !== targetAt || parenthesized)
				writer.emit(HirOp.BindingName, 0, targetAt);
			this.#use(store, key, storeAt);
		} else if (store === HirOp.InitializeBinding) this.#initialize(key, name, storeAt);
		else writer.emit(store, key, storeAt);
		if (name !== NO_NAME && load !== HirOp.LoopValue) this.#binder.hold(name);
		if (store !== HirOp.InitializeBinding) writer.emit(HirOp.Drop, 0, targetAt);
		return Grammar.done;
	}

	#patternCall(load: HirOp, position: number): void {
		if (this.#at(Token.Equals) || (load === HirOp.PatternRest && !this.#strict)) {
			if (this.#strict) {
				this.#keyword();
				throw this.#invalid(INVALID_ASSIGNMENT);
			}
			throw new Rejection(
				"syntax",
				INVALID_ASSIGNMENT,
				position,
				this.#scanner.previousEnd,
			);
		}
		// The control diagnoses an invalid covered element when the containing pattern is used.
		const marks = this.#current.patternMarks;
		marks.values[marks.length - 1] = 1;
		this.#writer.emit(HirOp.Drop, 0, position);
	}

	#patternDefault(position: number): number {
		this.#expect(Token.Equals);
		if (this.#current.inParameters)
			this.#current.parameterFlags |= BodyFlag.parameterDefaults;
		const writer = this.#writer;
		writer.open(HirOp.DefaultValue, position);
		this.#enterNesting();
		this.#continuations.push(Grammar.patternDefault);
		return ExpressionMode.assignment;
	}

	/** Declares `name`, which is from `start` to `end`, and returns its slot. */
	#declare(
		kind: LocalKind,
		name: number,
		start: number,
		end: number,
		canRepeat = false,
	): number {
		const shared = this.#shared;
		if (shared === undefined || this.#functionDepth !== 1) {
			const slot = this.#declareLocal(kind, name, start, end, canRepeat);
			// Several written `var` bindings can share the same local slot.
			if (this.#exportDeclaration && this.#isOfProgram) {
				const binding = { name, start, end };
				this.#moduleSyntax.exportName(binding, binding);
			}
			return slot;
		}
		const binder = this.#binder;
		const isFunction = kind === LocalKind.function;
		if (isFunction ? binder.isInBlock : kind !== LocalKind.variable) {
			if (shared.isDeclaredSince(name, binder.scopeStart))
				throw this.#redeclared(name, start, end);
			return this.#declareLocal(kind, name, start, end, canRepeat);
		}
		if (binder.variable(name, start, isFunction) === CONFLICT)
			throw this.#redeclared(name, start, end);
		shared.declare(name, start, isFunction);
		return SHARED;
	}

	#declareLocal(
		kind: LocalKind,
		name: number,
		start: number,
		end: number,
		canRepeat = false,
	): number {
		const binder = this.#binder;
		const { writer } = this.#current;
		const isFunction = kind === LocalKind.function;
		const isHoisted = isFunction ? !binder.isInBlock : kind === LocalKind.variable;
		const isArguments = name === ARGUMENTS && this.#noteArguments(kind);
		if (!isHoisted) {
			const repeated = canRepeat ? binder.blockFunction(name) : UNRESOLVED;
			if (repeated !== UNRESOLVED) return repeated;
			const slot = writer.local(name, kind, start, binder.localScope);
			if (binder.declare(name, slot, undefined, isFunction))
				throw this.#redeclared(name, start, end);
			return slot;
		}
		const known = binder.variable(name, start, isFunction);
		if (known === CONFLICT) throw this.#redeclared(name, start, end);
		if (known !== UNRESOLVED) {
			if (!isFunction && this.#functionDepth === 1 && (this.#module || this.#commonJS))
				(this.#repeatedVariables ??= []).push({ slot: known, start });
			if (!isFunction && writer.localKind(known) === LocalKind.function)
				writer.becomeVariable(known, start);
			return known;
		}
		const localKind = isArguments ? LocalKind.arguments : kind;
		const slot = writer.local(name, localKind, start, binder.variableScope);
		if (isArguments) this.#current.argumentsSlot = slot;
		binder.declareVariable(name, slot, start, isFunction);
		return slot;
	}

	/**
	 * Notes a declaration of `arguments` in the innermost function. Returns whether that is of
	 * the object that the function has, which a `var` is.
	 */
	#noteArguments(kind: LocalKind): boolean {
		const current = this.#current;
		const isFunction = kind === LocalKind.function;
		const isVariable = kind === LocalKind.variable;
		if (isFunction) current.declaresArguments = true;
		else current.mentionsArguments = true;
		if (current.isArrow || (this.#functionDepth === 1 && !this.#commonJS)) return false;
		// Parameters that run code can use the object, whatever the body has.
		if ((current.parameterFlags & BodyFlag.parameterDefaults) !== 0) return false;
		if (!isVariable && !this.#binder.isInBlock) current.hidesArguments = true;
		return isVariable;
	}

	/**
	 * Whether the current token is a `let` or `using` that starts a declaration. Where either
	 * can be a name as well, what follows decides: `let` always binds a word or a pattern, on
	 * this line or the next, and `using` only a word on the same line. Where no declaration can
	 * be, a line break ends a statement that is only `let`, but for a `[`.
	 */
	#startsDeclaration(isPart = false, inLoop = false): boolean {
		const scanner = this.#scanner;
		const isLet = this.#at(Token.Let);
		if (!isLet && !this.#at(Token.Using)) return false;
		if (scanner.flags & TokenFlag.Escaped) return false;
		scanner.mark(this.#checkpoints);
		const next = scanner.scan();
		const isWord = isIdentifierOrKeyword(next) && !isReservedWord(next);
		const isSameLine = !scanner.hasPrecedingLineBreak();
		const starts = isLet
			? next === Token.OpenBracket ||
				((isWord || next === Token.OpenBrace) && (isSameLine || !isPart))
			: isWord &&
				isSameLine &&
				(!inLoop ||
					next !== Token.Of ||
					(scanner.flags & TokenFlag.Escaped) !== 0 ||
					scanner.scan() === Token.Equals);
		scanner.rewind(this.#checkpoints);
		return starts;
	}

	/** Takes the test of a statement, in its parentheses. */
	#startTest(): number {
		this.#expect(Token.OpenParen);
		this.#continuations.push(Grammar.endTest);
		return ExpressionMode.comma;
	}

	#if(links = 0): number {
		// An `else if` is no deeper than the `if` before it.
		const start = this.#scanner.tokenStart;
		this.#completeEmpty(start);
		this.#keyword();
		this.#continuations.push(start, links, Grammar.ifTest);
		return this.#startTest();
	}

	#afterIfBody(links: number): number {
		if (!this.#at(Token.Else)) return this.#endIf(links);
		this.#keyword();
		this.#writer.turn(HirOp.Else);
		if (this.#at(Token.If)) return this.#if(links);
		this.#continuations.push(links, Grammar.endIf);
		return this.#conditionalPart();
	}

	#endIf(links: number): number {
		for (; links > 0; links--) this.#writer.close(HirOp.EndIf);
		return Grammar.done;
	}

	#while(): number {
		const writer = this.#writer;
		this.#binder.openLoop(writer, this.#scanner.tokenStart);
		writer.open(HirOp.While, this.#scanner.tokenStart);
		this.#keyword();
		this.#continuations.push(Grammar.whileTest);
		return this.#startTest();
	}

	#with(start: number, isDynamic = this.#isDynamic, nested = 0): number {
		this.#current.kind |= BodyFlag.containsWith;
		this.#completeEmpty(start);
		this.#keyword();
		this.#continuations.push(start, Number(isDynamic), nested, Grammar.withTest);
		return this.#startTest();
	}

	#afterWithTest(start: number, isDynamic: boolean, nested: number): number {
		this.#writer.open(HirOp.With, start);
		this.#isDynamic = true;
		this.#current.openWiths++;
		if (this.#at(Token.With)) {
			this.#enterNesting();
			return this.#with(this.#scanner.tokenStart, isDynamic, nested + 1);
		}
		this.#continuations.push(Number(isDynamic), nested, Grammar.endWith);
		return this.#startPart();
	}

	#endWith(isDynamic: boolean, nested: number): number {
		for (let remaining = nested; remaining >= 0; remaining--)
			this.#writer.close(HirOp.EndWith);
		this.#depth -= nested;
		this.#isDynamic = isDynamic;
		this.#current.openWiths -= nested + 1;
		return Grammar.done;
	}

	/**
	 * Whether what a `var` starts with can go to an object that has its name: of a `with` between
	 * the declaration and its function, or one around the program that declares it.
	 */
	#isOnObject(slot: number): boolean {
		return this.#isDynamic && (slot === SHARED || this.#current.openWiths > 0);
	}

	#doWhile(): number {
		const writer = this.#writer;
		this.#binder.openLoop(writer, this.#scanner.tokenStart);
		writer.open(HirOp.Do, this.#scanner.tokenStart);
		this.#keyword();
		this.#continuations.push(Grammar.doBody);
		return this.#startLoopBody();
	}

	#for(): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const start = scanner.tokenStart;
		this.#keyword();
		const isAwait = this.#at(Token.Await);
		if (isAwait) {
			if (!this.#awaits()) throw this.#invalid("Unexpected reserved word");
			this.#keyword();
		}
		this.#expect(Token.OpenParen);
		const resource = this.#resourceOp(true);
		const isLexical =
			resource !== undefined ||
			this.#at(Token.Const) ||
			(this.#at(Token.Let) && this.#startsDeclaration());
		const isVar = this.#at(Token.Var);
		const iteration = this.#patternProbe.iteration(
			scanner,
			this.#checkpoints,
			isLexical || isVar,
			this.#skimMode(),
		);
		if (
			iteration !== Token.Semicolon &&
			!(
				iteration === Token.Of &&
				!isAwait &&
				!isLexical &&
				!isVar &&
				this.#asyncForHead()
			)
		) {
			return this.#forEach(start, iteration, isAwait, isLexical, isVar, resource);
		}
		if (isAwait) throw this.#invalid("Expected of in for await");
		if (isLexical) {
			this.#binder.openScope(writer, start, ScopeKind.loop);
		}
		if (resource !== undefined) this.#openResources(start);
		const headDepth = this.#headDepth;
		this.#headDepth = this.#depth;
		const flags =
			(isLexical ? LoopFlag.lexical : 0) |
			(resource !== undefined ? LoopFlag.resource : 0);
		if (this.#at(Token.Semicolon)) return this.#afterForHead(start, flags, headDepth);
		this.#continuations.push(start, flags, headDepth, Grammar.forHead);
		if (resource !== undefined || this.#at(Token.Const))
			return this.#declarations(LocalKind.const, resource);
		if (isLexical) return this.#declarations(LocalKind.let);
		if (this.#at(Token.Var)) return this.#declarations(LocalKind.variable);
		return this.#effect();
	}

	#afterForHead(start: number, flags: number, headDepth: number): number {
		const writer = this.#writer;
		if (this.#atIteration()) throw this.#unsupported("A loop over what something has");
		this.#headDepth = headDepth;
		this.#expect(Token.Semicolon);
		this.#binder.openLoop(writer, start);
		writer.open(HirOp.For, start);
		if (this.#at(Token.Semicolon)) writer.turn(HirOp.ForEver);
		else {
			this.#continuations.push(flags, Grammar.forTest);
			return ExpressionMode.comma;
		}
		return this.#forUpdate(flags);
	}

	#forUpdate(flags: number): number {
		this.#expect(Token.Semicolon);
		if (!this.#at(Token.CloseParen)) {
			this.#binder.startUpdate(this.#writer);
			this.#continuations.push(flags, Grammar.forUpdate);
			return this.#effect();
		}
		return this.#forBody(flags);
	}

	#forBody(flags: number): number {
		this.#expect(Token.CloseParen);
		this.#writer.turn(HirOp.ForBody);
		this.#continuations.push(flags, Grammar.forEnd);
		return this.#startLoopBody();
	}

	#asyncForHead(): boolean {
		const scanner = this.#scanner;
		if (!this.#at(Token.Async) || scanner.flags & TokenFlag.Escaped) return false;
		scanner.mark(this.#checkpoints);
		try {
			if (scanner.scan() !== Token.Of) return false;
			if (scanner.hasPrecedingLineBreak())
				throw this.#invalid("Invalid left-hand side in for-of");
			scanner.scan();
			if (!this.#at(Token.EqualsGreaterThan) || scanner.hasPrecedingLineBreak())
				throw this.#invalid("Expected '=>'");
			return true;
		} finally {
			scanner.rewind(this.#checkpoints);
		}
	}

	#forEach(
		start: number,
		iteration: Token,
		isAwait: boolean,
		lexical: boolean,
		variable: boolean,
		resource?: ResourceOp,
	): number {
		const scanner = this.#scanner;
		const leftAt = scanner.tokenStart;
		const isIn = iteration === Token.In;
		const assignmentStartsWithLet =
			!lexical &&
			!variable &&
			this.#at(Token.Let) &&
			!(scanner.flags & TokenFlag.Escaped);
		if (assignmentStartsWithLet && this.#strict) {
			scanner.scan();
			throw this.#invalid(
				'Identifier "let" disallowed as left-hand side expression in strict mode',
			);
		}
		if (isIn && resource !== undefined)
			throw this.#invalid("A resource binding needs a for-of loop");
		if (resource === HirOp.AwaitUsing) {
			if (!this.#awaits())
				throw this.#invalid("Unexpected await using outside an async body");
			this.#keyword();
		}
		const kind = lexical
			? resource !== undefined || this.#at(Token.Const)
				? LocalKind.const
				: LocalKind.let
			: variable
				? LocalKind.variable
				: undefined;
		if (kind !== undefined) this.#keyword();
		const flags =
			(lexical ? LoopFlag.lexical : 0) |
			(resource !== undefined ? LoopFlag.resource : 0) |
			(isAwait ? LoopFlag.awaits : 0) |
			(assignmentStartsWithLet ? LoopFlag.startsWithLet : 0);
		if (variable && isIn && !this.#strict && this.#isIdentifier()) {
			scanner.mark(this.#checkpoints);
			const initialized = scanner.scan() === Token.Equals;
			scanner.rewind(this.#checkpoints);
			if (initialized) {
				const { tokenStart, tokenEnd } = scanner;
				const name = this.#bindingName();
				const slot = this.#declare(LocalKind.variable, name, tokenStart, tokenEnd);
				this.#expect(Token.Equals);
				if (this.#isOnObject(slot)) this.#use(HirOp.BindingTarget, name, tokenStart);
				const headDepth = this.#headDepth;
				this.#headDepth = this.#depth;
				this.#continuations.push(start, iteration, flags, leftAt);
				this.#continuations.push(name, slot, tokenStart, headDepth);
				this.#continuations.push(Grammar.iterationInit);
				return ExpressionMode.assignment;
			}
		}
		return this.#iterationHead(
			start,
			iteration,
			flags,
			kind,
			leftAt,
			resource,
			NO_NAME,
			UNRESOLVED,
			leftAt,
		);
	}

	#iterationHead(
		start: number,
		iteration: Token,
		flags: number,
		kind: LocalKind | undefined,
		leftAt: number,
		resource: ResourceOp | undefined,
		legacyName: number,
		legacySlot: number,
		legacyAt: number,
	): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const isIn = iteration === Token.In;
		const isAwait = (flags & LoopFlag.awaits) !== 0;
		const lexical = (flags & LoopFlag.lexical) !== 0;
		const loopPc = writer.length;
		writer.open(isAwait ? HirOp.ForAwaitOf : isIn ? HirOp.ForIn : HirOp.ForOf, start);
		binder.openLoop(writer, start);
		if (lexical) binder.openScope(writer, leftAt, ScopeKind.loop);
		const names: Array<number> | undefined = lexical ? [] : undefined;
		if (legacySlot !== UNRESOLVED) {
			writer.emit(HirOp.LoopValue, 0, leftAt);
			this.#initializeLoopVar(legacySlot, legacyName, leftAt, legacyAt, false);
		} else if (resource !== undefined) {
			this.#openResources(start);
			const { tokenStart, tokenEnd } = scanner;
			const name = this.#bindingName();
			if (name === LET)
				throw new Rejection(
					"syntax",
					"'A lexical declaration can't define a 'let' binding",
					tokenStart,
					tokenEnd,
				);
			const slot = this.#declare(LocalKind.const, name, tokenStart, tokenEnd);
			names!.push(name);
			writer.emit(HirOp.LoopValue, 0, leftAt);
			this.#registerResource(resource, leftAt);
			this.#initialize(slot, name, leftAt);
		} else if (this.#atPattern(kind !== undefined)) {
			this.#resumeIterationTarget(start, iteration, flags, kind, loopPc, names);
			this.#continuations.push(leftAt, iteration, Grammar.iterationPattern);
			return this.#pattern(kind, names);
		} else {
			this.#resumeIterationTarget(start, iteration, flags, kind, loopPc, names);
			return this.#patternTarget(kind, HirOp.LoopValue, leftAt, NO_NAME, 0, names);
		}
		return this.#iterationSource(start, iteration, flags, kind, loopPc, names);
	}

	#resumeIterationTarget(
		start: number,
		iteration: Token,
		flags: number,
		kind: LocalKind | undefined,
		loopPc: number,
		names: Array<number> | undefined,
	): void {
		if (names !== undefined) (this.#iterationNames ??= []).push(names);
		this.#continuations.push(start, iteration, flags, kind ?? -1);
		this.#continuations.push(loopPc, Grammar.iterationTarget);
	}

	#iterationSource(
		start: number,
		iteration: Token,
		flags: number,
		kind: LocalKind | undefined,
		loopPc: number,
		names: Array<number> | undefined,
	): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const isIn = iteration === Token.In;
		if (!this.#at(iteration)) throw this.#unexpected();
		if ((flags & LoopFlag.startsWithLet) !== 0 && !isIn)
			throw this.#invalid("The left-hand side of a for-of loop may not start with 'let'");
		const escaped = (scanner.flags & TokenFlag.Escaped) !== 0;
		if ((flags & LoopFlag.awaits) !== 0 && (isIn || escaped)) {
			if (isIn && !escaped) this.#keyword();
			throw this.#invalid(
				"for await (... of ...) is only valid in async functions and async generators",
			);
		}
		if (escaped) throw this.#invalid("Expected ';'");
		this.#keyword();
		writer.turn(HirOp.LoopObject, start);
		const rightAt = scanner.tokenStart;
		if ((flags & LoopFlag.lexical) !== 0) {
			binder.openScope(writer, start, ScopeKind.iterated);
			for (const name of names!) {
				const slot = writer.local(name, kind!, rightAt, start);
				binder.declare(name, slot);
				writer.emit(HirOp.LoopTdz, slot, rightAt);
			}
		}
		const mark = binder.captures;
		this.#continuations.push(start, flags, loopPc, mark);
		this.#continuations.push(Grammar.iterationValue);
		return isIn ? ExpressionMode.comma : ExpressionMode.assignment;
	}

	#iterationBody(start: number, flags: number, loopPc: number, mark: number): number {
		const writer = this.#writer;
		const binder = this.#binder;
		const source = this.#start;
		if ((flags & LoopFlag.lexical) !== 0) binder.closeScope(writer);
		binder.ahead(mark, loopPc, start);
		this.#expect(Token.CloseParen);
		writer.turn(HirOp.LoopBody, source);
		this.#continuations.push(flags, Grammar.iterationEnd);
		return this.#startLoopBody();
	}

	#endFor(flags: number, end: typeof HirOp.EndFor | typeof HirOp.EndIteration): number {
		if (end === HirOp.EndFor) this.#writer.close(end);
		if ((flags & LoopFlag.resource) !== 0) this.#closeResources();
		if (end === HirOp.EndIteration) this.#writer.close(end);
		this.#binder.closeLoop(this.#writer);
		if ((flags & LoopFlag.lexical) !== 0) this.#binder.closeScope(this.#writer);
		return Grammar.done;
	}

	#initializeLoopVar(
		slot: number,
		name: number,
		position: number,
		nameAt: number,
		reference: boolean,
	): void {
		if (!this.#isOnObject(slot) && !this.#binder.isCaught(name)) {
			this.#initialize(slot, name, position);
			return;
		}
		if (nameAt !== position) this.#writer.emit(HirOp.BindingName, 0, nameAt);
		this.#use(reference ? HirOp.SetBinding : HirOp.WriteBinding, name, position);
		this.#writer.emit(HirOp.Drop, 0, position);
	}

	/** Whether the head of a `for` turns out to be that of a `for`-`in` or `for`-`of`. */
	#atIteration(): boolean {
		return this.#headDepth === this.#depth && (this.#at(Token.In) || this.#at(Token.Of));
	}

	/** Takes an expression in the head of a `for` that has a value which nothing uses. */
	#effect(): number {
		this.#continuations.push(this.#scanner.tokenStart, Grammar.effectEnd);
		return ExpressionMode.comma;
	}

	#startLoopBody(): number {
		this.#current.targets.push(JumpRegion.loop);
		this.#continuations.push(Grammar.endLoopBody);
		return this.#startPart();
	}

	/** Takes a `break` or `continue`, whose operation is `op`. */
	#jump(op: typeof HirOp.Break | typeof HirOp.Continue): void {
		const scanner = this.#scanner;
		const { targets, labels } = this.#current;
		const { tokenStart: start, tokenEnd: end } = scanner;
		this.#keyword();
		let target: number | undefined;
		if (this.#isIdentifier() && !scanner.hasPrecedingLineBreak()) {
			target = labels.get(scanner.name);
			const label = this.#names.text(scanner.name);
			if (target === undefined) throw this.#invalid(`Undefined label '${label}'`);
			if (op === HirOp.Continue && targets[target] !== JumpRegion.loop)
				throw this.#invalid(
					`Illegal continue statement: '${label}' does not denote an iteration statement`,
				);
			this.#labelName(scanner.name, scanner.tokenStart);
			scanner.scan();
		} else {
			target = targets.lastIndexOf(JumpRegion.loop);
			if (op === HirOp.Break)
				target = Math.max(target, targets.lastIndexOf(JumpRegion.selection));
			if (target < 0)
				throw new Rejection(
					"syntax",
					op === HirOp.Break
						? "Illegal break statement"
						: "Illegal continue statement: no surrounding iteration statement",
					start,
					end,
				);
		}
		this.#semicolon();
		this.#writer.emit(op, targets.length - 1 - target, start);
	}

	/**
	 * Takes the statement after a label and the other labels that it has. The first one is from
	 * `start` to `end`, and was just read as an expression. A loop is what its labels name by
	 * itself, as `continue` needs. Any other statement is made one.
	 */
	#labeled(start: number, end: number, isPart: boolean): number {
		const scanner = this.#scanner;
		const { writer, targets } = this.#current;
		const operand = writer.takeBack();
		this.#binder.withdraw(this.#name, writer.length, operand);
		const names: Array<number> = [];
		this.#label(names, this.#name, start, end);
		while (this.#isIdentifier()) {
			const { name, tokenStart, tokenEnd } = scanner;
			scanner.mark(this.#checkpoints);
			const isLabel = scanner.scan() === Token.Colon;
			scanner.rewind(this.#checkpoints);
			if (!isLabel) break;
			scanner.scan();
			this.#label(names, name, tokenStart, tokenEnd);
		}
		const isLoop = this.#at(Token.While) || this.#at(Token.Do) || this.#at(Token.For);
		if (this.#at(Token.Function)) {
			if (isPart) throw this.#functionAsPart();
			(this.#labelGroups ??= []).push(names);
			this.#continuations.push(Grammar.endLabeledFunction);
			return this.#sloppyStatementFunction();
		}
		if (!isLoop) {
			writer.open(HirOp.Label, start);
			targets.push(JumpRegion.label);
		}
		this.#enterNesting();
		(this.#labelGroups ??= []).push(names);
		this.#continuations.push(Number(isLoop), Grammar.endLabel);
		return Grammar.singleStatement;
	}

	#endLabel(isLoop: boolean): number {
		const { targets, labels, writer } = this.#current;
		const names = this.#labelGroups!.pop()!;
		this.#depth--;
		if (!isLoop) {
			targets.pop();
			writer.close(HirOp.EndLabel);
		}
		for (const name of names) labels.delete(name);
		return Grammar.done;
	}

	/** Adds a label of the next statement, whose `:` is the current token, to its `names`. */
	#label(names: Array<number>, name: number, start: number, end: number): void {
		const { targets, labels } = this.#current;
		if (labels.has(name))
			throw new Rejection(
				"syntax",
				`Label '${this.#names.text(name)}' has already been declared`,
				start,
				end,
			);
		labels.set(name, targets.length);
		names.push(name);
		this.#labelName(name, start);
		this.#scanner.scan();
	}

	#labelName(name: number, position: number): void {
		const writer = this.#writer;
		writer.emit(HirOp.LabelName, writer.name(name, position), position);
	}

	#assignment(mode: number = ExpressionMode.assignment): Shape {
		this.#drive(mode);
		return this.#shape;
	}

	/** Only the steps of nearly every file, for the same reason as `#runDrive`. */
	#grammarStep(step: number): number {
		const frames = this.#continuations;
		switch (step) {
			case Grammar.statementList:
				return this.#listItem(false);
			case Grammar.statement:
				return this.#startStatement(false, false);
			case Grammar.expressionStatement: {
				const at = frames.drop(4);
				const { values } = frames;
				return this.#endExpressionStatement(
					values[at]!,
					values[at + 1]!,
					values[at + 2] !== 0,
					values[at + 3] as Token,
				);
			}
			case Grammar.declarationValue: {
				const at = frames.drop(8);
				const { values } = frames;
				return this.#endDeclarationValue(
					values[at] as LocalKind,
					values[at + 1]!,
					(values[at + 2] as ResourceOp | 0) || undefined,
					values[at + 3]!,
					values[at + 4]!,
					values[at + 5]!,
					values[at + 6]!,
					values[at + 7] !== 0,
				);
			}
			case Grammar.declarationEnd:
				this.#semicolon();
				return Grammar.done;
			case Grammar.returnValue:
				return this.#endValueStatement(HirOp.Return, frames.pop());
			case Grammar.endFunctionList:
				return this.#endFunctionList(frames.pop());
			case Grammar.functionBody: {
				const at = frames.drop(3);
				const { values } = frames;
				return this.#startFunctionBody(values[at]!, values[at + 1]!, values[at + 2]!);
			}
			case Grammar.endFunction: {
				const at = frames.drop(4);
				const { values } = frames;
				return this.#endFunction(
					values[at]!,
					values[at + 1]!,
					values[at + 2]!,
					values[at + 3]!,
				);
			}
			case Grammar.arrow:
				return this.#arrow();
			case Grammar.arrowHead: {
				const inHead = frames.pop() !== 0;
				const start = frames.pop();
				const types = this.#types;
				return types !== undefined && this.#at(Token.Colon)
					? this.#typedArrowBody(types, start, inHead, this.#formalCount)
					: this.#arrowBody(start, inHead, this.#formalCount);
			}
			case Grammar.arrowValue: {
				const at = frames.drop(4);
				const { values } = frames;
				const start = values[at]!;
				const parameters = values[at + 1]!;
				const hasPrologue = values[at + 2] !== 0;
				this.#headDepth = values[at + 3]!;
				this.#current.entry = hasPrologue ? start : this.#expressionEntry(this.#shape);
				this.#writer.emit(HirOp.Return, 0, this.#start);
				return this.#endArrow(
					this.#closeFunction(parameters, this.#scanner.previousEnd),
					start,
				);
			}
			case Grammar.arrowBlock: {
				const at = frames.drop(3);
				const { values } = frames;
				const start = values[at]!;
				const parameters = values[at + 1]!;
				const hasPrologue = values[at + 2] !== 0;
				if (hasPrologue) this.#current.entry = start;
				const written = this.#closeFunction(parameters, this.#scanner.tokenEnd);
				this.#scanner.scan();
				return this.#endArrow(written, start);
			}
			case Grammar.endTest:
				this.#expect(Token.CloseParen);
				return Grammar.done;
			case Grammar.endPart:
				this.#depth--;
				return Grammar.done;
			case Grammar.singleStatement:
				return this.#startStatement(true, false);
			case Grammar.ifTest: {
				const links = frames.pop();
				this.#writer.open(HirOp.If, frames.pop());
				frames.push(links + 1, Grammar.ifBody);
				return this.#conditionalPart();
			}
			case Grammar.ifBody:
				return this.#afterIfBody(frames.pop());
			case Grammar.endBlock:
				return this.#endBlock();
			case Grammar.endResources:
				this.#closeResources();
				return Grammar.done;
			case Grammar.endLoopBody:
				this.#current.targets.pop();
				return Grammar.done;
			case Grammar.endTopLevelFunction: {
				const exportedAs = frames.pop();
				return this.#endTopLevelFunction(this.#closedFunction!, frames.pop(), exportedAs);
			}
			case Grammar.objectMethod:
				return this.#objectMethod(this.#methodMode);
			case Grammar.endObjectMethod: {
				const mode = frames.pop();
				return this.#endObjectMethod(this.#closedFunction!, frames.pop(), mode);
			}
			default:
				return this.#controlStep(step);
		}
	}

	#controlStep(step: number): number {
		const frames = this.#continuations;
		switch (step) {
			case Grammar.clauseStatement:
				return this.#startStatement(false, true);
			case Grammar.clauseList:
				return this.#listItem(true);
			case Grammar.throwValue:
				return this.#endValueStatement(HirOp.Throw, frames.pop());
			case Grammar.endIf:
				return this.#endIf(frames.pop());
			case Grammar.whileTest:
				this.#writer.turn(HirOp.WhileBody);
				frames.push(Grammar.endWhile);
				return this.#startLoopBody();
			case Grammar.endWhile:
				this.#writer.close(HirOp.EndWhile);
				this.#binder.closeLoop(this.#writer);
				return Grammar.done;
			case Grammar.doBody:
				this.#writer.turn(HirOp.DoTest);
				if (!this.#at(Token.While)) throw this.#unexpected();
				this.#keyword();
				frames.push(Grammar.endDo);
				return this.#startTest();
			case Grammar.endDo:
				this.#accept(Token.Semicolon);
				this.#writer.close(HirOp.EndDo);
				this.#binder.closeLoop(this.#writer);
				return Grammar.done;
			case Grammar.withTest: {
				const nested = frames.pop();
				const isDynamic = frames.pop() !== 0;
				return this.#afterWithTest(frames.pop(), isDynamic, nested);
			}
			case Grammar.endWith: {
				const nested = frames.pop();
				return this.#endWith(frames.pop() !== 0, nested);
			}
			case Grammar.tryBody:
				return this.#afterTryBody();
			case Grammar.catchBody:
				this.#binder.closeScope(this.#writer);
				return this.#finally(true);
			case Grammar.endTry:
				this.#writer.close(HirOp.EndTry);
				return Grammar.done;
			case Grammar.switchTest:
				return this.#afterSwitchTest(frames.pop());
			case Grammar.switchClause: {
				const defaultSeen = frames.pop() !== 0;
				const entered = frames.pop();
				return this.#switchClause(frames.pop(), entered, defaultSeen);
			}
			case Grammar.switchCase: {
				const mark = frames.pop();
				const defaultSeen = frames.pop() !== 0;
				const entered = frames.pop();
				const head = frames.pop();
				this.#binder.ahead(mark, head, entered);
				this.#writer.turn(HirOp.CaseBody, this.#start);
				return this.#switchClauseBody(head, entered, defaultSeen);
			}
			case Grammar.switchClauseBody:
				this.#writer.close(HirOp.EndCaseBody);
				return Grammar.done;
			case Grammar.endLabel:
				return this.#endLabel(frames.pop() !== 0);
			case Grammar.staticBlock:
				return this.#endStaticBlock();
			case Grammar.effectEnd:
				this.#writer.emit(HirOp.Drop, 0, frames.pop());
				return Grammar.done;
			case Grammar.forHead: {
				const headDepth = frames.pop();
				const flags = frames.pop();
				return this.#afterForHead(frames.pop(), flags, headDepth);
			}
			case Grammar.forTest:
				this.#writer.turn(HirOp.ForTest);
				return this.#forUpdate(frames.pop());
			case Grammar.forUpdate:
				this.#binder.endUpdate(this.#writer);
				return this.#forBody(frames.pop());
			case Grammar.forEnd:
				return this.#endFor(frames.pop(), HirOp.EndFor);
			case Grammar.iterationInit: {
				this.#headDepth = frames.pop();
				const legacyAt = frames.pop();
				const legacySlot = frames.pop();
				const legacyName = frames.pop();
				const leftAt = frames.pop();
				const flags = frames.pop();
				const iteration = frames.pop() as Token;
				const start = frames.pop();
				this.#initializeLoopVar(
					legacySlot,
					legacyName,
					legacyAt,
					legacyAt,
					this.#isOnObject(legacySlot),
				);
				return this.#iterationHead(
					start,
					iteration,
					flags,
					LocalKind.variable,
					leftAt,
					undefined,
					legacyName,
					legacySlot,
					legacyAt,
				);
			}
			case Grammar.iterationValue: {
				const mark = frames.pop();
				const loopPc = frames.pop();
				const flags = frames.pop();
				return this.#iterationBody(frames.pop(), flags, loopPc, mark);
			}
			case Grammar.iterationEnd:
				return this.#endFor(frames.pop(), HirOp.EndIteration);
			case Grammar.iterationPattern: {
				const iteration = frames.pop() as Token;
				const leftAt = frames.pop();
				this.#patternInput(leftAt, iteration);
				this.#writer.emit(HirOp.LoopValue, 0, leftAt);
				this.#endPattern();
				this.#writer.emit(HirOp.Drop, 0, leftAt);
				return Grammar.done;
			}
			case Grammar.iterationTarget: {
				const loopPc = frames.pop();
				const kind = this.#optionalLocalKind(frames.pop());
				const flags = frames.pop();
				const iteration = frames.pop() as Token;
				const names =
					(flags & LoopFlag.lexical) !== 0 ? this.#iterationNames!.pop()! : undefined;
				return this.#iterationSource(frames.pop(), iteration, flags, kind, loopPc, names);
			}
			default:
				return this.#rareStep(step);
		}
	}

	#rareStep(step: number): number {
		const frames = this.#continuations;
		switch (step) {
			case Grammar.erasedExpression:
				return this.#startErasedExpression();
			case Grammar.endErasedExpression:
				return this.#endErasedExpression();
			case Grammar.functionDirectiveTypes:
				return this.#functionDirective();
			case Grammar.asyncTypedIdentifier:
				return this.#asyncTypedIdentifier();
			case Grammar.formalsAfterType: {
				const arity = frames.pop();
				const prologue = frames.pop();
				const count = frames.pop();
				return this.#formals(frames.pop(), count, prologue, arity);
			}
			case Grammar.nextDeclarationAfterType: {
				const resource = frames.pop() || undefined;
				const start = frames.pop();
				return this.#nextDeclaration(
					frames.pop() as LocalKind,
					start,
					resource as ResourceOp | undefined,
				);
			}
			case Grammar.functionExpression:
				return this.#functionExpression();
			case Grammar.endFunctionExpression:
				return this.#endFunctionExpression(this.#closedFunction!, frames.pop());
			case Grammar.directive: {
				const beforeTypes = frames.pop();
				const before = frames.pop();
				const end = frames.pop();
				return this.#endDirective(frames.pop(), end, before, beforeTypes)
					? this.#functionDirective()
					: this.#afterDirectives();
			}
			case Grammar.endFunctionDeclaration: {
				const isPlain = frames.pop() !== 0;
				const nameStart = frames.pop();
				const local = frames.pop();
				const slot = frames.pop();
				return this.#endFunctionDeclaration(
					this.#closedFunction!,
					frames.pop(),
					slot,
					local,
					nameStart,
					isPlain,
				);
			}
			case Grammar.endConditionalFunction:
				this.#binder.closeScope(this.#writer);
				return Grammar.done;
			case Grammar.endLabeledFunction:
				for (const name of this.#labelGroups!.pop()!) this.#current.labels.delete(name);
				return Grammar.done;
			case Grammar.formalDefault: {
				const position = frames.pop();
				const name = frames.pop();
				const arity = frames.pop();
				const prologue = frames.pop();
				const count = frames.pop();
				return this.#endFormalDefault(
					frames.pop(),
					count,
					prologue,
					arity,
					name,
					position,
				);
			}
			case Grammar.classExpression:
				return this.#startClassExpression();
			case Grammar.endClassDeclaration: {
				const nameAt = frames.pop();
				const name = frames.pop();
				this.#initialize(frames.pop(), name, nameAt);
				return Grammar.done;
			}
			case Grammar.classHeritage: {
				const index = frames.pop();
				const strict = frames.pop() !== 0;
				const slot = frames.pop();
				const name = frames.pop();
				return this.#classBody(frames.pop(), name, slot, strict, index, true);
			}
			case Grammar.classElements:
				return this.#classElements();
			case Grammar.endClass: {
				const body = frames.pop();
				const strict = frames.pop() !== 0;
				const slot = frames.pop();
				return this.#endClass(frames.pop(), slot, strict, body);
			}
			case Grammar.memberKey: {
				const count = frames.pop();
				this.#endMemberKey(frames.pop(), count);
				const mode = frames.pop();
				const modifiers = frames.pop();
				return this.#classElementAfterKey(
					frames.pop(),
					modifiers,
					mode,
					Token.OpenBracket,
					NO_NAME,
					0,
					0,
				);
			}
			case Grammar.classMethod: {
				const privateMethod = frames.pop();
				const member = frames.pop();
				const mode = frames.pop();
				const start = frames.pop();
				return this.#endClassMethod(
					this.#closedFunction!,
					frames.pop(),
					start,
					mode,
					member,
					privateMethod,
				);
			}
			case Grammar.staticField: {
				const initializer = frames.pop() as Initializer;
				const annotationAt = frames.pop();
				const nameEnd = frames.pop();
				return this.#endStaticField(
					initializer,
					nameEnd,
					annotationAt,
					frames.pop() !== 0,
					true,
				);
			}
			case Grammar.instanceField: {
				const valueStart = frames.pop();
				const annotationAt = frames.pop();
				const nameEnd = frames.pop();
				const isModifier = frames.pop() !== 0;
				return this.#endInstanceField(
					frames.pop(),
					valueStart,
					nameEnd,
					annotationAt,
					isModifier,
				);
			}
			case Grammar.declarationPatternValue: {
				const hasBindings = frames.pop() !== 0;
				const from = frames.pop();
				const patternStart = frames.pop();
				const start = frames.pop();
				const statement = frames.pop();
				return this.#endDeclarationPattern(
					frames.pop() as LocalKind,
					statement,
					start,
					patternStart,
					from,
					hasBindings,
				);
			}
			case Grammar.patternItems: {
				const pattern = frames.pop();
				const catchBinding = frames.pop() !== 0;
				return this.#patternItems(
					this.#optionalLocalKind(frames.pop()),
					catchBinding,
					pattern,
				);
			}
			case Grammar.patternDone:
				this.#patternNames!.pop();
				return Grammar.done;
			case Grammar.patternChild: {
				const head = frames.pop();
				const load = frames.pop() as HirOp;
				const at = frames.pop();
				return this.#patternChildInput(frames.pop(), at, load, head);
			}
			case Grammar.patternChildValue: {
				const input = frames.pop();
				const head = frames.pop();
				return this.#endPatternChild(frames.pop(), head, input);
			}
			case Grammar.patternKey: {
				const first = frames.pop() !== 0;
				const pattern = frames.pop();
				const catchBinding = frames.pop() !== 0;
				return this.#endPatternKey(
					this.#optionalLocalKind(frames.pop()),
					catchBinding,
					pattern,
					first,
				);
			}
			case Grammar.patternElement: {
				const load = frames.pop() as HirOp;
				const pattern = frames.pop();
				const catchBinding = frames.pop() !== 0;
				const kind = this.#optionalLocalKind(frames.pop());
				const close =
					this.#writer.op(pattern) === HirOp.ArrayPattern
						? Token.CloseBracket
						: Token.CloseBrace;
				this.#patternSeparator(close, load);
				return this.#patternItems(kind, catchBinding, pattern);
			}
			case Grammar.patternReference: {
				const targetAt = frames.pop();
				const at = frames.pop();
				return this.#patternReference(
					this.#shape,
					frames.pop() as HirOp,
					at,
					targetAt,
					NO_NAME,
				);
			}
			case Grammar.patternStore: {
				const parenthesized = frames.pop() !== 0;
				const name = frames.pop();
				const key = frames.pop();
				const store = frames.pop() as HirOp;
				const targetAt = frames.pop();
				const storeAt = frames.pop();
				return this.#endPatternTarget(
					frames.pop() as HirOp,
					storeAt,
					targetAt,
					store,
					key,
					name,
					parenthesized,
				);
			}
			case Grammar.patternDefault:
				this.#depth--;
				this.#writer.close(HirOp.EndDefault);
				return Grammar.done;
			case Grammar.assignmentPattern:
				return this.#pattern(undefined);
			case Grammar.catchPattern: {
				const start = frames.pop();
				this.#patternInput(start);
				this.#writer.emit(HirOp.Caught, 0, start);
				this.#endPattern();
				this.#writer.emit(HirOp.Drop, 0, start);
				return this.#catchBlock(true);
			}
			case Grammar.formalPattern:
			case Grammar.formalPatternValue: {
				const rest = frames.pop() !== 0;
				const position = frames.pop();
				const arity = frames.pop();
				const prologue = frames.pop();
				const count = frames.pop();
				const start = frames.pop();
				return step === Grammar.formalPattern
					? this.#formalPattern(start, count, prologue, arity, position, rest)
					: this.#endFormalPattern(start, count, prologue, arity, position, rest);
			}
			case Grammar.declarationPattern: {
				const hasBindings = frames.pop() !== 0;
				const patternStart = frames.pop();
				const start = frames.pop();
				const statement = frames.pop();
				return this.#declarationPatternInput(
					frames.pop() as LocalKind,
					statement,
					start,
					patternStart,
					hasBindings,
				);
			}
			case Grammar.import:
			case Grammar.importConstructor:
				return this.#importExpression(
					this.#scanner.tokenStart,
					step === Grammar.importConstructor,
				);
			case Grammar.importSource: {
				const phase = frames.pop();
				const before = frames.pop();
				return this.#importSource(frames.pop(), before, phase);
			}
			case Grammar.importOptions: {
				const from = frames.pop();
				const isAliased = frames.pop() === 1;
				const name = frames.pop();
				const phase = frames.pop();
				const sourceStart = frames.pop();
				const dataType =
					name === NO_NAME ? undefined : importDataType(this.#writer, from);
				const specifier = name === NO_NAME ? undefined : this.#writer.nameText(name);
				this.#accept(Token.Comma);
				return this.#endImport(
					frames.pop(),
					sourceStart,
					specifier,
					isAliased,
					phase,
					true,
					dataType,
				);
			}
			case Grammar.super:
			case Grammar.superConstructor:
				this.#current.kind |= BodyFlag.containsSuper;
				return this.#superReference(step === Grammar.superConstructor);
			case Grammar.superKey: {
				const accessAt = frames.pop();
				const at = frames.pop();
				const start = frames.pop();
				const readAt = this.#position(this.#shape);
				this.#depth--;
				this.#storeAt = this.#scanner.tokenStart;
				this.#expect(Token.CloseBracket);
				return this.#endSuperReference(
					start,
					at,
					accessAt,
					readAt,
					accessAt,
					Shape.element,
				);
			}
			case Grammar.superArgument: {
				this.#writer.close(HirOp.EndArrayValue, this.#start, frames.pop());
				if (!this.#accept(Token.Comma) && !this.#at(Token.CloseParen))
					throw this.#unexpected();
				const derived = frames.pop() !== 0;
				return this.#superArguments(frames.pop(), derived);
			}
			case Grammar.statementBoundary: {
				const from = frames.pop();
				const start = frames.pop();
				this.#recordStatement(frames.pop(), start, from);
				return Grammar.done;
			}
			case Grammar.endBoundaryList:
				this.#statementListAt = frames.pop();
				return Grammar.done;
			default:
				throw new Error("Unknown grammar continuation");
		}
	}

	#optionalLocalKind(kind: number): LocalKind | undefined {
		return kind === -1 ? undefined : (kind as LocalKind);
	}

	/** Suspended expressions own an operator fence even when a child changes the active writer. */
	#drive(step: number, frameBase = this.#continuations.length): void {
		for (;;) {
			try {
				this.#runDrive(step, frameBase);
				return;
			} catch (error) {
				step = this.#unwindErasedExpression(error);
			}
		}
	}

	/**
	 * V8 drops the optimized code of this loop, and compiles all of it again, when a branch first
	 * runs after that was made. So it has only what nearly every expression needs. The rest is
	 * behind a call that all of it shares, which is known to V8 from the first file on.
	 */
	#runDrive(step: number, frameBase: number): void {
		const scanner = this.#scanner;
		let writer = this.#writer;
		const waiting = this.#waiting;
		const frames = this.#continuations;
		let outer = waiting.length;
		let mode = step;
		let stage: number =
			step === Grammar.done || step >= Grammar.statement
				? ExpressionStage.grammar
				: ExpressionStage.operand;
		let shape: Shape = Shape.value;
		let start = scanner.tokenStart;
		let end = scanner.tokenEnd;
		for (;;) {
			switch (stage) {
				case ExpressionStage.grammar:
					if (step === Grammar.done) {
						if (frames.length === frameBase) return;
						if (frames.at(-1) < Grammar.statement) {
							writer = this.#writer;
							stage = ExpressionStage.resume;
							continue;
						}
						step = frames.pop();
					}
					if (step >= Grammar.statement) {
						step = this.#grammarStep(step);
						continue;
					}
					writer = this.#writer;
					if (this.#isOneToken(step)) {
						this.#primary(false, false, false);
						step = Grammar.done;
						continue;
					}
					outer = waiting.length;
					mode = step;
					stage = ExpressionStage.operand;
					continue;
				case ExpressionStage.operand: {
					const isAssignment = mode < ExpressionMode.constructor;
					if (isAssignment) {
						while (this.#atUnary()) {
							const { token, tokenStart } = scanner;
							waiting.push(tokenStart, token, tokenStart, Precedence.unary);
							this.#keyword();
						}
					}
					start = scanner.tokenStart;
					end = scanner.tokenEnd;
					this.#chain = 0;
					const canBeArrow =
						isAssignment &&
						(waiting.length === outer || waiting.at(-1) <= Precedence.assignment);
					const conditionalArm =
						frames.length > frameBase && frames.at(-1) === ExpressionResume.consequent;
					this.#formStart = start;
					stage =
						OPENS_FORM[scanner.token] === 0
							? this.#primary(
									canBeArrow,
									conditionalArm,
									mode === ExpressionMode.constructor,
								)
							: this.#openForm(mode, outer, canBeArrow, conditionalArm);
					shape = this.#shape;
					continue;
				}
				case ExpressionStage.suffix:
				case ExpressionStage.afterTypeArguments: {
					const { token } = scanner;
					if (token === Token.Dot) {
						shape = this.#memberAccess(shape, start, scanner.tokenStart);
						stage = ExpressionStage.suffix;
					} else if (token === Token.OpenParen && mode !== ExpressionMode.constructor)
						stage = this.#openArguments(shape, start, false);
					else if (token === Token.OpenBracket) stage = this.#openElement(shape, start);
					else if (this.#chain !== 0 || CONTINUES_FORM[token] !== 0) {
						this.#formStart = start;
						this.#shape = shape;
						stage = this.#otherSuffix(stage, mode);
						shape = this.#shape;
					} else stage = ExpressionStage.reduce;
					continue;
				}
				case ExpressionStage.arguments:
					if (!this.#at(Token.CloseParen)) {
						stage = this.#startArgument();
						continue;
					}
					scanner.scan();
					shape = this.#endCall(
						this.#formFlags,
						this.#formAt,
						this.#formCount,
						start,
						this.#calleeAt,
					);
					this.#start = start;
					this.#end = scanner.previousEnd;
					stage = ExpressionStage.suffix;
					continue;
				case ExpressionStage.reduce:
				case ExpressionStage.assertedReduce: {
					if (
						mode < ExpressionMode.constructor &&
						shape !== Shape.arrow &&
						this.#types?.atAssertion()
					) {
						stage = ASSERTION;
						continue;
					}
					const token =
						mode < ExpressionMode.constructor ? this.#operatorToken() : scanner.token;
					const { tokenStart } = scanner;
					const isLast =
						mode >= ExpressionMode.constructor ||
						shape === Shape.arrow ||
						this.#atIteration();
					const precedence = isLast ? Precedence.none : PRECEDENCE[token]!;
					if (
						precedence === Precedence.assignment &&
						stage === ExpressionStage.assertedReduce
					)
						throw this.#invalid(INVALID_ASSIGNMENT);
					if (shape === Shape.arrow) shape = Shape.value;
					// What waits is complete unless this operator binds tighter. Powers, conditionals and
					// assignments group to the right.
					const complete = precedence + GROUPS_RIGHT[precedence]!;
					let completed: Token | undefined;
					while (waiting.length > outer && waiting.at(-1) >= complete) {
						const at = waiting.drop(4);
						const { values } = waiting;
						const first = values[at]!;
						const operator = values[at + 1] as Token;
						const position = values[at + 2]!;
						const waited = values[at + 3]!;
						if (waited > Precedence.and && waited < Precedence.unary)
							writer.emit(BINARY[operator]!, 0, position);
						else if (
							this.#completeOperator(waited, operator, position, first, shape, start, end)
						)
							completed = operator;
						shape = Shape.value;
						start = first;
						this.#start = first;
						this.#end = scanner.previousEnd;
					}
					if (precedence > Precedence.and) {
						this.#keyword();
						waiting.push(start, token, tokenStart, precedence);
						stage = ExpressionStage.operand;
						continue;
					}
					if (
						precedence !== Precedence.none ||
						(token === Token.Comma && (mode & ExpressionMode.comma) !== 0)
					) {
						stage = this.#openOperator(precedence, mode, shape, start, completed, outer);
						continue;
					}
					this.#shape = shape;
					if (frames.length === frameBase) return;
					step = Grammar.done;
					stage =
						frames.at(-1) >= Grammar.statement
							? ExpressionStage.grammar
							: ExpressionStage.resume;
					continue;
				}
				case ExpressionStage.suspend: {
					const resume = this.#suspendedForm;
					if (
						this.#suspendedStep === Grammar.done &&
						resume !== ExpressionResume.patternValue &&
						this.#isOneToken(PART_MODE[resume]!)
					) {
						this.#primary(false, false, false);
						stage =
							resume === ExpressionResume.argument
								? this.#endArgument()
								: this.#resumeForm(resume);
						shape = this.#shape;
						start = this.#formStart;
						continue;
					}
					const at = frames.extend(FORM_WORDS);
					const { values } = frames;
					values[at] = outer;
					values[at + 1] = mode;
					values[at + 2] = this.#formStart;
					values[at + 3] = end;
					values[at + 4] = this.#chain;
					values[at + 5] = this.#formFlags;
					values[at + 6] = this.#formAt;
					values[at + 7] = this.#formCount;
					values[at + 8] = this.#headDepth;
					values[at + 9] = this.#calleeAt;
					values[at + 10] = resume;
					step = this.#suspendedStep;
					if (step !== Grammar.done) {
						stage = ExpressionStage.grammar;
						continue;
					}
					if (resume !== ExpressionResume.patternValue) this.#headDepth = NO_HEAD;
					outer = waiting.length;
					mode = PART_MODE[resume]!;
					stage = ExpressionStage.operand;
					continue;
				}
				case ExpressionStage.resume: {
					const at = (frames.length -= FORM_WORDS);
					const { values } = frames;
					outer = values[at]!;
					mode = values[at + 1]!;
					this.#formStart = values[at + 2]!;
					end = values[at + 3]!;
					this.#chain = values[at + 4]!;
					this.#formFlags = values[at + 5]!;
					this.#formAt = values[at + 6]!;
					this.#formCount = values[at + 7]!;
					this.#headDepth = values[at + 8]!;
					this.#calleeAt = values[at + 9]!;
					const ending = values[at + 10]!;
					stage =
						ending === ExpressionResume.argument
							? this.#endArgument()
							: this.#resumeForm(ending);
					shape = this.#shape;
					start = this.#formStart;
					continue;
				}
				default:
					this.#formStart = start;
					this.#shape = shape;
					stage = this.#otherStage(stage, outer, end);
					shape = this.#shape;
					start = this.#formStart;
			}
		}
	}

	/** Whether the expression that starts here is a single token, as what ends one is next to it. */
	#isOneToken(mode: number): boolean {
		const { token, text, pos } = this.#scanner;
		if (ONE_TOKEN[token] === 0 || mode >= ExpressionMode.constructor) return false;
		let ch = text.charCodeAt(pos);
		if (ch === 32) ch = text.charCodeAt(pos + 1);
		return ENDS_PART[ch] === 1 && (ch !== 44 || (mode & ExpressionMode.comma) === 0);
	}

	/** Has the driver read a part of the current form next, by `step` if that is no expression. */
	#suspend(resume: number, step: number = Grammar.done): number {
		this.#suspendedForm = resume;
		this.#suspendedStep = step;
		return ExpressionStage.suspend;
	}

	#otherStage(stage: number, outer: number, end: number): number {
		switch (stage) {
			case ExpressionStage.object:
				return this.#objectField();
			case ExpressionStage.array:
				return this.#arrayItem();
			case ExpressionStage.template:
				return this.#templatePart();
			case ExpressionStage.assertion:
				return this.#assertion(outer, end);
			default:
				throw new Error("Unknown expression stage");
		}
	}

	/** The token after an operand. The scanner leaves `>` alone, as it can't tell the end of type arguments. */
	#operatorToken(): Token {
		const { token } = this.#scanner;
		return token === Token.GreaterThan ? this.#scanner.rescanGreaterThan() : token;
	}

	/** Starts an operand that has parts, or whose first token has more than one meaning. */
	#openForm(
		mode: number,
		outer: number,
		canBeArrow: boolean,
		conditionalArm: boolean,
	): number {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		switch (scanner.token) {
			case Token.OpenParen: {
				this.#formFlags = Number(canBeArrow);
				const found =
					canBeArrow &&
					(this.#types?.looksLikeArrow(conditionalArm) ?? this.#startsArrow());
				if (typeof found !== "boolean") return this.#probeParen(found);
				this.#typeVerdict = found;
				return this.#openParen();
			}
			case Token.OpenBracket:
			case Token.OpenBrace: {
				if (
					canBeArrow &&
					this.#patternProbe.assignment(scanner, this.#checkpoints, this.#skimMode())
				)
					return this.#suspend(
						ExpressionResume.assignmentPattern,
						Grammar.assignmentPattern,
					);
				const isArray = this.#at(Token.OpenBracket);
				scanner.scan();
				this.#writer.open(isArray ? HirOp.Array : HirOp.Object, start);
				this.#formFlags = 0;
				return isArray ? ExpressionStage.array : ExpressionStage.object;
			}
			case Token.TemplateHead:
				this.#writer.open(HirOp.Template, start);
				this.#formFlags = 0;
				this.#formAt = start;
				return ExpressionStage.template;
			case Token.New:
				this.#keyword();
				if (!this.#at(Token.Dot)) return this.#suspend(ExpressionResume.constructor);
				this.#newTarget(start);
				this.#shape = Shape.value;
				return ExpressionStage.suffix;
			case Token.Yield:
				if (!canBeArrow || !this.#isIn(BodyFlag.generator)) break;
				if (this.#startYield()) return ExpressionStage.operand;
				// Nothing can go on with it, as with an arrow function.
				this.#shape = Shape.arrow;
				return ExpressionStage.reduce;
			case Token.LessThan:
			case Token.LessThanLessThan: {
				const types = this.#types;
				if (types === undefined || mode >= ExpressionMode.constructor) break;
				return this.#probeGenericArrow(
					this.#genericArrow(types, conditionalArm, canBeArrow),
				);
			}
			case Token.PrivateName: {
				if (mode >= ExpressionMode.constructor) break;
				const waiting = this.#waiting;
				// It can only be the first operand of an `in`, which nothing else binds tighter.
				if (waiting.length > outer && waiting.at(-1) >= Precedence.relational)
					throw this.#unexpected();
				this.#privateKey(true);
				if (!this.#at(Token.In) || this.#atIteration()) throw this.#unexpected();
				const { tokenStart } = scanner;
				this.#keyword();
				waiting.push(start, Token.PrivateName, tokenStart, Precedence.relational);
				return ExpressionStage.operand;
			}
		}
		return this.#primary(canBeArrow, conditionalArm, mode === ExpressionMode.constructor);
	}

	#probeParen(found: TypeTask<boolean>): number {
		const step = this.#typeStep(found, (arrow) => {
			this.#typeVerdict = arrow;
			return Grammar.done;
		});
		return step === Grammar.done
			? this.#openParen()
			: this.#suspend(ExpressionResume.parenHead, step);
	}

	#openParen(): number {
		if (this.#typeVerdict) return this.#queueArrow(this.#formStart);
		this.#scanner.scan();
		if (this.#at(Token.DotDotDot)) throw this.#arrowHead();
		return this.#suspend(ExpressionResume.group);
	}

	#probeGenericArrow(isMoved: TypeTask<boolean>): number {
		const step = this.#typeStep(isMoved, (verdict) => {
			this.#typeVerdict = verdict;
			return Grammar.done;
		});
		return step === Grammar.done
			? this.#openGenericArrow()
			: this.#suspend(ExpressionResume.genericArrow, step);
	}

	#openGenericArrow(): number {
		if (!this.#typeVerdict) {
			this.#advanceErasedStatement(this.#formStart);
			this.#formStart = this.#scanner.tokenStart;
		}
		return this.#queueArrow(this.#formStart);
	}

	/** Reads the name after a `.` or `?.` at `dotAt`. */
	#memberAccess(object: Shape, start: number, dotAt: number): Shape {
		const scanner = this.#scanner;
		const writer = this.#writer;
		if (this.#at(Token.Dot)) {
			if (object === Shape.name && this.#name === this.#moduleName)
				this.#nameRequire(start);
			scanner.scan();
		}
		this.#dotAt = dotAt;
		this.#readAt = this.#position(object);
		const { name, tokenStart } = scanner;
		let shape: Shape = Shape.named;
		if (this.#at(Token.PrivateName)) {
			this.#privateKey(false);
			writer.emit(HirOp.GetElement, 0, tokenStart);
			shape = Shape.special;
		} else {
			if (!isIdentifierOrKeyword(scanner.token)) throw this.#unexpected();
			this.#noteLoaderProperty(name);
			writer.emit(HirOp.GetNamed, writer.name(name, tokenStart), tokenStart);
			scanner.scan();
		}
		this.#storeAt = tokenStart;
		this.#start = start;
		this.#end = scanner.previousEnd;
		return shape;
	}

	#openElement(object: Shape, start: number): number {
		// After a `?.` that is done, as the link comes behind the name.
		if (object === Shape.name && this.#chain === 0 && this.#name === this.#moduleName)
			this.#nameRequire(start);
		this.#shape = object;
		this.#formStart = start;
		this.#formAt = this.#scanner.tokenStart;
		this.#scanner.scan();
		return this.#suspend(ExpressionResume.element);
	}

	#openArguments(callee: Shape, start: number, isOptional: boolean): number {
		const writer = this.#writer;
		const { tokenStart } = this.#scanner;
		this.#formStart = start;
		this.#calleeAt = this.#start;
		this.#formAt =
			callee === Shape.name || callee === Shape.named || callee === Shape.special
				? this.#lastPosition()
				: tokenStart;
		if (callee === Shape.value && writer.op(writer.length - 1) === HirOp.Comma)
			writer.movePosition(writer.length - 1, start);
		this.#formFlags = this.#beginCall(
			callee,
			isOptional,
			this.#chain !== 0,
			this.#formAt,
		);
		if ((this.#formFlags & CallFlag.fastMethod) !== 0) {
			const marker = writer.length;
			writer.emit(HirOp.FastMethodName, 0, this.#calleeAt);
			this.#calleeAt = marker;
		}
		this.#formCount = 0;
		this.#scanner.scan();
		return ExpressionStage.arguments;
	}

	#startArgument(): number {
		if (this.#accept(Token.DotDotDot)) {
			this.#formFlags |= CallFlag.spread | CallFlag.itemSpread;
			this.#current.spreadArguments = true;
		}
		return this.#suspend(ExpressionResume.argument);
	}

	#endArgument(): number {
		if ((this.#formFlags & CallFlag.itemSpread) !== 0) {
			this.#writer.emit(HirOp.SpreadArgument, 0, this.#start);
			this.#formFlags &= ~CallFlag.itemSpread;
		} else if (this.#formCount === 0 && (this.#formFlags & CallFlag.regExpArgument) !== 0)
			this.#shareRegExpArgument();
		limit(++this.#formCount, "arguments in a call", this.#formAt);
		if (!this.#accept(Token.Comma) && !this.#at(Token.CloseParen))
			throw this.#unexpected();
		return ExpressionStage.arguments;
	}

	/** Goes on with the operand just read at a token that few operands have after them. */
	#otherSuffix(stage: number, mode: number): number {
		const scanner = this.#scanner;
		const types = this.#types;
		const start = this.#formStart;
		if (types !== undefined && stage === ExpressionStage.suffix) {
			if (types.tryNonNull()) return ExpressionStage.suffix;
			if (this.#at(Token.LessThan) || this.#at(Token.LessThanLessThan)) {
				const step = this.#typeStep(types.tryExpressionTypeArguments());
				return step === Grammar.done
					? ExpressionStage.afterTypeArguments
					: this.#suspend(ExpressionResume.typeArguments, step);
			}
		}
		const { token, tokenStart } = scanner;
		if (token === Token.QuestionDot) {
			if (this.#shape === Shape.name && this.#name === this.#moduleName)
				this.#nameRequire(start);
			if (mode === ExpressionMode.constructor)
				throw this.#invalid("Invalid optional chain from new expression");
			scanner.scan();
			return types !== undefined &&
				(this.#at(Token.LessThan) || this.#at(Token.LessThanLessThan))
				? this.#optionalTypeArguments(types)
				: this.#optionalSuffix();
		}
		if (token === Token.NoSubstitutionTemplate || token === Token.TemplateHead) {
			if (this.#chain !== 0)
				throw this.#invalid("Invalid tagged template on optional chain");
			this.#formAt = start;
			this.#formFlags = this.#beginTaggedTemplate(this.#shape, start, tokenStart);
			return ExpressionStage.template;
		}
		if (this.#chain !== 0) {
			this.#writer.close(HirOp.EndChain, start);
			this.#shape = this.#shape === Shape.call ? Shape.value : Shape.optional;
		}
		if (
			mode < ExpressionMode.constructor &&
			isUpdate(token) &&
			!scanner.hasPrecedingLineBreak()
		) {
			if (isValue(this.#shape))
				throw this.#invalid("Invalid left-hand side expression in postfix operation");
			this.#update(token, this.#shape, start, false, tokenStart);
			scanner.scan();
			this.#start = start;
			this.#end = scanner.previousEnd;
			this.#shape = Shape.value;
		}
		return ExpressionStage.reduce;
	}

	#optionalTypeArguments(types: TypeSyntax): number {
		const step = this.#typeStep(types.tryExpressionTypeArguments(), (hasTypes) => {
			if (hasTypes && !this.#at(Token.OpenParen))
				throw this.#invalid("Expected '(' after optional-call type arguments");
			return Grammar.done;
		});
		return step === Grammar.done
			? this.#optionalSuffix()
			: this.#suspend(ExpressionResume.optionalTypeArguments, step);
	}

	/** Reads what comes after a `?.` and its type arguments. */
	#optionalSuffix(): number {
		const { token, tokenStart } = this.#scanner;
		const start = this.#formStart;
		const isChain = this.#chain !== 0;
		if (token === Token.OpenParen) {
			const stage = this.#openArguments(this.#shape, start, true);
			this.#chain = 1;
			return stage;
		}
		this.#link(isChain, this.#typeEdits?.endWithout(this.#end) ?? this.#end);
		this.#chain = 1;
		if (token === Token.OpenBracket) return this.#openElement(this.#shape, start);
		if (token === Token.NoSubstitutionTemplate || token === Token.TemplateHead)
			throw this.#invalid("Invalid tagged template on optional chain");
		if (token === Token.Dot) throw this.#unexpected();
		this.#shape = this.#memberAccess(this.#shape, start, tokenStart);
		return ExpressionStage.suffix;
	}

	#arrayItem(): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		if (this.#accept(Token.CloseBracket)) {
			writer.close(HirOp.EndArray, undefined, this.#formFlags);
			return this.#endForm(this.#formStart);
		}
		if (this.#at(Token.Comma)) {
			const at = scanner.tokenStart;
			let count = 0;
			do {
				limit(++count, "array holes", at);
				scanner.scan();
			} while (this.#at(Token.Comma));
			writer.emit(HirOp.ArrayHoles, count, at);
			this.#formFlags = 1;
			return ExpressionStage.array;
		}
		const spread = this.#accept(Token.DotDotDot);
		this.#formCount = Number(spread);
		writer.open(spread ? HirOp.ArraySpread : HirOp.ArrayValue, scanner.tokenStart);
		return this.#suspend(ExpressionResume.array);
	}

	#objectField(): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		if (this.#accept(Token.CloseBrace)) {
			writer.close(HirOp.EndObject);
			return this.#endForm(this.#formStart);
		}
		const at = scanner.tokenStart;
		this.#formAt = at;
		writer.open(HirOp.ObjectField, at);
		if (this.#accept(Token.DotDotDot)) {
			this.#formCount = FieldKind.spread;
			return this.#suspend(ExpressionResume.objectValue);
		}
		const kind = this.#objectFieldKind();
		this.#formCount = kind;
		if (this.#accept(Token.OpenBracket)) return this.#suspend(ExpressionResume.objectKey);
		const { tokenStart, tokenEnd, name } = scanner;
		const shorthand = this.#isIdentifier();
		const isName = isIdentifierOrKeyword(scanner.token);
		const key = this.#objectKeyName();
		writer.emit(
			HirOp.ObjectName,
			isName ? writer.name(key, tokenStart) : writer.text(key, tokenStart),
			tokenStart,
		);
		if (
			kind !== FieldKind.data ||
			this.#at(Token.OpenParen) ||
			(this.#types !== undefined && this.#at(Token.LessThan))
		)
			return this.#openObjectMethod();
		if (this.#accept(Token.Colon)) {
			if (key === PROTO) {
				if (this.#formFlags !== 0)
					throw new Rejection(
						"syntax",
						"Duplicate __proto__ fields are not allowed in object literals",
						tokenStart,
						tokenEnd,
					);
				this.#formFlags = 1;
				this.#formCount = FieldKind.prototype;
			}
			return this.#suspend(ExpressionResume.objectValue);
		}
		if (!shorthand) throw this.#unexpected();
		if (this.#at(Token.Equals))
			throw this.#invalid("Invalid shorthand property initializer");
		this.#use(HirOp.ReadBinding, name, tokenStart);
		this.#endObjectField(at, kind);
		return ExpressionStage.object;
	}

	#openObjectMethod(): number {
		if (this.#formCount === FieldKind.data) this.#formCount = FieldKind.method;
		this.#methodMode = this.#formCount;
		return this.#suspend(ExpressionResume.objectMethod, Grammar.objectMethod);
	}

	#templatePart(): number {
		const scanner = this.#scanner;
		const tagged = this.#formFlags;
		const last = this.#at(Token.NoSubstitutionTemplate) || this.#at(Token.TemplateTail);
		this.#templateQuasi(tagged !== 0);
		scanner.scan();
		if (!last) {
			this.#writer.open(HirOp.TemplateExpression, scanner.tokenStart);
			return this.#suspend(ExpressionResume.template);
		}
		const op =
			tagged === 0
				? HirOp.EndTemplate
				: tagged === 1
					? HirOp.EndTaggedTemplate
					: HirOp.EndTaggedMethod;
		this.#writer.close(op, this.#formAt);
		return this.#endForm(this.#formAt);
	}

	/** Goes on after a form from `start` to the current token, which is a value. */
	#endForm(start: number): number {
		this.#start = start;
		this.#end = this.#scanner.previousEnd;
		this.#shape = Shape.value;
		return ExpressionStage.suffix;
	}

	/** Erases each `as` and `satisfies` after a value, with its type. */
	#assertion(outer: number, end: number): number {
		this.#formFlags = this.#groupTypeAssertion(outer, this.#shape, this.#formStart, end);
		if (this.#formFlags !== Precedence.none) {
			this.#formStart = this.#start;
			this.#shape = Shape.value;
		}
		this.#formAt = this.#scanner.tokenStart;
		const step = this.#typeStep(this.#types!.tryAssertion());
		return step === Grammar.done
			? this.#endAssertion()
			: this.#suspend(ExpressionResume.assertionEnd, step);
	}

	#endAssertion(): number {
		this.#finishTypeAssertion(this.#formFlags, this.#formStart, this.#formAt);
		return ExpressionStage.assertedReduce;
	}

	/**
	 * Ends an operator that isn't one operation on the values of its operands, which are read.
	 * Returns whether what comes after has to know it: a logical operator or a comma.
	 */
	#completeOperator(
		waited: number,
		operator: Token,
		position: number,
		first: number,
		shape: Shape,
		start: number,
		end: number,
	): boolean {
		const writer = this.#writer;
		if (waited === Precedence.unary) {
			this.#unary(operator, position, shape, start, end);
			if (this.#at(Token.AsteriskAsterisk) && !isUpdate(operator))
				throw this.#invalid(
					"Unary operator used immediately before exponentiation expression. Parenthesis must be used to disambiguate operator precedence",
				);
		} else if (operator === Token.Question) writer.close(HirOp.EndChoose);
		else if (waited === Precedence.assignment) {
			// No assignment has these operators: they are what `#startYield` leaves.
			if (operator === Token.Yield) writer.emit(HirOp.Yield, 0, position);
			else if (operator === Token.Asterisk) writer.emit(HirOp.YieldDelegate, 0, position);
			else this.#store(operator, position, first);
		} else {
			if (operator === Token.Comma)
				writer.emit(
					HirOp.Comma,
					Number(position < 0),
					position < 0 ? ~position : position,
				);
			else {
				writer.close(HirOp.EndLogical);
				this.#operatorAt = position;
			}
			return true;
		}
		return false;
	}

	/**
	 * Takes an operator whose right operand isn't always read, that assigns or that is a comma.
	 * `completed` is the logical operator or the comma that ended last before it.
	 */
	#openOperator(
		precedence: number,
		mode: number,
		shape: Shape,
		start: number,
		completed: Token | undefined,
		outer: number,
	): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const waiting = this.#waiting;
		const { token, tokenStart } = scanner;
		if (precedence === Precedence.none) {
			scanner.scan();
			if (mode === ExpressionMode.parenthesized) this.#rejectEndOfHead();
			// A comma after another one drops the value of that, which its negative position says.
			waiting.push(
				start,
				token,
				completed === Token.Comma ? ~tokenStart : tokenStart,
				precedence,
			);
			return ExpressionStage.operand;
		}
		if (precedence === Precedence.conditional) {
			writer.open(HirOp.Choose, start);
			scanner.scan();
			this.#formStart = start;
			this.#formAt = tokenStart;
			return this.#suspend(ExpressionResume.consequent);
		}
		if (precedence === Precedence.assignment) this.#target(shape, start);
		else {
			// The left operand of `||` or `??`, or for `&&` what waits for its value.
			const logical =
				precedence === Precedence.and && waiting.length > outer
					? (waiting.at(-3) as Token)
					: completed;
			if (logical !== undefined && isCoalesce(logical) !== isCoalesce(token))
				throw this.#unexpected();
			writer.open(BINARY[token]!, start);
		}
		this.#keyword();
		waiting.push(start, token, tokenStart, precedence);
		return ExpressionStage.operand;
	}

	/** Goes on with the form just taken back, now that the part that it waited for is read. */
	#resumeForm(ending: number): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		switch (ending) {
			case ExpressionResume.operand:
				return this.#shape === Shape.arrow
					? ExpressionStage.reduce
					: ExpressionStage.suffix;
			case ExpressionResume.group:
				this.#expect(Token.CloseParen);
				if (this.#formFlags !== 0 && this.#atArrow()) throw this.#arrowHead();
				return ExpressionStage.suffix;
			case ExpressionResume.element:
				this.#readAt = this.#position(this.#shape);
				this.#storeAt = scanner.tokenStart;
				this.#expect(Token.CloseBracket);
				if (writer.op(writer.length - 1) === HirOp.String)
					this.#noteLoaderProperty(writer.tableName(writer.operand(writer.length - 1)));
				writer.emit(HirOp.GetElement, 0, this.#formAt);
				this.#endForm(this.#formStart);
				this.#shape = Shape.element;
				return ExpressionStage.suffix;
			case ExpressionResume.consequent:
				this.#expect(Token.Colon);
				writer.turn(HirOp.Otherwise);
				this.#waiting.push(
					this.#formStart,
					Token.Question,
					this.#formAt,
					Precedence.assignment,
				);
				return ExpressionStage.operand;
			case ExpressionResume.constructor:
				this.#formAt = this.#start;
				this.#calleeAt = this.#start;
				if (this.#accept(Token.OpenParen)) {
					this.#formFlags = CallFlag.construct;
					this.#formCount = 0;
					return ExpressionStage.arguments;
				}
				this.#shape = this.#endCall(
					CallFlag.construct,
					this.#formAt,
					0,
					this.#formStart,
					this.#calleeAt,
				);
				this.#start = this.#formStart;
				this.#end = scanner.previousEnd;
				return ExpressionStage.suffix;
			case ExpressionResume.array:
				writer.close(HirOp.EndArrayValue, this.#start, this.#formCount);
				if (!this.#accept(Token.Comma) && !this.#at(Token.CloseBracket))
					throw this.#unexpected();
				return ExpressionStage.array;
			case ExpressionResume.objectKey:
				this.#expect(Token.CloseBracket);
				writer.emit(HirOp.ObjectKey, 0, this.#formAt);
				return this.#formCount === FieldKind.data && this.#accept(Token.Colon)
					? this.#suspend(ExpressionResume.objectValue)
					: this.#openObjectMethod();
			case ExpressionResume.objectMethod:
			case ExpressionResume.objectValue:
				this.#endObjectField(this.#formAt, this.#formCount);
				return ExpressionStage.object;
			case ExpressionResume.template:
				if (!this.#at(Token.CloseBrace)) throw this.#unexpected();
				writer.close(HirOp.EndTemplateExpression, this.#start);
				scanner.rescanTemplateContinuation();
				return ExpressionStage.template;
			case ExpressionResume.assignmentPattern:
				this.#formAt = scanner.tokenStart;
				this.#expect(Token.Equals);
				this.#patternInput(scanner.tokenStart);
				return this.#suspend(ExpressionResume.patternValue);
			case ExpressionResume.patternValue:
				this.#endPattern();
				this.#operatorAt = this.#formAt;
				this.#endForm(this.#formStart);
				return ExpressionStage.reduce;
			case ExpressionResume.genericArrow:
				return this.#openGenericArrow();
			case ExpressionResume.parenHead:
				return this.#openParen();
			case ExpressionResume.typeArguments:
				return ExpressionStage.afterTypeArguments;
			case ExpressionResume.optionalTypeArguments:
				return this.#optionalSuffix();
			case ExpressionResume.assertionEnd:
				return this.#endAssertion();
			default:
				throw new Error("Unknown expression form");
		}
	}

	*#genericArrow(
		types: TypeSyntax,
		conditionalArm: boolean,
		canBeArrow: boolean,
	): TypeTask<boolean> {
		const found = canBeArrow && types.looksLikeArrow(conditionalArm);
		const arrow = typeof found === "boolean" ? found : yield* found;
		if (!arrow) yield* types.angleAssertion();
		return yield* types.arrowTypeParameters();
	}

	#groupTypeAssertion(outer: number, shape: Shape, start: number, end: number): number {
		const waiting = this.#waiting;
		const writer = this.#writer;
		let grouped: number = Precedence.none;
		while (waiting.length > outer && waiting.at(-1) >= Precedence.relational) {
			grouped = waiting.pop();
			const position = waiting.pop();
			const operator = waiting.pop() as Token;
			const first = waiting.pop();
			if (grouped === Precedence.unary)
				this.#unary(operator, position, shape, start, end);
			else writer.emit(BINARY[operator]!, 0, position);
			start = first;
			this.#start = first;
			shape = Shape.value;
		}
		return grouped;
	}

	#finishTypeAssertion(grouped: number, start: number, assertion: number): void {
		const scanner = this.#scanner;
		const after = this.#at(Token.GreaterThan)
			? scanner.rescanGreaterThan()
			: scanner.token;
		if (grouped !== Precedence.none && PRECEDENCE[after]! > grouped)
			throw this.#invalid(
				"Parenthesize the type assertion before a tighter binary operator",
			);
		if (
			(grouped === Precedence.unary || grouped === Precedence.exponent) &&
			after === Token.AsteriskAsterisk
		) {
			const before = scanner.text.charCodeAt(start - 1) === 32 ? start - 1 : start;
			this.#typeEdits!.add(before, start, "(");
			this.#typeEdits!.add(assertion, scanner.previousEnd, ")");
		}
	}

	#atUnary(): boolean {
		const { token } = this.#scanner;
		return (
			UNARY[token] !== 0 ||
			token === Token.Delete ||
			isUpdate(token) ||
			(token === Token.Await && this.#awaits())
		);
	}

	#skimMode(): number {
		return (
			(this.#isIn(BodyFlag.async) ? SkimMode.await : 0) |
			(this.#isIn(BodyFlag.generator) ? SkimMode.yield : 0)
		);
	}

	/** Whether the current `await` is an operator, which the parameters around it can't have. */
	#awaits(): boolean {
		if (!this.#isIn(BodyFlag.async)) return false;
		if (this.#current.inParameters)
			throw this.#invalid(
				"Illegal await-expression in formal parameters of async function",
			);
		this.#rejectEscape();
		this.#current.suspends = true;
		return true;
	}

	/**
	 * Whether one of the functions around the current token has `flag` for it. The parameters of
	 * an arrow function are in the function around that as well, and its body isn't.
	 */
	#isIn(flag: number): boolean {
		for (let depth = this.#functionDepth - 1; depth >= 0; depth--) {
			const { kind, isArrow, inParameters, initializer } = this.#open[depth]!;
			if (initializer !== Initializer.none) return false;
			if ((kind & flag) !== 0) return true;
			if (!isArrow || !inParameters) return false;
		}
		return false;
	}

	/** Whether `await` can't be a name here, as in the statements of a static block. */
	get #isInStaticBlock(): boolean {
		for (let depth = this.#functionDepth - 1; depth >= 0; depth--) {
			const { isArrow, inParameters, initializer } = this.#open[depth]!;
			if (initializer !== Initializer.none)
				return initializer === Initializer.staticBlock;
			if (!isArrow || !inParameters) return false;
		}
		return false;
	}

	/** Whether what the current statement declares is there for all of the program. */
	get #isOfProgram(): boolean {
		return (
			this.#functionDepth === 1 &&
			!this.#binder.isInBlock &&
			this.#current.initializer === Initializer.none
		);
	}

	/** Takes `yield` up to its operand, which it then waits for. Returns whether it has one. */
	#startYield(): boolean {
		const scanner = this.#scanner;
		const { tokenStart: start } = scanner;
		if (this.#current.inParameters)
			throw this.#invalid("Yield expression not allowed in formal parameter");
		this.#rejectEscape();
		scanner.scan();
		if (!scanner.hasPrecedingLineBreak()) {
			const isDelegate = this.#accept(Token.Asterisk);
			if (isDelegate || !this.#endsYield()) {
				const operator = isDelegate ? Token.Asterisk : Token.Yield;
				this.#waiting.push(start, operator, start, Precedence.assignment);
				return true;
			}
		}
		this.#writer.emit(HirOp.Undefined, 0, start);
		this.#writer.emit(HirOp.Yield, 0, start);
		this.#start = start;
		this.#end = scanner.previousEnd;
		return false;
	}

	/** Whether the token after a `yield` can't start an operand of it. */
	#endsYield(): boolean {
		switch (this.#scanner.token) {
			case Token.EndOfFile:
			case Token.Semicolon:
			case Token.CloseBrace:
			case Token.CloseBracket:
			case Token.CloseParen:
			case Token.Colon:
			case Token.Comma:
			case Token.In:
				return true;
			default:
				return false;
		}
	}

	/** Takes the rest of the `new.target` that starts at `start`. */
	#newTarget(start: number): void {
		const scanner = this.#scanner;
		scanner.scan();
		if (!this.#at(Token.Target)) throw this.#unexpected();
		this.#rejectEscape();
		scanner.scan();
		const owner = this.#receiverDepth;
		const isOfClass = this.#open[owner]!.initializer !== Initializer.none;
		if (
			owner === 0 &&
			!isOfClass &&
			!this.#commonJS &&
			!this.#eval?.newTarget &&
			!this.#erasedNewTarget
		)
			throw new Rejection(
				"syntax",
				"new.target expression is not allowed here",
				start,
				scanner.previousEnd,
			);
		this.#current.readsInvocation = true;
		this.#writer.emit(HirOp.NewTarget, isOfClass ? 1 : 0, start);

		this.#start = start;
		this.#end = scanner.previousEnd;
	}

	/**
	 * Applies the unary `operator` at `position` to the operand just read, which has `shape`. An
	 * error is from `start`, where the operand starts, to `end`.
	 */
	#unary(
		operator: Token,
		position: number,
		shape: Shape,
		start: number,
		end: number,
	): void {
		const writer = this.#writer;
		if (isUpdate(operator)) {
			if (isValue(shape))
				throw new Rejection(
					"syntax",
					"Invalid left-hand side expression in prefix operation",
					start,
					end,
				);
			this.#update(operator, shape, position, true, position);
		} else if (operator !== Token.Delete) {
			if (operator === Token.Typeof && shape === Shape.name)
				writer.flip(HirOp.ProbeBinding, this.#lastPosition());
			writer.emit(
				operator === Token.Await ? HirOp.Await : (UNARY[operator] as HirOp),
				0,
				position,
			);
		} else if (shape === Shape.name) {
			if (this.#strict)
				throw new Rejection(
					"syntax",
					"Delete of an unqualified identifier in strict mode.",
					start,
					end,
				);
			writer.flip(HirOp.BindingTarget, this.#lastPosition());
			this.#use(HirOp.DeleteBinding, this.#name, position);
			if (this.#lockedWriteSites !== undefined)
				this.#noteWriteSite(position, this.#scanner.previousEnd);
		} else if (shape === Shape.optional) {
			const chain = this.#lastPosition();
			writer.reopen();
			this.#deleteProperty(position);
			writer.close(HirOp.EndDeleteChain, chain);
		} else if (
			shape === Shape.named ||
			shape === Shape.element ||
			shape === Shape.special
		)
			this.#deleteProperty(position);
		else writer.emit(HirOp.DeleteValue, 0, position);
	}

	/** Makes the property access just read a `delete` at `position`. */
	#deleteProperty(position: number): void {
		const writer = this.#writer;
		if (writer.op(writer.length - 1) === HirOp.GetNamed) {
			writer.flip(HirOp.String, this.#lastPosition());
			writer.emit(HirOp.DeleteProperty, 0, position);
			if (this.#lockedWriteSites !== undefined)
				this.#noteWriteSite(position, this.#scanner.previousEnd);
			return;
		}
		const key = writer.length - 2;
		if (writer.op(key) === HirOp.PrivateKey) {
			const start = writer.position(key);
			const end = start + writer.nameText(writer.operand(key)).length;
			throw new Rejection("syntax", "Private fields can not be deleted", start, end);
		}
		if (writer.op(key) !== HirOp.SuperKey) {
			writer.flip(HirOp.DeleteProperty, position);
			if (this.#lockedWriteSites !== undefined)
				this.#noteWriteSite(position, this.#scanner.previousEnd);
			return;
		}
		writer.takeBack();
		writer.takeBack();
		// A key that is only a name does nothing, and nothing else reads that of `super`.
		if (writer.length === this.#superAt + 2 && writer.op(key - 1) === HirOp.String)
			writer.takeBack();
		else writer.emit(HirOp.Comma, 0, position);
		writer.movePosition(this.#superAt, position);
		writer.emit(HirOp.DeleteSuper, 0, position);
	}

	/**
	 * Makes the operand just read what the assignment operator at the current token stores to.
	 * The operand has `shape` and starts at `start`, with parentheses around it.
	 */
	#target(shape: Shape, start: number): void {
		const writer = this.#writer;
		const waiting = this.#waiting;
		const { token } = this.#scanner;
		const compute = BINARY[token];
		const isLogical = compute !== undefined && isControlFlow(compute);
		if (isValue(shape) || (shape === Shape.call && isLogical))
			throw this.#invalid(INVALID_ASSIGNMENT);
		this.#checkTarget(shape, INVALID_ASSIGNMENT);
		if (shape === Shape.call) {
			writer.open(HirOp.CallAssignment, this.#start);
			waiting.push(HirOp.EndCallAssignment, 0, 0, 0);
			return;
		}
		const isRead = compute !== undefined;
		const nameAt = this.#lastPosition();
		if (shape === Shape.name) {
			const isTarget = !isRead && this.#needsTarget(this.#name);
			if (isTarget) writer.flip(HirOp.BindingTarget, nameAt);
			else if (isRead && this.#isDynamic) writer.flip(HirOp.PeekBinding, nameAt);
			else if (!isRead) {
				const operand = writer.takeBack();
				this.#binder.withdraw(this.#name, writer.length, operand);
			}
			waiting.push(isTarget ? HirOp.SetBinding : HirOp.WriteBinding, this.#name, start);
		} else if (shape === Shape.named) {
			writer.flip(
				isRead ? HirOp.PeekNamed : HirOp.NamedTarget,
				isRead ? this.#readAt : nameAt,
			);
			waiting.push(
				isLogical ? HirOp.AssignNamed : HirOp.SetNamed,
				writer.operand(writer.length - 1),
				this.#readAt,
			);
		} else {
			if (isRead) writer.flip(HirOp.PeekElement, this.#readAt);
			else writer.takeBack();
			waiting.push(isLogical ? HirOp.AssignElement : HirOp.SetElement, 0, this.#readAt);
		}
		waiting.push(nameAt);
		if (isLogical) writer.open(compute, start);
	}

	/**
	 * Whether something is to be found out about `name` before the value that is assigned to it:
	 * in strict code whether there is a global that nothing declares, or which object has it.
	 */
	#needsTarget(name: number): boolean {
		return this.#isDynamic || (this.#strict && this.#binder.resolve(name) === UNRESOLVED);
	}

	/** Ends the assignment by `operator` at `position`, whose target `#target` left waiting. */
	#store(operator: Token, position: number, start: number): void {
		const writer = this.#writer;
		const nameAt = this.#waiting.pop();
		const readAt = this.#waiting.pop();
		const operand = this.#waiting.pop();
		const op = this.#waiting.pop() as HirOp;
		if (op === HirOp.EndCallAssignment) {
			writer.close(op);
			this.#operatorAt = position;
			return;
		}
		const compute = BINARY[operator];
		const isLogical = compute !== undefined && isControlFlow(compute);
		if (compute !== undefined && !isLogical) writer.emit(compute, 0, readAt);
		if (op === HirOp.WriteBinding || op === HirOp.SetBinding) {
			if (nameAt !== readAt) writer.emit(HirOp.BindingName, 0, nameAt);
			this.#use(op, operand, readAt);
		} else writer.emit(op, operand, position);
		if (this.#lockedWriteSites !== undefined)
			this.#noteWriteSite(start, this.#scanner.previousEnd);
		if (isLogical) writer.close(HirOp.EndLogical, undefined, 1);
		this.#operatorAt = position;
	}

	/** Rejects a target of `shape` that can't be assigned, `message` saying why. */
	#checkTarget(shape: Shape, message: string): void {
		if (shape === Shape.name && this.#strict && isRestricted(this.#name))
			throw this.#atWord(
				this.#lastPosition(),
				(start, end) => new Rejection("syntax", RESTRICTED, start, end),
			);
		if (shape === Shape.call && this.#strict) throw this.#invalid(message);
	}

	/**
	 * Adds one to the reference just read or takes one off, as the `operator` at `position`
	 * says. The whole expression starts at `start`.
	 */
	#update(
		operator: Token,
		shape: Shape,
		start: number,
		isPrefix: boolean,
		position: number,
	): void {
		const writer = this.#writer;
		this.#checkTarget(shape, "Invalid increment/decrement operand");
		const update = isPrefix ? HirOp.PrefixUpdate : HirOp.PostfixUpdate;
		const isIncrement = operator === Token.PlusPlus ? 1 : 0;
		if (shape === Shape.call) {
			writer.emit(HirOp.CallUpdate, (isPrefix ? 2 : 0) | isIncrement, this.#start);
			return;
		}
		if (shape === Shape.name) {
			if (this.#isDynamic) writer.flip(HirOp.PeekBinding, this.#lastPosition());
			writer.emit(update, isIncrement, start);
			this.#use(isPrefix ? HirOp.WriteBinding : HirOp.UpdateBinding, this.#name, start);
			if (this.#lockedWriteSites !== undefined)
				this.#noteWriteSite(
					start,
					isPrefix ? this.#scanner.previousEnd : this.#scanner.tokenEnd,
				);
			return;
		}
		const storeAt = isPrefix ? this.#storeAt : position;
		if (shape === Shape.named) {
			const readAt = isPrefix ? position : this.#readAt;
			writer.flip(HirOp.PeekNamed, readAt);
			const name = writer.operand(writer.length - 1);
			writer.emit(update, isIncrement, readAt);
			writer.emit(isPrefix ? HirOp.SetNamed : HirOp.UpdateNamed, name, storeAt);
		} else {
			const readAt = isPrefix && shape === Shape.special ? position : this.#readAt;
			writer.flip(HirOp.PeekElement, readAt);
			writer.emit(update, isIncrement, readAt);
			writer.emit(isPrefix ? HirOp.SetElement : HirOp.UpdateElement, 0, storeAt);
		}
		if (this.#lockedWriteSites !== undefined)
			this.#noteWriteSite(
				start,
				isPrefix ? this.#scanner.previousEnd : this.#scanner.tokenEnd,
			);
	}

	/** Goes on with an optional chain, which is one already if `isChain`, for the value just read. */
	#link(isChain: boolean, position: number): void {
		if (isChain) this.#writer.emit(HirOp.ChainLink, 0, position);
		else this.#writer.open(HirOp.Chain, position);
	}

	/** Where V8 has the value of the expression just read: an access or call at its name. */
	#position(shape: Shape): number {
		if (!isValue(shape)) return this.#lastPosition();
		const writer = this.#writer;
		const last = writer.length - 1;
		const op = writer.op(last);
		if (op !== HirOp.SuperCall && op !== HirOp.InheritedSuperCall) return this.#start;
		// That is at its `(`, where its arguments start.
		return writer.position(writer.startOf(last - 1));
	}

	#lastPosition(): number {
		return this.#writer.position(this.#writer.length - 1);
	}

	#noteLoaderProperty(name: number): void {
		if (
			name === CREATE_REQUIRE ||
			name === GET_BUILTIN_MODULE ||
			(this.#commonJS && name === REQUIRE)
		)
			this.#current.context |= Context.loader;
	}

	/** Names `require` before the `module` just read, from `start` on, if a `.require` follows. */
	#nameRequire(start: number): void {
		const token = this.#scanner.token;
		const isMember =
			token === Token.Dot || token === Token.QuestionDot || token === Token.OpenBracket;
		if (!isMember || !this.#precedesRequire()) return;
		const writer = this.#writer;
		const position = this.#lastPosition();
		const operand = writer.takeBack();
		this.#binder.withdraw(this.#moduleName, writer.length, operand);
		this.#use(HirOp.RequireName, this.#requireName, start);
		this.#use(HirOp.ReadBinding, this.#moduleName, position);
	}

	/** Whether the member after the current `.`, `?.` or `[` is spelled `require`. */
	#precedesRequire(): boolean {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		let token = scanner.scan();
		if (token === Token.OpenBracket) token = scanner.scan();
		const isRequire =
			token === Token.StringLiteral
				? scanner.stringValue() === "require"
				: isIdentifierOrKeyword(token) && scanner.name === this.#requireName;
		scanner.rewind(this.#checkpoints);
		return isRequire;
	}

	/** Whether the `eval` just read is always a function that this one declares with `const`. */
	#isOwnEval(): boolean {
		const writer = this.#writer;
		const slot = this.#binder.ownSlot(this.#name);
		if (slot === UNRESOLVED || writer.localKind(slot) !== LocalKind.const) return false;
		// A block around the call can still declare a function of that name, which it has from its start.
		if (this.#binder.resolve(this.#name) === UNRESOLVED) {
			this.#lastEvalFunction ??= lastEvalFunction(this.#scanner.text);
			if (this.#lastEvalFunction > this.#scanner.pos) return false;
		}
		let closed = 0;
		for (let at = writer.length - 1; at > 0; at--) {
			const op = writer.op(at);
			if (op === HirOp.InitializeBinding && writer.operand(at) === slot)
				return writer.op(at - 1) === HirOp.Function;
			if (op === HirOp.EndWith) closed++;
			// The object of a `with` around the call can have another one.
			else if (op === HirOp.With && closed-- === 0) return false;
		}
		return false;
	}

	/** Saves a member's receiver and resolves the call before arguments can run code. */
	#beginCall(
		shape: Shape,
		isOptional: boolean,
		isChain: boolean,
		position: number,
	): number {
		const writer = this.#writer;
		let flags = 0;
		if (shape === Shape.optional) {
			this.#chainedMethod();
			flags = CallFlag.method;
		} else if (shape === Shape.named) {
			const member = writer.length - 1;
			const kind = methodKind(writer.tableName(writer.operand(member)));
			let object = member - 1;
			while (writer.op(object) === HirOp.Chain || writer.op(object) === HirOp.ChainLink)
				object--;
			writer.flip(HirOp.PeekNamed, position);
			flags = CallFlag.method;
			if ((kind & MethodKind.fast) !== 0) flags |= CallFlag.fastMethod;
			if (
				!isOptional &&
				!isChain &&
				(kind & MethodKind.arrayReader) !== 0 &&
				writer.op(member - 1) === HirOp.EndArray
			) {
				flags |= CallFlag.arrayMethod;
				this.#current.arrayMethods = true;
			}
			if (
				writer.op(object) === HirOp.RegExp ||
				writer.op(object) === HirOp.RuntimeRegExp
			) {
				const patternFlags = writer.nameText(writer.operand(object));
				if ((kind & MethodKind.ofRegExp) !== 0 && !/[gy]/.test(patternFlags))
					writer.changeOperation(object, HirOp.SharedRegExp);
			} else if ((kind & MethodKind.takesRegExp) !== 0) flags |= CallFlag.regExpArgument;
		} else if (shape === Shape.element || shape === Shape.special) {
			if (writer.op(writer.length - 2) === HirOp.PrivateKey) this.#privateNames!.called();
			writer.flip(HirOp.ElementMethod, this.#lastPosition());
			flags = CallFlag.method;
		} else if (shape === Shape.name && !isOptional) {
			if (this.#name === EVAL && this.#directEval && !this.#isOwnEval()) {
				this.#privateNames?.markEval();
				writer.flip(HirOp.EvalCallee, position);
				this.#binder.markEval();
				this.#current.kind |= BodyFlag.containsDirectEval;
				if (!this.#strict && (this.#functionDepth > 1 || this.#commonJS))
					this.#current.kind |= this.#current.inParameters
						? BodyFlag.evalParameterVariables
						: BodyFlag.evalBodyVariables;
				return CallFlag.directEval;
			}
			if (wordToken(this.#name) === Token.Async) flags = CallFlag.async;
			if (this.#escapedName) {
				writer.flip(HirOp.EscapedCalleeBinding, position);
				const calls = (this.#current.escapedCalls ??= new Map<number, Array<number>>());
				const at = writer.length - 1;
				const known = calls.get(this.#name);
				if (known) known.push(at);
				else calls.set(this.#name, [at]);
			} else writer.flip(HirOp.CalleeBinding, position);
		}
		if (isOptional) this.#link(isChain, position);
		return isOptional || isChain ? flags | CallFlag.optional : flags;
	}

	#shareRegExpArgument(): void {
		const writer = this.#writer;
		const last = writer.length - 1;
		if (
			(writer.op(last) === HirOp.RegExp || writer.op(last) === HirOp.RuntimeRegExp) &&
			!writer.nameText(writer.operand(last)).includes("y")
		)
			writer.changeOperation(last, HirOp.ReceiverRegExp);
	}

	#endCall(
		flags: number,
		position: number,
		count: number,
		start: number,
		calleeAt: number,
	): Shape {
		const writer = this.#writer;
		if ((flags & CallFlag.fastMethod) !== 0) {
			const marker = calleeAt;
			calleeAt = writer.position(marker);
			if ((flags & CallFlag.spread) === 0 && count === 1) {
				writer.settle(marker, 1);
				writer.movePosition(marker, position);
			}
		}
		// The call of what `new` gets can have the same place, and is the one to know.
		if ((flags & CallFlag.construct) === 0)
			this.#embedCalls?.set(position, {
				start,
				end: this.#scanner.previousEnd,
				optional: (flags & CallFlag.optional) !== 0,
			});
		if ((flags & CallFlag.async) !== 0 && this.#at(Token.EqualsGreaterThan))
			throw this.#arrowHead();
		if ((flags & CallFlag.directEval) !== 0) {
			const spread = (flags & CallFlag.spread) !== 0;
			if (spread) writer.emit(HirOp.SpreadCallText, 0, calleeAt);
			writer.emit(spread ? HirOp.EvalSpreadCall : HirOp.EvalCall, count, position);
			return Shape.call;
		}
		if ((flags & CallFlag.spread) !== 0) {
			writer.emit(HirOp.SpreadCallText, 0, calleeAt);
			if ((flags & CallFlag.construct) !== 0) {
				writer.emit(HirOp.SpreadConstruct, count, start);
				return Shape.value;
			}
			writer.emit(
				(flags & CallFlag.method) !== 0 ? HirOp.SpreadMethod : HirOp.SpreadCall,
				count,
				position,
			);
			if (this.#lockedWriteSites !== undefined)
				this.#noteWriteSite(start, this.#scanner.previousEnd);
			return Shape.call;
		}
		if ((flags & CallFlag.construct) !== 0) {
			writer.emit(HirOp.ConstructorText, count, position);
			writer.emit(HirOp.Construct, count, start);
			return Shape.value;
		}
		if ((flags & CallFlag.arrayMethod) !== 0)
			writer.emit(HirOp.ArrayMethodText, 0, start);
		writer.emit(
			(flags & CallFlag.method) !== 0 ? HirOp.CallMethod : HirOp.Call,
			count,
			position,
		);
		if (this.#lockedWriteSites !== undefined)
			this.#noteWriteSite(start, this.#scanner.previousEnd);
		return Shape.call;
	}

	/** Takes an operand of one token, or starts one that statements or declarations are in. */
	#primary(
		canBeArrow: boolean,
		conditionalArm: boolean,
		constructorOperand: boolean,
	): number {
		const scanner = this.#scanner;
		const { token, tokenStart } = scanner;
		const writer = this.#writer;
		this.#start = tokenStart;
		if (token === Token.Async && this.#moduleSyntax.asyncFunction()) {
			return this.#suspend(ExpressionResume.operand, Grammar.functionExpression);
		}
		if (this.#isIdentifier()) return this.#identifier(canBeArrow, conditionalArm);
		switch (token) {
			case Token.NumericLiteral: {
				this.#rejectOctal();
				const value = scanner.numberValue();
				if (Number.isInteger(value) && value <= MAX_INLINE_OPERAND)
					writer.emit(HirOp.SmallInt, value, tokenStart);
				else writer.emit(HirOp.Number, writer.constant(value, tokenStart), tokenStart);
				break;
			}
			case Token.StringLiteral:
				this.#rejectOctal();
				this.#literal(HirOp.String, scanner.stringName());
				break;
			case Token.NoSubstitutionTemplate:
				scanner.reportInvalidTemplateEscape();
				writer.emit(
					HirOp.TemplateString,
					writer.text(scanner.templateName(), tokenStart),
					tokenStart + 1,
				);
				break;
			case Token.Slash:
			case Token.SlashEquals: {
				scanner.rescanSlash();
				const { body, flags } = scanner.regExpParts();
				let host: boolean;
				try {
					host = validateRegExp(body, flags);
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
					throw this.#invalid(error.message);
				}
				this.#text(HirOp.RegExpPattern, body);
				this.#text(host ? HirOp.RegExp : HirOp.RuntimeRegExp, flags);
				break;
			}
			case Token.BigIntLiteral:
				this.#text(HirOp.BigInt, scanner.bigIntValue().toString());
				break;
			case Token.True:
			case Token.False:
				writer.emit(HirOp.Boolean, token === Token.True ? 1 : 0, tokenStart);
				break;
			case Token.Null:
				writer.emit(HirOp.Null, 0, tokenStart);
				break;
			case Token.This:
				this.#receiver(tokenStart);
				break;
			case Token.Class:
				return this.#suspend(ExpressionResume.operand, Grammar.classExpression);
			case Token.Import:
				return this.#suspend(
					ExpressionResume.operand,
					constructorOperand ? Grammar.importConstructor : Grammar.import,
				);
			case Token.Function:
				return this.#suspend(ExpressionResume.operand, Grammar.functionExpression);
			case Token.Super:
				return this.#suspend(
					ExpressionResume.operand,
					constructorOperand ? Grammar.superConstructor : Grammar.super,
				);
			default:
				this.#types?.rejectRuntimeSyntax();
				throw this.#unexpected();
		}
		this.#keyword();
		this.#end = scanner.previousEnd;
		this.#shape = Shape.value;
		return ExpressionStage.suffix;
	}

	#importExpression(start: number, constructorOperand: boolean): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		this.#keyword();
		let phase = 0;
		if (this.#accept(Token.Dot)) {
			if (scanner.flags & TokenFlag.Escaped) throw this.#unexpected();
			if (this.#at(Token.Meta)) {
				if (!this.#module)
					throw this.#invalid("Cannot use 'import.meta' outside a module");
				scanner.scan();
				this.#importMeta ??= start;
				this.#current.context |= Context.importMeta;
				writer.emit(HirOp.ImportMeta, 0, start);
				this.#start = start;
				this.#end = scanner.previousEnd;
				this.#shape = Shape.value;
				return Grammar.done;
			}
			if (this.#at(Token.Source)) phase = 1;
			else if (this.#at(Token.Defer)) phase = 2;
			else throw this.#unexpected();
			scanner.scan();
		}
		if (constructorOperand && this.#at(Token.OpenParen))
			throw this.#invalid("Cannot use new with import(...)");
		this.#enterNesting();
		this.#expect(Token.OpenParen);
		this.#continuations.push(start, writer.length, phase, Grammar.importSource);
		return ExpressionMode.assignment;
	}

	#importSource(start: number, before: number, phase: number): number {
		const writer = this.#writer;
		const literal =
			writer.length === before + 1 && writer.op(before) === HirOp.String
				? writer.nameText(writer.operand(before))
				: undefined;
		const sourceStart = this.#start;
		const specifier =
			literal === undefined
				? undefined
				: aliasedRequest(this.#aliases, literal, "import");
		const isAliased = specifier !== literal;
		if (specifier !== undefined && isAliased) {
			writer.takeBack();
			writer.emit(
				HirOp.String,
				writer.text(this.#names.intern(specifier), sourceStart),
				sourceStart,
			);
		}
		const options = this.#accept(Token.Comma) && !this.#at(Token.CloseParen);
		if (options) {
			const name = specifier === undefined ? NO_NAME : writer.operand(before);
			this.#continuations.push(start, sourceStart, phase, name);
			this.#continuations.push(Number(isAliased), writer.length, Grammar.importOptions);
			return ExpressionMode.assignment;
		}
		return this.#endImport(start, sourceStart, specifier, isAliased, phase, false);
	}

	#endImport(
		start: number,
		sourceStart: number,
		specifier: string | undefined,
		isAliased: boolean,
		phaseIndex: number,
		options: boolean,
		dataType?: string,
	): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const phase = IMPORT_PHASES[phaseIndex];
		this.#expect(Token.CloseParen);
		this.#depth--;
		(this.#dynamicImports ??= []).push({
			start,
			sourceStart,
			specifier,
			phase,
			options,
			dataType,
			...(isAliased ? { isAliased } : {}),
		});
		if (specifier !== undefined && !options && !phase && !this.#runtimeImports) {
			if (specifier.endsWith(".json")) writer.emit(HirOp.JsonImport, 0, start);
			else writer.flip(HirOp.ImportLiteral, start);
		} else
			writer.emit(
				phase === "source"
					? HirOp.SourceImport
					: phase === "defer"
						? HirOp.DeferImport
						: HirOp.DynamicImport,
				Number(options),
				start,
			);
		this.#start = start;
		this.#end = scanner.previousEnd;
		this.#shape = Shape.value;
		return Grammar.done;
	}

	#beginTaggedTemplate(shape: Shape, position: number, quasi: number): number {
		const writer = this.#writer;
		let method = false;
		if (shape === Shape.optional) {
			this.#chainedMethod();
			method = true;
		} else if (shape === Shape.named) {
			writer.flip(HirOp.PeekNamed, this.#lastPosition());
			method = true;
		} else if (shape === Shape.element || shape === Shape.special) {
			writer.flip(HirOp.ElementMethod, this.#lastPosition());
			method = true;
		}
		(this.#templateSites ??= []).push({ position, quasi });
		writer.open(method ? HirOp.TaggedMethod : HirOp.TaggedTemplate, position);
		return method ? 2 : 1;
	}

	#chainedMethod(): void {
		const writer = this.#writer;
		const at = this.#lastPosition();
		writer.reopen();
		const op = writer.op(writer.length - 1);
		if (op !== HirOp.GetNamed && op !== HirOp.GetElement)
			throw this.#unsupported("A chain that ends in a special method reference");
		writer.flip(
			op === HirOp.GetNamed ? HirOp.PeekNamed : HirOp.ElementMethod,
			this.#lastPosition(),
		);
		writer.close(HirOp.EndMethodChain, at);
		this.#current.chainedMethod = true;
	}

	#templateQuasi(tagged: boolean): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const position = scanner.tokenStart + 1;
		if (!tagged) scanner.reportInvalidTemplateEscape();
		const cooked = scanner.templateName();
		if (cooked < 0) writer.emit(HirOp.TemplateInvalid, 0, position);
		else writer.emit(HirOp.TemplateText, writer.text(cooked, position), position);
		if (tagged)
			writer.emit(
				HirOp.TemplateRaw,
				writer.text(this.#names.intern(scanner.templateRaw()), position),
				position,
			);
	}

	#objectFieldKind(): number {
		const scanner = this.#scanner;
		const { token, flags } = scanner;
		if (this.#accept(Token.Asterisk)) return (BodyFlag.generator << 3) | FieldKind.method;
		if (
			(flags & TokenFlag.Escaped) !== 0 ||
			(token !== Token.Get && token !== Token.Set && token !== Token.Async)
		)
			return FieldKind.data;
		scanner.mark(this.#checkpoints);
		const next = scanner.scan();
		const startsKey = startsMemberKey(next);
		const isAsync =
			token === Token.Async &&
			!scanner.hasPrecedingLineBreak() &&
			(startsKey || next === Token.Asterisk);
		scanner.rewind(this.#checkpoints);
		if (isAsync) {
			scanner.scan();
			const kind =
				BodyFlag.async | (this.#accept(Token.Asterisk) ? BodyFlag.generator : 0);
			return (kind << 3) | FieldKind.method;
		}
		if (!startsKey || token === Token.Async) return FieldKind.data;
		scanner.scan();
		return token === Token.Get ? FieldKind.getter : FieldKind.setter;
	}

	/**
	 * How deep the function is that `this` and `super` are of here: the innermost one that is no
	 * arrow function, or that has code of a class with a `this` of its own here.
	 */
	get #receiverDepth(): number {
		let depth = this.#functionDepth - 1;
		for (; depth > 0; depth--) {
			const { isArrow, initializer } = this.#open[depth]!;
			if (!isArrow || initializer !== Initializer.none) break;
		}
		return depth;
	}

	/** Emits `this`, which only `super()` gives a derived constructor. */
	#receiver(position: number): void {
		const { classFlags, initializer } = this.#open[this.#receiverDepth]!;
		if (this.#current.initializer > Initializer.field)
			this.#current.readsInvocation = true;
		else this.#current.usesReceiver = true;
		if (
			initializer === Initializer.none &&
			(classFlags & BodyFlag.derivedConstructor) !== 0
		)
			this.#use(HirOp.DerivedThis, THIS, position);
		else this.#writer.emit(HirOp.This, 0, position);
	}

	/** Takes a call of `super`, or an access to a property of it. */
	#superReference(isConstructor: boolean): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const { tokenStart: start, tokenEnd: end } = scanner;
		const depth = this.#receiverDepth;
		const { classFlags, initializer, isMember } = this.#open[depth]!;
		const isOfClass = initializer !== Initializer.none;
		// Without a function of its own, the code of an `eval` has what the code around that has.
		const caller = depth === 0 && !isOfClass ? this.#eval : undefined;
		const unexpected = () =>
			new Rejection("syntax", "'super' keyword unexpected here", start, end);
		this.#keyword();
		if (this.#at(Token.OpenParen)) {
			const isDerived = !isOfClass && (classFlags & BodyFlag.derivedConstructor) !== 0;
			if (isConstructor || (!isDerived && !caller?.superCall)) throw unexpected();
			return this.#superCall(start, isDerived);
		}
		if (!this.#at(Token.Dot) && !this.#at(Token.OpenBracket)) throw unexpected();
		if (!isOfClass && !isMember && !caller?.superProperty) throw unexpected();
		const { tokenStart: accessAt } = scanner;
		const at = writer.length;
		this.#receiver(start);
		if (this.#accept(Token.Dot)) {
			const { token, name, tokenStart } = scanner;
			if (token === Token.PrivateName) throw this.#invalid("Unexpected private field");
			if (!isIdentifierOrKeyword(token)) throw this.#unexpected();
			writer.emit(HirOp.String, writer.name(name, tokenStart), tokenStart);
			this.#storeAt = tokenStart;
			scanner.scan();
			return this.#endSuperReference(
				start,
				at,
				accessAt,
				start,
				tokenStart,
				Shape.special,
			);
		}
		scanner.scan();
		this.#enterNesting();
		this.#continuations.push(start, at, accessAt, Grammar.superKey);
		return ExpressionMode.comma;
	}

	#endSuperReference(
		start: number,
		at: number,
		accessAt: number,
		readAt: number,
		position: number,
		shape: Shape,
	): number {
		const writer = this.#writer;
		writer.emit(HirOp.SuperKey, 0, start);
		writer.emit(HirOp.GetElement, 0, position);
		this.#superAt = at;
		this.#dotAt = accessAt;
		this.#readAt = readAt;
		this.#start = start;
		this.#end = this.#scanner.previousEnd;
		this.#shape = shape;
		return Grammar.done;
	}

	/** Takes the arguments of a `super` at `start` and calls it, for a constructor or an `eval`. */
	#superCall(start: number, isOfConstructor: boolean): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		this.#current.usesReceiver = true;
		writer.emit(HirOp.SuperTarget, 0, start);
		this.#enterNesting();
		writer.open(HirOp.Array, scanner.tokenStart);
		scanner.scan();
		return this.#superArguments(start, isOfConstructor);
	}

	#superArguments(start: number, isOfConstructor: boolean): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		if (!this.#at(Token.CloseParen)) {
			const isSpread = this.#accept(Token.DotDotDot);
			writer.open(isSpread ? HirOp.ArraySpread : HirOp.ArrayValue, scanner.tokenStart);
			this.#continuations.push(
				start,
				Number(isOfConstructor),
				Number(isSpread),
				Grammar.superArgument,
			);
			return ExpressionMode.assignment;
		}
		scanner.scan();
		writer.close(HirOp.EndArray);
		this.#depth--;
		if (isOfConstructor) this.#use(HirOp.SuperCall, THIS, start);
		else writer.emit(HirOp.InheritedSuperCall, 0, start);
		this.#start = start;
		this.#end = scanner.previousEnd;
		this.#shape = Shape.value;
		return Grammar.done;
	}

	/** The number of the private name at the current token, with its `#`. */
	#privateName(): number {
		return this.#scanner.name;
	}

	/** Takes a private name that is the key of an access, or one that an `in` looks for. */
	#privateKey(isTest: boolean): void {
		const { tokenStart } = this.#scanner;
		const writer = this.#writer;
		const name = this.#privateName();
		this.#privateNames ??= new PrivateNames(this.#names, this.#eval?.privateNames);
		this.#privateNames.use(name, tokenStart, isTest);
		this.#current.context |= Context.privateNames;
		writer.emit(HirOp.PrivateKey, writer.name(name, tokenStart), tokenStart);
		this.#scanner.scan();
	}

	/** Whether the class at the current token has a name. */
	#namesClass(): boolean {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.scan();
		const isNamed = this.#atClassName();
		scanner.rewind(this.#checkpoints);
		return isNamed;
	}

	#atClassName(): boolean {
		if (this.#at(Token.OpenBrace) || this.#at(Token.Extends)) return false;
		return (
			this.#types === undefined ||
			(!this.#at(Token.LessThan) && !this.#at(Token.Implements))
		);
	}

	/** Takes the name of a class, which is strict code already. */
	#className(): number {
		const { token } = this.#scanner;
		if (isStrictReservedWord(token))
			throw this.#invalid("Unexpected strict mode reserved word");
		const current = this.#current;
		const { strict } = current;
		current.strict = true;
		const name = this.#bindingName();
		current.strict = strict;
		return name;
	}

	#classDeclaration(): void {
		const base = this.#continuations.length;
		this.#drive(this.#startClassDeclaration(), base);
	}

	#startClassDeclaration(): number {
		const scanner = this.#scanner;
		const { tokenStart: start } = scanner;
		this.#keyword();
		const { tokenStart, tokenEnd } = scanner;
		const name = this.#className();
		const slot = this.#declare(LocalKind.let, name, tokenStart, tokenEnd);
		this.#continuations.push(slot, name, tokenStart, Grammar.endClassDeclaration);
		return this.#classDefinition(start, name, tokenStart);
	}

	#classExpression(): void {
		const base = this.#continuations.length;
		this.#drive(this.#startClassExpression(), base);
	}

	#startClassExpression(): number {
		const scanner = this.#scanner;
		const { tokenStart: start } = scanner;
		this.#keyword();
		const { tokenStart } = scanner;
		const name = this.#atClassName() ? this.#className() : NO_NAME;
		return this.#classDefinition(start, name, tokenStart);
	}

	/** Takes a class that starts at `start` from after its name on, which its own code can use. */
	#classDefinition(start: number, name: number, nameStart: number): number {
		const types = this.#types;
		const current = this.#current;
		const { strict } = current;
		this.#privateNames ??= new PrivateNames(this.#names, this.#eval?.privateNames);
		current.strict = true;
		this.#enterNesting(FUNCTION_LEVELS);
		if (types !== undefined && this.#at(Token.LessThan))
			return this.#typeStep(types.typeParameters(), () =>
				this.#openClassDefinition(start, name, nameStart, strict),
			);
		return this.#openClassDefinition(start, name, nameStart, strict);
	}

	#openClassDefinition(
		start: number,
		name: number,
		nameStart: number,
		strict: boolean,
	): number {
		const writer = this.#writer;
		const binder = this.#binder;
		let slot = UNRESOLVED;
		if (name !== NO_NAME) {
			binder.openScope(writer, start, ScopeKind.class);
			slot = this.#declareLocal(LocalKind.const, name, nameStart, nameStart);
		}
		const index = writer.length;
		writer.open(HirOp.Class, start);
		this.#privateNames!.open();
		const isDerived = this.#at(Token.Extends);
		if (isDerived) {
			this.#keyword();
			this.#continuations.push(start, name, slot, Number(strict));
			this.#continuations.push(index, Grammar.classHeritage);
			return ExpressionMode.heritage;
		}
		return this.#classBody(start, name, slot, strict, index, false);
	}

	#classBody(
		start: number,
		name: number,
		slot: number,
		strict: boolean,
		index: number,
		isDerived: boolean,
	): number {
		const types = this.#types;
		if (
			types !== undefined &&
			(this.#at(Token.Implements) ||
				(isDerived && (this.#at(Token.LessThan) || this.#at(Token.LessThanLessThan))))
		)
			return this.#typeStep(this.#classTypes(types, isDerived), () =>
				this.#openClassBody(start, name, slot, strict, index, isDerived),
			);
		return this.#openClassBody(start, name, slot, strict, index, isDerived);
	}

	*#classTypes(types: TypeSyntax, isDerived: boolean): TypeTask {
		if (isDerived) yield* types.typeArguments();
		yield* types.tryImplements();
	}

	#openClassBody(
		start: number,
		name: number,
		slot: number,
		strict: boolean,
		index: number,
		isDerived: boolean,
	): number {
		const writer = this.#writer;
		if (isDerived) writer.emit(HirOp.Extends, 0, this.#start);
		const body = writer.length;
		writer.emit(HirOp.ClassBody, 0, this.#scanner.tokenStart);
		this.#expect(Token.OpenBrace);
		this.#privateNames!.startElements();
		(this.#classes ??= []).push({
			start,
			index,
			isDerived,
			flags: 0,
			hasConstructor: false,
			marks: [this.#binder.captures],
		});
		this.#continuations.push(name, slot, Number(strict), body);
		this.#continuations.push(Grammar.endClass);
		return Grammar.classElements;
	}

	get #openClass(): WrittenClass {
		return this.#classes!.at(-1)!;
	}

	#classElements(): number {
		while (this.#at(Token.Semicolon)) this.#scanner.scan();
		if (this.#at(Token.CloseBrace)) return Grammar.done;
		this.#continuations.push(Grammar.classElements);
		return this.#classElement();
	}

	#endClass(name: number, slot: number, strict: boolean, body: number): number {
		const open = this.#classes!.pop()!;
		const { start } = open;
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const privateNames = this.#privateNames!;
		this.#typeEdits?.startMember(false);
		if (!open.hasConstructor) this.#implicitConstructor(open);
		writer.settle(
			body,
			open.flags | (privateNames.seesEval ? ClassFlag.containsDirectEval : 0),
		);
		if (name !== NO_NAME) {
			const { marks } = open;
			const { tokenEnd: end } = scanner;
			writer.emit(HirOp.ClassName, slot, start);
			binder.initialized(writer, name, end);
			// All but the keys run once the class has its name.
			for (let at = 0; at < marks.length; at += 2)
				binder.tie(writer, marks[at]!, name, end, marks[at + 1]);
			binder.closeScope(writer);
		}
		writer.close(HirOp.EndClass);
		privateNames.close(writer);
		this.#current.strict = strict;
		this.#depth -= FUNCTION_LEVELS;
		scanner.scan();
		this.#start = start;
		this.#end = scanner.previousEnd;
		this.#shape = Shape.value;
		return Grammar.done;
	}

	#classElement(): number {
		const scanner = this.#scanner;
		const types = this.#types;
		const { tokenStart: written } = scanner;
		// Where it starts without the type syntax in front of it.
		let start = written;
		let modifiers = 0;
		for (;;) {
			const modifier = types === undefined ? 0 : types.tryMemberModifier(modifiers);
			modifiers |= modifier;
			if (modifier === 0) {
				if ((modifiers & MemberModifier.static) !== 0 || !this.#atStatic()) break;
				types?.checkStatic(modifiers);
				modifiers |= MemberModifier.static;
				scanner.scan();
			}
			if ((modifiers & MemberModifier.static) === 0) start = scanner.tokenStart;
		}
		if (types !== undefined && modifiers !== 0)
			types.checkMemberOf(this.#openClass.start, modifiers);
		// No code is made for the accessor that an abstract one asks for.
		if ((modifiers & MemberModifier.abstract) === 0) types?.rejectRuntimeSyntax();
		if ((modifiers & (MemberModifier.abstract | MemberModifier.declare)) !== 0)
			return this.#typeStep(types!.eraseMember(written, modifiers));
		if (modifiers !== 0 && this.#at(Token.OpenBrace)) return this.#staticBlock(start);
		const skipped =
			types !== undefined &&
			(this.#at(Token.OpenBracket)
				? this.#computedMemberTypes(types, written, modifiers)
				: types.tryMemberOverload(written, modifiers));
		return skipped === false
			? this.#runtimeClassElement(start, modifiers)
			: this.#erasedClassElement(skipped, start, modifiers);
	}

	#erasedClassElement(
		result: TypeResult<boolean>,
		start: number,
		modifiers: number,
	): number {
		return this.#typeStep(result, (skipped) =>
			skipped ? Grammar.done : this.#runtimeClassElement(start, modifiers),
		);
	}

	*#computedMemberTypes(
		types: TypeSyntax,
		start: number,
		modifiers: number,
	): TypeTask<boolean> {
		if (yield* types.tryIndexSignature(start)) return true;
		const found = types.tryMemberOverload(start, modifiers);
		return typeof found === "boolean" ? found : yield* found;
	}

	/** Reads an element of which `start` is the first token that stays. `modifiers` are ahead of its name. */
	#runtimeClassElement(start: number, modifiers: number): number {
		const scanner = this.#scanner;
		this.#typeEdits?.startMember(
			(modifiers & MemberModifier.static) === 0 &&
				(this.#at(Token.OpenBracket) ||
					this.#at(Token.Asterisk) ||
					this.#at(Token.In) ||
					this.#at(Token.Instanceof)),
		);
		const mode = this.#objectFieldKind();

		const { token, tokenStart: keyStart, tokenEnd: keyEnd } = scanner;
		if (token === Token.OpenBracket) {
			this.#continuations.push(start, modifiers, mode);
			return this.#memberKey();
		}
		const key = token === Token.PrivateName ? this.#privateName() : this.#objectKeyName();
		if (token === Token.PrivateName) scanner.scan();
		return this.#classElementAfterKey(
			start,
			modifiers,
			mode,
			token,
			key,
			keyStart,
			keyEnd,
		);
	}

	#classElementAfterKey(
		start: number,
		modifiers: number,
		mode: number,
		token: Token,
		key: number,
		keyStart: number,
		keyEnd: number,
	): number {
		const open = this.#openClass;
		const writer = this.#writer;
		const types = this.#types;
		const isPrivate = token === Token.PrivateName;
		const { previousEnd, tokenStart: optionalAt } = this.#scanner;
		const isStatic = (modifiers & MemberModifier.static) !== 0;
		const isOptional =
			token !== Token.Constructor && !isAccessor(mode) && types?.tryOptional() === true;
		const isPlain = (mode & 7) === FieldKind.data;
		const isMethod =
			!isPlain ||
			this.#at(Token.OpenParen) ||
			(types !== undefined && this.#at(Token.LessThan));
		let kind = isMethod && isPlain ? MemberKind.method : FIELD_MEMBERS[mode & 7]!;
		if (key !== NO_NAME) {
			if (key === ARGUMENTS && isIdentifierOrKeyword(token))
				this.#current.mentionsArguments = true;
			const text = this.#names.text(key);
			const reject = (message: string) => {
				throw new Rejection("syntax", message, keyStart, keyEnd);
			};
			if (isStatic && text === "prototype")
				reject("Classes may not have a static property named 'prototype'");
			if (text === (isPrivate ? "#constructor" : "constructor")) {
				if (!isMethod) reject("Classes may not have a field named 'constructor'");
				if (isPrivate) reject("Class constructor may not be a private method");
				if (!isStatic) {
					const flags = mode >>> 3;
					if (!isPlain && flags === 0 && kind !== MemberKind.method)
						reject("Class constructor may not be an accessor");
					if ((flags & BodyFlag.generator) !== 0 || (!isPlain && flags === 0))
						reject("Class constructor may not be a generator");
					if (flags !== 0) reject("Class constructor may not be an async method");
					if (open.hasConstructor) reject("A class may only have one constructor");
					open.hasConstructor = true;
					kind = MemberKind.constructor;
				}
			}
			if (isPrivate) {
				this.#privateNames!.declare(key, kind, isStatic, keyStart, keyEnd);
				this.#current.context |= Context.privateNames;
				writer.emit(HirOp.PrivateMember, writer.name(key, keyStart), keyStart);
			} else if (kind !== MemberKind.constructor)
				writer.emit(
					HirOp.MemberName,
					isIdentifierOrKeyword(token)
						? writer.name(key, keyStart)
						: writer.text(key, keyStart),
					keyStart,
				);
		}
		if (!isMethod)
			return this.#classField(start, isStatic, previousEnd, isOptional ? optionalAt : -1);
		types?.checkMethod(modifiers, kind === MemberKind.constructor);
		return this.#classMethod(
			start,
			mode,
			kind | (isStatic ? MemberFlag.static : 0),
			isPrivate && kind === MemberKind.method ? key : NO_NAME,
		);
	}

	/** Whether the current token says that an element is static, which can be the name of one too. */
	#atStatic(): boolean {
		const scanner = this.#scanner;
		if (!this.#at(Token.Static) || (scanner.flags & TokenFlag.Escaped) !== 0)
			return false;
		scanner.mark(this.#checkpoints);
		const next = scanner.scan();
		const isModifier =
			next === Token.OpenBrace || next === Token.Asterisk || startsMemberKey(next);
		scanner.rewind(this.#checkpoints);
		return isModifier;
	}

	/** Takes a computed key, which the class needs before it can have any function. */
	#memberKey(): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const privateNames = this.#privateNames!;
		const { captures } = binder;
		const { count } = privateNames;
		scanner.scan();
		writer.open(HirOp.MemberKey, scanner.tokenStart);
		this.#continuations.push(captures, count, Grammar.memberKey);
		return ExpressionMode.assignment;
	}

	#endMemberKey(captures: number, count: number): void {
		const writer = this.#writer;
		const binder = this.#binder;
		const open = this.#openClass;
		writer.close(HirOp.EndMemberKey, this.#start);
		this.#expect(Token.CloseBracket);
		binder.ahead(captures, open.index, open.start);
		if (binder.captures !== captures) open.marks.push(captures, binder.captures);
		if (this.#privateNames!.count !== count) open.flags |= ClassFlag.privateInKey;
	}

	/** Takes a method from its parameters on. `mode` is that of `#objectFieldKind`. */
	#classMethod(
		start: number,
		mode: number,
		member: number,
		privateMethod: number,
	): number {
		const types = this.#types;
		if (
			types !== undefined &&
			this.#at(Token.LessThan) &&
			member !== MemberKind.constructor &&
			!isAccessor(mode)
		)
			return this.#typeStep(types.typeParameters(), () =>
				this.#openClassMethod(start, mode, member, privateMethod),
			);
		return this.#openClassMethod(start, mode, member, privateMethod);
	}

	#openClassMethod(
		start: number,
		mode: number,
		member: number,
		privateMethod: number,
	): number {
		const open = this.#openClass;
		const { tokenStart: at } = this.#scanner;
		const kind = mode >>> 3;
		const isConstructor = member === MemberKind.constructor;
		const classFlags = isConstructor && open.isDerived ? BodyFlag.derivedConstructor : 0;
		const role = isConstructor ? Role.constructor : Role.member;
		const flags = kind | classFlags | (isConstructor ? 0 : BodyFlag.method);
		const written = this.#reuse(EMPTY, at, role, flags);
		if (written === undefined) {
			this.#openFunction(EMPTY, at, false, true, kind);
			const method = this.#current;
			method.isMember = true;
			method.isConstructor = isConstructor;
			method.accessor = isAccessor(mode) ? mode & 7 : 0;
			method.isMethod = !isConstructor;
			method.classFlags = classFlags;
			this.#continuations.push(at, start, mode, member);
			this.#continuations.push(privateMethod, Grammar.classMethod);
			return this.#startRestOfFunction(at, NO_NAME);
		}
		return this.#endClassMethod(written, at, start, mode, member, privateMethod);
	}

	#endClassMethod(
		written: FunctionHir,
		at: number,
		start: number,
		mode: number,
		member: number,
		privateMethod: number,
	): number {
		this.#checkAccessor(written, mode, at);
		this.#member(this.#openClass, written, at, member, start);
		if (privateMethod !== NO_NAME)
			this.#privateNames!.method(privateMethod, this.#writer.length - 1);
		return Grammar.done;
	}

	/** Has the class make the function that closed last, once it has all of its keys. */
	#member(
		open: WrittenClass,
		written: FunctionHir,
		at: number,
		member: number,
		start: number,
	): void {
		const binder = this.#binder;
		const { captures } = binder;
		this.#closure(written, at);
		binder.ahead(captures, open.index, open.start);
		this.#writer.emit(HirOp.Member, member, start);
	}

	#implicitConstructor(open: WrittenClass): void {
		const { start, isDerived } = open;
		// It has no tokens to skip, but it can turn out to be the one of before.
		this.#reuse(EMPTY, start, Role.constructor, 0);
		this.#openFunction(EMPTY, start, false, true);
		this.#current.entry = start;
		this.#current.classFlags =
			BodyFlag.implicitConstructor | (isDerived ? BodyFlag.derivedConstructor : 0);
		const written = this.#closeFunction(0, start + 1);
		this.#member(open, written, start, MemberKind.constructor, start);
	}

	/** Takes a field from after its name on, which ends at `nameEnd`, and its `?` at `optionalAt`. */
	#classField(
		start: number,
		isStatic: boolean,
		nameEnd: number,
		optionalAt: number,
	): number {
		const scanner = this.#scanner;
		const types = this.#types;
		const isDefinite =
			!isStatic && optionalAt < 0 && types?.tryDefiniteAssignment() === true;
		const isAnnotated = types !== undefined && this.#at(Token.Colon);
		const annotationAt = isAnnotated ? scanner.tokenStart : optionalAt;
		// Without its type, a field that is spelled like a modifier would be one of the next member.
		const isModifier =
			annotationAt >= 0 &&
			/(?<![\p{ID_Continue}$])(?:get|set|static)$/u.test(
				scanner.text.slice(Math.max(start, nameEnd - "$static".length), nameEnd),
			);
		if (isModifier && !isAnnotated) types!.endOptionalField(optionalAt);
		const typed = isAnnotated && types.annotation(isModifier ? "field" : "type");
		return typeof typed === "boolean"
			? this.#classFieldValue(
					start,
					isStatic,
					nameEnd,
					annotationAt,
					isModifier,
					isDefinite,
				)
			: this.#typedClassField(
					typed,
					start,
					isStatic,
					nameEnd,
					annotationAt,
					isModifier,
					isDefinite,
				);
	}

	#typedClassField(
		type: TypeTask<boolean>,
		start: number,
		isStatic: boolean,
		nameEnd: number,
		annotationAt: number,
		isModifier: boolean,
		isDefinite: boolean,
	): number {
		return this.#typeStep(type, () =>
			this.#classFieldValue(
				start,
				isStatic,
				nameEnd,
				annotationAt,
				isModifier,
				isDefinite,
			),
		);
	}

	#classFieldValue(
		start: number,
		isStatic: boolean,
		nameEnd: number,
		annotationAt: number,
		isModifier: boolean,
		isDefinite: boolean,
	): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const current = this.#current;
		if (isDefinite && this.#at(Token.Equals))
			throw this.#invalid("Unexpected definite assignment assertion");
		const hasValue = this.#accept(Token.Equals);
		const { tokenStart: valueStart } = scanner;
		if (isStatic) {
			const { initializer } = current;
			current.initializer = Initializer.staticField;
			writer.open(HirOp.Static, start);
			if (hasValue) {
				this.#continuations.push(Number(isModifier), nameEnd, annotationAt, initializer);
				this.#continuations.push(Grammar.staticField);
				return ExpressionMode.assignment;
			}
			writer.emit(HirOp.Undefined, 0, start);
			return this.#endStaticField(initializer, nameEnd, annotationAt, isModifier, false);
		}
		if (!hasValue) {
			const end = this.#fieldEnd(nameEnd, annotationAt, isModifier, false);
			writer.emit(HirOp.Field, end - start, start);
			return Grammar.done;
		}
		// Only its end tells whether it is the one of before.
		this.#reuse(EMPTY, valueStart, Role.field, 0);
		this.#openFunction(EMPTY, valueStart, false, true);
		const value = this.#current;
		value.classFlags = BodyFlag.fieldInitializer;
		value.initializer = Initializer.field;
		value.entry = valueStart;
		this.#continuations.push(start, Number(isModifier), nameEnd, annotationAt);
		this.#continuations.push(valueStart, Grammar.instanceField);
		return ExpressionMode.assignment;
	}

	#fieldEnd(
		nameEnd: number,
		annotationAt: number,
		isModifier: boolean,
		hasValue: boolean,
	): number {
		const scanner = this.#scanner;
		if (!this.#endsStatement()) throw this.#unexpected();
		if (this.#accept(Token.Semicolon)) return scanner.previousEnd;
		const { previousEnd: end } = scanner;
		if (hasValue) {
			this.#typeEdits?.endValue();
			return this.#typeEdits?.endWithout(end) ?? end;
		}
		// There a semicolon takes the place of the annotation.
		return isModifier && !this.#at(Token.CloseBrace) ? annotationAt + 1 : nameEnd;
	}

	#endStaticField(
		initializer: Initializer,
		nameEnd: number,
		annotationAt: number,
		isModifier: boolean,
		hasValue: boolean,
	): number {
		this.#current.initializer = initializer;
		this.#writer.close(
			HirOp.EndStaticField,
			this.#fieldEnd(nameEnd, annotationAt, isModifier, hasValue),
		);
		return Grammar.done;
	}

	#endInstanceField(
		start: number,
		valueStart: number,
		nameEnd: number,
		annotationAt: number,
		isModifier: boolean,
	): number {
		this.#writer.emit(HirOp.FieldValue, 0, this.#start);
		const written = this.#closeFunction(
			0,
			this.#fieldEnd(nameEnd, annotationAt, isModifier, true),
		);
		// Its code is in that of the class, and so in what the function around that can depend on.
		if ((written.body[Header.flags]! & BodyFlag.readsInvocation) !== 0)
			this.#current.readsInvocation = true;
		this.#member(this.#openClass, written, valueStart, MemberKind.field, start);
		return Grammar.done;
	}

	/** Takes a static block, whose names are its own though it runs with the code around the class. */
	#staticBlock(start: number): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const current = this.#current;
		this.#typeEdits?.startMember(false);
		const { initializer, targets, labels, inParameters } = current;
		(this.#staticBlocks ??= []).push({
			initializer,
			targets,
			labels,
			inParameters,
			shared: this.#shared,
			completes: this.#completes,
		});
		current.classFlags |= BodyFlag.staticBlocks;
		current.initializer = Initializer.staticBlock;
		// What it declares is its own, also in the default of a parameter.
		current.inParameters = false;
		current.targets = [];
		current.labels = new Map<number, number>();
		this.#shared = undefined;
		this.#completes = false;
		this.#enterNesting();
		writer.open(HirOp.Static, start);
		binder.openStaticBlock(writer, start);
		const at = scanner.tokenStart;
		scanner.scan();
		this.#continuations.push(Grammar.staticBlock);
		return this.#startList(at);
	}

	#endStaticBlock(): number {
		const { initializer, targets, labels, inParameters, shared, completes } =
			this.#staticBlocks!.pop()!;
		const scanner = this.#scanner;
		const writer = this.#writer;
		const current = this.#current;
		this.#binder.closeStaticBlock(writer);
		const { tokenEnd } = scanner;
		scanner.scan();
		writer.close(HirOp.EndStaticBlock, tokenEnd);
		this.#depth--;
		this.#shared = shared;
		this.#completes = completes;
		current.initializer = initializer;
		current.inParameters = inParameters;
		current.targets = targets;
		current.labels = labels;
		return Grammar.done;
	}

	#objectKeyName(): number {
		const scanner = this.#scanner;
		let name = scanner.name;
		if (scanner.token === Token.StringLiteral) {
			this.#rejectOctal();
			name = scanner.stringName();
		} else if (scanner.token === Token.NumericLiteral) {
			this.#rejectOctal();
			name = this.#names.intern(String(scanner.numberValue()));
		} else if (scanner.token === Token.BigIntLiteral) {
			name = this.#names.intern(scanner.bigIntValue().toString());
		} else if (!isIdentifierOrKeyword(scanner.token)) throw this.#unexpected();
		scanner.scan();
		return name;
	}

	#objectMethod(mode: number): number {
		const { tokenStart: start } = this.#scanner;
		this.#enterNesting(FUNCTION_LEVELS);
		const flags = mode >>> 3;
		const written = this.#reuse(EMPTY, start, Role.method, flags | BodyFlag.method);
		if (written === undefined) {
			this.#openFunction(EMPTY, start, false, undefined, flags);
			this.#current.isMethod = true;
			this.#current.isMember = true;
			this.#current.accessor = isAccessor(mode) ? mode & 7 : 0;
			this.#continuations.push(start, mode, Grammar.endObjectMethod);
			return this.#startRestOfFunction(start, NO_NAME);
		}
		return this.#endObjectMethod(written, start, mode);
	}

	#endObjectMethod(written: FunctionHir, start: number, mode: number): number {
		this.#checkAccessor(written, mode, start);
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
		return Grammar.done;
	}

	/** Checks the parameters of a function from `start` that `mode` can say to be an accessor. */
	#checkAccessor({ body }: FunctionHir, mode: number, start: number): void {
		const kind = mode & 7;
		if (kind !== FieldKind.getter && kind !== FieldKind.setter) return;
		const flags = body[Header.flags]!;
		const parameters =
			(flags & BodyFlag.parameterPatterns) === 0
				? body[Header.parameters]!
				: patternedFormals(new BodyReader(body, this.#names)).positions.length;
		if (kind === FieldKind.getter && parameters !== 0)
			throw new Rejection(
				"syntax",
				"Getter must not have any formal parameters.",
				start,
				start + 1,
			);
		if (kind === FieldKind.setter && parameters !== 1)
			throw new Rejection(
				"syntax",
				"Setter must have exactly one formal parameter.",
				start,
				start + 1,
			);
		if (kind === FieldKind.setter && (flags & BodyFlag.restParameter) !== 0)
			throw new Rejection(
				"syntax",
				"A setter cannot have a rest parameter",
				start,
				start + 1,
			);
	}

	#endObjectField(position: number, kind: number): void {
		this.#writer.close(HirOp.EndObjectField, position, kind & 7);
		if (!this.#accept(Token.Comma) && !this.#at(Token.CloseBrace))
			throw this.#unexpected();
	}

	/** Most heads are only names, so they don't need a balanced scan. */
	#startsArrow(): boolean {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.scan();
		while (this.#isIdentifier() && scanner.scan() === Token.Comma) scanner.scan();
		const cover =
			this.#at(Token.Equals) || this.#at(Token.DotDotDot) || this.#atPattern();
		const isHead = this.#accept(Token.CloseParen) && this.#atArrow();
		scanner.rewind(this.#checkpoints);
		return (
			isHead ||
			(cover &&
				(this.#mayHaveArrow ??= scanner.text.includes("=>")) &&
				this.#patternProbe.arrow(scanner, this.#checkpoints, this.#skimMode()))
		);
	}

	/** Whether what is before the current token can be the parameters of an arrow function. */
	#atArrow(): boolean {
		return this.#at(Token.EqualsGreaterThan) && !this.#scanner.hasPrecedingLineBreak();
	}

	/** Rejects what after a comma in parentheses only parameters can have. */
	#rejectEndOfHead(): void {
		if (this.#at(Token.DotDotDot)) throw this.#arrowHead();
		if (!this.#at(Token.CloseParen)) return;
		const rejection = this.#unexpected();
		this.#scanner.scan();
		throw this.#atArrow() ? this.#arrowHead() : rejection;
	}

	#arrowHead(): Rejection {
		return this.#invalid("Invalid arrow function parameter list");
	}

	#enterNesting(levels = 1): void {
		this.#depth += levels;
	}

	/** Emits the literal at the current token, whose value is `text`. */
	#text(op: HirOp, text: string): void {
		this.#literal(op, this.#names.intern(text));
	}

	#literal(op: HirOp, name: number): void {
		const { tokenStart } = this.#scanner;
		this.#writer.emit(op, this.#writer.text(name, tokenStart), tokenStart);
	}

	#identifier(canBeArrow: boolean, conditionalArm = false): number {
		const scanner = this.#scanner;
		const { token, name, tokenStart, tokenEnd } = scanner;
		const escaped = (scanner.flags & TokenFlag.Escaped) !== 0;
		const isAsync = token === Token.Async && !escaped;
		scanner.scan();
		this.#end = scanner.previousEnd;
		if (isAsync && canBeArrow && !scanner.hasPrecedingLineBreak()) {
			if (this.#isIdentifier() && this.#isBeforeArrow())
				return this.#asyncArrow(tokenStart);
			const isHead =
				this.#at(Token.OpenParen) ||
				(this.#types !== undefined && this.#at(Token.LessThan));
			if (isHead) {
				const found =
					this.#types?.looksLikeArrow(conditionalArm, true) ?? this.#startsArrow();
				if (found === true)
					return this.#queueArrow(
						tokenStart,
						undefined,
						NO_NAME,
						0,
						tokenStart,
						BodyFlag.async,
					);
				if (found !== false) {
					this.#typedAsync = { probe: found, name, start: tokenStart };
					return this.#suspend(ExpressionResume.operand, Grammar.asyncTypedIdentifier);
				}
			}
		}
		if (canBeArrow && this.#atArrow())
			return this.#queueArrow(tokenStart, token, name, tokenEnd);
		this.#name = name;
		this.#escapedName = escaped;
		this.#use(HirOp.ReadBinding, name, tokenStart);
		this.#shape = Shape.name;
		return ExpressionStage.suffix;
	}

	/** Takes an async arrow function from `start` whose only parameter, without parentheses, is next. */
	#asyncArrow(start: number): number {
		const { token, name, tokenStart, tokenEnd } = this.#scanner;
		if (token === Token.Await) throw this.#unexpected();
		this.#scanner.scan();
		return this.#queueArrow(start, token, name, tokenEnd, tokenStart, BodyFlag.async);
	}

	#isBeforeArrow(): boolean {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.scan();
		const isBefore = this.#atArrow();
		scanner.rewind(this.#checkpoints);
		return isBefore;
	}

	/** Emits an operation on the slot of `name`, or on what stands for that until it is known. */
	#use(op: HirOp, name: number, position: number): void {
		const writer = this.#writer;
		limit(writer.length + 1, "operations", position);
		if (name === this.#requireName) this.#current.context |= Context.loader;
		if (
			name === ARGUMENTS &&
			this.#current.initializer !== Initializer.none &&
			// It can still turn out to be a label.
			!(this.#at(Token.Colon) && position === this.#expressionStatementAt)
		)
			throw new Rejection(
				"syntax",
				"'arguments' is not allowed in class field initializer or static initialization block",
				position,
				position + "arguments".length,
			);
		writer.emit(op, this.#binder.use(writer, op, name), position);
	}

	/** Has the declaration of `name` give its local the value of the last operation. */
	#initialize(slot: number, name: number, position: number): void {
		const writer = this.#writer;
		if (slot === SHARED) {
			this.#use(this.#strict ? HirOp.SetBinding : HirOp.WriteBinding, name, position);
			writer.emit(HirOp.Drop, 0, position);
			return;
		}
		writer.emit(HirOp.InitializeBinding, slot, position);
		this.#binder.initialized(writer, name, this.#scanner.previousEnd);
	}

	/** Whether the current token can be an identifier here. */
	#isIdentifier(): boolean {
		const { token } = this.#scanner;
		if (token === Token.Identifier || isContextualKeyword(token)) return true;
		if (token === Token.Await)
			return !this.#module && !this.#isIn(BodyFlag.async) && !this.#isInStaticBlock;
		return (
			isStrictReservedWord(token) &&
			!this.#strict &&
			!(token === Token.Yield && this.#isIn(BodyFlag.generator))
		);
	}

	/** Takes the current token as what it means, which a word with an escape loses. */
	#keyword(): void {
		this.#rejectEscapedWord();
		this.#scanner.scan();
	}

	#rejectEscapedWord(): void {
		const { flags, token } = this.#scanner;
		if (flags & TokenFlag.Escaped && isReservedWord(token))
			throw this.#invalid("Keyword must not contain escaped characters");
	}

	/** Rejects a word that means something here, unless it is spelled without escapes. */
	#rejectEscape(): void {
		if (this.#scanner.flags & TokenFlag.Escaped)
			throw this.#invalid("Keyword must not contain escaped characters");
	}

	#at(token: Token): boolean {
		return this.#scanner.token === token;
	}

	#accept(token: Token): boolean {
		if (!this.#at(token)) return false;
		this.#scanner.scan();
		return true;
	}

	#expect(token: Token): void {
		if (!this.#accept(token)) throw this.#unexpected();
	}

	/** Whether a statement can end before the current token. */
	#endsStatement(): boolean {
		return (
			this.#at(Token.Semicolon) ||
			this.#at(Token.CloseBrace) ||
			this.#at(Token.EndOfFile) ||
			this.#scanner.hasPrecedingLineBreak()
		);
	}

	#semicolon(): void {
		if (!this.#endsStatement()) throw this.#unexpected();
		this.#accept(Token.Semicolon);
	}

	#rejectOctal(): void {
		const { flags, tokenStart, tokenEnd } = this.#scanner;
		if (flags & TokenFlag.LegacyOctal)
			this.#rejectStrict(
				"Octal literals and octal escape sequences are not allowed in strict mode.",
				tokenStart,
				tokenEnd,
			);
	}

	/** Rejects what strict code doesn't allow, now or once the function turns out to be strict. */
	#rejectStrict(message: string, start: number, end: number): void {
		const rejection = new Rejection("syntax", message, start, end);
		if (this.#strict) throw rejection;
		this.#current.sloppyOnly ??= rejection;
	}

	#redeclared(name: number, start: number, end: number): Rejection {
		const text = this.#names.text(name);
		return new Rejection(
			"syntax",
			`Identifier '${text}' has already been declared`,
			start,
			end,
		);
	}

	#invalid(message: string): Rejection {
		const { tokenStart, tokenEnd } = this.#scanner;
		return new Rejection("syntax", message, tokenStart, tokenEnd);
	}

	#unexpected(): Rejection {
		const { text, tokenStart, tokenEnd } = this.#scanner;
		return this.#invalid(
			this.#at(Token.EndOfFile)
				? "Unexpected end of input"
				: `Unexpected token '${text.slice(tokenStart, tokenEnd)}'`,
		);
	}

	/**
	 * What `rejection` makes of where the first name at or after `position` is. The operation
	 * that uses a name can be at a parenthesis or a `delete` in front of it.
	 */
	#atWord(
		position: number,
		rejection: (start: number, end: number) => Rejection,
	): Rejection {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.pos = position;
		do scanner.scan();
		while (!isIdentifierOrKeyword(scanner.token) || this.#at(Token.Delete));
		const result = rejection(scanner.tokenStart, scanner.tokenEnd);
		scanner.rewind(this.#checkpoints);
		return result;
	}

	#unsupported(
		what: string,
		start = this.#scanner.tokenStart,
		end = this.#scanner.tokenEnd,
	): Rejection {
		return new Rejection("unsupported", `${what} is not supported yet`, start, end);
	}
}

/** Whether `token` can start the key of a property that follows a word like `get` or `static`. */
function isTypeTask<T>(result: TypeResult<T>): result is TypeTask<T> {
	return typeof result === "object";
}

function startsMemberKey(token: Token): boolean {
	return (
		token === Token.OpenBracket ||
		token === Token.StringLiteral ||
		token === Token.NumericLiteral ||
		token === Token.BigIntLiteral ||
		token === Token.PrivateName ||
		isIdentifierOrKeyword(token)
	);
}

function isUpdate(token: Token): boolean {
	return token === Token.PlusPlus || token === Token.MinusMinus;
}

function isCoalesce(token: Token): boolean {
	return token === Token.QuestionQuestion;
}
