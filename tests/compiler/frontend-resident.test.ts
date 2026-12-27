import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Binder } from "../../src/compiler/frontend/binder.ts";
import { BodyReader, Header, outerNames } from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { noParseWork } from "../../src/compiler/frontend/parse-work.ts";
import { MAX_NESTING, parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import {
	Context,
	DEPTH_SHIFT,
	isSameFunction,
	rebind,
	ResidentBodies,
} from "../../src/compiler/frontend/resident.ts";
import type { ResidentModule } from "../../src/compiler/frontend/resident.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import { evaluated, lowered } from "./frontend-testing.ts";
import type { Lowered } from "./frontend-testing.ts";

type Options = Omit<ParseOptions, "names">;

const MODULE: Options = { goal: "module" };
const TYPESCRIPT: Options = { goal: "module", dialect: "typescript" };
const SCRIPT: Options = { goal: "script" };
const COMMON_JS: Options = { goal: "script", commonJS: true };

afterEach(() => vi.restoreAllMocks());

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

/** All of a program but how deeply its functions are nested, which can be from before. */
function comparable(parsed: ParsedProgram | Rejection) {
	if (parsed instanceof Rejection) return parsed;
	const withoutDepth = <Written extends FunctionHir>(written: Written): Written => ({
		...written,
		context: written.context! & ((1 << DEPTH_SHIFT) - 1),
		functions: written.functions.map(withoutDepth),
	});
	return {
		...parsed,
		functions: parsed.functions.map(withoutDepth),
		program: withoutDepth(parsed.program),
		typeEdits: parsed.typeEdits?.columns,
	};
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
		const options = { ...SCRIPT, directEval: true };
		expect(takenOver(text(1), text(23), options)).toBe(1);
	});

	test("with what its arrow functions use of the one around them", () => {
		const text = (value: number) =>
			`function f() { return [${value}, () => { return this }, () => { var arguments }] }`;
		expect(takenOver(text(1), text(2), SCRIPT)).toBe(2);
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

	test("when less can nest in it than before", () => {
		const blocks = (count: number, text: string) =>
			"{".repeat(count) + text + "}".repeat(count);
		const half = Math.ceil(MAX_NESTING / 2);
		const kept = `(function f() ${blocks(half, "")})`;
		expect(takenOver(kept, blocks(half, kept))).toBe(0);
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

/** A module through its versions, whose functions are lowered again only if they have to be. */
class Session {
	readonly #options: ParseOptions = { ...MODULE, names: new NameTable(0) };
	readonly #records = new Map<
		string,
		{ readonly unit: Parameters<typeof rebind>[1]; readonly record: Lowered }
	>();
	#before: ResidentModule | undefined;
	#outside = createContext();
	/** What the last version did: whose names stand for something else, and what it lowered. */
	rebound = 0;
	relowered: Array<string> = [];
	changedAnswers: Array<string> = [];

	edit(text: string): void {
		const { names } = this.#options;
		const resident =
			this.#before && new ResidentBodies(this.#before, text, this.#options);
		const next = accepted(text, { ...this.#options, resident });
		const { program, functions } = next.parsed;
		this.rebound = resident?.rebound(next.parsed) ?? 0;
		this.#before = { ...next, options: this.#options };
		this.#outside = createContext();
		runInContext(text, this.#outside);
		const reader = new BodyReader(program.body, names);
		const declared = new Set(
			Array.from({ length: reader.header(Header.locals) }, (_, slot) =>
				reader.bindingName(slot),
			),
		);
		const moduleTarget = (name: string) =>
			declared.has(name)
				? ({ kind: "constant", early: true } as const)
				: GLOBAL_MODULE_TARGET;
		this.relowered = [];
		this.changedAnswers = [];
		for (const written of functions) {
			const own = new BodyReader(written.body, names);
			const name = own.name(own.header(Header.name));
			const unit = {
				written,
				answers: outerNames(written.body, names).map(moduleTarget),
			};
			const before = this.#records.get(name);
			const rebinding = rebind(before?.unit, unit);
			if (rebinding === undefined) continue;
			this.relowered.push(name);
			for (const slot of rebinding.slots)
				this.changedAnswers.push(own.bindingName(~slot));
			const module = {
				inputs: { id: "main.js", mutablePrimordials: false, runtimeSource: false },
				moduleTarget,
				createdRequireSites: new Map(),
				options: {},
			};
			this.#records.set(name, {
				unit,
				record: lowered(written, names, written.start, module),
			});
		}
	}

	call(name: string): unknown {
		return evaluated(this.#records.get(name)!.record, [], (script) =>
			runInContext(script, this.#outside),
		);
	}
}

describe("a name that stands for something else", () => {
	const VERSIONS = [
		["const x = 1", ""],
		["const x = 1", "const x = 1; "],
		["const x = 2", "const x = 1; "],
		["const x = 2", "const x = 3; "],
	].map(
		([outside, inside]) =>
			`${outside}\nfunction outer() { ${inside}return function read() { return x } }`,
	);

	function results(session: Session) {
		return VERSIONS.map((text) => {
			session.edit(text);
			return {
				value: (session.call("outer") as () => unknown)(),
				rebound: session.rebound,
				relowered: session.relowered,
			};
		});
	}

	test("has another answer in the functions that were taken over", () => {
		expect(results(new Session())).toEqual([
			{ value: 1, rebound: 0, relowered: ["outer"] },
			{ value: 1, rebound: 1, relowered: ["outer"] },
			{ value: 1, rebound: 0, relowered: [] },
			{ value: 3, rebound: 0, relowered: ["outer"] },
		]);
	});

	test("can't go without that answer", () => {
		vi.spyOn(Binder.prototype, "recall").mockReturnValue(undefined);
		expect(() => results(new Session())).toThrow("the HIR of outer");
	});

	test("asks once per function and name, and not once per use", () => {
		const count = 128;
		const uses = 64;
		const functions = Array.from({ length: count }, (_, index) => {
			const read = `typeof missing${index}`;
			return `function read${index}() { return ${Array(uses).fill(read).join(" + ")} }`;
		}).join("\n");
		const session = new Session();
		session.edit(functions);
		for (const [text, value] of [
			[`const missing7 = 1\n${functions}`, "number"],
			[functions, "undefined"],
		] as const) {
			session.edit(text);
			expect(session.rebound).toBe(1);
			expect(session.changedAnswers).toEqual(["missing7"]);
			expect(session.relowered).toEqual(["read7"]);
			expect(session.call("read7")).toBe(value.repeat(uses));
			expect(session.call("read8")).toBe("undefined".repeat(uses));
		}
	});

	test.for([
		["", 1],
		[", x", undefined],
		[", x = 3", 3],
	] as const)(
		"can be a new parameter: `read = () => { return x }%s`",
		([parameter, value]) => {
			const text = (added: string) =>
				`let x = 1; function f(read = () => { return x }${added}) { var x = 2; return read() }`;
			const session = new Session();
			session.edit(text(""));
			session.edit(text(parameter));
			expect(session.rebound).toBe(parameter === "" ? 0 : 1);
			expect(session.call("f")).toBe(value);
		},
	);
});

describe("an arrow function without braces", () => {
	const BEFORE = "function make() { const f = x => x\n; +1\nreturn f(2) }";
	const AFTER = "function make() { const f = x => x\n +1\nreturn f(2) }";

	test("goes on when the token behind it is gone", () => {
		const session = new Session();
		session.edit(BEFORE);
		expect(session.call("make")).toBe(2);
		session.edit(AFTER);
		expect(session.call("make")).toBe(3);
	});

	test("would be another one with the source of before alone", () => {
		const before = accepted(BEFORE, { ...MODULE, names: new NameTable(0) });
		const [make] = before.parsed.functions;
		const [arrow] = make!.functions;
		(arrow as { context: number }).context |= Context.braces;
		const { parsed, clean } = reparsed(before, AFTER);
		expect(comparable(parsed)).not.toEqual(comparable(clean));
	});
});
