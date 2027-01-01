import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, test } from "vitest";
import { buildsNative } from "../poc/support.ts";
import {
	agreeWithNode,
	agreeWithNodeInBothRootModes,
	setupAllocationTests,
} from "./allocation-testing.ts";
import { ENDS_WITH_REQUESTS, EVERY_SITE_MISSES, MIXED_RATES } from "./exit-programs.ts";
import { repositoryRoot } from "./program.ts";

setupAllocationTests();

describe.skipIf(!buildsNative)("exits of compiled code", () => {
	/**
	 * Every helper that can collect does, before its work, and what was freed is poisoned.
	 * A run that ends with other root or frame stacks than it began with is aborted.
	 */
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1", MAL_GC_AT_EXIT: "1" };

	describe("reads that leave for the runtime only when they miss", () => {
		const everywhere = async (files: string | Record<string, string>) => {
			await agreeWithNodeInBothRootModes(files, [["7"], ["abc"]], [["7"]], stress);
		};

		test("a generator that destructures nothing throws the error for it", async () => {
			await everywhere(`
const n = +process.argv[2]
function* read(given, rounds) {
  for (let i = 0; i < rounds; i++) yield i
  const { x: first, y: second } = given ? {} : null
  return [first, second, other(given)]
}
const other = (given) => given
for (const given of [n, 0])
  for (const rounds of [0, 2])
    try { console.log([...read(given, rounds)]) } catch (error) { console.log(error.name) }`);
		});

		test("an empty binding throws inside and outside a handler, with every live value kept", async () => {
			await everywhere(`
const n = +process.argv[2]
const text = "live " + n
function read(which) {
  const own = { text: text + which }, size = n * 1.5
  try { return which ? [later, own] : [other(), own] } catch (error) { return [error.name, error.message, own, size] }
}
function other() { return kind + later }
function bare(a, b) { const kept = [a, b]; later; return kept }
console.log(read(0), read(1))
try { bare({ a: n }, [n]) } catch (error) { console.log(error.message, /at (\\w+)/.exec(error.stack)[1]) }
let kind = "kind", later = { value: n }
console.log(read(0), read(1), bare({ a: n }, [n]))
later = undefined
console.log(read(0), read(1))`);
		});

		test("modules in a cycle see each other's writes, empty bindings and hoisted variables", async () => {
			await everywhere({
				"main.js": `import { step, seen } from "./other.js"
export let count = 10
export var hoisted = "set"
export function up() { return ++count }
for (let i = 0; i < 3; i++) console.log(step(i), count)
count = { now: "an object" }
console.log(step(9), seen)`,
				"other.js": `import { count, hoisted, up } from "./main.js"
export const seen = []
const attempt = () => { try { return count } catch (error) { return error.message } }
seen.push(attempt(), hoisted)
export function step(by) {
  const before = count
  if (typeof before === "number") up()
  seen.push(attempt(), hoisted)
  return [before, count, by]
}`,
			});
		});

		test("private fields of objects that outgrew their cell, functions, arrays and proxies", async () => {
			await everywhere(`
const n = +process.argv[2]
class Base { constructor(target) { return target } }
class Mark extends Base {
  #mark = { n }
  #count = 0
  static #total = [0]
  static read(from) { from.#count++; this.#total[0]++; return [from.#mark, from.#count, this.#total] }
  static swap(from, value) { const before = from.#mark; from.#mark = value; return before }
}
const large = {}
for (let i = 0; i < 40; i++) large["key" + i] = i
const late = {}
const removed = { a: 1, b: 2, c: 3 }
const targets = [{}, large, late, removed, function named() {}, [1, 2], new Map(), new Proxy({}, {}), Object.freeze({ x: 1 })]
for (const target of targets) if (Object.isExtensible(target)) new Mark(target)
for (let i = 0; i < 40; i++) late["key" + i] = i
delete removed.a
removed.d = 4
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
for (let round = 0; round < 3; round++)
  for (const target of targets) console.log(attempt(() => JSON.stringify(Mark.read(target))), attempt(() => Mark.swap(target, [round])))
for (const target of [null, undefined, n, "text", Symbol.iterator, Object.create(large)]) console.log(attempt(() => Mark.read(target)))`);
		});

		test("fields of objects that don't have them in their cell, at sites that share the search", async () => {
			await everywhere(`
const n = +process.argv[2]
const late = {}
for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]) late[name] = name + n
const withFields = (object) => Object.assign(object, { a: n, b: "b", c: n / 2, d: null, e: [n] })
class Late { a = 1; add() { this.b = 2; this.c = 3; this.d = 4; this.e = 5; this.f = 6; this.g = 7; return this } }
const observed = { get a() { return "a" + n }, set a(value) { log.push(value) }, b: 1, c: 2, d: 3, e: 4 }
const log = []
const receivers = [late, withFields(function named() {}), withFields(class {}), withFields(() => 1), new Late().add(), withFields([1, 2]), withFields(new Map()), withFields(new Error("text")), withFields(new Uint8Array(2)), new Proxy(withFields({}), {}), observed, Object.freeze(withFields({})), Object.create(late), "text", n]
const read = (object) => [object.a, object.b, object.c, object.d, object.e]
const write = (object, value) => { object.a = value; object.b = object.a; object.c = value; object.d = object.c; object.e = value; object.f = value }
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
for (let round = 0; round < 3; round++)
  for (const receiver of receivers) {
    console.log(JSON.stringify(read(receiver)))
    console.log(attempt(() => write(receiver, round)), JSON.stringify(read(receiver)))
  }
console.log(attempt(() => read(null)), log)`);
		});

		test("elements at keys that are no index, at sites that share their miss", async () => {
			await everywhere(`
const n = +process.argv[2]
const kinds = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array]
const views = kinds.map((Kind) => Kind.from({ length: 4 }, (_, at) => Kind === BigInt64Array ? BigInt(at - 2) : (at - 2) * 1.5))
const named = [1, 2]; named[-1] = "below"
const receivers = [...views, new Uint8Array(0), [n, "one", , 3], named, { 0: "zero", "-1": "minus" }, "text", (function () { return arguments })(5, 6), new Proxy([7, 8], {})]
const integers = (from, at) => [from[at | 0], from[(at | 0) - 1], from[(at | 0) + 1], from[at], from[-at | 0]]
const values = (from, at) => { const key = at; return [from[key], from[key], from[key], from[key]] }
const store = (into, at, value) => { into[at | 0] = value; into[at] = value; into[(at | 0) - 4] = value }
const show = (list) => list.map((value) => typeof value === "bigint" ? value + "n" : Object.is(value, -0) ? "-0" : String(value)).join()
for (const receiver of receivers) {
  for (const at of [0, 1, 3, 4, -1, -2147483648, 2147483647, 4294967295, 1.5, -0, NaN, n]) console.log(show(integers(receiver, at)), show(values(receiver, at)))
  for (const key of ["0", "-1", "length", undefined]) console.log(show(values(receiver, key)).slice(0, 40))
}
for (const receiver of receivers.slice(0, 13)) {
  const value = receiver instanceof BigInt64Array ? 9n : 9
  for (const at of [1, -1, -2147483648, 8]) store(receiver, at, value)
  console.log(Object.keys(receiver).join(), show(Object.values(receiver)))
}`);
		});

		test("named reads that share their miss keep their own position, handler and live values", async () => {
			await everywhere(`
const n = +process.argv[2]
const log = []
const at = (depth) => /:(\\d+:\\d+)\\)?$/.exec(new Error().stack.split("\\n")[depth])[1]
const note = (name, value) => { log.push(name + "@" + at(4)); return value }
class Row {
  constructor(depth) { this.depth = depth }
  get first() { return note("first", { n }) }
  get second() { return note("second", this.depth > 0 ? read(new Row(this.depth - 1), n * 0.5).length : n / 3) }
  get third() { return note("third", "text " + this.depth) }
  get bad() { note("bad"); throw new RangeError("bad " + this.depth) }
}
function read(row, factor) {
  const first = row.first; const scaled = n * factor
  const second = row.second, third = row.third
  return [first, scaled, second, third, row.depth, row.missing, row.third, factor]
}
function guarded(row, factor) {
  let got = "nothing"; const scaled = n * factor
  try { got = row.first; got = row.second; got = [row.third, row.bad]; got = row.depth } catch (error) { return [got, error.message, scaled, row.third] }
  finally { log.push(row.missing, row.depth) }
}
function thrown(row, factor) { const all = [row.first, n * factor, row.second, row.third]; return [all, row.bad, row.depth] }
function* steps(row) { const own = [n]; yield row.first; yield [row.second, own]; try { yield row.bad } catch (error) { yield error.message } yield [row.third, row.depth, own] }
console.log(JSON.stringify([read(new Row(2), 1.5), guarded(new Row(1), 2.5), [...steps(new Row(1))]]))
try { thrown(new Row(0), 3.5) } catch (error) { console.log(error.message, /at (\\w+).*:(\\d+:\\d+)/.exec(error.stack.split("\\n")[2]).slice(1).join(" ")) }
const shapes = [new Row(0), { first: 1, second: 2, third: 3, depth: 4 }, { depth: 4, third: 3, second: 2, first: 1 }, "text", n, [1], new Proxy({}, { get: (_, key) => String(key) }), Object.create({ third: "inherited" }), null]
for (let round = 0; round < 3; round++) for (const shape of shapes) {
  try { console.log(JSON.stringify(read(shape, round))) } catch (error) { console.log(error.name, /at (\\w+).*:(\\d+:\\d+)/.exec(error.stack.split("\\n")[1]).slice(1).join(" ")) }
}
console.log(log.join(" "))`);
		});

		test("strings read for the first time in any order, in loops, handlers and resumed code", async () => {
			await everywhere(`
const n = +process.argv[2]
function pick(which, scale) {
  const kept = scale * 1.5
  switch (which) {
    case 0: return ["zero", kept]
    case 1: return ["one" + kept, "zero"]
    case 2: try { throw "two" } catch (caught) { return [caught, "after two", kept] }
    case 3: return { three: "three", other: "one" }
    case 4: return "\\u{1f600} caf\\u00e9" + kept + ""
    default: return ["else", "zero", which]
  }
}
for (const which of [4, 2, 9, 0, 3, 1, 0, 2, 4]) console.log(JSON.stringify(pick(which, n)))
async function later(flag) { const own = [n]; const a = "before"; await null; return [a, flag ? "yes" : "no", "after", own] }
Promise.all([later(false), later(true)]).then((all) => console.log(JSON.stringify(all)))`);
		});

		test("empty closure bindings throw at their own position, inside and outside a handler", async () => {
			await everywhere(`
const n = +process.argv[2]
// An assignment is compared by its line: V8 points at the operator, this compiler at the name.
const where = (error) => error.name + " " + error.message + " " + /at (assign.*:\\d+(?=:)|(\\w+).*:(\\d+:\\d+))/.exec(error.stack.split("\\n")[1]).slice(1).map((part) => part?.replace(/ .*:/, " ")).join(" ")
const attempt = (run, ...args) => { try { return JSON.stringify(run(...args)) } catch (error) { return where(error) } }
for (let round = 0; round < 2; round++) {
  const read = function read(which, scale) {
    const own = { text: "own " + which }, size = scale * 1.5
    switch (which) {
      case 0: return [a, own, size]
      case 1: return [own, b, size]
      case 2: return [size, own, c]
      case 3: return [d + 1, own]
      case 4: return [own, a, b, c, d, e]
      default: return [size, a]
    }
  }
  const assign = function assign(which, scale) {
    const own = { text: "own " + which }, size = scale * 1.5
    if (which === 0) { e = own; return [e, size] }
    if (which === 1) { a = own; return [a, size] }
    try { b = own; d = size; e = own; return [b, size] } catch (error) { return [own, size, where(error)] }
  }
  const guarded = function guarded(which, scale) {
    let got = [scale * 2.5]; const own = { text: "own " + which }
    try { got = [got, a]; got = [got, b]; got = [got, c, d, e] } catch (error) { return [got, own, where(error)] }
    finally { try { d } catch (error) { got.push(where(error)) } }
    return got
  }
  const all = () => { for (let which = 0; which < 6; which++) console.log(which, attempt(read, which, n), attempt(assign, which % 3, n)); console.log(attempt(guarded, round, n)) }
  all()
  let a = { round }; all()
  let b = [n, round], c = "c" + n; all()
  let d = n * 0.5; const e = null; all()
}`);
		});

		test("a class whose instances have more private fields than a shape holds", async () => {
			const names = Array.from({ length: 150 }, (_, at) => `#f${at}`);
			await everywhere(`
const n = +process.argv[2]
class Wide {
  ${names.map((name, at) => `${name} = n + ${at};`).join(" ")}
  sum() { let sum = 0; ${names.map((name) => `sum += this.${name};`).join(" ")} return sum }
  turn() { ${names.map((name, at) => `this.${name} = [this.${names[(at + 1) % names.length]}];`).join(" ")} return JSON.stringify([this.#f0, this.#f149, this.#f77]).length }
}
const wide = [new Wide(), new Wide()]
console.log(wide.map((each) => each.sum()), wide[0].turn(), wide[1].sum(), attempt(() => wide[0].sum.call({})))
function attempt(run) { try { return run() } catch (error) { return error.name } }`);
		});
	});

	describe("collections that every kind of exit runs into", () => {
		// Owner: H. What a site forgot to name is gone or reused by the time it is read.
		const COLLECTING = readFileSync(
			path.join(repositoryRoot, "tests/local/collecting-exits.js"),
			"utf8",
		);

		test.each([
			["conservative roots", false],
			["precise roots", true],
		])(
			"a getter, a throw, cleanup and a suspension keep what is live with %s",
			async (_, precise) => {
				await agreeWithNode(
					COLLECTING,
					[undefined, stress],
					[["7"], ["abc"]],
					undefined,
					precise,
				);
			},
		);

		test.each([
			[
				"every site misses, runs its getter once and keeps its position and live values",
				EVERY_SITE_MISSES,
			],
			[
				"one read site answers at any rate of misses and keeps its position and live values",
				MIXED_RATES,
			],
			["a generator that ended is in no trace", ENDS_WITH_REQUESTS],
		])("%s", async (_, source) => {
			for (const precise of [false, true])
				await agreeWithNode(source, [undefined, stress], [["7"]], undefined, precise);
		});
	});
});

describe.skipIf(!buildsNative)("arguments and results in registers", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const show = `const n = +process.argv[2]
const show = (...values) => console.log(...values.map((value) => Object.is(value, -0) ? "-0" : value))
`;
	const everywhere = async (files: string | Record<string, string>, entry?: string) => {
		await agreeWithNodeInBothRootModes(files, [["7"], ["abc"]], [["7"]], stress, entry);
	};

	test.each<[name: string, source: string]>([
		[
			"values at the edges of an int32 and a double",
			`
function add(a, b) { return a + b }
function scale(a, b) { return a * b - a }
const clip = (a, b) => (a > b ? b : a)
const odd = [0, -0, 1, -1, 2147483647, -2147483648, 4294967296, 0.1, 1e308, 5e-324, NaN, Infinity, -Infinity, n]
for (const x of odd) for (const y of odd) show(add(+x, +y), scale(+x, +y), clip(+x, +y), 1 / clip(+x, +y))
let sum = 2147483600
for (let i = 0; i < 100; i++) sum = add(+sum, i)
show(sum, add(2147483647, 1), scale(65536, 65536), add(-0, -0))`,
		],
		[
			"missing and extra arguments, beside calls that pass all",
			`
const log = []
const seen = (value) => { log.push(value); return +value }
function add(a, b) { return a + b }
function step(at, by = 2) { return at * by }
function either(a, b, c) { return c === undefined ? a - b : a - b + c }
show(add(+n, 1), add(+n), add(), add(+n, 2, 3), add(+n, seen(4), seen(5), seen(6)))
show(step(+n, 3), step(+n), step(), step(+n, undefined), step(+n, null))
show(either(+n, 1), either(+n, 1, 2), either(+n, 1, undefined), log.join())`,
		],
		[
			"every way to call a function that has such an entry",
			`
function add(a, b) { return a + b }
const twice = (a) => a * 2
function Point(x, y) { this.x = x * 2; this.y = y * 2; this.kind = new.target === undefined }
function Size(a) { if (this instanceof Size) this.a = a * 2; else return a * 2 }
const by = add
show(add(+n, 1), by(+n, 1), add.call(null, +n, 1), add.apply(null, [+n, 1]), add.apply(null, ["a", 1]))
show(Reflect.apply(add, undefined, [+n, "b"]), add(...[+n, 3]), add.bind(null, +n)(4), [1, 2, "c"].map(add).join())
show([3, 1, 2].map(twice).join(), [1, 2, 3].reduce(add), ["x", 2].reduce(add, +n), twice(+n))
show(new Point(+n, 1), new Size(+n).a, new Size("4").a, Reflect.construct(Size, [2]).a)
function* each() { yield add(+n, 1); return twice(+n) }
const late = async () => { const first = add(+n, 5); await 0; return add(first * 1, twice(+n)) }
show([...each()].join()); late().then(show)`,
		],
		[
			"callers that pass another kind",
			`
function add(a, b) { return a + b }
function less(a, b) { return a < b ? "less" : a * b }
show(add(+n, 1), add("a", 1), add(+n, "b"), add(null, true), add(undefined, 1), add([1], {}), add(3n, 4n))
show(less(+n, 1), less(1, +n), less("a", "b"), less("2", 3), less({ valueOf: () => 4 }, 2))
for (const wrong of [[1n, 1], [Symbol.iterator, 1]]) try { add(...wrong) } catch (error) { show(error.name) }
try { show(add(4n, +n)) } catch (error) { show(error.name) }`,
		],
		[
			"a path that returns an argument of another kind",
			`
function pick(value, text) { if (value > 3) return text; return value * 2 }
for (const at of [n, 1.5, 4]) show(pick(+at, "text"), pick(+at, at), pick(+at), pick(+at, 2n))`,
		],
		[
			"a method, a binding and a prototype replaced while the program runs",
			`
class Cursor { constructor() { this.at = 0 } move(by, width) { return this.at = this.at + by * width } }
const store = (object, name, value) => { object[name] = value }
const cursor = new Cursor()
let grow = function (a, b) { return a * b }
const use = (i) => [cursor.move(+i, 2) - 1, grow(+i, 3) - 1]
show(...use(n), ...use(1.5))
grow = (a, b) => \`\${a}/\${b}\`
show(...use(n))
store(cursor, "move", function (by, width) { return [this === cursor, by, width, arguments.length] })
show(...use(2).map(String))
delete cursor.move
store(Cursor.prototype, "move", (by) => -by)
show(...use(0), ...use(3))
grow = undefined
try { use(1) } catch (error) { show(error.name) }`,
		],
		[
			"recursion, also until the stack is full",
			`
function fib(i) { return i < 2 ? i : fib(i - 1) + fib(i - 2) }
function gcd(a, b) { return b === 0 ? a : gcd(b, a % b) }
function down(i) { return i === 0 ? "ground" : down(i - 1) }
function deep(i) { return deep(i + 1) + 1 }
const even = (i) => (i === 0 ? true : odd(i - 1)), odd = (i) => (i === 0 ? false : even(i - 1))
show(fib(12), fib(+n), gcd(48, 36), gcd(1.5, 0.5), gcd(+n, 0), down(9), even(10), odd(+n || 3))
for (let round = 0; round < 2; round++)
  try { show(deep(+n)) } catch (error) { show(error.name, error instanceof RangeError) }
show(fib(5))`,
		],
		[
			"a throw, with its trace",
			`
function check(value, most) { if (value * 2 > most) throw new RangeError("over " + most); return value * 2 }
function outer(value) { return check(+value, 9) + 1 }
const trace = (run) => {
  try { return run() } catch (error) {
    return error.message + error.stack.split("\\n").slice(1, 3).map((line) => /at (\\w+).*:(\\d+:\\d+)/.exec(line).slice(1).join(" ")).join()
  }
}
show(trace(() => outer(1)), trace(() => outer(5)), trace(() => outer(n)))
let seen = 0
for (let i = 0; i < 9; i++) try { seen += check(i, 9) } catch { seen += 100 } finally { seen++ }
show(seen)`,
		],
		[
			"a trace that leaves out the frames up to the function itself",
			`
function grow(value, at) { Error.captureStackTrace(at, grow); return value * 2 }
const caller = (at) => /at (\\w+)/.exec(at.stack.split("\\n")[1])[1]
function direct(value) { const at = {}; return grow(+value, at) + 1 + caller(at) }
function indirect(value) { const at = {}; return Reflect.apply(grow, null, [+value, at]) + caller(at) }
show(direct(n), indirect(n))`,
		],
		[
			"collections while arguments and results are in registers",
			`
function label(text, at, size) { return [[text], { at: at * 2 }, text + size * 3] }
function build(at, size) { let kept = null; for (let i = 0; i < size; i++) kept = { kept: i % 9 ? kept : null, at }; return at * 2 + kept.at }
function wait(at, rounds) { let sum = 0; for (let i = 0; i < rounds * 1000; i++) sum += at; return sum }
class Page { constructor(name) { this.name = name } line(text, at) { return [this.name + text, { at: at * 2 }] } }
const page = new Page("page " + n)
for (let i = 0; i < 20; i++) show(JSON.stringify(label("text" + i, i * 1.5, +n)), build(i * 0.5, 40), wait(i, 3), JSON.stringify(page.line("line" + i, i / 2)))
function nest(i, depth) { const own = { i }; return depth > 0 ? nest(i * 2, depth - 1) + own.i : own.i * 1 }
show(nest(1, 200), nest(+n, 40))`,
		],
		[
			"any arguments, to functions that take registers and that need a vector",
			`
const text = (value) => JSON.stringify(value) + typeof value
const none = () => "none"
function one(a) { return text(a) }
function two(a, b) { return [text(a), { b }] }
function three(a, b, c) { let made = null; for (let i = 0; i < 9; i++) made = { made: i ? made : a }; return [made, b, text(c)] }
function four(a, b, c, d) { return [text(a), text(b), text(c), text(d)] }
function second(_, b, __, d) { return [b, text(d)] }
function some(a, b = [text(a)], c = b) { return [a, b, c] }
function rest(a, ...others) { return [a, others, others.length] }
function listed(a) { arguments[0] = "set"; return [a, arguments.length, [...arguments]] }
function made(a) { return [new.target === undefined, text(a)] }
function* each(a, b) { yield text(a); yield [b] }
const late = async (a, b, c) => { await a; return [a, text(b), c] }
function captured(a, b) { return () => [a, text(b)] }
class Page { #name = "page"; line(a, b, c) { return [this.#name, a, text(b), c] } all(...lines) { return [this.#name, lines] } }
const page = new Page()
const print = (...values) => console.log(JSON.stringify(values))
for (let i = 0; i < 4; i++) {
  const x = "x" + i, y = [i], z = i * 1.5
  print(none(), none(x), none(x, y, z, i), one(), one(x), one(x, y), one(x, y, z), one(x, y, z, i))
  print(two(), two(x), two(x, y), two(x, y, z), two(x, y, z, i), three(), three(x), three(x, y), three(x, y, z), three(x, y, z, i))
  print(four(), four(x), four(x, y), four(x, y, z), four(x, y, z, i), second(x, y, z), second(x, y, z, i), second(x))
  print(some(), some(x), some(x, y), some(x, undefined, z), rest(), rest(x), rest(x, y), rest(x, y, z), rest(x, y, z, i))
  print(listed(), listed(x), listed(x, y, z), listed(x, y, z, i), made(), made(x), made(x, y), captured(x)(), captured(x, y)(z))
  print([...each()], [...each(x)], [...each(x, y, z)], page.line(), page.line(x), page.line(x, y, z), page.line(x, y, z, i), page.all(), page.all(x, y, z))
  late(x, y).then(print); late(x, y, z, i).then(print)
}`,
		],
		[
			"fields and Numbers through one entry",
			`
function place(at, width) { return { line: at - (at % width), column: at % width, text: "at " + at, half: at / 2 } }
const use = (i) => { const { line, column } = place(+i, 4); return line * 10 + column }
const all = (i) => { const { half, text, line } = place(i * 3, 5); return text + half + line }
const keep = (i) => place(i, 4)
for (const i of [n, 0, -0, 9.5, NaN]) show(use(i), all(i), keep(i).column, JSON.stringify(keep(i)))
show(keep("6").text)`,
		],
	])("%s", async (_, source) => {
		await everywhere(show + source);
	});

	test("a function that passes itself less than its callers do", async () => {
		await everywhere(
			{
				"main.mjs": `${show}
function other(value, depth, next) { return depth < 1 ? value : other(next, depth - 1, value) }
function unread(value, depth, next) { return depth < 1 ? value : unread(value, next, 0) }
function none(list) { return list.length < 1 ? 0 : none(list.slice(1)) }
show(other(+n, 0, "a") + 1, other(+n, 1, "b") + 1, other(+n, 2, "c") + 1, other(+n, 3, null) + 1)
show(unread(+n, 0, 1) + 1, unread(+n, 2, "0") + 1, unread(+n, 3, null) + 1, unread(+n, 4, 0) + 1)
show(none([]) - 1, none([n]) - 1, none([n, 2]) * 2, none("text") - 1)`,
			},
			"main.mjs",
		);
	});

	test("functions of another module, also when it stores another one later", async () => {
		await everywhere(
			{
				"main.mjs": `import * as space from "./math.mjs"
import { add, clip, swap, Cursor } from "./math.mjs"
${show}
const cursor = new Cursor()
const use = (i) => [add(+i, 1) - 1, clip(i * 2, 9), space.add(+i, 2), cursor.move(+i, 2)]
show(...use(n), ...use(-0), add("a", 1))
swap()
show(...use(n))`,
				"math.mjs": `export let add = function (a, b) { return a + b }
export function clip(value, most) { return value > most ? most : value * 1 }
export class Cursor { move(by, width) { return by * width } }
export function swap() { add = (a, b) => [a, b].join("+") }
export const own = [add(1, 2) * 1, clip(3, 4) * 1, clip(5, 4) * 1, new Cursor().move(1, 2) * 1]
`,
			},
			"main.mjs",
		);
	});
});

describe.skipIf(!buildsNative)("calls that run a copy of the body they reach", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const show = `const n = +process.argv[2]
const text = (value) => Object.is(value, -0) ? "-0" : typeof value === "symbol" ? "symbol" : String(value)
const show = (...values) => console.log(...values.map(text))
const attempt = (run) => { try { return text(run()) } catch (error) { return error?.name ?? text(error) } }
const frames = (error, count) => error.stack.split("\\n").slice(1, count + 1)
  .map((line) => /([\\w$]+) \\(.*?([\\w.]+:\\d+:\\d+)\\)$/.exec(line)?.slice(1).join(" ")).join(", ")
const trace = (run, count) => { try { return text(run()) } catch (error) { return error.name + ": " + frames(error, count) } }
const odd = [0, -0, 1, -7, 2147483647, 0.5, NaN, Infinity, "12", "pear", null, undefined, true, 9n, Symbol.iterator, {}, n]
`;
	const everywhere = async (files: string | Record<string, string>, entry?: string) => {
		await agreeWithNodeInBothRootModes(files, [["7"], ["abc"]], [["7"]], stress, entry);
	};

	test.each<[name: string, source: string]>([
		[
			"any operands, whose conversions run user code in the same order",
			`
function blend(a, b) { return (a - b) * (a + b) }
function within(value, low, high) { return value >= low && value <= high }
const log = []
const noisy = (name, value) => ({ valueOf() { log.push(name); if (value === "throw") throw new RangeError(name); return value } })
const use = (a, b) => blend(a, b)
const between = (a, b, c) => within(a, b, c)
for (const a of odd) for (const b of odd) show(attempt(() => use(a, b)), attempt(() => between(a, b, 9)))
show(attempt(() => use(noisy("a", 3), noisy("b", 4))), attempt(() => use(noisy("c", 3), noisy("d", "throw"))), attempt(() => between(noisy("e", 5), noisy("f", 1), noisy("g", 8))))
show(log.join())`,
		],
		[
			"arguments in order, extra ones too, and one that throws",
			`
const log = []
const seen = (value) => { log.push(value); return value }
const fail = (value) => { log.push("fail " + value); throw new TypeError("fail") }
function first(a) { return a }
function sum(a, b) { return a + b }
const use = (i) => [first(seen(i), seen(i + 1), seen(i + 2)), sum(seen(i), seen(2)), sum(first(seen(3)), first(seen(4)))]
const broken = (i) => sum(seen(i), fail(i), seen("never"))
show(...use(n), attempt(() => broken(n)), attempt(() => first(1, fail(2))), log.join())`,
		],
		[
			"missing arguments, defaults and a parameter the body assigns",
			`
function step(at, by = 2) { return at + by }
function half(at) { at = at / 2; return at }
function either(a, b) { return b === undefined ? a : b }
function clamp(value, low) { if (value < low) value = low; return value }
const use = (i) => [step(i), step(i, undefined), step(i, null), step(i, 5, 6), step(), half(i), i, half(), either(i), either(i, 0), either(), clamp(i, 9), clamp(9, i), i]
show(...use(n)); show(...use("4")); show(...use(-0))
for (let i = 0; i < 3; i++) { let j = i; j = half(j) + step(j); show(i, j) }`,
		],
		[
			"zeros of either sign, passed and returned",
			`
function inverse(value) { if (value) return value; return 1 / value }
function same(value) { if (value) return 1; return value }
function scaled(value, by) { if (by) return value * by; return [value, by, value * by].map(text).join(" ") }
const use = (i) => [inverse(-0), inverse(0), inverse(0 / -3), inverse(0 * 5), inverse(0 * i), same(-0), same(0), same(0 / -3), scaled(i, -0), scaled(i, 0), scaled(-0, 1), scaled(-0, 0)]
show(...use(n)); show(...use(-1)); show(1 / same(-0), 1 / same(0), Object.is(same(-0), -0), Object.is(same(0 / 3), -0))`,
		],
		[
			"recursion of one function and of two",
			`
function down(i) { return i === 0 ? "ground" : down(i - 1) }
const even = (i) => (i === 0 ? true : odds(i - 1)), odds = (i) => (i === 0 ? false : even(i - 1))
function twice(i) { return i * 2 }
function deep(i) { return twice(i) + deep(i + 1) }
const use = (i) => [down(i), even(i), odds(i)]
show(...use(6), ...use(1))
for (let round = 0; round < 2; round++) show(attempt(() => deep(n)))
show(twice(n))`,
		],
		[
			"methods, their receivers, and classes that override them",
			`
class Shape {
  constructor(width) { this.width = width }
  get area() { return this.width * this.width }
  scaled(by) { return this.width * by }
  self() { return this }
  add(by) { this.width += by; return this.width }
}
class Square extends Shape { scaled(by) { return "square " + super.scaled(by) } }
const shape = new Shape(3)
const use = (of, by) => [of.scaled(by), of.self() === of, of.add(by), of.width, of.area]
show(...use(shape, 2), ...use(new Square(4), 5))
const { self, scaled } = shape
show(self(), attempt(() => scaled(2)), self.call(5), attempt(() => use({ scaled: () => 1, self: () => 2, add: () => 3 }, 1)), attempt(() => use(null, 1)))
shape.scaled = (by) => "own " + by
show(...use(shape, 2))
Shape.prototype.scaled = function (by) { return [this.width, by, arguments.length].join("/") }
delete shape.scaled
show(...use(shape, 2))`,
		],
		[
			"a method that stops being the one a call was resolved to",
			`
class Meter {
  constructor(at) { this.at = at }
  move(by) { this.at += by; return this.at }
  peek(name) { return this[name] }
  whole() { return this }
}
const meter = new Meter(1)
const use = (i) => [meter.move(i), meter.peek("at"), meter.whole() === meter, meter.move(), meter.peek("at", i)]
const during = (i) => meter.move((Meter.prototype.move = function (by) { return [this === meter, by, arguments.length].join() }, i))
show(...use(2)); meter.at = 5; show(during(3)); show(...use(4))
meter.peek = (name) => "own " + name; show(...use(5))
meter.whole = null; show(attempt(() => use(6)))
delete meter.whole; Object.setPrototypeOf(meter, { move: () => "moved", get whole() { throw new RangeError("whole") } }); show(attempt(() => use(7)))
Object.setPrototypeOf(meter, null); show(attempt(() => use(8)), meter.at)`,
		],
		[
			"a function called by its name and through a value that may hold another",
			`
const seen = []
function tick() { seen.push("tick") }
function long() { for (let i = 0; i < 3; i++) seen.push(i); for (let i = 0; i < 3; i++) seen.push([i]) }
const other = () => { seen.push("other") }
function first(f = tick, g = long) { tick(); f(); long(); g() }
function last(f = tick, g = long) { f(); tick(); g(); long() }
for (const f of [undefined, other]) { first(f, f); last(f, f); show(seen.splice(0).join()) }`,
		],
		[
			"functions that are replaced while the program runs",
			`
let pick = (value) => value + 1
const table = { read: (value) => value * 2 }
const other = (value) => "other " + value
const use = (i) => [pick(i), table.read(i)]
const during = (i) => pick((pick = other, i))
show(...use(n)); show(during(n), ...use(n))
table.read = other; show(...use(n))
pick = undefined; show(attempt(() => use(n)))
pick = { valueOf: () => 1 }; show(attempt(() => use(n)))
pick = class { constructor() { this.a = 1 } }; show(attempt(() => use(n)))
pick = new Proxy(other, { apply: (target, self, [value]) => "trapped " + target(value) }); show(...use(n))
pick = other.bind(null, "bound"); show(...use(n))`,
		],
		[
			"bodies that see how they were called or keep their variables",
			`
function count(a) { return arguments.length + a }
function linked(a) { arguments[0] = 9; return a }
function kind(a) { return new.target === undefined ? a : { a } }
function later(a) { return () => a++ }
function rest(a, ...others) { return others.length + a }
const use = (i) => { const one = later(i), two = later(i); return [count(i, 2, 3), linked(i), kind(i), new kind(i).a, one(), one(), two(), rest(i, 1, 2)] }
show(...use(n)); show(...use(1))`,
		],
		[
			"a copy in a loop, a handler, a generator and an async function",
			`
function mix(a, b) { return (a * 31 + b) % 1009 }
function field(record, name) { if (name === "a") return record.a; if (name === "b") return record.b; return record.c[name] }
let sum = 0
for (let i = 0; i < 400; i++) { sum = mix(sum, i); if (sum % 7 === 0) continue; for (let j = 0; j < 2; j++) sum = mix(j, sum) }
show(sum)
const guarded = (record) => { let at = 0; try { at = 1; at += field(record, "a"); at += field(record, "b") } catch (error) { return [at, error.name].join() } finally { at = mix(at, 5) } return at }
show(guarded({ a: 1, b: 2 }), guarded(null), guarded({ a: 2, get b() { throw new RangeError("b") } }))
function* each(from) { for (let i = from; i < 4; i++) { const got = yield mix(i, from); from = mix(got ?? 1, i) } return mix(from, 1) }
const steps = each(1); show(steps.next().value, steps.next(5).value, steps.next(6).value, JSON.stringify(steps.next()))
const wait = async (a) => { const one = mix(a, 1); const two = mix(await one, await mix(one, 2)); return [one, two, field({ a: two }, "a")].join() }
wait(n).then(show, show)
wait("4").then(show, show)`,
		],
		[
			"a body with a loop of its own",
			`
function count(to) { let at = 0; while (at < to) at++; return at }
const once = (i) => count(i)
const nested = (i) => { let sum = 0; for (let j = 0; j < i; j++) sum += count(j); return sum }
show(once(n), once("4"), once(-1), once(null), nested(n), nested(3))
show(attempt(() => once({ valueOf() { throw new RangeError("to") } })), attempt(() => once(1n)))
function last(node) { while (node.next) node = node.next; return node }
const end = (node) => last(node)
const broken = { get next() { throw new RangeError("next") } }
show(end({ next: { next: { at: n } } }).at, end({ at: 1 }).at, attempt(() => end({ next: broken })), attempt(() => end(null)))`,
		],
		[
			"several copies of one body in a caller, which keep their own values",
			`
function wrap(value, name) { return { value, name } }
function pickBy(record, flag) { return flag ? record.value : record.name }
const use = (i) => {
  const a = wrap(i, "a"), b = wrap(a, "b"), c = wrap(b, "c")
  return [pickBy(a, true), pickBy(a, false), pickBy(b, true) === a, pickBy(c, i > 3) === b, pickBy(c, i <= 3)]
}
show(...use(n)); show(...use(2)); show(wrap(1) === wrap(1))
const kept = []
for (let i = 0; i < 50; i++) kept.push(wrap("text" + i, [i]))
show(kept.map((one) => pickBy(one, true) + pickBy(one, false)).join())`,
		],
		[
			"a throw in a copy, with the frames and positions of a call",
			`
function read(record) { return record.inner.value }
function total(a, b) {
  return a * 2 +
    a / b
}
class Cell { constructor(of) { this.of = of } load(key) { return this.of[key] } }
const bad = { get value() { throw new RangeError("value") }, valueOf() { throw new RangeError("number") } }
const one = (record) => read(record)
const two = (a, b) => { const before = 1; return before + total(a, b) + total(b, a) }
const cell = new Cell(bad), empty = new Cell(null)
const three = (key) => cell.load(key)
const four = (key) => empty.load(key)
const twice = (record, other) => read(record) + read(other)
show(trace(() => one({}), 3), trace(() => one({ inner: bad }), 4))
show(trace(() => two(1, bad), 4), trace(() => two(bad, 1), 4), trace(() => two(1n, 2), 3))
show(trace(() => three("value"), 4), trace(() => four("value"), 3))
show(trace(() => twice({ inner: 1 }, { inner: bad }), 4), trace(() => twice({ inner: bad }, {}), 4), trace(() => twice({ inner: 1 }, {}), 3))`,
		],
		[
			"a throw in a copy that a private entry holds, with three frames",
			`
const bad = { get value() { throw new RangeError("value") } }
function read(record) { return record.value }
function scale(value, record) { return value * 2 + value / 3 - read(record) }
function place(value, record) { return { at: value, read: read(record), text: "at " + value } }
const numbers = (value, record) => scale(+value, record) + 1
const fields = (value, record) => { const { at, read } = place(value, record); return at + read }
show(numbers(n, { value: 1 }), fields(n, { value: 1 }))
show(trace(() => numbers(n, bad), 4), trace(() => fields(n, bad), 4))
show(trace(() => numbers(n, null), 3), trace(() => fields(n, null), 3))`,
		],
		[
			"a trace cut at a copied function, and at the caller of one",
			`
let cut
const target = { get value() { const at = {}; Error.captureStackTrace(at, cut); return frames(at, 2).replace(/, run module_job.*|^run module_job.*/, "") } }
function read(record) { return record.value }
function outer(record) { return read(record) + "." }
function scale(value, record) { return value * 2 + value / 3 + ": " + read(record) }
function place(value, record) { return { at: value, read: read(record), text: "at " + value } }
const plain = (record) => outer(record)
const numbers = (value, record) => scale(+value, record) + "!"
const fields = (value, record) => { const { at, read } = place(value, record); return at + read }
for (cut of [undefined, read, outer, scale, place, plain, numbers, fields])
  show(plain(target), numbers(n, target), fields(n, target))`,
		],
		[
			"a stack overflow in a caller, with its own frames",
			`
function half(value) { return value / 2 }
function deep(value) {
  return half(value) +
    deep(value + 1)
}
try { deep(n) } catch (error) { show(error.name, frames(error, 6).split(", ").slice(2).join()) }`,
		],
		[
			"collections while a copy runs",
			`
function pair(a, b) { return [a, { b }] }
function join(a, b) { return a + "-" + b }
function named(record, key) { return record[key] + record.tail }
const use = (i) => { const [a, { b }] = pair("left" + i, "right" + i); return join(a, b) + named({ ["key" + i]: join(b, a), tail: "tail" + i }, "key" + i) }
for (let i = 0; i < 30; i++) show(use(i))`,
		],
	])("%s", async (_, source) => {
		await everywhere(show + source);
	});

	test("sloppy functions, whose receiver is an object", async () => {
		await everywhere(
			{
				"package.json": "{}",
				"main.js": `${show}
function self() { return this }
function strict() { "use strict"; return this }
const direct = () => [self() === globalThis, strict() === undefined]
const through = (record) => [typeof record.self(), typeof record.strict(), record.self() === record]
show(...direct(), ...through({ self, strict }), typeof self.call(n), typeof strict.call(n))
const receivers = [n, 0.5, -0, NaN, "", "text", true, false, 5n, Symbol.iterator, null, undefined, {}, [], self, new Map(), new Proxy({}, {}), new Proxy(self, {}), Object(n)]
show(...receivers.map((given) => {
  const got = self.call(given)
  return got === given ? "same" : got === globalThis ? "global" : typeof got + String(got.valueOf())
}))
function assign(a) { a = a + 1; return a }
show(assign(n), n)`,
			},
			"main.js",
		);
	});

	test("constructors, on whatever they are called to fill in", async () => {
		await everywhere(
			{
				"package.json": "{}",
				"main.js": `${show}
function Point(x, y) { this.x = x; this.y = y; if (x === 3) return { other: x }; if (x === 4) return x }
Point.prototype.sum = function () { return this.x + this.y }
class Base { constructor(a) { this.a = a; this.name = new.target.name } }
class Derived extends Base { constructor(a, b) { super(a); this.b = b; this.a += 1; this.late = () => this.b } }
class Early extends Base {
  constructor(a) {
    const read = () => this
    const before = attempt(() => read().a)
    super(a)
    this.before = before
    this.after = read() === this
  }
}
class Swapped extends Point { constructor(x) { super(x, 1); this.own = x } }
class Never extends Base { constructor(a) { if (a) this.a = a } }
class Twice extends Base { constructor(a) { super(a); super(a + 1); this.b = 2 } }
class List extends Array { constructor(a) { super(); this.first = a; this.push(a) } }
Object.defineProperty(Point.prototype, "locked", { value: 1 })
function Locked() { this.locked = 2; this.free = 3 }
Locked.prototype = Point.prototype
for (let i = 0; i < 6; i++) {
  const point = new Point(i, n)
  show(JSON.stringify(point), point instanceof Point, attempt(() => point.sum()))
  const derived = new Derived(i, n)
  show(JSON.stringify([derived, derived.late(), new Early(i), new Swapped(i), new Locked()]), JSON.stringify(new List(i)), new List(i).first)
}
show(attempt(() => new Never(1)), attempt(() => new Never(0)), attempt(() => new Twice(1)))
const plain = {}
Point.call(plain, 1, 2)
Point.call(7, 1, 2)
Point(5, 6)
show(JSON.stringify(plain), globalThis.x, globalThis.y, attempt(() => Point.call(Object.freeze({}), 1, 2)))
show(JSON.stringify(Reflect.construct(Point, [1, 2], Array)), Reflect.construct(Point, [1, 2], Array) instanceof Array)
Object.defineProperty(Base.prototype, "b", { set(value) { show("set", value) }, get() { return "got" }, configurable: true })
const inherited = new Derived(1, 2)
show(JSON.stringify(inherited), inherited.late())`,
			},
			"main.js",
		);
	});

	test("constructors that are too long to copy, on an object that the call makes", async () => {
		const work =
			"let sum = 0; for (let i = 0; i < a; i++) sum += i % 3 ? i : -i; this.a = a; this.sum = sum";
		await everywhere(
			{
				"package.json": "{}",
				"main.js": `${show}
const made = (run) => { const all = []; for (let i = 0; i < 12; i++) all.push(attempt(() => JSON.stringify(run(i)))); return [...new Set(all)].join(" ") }
const early = (a) => new Late(a)
show(attempt(() => early(1)))
class Late { constructor(a) { ${work} } }
show(made(early), early(2) instanceof Late)
function Plain(a) { ${work} }
const plain = (a) => new Plain(a)
show(made(plain))
Plain.prototype = { from: "another" }
show(plain(1).from, Plain.call({}, 1), attempt(() => Late.call({}, 1)))
function Returning(a) { ${work}; if (a === 3) return { other: a }; if (a === 4) return a }
show(made((a) => new Returning(a)))
let Swapped = class { constructor(a) { ${work} } }
const swapped = (a) => new Swapped(a)
show(made(swapped))
Swapped = function (a) { this.swapped = a }
show(made(swapped))
Swapped = Swapped.bind(null, "bound"); show(made(swapped))
Swapped = new Proxy(Late, { construct: (target, args) => ({ args }) }); show(made(swapped))
Swapped = Array; show(made(swapped))
for (const other of [undefined, null, 5, () => 1, Math.max]) { Swapped = other; show(attempt(() => swapped(1))) }
class Growing { constructor(a) { ${work}; if (a > 5) for (let i = 0; i < 40; i++) this["f" + i] = { i } } }
show(made((a) => new Growing(a)))
class Nested { constructor(a) { ${work}; this.inner = a > 0 ? new Nested(a - 1) : [this.a] } }
show(JSON.stringify(new Nested(9)))
class Failing { constructor(a) { ${work}; if (a > n - 3) throw new RangeError("a " + a) } }
const failing = (a) => { const kept = [a, { a }]; try { return new Failing(a) } catch (error) { return [error.message, kept, frames(error, 2)] } }
show(made(failing))
function FailingPlain(a) { ${work}; if (a > n - 3) throw new RangeError("a " + a) }
const failingPlain = (a) => new FailingPlain(a)
show(trace(() => failingPlain(11), 3), String(attempt(() => failingPlain(1))))
const asking = (a) => new Asking(a)
class Asking { constructor(a) { ${work}; this.is = new.target === Asking } }
show(made(asking))`,
			},
			"main.js",
		);
	});

	test("a new field of an object that the ones before it inherit from", async () => {
		await everywhere(`${show}
const store = (object, value) => { object.x = value }
for (const make of [() => ({}), () => [1], () => new Map(), () => Object.create({ own: 1 })]) {
  const objects = [make(), make(), make(), make()]
  Object.setPrototypeOf(objects[0], objects[2])
  objects.forEach(store)
  show(...objects.map((object) => [Object.hasOwn(object, "x"), object.x].join()))
}`);
	});

	test("objects that others come to inherit from, at sites that know them", async () => {
		await everywhere(`${show}
const site = () => ({ get: (o) => o.x, set: (o, v) => { "use strict"; o.x = v }, add: (o, v) => { o.x += v; return o.x } })
const { get, set, add } = site(), other = site()
const warm = (o) => { for (let i = 0; i < 40; i++) { set(o, i); get(o); add(o, 1); other.set(o, i) } }
const parent = { x: 1, y: 2 }
warm(parent)
const child = Object.create(parent)
show(get(child), add(parent, 5), get(child), set(parent, 42), get(child), child.y)
for (let i = 0; i < 9; i++) { set(parent, i); show(get(child), add(parent, i), get(child)) }
set(child, 7)
show(get(child), get(parent), Object.keys(child).join())
let seen = 0
const guarded = { x: 0, y: 1 }, heir = Object.create(guarded)
warm(guarded)
Object.defineProperty(guarded, "x", { set(value) { seen += value }, get() { return -1 } })
for (let i = 0; i < 5; i++) { set(guarded, i); set(heir, i); other.set(heir, 1) }
show(seen, get(guarded), get(heir), Object.keys(heir).length)
const frozen = { x: 1, y: 2 }
warm(frozen)
Object.freeze(frozen)
show(attempt(() => set(frozen, 5)), attempt(() => set(Object.create(frozen), 5)), get(frozen))
class Counter { up() { return add(this, 1) } }
Counter.prototype.x = 0
const counter = new Counter()
for (let i = 0; i < 40; i++) add(Counter.prototype, 1)
show(get(counter), Object.hasOwn(counter, "x"), counter.up(), counter.up(), Counter.prototype.x)
const base = { x: 0 }
warm(base)
const heirs = Array.from({ length: 5 }, () => Object.create(base))
let total = 0
for (let round = 0; round < 40; round++) { set(base, round); for (const each of heirs) total += get(each) }
show(total)`);
	});

	test("stores and deletes in the mode of the function they come from", async () => {
		await everywhere(
			{
				"package.json": "{}",
				"main.js": `${show}
const { sloppy, strict } = require("./modes.js")
const fromSloppy = (record) => [attempt(() => strict.store(record, 2)), attempt(() => strict.drop(record))]
const inSloppy = (record) => strict.store(record, 3)
const within = (record) => { "use strict"; return [attempt(() => sloppy.store(record, 4)), attempt(() => sloppy.drop(record))] }
const inStrict = (record) => { "use strict"; return sloppy.store(record, 5) }
for (const make of [() => Object.freeze({ at: 1 }), () => ({ at: 1 }), () => ({ get at() { return 6 } })])
  show(...fromSloppy(make()), attempt(() => inSloppy(make())), ...within(make()), attempt(() => inStrict(make())))`,
				"modes.js": `exports.sloppy = {
  store(record, value) { record.at = value; return record.at },
  drop(record) { return delete record.at }
}
exports.strict = {
  store(record, value) { "use strict"; record.at = value; return record.at },
  drop(record) { "use strict"; return delete record.at }
}
`,
			},
			"main.js",
		);
	});

	test("functions of another module, also in a trace", async () => {
		await everywhere(
			{
				"main.mjs": `import { add, clip, Cursor, read, swap } from "./shared.mjs"
${show}
const cursor = new Cursor()
const use = (i) => [add(i, 1), clip(i, 3), clip("x", 3), cursor.move(i, 2)]
const nested = (record) => read(record)
show(...use(n)); swap(); show(...use(n))
show(trace(() => nested(null), 3), trace(() => nested({ get value() { throw new RangeError("value") } }), 4))`,
				"shared.mjs": `export let add = (a, b) => a + b
export function clip(value, most) { return value > most ? most : value }
export function read(record) {
  return record.value
}
export class Cursor { move(by, width) { return by * width } }
export function swap() { add = (a, b) => [a, b].join("+") }
`,
			},
			"main.mjs",
		);
	});
});

describe.skipIf(!buildsNative)("element accesses checked before their loop", () => {
	// Each program meets one compiled loop with receivers and limits its guard accepts and
	// refuses, so the ordinary path runs in the same code as the short one.
	const show = `
const text = (value) => Object.is(value, -0) ? "-0" : String(value)
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
const kinds = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array,
  Uint32Array, Float16Array, Float32Array, Float64Array
]
`;
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const everywhere = async (source: string) => {
		await agreeWithNodeInBothRootModes(show + source, [[]], [[]], stress);
	};

	test("every element kind reads and writes at a byte offset and beside another view", async () => {
		await everywhere(`
const values = [-65537, -129, -0, 0.5, 1.5, 254.5, 255.5, 65537, 2147483648, 4294967295,
  1.00048828125, NaN, Infinity]
function fill(view, from, n) { for (let i = 0; i < n; i++) view[i] = from[i] }
function dump(view, n) { let out = ""; for (let i = 0; i < n; i++) out += text(view[i]) + " "; return out }
function copy(to, from, n) { let i = 0; while (n > i) { to[i] = from[i]; i += 2 } }
function shift(view, n) { for (let i = 1; i < n; i++) view[i - 1] = view[i] }
function bump(view, n) { for (let i = 0; i < n; i++) view[i] += 1 }
for (const Kind of kinds) {
  const width = Kind.BYTES_PER_ELEMENT
  const n = values.length
  const buffer = new ArrayBuffer((n + 2) * width)
  const view = new Kind(buffer, width, n)
  const whole = new Kind(buffer)
  fill(view, values, n)
  console.log(Kind.name, dump(view, n), dump(whole, n + 2))
  copy(whole, view, n)
  shift(view, n)
  bump(whole, n + 2)
  console.log(dump(view, n), dump(whole, n + 2))
  for (const Other of kinds) {
    const other = new Other(3)
    copy(other, view, 3)
    console.log(dump(other, 3))
  }
}
`);
	});

	test("a limit that is no array length leaves every access to its own check", async () => {
		await everywhere(`
function sum(view, n) {
  let out = "", steps = 0
  for (let i = 0; i < n; i++) { if (++steps > 7) return out + "stopped at " + i; out += text(view[i]) + " " }
  return out + "ended after " + steps
}
function store(view, n) {
  let steps = 0
  for (let i = 0; i <= n; i++) { if (++steps > 7) return steps; view[i] = i + 40 }
  return steps
}
function ahead(view, n) {
  let out = ""
  for (let i = -2; i < n; i++) { if (i > 5) return out; out += text(view[i + 2]) + " " }
  return out
}
const limits = [NaN, -1, -0, 0, 2.5, 3, 4, 5, 2147483647, 2147483648, 4294967297, Infinity,
  undefined, null, "3", true, { valueOf() { console.log("asked"); return 2 } }, 3n]
for (const n of limits) {
  const view = new Uint8Array([9, 8, 7, 6])
  console.log(text(typeof n === "object" && n ? "object" : n), sum(view, n), store(view, n), ahead(view, n), view.join())
}
console.log(attempt(() => sum(new Uint8Array(4), Symbol())))
`);
	});

	test("other receivers keep their own element semantics", async () => {
		await everywhere(`
function read(view, n) { let out = ""; for (let i = 0; i < n; i++) out += text(view[i]) + " "; return out }
function write(view, n, value) { for (let i = 0; i < n; i++) view[i] = value }
const traps = []
const proxy = new Proxy([1, 2, 3], {
  get(target, key) { traps.push("get " + String(key)); return target[key] },
  set(target, key, value) { traps.push("set " + String(key)); target[key] = value; return true }
})
class Named extends Int16Array { get extra() { return 1 } }
class List extends Array {}
const tracked = new ArrayBuffer(4, { maxByteLength: 8 })
const gone = new Uint8Array(4)
gone.buffer.transfer()
const accessor = { get 1() { traps.push("getter"); return 5 }, set 1(value) { traps.push("setter " + value) } }
const receivers = [
  [1, , 3], List.of(4, 5, 6), proxy, new Named([7, 8, 9]), accessor, "pear", gone, () => 1,
  new Int32Array(new SharedArrayBuffer(16)), new Uint8Array(tracked), new Uint8Array(tracked, 1, 3),
  new BigInt64Array([1n, -2n, 3n]), new BigUint64Array([4n, 5n, 6n]), 12, undefined, null
]
for (let round = 0; round < 2; round++)
  for (const receiver of receivers) {
    console.log(attempt(() => read(receiver, 3)), attempt(() => write(receiver, 0, 1)))
    console.log(attempt(() => write(receiver, 3, 2)), attempt(() => read(receiver, 4)))
    console.log(attempt(() => write(receiver, 3, 2n)), attempt(() => read(receiver, 0)))
    console.log(traps.splice(0).join(), tracked.byteLength)
    if (receiver === accessor) tracked.resize(8)
  }
tracked.resize(2)
console.log(read(receivers[9], 4), read(receivers[10], 4))
`);
	});

	test("a detach in the loop loses the memory at that access and nothing before it", async () => {
		await everywhere(`
const detach = {
  transfer: (view) => view.buffer.transfer(),
  shorter: (view) => view.buffer.transfer(3),
  clone: (view) => structuredClone(view.buffer, { transfer: [view.buffer] }),
}
let taken
const log = []
function inBody(view, n, how) {
  let sum = 0
  for (let i = 0; i < n; i++) {
    view[i] = i + 10
    if (i === 2) taken = detach[how](view)
    log.push(text(view[i]))
    sum += view[i] === undefined ? 1000 : view[i]
  }
  return sum
}
function inCallee(view, n, change) {
  let sum = 0
  for (let i = 0; i < n; i++) { view[i] = i + 20; change(view, i); sum = sum * 3 + (view[i] | 0) }
  return sum
}
function inConversion(view, n, value) {
  let last = "none"
  for (let i = 0; i < n; i++) { view[i] = value(view, i); last = text(view[i]) + "/" + i }
  return last
}
function inUpdate(view, n, value) { for (let i = 0; i < n; i++) view[i] += value(view, i) }
for (const how of Object.keys(detach)) for (const Kind of [Uint8Array, Float64Array, Int32Array]) {
  const change = (view, i) => { if (i === 3) { log.push("detached"); taken = detach[how](view) } }
  const value = (view, i) => ({ valueOf() { log.push("converted " + i); change(view, i); return i + 30 } })
  const show = () => { const kept = new Uint8Array(taken); console.log(how, Kind.name, kept.join(), log.splice(0).join()) }
  console.log(inBody(new Kind(6), 6, how)); show()
  console.log(inCallee(new Kind(6), 6, change)); show()
  console.log(inConversion(new Kind(6), 6, value)); show()
  console.log(inUpdate(new Kind(6), 6, value)); show()
}
`);
	});

	test("a view that shrinks and grows in the loop is measured at every access", async () => {
		await everywhere(`
function run(view, n, buffer) {
  let out = ""
  for (let i = 0; i < n; i++) {
    if (i === 1) buffer.resize(4)
    if (i === 4) buffer.resize(12)
    view[i] = i + 1
    out += text(view[i]) + " "
  }
  return out
}
for (const make of [(buffer) => new Uint8Array(buffer), (buffer) => new Uint8Array(buffer, 1, 6), (buffer) => new Int16Array(buffer, 2)]) {
  const buffer = new ArrayBuffer(8, { maxByteLength: 16 })
  console.log(run(make(buffer), 6, buffer), new Uint8Array(buffer).join())
}
const shared = new SharedArrayBuffer(4, { maxByteLength: 8 })
const grows = new Uint8Array(shared)
let out = ""
for (let i = 0; i < 8; i++) { if (i === 3) shared.grow(8); grows[i] = i + 1; out += text(grows[i]) + " " }
console.log(out)
`);
	});

	test("the guard answers again for each entry into its loop", async () => {
		await everywhere(`
const views = [new Uint8Array([1, 2, 3]), [4, 5, 6], new Float32Array([0.5, 1.5]), "pear", new Uint8Array([7, 8, 9])]
views[4].buffer.transfer()
let out = ""
for (let round = 0; round < 2; round++)
  for (let v = 0; v < views.length; v++) {
    const view = views[v]
    const n = view.length || 3
    for (let i = 0; i < n; i++) out += text(view[i]) + " "
    for (let i = 0; i <= n; i++) out += text(view[i]) + ";"
  }
console.log(out)
`);
	});

	test("code after a loop finds every value where it left it, also when a read in the loop gave no Number", async () => {
		await agreeWithNode(
			`
function pack(crates, count, a, b, c, d) {
	const lids = new Float64Array(8).fill(1.5);
	const total = a * 2, half = b / 2, label = "crate" + c, box = { d };
	let sum = 0, last;
	for (let i = 0; i < count; i++) {
		last = lids[i];
		sum += last * 2;
		crates.push(i);
	}
	const e = a + b, f = label + e;
	for (let i = 0; i < 3; i++) crates.push(total + half * i, f, box.d);
	return [sum, last, total, half, label, e, f, box, a, b, c, d].join();
}
for (const count of [0, 3, 8, 9, 12]) {
	const crates = [];
	console.log(pack(crates, count, count, 3, "lid", [count]), crates.join());
}
`,
			[undefined, { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" }],
			[[]],
		);
	});

	test("the guard answers again after an overflow left the first version of the code", async () => {
		await everywhere(`
function rows(views, n) {
  let product = 1, out = ""
  for (let r = 0; r < views.length; r++) {
    const view = views[r]
    product = product * 70000
    for (let i = 0; i < n; i++) out += text(view[i]) + " "
    out += text(product) + ";"
  }
  return out
}
function later(first, second, n) {
  let product = 1, out = ""
  for (let i = 0; i < n; i++) { product = product * 70000; out += text(first[i]) + " " }
  for (let i = 0; i < n; i++) { second[i] = first[i]; out += text(second[i]) + "/" + product + " " }
  return out
}
const tracked = new Uint8Array(new ArrayBuffer(2, { maxByteLength: 8 }))
const views = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]), new Float64Array([0.5, 1.5]), tracked,
  new BigInt64Array([7n, 8n]), new Int16Array([9]), new Float32Array([1.5, 2.5, 3.5]), [1.25, "x"]]
console.log(rows(views, 3), rows(views.toReversed(), 3))
for (const first of views) for (const second of views)
  console.log(attempt(() => later(first, second, 3)))
`);
	});

	test("loops nested past what the search for proofs climbs read what is there", async () => {
		const depth = 40;
		const opened = Array.from({ length: depth }, (_, at) => `while (enter(${at})) {`);
		const reads = Array.from(
			{ length: depth },
			() => "sum = sum * 3 + (view[i] ?? 7) | 0",
		);
		await everywhere(`
let entered = new Set(), taken
const enter = (at) => !entered.has(at) && Boolean(entered.add(at))
function nested(view, n, detachAt) {
  let sum = 0
  for (let i = 0; i < n; i++) {
    entered = new Set()
    ${opened.join(" ")}
    ${reads.slice(0, depth / 2).join("; ")}
    if (i === detachAt) taken = view.buffer.transfer()
    ${reads.slice(depth / 2).join("; ")}
    ${"}".repeat(depth)}
  }
  return sum
}
for (const Kind of [Uint8Array, Float64Array, Array])
  console.log(nested(Kind.from([3, 1, 4]), 3, -1), nested(Kind.from([3, 1, 4]), 5, -1))
console.log(nested(Uint8Array.from([3, 1, 4]), 3, 1), nested(Float64Array.from([3, 1, 4]), 3, 0), taken.byteLength)
`);
	});

	test("a loop that leaves early, moves its counter, throws or nests keeps its state", async () => {
		await everywhere(`
function find(view, n, wanted) { for (let i = 0; i < n; i++) if (view[i] === wanted) return i; return -1 }
function pairs(view, n) { let s = 0; for (let i = 0; i < n; i++) { s = s * 10 + view[i]; i++; s = s * 10 + (view[i] ?? 9) } return s }
function rewind(view, n) { let s = "", again = 2; for (let i = 0; i < n; i++) { s += view[i]; if (i === 2 && again-- > 0) i = -1 } return s }
function guarded(view, n, fail) {
  const seen = []
  for (let i = 0; i < n; i++) {
    try { view[i] = i * 2; fail(view, i); seen.push(view[i]) }
    catch (error) { seen.push(error + "@" + i + ":" + view[i]) }
    finally { view[i] += 1 }
  }
  return seen.join()
}
function table(view, rows, columns) {
  let s = 0
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) s = (s * 7 + view[r * columns + c] + view[c] * view[r]) | 0
  return s
}
function overflow(view, n) {
  let product = 1, s = 0
  for (let i = 0; i < n; i++) { product = product * 1000; s += view[i] * product; view[i] = product }
  return s + " " + product
}
for (const Kind of [Uint8Array, Int32Array, Float64Array, Array]) {
  const make = () => Kind.from([3, 1, 4, 1, 5, 9])
  console.log(find(make(), 6, 4), find(make(), 6, 7), pairs(make(), 5), rewind(make(), 6))
  console.log(guarded(make(), 6, (view, i) => { if (i % 2) throw "odd" }))
  if (Kind !== Array)
    console.log(guarded(make(), 6, (view, i) => { if (i === 3) { view.buffer.transfer(); throw "gone" } }))
  console.log(table(make(), 2, 3), table(make(), 0, 3), table(make(), 3, 3), overflow(make(), 6))
}
`);
	});
});
