import { aliasedRequest } from "../request-names.ts";
import type { RequestAliases } from "../request-names.ts";
import { newIntegers } from "./columns.ts";
import { FieldKind, HirOp } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";
import { isAfterLineBreak } from "./scanner.ts";
import type { Scanner } from "./scanner.ts";
import type { SharedDeclarations } from "./script.ts";
import {
	isContextualKeyword,
	isIdentifierOrKeyword,
	Token,
	TokenFlag,
} from "./tokens.ts";
import { nameText, opAt, operandAt } from "./writer.ts";
import type { BodyWriter } from "./writer.ts";

export const DEFAULT_LOCAL = "<default>";

export interface ModuleName {
	readonly name: number;
	readonly start: number;
	readonly end: number;
}

export type ImportPhase = "source" | "defer";

interface ImportBinding {
	readonly local: ModuleName;
	/** Undefined denotes the namespace. */
	readonly imported?: number;
	readonly start: number;
}

interface ExportBinding {
	readonly local: ModuleName;
	readonly exported: ModuleName;
	readonly localIsString: boolean;
}

export interface ModuleRequest {
	/** What the module asks for after its aliases, which no later stage applies again. */
	readonly specifier: string;
	readonly start: number;
	readonly attributes?: ReadonlyArray<readonly [name: string, value: string]>;
}

export interface StaticImport {
	readonly kind: "import";
	readonly start: number;
	readonly request: ModuleRequest;
	readonly bindings: ReadonlyArray<ImportBinding>;
	readonly phase?: ImportPhase;
}

export interface NamedExport {
	readonly kind: "named";
	readonly start: number;
	readonly bindings: ReadonlyArray<ExportBinding>;
	readonly request?: ModuleRequest;
}

export interface StarExport {
	readonly kind: "star";
	readonly start: number;
	readonly exported?: ModuleName;
	readonly request: ModuleRequest;
}

export type ModuleLink = StaticImport | NamedExport | StarExport;

export interface ModuleStatement {
	readonly kind: "statement" | "declaration" | "default";
	readonly start: number;
	readonly end: number;
	readonly from: number;
	readonly to: number;
	readonly exported: boolean;
	readonly classDeclaration?: true;
}

/** The slot of a pattern that declares nothing, which still runs. */
export const NO_SLOT = -1;

export interface WrittenDeclarator {
	readonly slot: number;
	readonly start: number;
	readonly end: number;
	/** The first operation of a pattern, as that comes before its value. */
	readonly first?: number;
	/** The operations of the value. */
	readonly from: number;
	readonly to: number;
	readonly resource?: true;
	readonly pattern?: ReadonlyArray<readonly [from: number, to: number]>;
	readonly enumCallStart?: number;
}

export interface DynamicImport {
	readonly start: number;
	readonly sourceStart: number;
	/** The literal request, after the aliases of the module. */
	readonly specifier?: string;
	/** Whether one of them changed it, which the text of the function around it doesn't show. */
	readonly isAliased?: true;
	readonly phase?: ImportPhase;
	readonly options: boolean;
	readonly dataType?: string;
}

export interface ProgramBody extends FunctionHir {
	readonly statements: ReadonlyArray<ModuleStatement>;
	readonly directives: ReadonlyArray<number>;
	readonly declarators?: ReadonlyArray<WrittenDeclarator>;
	/**
	 * Each `var` of a module after the first of its name, also those in blocks and loops. In a
	 * CommonJS file the first can be a parameter of the wrapper.
	 */
	readonly repeatedVariables?: ReadonlyArray<{
		readonly slot: number;
		readonly start: number;
	}>;
	readonly enumSyntax?: true;
	readonly links: ReadonlyArray<ModuleLink>;
	readonly lineStarts: Int32Array;
	readonly dynamicImports?: ReadonlyArray<DynamicImport>;
	readonly importMeta?: number;
	/** The number of tagged-template sites visited before the first metadata use. */
	readonly importMetaSiteIndex?: number;
	readonly templates?: ReadonlyArray<number>;
	readonly topLevelAwait?: true;
	readonly loaderSyntax?: true;
	/** Whether sloppy code in it has a direct `eval`. */
	readonly evals?: true;
	readonly embedCalls?: ReadonlyArray<readonly [number, EmbedCallSpan]>;
	/** The slots of what it declares and its closures use, also those that need no cell. */
	readonly capturedSlots: ReadonlyArray<number>;
	/** What a script declares for code outside of it, which strict `eval` doesn't. */
	readonly shared?: SharedDeclarations;
}

export interface EmbedCallSpan {
	readonly start: number;
	readonly end: number;
	readonly optional: boolean;
}

/** The parser's erasure hooks are also used inside the module's lists. */
export interface ModuleTypeSyntax {
	tryTypeSpecifier(isImport: boolean): boolean;
}

export class ModuleSyntax {
	readonly #scanner: Scanner;
	readonly #names: NameTable;
	readonly #aliases: RequestAliases | undefined;
	readonly #checkpoints = newIntegers();
	readonly #exports = new Set<number>();
	#localExports: Array<ModuleName> | undefined;
	readonly links: Array<ModuleLink> = [];

	constructor(scanner: Scanner, names: NameTable, aliases?: RequestAliases) {
		this.#scanner = scanner;
		this.#names = names;
		this.#aliases = aliases;
	}

	/** Dynamic imports and `import.meta` continue through the ordinary expression grammar. */
	staticImport(): boolean {
		const next = this.#peek();
		return next !== Token.Dot && next !== Token.OpenParen;
	}

	asyncFunction(): boolean {
		const scanner = this.#scanner;
		if (scanner.flags & TokenFlag.Escaped) return false;
		scanner.mark(this.#checkpoints);
		const result = scanner.scan() === Token.Function && !isAfterLineBreak(scanner);
		scanner.rewind(this.#checkpoints);
		return result;
	}

	/** Whether there is an export so far of what the module has to declare. */
	get exportsLocals(): boolean {
		return this.#localExports !== undefined;
	}

	exportName(exported: ModuleName, local: ModuleName | undefined): void {
		const { name, start, end } = exported;
		if (this.#exports.has(name))
			throw new Rejection(
				"syntax",
				`Duplicate export of '${this.#names.text(name)}'`,
				start,
				end,
			);
		this.#exports.add(name);
		if (local !== undefined) (this.#localExports ??= []).push(local);
	}

	finish(locals: ReadonlySet<number>): void {
		for (const { name, start, end } of this.#localExports ?? [])
			if (!locals.has(name))
				throw new Rejection(
					"syntax",
					`Export '${this.#names.text(name)}' is not defined in module`,
					start,
					end,
				);
	}

	readImport(start: number, types?: ModuleTypeSyntax): StaticImport {
		const scanner = this.#scanner;
		const bindings: Array<ImportBinding> = [];
		let phase: ImportPhase | undefined;
		if (scanner.token !== Token.StringLiteral) {
			const token = scanner.token;
			if (
				token === Token.Source &&
				!(scanner.flags & TokenFlag.Escaped) &&
				this.#sourcePhase()
			) {
				phase = "source";
				scanner.scan();
				this.#defaultImport(bindings);
			} else if (
				token === Token.Defer &&
				!(scanner.flags & TokenFlag.Escaped) &&
				this.#peek() === Token.Asterisk
			) {
				phase = "defer";
				scanner.scan();
				this.#namespaceImport(bindings);
			} else if (token === Token.OpenBrace || token === Token.Asterisk) {
				this.#importTail(bindings, types);
			} else {
				this.#defaultImport(bindings);
				if (this.#take(Token.Comma)) this.#importTail(bindings, types);
			}
			this.#keyword(Token.From);
		}
		return { kind: "import", start, request: this.#request(), bindings, phase };
	}

	readExportList(start: number, types?: ModuleTypeSyntax): NamedExport | StarExport {
		if (this.#take(Token.Asterisk)) {
			const exported = this.#takeKeyword(Token.As) ? this.#moduleName() : undefined;
			if (exported) this.exportName(exported, undefined);
			this.#keyword(Token.From);
			return { kind: "star", start, request: this.#request(), exported };
		}
		const scanner = this.#scanner;
		const bindings: Array<ExportBinding> = [];
		this.#expect(Token.OpenBrace);
		while (scanner.token !== Token.CloseBrace) {
			if (types?.tryTypeSpecifier(false)) continue;
			const localIsString = scanner.token === Token.StringLiteral;
			const local = this.#moduleName();
			const exported = this.#takeKeyword(Token.As) ? this.#moduleName() : local;
			bindings.push({ local, exported, localIsString });
			if (!this.#take(Token.Comma)) break;
		}
		this.#expect(Token.CloseBrace);
		const request = this.#takeKeyword(Token.From) ? this.#request() : undefined;
		for (const { local, exported, localIsString } of bindings) {
			if (request === undefined && localIsString)
				throw new Rejection(
					"syntax",
					"String literal module export names must be followed by a 'from' clause",
					local.start,
					local.end,
				);
			this.exportName(exported, request === undefined ? local : undefined);
		}
		return { kind: "named", start, bindings, request };
	}

	#defaultImport(bindings: Array<ImportBinding>): void {
		const local = this.#bindingName();
		bindings.push({ local, start: local.start, imported: this.#names.intern("default") });
	}

	#namespaceImport(bindings: Array<ImportBinding>): void {
		const { tokenStart: start } = this.#scanner;
		this.#expect(Token.Asterisk);
		this.#keyword(Token.As);
		bindings.push({ local: this.#bindingName(), start });
	}

	#importTail(bindings: Array<ImportBinding>, types?: ModuleTypeSyntax): void {
		const scanner = this.#scanner;
		if (scanner.token === Token.Asterisk) {
			this.#namespaceImport(bindings);
			return;
		}
		this.#expect(Token.OpenBrace);
		while (scanner.token !== Token.CloseBrace) {
			if (types?.tryTypeSpecifier(true)) continue;
			const token = scanner.token;
			const imported = this.#moduleName();
			const local = this.#takeKeyword(Token.As) ? this.#bindingName() : imported;
			if (local === imported) this.#validateBinding(token, local);
			bindings.push({ local, imported: imported.name, start: imported.start });
			if (!this.#take(Token.Comma)) break;
		}
		this.#expect(Token.CloseBrace);
	}

	#request(): ModuleRequest {
		const scanner = this.#scanner;
		const { tokenStart: start } = scanner;
		if (scanner.token !== Token.StringLiteral) throw this.#unexpected();
		const specifier = aliasedRequest(this.#aliases, this.#string(), "import");
		let attributes: Map<string, string> | undefined;
		if (this.#takeKeyword(Token.With)) {
			this.#expect(Token.OpenBrace);
			while (!this.#at(Token.CloseBrace)) {
				const key = this.#nameOrString();
				this.#expect(Token.Colon);
				if (scanner.token !== Token.StringLiteral) throw this.#unexpected();
				const value = this.#string();
				const name = this.#names.text(key.name);
				attributes ??= new Map();
				if (attributes.has(name))
					throw new Rejection(
						"syntax",
						`Import attribute has duplicate key '${name}'`,
						key.start,
						key.end,
					);
				attributes.set(name, value);
				if (!this.#take(Token.Comma)) break;
			}
			this.#expect(Token.CloseBrace);
		}
		return { specifier, start, attributes: attributes && [...attributes] };
	}

	#sourcePhase(): boolean {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		const next = scanner.scan();
		const phase =
			next === Token.From
				? scanner.scan() === Token.From
				: next === Token.Identifier || isContextualKeyword(next);
		scanner.rewind(this.#checkpoints);
		return phase;
	}

	#peek(): Token {
		const scanner = this.#scanner;
		scanner.mark(this.#checkpoints);
		const token = scanner.scan();
		scanner.rewind(this.#checkpoints);
		return token;
	}

	#bindingName(): ModuleName {
		const token = this.#scanner.token;
		const name = this.#moduleName();
		this.#validateBinding(token, name);
		return name;
	}

	#validateBinding(token: Token, { name, start, end }: ModuleName): void {
		const text = this.#names.text(name);
		if (
			(token !== Token.Identifier && !isContextualKeyword(token)) ||
			text === "eval" ||
			text === "arguments"
		)
			throw new Rejection("syntax", `Invalid import binding '${text}'`, start, end);
	}

	#moduleName(): ModuleName {
		const found = this.#nameOrString();
		if (!this.#names.text(found.name).isWellFormed())
			throw new Rejection(
				"syntax",
				"Invalid module export name: contains unpaired surrogate",
				found.start,
				found.end,
			);
		return found;
	}

	#nameOrString(): ModuleName {
		const scanner = this.#scanner;
		const { token, tokenStart: start, pos: end } = scanner;
		if (token === Token.StringLiteral)
			return { name: this.#names.intern(this.#string()), start, end };
		if (!isIdentifierOrKeyword(token)) throw this.#unexpected();
		const name = scanner.name;
		scanner.scan();
		return { name, start, end };
	}

	#string(): string {
		const scanner = this.#scanner;
		if (scanner.flags & TokenFlag.LegacyOctal)
			throw new Rejection(
				"syntax",
				"Octal escape sequence in module specifier",
				scanner.tokenStart,
				scanner.pos,
			);
		const value = scanner.stringValue();
		scanner.scan();
		return value;
	}

	#keyword(token: Token): void {
		if (!this.#takeKeyword(token)) throw this.#unexpected();
	}

	#takeKeyword(token: Token): boolean {
		if (this.#scanner.token !== token) return false;
		if (this.#scanner.flags & TokenFlag.Escaped) throw this.#unexpected();
		this.#scanner.scan();
		return true;
	}

	#expect(token: Token): void {
		if (!this.#take(token)) throw this.#unexpected();
	}

	#take(token: Token): boolean {
		const scanner = this.#scanner;
		if (scanner.token !== token) return false;
		scanner.scan();
		return true;
	}

	#at(token: Token): boolean {
		return this.#scanner.token === token;
	}

	#unexpected(): Rejection {
		const { text, tokenStart, pos: tokenEnd } = this.#scanner;
		return new Rejection(
			"syntax",
			`Unexpected token '${text.slice(tokenStart, tokenEnd)}'`,
			tokenStart,
			tokenEnd,
		);
	}
}

/** A dynamic request can narrow data loaders only for the two single-field object literals. */
export function importDataType(writer: BodyWriter, start: number): string | undefined {
	if (
		writer.length !== start + 11 ||
		opAt(writer, start) !== HirOp.Object ||
		opAt(writer, start + 1) !== HirOp.ObjectField ||
		opAt(writer, start + 2) !== HirOp.ObjectName ||
		opAt(writer, start + 3) !== HirOp.Object ||
		opAt(writer, start + 4) !== HirOp.ObjectField ||
		opAt(writer, start + 5) !== HirOp.ObjectName ||
		opAt(writer, start + 6) !== HirOp.String ||
		opAt(writer, start + 7) !== HirOp.EndObjectField ||
		operandAt(writer, start + 7) !== FieldKind.data ||
		opAt(writer, start + 8) !== HirOp.EndObject ||
		opAt(writer, start + 9) !== HirOp.EndObjectField ||
		operandAt(writer, start + 9) !== FieldKind.data ||
		opAt(writer, start + 10) !== HirOp.EndObject
	)
		return undefined;
	return nameText(writer, operandAt(writer, start + 2)) === "with" &&
		nameText(writer, operandAt(writer, start + 5)) === "type"
		? nameText(writer, operandAt(writer, start + 6))
		: undefined;
}
