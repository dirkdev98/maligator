import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as path from "node:path";
import { runInNewContext, Script } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { detectCommonJSExports } from "../../src/compiler/commonjs-exports.ts";
import { parseModuleGoal } from "../../src/compiler/frontend/module-goal.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";

function erase(text: string, file = "fixture.ts"): string {
	const { parsed } = parseModuleGoal(file, text, "detect", new NameTable(0));
	if (parsed instanceof Rejection) throw parsed;
	return parsed.typeEdits?.render(text) ?? text;
}

function checkModule(text: string): void {
	const result = spawnSync(process.execPath, ["--check", "--input-type=module"], {
		input: text,
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
}

function checkStrictScript(text: string): void {
	void new Script(`"use strict"; ${text}`);
}

function blank(length: number): string {
	return " ".repeat(length);
}

/** State what survived a line without restating the column it survived at. */
function code(line: string): string {
	return line.replace(/ {2,}/g, " ").trim();
}

/**
 * Tokens erasure may write into an erased span instead of a space: a
 * relocated parameter-list bracket, or a terminator that keeps the statement
 * before an erased declaration closed. Everything else must survive untouched at
 * its original index, because debug info and stack traces report original `.ts`
 * positions without a source map.
 */
const substitutions = new Set(["(", ")", ";"]);

/** Strip and assert the blank-in-place contract. */
function strip(source: string, filePath = "fixture.ts"): string {
	const stripped = erase(source, filePath);
	expect(stripped).toHaveLength(source.length);
	const moved: Array<number> = [];
	for (let index = 0; index < source.length; index++) {
		const before = source[index]!;
		const after = stripped[index]!;
		if (after === before) continue;
		if (
			/[\r\n\u2028\u2029]/u.test(before) ||
			(!/\s/u.test(after) && !substitutions.has(after))
		) {
			moved.push(index);
		}
	}
	expect(moved).toEqual([]);
	expect(stripped.split("\n")).toHaveLength(source.split("\n").length);
	return stripped;
}

function captureSyntaxError(run: () => void): SyntaxError {
	try {
		run();
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof Rejection) return error;
		throw error;
	}
	throw new Error("Expected source to be rejected");
}

describe("TypeScript erasure", () => {
	test.each([
		["with a unary minus", "console.log(a < b(), b() > -c, calls);"],
		[
			"with unary plus, negation, and array operands",
			"f(lo < mid > +hi, lo < mid > !ready, lo < mid > [hi]);",
		],
		["with a line break before unary minus", "print(left < center >\n -right);"],
		[
			"with composite operators",
			"f(low <= mid > (high), low < mid >= high, low < mid >> high);",
		],
		[
			"with calls inside a balanced angle pair",
			"print(first < nested(next()), get() > (last));",
		],
		["before another binding", "const smaller = left < right, answer: number = 7;"],
	])("preserves comparisons %s", (_name, source) => {
		expect(strip(source)).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
	});

	test.each([
		["a nested generic call", "consume<Foo<Bar<number>>>(input);"],
		["a binary operator after specialization", "output=value<number> / 2;"],
		["a tagged template", "const value = tag<string>`a`;"],
		["a postfix line break", "const specialized = wrap<number>\nspecialized(value);"],
		[
			"a constrained generic declaration",
			"function id<T extends readonly unknown[]>(x:T): T { return x }",
		],
		[
			"a constrained generic arrow",
			"const copy = <T extends readonly (readonly number[])[]>(value: T) => value;",
		],
	])("erases type arguments or parameters in %s", (_name, source) => {
		expect(strip(source)).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
	});

	test.each([
		["if", "if ((check())) /* comment */ /x!/.test(input);"],
		["while", "while (count++ < 1) /[!)]/.test(input);"],
		["for", "for (; i < 1; i++) /for!/.test(input);"],
		[
			"for await",
			"async function f(source: AsyncIterable<number>) { for await (const x of source) /x!/.test(String(x)); }",
		],
	])("keeps a regular expression after a %s header", (_name, source) => {
		expect(strip(source)).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
	});

	test("keeps a regular expression after a sloppy-mode with header", () => {
		const source = 'with ({ value: "x!" }) /x!/.test(value);';
		expect(runInNewContext(strip(source))).toBe(true);
	});

	test("keeps division after calls to keyword-named members and parenthesized values", () => {
		const source = "const n: number = object.if(9) / 3; const y = ((f())) / value!;";
		expect(strip(source)).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
	});

	test.each([
		["a variable", "if (false) { const n: number number = 3 }"],
		["a const without an initializer", "const n: number\nother = 3;"],
		["a parameter", "function f(x: number number) {}"],
		["an arrow return type", "const f = (x): number number => x;"],
		["an ambiguous arrow return type", "const f = (x): (number) => x;"],
		["a field", "class C { p: number number = 5; }"],
		["an index signature", "class C { [key: string number]: number }"],
		["an interface property type", "interface Bad { p: number number }"],
		["an object property type", "let value: { x: number number };"],
		["a generic argument list", "let value: Map<string number>;"],
		["a tuple element", "let value: [number number];"],
		["a template interpolation", "let value: `hello ${string number}`;"],
		["a dangling union", "let value: number |;"],
		["a conditional branch", "let value: T extends X ? A;"],
		["a numeric literal with an identifier suffix", "let value: 1number;"],
		["type arguments on a primitive", "let value: number<T>;"],
	])("rejects malformed types in %s", (_name, source) => {
		expect(() => stripTypeScriptTypes(source, { mode: "strip" })).toThrow(SyntaxError);
		expect(() => erase(source)).toThrow(Rejection);
	});

	test.each([
		[
			"a constrained infer in a tuple",
			"let value: T extends [infer X extends string] ? X : never;",
		],
		[
			"a constrained infer in a conditional",
			"let value: T extends infer X extends string ? X : never;",
		],
		["a parenthesized arrow result", "const f = (x): (number | string) => x;"],
		["a contextual type identifier", "let value: abstract<T>;"],
		[
			"a mapped type with a template key",
			"let value: { readonly [K in keyof T as `x${K & string}`]?: T[K] };",
		],
		[
			"a class return predicate",
			"class Check { object(x: unknown): x is X { return true; } }",
		],
		["a declaration followed by a separate statement", "let value: T\nother = 3;"],
	])("erases a complete type in %s", (_name, source) => {
		expect(strip(source)).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
	});

	test("preserves string module names beside erased inline type specifiers", () => {
		const source = `import { "odd-name" as value, type Shape } from "package";
const answer: number = value;
export { answer as "module.exports", type Shape, answer as 'quoted"name' };`;
		const stripped = strip(source);
		checkModule(stripped);
		expect(stripped).toContain('"odd-name" as value');
		expect(stripped).toContain('answer as "module.exports"');
		expect(stripped).not.toContain("type Shape");
	});
	test.each([
		[
			"function expression",
			"const value = function(): number | { value: number } { return { value: 7 }; };",
			"value()",
		],
		[
			"object method",
			"const object = { value(): number | { value: number } { return { value: 7 }; } };",
			"object.value()",
		],
		[
			"class method",
			"class Value { value(): number | { value: number } { return { value: 7 }; } }",
			"new Value().value()",
		],
	])("keeps an object union return in a %s", (_name, declaration, call) => {
		const stripped = strip(`${declaration}\nglobalThis.stripResult = (${call}).value;`);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe(7);
	});
	test.each([
		["quoted", "'GET /x'(value: number)", 'value["GET /x"](7)'],
		["async quoted", "async 'POST /x'(value: number)", 'value["POST /x"](7)'],
		["computed", '["GET " + "/x"](value: number)', 'value["GET /x"](7)'],
		["numeric", "1.25e-1(value: number)", "value[0.125](7)"],
		["generic quoted", "'x'<T>(value: T): T", "value.x(7)"],
		["generic computed", '["x"]<T = number>(value: T): T', "value.x(7)"],
		["explicit receiver", "'x'(this: unknown, value?: number)", "value.x(7)"],
		["untyped optional", '["x"](value?)', "value.x(7)"],
	])("executes a typed %s method in objects and classes", async (_name, head, call) => {
		const method = `${head} { return value; }`;
		for (const declaration of [
			`const value = { ${method} };`,
			`class Value { ${method} } const value = new Value();`,
		]) {
			const stripped = strip(`${declaration} globalThis.stripResult = ${call};`);
			checkModule(stripped);
			expect(await runInNewContext(stripped)).toBe(7);
		}
	});

	test("uses type arguments for an ungrouped relational-looking call", () => {
		const source = `let result = 0;
			const limit = 2;
			{
				"1" < limit > (result += 7)
				{ globalThis.stripResult = result; }
			}`;
		const stripped = strip(source);
		expect(stripped).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
		expect(() => {
			void runInNewContext(stripped);
		}).toThrow(/is not a function/);
	});

	test("keeps a grouped string comparison before a block", () => {
		const source = `let result = 0;
			const limit = 2;
			{
				("1" < limit) > (result += 7)
				{ globalThis.stripResult = result; }
			}`;
		expect(runInNewContext(strip(source))).toBe(7);
	});

	test("executes typed accessors with quoted and computed keys", () => {
		const getter = `get "x"(): number { return stored; }`;
		const setter = `set ["x"](value: number) { stored = value; }`;
		for (const declaration of [
			`const value = { ${getter}, ${setter} };`,
			`class Value { ${getter} ${setter} } const value = new Value();`,
		]) {
			const stripped = strip(`let stored = 0; ${declaration}
				value.x = 7; globalThis.stripResult = value.x;`);
			checkModule(stripped);
			expect(runInNewContext(stripped)).toBe(7);
		}
	});

	test.each([
		"number | { value: number } | undefined",
		"number & { value: number }",
		"Value extends { value: number } ? { value: number } : { other: number }",
		"() => { value: number }",
		"keyof { value: number }",
		"Container<() => { value: number }>",
		'number | "ok"',
		"number | `ok`",
		'number | /* operand */ "ok" /* body */',
	])("keeps the function body after the return type %s", (annotation) => {
		const source = `function value(): ${annotation} { return { value: 7 }; }
globalThis.stripResult = value().value;`;
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe(7);
	});
	test.each([false, true])(
		"keeps a method's return annotation separate from a following arrow with freeze=%s",
		(freeze) => {
			const members = `{ method(value: number): number { return value + 1; },
			arrow: (value: number): { value: number } => ({ value }) }`;
			const source = `const object=${freeze ? `Object.freeze(${members})` : members};
			globalThis.stripResult=[object.method(2),object.arrow(4).value];`;
			const stripped = strip(source);
			checkModule(stripped);
			expect(runInNewContext(stripped)).toEqual([3, 4]);
		},
	);
	test.each([
		["function", "function choose", "{ return value + offset; }", "choose"],
		[
			"function expression",
			"const choose = function",
			"{ return value + offset; };",
			"choose",
		],
		["arrow", "const choose =", "=> value + offset;", "choose"],
		[
			"object method",
			"const object = { choose",
			"{ return value + offset; } };",
			"object.choose",
		],
		[
			"class method",
			"class Container { choose",
			"{ return value + offset; } }; const object = new Container();",
			"object.choose",
		],
	])(
		"preserves a conditional default and following annotation in a %s",
		(_name, before, after, call) => {
			const source = `${before}(
 flag: boolean,
 value = flag ? 3 : 5,
 offset: number = 7,
) ${after}
globalThis.stripResult = [${call}(true), ${call}(false), ${call}(true, 11, 2)];`;
			const stripped = strip(source);
			checkModule(stripped);
			expect(runInNewContext(stripped)).toEqual([10, 12, 13]);
		},
	);

	test.each([
		[
			"a type predicate naming an object type",
			"function isAll(value: string | { all: true }): value is { all: true } { return typeof value === 'object' && value.all === true; }",
			"[isAll({ all: true }), isAll('x')]",
			[true, false],
		],
		[
			"an assertion predicate naming an object type",
			"function check(value: unknown): asserts value is { all: true } { if (value === 'x') throw new Error(); }",
			"[check({ all: true }), 1]",
			[undefined, 1],
		],
		[
			"a readonly array of object types",
			"function list(): readonly { value: number }[] { return [{ value: 7 }]; }",
			"list()[0].value",
			7,
		],
	])("keeps the function body after %s", (_name, declaration, call, expected) => {
		const stripped = strip(`${declaration}\nglobalThis.stripResult = ${call};`);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toEqual(expected);
	});

	test.each([
		[
			"a parenthesized function return type",
			"const make = (x: number): (() => number) => () => x;",
			"make(1)()",
			1,
		],
		[
			"a parenthesized return type of a property value",
			"const adder = { make: (x: number): ((y: number) => number) => (y) => x + y };",
			"adder.make(1)(2)",
			3,
		],
		[
			"a return type in a conditional's true branch",
			"const pick = (flag: boolean) => flag ? (b: number): number => b + 1 : (b: number): number => b - 1;",
			"[pick(true)(1), pick(false)(1)]",
			[2, 0],
		],
		[
			"an untyped parameter inside a typed function",
			"function double(values: number[]): number[] { return values.map(x => x * 2); }",
			"double([1, 2])",
			[2, 4],
		],
		[
			"a conditional whose false branch is an arrow",
			"const flag = false; const value = 4; const choose = flag ? (value) : c => c + 1;",
			"choose(1)",
			2,
		],
		[
			"a conditional whose true branch is a call",
			"const flag = false; const id = (v: number) => v; const choose = flag ? id(1) : c => c + 2;",
			"choose(1)",
			3,
		],
		[
			"an arrow property value",
			"const object = { inc: b => b + 1 };",
			"object.inc(1)",
			2,
		],
	])("strips arrows with %s", (_name, declaration, call, expected) => {
		const stripped = strip(`${declaration}\nglobalThis.stripResult = ${call};`);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toEqual(expected);
	});

	test("preserves this and nested conditionals inside a typed default parameter", () => {
		const source = `function choose(flag: boolean, value: { value: number } = flag ? this : flag === false ? { value: 7 } : { value: 9 }, offset: number = 1) { return value.value + offset; }
globalThis.stripResult = [choose.call({ value: 2 }, true), choose.call({}, false), choose.call({}, null)];`;
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toEqual([3, 8, 10]);
	});

	test("preserves contextual calls, nested method types and ternaries in for-of headers", () => {
		const source = `type Builtin = object;
type satisfies = boolean;
const builtin = {} as Builtin;
const yes = true as satisfies;
function satisfies(a: number, b: number): boolean { return a === b; }
function retryAfter(response: { headers: { get(name: string): string | null } }): number {
 return Number(response.headers.get("retry-after"));
}
let total = 0;
for (const chunk of yes ? [1, 2] : [9]) total += chunk;
globalThis.stripResult = [!satisfies(1, 2), retryAfter({ headers: { get: () => "4" } }), total, builtin];`;
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toEqual([true, 4, 3, {}]);
	});

	test("erases numeric literal annotations while preserving signed runtime values", () => {
		const source = `function pick(unit: -1 | 1): 42 { return 42; } const input: -1 = -1; globalThis.stripResult = pick(input) + input;`;
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe(41);
	});
	test("erases template literal annotations without consuming bodies or runtime templates", () => {
		const source = [
			'const methods = ["charAt", "at"] as const;',
			"function call(method: string): `${(typeof methods)[number]}Call` | undefined { return `${method}Call`; }",
			'function literal(): `ready` { return "ready"; }',
			"function nested(value: `${`${number}`}-${string}`): `${string}` { return value; }",
			"const object = { method(value: number): `${number}` { return `${value as number}`; } };",
			"const arrow = (value: string): `${string}` => `${value}`;",
			'const value: `${string}Call` = call("at");',
			'globalThis.stripResult = [value, literal(), nested("2-x"), object.method(3), arrow("x")];',
		].join("\n");
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toEqual(["atCall", "ready", "2-x", "3", "x"]);
	});
	test("preserves loop comparisons before a later generic constructor", () => {
		const source = `let sum = 0; for (let index = 0; index < 4; index++) { sum += index; } const cache = new Map<string, number>(); globalThis.stripResult = sum;`;
		const stripped = strip(source);
		checkModule(stripped);
		const result: unknown = runInNewContext(stripped);
		expect(result).toBe(6);
	});

	test("preserves short-circuit comparisons with conditional bounds", () => {
		const source = `function invalid(count: number, concat: boolean): boolean {
 return count < (concat ? 2 : 0) || count > (concat ? 64 : 32);
}
globalThis.stripResult = [[invalid(0, true), invalid(2, true), invalid(64, true), invalid(65, true)], [invalid(0, false), invalid(2, false), invalid(64, false), invalid(65, false)]];`;
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toEqual([
			[true, false, false, true],
			[false, false, true, true],
		]);
	});

	test.each([
		["5 < (10) && 5 > (1)", true],
		["5 < (10) ?? 5 > (1)", true],
	])("preserves runtime operators between comparisons: %s", (expression, expected) => {
		const stripped = strip(`globalThis.stripResult = ${expression};`);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe(expected);
	});

	test("erases conditional, union and intersection type arguments with operator literals", () => {
		const source = `function identity<T>(value: T): T { return value; }
globalThis.stripResult = [identity<string | number>(3), identity<{ value: number } & { value: 2 }>({ value: 2 }).value, identity<true extends boolean ? "||" : "&&">("||")];`;
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toEqual([3, 2, "||"]);
	});

	test("erases type spans in place, keeping length, newlines, and columns", () => {
		const source = `import type { Model } from "./types.ts";
export type Result = string;
interface Local {
	value: number;
}
const count: number = 2;
let label: string = "type Fake = number;";
function render(model: Model, prefix: string): string {
	return \`${"${prefix}"}: ${"${model.value}"}\`;
}
// const ignored: number = 0;
`;
		const lines = source.split("\n");

		expect(strip(source, "fixture.mts").split("\n")).toEqual([
			blank(lines[0]!.length),
			blank(lines[1]!.length),
			blank(lines[2]!.length),
			`\t${blank(lines[3]!.length - 1)}`,
			blank(lines[4]!.length),
			`const count${blank(8)} = 2;`,
			`let label${blank(8)} = "type Fake = number;";`,
			`function render(model${blank(7)}, prefix${blank(8)})${blank(8)} {`,
			lines[8]!,
			lines[9]!,
			lines[10]!,
			lines[11]!,
		]);
	});

	test("erases type-only imports, exports, and inline specifiers", () => {
		const source = `import type { Model } from "./model.ts";
export type * from "./types.ts";
export type { Model } from "./model.ts";
import DefaultModel, { type Model, value } from "./default-model.ts";
import { type Other as Alias, second } from "./model.ts";
export { type Model, value };
`;
		const lines = source.split("\n");
		const stripped = strip(source, "imports.ts").split("\n");

		expect(stripped.slice(0, 3)).toEqual([
			blank(lines[0]!.length),
			blank(lines[1]!.length),
			blank(lines[2]!.length),
		]);
		expect(code(stripped[3]!)).toBe(
			'import DefaultModel, { value } from "./default-model.ts";',
		);
		expect(code(stripped[4]!)).toBe('import { second } from "./model.ts";');
		expect(code(stripped[5]!)).toBe("export { value };");
	});

	test.each([
		`function recurseAst<
	Args extends Array<unknown>,
>(node: Node, ...args: Args): void {
	callback(node, ...args);
}`,
		`const createValue = (): Result<
	{ ok: true }
> => ({ ok: true });`,
		`const identity = async <
	T,
>(value: T) => value;`,
	])("keeps multiline generic and arrow delimiters at Node's offsets", (source) => {
		const expected = stripTypeScriptTypes(source, { mode: "strip" });
		expect(strip(source)).toBe(expected);
	});

	test("erases annotations, assertions, satisfies, and non-null operators", () => {
		const source = `function identity<Value>(value?: Value): Value | undefined {
	return value;
}
const arrow = <Value,>(value: Value): Value => value;
const selected = identity<string>("ok") as string satisfies string;
const length = selected!.length;
const specialized = identity<string>;
`;
		const lines = source.split("\n");
		const stripped = strip(source, "erasable.ts");

		expect(stripped.split("\n")).toEqual([
			`function identity${blank(7)}(value${blank(8)})${blank(19)} {`,
			lines[1]!,
			lines[2]!,
			`const arrow = ${blank(8)}(value${blank(7)})${blank(7)} => value;`,
			`const selected = identity${blank(8)}("ok")${blank(27)};`,
			"const length = selected .length;",
			`const specialized = identity${blank(8)};`,
			lines[7]!,
		]);
		checkStrictScript(stripped);
	});

	test("erases catch binding annotations without treating catch methods as clauses", () => {
		const source = `try {
	throw new Error("trace");
} catch (error: unknown) {
	console.log((error as Error).stack);
}
promise.catch((error: Error): void => report(error));`;
		const stripped = strip(source, "catch.ts");
		const lines = stripped.split("\n");

		expect(lines[2]).toBe(`} catch (error${blank(9)}) {`);
		expect(lines[3]).toBe(`\tconsole.log((error${blank(9)}).stack);`);
		expect(lines[5]).toBe(
			`promise.catch((error${blank(7)})${blank(6)} => report(error));`,
		);
		checkStrictScript(stripped);
	});

	test.each([
		["type assignment", "let type; type = sideEffect();"],
		["default import named type", 'import type from "./type.js";'],
		["export named type", "const type = 1; export { type };"],
		[
			"contextual words",
			"const enumValue = { enum: 1, namespace: 2, module: 3, declare: 4 }; const pattern = /as string satisfies Type/;",
		],
	])("preserves ordinary JavaScript %s", (_name, source) => {
		expect(erase(source, "ordinary.mjs")).toBe(source);
	});

	test("only strips an exact top-level type alias declaration", () => {
		const source = "type Result = string;\ntype = sideEffect();\n";
		const stripped = strip(source, "mixed.ts");

		expect(stripped.split("\n")[0]).toBe(blank(21));
		expect(stripped.split("\n")[1]).toBe("type = sideEffect();");
	});

	test.each([
		["LF", "\n"],
		["CR", "\r"],
		["CRLF", "\r\n"],
		["line separator", "\u2028"],
		["paragraph separator", "\u2029"],
	])(
		"distinguishes runtime and type-only namespaces after a %s comment boundary",
		(_name, line) => {
			const exported = "export const value = 1;";
			const runtime = ["namespace Runtime {", "// comment", exported, "}"].join(line);
			const types = [
				"namespace Types {",
				"// comment",
				"export type Name = string;",
				"}",
			].join(line);
			expect(() => strip(runtime, "namespace.ts")).toThrow(/namespace declaration/);
			const source = [types, "const later = 2;"].join(line);
			const result = strip(source, "namespace.ts");
			expect(result.slice(0, result.indexOf("const later"))).toMatch(/^\s+$/);
			expect(result.indexOf("const later")).toBe(source.indexOf("const later"));
		},
	);

	test("strips block-level type aliases and interfaces", () => {
		const source = `function collect(values: readonly string[]): number {
	type Selected = Extract<typeof values[number], string>;
	interface Candidate {
		value: Selected;
	}
	const candidate: Candidate = { value: values[0]! };
	return candidate.value.length;
}`;
		const stripped = strip(source, "local-types.ts");

		expect(stripped).not.toMatch(/interface|Extract/);
		expect(stripped.split("\n")[5]).toBe(
			`	const candidate${blank(11)} = { value: values[0]${blank(1)} };`,
		);
		checkStrictScript(stripped);
	});

	test("preserves statement boundaries before later type declarations", () => {
		const source = `function runtime() {}
export interface Model {
	value: number;
}
type Result = Model | undefined;
const value = runtime();`;
		const stripped = strip(source, "type-boundary.ts");

		expect(stripped.split("\n")[0]).toBe("function runtime() {}");
		expect(stripped.split("\n")[5]).toBe("const value = runtime();");
		expect(stripped).not.toMatch(/interface|Result/);
	});

	test.each([
		[
			"typed destructured arrow parameters",
			`interface Dependencies {
	readonly service: Service;
}
export const createController = ({ service }: Dependencies) => service;`,
		],
		[
			"literal unions in later arrow parameters",
			`const identity = (
	value: string,
	role: "admin" | "teacher",
) => \`${"${value}:${role}"}\`;`,
		],
		[
			"multiline return types",
			`type Result<E, T> = { error: E; ok: false } | { ok: true; value: T };
const createValue = (): Result<
	{ type: "missing" } | { type: "taken" },
	{ value: string }
> => ({ ok: true, value: { value: "ready" } });`,
		],
		[
			"generic declarations with compound types",
			`export type Result<ErrorType, ValueType> =
	| { ok: true; value: ValueType }
	| { ok: false; error: ErrorType };
interface Container<ValueType> extends Iterable<ValueType> {
	readonly value?: ValueType;
}`,
		],
		[
			"generic function boundaries containing callback arrows",
			`function recurseAst<
	Args extends Array<unknown>,
	Callback extends (node: Syntax.Node, ...args: Args) => void,
>(node: Syntax.Node, callback: Callback, ...args: Args): void {
	callback(node, ...args);
}`,
		],
		[
			"const type parameters",
			`export type Result<ErrorType, ValueType> =
	| { readonly ok: true; readonly value: ValueType }
	| { readonly error: ErrorType; readonly ok: false };
export const ok = <const ValueType>(value: ValueType): Result<never, ValueType> => ({
	ok: true,
	value,
});`,
		],
		[
			"const assertions",
			`const parseWidget = (valid: boolean) => {
	if (!valid) {
		return { found: false as const, invalid: true as const };
	}
	return { found: true as const, value: "ok" };
};
console.log(parseWidget(false));`,
		],
		[
			"for-of header boundaries",
			`function visit(values: readonly string[]): void {
	for (const value of values) use(value);
}
function immediateValue(
	instruction: IRInstruction | undefined,
): IRImmediateValue | undefined {
	if (instruction === undefined) return undefined;
	return { kind: "undefined" };
}`,
		],
		[
			"chained assertions whose union starts on the next line",
			`const assignmentPattern = element as unknown as
	| Syntax.AssignmentPattern
	| null
	| undefined;`,
		],
		[
			"comparisons before later nested arrow tokens",
			`interface Projection { readonly value: number }
interface Service { readonly create: () => Projection }
const choose = (first: number, second: number) => {
	if (first < 1 || second < 2) return "low";
	return "high";
};
export const createService = (initial: number): Service => {
	const create = (): Projection => ({ value: initial });
	return { create };
};`,
		],
		[
			"logical negation after expression-prefix keywords",
			`const locked = (access: { isUnlocked: boolean }) => {
	return !access.isUnlocked;
};
const direct = !locked({ isUnlocked: true });
const asserted = access!.isUnlocked;`,
		],
		[
			"typed recursive block body",
			`const visit = (ruleId: string, path: readonly string[]): void => {
	visit(ruleId, path);
};`,
		],
		[
			"multiline expression body with an untyped nested arrow",
			`const findMigrationFiles = (folder: string): readonly MigrationFile[] =>
	readdirSync(folder).map((name) => ({ name }));`,
		],
		[
			"generic expression body with a typed nested arrow",
			`const map = <const Input extends readonly unknown[], Output = Input[number]>(
	values: Input,
	callback: (value: Input[number]) => Output,
): readonly Output[] => values.map((value: Input[number]): Output => callback(value));`,
		],
		[
			"async generic arrow with optional input",
			`const load = async <Value extends object>(
	path: string,
	fallback?: Value,
): Promise<Value> => (await read(path)) as Value;`,
		],
		[
			"destructured and rest parameters",
			`const collect = (
	{ value = 1 }: { readonly value?: number },
	...rest: readonly string[]
): readonly [number, ...string[]] => [value, ...rest];`,
		],
		[
			"type predicate return",
			`const isString = (value: unknown): value is string => typeof value === "string";`,
		],
		[
			"assertion return",
			`const assertString = (value: unknown): asserts value is string => {
	if (typeof value !== "string") throw new Error();
};`,
		],
		[
			"multiline literal-union return",
			`const resolve = (
	name: string,
): Binding | null | "ambiguous" => name as never;`,
		],
		[
			"function declaration object return types",
			`function terminalConditional(
	block: IRFunction["blocks"][number],
): { condition: number; ifTrue: number; ifFalse: number } | undefined {
	return block.condition;
}`,
		],
		[
			"object return types",
			`const make = (value: string): { readonly value: string } => ({ value });`,
		],
		[
			"conditional return types",
			`const choose = <Value>(value: Value): Value extends string ? string : Value =>
	value as never;`,
		],
		[
			"this parameters",
			`function call(this: Context, value: string): void {
	this.use(value);
}`,
		],
		["class method declarations", `class Box { method?(value: string): number; }`],
		[
			"object method parameters and return annotations",
			`export const store = {
	set(name: string, value: number): void {
		void name;
		void value;
	},
	async load(name: string): Promise<number | undefined> {
		return name.length;
	},
};`,
		],
		[
			"typed async arrow properties",
			`export const store = {
	load: async (name: string): Promise<number | undefined> => name.length,
	insert: async (name: string, value: number): Promise<number> => value,
};`,
		],
		[
			"ternary call expressions",
			`function choose(flag: boolean, input: Input): number {
	return flag ? compileStaticString(input.name) : -1;
}`,
		],
		[
			"generic class syntax",
			`abstract class Box<Value> extends Base<Value> implements Container<Value> {
	readonly value!: Value;
	protected count: number = 0;
	abstract parse<Input>(input?: Input): Input;
	public map<Output>(callback: (value: Value) => Output): Output {
		return callback(this.value);
	}
}`,
		],
		[
			"class field initializers containing calls",
			`class Writer {
	private buf = new ArrayBuffer(1024);
	private view = new DataView(this.buf);
	private pos = 0;
}`,
		],
		[
			"ambient and type-only namespaces",
			`declare const ambient: string;
export declare function load<Value>(value: Value): Value;
export namespace Types {
	export type Item<Value> = { value: Value };
	export interface Named {
		readonly name: string;
	}
}`,
		],
	])("erases %s in place and leaves parsable JavaScript", (_name, source) => {
		const stripped = strip(source, "erasable-matrix.ts");

		expect(() =>
			checkStrictScript(stripped.replaceAll("export ", blank(7))),
		).not.toThrow();
	});

	test("allows an object method named constructor to use typed parameters", () => {
		// `public` is only a modifier in a class constructor; here it is a sloppy-mode
		// parameter name that remains in JavaScript.
		const source = `const factory = {
	constructor(public: string) {
		return public;
	},
};`;
		const stripped = strip(source, "object-constructor.ts");

		expect(stripped.split("\n")[1]).toBe(`	constructor(public${blank(8)}) {`);
		expect(stripped.split("\n")[2]).toBe("		return public;");
	});

	test("erases overload and ambient function declarations whole", () => {
		const source = `export function arity(exact: number): Arity;
export function arity(minimum: number, maximum: number): Arity;
export function arity(minimum: number, maximum = minimum): Arity {
	return { minimum, maximum };
}
declare function ambient(value: string): void;
export declare function exported<Value>(value: Value): Value;`;
		const stripped = strip(source, "overloads.ts");
		const strippedLines = stripped.split("\n");
		const sourceLines = source.split("\n");

		// Keeping an overload header would rebind the implementation's parameters, so
		// every signature line must retain nothing but an optional terminator.
		for (const index of [0, 1, 5, 6]) {
			expect(code(strippedLines[index]!)).toMatch(/^;?$/);
			expect(strippedLines[index]).toHaveLength(sourceLines[index]!.length);
		}
		expect(strippedLines[2]).toBe(
			`export function arity(minimum${blank(8)}, maximum = minimum)${blank(7)} {`,
		);
		expect(() =>
			checkStrictScript(stripped.replaceAll("export ", blank(7))),
		).not.toThrow();
	});

	test("erases interface heritage that carries object type arguments", () => {
		const source = `export interface Region extends Envelope<
	"projection",
	readonly [
		Extract<Instruction, { type: "call" }>,
		Extract<Instruction, { type: "loadProperty" }>,
	]
> {
	readonly separator: number;
}
const region = { separator: 1 };`;
		const stripped = strip(source, "heritage.ts");

		expect(stripped.split("\n").slice(0, 8).join("")).toMatch(/^\s*$/);
		expect(stripped.split("\n")[9]).toBe("const region = { separator: 1 };");
	});

	test("keeps a hashbang and a relational comparison before a parenthesized operand", () => {
		const source = `#!/usr/bin/env node
const biased = (limit: number): boolean =>
	limit > (limit / 1000) * 4 || count < 20 && other < 20;`;
		const stripped = strip(source, "hashbang.ts");

		expect(stripped.split("\n")[0]).toBe("#!/usr/bin/env node");
		expect(stripped.split("\n")[2]).toBe(source.split("\n")[2]);
	});

	test("preserves a property named function", () => {
		const source = `const shifted = (instruction: Instruction, base: Bases): Instruction => ({
	...instruction,
	functionIndex: instruction.functionIndex + base.function,
});`;
		const stripped = strip(source, "member-function.ts");

		expect(stripped.split("\n")[2]).toBe(source.split("\n")[2]);
		checkStrictScript(stripped);
	});

	test("preserves a comparison against a property named function", () => {
		const stripped = strip(
			`const ordered = (last: Entry, entry: Entry): boolean => last!.function <= entry.function;
const before = (entry: Entry, limit: number): boolean => entry?.function < limit && limit > 0;
globalThis.stripResult = \`\${ordered({ function: 1 }, { function: 2 })} \${before({ function: 3 }, 2)}\`;`,
			"member-function-comparison.ts",
		);

		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe("true false");
	});

	test("keeps a generator method after erasing its access modifier", () => {
		const source =
			"class Shelf { protected *sizes() { yield 7 } read() { return this.sizes().next().value } } new Shelf().read();";
		const node = stripTypeScriptTypes(source, { mode: "strip" });
		expect(runInNewContext(strip(source))).toBe(runInNewContext(node));
	});

	test("erases compiler sources to the same JavaScript as Node", () => {
		const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(
			(file) => /\.m?ts$/u.test(file) && !/\.d\.m?ts$/u.test(file),
		);
		for (const file of files) {
			const source = readFileSync(path.join("src", file), "utf8");
			// Node can put an empty class element in the space left by a generator access modifier.
			const oracle = stripTypeScriptTypes(source, { mode: "strip" }).replace(
				/;(?=[ \t]+\*)/g,
				(semicolon: string, offset: number) =>
					source.startsWith("protected ", offset) || source.startsWith("private ", offset)
						? " "
						: semicolon,
			);
			expect(erase(source, file), file).toBe(oracle);
		}
	});

	test("erases a constructor annotation containing a readonly property", () => {
		const source = `class Store {
	constructor(options: { readonly fault?: string } = {}) {
		this.fault = options.fault;
	}
}
[new Store().fault, new Store({ fault: "retry" }).fault];`;
		const erased = strip(source);
		expect(erased).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
		expect(runInNewContext(erased)).toEqual([undefined, "retry"]);
	});

	test("keeps contextual names and default expressions in constructor parameters", () => {
		const source = `class Box {
	constructor(readonly: number, x = { public: 1 }, y = get<A, readonly B[]>(2)) {
		this.value = readonly + x.public + y;
	}
}
function get<T, U>(value: T): T { return value; }
new Box(4).value;`;
		expect(runInNewContext(strip(source))).toBe(7);
	});

	test("keeps directives after erased declarations", () => {
		const source = `function strict() {
	interface First {}
	type Second = First;
	"use strict";
	return this;
}
strict();`;
		const oracle = stripTypeScriptTypes(source, { mode: "strip" });
		expect(runInNewContext(strip(source))).toBe(runInNewContext(oracle));
		expect(runInNewContext(strip(source))).toBeUndefined();
	});

	test("discovers CommonJS exports from erased TypeScript without WebAssembly", () => {
		const source = `import type { Options } from "./options.ts";
const options: Options = { amount: 40 };
exports.amount = options.amount;`;
		vi.stubGlobal("WebAssembly", undefined);
		try {
			const exports = detectCommonJSExports("legacy.ts", () => strip(source));
			expect(exports).toEqual({ exports: ["amount"], reexports: [] });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	test("keeps a declaration boundary before a continuation token", () => {
		const source = `const values = [1]
interface Options {}
[7][0];`;
		expect(strip(source)).toBe(stripTypeScriptTypes(source, { mode: "strip" }));
		expect(runInNewContext(strip(source))).toBe(7);
	});

	test("preserves byte widths, UTF-16 offsets and line breaks around Unicode types", () => {
		const source =
			"type T = 'á漢😀';\r\nconst value: T |\u2028 '🦎' = `á漢😀`;\u2029value;";
		const expected = stripTypeScriptTypes(source, { mode: "strip" });
		expect(strip(source)).toBe(expected);
		expect(Buffer.byteLength(strip(source))).toBe(Buffer.byteLength(source));
		expect(runInNewContext(strip(source))).toBe("á漢😀");
	});

	test("keeps Node's observable function source after stripping", () => {
		const source = `function render<T>(value: T /* input */): /* within */ T /* return */ {
	return value as T /* result \` */;
}
render.toString();`;
		const expected: unknown = runInNewContext(
			stripTypeScriptTypes(source, { mode: "strip" }),
		);
		expect(runInNewContext(strip(source))).toBe(expected);
	});

	test.each([
		["enum", "enum Mode { One }", true],
		["parameter property", "class Box { constructor(readonly value: string) {} }", true],
		["missing annotation", "const value: = 1;", false],
		["missing union operand", "const value: string | = 1;", false],
	])("rejects a %s at the same offset as Node", (_name, source, unsupported) => {
		const nodeError = captureSyntaxError(() =>
			stripTypeScriptTypes(source, { mode: "strip" }),
		);
		expect(nodeError).toHaveProperty(
			"code",
			unsupported ? "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" : "ERR_INVALID_TYPESCRIPT_SYNTAX",
		);
		const offset = nodeError.stack!.split("\n")[2]!.indexOf("^");
		expect(offset).toBeGreaterThanOrEqual(0);
		const rejection = captureSyntaxError(() => erase(source));
		expect(rejection).toBeInstanceOf(Rejection);
		expect(rejection).toMatchObject({
			start: offset,
			kind: unsupported ? "unsupported" : "syntax",
		});
	});

	test("stops assertions before runtime operators", () => {
		const source = `const logical = input as boolean && fallback;
const union = input as string | undefined || fallback;
const intersection = input as Left & Right && fallback;
const comparison = input as number < limit;
const inequality = input as number !== limit;
const membership = input as PropertyKey in object;
const instance = input as object instanceof Constructor;
const negative = input as -1;
const numeric = input as 1;
const emptyObject = input as {};
const emptyTuple = input as [];
const callable = input as (() => void) && fallback;
const bareCallable = input as () => void;
const constructable = input as new () => object;
const conditional = input as T extends U ? X : Y;
const nestedConditional = input as T extends U ? X extends Y ? A : B : C;
const conditionalRuntime = input as T extends U ? X : Y && fallback;
const voidDivision = input as void / divisor;
const genericDivision = input as Array<string> / divisor;
const genericMembership = input as Array<string> in object;
const generic = input as Array<string> && fallback;
const greater = input as number >= limit;
const less = input as number <= limit;
const qualified = input as Namespace.as;
const unionContextual = input as string | as;
const chained = input as unknown as string;
const checked = input satisfies boolean && fallback;
const exported = input as import("package").Model as object;
const template = input as \`literal\`;`;
		const stripped = strip(source, "assertion-operators.ts");

		expect(stripped.split("\n")[0]).toBe(
			`const logical = input${blank(11)} && fallback;`,
		);
		expect(stripped.split("\n")[3]).toBe(`const comparison = input${blank(10)} < limit;`);
		expect(stripped.split("\n")[25]).toBe(`const chained = input${blank(21)};`);
		checkStrictScript(stripped);
	});

	test("preserves contextual keywords used as runtime names", () => {
		const source = `const values = {
	const: 1,
	let: 2,
	var: 3,
	as: 4,
	satisfies: 5,
	declare: 6,
	namespace: 7,
	module: 8,
	import: 9,
	export: 10,
	function(value: number): number { return value; },
	generic<T>(value: T): T { return value; },
};
class Names {
	public(value: number): number { return value + values.as; }
	private() { return values.satisfies; }
	protected() { return values.const; }
	readonly() { return values.let; }
	abstract() { return values.var; }
	override() { return values.declare; }
	accessor() { return values.namespace; }
	declare() { return values.module; }
	function(value: number): number { return value; }
	import: number = values.import;
	export = values.export;
}`;
		const stripped = strip(source, "contextual-names.ts");
		const strippedLines = stripped.split("\n");
		const sourceLines = source.split("\n");

		expect(strippedLines.slice(1, 11)).toEqual(sourceLines.slice(1, 11));
		expect(strippedLines[11]).toBe(
			`	function(value${blank(8)})${blank(8)} { return value; },`,
		);
		expect(strippedLines[24]).toBe(`	import${blank(8)} = values.import;`);
		expect(strippedLines[25]).toBe("	export = values.export;");
		checkStrictScript(stripped);
	});

	test("preserves switch case labels inside a typed union arrow", () => {
		const source = `type Exercise =
	| { type: "matching"; prompts: readonly string[] }
	| { type: "ordering"; items: readonly string[] }
	| { type: "text_input"; answers: readonly string[] };
interface ContentIssue {
	readonly code: string;
}
const validateExercise = (
	exercise: Exercise,
): readonly ContentIssue[] => {
	const issues: ContentIssue[] = [];
	switch (exercise.type) {
		case "matching": {
			if (exercise.prompts.length === 0) issues.push({ code: "prompts" });
			break;
		}
		case "ordering": {
			if (exercise.items.length === 0) issues.push({ code: "items" });
			break;
		}
		case "text_input": {
			if (exercise.answers.length === 0) issues.push({ code: "answers" });
			break;
		}
	}
	return issues;
};`;
		const stripped = strip(source, "content-validation.ts");

		expect(stripped).toContain('case "matching":');
		expect(stripped).toContain('case "ordering":');
		expect(stripped).toContain('case "text_input":');
		expect(stripped).toContain("return issues;");
		checkStrictScript(stripped);
	});

	test.each([
		["a type alias", "type Alias = number\nconst value = 7\nvalue"],
		["a multiline union alias", "type Alias =\n\t| 'a'\n\t| 'b'\nconst value = 7\nvalue"],
		["an empty object alias", "type Empty = {}\nconst value = 7\nvalue"],
		[
			"an ambient function",
			"declare function ambient(x: number): void\nconst value = 7\nvalue",
		],
		["ambient variables", "declare var a: number, b: string\nconst value = 7\nvalue"],
		["an ambient enum", "declare const enum Mode { One }\nconst value = 7\nvalue"],
		[
			"an ambient abstract class",
			"declare abstract class Base { m(): void }\nconst value = 7\nvalue",
		],
		[
			"a body-less ambient module",
			"declare module 'virtual'\nconst value = { seven: 7 }\nvalue.seven",
		],
		[
			"a function overload",
			"function f(x: string): number\nfunction f(x: any) { return 7 }\nf('')",
		],
		[
			"class overloads and abstract members",
			"abstract class Base {\n\tabstract size(): number\n\tm(x: string): number\n\tm(x: any) { return 7 }\n}\nclass Box extends Base { size() { return 0 } }\nnew Box().m('')",
		],
	])("ends %s where automatic semicolon insertion ends it", (_name, source) => {
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe(7);
	});

	test.each([
		["a type alias", "type Alias = number"],
		["an interface", "interface Shape {}"],
		["an ambient declaration", "declare const ambient: number"],
		["a type-only namespace", "namespace Types { export type T = 1 }"],
		["an assertion", "const asserted = 1 as number"],
		["a satisfies check", "const checked = 1 satisfies number"],
	])(
		"keeps the line after %s from continuing the statement before it",
		(_name, erased) => {
			const stripped = strip(
				`const seen = []\n${erased}\n[7].forEach((v) => seen.push(v))\nseen[0]`,
			);
			checkModule(stripped);
			expect(runInNewContext(stripped)).toBe(7);
		},
	);

	test.each([
		["a default type import", "import type Model from './model.ts'"],
		["a namespace type import", "import type * as Models from './model.ts'"],
		[
			"a named type import without a semicolon",
			"import type { Model } from './model.ts'",
		],
		[
			"a type import with attributes",
			"import type { Model } from './model.json' with { type: 'json' };",
		],
		["a namespace type re-export", "export type * as Models from './model.ts';"],
		["a local type export without a semicolon", "type Model = 1\nexport type { Model }"],
		["a default interface export", "export default interface Model { value: number }"],
	])("erases %s whole", (_name, declaration) => {
		const stripped = strip(`${declaration}\nexport { value } from './value.ts'`);
		checkModule(stripped);
		expect(code(stripped)).toBe("export { value } from './value.ts'");
	});

	test("keeps an export rename after a semicolon-less type export", () => {
		const stripped = strip(
			"export type { Model } from './model.ts'\nexport { value as renamed } from './value.ts'",
		);
		checkModule(stripped);
		expect(code(stripped)).toBe("export { value as renamed } from './value.ts'");
	});

	test.each([
		[
			"optional methods",
			"class Box {\n\tm?(): void\n\tg?<T>(x: T): T\n\tn?() { return 7 }\n}\nnew Box().n()",
		],
		["optional fields", "class Box { a?: number; b? = 7 }\nnew Box().b"],
		[
			"a declare field after an access modifier",
			"class Box { public declare hidden: number; seven = 7 }\nObject.keys(new Box()).join() === 'seven' ? 7 : 0",
		],
		[
			"index signatures",
			"class Box {\n\t[key: string]: unknown\n\tstatic readonly [key: number]: number\n\tseven = 7\n}\nnew Box().seven",
		],
		[
			"labelled tuples in the type arguments of a field's value",
			"class Box {\n\tpairs = new Map<string, readonly [a: string, b?: number]>()\n\tsingle = new Set<[a: string]>();\n\t[key: string]: unknown\n\tseven = 7\n}\nnew Box().seven",
		],
		[
			"a typed field before a constructor",
			"class Box {\n\tmap: Map<string, number>\n\tconstructor(seven: number) { this.seven = seven }\n}\nnew Box(7).seven",
		],
		[
			"a field named set before another field",
			"class Box {\n\tset: Set<number>\n\tseven = 7\n}\nnew Box().seven",
		],
		[
			"an optional field named get before a method",
			"class Box {\n\tget?: number\n\tseven() { return 7 }\n}\nnew Box().seven()",
		],
		[
			"object-typed heritage arguments",
			"class Base<T> {}\nclass Box extends Base<{ a: 1 }> implements Shape<{ b: 2 }> { seven = 7 }\nnew Box().seven",
		],
		[
			"an anonymous generic class expression",
			"const Box = class<T> implements Shape { seven: number = 7 }\nnew Box().seven",
		],
		[
			"a class expression that only implements",
			"const Box = class implements Shape { seven = 7 }\nnew Box().seven",
		],
	])("runs a class with %s", (_name, source) => {
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe(7);
	});

	test.each([
		[
			"a generic function expression",
			"const f = function <T>(x: T): T { return x }\nf(7)",
		],
		[
			"a generic generator expression",
			"const g = function* <T>(x: T): Generator<T> { yield x }\ng(7).next().value",
		],
		[
			"an object method returning a function type",
			"const o = { m(): () => number { return () => 7 } }\no.m()()",
		],
		[
			"an instantiation expression before a line break",
			"const id = (x) => x\nconst numeric = id<number>\nnumeric(7)",
		],
		["type arguments after optional chaining", "const id = (x) => x\nid?.<number>(7)"],
		[
			"a comparison whose `<` precedes a later `>`",
			"let i = 7\nif (i <= 1) {\n\ti++\n}\nconst big = i >\n\t1\nbig ? i : 0",
		],
		[
			"division after a non-null assertion",
			"const values: number[] = [14]\nvalues[0]! / 2",
		],
		["a repeated non-null assertion", "const map = new Map([[1, 14]])\nmap.get(1)!! / 2"],
		[
			"an assertion on a member named like a keyword",
			"const o = { function: 7 }\no.function as never",
		],
		[
			"a label after a declaration without an initializer",
			"let seen = 0\nlet unset\nouter: for (const v of [7]) {\n\tseen = v\n\tbreak outer\n}\nseen",
		],
		[
			"Unicode identifiers",
			"const größe: number = 7\nfunction café(ä: number): number { return ä }\ncafé(größe)",
		],
	])("runs %s", (_name, source) => {
		const stripped = strip(source);
		checkModule(stripped);
		expect(runInNewContext(stripped)).toBe(7);
	});

	test.each([
		["const enums", "const enum Mode { One }", /enum/],
		[
			"angle-bracket assertions",
			"const value = <number>input;",
			/angle-bracket type assertions/i,
		],
		["decorators", "@sealed class Box {}", /decorators/i],
		[
			"auto-accessor class fields",
			`class Box { accessor value: string = "x"; }`,
			/auto-accessor class fields/i,
		],
		[
			"runtime namespaces",
			"namespace Runtime { export const value = 1; }",
			/namespace declaration/,
		],
		[
			"import aliases",
			'import legacy = require("./legacy.cjs");',
			/import equals declaration/,
		],
		["export assignments", "export = value;", /export assignment/],
	])("rejects unsupported %s", (_name, source, message) => {
		expect(captureSyntaxError(() => erase(source)).message).toMatch(message);
	});
});
