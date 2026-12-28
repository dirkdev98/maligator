import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { generate } from "../../scripts/fuzz/generator.ts";
import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import type { Diagnostic } from "../../src/compiler/diagnostics.ts";
import { emitImage } from "../../src/compiler/dynamic-source.ts";
import type { DynamicFunctionPrefix } from "../../src/compiler/dynamic-source.ts";
import { compileDynamicSource } from "../../src/compiler/dynamic-source.ts";
import type { EvalScopeLayout } from "../../src/compiler/eval-scope.ts";
import { readLiteralDefinition } from "../../src/compiler/frontend/definition.ts";
import { LoadedFiles } from "../../src/compiler/frontend/loaded-files.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { rejectionDiagnostic } from "../../src/compiler/frontend/rejection-diagnostics.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { RejectionKind } from "../../src/compiler/frontend/rejection.ts";
import {
	isFunctionExportName,
	requireModuleSyntax,
} from "../../src/compiler/frontend/syntax-checks.ts";
import { isTypeScript, MODULE_BODY } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import { ModuleLoader } from "../../src/compiler/module-loader.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";

type Goal = "module" | "commonjs" | "sloppy" | "strict";

/** The diagnostic for rejected text, or undefined for accepted text. */
function reported(
	text: string,
	goal: Goal = "module",
	file = "panel.js",
): Diagnostic | undefined {
	const commonJS = goal === "commonjs";
	const parsed = parseProgram(text, {
		goal: goal === "module" ? "module" : "script",
		commonJS,
		strict: goal === "strict",
		dialect: isTypeScript(file) ? "typescript" : "javascript",
		names: new NameTable(0),
	});
	return parsed instanceof Rejection
		? rejectionDiagnostic(parsed, { file, text, commonJS })
		: undefined;
}

/** What V8 says is wrong with a sloppy script. */
function v8Message(text: string): string {
	try {
		new Script(text);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error(`V8 takes ${text}`);
}

const rejection = (kind: RejectionKind, message = "Something", inTypes = false) =>
	new Rejection(kind, message, 2, 3, inTypes);

describe("a diagnostic of a rejected source", () => {
	test.each([
		[
			"a redeclared name",
			"module",
			"let shelf = 1\nconst row = 2\nlet shelf = 3",
			3,
			5,
			"syntax error: Identifier 'shelf' has already been declared",
		],
		[
			"a redeclared import",
			"module",
			"import { edge } from './edge.js'\nfunction edge() {}",
			2,
			10,
			"syntax error: Identifier 'edge' has already been declared",
		],
		[
			"a name that a catch parameter has",
			"module",
			"try {} catch (e) { let e = 2 }",
			1,
			24,
			"syntax error: Identifier 'e' has already been declared",
		],
		[
			"a regular expression without an end",
			"module",
			"\n  shelf = /ab",
			2,
			11,
			"syntax error: Invalid regular expression: missing /",
		],
		[
			"a regular expression that isn't one",
			"module",
			"shelf = /(/",
			1,
			9,
			"syntax error: Invalid regular expression: /(/: Unterminated group",
		],
		[
			"CommonJS with an error",
			"commonjs",
			"let shelf\nlet shelf",
			2,
			5,
			"unsupported CommonJS module syntax: Identifier 'shelf' has already been declared",
		],
		[
			"a script with an error",
			"sloppy",
			"let shelf\r\n\tlet shelf",
			2,
			6,
			"syntax error: Identifier 'shelf' has already been declared",
		],
	] as const)(
		"reports the source position of %s",
		(_, goal, text, line, column, message) => {
			expect(reported(text, goal)).toEqual({
				file: "panel.js",
				line,
				column,
				message,
				earlyError: { phase: "parse", name: "SyntaxError" },
			});
		},
	);

	test.each([
		[
			"a name exported twice",
			"const a = 1\nconst b = 2\nexport { a, b as a }",
			3,
			18,
			"syntax error: Duplicate export of 'a'",
		],
		[
			"a `with` statement in strict code",
			"export {}\nwith ({}) {}",
			2,
			1,
			"syntax error: Strict mode code may not include a with statement",
		],
	] as const)(
		"points at the offending token for %s",
		(_, text, line, column, message) => {
			expect(reported(text)).toMatchObject({ line, column, message });
		},
	);

	test("is at the second `__proto__` of an object in a target", () => {
		const text = "[{ __proto__: 1, __proto__: 2 }.value] = rows";
		expect(reported(text)).toEqual({
			file: "panel.js",
			line: 1,
			column: 18,
			earlyError: { phase: "parse", name: "SyntaxError" },
			message:
				"syntax error: Duplicate __proto__ fields are not allowed in object literals",
		});
	});

	test("an unsupported auto-accessor diagnostic names its private identifier", () => {
		expect(reported("class Shelf { accessor #slot; }", "sloppy")).toEqual({
			file: "panel.js",
			line: 1,
			column: 24,
			earlyError: { phase: "parse", name: "SyntaxError" },
			message: "syntax error: Unexpected identifier '#slot'",
		});
	});

	test.each(["\n", "\r\n", "\r", "\u2028", "\u2029"])(
		"has its line and UTF-16 column after a line break %j",
		(lineBreak) => {
			const text = `'😀';${lineBreak}'😀'; @`;
			expect(reported(text)).toMatchObject({ line: 2, column: 7 });
		},
	);

	test.each([
		"let shelf; shelf 1",
		"shelf 1.5",
		"shelf .5",
		"shelf 'a'",
		"shelf row",
		"shelf true",
		"{ shelf",
		"shelf)",
		"shelf = 'a",
		"shelf = '\\x1'",
		"shelf = '\\u12'",
		"shelf = `\\01`",
		"shelf = `\\x1`",
		"shelf = 0x",
		"shelf = 1a",
		"shelf = 1_",
		"shelf = 1__0",
		"shelf\\x",
		"/* shelf",
		"@",
		"/a/gg",
		"/a/uv",
		"enum Shelf {}",
		"v\\u0061r shelf",
		"n\\u0065w: {}",
		"'use strict'; 010",
		"'use strict'; 09",
		"'use strict'; '\\01'",
		"'use strict'; '\\8'",
		"'use strict'; var public",
		"'use strict'; delete shelf",
		"'use strict'; eval = 1",
		"1 = 2",
		"1++",
		"new.target",
		"return",
		"import shelf from 'shelf'",
		"import.meta",
		"const shelf",
		"({ get x(a) {} })",
		"({ set x() {} })",
	])("has the words of V8 for %s", (text) => {
		expect(reported(text, "sloppy")?.message).toBe(`syntax error: ${v8Message(text)}`);
	});

	test("is an early error only if the language rejects the text", () => {
		const source = { file: "panel.js", text: "a b" };
		const place = { file: "panel.js", line: 1, column: 3 };
		expect(rejectionDiagnostic(rejection("syntax"), source)).toEqual({
			...place,
			earlyError: { phase: "parse", name: "SyntaxError" },
			message: "syntax error: Something",
		});
		expect(rejectionDiagnostic(rejection("unsupported"), source)).toEqual({
			...place,
			message: "unsupported syntax: Something",
		});
		expect(rejectionDiagnostic(rejection("limit"), source)).toEqual({
			...place,
			message: "compiler limit: Something",
		});
	});

	test.each([
		[
			"an enum",
			"export const unused = 1\nexport enum Color { Red }",
			2,
			8,
			"unsupported TypeScript syntax: TypeScript enum is not supported in strip-only mode",
		],
		[
			"a parameter property",
			"export class Account {\n  constructor(public balance: number) {}\n}",
			2,
			22,
			"unsupported TypeScript syntax: TypeScript parameter property is not supported in strip-only mode",
		],
		[
			"a namespace with code",
			"export namespace Units {\n  export const size = 1\n}",
			1,
			1,
			"unsupported TypeScript syntax: TypeScript namespace declaration is not supported in strip-only mode",
		],
		[
			"an import assignment",
			"import legacy = require('./legacy.cjs')",
			1,
			1,
			"unsupported TypeScript syntax: TypeScript import equals declaration is not supported in strip-only mode",
		],
		[
			"an export assignment",
			"const shelf = 1\nexport = shelf",
			2,
			1,
			"unsupported TypeScript syntax: TypeScript export assignment is not supported in strip-only mode",
		],
	] as const)(
		"points to unsupported TypeScript syntax for %s",
		(_, text, line, column, message) => {
			expect(reported(text, "module", "panel.ts")).toEqual({
				file: "panel.ts",
				line,
				column,
				message,
			});
		},
	);

	test("points at the end of an unfinished type", () => {
		expect(reported("let size: { a: number", "module", "panel.ts")).toEqual({
			file: "panel.ts",
			line: 1,
			column: 22,
			message: "syntax error: Expected a property name",
		});
	});

	test.each([
		["a decorator", "const mark = 1\n@mark\nclass Tagged {}", 2],
		["an auto-accessor", "class Tagged { accessor size = 1 }", 1],
		["an angle-bracket assertion", "const size = <number>input", 1],
	])("says of %s in TypeScript that it is unsupported", (_, text, line) => {
		const diagnostic = reported(text, "module", "panel.ts");
		expect(diagnostic?.line).toBe(line);
		expect(diagnostic?.message).toMatch(/^unsupported /);
		expect(diagnostic).not.toHaveProperty("earlyError");
	});
});

describe("a definition module", () => {
	const readDefinition = (source: string) => readLiteralDefinition(source, "defineBuild");
	const HEAD = 'import { defineBuild } from "@maligator/cli";\n';

	test("is read without running if its default export is a literal", () => {
		const read = readDefinition(
			`${HEAD}export default defineBuild({
				entry: "src/main.ts", 'out dir': \`dist\`, 7: [1, -2.5, 0x10, [], {}],
				nested: { strict: true, off: false, none: null, zero: -0 },
			} satisfies Shelf);`,
		);
		expect(read?.value).toEqual({
			entry: "src/main.ts",
			"out dir": "dist",
			7: [1, -2.5, 16, [], {}],
			nested: { strict: true, off: false, none: null, zero: -0 },
		});
	});

	test.each([
		["a literal without a helper", 'export default { entry: "main.ts" }'],
		[
			"only types besides the export",
			`${HEAD}import type { Shelf } from "./shelf.ts";\ninterface Row { size: number }\nexport default { a: 1 } as Row;`,
		],
		["a helper in the helper", `${HEAD}export default defineBuild(defineBuild([1]))`],
		["a literal in parentheses", "export default (((-1)))"],
	])("is read with %s", (_, source) => {
		expect(readDefinition(source)).toBeDefined();
	});

	test.each([
		["a name", "const entry = 1\nexport default { entry }"],
		["a call", `${HEAD}export default defineBuild({ entry: pick() })`],
		["a helper that isn't imported", "export default defineBuild({})"],
		[
			"a helper under another name",
			'import { defineBuild as d } from "@maligator/cli"\nexport default d({})',
		],
		[
			"the import of something else",
			'import { defineBuild } from "./own.ts"\nexport default defineBuild({})',
		],
		["another import", `${HEAD}import "./shelf.ts"\nexport default defineBuild({})`],
		["two arguments", `${HEAD}export default defineBuild({}, 1)`],
		["an optional call", `${HEAD}export default defineBuild?.({})`],
		["an argument that is spread", `${HEAD}export default defineBuild(...[{}])`],
		["a computed key", 'export default { ["entry"]: 1 }'],
		["a prototype", "export default { __proto__: null }"],
		["a method", "export default { entry() {} }"],
		["a getter", "export default { get entry() { return 1 } }"],
		["a spread", "export default { ...{ entry: 1 } }"],
		["a hole", "export default [1, , 2]"],
		["an operator", "export default 1 + 1"],
		["a sign on a sign", "export default - -1"],
		["a sequence", "export default (1, 2)"],
		["a substitution", "export default `a${1}`"],
		["a regular expression", "export default /a/"],
		["a BigInt", "export default 1n"],
		["a function", "export default function () {}"],
		["a statement", "export default 1;\n;"],
		["a directive", '"use strict"\nexport default 1'],
		["no default export", "export const entry = 1"],
		["an error", "export default {"],
		["a type that can't be erased", "enum Shelf {}\nexport default 1"],
	])("runs as a program if it has %s", (_, source) => {
		expect(readDefinition(source)).toBeUndefined();
	});
});

test.each([
	["open", true],
	["_open", true],
	["async", true],
	["of", true],
	["get", true],
	["undefined", true],
	["constructor", true],
	["await", false],
	["yield", false],
	["let", false],
	["static", false],
	["eval", false],
	["arguments", false],
	["enum", false],
	["class", false],
	["null", false],
	["implements", false],
] as const)("checks whether %s can name an exported function", (name, expected) => {
	expect(isFunctionExportName(name)).toBe(expected);
});

test.each(["", "a() {} export function b", "a() {}; //"])(
	"text that isn't one name is no function name: %j",
	(text) => {
		expect(isFunctionExportName(text)).toBe(false);
	},
);

test("a program that the fuzzer generates is a module", () => {
	for (let seed = 0; seed < 8; seed++)
		expect(() => requireModuleSyntax(generate(seed).source, "case.js")).not.toThrow();
});

test("a reduced program that isn't a module any more is an error with its place", () => {
	expect(() => requireModuleSyntax("let a\nlet a", "case.js")).toThrow(
		"case.js:2:5: syntax error: Identifier 'a' has already been declared",
	);
});

type DynamicSource = Parameters<typeof compileDynamicSource>[0];

const POLICY = { mutablePrimordials: false, realms: true, preciseRoots: false };
const EVAL = { goal: "script", origin: "eval", policy: POLICY } as const;

const script = (text: string): DynamicSource => ({
	...EVAL,
	text,
	context: "global-script",
});
const indirect = (text: string): DynamicSource => ({
	...EVAL,
	text,
	context: "indirect-eval",
});
const direct = (text: string, layout: EvalScopeLayout): DynamicSource => ({
	...EVAL,
	text,
	context: "direct-eval",
	layout,
});
const functionOf = (
	parameters: string,
	body: string,
	prefix: DynamicFunctionPrefix = "function",
): DynamicSource => ({
	goal: "function",
	origin: "eval",
	policy: POLICY,
	prefix,
	parameters,
	body,
});

function requiredGlobals(request: DynamicSource): ReadonlyArray<string> {
	const result = compileDynamicSource(request);
	if (result.kind !== "image") throw new Error(result.diagnostics[0]!.message);
	return result.globals;
}

function rejected(
	request: DynamicSource,
	line: number,
	column: number,
	earlyError = true,
): string {
	const result = compileDynamicSource(request);
	if (result.kind !== "rejected") throw new Error("compiled");
	expect(result.diagnostics).toHaveLength(1);
	const [diagnostic] = result.diagnostics;
	expect(diagnostic).toMatchObject({ file: "eval", line, column });
	expect(diagnostic?.earlyError).toEqual(
		earlyError ? { phase: "parse", name: "SyntaxError" } : undefined,
	);
	return diagnostic!.message.replace(/^syntax error: /, "");
}

describe("a script that a running program compiles", () => {
	test("global vars of a for-in statement are declared in source order", () => {
		const source = "for (var key in rows) { var label; }";
		const { declarations } = lowerModule("rows.js", "dependency", source, {
			script: "sloppy",
		});
		const { ir } = declarations
			.find(({ name }) => name === MODULE_BODY)!
			.families.get(MODULE_BODY)!;
		const call = ir.op.findIndex(
			(op, at) => op === Op.Runtime && ir.a[at] === runtime("scriptDeclarations"),
		);
		const start = ir.b[call]!;
		const names = [];
		for (let argument = start + 2; argument < start + ir.c[call]!; argument += 3)
			names.push(ir.names[ir.a[ir.operands[argument]!]!]);
		expect(names).toEqual(["key", "label"]);
	});

	test.each([
		["a repeated name", "var row; let row", 14],
		["a `var` that passes a lexical name", "let row; { var row }", 16],
		["a function and a lexical name", "function row() {} let row", 23],
	] as const)(
		"reports the words of V8 at the offending token for %s",
		(_, text, column) => {
			expect(rejected(script(text), 1, column)).toBe(v8Message(text));
		},
	);
});

describe("code of an indirect eval", () => {
	test("a shared function in eval contributes only its written binding to the identity", () => {
		const source = "function load() {} load()";
		const { declarations } = lowerModule("snippet.js", "dependency", source, {
			script: "sloppy",
			evalCode: true,
			evalPolicy: true,
			digest: (bytes) => new TextDecoder().decode(bytes),
		});
		const body = declarations.find(({ name }) => name === MODULE_BODY)!;
		expect(JSON.parse(body.identity)).toContainEqual([["load", null]]);
	});

	test("asks the program for the names that it shares", () => {
		expect(
			requiredGlobals(
				indirect("var total = later + 1; function f() { return total } f()"),
			),
		).toEqual(["f", "later", "total"]);
	});

	test.each([
		"'use strict'; f(); var row; function f() { return row + later }",
		"'use strict'; { function f() { return 1 } } later",
		"'use strict'; var a = 1; let b = () => a; function f() { return a++ + later } f(); b",
	])("keeps its `var`s and functions to itself in strict code: %s", (text) => {
		expect(requiredGlobals(indirect(text))).toEqual(["later"]);
	});

	test("is JavaScript, so that an annotation isn't erased", () => {
		const text = "let n: number = 1";
		expect(rejected(indirect(text), 1, 6)).toBe(v8Message(text));
	});

	test.each([
		["`new.target`", "new.target", 1],
		["`super`", "super.row", 1],
		["a static import", "import row from 'shelf'", 1],
		["the end of the text", "1 +", 4],
	])("is rejected where %s is", (_, text, column) => {
		expect(rejected(indirect(text), 1, column)).toBe(v8Message(text));
	});
});

describe("code of a direct eval", () => {
	/**
	 * What a sloppy function around the call has: a block, its own names, those of the module
	 * and, if `object` is an index, a `with` around the call.
	 */
	const caller = (options: Partial<EvalScopeLayout> & { object?: number } = {}) => {
		const { object, ...layout } = options;
		const inWith = object === undefined ? [] : [{ bindings: [], object }];
		return {
			strict: false,
			context: "function",
			receiver: { index: 0 },
			newTarget: 1,
			variableEnvironment: inWith.length + 1,
			environments: [
				...inWith,
				{
					bindings: [
						{
							name: "inner",
							kind: "mutable",
							location: { kind: "cell", index: 2, slot: 0 },
						},
					],
				},
				{
					variables: 4,
					bindings: [
						{
							name: "value",
							kind: "mutable",
							location: { kind: "cell", index: 3, slot: 0 },
						},
						{
							name: "fixed",
							kind: "immutable",
							location: { kind: "cell", index: 3, slot: 1 },
						},
						{
							name: "self",
							kind: "function-name",
							location: { kind: "cell", index: 3, slot: 2 },
						},
					],
				},
				{
					bindings: [
						{
							name: "imported",
							kind: "immutable",
							location: { kind: "import", index: 5 },
						},
						{
							name: "shared",
							kind: "mutable",
							location: { kind: "module", index: 6, slot: -2 },
						},
						{ name: "host", kind: "immutable", location: { kind: "value", index: 7 } },
						{ name: "lost", kind: "immutable", location: { kind: "unsupported" } },
					],
				},
			],
			...layout,
		} satisfies EvalScopeLayout;
	};

	test("asks the program only for the names that nothing around it has", () => {
		expect(requiredGlobals(direct("value + imported + later", caller()))).toEqual([
			"later",
		]);
	});

	test.each([
		[
			"reads and writes",
			"value + other; value = other; other += 1; value ||= other; other++",
			["other"],
		],
		["calls", "value(); other(1); other?.(2); other(...value); other`row`", ["other"]],
		["`typeof` and `delete`", "typeof other; delete other; delete value", ["other"]],
		["loops", "for (value of other) value; for (var key in other) key", ["key", "other"]],
		[
			"patterns",
			"[value, other] = inner; ({ value, other: value = other } = inner)",
			["other"],
		],
		[
			"declarations",
			"var [row, size] = inner; let own = row; own = 2; own",
			["row", "size"],
		],
		["functions", "() => other", ["other"]],
		["another direct eval", "let own = 1; eval('own + value + other')", ["eval"]],
	] as const)(
		"records globals through the object of a with for %s",
		(_, text, globals) => {
			expect(requiredGlobals(direct(text, caller({ object: 8 })))).toEqual(globals);
		},
	);

	test.each([
		["var inner = 1", "inner"],
		["function inner() {}", "inner"],
		["for (var inner of value) ;", "inner"],
	])("can't declare a `var` past a lexical name: %s", (text, name) => {
		expect(rejected(direct(text, caller()), 1, 1)).toBe(
			`Identifier '${name}' has already been declared`,
		);
	});

	test.each(["lost", "lost = 1"])(
		"is no early error if the compiler can't reach a name: %s",
		(text) => {
			expect(rejected(direct(text, caller()), 1, 1, false)).toBe(
				"unsupported direct eval binding `lost`",
			);
		},
	);

	test.each([
		["arguments", 1],
		["() => arguments", 7],
	] as const)("has no `arguments` in the initializer of a field: %s", (text, column) => {
		expect(rejected(direct(text, caller({ classInitializer: true })), 1, column)).toBe(
			"'arguments' is not allowed in a class initializer",
		);
	});
});

describe("a function made of texts", () => {
	test.each([
		["function*", "yield row", []],
		["async function", "await row; anonymous()", ["anonymous"]],
		["async function*", "for await (const size of row) yield size", []],
	] as const)("resolves globals for %s", (prefix, body, globals) => {
		expect(requiredGlobals(functionOf("row", body, prefix))).toEqual(globals);
	});

	test.each([
		[
			"a body that closes the function",
			"",
			"}); (function() {",
			1,
			1,
			"a dynamic function fragment crossed its grammar boundary",
		],
		[
			"parameters that open the body",
			"row) { if (size",
			"",
			4,
			2,
			"Unexpected token ')'",
		],
		[
			"a comment from the parameters into the body",
			"/*",
			"*/){",
			1,
			21,
			"Invalid or unexpected token",
		],
		[
			"a body that calls the function",
			"",
			"})(function () {",
			1,
			1,
			"a dynamic function fragment crossed its grammar boundary",
		],
	] as const)(
		"diagnoses a fragment that crosses its grammar boundary with %s",
		(_, parameters, body, line, column, message) => {
			expect(rejected(functionOf(parameters, body), line, column)).toBe(message);
		},
	);

	test.each([
		["parameters", "row size", "", 1, 25],
		["the end of the parameters", "row = 1) { //", "", 2, 1],
		["a character in the body", "", "\n\n  @", 5, 3],
		["the end of the body", "", "return 1 +", 4, 1],
		["a name that the parameters have", "row", "let row", 3, 5],
		["a repeated parameter of strict code", "row, row", "'use strict'", 1, 26],
	] as const)(
		"has the words of V8 for an error in %s",
		(_, parameters, body, line, column) => {
			expect(rejected(functionOf(parameters, body), line, column)).toBe(
				v8Message(`(function anonymous(${parameters}\n) {\n${body}\n})`),
			);
		},
	);
});

describe("a build that rejects code made at run time", () => {
	const audited = (text: string, options: AnalyzeOptions) => {
		try {
			lowerModule("panel.ts", "dependency", text, {
				...options,
				evalPolicy: "compile-check",
			});
			return [];
		} catch (error) {
			if (!(error instanceof CompileError)) throw error;
			return error.diagnostics.map(({ line, column }) => `${line}:${column}`);
		}
	};

	test.each([
		["a call", "eval('row')", ["1:1"]],
		["an optional call", "eval?.('row')", ["1:1"]],
		["parentheses", "(eval)('row'); (((Function)))('row')", ["1:2", "1:19"]],
		["an assertion", "(eval as any)('row'); Function!('row')", ["1:2", "1:23"]],
		["a construction", "new Function; new (Function)('row')", ["1:5", "1:20"]],
		["spread arguments", "eval(...row); new Function(...row)", ["1:1", "1:19"]],
		["calls in calls", "eval(Function(new Function()))", ["1:1", "1:6", "1:19"]],
		["functions", "export const make = () => () => eval('row')", ["1:33"]],
		[
			"a parameter in front of a `var`",
			"row((a = eval(a)) => { var eval })",
			["1:10"],
			{ script: "sloppy" },
		],
		["the object of a `with`", "with (eval(row)) size", ["1:7"], { script: "sloppy" }],
		[
			"a function that a later one replaces",
			"function row() { eval('row') } function row() {}",
			["1:18"],
			{ script: "sloppy" },
		],
	] as Array<[string, string, Array<string>, AnalyzeOptions?]>)(
		"finds it in %s",
		(_, text, places, options = {}) => {
			expect(audited(text, options)).toEqual(places);
		},
	);

	test.each([
		["another name for it", "const make = eval; make('row')"],
		["the value of a sequence", "(0, eval)('row'); (0, eval)?.('row')"],
		["the last value of a sequence", "new (0, Function)('row')"],
		["the constructor `eval`", "new eval()"],
		["a tag", "Function`row`"],
		["a property", "globalThis.eval('row')"],
		["an own binding", "import { Function } from './row.ts'; Function('row')"],
		["a parameter", "exports.row = (eval) => () => eval('row')", { commonJS: [] }],
		["a function's own name", "row(function Function() { Function('row') })"],
		["the name of a class", "row(class Function { size() { new Function() } })"],
		["a catch parameter", "try {} catch (Function) { Function('row') }"],
		["a `var` of a script", "var eval; () => eval('row')", { script: "sloppy" }],
		[
			"a function in a block of a script",
			"{ function eval() {} } eval('row')",
			{ script: "sloppy" },
		],
		["the body of a `with`", "with (row) (() => eval('row'))()", { script: "sloppy" }],
	] as Array<[string, string, AnalyzeOptions?]>)(
		"takes %s for something else",
		(_, text, options = {}) => {
			expect(audited(text, options)).toEqual([]);
		},
	);
});

describe("a file that a running program loads", () => {
	test.each([
		["requires", "exports.row = require('./shelf')", true],
		["nothing of either", "globalThis.row = 1", true],
		[
			"a `return`",
			"if (globalThis.row) return\nexports.row = await_()\nfunction await_() {}",
			true,
		],
		["`await` as a name", "var await = 1; exports.row = await", true],
		["a call of `import`", "import('./shelf.js').then(show)", true],
		["an import", "import row from './shelf.js'\nrow()", false],
		["an export", "export const row = 1", false],
		["`import.meta`", "show(import.meta.url)", false],
		["`await` outside of a function", "const row = await fetchRow()", false],
		["an own `require`", "const require = makeRequire()\nrequire('./shelf')", false],
		["an own `exports` in a pattern", "const { exports, ...rest } = row", false],
		["an error in a module", "import row from './shelf.js'\nlet row", false],
		["an error in either", "let row\nlet row", true],
	] as const)("detects CommonJS in an untyped package with %s", (_, text, expected) => {
		const files = new LoadedFiles();
		expect(files.loadsCommonJS("/app/panel.js", undefined, () => text)).toBe(expected);
		expect(
			files.loadsCommonJS("/app/panel.ts", undefined, () => `type Row = string\n${text}`),
		).toBe(expected);
	});

	test.each([
		["/app/panel.cjs", "module", true],
		["/app/panel.mts", "commonjs", false],
		["/app/panel.js", "commonjs", true],
		["/app/panel.ts", "module", false],
	])(
		"isn't read if %s in a package of type %s says how to load it",
		(path, type, expected) => {
			const read = () => {
				throw new Error("read");
			};
			expect(new LoadedFiles().loadsCommonJS(path, type, read)).toBe(expected);
		},
	);

	const image = (files: LoadedFiles, path: string, text: string, commonJS: boolean) =>
		emitImage(files.analyze(path.slice(1), path, text, POLICY, commonJS), POLICY, "/");

	test("is compiled as what it is by then, if it changed since it was located", () => {
		const files = new LoadedFiles();
		const path = "/app/panel.js";
		files.loadsCommonJS(path, undefined, () => "exports.row = 1");
		const text = "exports.row = 2";
		expect(image(files, path, text, true)).toEqual(
			image(new LoadedFiles(), path, text, true),
		);
	});

	test("can be compiled as CommonJS by the program, though it would load as a module", () => {
		const files = new LoadedFiles();
		const path = "/app/panel.js";
		const text = "const row = await exports.row";
		expect(files.loadsCommonJS(path, undefined, () => text)).toBe(false);
		expect(() => files.analyze("app/panel.js", path, text, POLICY, true)).toThrow(
			/^app\/panel\.js:1:\d+: unsupported CommonJS module syntax: /,
		);
	});

	test("links a CommonJS re-export from TypeScript that fails to parse", () => {
		const files = new Map([
			[
				"/app/panel.cjs",
				'if (false) module.exports = require("./bad.cts"); exports.real = 1;',
			],
			["/app/bad.cts", "const bad: = 3; exports.ghost = 1;"],
			["/app/main.mjs", 'import { ghost } from "./panel.cjs"; console.log(ghost);'],
		]);
		const loader = new ModuleLoader(
			{
				program: () => ({
					...POLICY,
					conditions: [],
					files: [],
					packages: ["/app/launcher.mjs", "", undefined],
					entry: "/app/launcher.mjs",
					executable: "/app/launcher",
				}),
				directory: () => "/app/",
				probe: (file) =>
					files.has(file)
						? ["file", file]
						: file === "/app"
							? ["directory", file]
							: ["missing"],
				read: (file) => files.get(file),
				readManifest: () => [undefined],
				embedded: () => undefined,
				builtin: () => undefined,
				exports: () => [],
				globalPaths: () => [],
			},
			new LoadedFiles(),
		);
		expect(loader.load("./main.mjs", "file:///app/launcher.mjs", "", 0)[0]).toBe(0);
	});

	test("gives the JavaScript in it for the search for the names that it exports", () => {
		const text = "const row: string = 'a'\nexports.row = row as any";
		expect(new LoadedFiles().javaScript("/app/panel.ts", text)).toBe(
			"const row         = 'a'\nexports.row = row       ",
		);
	});

	test.each([
		[
			"module",
			"import row from './shelf.js'\nlet row",
			false,
			2,
			5,
			"syntax error: Identifier 'row' has already been declared",
		],
		[
			"CommonJS file",
			"exports.row = 1\nlet row\nlet row",
			true,
			3,
			5,
			"unsupported CommonJS module syntax: Identifier 'row' has already been declared",
		],
	] as const)(
		"reports where a loaded %s has a duplicate binding",
		(_, text, commonJS, line, column, message) => {
			const files = new LoadedFiles();
			expect(files.loadsCommonJS("/app/panel.js", undefined, () => text)).toBe(commonJS);
			expect(() =>
				files.analyze("app/panel.js", "/app/panel.js", text, POLICY, commonJS),
			).toThrow(`app/panel.js:${line}:${column}: ${message}`);
		},
	);
});
