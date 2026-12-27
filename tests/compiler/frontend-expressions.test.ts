import { expect, test } from "vitest";
import { lowerFunction } from "../../src/compiler/frontend/lower.ts";
import { verifyFunction } from "../../src/compiler/frontend/verify-hir.ts";
import {
	compareFrontends,
	loweredByControl,
	MODULE,
	parsed,
} from "./frontend-testing.ts";

test("array holes flush runs of evaluated entries and preserve trailing elisions", () => {
	const source = "function f(a, b) { return [, a(), , , b(), ,]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a later spread operand is evaluated before buffered entries are appended", () => {
	const source = "function f(a, b, c) { return [a(), ...b(), c(), ...a(), b()]; }";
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

test("a concise arrow accepts default and rest formals", () => {
	const source = "function f() { return (x = 3, ...rest) => [x, rest]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a parenthesized optional chain retains the receiver for the following invocation", () => {
	const source =
		"function f(obj, key, arg) { return [(obj()?.m)(arg()), (obj()?.[key()])?.(arg())]; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("a self call with only an escaped spelling retains the control's ordinary call", () => {
	const source =
		"function f() { return function count(x) { return x ? c\\u006funt(x - 1) : 0; }; }";
	expect(compareFrontends(source).different).toEqual([]);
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
