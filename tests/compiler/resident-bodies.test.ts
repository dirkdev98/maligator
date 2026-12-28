import { describe, expect, test } from "vitest";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { noParseWork } from "../../src/compiler/frontend/parse-work.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import {
	Context,
	isSameFunction,
	ResidentBodies,
} from "../../src/compiler/frontend/resident.ts";
import type { ResidentModule } from "../../src/compiler/frontend/resident.ts";
import { sha256 } from "./program.ts";

type Options = Omit<ParseOptions, "names">;

const MODULE: Options = { goal: "module" };
const TYPESCRIPT: Options = { goal: "module", dialect: "typescript" };
const SCRIPT: Options = { goal: "script" };
const EVAL: Options = { ...SCRIPT, directEval: true };
const COMMON_JS: Options = { goal: "script", commonJS: true };

function accepted(text: string, options: ParseOptions): ResidentModule {
	const parsed = parseProgram(text, options);
	if (parsed instanceof Rejection) throw new Error(`${parsed.message}: ${text}`);
	return { text, options, parsed };
}

/** Parses `after` with what it can take from `before`, and also without that. */
function reparsed(before: ResidentModule, after: string, options = before.options) {
	const resident = new ResidentBodies(before, after, options);
	const parsed = parseProgram(after, { ...options, resident });
	return { resident, parsed, clean: parseProgram(after, options) };
}

/** All of a program that says something of its text. */
function comparable(parsed: ParsedProgram | Rejection) {
	if (parsed instanceof Rejection) return parsed;
	return { ...parsed, typeEdits: parsed.typeEdits?.columns };
}

/** How many functions a parse of `after` takes from one of `before`, with the same result. */
function takenOver(before: string, after: string, options: Options = MODULE): number {
	const names = new NameTable(0);
	const { resident, parsed, clean } = reparsed(
		accepted(before, { ...options, names }),
		after,
	);
	expect(comparable(parsed)).toEqual(comparable(clean));
	return resident.counts.functions;
}

describe("a function that didn't change is taken over", () => {
	test.for([
		[
			"in front of a change",
			"function f(x) { return x } f(1)",
			"function f(x) { return x } f(2)",
		],
		[
			"behind a change",
			"f(1); function f(x) { return x }",
			"f(1 + 2); function f(x) { return x }",
		],
		[
			"behind new lines",
			"function f(x) {\n\treturn x }\nf()",
			"\n\nfunction f(x) {\n\treturn x }\nf()",
		],
		[
			"in a function that did",
			"function f(x) { x(function () { return 1 }); return 1 }",
			"function f(x, y) { x(function () { return 1 }); return y }",
		],
		[
			"between two changes, by its name",
			"let a = 1; function f() { return a } let b = 2",
			"let first = 1; function f() { return a } let second = 2",
		],
		["as an expression", "a(function g() { return g })", "ab(function g() { return g })"],
		[
			"as an arrow function",
			"a((x, y) => { return x + y })",
			"ab((x, y) => { return x + y })",
		],
		["with one parameter", "a(x => { return x })", "ab(x => { return x })"],
		[
			"as an async arrow function",
			"a(async x => { await x })",
			"ab(async x => { await x })",
		],
		["as a method", "a({ m(x) { return x } })", "ab({ m(x) { return x } })"],
		["as a getter", "a({ get m() { return 1 } })", "ab({ get m() { return 1 } })"],
		[
			"as a default export",
			"export default function () { return 1 } a",
			"export default function () { return 1 } b",
		],
		[
			"with functions in it",
			"a(function () { return () => { return a } })",
			"b(function () { return () => { return a } })",
		],
		[
			"with a tagged template",
			"a; function f(x) { return x`a${x}b` } a`c`",
			"a.b; function f(x) { return x`a${x}b` } a`c`",
		],
		[
			"with an import",
			"a; function f() { return import('b') }",
			"a.b; function f() { return import('b') }",
		],
		[
			"with `import.meta`",
			"a; function f() { return import.meta }",
			"a.b; function f() { return import.meta }",
		],
		[
			"with a call of a loader",
			"a; function f(m) { return m.createRequire(1) }",
			"a.b; function f(m) { return m.createRequire(1) }",
		],
	] as const)("%s", ([, before, after]) => {
		expect(takenOver(before, after)).toBe(1);
	});

	test.for([
		["a script", SCRIPT],
		["CommonJS code", COMMON_JS],
	] as const)("in %s", ([, options]) => {
		const kept = "function f(a, a) { { function g() { return arguments } } return g }";
		expect(takenOver(`a; ${kept}`, `a.b; ${kept}`, options)).toBe(1);
	});

	test("with a `module.require`, whose `require` can become another one", () => {
		const kept = "function f() { return () => { return module.require('parcel') } }";
		expect(takenOver(`a; ${kept}`, `a.b; ${kept}`, COMMON_JS)).toBe(1);
		expect(takenOver(`a; ${kept}`, `var require; ${kept}`, COMMON_JS)).toBe(1);
	});

	test("reused CommonJS code stops linking a request after a write to module.require", () => {
		const kept = "exports.load = () => { return module.require('parcel'); };";
		const before = accepted(`a; ${kept}`, { ...COMMON_JS, names: new NameTable(0) });
		const lower = (text: string, parsed: ParsedProgram | Rejection) =>
			lowerModule(
				"crate.cjs",
				"dependency",
				text,
				{ commonJS: [], digest: sha256 },
				{ parsed },
			);
		expect(
			lower(before.text, before.parsed).inputs.imports.map(({ require }) => require),
		).toEqual(["parcel"]);

		const after = `module.require = handler; ${kept}`;
		const { resident, parsed } = reparsed(before, after);
		expect(resident.counts.functions).toBe(1);
		expect(lower(after, parsed).inputs.imports).toEqual([]);
	});

	test.for([
		["parameters", "function f(x: number, y?: string): number { return x }"],
		["an assertion around all it returns", "function f(x) { return { x } as Box }"],
		["type parameters", "const f = <Row,>(row: Row): Row => { return row }"],
		["declarations in it", "function f() { type Row = { a: 1 }; interface Box {} }"],
		["code behind it", "f(function () { return 1 as Row } as Fn)"],
	] as const)("with the type syntax of its %s", ([, kept]) => {
		expect(takenOver(`a as Box; ${kept}`, `(a as Row).b; ${kept}`, TYPESCRIPT)).toBe(1);
	});

	test.for([
		["a method", "class A { m() { return super.m() } }"],
		["a static accessor", "class A { static set m(x) { x() } }"],
		["a constructor", "class A { constructor() { new.target() } }"],
		[
			"a constructor that calls that of another class",
			"class A extends B { constructor() { super() } }",
		],
		[
			"an arrow function in a field",
			"class A { x = () => { return [this, super.x, new.target] } }",
		],
		[
			"an arrow function in a static block",
			"class A { static { () => { return this } } }",
		],
		["a function in its heritage", "class A extends f(function () { return A }) {}"],
	] as const)("as a part of a class: %s", ([, kept]) => {
		expect(takenOver(`a; ${kept}`, `a.b; ${kept}`)).toBe(1);
	});

	test("with a direct `eval`, for which names around it have cells", () => {
		const text = (value: number) =>
			`function f(a) { let b = ${value}; { let c; g(() => { return eval(a) }) } let d }`;
		expect(takenOver(text(1), text(23), EVAL)).toBe(1);
	});

	test("with what its arrow functions use of the one around them", () => {
		const text = (value: number) =>
			`function f() { return [${value}, () => { return this }, () => { var arguments }] }`;
		expect(takenOver(text(1), text(2), SCRIPT)).toBe(2);
	});

	test.for([
		["a getter of a class", "class A { get x(): number { return 1 as number } }"],
		["a setter of a class", "class A { set x(y: number) { this.y = y as number } }"],
		["a static getter", "class A { static get x() { return 1 as number } }"],
		["a getter of an object", "b = { get x(): number { return 1 as number } }"],
		["a setter of an object", "b = { set x(y: number) { this.y = y as number } }"],
		["a getter with a computed key", "class A { get [b as Key]() { return 1 as Row } }"],
	] as const)("as an accessor with types: %s", ([, kept]) => {
		expect(takenOver(`a; ${kept}`, `a.b; ${kept}`, TYPESCRIPT)).toBe(1);
	});

	test("however much deeper it moves", () => {
		const blocks = (count: number, text: string) =>
			"{".repeat(count) + text + "}".repeat(count);
		const kept = `(function f() ${blocks(250, "")})`;
		expect(takenOver(kept, blocks(2500, kept))).toBe(1);
	});

	test.for([
		"// eval(1)",
		"/* eval( */",
		"'eval(1)'",
		"a.eval(1)",
		"'use strict'; eval",
		"// ev\\u0061l(",
	])("in sloppy code that gets `%s`, which is no direct `eval`", (added) => {
		const kept = "function f(a) { return () => { return a } }";
		expect(takenOver(`${kept} b;`, `${kept} b; ${added}`, EVAL)).toBe(1);
	});

	test("with a constant `eval`, whatever else has a function of that name", () => {
		const kept = "function f(a) { const eval = (b) => b; { return eval(a) } }";
		for (const added of ["// function eval() {}", "{ function eval() {} }"])
			expect(takenOver(`${kept} b;`, `${kept} b; ${added}`, EVAL)).toBe(1);
	});

	test("without a look at its tokens", () => {
		const kept = "{ return x + 1 }";
		const before = accepted(`let a; function f(x) ${kept}`, {
			...MODULE,
			names: new NameTable(0),
		});
		const after = `let abc; function f(x) ${kept}`;
		const [clean, work] = [noParseWork(), noParseWork()];
		const resident = new ResidentBodies(before, after, before.options);
		parseProgram(after, { ...before.options, work: clean });
		parseProgram(after, { ...before.options, work, resident });
		expect(clean.scannedUnits - work.scannedUnits).toBeGreaterThanOrEqual(kept.length);
	});

	test("as the same objects, also when nothing but its tokens can tell", () => {
		const before = accepted("const f = (x) => x; let a = 1", {
			...MODULE,
			names: new NameTable(0),
		});
		const { parsed } = reparsed(before, "const f = (x) => x; let a = 2");
		const [first] = before.parsed.program.functions;
		expect(isSameFunction((parsed as ParsedProgram).program.functions[0]!, first!)).toBe(
			true,
		);
	});

	test("from the last version without an error", () => {
		const before = accepted("function f() { return 1 } f()", {
			...MODULE,
			names: new NameTable(0),
		});
		expect(reparsed(before, "function f() { return 1 } f(").parsed).toBeInstanceOf(
			Rejection,
		);
		const { resident } = reparsed(before, "function f() { return 1 } f(2)");
		expect(resident.counts.functions).toBe(1);
	});
});

describe("a function is parsed again", () => {
	test.for([
		[
			"when the code around it becomes strict",
			"function f() { return function () { return this } }",
			"function f() { 'use strict'; return function () { return this } }",
		],
		[
			"when an object around it can have its names",
			"function f(a) { { return () => { return a += 1 } } }",
			"function f(a) { with (a) { return () => { return a += 1 } } }",
		],
		[
			"when `await` around it becomes an operator",

			"function f() { return (x = await) => { return x } }",
			"async function f() { return (x = await) => { return x } }",
		],
		[
			"when `yield` around it becomes an operator",
			"function f() { return (x = yield) => { return x } }",
			"function* f() { return (x = yield) => { return x } }",
		],
		[
			"when a word in front of it changes",
			"a({ m(x) { return x } })",
			"a({ async m(x) { return x } })",
		],
		[
			"when it gets a name of its own",
			"function f() { function g() { return g } }",
			"function f() { (function g() { return g }) }",
		],
		[
			"when it becomes a method of a class",
			"a = ({ m() { return 1 } })",
			"a = class { m() { return 1 } }",
		],
		[
			"when its class has no other one to call the constructor of",
			"class A extends B { constructor() { return {} } }",
			"class A { constructor() { return {} } }",
		],
		[
			"when its `this` can be missing",
			"class A { constructor() { return () => { return this } } }",
			"class A extends B { constructor() { return () => { return this } } }",
		],
		[
			"when its `new.target` is of no call any longer",
			"class A { m() { return () => { return new.target } } }",
			"class A { m =    1; [() => { return new.target }] }",
		],
		[
			"when `await` around it can't be a name",
			"class A { m() { (x = await) => { return x } } }",
			"class A { static{ (x = await) => { return x } } }",
		],
		[
			"when two between changes could be it",
			"a; b(() => { return 1 }, () => { return 1 }); c",
			"ab; b(() => { return 1 }, () => { return 1 }); cd",
		],
	] as const)("%s", ([, before, after]) => {
		expect(takenOver(before, after, SCRIPT)).toBe(0);
	});

	test.for([
		["goal", MODULE, SCRIPT],
		["dialect", MODULE, { ...MODULE, dialect: "typescript" }],
		["aliases", MODULE, { ...MODULE, aliases: { b: "c" } }],
		["reading of `eval`", SCRIPT, { ...SCRIPT, directEval: true }],
	] as const)("with another %s", ([, first, second]) => {
		const names = new NameTable(0);
		const text = "function f() { return import('b') }";
		const { resident, parsed, clean } = reparsed(
			accepted(text, { ...first, names }),
			text,
			{
				...second,
				names,
			},
		);
		expect(resident.counts.functions).toBe(0);
		expect(comparable(parsed)).toEqual(comparable(clean));
	});

	test.for([
		["a getter", "class A { get x() { return 1 } }", "class A { set x() { return 1 } }"],
		["a setter", "class A { set x(y) { y } }", "class A { get x(y) { y } }"],
		["a getter", "a = { get x() { return 1 } }", "a = { set x() { return 1 } }"],
		["a method", "a = { x() { return 1 } }", "a = { get x() { return 1 } }"],
		["a getter", "a = { get x() { return 1 } }", "a = { x() { return 1 } }"],
	] as const)("when it is %s no longer: `%s` to `%s`", ([, before, after]) => {
		for (const options of [MODULE, TYPESCRIPT]) {
			const { resident, parsed, clean } = reparsed(
				accepted(before, { ...options, names: new NameTable(0) }),
				after,
			);
			expect(resident.counts.functions).toBe(0);
			expect(comparable(parsed)).toEqual(comparable(clean));
		}
	});

	test.for([
		["starts to have a direct `eval`", "g(1)", "eval(1)"],
		["has none any longer", "eval(1)", "g(1)"],
	] as const)("when sloppy code around it %s", ([, before, after]) => {
		const kept = "function f(a) { return () => { return a } }";
		expect(takenOver(`${kept} ${before}`, `${kept} ${after}`, EVAL)).toBe(0);
	});
});

describe("a private name in a method that didn't change", () => {
	const text = (names: string, value = "this.#x") =>
		`class A { ${names}; m() { return ${value} } }`;

	test("has to be declared still", () => {
		const names = new NameTable(0);
		const before = accepted(text("#x; #y"), { ...MODULE, names });
		const gone = reparsed(before, text("#z; #y"));
		expect(gone.resident.counts.functions).toBe(1);
		expect(gone.parsed).toBeInstanceOf(Rejection);
		expect(gone.parsed).toEqual(gone.clean);
		// The name that it doesn't use can go.
		expect(takenOver(text("#x; #y"), text("#x; #z"))).toBe(1);
	});

	test("has to be declared when no class is around it any longer", () => {
		const kept = "function () { return #x in this }";
		const before = accepted(`class A { #x; static y = ${kept} }`, {
			...MODULE,
			names: new NameTable(0),
		});
		const { parsed, clean } = reparsed(before, `let xx; { let        y = ${kept} }`);
		expect(clean).toBeInstanceOf(Rejection);
		expect(parsed).toEqual(clean);
	});

	test("can be that of a class in it", () => {
		const own = "class { #x; [this.#y]() { return this.#x } }";
		expect(takenOver(text("#y", own), text("#z; #y", own))).toBe(1);
	});

	test.for([
		"this.#x()",
		"this.#x",
		"this.#x(this.#x)",
		"this.#x`text`",
		"this?.#x()",
		"this.#x?.()",
		"#x in this",
		"#x in (this.#x(), this)",
		"() => this.#x",
		"class { #x() {} n() { return this.#x } }",
	])("lets a method get away as before: `%s`", (value) => {
		expect(takenOver(text("#x() {}", value), text("#x() {} #y", value))).toBe(2);
	});
});

describe("an arrow function without braces", () => {
	const BEFORE = "function make() { const f = x => x\n; +1\nreturn f(2) }";
	const AFTER = "function make() { const f = x => x\n +1\nreturn f(2) }";

	test("would be another one with the source of before alone", () => {
		const before = accepted(BEFORE, { ...MODULE, names: new NameTable(0) });
		const [make] = before.parsed.functions;
		const [arrow] = make!.functions;
		(arrow as { context: number }).context |= Context.braces;
		const { parsed, clean } = reparsed(before, AFTER);
		expect(comparable(parsed)).not.toEqual(comparable(clean));
	});
});
