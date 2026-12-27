import { Token } from "./tokens.ts";
import { TypeDeclarations } from "./type-syntax-declarations.ts";
import { isTypeModifier, isTypeName, NOTHING } from "./type-syntax-grammar.ts";
import type { TypeResult, TypeTask } from "./type-syntax-grammar.ts";

export { TypeEdits } from "./type-syntax-edits.ts";
export type {
	ErasedExpression,
	TypeResult,
	TypeSyntaxHost,
	TypeTask,
} from "./type-syntax-grammar.ts";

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

type AnnotationKind = "type" | "return" | "field";

/** Recognizes erasable TypeScript at entry points selected by the runtime grammar. */
export class TypeSyntax extends TypeDeclarations {
	annotation(kind: AnnotationKind = "type"): TypeResult<boolean> {
		const start = this.start;
		if (!this.take(Token.Colon)) return false;
		const rest = kind === "return" ? this.returnType() : this.readType();
		return rest === undefined
			? this.#endAnnotation(kind, start)
			: this.#restOfAnnotation(rest, kind, start);
	}

	*#restOfAnnotation(rest: TypeTask, kind: AnnotationKind, start: number): TypeTask<boolean> {
		yield* rest;
		return this.#endAnnotation(kind, start);
	}

	#endAnnotation(kind: AnnotationKind, start: number): boolean {
		const separator =
			kind === "field" &&
			this.lineBreak &&
			!this.at(Token.Equals) &&
			!this.at(Token.Semicolon) &&
			!this.at(Token.CloseBrace);
		this.erase(start, this.end, separator ? ";" : undefined);
		return true;
	}

	*typeParameters(): TypeTask<boolean> {
		if (!this.at(Token.LessThan)) return false;
		const start = this.start;
		yield* this.typeParametersRaw() ?? NOTHING;
		this.erase(start);
		return true;
	}

	*typeArguments(): TypeTask<boolean> {
		if (!this.angle()) return false;
		const start = this.start;
		yield* this.typeArgumentsRaw() ?? NOTHING;
		this.erase(start);
		return true;
	}

	tryExpressionTypeArguments(): TypeResult<boolean> {
		if (!this.angle()) return false;
		const start = this.start;
		const found = this.#guessTypeArguments();
		return typeof found === "boolean"
			? this.#endTypeArguments(found, start)
			: this.#restOfTypeArguments(found, start);
	}

	*#restOfTypeArguments(rest: TypeTask<boolean>, start: number): TypeTask<boolean> {
		return this.#endTypeArguments(yield* rest, start);
	}

	#endTypeArguments(found: boolean, start: number): boolean {
		if (!found) return false;
		if (this.at(Token.Dot))
			this.fail("An instantiation expression cannot be followed by a property access");
		this.erase(start);
		return true;
	}

	#guessTypeArguments(): TypeResult<boolean> {
		return this.guessTask(() => {
			const rest = this.typeArgumentsRaw();
			return rest === undefined ? this.#endsExpression() : this.#restOfGuessedArguments(rest);
		});
	}

	*#restOfGuessedArguments(rest: TypeTask): TypeTask<boolean> {
		yield* rest;
		return this.#endsExpression();
	}

	/** Whether what comes after `>` says that it ended type arguments and compared nothing. */
	#endsExpression(): boolean {
		// In `a < b >= c` the last one is a part of the operator `>=`.
		if (this.scanner.text[this.end] === "=") return false;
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
	}

	atAssertion(): boolean {
		return !this.lineBreak && (this.word(Token.As) || this.word(Token.Satisfies));
	}

	*tryAssertion(): TypeTask<boolean> {
		if (!this.atAssertion()) return false;
		const start = this.start;
		const as = this.word(Token.As);
		this.scan();
		if (!as || !this.takeWord(Token.Const)) yield* this.readType() ?? NOTHING;
		const separator =
			this.lineBreak &&
			(this.at(Token.OpenParen) ||
				this.at(Token.OpenBracket) ||
				this.at(Token.NoSubstitutionTemplate) ||
				this.at(Token.TemplateHead));
		this.erase(start, this.end, separator ? ";" : undefined);
		return true;
	}

	*angleAssertion(): TypeTask<never> {
		const start = this.start;
		this.scanner.rescanLessThan();
		this.scan();
		if (!this.takeWord(Token.Const)) yield* this.readType() ?? NOTHING;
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

	*tryThisParameter(): TypeTask<boolean> {
		const start = this.start;
		if (!this.takeWord(Token.This)) return false;
		this.expect(Token.Colon, "Expected a type annotation on the 'this' parameter");
		yield* this.readType() ?? NOTHING;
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

	*tryImplements(): TypeTask<boolean> {
		if (!this.word(Token.Implements)) return false;
		const start = this.start;
		yield* this.implementsClause();
		this.erase(start);
		return true;
	}

	rejectRuntimeSyntax(): void {
		if (this.at(Token.At)) this.reject("unsupported", "Decorators are unsupported");
		if (this.word(Token.Accessor) && this.modifierFollower())
			this.reject("unsupported", "Auto-accessor class fields are unsupported");
	}

	/** A head probe runs before the surrounding parser opens a function or binds a formal. */
	looksLikeArrow(conditionalArm = false): TypeResult<boolean> {
		if (!this.at(Token.LessThan) && !this.at(Token.OpenParen)) return false;
		if (this.at(Token.OpenParen)) {
			const follower = this.host.parenFollower();
			if (follower !== Token.Colon) return follower === Token.EqualsGreaterThan;
			if (this.#definiteArrowHead()) return true;
		}
		return this.#probeArrow(conditionalArm);
	}

	#probeArrow(conditionalArm: boolean): TypeResult<boolean> {
		return this.lookAheadTask(() => this.guessTask(() => this.#arrowSignature(conditionalArm)));
	}

	*#arrowSignature(conditionalArm: boolean): TypeTask<boolean> {
		if (this.at(Token.LessThan)) yield* this.typeParametersRaw() ?? NOTHING;
		if (!this.at(Token.OpenParen)) return false;
		const follower = this.host.parenFollower();
		if (follower === Token.EqualsGreaterThan) return true;
		if (follower !== Token.Colon || !this.host.skipBrackets()) return false;
		this.expect(Token.Colon, "Expected ':' before the arrow return type");
		yield* this.probeReturnType(Token.EqualsGreaterThan) ?? NOTHING;
		if (this.lineBreak || !this.at(Token.EqualsGreaterThan)) return false;
		if (!conditionalArm) return true;
		// The colon belongs to the head only if a second colon terminates its body.
		this.scan();
		if (this.at(Token.OpenBrace)) return this.host.skipBrackets() && this.at(Token.Colon);
		yield "arrow-body";
		return this.at(Token.Colon);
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
	*arrowTypeParameters(asyncEnd?: number): TypeTask {
		if (!this.at(Token.LessThan)) return;
		const start = this.start;
		yield* this.typeParametersRaw() ?? NOTHING;
		if (
			asyncEnd !== undefined &&
			this.at(Token.OpenParen) &&
			hasLineBreak(this.scanner.lineStarts, asyncEnd, this.start)
		) {
			this.erase(start, this.end, "(");
			this.erase(this.start, this.scanner.tokenEnd);
		} else this.erase(start);
	}

	/** Put the surviving closing paren on the arrow's line without removing line breaks. */
	*arrowReturn(closeParen: number): TypeTask {
		const start = this.start;
		if (!this.take(Token.Colon)) return;
		yield* this.returnType() ?? NOTHING;
		if (!this.at(Token.EqualsGreaterThan) || this.lineBreak)
			this.fail("Expected '=>' on the same line as the arrow return type");
		const end = this.end;
		if (hasLineBreak(this.scanner.lineStarts, closeParen, end)) {
			this.erase(closeParen, closeParen + 1);
			// A replacement can keep UTF-8 positions only when it replaces an ASCII unit.
			const text = this.scanner.text;
			let at = end - 1;
			while (at > start && text.charCodeAt(at) > 0x7f) at--;
			if (hasLineBreak(this.scanner.lineStarts, at, end)) at = end;
			this.erase(start, at);
			this.erase(at, at === end ? end : at + 1, ")");
			if (at < end) this.erase(at + 1, end);
		} else this.erase(start);
	}
}

function hasLineBreak(lines: ReadonlyArray<number>, start: number, end: number): boolean {
	let low = 0;
	let high = lines.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (lines[middle]! <= start) low = middle + 1;
		else high = middle;
	}
	return low < lines.length && lines[low]! <= end;
}
