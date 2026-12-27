import { ExpressionStack } from "./expressions-stack.ts";
import { Token, TokenFlag } from "./tokens.ts";
import {
	isPropertyName,
	isTypeModifier,
	isTypeName,
	TypeGrammar,
} from "./type-syntax-grammar.ts";

export class TypeDeclarations extends TypeGrammar {
	readonly #namespaces = new ExpressionStack();

	tryDeclaration(prologue = false): boolean {
		const start = this.start;
		const base = this.#namespaces.length;
		if (!this.declaration(false)) return false;
		this.#namespaceMembers(base);
		this.eraseStatement(start, prologue);
		return true;
	}

	tryImportDeclaration(start: number, prologue = false): boolean {
		if (this.typeImportStart()) {
			this.scan();
			if (isTypeName(this.token) && this.peek() === Token.Equals)
				this.unsupported("import equals declaration", start);
			this.typeImportClause();
			this.eraseStatement(start, prologue);
			return true;
		}
		if (isTypeName(this.token) && this.peek() === Token.Equals)
			this.unsupported("import equals declaration", start);
		return false;
	}

	tryExportDeclaration(start: number, isDefault = false, prologue = false): boolean {
		if (this.at(Token.Equals)) this.unsupported("export assignment", start);
		if (this.word(Token.Function) || this.word(Token.Async))
			return this.tryFunctionOverload(start, isDefault, prologue);
		if (isDefault && !this.word(Token.Interface)) return false;
		const base = this.#namespaces.length;
		if (!this.erasedExport(false, undefined, start)) return false;
		this.#namespaceMembers(base);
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

	tryIndexSignature(start: number): boolean {
		if (!this.indexSignatureStart()) return false;
		this.indexSignature();
		this.statementEnd();
		this.erase(start);
		return true;
	}

	eraseMember(
		start: number,
		modifier: typeof Token.Abstract | typeof Token.Declare,
		readonly = false,
	): void {
		this.erasedMember(modifier, readonly);
		this.erase(start);
	}

	tryOverload(start: number, prologue = false): boolean {
		if (this.at(Token.OpenBrace)) return false;
		if (
			!this.at(Token.Semicolon) &&
			!this.lineBreak &&
			!this.at(Token.CloseBrace) &&
			!this.at(Token.EndOfFile)
		)
			return false;
		this.statementEnd();
		this.eraseStatement(start, prologue);
		return true;
	}

	/** The same for a method of a class that starts at `start`, from its name on. */
	tryMemberOverload(start: number): boolean {
		if (
			!this.lookAhead(() => {
				if (this.at(Token.OpenBracket)) {
					if (!this.host.skipBrackets()) return false;
				} else if (isPropertyName(this.token) || this.at(Token.PrivateName)) this.scan();
				else return false;
				this.take(Token.Question);
				return this.#couldBeOverload();
			})
		)
			return false;
		return this.guess(() => {
			const isConstructor = this.word(Token.Constructor) && this.signatureFollower();
			this.propertyName(true);
			this.take(Token.Question);
			if (!this.at(Token.OpenParen) && !this.at(Token.LessThan)) return false;
			this.signature(true, isConstructor);
			return this.tryOverload(start);
		});
	}

	/** Signatures never introduce a JavaScript binding. */
	tryFunctionOverload(start = this.start, anonymous = false, prologue = false): boolean {
		const async = this.word(Token.Async);
		if (!this.word(Token.Function) && !(async && this.peek(true) === Token.Function))
			return false;
		if (
			!this.lookAhead(() => {
				if (async) this.scan();
				this.scan();
				if (isTypeName(this.token)) this.scan();
				else if (!anonymous) return false;
				return this.#couldBeOverload();
			})
		)
			return false;
		return this.guess(() => {
			if (async) this.scan();
			this.expectWord(Token.Function, "Expected 'function' in overload");
			if (!anonymous || isTypeName(this.token)) this.name("Expected a function name");
			this.signature();
			return this.tryOverload(start, prologue);
		});
	}

	#couldBeOverload(): boolean {
		if (
			this.at(Token.LessThan) &&
			!this.guess(() => {
				this.typeParametersRaw();
				return true;
			})
		)
			return false;
		if (!this.at(Token.OpenParen)) return false;
		const follower = this.host.parenFollower();
		if (follower === Token.OpenBrace) return false;
		if (follower !== Token.Colon) return true;
		return !this.guess(() => {
			if (!this.host.skipBrackets()) return false;
			this.expect(Token.Colon, "Expected ':' before the return type");
			this.probeReturnType();
			return this.at(Token.OpenBrace);
		});
	}

	protected implementsClause(): void {
		this.expectWord(Token.Implements, "Expected 'implements'");
		do {
			this.entityName();
			if (!this.lineBreak && this.angle()) this.typeArgumentsRaw();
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
			(token === Token.StringLiteral && !prologue);
		this.erase(start, this.end, separator ? ";" : undefined);
	}

	private declaration(
		ambient: boolean,
		namespaceStart?: number,
		declarationStart = this.start,
	): boolean {
		if (!this.word(Token.Declare) || !this.ambientFollows())
			return this.#bareDeclaration(ambient, namespaceStart, declarationStart);
		this.scan();
		if (!this.#bareDeclaration(true, namespaceStart, declarationStart))
			this.fail("Expected an ambient declaration");
		return true;
	}

	#bareDeclaration(
		ambient: boolean,
		namespaceStart: number | undefined,
		declarationStart: number,
	): boolean {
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
				if (this.at(Token.LessThan)) this.typeParametersRaw();
				this.expect(Token.Equals, "Expected '=' in type alias");
				this.readType();
				this.statementEnd();
				return true;
			case Token.Interface:
				if (!this.nameFollows(false)) return false;
				this.scan();
				this.interfaceDeclaration();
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
				if (this.scanner.followsWord("enum", true)) {
					if (!ambient) this.unsupported("enum");
					this.scan();
					this.enumDeclaration();
					return true;
				}
				break;
			case Token.Enum:
				if (!ambient) this.unsupported("enum");
				this.enumDeclaration();
				return true;
			case Token.Abstract:
				if (!ambient || !this.scanner.followsWord("class", true)) return false;
				this.scan();
				this.ambientClass();
				return true;
			case Token.Class:
				if (!ambient) return false;
				this.ambientClass();
				return true;
			case Token.Function:
				if (!ambient) return false;
				this.ambientFunction();
				return true;
		}
		if (ambient && (this.at(Token.Var) || this.at(Token.Let) || this.at(Token.Const))) {
			this.ambientVariables();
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

	private interfaceDeclaration(): void {
		this.name();
		if (this.at(Token.LessThan)) this.typeParametersRaw();
		if (this.takeWord(Token.Extends)) {
			do {
				this.entityName();
				if (!this.lineBreak && this.angle()) this.typeArgumentsRaw();
			} while (this.take(Token.Comma) && !this.at(Token.OpenBrace));
		}
		this.expect(Token.OpenBrace, "Expected '{' for the interface body");
		this.typeMembers();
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
		this.#namespaces.push(namespaceStart ?? -1, Number(ambient));
	}

	#namespaceMembers(base: number): void {
		const namespaces = this.#namespaces;
		try {
			while (namespaces.length > base) {
				if (this.take(Token.CloseBrace)) {
					namespaces.length -= 2;
					continue;
				}
				const ambient = namespaces.at(-1) !== 0;
				const start = namespaces.at(-2);
				const namespaceStart = start < 0 ? undefined : start;
				if (this.at(Token.EndOfFile)) this.fail("Expected '}' after namespace body");
				if (this.at(Token.Semicolon)) {
					if (namespaceStart !== undefined)
						this.unsupported("namespace declaration", namespaceStart);
					this.scan();
					continue;
				}
				if (this.takeWord(Token.Export)) {
					if (this.erasedExport(ambient, namespaceStart)) continue;
				} else if (this.takeWord(Token.Import)) {
					if (this.typeImportStart()) {
						this.scan();
						this.typeImportClause();
						continue;
					}
					if (ambient) {
						this.ambientImport();
						continue;
					}
					this.unsupported("namespace declaration", namespaceStart);
				} else if (this.declaration(ambient, namespaceStart)) continue;
				if (ambient) this.fail("Expected a declaration in ambient namespace");
				this.unsupported("namespace declaration", namespaceStart);
			}
		} finally {
			namespaces.length = base;
		}
	}

	private ambientImport(): void {
		if (isTypeName(this.token) && this.peek() === Token.Equals) {
			this.scan();
			this.scan();
			this.importAssignmentTarget();
		} else {
			if (!this.at(Token.StringLiteral)) {
				this.importBindings(false);
				this.expectWord(Token.From, "Expected 'from' in ambient import");
			}
			this.moduleSource();
		}
		this.statementEnd();
	}

	private erasedExport(
		ambient: boolean,
		namespaceStart?: number,
		declarationStart = this.start,
	): boolean {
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
				if (this.word(Token.Interface)) return this.declaration(true, namespaceStart);
				if (namespaceStart !== undefined)
					this.unsupported("namespace declaration", namespaceStart);
				if (this.word(Token.Function)) this.ambientFunction(true);
				else if (
					this.word(Token.Class) ||
					(this.word(Token.Abstract) && this.scanner.followsWord("class", true))
				) {
					this.takeWord(Token.Abstract);
					this.ambientClass(true);
				} else {
					this.entityName();
					this.statementEnd();
				}
				return true;
			}
		}
		return this.declaration(ambient, namespaceStart, declarationStart);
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
		if (isTypeName(this.token) && this.peek() === Token.Equals) {
			this.scan();
			this.scan();
			this.importAssignmentTarget();
		} else {
			this.importBindings(true);
			this.expectWord(Token.From, "Expected 'from' in type-only import");
			this.moduleSource();
		}
		this.statementEnd();
	}

	private importAssignmentTarget(): void {
		if (this.word(Token.Require) && this.peek() === Token.OpenParen) {
			this.scan();
			this.scan();
			this.expect(Token.StringLiteral, "Expected a string literal in import assignment");
			this.expect(Token.CloseParen, "Expected ')' after module specifier");
		} else this.entityName();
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

	private ambientVariables(): void {
		const constant = this.at(Token.Const);
		this.scan();
		do {
			this.name("Expected a name in ambient variable declaration");
			const annotated = this.take(Token.Colon);
			if (annotated) this.readType();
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

	private ambientFunction(anonymous = false): void {
		this.scan();
		if (!anonymous || isTypeName(this.token)) this.name();
		this.signature();
		this.statementEnd();
	}

	private ambientClass(anonymous = false): void {
		this.scan();
		if (!anonymous || (isTypeName(this.token) && !this.word(Token.Implements)))
			this.name("Expected an ambient class name");
		if (this.at(Token.LessThan)) this.typeParametersRaw();
		if (this.takeWord(Token.Extends)) {
			this.host.erasedExpression("heritage");
			if (this.angle()) this.typeArgumentsRaw();
		}
		if (this.word(Token.Implements)) this.implementsClause();
		this.expect(Token.OpenBrace, "Expected '{' for ambient class body");
		while (!this.take(Token.CloseBrace)) {
			if (this.take(Token.Semicolon)) continue;
			let readonly = false;
			while (
				(isTypeModifier(this.token) || this.word(Token.Static)) &&
				this.modifierFollower()
			) {
				readonly ||= this.word(Token.Readonly);
				this.scan();
			}
			this.erasedMember(Token.Declare, readonly);
		}
	}

	private erasedMember(
		modifier: typeof Token.Abstract | typeof Token.Declare,
		readonly: boolean,
	): void {
		let annotated = true;
		if (this.indexSignatureStart()) this.indexSignature();
		else {
			if (this.word(Token.Accessor) && this.modifierFollower()) this.scan();
			annotated = this.propertySignature(true);
		}
		if (this.at(Token.Equals)) {
			if (modifier === Token.Abstract)
				this.fail("An abstract member cannot have an initializer");
			if (!readonly || annotated)
				this.fail("An ambient initializer requires an unannotated readonly property");
			this.scan();
			this.ambientConstant();
		}
		this.statementEnd();
	}

	private enumDeclaration(): void {
		this.expectWord(Token.Enum, "Expected 'enum'");
		this.name("Expected an enum name");
		this.expect(Token.OpenBrace, "Expected '{' for ambient enum body");
		while (!this.at(Token.CloseBrace)) {
			if (!isPropertyName(this.token)) this.fail("Expected an enum member");
			this.scan();
			if (this.take(Token.Equals)) this.host.erasedExpression("assignment");
			if (!this.take(Token.Comma)) break;
		}
		this.expect(Token.CloseBrace, "Expected '}' after enum body");
	}
}
