import { expect, test } from "vitest";
import { Checkpoints } from "../../src/compiler/frontend/columns.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Scanner } from "../../src/compiler/frontend/scanner.ts";
import { PatternProbe } from "../../src/compiler/frontend/statements-scan.ts";
import { Token } from "../../src/compiler/frontend/tokens.ts";
import { TypeEdits, TypeSyntax } from "../../src/compiler/frontend/type-syntax.ts";
import type { TypeResult } from "../../src/compiler/frontend/type-syntax.ts";

function complete<T extends boolean | void>(answer: TypeResult<T>): T {
	if (typeof answer !== "object") return answer;
	const result = answer.next();
	if (!result.done) throw new Error("Expected type syntax without an embedded expression");
	return result.value;
}

function input(text: string) {
	const scanner = new Scanner(text, {
		module: true,
		names: new NameTable(0),
		onError(message, start, end) {
			throw new Rejection("syntax", message, start, end);
		},
	});
	const edits = new TypeEdits();
	const checkpoints = new Checkpoints();
	const patterns = new PatternProbe(true);
	const types = new TypeSyntax({
		scanner,
		mark() {
			const mark = checkpoints.length;
			checkpoints.push(edits.length);
			scanner.mark(checkpoints);
			checkpoints.push(mark);
		},
		reset() {
			checkpoints.pop();
			scanner.rewind(checkpoints);
			edits.rewind(checkpoints.pop());
		},
		commit() {
			checkpoints.length = checkpoints.pop();
		},
		erase(start, end, replacement) {
			edits.add(start, end, replacement);
		},
		skipBrackets() {
			return patterns.skipBrackets(scanner);
		},
		parenFollower() {
			return patterns.afterParen(scanner, checkpoints);
		},
		reject(kind, message, start, end) {
			throw new Rejection(kind, message, start, end);
		},
	});
	scanner.scan();
	return { scanner, types, edits, stripped: () => edits.render(text) };
}

test("replaying erasures keeps their original ranges after the parser rewinds", () => {
	const text = "parcel: Cargo";
	const { scanner, types, edits } = input(text);
	scanner.scan();
	expect(complete(types.annotation())).toBe(true);
	const replay = TypeEdits.of(edits.columns);
	edits.rewind(0);
	expect(replay.render(text)).toBe("parcel       ");
});

test("consumes nested generic closers without consuming the initializer", () => {
	const { scanner, types, stripped } = input(": Bin<Box<Parcel>>= cargo");
	expect(complete(types.annotation())).toBe(true);
	expect(scanner.token).toBe(Token.Equals);
	expect(stripped().trimStart()).toBe("= cargo");
});

test("ends an assertion before a bracket on the next line", () => {
	const { scanner, types, stripped } = input("as const\r\n[0]");
	expect(complete(types.tryAssertion())).toBe(true);
	expect(scanner.token).toBe(Token.OpenBracket);
	expect(stripped()).toBe(";       \r\n[0]");
});

test("preserves a line break before a potentially contextual modifier", () => {
	const { scanner, types, stripped } = input("readonly\nparcel = 1");
	expect(types.tryMemberModifier()).toBeUndefined();
	expect(scanner.token).toBe(Token.Readonly);
	expect(stripped()).toBe("readonly\nparcel = 1");
});

test("keeps a field named get separate from the following computed method", () => {
	const { scanner, types, stripped } = input("get: Parcel\n[slot]() {}");
	scanner.scan();
	expect(complete(types.annotation("field"))).toBe(true);
	expect(scanner.token).toBe(Token.OpenBracket);
	expect(stripped()).toMatch(/^get; +\n\[slot\]\(\) \{\}$/);
});

test("removes the whole declared member even when its modifier was already erased", () => {
	const { types, stripped } = input("public declare parcel?: Parcel;\nnext() {}");
	expect(types.tryMemberModifier()).toBe(Token.Public);
	expect(types.tryMemberModifier()).toBe(Token.Declare);
	complete(types.eraseMember(0, Token.Declare));
	expect(stripped().trimStart()).toBe("next() {}");
});

test("erases the bracketed member only when it has an index parameter annotation", () => {
	const { types, scanner, stripped } = input("[code: string]: Parcel;\n[code]() {}");
	expect(complete(types.tryIndexSignature(0))).toBe(true);
	expect(complete(types.tryIndexSignature(scanner.tokenStart))).toBe(false);
	expect(stripped().trimStart()).toBe("[code]() {}");
});

test("preserves a line break before unary negation or an assertion identifier", () => {
	for (const text of ["cargo\n!parcel", "cargo\nsatisfies"]) {
		const { scanner, types, stripped } = input(text);
		scanner.scan();
		expect(types.tryNonNull() || complete(types.tryAssertion())).toBe(false);
		expect(stripped()).toBe(text);
	}
});

test("leaves a contextual declaration keyword before a line break as an identifier", () => {
	const { scanner, types, stripped } = input("type\nParcel = Cargo");
	expect(complete(types.tryDeclaration())).toBe(false);
	expect(scanner.token).toBe(Token.Type);
	expect(stripped()).toBe("type\nParcel = Cargo");
});

test("restores the original token boundary when a type argument guess loses", () => {
	const text = "<<Parcel>> crate";
	const { scanner, types, stripped } = input(text);
	expect(complete(types.tryExpressionTypeArguments())).toBe(false);
	expect(scanner.token).toBe(Token.LessThanLessThan);
	expect(scanner.tokenEnd).toBe(2);
	expect(stripped()).toBe(text);
});

test("keeps a comparison followed by an identifier", () => {
	const { scanner, types, stripped } = input("< Parcel > cargo");
	expect(complete(types.tryExpressionTypeArguments())).toBe(false);
	expect(scanner.token).toBe(Token.LessThan);
	expect(stripped()).toBe("< Parcel > cargo");
});

test("chooses call type arguments before a value argument list", () => {
	const { scanner, types, stripped } = input("< Parcel > (cargo)");
	expect(complete(types.tryExpressionTypeArguments())).toBe(true);
	expect(scanner.token).toBe(Token.OpenParen);
	expect(stripped().trimStart()).toBe("(cargo)");
});

test("recognizes a generic arrow through its function-valued return annotation", () => {
	const text = "<Parcel>(cargo: Parcel): () => Parcel => () => cargo";
	const { scanner, types, stripped } = input(text);
	const head = types.looksLikeArrow();
	expect(typeof head === "boolean" ? head : complete(head)).toBe(true);
	expect(scanner.token).toBe(Token.LessThan);
	expect(stripped()).toBe(text);
});

test("keeps the surviving close paren on the arrow's line", () => {
	const { scanner, types, stripped } = input("):\r\nParcel => cargo");
	scanner.scan();
	complete(types.arrowReturn(0));
	expect(scanner.token).toBe(Token.EqualsGreaterThan);
	expect(stripped()).toMatch(/^ {2}\r\n +\) => cargo$/);
});

test("keeps the surviving open paren beside async across a multiline generic head", () => {
	const { scanner, types, stripped } = input("async <Parcel,\n>(cargo) => cargo");
	scanner.scan();
	complete(types.arrowTypeParameters(scanner.previousEnd));
	expect(scanner.token).toBe(Token.OpenParen);
	expect(stripped()).toMatch(/^async \( +\n +cargo\) => cargo$/);
});

test("binds an infer constraint inside the extends operand", () => {
	const { scanner, types, stripped } = input(
		": Cargo extends infer Parcel extends Box<Item> ? Parcel : never = stored",
	);
	complete(types.annotation());
	expect(scanner.token).toBe(Token.Equals);
	expect(stripped().trimStart()).toBe("= stored");
});

test("keeps a template type substitution inside a mapped key", () => {
	const { scanner, types, stripped } = input(
		": { -readonly [Key in keyof Cargo as `box-${Key & string}`]+?: Cargo[Key] } = stored",
	);
	complete(types.annotation());
	expect(scanner.token).toBe(Token.Equals);
	expect(stripped().trimStart()).toBe("= stored");
});

test("retains a member separator after a nested constructor type", () => {
	const { scanner, types, stripped } = input(
		"type Cargo = { new <Parcel>(value: Parcel): Box<Parcel>\n next: abstract new () => Item }; stored",
	);
	expect(complete(types.tryDeclaration())).toBe(true);
	expect(scanner.token).toBe(Token.Identifier);
	expect(stripped()).toMatch(/\n +stored$/);
});

test("erases the this parameter together with its separator", () => {
	const { scanner, types, stripped } = input("this: Cargo, item");
	expect(complete(types.tryThisParameter())).toBe(true);
	expect(scanner.token).toBe(Token.Identifier);
	expect(stripped().trimStart()).toBe("item");
});

test("keeps a value import when every named specifier is type-only", () => {
	const { scanner, types, stripped } = input(
		'import { type as as Cargo, type Parcel } from "depot";',
	);
	scanner.scan();
	expect(types.tryImportDeclaration(0)).toBe(false);
	scanner.scan();
	expect(types.tryTypeSpecifier(true)).toBe(true);
	expect(types.tryTypeSpecifier(true)).toBe(true);
	expect(scanner.token).toBe(Token.CloseBrace);
	expect(stripped()).toMatch(/^import \{ +\} from "depot";$/);
});

test("does not erase an import whose default binding is called type", () => {
	const text = 'import type from "depot";';
	const { scanner, types, stripped } = input(text);
	scanner.scan();
	expect(types.tryImportDeclaration(0)).toBe(false);
	expect(scanner.token).toBe(Token.Type);
	expect(stripped()).toBe(text);
});

test("removes the module request of a whole type-only import", () => {
	const { scanner, types, stripped } = input(
		'import type { Parcel } from "depot";\nnext()',
	);
	scanner.scan();
	expect(types.tryImportDeclaration(0)).toBe(true);
	expect(scanner.token).toBe(Token.Identifier);
	expect(stripped().trimStart()).toBe("next()");
});

test("requires an options object after an import type's comma", () => {
	const { types } = input(': typeof import("depot",)');
	expect(() => complete(types.annotation())).toThrow(
		expect.objectContaining({ kind: "syntax", start: 24 }),
	);
});

test("preserves byte and UTF-16 offsets when blanking a declaration", () => {
	const source = 'type 荷 = "📦";\r\nparcel()';
	const { types, stripped } = input(source);
	complete(types.tryDeclaration());
	expect(stripped().indexOf("parcel")).toBe(source.indexOf("parcel"));
	expect(Buffer.byteLength(stripped())).toBe(Buffer.byteLength(source));
	expect(stripped()).toContain("\r\nparcel()");
});

test("leaves a separator when erasure would join adjacent statements", () => {
	const { scanner, types, stripped } = input("cargo\ntype Parcel = Cargo\n(next)()");
	scanner.scan();
	expect(complete(types.tryDeclaration())).toBe(true);
	expect(stripped()).toMatch(/^cargo\n; +\n\(next\)\(\)$/);
});

test("erases ambient declarations nested in a quoted module", () => {
	const { types, stripped } = input(
		'declare module "depot" { export interface Parcel { size: number } export const cargo: Parcel; }\nnext()',
	);
	expect(complete(types.tryDeclaration())).toBe(true);
	expect(stripped().trimStart()).toBe("next()");
});

test("erases an anonymous ambient default function without reserving a binding", () => {
	const { types, stripped } = input(
		'declare module "depot" { export default function (cargo: Parcel): Parcel; }\nnext()',
	);
	expect(complete(types.tryDeclaration())).toBe(true);
	expect(stripped().trimStart()).toBe("next()");
});

test("records an overload as one erased statement and keeps its implementation", () => {
	const implementation = "function pack(parcel: Parcel) { return parcel }";
	const { types, stripped } = input(
		`function pack(parcel: Parcel): Parcel;\n${implementation}`,
	);
	expect(complete(types.tryFunctionOverload())).toBe(true);
	expect(complete(types.tryFunctionOverload())).toBe(false);
	expect(stripped().trimStart()).toBe(implementation);
});

test("places a malformed nested type diagnostic at its original source offset", () => {
	const text = "namespace Depot { export type Parcel = ; }";
	const { types } = input(text);
	expect(() => complete(types.tryDeclaration())).toThrow(
		expect.objectContaining({ kind: "syntax", start: text.indexOf(";") }),
	);
});

test("rejects a bracket-style assertion in the erasable dialect", () => {
	const { types, stripped } = input("<Parcel> cargo");
	expect(() => complete(types.angleAssertion())).toThrow(
		expect.objectContaining({ kind: "unsupported", start: 0, end: 8 }),
	);
	expect(stripped()).toBe("<Parcel> cargo");
});

test.each([
	["enum Parcel { Small }", "enum"],
	["namespace Depot { const cargo = 1 }", "namespace"],
	["namespace Depot { declare const cargo: number }", "instantiated namespace"],
	["import Parcel = require('depot');", "import assignment"],
	["import type Parcel = require('depot');", "import assignment"],
	["export = Parcel;", "export assignment"],
	["@wrap class Parcel {}", "decorator"],
])("rejects runtime syntax in %s", (source, construct) => {
	const { scanner, types } = input(source);
	const parse = () => {
		types.rejectRuntimeSyntax();
		if (scanner.token === Token.Import) {
			scanner.scan();
			types.tryImportDeclaration(0);
		} else if (scanner.token === Token.Export) {
			scanner.scan();
			complete(types.tryExportDeclaration(0));
		} else complete(types.tryDeclaration());
	};
	expect(parse, construct).toThrow(expect.objectContaining({ kind: "unsupported" }));
});

test("rejects a constructor parameter property when a binding follows its modifier", () => {
	const { types } = input("readonly parcel: Parcel");
	expect(() => types.rejectParameterProperty()).toThrow(
		expect.objectContaining({ kind: "unsupported", start: 9 }),
	);
});

test("points a value namespace rejection at the export prefix", () => {
	const { scanner, types } = input("export namespace Depot { const cargo = 1 }");
	scanner.scan();
	expect(() => complete(types.tryExportDeclaration(0))).toThrow(
		expect.objectContaining({ kind: "unsupported", start: 0 }),
	);
});
