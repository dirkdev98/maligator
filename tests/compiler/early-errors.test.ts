import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import { analyzeModule } from "../../src/compiler/source.ts";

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
	["a function nothing calls", "strict", "2:13", "function f(a) {\n\tif (a) let a;\n}"],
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
])("accepts a suspension of a parameter's own function: %s", (text) => {
	expect(earlyError("module", text)).toBeUndefined();
});

test.each([
	"async () => { (first = (await 0)) => first; }",
	"async () => { (first = await 0, second = function () {}) => first; }",
	"async () => { (first = class { [(await 0)]() {} }) => first; }",
	"function* f() { (first = yield, second = function () {}) => first; }",
	"function* f() { (first = (yield), second = () => { return 1; }) => first; }",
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
