import { lastOf, newIntegers, pushTo } from "./columns.ts";
import { Token, TokenFlag } from "./tokens.ts";
import {
	isPropertyName,
	isTypeModifier,
	isTypeName,
	MemberShape,
	NOTHING,
	SignatureFlag,
	TypeGrammar,
} from "./type-syntax-grammar.ts";
import type { TypeResult, TypeTask } from "./type-syntax-grammar.ts";

/** The words in front of the name of a class member. */
export const MemberModifier = {
	public: 1,
	private: 2,
	protected: 4,
	static: 8,
	abstract: 16,
	override: 32,
	readonly: 64,
	declare: 128,
} as const;
const ACCESSIBILITY =
	MemberModifier.public | MemberModifier.private | MemberModifier.protected;

interface ModifierRule {
	readonly bit: number;
	/** What can't be ahead of it: itself, what goes behind it, and what it doesn't go with. */
	readonly notBehind: number;
}

const accessibility = (bit: number): ModifierRule => ({
	bit,
	notBehind:
		ACCESSIBILITY |
		MemberModifier.static |
		MemberModifier.abstract |
		MemberModifier.override |
		MemberModifier.readonly,
});

const MODIFIER_RULES: ReadonlyMap<Token, ModifierRule> = new Map([
	[Token.Public, accessibility(MemberModifier.public)],
	[Token.Private, accessibility(MemberModifier.private)],
	[Token.Protected, accessibility(MemberModifier.protected)],
	[
		Token.Static,
		{
			bit: MemberModifier.static,
			notBehind:
				MemberModifier.static |
				MemberModifier.abstract |
				MemberModifier.override |
				MemberModifier.readonly,
		},
	],
	[
		Token.Abstract,
		{
			bit: MemberModifier.abstract,
			notBehind:
				MemberModifier.abstract |
				MemberModifier.private |
				MemberModifier.static |
				MemberModifier.override,
		},
	],
	[
		Token.Override,
		{
			bit: MemberModifier.override,
			notBehind:
				MemberModifier.override | MemberModifier.readonly | MemberModifier.declare,
		},
	],
	[Token.Readonly, { bit: MemberModifier.readonly, notBehind: MemberModifier.readonly }],
	[
		Token.Declare,
		{
			bit: MemberModifier.declare,
			notBehind: MemberModifier.declare | MemberModifier.override,
		},
	],
]);

export class TypeDeclarations extends TypeGrammar {
	readonly #namespaces = newIntegers();

	tryDeclaration(prologue = false): TypeResult<boolean> {
		return this.#mayDeclare() && this.#declarationStatement(prologue);
	}

	/** Whether the current token can start a declaration that is only types. */
	#mayDeclare(): boolean {
		switch (this.token) {
			case Token.Type:
			case Token.Interface:
			case Token.Namespace:
			case Token.Module:
			case Token.Declare:
			case Token.Enum:
				return true;
			case Token.Const:
				return this.scanner.followsWord("enum", false);
			default:
				return false;
		}
	}

	*#declarationStatement(prologue: boolean): TypeTask<boolean> {
		const start = this.start;
		const base = this.#namespaces.length;
		if (!(yield* this.declaration(false))) return false;
		yield* this.#namespaceMembers(base);
		this.eraseStatement(start, prologue);
		return true;
	}

	tryImportDeclaration(start: number, prologue = false): boolean {
		if (this.typeImportStart()) {
			this.scan();
			this.#rejectImportAssignment(start);
			this.typeImportClause();
			this.eraseStatement(start, prologue);
			return true;
		}
		this.#rejectImportAssignment(start);
		return false;
	}

	/** Also one of a type isn't erasable syntax for TypeScript where it isn't ambient. */
	#rejectImportAssignment(start: number): void {
		if (this.#atImportAssignment()) this.unsupported("import equals declaration", start);
	}

	#atImportAssignment(): boolean {
		return isTypeName(this.token) && this.peek() === Token.Equals;
	}

	tryExportDeclaration(
		start: number,
		isDefault = false,
		prologue = false,
	): TypeResult<boolean> {
		if (this.at(Token.Equals)) this.unsupported("export assignment", start);
		this.rejectDecorator();
		if (this.at(Token.Import) && !isDefault) {
			this.scan();
			if (this.typeImportStart()) this.scan();
			this.#rejectImportAssignment(start);
			this.fail("An import cannot be exported");
		}
		if (this.word(Token.Function) || this.word(Token.Async))
			return this.tryFunctionOverload(start, isDefault);
		if (isDefault)
			return this.#atDefaultInterface() && this.#defaultInterface(start, prologue);
		return this.#mayDeclare() && this.#exportStatement(start, prologue);
	}

	protected rejectDecorator(): void {
		if (this.at(Token.At)) this.reject("unsupported", "Decorators are unsupported");
	}

	/** Nothing else than its name can come after the word there, also on the next line. */
	#atDefaultInterface(): boolean {
		return this.word(Token.Interface) && this.nameFollows(false);
	}

	*#defaultInterface(start: number, prologue: boolean): TypeTask<boolean> {
		this.scan();
		yield* this.interfaceDeclaration();
		this.eraseStatement(start, prologue);
		return true;
	}

	*#exportStatement(start: number, prologue: boolean): TypeTask<boolean> {
		const base = this.#namespaces.length;
		if (!(yield* this.erasedExport(false, undefined, start))) return false;
		yield* this.#namespaceMembers(base);
		this.eraseStatement(start, prologue);
		return true;
	}

	tryTypeSpecifier(isImport: boolean): boolean {
		const start = this.start;
		if (!this.typeSpecifierStart()) return false;
		this.scan();
		this.specifier(isImport, true);
		this.take(Token.Comma);
		this.erase(start);
		return true;
	}

	*tryIndexSignature(start: number): TypeTask<boolean> {
		if (!this.indexSignatureStart()) return false;
		yield* this.indexSignature() ?? NOTHING;
		this.statementEnd();
		this.erase(start);
		return true;
	}

	/** Erases a member with one of the `modifiers` that have it be without any code. */
	*eraseMember(start: number, modifiers: number): TypeTask<void> {
		yield* this.erasedMember(modifiers);
		this.erase(start);
	}

	/** The bit of the modifier at the current token, which goes behind those of `modifiers`. */
	protected modifierBit(modifiers: number): number {
		const { bit, notBehind } = MODIFIER_RULES.get(this.token)!;
		if ((modifiers & notBehind) !== 0) this.fail("Unexpected modifier");
		return bit;
	}

	/** Rejects `modifiers` that no member can have which starts like the current token says. */
	protected checkMember(modifiers: number, isInAbstract: boolean): void {
		if (modifiers === 0) return;
		if ((modifiers & MemberModifier.abstract) !== 0 && !isInAbstract)
			this.fail("Only an abstract class can have an abstract member");
		let allowed = -1;
		if (this.#atPrivateMember())
			allowed = MemberModifier.static | MemberModifier.override | MemberModifier.readonly;
		else if (this.at(Token.OpenBrace)) allowed = MemberModifier.static;
		else if (this.indexSignatureStart())
			allowed = MemberModifier.static | MemberModifier.readonly;
		if ((modifiers & ~allowed) !== 0) this.fail("Unexpected modifier");
	}

	#atPrivateMember(): boolean {
		if (!this.at(Token.Asterisk) && !this.#atMemberKind())
			return this.at(Token.PrivateName);
		return this.lookAhead(() => {
			while (this.#atMemberKind() && this.modifierFollower()) this.scan();
			this.take(Token.Asterisk);
			return this.at(Token.PrivateName);
		});
	}

	#atMemberKind(): boolean {
		return (
			this.word(Token.Accessor) ||
			this.word(Token.Get) ||
			this.word(Token.Set) ||
			this.word(Token.Async)
		);
	}

	/** Rejects `modifiers` that only a field has, and for a constructor all but who can call it. */
	checkMethod(modifiers: number, isConstructor: boolean): void {
		const allowed = isConstructor
			? ACCESSIBILITY
			: ~(MemberModifier.readonly | MemberModifier.declare);
		if ((modifiers & ~allowed) !== 0) this.fail("Unexpected modifier of a method");
	}

	#overload(start: number): boolean {
		if (this.at(Token.OpenBrace)) return false;
		if (
			!this.at(Token.Semicolon) &&
			!this.lineBreak &&
			!this.at(Token.CloseBrace) &&
			!this.at(Token.EndOfFile)
		)
			return false;
		this.statementEnd();
		this.eraseStatement(start);
		return true;
	}

	/** Erases a method without a body, if the method that it is a signature of comes after it. */
	tryMemberOverload(start: number, modifiers: number): TypeResult<boolean> {
		const found = this.#probeMemberOverload();
		return found !== false && this.#memberOverload(found, start, modifiers);
	}

	#probeMemberOverload(): TypeResult<boolean> {
		return this.lookAheadTask(() => this.#memberOverloadHead());
	}

	*#memberOverload(
		found: TypeResult<boolean>,
		start: number,
		modifiers: number,
	): TypeTask<boolean> {
		if (!(yield* this.finish(found))) return false;
		return yield* this.finish(
			this.guessTask(() => this.#memberOverloadSignature(start, modifiers)),
		);
	}

	#memberOverloadHead(): TypeResult<boolean> {
		this.#takeAsync();
		if (this.at(Token.OpenBracket)) {
			if (!this.host.skipBrackets()) return false;
		} else if (isPropertyName(this.token) || this.at(Token.PrivateName)) this.scan();
		else return false;
		this.take(Token.Question);
		return this.#couldBeOverload();
	}

	/** Takes the `async` of a method, unless that is its name. */
	#takeAsync(): void {
		if (!this.word(Token.Async)) return;
		const next = this.peek(true);
		if (next === undefined) return;
		if (next === Token.OpenBracket || next === Token.PrivateName || isPropertyName(next))
			this.scan();
	}

	*#memberOverloadSignature(start: number, modifiers: number): TypeTask<boolean> {
		this.#takeAsync();
		const isConstructor =
			(modifiers & MemberModifier.static) === 0 && this.word(Token.Constructor);
		const key = this.#memberKey();
		yield* this.memberName() ?? NOTHING;
		const isOptional = !isConstructor && this.take(Token.Question);
		if (!this.at(Token.OpenParen) && !this.at(Token.LessThan)) return false;
		yield* (
			this.signature(isConstructor ? SignatureFlag.constructor : undefined) ?? NOTHING
		);
		this.checkMethod(modifiers, isConstructor);
		return this.#overload(start) && (isOptional || this.#methodFollows(key, modifiers));
	}

	/** The name of a member, as far as its text says which one that is. */
	#memberKey(): string | undefined {
		if (this.at(Token.OpenBracket)) return this.lookAhead(() => this.#computedKey());
		const key = this.#text();
		if (key.includes("\\")) return undefined;
		if (this.at(Token.NumericLiteral)) return String(Number(key.replaceAll("_", "")));
		return key.replace(/^["'`]|["'`]$/g, "");
	}

	/** The name in brackets, which is that of a plain member if it's a literal. */
	#computedKey(): string | undefined {
		this.scan();
		const isNegative = this.take(Token.Minus);
		const isLiteral =
			this.at(Token.NumericLiteral) ||
			(!isNegative &&
				(this.at(Token.StringLiteral) || this.at(Token.NoSubstitutionTemplate)));
		if (!isLiteral) return "[";
		const key = this.#memberKey();
		if (this.scan() !== Token.CloseBracket) return "[";
		return isNegative ? String(-Number(key)) : key;
	}

	#text(): string {
		return this.scanner.text.slice(this.start, this.scanner.pos);
	}

	/** Whether the method of a signature comes next, or one more signature of it. */
	#methodFollows(key: string | undefined, modifiers: number): boolean {
		return this.lookAhead(() => {
			let isStatic = false;
			while (
				(isTypeModifier(this.token) || this.word(Token.Static)) &&
				this.modifierFollower()
			) {
				isStatic ||= this.word(Token.Static);
				this.scan();
			}
			if (this.word(Token.Async) && this.modifierFollower()) this.scan();
			this.take(Token.Asterisk);
			const next = this.#memberKey();
			return (
				isStatic === ((modifiers & MemberModifier.static) !== 0) &&
				(key === undefined || next === undefined || key === next)
			);
		});
	}

	/** Signatures never introduce a JavaScript binding. */
	tryFunctionOverload(start = this.start, anonymous = false): TypeResult<boolean> {
		const async = this.word(Token.Async);
		if (!this.word(Token.Function) && !(async && this.peek(true) === Token.Function))
			return false;
		const found = this.#probeFunctionOverload(async, anonymous);
		return found !== false && this.#functionOverload(found, start, async, anonymous);
	}

	#probeFunctionOverload(async: boolean, anonymous: boolean): TypeResult<boolean> {
		return this.lookAheadTask(() => this.#functionOverloadHead(async, anonymous));
	}

	*#functionOverload(
		found: TypeResult<boolean>,
		start: number,
		async: boolean,
		anonymous: boolean,
	): TypeTask<boolean> {
		if (!(yield* this.finish(found))) return false;
		return yield* this.finish(
			this.guessTask(() => this.#functionOverloadSignature(start, async, anonymous)),
		);
	}

	#functionOverloadHead(async: boolean, anonymous: boolean): TypeResult<boolean> {
		if (async) this.scan();
		this.scan();
		if (isTypeName(this.token)) this.scan();
		else if (!anonymous) return false;
		return this.#couldBeOverload();
	}

	*#functionOverloadSignature(
		start: number,
		async: boolean,
		anonymous: boolean,
	): TypeTask<boolean> {
		if (async) this.scan();
		this.expectWord(Token.Function, "Expected 'function' in overload");
		const name = this.#functionName();
		if (!anonymous || name !== "") this.name("Expected a function name");
		yield* this.signature() ?? NOTHING;
		return this.#overload(start) && this.#functionFollows(name);
	}

	#functionName(): string {
		return isTypeName(this.token) ? this.#text() : "";
	}

	/** Whether the function of a signature comes next, or one more signature of it. */
	#functionFollows(name: string): boolean {
		return this.lookAhead(() => {
			if (this.takeWord(Token.Export)) this.takeWord(Token.Default);
			this.takeWord(Token.Async);
			if (!this.takeWord(Token.Function)) return false;
			this.take(Token.Asterisk);
			return this.#functionName() === name;
		});
	}

	#couldBeOverload(): TypeResult<boolean> {
		return this.at(Token.LessThan)
			? this.#couldBeGenericOverload()
			: this.#overloadFollows();
	}

	*#couldBeGenericOverload(): TypeTask<boolean> {
		return (
			(yield* this.finish(this.guessTask(() => this.#overloadTypeParameters()))) &&
			(yield* this.finish(this.#overloadFollows()))
		);
	}

	#overloadFollows(): TypeResult<boolean> {
		if (!this.at(Token.OpenParen)) return false;
		const follower = this.host.parenFollower();
		if (follower === Token.OpenBrace) return false;
		if (follower !== Token.Colon) return true;
		const returns = this.#probeReturn();
		return typeof returns === "boolean" ? !returns : this.#restIsOverload(returns);
	}

	*#restIsOverload(returns: TypeTask<boolean>): TypeTask<boolean> {
		return !(yield* returns);
	}

	#probeReturn(): TypeResult<boolean> {
		return this.guessTask(() => this.#returnsIntoBody());
	}

	*#overloadTypeParameters(): TypeTask<boolean> {
		yield* this.typeParametersRaw() ?? NOTHING;
		return true;
	}

	#returnsIntoBody(): TypeResult<boolean> {
		if (!this.host.skipBrackets()) return false;
		this.expect(Token.Colon, "Expected ':' before the return type");
		const rest = this.probeReturnType(Token.OpenBrace);
		return rest === undefined
			? this.at(Token.OpenBrace)
			: this.#restReturnsIntoBody(rest);
	}

	*#restReturnsIntoBody(rest: TypeTask): TypeTask<boolean> {
		yield* rest;
		return this.at(Token.OpenBrace);
	}

	protected *implementsClause(): TypeTask<void> {
		this.expectWord(Token.Implements, "Expected 'implements'");
		do {
			this.entityName();
			if (this.angle()) yield* this.typeArgumentsRaw() ?? NOTHING;
		} while (this.take(Token.Comma) && !this.at(Token.OpenBrace));
	}

	private eraseStatement(start: number, prologue = false): void {
		// The erased statement can be the only barrier to a continuation or a directive.
		const token = this.token;
		const separator =
			token === Token.OpenParen ||
			token === Token.OpenBracket ||
			token === Token.NoSubstitutionTemplate ||
			token === Token.TemplateHead ||
			token === Token.Plus ||
			token === Token.Minus ||
			token === Token.Slash ||
			token === Token.SlashEquals ||
			// Only a generic arrow function starts with it, whose `(` is what stays.
			token === Token.LessThan ||
			(token === Token.StringLiteral && !prologue);
		this.erase(start, this.end, separator ? ";" : undefined);
	}

	private *declaration(
		ambient: boolean,
		namespaceStart?: number,
		declarationStart = this.start,
	): TypeTask<boolean> {
		if (!this.word(Token.Declare) || !this.ambientFollows())
			return yield* this.#bareDeclaration(ambient, namespaceStart, declarationStart);
		this.scan();
		const { isAmbient } = this;
		this.isAmbient = true;
		try {
			if (!(yield* this.#bareDeclaration(true, namespaceStart, declarationStart)))
				this.fail("Expected an ambient declaration");
		} finally {
			this.isAmbient = isAmbient;
		}
		return true;
	}

	*#bareDeclaration(
		ambient: boolean,
		namespaceStart: number | undefined,
		declarationStart: number,
	): TypeTask<boolean> {
		if ((this.scanner.flags & TokenFlag.Escaped) !== 0) return false;
		const token = this.token;
		if (
			namespaceStart !== undefined &&
			(token === Token.Var ||
				token === Token.Let ||
				token === Token.Const ||
				token === Token.Enum ||
				token === Token.Abstract ||
				token === Token.Class ||
				token === Token.Function)
		)
			this.unsupported("namespace declaration", namespaceStart);
		switch (token) {
			case Token.Type:
				if (!this.nameFollows()) return false;
				this.scan();
				this.name();
				if (this.at(Token.LessThan)) yield* this.typeParametersRaw() ?? NOTHING;
				this.expect(Token.Equals, "Expected '=' in type alias");
				yield* this.readType() ?? NOTHING;
				this.statementEnd();
				return true;
			case Token.Interface:
				if (!this.nameFollows()) return false;
				this.scan();
				yield* this.interfaceDeclaration();
				return true;
			case Token.Namespace:
			case Token.Module: {
				const next = this.peek(true);
				if (next === undefined || (!isTypeName(next) && next !== Token.StringLiteral))
					return false;
				if (next === Token.StringLiteral && !this.at(Token.Module)) return false;
				if (next !== Token.StringLiteral && this.at(Token.Module))
					this.fail("Use 'namespace' for a named namespace");
				this.namespaceDeclaration(
					ambient,
					namespaceStart ?? (ambient ? undefined : declarationStart),
				);
				return true;
			}
			case Token.Global:
				if (!ambient || this.peek() !== Token.OpenBrace) return false;
				this.scan();
				this.namespaceBody(true);
				return true;
			case Token.Const:
				if (this.scanner.followsWord("enum", false)) {
					if (!ambient) this.unsupported("enum");
					this.scan();
					yield* this.enumDeclaration();
					return true;
				}
				break;
			case Token.Enum:
				if (!ambient) this.unsupported("enum");
				yield* this.enumDeclaration();
				return true;
			case Token.Abstract:
				if (!ambient || !this.scanner.followsWord("class", true)) return false;
				this.scan();
				yield* this.ambientClass(true);
				return true;
			case Token.Class:
				if (!ambient) return false;
				yield* this.ambientClass(false);
				return true;
			case Token.Function:
				if (!ambient) return false;
				yield* this.ambientFunction();
				return true;
		}
		if (ambient && (this.at(Token.Var) || this.at(Token.Let) || this.at(Token.Const))) {
			yield* this.ambientVariables();
			return true;
		}
		return false;
	}

	private nameFollows(sameLine = true): boolean {
		const next = this.peek(sameLine);
		return next !== undefined && isTypeName(next);
	}

	private ambientFollows(): boolean {
		switch (this.peek(true)) {
			case Token.Type:
			case Token.Interface:
			case Token.Namespace:
			case Token.Module:
			case Token.Global:
			case Token.Class:
			case Token.Abstract:
			case Token.Function:
			case Token.Enum:
			case Token.Var:
			case Token.Let:
			case Token.Const:
				return true;
			default:
				return false;
		}
	}

	private *interfaceDeclaration(): TypeTask<void> {
		this.name();
		if (this.at(Token.LessThan)) yield* this.typeParametersRaw() ?? NOTHING;
		if (this.takeWord(Token.Extends)) {
			do {
				this.entityName();
				if (this.angle()) yield* this.typeArgumentsRaw() ?? NOTHING;
			} while (this.take(Token.Comma) && !this.at(Token.OpenBrace));
		}
		this.expect(Token.OpenBrace, "Expected '{' for the interface body");
		yield* this.typeMembers() ?? NOTHING;
	}

	private namespaceDeclaration(
		ambient: boolean,
		namespaceStart: number | undefined,
	): void {
		const start = this.start;
		this.scan();
		if (this.take(Token.StringLiteral)) {
			if (!ambient)
				this.host.reject(
					"syntax",
					"A quoted module name requires an ambient declaration",
					start,
					this.end,
				);
			if (!this.at(Token.OpenBrace)) {
				this.statementEnd();
				return;
			}
		} else {
			this.name("Expected a namespace name");
			while (this.take(Token.Dot)) this.name("Expected a namespace name after '.'");
		}
		this.namespaceBody(ambient, namespaceStart);
	}

	private namespaceBody(ambient: boolean, namespaceStart?: number): void {
		this.expect(Token.OpenBrace, "Expected '{' for namespace body");
		pushTo(this.#namespaces, namespaceStart ?? -1, Number(ambient));
	}

	*#namespaceMembers(base: number): TypeTask<void> {
		const namespaces = this.#namespaces;
		try {
			while (namespaces.length > base) {
				if (this.take(Token.CloseBrace)) {
					namespaces.length -= 2;
					continue;
				}
				const ambient = lastOf(namespaces, 1) !== 0;
				this.isAmbient = ambient;
				const start = lastOf(namespaces, 2);
				const namespaceStart = start < 0 ? undefined : start;
				if (this.at(Token.EndOfFile)) this.fail("Expected '}' after namespace body");
				if (this.at(Token.Semicolon)) {
					if (namespaceStart !== undefined)
						this.unsupported("namespace declaration", namespaceStart);
					this.scan();
					continue;
				}
				if (this.takeWord(Token.Export)) {
					if (yield* this.erasedExport(ambient, namespaceStart)) continue;
				} else if (this.takeWord(Token.Import)) {
					if (this.typeImportStart()) {
						this.scan();
						if (!ambient) this.#rejectImportAssignment(namespaceStart ?? this.start);
						this.typeImportClause();
						continue;
					}
					if (ambient) {
						this.ambientImport();
						continue;
					}
					this.unsupported("namespace declaration", namespaceStart);
				} else if (yield* this.declaration(ambient, namespaceStart)) continue;
				if (ambient) this.fail("Expected a declaration in ambient namespace");
				this.unsupported("namespace declaration", namespaceStart);
			}
		} finally {
			namespaces.length = base;
			this.isAmbient = false;
		}
	}

	private ambientImport(): void {
		if (this.#atImportAssignment()) this.#importAssignment(false);
		else {
			if (!this.at(Token.StringLiteral)) {
				this.importBindings(false);
				this.expectWord(Token.From, "Expected 'from' in ambient import");
			}
			this.moduleSource();
		}
		this.statementEnd();
	}

	private *erasedExport(
		ambient: boolean,
		namespaceStart?: number,
		declarationStart = this.start,
	): TypeTask<boolean> {
		if (this.word(Token.Type)) {
			const next = this.peek();
			if (next === Token.OpenBrace || next === Token.Asterisk) {
				this.scan();
				if (this.take(Token.Asterisk)) {
					if (this.takeWord(Token.As)) this.moduleName();
					this.expectWord(Token.From, "Expected 'from' in type-only export");
					this.moduleSource();
				} else {
					this.namedBindings(false, true);
					if (this.takeWord(Token.From)) this.moduleSource();
				}
				this.statementEnd();
				return true;
			}
		}
		if (ambient) {
			if (this.takeWord(Token.Import)) {
				if (this.typeImportStart()) {
					this.scan();
					this.typeImportClause();
				} else this.ambientImport();
				return true;
			}
			if (this.take(Token.Equals)) {
				this.entityName();
				this.statementEnd();
				return true;
			}
			if (this.at(Token.OpenBrace)) {
				this.namedBindings(false, false);
				if (this.takeWord(Token.From)) this.moduleSource();
				this.statementEnd();
				return true;
			}
			if (this.take(Token.Asterisk)) {
				if (this.takeWord(Token.As)) this.moduleName();
				this.expectWord(Token.From, "Expected 'from' in ambient export");
				this.moduleSource();
				this.statementEnd();
				return true;
			}
			if (this.takeWord(Token.Default)) {
				if (this.#atDefaultInterface()) {
					this.scan();
					yield* this.interfaceDeclaration();
					return true;
				}
				if (namespaceStart !== undefined)
					this.unsupported("namespace declaration", namespaceStart);
				if (this.word(Token.Function)) yield* this.ambientFunction(true);
				else if (
					this.word(Token.Class) ||
					(this.word(Token.Abstract) && this.scanner.followsWord("class", true))
				) {
					yield* this.ambientClass(this.takeWord(Token.Abstract), true);
				} else {
					this.entityName();
					this.statementEnd();
				}
				return true;
			}
		}
		return yield* this.declaration(ambient, namespaceStart, declarationStart);
	}

	private typeImportStart(): boolean {
		if (!this.word(Token.Type)) return false;
		return this.lookAhead(() => {
			this.scan();
			if (this.at(Token.From)) {
				const next = this.scan();
				return next === Token.From || next === Token.Equals;
			}
			return (
				this.at(Token.OpenBrace) || this.at(Token.Asterisk) || isTypeName(this.token)
			);
		});
	}

	private typeImportClause(): void {
		if (this.#atImportAssignment()) this.#importAssignment(true);
		else {
			this.importBindings(true);
			this.expectWord(Token.From, "Expected 'from' in type-only import");
			this.moduleSource();
		}
		this.statementEnd();
	}

	#importAssignment(typeOnly: boolean): void {
		this.scan();
		this.scan();
		if (this.word(Token.Require) && this.peek() === Token.OpenParen) {
			this.scan();
			this.scan();
			this.expect(Token.StringLiteral, "Expected a string literal in import assignment");
			this.expect(Token.CloseParen, "Expected ')' after module specifier");
		} else if (typeOnly) this.fail("A type-only import needs a module");
		else this.entityName();
	}

	private importBindings(typeOnly: boolean): void {
		if (isTypeName(this.token)) {
			this.scan();
			if (!this.take(Token.Comma)) return;
			if (typeOnly)
				this.fail(
					"A type-only import cannot combine a default binding with named bindings",
				);
		}
		if (this.take(Token.Asterisk)) {
			this.expectWord(Token.As, "Expected 'as' in namespace import");
			this.name("Expected a namespace import binding");
		} else this.namedBindings(true, typeOnly);
	}

	private namedBindings(isImport: boolean, typeOnly: boolean): void {
		this.expect(Token.OpenBrace, "Expected '{' before module specifiers");
		while (!this.at(Token.CloseBrace)) {
			const inlineType = this.typeSpecifierStart();
			if (inlineType) {
				if (typeOnly) this.fail("Unexpected 'type' modifier in a type-only clause");
				this.scan();
			}
			this.specifier(isImport, inlineType);
			if (!this.take(Token.Comma)) break;
		}
		this.expect(Token.CloseBrace, "Expected '}' after module specifiers");
	}

	private typeSpecifierStart(): boolean {
		if (!this.word(Token.Type)) return false;
		return this.lookAhead(() => {
			this.scan();
			if (!this.moduleNameAt()) return false;
			if (!this.word(Token.As)) return true;
			this.scan();
			if (!this.moduleNameAt()) return true; // { type as } imports the type named 'as'.
			if (!this.word(Token.As)) return false; // { type as Alias } renames 'type'.
			this.scan();
			return this.moduleNameAt(); // { type as as Alias } renames the type named 'as'.
		});
	}

	private specifier(isImport: boolean, inlineType: boolean): void {
		const binding = isTypeName(this.token);
		this.moduleName();
		if (this.takeWord(Token.As)) {
			if (isImport) this.name("Expected an import binding");
			else this.moduleName();
		} else if (isImport && !binding) this.fail("Expected a local name for the import");
		if (inlineType && !this.at(Token.Comma) && !this.at(Token.CloseBrace))
			this.fail("Expected ',' or '}' after type-only specifier");
	}

	private moduleSource(): void {
		this.expect(Token.StringLiteral, "Expected a string module specifier");
		if (!this.lineBreak && (this.takeWord(Token.With) || this.takeWord(Token.Assert)))
			this.attributes();
	}

	private *ambientVariables(): TypeTask<void> {
		const constant = this.at(Token.Const);
		this.scan();
		do {
			yield* this.binding() ?? NOTHING;
			const annotated = this.take(Token.Colon);
			if (annotated) yield* this.readType() ?? NOTHING;
			if (this.at(Token.Equals)) {
				if (!constant || annotated)
					this.fail("Unexpected initializer in ambient variable declaration");
				this.scan();
				this.ambientConstant();
			}
		} while (this.take(Token.Comma));
		this.statementEnd();
	}

	private ambientConstant(): void {
		if (this.take(Token.Minus)) {
			if (!this.take(Token.NumericLiteral) && !this.take(Token.BigIntLiteral))
				this.fail("Expected a numeric literal after '-'");
		} else if (
			this.at(Token.StringLiteral) ||
			this.at(Token.NoSubstitutionTemplate) ||
			this.at(Token.NumericLiteral) ||
			this.at(Token.BigIntLiteral) ||
			this.word(Token.True) ||
			this.word(Token.False)
		) {
			if (this.at(Token.NoSubstitutionTemplate))
				this.scanner.reportInvalidTemplateEscape();
			this.scan();
		} else {
			this.name("Expected a literal initializer");
			const qualified = this.at(Token.Dot);
			this.qualifiedTail();
			if (this.take(Token.OpenBracket)) {
				if (!this.take(Token.NumericLiteral) && !this.take(Token.StringLiteral))
					this.fail("Expected a literal enum member index");
				this.expect(Token.CloseBracket, "Expected ']' after enum member index");
			} else if (!qualified) this.fail("Expected a literal or enum member initializer");
		}
	}

	private *ambientFunction(anonymous = false): TypeTask<void> {
		this.scan();
		if (!anonymous || isTypeName(this.token)) this.name();
		yield* this.signature() ?? NOTHING;
		if (this.at(Token.OpenBrace)) this.fail("An ambient function cannot have a body");
		this.statementEnd();
	}

	private *ambientClass(isAbstract: boolean, anonymous = false): TypeTask<void> {
		this.scan();
		if (!anonymous || (isTypeName(this.token) && !this.word(Token.Implements)))
			this.name("Expected an ambient class name");
		if (this.at(Token.LessThan)) yield* this.typeParametersRaw() ?? NOTHING;
		if (this.takeWord(Token.Extends)) {
			yield "heritage";
			if (this.angle()) yield* this.typeArgumentsRaw() ?? NOTHING;
		}
		if (this.word(Token.Implements)) yield* this.implementsClause();
		this.expect(Token.OpenBrace, "Expected '{' for ambient class body");
		while (!this.take(Token.CloseBrace)) {
			if (this.take(Token.Semicolon)) continue;
			while (this.take(Token.At)) yield "heritage";
			let modifiers = 0;
			while (
				(isTypeModifier(this.token) || this.word(Token.Static)) &&
				this.modifierFollower()
			) {
				modifiers |= this.modifierBit(modifiers);
				this.scan();
			}
			this.checkMember(modifiers, isAbstract);
			if (this.at(Token.OpenBrace) && modifiers !== 0)
				this.host.skipBrackets("arrow-body");
			else yield* this.erasedMember(modifiers);
		}
	}

	private *erasedMember(modifiers: number): TypeTask<void> {
		let shape: MemberShape = MemberShape.annotated;
		if (this.indexSignatureStart()) yield* this.indexSignature() ?? NOTHING;
		else if (this.word(Token.Accessor) && this.modifierFollower())
			yield* this.#accessor(modifiers);
		else {
			shape = yield* this.memberSignature();
			if (shape >= MemberShape.method)
				this.checkMethod(modifiers, shape === MemberShape.constructor);
		}
		if (this.at(Token.Equals)) {
			if ((modifiers & MemberModifier.abstract) !== 0)
				this.fail("An abstract member cannot have an initializer");
			if ((modifiers & MemberModifier.readonly) === 0 || shape !== MemberShape.bare)
				this.fail("An ambient initializer requires an unannotated readonly property");
			this.scan();
			this.ambientConstant();
		}
		this.statementEnd();
	}

	/** Neither optional nor a method, which leaves what comes after its type to the caller. */
	*#accessor(modifiers: number): TypeTask<void> {
		if ((modifiers & (MemberModifier.readonly | MemberModifier.declare)) !== 0)
			this.fail("Unexpected modifier of an accessor");
		this.scan();
		yield* this.memberName() ?? NOTHING;
		if (this.take(Token.Colon)) yield* this.readType() ?? NOTHING;
	}

	private *enumDeclaration(): TypeTask<void> {
		this.expectWord(Token.Enum, "Expected 'enum'");
		this.name("Expected an enum name");
		this.expect(Token.OpenBrace, "Expected '{' for ambient enum body");
		while (!this.at(Token.CloseBrace)) {
			if (!isPropertyName(this.token)) this.fail("Expected an enum member");
			this.scan();
			if (this.take(Token.Equals)) yield "assignment";
			if (!this.take(Token.Comma)) break;
		}
		this.expect(Token.CloseBrace, "Expected '}' after enum body");
	}
}
