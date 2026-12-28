import type { Integers } from "./columns.ts";
import { isIdentifierOrKeyword, Token } from "./tokens.ts";
import { MemberModifier, TypeDeclarations } from "./type-syntax-declarations.ts";
import { isTypeModifier, isTypeName, NOTHING } from "./type-syntax-grammar.ts";
import type { ErasedExpression, TypeResult, TypeTask } from "./type-syntax-grammar.ts";

export { MemberModifier } from "./type-syntax-declarations.ts";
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
type ArrowBody = Extract<ErasedExpression, "arrow-body" | "async-arrow-body">;

/** Recognizes erasable TypeScript at entry points selected by the runtime grammar. */
export class TypeSyntax extends TypeDeclarations {
	/** Where each class starts that had an `abstract` ahead of it. */
	#abstractClasses: Set<number> | undefined;

	annotation(kind: AnnotationKind = "type"): TypeResult<boolean> {
		const start = this.start;
		if (!this.take(Token.Colon)) return false;
		const rest = kind === "return" ? this.returnType() : this.readType();
		return rest === undefined
			? this.#endAnnotation(kind, start)
			: this.#restOfAnnotation(rest, kind, start);
	}

	*#restOfAnnotation(
		rest: TypeTask,
		kind: AnnotationKind,
		start: number,
	): TypeTask<boolean> {
		yield* rest;
		return this.#endAnnotation(kind, start);
	}

	#endAnnotation(kind: AnnotationKind, start: number): boolean {
		const separator = kind === "field" && this.#onlyBreaks();
		this.erase(start, this.end, separator ? ";" : undefined);
		return true;
	}

	/** Has a semicolon take the place of the `?` at `start` if only a line break ends the field. */
	endOptionalField(start: number): void {
		if (this.#onlyBreaks()) this.erase(start, start + 1, ";");
	}

	/** Whether a field without a value ends here, and only at a line break. */
	#onlyBreaks(): boolean {
		return (
			this.lineBreak &&
			!this.at(Token.Equals) &&
			!this.at(Token.Semicolon) &&
			!this.at(Token.CloseBrace)
		);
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
		const { start, end: before } = this;
		const found = this.#guessTypeArguments();
		return typeof found === "boolean"
			? this.#endTypeArguments(found, start, before)
			: this.#restOfTypeArguments(found, start, before);
	}

	*#restOfTypeArguments(
		rest: TypeTask<boolean>,
		start: number,
		before: number,
	): TypeTask<boolean> {
		return this.#endTypeArguments(yield* rest, start, before);
	}

	#endTypeArguments(found: boolean, start: number, before: number): boolean {
		if (!found) return false;
		if (this.at(Token.Dot) || (this.at(Token.QuestionDot) && this.#atNamedChain()))
			this.fail("An instantiation expression cannot be followed by a property access");
		this.erase(start, this.end, undefined, before);
		return true;
	}

	/** Whether `?.` goes on with a name, and not with a call or an element. */
	#atNamedChain(): boolean {
		const next = this.peek();
		return next === Token.PrivateName || isIdentifierOrKeyword(next!);
	}

	#guessTypeArguments(): TypeResult<boolean> {
		return this.guessTask(() => {
			const rest = this.typeArgumentsRaw();
			return rest === undefined
				? this.#endsExpression()
				: this.#restOfGuessedArguments(rest);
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

	/** Takes all assertions of a value, as only together they are what it is grouped for. */
	*tryAssertion(): TypeTask<boolean> {
		if (!this.atAssertion()) return false;
		do {
			const { start, end: before } = this;
			const as = this.word(Token.As);
			this.scan();
			if (!as || !this.takeWord(Token.Const)) yield* this.readType() ?? NOTHING;
			const separator =
				this.lineBreak &&
				(this.at(Token.OpenParen) ||
					this.at(Token.OpenBracket) ||
					this.at(Token.NoSubstitutionTemplate) ||
					this.at(Token.TemplateHead));
			this.erase(start, this.end, separator ? ";" : undefined, before);
		} while (this.atAssertion());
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
		const { start, end: before } = this;
		if (!this.take(token)) return false;
		this.erase(start, this.end, undefined, before);
		return true;
	}

	*tryThisParameter(): TypeTask<boolean> {
		const start = this.start;
		if (!this.takeWord(Token.This)) return false;
		if (this.take(Token.Colon)) yield* this.readType() ?? NOTHING;
		if (!this.at(Token.CloseParen))
			this.expect(Token.Comma, "Expected ',' after the 'this' parameter");
		this.erase(start);
		return true;
	}

	tryAbstractClass(): boolean {
		if (!this.word(Token.Abstract) || !this.scanner.followsWord("class", true))
			return false;
		this.eraseToken(Token.Abstract);
		(this.#abstractClasses ??= new Set()).add(this.start);
		return true;
	}

	/** Takes a modifier behind those of `modifiers`. Returns its bit, or 0 if there is none. */
	tryMemberModifier(modifiers = 0): number {
		const token = this.token;
		if (!isTypeModifier(token) || !this.word(token) || !this.modifierFollower()) return 0;
		const bit = this.modifierBit(modifiers);
		this.eraseToken(token);
		return bit;
	}

	/** Rejects a `static` at the current token that can't be behind `modifiers`. */
	checkStatic(modifiers: number): void {
		this.modifierBit(modifiers);
	}

	/** Checks `modifiers` at the start of a member of the class that starts at `classStart`. */
	checkMemberOf(classStart: number, modifiers: number): void {
		const isAbstract =
			(modifiers & MemberModifier.abstract) !== 0 &&
			this.#abstractClasses?.has(classStart) === true;
		this.checkMember(modifiers, isAbstract);
	}

	*tryImplements(): TypeTask<boolean> {
		if (!this.word(Token.Implements)) return false;
		const start = this.start;
		yield* this.implementsClause();
		this.erase(start);
		return true;
	}

	rejectRuntimeSyntax(): void {
		this.rejectDecorator();
		if (this.word(Token.Accessor) && this.modifierFollower())
			this.reject("unsupported", "Auto-accessor class fields are unsupported");
	}

	/** A head probe runs before the surrounding parser opens a function or binds a formal. */
	looksLikeArrow(conditionalArm = false, isAsync = false): TypeResult<boolean> {
		if (!this.at(Token.LessThan) && !this.at(Token.OpenParen)) return false;
		if (this.at(Token.OpenParen)) {
			const follower = this.host.parenFollower();
			if (follower !== Token.Colon) return follower === Token.EqualsGreaterThan;
			if (this.#definiteArrowHead()) return true;
		}
		return this.#probeArrow(conditionalArm, isAsync ? "async-arrow-body" : "arrow-body");
	}

	#probeArrow(conditionalArm: boolean, body: ArrowBody): TypeResult<boolean> {
		return this.lookAheadTask(() =>
			this.guessTask(() => this.#arrowSignature(conditionalArm, body)),
		);
	}

	*#arrowSignature(conditionalArm: boolean, body: ArrowBody): TypeTask<boolean> {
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
		if (this.at(Token.OpenBrace))
			return this.host.skipBrackets(body) && this.at(Token.Colon);
		yield body;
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

	/**
	 * Erases the type parameters of an arrow function. Those on more lines leave the `(` after them
	 * in their place, next to a word that a line break would end a statement or an operator at.
	 * Returns whether that is so.
	 */
	*arrowTypeParameters(): TypeTask<boolean> {
		if (!this.at(Token.LessThan)) return false;
		const { start, end: before } = this;
		yield* this.typeParametersRaw() ?? NOTHING;
		const isMoved =
			this.at(Token.OpenParen) &&
			hasLineBreak(this.scanner.lineStarts, start, this.start) &&
			// No name can be before an operand, so what ends like one of these is that word.
			/(?:async|return|throw|yield)$/.test(
				this.scanner.text.slice(Math.max(0, before - 6), before),
			);
		this.erase(start, this.end, isMoved ? "(" : undefined);
		if (isMoved) this.erase(this.start, this.scanner.tokenEnd);
		return isMoved;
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

function hasLineBreak(lines: Integers, start: number, end: number): boolean {
	const { values, length } = lines;
	let low = 0;
	let high = length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (values[middle]! <= start) low = middle + 1;
		else high = middle;
	}
	return low < length && values[low]! <= end;
}
