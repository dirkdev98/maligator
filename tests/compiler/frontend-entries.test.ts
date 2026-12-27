import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { generate } from "../../scripts/fuzz/generator.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import type { Diagnostic } from "../../src/compiler/diagnostics.ts";
import { readCandidateDefinition } from "../../src/compiler/frontend/entries-definition.ts";
import { rejectionDiagnostic } from "../../src/compiler/frontend/entries-diagnostics.ts";
import {
	isFunctionExportName,
	requireModuleSyntax,
} from "../../src/compiler/frontend/entries-syntax.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { RejectionKind } from "../../src/compiler/frontend/rejection.ts";
import { isTypeScript } from "../../src/compiler/graph.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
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

	test.each([
		["a decorator", "const mark = 1\n@mark\nclass Tagged {}"],
		["an auto-accessor", "class Tagged { accessor size = 1 }"],
		["an angle-bracket assertion", "const size = <number>input"],
		["a type without an end", "let size: { a: number"],
	])("says of %s that it is an error in the types, as the control does", (_, text) => {
		const place = (diagnostic: Diagnostic | undefined) => ({
			earlyError: diagnostic?.earlyError,
			line: diagnostic?.line,
			prefix: diagnostic?.message.slice(0, "syntax error: ".length),
		});
		const expected = place(reportedByControl(text, "module", "panel.ts"));
		expect(expected).toMatchObject({ prefix: "syntax error: ", earlyError: undefined });
		expect(place(reported(text, "module", "panel.ts"))).toEqual(expected);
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
