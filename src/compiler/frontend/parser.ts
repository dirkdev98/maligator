import { Binder, CONFLICT, UNRESOLVED } from "./binder.ts";
import { Checkpoints } from "./columns.ts";
import { BodyFlag, HirOp, LocalKind, MAX_OPERAND } from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";
import { Scanner } from "./scanner.ts";
import {
	isContextualKeyword,
	isIdentifierOrKeyword,
	isReservedWord,
	isStrictReservedWord,
	Token,
	TokenFlag,
	wordToken,
} from "./tokens.ts";
import { BodyWriter, limit } from "./writer.ts";

export interface ParseOptions {
	readonly goal: "module" | "script";
	/** Whether a script is strict without saying so. A module always is. */
	readonly strict?: boolean;
	/**
	 * The table to take names from and to add them to. With the one of an earlier version of
	 * the source, a function that didn't change has an equal body.
	 */
	readonly names?: NameTable;
}

export interface ParsedFunction {
	/** The offset in the source that the positions of `body` count from. */
	readonly start: number;
	readonly body: SealedBody;
}

export interface ParsedProgram {
	/** The table that the bodies are attached to. */
	readonly names: NameTable;
	/** The function declarations, in source order. */
	readonly functions: ReadonlyArray<ParsedFunction>;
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
		return new Parser(text, options).program();
	} catch (error) {
		if (error instanceof Rejection) return error;
		throw error;
	}
}

/**
 * What an expression is besides a value, in parentheses or not. All but `value` say that its
 * last operation is the one that the source around it may have to change.
 */
const Shape = {
	value: 0,
	/** A name, which `#name` still holds. */
	name: 1,
	/** `object.name`. */
	named: 2,
	/** `object[key]`. */
	element: 3,
	call: 4,
} as const;
type Shape = (typeof Shape)[keyof typeof Shape];

/**
 * How deep blocks, expressions and arguments can nest. A level is a few calls that take up to
 * 1 KB of stack until V8 optimizes them, so this is about half of the 984 KB that Node has by
 * default. The rest is for the caller.
 */
export const MAX_NESTING = 500;

/** Operators by how tightly they bind. */
const Precedence = {
	/** Not of an operator: everything that waits for its last operand has it. */
	none: 0,
	assignment: 1,
	bitOr: 2,
	bitXor: 3,
	bitAnd: 4,
	equality: 5,
	relational: 6,
	shift: 7,
	additive: 8,
	multiplicative: 9,
	exponent: 10,
	unary: 11,
} as const;

const TOKEN_KINDS = 256;
const PRECEDENCE = new Uint8Array(TOKEN_KINDS);
/** The operation of each binary operator, and of each assignment that computes its value. */
const BINARY = new Array<HirOp | undefined>(TOKEN_KINDS).fill(undefined);
for (const [token, precedence, op] of [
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
] as const)
	BINARY[token] = op;

/** The operation of each unary operator that is one operation on the value of its operand. */
const UNARY: ReadonlyMap<Token, HirOp> = new Map<Token, HirOp>([
	[Token.Minus, HirOp.Neg],
	[Token.Plus, HirOp.ToNumber],
	[Token.Exclamation, HirOp.Not],
	[Token.Tilde, HirOp.BitNot],
	[Token.Typeof, HirOp.TypeOf],
	[Token.Void, HirOp.Void],
]);

/** Syntax that starts with these tokens is valid JavaScript without HIR. */
const UNSUPPORTED_STATEMENTS: ReadonlyMap<Token, string> = new Map<Token, string>([
	[Token.Class, "A class"],
	[Token.Function, "A nested function"],
	[Token.If, "A branch"],
	[Token.Switch, "A branch"],
	[Token.For, "A loop"],
	[Token.While, "A loop"],
	[Token.Do, "A loop"],
	[Token.Break, "A jump"],
	[Token.Continue, "A jump"],
	[Token.Try, "An exception handler"],
	[Token.Throw, "A throw"],
	[Token.With, "A `with` statement"],
	[Token.Debugger, "A debugger statement"],
]);
const UNSUPPORTED_OPERANDS: ReadonlyMap<Token, string> = new Map<Token, string>([
	[Token.OpenBrace, "An object literal"],
	[Token.OpenBracket, "An array literal"],
	[Token.Function, "A nested function"],
	[Token.Class, "A class"],
	[Token.This, "`this`"],
	[Token.Import, "An import"],
	[Token.Slash, "A regular expression"],
	[Token.SlashEquals, "A regular expression"],
	[Token.NoSubstitutionTemplate, "A template"],
	[Token.TemplateHead, "A template"],
	[Token.PrivateName, "A private name"],
]);
/** What continues any operand. */
const UNSUPPORTED_SUFFIXES: ReadonlyMap<Token, string> = new Map<Token, string>([
	[Token.QuestionDot, "Optional chaining"],
	[Token.NoSubstitutionTemplate, "A tagged template"],
	[Token.TemplateHead, "A tagged template"],
]);
/** What continues any expression that isn't an operand of a binary operator. */
const UNSUPPORTED_OPERATORS: ReadonlyMap<Token, string> = new Map<Token, string>([
	[Token.Question, "A branch"],
	[Token.AmpersandAmpersand, "A branch"],
	[Token.BarBar, "A branch"],
	[Token.QuestionQuestion, "A branch"],
]);

const RESTRICTED = "Unexpected eval or arguments in strict mode";
const INVALID_ASSIGNMENT = "Invalid left-hand side in assignment";

/**
 * A recursive descent over the tokens that emits each operation as soon as its operands are
 * read. It decides by the current token, and goes back from a look at the next one only where
 * the grammar needs that.
 */
class Parser {
	readonly #scanner: Scanner;
	readonly #names: NameTable;
	readonly #binder = new Binder();
	readonly #writer: BodyWriter;
	readonly #checkpoints = new Checkpoints();
	/**
	 * Per operator that still waits for its last operand: precedence, token and position. For
	 * an assignment, what it stores to comes before that: the operation that stores, the name
	 * or operand of that, and where V8 reads the target.
	 */
	readonly #waiting: Array<number> = [];
	/** How much of what can nest is around the current token. */
	#depth = 0;

	// What there is to know of the expression that ended last, besides its shape.
	/** Where it starts, without parentheses around all of it. */
	#start = 0;
	/** The name that was read last, by its number in the table. */
	#name = 0;
	/** After a property access: where V8 reads the property to update it. */
	#readAt = 0;
	/** After a property access: where V8 stores a prefix update of it. */
	#storeAt = 0;

	/** Where the entry of the function is, which starts out as its first statement. */
	#entry = 0;
	readonly #functions: Array<ParsedFunction> = [];
	readonly #module: boolean;
	#strict: boolean;
	/**
	 * In a sloppy function: the first thing in it that strict code doesn't allow, which its
	 * own "use strict" turns into an error afterwards.
	 */
	#sloppyOnly: Rejection | undefined;
	/**
	 * The first name that no function around its use declares. Such a name is no reason to stop,
	 * as an error further on still makes the source invalid.
	 */
	#outsideName: Rejection | undefined;

	constructor(
		text: string,
		{ goal, strict = false, names = new NameTable() }: ParseOptions,
	) {
		this.#names = names;
		this.#writer = new BodyWriter(names);
		this.#module = goal === "module";
		this.#strict = this.#module || strict;
		this.#scanner = new Scanner(text, {
			module: this.#module,
			names,
			onError: (message, start, end) => {
				throw new Rejection("syntax", message, start, end);
			},
		});
	}

	program(): ParsedProgram {
		this.#scanner.scan();
		this.#binder.openScope(0);
		while (!this.#at(Token.EndOfFile)) {
			if (!this.#at(Token.Function))
				throw this.#unsupported("Top-level code besides function declarations");
			this.#function();
		}
		this.#binder.closeScope(this.#writer);
		if (this.#outsideName) throw this.#outsideName;
		return { names: this.#names, functions: this.#functions };
	}

	#function(): void {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		const strictAround = this.#strict;
		this.#sloppyOnly = undefined;
		this.#keyword();
		if (this.#at(Token.Asterisk)) throw this.#unsupported("A generator");
		const nameStart = scanner.tokenStart;
		const nameEnd = scanner.tokenEnd;
		const name = this.#bindingName();
		// Functions at the top level of a script may repeat a name, as `var` may.
		if (this.#binder.declare(name, this.#functions.length) && this.#module)
			throw this.#redeclared(name, nameStart, nameEnd);

		this.#writer.begin(name, start);
		this.#binder.openScope(start);
		const parametersStart = scanner.tokenStart;
		const parameters = this.#parameters();
		this.#expect(Token.OpenBrace);
		// Where V8 reports it: at the first statement, or at the parameters without one.
		this.#entry = this.#at(Token.CloseBrace) ? parametersStart : scanner.tokenStart;
		this.#directives();
		while (!this.#at(Token.CloseBrace)) this.#statement();
		const end = scanner.tokenEnd;
		const outside = this.#binder.closeFunction(this.#writer);
		if (outside !== undefined) this.#outsideName ??= this.#outside(outside);
		const body = this.#writer.seal({
			flags: this.#strict ? BodyFlag.strict : 0,
			parameters,
			entry: this.#entry,
			end,
		});
		this.#functions.push({ start, body });
		this.#strict = strictAround;
		scanner.scan();
	}

	/** Its own method because a closure costs every call of the function around it a context. */
	#outside(position: number): Rejection {
		return this.#atWord(position, (start, end) =>
			this.#unsupported("A name from outside the function", start, end),
		);
	}

	/** Declares the parameters, from `(` to `)`, and returns how many there are. */
	#parameters(): number {
		const scanner = this.#scanner;
		let count = 0;
		this.#expect(Token.OpenParen);
		while (!this.#at(Token.CloseParen)) {
			if (this.#at(Token.DotDotDot)) throw this.#unsupported("A rest parameter");
			if (this.#at(Token.OpenBrace) || this.#at(Token.OpenBracket))
				throw this.#unsupported("Destructuring");
			const start = scanner.tokenStart;
			const end = scanner.tokenEnd;
			const name = this.#bindingName();
			if (this.#at(Token.Equals)) throw this.#unsupported("A default value");
			const slot = this.#writer.local(name, LocalKind.variable, start);
			if (this.#binder.declare(name, slot, start))
				this.#rejectStrict(
					"Duplicate parameter name not allowed in this context",
					start,
					end,
				);
			count++;
			if (!this.#accept(Token.Comma)) break;
		}
		this.#expect(Token.CloseParen);
		return count;
	}

	/** Takes the name that a declaration binds. */
	#bindingName(): number {
		const { token, name, tokenStart, tokenEnd } = this.#scanner;
		if (!this.#isIdentifier()) throw this.#unexpected();
		if (isStrictReservedWord(token))
			this.#rejectStrict("Unexpected strict mode reserved word", tokenStart, tokenEnd);
		if (this.#isRestricted(name)) this.#rejectStrict(RESTRICTED, tokenStart, tokenEnd);
		this.#scanner.scan();
		return name;
	}

	/** Whether strict code can't declare or assign `name`. */
	#isRestricted(name: number): boolean {
		const text = this.#names.text(name);
		return text === "eval" || text === "arguments";
	}

	#directives(): void {
		while (this.#at(Token.StringLiteral) && this.#directive());
		if (this.#strict && this.#sloppyOnly) throw this.#sloppyOnly;
	}

	/** Takes a statement that starts with a string. Returns whether it is a directive. */
	#directive(): boolean {
		const { text, tokenStart, tokenEnd } = this.#scanner;
		const before = this.#writer.length;
		this.#statement();
		// A string alone is two operations: its value and the end of the statement.
		if (this.#writer.length - before !== 2) return false;
		if (text.slice(tokenStart + 1, tokenEnd - 1) === "use strict") this.#strict = true;
		return true;
	}

	#statement(): void {
		const scanner = this.#scanner;
		const start = scanner.tokenStart;
		switch (scanner.token) {
			case Token.OpenBrace:
				this.#block();
				return;
			case Token.Semicolon:
				scanner.scan();
				return;
			case Token.Var:
				this.#declarations(LocalKind.variable);
				return;
			case Token.Const:
				this.#declarations(LocalKind.const);
				return;
			case Token.Let:
			case Token.Using:
				if (!this.#startsDeclaration()) break;
				if (this.#at(Token.Using)) throw this.#unsupported("A `using` declaration");
				this.#declarations(LocalKind.let);
				return;
			case Token.Return:
				this.#keyword();
				if (this.#endsStatement()) this.#writer.emit(HirOp.Undefined, 0, start);
				else this.#expression();
				this.#semicolon();
				this.#writer.emit(HirOp.Return, 0, start);
				return;
		}
		this.#rejectUnsupported(UNSUPPORTED_STATEMENTS);
		const isWord = isIdentifierOrKeyword(scanner.token);
		const shape = this.#expression();
		if (isWord && shape === Shape.name && this.#at(Token.Colon))
			throw this.#unsupported("A label");
		this.#semicolon();
		this.#writer.emit(HirOp.Drop, 0, start);
	}

	#block(): void {
		this.#enterNesting();
		this.#binder.openScope(this.#scanner.tokenStart);
		this.#scanner.scan();
		while (!this.#at(Token.CloseBrace)) this.#statement();
		this.#binder.closeScope(this.#writer);
		this.#scanner.scan();
		this.#depth--;
	}

	#declarations(kind: LocalKind): void {
		const scanner = this.#scanner;
		const writer = this.#writer;
		const statement = scanner.tokenStart;
		this.#keyword();
		do {
			if (this.#at(Token.OpenBrace) || this.#at(Token.OpenBracket))
				throw this.#unsupported("Destructuring");
			const start = scanner.tokenStart;
			const end = scanner.tokenEnd;
			if (kind !== LocalKind.variable && this.#at(Token.Let))
				throw this.#invalid("let is disallowed as a lexically bound name");
			const name = this.#bindingName();
			if (this.#names.text(name) === "arguments")
				throw this.#unsupported("A binding called `arguments`", start, end);
			const slot = this.#declare(kind, name, start, end);
			let entry = start;
			if (this.#accept(Token.Equals)) {
				this.#assignment();
				entry = this.#start;
				writer.emit(HirOp.InitializeBinding, slot, start);
			} else if (kind === LocalKind.const) {
				throw this.#invalid("Missing initializer in const declaration");
			} else if (kind === LocalKind.let) {
				writer.emit(HirOp.Undefined, 0, start);
				writer.emit(HirOp.InitializeBinding, slot, start);
			}
			// Where V8 reports the entry if a declaration comes first.
			if (this.#entry === statement) this.#entry = entry;
		} while (this.#accept(Token.Comma));
		this.#semicolon();
	}

	/** Declares `name`, which is from `start` to `end`, and returns its slot. */
	#declare(kind: LocalKind, name: number, start: number, end: number): number {
		const binder = this.#binder;
		if (kind !== LocalKind.variable) {
			const slot = this.#writer.local(name, kind, start);
			if (binder.declare(name, slot)) throw this.#redeclared(name, start, end);
			return slot;
		}
		const known = binder.variable(name, start);
		if (known === CONFLICT) throw this.#redeclared(name, start, end);
		if (known !== UNRESOLVED) return known;
		const slot = this.#writer.local(name, kind, start);
		binder.declareVariable(name, slot, start);
		return slot;
	}

	/**
	 * Whether the current token is a `let` or `using` that starts a declaration. Where either
	 * can be a name as well, what follows decides: `let` always binds a word or a pattern, on
	 * this line or the next, and `using` only a word on the same line.
	 */
	#startsDeclaration(): boolean {
		const scanner = this.#scanner;
		const isLet = this.#at(Token.Let);
		if (!isLet && !this.#at(Token.Using)) return false;
		if (scanner.flags & TokenFlag.Escaped) return false;
		scanner.mark(this.#checkpoints);
		const next = scanner.scan();
		const isWord = isIdentifierOrKeyword(next) && !isReservedWord(next);
		const starts = isLet
			? isWord || next === Token.OpenBracket || next === Token.OpenBrace
			: isWord && !scanner.hasPrecedingLineBreak();
		scanner.rewind(this.#checkpoints);
		return starts;
	}

	#expression(): Shape {
		const shape = this.#assignment();
		if (this.#at(Token.Comma)) throw this.#unsupported("A comma operator");
		return shape;
	}

	/**
	 * Takes operands with the unary, binary and assignment operators between them. An operator
	 * waits on a stack until its last operand is complete, so a long chain needs no calls
	 * inside calls.
	 */
	#assignment(): Shape {
		const scanner = this.#scanner;
		const waiting = this.#waiting;
		const outer = waiting.length;
		const first = scanner.tokenStart;
		for (;;) {
			while (this.#atUnary()) {
				waiting.push(Precedence.unary, scanner.token, scanner.tokenStart);
				this.#keyword();
			}
			let { tokenStart: start } = scanner;
			const { tokenEnd: end } = scanner;
			let shape = this.#operand();
			// The scanner leaves `>` alone, as it can't tell the end of type arguments.
			if (this.#at(Token.GreaterThan)) scanner.rescanGreaterThan();
			const { token, tokenStart } = scanner;
			const precedence = PRECEDENCE[token]!;
			// What waits is complete unless this operator binds tighter. Powers and assignments
			// group to the right.
			const groupsRight =
				precedence === Precedence.exponent || precedence === Precedence.assignment;
			const complete = groupsRight ? precedence + 1 : precedence;
			while (waiting.length > outer && waiting.at(-3)! >= complete) {
				const position = waiting.pop()!;
				const operator = waiting.pop() as Token;
				const waited = waiting.pop();
				if (waited === Precedence.unary) {
					this.#unary(operator, position, shape, start, end);
					if (token === Token.AsteriskAsterisk && !isUpdate(operator))
						throw this.#invalid(
							"Unary operator used immediately before exponentiation expression. Parenthesis must be used to disambiguate operator precedence",
						);
					start = position;
				} else if (waited === Precedence.assignment) this.#store(operator, position);
				else this.#writer.emit(BINARY[operator]!, 0, position);
				shape = Shape.value;
				// The last one is around all of the expression.
				this.#start = first;
			}
			if (precedence === Precedence.none) {
				this.#rejectUnsupported(UNSUPPORTED_OPERATORS);
				return shape;
			}
			if (precedence === Precedence.assignment) this.#target(shape, start);
			this.#keyword();
			waiting.push(precedence, token, tokenStart);
		}
	}

	#atUnary(): boolean {
		const { token } = this.#scanner;
		return UNARY.has(token) || token === Token.Delete || isUpdate(token);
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
			if (shape === Shape.value)
				throw new Rejection(
					"syntax",
					"Invalid left-hand side expression in prefix operation",
					start,
					end,
				);
			this.#update(operator, shape, position, true, position);
		} else if (operator !== Token.Delete) writer.emit(UNARY.get(operator)!, 0, position);
		else if (shape === Shape.name) {
			if (this.#strict)
				throw new Rejection(
					"syntax",
					"Delete of an unqualified identifier in strict mode.",
					start,
					end,
				);
			writer.flip(HirOp.DeleteBinding, position);
		} else if (shape === Shape.named) {
			writer.flip(HirOp.String, this.#lastPosition());
			writer.emit(HirOp.DeleteProperty, 0, position);
		} else if (shape === Shape.element) writer.flip(HirOp.DeleteProperty, position);
		else writer.emit(HirOp.DeleteValue, 0, position);
	}

	/**
	 * Makes the operand just read what the assignment operator at the current token stores to.
	 * The operand has `shape` and starts at `start`, with parentheses around it.
	 */
	#target(shape: Shape, start: number): void {
		const writer = this.#writer;
		const waiting = this.#waiting;
		const { token } = this.#scanner;
		const isLogical = token >= Token.AmpersandAmpersandEquals;
		if (shape === Shape.value || (shape === Shape.call && isLogical))
			throw this.#invalid(INVALID_ASSIGNMENT);
		this.#checkTarget(shape, INVALID_ASSIGNMENT);
		if (isLogical) throw this.#unsupported("A logical assignment");
		const isRead = token !== Token.Equals;
		if (shape === Shape.name) {
			if (!isRead) {
				const operand = writer.takeBack();
				this.#binder.withdraw(this.#name, writer.length, operand);
			}
			waiting.push(HirOp.WriteBinding, this.#name, start);
		} else if (shape === Shape.named) {
			writer.flip(
				isRead ? HirOp.PeekNamed : HirOp.NamedTarget,
				isRead ? this.#readAt : this.#lastPosition(),
			);
			waiting.push(HirOp.SetNamed, writer.operand(writer.length - 1), this.#readAt);
		} else {
			if (isRead) writer.flip(HirOp.PeekElement, this.#readAt);
			else writer.takeBack();
			waiting.push(HirOp.SetElement, 0, this.#readAt);
		}
	}

	/** Ends the assignment by `operator` at `position`, whose target `#target` left waiting. */
	#store(operator: Token, position: number): void {
		const writer = this.#writer;
		const readAt = this.#waiting.pop()!;
		const operand = this.#waiting.pop()!;
		const op = this.#waiting.pop() as HirOp;
		const compute = BINARY[operator];
		if (compute !== undefined) writer.emit(compute, 0, readAt);
		if (op === HirOp.WriteBinding) this.#use(op, operand, readAt);
		else writer.emit(op, operand, position);
	}

	/** Rejects a target of `shape` that can't be assigned, `message` saying why. */
	#checkTarget(shape: Shape, message: string): void {
		if (shape === Shape.name && this.#strict && this.#isRestricted(this.#name))
			throw this.#atWord(
				this.#lastPosition(),
				(start, end) => new Rejection("syntax", RESTRICTED, start, end),
			);
		if (shape !== Shape.call) return;
		if (this.#strict) throw this.#invalid(message);
		// For compatibility with the web that is an error of the program when it runs.
		throw this.#unsupported("A call as the target of an assignment");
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
		this.#checkTarget(
			shape,
			`Invalid left-hand side expression in ${isPrefix ? "prefix" : "postfix"} operation`,
		);
		const update = isPrefix ? HirOp.PrefixUpdate : HirOp.PostfixUpdate;
		const isIncrement = operator === Token.PlusPlus ? 1 : 0;
		if (shape === Shape.name) {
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
			writer.flip(HirOp.PeekElement, this.#readAt);
			writer.emit(update, isIncrement, this.#readAt);
			writer.emit(isPrefix ? HirOp.SetElement : HirOp.UpdateElement, 0, storeAt);
		}
	}

	#operand(): Shape {
		const scanner = this.#scanner;
		const { tokenStart: start } = scanner;
		const shape = this.#suffixes(this.#primary(), start, true);
		const { token, tokenStart } = scanner;
		if (!isUpdate(token) || scanner.hasPrecedingLineBreak()) return shape;
		if (shape === Shape.value)
			throw this.#invalid("Invalid left-hand side expression in postfix operation");
		this.#update(token, shape, start, false, tokenStart);
		scanner.scan();
		this.#start = start;
		return Shape.value;
	}

	/**
	 * Takes the property accesses and calls that follow the operand of `shape` which starts at
	 * `start`. The first arguments after a constructor are not a call of it.
	 */
	#suffixes(shape: Shape, start: number, hasCalls: boolean): Shape {
		const scanner = this.#scanner;
		const writer = this.#writer;
		for (;;) {
			const { token, tokenStart } = scanner;
			if (token === Token.Dot) {
				const readAt = this.#position(shape);
				scanner.scan();
				const { name, tokenStart: nameStart } = scanner;
				if (this.#at(Token.PrivateName)) throw this.#unsupported("A private name");
				if (!isIdentifierOrKeyword(scanner.token)) throw this.#unexpected();
				writer.emit(HirOp.GetNamed, writer.name(name, nameStart), nameStart);
				scanner.scan();
				this.#readAt = readAt;
				this.#storeAt = nameStart;
				shape = Shape.named;
			} else if (token === Token.OpenBracket) {
				this.#enterNesting();
				scanner.scan();
				const key = this.#expression();
				this.#readAt = this.#position(key);
				this.#storeAt = scanner.tokenStart;
				this.#expect(Token.CloseBracket);
				this.#depth--;
				writer.emit(HirOp.GetElement, 0, tokenStart);
				shape = Shape.element;
			} else if (token === Token.OpenParen && hasCalls) {
				this.#call(shape);
				shape = Shape.call;
			} else {
				this.#rejectUnsupported(UNSUPPORTED_SUFFIXES);
				return shape;
			}
			this.#start = start;
		}
	}

	/** Where V8 has the value of the expression just read: an access or call at its name. */
	#position(shape: Shape): number {
		return shape === Shape.value ? this.#start : this.#lastPosition();
	}

	#lastPosition(): number {
		return this.#writer.position(this.#writer.length - 1);
	}

	/** Takes the arguments at the current token, for a call of the expression just read. */
	#call(shape: Shape): void {
		const writer = this.#writer;
		const isNamed = shape === Shape.name || shape === Shape.named;
		const position = isNamed ? this.#lastPosition() : this.#scanner.tokenStart;
		const isMethod = shape === Shape.named || shape === Shape.element;
		let isAsync = false;
		if (shape === Shape.named) writer.flip(HirOp.PeekNamed, position);
		else if (shape === Shape.element)
			writer.flip(HirOp.ElementMethod, this.#lastPosition());
		else if (shape === Shape.name) {
			// It could be the built-in one, which sees every scope around the call.
			if (this.#names.text(this.#name) === "eval")
				throw this.#unsupported("A call of `eval`");
			isAsync = wordToken(this.#name) === Token.Async;
		}
		const count = this.#arguments();
		if (isAsync) this.#rejectArrow();
		writer.emit(isMethod ? HirOp.CallMethod : HirOp.Call, count, position);
	}

	/** Takes arguments, from `(` to `)`, and returns how many there are. */
	#arguments(): number {
		const { tokenStart } = this.#scanner;
		this.#enterNesting();
		this.#scanner.scan();
		let count = 0;
		while (!this.#at(Token.CloseParen)) {
			if (this.#at(Token.DotDotDot)) throw this.#unsupported("A spread argument");
			this.#assignment();
			limit(++count, "arguments in a call", tokenStart);
			if (!this.#accept(Token.Comma)) break;
		}
		this.#expect(Token.CloseParen);
		this.#depth--;
		return count;
	}

	#construction(): Shape {
		const scanner = this.#scanner;
		const { tokenStart: position } = scanner;
		this.#enterNesting();
		this.#keyword();
		if (this.#at(Token.Dot)) throw this.#unsupported("`new.target`");
		const { tokenStart: start } = scanner;
		this.#suffixes(this.#primary(), start, false);
		const constructorStart = this.#start;
		const count = this.#at(Token.OpenParen) ? this.#arguments() : 0;
		this.#writer.emit(HirOp.ConstructorText, count, constructorStart);
		this.#writer.emit(HirOp.Construct, count, position);
		this.#depth--;
		this.#start = position;
		return Shape.value;
	}

	/** Leaves the expression that it takes at `#start`, as the parentheses are no part of it. */
	#primary(): Shape {
		const scanner = this.#scanner;
		const { token, tokenStart } = scanner;
		const writer = this.#writer;
		this.#start = tokenStart;
		if (this.#isIdentifier()) return this.#identifier();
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
			case Token.New:
				return this.#construction();
			case Token.OpenParen: {
				this.#enterNesting();
				scanner.scan();
				if (this.#at(Token.CloseParen) || this.#at(Token.DotDotDot))
					throw this.#unsupported("An arrow function");
				const shape = this.#expression();
				this.#expect(Token.CloseParen);
				this.#depth--;
				this.#rejectArrow();
				return shape;
			}
			default:
				this.#rejectUnsupported(UNSUPPORTED_OPERANDS);
				throw this.#unexpected();
		}
		this.#keyword();
		return Shape.value;
	}

	/** Rejects what turns out to be the parameters of an arrow function. */
	#rejectArrow(): void {
		if (this.#at(Token.EqualsGreaterThan) && !this.#scanner.hasPrecedingLineBreak())
			throw this.#unsupported("An arrow function");
	}

	#enterNesting(): void {
		if (++this.#depth <= MAX_NESTING) return;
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
		const name = this.#writer.name(this.#names.intern(text), tokenStart);
		this.#writer.emit(op, name, tokenStart);
	}

	#identifier(): Shape {
		const scanner = this.#scanner;
		const { token, name, tokenStart, tokenEnd } = scanner;
		const isAsync = token === Token.Async && (scanner.flags & TokenFlag.Escaped) === 0;
		scanner.scan();
		if (
			isAsync &&
			!scanner.hasPrecedingLineBreak() &&
			(this.#at(Token.Function) || this.#isIdentifier())
		)
			throw this.#unsupported("An async function", tokenStart, tokenEnd);
		this.#rejectArrow();
		this.#name = name;
		this.#use(HirOp.ReadBinding, name, tokenStart);
		return Shape.name;
	}

	/** Emits an operation on the slot of `name`, or on what stands for that until it is known. */
	#use(op: HirOp, name: number, position: number): void {
		let slot = this.#binder.resolve(name);
		if (slot === UNRESOLVED) {
			const index = this.#writer.length;
			limit(index + 1, "operations", position);
			slot = this.#binder.wait(name, index);
		}
		this.#writer.emit(op, slot, position);
	}

	/** Whether the current token can be an identifier here. */
	#isIdentifier(): boolean {
		const { token } = this.#scanner;
		if (token === Token.Identifier || isContextualKeyword(token)) return true;
		if (token === Token.Await) return !this.#module;
		return isStrictReservedWord(token) && !this.#strict;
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
		this.#sloppyOnly ??= rejection;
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

	/** What `rejection` makes of where the first word at or after `position` is. */
	#atWord(
		position: number,
		rejection: (start: number, end: number) => Rejection,
	): Rejection {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		scanner.pos = position;
		while (!isIdentifierOrKeyword(scanner.scan()));
		const result = rejection(scanner.tokenStart, scanner.tokenEnd);
		scanner.rewind(this.#checkpoints);
		return result;
	}

	/** Rejects the current token when `syntax` says what it starts. */
	#rejectUnsupported(syntax: ReadonlyMap<Token, string>): void {
		const what = syntax.get(this.#scanner.token);
		if (what === undefined) return;
		this.#rejectEscapedWord();
		throw this.#unsupported(what);
	}

	#unsupported(
		what: string,
		start = this.#scanner.tokenStart,
		end = this.#scanner.tokenEnd,
	): Rejection {
		return new Rejection("unsupported", `${what} is not supported yet`, start, end);
	}
}

function isUpdate(token: Token): boolean {
	return token === Token.PlusPlus || token === Token.MinusMinus;
}
