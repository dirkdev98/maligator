import { describe, test } from "vitest";
import { buildsNative } from "../poc/support.ts";
import {
	agreeWithNodeInBothRootModes,
	setupAllocationTests,
} from "./allocation-testing.ts";

setupAllocationTests();

/** Programs whose functions run in the ones that call them, each shown on a line of its own. */
const program = (cases: Readonly<Record<string, string>>, imports = "") => `${imports}
const input = +process.argv[2]
const frames = (error) => String(error.stack).split("\\n").slice(1)
  .map((line) => /at (?:new )?(?:\\w+\\.)?(#?\\w+) \\(.*\\/(\\w+\\.js:\\d+):\\d+\\)$/.exec(line)).filter(Boolean)
  .map(([, name, line]) => name + ":" + line)
const show = (name, run) => {
  let result
  try { result = run() } catch (error) { result = ["thrown", error instanceof Error ? [error.name, error.message] : error] }
  console.log(name, result)
}
${Object.entries(cases)
	.map(([name, source]) => `show(${JSON.stringify(name)}, () => {\n${source}\n})`)
	.join("\n")}
`;

const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1", MAL_GC_AT_EXIT: "1" };
const agrees =
	(
		cases: Readonly<Record<string, string>>,
		others: Readonly<Record<string, string>> = {},
	) =>
	() =>
		agreeWithNodeInBothRootModes(
			{
				"main.js": program(
					cases,
					"other.js" in others ? 'import { Made, mid } from "./other.js"' : "",
				),
				...others,
			},
			[["7"], ["abc"]],
			[["7"]],
			stress,
		);

describe.skipIf(!buildsNative)("a function that runs in the one that calls it", () => {
	test(
		"reads what it captures as its own call would",
		agrees({
			"the variable of its own round": `
	const make = () => { const all = []; for (let i = 0; i < 3; i++) { const own = () => i * input; all.push(() => own()) } return all }
	return make().map((each) => each())`,
			"a variable that changes between two calls": `
	let n = 0
	const more = () => { n += input }, now = () => n
	more()
	const before = now()
	more()
	return [before, now()]`,
			"a variable written after it was made": `
	let x = 1
	const read = () => x
	return read() + (x = input, read())`,
			"a constant that has no value yet": `
	const early = read()
	const later = input
	function read() { return later }
	return early`,
			"a constant that has no value yet, from another function": `
	const read = () => later
	const outer = () => read()
	const seen = []
	try { seen.push(outer()) } catch (error) { seen.push(error.name) }
	const later = { input }
	seen.push(outer())
	return seen`,
			"a function that is assigned later": `
	const call = () => assigned()
	const seen = []
	try { seen.push(call()) } catch (error) { seen.push(error.name) }
	var assigned = () => input
	seen.push(call())
	return seen`,
			"a variable that a function it calls writes": `
	let held = "first"
	const change = () => { held = { input } }
	const read = (run) => { const before = held; run(); return [before, held] }
	const outer = (run) => read(run)
	return [outer(change), outer(() => {})]`,
			"variables of two calls of the maker": `
	const maker = (x) => { const own = () => x; return { get: () => own() + 1, set: (value) => { x = value } } }
	const a = maker(input), b = maker(9)
	a.set(4)
	return [a.get(), b.get()]`,
			"a variable with the name of one that its caller has": `
	const k = input
	const g = () => k
	{ const k = 2; const h = () => g() + k; return h() }`,
			"its own name": `
	const outer = () => { const g = function h() { return h }; return g() === g() }
	return outer()`,
			"a parameter that it assigns": `
	const next = (value) => { value++; return value }
	const x = input
	return [next(x), next(x), x]`,
			"an argument that isn't passed and one too many": `
	const pair = (a, b) => [a, b]
	return [pair(), pair(input), pair(1, input, show)]`,
		}),
		5 * 60_000,
	);

	test(
		"throws to the handlers that its own call would",
		agrees({
			"a handler of its caller with the values at the call": `
	const f = (k) => { const g = () => { try { k() } catch (e) { throw e + 1 } }; let n = 1; try { k(0); n = 2; g() } catch (e) { return n + e } }
	return [f(() => { throw 4 }), f((x) => { if (x !== 0) throw 4 }), f(() => {})]`,
			"a throw that closes the iterator of its caller": `
	const seen = []
	function* values() { try { yield 1; yield 2 } finally { seen.push("closed") } }
	const fail = (value) => { if (value === 1) throw seen }
	try { for (const value of values()) fail(value) } catch (error) { seen.push(error === seen) }
	return seen`,
			"a finally block around it that returns": `
	const fail = () => { throw input }
	const outer = () => { try { return fail() } finally { return "finally" } }
	return outer()`,
			"a call of something that can't be called": `
	const run = (callee) => callee(input)
	const seen = []
	try { seen.push(run((x) => x)); seen.push(run(undefined)) } catch (error) { seen.push(error.name) }
	return seen`,
			"its own handler and then that of its caller": `
	const inner = (k) => { try { return k() } catch (error) { if (error === input) return "inner"; throw [error] } }
	const outer = (k) => { try { return inner(k) } catch (error) { return ["outer", error] } }
	return [outer(() => { throw input }), outer(() => { throw 1 }), outer(() => 2)]`,
			"its own handler that throws again in a loop": `
	const g = (x) => { try { if (x) throw x; return 0 } catch (e) { throw e + 1 } }
	let s = 0
	for (const x of [0, 1, 2]) { try { s += g(x) } catch (e) { s += e } }
	return s`,
			"the name of what it can't call": `
	const outer = (o) => { const inner = () => o.run(); return inner() }
	try { return outer({}) } catch (error) { return [error.message, frames(error).slice(0, 2)] }`,
			"a stack through two calls of one function": `
	const outer = (o) => {
		const get = (x) => x.a.b
		get({ a: {} })
		return get(o)
	}
	try { return outer({}) } catch (error) { return frames(error).slice(0, 2) }`,
			"a stack that names it, its caller and theirs": `
	const inner = (value) => { throw new Error("failed " + value) }
	const wrapper = (value) => {
		if (value === 0) return 0
		return inner(value)
	}
	function caller(value) {
		return wrapper(value) + 1
	}
	try { caller(1) } catch (error) { return [error.message, frames(error)] }`,
			"stacks of two calls of one function": `
	const fail = () => { throw new Error("two") }
	const attempt = (which) => {
		try {
			if (which) return fail()
			fail()
		} catch (error) { return frames(error).slice(0, 2) }
	}
	return [attempt(true), attempt(false)]`,
		}),
		5 * 60_000,
	);

	test(
		"has its frames in a trace of another module",
		agrees(
			{
				"in a loop": `
	const seen = []
	for (const o of [{ a: { b: 1 } }, {}, { a: {} }]) {
		try { seen.push(mid(o)) } catch (error) { seen.push(error.message, frames(error).slice(0, 4)) }
	}
	return seen`,
				"of a constructor": `
	const seen = []
	for (const o of [{ a: 1 }, null]) {
		try { seen.push(new Made(o).value) } catch (error) { seen.push(error.message, frames(error).slice(0, 4)) }
	}
	return seen`,
			},
			{
				"other.js": `export function mid(o) {
	const leaf = () => o.a.b
	const wrapper = () => {
		return leaf()
	}
	return wrapper()
}
export function Made(o) {
	const read = () => o.a
	this.value = read()
}
`,
			},
		),
		5 * 60_000,
	);

	test(
		"keeps the checks and identities of a class and its functions",
		agrees({
			"a private method on an object of another class": `
	class C { #x = input; #m() { return this.#x } static f(o) { return o.#m() } }
	const seen = [C.f(new C())]
	try { C.f({}) } catch (error) { seen.push(error.name) }
	return seen`,
			"a private field that a call changes": `
	class C { #v; constructor(v) { this.#v = v } read(f) { const a = this.#v; f(this); return a === this.#v } set(v) { this.#v = v } }
	return [new C(1).read((o) => o.set(2)), new C(1).read(() => {})]`,
			"a private field that a constructor changes in another object": `
	class C { #x = 0; constructor(o) { if (o) o.#x++ } read() { const a = this.#x; new C(this); return this.#x - a } }
	return new C().read()`,
			"private methods of two classes from one place": `
	const make = (x) => new (class { y = 1; #m() { return this.y + x } run() { return this.#m() } })()
	return make(2).run() + make(9).run()`,
			"private accessors": `
	class C { #n = input; get #twice() { return this.#n * 2 } set #twice(v) { this.#n = v } run() { const a = this.#twice; this.#twice = 5; return [a, this.#twice] } }
	return new C().run()`,
			"a function with a property": `
	const g = () => 1
	g.tag = input
	return g() + g.tag`,
			"a method whose object overrides the array method": `
	let n = 0
	const xs = [1, 2]
	xs.forEach = function (f) { f(10); f(input) }
	xs.forEach((x) => { n += x })
	return n`,
			"a receiver that a plain call doesn't have": `
	const own = function () { return this }
	const outer = function () { return [own(), own.call(input) === undefined] }
	return outer.call({ a: 1 })`,
			"a receiver and arguments that only a call has": `
	class C { n = 2; #m() { return this.n * Array.from(arguments).length } run() { return this.#m(0, 0) } }
	return new C().run()`,
			"a generator that a call makes": `
	const outer = () => { function* g() { yield 1 } return [Object.getPrototypeOf(g()) === g.prototype, [...g()]] }
	return outer()`,
			"recursion through two functions": `
	const even = (n) => n === 0 ? true : odd(n - 1), odd = (n) => n === 0 ? false : even(n - 1)
	return [even(10), odd(10), even(7)]`,
			"functions that run each other's bodies": `
	const add = (a, b) => a + b
	const twice = (a) => add(a, a)
	const four = (a) => twice(twice(a))
	let sum = 0
	for (let i = 0; i < 5; i++) sum += four(i) + add(i, input)
	return sum`,
			"a function that makes an object per call": `
	const box = (value) => ({ value })
	const a = box(input), b = box(input)
	a.value = 0
	return [a, b, a === b]`,
			"a loop in it": `
	const total = (list) => { let sum = 0; for (const each of list) sum += each; return sum }
	return total([1, 2, input])`,
			"a switch that leaves it early": `
	const name = (value) => { switch (value) { case 1: return "one"; case input: return "input"; default: return "other" } }
	return [name(1), name(input), name(-1)]`,
		}),
		5 * 60_000,
	);
});
