import { expect, test } from "vitest";
import { lowerFunction } from "../../src/compiler/frontend/lower.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { verifyFunction } from "../../src/compiler/frontend/verify-hir.ts";
import {
	compareFrontends,
	controlModule,
	loweredByCandidate,
	loweredByControl,
	MODULE,
	parsed,
	SLOPPY,
	withoutReceiver,
} from "./frontend-testing.ts";

test("array holes flush runs of evaluated entries and preserve trailing elisions", () => {
	const source = "function f(a, b) { return [, a(), , , b(), ,]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a later spread operand is evaluated before buffered entries are appended", () => {
	const source = "function f(a, b, c) { return [a(), ...b(), c(), ...a(), b()]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a call diagnostic truncates an array before its closing bracket", () => {
	const first = JSON.stringify("item".repeat(59));
	const source = `function collect() { return [${first},"tail"].serve(); }`;
	expect(compareFrontends(source).different).toEqual([]);
});

test("literal spreads inline only without holes and with the built-in iterator", () => {
	const source = "function f(a, b) { return [...[a(), ...[], ...[b()]], ...[, a()]]; }";
	expect(compareFrontends(source).different).toEqual([]);
	expect(
		compareFrontends(source, MODULE, { control: { mutablePrimordials: true } }).different,
	).toEqual([]);
});

test("object values evaluate in source order before numeric keys are partitioned", () => {
	const source = "function f(a, b, c) { return { 5: a(), word: b(), '0': c(), c }; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("object spread, computed keys and prototype entries keep their evaluation order", () => {
	const source =
		"function f(a, b, c) { return { ...a(), [b()]: c(), __proto__: a(), ...c() }; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("methods, accessors and inferred function names use their property names", () => {
	const source =
		"function f(x) { return { m() { return x; }, get a() { return x; }, set a(v) { v; }, '': () => x, g: function () { return x; } }; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("computed accessors retain their getter and setter kinds", () => {
	const source =
		"function make(key) { let value; return { get [key]() { return value; }, set [key](next) { value = next; } }; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test.each(["first: seed()", "...seed()"])(
	"an object method reaches its home after %s",
	(prefix) => {
		const source = `function make(base, seed) { return { ${prefix}, __proto__: base, read() { return () => super.read(); } }; }`;
		expect(compareFrontends(source).different).toEqual([]);
	},
);

test("a computed property names its anonymous class before static initialization", () => {
	const source =
		"function make(key) { return { [key]: class { static label = this.name; } }; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("template substitution conversion and prefix checks precede later calls", () => {
	const source = "function f(a, b) { return `head ${a()} middle ${b()}`; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("empty template segments preserve string conversion and UTF-16 values", () => {
	const source = "function f(x) { return [`\uD800`, `${x}`]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a tagged template caches its cooked and raw strings before substitutions", () => {
	const source = "function f(obj, val) { return obj.run`\\xQ${val()}\nlast`; }";
	const program = parsed(source);
	const [written] = program.functions;
	verifyFunction(written!, program.names);
	const [site] = program.program.templates!;
	const candidate = lowerFunction(written!, program.names, {
		family: "f",
		origin: 0,
		exported: false,
		fixedBuiltins: true,
		script: false,
		answers: [],
		createdRequires: new Map(),
		reject: (_, reason) => {
			throw new Error(reason);
		},
		module: {
			source,
			entry: false,
			runtimeImports: false,
			templates: new Map([
				[site!, { kind: "state", slot: 0, hoisted: true, mutable: true }],
			]),
		},
	});
	const expected = loweredByControl(source)[0]!;
	expect(candidate.families).toEqual(expected.families);
	expect(Object.values(candidate.names)).toEqual(Object.values(expected.names));
});

test("locked primordials share only the eligible regular-expression receiver", () => {
	const source = "function f(x) { return [/a/i.test(x), /a/g.test(x)]; }";
	expect(compareFrontends(source).different).toEqual([]);
	expect(
		compareFrontends(source, MODULE, { control: { mutablePrimordials: true } }).different,
	).toEqual([]);
});

test("a string method shares its regular-expression argument on the saved receiver", () => {
	const source = "function f(x) { return [x.match(/a+/gi), x.match(/a/y)]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test.each(["text()", "...[text()]"])(
	"a guarded method records its diagnostic name before the name in %s",
	(argument) => {
		const source = `function matches(text) { return /parcel/.test(${argument}); }`;
		const actual = loweredByCandidate(source)[0]!;
		const expected = loweredByControl(source)[0]!;
		expect([...actual.names[0]]).toEqual([...expected.names[0]]);
	},
);

test("a flattened spread can supply the RegExp shared by a string method", () => {
	const source = "function f(x) { return x.match(...[/a/]); }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("BigInt and division tokens work beside regular-expression literals", () => {
	const source = "function f(x) { return [/=/u, x / 0xff, 0x1234_5678n]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("regular expressions can use scripts that the runtime supports ahead of the host", () => {
	const source = "function f() { return /\\p{Script=Seal}\\P{scx=Jurchen}/u; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a single final spread passes the iterable after evaluating leading arguments", () => {
	const source =
		"function f(fn, obj, a) { return [fn(a(), ...a()), obj.m(a(), ...a()), new fn(a(), ...a())]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("an early spread uses an argument array and retains the call receiver", () => {
	const source =
		"function f(fn, obj, a) { return [fn(...a(), a()), obj.m(...a(), a()), new fn(...a(), a())]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("built-in iteration flattens literal call spreads but leaves construction spreads", () => {
	const source =
		"function f(fn, a) { return [fn(...[a(), ...[a()]]), new fn(...[a(), a()])]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("an optional invocation skips spread operand evaluation", () => {
	const source = "function f(obj, a) { return obj.run?.(a(), ...a()); }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("rest captures the remaining actual arguments and sets the function length", () => {
	const source = "function f(x, ...rest) { return [x, rest]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("default parameters are bound in order after all inputs arrive", () => {
	const source = "function f(x = y, y = 2) { return x + y; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a default initializer cannot read a body var", () => {
	const source = "function f(x = y) { var y = 2; return x + y; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a body var sharing a default parameter's name receives a separate value", () => {
	const source = "function f(x = 3) { var x; return x; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a body var receives the arguments object already visible to defaults", () => {
	const source =
		"function f(x = arguments[0]) { var arguments; return x + arguments.length; }";
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test("a sloppy function boxes its receiver when only nested code spells this", () => {
	const source = "function make() { return function () { return this; }; }";
	const actual = loweredByCandidate(source, SLOPPY)[0]!;
	const expected = loweredByControl(source, SLOPPY)[0]!;
	expect(actual.families).toEqual(expected.families);
});

test.each(["this", "Array.isArray(this)"])(
	"record comparison preserves a sloppy receiver used by %s",
	(value) => {
		const [control] = loweredByControl(`function inspect() { return ${value}; }`, SLOPPY);
		expect(withoutReceiver(control!.ir)).toEqual(control!.ir);
	},
);

test("type erasure keeps a receiver spelling from boxing a sloppy receiver", () => {
	const source = 'function collect() { type Word = "this"; return 1; }';
	const around = { id: "fixture.ts" };
	const actual = loweredByCandidate(
		source,
		{ ...SLOPPY, dialect: "typescript" },
		around,
	)[0]!;
	const expected = loweredByControl(source, SLOPPY, around)[0]!;
	expect(actual.families).toEqual(expected.families);
});

test("a concise arrow accepts default and rest formals", () => {
	const source = "function f() { return (x = 3, ...rest) => [x, rest]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("an async arrow rejects a member access as a formal", () => {
	const result = parseProgram("function f() { return async (item.value) => 0; }", MODULE);
	expect(result).toMatchObject({ kind: "syntax" });
});

test("a parenthesized optional chain retains the receiver for the following invocation", () => {
	const source =
		"function f(obj, key, arg) { return [(obj()?.m)(arg()), (obj()?.[key()])?.(arg())]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("computed compound assignments save the reference across value evaluation", () => {
	const source =
		"function f(obj, key, value) { return [obj[key()] **= value(), obj[key()] &&= value()]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test.each(["=", "+=", "**="])(
	"a sloppy call target throws before evaluating %s's right operand",
	(operator) => {
		const source = `function assign(target, value) { return (target()) ${operator} value(() => target); }`;
		expect(compareFrontends(source, SLOPPY).different).toEqual([]);
	},
);

test.each(["++(target())", "(target())--"])(
	"a sloppy %s update calls its target before throwing",
	(update) => {
		const source = `function change(target) { return ${update}; }`;
		expect(compareFrontends(source, SLOPPY).different).toEqual([]);
	},
);

test.each([
	["target() = value", "=", "Invalid left-hand side in assignment"],
	["++target()", ";", "Invalid increment/decrement operand"],
	["target()--", "--", "Invalid increment/decrement operand"],
])("strict code rejects the call target in %s", (expression, token, message) => {
	const source = `function change(target, value) { ${expression}; }`;
	const result = parseProgram(source, MODULE);
	expect(result).toMatchObject({ kind: "syntax", message, start: source.indexOf(token) });
});

test("sloppy logical assignment rejects a call target", () => {
	const result = parseProgram(
		"function assign(target, value) { target() ??= value; }",
		SLOPPY,
	);
	expect(result).toMatchObject({ kind: "syntax" });
});

test("the discarded right operand of a call assignment is still checked for syntax", () => {
	const result = parseProgram("function assign(target) { target() = ; }", SLOPPY);
	expect(result).toMatchObject({ kind: "syntax" });
});

test("a generic arrow captures at the surviving opening parenthesis", () => {
	const source = "function make(value: number) { return <T>(item: T) => [item, value]; }";
	expect(
		compareFrontends(source, { ...MODULE, dialect: "typescript" }, { id: "fixture.ts" })
			.different,
	).toEqual([]);
});

test("erasing an assertion preserves the start of a grouped iterable", () => {
	const source =
		"function collect(rows: unknown[], use: Function) { for (const item of (rows ?? []) as Array<unknown>) use(item); }";
	expect(
		compareFrontends(source, { ...MODULE, dialect: "typescript" }, { id: "fixture.ts" })
			.different,
	).toEqual([]);
});

test.each(["(item as Record<string, unknown>)", "item!"])(
	"an optional access skips from the last JavaScript token of %s",
	(target) => {
		const source = `function read(item: unknown) { return ${target}?.field === "ready"; }`;
		expect(
			compareFrontends(source, { ...MODULE, dialect: "typescript" }, { id: "fixture.ts" })
				.different,
		).toEqual([]);
	},
);

test.each([
	["awaited literal import", '(await import("./catalog.js")).items.find(() => true)'],
	["computed import", "import(request).then(done)"],
	["module metadata", "import.meta.url.trim()"],
])("call diagnostics render a member of %s", (_, value) => {
	const source = `export async function collect(request, done) { return ${value}; }`;
	const control = controlModule(source);
	const candidate = lowerCandidateModule(
		"main.js",
		"dependency",
		source,
		control.options,
	);
	const actual = candidate.declarations.find(({ name }) => name === "collect")!;
	const expected = control.declarations.find(({ name }) => name === "collect")!;
	expect(actual.families).toEqual(expected.families);
	expect(Object.values(actual.names)).toEqual(Object.values(expected.names));
});

test("delete of an optional reference skips its computed key on the nullish arm", () => {
	const source = "function f(obj, key) { return delete obj?.[key()]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test.each(["import", "import.source", "import.defer"])(
	"new rejects a bare %s call as its constructor",
	(importExpression) => {
		const result = parseProgram(
			`function f() { return new ${importExpression}("sample"); }`,
			MODULE,
		);
		expect(result).toMatchObject({
			kind: "syntax",
			message: "Cannot use new with import(...)",
		});
	},
);

test("new accepts import.meta and a parenthesized import call as constructors", () => {
	const program = parsed(
		'function f() { return [new import.meta(), new (import("sample"))()]; }',
	);
	verifyFunction(program.functions[0]!, program.names);
});

test("a self call with only an escaped spelling retains the control's ordinary call", () => {
	const source =
		"function f() { return function count(x) { return x ? c\\u006funt(x - 1) : 0; }; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a lifted module constant rebinds its defaulted arguments on a self tail call", () => {
	const source =
		"export const total = (n, sum = 0) => n === 0 ? sum : total(n - 1, sum + n);";
	const control = controlModule(source);
	const candidate = lowerCandidateModule(
		"main.js",
		"dependency",
		source,
		control.options,
	);
	const actual = candidate.declarations.find(({ name }) => name === "total")!;
	const expected = control.declarations.find(({ name }) => name === "total")!;
	expect(actual.families).toEqual(expected.families);
	expect(Object.values(actual.names)).toEqual(Object.values(expected.names));
});

test("short fixed-built-in searches preserve NaN handling and literal spread order", () => {
	const source =
		"function f(a, b) { return [[a(), ...[2, b()]].includes(b()), [a(), 3].indexOf(b())]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("short fixed-built-in joins evaluate entries before coercion and use the literal separator", () => {
	const source = "function f(a, b) { return [a(), b(), 3].join('-'); }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("literal spreads still select the fixed global builtin when all arguments inline", () => {
	const source = "function f(a) { return Math.max(...[a(), 3]); }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("strict global assignment preserves the control's literal effect check", () => {
	const source =
		"function f(x) { missing = [1, missing]; missing = { [missing]: x }; missing = `${1}${missing}`; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("object async and generator methods retain their invocation flags and method names", () => {
	const source =
		"function f(x) { return { async resolve() { return await x; }, *items() { yield x; } }; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("an object method can mutate a captured binding and invoke its enclosing helper", () => {
	const source =
		"function f() { let state = false; function read() { return state; } return { update() { state = true; read(); return this; } }; }";
	expect(compareFrontends(source).different).toEqual([]);
});
