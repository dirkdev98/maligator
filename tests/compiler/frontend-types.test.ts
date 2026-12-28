import { describe, expect, test } from "vitest";
import { differenceOf, exclusionOf } from "../../scripts/frontend-differential.ts";
import { newIntegers, popFrom, pushTo } from "../../src/compiler/frontend/columns.ts";
import { BodyFlag, Header } from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { noParseWork } from "../../src/compiler/frontend/parse-work.ts";
import type {
	ParsedFunction,
	ParsedProgram,
} from "../../src/compiler/frontend/parser.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Scanner } from "../../src/compiler/frontend/scanner.ts";
import { PatternProbe } from "../../src/compiler/frontend/statements-scan.ts";
import { Token } from "../../src/compiler/frontend/tokens.ts";
import {
	MemberModifier,
	TypeEdits,
	TypeSyntax,
} from "../../src/compiler/frontend/type-syntax.ts";
import type { TypeResult } from "../../src/compiler/frontend/type-syntax.ts";
import { MODULE, parsed, SLOPPY } from "./frontend-testing.ts";

function complete<T extends boolean | void>(answer: TypeResult<T>): T {
	if (typeof answer !== "object") return answer;
	const result = answer.next();
	if (!result.done)
		throw new Error("Expected type syntax without an embedded expression");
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
	const checkpoints = newIntegers();
	const patterns = new PatternProbe(true);
	const types = new TypeSyntax({
		scanner,
		mark() {
			const mark = checkpoints.length;
			pushTo(checkpoints, edits.length);
			scanner.mark(checkpoints);
			pushTo(checkpoints, mark);
		},
		reset() {
			popFrom(checkpoints);
			scanner.rewind(checkpoints);
			edits.rewind(popFrom(checkpoints));
		},
		commit() {
			checkpoints.length = popFrom(checkpoints);
		},
		erase(start, end, replacement) {
			edits.add(start, end, replacement);
		},
		comparisons: new Set(),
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

/** All functions of a program, with their places in the text if those are to be the same. */
function operationsOf({ program, functions, names }: ParsedProgram, withPlaces: boolean) {
	const all: Array<FunctionHir> = [program, ...functions];
	for (const { functions } of all) all.push(...functions);
	return all.map(({ body }) => {
		const text = printHir(body, names);
		if (!withPlaces) return text.replace(/ @-?\d+$/gm, "");
		// Any other function goes on through its last type, as a later parse skips it as a whole.
		const isField = (body[Header.flags]! & BodyFlag.fieldInitializer) !== 0;
		return `${body[Header.entry]} ${isField ? body[Header.length] : ""} ${text}`;
	});
}

/**
 * The JavaScript that is left of a source, which has to be the program that was read, and in the
 * same places unless a semicolon that is left of a type counts for the code before it.
 */
function erased(source: string, options = MODULE, keepsPlaces = true): string {
	const program = parsed(source, { ...options, dialect: "typescript" });
	const left = program.typeEdits!.render(source);
	const isInPlace = keepsPlaces && left.length === source.length;
	expect(operationsOf(parsed(left, options), isInPlace), left).toEqual(
		operationsOf(program, isInPlace),
	);
	return left;
}

/** Why a source is no program, and what of it is why. */
function rejected(source: string, options = MODULE) {
	const program = parseProgram(source, { ...options, dialect: "typescript" });
	if (!(program instanceof Rejection)) return undefined;
	return { kind: program.kind, at: source.slice(program.start, program.end) };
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
	expect(types.tryMemberModifier()).toBe(0);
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
	expect(types.tryMemberModifier()).toBe(MemberModifier.public);
	expect(types.tryMemberModifier()).toBe(MemberModifier.declare);
	complete(types.eraseMember(0, MemberModifier.public | MemberModifier.declare));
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
	expect(scanner.pos).toBe(2);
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
	complete(types.arrowTypeParameters());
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

test("keeps each character and byte in place behind a declaration that it blanks", () => {
	const source = 'type 荷 = "📦";\r\nparcel()';
	const left = erased(source);
	expect(left.trim()).toBe("parcel()");
	expect(left.indexOf("\r\nparcel()")).toBe(source.indexOf("\r\nparcel()"));
	expect(Buffer.byteLength(left)).toBe(Buffer.byteLength(source));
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
	"enum Parcel { Small }",
	"namespace Depot { const cargo = 1 }",
	"namespace Depot { declare const cargo: number }",
	"import Parcel = require('depot');",
	"import type Parcel = require('depot');",
	"export = Parcel;",
	"@wrap class Parcel {}",
])("doesn't support the code that `%s` stands for", (source) => {
	expect(rejected(source)?.kind).toBe("unsupported");
});

test("knows a call by a name with an escape from the text without types", () => {
	const powers = "void [-2 as number ** 2]; ".repeat(3);
	const source = `${powers}export function pack(kilos) { return kilos ? \\u0070ack(0) : pack }`;
	expect(erased(source)).toBe(
		`${"void [(-2 )         ** 2]; ".repeat(3)}export function pack(kilos) { return kilos ? \\u0070ack(0) : pack }`,
	);
	const program = parsed(source, { ...MODULE, dialect: "typescript" });
	expect(operationsOf(program, false).join("\n")).toContain("CalleeBinding");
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

test.each([
	[
		"return",
		"function pick() { return <T,\n>(parcel: T) => parcel }",
		"function pick() { return (  \n  parcel   ) => parcel }",
	],
	[
		"yield",
		"function* pick() { yield <T,\n>(parcel: T) => parcel }",
		"function* pick() { yield (  \n  parcel   ) => parcel }",
	],
	[
		"throw",
		"function pick() { throw <T,\n>(parcel: T) => parcel }",
		"function pick() { throw (  \n  parcel   ) => parcel }",
	],
	[
		"async",
		"const pick = async <T,\n>(parcel: T) => parcel;",
		"const pick = async (  \n  parcel   ) => parcel;",
	],
])(
	"keeps a generic arrow function on the line of the %s before it",
	(_, source, left) => {
		expect(erased(source)).toBe(left);
	},
);

test.each([
	[
		"power",
		"const area = 2 ** 3 as number as any ** 2;",
		"const area =(2 ** 3 )                ** 2;",
	],
	[
		"negation",
		"const area = -2 as number as any ** 2;",
		"const area =(-2 )                ** 2;",
	],
	[
		"negation, line by line",
		"const area = -2 as\n\tnumber as any ** 2;",
		"const area =(-2 ) \n\t              ** 2;",
	],
])(
	"groups a %s that has more than one assertion ahead of another power",
	(_, source, left) => {
		expect(erased(source)).toBe(left);
	},
);

test.each(["1 + 2 as number as any * 3", "a << 1 as number satisfies number + 3"])(
	"rejects `%s`, where an operator after the assertions binds tighter than one before them",
	(source) => {
		expect(rejected(`const area = ${source};`)).toEqual({
			kind: "syntax",
			at: source.at(-3),
		});
	},
);

test.each([
	["abstract accessor size: number;"],
	["protected abstract accessor size: number;"],
	["abstract override accessor size: number;"],
])("erases `%s`, as nothing of it runs", (member) => {
	expect(erased(`abstract class Crate { ${member} }`)).toBe(
		`         class Crate { ${" ".repeat(member.length)} }`,
	);
});

test.each(["accessor size = 1;", "static accessor size: number;"])(
	"doesn't support `%s`",
	(member) => {
		expect(rejected(`class Crate { ${member} }`)?.kind).toBe("unsupported");
	},
);

test.each([
	["get?\nsize() {}", "get;\nsize() {}"],
	["set?\nsize(kilos) {}", "set;\nsize(kilos) {}"],
	["static?\nsize = 1", "static;\nsize = 1"],
	["static static?\nsize = 1", "static static;\nsize = 1"],
	["get?;\nsize() {}", "get ;\nsize() {}"],
	["get? = 1\nsize() {}", "get  = 1\nsize() {}"],
])("keeps the optional field of `%s` a field", (members, left) => {
	expect(erased(`class Crate { ${members} }`)).toBe(`class Crate { ${left} }`);
});

test.each([
	[
		"const weigh = function (this, crate: Crate) { return crate };",
		"const weigh = function (      crate       ) { return crate };",
	],
	["function weigh(this) {}", "function weigh(    ) {}"],
	["type Weigh = (this, crate: Crate) => number;", " ".repeat(44)],
])("takes a `this` without a type in `%s`", (source, left) => {
	expect(erased(source)).toBe(left);
});

test.each([
	["function weigh(this: Scale crate: Crate) {}", "crate"],
	["function weigh(this crate) {}", "crate"],
	["type Weigh = (this: Scale crate: Crate) => number;", "crate"],
])("rejects a parameter right after `this` in `%s`", (source, at) => {
	expect(rejected(source)).toEqual({ kind: "syntax", at });
});

test.each([
	"declare const\nenum Size { Small }",
	"declare namespace Depot { const\nenum Size { Small } }",
])("erases a constant enum on more lines in `%s`", (source) => {
	expect(erased(source).trim()).toBe("");
});

test.each([
	"const\nenum Size { Small }",
	"export const\nenum Size { Small }",
	'export import type Crate = require("depot");',
	'export import Crate = require("depot");',
	"export import Crate = Depot.Crate;",
	'namespace Depot { import type Crate = require("crate"); }',
	"namespace Depot { import type Crate = Yard.Crate; }",
])("doesn't support `%s`, which TypeScript has code for", (source) => {
	expect(rejected(source)?.kind).toBe("unsupported");
});

test.each([
	'declare module "depot" { import type Crate = require("crate"); }',
	"declare namespace Depot { import Crate = Yard.Crate; export import Box = Yard.Box; }",
])("erases the import assignments of `%s`", (source) => {
	expect(erased(source).trim()).toBe("");
});

test.each([
	"export default import.meta;",
	'export default import("depot");',
	'export default import("depot").then;',
])("exports the value of `%s`", (source) => {
	expect(erased(source)).toBe(source);
});

test("rejects a type-only import of what is in a namespace", () => {
	expect(rejected("declare namespace Depot { import type Crate = Yard.Crate; }")).toEqual(
		{
			kind: "syntax",
			at: "Yard",
		},
	);
});

test.each([
	[
		'function pack(size = 1) { type Kilos = number; "use strict"; return size }',
		'function pack(size = 1) { ;                    "use strict"; return size }',
	],
	[
		'const pack = ({ size }) => { interface Crate {} "use strict"; return size };',
		'const pack = ({ size }) => { ;                  "use strict"; return size };',
	],
	[
		'function pack(...sizes) { "aisle"; declare const kilos: number; "use strict" }',
		'function pack(...sizes) { "aisle"; ;                            "use strict" }',
	],
])(
	"has no directive behind a type where parameters don't allow one: `%s`",
	(source, left) => {
		expect(erased(source, SLOPPY)).toBe(left);
	},
);

test("rejects a directive that parameters don't allow", () => {
	expect(rejected('function pack(size = 1) { "use strict"; return size }')).toEqual({
		kind: "syntax",
		at: '"use strict"',
	});
});

test.each([
	[
		"class Crate { size = 1 /* kg */ as number }",
		"class Crate { size = 1 /* kg */           }",
	],
	[
		"class Crate { static size = 1 /* kg */ ! }",
		"class Crate { static size = 1 /* kg */   }",
	],
	[
		"class Crate { size = weigh /* kg */ <number>\n}",
		"class Crate { size = weigh /* kg */         \n}",
	],
	[
		"const size = ((crate: any) => crate /* open */ as any)?.length;",
		"const size = ((crate     ) => crate /* open */       )?.length;",
	],
	[
		"const size = ((crate: any) => crate /* open */ ! /* full */ as any)?.length;",
		"const size = ((crate     ) => crate /* open */   /* full */       )?.length;",
	],
])("has a value end ahead of a comment and a type in `%s`", (source, left) => {
	expect(erased(source)).toBe(left);
});

test.each([
	["class Crate implements Box\n<number> {}", "class Crate               \n         {}"],
	[
		"class Crate implements Box, Lid\n<number> {}",
		"class Crate                    \n         {}",
	],
	[
		"interface Crate extends Box\n<number> {}",
		"                           \n           ",
	],
	[
		"declare class Crate implements Box\n<number> {}",
		"                                  \n           ",
	],
	["class Crate extends Box\n<number> {}", "class Crate extends Box\n         {}"],
])(
	"takes the type arguments of a clause on a line of their own in `%s`",
	(source, left) => {
		expect(erased(source)).toBe(left);
	},
);

describe("a field with a value at the end of its line stays apart from", () => {
	test.each([
		["a modifier of a computed field", "readonly [kind] = 2", ";        [kind] = 2"],
		["a modifier of a generator method", "public *items() {}", ";      *items() {}"],
		["a modifier of a field that is called `in`", "public in = 2", ";      in = 2"],
		[
			"two modifiers of a computed method",
			"protected override [kind]() {}",
			";                  [kind]() {}",
		],
		[
			"a declared field",
			"declare label: string;\n[kind]() {}",
			";                     \n[kind]() {}",
		],
		[
			"an index signature",
			"readonly [name: string]: any;\n*items() {}",
			";                            \n*items() {}",
		],
		[
			"an overload",
			"public [kind](): void;\n[kind]() {}",
			";                     \n[kind]() {}",
		],
		[
			"two of those",
			"declare label: string;\nreadonly [kind] = 2",
			";                     \n         [kind] = 2",
		],
	])("%s", (_, member, left) => {
		for (const field of ["size = 1", "static size = weigh()", "size = (crate) => crate"])
			expect(erased(`class Crate { ${field}\n${member} }`, MODULE, false)).toBe(
				`class Crate { ${field}\n${left} }`,
			);
	});

	test("a modifier behind a value with a type", () => {
		expect(
			erased("class Crate { size = 1 as number\nreadonly [kind] = 2 }", MODULE, false),
		).toBe("class Crate { size = 1          \n;        [kind] = 2 }");
	});
});

test.each([
	[
		"class Crate { size = 1\npublic items() {} }",
		"class Crate { size = 1\n       items() {} }",
	],
	[
		"class Crate { size = 1;\npublic *items() {} }",
		"class Crate { size = 1;\n       *items() {} }",
	],
	[
		"class Crate { size = 1\npublic static *items() {} }",
		"class Crate { size = 1\n       static *items() {} }",
	],
	[
		"class Crate { size\nreadonly [kind] = 2 }",
		"class Crate { size\n         [kind] = 2 }",
	],
	[
		"class Crate { size = 1\ndeclare label: string }",
		"class Crate { size = 1\n                      }",
	],
	[
		"const crate = class { size = 1\ndeclare label: string };\nclass Box { *items() {} }",
		"const crate = class { size = 1\n                      };\nclass Box { *items() {} }",
	],
])("adds nothing where no value could go on: `%s`", (source, left) => {
	expect(erased(source)).toBe(left);
});

test.each([
	[
		"const load = open ? async (): Promise<number> => await 1 : null;",
		"const load = open ? async ()                  => await 1 : null;",
	],
	[
		"const load = open ? async <T>(crate: T): Promise<T> => await crate : null;",
		"const load = open ? async    (crate   )             => await crate : null;",
	],
	[
		"const load = open ? async (): Promise<RegExp> => { return await /}/ } : null;",
		"const load = open ? async ()                  => { return await /}/ } : null;",
	],
])(
	"reads the body of an async arrow function between `?` and `:` in `%s`",
	(source, left) => {
		expect(erased(source)).toBe(left);
	},
);

test("has `await` be a name in an arrow function that isn't async", () => {
	const source = "const load = open ? (): number => await : null;";
	expect(erased(source, SLOPPY)).toBe("const load = open ? ()         => await : null;");
});

test.each([
	["type Kilos = number", ";                  "],
	["interface Crate {}", ";                 "],
	["declare const size: number", ";                         "],
	["namespace Depot {}", ";                 "],
])(
	"ends the statement ahead of `%s` where a generic arrow function comes after it",
	(type, left) => {
		expect(
			erased(`const size = 1; size\n${type}\n<T>(crate: T) => crate;`, MODULE, false),
		).toBe(`const size = 1; size\n${left}\n   (crate   ) => crate;`);
	},
);

test.each([
	"declare const [size, , ...sizes]: Array<number>;",
	"declare let { size, box: { lid }, ...others }: Crate;",
	"declare var { [kind]: size = 1 }: Crate, [lid]: Lids;",
	"export declare const { size }: Crate;",
	"declare namespace Depot { export const [size]: Sizes; let { lid }: Crate; }",
])("erases the patterns of `%s`", (source) => {
	expect(erased(source).trim()).toBe("");
});

test.each([
	[
		"export default function <T>(crate: T) { return crate }",
		"export default function    (crate   ) { return crate }",
	],
	[
		"export default async function<T>(crate: T) {}",
		"export default async function   (crate   ) {}",
	],
	[
		"export default function*<T>(crate: T) {}",
		"export default function*   (crate   ) {}",
	],
	[
		"export default function <T>(crate: T): T;\nexport default function <T>(crate: T) {}",
		`${" ".repeat(41)}\nexport default function    (crate   ) {}`,
	],
])("exports a generic function without a name in `%s`", (source, left) => {
	expect(erased(source)).toBe(left);
});

/** The statements right in the only function of a source. */
function statementsOf(source: string): Array<string> {
	const { functions, statementBoundaries } = parsed(source, {
		...MODULE,
		dialect: "typescript",
		statementBoundaries: true,
	});
	const [{ body, start }] = functions as [ParsedFunction];
	return statementBoundaries!
		.get(body)!
		.map(([, from, to]) => source.slice(start + from, start + to));
}

test("counts a type that leaves nothing as no statement", () => {
	expect(
		statementsOf(
			"function pack(crate) { interface Crate {} crate.size = 1; type Kilos = number; ; return crate }",
		),
	).toEqual(["crate.size = 1;", ";", "return crate"]);
});

test("counts a type that leaves a semicolon as an empty statement", () => {
	expect(
		statementsOf("function pack(crate) { crate.size = 1; interface Crate {} (crate) }"),
	).toEqual(["crate.size = 1;", "interface Crate {}", "(crate)"]);
});

test.each([
	"export @wrap class Crate {}",
	"export default @wrap class Crate {}",
	"export default @wrap abstract class Crate {}",
	"const crate = @wrap class {};",
	"const crate = new @wrap() class {};",
	"@wrap declare class Crate {}",
	"class Crate { @wrap size = 1 }",
])("doesn't support the decorator of `%s`", (source) => {
	expect(rejected(source)?.kind).toBe("unsupported");
});

test.each([
	"declare class Crate { @wrap size: number }",
	"declare class Crate { @wrap() @yard.wrap(1) static size: number; @(wrap) label: string }",
	"declare class Crate { static { } size: number }",
])("erases `%s`", (source) => {
	expect(erased(source).trim()).toBe("");
});

test.each([
	"interface\nCrate {}",
	"export interface\nCrate {}",
	"declare interface\nCrate {}",
	"declare namespace Depot { interface\nCrate {} }",
])("has `interface` be a name at the end of a line in `%s`", (source) => {
	expect(rejected(source)?.kind).toBe("syntax");
});

test("takes the name of a default interface from the next line", () => {
	expect(erased("export default interface\nCrate {}").trim()).toBe("");
});

test.each([
	["constructor<T>(crate: T) {}", "<"],
	["constructor(): Crate {}", ":"],
	["constructor(this: Crate) {}", "this"],
	["constructor(size: number): Crate; constructor(size: any) {}", ":"],
	["get size<T>() { return 1 }", "<"],
	["get size(this: Crate) { return 1 }", "this"],
	["get size?() { return 1 }", "?"],
	["set size<T>(kilos: T) {}", "<"],
	["set size(kilos: number): void {}", ":"],
	["set size(this: Crate, kilos: number) {}", "this"],
	["set size(kilos?: number) {}", "?"],
	["static set size(kilos: number): void {}", ":"],
])("rejects the type of `%s`, which such a member can't have", (member, at) => {
	expect(rejected(`class Crate { ${member} }`)).toEqual({ kind: "syntax", at });
});

test.each([
	["class Crate { constructor?() {} }", "constructor"],
	["class Crate { constructor?(): void; constructor() {} }", "constructor"],
	["declare class Crate { constructor?(); }", "constructor"],
	["declare class Crate { constructor: number }", "constructor"],
])("rejects an optional or typed constructor in `%s`", (source, at) => {
	expect(rejected(source)).toEqual({ kind: "syntax", at });
});

test.each([
	"abstract class Crate { abstract accessor size?: number }",
	"abstract class Crate { abstract accessor #size: number }",
	"abstract class Crate { readonly abstract accessor size: number }",
	"declare class Crate { readonly accessor size: number }",
	"declare class Crate { declare accessor size: number }",
	"declare class Crate { accessor pack(): void }",
])("rejects the accessor of `%s`", (source) => {
	expect(rejected(source)?.kind).toBe("syntax");
});

test.each([
	["abstract get\nsize(): number", "            \n              "],
	["abstract set\nsize(kilos: number)", "            \n                   "],
	["static pack(): void; static\npack() {}", "                     static\npack() {}"],
])("reads the word of JavaScript at the end of a line in `%s`", (members, left) => {
	expect(erased(`export abstract class Crate { ${members} }`)).toBe(
		`export          class Crate { ${left} }`,
	);
});

test("erases a field that an ambient class declares", () => {
	expect(erased("declare class Crate { declare private size: number }").trim()).toBe("");
});

test.each([
	["{ get size<T>() { return 1 } }", "<"],
	["{ get size(this: Crate) { return 1 } }", "this"],
	["{ set size(kilos: number): void {} }", ":"],
	["{ set size(kilos?: number) {} }", "?"],
])("rejects the type of an accessor in `%s`", (value, at) => {
	expect(rejected(`const crate = ${value};`)).toEqual({ kind: "syntax", at });
});

test.each([
	["get size(): number { return 1 }", "get size()         { return 1 }"],
	["set size(kilos: number) {}", "set size(kilos        ) {}"],
	["get<T>(this: Crate): void {}", "get   (           )       {}"],
	["set?(kilos?: T): void {}", "set (kilos    )       {}"],
	["'constructor'(crate: T) {}", "'constructor'(crate   ) {}"],
])("erases the types that `%s` can have", (member, left) => {
	expect(erased(`class Crate { ${member} }`)).toBe(`class Crate { ${left} }`);
});

describe("rejects a modifier", () => {
	test.each([
		"readonly pack() {}",
		"readonly get size() { return 1 }",
		"readonly constructor() {}",
		"declare pack(): void;",
		"declare get size(): number;",
	])("that a method can't have in `%s`", (member) => {
		expect(rejected(`class Crate { ${member} }`)?.kind).toBe("syntax");
	});

	test.each([
		"private #size = 1",
		"public static #size = 1",
		"declare #size: number",
		"protected #pack() {}",
		"private async *#pack() {}",
		"public get #size() { return 1 }",
	])("that a private name can't have in `%s`", (member) => {
		expect(rejected(`class Crate { ${member} }`)?.kind).toBe("syntax");
	});

	test.each([
		"static public size = 1",
		"readonly static size = 1",
		"readonly private size = 1",
		"override static size = 1",
		"readonly override size = 1",
		"public private size = 1",
		"public public size = 1",
		"readonly readonly size = 1",
		"override declare size: number",
		"declare override size: number",
	])("that is out of place in `%s`", (member) => {
		expect(rejected(`class Crate extends Box { ${member} }`)?.kind).toBe("syntax");
	});

	test.each([
		"abstract private size: number",
		"private abstract size: number",
		"static abstract size: number",
		"abstract static size: number",
		"override abstract size: number",
		"abstract public size: number",
		"abstract #size: number",
		"abstract async pack(): Promise<void>",
	])("that goes with nothing abstract in `%s`", (member) => {
		expect(rejected(`abstract class Crate extends Box { ${member} }`)?.kind).toBe(
			"syntax",
		);
	});

	test.each([
		"public [name: string]: any",
		"declare [name: string]: any",
		"public static {}",
		"readonly static {}",
	])("of what has no name in `%s`", (member) => {
		expect(rejected(`class Crate { ${member} }`)?.kind).toBe("syntax");
	});
});

test.each([
	"class Crate { abstract size: number }",
	"class Crate { abstract pack(): void }",
	"const crate = class { abstract size: number };",
])("rejects the abstract member of `%s`, which isn't abstract itself", (source) => {
	expect(rejected(source)?.kind).toBe("syntax");
});

test.each([
	[
		"public static override readonly size = 1",
		"       static                   size = 1",
	],
	["protected override async pack() {}", "                   async pack() {}"],
	["declare public readonly size: number", "                                    "],
	["public declare static size: number", "                                  "],
	["static readonly [name: string]: any", "                                   "],
	["readonly #size = 1", "         #size = 1"],
	["static override #pack() {}", "static          #pack() {}"],
	["protected abstract override readonly size: number", " ".repeat(49)],
	["abstract get size(): number", " ".repeat(27)],
])("erases the modifiers of `%s`", (member, left) => {
	expect(erased(`export abstract class Crate extends Box { ${member} }`)).toBe(
		`export          class Crate extends Box { ${left} }`,
	);
});

test.each([
	"function pack(size: number): void; const size = 1; function pack(size: any) {}",
	"function pack(size: number): void; function unpack(size: any) {}",
	"function pack(size: number): void;",
	"function outer() { function pack(size: number): void; }",
	"export function pack(size: number): void; type Kilos = number; export function pack(size: any) {}",
	"class Crate { pack(): void; }",
	"class Crate { pack(): void; size = 1; pack() {} }",
	"class Crate { pack(): void; unpack() {} }",
	"class Crate { constructor(size: number); }",
	"class Crate { constructor(size: number); pack() {} }",
	"class Crate { [Symbol.iterator](): void; pack() {} }",
	"class Crate { #pack(): void; pack() {} }",
	"class Crate { pack(): void; [pack]() {} }",
	'class Crate { ["pack"](): void; unpack() {} }',
	'class Crate { ["pack" + size](): void; pack() {} }',
	"class Crate { [-1](): void; 1() {} }",
])("rejects a signature without a function right after it in `%s`", (source) => {
	expect(rejected(source)?.kind).toBe("syntax");
});

test.each([
	"function pack(size: number): void; function pack(size: string): void; function pack(size: any) {}",
	"async function pack(size: number): Promise<void>; async function pack(size: any) {}",
	"export default function pack(size: number): void; export default function pack(size: any) {}",
	"export default function (size: number): void; export default function (size: any) {}",
])("erases only the signatures of `%s`", (source) => {
	const last = source.lastIndexOf(";") + 1;
	expect(erased(source)).toBe(
		" ".repeat(last) + source.slice(last).replace(": any", "     "),
	);
});

test.each([
	["constructor(size: number); constructor(size: any) {}", "constructor(size) {}"],
	["public static pack(): void; public static pack() {}", "static pack() {}"],
	["[Symbol.iterator](): any; *[Symbol.iterator]() {}", "*[Symbol.iterator]() {}"],
	["#pack(): void; #pack() {}", "#pack() {}"],
	["'pack'(): void; pack() {}", "pack() {}"],
	["pack(): void; ['pack']() {}", "; ['pack']() {}"],
	["[`pack`](): void; pack() {}", "pack() {}"],
	["0x1(): void; 1() {}", "1() {}"],
	["[-1](): void; '-1'() {}", "; '-1'() {}"],
	["pack?(): void; size = 1", "size = 1"],
	["async(): void; async() {}", "async() {}"],
	["static(): void; static() {}", "static() {}"],
])("erases only the signatures of the members `%s`", (members, left) => {
	expect(erased(`class Crate { ${members} }`).replace(/\s+(?=[ )])/g, "")).toBe(
		`class Crate { ${left} }`,
	);
});

test.each([
	"class Crate { size?!: number }",
	"class Crate { size!: number = 1 }",
	"class Crate { static size!: number }",
	"class Crate { declare size!: number }",
	"abstract class Crate { abstract size!: number }",
	"declare class Crate { size!: number }",
])("rejects the definite assignment of `%s`", (source) => {
	expect(rejected(source)?.kind).toBe("syntax");
});

test("takes an assignment to a property of a call in the key of an erased member", () => {
	const source = "interface Crate { [[pick().size] = sizes]: string; }";
	expect(erased(source)?.trim()).toBe("");
});

test("takes an optional field with a value", () => {
	expect(erased("class Crate { size?: number = 1 }")).toBe(
		"class Crate { size          = 1 }",
	);
});

test.each(["weigh<number>?.name", "weigh<number>?.#name", "weigh<number>.name"])(
	"rejects a property of the instantiation in `%s`",
	(value) => {
		expect(rejected(`class Crate { #name; size = ${value} }`)?.kind).toBe("syntax");
	},
);

test.each([
	["weigh<number>?.()", "weigh        ?.()"],
	['weigh<number>?.["name"]', 'weigh        ?.["name"]'],
	["weigh<number>?.<string>()", "weigh        ?.        ()"],
	["(weigh<number>)?.name", "(weigh        )?.name"],
])("goes on after the instantiation in `%s`", (value, left) => {
	expect(erased(`const size = ${value};`)).toBe(`const size = ${left};`);
});

test.each([
	"declare function pack(...sizes: number[],): void;",
	"declare class Crate { pack(...sizes: number[],): void }",
	"declare const pack: (...sizes: number[],) => void;",
	"declare namespace Depot { interface Crate { pack(...sizes: number[],): void } }",
])("takes the comma behind a rest parameter in `%s`", (source) => {
	expect(erased(source).trim()).toBe("");
});

test.each([
	"type Pack = (...sizes: number[],) => void;",
	"interface Crate { pack(...sizes: number[],): void }",
	"function pack(...sizes: number[],): void; function pack(...sizes: any) {}",
	"declare function pack(...sizes: number[], crate: Crate): void;",
	"declare const size: number; type Pack = (...sizes: number[],) => void;",
])("rejects what comes behind a rest parameter in `%s`", (source) => {
	expect(rejected(source)?.kind).toBe("syntax");
});

test.each(["type Sizes = [number\n?];", "declare function pack(): void\n{ }"])(
	"rejects `%s`, where a type ends at the end of the line",
	(source) => {
		expect(rejected(source)?.kind).toBe("syntax");
	},
);

test.each([
	[
		"what has an assertion is one operand of the operator after it",
		"const weight = 2 ** 3 as number as number ** 2;",
	],
	[
		"what has an assertion is one operand of the operator after it",
		"const weight = 1 + 2 as number as number * 3;",
	],
	[
		"what has an assertion is one operand of the operator after it",
		"const weight = -2 as number as number ** 2;",
	],
	[
		"a string after a type is no directive",
		'function pack(size = 1) { type Kilos = number; "use strict"; return size }',
	],
	[
		"a type that goes away from between statements or members leaves a semicolon if they need one",
		"class Crate { size = 1\nreadonly [Symbol.toStringTag] = 'crate' }",
	],
])("%s: `%s` is a known difference, unless the candidate fails", (name, text) => {
	const input = { file: "crate.ts", goal: "module", text } as const;
	const found = differenceOf(input)!;
	expect(exclusionOf(input, found)).toBe(name);
	const failed = { ...found, candidate: "crashes: the types", control: "accepts" };
	expect(exclusionOf(input, failed)).toBeUndefined();
});

describe("an `!` that a declaration can't have, which only the old eraser takes,", () => {
	const KNOWN =
		"an ! that a declaration can't have is no TypeScript, though it can be erased";
	const inputOf = (text: string) => ({ file: "crate.ts", goal: "module", text }) as const;

	test.each([
		"class Crate { size! }",
		"class Crate { size! /* one */; lid = 1 }",
		"class Crate { size! = 1 }",
		"class Crate { size!: () => void = pack }",
		"class Crate { static size!: number }",
		"let size!;",
		"let size!: number = 1;",
		"for (let size! of sizes);",
	])("is a known difference in `%s`", (source) => {
		const input = inputOf(source);
		expect(exclusionOf(input, differenceOf(input)!)).toBe(KNOWN);
	});

	test.each([
		"class Crate { size!: number }",
		"class Crate { size = crate! }",
		"class Crate { static size = crate! }",
		"class Crate { static lid\nsize!: number }",
		"let size!: number;",
		"let size = crate!;",
		"for (crate! of sizes);",
	])("covers no rejection of `%s`", (source) => {
		const failed = {
			path: "$",
			group: "candidate rejects as syntax, control accepts",
			candidate: "rejects as syntax: Unexpected token '!'",
			control: "accepts",
		};
		expect(exclusionOf(inputOf(source), failed)).not.toBe(KNOWN);
	});
});

describe("a signature without its function, which only the old eraser takes,", () => {
	const KNOWN =
		"a signature without its function is no TypeScript, though it can be erased";
	const inputOf = (text: string) => ({ file: "crate.ts", goal: "module", text }) as const;

	test.each([
		"function pack(size: number): void;",
		"function* pack(): void;",
		"const pack = 1; function pack(): void;",
		'import { embedFile } from "maligator:assets"; embedFile(); function pack(): void;',
		"class Crate { pack(): void; size = 1 }",
		"class Crate { get size(): number }",
		"class Crate { constructor(size: number) }",
		"{ function pack(size: number): void; pack }",
		"{ function pack(size: number): void; var pack }",
		"function pack<Size extends () => void>(size: Size): { size: Size } | null;",
		"class Crate { of<Size>(sizes: ReadonlyArray<Size>) }",
		"class Crate { static pack(): void; pack }",
		"class Crate { static pack(): void; pack() {} }",
		"class Crate { pack(): void; get pack() { return 1 } }",
	])("is a known difference in `%s`", (source) => {
		const input = inputOf(source);
		expect(exclusionOf(input, differenceOf(input)!)).toBe(KNOWN);
	});

	test.each([
		"function pack(size: number): void; function pack(size: any) {}",
		"class Crate { static pack(): void; static async pack() {} }",
		"class Crate { constructor(size: number); constructor(size: any) {} }",
		"class Crate { static pack<Size>(): { size: Size }; /* one */ public static pack() {} }",
		'class Crate { pack(): void; ["pack"]() {} }',
		"function pack(size: number): void {}; pack",
		"function pack(): void; function pack(size: number): void; function pack(size?: any) {}",
		"pack(size);",
		"declare function pack(size: number): void;",
		"abstract class Crate { abstract pack(): void }",
	])("covers no rejection of `%s`", (source) => {
		const failed = {
			path: "$",
			group: "candidate rejects as syntax, control accepts",
			candidate: "rejects as syntax: Unexpected token ';'",
			control: "accepts",
		};
		expect(exclusionOf(inputOf(source), failed)).not.toBe(KNOWN);
	});
});

/** The units that a parse reads of a source, each time that it reads them. */
function unitsRead(source: string): number {
	const work = noParseWork();
	parseProgram(source, { ...MODULE, dialect: "typescript", work });
	return work.scannedUnits;
}

const REPEATED: Readonly<Record<string, (count: number) => string>> = {
	"a list of comparisons": (count) => `bins = [${"load < room, ".repeat(count)}];`,
	"arguments that are comparisons": (count) => `pack(${"load < room, ".repeat(count)});`,
	"comparisons of properties": (count) =>
		`bins = [${"crate.load < bin.room, ".repeat(count)}];`,
	"a union of comparisons": (count) => `bins = 0${" | load < room".repeat(count)};`,
	"comparisons in parentheses": (count) =>
		`bins = ${"load < (".repeat(count)}room${")".repeat(count)};`,
	"comparisons in templates": (count) =>
		`bins = ${"load < `${".repeat(count)}room${"}`".repeat(count)};`,
	"a comparison of comparisons": (count) => `bins = load${" < room".repeat(count)};`,
};

test.for(Object.entries(REPEATED))(
	"twice as much of %s is twice the work",
	([, source]) => {
		expect(unitsRead(source(80)) / unitsRead(source(40))).toBeLessThan(2.2);
	},
);

/** Each level can be read in more than one way, and has the next level in what is tried first. */
const NESTED: Readonly<Record<string, (count: number) => string>> = {
	"comparisons with a computed key": (count) =>
		`bins = ${"load < { [".repeat(count)}room${"]: 1 }".repeat(count)};`,
	"comparisons with a computed key in parentheses": (count) =>
		`bins = ${"load < ({ [".repeat(count)}room${"]: 1 })".repeat(count)};`,
	"comparisons with an assignment in a computed key": (count) =>
		`bins = ${"load < { [load = ".repeat(count)}room${"]: 1 }".repeat(count)};`,
	"conditionals that end in an arrow function": (count) =>
		`bins = ${"full ? (load) : crate => ".repeat(count)}room;`,
	"conditionals with a typed arrow function": (count) =>
		`bins = ${"full ? (load): Crate => ".repeat(count)}room${" : load".repeat(count)};`,
	"conditionals with a typed async arrow function": (count) =>
		`bins = ${"full ? async (load): Crate => ".repeat(count)}room${" : load".repeat(count)};`,
	"conditional types behind infer": (count) =>
		`type Bin = ${"[infer Crate extends ".repeat(count)}Room${" ? 1 : 2]".repeat(count)};`,
};

test.for(Object.entries(NESTED))(
	"twice the depth of %s is twice the work",
	([, source]) => {
		expect(rejected(source(16))).toBeUndefined();
		expect(unitsRead(source(16)) / unitsRead(source(8))).toBeLessThan(2.3);
	},
);

test.each([
	["load < { [", "]: 1 }"],
	["full ? (load): Crate => ", " : load"],
])("twice the depth of `%s…%s` around a fault is twice the work", (before, after) => {
	const source = (count: number) =>
		`bins = ${before.repeat(count)}?${after.repeat(count)};`;
	expect(rejected(source(16))).toEqual({ kind: "syntax", at: "?" });
	expect(unitsRead(source(16)) / unitsRead(source(8))).toBeLessThan(2.3);
});

test.each([
	"full ? next = (size) : crate => load",
	"full ? next = (size): Crate => load : crate",
	"full ? next = async (size) : crate => load",
])("a type can have the key `%s`", (key) => {
	expect(erased(`type Crate = { [${key}]: 1 }; size`).trim()).toBe("size");
});

test("a condition behind infer goes on with the type around it", () => {
	expect(
		erased(
			"let bin: Load extends [infer Crate extends Box ? 1 : 2, infer Room extends Box] ? Crate : Room = load;",
		),
	).toMatch(/^let bin {5,}= load;$/);
});

test("a constraint can have a condition of its own type behind it", () => {
	expect(
		erased("let bin: Load extends infer Crate extends Box ? Crate : 2 = load;"),
	).toMatch(/^let bin {5,}= load;$/);
});

test("finds type arguments behind and inside comparisons that were read as types", () => {
	expect(
		erased(
			"bins = [load < room<Crate>(size), pack<Crate>, load < sort<Bin<Crate>>(size)];",
		),
	).toBe(
		"bins = [load < room       (size), pack       , load < sort            (size)];",
	);
});

test.each([
	"{ pack<Size>() {} }",
	"{ async pack<Size>() {} }",
	"{ *pack<Size>() {} }",
	"{ async *pack<Size>() {} }",
	"{ 'pack' <Size>() {} }",
	"{ [size]<Size>() {} }",
	"{ get<Size extends { [size]: 1 }>() {} }",
	"class { pack<Size>() {} }",
	"class { static async *[size]<Size>() {} }",
	"class { #pack<Size>() {} }",
])("a method starts behind its type parameters in `%s`", (value) => {
	const source = `crate = ${value};`;
	const { program, names } = parsed(source, { ...MODULE, dialect: "typescript" });
	expect(printHir(program.body, names)).toContain(
		`Function 0 @${source.indexOf("()")}\n`,
	);
});
