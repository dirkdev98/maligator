import { Binder, UNRESOLVED } from "./binder.ts";
import { Checkpoints } from "./columns.ts";
import { BodyFlag, HirOp, MAX_OPERAND } from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";
import { Scanner } from "./scanner.ts";
import {
	isAssignmentOperator,
	isContextualKeyword,
	isIdentifierOrKeyword,
	isReservedWord,
	isStrictReservedWord,
	Token,
	TokenFlag,
} from "./tokens.ts";
import { BodyWriter } from "./writer.ts";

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

/** What an expression is besides a value, where the source around it can depend on that. */
const Shape = {
	value: 0,
	/** A name, in parentheses or not. The last operation reads it. */
	name: 1,
} as const;
type Shape = (typeof Shape)[keyof typeof Shape];

/**
 * How deep expressions can nest. A level is a few calls that take about 700 bytes of stack
 * until V8 optimizes them, so this is some 700 of the 984 KB that Node has by default. The rest
 * is for the caller.
 */
export const MAX_NESTING = 1_000;

/** Operators by how tightly they bind. */
const Precedence = {
	bitOr: 1,
	bitXor: 2,
	bitAnd: 3,
	equality: 4,
	relational: 5,
	shift: 6,
	additive: 7,
	multiplicative: 8,
	exponent: 9,
	unary: 10,
} as const;

const TOKEN_KINDS = 256;
const PRECEDENCE = new Uint8Array(TOKEN_KINDS);
/** The operation of each binary operator. */
const BINARY = new Array<HirOp>(TOKEN_KINDS);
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

/** The operation of each unary operator that is one operation on the value of its operand. */
const UNARY: ReadonlyMap<Token, HirOp> = new Map<Token, HirOp>([
	[Token.Minus, HirOp.Neg],
	[Token.Plus, HirOp.ToNumber],
	[Token.Exclamation, HirOp.Not],
	[Token.Tilde, HirOp.BitNot],
	[Token.Typeof, HirOp.TypeOf],
]);

/** Syntax that starts with these tokens is valid JavaScript without HIR. */
const UNSUPPORTED_STATEMENTS: ReadonlyMap<Token, string> = new Map<Token, string>([
	[Token.OpenBrace, "A block"],
	[Token.Semicolon, "An empty statement"],
	[Token.Var, "A variable declaration"],
	[Token.Const, "A variable declaration"],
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
	[Token.New, "A construction"],
	[Token.This, "`this`"],
	[Token.Import, "An import"],
	[Token.Slash, "A regular expression"],
	[Token.SlashEquals, "A regular expression"],
	[Token.NoSubstitutionTemplate, "A template"],
	[Token.TemplateHead, "A template"],
	[Token.PrivateName, "A private name"],
	[Token.PlusPlus, "An update"],
	[Token.MinusMinus, "An update"],
]);
/** What continues any operand. */
const UNSUPPORTED_SUFFIXES: ReadonlyMap<Token, string> = new Map<Token, string>([
	[Token.Dot, "A property access"],
	[Token.QuestionDot, "A property access"],
	[Token.OpenBracket, "A property access"],
	[Token.OpenParen, "A call"],
	[Token.NoSubstitutionTemplate, "A tagged template"],
	[Token.TemplateHead, "A tagged template"],
]);
/** What continues any expression that isn't an operand of a binary operator. */
const UNSUPPORTED_OPERATORS: ReadonlyMap<Token, string> = new Map<Token, string>([
	[Token.Question, "A branch"],
	[Token.AmpersandAmpersand, "A branch"],
	[Token.BarBar, "A branch"],
	[Token.QuestionQuestion, "A branch"],
	[Token.Comma, "A comma operator"],
]);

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
	/** Per operator that still waits for its last operand: precedence, token and position. */
	readonly #waiting: Array<number> = [];
	/** How many expressions the current one is nested in. */
	#depth = 0;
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
		this.#binder.openScope();
		while (!this.#at(Token.EndOfFile)) {
			if (!this.#at(Token.Function))
				throw this.#unsupported("Top-level code besides function declarations");
			this.#function();
		}
		this.#binder.closeScope();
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
		this.#binder.openScope();
		const parametersStart = scanner.tokenStart;
		const parameters = this.#parameters();
		this.#expect(Token.OpenBrace);
		// Where V8 reports it: at the first statement, or at the parameters without one.
		const entry = this.#at(Token.CloseBrace) ? parametersStart : scanner.tokenStart;
		this.#directives();
		while (!this.#at(Token.CloseBrace)) this.#statement();
		const end = scanner.tokenEnd;
		const body = this.#writer.seal({
			flags: this.#strict ? BodyFlag.strict : 0,
			parameters,
			entry,
			end,
		});
		this.#functions.push({ start, body });
		this.#binder.closeScope();
		this.#strict = strictAround;
		scanner.scan();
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
			if (this.#binder.declare(name, this.#writer.local(name, start)))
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
		const text = this.#names.text(name);
		if (text === "eval" || text === "arguments")
			this.#rejectStrict(
				"Unexpected eval or arguments in strict mode",
				tokenStart,
				tokenEnd,
			);
		this.#scanner.scan();
		return name;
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
		if (this.#startsDeclaration()) throw this.#unsupported("A variable declaration");
		this.#rejectUnsupported(UNSUPPORTED_STATEMENTS);
		if (this.#at(Token.Return)) {
			this.#keyword();
			if (this.#endsStatement()) this.#writer.emit(HirOp.Undefined, 0, start);
			else this.#expression();
			this.#semicolon();
			this.#writer.emit(HirOp.Return, 0, start);
			return;
		}
		const isWord = isIdentifierOrKeyword(scanner.token);
		const shape = this.#expression();
		if (isWord && shape === Shape.name && this.#at(Token.Colon))
			throw this.#unsupported("A label");
		this.#semicolon();
		this.#writer.emit(HirOp.Drop, 0, start);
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
		const shape = this.#operators();
		const { token } = this.#scanner;
		this.#rejectUnsupported(UNSUPPORTED_OPERATORS);
		if (isAssignmentOperator(token)) {
			if (shape === Shape.name) throw this.#unsupported("An assignment");
			throw this.#invalid("Invalid left-hand side in assignment");
		}
		return shape;
	}

	/**
	 * Takes operands with the unary and binary operators between them. An operator waits on a
	 * stack until its last operand is complete, so a long chain needs no calls inside calls.
	 */
	#operators(): Shape {
		const scanner = this.#scanner;
		const waiting = this.#waiting;
		const outer = waiting.length;
		for (;;) {
			while (this.#atUnary()) {
				waiting.push(Precedence.unary, scanner.token, scanner.tokenStart);
				this.#keyword();
			}
			const { tokenStart: start, tokenEnd: end } = scanner;
			let shape = this.#operand();
			// The scanner leaves `>` alone, as it can't tell the end of type arguments.
			if (this.#at(Token.GreaterThan)) scanner.rescanGreaterThan();
			const { token, tokenStart } = scanner;
			const precedence = PRECEDENCE[token]!;
			// What waits is complete unless this operator binds tighter. Powers group to the right.
			const complete = precedence === Precedence.exponent ? precedence + 1 : precedence;
			while (waiting.length > outer && waiting.at(-3)! >= complete) {
				const position = waiting.pop()!;
				const operator = waiting.pop() as Token;
				if (waiting.pop() === Precedence.unary) {
					this.#unary(operator, position, shape, start, end);
					if (token === Token.AsteriskAsterisk)
						throw this.#invalid(
							"Unary operator used immediately before exponentiation expression. Parenthesis must be used to disambiguate operator precedence",
						);
				} else this.#writer.emit(BINARY[operator]!, 0, position);
				shape = Shape.value;
			}
			if (precedence === 0) return shape;
			this.#keyword();
			waiting.push(precedence, token, tokenStart);
		}
	}

	#atUnary(): boolean {
		const { token } = this.#scanner;
		return UNARY.has(token) || token === Token.Void || token === Token.Delete;
	}

	/**
	 * Applies the unary `operator` at `position` to the operand just read, which has `shape` and
	 * whose first token is from `start` to `end`.
	 */
	#unary(
		operator: Token,
		position: number,
		shape: Shape,
		start: number,
		end: number,
	): void {
		const writer = this.#writer;
		if (operator === Token.Delete && shape === Shape.name) {
			if (this.#strict)
				throw new Rejection(
					"syntax",
					"Delete of an unqualified identifier in strict mode.",
					start,
					end,
				);
			writer.flip(HirOp.DeleteBinding, position);
		} else if (operator === Token.Delete) {
			writer.emit(HirOp.Drop, 0, position);
			writer.emit(HirOp.Boolean, 1, position);
		} else if (operator === Token.Void) {
			writer.emit(HirOp.Drop, 0, position);
			writer.emit(HirOp.Undefined, 0, position);
		} else writer.emit(UNARY.get(operator)!, 0, position);
	}

	#operand(): Shape {
		const shape = this.#primary();
		const { token } = this.#scanner;
		this.#rejectUnsupported(UNSUPPORTED_SUFFIXES);
		if (this.#scanner.hasPrecedingLineBreak()) return shape;
		if (token === Token.PlusPlus || token === Token.MinusMinus) {
			if (shape === Shape.name) throw this.#unsupported("An update");
			throw this.#invalid("Invalid left-hand side expression in postfix operation");
		}
		if (token === Token.EqualsGreaterThan && shape === Shape.name)
			throw this.#unsupported("An arrow function");
		return shape;
	}

	#primary(): Shape {
		const scanner = this.#scanner;
		const { token, tokenStart } = scanner;
		const writer = this.#writer;
		if (this.#isIdentifier()) return this.#name();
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
			case Token.OpenParen: {
				if (++this.#depth > MAX_NESTING)
					throw new Rejection(
						"limit",
						`Expressions can be nested at most ${MAX_NESTING} deep`,
						tokenStart,
						scanner.tokenEnd,
					);
				scanner.scan();
				if (this.#at(Token.CloseParen) || this.#at(Token.DotDotDot))
					throw this.#unsupported("An arrow function");
				const shape = this.#expression();
				this.#expect(Token.CloseParen);
				this.#depth--;
				return shape;
			}
			default:
				this.#rejectUnsupported(UNSUPPORTED_OPERANDS);
				throw this.#unexpected();
		}
		this.#keyword();
		return Shape.value;
	}

	/** Emits the literal at the current token, whose value is `text`. */
	#text(op: HirOp, text: string): void {
		const { tokenStart } = this.#scanner;
		const name = this.#writer.name(this.#names.intern(text), tokenStart);
		this.#writer.emit(op, name, tokenStart);
	}

	#name(): Shape {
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
		const slot = this.#binder.resolve(name);
		if (slot === UNRESOLVED)
			this.#outsideName ??= this.#unsupported(
				"A name from outside the function",
				tokenStart,
				tokenEnd,
			);
		this.#writer.emit(HirOp.ReadBinding, slot, tokenStart);
		return Shape.name;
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
