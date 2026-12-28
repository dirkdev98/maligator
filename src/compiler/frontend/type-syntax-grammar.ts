import { dropFrom, newIntegers, popFrom, pushTo } from "./columns.ts";
import { Rejection } from "./rejection.ts";
import type { RejectionKind } from "./rejection.ts";
import type { Scanner } from "./scanner.ts";
import { isIdentifierOrKeyword, Token, TokenFlag } from "./tokens.ts";

export type ErasedExpression =
	| "assignment"
	| "heritage"
	| "arrow-body"
	| "async-arrow-body";
/** What is left of an entry of the type grammar when an expression has to be parsed first. */
export type TypeTask<T = void> = Generator<ErasedExpression, T, void>;
/**
 * What an entry gives right away, or the rest of it. Hardly any type has an expression in it, and
 * a generator for each of them was half of what a parse allocates.
 */
export type TypeResult<T> = T | TypeTask<T>;

/** For `yield*` on an entry that has nothing left. */
export const NOTHING: ReadonlyArray<never> = [];

export interface TypeSyntaxHost {
	readonly scanner: Pick<
		Scanner,
		| "text"
		| "token"
		| "flags"
		| "tokenStart"
		| "pos"
		| "previousEnd"
		| "scan"
		| "rescanLessThan"
		| "rescanTemplateContinuation"
		| "reportInvalidTemplateEscape"
		| "followsWord"
		| "lineStarts"
	>;
	mark(): void;
	reset(): void;
	commit(): void;
	erase(start: number, end: number, replacement?: string, before?: number): void;
	reject(kind: RejectionKind, message: string, start: number, end: number): never;
	parenFollower(): Token | undefined;
	/** Where each `<` is that a guess has read and that can't start the type arguments of a value. */
	readonly comparisons: Set<number>;
	/** Skips what the current bracket is around, which can be the block of an arrow function. */
	skipBrackets(block?: "arrow-body" | "async-arrow-body"): boolean;
	rememberReturnType?(start: number): void;
	resumeReturnType?(start: number): boolean;
}

const noMatch = new Error("Type syntax did not match");

const TypeFrame = {
	arguments: 0,
	parameters: 1,
	type: 2,
	signature: 3,
	binding: 4,
	members: 5,
	index: 6,
	propertyName: 7,
	property: 8,
	functionResult: 9,
	conditional: 10,
	intersection: 11,
	conditionalQuestion: 12,
	conditionalColon: 13,
	inferConstraint: 14,
	postfix: 15,
	indexClose: 16,
	parenClose: 17,
	argumentEnd: 18,
	typeParameter: 19,
	typeParameterDefault: 20,
	typeParameterEnd: 21,
	signatureStart: 22,
	signatureParameter: 23,
	signatureAnnotation: 24,
	signatureParameterEnd: 25,
	bindingItem: 26,
	bindingProperty: 27,
	bindingDefault: 28,
	tupleItemEnd: 30,
	templateSubstitutionEnd: 32,
	memberEnd: 33,
	mappedAlias: 34,
	mappedValue: 35,
	mappedEnd: 36,
	indexResult: 37,
	propertyAnnotation: 38,
	propertyEnd: 39,
	computedPropertyEnd: 40,
	bindingAfterDefault: 41,
} as const;

/** What a signature is of, and then what the parameter is that is read. */
export const SignatureFlag = {
	/** It can have a return type, which a function type has behind an arrow instead. */
	returns: 1,
	constructor: 2,
	accessor: 4,
	first: 8,
	rest: 16,
	receiver: 32,
} as const;
const SIGNATURE_KIND =
	SignatureFlag.returns | SignatureFlag.constructor | SignatureFlag.accessor;

const NOT_GENERIC = SignatureFlag.constructor | SignatureFlag.accessor;
const NOT_OPTIONAL = SignatureFlag.rest | SignatureFlag.receiver | SignatureFlag.accessor;

/** What a member without a body turned out to be. */
export const MemberShape = { bare: 0, annotated: 1, method: 2, constructor: 3 } as const;
export type MemberShape = (typeof MemberShape)[keyof typeof MemberShape];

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

/** Shared cursor and type grammar for the runtime seams and wholly erased declarations. */
export class TypeGrammar {
	protected readonly scanner: TypeSyntaxHost["scanner"];
	protected readonly host: TypeSyntaxHost;
	readonly #frames = newIntegers();
	readonly #inferMarks = newIntegers();
	#memberShape: MemberShape = MemberShape.bare;
	/** Whether the current token is in a declaration of code that is elsewhere. */
	protected isAmbient = false;
	#guessing = 0;
	#probingReturn = false;
	#skippedReturnExpression = false;
	#erased: ErasedExpression | undefined;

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
		return this.host.reject(kind, message, this.start, this.scanner.pos);
	}

	protected unsupported(syntax: string, start = this.start): never {
		return this.host.reject(
			"unsupported",
			`TypeScript ${syntax} is not supported in strip-only mode`,
			start,
			this.scanner.pos,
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

	protected lookAhead<T>(read: () => T): T {
		this.host.mark();
		try {
			return read();
		} finally {
			this.host.reset();
		}
	}

	protected lookAheadTask(read: () => TypeResult<boolean>): TypeResult<boolean> {
		let found: TypeResult<boolean> = false;
		this.host.mark();
		try {
			found = read();
		} finally {
			if (typeof found === "boolean") this.host.reset();
		}
		return typeof found === "boolean" ? found : this.#restOfLookAhead(found);
	}

	*#restOfLookAhead(task: TypeTask<boolean>): TypeTask<boolean> {
		try {
			return yield* task;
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
	protected guessTask(read: () => TypeResult<boolean>): TypeResult<boolean> {
		let matched: TypeResult<boolean> = false;
		this.host.mark();
		this.#guessing++;
		try {
			matched = read();
		} catch (error) {
			if (!this.#isSyntaxFailure(error)) throw error;
		} finally {
			if (typeof matched === "boolean") this.#endGuess(matched);
		}
		return typeof matched === "boolean" ? matched : this.#restOfGuess(matched);
	}

	*#restOfGuess(task: TypeTask<boolean>): TypeTask<boolean> {
		let matched = false;
		try {
			matched = yield* task;
		} catch (error) {
			if (!this.#isSyntaxFailure(error)) throw error;
		} finally {
			this.#endGuess(matched);
		}
		return matched;
	}

	#endGuess(matched: boolean): void {
		this.#guessing--;
		if (matched) this.host.commit();
		else this.host.reset();
	}

	/** Has a generator go on with an entry, whether something is left of that or not. */
	protected *finish(result: TypeResult<boolean>): TypeTask<boolean> {
		return typeof result === "boolean" ? result : yield* result;
	}

	#isSyntaxFailure(error: unknown): boolean {
		return error === noMatch || (error instanceof Rejection && error.kind === "syntax");
	}

	/** Erases what can come after a value, which `before` is the end of then. */
	protected erase(
		start: number,
		end = this.end,
		replacement?: string,
		before?: number,
	): void {
		this.host.erase(start, end, replacement, before);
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

	protected typeArgumentsRaw(): TypeTask | undefined {
		return this.#run(TypeFrame.arguments);
	}

	protected typeParametersRaw(): TypeTask | undefined {
		return this.#run(TypeFrame.parameters);
	}

	protected readType(predicate = false): TypeTask | undefined {
		return this.#run(TypeFrame.type, predicate ? 3 : 1);
	}

	protected probeReturnType(end: Token): TypeTask | undefined {
		const start = this.start;
		this.#probingReturn = true;
		this.#skippedReturnExpression = false;
		let rest: TypeTask | undefined;
		try {
			rest = this.readType(true);
			if (rest === undefined) this.#rememberReturnType(start, end);
		} finally {
			if (rest === undefined) this.#probingReturn = false;
		}
		return rest && this.#restOfReturnType(rest, start, end);
	}

	*#restOfReturnType(rest: TypeTask, start: number, end: Token): TypeTask {
		try {
			yield* rest;
			this.#rememberReturnType(start, end);
		} finally {
			this.#probingReturn = false;
		}
	}

	#rememberReturnType(start: number, end: Token): void {
		if (!this.#skippedReturnExpression && this.at(end))
			this.host.rememberReturnType?.(start);
	}

	protected returnType(): TypeTask | undefined {
		return this.host.resumeReturnType?.(this.start) === true
			? undefined
			: this.readType(true);
	}

	protected signature(kind: number = SignatureFlag.returns): TypeTask | undefined {
		return this.#run(TypeFrame.signature, kind);
	}

	protected binding(): TypeTask | undefined {
		return this.#run(TypeFrame.binding);
	}

	protected typeMembers(): TypeTask | undefined {
		return this.#run(TypeFrame.members);
	}

	protected indexSignature(): TypeTask | undefined {
		return this.#run(TypeFrame.index);
	}

	/** Reads the name of a class member. */
	protected memberName(): TypeTask | undefined {
		return this.#run(TypeFrame.propertyName, 1);
	}

	protected *memberSignature(): TypeTask<MemberShape> {
		yield* this.#run(TypeFrame.property, 1) ?? NOTHING;
		return this.#memberShape;
	}

	/** Reads all of `step`, or up to the first expression in it, and then returns the rest. */
	#run(step: number, flags = 0): TypeTask | undefined {
		const base = this.#frames.length;
		const guessBase = this.#inferMarks.length;
		pushTo(this.#frames, flags, step);
		let erased: ErasedExpression | undefined;
		try {
			erased = this.#advance(base, guessBase);
		} catch (error) {
			this.#abandon(base, guessBase);
			throw error;
		}
		return erased && this.#restOfRun(erased, base, guessBase);
	}

	*#restOfRun(
		erased: ErasedExpression | undefined,
		base: number,
		guessBase: number,
	): TypeTask {
		try {
			while (erased !== undefined) {
				try {
					yield erased;
				} catch (error) {
					this.#retry(error, guessBase);
				}
				erased = this.#advance(base, guessBase);
			}
		} finally {
			this.#abandon(base, guessBase);
		}
	}

	/** Returns the expression to parse next, or nothing if the frames from `base` on are done. */
	#advance(base: number, guessBase: number): ErasedExpression | undefined {
		const frames = this.#frames;
		while (frames.length > base) {
			try {
				this.#step(popFrom(frames), popFrom(frames));
			} catch (error) {
				this.#retry(error, guessBase);
				continue;
			}
			const erased = this.#erased;
			if (erased !== undefined) {
				this.#erased = undefined;
				return erased;
			}
		}
		return undefined;
	}

	/** Goes back to the last guess about an `infer`, if `error` can be of that. */
	#retry(error: unknown, guessBase: number): void {
		if (this.#inferMarks.length === guessBase || !this.#isSyntaxFailure(error))
			throw error;
		this.#dropFrames(popFrom(this.#inferMarks));
		this.#guessing--;
		this.host.reset();
	}

	#abandon(base: number, guessBase: number): void {
		this.#dropFrames(base);
		while (this.#inferMarks.length > guessBase) {
			popFrom(this.#inferMarks);
			this.#guessing--;
			this.host.reset();
		}
	}

	/**
	 * Drops the frames from `base` on, as what comes next is wrong in all of them. Type arguments
	 * among those are none on their own either, whatever is around them. Without a note of that, each
	 * `<` of a list of comparisons has a guess that reads the rest of the list as types.
	 */
	#dropFrames(base: number): void {
		const { values, length } = this.#frames;
		if (this.#guessing > 0)
			for (let at = base; at < length; at += 2)
				// Nobody asks again about the ones that a guess started with.
				if (at > 0 && values[at + 1] === TypeFrame.argumentEnd)
					this.host.comparisons.add(values[at]!);
		this.#frames.length = base;
	}

	/** Ends the type arguments that started at `start`. */
	#endArguments(start: number): void {
		const isClosed = this.take(Token.GreaterThan);
		if (
			this.#guessing > 0 &&
			this.#frames.length > 0 &&
			!(isClosed && this.endsExpression())
		)
			this.host.comparisons.add(start);
		if (!isClosed) this.fail("Expected '>' after type arguments");
	}

	/** Whether what comes after `>` says that it ended type arguments and compared nothing. */
	protected endsExpression(): boolean {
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

	#step(step: number, flags: number): void {
		const frames = this.#frames;
		switch (step) {
			case TypeFrame.type:
				if ((flags & 2) !== 0 && this.#predicate()) return;
				if (this.functionTypeStart()) {
					if (this.takeWord(Token.Abstract))
						this.expectWord(Token.New, "Expected 'new' after 'abstract'");
					else this.takeWord(Token.New);
					pushTo(frames, 0, TypeFrame.functionResult, 0, TypeFrame.signature);
					return;
				}
				pushTo(frames, flags & 1, TypeFrame.conditional);
				this.#intersection(flags & 1, this.take(Token.Bar));
				return;
			case TypeFrame.intersection:
				if (this.take(Token.Ampersand)) this.#operator(flags, true);
				else if (this.take(Token.Bar)) this.#intersection(flags, true);
				return;
			case TypeFrame.conditional:
				if (flags !== 0 && !this.lineBreak && this.takeWord(Token.Extends))
					pushTo(frames, 0, TypeFrame.conditionalQuestion, 0, TypeFrame.type);
				return;
			case TypeFrame.conditionalQuestion:
				this.expect(Token.Question, "Expected '?' in conditional type");
				pushTo(frames, 0, TypeFrame.conditionalColon, 1, TypeFrame.type);
				return;
			case TypeFrame.conditionalColon:
				this.expect(Token.Colon, "Expected ':' in conditional type");
				pushTo(frames, 1, TypeFrame.type);
				return;
			case TypeFrame.inferConstraint: {
				const isCondition = (flags & 1) !== 0 && this.at(Token.Question);
				if ((flags & 2) !== 0) {
					popFrom(this.#inferMarks);
					this.#guessing--;
					if (isCondition) this.host.reset();
					else this.host.commit();
				} else if (isCondition) {
					// It belongs to the type around it, in place of the two frames that wait for that.
					dropFrom(frames, 4);
					this.#step(TypeFrame.conditionalQuestion, 0);
				}
				return;
			}
			case TypeFrame.postfix:
				this.#postfix(flags);
				return;
			case TypeFrame.indexClose:
				this.expect(Token.CloseBracket, "Expected ']' after indexed access type");
				this.#postfix(flags);
				return;
			case TypeFrame.parenClose:
				this.expect(Token.CloseParen, "Expected ')' after parenthesized type");
				return;
			case TypeFrame.arguments: {
				const { start } = this;
				this.scanner.rescanLessThan();
				this.expect(Token.LessThan, "Expected '<' before type arguments");
				pushTo(frames, start, TypeFrame.argumentEnd, 1, TypeFrame.type);
				return;
			}
			case TypeFrame.argumentEnd:
				if (this.take(Token.Comma) && !this.at(Token.GreaterThan))
					pushTo(frames, flags, TypeFrame.argumentEnd, 1, TypeFrame.type);
				else this.#endArguments(flags);
				return;
			case TypeFrame.parameters:
				this.expect(Token.LessThan, "Expected '<' before type parameters");
				this.#typeParameter();
				return;
			case TypeFrame.typeParameter:
				this.#typeParameter();
				return;
			case TypeFrame.typeParameterDefault:
				if (this.take(Token.Equals))
					pushTo(frames, 0, TypeFrame.typeParameterEnd, 1, TypeFrame.type);
				else this.#typeParameterEnd();
				return;
			case TypeFrame.typeParameterEnd:
				this.#typeParameterEnd();
				return;
			case TypeFrame.functionResult:
				this.expect(
					Token.EqualsGreaterThan,
					"Expected '=>' in function or constructor type",
				);
				pushTo(frames, 3, TypeFrame.type);
				return;
			case TypeFrame.signature:
				if (this.at(Token.LessThan) && (flags & NOT_GENERIC) !== 0)
					this.fail("Unexpected type parameters");
				if (this.at(Token.LessThan))
					pushTo(frames, flags, TypeFrame.signatureStart, 0, TypeFrame.parameters);
				else this.#signatureStart(flags);
				return;
			case TypeFrame.signatureStart:
				this.#signatureStart(flags);
				return;
			case TypeFrame.signatureParameter:
				this.#signatureParameter(flags);
				return;
			case TypeFrame.signatureAnnotation:
				this.#signatureAnnotation(flags);
				return;
			case TypeFrame.signatureParameterEnd:
				this.#signatureParameterEnd(flags);
				return;
			case TypeFrame.binding:
				if (this.at(Token.OpenBrace) || this.at(Token.OpenBracket)) {
					const object = this.at(Token.OpenBrace);
					this.scan();
					this.#bindingItem(Number(object));
				} else this.name("Expected a binding name");
				return;
			case TypeFrame.bindingItem:
				this.#bindingItem(flags);
				return;
			case TypeFrame.bindingProperty:
				if (this.take(Token.Colon))
					pushTo(frames, flags & 1, TypeFrame.bindingDefault, 0, TypeFrame.binding);
				else {
					if ((flags & 2) === 0) this.fail("Expected ':' after binding property name");
					this.#bindingDefault(flags & 1);
				}
				return;
			case TypeFrame.bindingAfterDefault:
				this.#endBindingItem(flags);
				return;
			case TypeFrame.computedPropertyEnd:
				this.expect(Token.CloseBracket, "Expected ']' after computed property name");
				return;
			case TypeFrame.bindingDefault:
				this.#bindingDefault(flags);
				return;
			case TypeFrame.tupleItemEnd:
				if ((flags & 2) === 0 && !this.lineBreak && this.take(Token.Question)) flags |= 4;
				if ((flags & 5) === 5) this.fail("A tuple rest element cannot be optional");
				if (this.take(Token.Comma)) this.#tupleItem();
				else this.expect(Token.CloseBracket, "Expected ']' after tuple type");
				return;
			case TypeFrame.templateSubstitutionEnd:
				if (!this.at(Token.CloseBrace))
					this.fail("Expected '}' in template literal type");
				this.scanner.rescanTemplateContinuation();
				this.#templatePiece();
				return;
			case TypeFrame.members:
				this.#member();
				return;
			case TypeFrame.memberEnd:
				this.memberEnd();
				this.#member();
				return;
			case TypeFrame.mappedAlias:
				if (this.takeWord(Token.As))
					pushTo(frames, 0, TypeFrame.mappedValue, 1, TypeFrame.type);
				else this.#mappedValue();
				return;
			case TypeFrame.mappedValue:
				this.#mappedValue();
				return;
			case TypeFrame.mappedEnd:
				this.memberEnd();
				this.expect(Token.CloseBrace, "Expected '}' after mapped type");
				return;
			case TypeFrame.index:
				this.scan();
				this.name("Expected an index parameter");
				this.expect(Token.Colon, "Expected ':' after index parameter name");
				pushTo(frames, 0, TypeFrame.indexResult, 1, TypeFrame.type);
				return;
			case TypeFrame.indexResult:
				this.expect(Token.CloseBracket, "Expected ']' after index parameter");
				this.expect(Token.Colon, "Expected a return type for index signature");
				pushTo(frames, 1, TypeFrame.type);
				return;
			case TypeFrame.propertyName:
				this.#propertyName(flags !== 0);
				return;
			case TypeFrame.property:
				this.#property(flags !== 0);
				return;
			case TypeFrame.propertyAnnotation:
				this.#propertyAnnotation(flags);
				return;
			case TypeFrame.propertyEnd:
				this.#memberShape = flags as MemberShape;
				return;
			default:
				throw new Error("Unknown TypeScript grammar continuation");
		}
	}

	#typeParameter(): void {
		while (this.typeParameterModifier()) this.scan();
		this.name("Expected a type parameter");
		if (this.takeWord(Token.Extends))
			pushTo(this.#frames, 0, TypeFrame.typeParameterDefault, 1, TypeFrame.type);
		else this.#step(TypeFrame.typeParameterDefault, 0);
	}

	#typeParameterEnd(): void {
		if (this.take(Token.Comma) && !this.at(Token.GreaterThan))
			pushTo(this.#frames, 0, TypeFrame.typeParameter);
		else this.expect(Token.GreaterThan, "Expected '>' after type parameters");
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

	#intersection(flags: number, afterBar: boolean): void {
		const leading = this.take(Token.Ampersand);
		this.#operator(flags, afterBar || leading);
	}

	#operator(flags: number, afterSeparator: boolean): void {
		const frames = this.#frames;
		pushTo(frames, flags, TypeFrame.intersection);
		if (afterSeparator && this.functionTypeStart())
			this.fail("Parenthesize a function or constructor type in a union or intersection");
		while (this.takeWord(Token.Keyof));
		if (this.takeWord(Token.Unique)) {
			this.expectWord(Token.Symbol, "Expected 'symbol' after 'unique'");
			return;
		}
		if (this.takeWord(Token.Infer)) {
			this.name("Expected an inferred type parameter");
			if (this.word(Token.Extends)) {
				// Behind a line break it can be the name of the next member. Anywhere else a type follows
				// it, so that only what comes after that has to tell a constraint from a condition.
				if (this.lineBreak) {
					this.host.mark();
					this.#guessing++;
					pushTo(this.#inferMarks, frames.length);
					flags |= 2;
				}
				this.scan();
				pushTo(frames, flags, TypeFrame.inferConstraint, 0, TypeFrame.type);
			}
			return;
		}
		const readonly = this.takeWord(Token.Readonly);
		this.#primary(readonly ? 2 : 0);
	}

	#postfix(flags: number): void {
		while (!this.lineBreak && this.take(Token.OpenBracket)) {
			if (!this.take(Token.CloseBracket)) {
				pushTo(this.#frames, flags & 2, TypeFrame.indexClose, 1, TypeFrame.type);
				return;
			}
			flags |= 1;
		}
		if (flags === 2) this.fail("'readonly' requires an array or tuple type");
	}

	#primary(postfix: number): void {
		const frames = this.#frames;
		const token = this.token;
		switch (token) {
			case Token.OpenParen:
				this.scan();
				pushTo(frames, postfix, TypeFrame.postfix, 0, TypeFrame.parenClose);
				pushTo(frames, 1, TypeFrame.type);
				return;
			case Token.OpenBrace:
				this.scan();
				pushTo(frames, postfix, TypeFrame.postfix);
				this.#objectType();
				return;
			case Token.OpenBracket:
				this.scan();
				pushTo(frames, postfix | 1, TypeFrame.postfix);
				this.#tupleItem();
				return;
			case Token.TemplateHead:
				pushTo(frames, postfix, TypeFrame.postfix);
				this.#templatePiece();
				return;
			case Token.NoSubstitutionTemplate:
				this.scanner.reportInvalidTemplateEscape();
				this.scan();
				break;
			case Token.Typeof:
				this.expectWord(Token.Typeof, "Expected unescaped 'typeof'");
				if (this.word(Token.Import)) this.importType();
				else this.entityName(true);
				this.#referenceTail(postfix);
				return;
			case Token.Import:
				this.importType();
				this.#referenceTail(postfix);
				return;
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
					if (!this.at(Token.Dot)) break;
					this.qualifiedTail();
				} else this.entityName();
				this.#referenceTail(postfix);
				return;
		}
		this.#postfix(postfix);
	}

	#referenceTail(postfix: number): void {
		if (!this.lineBreak && this.angle())
			pushTo(this.#frames, postfix, TypeFrame.postfix, 0, TypeFrame.arguments);
		else this.#postfix(postfix);
	}

	#predicate(): boolean {
		if (
			this.word(Token.Asserts) &&
			this.lookAhead(() => {
				this.scan();
				return !this.lineBreak && (isTypeName(this.token) || this.at(Token.This));
			})
		) {
			this.scan();
			if (!this.takeWord(Token.This)) this.name();
			if (this.takeWord(Token.Is)) pushTo(this.#frames, 1, TypeFrame.type);
			return true;
		}
		if (
			(isTypeName(this.token) || this.word(Token.This)) &&
			this.scanner.followsWord("is", true)
		) {
			this.scan();
			this.scan();
			pushTo(this.#frames, 1, TypeFrame.type);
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
						if (!this.host.skipBrackets()) return false;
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

	#signatureStart(flags: number): void {
		this.expect(Token.OpenParen, "Expected '(' before signature parameters");
		this.#signatureParameter(flags | SignatureFlag.first);
	}

	#signatureParameter(flags: number): void {
		if (this.at(Token.CloseParen)) {
			this.#signatureClose(flags);
			return;
		}
		if (this.take(Token.DotDotDot)) flags |= SignatureFlag.rest;
		if (isTypeModifier(this.token) && this.modifierFollower()) {
			if ((flags & SignatureFlag.constructor) !== 0) this.rejectParameterProperty();
			this.fail("Unexpected modifier on a type signature parameter");
		}
		if (this.takeWord(Token.This)) {
			if ((flags & ~SignatureFlag.returns) !== SignatureFlag.first)
				this.fail("Unexpected 'this' parameter");
			this.#signatureAnnotation(flags | SignatureFlag.receiver);
		} else
			pushTo(this.#frames, flags, TypeFrame.signatureAnnotation, 0, TypeFrame.binding);
	}

	#signatureAnnotation(flags: number): void {
		if (this.take(Token.Question) && (flags & NOT_OPTIONAL) !== 0)
			this.fail("Unexpected optional signature parameter");
		if (this.take(Token.Colon))
			pushTo(this.#frames, flags, TypeFrame.signatureParameterEnd, 1, TypeFrame.type);
		else this.#signatureParameterEnd(flags);
	}

	#signatureParameterEnd(flags: number): void {
		if (this.at(Token.Equals))
			this.fail("A signature parameter cannot have an initializer");
		if (this.take(Token.Comma)) {
			// TypeScript lets the comma behind it be in a declaration of code that is elsewhere.
			if (
				(flags & SignatureFlag.rest) !== 0 &&
				!(this.isAmbient && this.at(Token.CloseParen))
			)
				this.fail("A rest parameter must be last");
			pushTo(this.#frames, flags & SIGNATURE_KIND, TypeFrame.signatureParameter);
		} else this.#signatureClose(flags);
	}

	#signatureClose(flags: number): void {
		this.expect(Token.CloseParen, "Expected ')' after signature parameters");
		if ((flags & SignatureFlag.returns) !== 0 && this.take(Token.Colon))
			pushTo(this.#frames, 3, TypeFrame.type);
	}

	#bindingItem(flags: number): void {
		const object = flags !== 0;
		const close = object ? Token.CloseBrace : Token.CloseBracket;
		while (!object && this.take(Token.Comma));
		if (this.take(close)) return;
		if (this.take(Token.DotDotDot)) {
			if (object && !isTypeName(this.token)) this.fail("Expected a name after '...'");
			pushTo(this.#frames, flags | 2, TypeFrame.bindingDefault, 0, TypeFrame.binding);
		} else if (object) {
			const shorthand = isTypeName(this.token);
			pushTo(
				this.#frames,
				shorthand ? 3 : 1,
				TypeFrame.bindingProperty,
				0,
				TypeFrame.propertyName,
			);
		} else pushTo(this.#frames, flags, TypeFrame.bindingDefault, 0, TypeFrame.binding);
	}

	#bindingDefault(flags: number): void {
		if (this.take(Token.Equals)) {
			if ((flags & 2) !== 0) this.fail("A rest binding cannot have an initializer");
			pushTo(this.#frames, flags, TypeFrame.bindingAfterDefault);
			this.#erased = "assignment";
		} else this.#endBindingItem(flags);
	}

	#endBindingItem(flags: number): void {
		if (this.take(Token.Comma)) {
			if ((flags & 2) !== 0) this.fail("A rest binding must be last");
			pushTo(this.#frames, flags, TypeFrame.bindingItem);
		} else if ((flags & 1) !== 0)
			this.expect(Token.CloseBrace, "Expected '}' after binding pattern");
		else this.expect(Token.CloseBracket, "Expected ']' after binding pattern");
	}

	#tupleItem(): void {
		if (this.take(Token.CloseBracket)) return;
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
			this.scan();
		}
		pushTo(
			this.#frames,
			Number(rest) | (labeled ? 2 : 0) | (optional ? 4 : 0),
			TypeFrame.tupleItemEnd,
			1,
			TypeFrame.type,
		);
	}

	#templatePiece(): void {
		this.scanner.reportInvalidTemplateEscape();
		if (this.take(Token.TemplateTail)) return;
		this.scan();
		pushTo(this.#frames, 0, TypeFrame.templateSubstitutionEnd, 1, TypeFrame.type);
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

	#objectType(): void {
		const mapped =
			(this.word(Token.Readonly) ||
				this.at(Token.OpenBracket) ||
				this.at(Token.Plus) ||
				this.at(Token.Minus)) &&
			this.lookAhead(() => {
				if (this.take(Token.Plus) || this.take(Token.Minus)) {
					if (!this.takeWord(Token.Readonly)) return false;
				} else this.takeWord(Token.Readonly);
				if (!this.take(Token.OpenBracket) || !isTypeName(this.token)) return false;
				this.scan();
				return this.word(Token.In);
			});
		if (!mapped) {
			this.#member();
			return;
		}
		if (this.take(Token.Plus) || this.take(Token.Minus))
			this.expectWord(Token.Readonly, "Expected 'readonly' after mapped type modifier");
		else this.takeWord(Token.Readonly);
		this.expect(Token.OpenBracket, "Expected '[' in mapped type");
		this.name("Expected a mapped type parameter");
		this.expectWord(Token.In, "Expected 'in' in mapped type");
		pushTo(this.#frames, 0, TypeFrame.mappedAlias, 1, TypeFrame.type);
	}

	#member(): void {
		if (this.take(Token.CloseBrace)) return;
		const frames = this.#frames;
		pushTo(frames, 0, TypeFrame.memberEnd);
		if (
			this.at(Token.OpenParen) ||
			this.at(Token.LessThan) ||
			(this.word(Token.New) && this.signatureFollower())
		) {
			this.takeWord(Token.New);
			pushTo(frames, SignatureFlag.returns, TypeFrame.signature);
		} else {
			if (this.word(Token.Readonly) && this.modifierFollower()) this.scan();
			pushTo(
				frames,
				0,
				this.indexSignatureStart() ? TypeFrame.index : TypeFrame.property,
			);
		}
	}

	#mappedValue(): void {
		this.expect(Token.CloseBracket, "Expected ']' after mapped type parameter");
		if (this.take(Token.Plus) || this.take(Token.Minus))
			this.expect(Token.Question, "Expected '?' after mapped type modifier");
		else this.take(Token.Question);
		if (this.take(Token.Colon))
			pushTo(this.#frames, 0, TypeFrame.mappedEnd, 1, TypeFrame.type);
		else this.#step(TypeFrame.mappedEnd, 0);
	}

	protected modifierFollower(): boolean {
		// Only the words of TypeScript itself have to be on the line of what they are for.
		const isJavaScript =
			this.at(Token.Static) || this.at(Token.Get) || this.at(Token.Set);
		const next = this.peek(!isJavaScript);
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

	#propertyName(privateAllowed: boolean): void {
		if (this.#probingReturn && this.at(Token.OpenBracket)) {
			this.#skippedReturnExpression = true;
			// A head probe asks where the return type ends. The winning parse checks the key.
			if (!this.host.skipBrackets())
				this.fail("Expected ']' after computed property name");
			return;
		}
		if (this.take(Token.OpenBracket)) {
			pushTo(this.#frames, 0, TypeFrame.computedPropertyEnd);
			this.#erased = "assignment";
		} else {
			if (!isPropertyName(this.token) && !(privateAllowed && this.at(Token.PrivateName)))
				this.fail("Expected a property name");
			this.scan();
		}
	}

	#property(classMember: boolean): void {
		const isSetter = this.word(Token.Set);
		let kind: number = SignatureFlag.returns;
		if ((isSetter || this.word(Token.Get)) && this.modifierFollower()) {
			kind = SignatureFlag.accessor | (isSetter ? 0 : SignatureFlag.returns);
			this.scan();
		} else if (classMember && this.word(Token.Constructor)) {
			if (!this.signatureFollower()) this.fail("Expected '(' after 'constructor'");
			kind = SignatureFlag.constructor;
		}
		pushTo(
			this.#frames,
			kind,
			TypeFrame.propertyAnnotation,
			Number(classMember),
			TypeFrame.propertyName,
		);
	}

	#propertyAnnotation(kind: number): void {
		const isAccessor = (kind & SignatureFlag.accessor) !== 0;
		if (!isAccessor) this.take(Token.Question);
		if (isAccessor || this.at(Token.OpenParen) || this.at(Token.LessThan)) {
			pushTo(
				this.#frames,
				kind === SignatureFlag.constructor ? MemberShape.constructor : MemberShape.method,
				TypeFrame.propertyEnd,
				kind,
				TypeFrame.signature,
			);
		} else if (this.take(Token.Colon)) {
			pushTo(
				this.#frames,
				MemberShape.annotated,
				TypeFrame.propertyEnd,
				1,
				TypeFrame.type,
			);
		} else this.#memberShape = MemberShape.bare;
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
