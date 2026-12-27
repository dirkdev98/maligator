import { COMMONJS_WRAPPER, CommonJSParameter } from "../graph.ts";
import { EMBED_SOURCE_MODULE } from "../node-host.ts";
import { aliasedRequest } from "../request-names.ts";
import type { RequestAliases } from "../request-names.ts";
import { singleArgumentMethodCall } from "../runtime-operations.ts";
import { Binder, CONFLICT, ScopeKind, UNRESOLVED } from "./binder.ts";
import { Checkpoints } from "./columns.ts";
import { SharedNames } from "./entries-script.ts";
import type { EvalContext } from "./entries-script.ts";
import { isArrayReader, isStringRegExpMethod, ReceiverSpelling, validateRegExp } from "./expressions-shape.ts";
import {
	ExpressionMode,
	ExpressionResume,
	ExpressionStack,
	ExpressionStage,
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
	MAX_OPERAND,
	MemberFlag,
	MemberKind,
	OPERATIONS,
	PatternBinding,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { DEFAULT_LOCAL, importDataType, ModuleSyntax } from "./module-syntax.ts";
import type { DynamicImport, EmbedCallSpan, ImportPhase, ModuleStatement, ProgramBody, WrittenDeclarator } from "./module-syntax.ts";
import { PrivateNames } from "./classes-private.ts";
import type { NameTable } from "./names.ts";
import { CountingScanner } from "./parse-work.ts";
import type { ParseWork } from "./parse-work.ts";
import { Rejection } from "./rejection.ts";
import { Context, DEPTH_SHIFT, Role, WITHIN } from "./resident.ts";
import type { ResidentBodies, ResidentFunction } from "./resident.ts";
import { Scanner } from "./scanner.ts";
import { PatternProbe } from "./statements-scan.ts";
import { patternedFormals } from "./patterns.ts";
import {
	isContextualKeyword,
	isIdentifierOrKeyword,
	isReservedWord,
	isStrictReservedWord,
	Token,
	TokenFlag,
	wordToken,
} from "./tokens.ts";
import { TypeEdits, TypeSyntax } from "./type-syntax.ts";
import { visibleRequires, wrapperRequires } from "./wrapper-require.ts";
import type { RequireReads } from "./wrapper-require.ts";
import { BodyWriter, limit } from "./writer.ts";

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
	/** Which `module.require` to read as the name `require`. */
	readonly requireReads?: RequireReads;
	/** What this one can take from the version before it, whose `names` it has to share. */
	readonly resident?: ResidentBodies;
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

export interface ParsedProgram {
	/** The table that the bodies are attached to. */
	readonly names: NameTable;
	/** The function declarations, in source order. */
	readonly functions: ReadonlyArray<ParsedFunction>;
	readonly program: ProgramBody;
	readonly typeEdits?: TypeEdits;
	readonly templateSites?: ReadonlyArray<TemplateSite>;
	/** Whether a function in it reads `module.require` as a use of `require`. */
	readonly readsWrapperRequire?: true;
}

/**
 * Parses `text` and binds its names in one pass over its tokens. Only a source without any
 * error has HIR: the first one found is the result otherwise.
 */
export function parseProgram(
	text: string,
	options: ParseOptions,
): ParsedProgram | Rejection {
	try {
		const parsed = new Parser(text, options).program();
		return options.commonJS && !options.runtimeImports && parsed.program.loaderSyntax === true
			? withWrapperRequires(parsed, text, options)
			: parsed;
	} catch (error) {
		if (error instanceof Rejection) return error;
		throw error;
	}
}

/**
 * Has `module.require` in a CommonJS module be the `require` of its wrapper, as both load a request
 * the same way and only the name can bundle it. Whether that is what it reads, and what the
 * functions around it have to capture then, takes the whole module. As next to none has such a
 * read, those are parsed again.
 */
function withWrapperRequires(parsed: ParsedProgram, text: string, options: ParseOptions): ParsedProgram {
	let requireReads = wrapperRequires(text, parsed.program, options.names);
	while (requireReads !== undefined) {
		const { program, ...rest } = new Parser(text, { ...options, resident: undefined, requireReads }).program();
		const visible = visibleRequires(requireReads, program, options.names);
		if (visible.size === requireReads.size) return { ...rest, program, readsWrapperRequire: true };
		requireReads = visible.size > 0 ? visible : undefined;
	}
	return parsed;
}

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

const FIELD_MEMBERS: Readonly<Record<number, number>> = {
	[FieldKind.data]: MemberKind.field,
	[FieldKind.getter]: MemberKind.getter,
	[FieldKind.setter]: MemberKind.setter,
	[FieldKind.method]: MemberKind.method,
};

const CallFlag = {
	method: 1, async: 2, construct: 4, regExpArgument: 8, spread: 16, itemSpread: 32,
	arrayMethod: 64, optional: 128, directEval: 256, fastMethod: 512,
} as const;

/** Whether an expression of `shape` can't be assigned, whatever the mode. */
function isValue(shape: Shape): boolean {
	return shape <= Shape.optional;
}

/** Bounds native stack use by statements and functions until they use the expression driver. */
export const MAX_NESTING = 500;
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
const UNARY: ReadonlyMap<Token, HirOp> = new Map<Token, HirOp>([
	[Token.Minus, HirOp.Neg],
	[Token.Plus, HirOp.ToNumber],
	[Token.Exclamation, HirOp.Not],
	[Token.Tilde, HirOp.BitNot],
	[Token.Typeof, HirOp.TypeOf],
	[Token.Void, HirOp.Void],
]);

const NO_HEAD = -1;
const PATTERN_VALUE_RESUME = 32;
const JumpRegion = { label: 0, loop: 1, selection: 2 } as const;
type ResourceOp = typeof HirOp.Using | typeof HirOp.AwaitUsing;
/** Where a name would be, for a function that doesn't call itself anything. */
const NO_NAME = -1;
/** The slot of what a script declares for code outside of it, which is no local. */
const SHARED = -2;
const NO_FUNCTIONS: ReadonlyArray<FunctionHir> = [];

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
	resourceScopes: Array<number> | undefined;
	patternMarks: Array<number> | undefined;
	hasResources = false;

	constructor(names: NameTable) {
		this.writer = new BodyWriter(names);
	}

	begin(name: number, start: number, isArrow: boolean, strict: boolean, kind: number): void {
		this.writer.begin(name, start);
		this.functions = undefined;
		this.isArrow = isArrow;
		this.isMethod = false;
		this.isMember = false;
		this.isConstructor = false;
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
		if (this.resourceScopes !== undefined) this.resourceScopes.length = 0;
		if (this.patternMarks !== undefined) this.patternMarks.length = 0;
		this.strict = strict;
		this.sloppyOnly = undefined;
	}
}

/**
 * A recursive descent over the tokens that emits each operation as soon as its operands are
 * read. It decides by the current token, and goes back from a look at the next one only where
 * the grammar needs that.
 */
class Parser {
	readonly #mayUseResources: boolean;
	readonly #scanner: Scanner;
	readonly #work: ParseWork | undefined;
	readonly #types: TypeSyntax | undefined;
	readonly #typeEdits: TypeEdits | undefined;
	readonly #names: NameTable;
	readonly #binder = new Binder();
	/** By depth, each for one function after another. */
	readonly #open: Array<OpenFunction> = [];
	/** How many functions are around the current token. */
	#functionDepth = 0;
	/** The innermost of them. */
	#current: OpenFunction;
	readonly #checkpoints = new Checkpoints();
	#patternProbe: PatternProbe | undefined;
	/**
	 * Per operator that still waits for its last operand: where its first one starts, its token
	 * and position, and its precedence. For an assignment, what it stores to comes before that:
	 * the operation that stores, the name or operand of that, where V8 reads the target, and
	 * where the last operation of the target is.
	 */
	readonly #waiting = new ExpressionStack();
	readonly #continuations = new ExpressionStack();
	/** How much of what can nest is around the current token. */
	#depth = 0;
	/** The depth of the `for` head that has an expression before its first `;`, while that is read. */
	#headDepth = NO_HEAD;
	#privateNames: PrivateNames | undefined;
	/** The operation that gives `this` for the property of `super` that was read last. */
	#superAt = 0;
	/** Where the last statement starts that is an expression, or a label. */
	#expressionStatementAt = -1;

	/** The numbers of `this`, `arguments` and an empty name in the table. */
	readonly #thisName: number;
	readonly #argumentsName: number;
	readonly #emptyName: number;
	readonly #requireName: number;
	readonly #moduleName: number;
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

	readonly #functions: Array<ParsedFunction> = [];
	readonly #module: boolean;
	readonly #commonJS: boolean;
	readonly #runtimeImports: boolean;
	readonly #aliases: RequestAliases | undefined;
	readonly #moduleSyntax: ModuleSyntax;
	#dynamicImports: Array<DynamicImport> | undefined;
	#moduleDeclarators: Array<WrittenDeclarator> | undefined;
	#enumSyntax: true | undefined;
	#embedCalls: Map<number, EmbedCallSpan> | undefined;
	readonly #requireReads: RequireReads | undefined;
	#importMeta: number | undefined;
	#templateSites: Array<TemplateSite> | undefined;
	readonly #resident: ResidentBodies | undefined;
	/** What the function that opens next was in the version before. */
	#found: ResidentFunction | undefined;
	#mayHaveArrow: boolean | undefined;
	/** Whether the code around all functions is strict. */
	readonly #strictProgram: boolean;
	readonly #eval: EvalContext | undefined;
	readonly #directEval: boolean;
	/** Whether an object may have the names used here, which each use then has to look up. */
	#isDynamic: boolean;
	/** Whether a statement outside of functions can give the program its value. */
	#completes: boolean;
	readonly #isDynamicFunction: boolean;
	/** In a script whose `var`s and functions are those of code outside of it. */
	#shared: SharedNames | undefined;

	constructor(
		text: string,
		{ goal, strict = false, names, dialect, commonJS = false, runtimeImports = false, aliases, eval: evalContext, directEval = evalContext !== undefined, completes = false, isDynamicFunction = false, work, resident, requireReads }: ParseOptions,
		scanner?: Scanner,
	) {
		this.#names = names;
		this.#mayUseResources = text.includes("using");
		this.#thisName = names.intern("this");
		this.#argumentsName = names.intern("arguments");
		this.#emptyName = names.intern("");
		this.#requireName = commonJS ? names.intern("require") : NO_NAME;
		this.#moduleName = commonJS ? names.intern("module") : NO_NAME;
		this.#current = new OpenFunction(names);
		this.#open.push(this.#current);
		this.#module = goal === "module";
		this.#commonJS = commonJS;
		this.#runtimeImports = runtimeImports;
		this.#aliases = aliases;
		if (this.#module && (text.includes(EMBED_SOURCE_MODULE) ||
			(text.includes("import") && text.includes("\\")) ||
			(aliases !== undefined && Object.values(aliases).some((entry) =>
				(typeof entry === "string" ? entry : entry.import) === EMBED_SOURCE_MODULE))))
			this.#embedCalls = new Map();
		this.#resident = resident;
		this.#found = resident?.root;
		this.#strictProgram = this.#module || strict;
		this.#eval = evalContext;
		this.#directEval = directEval;
		this.#requireReads = requireReads;
		this.#completes = completes;
		// A later eval can supply the target of an earlier assignment on the next call.
		this.#isDynamic = evalContext?.hasObjects === true ||
			(directEval && !this.#strictProgram && (text.includes("eval") || text.includes("\\u")));
		this.#isDynamicFunction = isDynamicFunction;
		if (!this.#module && !commonJS) this.#shared = new SharedNames();
		this.#work = work;
		const scannerOptions = {
			module: this.#module,
			names,
			onError: (message: string, start: number, end: number) => {
				throw new Rejection("syntax", message, start, end);
			},
		};
		this.#scanner = scanner ?? (work === undefined
			? new Scanner(text, scannerOptions)
			: new CountingScanner(text, scannerOptions, work));
		this.#moduleSyntax = new ModuleSyntax(this.#scanner, names);
		if (dialect === "typescript") {
			const edits = (this.#typeEdits = new TypeEdits());
			const checkpoints = this.#checkpoints;
			const scanner = this.#scanner;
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
				erase: (start, end, replacement) => edits.add(start, end, replacement),
				reject: (kind, message, start, end) => {
					throw new Rejection(kind, message, start, end, true);
				},
				erasedExpression: (context) => this.#typeExpression(context),
			});
		}
	}

	#typeExpression(context: "assignment" | "heritage" | "arrow-body"): void {
		// Computed names and ambient heritage can contain ordinary expressions. Their
		// grammar still applies, but they must never touch the live function or its binder.
		const scanner = this.#scanner;
		const parser = new Parser(scanner.text, {
			goal: this.#module ? "module" : "script",
			strict: this.#strict,
			names: this.#names,
			dialect: "typescript",
		}, scanner);
		const start = scanner.tokenStart;
		parser.#openFunction(this.#emptyName, start, context === "arrow-body", this.#strict);
		// It can be a probe of code in a class, whose real parse finds what is wrong with it.
		parser.#current.isMember = true;
		parser.#current.classFlags = BodyFlag.derivedConstructor;
		parser.#privateNames = new PrivateNames(this.#names);
		parser.#privateNames.open();
		if (context === "arrow-body" && parser.#accept(Token.OpenBrace)) {
			parser.#statements(start);
			parser.#expect(Token.CloseBrace);
			return;
		}
		parser.#assignment(context === "heritage" ? ExpressionMode.heritage : ExpressionMode.assignment);
	}

	get #writer(): BodyWriter {
		return this.#current.writer;
	}

	get #strict(): boolean {
		return this.#current.strict;
	}

	program(): ParsedProgram {
		const scanner = this.#scanner;
		const wrapper = this.#commonJS ? this.#names.intern(COMMONJS_WRAPPER) : this.#emptyName;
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
		while (this.#at(Token.StringLiteral)) {
			const { tokenStart: start, tokenEnd } = scanner;
			const from = this.#writer.length;
			this.#binder.startStatement(this.#writer, start);
			const directive = this.#directive();
			statements.push({
				kind: "statement", start, end: scanner.previousEnd, from,
				to: this.#writer.length, exported: false,
			});
			if (!directive) break;
			directives.push(this.#names.intern(scanner.text.slice(start + 1, tokenEnd - 1)));
		}
		if (this.#strict && this.#current.sloppyOnly) throw this.#current.sloppyOnly;
		if (this.#eval !== undefined && this.#strict) this.#shared = undefined;
		this.#binder.sharesVariables = this.#shared !== undefined;
		this.#binder.makesAllFirst = this.#eval !== undefined;
		while (!this.#at(Token.EndOfFile)) {
			if (!this.#skipTypeDeclaration()) this.#moduleItem(statements);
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
				flags: (strict ? BodyFlag.strict : 0) | (suspends ? BodyFlag.async : 0) |
					(this.#current.spreadArguments ? BodyFlag.spreadArguments : 0) |
					(this.#current.chainedMethod ? BodyFlag.chainedMethod : 0) |
					(this.#current.arrayMethods ? BodyFlag.arrayMethods : 0) |
					(this.#current.hasResources ? BodyFlag.resources : 0) |
					this.#current.classFlags,
				parameters: 0, entry, end, functions: functions.length,
			});
		}
		const reader = new BodyReader(body, this.#names);
		let statement = 0;
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			if (!reader.isOwnLocal(slot)) continue;
			const name = reader.tableName(reader.localName(slot));
			this.#moduleSyntax.declare(name);
			const start = reader.localPosition(slot);
			while (statements[statement] && statements[statement]!.end <= start) statement++;
			const item = statements[statement];
			if (item?.kind === "declaration" && item.exported && item.start <= start) {
				const binding = { name, start, end: start + this.#names.text(name).length };
				this.#moduleSyntax.exportName(binding, binding);
			}
		}
		this.#moduleSyntax.finish();
		if (this.#eval?.isInitializer) this.#rejectArguments(reader);
		const templateSites = this.#templateSites?.sort(
			(a, b) => a.position - b.position || b.quasi - a.quasi,
		);
		const meta = this.#importMeta;
		const laterSite = meta === undefined ? undefined : templateSites?.findIndex(({ position }) => position > meta);
		return {
			names: this.#names,
			functions: this.#functions,
			typeEdits: this.#typeEdits,
			templateSites,
			program: {
				body, functions, statements, directives,
				links: this.#moduleSyntax.links,
				declarators: this.#moduleDeclarators,
				enumSyntax: this.#enumSyntax,
				lineStarts: Int32Array.from(scanner.lineStarts),
				dynamicImports: this.#dynamicImports,
				importMeta: meta,
				importMetaSiteIndex: meta === undefined ? undefined :
					laterSite === undefined || laterSite < 0 ? (templateSites?.length ?? 0) : laterSite,
				templates: templateSites?.map(({ quasi }) => quasi),
				topLevelAwait: suspends ? true : undefined,
				loaderSyntax: (this.#current.context & Context.loader) !== 0 ? true : undefined,
				embedCalls: this.#embedCalls && [...this.#embedCalls],
				shared: this.#shared?.declarations,
			},
		};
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

	#skipTypeDeclaration(): boolean {
		const types = this.#types;
		if (types === undefined) return false;
		if (this.#at(Token.At)) types.rejectRuntimeSyntax();
		return types.tryDeclaration() || types.tryFunctionOverload();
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
			if (this.#types?.tryImportDeclaration(itemStart)) return;
			if (!this.#module)
				throw new Rejection("syntax", "Cannot use import statement outside a module", itemStart, itemEnd);
			const item = syntax.readImport(itemStart, this.#types);
			if (aliasedRequest(this.#aliases, item.request.specifier, "import") === EMBED_SOURCE_MODULE)
				this.#embedCalls ??= new Map();
			for (const { local: { name, start, end } } of item.bindings) {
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
			if (this.#at(Token.Default)) {
				const { tokenStart: start, tokenEnd: end } = scanner;
				defaultName = scanner.name;
				this.#keyword();
				if (this.#types?.tryExportDeclaration(itemStart, true)) return;
				if (!this.#module)
					throw new Rejection("syntax", "Unexpected token 'export'", itemStart, itemEnd);
				syntax.exportName({ name: defaultName, start, end }, undefined);
				defaultExport = true;
			} else {
				if (this.#types?.tryExportDeclaration(itemStart, false)) return;
				if (!this.#module)
					throw new Rejection("syntax", "Unexpected token 'export'", itemStart, itemEnd);
				if (this.#at(Token.Asterisk) || this.#at(Token.OpenBrace)) {
					syntax.links.push(syntax.readExportList(itemStart, this.#types));
					this.#semicolon();
					return;
				}
			}
		}
		if (!this.#commonJS && this.#eval === undefined && (this.#at(Token.Function) || (this.#at(Token.Async) && syntax.asyncFunction()))) {
			this.#topLevelFunction(exported, defaultName);
			return;
		}
		this.#types?.tryAbstractClass();
		const { token, tokenStart: start } = scanner;
		const resource = this.#resourceOp();
		const classDeclaration = token === Token.Class && (!defaultExport || this.#namesClass());
		if (resource === HirOp.AwaitUsing && this.#module) this.#current.suspends = true;
		const declaration = token === Token.Const || token === Token.Var ||
			token === Token.Class || resource !== undefined || (token === Token.Let && this.#startsDeclaration());
		if (exported && !defaultExport && !declaration) throw this.#unexpected();
		const from = this.#writer.length;
		this.#binder.startStatement(this.#writer, start);
		if (defaultExport && classDeclaration) this.#classDeclaration();
		else if (defaultExport) {
			const name = this.#names.intern(DEFAULT_LOCAL);
			const slot = this.#writer.local(name, LocalKind.const, start);
			const isClass = token === Token.Class;
			if (isClass) this.#classExpression();
			else this.#assignment();
			(this.#moduleDeclarators ??= []).push({ slot, start: itemStart, end: scanner.previousEnd, from, to: this.#writer.length });
			if (!isClass) this.#semicolon();
			this.#initialize(slot, name, start);
		} else this.#statement();
		statements.push({
			kind: defaultExport ? "default" : declaration ? "declaration" : "statement",
			start: defaultExport && !classDeclaration ? itemStart : start,
			end: scanner.previousEnd,
			from,
			to: this.#writer.length,
			exported,
			classDeclaration: classDeclaration ? true : undefined,
		});
	}

	#topLevelFunction(exported: boolean, defaultName: number): void {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		const kind = this.#functionKeyword();
		const { token, tokenStart: nameStart, tokenEnd: nameEnd } = scanner;
		const anonymous = defaultName !== NO_NAME && this.#at(Token.OpenParen);
		const name = anonymous ? this.#names.intern(DEFAULT_LOCAL) : this.#bindingName();
		if (this.#module) {
			const slot = this.#writer.local(name, LocalKind.function, nameStart);
			if (this.#binder.declare(name, slot)) throw this.#redeclared(name, nameStart, nameEnd);
		} else this.#declare(LocalKind.function, name, nameStart, nameEnd);
		if (exported && defaultName === NO_NAME) {
			const binding = { name, start: nameStart, end: nameEnd };
			this.#moduleSyntax.exportName(binding, binding);
		}
		let written = this.#reuse(name, start, Role.declaration, kind);
		if (written === undefined) {
			this.#openFunction(name, start, false, undefined, kind);
			if (!anonymous) this.#checkName(token, name, nameStart, nameEnd);
			written = this.#restOfFunction(start, NO_NAME);
		}
		const { body, functions, context } = written;
		this.#functions.push({
			start, end: scanner.previousEnd, body, functions, context,
			exportedAs: exported ? (defaultName === NO_NAME ? name : defaultName) : undefined,
		});
	}

	/** Takes the words that start a function. Returns its `kind`. */
	#functionKeyword(): number {
		const isAsync = this.#accept(Token.Async);
		this.#keyword();
		const isGenerator = this.#accept(Token.Asterisk);
		return (isAsync ? BodyFlag.async : 0) | (isGenerator ? BodyFlag.generator : 0);
	}

	/** Takes a declaration of a function in another one. */
	#functionDeclaration(): void {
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
		}
		this.#enterNesting(FUNCTION_LEVELS);
		let written = this.#reuse(name, start, Role.declaration, kind);
		if (written === undefined) {
			this.#openFunction(name, start, false, undefined, kind);
			this.#checkName(token, name, nameStart, nameEnd);
			written = this.#restOfFunction(start, NO_NAME);
		}
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
		this.#writer.emit(HirOp.DeclareFunction, slot, start);
		this.#binder.declareFunction(this.#writer, local, nameStart, isPlain);
		if (local === this.#argumentsName && this.#replacesArguments())
			this.#binder.makeFirst(local);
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

	#functionExpression(): Shape {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		const kind = this.#functionKeyword();
		const { name } = scanner;
		const hasName = !this.#at(Token.OpenParen) &&
			!(this.#types !== undefined && this.#at(Token.LessThan));
		this.#enterNesting(FUNCTION_LEVELS);
		const ownName = hasName ? name : this.#emptyName;
		const role = hasName ? Role.named : Role.declaration;
		let written = this.#reuse(ownName, start, role, kind);
		if (written === undefined) {
			this.#openFunction(ownName, start, false, undefined, kind);
			if (hasName) this.#bindingName();
			// The text around the parameters and the body puts it right after the first parenthesis.
			const bindsName = hasName && !(this.#isDynamicFunction && start === 1);
			written = this.#restOfFunction(start, bindsName ? name : NO_NAME);
		}
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
		this.#start = start;
		this.#end = scanner.previousEnd;
		return Shape.value;
	}

	/**
	 * Takes an arrow function from its parameters on, which are only names. Without parentheses
	 * the caller has taken the only one already: `name`, which was the token from `from` to `end`.
	 */
	#arrow(start: number, token?: Token, name = NO_NAME, end = 0, from = start, kind = 0): Shape {
		const scanner = this.#scanner;
		const isInHead = this.#headDepth === this.#depth;
		this.#enterNesting(FUNCTION_LEVELS);
		const same = this.#reuse(this.#emptyName, start, Role.arrow, kind | BodyFlag.arrow);
		if (same !== undefined) return this.#endArrow(same, start);
		this.#openFunction(this.#emptyName, start, true, undefined, kind);
		this.#current.inParameters = true;
		let parameters = 1;
		if (token === undefined) {
			this.#types?.arrowTypeParameters((kind & BodyFlag.async) !== 0 ? scanner.previousEnd : undefined);
			parameters = this.#parameters();
			this.#types?.arrowReturn(scanner.previousEnd - 1);
		} else this.#parameter(token, name, from, end);
		this.#current.inParameters = false;
		this.#expect(Token.EqualsGreaterThan);
		this.#beginFunctionBody();
		let result: FunctionHir;
		this.#binder.enterScope(this.#writer, scanner.tokenStart);
		const hasParameterPrologue = this.#current.parameterFlags !== 0;
		if (this.#accept(Token.OpenBrace)) {
			this.#current.context |= Context.braces;
			this.#statements(start);
			if (hasParameterPrologue) this.#current.entry = start;
			result = this.#closeFunction(parameters, scanner.tokenEnd);
			scanner.scan();
		} else {
			// The body is still in the head of a `for`, where it can't have an `in`.
			const headDepth = this.#headDepth;
			if (isInHead) this.#headDepth = this.#depth;
			const shape = this.#assignment();
			this.#headDepth = headDepth;
			this.#current.entry = hasParameterPrologue ? start : this.#expressionEntry(shape);
			this.#writer.emit(HirOp.Return, 0, this.#start);
			result = this.#closeFunction(parameters, scanner.previousEnd);
		}
		return this.#endArrow(result, start);
	}

	#endArrow(written: FunctionHir, start: number): Shape {
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
		this.#start = start;
		this.#end = this.#scanner.previousEnd;
		return Shape.arrow;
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
				const isChain = writer.op(writer.startOf(last - 1) - 1) === op;
				return isChain ? this.#start : this.#lastPosition();
			}
		}
	}

	/** The `Context` bits for what a function here takes from the code around it. */
	#surroundings(isArrow: boolean, strict: boolean): number {
		const context = (this.#depth << DEPTH_SHIFT) | (strict ? Context.strict : 0) |
			(this.#embedCalls === undefined ? 0 : Context.embeds) |
			(this.#isDynamic ? Context.dynamic : 0);
		if (!isArrow) return context;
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
	#reuse(name: number, start: number, role: Role, kind: number, strict = this.#strict): FunctionHir | undefined {
		const resident = this.#resident;
		if (resident === undefined) return undefined;
		const found = (this.#found = resident.find(this.#current.before, name, role, start));
		if (found === undefined) return undefined;
		const context = this.#surroundings(role === Role.arrow, strict);
		if (!resident.isSame(found, start, context, kind)) return undefined;
		const { written } = found;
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
			if (sites.templates.length > 0) (this.#templateSites ??= []).push(...sites.templates);
			if (sites.dynamicImports.length > 0) (this.#dynamicImports ??= []).push(...sites.dynamicImports);
			for (const [position, span] of sites.embedCalls) this.#embedCalls!.set(position, span);
			this.#importMeta ??= sites.importMeta;
		}
		if (this.#typeEdits !== undefined) resident.retype(found, start, this.#typeEdits);
		this.#binder.recall(new BodyReader(written.body, this.#names), start);
		this.#passOn(written);
		return written;
	}

	/** Has the current function know what `written` in it says of the code around that. */
	#passOn({ body, context = 0 }: FunctionHir): void {
		const current = this.#current;
		const flags = body[Header.flags]!;
		current.kind |= flags & (BodyFlag.containsDirectEval | BodyFlag.containsWith | BodyFlag.containsSuper);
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
		if (depth === this.#open.length) this.#open.push(new OpenFunction(this.#names));
		this.#current = this.#open[depth]!;
		this.#current.begin(name, start, isArrow, strict, kind);
		this.#current.context = context;
		this.#current.before = this.#found;
		this.#current.typeEdits = this.#typeEdits?.length ?? 0;
		this.#found = undefined;
		this.#binder.openFunction(this.#writer, start);
	}

	/** Takes a function, which is open, after its name. `self` is that of an expression. */
	#restOfFunction(start: number, self: number): FunctionHir {
		const scanner = this.#scanner;
		this.#types?.typeParameters();
		const parametersStart = scanner.tokenStart;
		this.#current.inParameters = true;
		const parameters = this.#parameters();
		this.#current.inParameters = false;
		this.#types?.annotation("return");
		this.#beginFunctionBody();
		if ((this.#current.kind & BodyFlag.generator) !== 0)
			this.#writer.emit(HirOp.StartGenerator, 0, scanner.tokenStart);
		this.#binder.enterScope(this.#writer, scanner.tokenStart);
		this.#expect(Token.OpenBrace);
		this.#current.context |= Context.braces;
		this.#statements(parametersStart);
		if (this.#current.parameterFlags !== 0) this.#current.entry = parametersStart;
		const result = this.#closeFunction(parameters, scanner.tokenEnd, self, start);
		scanner.scan();
		return result;
	}

	/** Takes the statements of a function up to its `}`. Without any its entry is at `start`. */
	#statements(start: number): void {
		// Where V8 reports it: at the first statement, or at the parameters without one.
		this.#current.entry = this.#at(Token.CloseBrace) ? start : this.#scanner.tokenStart;
		this.#openResources(this.#scanner.tokenStart);
		this.#directives();
		this.#list(true);
		this.#closeResources();
		if (this.#current.entry === this.#scanner.tokenStart) this.#current.entry = start;
	}

	/** Takes the statements up to a `}`. */
	#list(resources = false): void {
		if (!resources) this.#openResources(this.#scanner.tokenStart);
		while (!this.#at(Token.CloseBrace)) {
			this.#binder.startStatement(this.#writer, this.#scanner.tokenStart);
			this.#statement();
		}
		if (!resources) this.#closeResources();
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
		const seesEval = (kind & BodyFlag.containsDirectEval) !== 0 &&
			(this.#functionDepth > 1 || this.#commonJS);
		const usesReceiver = this.#current.usesReceiver || seesEval;
		if (this.#current.declaresArguments) {
			if (this.#binder.hasUse(this.#argumentsName)) this.#current.mentionsArguments = true;
			if (this.#replacesArguments()) this.#binder.replaceFirst(this.#argumentsName);
		}
		const mentionsArguments = this.#current.mentionsArguments || seesEval;
		const { escapedCalls, bodyStart } = this.#current;
		if (escapedCalls !== undefined) {
			// Tail discovery in the control is screened by the decoded name's raw spelling.
			const body = this.#scanner.text.slice(bodyStart, end);
			for (const [name, calls] of escapedCalls)
				if (body.includes(this.#names.text(name)))
					for (const at of calls) writer.changeOperation(at, HirOp.CalleeBinding);
		}
		const binder = this.#binder;
		const spellsReceiver = writer.isIdentifier(this.#thisName);
		const hasArguments = !isArrow && this.#declareArguments(seesEval);
		if ((this.#current.classFlags & BodyFlag.derivedConstructor) !== 0) {
			binder.closeBody(writer);
			const receiver = writer.local(this.#thisName, LocalKind.receiver, writer.start);
			binder.declareReceiver(this.#thisName, receiver, writer.start);
		}
		binder.declareBlockFunctions(writer);
		const selfSlot =
			self === NO_NAME ? 0 : writer.local(self, LocalKind.self, start);
		binder.closeFunction(writer, self, selfSlot);
		// That of a derived constructor has a slot like a name does, also in the functions between.
		if (!spellsReceiver) writer.hideName(this.#thisName);

		const readsInvocation = this.#current.readsInvocation || usesReceiver ||
			writer.isIdentifier(this.#argumentsName);
		const boxesReceiver = !isArrow && !strict &&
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
			parameters: (this.#current.parameterFlags & BodyFlag.parameterPatterns) === 0
				? parameters : this.#current.parameters,
			entry,
			end,
			functions: functions.length,
		});
		const { before } = this.#current;
		const context = this.#current.context | (usesReceiver ? Context.receiver : 0) |
			(mentionsArguments ? Context.arguments : 0);
		const written = { body, functions, context };
		// The first one stays, so that there always is one.
		if (--this.#functionDepth > 0) this.#current = this.#open[this.#functionDepth - 1]!;
		this.#passOn(written);
		// The code of a file is always parsed, and only in CommonJS a function here.
		if (this.#work !== undefined && this.#functionDepth > 0) this.#work.parsedBodies++;
		return before === undefined ? written : this.#resident!.settle(before, written);
	}

	#hasReceiverSpelling(start: number, end: number): boolean {
		const spelling = (this.#receiverSpelling ??= new ReceiverSpelling(this.#scanner.text));
		const edits = this.#typeEdits;
		// Boxing follows the control's raw source screen, even for an unused receiver.
		return spelling.includes(
			start, end, edits !== undefined && edits.length > this.#current.typeEdits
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
		const name = this.#argumentsName;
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
			binder.declareVariable(name, slot, start);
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
		limit(index, "functions", start);
		open.writer.emit(HirOp.Function, index, start);
	}

	/** Declares the parameters, from `(` to `)`, and returns how many there are. */
	#parameters(): number {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const current = this.#current;
		const start = scanner.tokenStart;
		let count = 0;
		let prologue = -1;
		let arity = -1;
		this.#expect(Token.OpenParen);
		if (!this.#current.isArrow) this.#types?.tryThisParameter();
		while (!this.#at(Token.CloseParen)) {
			if (current.isConstructor) this.#types?.rejectParameterProperty();
			const position = scanner.tokenStart;
			const rest = this.#accept(Token.DotDotDot);
			if (this.#atPattern()) {
				if (prologue < 0) prologue = this.#startParameters(count, start);
				current.parameterFlags |= BodyFlag.parameterPatterns;
				this.#pattern(LocalKind.variable);
				this.#types?.annotation();
				const hasDefault = this.#at(Token.Equals);
				if (rest && hasDefault) throw this.#invalid("A rest parameter cannot have a default");
				if (rest) current.parameterFlags |= BodyFlag.restParameter;
				if ((hasDefault || rest) && arity < 0) arity = count;
				this.#patternInput(position);
				writer.emit(HirOp.ParameterInput, count++, position);
				this.#patternDefault(position);
				this.#endPattern();
				writer.emit(HirOp.Drop, 0, position);
				if (rest && !this.#at(Token.CloseParen)) throw this.#invalid("A rest parameter must be last");
				if (!this.#accept(Token.Comma)) break;
				continue;
			}
			const { token, name, tokenStart, tokenEnd } = scanner;
			if (!this.#isIdentifier()) throw this.#unexpected();
			scanner.scan();
			const optional = this.#types?.tryOptional();
			this.#types?.annotation();
			if (optional && this.#at(Token.Equals))
				throw this.#invalid("An optional parameter cannot have an initializer");
			const hasDefault = this.#at(Token.Equals);
			if (rest && (hasDefault || optional))
				throw this.#invalid("A rest parameter cannot have a default or be optional");
			if ((rest || hasDefault) && prologue < 0) prologue = this.#startParameters(count, start);
			if ((rest || hasDefault) && arity < 0) arity = count;
			if (rest) current.parameterFlags |= BodyFlag.restParameter;
			if (hasDefault) current.parameterFlags |= BodyFlag.parameterDefaults;
			this.#parameter(token, name, tokenStart, tokenEnd);
			if (current.parameterFlags !== 0) {
				writer.emit(HirOp.ParameterInput, count, position);
				if (hasDefault) {
					scanner.scan();
					writer.open(HirOp.DefaultValue, position);
					this.#assignment();
					writer.close(HirOp.EndDefault);
				}
				this.#initialize(current.parameters - 1, name, position);
			}
			count++;
			if (rest && !this.#at(Token.CloseParen))
				throw this.#invalid("A rest parameter must be last");
			if (!this.#accept(Token.Comma)) break;
		}
		this.#expect(Token.CloseParen);
		if (prologue >= 0) writer.settle(prologue, arity < 0 ? count : arity);
		if (current.parameterFlags !== 0 && current.duplicateParameter)
			throw current.duplicateParameter;
		return count;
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
		if (name === this.#argumentsName) {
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
		if (this.#isRestricted(name)) this.#rejectStrict(RESTRICTED, start, end);
	}

	/** Whether strict code can't declare or assign `name`. */
	#isRestricted(name: number): boolean {
		const text = this.#names.text(name);
		return text === "eval" || text === "arguments";
	}

	#directives(): void {
		while (this.#at(Token.StringLiteral)) {
			this.#binder.startStatement(this.#writer, this.#scanner.tokenStart);
			if (!this.#directive()) break;
		}
		const { strict, sloppyOnly } = this.#current;
		if (strict && sloppyOnly) throw sloppyOnly;
	}

	/** Takes a statement that starts with a string. Returns whether it is a directive. */
	#directive(): boolean {
		const { text, tokenStart, tokenEnd } = this.#scanner;
		const before = this.#writer.length;
		const edits = this.#typeEdits;
		const beforeTypes = edits?.length;
		this.#statement();
		// A string alone is two operations: its value and the end of the statement.
		if (this.#writer.length - before !== 2) return false;
		if (edits !== undefined && edits.length !== beforeTypes) {
			edits.add(tokenStart, tokenStart, "(");
			edits.add(tokenEnd, tokenEnd, ")");
			return false;
		}
		if (text.slice(tokenStart + 1, tokenEnd - 1) === "use strict") {
			if (this.#current.parameterFlags !== 0)
				throw new Rejection("syntax", "Illegal 'use strict' directive in a function with non-simple parameters", tokenStart, tokenEnd);
			this.#current.strict = true;
		}
		return true;
	}

	/** Takes a statement, which a statement that has it for a part doesn't let be a declaration. */
	#statement(isPart = false, inCase = false): void {
		const scanner = this.#scanner;
		const { token, tokenStart: start, tokenEnd: end } = scanner;
		if (!isPart && this.#skipTypeDeclaration()) {
			if (this.#current.entry === start) this.#current.entry = scanner.tokenStart;
			return;
		}
		if (!isPart && this.#types?.tryAbstractClass()) {
			if (this.#current.entry === start) this.#current.entry = scanner.tokenStart;
			this.#classDeclaration();
			return;
		}
		switch (token) {
			case Token.OpenBrace:
				this.#block();
				return;
			case Token.Semicolon:
				scanner.scan();
				return;
			case Token.Var:
				this.#declaration(LocalKind.variable);
				return;
			case Token.Const:
			case Token.Class:
				if (isPart) throw this.#unexpected();
				if (token === Token.Class) this.#classDeclaration();
				else this.#declaration(LocalKind.const);
				return;
			case Token.Let:
				if (!this.#startsDeclaration(isPart)) {
					if (this.#strict && !(scanner.flags & TokenFlag.Escaped)) {
						this.#keyword();
						throw this.#invalid("`let` declaration not allowed here and `let` cannot be a regular var name in strict mode");
					}
					break;
				}
				if (isPart)
					throw this.#invalid(
						"Lexical declaration cannot appear in a single-statement context",
					);
				this.#declaration(LocalKind.let);
				return;
			case Token.Using:
			case Token.Await: {
				const resource = isPart ? undefined : this.#resourceOp();
				if (resource === undefined) break;
				if (this.#isOfProgram && !this.#module && !this.#commonJS) {
					this.#keyword();
					throw this.#invalid("Unexpected token: 'identifier'");
				}
				if (inCase) throw this.#invalid("A resource declaration in a switch clause needs a block");
				this.#declarations(LocalKind.const, resource);
				this.#semicolon();
				return;
			}
			case Token.Function:
				if (isPart) throw this.#functionAsPart();
				this.#functionDeclaration();
				return;
			case Token.Async:
				if (!this.#moduleSyntax.asyncFunction()) break;
				if (isPart)
					throw this.#invalid(
						"Async functions can only be declared at the top level or inside a block.",
					);
				this.#functionDeclaration();
				return;
			case Token.If:
				this.#if();
				return;
			case Token.While:
				this.#completeEmpty(start);
				this.#while();
				return;
			case Token.Do:
				this.#completeEmpty(start);
				this.#doWhile();
				return;
			case Token.For:
				this.#completeEmpty(start);
				this.#for();
				return;
			case Token.Break:
				this.#jump(HirOp.Break);
				return;
			case Token.Continue:
				this.#jump(HirOp.Continue);
				return;
			case Token.Return:
				if (
					(this.#functionDepth === 1 && !this.#commonJS) ||
					this.#current.initializer !== Initializer.none
				)
					throw this.#invalid("Illegal return statement");
				this.#keyword();
				if (this.#endsStatement()) this.#writer.emit(HirOp.Undefined, 0, start);
				else this.#expression();
				this.#semicolon();
				this.#writer.emit(HirOp.Return, 0, start);
				return;
			case Token.Throw:
				this.#keyword();
				if (scanner.hasPrecedingLineBreak())
					throw new Rejection("syntax", "Illegal newline after throw", start, end);
				this.#expression();
				this.#semicolon();
				this.#writer.emit(HirOp.Throw, 0, start);
				return;
			case Token.Try:
				this.#tryStatement(start);
				return;
			case Token.Switch:
				this.#completeEmpty(start);
				this.#switchStatement(start);
				return;
			case Token.Debugger:
				this.#keyword();
				this.#semicolon();
				return;
			case Token.With:
				if (this.#strict) throw this.#invalid("Strict mode code may not include a with statement");
				this.#with(start);
				return;
		}
		this.#expressionStatementAt = start;
		const shape = this.#expression();
		if (shape === Shape.name && isIdentifierOrKeyword(token) && this.#at(Token.Colon)) {
			this.#labeled(start, end, isPart);
			return;
		}
		this.#semicolon();
		const isValue = this.#completes && this.#functionDepth === 1;
		this.#writer.emit(isValue ? HirOp.Complete : HirOp.Drop, 0, start);
	}

	/** Says that a statement of the program ends with undefined, unless something in it has a value. */
	#completeEmpty(start: number): void {
		if (this.#completes && this.#functionDepth === 1)
			this.#writer.emit(HirOp.CompleteEmpty, 0, start);
	}

	#tryStatement(start: number): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		this.#keyword();
		if (!this.#at(Token.OpenBrace)) throw this.#unexpected();
		writer.open(HirOp.Try, start);
		this.#block();
		const hasCatch = this.#at(Token.Catch);
		if (hasCatch) {
			const catchStart = scanner.tokenStart;
			this.#keyword();
			writer.turn(HirOp.Catch);
			const hasParam = this.#accept(Token.OpenParen);
			this.#binder.openScope(writer, catchStart,
				hasParam && !this.#atPattern() ? ScopeKind.catchName : ScopeKind.catchPattern);
			if (hasParam) {
				const { tokenStart, tokenEnd } = scanner;
				if (this.#atPattern()) {
					this.#pattern(LocalKind.let, undefined, true);
					this.#patternInput(tokenStart);
					writer.emit(HirOp.Caught, 0, tokenStart);
					this.#endPattern();
					writer.emit(HirOp.Drop, 0, tokenStart);
				} else {
					const name = this.#bindingName();
					const slot = this.#declare(LocalKind.let, name, tokenStart, tokenEnd);
					writer.emit(HirOp.Caught, 0, tokenStart);
					this.#initialize(slot, name, tokenStart);
				}
				this.#types?.annotation();
				this.#expect(Token.CloseParen);
			}
			if (!this.#at(Token.OpenBrace)) throw this.#unexpected();
			this.#block();
			this.#binder.closeScope(writer);
		}
		if (this.#at(Token.Finally)) {
			this.#keyword();
			if (!this.#at(Token.OpenBrace)) throw this.#unexpected();
			writer.turn(HirOp.Finally);
			this.#block();
		} else if (!hasCatch) throw this.#invalid("Missing catch or finally after try");
		writer.close(HirOp.EndTry);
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
	#part(): void {
		if (this.#at(Token.OpenBrace)) {
			this.#block();
			return;
		}
		this.#enterNesting();
		this.#statement(true);
		this.#depth--;
	}

	#conditionalPart(): void {
		if (!this.#at(Token.Function) || this.#strict) {
			this.#part();
			return;
		}
		const at = this.#scanner.tokenStart;
		this.#binder.openScope(this.#writer, at);
		this.#binder.startStatement(this.#writer, at);
		this.#sloppyStatementFunction();
		this.#binder.closeScope(this.#writer);
	}

	#sloppyStatementFunction(): void {
		if (this.#strict) throw this.#functionAsPart();
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		const generator = scanner.scan() === Token.Asterisk;
		scanner.rewind(this.#checkpoints);
		if (generator) throw this.#functionAsPart();
		if (this.#shared !== undefined && this.#eval === undefined && this.#functionDepth === 1 && !this.#binder.isInBlock)
			this.#topLevelFunction(false, NO_NAME);
		else this.#functionDeclaration();
	}

	#block(): void {
		this.#enterNesting();
		this.#binder.openScope(this.#writer, this.#scanner.tokenStart);
		this.#scanner.scan();
		this.#list();
		this.#binder.closeScope(this.#writer);
		this.#scanner.scan();
		this.#depth--;
	}

	#declaration(kind: LocalKind): void {
		this.#declarations(kind);
		this.#semicolon();
	}

	#switchStatement(start: number): void {
		const writer = this.#writer;
		const binder = this.#binder;
		this.#keyword();
		this.#test();
		const entered = this.#end;
		this.#expect(Token.OpenBrace);
		this.#enterNesting();
		binder.openScope(writer, start, ScopeKind.switch);
		const head = writer.length;
		writer.open(HirOp.Switch, start);
		const targets = this.#current.targets;
		targets.push(JumpRegion.selection);
		let defaultSeen = false;
		while (!this.#at(Token.CloseBrace)) {
			const at = this.#scanner.tokenStart;
			binder.startClause(writer);
			if (this.#at(Token.Case)) {
				this.#keyword();
				writer.open(HirOp.Case, at);
				const mark = binder.captures;
				this.#expression();
				binder.ahead(mark, head, entered);
				writer.turn(HirOp.CaseBody, this.#start);
			} else if (this.#at(Token.Default)) {
				if (defaultSeen) throw this.#invalid("More than one default clause in switch statement");
				defaultSeen = true;
				this.#keyword();
				writer.open(HirOp.DefaultBody, at);
			} else throw this.#unexpected();
			this.#expect(Token.Colon);
			while (!this.#at(Token.Case) && !this.#at(Token.Default) && !this.#at(Token.CloseBrace)) {
				binder.startStatement(writer, this.#scanner.tokenStart);
				this.#statement(false, true);
			}
			writer.close(HirOp.EndCaseBody);
		}
		this.#expect(Token.CloseBrace);
		targets.pop();
		writer.close(HirOp.EndSwitch);
		binder.closeScope(writer);
		this.#depth--;
	}

	/** Takes a declaration up to where it ends, which in the head of a `for` is at another place. */
	#declarations(kind: LocalKind, resource?: ResourceOp): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const statement = scanner.tokenStart;
		if (resource === HirOp.AwaitUsing) {
			if (!this.#awaits()) throw this.#invalid("Unexpected await using outside an async body");
			this.#keyword();
		}
		this.#keyword();
		do {
			const start = scanner.tokenStart;
			if (this.#atPattern()) {
				if (resource !== undefined) throw this.#invalid("A resource declaration needs a binding name");
				const patternStart = writer.length;
				const bindings = this.#isOfProgram && this.#module ? new Array<number>() : undefined;
				this.#pattern(kind, bindings);
				this.#types?.annotation();
				if (this.#atIteration()) throw this.#unsupported("An iteration binding pattern");
				if (!this.#accept(Token.Equals)) throw this.#invalid("Missing initializer in destructuring declaration");
				this.#patternInput(scanner.tokenStart);
				const from = writer.length;
				this.#assignment();
				const to = writer.length;
				this.#endPattern();
				writer.emit(HirOp.Drop, 0, start);
				if (bindings?.length) {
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
					for (const name of bindings)
						(this.#moduleDeclarators ??= []).push({
							slot: this.#binder.resolve(name),
							start,
							end: scanner.previousEnd,
							from,
							to,
							pattern,
						});
				}
				if (this.#current.entry === statement) this.#current.entry = this.#start;
				continue;
			}
			const end = scanner.tokenEnd;
			if (kind !== LocalKind.variable && this.#at(Token.Let))
				throw this.#invalid("let is disallowed as a lexically bound name");
			const name = this.#bindingName();
			const definite = this.#types?.tryDefiniteAssignment();
			const annotated = this.#types?.annotation();
			if (definite && (kind === LocalKind.const || this.#at(Token.Equals)))
				throw this.#invalid("Unexpected definite assignment assertion");
			if (annotated && this.#atIteration())
				throw this.#invalid("An iteration binding cannot have a type annotation");
			const slot = this.#declare(kind, name, start, end);
			let entry = start;
			const from = writer.length;
			let to = from;
			if (this.#accept(Token.Equals)) {
				const isTarget = this.#isDynamic
					? kind === LocalKind.variable
					: slot === SHARED && this.#strict;
				if (isTarget) this.#use(HirOp.BindingTarget, name, start);
				this.#assignment();
				to = writer.length;
				entry = this.#start;
				if (resource !== undefined) this.#registerResource(resource, start);
				if (isTarget || (kind === LocalKind.variable && this.#binder.isCaught(name))) {
					this.#use(isTarget ? HirOp.SetBinding : HirOp.WriteBinding, name, start);
					writer.emit(HirOp.Drop, 0, start);
				} else this.#initialize(slot, name, start);
			} else if (kind === LocalKind.const && !this.#atIteration()) {
				throw this.#invalid("Missing initializer in const declaration");
			} else if (kind !== LocalKind.variable) {
				writer.emit(HirOp.Undefined, 0, start);
				this.#initialize(slot, name, start);
			} else if (slot !== SHARED && slot < this.#current.parameters) {
				writer.emit(HirOp.RepeatParameter, slot, start);
			}
			if (slot !== SHARED && this.#isOfProgram && !this.#commonJS) {
				const enumCall = kind === LocalKind.variable && from < to &&
					writer.op(from) === HirOp.Function && writer.op(to - 1) === HirOp.Call;
				(this.#moduleDeclarators ??= []).push({
					slot, start, end: scanner.previousEnd, from, to,
					resource: resource === undefined ? undefined : true,
					enumCallStart: enumCall ? entry : undefined,
				});
				if (enumCall || (kind === LocalKind.variable && from === to))
					this.#enumSyntax = true;
			}
			// Where V8 reports the entry if a declaration comes first.
			if (this.#current.entry === statement) this.#current.entry = entry;
		} while (this.#accept(Token.Comma));
	}

	#resourceOp(): ResourceOp | undefined {
		if (this.#at(Token.Using)) return this.#startsDeclaration() ? HirOp.Using : undefined;
		if (!this.#at(Token.Await)) return undefined;
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.scan();
		const follows = this.#at(Token.Using) && !scanner.hasPrecedingLineBreak() && this.#startsDeclaration();
		scanner.rewind(this.#checkpoints);
		return follows ? HirOp.AwaitUsing : undefined;
	}

	#openResources(at: number): void {
		if (this.#mayUseResources)
			(this.#current.resourceScopes ??= []).push(this.#writer.length, at, -1);
	}

	#registerResource(op: ResourceOp, position: number): void {
		const scopes = this.#current.resourceScopes;
		if (!scopes?.length) throw this.#unsupported("A resource scope at module level");
		const writer = this.#writer;
		const previous = scopes.at(-1)!;
		scopes[scopes.length - 1] = writer.length;
		writer.emit(op, previous + 1, position);
		this.#current.hasResources = true;
	}

	#closeResources(): void {
		if (!this.#mayUseResources) return;
		const scopes = this.#current.resourceScopes!;
		let registration = scopes.pop()!;
		const at = scopes.pop()!;
		const begin = scopes.pop()!;
		if (registration < 0) return;
		const writer = this.#writer;
		const end = writer.length;
		limit(end, "operations", at);
		while (registration >= 0) registration = writer.settle(registration, end) - 1;
		writer.emit(HirOp.EndDisposal, begin, at);
	}

	#atPattern(binding = true): boolean {
		return (this.#at(Token.OpenBrace) || this.#at(Token.OpenBracket)) &&
			(binding || !(this.#patternProbe ??= new PatternProbe()).continues(this.#scanner, this.#checkpoints));
	}

	/** Leaves the outer pattern region open for its input. Nested targets bind in source order. */
	#pattern(kind: LocalKind | undefined, names?: Array<number>, catchBinding = false): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		(this.#current.patternMarks ??= []).push(binder.captures, binder.held, writer.length, 0);
		const parents: Array<number> = [];
		let pattern = this.#openPattern(kind);
		for (;;) {
			const array = writer.op(pattern) === HirOp.ArrayPattern;
			const close = array ? Token.CloseBracket : Token.CloseBrace;
			if (this.#accept(close)) {
				if (parents.length === 0) return;
				const head = parents.pop()!;
				const load = parents.pop()! as HirOp;
				const at = parents.pop()!;
				const targetAt = parents.pop()!;
				pattern = parents.pop()!;
				const input = binder.captures;
				writer.turn(HirOp.PatternSource, at);
				writer.emit(load, 0, at);
				if (load !== HirOp.PatternRest) this.#patternDefault(targetAt);
				binder.ahead(input, head, targetAt);
				writer.close(HirOp.EndPattern);
				writer.emit(HirOp.Drop, 0, targetAt);
				const parentClose = writer.op(pattern) === HirOp.ArrayPattern ? Token.CloseBracket : Token.CloseBrace;
				this.#patternSeparator(parentClose, load);
				continue;
			}
			const { token, tokenStart: start, tokenEnd: end, name } = scanner;
			if (array && this.#accept(Token.Comma)) {
				writer.emit(HirOp.PatternHole, 0, writer.position(pattern));
				continue;
			}
			const rest = this.#accept(Token.DotDotDot);
			const load = rest ? HirOp.PatternRest : HirOp.PatternElement;
			if (!array && !rest && this.#accept(Token.OpenBracket)) {
				if (this.#current.inParameters) this.#current.parameterFlags |= BodyFlag.parameterDefaults;
				const first = writer.length === pattern + 1;
				this.#enterNesting();
				this.#assignment();
				const keyAt = this.#start;
				this.#depth--;
				if (first) writer.movePosition(pattern, keyAt);
				this.#expect(Token.CloseBracket);
				this.#expect(Token.Colon);
				if (writer.op(writer.length - 1) === HirOp.String)
					this.#noteLoaderProperty(writer.nameText(writer.operand(writer.length - 1)));
				writer.emit(HirOp.ComputedPatternKey, 0, keyAt);
			} else if (!array && !rest) {
				const shorthand = this.#isIdentifier();
				let key: number;
				if (isIdentifierOrKeyword(token)) key = name;
				else {
					this.#rejectOctal();
					const text = token === Token.StringLiteral ? scanner.stringValue()
						: token === Token.NumericLiteral ? String(scanner.numberValue())
						: token === Token.BigIntLiteral ? scanner.bigIntValue().toString() : undefined;
					if (text === undefined) throw this.#unexpected();
					key = this.#names.intern(text);
				}
				this.#noteLoaderProperty(this.#names.text(key));
				if (isIdentifierOrKeyword(token)) writer.emit(HirOp.PatternName, writer.name(key, start), start);
				else writer.emit(HirOp.PatternKey, writer.text(key, start), start);
				scanner.scan();
				if (!this.#accept(Token.Colon)) {
					if (!shorthand) throw this.#unexpected();
					this.#checkName(token, name, start, end);
					this.#patternTarget(kind, HirOp.PatternElement, start, name, end, names, catchBinding);
					this.#patternSeparator(close, load);
					continue;
				}
			}
			if (this.#atPattern(kind !== undefined)) {
				if (rest && !array) throw this.#invalid("Invalid object rest target");
				parents.push(pattern, scanner.tokenStart, rest ? start : scanner.tokenStart, load, writer.length);
				pattern = this.#openPattern(kind);
			} else {
				this.#patternTarget(kind, load, rest ? start : scanner.tokenStart, NO_NAME, 0, names, catchBinding);
				this.#patternSeparator(close, load);
			}
		}
	}

	#patternInput(position: number, iteration?: Token): void {
		const marks = this.#current.patternMarks!;
		if (marks.pop() !== 0) {
			const message = iteration === Token.Of ? "Invalid left-hand side in for-of"
				: iteration === Token.In ? "Invalid left-hand side in for-in" : INVALID_ASSIGNMENT;
			throw this.#invalid(message);
		}
		marks.push(this.#binder.captures);
		this.#writer.turn(HirOp.PatternSource, position);
	}

	#endPattern(): void {
		const marks = this.#current.patternMarks!;
		const input = marks.pop()!;
		const head = marks.pop()!;
		const held = marks.pop()!;
		const mark = marks.pop()!;
		const writer = this.#writer;
		this.#binder.ahead(input, head, writer.position(head));
		this.#binder.release(mark, held);
		writer.close(HirOp.EndPattern);
	}

	#patternSeparator(close: Token, load: HirOp): void {
		if (this.#at(close) || load !== HirOp.PatternRest && this.#accept(Token.Comma)) return;
		throw this.#unexpected();
	}

	#openPattern(kind: LocalKind | undefined): number {
		const writer = this.#writer;
		const start = this.#scanner.tokenStart;
		const array = this.#at(Token.OpenBracket);
		writer.open(HirOp.Pattern, start);
		this.#scanner.scan();
		const pattern = writer.length;
		const functionVar = kind === LocalKind.variable && !this.#current.inParameters &&
			(this.#functionDepth !== 1 || !this.#module || this.#commonJS ||
				this.#current.initializer !== Initializer.none);
		if (array) writer.emit(HirOp.ArrayPattern,
			kind === undefined ? PatternBinding.assign : functionVar
				? PatternBinding.declareVariable : PatternBinding.initialize,
			start);
		else writer.emit(HirOp.ObjectPattern, 0, this.#at(Token.CloseBrace) ? start : this.#scanner.tokenStart);
		return pattern;
	}

	#patternTarget(kind: LocalKind | undefined, load: HirOp, at: number, name = NO_NAME, end = 0, names?: Array<number>, catchBinding = false): void {
		const writer = this.#writer;
		let targetAt = name === NO_NAME ? this.#scanner.tokenStart : at;
		let store: HirOp;
		let key: number;
		let parenthesized = false;
		if (kind !== undefined) {
			const token = name === NO_NAME ? this.#scanner.token : wordToken(name);
			if (name === NO_NAME) {
				end = this.#scanner.tokenEnd;
				name = this.#bindingName();
			}
			if (!catchBinding && kind !== LocalKind.variable && this.#names.text(name) === "let")
				throw new Rejection("syntax", "let is disallowed as a lexically bound name", targetAt, end);
			store = HirOp.InitializeBinding;
			if (this.#current.inParameters) {
				this.#parameter(token, name, targetAt, end);
				key = this.#current.parameters - 1;
			} else key = this.#declare(kind, name, targetAt, end);
			const isTarget = this.#isDynamic
				? kind === LocalKind.variable
				: key === SHARED && this.#strict;
			if (isTarget && load !== HirOp.LoopValue) {
				store = HirOp.SetBinding;
				key = name;
				this.#use(HirOp.BindingTarget, name, targetAt);
			} else if (isTarget || key === SHARED || (kind === LocalKind.variable && this.#binder.isCaught(name))) {
				store = HirOp.WriteBinding;
				key = name;
			}
			names?.push(name);
		} else {
			const shape = name === NO_NAME ? this.#operand(false) : Shape.name;
			if (name === NO_NAME) {
				if (shape === Shape.call) {
					if (load !== HirOp.LoopValue) {
						this.#patternCall(load, targetAt);
						return;
					}
					if (!this.#strict) {
						writer.emit(HirOp.LoopCallTarget, 0, this.#start);
						return;
					}
					throw this.#invalid(this.#at(Token.In)
						? "Invalid left-hand side in for-in" : "Invalid left-hand side in for-of");
				}
				this.#checkTarget(shape, INVALID_ASSIGNMENT);
				targetAt = this.#start;
			}
			if (shape === Shape.name) {
				if (name === NO_NAME) {
					parenthesized = this.#scanner.text[this.#scanner.previousEnd - 1] === ")";
					name = this.#name;
					const operand = writer.takeBack();
					this.#binder.withdraw(name, writer.length, operand);
				}
				store = load !== HirOp.LoopValue && this.#needsTarget(name)
					? HirOp.SetBinding : HirOp.WriteBinding;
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
		}
		writer.emit(load, 0, at);
		if (load === HirOp.PatternElement) this.#patternDefault(targetAt);
		const storeAt = load === HirOp.LoopValue ? at : targetAt;
		if (store === HirOp.WriteBinding || store === HirOp.SetBinding) {
			if (storeAt !== targetAt || parenthesized) writer.emit(HirOp.BindingName, 0, targetAt);
			this.#use(store, key, storeAt);
		} else if (store === HirOp.InitializeBinding) this.#initialize(key, name, storeAt);
		else writer.emit(store, key, storeAt);
		if (name !== NO_NAME && load !== HirOp.LoopValue) this.#binder.hold(name);
		if (store !== HirOp.InitializeBinding) writer.emit(HirOp.Drop, 0, targetAt);
	}

	#patternCall(load: HirOp, position: number): void {
		if (this.#at(Token.Equals) || (load === HirOp.PatternRest && !this.#strict)) {
			if (this.#strict) {
				this.#keyword();
				throw this.#invalid(INVALID_ASSIGNMENT);
			}
			throw new Rejection("syntax", INVALID_ASSIGNMENT, position, this.#scanner.previousEnd);
		}
		// The control diagnoses an invalid covered element when the containing pattern is used.
		const marks = this.#current.patternMarks!;
		marks[marks.length - 1] = 1;
		this.#writer.emit(HirOp.Drop, 0, position);
	}

	#patternDefault(position: number): void {
		if (!this.#accept(Token.Equals)) return;
		if (this.#current.inParameters) this.#current.parameterFlags |= BodyFlag.parameterDefaults;
		const writer = this.#writer;
		writer.open(HirOp.DefaultValue, position);
		this.#enterNesting();
		this.#assignment();
		this.#depth--;
		writer.close(HirOp.EndDefault);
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
		if (shared === undefined || this.#functionDepth !== 1)
			return this.#declareLocal(kind, name, start, end, canRepeat);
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
		const isArguments = name === this.#argumentsName && this.#noteArguments(kind);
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
		if (current.isArrow || this.#functionDepth === 1) return false;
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
	#startsDeclaration(isPart = false): boolean {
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
			: isWord && isSameLine;
		scanner.rewind(this.#checkpoints);
		return starts;
	}

	/** Takes the test of a statement, in its parentheses. */
	#test(): void {
		this.#expect(Token.OpenParen);
		this.#expression();
		this.#expect(Token.CloseParen);
	}

	#if(): void {
		const writer = this.#writer;
		let links = 0;
		// An `else if` is no deeper than the `if` before it.
		do {
			const start = this.#scanner.tokenStart;
			this.#completeEmpty(start);
			this.#keyword();
			this.#test();
			writer.open(HirOp.If, start);
			this.#conditionalPart();
			links++;
		} while (this.#else());
		for (; links > 0; links--) writer.close(HirOp.EndIf);
	}

	/** Takes an `else`, but leaves the `if` that can follow it. Returns whether there is one. */
	#else(): boolean {
		if (!this.#at(Token.Else)) return false;
		this.#keyword();
		this.#writer.turn(HirOp.Else);
		if (this.#at(Token.If)) return true;
		this.#conditionalPart();
		return false;
	}

	#while(): void {
		const writer = this.#writer;
		this.#binder.openLoop(writer, this.#scanner.tokenStart);
		writer.open(HirOp.While, this.#scanner.tokenStart);
		this.#keyword();
		this.#test();
		writer.turn(HirOp.WhileBody);
		this.#loopBody();
		writer.close(HirOp.EndWhile);
		this.#binder.closeLoop(writer);
	}

	#with(start: number): void {
		const writer = this.#writer;
		this.#current.kind |= BodyFlag.containsWith;
		const isDynamic = this.#isDynamic;
		let nested = 0;
		for (;;) {
			this.#completeEmpty(start);
			this.#keyword();
			this.#test();
			writer.open(HirOp.With, start);
			this.#isDynamic = true;
			if (!this.#at(Token.With)) break;
			this.#enterNesting();
			start = this.#scanner.tokenStart;
			nested++;
		}
		this.#part();
		for (let remaining = nested; remaining >= 0; remaining--) writer.close(HirOp.EndWith);
		this.#depth -= nested;
		this.#isDynamic = isDynamic;
	}

	#doWhile(): void {
		const writer = this.#writer;
		this.#binder.openLoop(writer, this.#scanner.tokenStart);
		writer.open(HirOp.Do, this.#scanner.tokenStart);
		this.#keyword();
		this.#loopBody();
		writer.turn(HirOp.DoTest);
		if (!this.#at(Token.While)) throw this.#unexpected();
		this.#keyword();
		this.#test();
		// What follows can be on the same line.
		this.#accept(Token.Semicolon);
		writer.close(HirOp.EndDo);
		this.#binder.closeLoop(writer);
	}

	#for(): void {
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
		const resource = this.#resourceOp();
		const isLexical = resource !== undefined || this.#at(Token.Const) || this.#startsDeclaration();
		const isVar = this.#at(Token.Var);
		const iteration = (this.#patternProbe ??= new PatternProbe()).iteration(scanner, this.#checkpoints, isLexical || isVar);
		if (iteration !== Token.Semicolon &&
			!(iteration === Token.Of && !isAwait && !isLexical && !isVar && this.#asyncForHead())) {
			this.#forEach(start, iteration, isAwait, isLexical, isVar, resource);
			return;
		}
		if (isAwait) throw this.#invalid("Expected of in for await");
		if (isLexical) {
			this.#binder.openScope(writer, start, ScopeKind.loop);
		}
		if (resource !== undefined) this.#openResources(start);
		const headDepth = this.#headDepth;
		this.#headDepth = this.#depth;
		if (resource !== undefined || this.#at(Token.Const)) this.#declarations(LocalKind.const, resource);
		else if (isLexical) this.#declarations(LocalKind.let);
		else if (this.#at(Token.Var)) this.#declarations(LocalKind.variable);
		else if (!this.#at(Token.Semicolon)) this.#effect();
		if (this.#atIteration()) throw this.#unsupported("A loop over what something has");
		this.#headDepth = headDepth;
		this.#expect(Token.Semicolon);
		this.#binder.openLoop(writer, start);
		writer.open(HirOp.For, start);
		if (this.#at(Token.Semicolon)) writer.turn(HirOp.ForEver);
		else {
			this.#expression();
			writer.turn(HirOp.ForTest);
		}
		this.#expect(Token.Semicolon);
		if (!this.#at(Token.CloseParen)) {
			this.#binder.startUpdate(writer);
			this.#effect();
			this.#binder.endUpdate(writer);
		}
		this.#expect(Token.CloseParen);
		writer.turn(HirOp.ForBody);
		this.#loopBody();
		writer.close(HirOp.EndFor);
		if (resource !== undefined) this.#closeResources();
		this.#binder.closeLoop(writer);
		if (isLexical) this.#binder.closeScope(writer);
	}

	#asyncForHead(): boolean {
		const scanner = this.#scanner;
		if (!this.#at(Token.Async) || (scanner.flags & TokenFlag.Escaped)) return false;
		scanner.mark(this.#checkpoints);
		try {
			if (scanner.scan() !== Token.Of) return false;
			if (scanner.hasPrecedingLineBreak()) throw this.#invalid("Invalid left-hand side in for-of");
			scanner.scan();
			if (!this.#at(Token.EqualsGreaterThan) || scanner.hasPrecedingLineBreak())
				throw this.#invalid("Expected '=>'");
			return true;
		} finally {
			scanner.rewind(this.#checkpoints);
		}
	}

	#forEach(start: number, iteration: Token, isAwait: boolean, lexical: boolean, variable: boolean, resource?: ResourceOp): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const leftAt = scanner.tokenStart;
		const isIn = iteration === Token.In;
		const assignmentStartsWithLet = !lexical && !variable && this.#at(Token.Let) &&
			!(scanner.flags & TokenFlag.Escaped);
		if (assignmentStartsWithLet && this.#strict) {
			scanner.scan();
			throw this.#invalid('Identifier "let" disallowed as left-hand side expression in strict mode');
		}
		if (isIn && resource !== undefined) throw this.#invalid("A resource binding needs a for-of loop");
		if (resource === HirOp.AwaitUsing) {
			if (!this.#awaits()) throw this.#invalid("Unexpected await using outside an async body");
			this.#keyword();
		}
		const kind = lexical ? resource !== undefined || this.#at(Token.Const) ? LocalKind.const : LocalKind.let
			: variable ? LocalKind.variable : undefined;
		if (kind !== undefined) this.#keyword();
		let legacyName = NO_NAME;
		let legacySlot = UNRESOLVED;
		let legacyAt = leftAt;
		if (variable && isIn && !this.#strict && this.#isIdentifier()) {
			scanner.mark(this.#checkpoints);
			const initialized = scanner.scan() === Token.Equals;
			scanner.rewind(this.#checkpoints);
			if (initialized) {
				const { tokenStart, tokenEnd } = scanner;
				legacyAt = tokenStart;
				legacyName = this.#bindingName();
				legacySlot = this.#declare(LocalKind.variable, legacyName, tokenStart, tokenEnd);
				this.#expect(Token.Equals);
				if (this.#isDynamic) this.#use(HirOp.BindingTarget, legacyName, legacyAt);
				const headDepth = this.#headDepth;
				this.#headDepth = this.#depth;
				this.#assignment();
				this.#headDepth = headDepth;
				this.#initializeLoopVar(legacySlot, legacyName, legacyAt, legacyAt, this.#isDynamic);
			}
		}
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
			if (this.#names.text(name) === "let")
				throw new Rejection("syntax", "'A lexical declaration can't define a 'let' binding", tokenStart, tokenEnd);
			const slot = this.#declare(LocalKind.const, name, tokenStart, tokenEnd);
			names!.push(name);
			writer.emit(HirOp.LoopValue, 0, leftAt);
			this.#registerResource(resource, leftAt);
			this.#initialize(slot, name, leftAt);
		} else if (this.#atPattern(kind !== undefined)) {
			this.#pattern(kind, names);
			this.#patternInput(leftAt, iteration);
			writer.emit(HirOp.LoopValue, 0, leftAt);
			this.#endPattern();
			writer.emit(HirOp.Drop, 0, leftAt);
		} else this.#patternTarget(kind, HirOp.LoopValue, leftAt, NO_NAME, 0, names);
		if (!this.#at(iteration)) throw this.#unexpected();
		if (assignmentStartsWithLet && !isIn)
			throw this.#invalid("The left-hand side of a for-of loop may not start with 'let'");
		const escaped = (scanner.flags & TokenFlag.Escaped) !== 0;
		if (isAwait && (isIn || escaped)) {
			if (isIn && !escaped) this.#keyword();
			throw this.#invalid("for await (... of ...) is only valid in async functions and async generators");
		}
		if (escaped) throw this.#invalid("Expected ';'");
		this.#keyword();
		writer.turn(HirOp.LoopObject, start);
		const rightAt = scanner.tokenStart;
		if (lexical) {
			binder.openScope(writer, start, ScopeKind.iterated);
			for (const name of names!) {
				const slot = writer.local(name, kind!, rightAt, start);
				binder.declare(name, slot);
				writer.emit(HirOp.LoopTdz, slot, rightAt);
			}
		}
		const mark = binder.captures;
		if (isIn) this.#expression();
		else this.#assignment();
		const source = this.#start;
		if (lexical) binder.closeScope(writer);
		binder.ahead(mark, loopPc, start);
		this.#expect(Token.CloseParen);
		writer.turn(HirOp.LoopBody, source);
		this.#loopBody();
		if (resource !== undefined) this.#closeResources();
		writer.close(HirOp.EndIteration);
		binder.closeLoop(writer);
		if (lexical) binder.closeScope(writer);
	}

	#initializeLoopVar(slot: number, name: number, position: number, nameAt: number, reference: boolean): void {
		if (!this.#isDynamic && !this.#binder.isCaught(name)) {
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
	#effect(): void {
		const { tokenStart } = this.#scanner;
		this.#expression();
		this.#writer.emit(HirOp.Drop, 0, tokenStart);
	}

	#loopBody(): void {
		const { targets } = this.#current;
		targets.push(JumpRegion.loop);
		this.#part();
		targets.pop();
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
			if (op === HirOp.Break) target = Math.max(target, targets.lastIndexOf(JumpRegion.selection));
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
	#labeled(start: number, end: number, isPart: boolean): void {
		const scanner = this.#scanner;
		const { writer, targets, labels } = this.#current;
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
			this.#sloppyStatementFunction();
			for (const name of names) labels.delete(name);
			return;
		}
		if (!isLoop) {
			writer.open(HirOp.Label, start);
			targets.push(JumpRegion.label);
		}
		this.#enterNesting();
		this.#statement(true);
		this.#depth--;
		if (!isLoop) {
			targets.pop();
			writer.close(HirOp.EndLabel);
		}
		for (const name of names) labels.delete(name);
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

	#expression(): Shape {
		return this.#assignment(ExpressionMode.comma);
	}

	/** One reducer with a continuation for each grammar production that reads a child. */
	#assignment(mode: number = ExpressionMode.assignment): Shape {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const waiting = this.#waiting;
		const frames = this.#continuations;
		const frameBase = frames.length;
		let outer = waiting.length;
		let stage: number = ExpressionStage.operand;
		let shape: Shape = Shape.value;
		let start = scanner.tokenStart;
		let end = scanner.tokenEnd;
		let chain = 0;
		let sequenceStart = start;
		let commaAt = -1;
		let commas = 0;
		let formFlags = 0;
		let formAt = 0;
		let formCount = 0;
		let calleeAt = 0;
		for (;;) {
			let resume = 0;
			let childMode: number = ExpressionMode.assignment;
			switch (stage) {
				case ExpressionStage.operand: {
					const isAssignment = mode < ExpressionMode.constructor;
					const conditionalArm = frames.length > frameBase &&
						frames.at(-1) === ExpressionResume.consequent;
					let genericArrow = false;
					if (
						isAssignment && this.#at(Token.Yield) &&
						(waiting.length === outer || waiting.at(-1) === Precedence.assignment) &&
						this.#isIn(BodyFlag.generator)
					) {
						start = scanner.tokenStart;
						chain = 0;
						if (this.#startYield()) continue;
						// Nothing can go on with it, as with an arrow function.
						shape = Shape.arrow;
						stage = ExpressionStage.reduce;
						continue;
					}
					if (isAssignment) {
						while (this.#atUnary()) {
							const { token, tokenStart } = scanner;
							waiting.push(tokenStart, token, tokenStart, Precedence.unary);
							this.#keyword();
						}
						const types = this.#types;
						if (types !== undefined &&
							(this.#at(Token.LessThan) || this.#at(Token.LessThanLessThan))) {
							genericArrow = (waiting.length === outer || waiting.at(-1) === Precedence.assignment) &&
								types.looksLikeArrow(conditionalArm);
							if (!genericArrow) types.angleAssertion();
						}
					}
					start = scanner.tokenStart;
					end = scanner.tokenEnd;
					chain = 0;
					if (isAssignment && this.#at(Token.PrivateName)) {
						// It can only be the first operand of an `in`, which nothing else binds tighter.
						if (waiting.length > outer && waiting.at(-1) >= Precedence.relational)
							throw this.#unexpected();
						this.#privateKey(true);
						if (!this.#at(Token.In) || this.#atIteration()) throw this.#unexpected();
						const { tokenStart } = scanner;
						this.#keyword();
						waiting.push(start, Token.PrivateName, tokenStart, Precedence.relational);
						continue;
					}
					const canBeArrow = isAssignment &&
						(waiting.length === outer || waiting.at(-1) === Precedence.assignment);
					if (genericArrow) {
						this.#types!.arrowTypeParameters();
						start = scanner.tokenStart;
						shape = this.#arrow(start);
						stage = ExpressionStage.reduce;
						continue;
					}
					if (canBeArrow && this.#atPattern() &&
						(this.#patternProbe ??= new PatternProbe()).assignment(scanner, this.#checkpoints)) {
						this.#pattern(undefined);
						formAt = scanner.tokenStart;
						this.#expect(Token.Equals);
						this.#patternInput(scanner.tokenStart);
						resume = PATTERN_VALUE_RESUME;
						break;
					}
					if (this.#at(Token.OpenParen) && !(canBeArrow &&
						(this.#types?.looksLikeArrow(conditionalArm) ?? this.#startsArrow()))) {
						scanner.scan();
						if (this.#at(Token.DotDotDot)) throw this.#arrowHead();
						formFlags = Number(canBeArrow);
						resume = ExpressionResume.group;
						childMode = ExpressionMode.parenthesized;
						break;
					}
					if (this.#accept(Token.OpenBracket)) {
						writer.open(HirOp.Array, start);
						formFlags = 0;
						stage = ExpressionStage.array;
						continue;
					}
					if (this.#accept(Token.OpenBrace)) {
						writer.open(HirOp.Object, start);
						formFlags = 0;
						stage = ExpressionStage.object;
						continue;
					}
					if (this.#at(Token.TemplateHead)) {
						writer.open(HirOp.Template, start);
						formFlags = 0;
						formAt = start;
						stage = ExpressionStage.template;
						continue;
					}
					if (this.#at(Token.New)) {
						this.#keyword();
						if (this.#at(Token.Dot)) {
							this.#newTarget(start);
							shape = Shape.value;
							stage = ExpressionStage.suffix;
							continue;
						}
						resume = ExpressionResume.constructor;
						childMode = ExpressionMode.constructor;
						break;
					}
					shape = this.#at(Token.OpenParen) ? this.#arrow(start) : this.#primary(canBeArrow, conditionalArm, mode === ExpressionMode.constructor);
					stage = shape === Shape.arrow ? ExpressionStage.reduce : ExpressionStage.suffix;
					continue;
				}
				case ExpressionStage.suffix: {
					const hasCalls = mode !== ExpressionMode.constructor;
					if (this.#types?.tryNonNull()) continue;
					this.#types?.tryExpressionTypeArguments();
					if (shape === Shape.name && this.#name === this.#moduleName) {
						if (this.#requireReads !== undefined && this.#readsRequire(shape, start)) continue;
						this.#nameRequire(start);
					}
					const isOptional = this.#at(Token.QuestionDot);
					if (isOptional) {
						if (!hasCalls) throw this.#invalid("Invalid optional chain from new expression");
						scanner.scan();
						if (this.#types?.tryExpressionTypeArguments() && !this.#at(Token.OpenParen))
							throw this.#invalid("Expected '(' after optional-call type arguments");
						if (!this.#at(Token.OpenParen)) this.#link(chain !== 0, this.#end);
					}
					const { token, tokenStart } = scanner;
					if (token === Token.OpenBracket) {
						chain ||= Number(isOptional);
						formAt = tokenStart;
						scanner.scan();
						resume = ExpressionResume.element;
						childMode = ExpressionMode.comma;
						break;
					}
					if (token === Token.OpenParen && hasCalls) {
						calleeAt = this.#start;
						formAt = shape === Shape.name || shape === Shape.named || shape === Shape.special
							? this.#lastPosition()
							: tokenStart;
						if (shape === Shape.value && writer.op(writer.length - 1) === HirOp.Comma)
							writer.movePosition(writer.length - 1, start);
						formFlags = this.#beginCall(shape, isOptional, chain !== 0, formAt);
						if ((formFlags & CallFlag.fastMethod) !== 0) {
							const marker = writer.length;
							writer.emit(HirOp.FastMethodName, 0, calleeAt);
							calleeAt = marker;
						}
						formCount = 0;
						chain ||= Number(isOptional);
						scanner.scan();
						stage = ExpressionStage.arguments;
						continue;
					}
					if (
						(isOptional || chain !== 0) &&
						(token === Token.NoSubstitutionTemplate || token === Token.TemplateHead)
					)
						throw this.#invalid("Invalid tagged template on optional chain");
					if (token === Token.NoSubstitutionTemplate || token === Token.TemplateHead) {
						formAt = this.#start;
						formFlags = this.#beginTaggedTemplate(shape, formAt, tokenStart);
						stage = ExpressionStage.template;
						continue;
					}
					if (isOptional || this.#accept(Token.Dot)) {
						this.#dotAt = tokenStart;
						this.#readAt = this.#position(shape);
						const { name, tokenStart: nameStart } = scanner;
						if (this.#at(Token.PrivateName)) {
							this.#privateKey(false);
							writer.emit(HirOp.GetElement, 0, nameStart);
							shape = Shape.special;
						} else {
							if (!isIdentifierOrKeyword(scanner.token)) throw this.#unexpected();
							this.#noteLoaderProperty(this.#names.text(name));
							writer.emit(HirOp.GetNamed, writer.name(name, nameStart), nameStart);
							scanner.scan();
							shape = Shape.named;
						}
						this.#storeAt = nameStart;
						chain ||= Number(isOptional);
						this.#start = start;
						this.#end = scanner.previousEnd;
						continue;
					}
					if (chain !== 0) {
						writer.close(HirOp.EndChain, start);
						shape = shape === Shape.call ? Shape.value : Shape.optional;
					}
					if (mode < ExpressionMode.constructor && isUpdate(token) && !scanner.hasPrecedingLineBreak()) {
						if (isValue(shape))
							throw this.#invalid("Invalid left-hand side expression in postfix operation");
						this.#update(token, shape, start, false, tokenStart);
						scanner.scan();
						this.#start = start;
						this.#end = scanner.previousEnd;
						shape = Shape.value;
					}
					stage = ExpressionStage.reduce;
					continue;
				}
				case ExpressionStage.arguments:
					if (!this.#at(Token.CloseParen)) {
						if (this.#accept(Token.DotDotDot)) {
							formFlags |= CallFlag.spread | CallFlag.itemSpread;
							this.#current.spreadArguments = true;
						}
						resume = ExpressionResume.argument;
						break;
					}
					scanner.scan();
					shape = this.#endCall(formFlags, formAt, formCount, start, calleeAt);
					this.#start = start;
					this.#end = scanner.previousEnd;
					stage = ExpressionStage.suffix;
					continue;
				case ExpressionStage.array: {
					if (this.#accept(Token.CloseBracket)) {
						writer.close(HirOp.EndArray, undefined, formFlags);
						this.#start = start;
						this.#end = scanner.previousEnd;
						shape = Shape.value;
						stage = ExpressionStage.suffix;
						continue;
					}
					if (this.#at(Token.Comma)) {
						const at = scanner.tokenStart;
						let count = 0;
						do {
							limit(++count, "array holes", at);
							scanner.scan();
						} while (this.#at(Token.Comma));
						writer.emit(HirOp.ArrayHoles, count, at);
						formFlags = 1;
						continue;
					}
					const spread = this.#accept(Token.DotDotDot);
					formCount = Number(spread);
					writer.open(spread ? HirOp.ArraySpread : HirOp.ArrayValue, scanner.tokenStart);
					resume = ExpressionResume.array;
					break;
				}
				case ExpressionStage.object: {
					if (this.#accept(Token.CloseBrace)) {
						writer.close(HirOp.EndObject);
						shape = Shape.value;
						this.#start = start;
						this.#end = scanner.previousEnd;
						stage = ExpressionStage.suffix;
						continue;
					}
					formAt = scanner.tokenStart;
					writer.open(HirOp.ObjectField, formAt);
					if (this.#accept(Token.DotDotDot)) {
						formCount = FieldKind.spread;
						resume = ExpressionResume.objectValue;
						break;
					}
					formCount = this.#objectFieldKind();
					if (this.#accept(Token.OpenBracket)) {
						resume = ExpressionResume.objectKey;
						childMode = ExpressionMode.comma;
						break;
					}
					const { tokenStart, tokenEnd, name } = scanner;
					const shorthand = this.#isIdentifier();
					const isName = isIdentifierOrKeyword(scanner.token);
					const key = this.#objectKeyName();
					writer.emit(
						HirOp.ObjectName,
						isName ? writer.name(key, tokenStart) : writer.text(key, tokenStart),
						tokenStart,
					);
					if (formCount !== FieldKind.data || this.#at(Token.OpenParen) ||
						(this.#types !== undefined && this.#at(Token.LessThan))) {
						if (formCount === FieldKind.data) formCount = FieldKind.method;
						this.#objectMethod(formCount);
					} else if (this.#accept(Token.Colon)) {
						if (this.#names.text(key) === "__proto__") {
							if (formFlags !== 0)
								throw new Rejection("syntax", "Duplicate __proto__ fields are not allowed in object literals", tokenStart, tokenEnd);
							formFlags = 1;
							formCount = FieldKind.prototype;
						}
						resume = ExpressionResume.objectValue;
						break;
					} else {
						if (!shorthand) throw this.#unexpected();
						if (this.#at(Token.Equals)) throw this.#invalid("Invalid shorthand property initializer");
						this.#use(HirOp.ReadBinding, name, tokenStart);
					}
					this.#endObjectField(formAt, formCount);
					continue;
				}
				case ExpressionStage.template: {
					const last = this.#at(Token.NoSubstitutionTemplate) || this.#at(Token.TemplateTail);
					this.#templateQuasi(formFlags !== 0);
					scanner.scan();
					if (!last) {
						writer.open(HirOp.TemplateExpression, scanner.tokenStart);
						resume = ExpressionResume.template;
						childMode = ExpressionMode.comma;
						break;
					}
					const op = formFlags === 0
						? HirOp.EndTemplate
						: formFlags === 1
							? HirOp.EndTaggedTemplate
							: HirOp.EndTaggedMethod;
					writer.close(op, formAt);
					this.#start = formAt;
					this.#end = scanner.previousEnd;
					shape = Shape.value;
					stage = ExpressionStage.suffix;
					continue;
				}
				case ExpressionStage.reduce: {
					let grouped: number = Precedence.none;
					let asserted = false;
					while (mode < ExpressionMode.constructor && shape !== Shape.arrow &&
						this.#types?.atAssertion()) {
						asserted = true;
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
						const assertion = scanner.tokenStart;
						this.#types.tryAssertion();
						const after = this.#at(Token.GreaterThan) ? scanner.rescanGreaterThan() : scanner.token;
						if (grouped !== Precedence.none && PRECEDENCE[after]! > grouped)
							throw this.#invalid("Parenthesize the type assertion before a tighter binary operator");
						if ((grouped === Precedence.unary && after === Token.AsteriskAsterisk) ||
							(grouped === Precedence.exponent && after === Token.AsteriskAsterisk)) {
							const before = scanner.text.charCodeAt(start - 1) === 32 ? start - 1 : start;
							this.#typeEdits!.add(before, start, "(");
							this.#typeEdits!.add(assertion, scanner.previousEnd, ")");
						}
					}
					// The scanner leaves `>` alone, as it can't tell the end of type arguments.
					if (mode < ExpressionMode.constructor && this.#at(Token.GreaterThan)) scanner.rescanGreaterThan();
					const { token, tokenStart } = scanner;
					const isLast = mode >= ExpressionMode.constructor || shape === Shape.arrow || this.#atIteration();
					const precedence = isLast ? Precedence.none : PRECEDENCE[token]!;
					if (asserted && precedence === Precedence.assignment)
						throw this.#invalid(INVALID_ASSIGNMENT);
					if (shape === Shape.arrow) shape = Shape.value;
					// What waits is complete unless this operator binds tighter. Powers, conditionals and
					// assignments group to the right.
					const groupsRight =
						precedence === Precedence.exponent ||
						precedence === Precedence.conditional ||
						precedence === Precedence.assignment;
					const complete = groupsRight ? precedence + 1 : precedence;
					let logical: Token | undefined;
					while (waiting.length > outer && waiting.at(-1) >= complete) {
						const waited = waiting.pop();
						const position = waiting.pop();
						const operator = waiting.pop() as Token;
						const first = waiting.pop();
						if (waited === Precedence.unary) {
							this.#unary(operator, position, shape, start, end);
							if (token === Token.AsteriskAsterisk && !isUpdate(operator))
								throw this.#invalid(
									"Unary operator used immediately before exponentiation expression. Parenthesis must be used to disambiguate operator precedence",
								);
						} else if (operator === Token.Question) writer.close(HirOp.EndChoose);
						// No assignment has these operators: they are what `#startYield` leaves.
						else if (operator === Token.Yield) writer.emit(HirOp.Yield, 0, position);
						else if (waited === Precedence.assignment && operator === Token.Asterisk)
							writer.emit(HirOp.YieldDelegate, 0, position);
						else if (waited === Precedence.assignment) this.#store(operator, position);
						else if (waited <= Precedence.and) {
							writer.close(HirOp.EndLogical);
							this.#operatorAt = position;
							logical = operator;
						} else writer.emit(BINARY[operator]!, 0, position);
						shape = Shape.value;
						start = first;
						this.#start = first;
						this.#end = scanner.previousEnd;
					}
					if (precedence !== Precedence.none) {
						if (precedence === Precedence.conditional) {
							writer.open(HirOp.Choose, start);
							scanner.scan();
							formAt = tokenStart;
							resume = ExpressionResume.consequent;
							break;
						}
						if (precedence === Precedence.assignment) this.#target(shape, start);
						else if (precedence <= Precedence.and) {
							// The left operand of `||` or `??`, or for `&&` what waits for its value.
							if (precedence === Precedence.and && waiting.length > outer)
								logical = waiting.at(-3) as Token;
							if (logical !== undefined && isCoalesce(logical) !== isCoalesce(token))
								throw this.#unexpected();
							writer.open(BINARY[token]!, start);
						}
						this.#keyword();
						waiting.push(start, token, tokenStart, precedence);
						stage = ExpressionStage.operand;
						continue;
					}
					if (commaAt !== -1) {
						writer.emit(HirOp.Comma, Number(commas++ !== 0), commaAt);
						this.#start = sequenceStart;
						this.#end = scanner.previousEnd;
						shape = Shape.value;
					}
					if ((mode & ExpressionMode.comma) !== 0 && token === Token.Comma) {
						commaAt = tokenStart;
						scanner.scan();
						if (mode === ExpressionMode.parenthesized) this.#rejectEndOfHead();
						stage = ExpressionStage.operand;
						continue;
					}
					if (frames.length === frameBase) return shape;

					const ending = frames.pop();
					calleeAt = frames.pop();
					this.#headDepth = frames.pop();
					formCount = frames.pop();
					formAt = frames.pop();
					formFlags = frames.pop();
					commas = frames.pop();
					commaAt = frames.pop();
					sequenceStart = frames.pop();
					chain = frames.pop();
					end = frames.pop();
					start = frames.pop();
					mode = frames.pop();
					outer = frames.pop();
					stage = ExpressionStage.suffix;
					switch (ending) {
						case PATTERN_VALUE_RESUME:
							this.#endPattern();
							this.#start = start;
							this.#end = scanner.previousEnd;
							this.#operatorAt = formAt;
							shape = Shape.value;
							stage = ExpressionStage.reduce;
							break;
						case ExpressionResume.group:
							this.#expect(Token.CloseParen);
							if (formFlags !== 0 && this.#atArrow()) throw this.#arrowHead();
							break;
						case ExpressionResume.element:
							this.#readAt = this.#position(shape);
							this.#storeAt = scanner.tokenStart;
							this.#expect(Token.CloseBracket);
							if (writer.op(writer.length - 1) === HirOp.String)
								this.#noteLoaderProperty(writer.nameText(writer.operand(writer.length - 1)));
							writer.emit(HirOp.GetElement, 0, formAt);
							shape = Shape.element;
							this.#start = start;
							this.#end = scanner.previousEnd;
							break;
						case ExpressionResume.argument:
							if ((formFlags & CallFlag.itemSpread) !== 0) {
								writer.emit(HirOp.SpreadArgument, 0, this.#start);
								formFlags &= ~CallFlag.itemSpread;
							} else if (formCount === 0 && (formFlags & CallFlag.regExpArgument) !== 0)
								this.#shareRegExpArgument();
							limit(++formCount, "arguments in a call", formAt);
							if (!this.#accept(Token.Comma) && !this.#at(Token.CloseParen)) throw this.#unexpected();
							stage = ExpressionStage.arguments;
							break;
						case ExpressionResume.consequent:
							this.#expect(Token.Colon);
							writer.turn(HirOp.Otherwise);
							waiting.push(start, Token.Question, formAt, Precedence.assignment);
							stage = ExpressionStage.operand;
							break;
						case ExpressionResume.constructor:
							formAt = this.#start;
							calleeAt = formAt;
							if (this.#accept(Token.OpenParen)) {
								formFlags = CallFlag.construct;
								formCount = 0;
								stage = ExpressionStage.arguments;
							} else {
								shape = this.#endCall(CallFlag.construct, formAt, 0, start, calleeAt);
								this.#start = start;
								this.#end = scanner.previousEnd;
							}
							break;
						case ExpressionResume.array:
							writer.close(HirOp.EndArrayValue, this.#start, formCount);
							if (!this.#accept(Token.Comma) && !this.#at(Token.CloseBracket)) throw this.#unexpected();
							stage = ExpressionStage.array;
							break;
						case ExpressionResume.objectKey:
							this.#expect(Token.CloseBracket);
							writer.emit(HirOp.ObjectKey, 0, formAt);
							if (formCount === FieldKind.data && this.#accept(Token.Colon)) {
								resume = ExpressionResume.objectValue;
								break;
							}
							if (formCount === FieldKind.data) formCount = FieldKind.method;
							this.#objectMethod(formCount);
							this.#endObjectField(formAt, formCount);
							stage = ExpressionStage.object;
							break;
						case ExpressionResume.objectValue:
							this.#endObjectField(formAt, formCount);
							stage = ExpressionStage.object;
							break;
						case ExpressionResume.template:
							if (!this.#at(Token.CloseBrace)) throw this.#unexpected();
							writer.close(HirOp.EndTemplateExpression, this.#start);
							scanner.rescanTemplateContinuation();
							stage = ExpressionStage.template;
							break;
					}
					if (ending !== ExpressionResume.objectKey || stage === ExpressionStage.object) continue;
					break;
				}
				default:
					throw new Error("Unknown expression stage");
			}
			frames.push(outer, mode, start, end);
			frames.push(chain, sequenceStart, commaAt, commas);
			frames.push(formFlags, formAt, formCount, this.#headDepth);
			frames.push(calleeAt, resume);
			if (resume !== PATTERN_VALUE_RESUME) this.#headDepth = NO_HEAD;
			outer = waiting.length;
			mode = childMode;
			sequenceStart = scanner.tokenStart;
			commaAt = -1;
			commas = 0;
			stage = ExpressionStage.operand;
		}
	}

	#atUnary(): boolean {
		const { token } = this.#scanner;
		return UNARY.has(token) || token === Token.Delete || isUpdate(token) ||
			(token === Token.Await && this.#awaits());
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
			if (initializer !== Initializer.none) return initializer === Initializer.staticBlock;
			if (!isArrow || !inParameters) return false;
		}
		return false;
	}

	/** Whether what the current statement declares is there for all of the program. */
	get #isOfProgram(): boolean {
		return this.#functionDepth === 1 && !this.#binder.isInBlock &&
			this.#current.initializer === Initializer.none;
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
		if (owner === 0 && !isOfClass && !this.#commonJS && !this.#eval?.newTarget)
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
			writer.emit(operator === Token.Await ? HirOp.Await : UNARY.get(operator)!, 0, position);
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
		} else if (shape === Shape.optional) {
			const chain = this.#lastPosition();
			writer.reopen();
			this.#deleteProperty(position);
			writer.close(HirOp.EndDeleteChain, chain);
		} else if (shape === Shape.named || shape === Shape.element || shape === Shape.special)
			this.#deleteProperty(position);
		else writer.emit(HirOp.DeleteValue, 0, position);
	}

	/** Makes the property access just read a `delete` at `position`. */
	#deleteProperty(position: number): void {
		const writer = this.#writer;
		if (writer.op(writer.length - 1) === HirOp.GetNamed) {
			writer.flip(HirOp.String, this.#lastPosition());
			writer.emit(HirOp.DeleteProperty, 0, position);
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
	#store(operator: Token, position: number): void {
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
		if (isLogical) writer.close(HirOp.EndLogical, undefined, 1);
		this.#operatorAt = position;
	}

	/** Rejects a target of `shape` that can't be assigned, `message` saying why. */
	#checkTarget(shape: Shape, message: string): void {
		if (shape === Shape.name && this.#strict && this.#isRestricted(this.#name))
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
	}

	/** A left-hand-side expression inside an assignment pattern. */
	#operand(_canBeArrow: false): Shape {
		return this.#assignment(ExpressionMode.heritage);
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

	#noteLoaderProperty(name: string): void {
		if (name === "createRequire" || name === "getBuiltinModule" || (this.#commonJS && name === "require"))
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

	/** Turns the `module` just read, from `start` on, and the `.require` after it into a use of `require`. */
	#readsRequire(shape: Shape, start: number): boolean {
		const scanner = this.#scanner;
		if (shape !== Shape.name || this.#at(Token.CloseParen)) return false;
		const reads = this.#requireReads!;
		const receiver = this.#lastPosition();
		if (!reads.has(receiver) || this.#names.text(this.#name) !== "module") return false;
		reads.set(receiver, start);
		const writer = this.#writer;
		const operand = writer.takeBack();
		this.#binder.withdraw(this.#name, writer.length, operand);
		if (!this.#accept(Token.QuestionDot)) this.#accept(Token.Dot);
		if (this.#accept(Token.OpenBracket)) while (!this.#accept(Token.CloseBracket)) scanner.scan();
		else scanner.scan();
		this.#name = this.#names.intern("require");
		this.#escapedName = false;
		this.#use(HirOp.ReadBinding, this.#name, start);
		this.#start = start;
		this.#end = scanner.previousEnd;
		return true;
	}

	/** Whether the `eval` just read is always a function that this one declares with `const`. */
	#isOwnEval(): boolean {
		const writer = this.#writer;
		const slot = this.#binder.ownSlot(this.#name);
		if (slot === UNRESOLVED || writer.localKind(slot) !== LocalKind.const) return false;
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
	#beginCall(shape: Shape, isOptional: boolean, isChain: boolean, position: number): number {
		const writer = this.#writer;
		let flags = 0;
		if (shape === Shape.optional) {
			this.#chainedMethod();
			flags = CallFlag.method;
		} else if (shape === Shape.named) {
			const member = writer.length - 1;
			const name = writer.nameText(writer.operand(member));
			let object = member - 1;
			while (writer.op(object) === HirOp.Chain || writer.op(object) === HirOp.ChainLink)
				object--;
			writer.flip(HirOp.PeekNamed, position);
			flags = CallFlag.method;
			if (singleArgumentMethodCall(name) !== undefined) flags |= CallFlag.fastMethod;
			if (!isOptional && !isChain && writer.op(member - 1) === HirOp.EndArray && isArrayReader(name)) {
				flags |= CallFlag.arrayMethod;
				this.#current.arrayMethods = true;
			}
			if (writer.op(object) === HirOp.RegExp || writer.op(object) === HirOp.RuntimeRegExp) {
				const patternFlags = writer.nameText(writer.operand(object));
				if ((name === "test" || name === "exec") && !/[gy]/.test(patternFlags))
					writer.changeOperation(object, HirOp.SharedRegExp);
			} else if (isStringRegExpMethod(name)) flags |= CallFlag.regExpArgument;
		} else if (shape === Shape.element || shape === Shape.special) {
			if (writer.op(writer.length - 2) === HirOp.PrivateKey) this.#privateNames!.called();
			writer.flip(HirOp.ElementMethod, this.#lastPosition());
			flags = CallFlag.method;
		} else if (shape === Shape.name && !isOptional) {
			const callee = this.#names.text(this.#name);
			if (callee === "eval" && this.#directEval && !this.#isOwnEval()) {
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
		if ((writer.op(last) === HirOp.RegExp || writer.op(last) === HirOp.RuntimeRegExp) &&
			!writer.nameText(writer.operand(last)).includes("y"))
			writer.changeOperation(last, HirOp.ReceiverRegExp);
	}

	#endCall(flags: number, position: number, count: number, start: number, calleeAt: number): Shape {
		const writer = this.#writer;
		if ((flags & CallFlag.fastMethod) !== 0) {
			const marker = calleeAt;
			calleeAt = writer.position(marker);
			if ((flags & CallFlag.spread) === 0 && count === 1) {
				writer.settle(marker, 1);
				writer.movePosition(marker, position);
			}
		}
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
			writer.emit((flags & CallFlag.method) !== 0 ? HirOp.SpreadMethod : HirOp.SpreadCall, count, position);
			return Shape.call;
		}
		if ((flags & CallFlag.construct) !== 0) {
			writer.emit(HirOp.ConstructorText, count, position);
			writer.emit(HirOp.Construct, count, start);
			return Shape.value;
		}
		if ((flags & CallFlag.arrayMethod) !== 0) writer.emit(HirOp.ArrayMethodText, 0, start);
		writer.emit((flags & CallFlag.method) !== 0 ? HirOp.CallMethod : HirOp.Call, count, position);
		return Shape.call;
	}

	/** Leaves `#start` and `#end` of what is in parentheses, as those are no part of it. */
	#primary(canBeArrow: boolean, conditionalArm: boolean, constructorOperand: boolean): Shape {
		const scanner = this.#scanner;
		const { token, tokenStart } = scanner;
		const writer = this.#writer;
		this.#start = tokenStart;
		if (token === Token.Async && this.#moduleSyntax.asyncFunction())
			return this.#functionExpression();
		if (this.#isIdentifier()) return this.#identifier(canBeArrow, conditionalArm);
		switch (token) {
			case Token.NumericLiteral: {
				this.#rejectOctal();
				const value = scanner.numberValue();
				if (Number.isInteger(value) && value <= MAX_OPERAND)
					writer.emit(HirOp.SmallInt, value, tokenStart);
				else writer.emit(HirOp.Number, writer.constant(value, tokenStart), tokenStart);
				break;
			}
			case Token.StringLiteral:
				this.#rejectOctal();
				this.#text(HirOp.String, scanner.stringValue());
				break;
			case Token.NoSubstitutionTemplate:
				scanner.reportInvalidTemplateEscape();
				writer.emit(
					HirOp.TemplateString,
					writer.text(this.#names.intern(scanner.templateCooked()!), tokenStart),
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
				return this.#classExpression();
			case Token.Import:
				return this.#importExpression(tokenStart, constructorOperand);
			case Token.Function:
				return this.#functionExpression();
			case Token.Super:
				this.#current.kind |= BodyFlag.containsSuper;
				return this.#superReference(constructorOperand);
			default:
				throw this.#unexpected();
		}
		this.#keyword();
		this.#end = scanner.previousEnd;
		return Shape.value;
	}

	#importExpression(start: number, constructorOperand: boolean): Shape {
		const scanner = this.#scanner;
		const writer = this.#writer;
		this.#keyword();
		let phase: ImportPhase | undefined;
		if (this.#accept(Token.Dot)) {
			if (scanner.flags & TokenFlag.Escaped) throw this.#unexpected();
			if (this.#at(Token.Meta)) {
				if (!this.#module) throw this.#invalid("Cannot use 'import.meta' outside a module");
				scanner.scan();
				this.#importMeta ??= start;
				this.#current.context |= Context.importMeta;
				writer.emit(HirOp.ImportMeta, 0, start);
				this.#start = start;
				this.#end = scanner.previousEnd;
				return Shape.value;
			}
			if (this.#at(Token.Source)) phase = "source";
			else if (this.#at(Token.Defer)) phase = "defer";
			else throw this.#unexpected();
			scanner.scan();
		}
		if (constructorOperand && this.#at(Token.OpenParen))
			throw this.#invalid("Cannot use new with import(...)");
		this.#enterNesting();
		this.#expect(Token.OpenParen);
		const before = writer.length;
		this.#assignment();
		const literal = writer.length === before + 1 && writer.op(before) === HirOp.String
			? writer.nameText(writer.operand(before)) : undefined;
		const sourceStart = this.#start;
		const specifier = literal === undefined ? undefined : aliasedRequest(this.#aliases, literal, "import");
		if (specifier !== undefined && specifier !== literal) {
			writer.takeBack();
			writer.emit(HirOp.String, writer.text(this.#names.intern(specifier), sourceStart), sourceStart);
		}
		const options = this.#accept(Token.Comma) && !this.#at(Token.CloseParen);
		let dataType: string | undefined;
		if (options) {
			const start = writer.length;
			this.#assignment();
			if (specifier !== undefined) dataType = importDataType(writer, start);
			this.#accept(Token.Comma);
		}
		this.#expect(Token.CloseParen);
		this.#depth--;
		(this.#dynamicImports ??= []).push({ start, sourceStart, specifier, phase, options, dataType });
		if (specifier !== undefined && !options && !phase && !this.#runtimeImports) {
			if (specifier.endsWith(".json")) writer.emit(HirOp.JsonImport, 0, start);
			else writer.flip(HirOp.ImportLiteral, start);
		} else writer.emit(
			phase === "source" ? HirOp.SourceImport : phase === "defer" ? HirOp.DeferImport : HirOp.DynamicImport,
			Number(options),
			start,
		);
		this.#start = start;
		this.#end = scanner.previousEnd;
		return Shape.value;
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
		writer.flip(op === HirOp.GetNamed ? HirOp.PeekNamed : HirOp.ElementMethod, this.#lastPosition());
		writer.close(HirOp.EndMethodChain, at);
		this.#current.chainedMethod = true;
	}

	#templateQuasi(tagged: boolean): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const position = scanner.tokenStart + 1;
		if (!tagged) scanner.reportInvalidTemplateEscape();
		const cooked = scanner.templateCooked();
		if (cooked === undefined) writer.emit(HirOp.TemplateInvalid, 0, position);
		else writer.emit(
			HirOp.TemplateText,
			writer.text(this.#names.intern(cooked), position),
			position,
		);
		if (tagged) writer.emit(
			HirOp.TemplateRaw,
			writer.text(this.#names.intern(scanner.templateRaw()), position),
			position,
		);
	}

	#objectFieldKind(): number {
		const scanner = this.#scanner;
		const { token, flags } = scanner;
		if (this.#accept(Token.Asterisk)) return (BodyFlag.generator << 3) | FieldKind.method;
		if ((flags & TokenFlag.Escaped) !== 0 ||
			(token !== Token.Get && token !== Token.Set && token !== Token.Async))
			return FieldKind.data;
		scanner.mark(this.#checkpoints);
		const next = scanner.scan();
		const startsKey = startsMemberKey(next);
		const isAsync = token === Token.Async && !scanner.hasPrecedingLineBreak() &&
			(startsKey || next === Token.Asterisk);
		scanner.rewind(this.#checkpoints);
		if (isAsync) {
			scanner.scan();
			const kind = BodyFlag.async | (this.#accept(Token.Asterisk) ? BodyFlag.generator : 0);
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
		if (this.#current.initializer > Initializer.field) this.#current.readsInvocation = true;
		else this.#current.usesReceiver = true;
		if (initializer === Initializer.none && (classFlags & BodyFlag.derivedConstructor) !== 0)
			this.#use(HirOp.DerivedThis, this.#thisName, position);
		else this.#writer.emit(HirOp.This, 0, position);
	}

	/** Takes a call of `super`, or an access to a property of it. */
	#superReference(isConstructor: boolean): Shape {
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
			this.#superCall(start, isDerived);
			return Shape.value;
		}
		if (!this.#at(Token.Dot) && !this.#at(Token.OpenBracket)) throw unexpected();
		if (!isOfClass && !isMember && !caller?.superProperty) throw unexpected();
		const { tokenStart: accessAt } = scanner;
		const at = writer.length;
		this.#receiver(start);
		const isNamed = this.#accept(Token.Dot);
		let readAt = start;
		let position = accessAt;
		if (isNamed) {
			const { token, name, tokenStart } = scanner;
			if (token === Token.PrivateName) throw this.#invalid("Unexpected private field");
			if (!isIdentifierOrKeyword(token)) throw this.#unexpected();
			writer.emit(HirOp.String, writer.name(name, tokenStart), tokenStart);
			position = tokenStart;
			this.#storeAt = tokenStart;
			scanner.scan();
		} else {
			scanner.scan();
			this.#enterNesting();
			readAt = this.#position(this.#expression());
			this.#depth--;
			this.#storeAt = scanner.tokenStart;
			this.#expect(Token.CloseBracket);
		}
		writer.emit(HirOp.SuperKey, 0, start);
		writer.emit(HirOp.GetElement, 0, position);
		this.#superAt = at;
		this.#dotAt = accessAt;
		this.#readAt = readAt;
		this.#start = start;
		this.#end = scanner.previousEnd;
		return isNamed ? Shape.special : Shape.element;
	}

	/** Takes the arguments of a `super` at `start` and calls it, for a constructor or an `eval`. */
	#superCall(start: number, isOfConstructor: boolean): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		this.#current.usesReceiver = true;
		writer.emit(HirOp.SuperTarget, 0, start);
		this.#enterNesting();
		writer.open(HirOp.Array, scanner.tokenStart);
		scanner.scan();
		while (!this.#at(Token.CloseParen)) {
			const isSpread = this.#accept(Token.DotDotDot);
			writer.open(isSpread ? HirOp.ArraySpread : HirOp.ArrayValue, scanner.tokenStart);
			this.#assignment();
			writer.close(HirOp.EndArrayValue, this.#start, Number(isSpread));
			if (!this.#accept(Token.Comma) && !this.#at(Token.CloseParen)) throw this.#unexpected();
		}
		scanner.scan();
		writer.close(HirOp.EndArray);
		this.#depth--;
		if (isOfConstructor) this.#use(HirOp.SuperCall, this.#thisName, start);
		else writer.emit(HirOp.InheritedSuperCall, 0, start);
		this.#start = start;
		this.#end = scanner.previousEnd;
	}

	/** The number of the private name at the current token, with its `#`. */
	#privateName(): number {
		const scanner = this.#scanner;
		const { text, flags, tokenStart, tokenEnd } = scanner;
		return this.#names.intern(
			(flags & TokenFlag.Escaped) === 0
				? text.slice(tokenStart, tokenEnd)
				: `#${scanner.identifierName()}`,
		);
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
		return this.#types === undefined || (!this.#at(Token.LessThan) && !this.#at(Token.Implements));
	}

	/** Takes the name of a class, which is strict code already. */
	#className(): number {
		const { token } = this.#scanner;
		if (isStrictReservedWord(token)) throw this.#invalid("Unexpected strict mode reserved word");
		const current = this.#current;
		const { strict } = current;
		current.strict = true;
		const name = this.#bindingName();
		current.strict = strict;
		return name;
	}

	#classDeclaration(): void {
		const scanner = this.#scanner;
		const { tokenStart: start } = scanner;
		this.#keyword();
		const { tokenStart, tokenEnd } = scanner;
		const name = this.#className();
		const slot = this.#declare(LocalKind.let, name, tokenStart, tokenEnd);
		this.#classDefinition(start, name, tokenStart);
		this.#initialize(slot, name, tokenStart);
	}

	#classExpression(): Shape {
		const scanner = this.#scanner;
		const { tokenStart: start } = scanner;
		this.#keyword();
		const { tokenStart } = scanner;
		const name = this.#atClassName() ? this.#className() : NO_NAME;
		this.#classDefinition(start, name, tokenStart);
		return Shape.value;
	}

	/** Takes a class that starts at `start` from after its name on, which its own code can use. */
	#classDefinition(start: number, name: number, nameStart: number): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const types = this.#types;
		const current = this.#current;
		const { strict } = current;
		const privateNames =
			(this.#privateNames ??= new PrivateNames(this.#names, this.#eval?.privateNames));
		current.strict = true;
		this.#enterNesting(FUNCTION_LEVELS);
		types?.typeParameters();
		let slot = UNRESOLVED;
		if (name !== NO_NAME) {
			binder.openScope(writer, start, ScopeKind.class);
			slot = this.#declareLocal(LocalKind.const, name, nameStart, nameStart);
		}
		const index = writer.length;
		writer.open(HirOp.Class, start);
		privateNames.open();
		const isDerived = this.#at(Token.Extends);
		if (isDerived) {
			this.#keyword();
			this.#assignment(ExpressionMode.heritage);
			types?.typeArguments();
			writer.emit(HirOp.Extends, 0, this.#start);
		}
		types?.tryImplements();
		const body = writer.length;
		writer.emit(HirOp.ClassBody, 0, scanner.tokenStart);
		this.#expect(Token.OpenBrace);
		privateNames.startElements();
		const open: WrittenClass = {
			start, index, isDerived, flags: 0, hasConstructor: false, marks: [binder.captures],
		};
		while (!this.#at(Token.CloseBrace))
			if (!this.#accept(Token.Semicolon)) this.#classElement(open);
		if (!open.hasConstructor) this.#implicitConstructor(open);
		writer.settle(body, open.flags | (privateNames.seesEval ? ClassFlag.containsDirectEval : 0));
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
		current.strict = strict;
		this.#depth -= FUNCTION_LEVELS;
		scanner.scan();
		this.#start = start;
		this.#end = scanner.previousEnd;
	}

	#classElement(open: WrittenClass): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const types = this.#types;
		const { tokenStart: written } = scanner;
		// Where it starts without the type syntax in front of it.
		let start = written;
		let isStatic = false;
		let isReadonly = false;
		let erased: typeof Token.Abstract | typeof Token.Declare | undefined;
		for (;;) {
			const modifier = types?.tryMemberModifier();
			if (modifier === Token.Readonly) isReadonly = true;
			else if (modifier === Token.Abstract || modifier === Token.Declare) erased = modifier;
			else if (modifier === undefined) {
				if (isStatic || !this.#atStatic()) break;
				isStatic = true;
				scanner.scan();
			}
			if (!isStatic) start = scanner.tokenStart;
		}
		types?.rejectRuntimeSyntax();
		if (erased !== undefined) {
			types!.eraseMember(written, erased, isReadonly);
			return;
		}
		if (types !== undefined && this.#at(Token.OpenBracket) && types.tryIndexSignature(written))
			return;
		if (isStatic && this.#at(Token.OpenBrace)) {
			this.#staticBlock(start);
			return;
		}
		if (types?.tryMemberOverload(written) === true) return;
		const mode = this.#objectFieldKind();

		const { token, tokenStart: keyStart, tokenEnd: keyEnd } = scanner;
		const isPrivate = token === Token.PrivateName;
		let key = NO_NAME;
		if (isPrivate) {
			key = this.#privateName();
			scanner.scan();
		} else if (token === Token.OpenBracket) this.#memberKey(open);
		else key = this.#objectKeyName();
		const { previousEnd } = scanner;
		types?.tryOptional();
		const isPlain = (mode & 7) === FieldKind.data;
		const isMethod = !isPlain || this.#at(Token.OpenParen) ||
			(types !== undefined && this.#at(Token.LessThan));
		let kind = isMethod && isPlain ? MemberKind.method : FIELD_MEMBERS[mode & 7]!;
		if (key !== NO_NAME) {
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
					isIdentifierOrKeyword(token) ? writer.name(key, keyStart) : writer.text(key, keyStart),
					keyStart,
				);
		}
		if (!isMethod) {
			this.#classField(open, start, isStatic, previousEnd);
			return;
		}
		this.#classMethod(open, start, mode, kind | (isStatic ? MemberFlag.static : 0));
		if (isPrivate && kind === MemberKind.method)
			this.#privateNames!.method(key, writer.length - 1);
	}

	/** Whether the current token says that an element is static, which can be the name of one too. */
	#atStatic(): boolean {
		const scanner = this.#scanner;
		if (!this.#at(Token.Static) || (scanner.flags & TokenFlag.Escaped) !== 0) return false;
		scanner.mark(this.#checkpoints);
		const next = scanner.scan();
		const isModifier =
			next === Token.OpenBrace || next === Token.Asterisk || startsMemberKey(next);
		scanner.rewind(this.#checkpoints);
		return isModifier;
	}

	/** Takes a computed key, which the class needs before it can have any function. */
	#memberKey(open: WrittenClass): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const privateNames = this.#privateNames!;
		const { captures } = binder;
		const { count } = privateNames;
		scanner.scan();
		writer.open(HirOp.MemberKey, scanner.tokenStart);
		this.#assignment();
		writer.close(HirOp.EndMemberKey, this.#start);
		this.#expect(Token.CloseBracket);
		binder.ahead(captures, open.index, open.start);
		if (binder.captures !== captures) open.marks.push(captures, binder.captures);
		if (privateNames.count !== count) open.flags |= ClassFlag.privateInKey;
	}

	/** Takes a method from its parameters on. `mode` is that of `#objectFieldKind`. */
	#classMethod(open: WrittenClass, start: number, mode: number, member: number): void {
		this.#types?.typeParameters();
		const { tokenStart: at } = this.#scanner;
		const kind = mode >>> 3;
		const isConstructor = member === MemberKind.constructor;
		const classFlags = isConstructor && open.isDerived ? BodyFlag.derivedConstructor : 0;
		const role = isConstructor ? Role.constructor : Role.member;
		const flags = kind | classFlags | (isConstructor ? 0 : BodyFlag.method);
		let written = this.#reuse(this.#emptyName, at, role, flags);
		if (written === undefined) {
			this.#openFunction(this.#emptyName, at, false, true, kind);
			const method = this.#current;
			method.isMember = true;
			method.isConstructor = isConstructor;
			method.isMethod = !isConstructor;
			method.classFlags = classFlags;
			written = this.#restOfFunction(at, NO_NAME);
		}
		this.#checkAccessor(written, mode, at);
		this.#member(open, written, at, member, start);
	}

	/** Has the class make the function that closed last, once it has all of its keys. */
	#member(open: WrittenClass, written: FunctionHir, at: number, member: number, start: number): void {
		const binder = this.#binder;
		const { captures } = binder;
		this.#closure(written, at);
		binder.ahead(captures, open.index, open.start);
		this.#writer.emit(HirOp.Member, member, start);
	}

	#implicitConstructor(open: WrittenClass): void {
		const { start, isDerived } = open;
		// It has no tokens to skip, but it can turn out to be the one of before.
		this.#reuse(this.#emptyName, start, Role.constructor, 0);
		this.#openFunction(this.#emptyName, start, false, true);
		this.#current.entry = start;
		this.#current.classFlags =
			BodyFlag.implicitConstructor | (isDerived ? BodyFlag.derivedConstructor : 0);
		const written = this.#closeFunction(0, start + 1);
		this.#member(open, written, start, MemberKind.constructor, start);
	}

	/** Takes a field from after its name on, which ends at `nameEnd`. */
	#classField(open: WrittenClass, start: number, isStatic: boolean, nameEnd: number): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const current = this.#current;
		const types = this.#types;
		types?.tryDefiniteAssignment();
		const { tokenStart: annotationAt } = scanner;
		// Without its type, a field that is spelled like a modifier would be one of the next member.
		const isModifier = types !== undefined && this.#at(Token.Colon) &&
			/(?<![\p{ID_Continue}$])(?:get|set|static)$/u.test(
				scanner.text.slice(Math.max(start, nameEnd - "$static".length), nameEnd),
			);
		types?.annotation(isModifier ? "field" : "type");
		const hasValue = this.#accept(Token.Equals);
		const { tokenStart: valueStart } = scanner;
		const endField = () => {
			if (!this.#endsStatement()) throw this.#unexpected();
			if (this.#accept(Token.Semicolon)) return scanner.previousEnd;
			const { previousEnd: end } = scanner;
			if (hasValue) return this.#typeEdits?.endWithout(scanner.text, end) ?? end;
			// There a semicolon takes the place of the annotation.
			return isModifier && !this.#at(Token.CloseBrace) ? annotationAt + 1 : nameEnd;
		};
		if (isStatic) {
			const { initializer } = current;
			current.initializer = Initializer.staticField;
			writer.open(HirOp.Static, start);
			if (hasValue) this.#assignment();
			else writer.emit(HirOp.Undefined, 0, start);
			current.initializer = initializer;
			writer.close(HirOp.EndStaticField, endField());
			return;
		}
		if (!hasValue) {
			writer.emit(HirOp.Field, endField() - start, start);
			return;
		}
		// Only its end tells whether it is the one of before.
		this.#reuse(this.#emptyName, valueStart, Role.field, 0);
		this.#openFunction(this.#emptyName, valueStart, false, true);
		const value = this.#current;
		value.classFlags = BodyFlag.fieldInitializer;
		value.initializer = Initializer.field;
		value.entry = valueStart;
		this.#assignment();
		value.writer.emit(HirOp.FieldValue, 0, this.#start);
		const written = this.#closeFunction(0, endField());
		// The control looks for these in all that a function has around it.
		if ((written.body[Header.flags]! & BodyFlag.readsInvocation) !== 0)
			current.readsInvocation = true;
		this.#member(open, written, valueStart, MemberKind.field, start);
	}

	/** Takes a static block, whose names are its own though it runs with the code around the class. */
	#staticBlock(start: number): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const binder = this.#binder;
		const current = this.#current;
		const { initializer, targets, labels } = current;
		const shared = this.#shared;
		const completes = this.#completes;
		current.classFlags |= BodyFlag.staticBlocks;
		current.initializer = Initializer.staticBlock;
		current.targets = [];
		current.labels = new Map<number, number>();
		this.#shared = undefined;
		this.#completes = false;
		this.#enterNesting();
		writer.open(HirOp.Static, start);
		binder.openStaticBlock(writer, start);
		scanner.scan();
		this.#list();
		binder.closeStaticBlock(writer);
		const { tokenEnd } = scanner;
		scanner.scan();
		writer.close(HirOp.EndStaticBlock, tokenEnd);
		this.#depth--;
		this.#shared = shared;
		this.#completes = completes;
		current.initializer = initializer;
		current.targets = targets;
		current.labels = labels;
	}

	#objectKeyName(): number {
		const scanner = this.#scanner;
		let name = scanner.name;
		if (scanner.token === Token.StringLiteral) {
			this.#rejectOctal();
			name = this.#names.intern(scanner.stringValue());
		} else if (scanner.token === Token.NumericLiteral) {
			this.#rejectOctal();
			name = this.#names.intern(String(scanner.numberValue()));
		} else if (scanner.token === Token.BigIntLiteral) {
			name = this.#names.intern(scanner.bigIntValue().toString());
		} else if (!isIdentifierOrKeyword(scanner.token)) throw this.#unexpected();
		scanner.scan();
		return name;
	}

	#objectMethod(mode: number): void {
		const { tokenStart: start } = this.#scanner;
		this.#enterNesting(FUNCTION_LEVELS);
		const flags = mode >>> 3;
		let written = this.#reuse(this.#emptyName, start, Role.method, flags | BodyFlag.method);
		if (written === undefined) {
			this.#openFunction(this.#emptyName, start, false, undefined, flags);
			this.#current.isMethod = true;
			this.#current.isMember = true;
			written = this.#restOfFunction(start, NO_NAME);
		}
		this.#checkAccessor(written, mode, start);
		this.#closure(written, start);
		this.#depth -= FUNCTION_LEVELS;
	}

	/** Checks the parameters of a function from `start` that `mode` can say to be an accessor. */
	#checkAccessor({ body }: FunctionHir, mode: number, start: number): void {
		const kind = mode & 7;
		if (kind !== FieldKind.getter && kind !== FieldKind.setter) return;
		const flags = body[Header.flags]!;
		const parameters = (flags & BodyFlag.parameterPatterns) === 0
			? body[Header.parameters]!
			: patternedFormals(new BodyReader(body, this.#names)).positions.length;
		if (kind === FieldKind.getter && parameters !== 0)
			throw new Rejection("syntax", "Getter must not have any formal parameters.", start, start + 1);
		if (kind === FieldKind.setter && parameters !== 1)
			throw new Rejection("syntax", "Setter must have exactly one formal parameter.", start, start + 1);
		if (kind === FieldKind.setter && (flags & BodyFlag.restParameter) !== 0)
			throw new Rejection("syntax", "A setter cannot have a rest parameter", start, start + 1);
	}

	#endObjectField(position: number, kind: number): void {
		this.#writer.close(HirOp.EndObjectField, position, kind & 7);
		if (!this.#accept(Token.Comma) && !this.#at(Token.CloseBrace)) throw this.#unexpected();
	}

	/** Most heads are only names, so they don't need a balanced scan. */
	#startsArrow(): boolean {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.scan();
		while (this.#isIdentifier() && scanner.scan() === Token.Comma) scanner.scan();
		const cover = this.#at(Token.Equals) || this.#at(Token.DotDotDot) || this.#atPattern();
		const isHead = this.#accept(Token.CloseParen) && this.#atArrow();
		scanner.rewind(this.#checkpoints);
		return isHead || (cover &&
			(this.#mayHaveArrow ??= scanner.text.includes("=>")) &&
			(this.#patternProbe ??= new PatternProbe()).arrow(scanner, this.#checkpoints));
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
		if (this.#depth <= MAX_NESTING) return;
		const { tokenStart, tokenEnd } = this.#scanner;
		throw new Rejection(
			"limit",
			`Code can be nested at most ${MAX_NESTING} deep`,
			tokenStart,
			tokenEnd,
		);
	}

	/** Emits the literal at the current token, whose value is `text`. */
	#text(op: HirOp, text: string): void {
		const { tokenStart } = this.#scanner;
		const name = this.#writer.text(this.#names.intern(text), tokenStart);
		this.#writer.emit(op, name, tokenStart);
	}

	#identifier(canBeArrow: boolean, conditionalArm = false): Shape {
		const scanner = this.#scanner;
		const { token, name, tokenStart, tokenEnd } = scanner;
		const escaped = (scanner.flags & TokenFlag.Escaped) !== 0;
		const isAsync = token === Token.Async && !escaped;
		scanner.scan();
		this.#end = scanner.previousEnd;
		if (isAsync && canBeArrow && !scanner.hasPrecedingLineBreak()) {
			if (this.#isIdentifier() && this.#isBeforeArrow()) return this.#asyncArrow(tokenStart);
			const isHead = this.#at(Token.OpenParen) || this.#at(Token.LessThan);
			if (isHead && (this.#types?.looksLikeArrow(conditionalArm) ?? this.#startsArrow()))
				return this.#arrow(tokenStart, undefined, NO_NAME, 0, tokenStart, BodyFlag.async);
		}
		if (canBeArrow && this.#atArrow())
			return this.#arrow(tokenStart, token, name, tokenEnd);
		this.#name = name;
		this.#escapedName = escaped;
		this.#use(HirOp.ReadBinding, name, tokenStart);
		return Shape.name;
	}

	/** Takes an async arrow function from `start` whose only parameter, without parentheses, is next. */
	#asyncArrow(start: number): Shape {
		const { token, name, tokenStart, tokenEnd } = this.#scanner;
		if (token === Token.Await) throw this.#unexpected();
		this.#scanner.scan();
		return this.#arrow(start, token, name, tokenEnd, tokenStart, BodyFlag.async);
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
			name === this.#argumentsName &&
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
		return isStrictReservedWord(token) && !this.#strict &&
			!(token === Token.Yield && this.#isIn(BodyFlag.generator));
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
