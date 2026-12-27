import { Rejection } from "./rejection.ts";
import type { RejectionKind } from "./rejection.ts";
import type { Scanner } from "./scanner.ts";
import { isIdentifierOrKeyword, Token, TokenFlag } from "./tokens.ts";

export interface TypeSyntaxHost {
	readonly scanner: Pick<
		Scanner,
		| "text"
		| "token"
		| "flags"
		| "tokenStart"
		| "tokenEnd"
		| "previousEnd"
		| "scan"
		| "rescanLessThan"
		| "rescanTemplateContinuation"
		| "reportInvalidTemplateEscape"
	>;
	mark(): void;
	reset(): void;
	commit(): void;
	erase(start: number, end: number, replacement?: string): void;
	reject(kind: RejectionKind, message: string, start: number, end: number): never;
	erasedExpression(context: "assignment" | "heritage" | "arrow-body"): void;
}

const noMatch = new Error("Type syntax did not match");

const MAX_TYPE_NESTING = 5_000;

/** A type is outside any async function for TypeScript, so `await` names one everywhere. */
export function isTypeName(token: Token): boolean {
	return token === Token.Identifier || token === Token.Await || token >= Token.Yield;
}

export function isPropertyName(token: Token): boolean {
	return (
		isIdentifierOrKeyword(token) ||
		token === Token.StringLiteral ||
		token === Token.NumericLiteral ||
		token === Token.BigIntLiteral
	);
}

export function isTypeModifier(token: Token): boolean {
	return (
		token === Token.Public ||
		token === Token.Private ||
		token === Token.Protected ||
		token === Token.Readonly ||
		token === Token.Override ||
		token === Token.Abstract ||
		token === Token.Declare
	);
}

function isParameterPropertyModifier(token: Token): boolean {
	return (
		token === Token.Public ||
		token === Token.Private ||
		token === Token.Protected ||
		token === Token.Readonly ||
		token === Token.Override
	);
}

function isPrimitive(token: Token): boolean {
	return (
		(token >= Token.Any && token <= Token.Undefined) ||
		token === Token.Never ||
		token === Token.Unknown_
	);
}

/** Shared cursor and type grammar for the runtime seams and wholly erased declarations. */
export class TypeGrammar {
	protected readonly scanner: TypeSyntaxHost["scanner"];
	protected readonly host: TypeSyntaxHost;
	#depth = 0;
	#guessing = 0;

	constructor(host: TypeSyntaxHost) {
		this.host = host;
		this.scanner = host.scanner;
	}

	protected get token(): Token {
		return this.scanner.token;
	}

	protected get start(): number {
		return this.scanner.tokenStart;
	}

	protected get end(): number {
		return this.scanner.previousEnd;
	}

	protected get lineBreak(): boolean {
		return (this.scanner.flags & TokenFlag.PrecedingLineBreak) !== 0;
	}

	protected at(token: Token): boolean {
		return this.token === token;
	}

	protected word(token: Token): boolean {
		return this.at(token) && (this.scanner.flags & TokenFlag.Escaped) === 0;
	}

	protected scan(): Token {
		return this.scanner.scan();
	}

	protected take(token: Token): boolean {
		if (!this.at(token)) return false;
		this.scan();
		return true;
	}

	protected takeWord(token: Token): boolean {
		if (!this.word(token)) return false;
		this.scan();
		return true;
	}

	protected expect(token: Token, message: string): void {
		if (!this.take(token)) this.fail(message);
	}

	protected expectWord(token: Token, message: string): void {
		if (!this.takeWord(token)) this.fail(message);
	}

	protected fail(message: string): never {
		if (this.#guessing) throw noMatch;
		return this.reject("syntax", message);
	}

	protected reject(kind: RejectionKind, message: string): never {
		return this.host.reject(kind, message, this.start, this.scanner.tokenEnd);
	}

	protected unsupported(syntax: string, start = this.start): never {
		return this.host.reject(
			"unsupported",
			`TypeScript ${syntax} is not supported in strip-only mode`,
			start,
			this.scanner.tokenEnd,
		);
	}

	rejectParameterProperty(): void {
		const token = this.token;
		if (
			!isParameterPropertyModifier(token) ||
			!this.word(token) ||
			!this.modifierFollower()
		)
			return;
		do {
			this.scan();
		} while (
			isParameterPropertyModifier(this.token) &&
			this.word(this.token) &&
			this.modifierFollower()
		);
		if (!isTypeName(this.token)) this.fail("A parameter property requires an identifier");
		this.unsupported("parameter property");
	}

	protected enter(): void {
		if (this.#depth === MAX_TYPE_NESTING)
			this.reject("limit", "TypeScript syntax nests too deeply");
		this.#depth++;
	}

	protected leave(): void {
		this.#depth--;
	}

	protected lookAhead<T>(read: () => T): T {
		this.host.mark();
		try {
			return read();
		} finally {
			this.host.reset();
		}
	}

	protected peek(sameLine = false): Token | undefined {
		this.host.mark();
		try {
			const next = this.scan();
			return sameLine && this.lineBreak ? undefined : next;
		} finally {
			this.host.reset();
		}
	}

	/** The sentinel keeps a losing grammar branch out of the diagnostic sink. */
	protected guess(read: () => boolean): boolean {
		this.host.mark();
		this.#guessing++;
		let matched = false;
		try {
			matched = read();
			return matched;
		} catch (error) {
			if (error !== noMatch && !(error instanceof Rejection && error.kind === "syntax"))
				throw error;
			return false;
		} finally {
			this.#guessing--;
			if (matched) this.host.commit();
			else this.host.reset();
		}
	}

	protected erase(start: number, end = this.end, replacement?: string): void {
		this.host.erase(start, end, replacement);
	}

	protected name(message = "Expected a TypeScript identifier"): void {
		if (!isTypeName(this.token)) this.fail(message);
		this.scan();
	}

	protected entityName(allowThis = false): void {
		if (!allowThis || !this.takeWord(Token.This)) this.name("Expected a type name");
		this.qualifiedTail();
	}

	protected qualifiedTail(): void {
		while (this.take(Token.Dot)) {
			if (!isIdentifierOrKeyword(this.token)) this.fail("Expected a name after '.'");
			this.scan();
		}
	}

	protected angle(): boolean {
		return this.at(Token.LessThan) || this.at(Token.LessThanLessThan);
	}

	protected typeArgumentsRaw(): void {
		this.scanner.rescanLessThan();
		this.expect(Token.LessThan, "Expected '<' before type arguments");
		do {
			this.readType();
		} while (this.take(Token.Comma) && !this.at(Token.GreaterThan));
		this.expect(Token.GreaterThan, "Expected '>' after type arguments");
	}

	protected typeParametersRaw(): void {
		this.expect(Token.LessThan, "Expected '<' before type parameters");
		do {
			while (this.typeParameterModifier()) this.scan();
			this.name("Expected a type parameter");
			if (this.takeWord(Token.Extends)) this.readType();
			if (this.take(Token.Equals)) this.readType();
		} while (this.take(Token.Comma) && !this.at(Token.GreaterThan));
		this.expect(Token.GreaterThan, "Expected '>' after type parameters");
	}

	private typeParameterModifier(): boolean {
		if (!this.word(Token.Const) && !this.word(Token.In) && !this.word(Token.Out))
			return false;
		const next = this.peek(true);
		return (
			next !== undefined &&
			(isTypeName(next) || next === Token.In || next === Token.Const)
		);
	}

	protected readType(conditional = true, predicate = false): void {
		this.enter();
		try {
			if (predicate && this.predicate()) return;
			if (this.functionTypeStart()) {
				this.functionType();
				return;
			}
			const leading = this.take(Token.Bar);
			this.intersection(leading, conditional);
			while (this.take(Token.Bar)) this.intersection(true, conditional);
			if (conditional && !this.lineBreak && this.takeWord(Token.Extends)) {
				this.readType(false);
				this.expect(Token.Question, "Expected '?' in conditional type");
				this.readType();
				this.expect(Token.Colon, "Expected ':' in conditional type");
				this.readType();
			}
		} catch (error) {
			if (
				error instanceof RangeError &&
				error.message === "Maximum call stack size exceeded" &&
				this.#depth > 100
			)
				this.reject("limit", "TypeScript type nesting exceeded the parser stack");
			throw error;
		} finally {
			this.leave();
		}
	}

	private intersection(afterBar: boolean, conditional: boolean): void {
		const leading = this.take(Token.Ampersand);
		this.typeOperator(afterBar || leading, conditional);
		while (this.take(Token.Ampersand)) this.typeOperator(true, conditional);
	}

	private typeOperator(afterSeparator: boolean, conditional: boolean): void {
		if (afterSeparator && this.functionTypeStart())
			this.fail("Parenthesize a function or constructor type in a union or intersection");
		while (this.takeWord(Token.Keyof));
		if (this.takeWord(Token.Readonly)) {
			if (!this.postfixType()) this.fail("'readonly' requires an array or tuple type");
		} else if (this.takeWord(Token.Unique)) {
			this.expectWord(Token.Symbol, "Expected 'symbol' after 'unique'");
		} else if (this.takeWord(Token.Infer)) {
			this.name("Expected an inferred type parameter");
			if (this.word(Token.Extends))
				this.guess(() => {
					this.scan();
					this.readType(false);
					return !conditional || !this.at(Token.Question);
				});
		} else this.postfixType();
	}

	private postfixType(): boolean {
		let arrayOrTuple = this.primaryType();
		while (!this.lineBreak && this.take(Token.OpenBracket)) {
			arrayOrTuple = this.at(Token.CloseBracket);
			if (!arrayOrTuple) this.readType();
			this.expect(Token.CloseBracket, "Expected ']' after indexed access type");
		}
		return arrayOrTuple;
	}

	private primaryType(): boolean {
		const token = this.token;
		switch (token) {
			case Token.OpenParen:
				this.scan();
				this.readType();
				this.expect(Token.CloseParen, "Expected ')' after parenthesized type");
				break;
			case Token.OpenBrace:
				this.objectType();
				break;
			case Token.OpenBracket:
				this.tupleType();
				return true;
			case Token.TemplateHead:
				this.templateType();
				break;
			case Token.NoSubstitutionTemplate:
				this.scanner.reportInvalidTemplateEscape();
				this.scan();
				break;
			case Token.Typeof:
				this.expectWord(Token.Typeof, "Expected unescaped 'typeof'");
				if (this.word(Token.Import)) this.importType();
				else this.reference(true);
				break;
			case Token.Import:
				this.importType();
				break;
			case Token.Minus:
				this.scan();
				if (!this.at(Token.NumericLiteral) && !this.at(Token.BigIntLiteral))
					this.fail("Expected a numeric literal type after '-'");
				this.scan();
				break;
			case Token.NumericLiteral:
			case Token.BigIntLiteral:
			case Token.StringLiteral:
				this.scan();
				break;
			case Token.True:
			case Token.False:
			case Token.Null:
			case Token.Void:
			case Token.This:
				this.expectWord(token, "Expected an unescaped type keyword");
				break;
			default:
				if (isPrimitive(token)) {
					this.scan();
					if (this.at(Token.Dot)) {
						this.qualifiedTail();
						if (!this.lineBreak && this.angle()) this.typeArgumentsRaw();
					}
				} else this.reference();
		}
		return false;
	}

	private reference(query = false): void {
		this.entityName(query);
		if (!this.lineBreak && this.angle()) this.typeArgumentsRaw();
	}

	private predicate(): boolean {
		if (
			this.word(Token.Asserts) &&
			this.lookAhead(() => {
				this.scan();
				return !this.lineBreak && (isTypeName(this.token) || this.at(Token.This));
			})
		) {
			this.scan();
			if (!this.takeWord(Token.This)) this.name();
			if (this.takeWord(Token.Is)) this.readType();
			return true;
		}
		if (
			(isTypeName(this.token) || this.word(Token.This)) &&
			this.lookAhead(() => {
				this.scan();
				return !this.lineBreak && this.word(Token.Is);
			})
		) {
			this.scan();
			this.scan();
			this.readType();
			return true;
		}
		return false;
	}

	private functionTypeStart(): boolean {
		return (
			this.at(Token.LessThan) ||
			this.word(Token.New) ||
			(this.word(Token.Abstract) && this.peek() === Token.New) ||
			(this.at(Token.OpenParen) &&
				this.lookAhead(() => {
					this.scan();
					if (this.at(Token.CloseParen) || this.at(Token.DotDotDot)) return true;
					if (this.at(Token.OpenBrace) || this.at(Token.OpenBracket)) {
						if (
							!this.guess(() => {
								this.bindingPattern();
								return true;
							})
						)
							return false;
					} else {
						if (!isTypeName(this.token) && !this.at(Token.This)) return false;
						this.scan();
					}
					switch (this.token) {
						case Token.Colon:
						case Token.Question:
						case Token.Comma:
						case Token.Equals:
							return true;
						case Token.CloseParen:
							return this.scan() === Token.EqualsGreaterThan;
						default:
							return false;
					}
				}))
		);
	}

	private functionType(): void {
		if (this.takeWord(Token.Abstract))
			this.expectWord(Token.New, "Expected 'new' after 'abstract'");
		else this.takeWord(Token.New);
		this.signature(false);
		this.expect(Token.EqualsGreaterThan, "Expected '=>' in function or constructor type");
		this.readType(true, true);
	}

	protected signature(returnAnnotation = true, constructor = false): void {
		if (this.at(Token.LessThan)) this.typeParametersRaw();
		this.expect(Token.OpenParen, "Expected '(' before signature parameters");
		let first = true;
		while (!this.at(Token.CloseParen)) {
			const rest = this.take(Token.DotDotDot);
			if (isTypeModifier(this.token) && this.modifierFollower()) {
				if (constructor) this.rejectParameterProperty();
				this.fail("Unexpected modifier on a type signature parameter");
			}
			const isThis = this.word(Token.This);
			if (isThis) {
				if (!first || rest || constructor) this.fail("Unexpected 'this' parameter");
				this.scan();
			} else this.bindingPattern();
			const optional = this.take(Token.Question);
			if ((isThis || rest) && optional)
				this.fail("Unexpected optional signature parameter");
			if (this.take(Token.Colon)) this.readType();
			else if (isThis) this.fail("Expected a type annotation on the 'this' parameter");
			if (this.at(Token.Equals))
				this.fail("A signature parameter cannot have an initializer");
			first = false;
			if (!this.take(Token.Comma)) break;
			if (rest) this.fail("A rest parameter must be last");
		}
		this.expect(Token.CloseParen, "Expected ')' after signature parameters");
		if (returnAnnotation && this.take(Token.Colon)) this.readType(true, true);
	}

	protected bindingPattern(): void {
		if (!this.at(Token.OpenBrace) && !this.at(Token.OpenBracket)) {
			this.name("Expected a binding name");
			return;
		}
		this.enter();
		try {
			const object = this.at(Token.OpenBrace);
			const close = object ? Token.CloseBrace : Token.CloseBracket;
			this.scan();
			while (!this.at(close)) {
				if (!object && this.take(Token.Comma)) continue;
				const rest = this.take(Token.DotDotDot);
				if (object && !rest) {
					const shorthand = isTypeName(this.token);
					this.propertyName();
					if (this.take(Token.Colon)) this.bindingPattern();
					else if (!shorthand) this.fail("Expected ':' after binding property name");
				} else this.bindingPattern();
				if (this.take(Token.Equals)) {
					if (rest) this.fail("A rest binding cannot have an initializer");
					this.host.erasedExpression("assignment");
				}
				if (!this.take(Token.Comma)) break;
				if (rest) this.fail("A rest binding must be last");
			}
			this.expect(
				close,
				object
					? "Expected '}' after binding pattern"
					: "Expected ']' after binding pattern",
			);
		} finally {
			this.leave();
		}
	}

	private tupleType(): void {
		this.scan();
		while (!this.at(Token.CloseBracket)) {
			const rest = this.take(Token.DotDotDot);
			const labeled =
				isIdentifierOrKeyword(this.token) &&
				this.lookAhead(() => {
					this.scan();
					this.take(Token.Question);
					return this.at(Token.Colon);
				});
			let optional = false;
			if (labeled) {
				this.scan();
				optional = this.take(Token.Question);
				this.scan(); // colon, confirmed by the lookahead
			}
			this.readType();
			if (!labeled) optional = this.take(Token.Question);
			if (rest && optional) this.fail("A tuple rest element cannot be optional");
			if (!this.take(Token.Comma)) break;
		}
		this.expect(Token.CloseBracket, "Expected ']' after tuple type");
	}

	private templateType(): void {
		for (;;) {
			this.scanner.reportInvalidTemplateEscape();
			if (this.at(Token.TemplateTail)) {
				this.scan();
				return;
			}
			this.scan();
			this.readType();
			if (!this.at(Token.CloseBrace)) this.fail("Expected '}' in template literal type");
			this.scanner.rescanTemplateContinuation();
		}
	}

	private importType(): void {
		this.expectWord(Token.Import, "Expected unescaped 'import'");
		this.expect(Token.OpenParen, "Expected '(' in import type");
		this.expect(Token.StringLiteral, "An import type requires a string literal");
		if (this.take(Token.Comma)) {
			this.expect(Token.OpenBrace, "Expected '{' for import type options");
			this.attributeKeyword();
			this.expect(Token.Colon, "Expected ':' before import attributes");
			this.attributes();
			this.take(Token.Comma);
			this.expect(Token.CloseBrace, "Expected '}' after import type options");
		}
		this.expect(Token.CloseParen, "Expected ')' after import type");
		this.qualifiedTail();
		if (!this.lineBreak && this.angle()) this.typeArgumentsRaw();
	}

	private attributeKeyword(): void {
		if (this.takeWord(Token.With) || this.takeWord(Token.Assert)) return;
		this.fail("Expected 'with' in import type options");
	}

	protected attributes(): void {
		this.expect(Token.OpenBrace, "Expected '{' before import attributes");
		while (!this.at(Token.CloseBrace)) {
			this.moduleName();
			this.expect(Token.Colon, "Expected ':' after import attribute name");
			this.expect(Token.StringLiteral, "An import attribute requires a string literal");
			if (!this.take(Token.Comma)) break;
		}
		this.expect(Token.CloseBrace, "Expected '}' after import attributes");
	}

	protected moduleName(): void {
		if (!this.moduleNameAt()) this.fail("Expected a module specifier name");
		this.scan();
	}

	protected moduleNameAt(): boolean {
		return isIdentifierOrKeyword(this.token) || this.at(Token.StringLiteral);
	}

	private objectType(): void {
		this.scan();
		if (
			this.lookAhead(() => {
				if (this.take(Token.Plus) || this.take(Token.Minus)) {
					if (!this.takeWord(Token.Readonly)) return false;
				} else this.takeWord(Token.Readonly);
				if (!this.take(Token.OpenBracket) || !isTypeName(this.token)) return false;
				this.scan();
				return this.word(Token.In);
			})
		) {
			this.mappedType();
			return;
		}
		this.typeMembers();
	}

	protected typeMembers(): void {
		while (!this.take(Token.CloseBrace)) {
			if (
				this.at(Token.OpenParen) ||
				this.at(Token.LessThan) ||
				(this.word(Token.New) && this.signatureFollower())
			) {
				this.takeWord(Token.New);
				this.signature();
			} else {
				if (this.word(Token.Readonly) && this.modifierFollower()) this.scan();
				if (this.indexSignatureStart()) this.indexSignature();
				else this.propertySignature();
			}
			this.memberEnd();
		}
	}

	private mappedType(): void {
		if (this.take(Token.Plus) || this.take(Token.Minus))
			this.expectWord(Token.Readonly, "Expected 'readonly' after mapped type modifier");
		else this.takeWord(Token.Readonly);
		this.expect(Token.OpenBracket, "Expected '[' in mapped type");
		this.name("Expected a mapped type parameter");
		this.expectWord(Token.In, "Expected 'in' in mapped type");
		this.readType();
		if (this.takeWord(Token.As)) this.readType();
		this.expect(Token.CloseBracket, "Expected ']' after mapped type parameter");
		if (this.take(Token.Plus) || this.take(Token.Minus))
			this.expect(Token.Question, "Expected '?' after mapped type modifier");
		else this.take(Token.Question);
		if (this.take(Token.Colon)) this.readType();
		this.memberEnd();
		this.expect(Token.CloseBrace, "Expected '}' after mapped type");
	}

	protected modifierFollower(): boolean {
		const next = this.peek(true);
		return (
			next !== undefined &&
			(isPropertyName(next) ||
				next === Token.OpenBracket ||
				next === Token.OpenBrace ||
				next === Token.PrivateName ||
				next === Token.Asterisk ||
				next === Token.DotDotDot)
		);
	}

	protected signatureFollower(): boolean {
		const next = this.peek();
		return next === Token.OpenParen || next === Token.LessThan;
	}

	protected indexSignatureStart(): boolean {
		return (
			this.at(Token.OpenBracket) &&
			this.lookAhead(() => {
				this.scan();
				if (!isTypeName(this.token)) return false;
				this.scan();
				return this.at(Token.Colon);
			})
		);
	}

	protected indexSignature(): void {
		this.scan();
		this.name("Expected an index parameter");
		this.expect(Token.Colon, "Expected ':' after index parameter name");
		this.readType();
		this.expect(Token.CloseBracket, "Expected ']' after index parameter");
		this.expect(Token.Colon, "Expected a return type for index signature");
		this.readType();
	}

	protected propertyName(privateAllowed = false): void {
		if (this.take(Token.OpenBracket)) {
			this.host.erasedExpression("assignment");
			this.expect(Token.CloseBracket, "Expected ']' after computed property name");
		} else {
			if (!isPropertyName(this.token) && !(privateAllowed && this.at(Token.PrivateName)))
				this.fail("Expected a property name");
			this.scan();
		}
	}

	protected propertySignature(classMember = false): boolean {
		const accessor =
			(this.word(Token.Get) || this.word(Token.Set)) && this.modifierFollower();
		if (accessor) this.scan();
		const constructor =
			classMember &&
			!accessor &&
			this.word(Token.Constructor) &&
			this.signatureFollower();
		this.propertyName(classMember);
		const optional = this.take(Token.Question);
		if (classMember && !optional) this.take(Token.Exclamation);
		if (accessor || this.at(Token.OpenParen) || this.at(Token.LessThan)) {
			this.signature(true, constructor);
			return true;
		}
		if (!this.take(Token.Colon)) return false;
		this.readType();
		return true;
	}

	protected memberEnd(): void {
		if (!this.take(Token.Comma)) this.statementEnd();
	}

	protected statementEnd(): void {
		if (this.take(Token.Semicolon)) return;
		if (!this.at(Token.CloseBrace) && !this.at(Token.EndOfFile) && !this.lineBreak)
			this.fail("Expected a semicolon or line break");
	}
}
