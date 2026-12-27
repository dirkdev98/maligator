import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { generate } from "../../scripts/fuzz/generator.ts";
import { stripCompactTypes } from "../../src/compiler/compact-type-strip.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import type { Diagnostic } from "../../src/compiler/diagnostics.ts";
import {
	analyzeLoaded,
	compileDynamicSource,
	emitImage,
} from "../../src/compiler/dynamic-source.ts";
import type { DynamicFunctionPrefix } from "../../src/compiler/dynamic-source.ts";
import type { EvalScopeLayout } from "../../src/compiler/eval-scope.ts";
import { readCandidateDefinition } from "../../src/compiler/frontend/entries-definition.ts";
import { rejectionDiagnostic } from "../../src/compiler/frontend/entries-diagnostics.ts";
import { compileCandidateDynamicSource } from "../../src/compiler/frontend/entries-dynamic.ts";
import { LoadedFiles } from "../../src/compiler/frontend/entries-loader.ts";
import {
	isFunctionExportName,
	requireModuleSyntax,
} from "../../src/compiler/frontend/entries-syntax.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { RejectionKind } from "../../src/compiler/frontend/rejection.ts";
import { isTypeScript, MODULE_BODY } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import { loadsCommonJS } from "../../src/compiler/packages.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import {
	detectsModuleSyntax,
	lowerModuleDeclarations,
} from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import {
	parseDefinitionModule,
	readLiteralDefinition,
} from "../../src/definition-module.ts";

type Goal = "module" | "commonjs" | "sloppy" | "strict";

/** What the candidate reports about `text`, or undefined if it takes it. */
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

function reportedByControl(
	text: string,
	goal: Goal = "module",
	file = "panel.js",
): Diagnostic | undefined {
	try {
		lowerModuleDeclarations(file, "dependency", text, {
			...(goal === "commonjs" ? { commonJS: [] } : {}),
			...(goal === "sloppy" || goal === "strict" ? { script: goal } : {}),
		});
		return undefined;
	} catch (error) {
		if (!(error instanceof CompileError)) throw error;
		return error.diagnostics[0];
	}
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
	test.each<[what: string, goal: Goal, text: string]>([
		["a redeclared name", "module", "let shelf = 1\nconst row = 2\nlet shelf = 3"],
		[
			"a redeclared import",
			"module",
			"import { edge } from './edge.js'\nfunction edge() {}",
		],
		["a name that a catch parameter has", "module", "try {} catch (e) { let e = 2 }"],
		["a regular expression without an end", "module", "\n  shelf = /ab"],
		["a regular expression that isn't one", "module", "shelf = /(/"],
		["CommonJS with an error", "commonjs", "let shelf\nlet shelf"],
		["a script with an error", "sloppy", "let shelf\r\n\tlet shelf"],
	])("is the one of the control for %s", (_, goal, text) => {
		const expected = reportedByControl(text, goal);
		expect(expected).toBeDefined();
		expect(reported(text, goal)).toEqual(expected);
	});

	// Meriyah has moved on to the next token by the time that it reports these.
	test.each([
		["a name exported twice", "const a = 1\nconst b = 2\nexport { a, b as a }", 3, 18],
		["a `with` statement in strict code", "export {}\nwith ({}) {}", 2, 1],
	])(
		"is at what is wrong for %s, unlike that of the control",
		(_, text, line, column) => {
			const expected = reportedByControl(text);
			expect(expected).toBeDefined();
			expect(reported(text)).toEqual({ ...expected, line, column });
		},
	);

	test("is at the second `__proto__` of an object in a target, unlike that of the control", () => {
		const text = "[{ __proto__: 1, __proto__: 2 }.value] = rows";
		expect(reportedByControl(text)?.earlyError).toBeDefined();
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
		["an enum", "export const unused = 1\nexport enum Color { Red }"],
		[
			"a parameter property",
			"export class Account {\n  constructor(public balance: number) {}\n}",
		],
		["a namespace with code", "export namespace Units {\n  export const size = 1\n}"],
		["an import assignment", "import legacy = require('./legacy.cjs')"],
		["an export assignment", "const shelf = 1\nexport = shelf"],
	])("says of %s that it can't be erased, as the control does", (_, text) => {
		const expected = reportedByControl(text, "module", "panel.ts");
		expect(expected?.message).toMatch(/^unsupported TypeScript syntax: /);
		expect(reported(text, "module", "panel.ts")).toEqual(expected);
	});

	test("is an error in the types if they can't be read, as in the control", () => {
		const text = "let size: { a: number";
		const { message, ...place } = reported(text, "module", "panel.ts")!;
		const { message: expected, ...expectedPlace } = reportedByControl(
			text,
			"module",
			"panel.ts",
		)!;
		expect(place).toEqual(expectedPlace);
		expect([message, expected]).toEqual([
			expect.stringMatching(/^syntax error: /),
			expect.stringMatching(/^syntax error: /),
		]);
	});

	// The control calls these errors in the syntax, though TypeScript has them.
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
	const HEAD = 'import { defineBuild } from "@maligator/cli";\n';

	function bothRead(source: string): { value: unknown } | undefined {
		const read = readCandidateDefinition(source, "defineBuild");
		expect(read).toEqual(
			readLiteralDefinition(source, "maligator.build.ts", "defineBuild"),
		);
		return read;
	}

	test("is read without running if its default export is a literal", () => {
		const read = bothRead(
			`${HEAD}export default defineBuild({
				entry: "src/main.ts", 'out dir': \`dist\`, 7: [1, -2.5, 0x10, [], {}],
				nested: { strict: true, off: false, none: null, zero: -0 },
			} satisfies Shelf);`,
		);
		expect(read?.value).toMatchObject({ entry: "src/main.ts", "out dir": "dist" });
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
		expect(bothRead(source)).toBeDefined();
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
		expect(bothRead(source)).toBeUndefined();
	});
});

test.each([
	"open",
	"_open",
	"async",
	"of",
	"get",
	"undefined",
	"constructor",
	"await",
	"yield",
	"let",
	"static",
	"eval",
	"arguments",
	"enum",
	"class",
	"null",
	"implements",
])(
	"a native library can or can't export a function called %s, as the control says",
	(name) => {
		const accepts = () => {
			try {
				parseDefinitionModule(`export function ${name}() {}`);
				return true;
			} catch {
				return false;
			}
		};
		expect(isFunctionExportName(name)).toBe(accepts());
	},
);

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

/** The names that the program has to have, once both frontends made the same image. */
function sameImage(request: DynamicSource): ReadonlyArray<string> {
	const control = compileDynamicSource(request);
	const candidate = compileCandidateDynamicSource(request);
	if (control.kind !== "image") throw new Error(control.diagnostics[0]!.message);
	if (candidate.kind !== "image") throw new Error(candidate.diagnostics[0]!.message);
	expect(candidate.globals).toEqual(control.globals);
	expect(Buffer.compare(candidate.image, control.image)).toBe(0);
	return candidate.globals;
}

/** What the program reads as the message of the error, for which both have the same place. */
function sameRejection(request: DynamicSource, moved?: { column: number }): string {
	const [control, candidate] = [
		compileDynamicSource(request),
		compileCandidateDynamicSource(request),
	].map((result) => {
		if (result.kind !== "rejected") throw new Error("compiled");
		expect(result.diagnostics).toHaveLength(1);
		return result.diagnostics[0]!;
	});
	const { message, ...place } = candidate!;
	const { message: _, ...expected } = control!;
	expect(place).toEqual({ ...expected, ...moved });
	return message.replace(/^syntax error: /, "");
}

describe("a script that a running program compiles", () => {
	test("global vars of a for-in statement are declared in source order", () => {
		const source = "for (var key in rows) { var label; }";
		const { declarations } = lowerCandidateModule("rows.js", "dependency", source, {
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
		["lexical names", "let row = 1; { let row = 2; () => row } const size = row; size"],
		[
			"`var`s, also in patterns",
			"var [row, size = row] = shelf; ({ row, size } = shelf)",
		],
		["`var`s in strict code", "'use strict'; var [row, size = row] = shelf; row"],
		["loops", "for (var row of shelf) row; for (const size of shelf) () => size"],
		[
			"functions, of which the last counts",
			"function f() {} function f() { return 2 } f()",
		],
		["a function with labels", "near: far: function f() { return 1 } f()"],
		["a function in a block", "row; { function f() { return 1 } } f"],
		["a function in a block and a `var`", "var f; { function f() { return 1 } } f"],
		[
			"suspending functions",
			"async function f() { await 1 } function* g() { yield f } g",
		],
		["names that it doesn't declare", "row = 1; row += 2; row++; row ||= 3; typeof size"],
		["a `var` named like a catch parameter", "try { row } catch (e) { var e = 1 }"],
	])("is the image of the control with %s", (_, text) => {
		sameImage(script(text));
	});

	test.each([
		["a repeated name", "var row; let row"],
		["a `var` that passes a lexical name", "let row; { var row }"],
		["a function and a lexical name", "function row() {} let row"],
	])("has the words of V8 for %s, at the place of the control", (_, text) => {
		expect(sameRejection(script(text))).toBe(v8Message(text));
	});
});

describe("code of an indirect eval", () => {
	test("a shared function in eval contributes only its written binding to the identity", () => {
		const source = "function load() {} load()";
		const { declarations } = lowerCandidateModule("snippet.js", "dependency", source, {
			script: "sloppy",
			evalCode: true,
			evalPolicy: true,
			digest: (bytes) => new TextDecoder().decode(bytes),
		});
		const body = declarations.find(({ name }) => name === MODULE_BODY)!;
		expect(JSON.parse(body.identity)).toContainEqual([["load", null]]);
	});

	test.each([
		["a statement with a value", "1; var row; function f() {} ; let size; {}"],
		["a jump out of a block", "near: { 1; break near }"],
		[
			"jumps in loops",
			"for (const a of row) { a; if (a) continue; 3 } while (row) { if (a) break; 7 }",
		],
		["branches", "if (row) {} else if (size) { 1 }"],
		["directives", "'use strict'; 'other'; 1"],
		["a protected part", "try { 1; row() } catch { 2 } finally { 3 }"],
		["a `switch`", "switch (row) { case 1: 1; break; default: 2 }"],
	])("ends with the value of the control after %s", (_, text) => {
		sameImage(indirect(text));
	});

	test.each([
		[
			"functions that name each other",
			"function f() { return g } function g() { return f } f()",
		],
		["a function before its declaration", "var f; f(); function f() { return 1 }"],
		["repeated functions", "function f() {} function g() {} function f() { return 2 } g"],
		["a function in a block", "row; { function f() {} } f"],
		["a function in a block and a `var`", "var f; { function f() {} } f"],
		["an import", "import('shelf')"],
		["a direct eval", "var row = 1; eval('row')"],
		["the object of a `with`", "with (row) { size = 1; size(...row); () => size }"],
		["an arrow function that uses `arguments`", "(() => arguments)()"],
	])("is the image of the control with %s", (_, text) => {
		sameImage(indirect(text));
	});

	test("asks the program for the names that it shares", () => {
		expect(
			sameImage(indirect("var total = later + 1; function f() { return total } f()")),
		).toEqual(["f", "later", "total"]);
	});

	test.each([
		"'use strict'; f(); var row; function f() { return row + later }",
		"'use strict'; { function f() { return 1 } } later",
		"'use strict'; var a = 1; let b = () => a; function f() { return a++ + later } f(); b",
	])("keeps its `var`s and functions to itself in strict code: %s", (text) => {
		expect(sameImage(indirect(text))).toEqual(["later"]);
	});

	test("is JavaScript, so that an annotation isn't erased", () => {
		const text = "let n: number = 1";
		expect(sameRejection(indirect(text))).toBe(v8Message(text));
	});

	// Meriyah reports these at the token after or before the one that is wrong.
	test.each([
		["`new.target`", "new.target", 1],
		["`super`", "super.row", 1],
		["a static import", "import row from 'shelf'", 1],
		["the end of the text", "1 +", 4],
	])("is rejected where %s is, unlike by the control", (_, text, column) => {
		expect(sameRejection(indirect(text), { column })).toBe(v8Message(text));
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

	test.each([
		["reads", "value + fixed + imported + shared + host"],
		["writes", "value = 1; shared = value; value += 2; value++; --shared"],
		["writes to what is constant", "fixed = 1; self = 2; imported = 3"],
		["calls", "value() + shared(1) + unknown()"],
		[
			"`typeof` and `delete`",
			"typeof value; typeof unknown; delete value; delete unknown",
		],
		["functions that outlive it", "(function () { return value + inner + other })()"],
	])("finds the names around it: %s", (_, text) => {
		sameImage(direct(text, caller()));
	});

	test("asks the program only for the names that nothing around it has", () => {
		expect(sameImage(direct("value + imported + later", caller()))).toEqual(["later"]);
	});

	test.each([
		["this", {}],
		["(() => this)()", {}],
		["this", { receiver: { index: 0, slot: 3 } }],
		["new.target", {}],
		["() => new.target", {}],
	])("has the invocation of its caller for `%s` with %j", (text, options) => {
		sameImage(direct(text, caller(options)));
	});

	test.each([
		["a new `var`", "var row = 1; row"],
		["a `var` that the caller has", "var value = 1; value"],
		["a function", "row(); function row() { return value }"],
		["a function in a block", "{ function row() { return value } } row"],
		["a lexical name, which stays its own", "let inner = 1; inner = 2; inner"],
	])("declares in the function that calls it: %s", (_, text) => {
		sameImage(direct(text, caller()));
	});

	test.each([
		["its caller is strict", "value = 1; var row = value; other = row", { strict: true }],
		["it is strict itself", "'use strict'; var row = value; other = row; fixed = 2", {}],
	])("declares nothing for its caller if %s", (_, text, options) => {
		sameImage(direct(text, caller(options)));
	});

	test.each([
		[
			"reads and writes",
			"value + other; value = other; other += 1; value ||= other; other++",
		],
		["calls", "value(); other(1); other?.(2); other(...value); other`row`"],
		["`typeof` and `delete`", "typeof other; delete other; delete value"],
		["loops", "for (value of other) value; for (var key in other) key"],
		["patterns", "[value, other] = inner; ({ value, other: value = other } = inner)"],
		["declarations", "var [row, size] = inner; let own = row; own = 2; own"],
		["functions", "() => other"],
		["another direct eval", "let own = 1; eval('own + value + other')"],
	])("looks in the object of a `with` around it first: %s", (_, text) => {
		sameImage(direct(text, caller({ object: 8 })));
	});

	test.each([
		["var inner = 1", "inner"],
		["function inner() {}", "inner"],
		["for (var inner of value) ;", "inner"],
	])("can't declare a `var` past a lexical name: %s", (text, name) => {
		expect(sameRejection(direct(text, caller()))).toBe(
			`Identifier '${name}' has already been declared`,
		);
	});

	test.each(["lost", "lost = 1"])(
		"is no early error if the compiler can't reach a name: %s",
		(text) => {
			expect(sameRejection(direct(text, caller()))).toBe(
				"unsupported direct eval binding `lost`",
			);
		},
	);

	test.each(["arguments", "() => arguments"])(
		"has no `arguments` in the initializer of a field: %s",
		(text) => {
			expect(sameRejection(direct(text, caller({ classInitializer: true })))).toBe(
				"'arguments' is not allowed in a class initializer",
			);
		},
	);

	test("may have properties called `arguments` there", () => {
		const text = "value.arguments; ({ arguments: 1 })";
		sameImage(direct(text, caller({ classInitializer: true })));
	});

	test.each([
		["the home of `super`", "super.row", { superHome: 9 }],
		["a call of `super`", "super(value)", { superCall: { constructor: 9, invoke: 10 } }],
		["a private name", "value.#size", { privateNames: [{ name: "size", index: 9 }] }],
		["a class", "class Shelf { size = value } new Shelf()", {}],
	])("is the image of the control with %s", (_, text, options) => {
		sameImage(direct(text, caller(options)));
	});
});

describe("a function made of texts", () => {
	test.each([
		["a repeated parameter", "row, row", "return row"],
		["a comma at the end", "row,", "row"],
		["a comment without a line break after it", "// row", "return 1 // size"],
		["a comment as its body", "", "/* row */"],
		["the name `anonymous` as a parameter", "anonymous", "return anonymous"],
		["the name `anonymous` as a `var`", "", "var anonymous = 1; return anonymous"],
		["its own name, which it doesn't have", "", "return anonymous"],
		["`new.target`", "", "return new.target"],
		["a direct eval", "row", "var size = 1; return eval(row)"],
	])("is the image of the control with %s", (_, parameters, body) => {
		sameImage(functionOf(parameters, body));
	});

	test.each([
		["function*", "yield row"],
		["async function", "await row; anonymous()"],
		["async function*", "for await (const size of row) yield size"],
	] as const)("can be made as a `%s`", (prefix, body) => {
		sameImage(functionOf("row", body, prefix));
	});

	test.each([
		["a body that closes the function", "", "}); (function() {"],
		["parameters that open the body", "row) { if (size", ""],
		["a comment from the parameters into the body", "/*", "*/){"],
		["a body that calls the function", "", "})(function () {"],
	])("is an early error with %s", (_, parameters, body) => {
		sameRejection(functionOf(parameters, body));
	});

	test.each([
		["parameters", "row size", ""],
		["the end of the parameters", "row = 1) { //", ""],
		["a character in the body", "", "\n\n  @"],
		["the end of the body", "", "return 1 +"],
		["a name that the parameters have", "row", "let row"],
		["a repeated parameter of strict code", "row, row", "'use strict'"],
	])(
		"has the words of V8 for an error in %s, at the place of the control",
		(_, parameters, body) => {
			expect(sameRejection(functionOf(parameters, body))).toBe(
				v8Message(`(function anonymous(${parameters}\n) {\n${body}\n})`),
			);
		},
	);
});

describe("a build that rejects code made at run time", () => {
	const audited = (text: string, options: AnalyzeOptions) => {
		const rejectedBy = (
			lower: (...request: Parameters<typeof lowerModuleDeclarations>) => unknown,
		) => {
			try {
				lower("panel.ts", "dependency", text, {
					...options,
					evalPolicy: "compile-check",
				});
				return [];
			} catch (error) {
				if (!(error instanceof CompileError)) throw error;
				return error.diagnostics;
			}
		};
		const found = rejectedBy((id, role, input, using) =>
			lowerCandidateModule(id, role, input, using),
		);
		expect(found).toEqual(rejectedBy(lowerModuleDeclarations));
		return found.map(({ line, column }) => `${line}:${column}`);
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
	const erased = (path: string, text: string) =>
		isTypeScript(path) ? stripCompactTypes(text, path) : text;

	test.each([
		["requires", "exports.row = require('./shelf')"],
		["nothing of either", "globalThis.row = 1"],
		[
			"a `return`",
			"if (globalThis.row) return\nexports.row = await_()\nfunction await_() {}",
		],
		["`await` as a name", "var await = 1; exports.row = await"],
		["a call of `import`", "import('./shelf.js').then(show)"],
		["an import", "import row from './shelf.js'\nrow()"],
		["an export", "export const row = 1"],
		["`import.meta`", "show(import.meta.url)"],
		["`await` outside of a function", "const row = await fetchRow()"],
		["an own `require`", "const require = makeRequire()\nrequire('./shelf')"],
		["an own `exports` in a pattern", "const { exports, ...rest } = row"],
		["an error in a module", "import row from './shelf.js'\nlet row"],
		["an error in either", "let row\nlet row"],
	])("without a type loads as its syntax says, with %s", (_, text) => {
		const files = new LoadedFiles();
		for (const [path, source] of [
			["/app/panel.js", text],
			["/app/panel.ts", `type Row = string\n${text}`],
		] as const)
			expect(files.loadsCommonJS(path, undefined, () => source)).toBe(
				loadsCommonJS(path, undefined, () =>
					detectsModuleSyntax(source, () => erased(path, source)),
				),
			);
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

	test.each([
		["/app/panel.js", "exports.row = require('./shelf')\nexports.size = (a) => a + 1"],
		["/app/panel.js", "import row from './shelf.js'\nexport const size = row + 1"],
		["/app/panel.js", "export default import.meta.url\nexport * from './shelf.js'"],
		["/app/panel.js", "export const row = await import('./shelf.js')"],
		["/app/panel.ts", "const row: string = require('./shelf')\nexports.row = row as any"],
		["/app/panel.ts", "import type { Row } from './row.ts'\nexport let row: Row | 1 = 1"],
		["/app/panel.js", "exports.make = (text) => eval(text)"],
		["/app/panel.js", "exports.row = this.mark`row`"],
	])("is the image of the control: %s with %s", (path, text) => {
		const files = new LoadedFiles();
		const commonJS = files.loadsCommonJS(path, undefined, () => text);
		const control = emitImage(
			analyzeLoaded(path.slice(1), text, POLICY, commonJS),
			POLICY,
			"/",
		);
		expect(Buffer.compare(image(files, path, text, commonJS), control)).toBe(0);
	});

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

	test("gives the JavaScript in it for the search for the names that it exports", () => {
		const text = "const row: string = 'a'\nexports.row = row as any";
		expect(new LoadedFiles().javaScript("/app/panel.ts", text)).toBe(
			stripCompactTypes(text, "/app/panel.ts"),
		);
	});

	test.each([
		["module", "import row from './shelf.js'\nlet row", false],
		["CommonJS file", "exports.row = 1\nlet row\nlet row", true],
	])(
		"is an early error of the control if it is a %s with an error",
		(_, text, commonJS) => {
			const errorOf = (analyze: () => unknown) => {
				try {
					analyze();
				} catch (error) {
					if (error instanceof CompileError) return error.diagnostics;
					throw error;
				}
				throw new Error("compiled");
			};
			const files = new LoadedFiles();
			expect(files.loadsCommonJS("/app/panel.js", undefined, () => text)).toBe(commonJS);
			expect(
				errorOf(() =>
					files.analyze("app/panel.js", "/app/panel.js", text, POLICY, commonJS),
				),
			).toEqual(errorOf(() => analyzeLoaded("app/panel.js", text, POLICY, commonJS)));
		},
	);
});
