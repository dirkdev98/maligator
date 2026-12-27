import { Token } from "./tokens.ts";
import { TypeDeclarations } from "./type-syntax-declarations.ts";
import { isTypeModifier, isTypeName } from "./type-syntax-grammar.ts";

export { TypeEdits } from "./type-syntax-edits.ts";
export type { TypeSyntaxHost } from "./type-syntax-grammar.ts";

function expressionAfterArguments(token: Token): boolean {
	return (
		isTypeName(token) ||
		(token >= Token.NumericLiteral && token <= Token.StringLiteral) ||
		token === Token.PrivateName ||
		token === Token.True ||
		token === Token.False ||
		token === Token.Null ||
		token === Token.This ||
		token === Token.Super ||
		token === Token.OpenBracket ||
		token === Token.OpenBrace ||
		token === Token.Function ||
		token === Token.Class ||
		token === Token.New ||
		token === Token.Import ||
		token === Token.At ||
		token === Token.Typeof ||
		token === Token.Void ||
		token === Token.Delete ||
		token === Token.Exclamation ||
		token === Token.Tilde ||
		token === Token.PlusPlus ||
		token === Token.MinusMinus
	);
}

/** Recognizes erasable TypeScript at entry points selected by the runtime grammar. */
export class TypeSyntax extends TypeDeclarations {
	annotation(kind: "type" | "return" | "field" = "type"): boolean {
		const start = this.start;
		if (!this.take(Token.Colon)) return false;
		this.readType(true, kind === "return");
		const separator =
			kind === "field" &&
			this.lineBreak &&
			!this.at(Token.Equals) &&
			!this.at(Token.Semicolon) &&
			!this.at(Token.CloseBrace);
		this.erase(start, this.end, separator ? ";" : undefined);
		return true;
	}

	typeParameters(): boolean {
		if (!this.at(Token.LessThan)) return false;
		const start = this.start;
		this.typeParametersRaw();
		this.erase(start);
		return true;
	}

	typeArguments(): boolean {
		if (!this.angle()) return false;
		const start = this.start;
		this.typeArgumentsRaw();
		this.erase(start);
		return true;
	}

	tryExpressionTypeArguments(): boolean {
		if (!this.angle()) return false;
		const start = this.start;
		if (
			!this.guess(() => {
				this.typeArgumentsRaw();
				switch (this.token) {
					case Token.OpenParen:
					case Token.NoSubstitutionTemplate:
					case Token.TemplateHead:
					case Token.As:
					case Token.Satisfies:
						return true;
					case Token.LessThan:
					case Token.GreaterThan:
					case Token.Plus:
					case Token.Minus:
						return false;
					case Token.OpenBracket:
						return this.lineBreak;
					default:
						return this.lineBreak || !expressionAfterArguments(this.token);
				}
			})
		)
			return false;
		if (this.at(Token.Dot))
			this.fail("An instantiation expression cannot be followed by a property access");
		this.erase(start);
		return true;
	}

	atAssertion(): boolean {
		return !this.lineBreak && (this.word(Token.As) || this.word(Token.Satisfies));
	}

	tryAssertion(): boolean {
		if (!this.atAssertion()) return false;
		const start = this.start;
		const as = this.word(Token.As);
		this.scan();
		if (!as || !this.takeWord(Token.Const)) this.readType();
		const separator =
			this.lineBreak &&
			(this.at(Token.OpenParen) ||
				this.at(Token.OpenBracket) ||
				this.at(Token.NoSubstitutionTemplate) ||
				this.at(Token.TemplateHead));
		this.erase(start, this.end, separator ? ";" : undefined);
		return true;
	}

	angleAssertion(): never {
		const start = this.start;
		this.scanner.rescanLessThan();
		this.scan();
		if (!this.takeWord(Token.Const)) this.readType();
		this.expect(Token.GreaterThan, "Expected '>' in type assertion");
		return this.host.reject(
			"unsupported",
			"Angle-bracket type assertions are outside the erasable TypeScript dialect",
			start,
			this.end,
		);
	}

	tryNonNull(): boolean {
		return !this.lineBreak && this.eraseToken(Token.Exclamation);
	}

	tryDefiniteAssignment(): boolean {
		if (this.lineBreak || !this.at(Token.Exclamation)) return false;
		const start = this.start;
		this.scan();
		if (!this.at(Token.Colon))
			this.fail("Expected a type annotation after definite assignment assertion");
		this.erase(start);
		return true;
	}

	tryOptional(): boolean {
		return this.eraseToken(Token.Question);
	}

	private eraseToken(token: Token): boolean {
		const start = this.start;
		if (!this.take(token)) return false;
		this.erase(start);
		return true;
	}

	tryThisParameter(): boolean {
		const start = this.start;
		if (!this.takeWord(Token.This)) return false;
		this.expect(Token.Colon, "Expected a type annotation on the 'this' parameter");
		this.readType();
		this.take(Token.Comma);
		this.erase(start);
		return true;
	}

	tryAbstractClass(): boolean {
		if (!this.word(Token.Abstract) || !this.scanner.followsWord("class", true))
			return false;
		return this.eraseToken(Token.Abstract);
	}

	tryMemberModifier(): Token | undefined {
		const token = this.token;
		if (!isTypeModifier(token) || !this.word(token) || !this.modifierFollower())
			return undefined;
		this.eraseToken(token);
		return token;
	}

	tryImplements(): boolean {
		if (!this.word(Token.Implements)) return false;
		const start = this.start;
		this.implementsClause();
		this.erase(start);
		return true;
	}

	rejectRuntimeSyntax(): void {
		if (this.at(Token.At)) this.reject("unsupported", "Decorators are unsupported");
		if (this.word(Token.Accessor) && this.modifierFollower())
			this.reject("unsupported", "Auto-accessor class fields are unsupported");
	}

	/** A head probe runs before the surrounding parser opens a function or binds a formal. */
	looksLikeArrow(conditionalArm = false): boolean {
		if (!this.at(Token.LessThan) && !this.at(Token.OpenParen)) return false;
		if (this.at(Token.OpenParen)) {
			const follower = this.host.parenFollower();
			if (follower !== Token.Colon) return follower === Token.EqualsGreaterThan;
			if (this.#definiteArrowHead()) return true;
		}
		return this.lookAhead(() =>
			this.guess(() => {
				if (this.at(Token.LessThan)) this.typeParametersRaw();
				if (!this.at(Token.OpenParen)) return false;
				const follower = this.host.parenFollower();
				if (follower === Token.EqualsGreaterThan) return true;
				if (follower !== Token.Colon || !this.host.skipBrackets()) return false;
				const hasReturnType = this.take(Token.Colon);
				if (hasReturnType) this.probeReturnType();
				if (this.lineBreak || !this.at(Token.EqualsGreaterThan)) return false;
				if (!hasReturnType || !conditionalArm) return true;
				// The colon belongs to the head only if a second colon terminates its body.
				this.scan();
				if (this.at(Token.OpenBrace))
					return this.host.skipBrackets() && this.at(Token.Colon);
				this.host.erasedExpression("arrow-body");
				return this.at(Token.Colon);
			}),
		);
	}

	#definiteArrowHead(): boolean {
		return this.lookAhead(() => {
			this.scan();
			if (!isTypeName(this.token) && !this.at(Token.This)) return false;
			this.scan();
			if (this.at(Token.Colon)) return true;
			return (
				this.take(Token.Question) &&
				(this.at(Token.Colon) ||
					this.at(Token.Comma) ||
					this.at(Token.Equals) ||
					this.at(Token.CloseParen))
			);
		});
	}

	/** On a multiline generic arrow, place the surviving opening paren beside `async`. */
	arrowTypeParameters(asyncEnd?: number): void {
		if (!this.at(Token.LessThan)) return;
		const start = this.start;
		this.typeParametersRaw();
		if (
			asyncEnd !== undefined &&
			this.at(Token.OpenParen) &&
			hasLineBreak(this.scanner.text, asyncEnd, this.start)
		) {
			this.erase(start, this.end, "(");
			this.erase(this.start, this.scanner.tokenEnd);
		} else this.erase(start);
	}

	/** Put the surviving closing paren on the arrow's line without removing line breaks. */
	arrowReturn(closeParen: number): void {
		const start = this.start;
		if (!this.take(Token.Colon)) return;
		this.readType(true, true);
		if (!this.at(Token.EqualsGreaterThan) || this.lineBreak)
			this.fail("Expected '=>' on the same line as the arrow return type");
		const end = this.end;
		if (hasLineBreak(this.scanner.text, closeParen, end)) {
			this.erase(closeParen, closeParen + 1);
			// A replacement can keep UTF-8 positions only when it replaces an ASCII unit.
			const text = this.scanner.text;
			let at = end - 1;
			while (at > start && text.charCodeAt(at) > 0x7f) at--;
			if (hasLineBreak(text, at, end)) at = end;
			this.erase(start, at);
			this.erase(at, at === end ? end : at + 1, ")");
			if (at < end) this.erase(at + 1, end);
		} else this.erase(start);
	}
}

function hasLineBreak(text: string, start: number, end: number): boolean {
	for (let at = start; at < end; at++) {
		const ch = text.charCodeAt(at);
		if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) return true;
	}
	return false;
}
