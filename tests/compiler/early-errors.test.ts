import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";

type Goal = "module" | "strict" | "sloppy";

/** The place of the first early error in `text`, or undefined when it compiles. */
function earlyError(goal: Goal, text: string): string | undefined {
	try {
		analyzeModule("entry.js", "entry", text, {
			digest: (bytes) => createHash("sha256").update(bytes).digest("hex"),
			...(goal === "module" ? {} : { script: goal }),
		});
		return undefined;
	} catch (error) {
		if (!(error instanceof CompileError)) throw error;
		const [diagnostic] = error.diagnostics;
		expect(diagnostic!.earlyError).toEqual({ phase: "parse", name: "SyntaxError" });
		return `${diagnostic!.line}:${diagnostic!.column}`;
	}
}

test.each<[code: string, goal: Goal, position: string, text: string]>([
	["a false branch", "module", "3:6", "if (false) {\n\tlet a;\n\tlet a;\n}"],
	[
		"code after a return",
		"sloppy",
		"3:6",
		"function f() {\n\treturn; let a;\n\tvar a;\n}",
	],
	["a function nothing calls", "strict", "2:9", "function f(a) {\n\tif (a) let a;\n}"],
	["a loop that never runs", "sloppy", "2:2", "while (false)\n\tclass C {}"],
])("rejects an invalid declaration in %s", (_, goal, position, text) => {
	expect(earlyError(goal, text)).toBe(position);
});

test("accepts a declaration that shadows one in dead code", () => {
	expect(earlyError("module", "if (false) { let a; { let a; } }")).toBeUndefined();
});

test.each<[goal: Goal, text: string]>([
	["strict", "f() = 1"],
	["module", "f() += 1"],
	["strict", "f()++"],
	["strict", "for (f() of []);"],
	["sloppy", "f() &&= 1"],
	["sloppy", "f() ??= 1"],
	["sloppy", "[f()] = []"],
	["sloppy", "[f() = 1] = []"],
	["sloppy", "({ x: f() } = {})"],
	["sloppy", "[...f()] = []"],
	["sloppy", "for ([f()] of []);"],
	["sloppy", "async(f()) => 1"],
])("rejects a call as an assignment target in %s code: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeDefined();
});

test.each([
	"f() = 1",
	"f() += 1",
	"f()++",
	"for (f() in {});",
	"for (f() of []);",
	"[f().x, ...f()[0]] = []",
])("leaves %s in sloppy code to run time", (text) => {
	expect(earlyError("sloppy", text)).toBeUndefined();
});

test.each([
	"(first = async () => { (await 0); }) => first",
	"async () => { (first = async function () { (await 0); }) => first; }",
	"async () => { (first = { async run() { (await 0); } }) => first; }",
	"async () => { ([first = async () => (await 0)]) => first; }",
	"async () => { async (first = async () => (await 0)) => first; }",
	"function* f() { (first = function* () { (yield); }) => first; }",
	"async () => { ((await 0), async () => (await 1)); }",
	"async () => { (first = class { field = async () => (await 0); }) => first; }",
	"async () => { (first = class { method(next = async () => (await 0)) {} }) => first; }",
])("accepts a suspension of a parameter's own function: %s", (text) => {
	expect(earlyError("module", text)).toBeUndefined();
});

test.each([
	"async () => { (first = (await 0)) => first; }",
	"async () => { (first = await 0, second = function () {}) => first; }",
	"async () => { (first = class { [(await 0)]() {} }) => first; }",
	"function* f() { (first = yield, second = function () {}) => first; }",
	"function* f() { (first = (yield), second = () => { return 1; }) => first; }",
	"function* f() { (first = `${yield}`) => first; }",
	"async () => { (first = [(await 0) + 1]) => first; }",
	"async () => { (first = class { [await 0](next) {} }) => first; }",
])("rejects a suspension in a parameter itself: %s", (text) => {
	expect(earlyError("module", text)).toBeDefined();
});

test("accepts every script the runtime's Unicode tables name in a RegExp literal", () => {
	const tables = readFileSync(
		"runtime/rust/vendor/regress/src/unicodetables.rs",
		"utf8",
	).split("Option<UnicodePropertyValueScript>")[1]!;
	const names = [...tables.split("\n}\n")[0]!.matchAll(/"(\w+)"/g)].map(
		([, name]) => name,
	);
	expect(names).toContain("Latin");
	const literals = names.map((name) => `/\\p{Script=${name}}\\P{scx=${name}}/u`);
	expect(earlyError("module", literals.join(";\n"))).toBeUndefined();
	expect(earlyError("module", "/\\p{Script=Unknown_Script}/u")).toBe("1:1");
});

test.each<[goal: Goal, text: string]>([
	["sloppy", "for (;;) { continue\n/a/ }"],
	["sloppy", "var x\n/a/g"],
	["module", "import 'node:os'\n/=a/"],
	["sloppy", "y = !x++\n(z)"],
	["sloppy", "f = () => {}\n++x"],
	["sloppy", "f = () => {}\n`a`"],
	["sloppy", "class C { static x\n prototype() {} }"],
])("starts a new statement or member after a line break in %s code: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeUndefined();
});

test.each<[goal: Goal, text: string]>([
	["sloppy", "'use strict'\n(x); 010"],
	["sloppy", "'use strict'\n.length; 010"],
	["sloppy", "'use strict'\n+ 1; 010"],
	["sloppy", "function f() { 'use strict'\n[x]; 010 }"],
	["sloppy", "function f() { 'use strict' } 010"],
	["sloppy", "class C {} 010"],
])("leaves %s code sloppy outside a directive's function: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeUndefined();
});

test.each([
	"'use strict'\n010",
	"'use strict'; 010",
	"'use strict'\n++x; 010",
	"function f() { 'use strict'\n010 }",
	"'use strict'\nst\\u0061tic = 1",
])("makes the first token after a directive strict: %s", (text) => {
	expect(earlyError("sloppy", text)).toBeDefined();
});

test.each<[goal: Goal, text: string]>([
	["sloppy", "s\\u0065t = \\u006ff = 1"],
	["sloppy", "({ g\\u0065t, st\\u0061tic })"],
	["module", "({ g\\u0065t() {}, cl\\u0061ss: 1, get cl\\u0061ss() {} })"],
	["module", "let { l\\u0065t: x } = {}"],
])("accepts an escaped keyword as a name in %s code: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeUndefined();
});

test.each<[goal: Goal, text: string]>([
	["strict", "({ st\\u0061tic })"],
	["strict", "l\\u0065t: 1"],
	["module", "import let from 'node:os'"],
	["module", "import * as yield from 'node:os'"],
])("rejects a strict reserved word as a binding in %s code: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeDefined();
});

test.each<[goal: Goal, text: string]>([
	["sloppy", "x++.y"],
	["sloppy", "!x++(z)"],
	["sloppy", "class C extends x++ {}"],
	["sloppy", "x => x: x"],
	["sloppy", "({ x 1() {} })"],
	["sloppy", "({ async\n*m() {} })"],
	["sloppy", "class C { m(= 1) {} }"],
	["sloppy", "class C { async x }"],
	["sloppy", "class C { constructor\nx }"],
	["sloppy", "for (async\nof []);"],
	["sloppy", "async (first = { await }) => first"],
	["sloppy", "async (first = await in {}) => first"],
	["sloppy", "var [1[x]] = y"],
	["module", "import { x as [ } from 'node:os'"],
])("rejects malformed syntax in %s code: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeDefined();
});

test.each<[goal: Goal, text: string]>([
	["module", "try {} catch (e) { var e; }"],
	["sloppy", "for (var x = async (a) => {} in {});"],
	["strict", "async(eval, function () {})"],
	["sloppy", "{ function f() {} l: function f() {} }"],
])("accepts %s code the specification allows: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeUndefined();
});

test.each([
	"{ async function f() {} l: function f() {} }",
	"{ l: function f() {} let f; }",
	"{ l: function f() {} var f; }",
])("rejects a labelled function that redeclares a name in its block: %s", (text) => {
	expect(earlyError("sloppy", text)).toBeDefined();
});

test.each<[goal: Goal, text: string]>([
	["sloppy", "({ a: 1, b: [c].d } = x)"],
	["sloppy", "({ a: 1, [k]: { c }.d } = x)"],
	["sloppy", "({ a: { __proto__: 1, __proto__: 2 }.b } = x)"],
	["sloppy", "({ [k]: a += 1 } = x)"],
	["sloppy", "var { [k]: 1[a] = 1 } = x"],
	["sloppy", "var { 'k': a.b = 1 } = x"],
	["sloppy", "let { [k]: a = 1, a } = x"],
	["sloppy", "let { 'k': a = 1, b: a } = x"],
	["strict", "({ [k]: eval = 1 })"],
])("rejects an invalid target anywhere in a %s pattern: %s", (goal, text) => {
	expect(earlyError(goal, text)).toBeDefined();
});

test("accepts every kind of member target in a pattern", () => {
	const targets = ["[a].b", "{ a: 1 }.b", "1[a]", "f().a", "(a.b)", "[a].b = 1"];
	const keys = ["k", "'k'", "1", "[k]"];
	const properties = targets.flatMap((target) => keys.map((key) => `${key}: ${target}`));
	expect(earlyError("sloppy", `({ ${properties.join(", ")} } = x)`)).toBeUndefined();
	expect(earlyError("sloppy", `[${targets.join(", ")}] = x`)).toBeUndefined();
});
