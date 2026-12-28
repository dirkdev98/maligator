import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SCRIPT_MODULE_PREFIX } from "../../src/compiler/graph.ts";
import type { PrimordialPolicy } from "../../src/driver/pack.ts";
import { Trace } from "../../src/driver/trace.ts";
import { buildsEvalFixtures, STRESS_ENV } from "../../src/test-harness.ts";
import { buildEvalScript, evalScript, nodeScript } from "../helpers/eval-script.ts";
import {
	buildEvalProject,
	evalProgram,
	prepareHostEvalPack,
	removeProjects,
	scratchRoot,
	sourceProject,
} from "../poc/support.ts";
import type { Project } from "../poc/support.ts";

/** Case 1 of runtime eval, with its text arriving as data after launch. */
const CASE_1 = `const run = (0, eval);
const [, , head, tail] = process.argv;
console.log(run(head + tail), run("var __empty") === undefined);
const o = { toString() { throw 1 } };
console.log(run(o) === o);
`;
const CASE_1_ARGS = ["1; if (true) ", "{ 6 * 7 }"];

/** Case 2: aliases, property, comma and optional calls of eval are indirect. */
const DIRECT = `globalThis.__mg = 8;
function choose() {
	let __mg = 1;
	const other = eval;
	console.log({ eval }.eval("__mg"), (0, eval)("__mg"));
	return [eval("++__mg"), __mg, other("__mg"), eval?.("__mg")];
}
console.log(JSON.stringify(choose()));
delete globalThis.__mg;
`;

/** Case 3, run under the Script goal: the saved callee decides direct eval. */
const RUNTIME_IDENTITY = `function invoke(eval) {
	let x = 5;
	return eval("x");
}
console.log(
	invoke(globalThis.eval),
	invoke((s) => "ordinary-" + s),
);
function replacedDuringArguments(eval) {
	var x = 2;
	const getter = {
		get source() {
			eval = (s) => "replacement-" + s;
			return "var x = 7; x";
		},
	};
	return [eval(...[getter.source]), x, eval("x")];
}
console.log(JSON.stringify(replacedDuringArguments(globalThis.eval)));
`;

/** Case 4: eval closures share the caller's cells after its activation returns. */
const ESCAPING = `function make(v) {
	let x = v;
	const inc = eval("() => ++x");
	return [inc, () => x];
}
const [a, read] = make(2);
const [b] = make(9);
console.log(a(), b(), a(), read());
`;

const SLOPPY_DECLARATIONS = `function sloppy() {
	eval("var a = 4; let b = 5");
	return [a, typeof b];
}
function strict() {
	"use strict";
	eval("var a = 4");
	return typeof a;
}
console.log(JSON.stringify([sloppy(), strict()]));
`;

/** Direct eval inside eval code, whose own declarations live in runtime-compiled code. */
const NESTED_EVAL = `const level2 = "var d = 4; function e() { return a + b + c + d; } eval(level3)";
const level3 = "e() + ':' + typeof d";
const body = "var x = 'body'; return eval(inner)";
const inner = "var y = x + '!'; eval('[x, y].join()')";
function nested() {
	var x = "str1";
	return eval("var x = 'str2'; eval(\\"'str2' === x\\")");
}
function writesThrough() {
	return eval("var z = 1; eval('z = 5'); z");
}
function threeLevels() {
	var a = 1;
	return eval("var b = 2; let c = 3; eval(level2)");
}
function functionInsideEval() {
	var x = "local";
	return eval("var y = 'eval'; [Function('return typeof x + typeof y')(), (() => x + y)()]");
}
console.log(JSON.stringify([
	nested(),
	writesThrough(),
	threeLevels(),
	functionInsideEval(),
	Function("inner", body)(inner),
	Function("inner", '"use strict";' + body)(inner),
]));
`;

const DECLARATION_RECORD = `globalThis.added = 9;
function run(param) {
	const read = () => added;
	eval("function added() { return seed + param } let seed = 4; if (true) { function annex() { return 7 } }");
	console.log(read()(), annex(), delete added, read());
	let lexical;
	try { eval("param++; var lexical"); } catch (e) { console.log(e.name, param); }
	try { throw 3; } catch (caught) {
		eval("var caught = 8");
		console.log(caught, delete caught);
	}
	console.log(typeof caught, delete caught);
}
run(2);
function parameter(a = eval("console.log('unreachable'); var a")) {}
try { parameter(); } catch (e) { console.log(e.name); }
function catchPattern() {
	try { throw { value: 1 }; } catch ({ value }) { eval("var value"); }
}
try { catchPattern(); } catch (e) { console.log(e.name); }
eval("{ async function asyncBlock() {} function* generatorBlock() {} }");
console.log(typeof asyncBlock, typeof generatorBlock);
let globalLexical;
try { eval("console.log('unreachable'); var globalLexical"); } catch (e) { console.log(e.name); }
eval("var globalVar = 11");
console.log(globalThis.globalVar, delete globalVar);
`;

const CLASS_EVAL = `class Base {
	constructor(seed) { this.seed = seed; }
	value() { return 7; }
}
class C extends Base {
	#n = 2;
	#method() { return this.seed; }
	get #accessor() { return this.#n; }
	set #accessor(value) { this.#n = value; }
	field = eval("super.value()");
	constructor(seed) {
		const receiver = eval("() => this");
		eval("super(seed)");
		console.log(receiver() === this, this.field);
	}
	read() { return eval("super.value() + this.#n"); }
	nested() { return eval("() => eval('this.#accessor = 6; this.#accessor + this.#method()')"); }
	static uses(object, source) { try { return String(eval(source)); } catch (e) { return e.name; } }
}
const instance = new C(4);
console.log(instance.read(), instance.nested()());
for (const source of ["object.#method()", "object.#accessor", "object.#accessor = 1", "object.#method = 1", "#method in object"])
	console.log(source, C.uses(instance, source), C.uses({}, source));
let early;
class Early { #m() { return "early"; } [eval("early = (object) => object.#m(); 'key'")]() {} }
console.log(early(new Early()));
Object.setPrototypeOf(C.prototype, { value() { return this.seed * 2; } });
console.log(instance.read());
const obj = { __proto__: { value() { return 3 } }, read() { return eval("super.value()") } };
console.log(obj.read());
for (const source of ["super.value() + this.#n", "this.#n", "super()"])
	try { eval(source); } catch (e) { console.log(e.name); }
`;

const STRICT_DECLARATIONS = `function build(seed) {
	"use strict";
	let total = seed;
	const step = eval("function step() { return ++total + offset }; var [offset] = [1]; step");
	return [step, () => total, typeof offset];
}
const [a, read, outside] = build(4);
const [b] = build(40);
console.log(a(), b(), a(), read(), outside);
function directives() {
	let a = 1;
	console.log(eval("'use strict'; var a = 4, local = 5; a"), a, typeof local);
}
directives();
console.log((0, eval)("'use strict'; var indirectOnly = 4; indirectOnly"), typeof indirectOnly);
function forbidden() {
	"use strict";
	const fixed = 12;
	for (const source of ["typeof hidden; let hidden", "fixed = 7", "var name; let name"])
		try { eval(source); } catch (e) { console.log(e.name); }
	console.log(fixed);
}
forbidden();
`;

const EVAL_EFFECTS = `let n = 0;
for (let i = 0; i < 3; i++) eval("n++");
try { eval("n++; let x; let x") } catch (e) { console.log(e.name, n) }
function hit() {
	try { eval("n += 2; throw 1") } finally { console.log(n); }
}
try { hit() } catch (e) { console.log(e, n); }
try { eval("n += 10; return 0") } catch (e) { console.log(e.name, n); }
`;

const CALLER_CONTEXT = `function Read(v) {
	const inspect = () => eval("() => [this.tag, arguments[0], new.target === Read]");
	return inspect();
}
Read.prototype.tag = 11;
console.log(JSON.stringify(new Read(4)()));
console.log(JSON.stringify(Read.call({ tag: 7 }, 2)()));
function box() {
	const inspect = eval("() => this");
	return inspect() === this;
}
console.log(box.call(3), eval("this") === globalThis);
class Base {}
class Derived extends Base {
	constructor() {
		const read = eval("() => this");
		try { read() } catch (e) { console.log(e.name); }
		super();
		console.log(read() === this);
	}
	static result = eval("[this === Derived, new.target, ({arguments: 8}).arguments]");
	probe = eval("this.constructor === Derived");
}
console.log(JSON.stringify(Derived.result), new Derived().probe);
class Bad { probe = eval("() => arguments"); }
try { new Bad() } catch (e) { console.log(e.name); }
try { eval("() => new.target") } catch (e) { console.log(e.name); }
`;

const SEMANTICS = `const run = (0, eval);
const show = (label, compute) => {
	try {
		console.log(label, JSON.stringify(compute()));
	} catch (error) {
		console.log(label, "threw", error.constructor.name);
	}
};
const position = (text) => /:(\\d+:\\d+)\\)?$/.exec(run(text).stack.split("\\n")[1])[1];
show("loop", () => run("var i = 0; while (i < 3) { i++; i * 10 }"));
show("empty if", () => run("5; if (false) 6;"));
show("finally", () => run("try { 4 } finally { 5 }"));
show("break", () => run("a: { 2; break a; }"));
show("var", () => {
	run("var evalVar = 7");
	return [globalThis.evalVar, delete globalThis.evalVar, typeof evalVar];
});
show("function", () => {
	run("function evalFunction() { return 9 }");
	return [evalFunction(), delete globalThis.evalFunction];
});
show("lexical", () => [run("let evalLet = 2; evalLet * 21"), typeof globalThis.evalLet]);
show("closure", () => run("let k = 4; () => k + 1")());
show("class", () => run("class Probe { m() { return 3 } } new Probe().m()"));
show("this", () => run("this") === globalThis);
show("later global", () => {
	globalThis.later = 11;
	return run("later + 1");
});
show("nested", () => run("(0, eval)('3 * 3')"));
show("wrapper", () => {
	const text = new String("6 * 7");
	return [run(text) === text, run(7)];
});
show("throw", () => run("throw new TypeError('boom')"));
show("typescript", () => run("let n: number = 1"));
show("import", () => run("import x from 'y'"));
show("after BMP", () => position("'é', new Error('x')"));
show("after surrogate pair", () => position("'😀', new Error('x')"));
show("later line", () => position("'é';\\n 'ü', new Error('x')"));
`;

const MIXED_TRACE = `function outer(run) { return run(function inner() { return new Error().stack; }); }
const dynamic = (0, eval)("(function dynamic(callback) { return callback(); })");
const names = (stack) => stack.split("\\n").map((line) => /at (\\w+) /.exec(line)?.[1]).filter(Boolean);
console.log(names(outer(dynamic)).slice(0, 3).join());
console.log(names(dynamic(() => outer(dynamic))).slice(0, 4).join());
`;

const DYNAMIC_SCOPE = `globalThis.__mg = 12;
function build() {
	let __mg = 2;
	return Function("p", "return p + __mg");
}
const a = build(), b = build();
console.log(a(3), a !== b, a.prototype !== b.prototype);
globalThis.__mg = 20;
console.log(a(3), b(3));
const c = new Function("return [typeof __mg, typeof anonymous]");
delete globalThis.__mg;
console.log(...c());
`;

const DYNAMIC_CONVERSION = `const log = [];
const mark = s => ({ toString() { log.push(s); return s } });
for (let i = 0; i < 2; i++) Function(mark("x"), mark("return x"));
console.log(log.join("|"));
log.length = 0;
const stop = { toString() { log.push("stop"); throw 42 } };
try { Function(stop, mark("return 3")) } catch (e) { console.log(e, log.join("|")) }
log.length = 0;
try { new Function(mark("x"), stop) } catch (e) { console.log(e, log.join("|")) }
`;

const DYNAMIC_GRAMMAR = `function syntax(...args) {
	try { Function(...args) } catch (e) { console.log(e.name) }
}
syntax("a", "a", "'use strict'; return a");
syntax("/*", "*/ ) {");
syntax("x) { return x }/*", "*/");
console.log(Function("a", "a", "return a")(1, 2));
console.log(Function("x/*", "*/", "return x")(5));
console.log(Function("x// comment", "return x")(7));
`;

const DYNAMIC_PROTOTYPE = `function Other() {}
const proto = {};
let lookups = 0;
const target = new Proxy(Other, { get(t, key) {
	if (key === "prototype") { lookups++; return proto }
	return Reflect.get(t, key);
} });
const f = Reflect.construct(Function, ["x", "this.x = x"], target);
console.log(Object.getPrototypeOf(f) === proto, new f(4).x, lookups, f.prototype.constructor === f);
try { Reflect.construct(Function, ["("], target) } catch (e) { console.log(e.name, lookups) }
Other.prototype = 0;
console.log(Object.getPrototypeOf(Reflect.construct(Function, [], Other)) === Function.prototype);
`;

const DYNAMIC_KINDS = `const G = (function*() {}).constructor;
const A = (async function() {}).constructor;
const AG = (async function*() {}).constructor;
const g = G("x", "const a = yield x; return a");
const a = new A("x", "return (await x) + 1");
const ag = AG("x", "const a = yield await x; return await a");
const f = Function("x", "y = 4", "...rest", "return x + y + rest.length");
for (const [ctor, fn] of [[Function, f], [G, g], [A, a], [AG, ag]]) {
	console.log(fn.name, fn.length, Object.getPrototypeOf(fn) === ctor.prototype,
		Object.hasOwn(fn, "prototype"), JSON.stringify(Function.prototype.toString.call(fn)));
}
for (const fn of [g, a, ag]) {
	try { new fn() } catch (e) { console.log(e.name) }
}
for (const [ctor, name] of [[G, "yield"], [A, "await"], [AG, "yield"]]) {
	try { ctor(name, "return 1") } catch (e) { console.log(e.name) }
}
const iterator = g(9);
console.log(JSON.stringify([iterator.next(), iterator.next(10)]));
async function run() {
	console.log(await a(Promise.resolve(3)), await A("return await 8")());
	const iterator = ag(11);
	console.log(JSON.stringify([await iterator.next(), await iterator.next(Promise.resolve(12))]));
	console.log(JSON.stringify(new G("yield 13")().next()), JSON.stringify(await new AG("yield 14")().next()));
}
run().catch((e) => { console.error(e); process.exitCode = 1 });
`;

/** Replaced primordials are visible to dynamic code in tests/local/eval-replaced-globals.mjs. */
const REPLACED_GLOBALS = `const realm = globalThis;
const indirectEval = eval;
const make = Function;
const names = ["Number", "Object", "Array", "String", "Map", "Set", "Math", "Reflect", "globalThis"];
const originals = names.map((name) => realm[name]);
let result;
let constructed;
try {
	for (const name of names) realm[name] = null;
	result = indirectEval("[1 + 2, Number, Object, Array, String, Map, Set, Math, Reflect, globalThis]");
	constructed = make("return [2 + 3, Number, Object, Array, String, Map, Set, Math, Reflect, globalThis]")();
} finally {
	for (let index = 0; index < names.length; index++) realm[names[index]] = originals[index];
}
console.log(result[0], result.length, result.slice(1).every((value) => value === null));
console.log(constructed[0], constructed.length, constructed.slice(1).every((value) => value === null));
let reads = 0;
Object.defineProperty(realm, "Number", {
	configurable: true,
	get() {
		reads++;
		return 17;
	},
});
let rejected;
try {
	indirectEval("Number +");
} catch (error) {
	rejected = error instanceof SyntaxError;
}
const afterCompile = reads;
const value = indirectEval("Number + 1");
const afterRun = reads;
Object.defineProperty(realm, "Number", { configurable: true, writable: true, value: originals[0] });
console.log(rejected, afterCompile, value, afterRun);
`;

const IMPORT_SOURCE = `export let counter = 1;
export function setCounter(value) {
	counter = value;
}
export default function receiver() {
	return this;
}
`;
const IMPORT_BARREL = `export { counter as current, setCounter } from "./source.mjs";
export { default } from "./source.mjs";
`;
const LIVE_IMPORTS = `import receiver, { setCounter } from "./barrel.mjs";
import { pending as unfinished } from "./main.js";
import * as source from "./source.mjs";

function observe(fn) {
	try {
		return fn();
	} catch (error) {
		return error.name;
	}
}

const results = [];
results.push(observe(() => eval("0")));
results.push(observe(() => eval("typeof unfinished")));
results.push(observe(() => eval('eval("typeof unfinished")')));
export let pending = 7;
results.push(observe(() => eval("unfinished")));
results.push(observe(() => eval("[counter, setCounter(3), counter]")));
const reader = observe(() => eval("() => counter"));
import { current as counter } from "./barrel.mjs";
results.push(observe(() => reader()));
setCounter(9);
results.push(observe(() => reader()));
results.push(observe(() => eval("receiver() === undefined")));
results.push(observe(() => eval("counter = 8")));
results.push(observe(() => eval("counter++")));
results.push(observe(() => eval("({ counter } = { counter: 8 })")));
results.push(observe(() => eval("source.counter")));
{
	const counter = 42;
	results.push(observe(() => eval("counter")));
}
function first(value) {
	return eval("arguments[0]");
}
results.push(observe(() => first(11)));
results.push(observe(() => eval("eval('counter')")));
const nestedReader = observe(() => eval("eval('() => counter')"));
setCounter(13);
results.push(observe(() => nestedReader()));
results.push(observe(() => eval("eval('receiver() === undefined')")));
results.push(observe(() => eval("eval('counter = 8')")));
results.push(observe(() => eval("eval('source.counter')")));
console.log(JSON.stringify(results));
`;
const IMPORT_VARIANTS = `import receiver, { current as counter, setCounter } from "./barrel.mjs";
import { counter as alias } from "./star.mjs";
import { pending as unfinished } from "./main.js";
import * as source from "./source.mjs";

function observe(fn) {
	try {
		return fn();
	} catch (error) {
		return error.name;
	}
}

const tdz = [
	observe(() => eval("unfinished")),
	observe(() => eval("unfinished = 1")),
	observe(() => eval("++unfinished")),
	eval("typeof unbound"),
];
export const pending = 7;

const initial = eval("alias");
const barrel = [eval("[alias, setCounter(5), alias]"), initial];
let sideEffects = 0;
const assignment = [
	observe(() => eval("[counter] = [++sideEffects]")),
	sideEffects,
	eval("counter ||= 99"),
	observe(() => eval("source = null")),
];
const namespace = eval("source");
const { counter: snapshot } = namespace;
setCounter(8);
const property = [namespace["counter"], snapshot];
const call = [eval("(receiver)() === undefined"), eval("source.default() === source")];
function shadow(counter) {
	return eval("++counter");
}
const lexical = [shadow(20), eval("counter")];
const indirect = eval;
const nested = [eval("eval('setCounter(10); alias')"), eval("indirect('typeof alias')")];
const live = eval("function read() { return alias }; read");
const saved = eval("const current = alias; () => current");
setCounter(12);
const escaping = [live(), saved()];
console.log(JSON.stringify({ barrel, tdz, assignment, property, call, lexical, nested, escaping }));
`;

afterAll(removeProjects);

/** Collects at every allocation, also in the compiler, where `STRESS_ENV` spaces collections out. */
const EVERY_ALLOCATION = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };

/**
 * Runs `target` with no `PATH` and an empty temporary directory, so a compiler
 * process or a source file written for one would fail or remain visible.
 */
function runIsolated(
	target: Project,
	args: ReadonlyArray<string> = [],
	environment: NodeJS.ProcessEnv = {},
) {
	const temporary = path.join(scratchRoot(), "tmp");
	mkdirSync(temporary);
	const result = spawnSync(target.output, args, {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: "",
			TMPDIR: temporary,
			...environment,
		},
	});
	return { ...result, temporaryFiles: readdirSync(temporary) };
}

function node(target: Project, args: ReadonlyArray<string> = []): string {
	const reference = spawnSync(process.execPath, [target.graph.entry, ...args], {
		encoding: "utf8",
	});
	expect(reference.status, reference.stderr).toBe(0);
	return reference.stdout;
}

describe.skipIf(!buildsEvalFixtures())(
	"eval through the runtime compiler component",
	() => {
		const packs = {} as Record<PrimordialPolicy, string>;
		let caseOne: Project | undefined;
		const buildCaseOne = () => (caseOne ??= evalProgram(packs.locked, "locked", CASE_1));
		beforeAll(() => {
			for (const primordials of ["locked", "mutable"] as const)
				packs[primordials] = prepareHostEvalPack(primordials);
		}, 30 * 60_000);

		test("case 1 compiles text it builds after launch, in process and without temporary sources", () => {
			const target = buildCaseOne();
			const run = runIsolated(target, CASE_1_ARGS);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("42 true\ntrue\n");
			expect(run.stdout).toBe(node(target, CASE_1_ARGS));
			expect(run.temporaryFiles).toEqual([]);
		}, 120_000);

		test.each([
			[
				"case 8 creates fresh functions that observe the constructor global",
				DYNAMIC_SCOPE,
				"15 true true\n23 23\nundefined undefined\n",
			],
			[
				"case 9 converts parameters before the body, even for repeated source",
				DYNAMIC_CONVERSION,
				"x|return x|x|return x\n42 stop\n42 x|stop\n",
			],
			[
				"checks the parameter list and body separately and jointly",
				DYNAMIC_GRAMMAR,
				"SyntaxError\nSyntaxError\nSyntaxError\n2\n5\n7\n",
			],
			[
				"gets the prototype from newTarget once, after syntax checks",
				DYNAMIC_PROTOTYPE,
				"true 4 1 true\nSyntaxError 1\ntrue\n",
			],
			[
				"creates ordinary, generator and async functions with their source and call contracts",
				DYNAMIC_KINDS,
				undefined,
			],
		] as const)(
			"%s",
			async (_label, source, expected) => {
				const target = await evalScript(packs.locked, source);
				const run = runIsolated(target);
				expect(run.status, run.stderr).toBe(0);
				if (expected !== undefined) expect(run.stdout).toBe(expected);
				expect(run.stdout).toBe(nodeScript(target));
				expect(run.temporaryFiles).toEqual([]);
			},
			120_000,
		);

		test("util.types identifies a dynamically compiled async function", () => {
			const target = evalProgram(
				packs.locked,
				"locked",
				`import { types } from "node:util";
console.log(types.isAsyncFunction((0, eval)("(async () => {})")));
`,
			);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test("util.inspect identifies a dynamically compiled class", () => {
			const target = evalProgram(
				packs.locked,
				"locked",
				`import { inspect } from "node:util";
console.log(inspect((0, eval)("(class A {})")));
`,
			);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test("util.inspect identifies a dynamically compiled generator", () => {
			const target = evalProgram(
				packs.locked,
				"locked",
				`import { inspect } from "node:util";
console.log(inspect((0, eval)("(function* steps() {})")));
`,
			);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test.each([{ precise: false }, { precise: true }])(
			"retains a dynamic function and its source across collection (precise roots = $precise)",
			({ precise }) => {
				const source = `const f = Function("x", "return x + 1");
console.log(f(8), JSON.stringify(f.toString()));`;
				const target = evalProgram(packs.locked, "locked", source, precise);
				const run = runIsolated(target, [], EVERY_ALLOCATION);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(node(target));
			},
			600_000,
		);

		test("the compiler and the code it emits survive a collection at every allocation", () => {
			const target = buildCaseOne();
			const run = runIsolated(target, CASE_1_ARGS, EVERY_ALLOCATION);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("42 true\ntrue\n");
		}, 600_000);

		test("case 5 keeps sloppy declarations in the activation and isolates strict vars", async () => {
			const target = await evalScript(packs.locked, SLOPPY_DECLARATIONS);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe('[[4,"undefined"],"undefined"]\n');
			expect(run.stdout).toBe(nodeScript(target));
		});

		test.each(["strict module", "sloppy Script"])(
			"direct eval nested in %s eval code reaches every enclosing declaration",
			async (goal) => {
				const module = goal === "strict module";
				const target = module
					? evalProgram(packs.locked, "locked", NESTED_EVAL)
					: await evalScript(packs.locked, NESTED_EVAL);
				const run = runIsolated(target);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(module ? node(target) : nodeScript(target));
			},
			120_000,
		);

		test("an incremental Script build updates eval's inherited strictness", async () => {
			const source = `function run() {
	eval("var local = 1");
	return typeof local;
}
console.log(run());
`;
			const strictSource = `"use strict";\n${source}`;
			const target = sourceProject({ "main.js": strictSource });
			await buildEvalScript(target, packs.locked, "full");
			const strict = runIsolated(target);
			expect(strict.status, strict.stderr).toBe(0);
			expect(strict.stdout).toBe(nodeScript(target));

			writeFileSync(target.graph.entry, `${strictSource}// unrelated edit\n`);
			const control = new Trace();
			await buildEvalScript(target, packs.locked, "full", control);
			expect(control.families).toContainEqual(
				expect.objectContaining({
					id: `${SCRIPT_MODULE_PREFIX}main.js#run`,
					action: "reused-record",
				}),
			);

			writeFileSync(target.graph.entry, source);
			await buildEvalScript(target, packs.locked, "full");
			const sloppy = runIsolated(target);
			expect(sloppy.status, sloppy.stderr).toBe(0);
			expect(sloppy.stdout).toBe(nodeScript(target));
		}, 120_000);

		test.each(["var caught = 2;", "var [caught] = [2];"])(
			"initializes the catch parameter for %s in ordinary and dynamic functions",
			async (declaration) => {
				const body = `let inside;
try { throw 1; } catch (caught) {
	${declaration}
	inside = caught;
}
return [inside, String(caught)];
`;
				const target = await evalScript(
					packs.locked,
					`
function ordinary() { ${body} }
console.log(JSON.stringify(ordinary()));
console.log(JSON.stringify(Function(${JSON.stringify(body)})()));
`,
				);
				const run = runIsolated(target);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(nodeScript(target));
			},
			120_000,
		);

		test("instantiates declarations before execution and retains deletable bindings", async () => {
			const target = await evalScript(packs.locked, DECLARATION_RECORD);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(nodeScript(target));
		});

		test("case 6 uses the live home object, private names, and derived receiver", async () => {
			const target = await evalScript(packs.locked, CLASS_EVAL);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(
				"true 7\n9 10\nobject.#method() 4 TypeError\nobject.#accessor 6 TypeError\nobject.#accessor = 1 1 TypeError\nobject.#method = 1 TypeError TypeError\n#method in object true false\nearly\n9\n3\nSyntaxError\nSyntaxError\nSyntaxError\n",
			);
			expect(run.stdout).toBe(nodeScript(target));
		});

		test.each([
			["live module imports", LIVE_IMPORTS],
			["import access alongside local and indirect references", IMPORT_VARIANTS],
		])(
			"direct eval preserves %s",
			(_, source) => {
				const target = buildEvalProject(
					sourceProject({
						"main.js": source,
						"barrel.mjs": IMPORT_BARREL,
						"source.mjs": IMPORT_SOURCE,
						"star.mjs": `export * from "./source.mjs";`,
					}),
					packs.locked,
					"locked",
				);
				const run = runIsolated(target);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(node(target));
			},
			120_000,
		);

		test("only an identifier reference to eval uses the caller's bindings", () => {
			const target = evalProgram(packs.locked, "locked", DIRECT);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("8 8\n[2,2,8,8]\n");
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test("the saved eval callee controls dispatch even when an argument replaces it", async () => {
			const target = await evalScript(packs.locked, RUNTIME_IDENTITY);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe('5 ordinary-x\n[7,7,"replacement-x"]\n');
			expect(run.stdout).toBe(nodeScript(target));
		}, 120_000);

		test.each([{ precise: false }, { precise: true }])(
			"escaping eval closures retain distinct cells across collection (precise roots = $precise)",
			({ precise }) => {
				const target = evalProgram(packs.locked, "locked", ESCAPING, precise);
				const run = runIsolated(target, [], STRESS_ENV);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe("3 10 4 4\n");
				expect(run.stdout).toBe(node(target));
			},
			600_000,
		);

		test.each([
			[
				"strict eval keeps independent vars and hoisted closures",
				STRICT_DECLARATIONS,
				"6 42 7 6 undefined\n4 1 undefined\n4 undefined\nReferenceError\nTypeError\nSyntaxError\n12\n",
			],
			[
				"repeated eval runs, and syntax errors have no preceding effects",
				EVAL_EFFECTS,
				"SyntaxError 3\n5\n1 5\nSyntaxError 5\n",
			],
			[
				"direct eval inherits the caller's receiver and function context",
				CALLER_CONTEXT,
				"[11,4,true]\n[7,2,false]\ntrue true\nReferenceError\ntrue\n[true,null,8] true\nSyntaxError\nSyntaxError\n",
			],
		])(
			"%s",
			async (_, source, stdout) => {
				const target = await evalScript(packs.locked, source);
				const run = runIsolated(target);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(stdout);
				expect(run.stdout).toBe(nodeScript(target));
			},
			120_000,
		);

		test.each(["", '"use strict";\n'])(
			"direct eval inherits CommonJS arguments with %j directive",
			(directive) => {
				const source = `${directive}const path = require("node:path");
exports.marker = path.basename("root/example.js");
console.log(eval("this.marker"), eval("arguments[0]") === exports,
	eval("arguments[1]") === require, eval("arguments[2]") === module,
	eval("new.target"));
`;
				const target = evalProgram(packs.locked, "locked", source, false, "main.cjs");
				const run = runIsolated(target);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe("example.js true true true undefined\n");
				expect(run.stdout).toBe(node(target));
			},
			120_000,
		);

		test("eval code completes, declares, throws and locates like Node's indirect eval", () => {
			const target = evalProgram(packs.locked, "locked", SEMANTICS);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test("a stack trace holds the frames of compiled and runtime functions in call order", () => {
			const target = evalProgram(packs.locked, "locked", MIXED_TRACE);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("inner,dynamic,outer\ninner,dynamic,outer,dynamic\n");
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test.each([
			["break", `do { try { 39 } finally { break; } } while (false)`],
			["labeled break", `a: { 1; try { 2 } finally { break a; } }`],
			["break with a value", `a: { try { 39 } finally { 7; break a; } }`],
			["continue", `var i = 0; do { try { 39 } finally { continue; } } while (i++ < 1)`],
		])(
			"eval uses the completion value of %s from finally",
			(_kind, source) => {
				const target = evalProgram(
					packs.locked,
					"locked",
					`
console.log((0, eval)(${JSON.stringify(source)}));
`,
				);
				const run = runIsolated(target);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(node(target));
			},
			120_000,
		);

		test("eval preserves the enclosing completion value across a class static block", () => {
			const target = evalProgram(
				packs.locked,
				"locked",
				`
console.log(eval("1; class C { static { 2 } }"));
console.log(eval("class C { static { 2 } }"));
console.log(eval("7; class C { static { if (0) {} } }"));
console.log(eval("7; let q = class { static { 2 } };"));
`,
			);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test("eval code reads replaced globals, and a global getter runs only while it executes", () => {
			const target = evalProgram(packs.mutable, "mutable", REPLACED_GLOBALS);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("3 10 true\n5 10 true\ntrue 0 18 1\n");
			expect(run.stdout).toBe(node(target));
		}, 120_000);
	},
);
