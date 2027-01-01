import { describe, test } from "vitest";
import { buildsNative } from "../poc/support.ts";
import {
	agreeWithNode,
	agreeWithNodeInBothRootModes,
	setupAllocationTests,
} from "./allocation-testing.ts";

setupAllocationTests();

describe.skipIf(!buildsNative)("values read once while nothing can change them", () => {
	const n = "const n = Number(process.argv[2]);\n";
	const cases: ReadonlyArray<readonly [name: string, source: string]> = [
		[
			"a callback updates a captured variable between two reads",
			`function counter(start) {
	let value = start
	const read = (between) => {
		const before = value
		between()
		return [before, value, value === before]
	}
	return [read, () => { value += 1 }]
}
const [read, bump] = counter(n)
console.log(read(bump), read(() => {}))`,
		],
		[
			"a capture is read around a call and in its handler",
			`const make = (point) => (between) => {
	try {
		return [point.x, between(point), point.x, point === point]
	} catch (error) {
		return [error.message, point.x]
	}
}
const read = make({ x: n })
console.log(read((point) => { point.x++ }), read(() => { throw new Error("stop") }))`,
		],
		[
			"loop closures each keep the binding of their iteration",
			`const reads = []
for (let i = 0; i < 3; i++) {
	reads.push((step) => { const before = i; i += step; return [before, i, i + n, i + n] })
}
console.log(reads.map((read) => read(10)), reads.map((read) => read(0)))`,
		],
		[
			"an async function and a generator read a binding on both sides of a suspension",
			`let shared = n
const settled = { value: n }
async function waits(fixed) {
	const read = async () => {
		const before = [shared, settled.value, typeof fixed, fixed + 1]
		await null
		return [before, shared, settled.value, typeof fixed, fixed + 1]
	}
	const pending = read()
	shared = "later"
	settled.value = "later"
	return pending
}
function* yields(fixed) {
	const own = { value: fixed }
	const before = shared
	const sent = yield own
	return [before, shared, own.value, sent + fixed, sent + fixed]
}
const steps = yields(n)
steps.next().value.value = "changed"
shared = "between"
console.log(steps.next(2).value)
waits(n).then((read) => console.log(read))`,
		],
		[
			"a getter runs for every read",
			`let runs = 0
const counted = { get value() { return ++runs * n } }
const twice = (object) => object.value + object.value
console.log(twice(counted), runs, counted.value, counted.value, runs)`,
		],
		[
			"a proxy sees every read, write and conversion",
			`const log = []
const proxy = new Proxy({ value: n }, {
	get(target, key) { log.push("get " + String(key)); return target[key] },
	set(target, key, value) { log.push("set " + key); target[key] = value; return true },
})
const use = (object) => {
	const own = { value: 1 }
	const before = own.value + object.value + object.value
	object.value = 3
	own.value = object.value
	return [before, own.value, object.value]
}
console.log(use(proxy), proxy + "" === proxy + "", log)`,
		],
		[
			"a write through an alias reaches the other name",
			`const alias = (same) => {
	const first = { value: n, other: "kept" }
	const second = same ? first : { value: "second", other: "" }
	const before = first.value
	second.value = "written"
	return [before, first.value, first.other, second.value]
}
console.log(alias(n > 0), alias(n <= 0))`,
		],
		[
			"a callee that received an object changes, deletes and redefines its properties",
			`const own = (change) => {
	const point = { x: n, y: 1 }
	const before = point.x + point.y
	change(point)
	return [before, point.x, point.y, point.x]
}
let reads = 0
console.log(
	own((point) => { point.x = "written" }),
	own((point) => { delete point.y }),
	own((point) => Object.defineProperty(point, "x", { get: () => ++reads })),
	own(() => {}),
)
try {
	console.log(own(Object.freeze))
	const frozen = { x: n }
	Object.freeze(frozen)
	frozen.x = 1
} catch (error) {
	console.log(error.name)
}`,
		],
		[
			"an unrelated own write keeps the other property's value",
			`const move = (step) => {
	const point = { x: n, y: step }
	const x = point.x
	point.y = x + step
	const y = point.y
	point.x = y
	return [x, point.x, point.y, y]
}
console.log(move(1), move("s"))`,
		],
		[
			"a getter that allocates and throws leaves the values its handler reads",
			`const holder = {
	get value() {
		let list = []
		for (let i = 0; i < 40; i++) list = [list, { i }, "text" + i]
		throw new Error("spent " + list.length)
	},
}
const make = (text) => (object) => {
	const label = text + n
	const own = { label }
	try {
		return [label, object.value, text + n]
	} catch (error) {
		return [error.message, text + n, label, own.label, typeof object, text]
	}
}
const read = make("label ")
console.log(read(holder), read({ value: { nested: 1 } }))`,
		],
		[
			"NaN equals nothing on any path",
			`const test = (x) => {
	const same = x === x
	if (x === x) return [same, !(x !== x), x < 1, !(x >= 1)]
	return [same, x !== x, x !== x, x < 1, x >= 1, x == x]
}
console.log(test(n), test(NaN), test(0 / 0), test("NaN"))
const ordered = (x) => {
	if (x < 1) return "below"
	return x >= 1 ? "above" : "neither"
}
console.log(ordered(n), ordered(NaN), ordered(undefined))`,
		],
		[
			"zeros keep their signs",
			`const signs = (x) => [1 / (x * 0), 1 / (x * -0), 1 / (x * 0), 0 * x === -0 * x]
const equal = (x) => {
	if (x === 0) return [1 / x, x === -0, Object.is(x, -0)]
	return x
}
console.log(signs(n), equal(-0), equal(0), equal(n))`,
		],
		[
			"every conversion of an object runs, in order",
			`const log = []
const make = (name) => ({
	valueOf() { log.push(name); return log.length },
	toString() { log.push(name + " text"); return name },
})
const use = (a, b) => [a + b, a + b, a * 1, +a, +a, \`\${a}\${a}\`, a < b, a < b, a == 9, a == 9, -b, ~b]
console.log(use(make("a"), make("b")), use(n, make("c")), log)`,
		],
		[
			"a join brings another value or another object",
			`const join = (flag, x) => {
	let object = { value: x, kind: "first" }
	let sum = x + 1
	if (flag) {
		object = { value: "other", kind: "second" }
		sum = x + 2
	}
	const before = [object.value, object.kind, sum]
	if (flag) object.value = sum
	return [before, object.value, x + 1, flag ? "yes" : "no"]
}
const again = (limit) => {
	const seen = []
	const state = { step: 0 }
	for (let i = 0; i < limit; i++) {
		seen.push(state.step, i * 2, i * 2)
		state.step = i * 2 + 1
	}
	return [seen, state.step]
}
const given = (limit, change) => {
	const state = { step: 0 }
	const seen = []
	for (let i = 0; i < limit; i++) {
		seen[i] = state.step
		change(state)
	}
	return seen
}
const count = (state) => { state.step++ }
console.log(join(n > 0, n), join(n <= 0, n), again(3), given(3, count))`,
		],
		[
			"a function that takes and gives several fields is called in a handler and in an async function",
			`function pair(p, by) {
	let sum = 0
	for (let i = 0; i < 3; i++) sum += p.x * i
	return { sum: sum + by, difference: p.x - by }
}
const both = (x) => pair({ x }, 1).sum + pair({ x }, 2).difference
const handled = (x) => {
	let last
	try {
		last = pair({ x }, 1).sum
		return [pair({ x }, 2).sum, pair({ x }, 3).difference, last]
	} catch (error) {
		return [error.name, last]
	}
}
const awaited = async (x) => {
	const { sum, difference } = pair({ x }, await 4)
	return [sum, difference, pair({ x }, await sum).difference]
}
console.log(both(n), handled(n), handled(Symbol()), handled(2n))
awaited(n).then((seen) => console.log(seen))`,
		],
		[
			"methods go by the layout of a receiver that has it, lacks it or gets it on the way",
			`class Reader {
	constructor(text) { this.text = text; this.at = 0; this.seen = [] }
	peek() { return this.text[this.at] }
	note(from) { this.seen.push(from); if (this.seen.length > 3) this.seen = [this.seen.length] }
	step(by) { const from = this.at; this.at += by; this.note(from); return this.at - from }
	run(limit) {
		let sum = 0
		for (let i = 0; i < limit; i++) { sum += this.step(i); if (this.peek() === "c") sum += 100 }
		return [sum, this.at, this.seen, this.text]
	}
	deep(left) { return left === 0 ? this.at : this.deep(left - 1) + this.step(1) * left + this.at }
	fill(text) { const before = this.at; this.text = text; this.at = 1; this.seen = []; return [before, this.peek(), this.step(1), this.at] }
	endless(depth) { this.at = depth; return this.endless(depth + 1) + this.at }
}
class Longer extends Reader {
	constructor(text) { super(text); this.extra = n }
	note(from) { if (from > 2) delete this.text; super.note(from); this.extra = [from] }
}
const methods = Reader.prototype
const other = { seen: [], at: 5, extra: 1, note(from) { this.at = [this.at, from] } }
const guarded = (run) => { try { return run() } catch (error) { return error.constructor.name } }
for (const reader of [new Reader("abcabc"), new Longer("abcabc"), new Reader([n, "c", "c"])])
	console.log(reader.run(4), reader.deep(6), reader.peek === methods.peek)
console.log(guarded(() => new Longer("abcabc").run(9)), methods.step.call(other, 2), other.at)
console.log(methods.fill.call({ note() {} }, "xyz"), guarded(() => methods.fill.call(Object.freeze({}), "xyz")))
for (const value of [undefined, null, 7, "text", Symbol.iterator, [], () => {}])
	console.log(guarded(() => methods.peek.call(value)), guarded(() => methods.step.call(value, 1)))
const last = new Reader("end")
console.log(guarded(() => last.endless(0)), last.at > 100, last.text, last.seen, last.run(3))`,
		],
		[
			"an object holds two others under one name",
			`const held = (x) => {
	const first = { at: x }, second = { at: x + 1 }
	const outer = { inner: first, inner: second }
	first.at = "first"
	return [outer.inner.at, first.at, second.at]
}
console.log(held(n))`,
		],
		[
			"objects that joined change through an alias, a getter, a throw and a callback",
			`const joined = (flag, between) => {
	const first = { value: n, kind: "first" }
	const second = { kind: "second", value: "other" }
	let object = flag ? first : second
	const before = [object.value, object.value]
	first.value = "alias"
	const written = [object.value, object.kind, object.value]
	if (n < 0) object = { value: "third", kind: "third" }
	try {
		between(object)
		return [before, written, object.value, object.value, object.kind]
	} catch (error) {
		return [before, written, error.message, object.value, object.value, object.kind]
	}
}
let reads = 0
const changes = [
	() => {},
	(object) => { object.value = "callback" },
	(object) => Object.defineProperty(object, "value", { get: () => ++reads }),
	(object) => { delete object.kind; throw new Error("after " + object.value) },
	(object) => { joined(true, (inner) => { inner.value = object.value; object.value = "reentered" }) },
]
for (const change of changes) console.log(joined(true, change), joined(false, change), reads)`,
		],
	];
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const everywhere = async (files: string | Record<string, string>, entry?: string) => {
		await agreeWithNodeInBothRootModes(
			files,
			[["7"], ["-3"], ["abc"]],
			[["7"], ["-3"]],
			stress,
			entry,
		);
	};

	test.each(cases)("%s", async (_, source) => {
		await everywhere(n + source);
	});

	test("one of 400 fields is read after each of 400 joins", async () => {
		const each = (text: (at: number) => string) =>
			Array.from({ length: 400 }, (_, at) => text(at)).join(", ");
		const literal = `{ ${each((at) => `p${at}: a`)} }`;
		await agreeWithNode(
			`const f = (a) => {
	const x = ${literal}
	const y = ${literal}
	return [${each((at) => `(a === ${at} ? x : y).p0`)}]
}
const found = f(Number(process.argv[2]))
console.log(found.length, found.every((value) => value === 3))`,
			undefined,
			[["3"]],
		);
	});

	test("functions with 70 records, arguments, arms or variables", async () => {
		const each = (text: (at: number) => string, by = "\n") =>
			Array.from({ length: 70 }, (_, at) => text(at)).join(by);
		await everywhere(
			`${n}const show = (record) => record.x
const holding = (a) => {
	const all = { ${each((at) => `k${at}: { v: a + ${at} }`, ", ")}, twice: undefined }
	all.k3.v = "written"
	return [${each((at) => `all.k${at}.v`, ", ")}]
}
const late = (see, a) => {
	${each((at) => `const p${at} = { x: a + ${at} }`)}
	let kept = a
	if (see) { kept = 1; see(${each((at) => `p${at}, p${at}`, ", ")}) }
	${each((at) => `const x${at} = p${at}.x`)}
	return [kept, ${each((at) => `x${at}`, ", ")}]
}
const joined = (k) => {
	const a = { x: 1, y: k }, b = { x: 2, y: "b" }
	${each((at) => `a.x = k + ${at}`)}
	let p
	switch (k) { ${each((at) => `case ${at}: p = ${at % 2 ? "a" : "b"}; break;`)} default: p = a }
	if (k > 0) p.x = "joined"
	return [show(p), show(k === 7 ? b : a), a.x, b.x]
}
const constant = (k) => {
	let s, t = 1
	switch (k) { ${each((at) => `case ${at}: s = 1; break;`)} case "abc": s = 2; break; default: s = 1 }
	const off = false
	if (off) t = k
	return [s, s + 1, t + 1]
}
const handled = (g) => {
	${each((at) => `let v${at} = 0`)}
	try { ${each((at) => `v${at} = g(${at})`)} } catch (error) { v0 = error }
	return [${each((at) => `v${at}`, ", ")}]
}
const looped = (rounds) => {
	${each((at) => `let v${at} = ${at}`)}
	while (rounds-- > 0) { ${each((at) => `v${at} = v${(at + 1) % 70} + 1`)} }
	return [${each((at) => `v${at}`, ", ")}]
}
const passed = (g) => {
	const own = (value) => [g.length, value]
	const all = (...given) => given.map((one, at) => one(at)[1]).join()
	return [all(${each(() => "own", ", ")}), own(n)]
}
const write = (...records) => { for (const record of records) record.x += "!" }
console.log(holding(n).join())
console.log(late(undefined, n).join())
console.log(late(write, n).join())
console.log(joined(n).join(), joined(6).join(), constant(n).join(), constant(process.argv[2]).join())
console.log(handled((at) => { if (at === n * 5) throw "thrown"; return at }).join())
console.log(looped(3).join(), passed(show).join())`,
		);
	});

	test("sloppy arguments alias their parameters", async () => {
		await everywhere(
			{
				"main.cjs": `${n}function mapped(x) {
	const before = x + 1
	arguments[0] = "changed"
	return [before, x + 1, x + 1, arguments[0]]
}
function captured(x) {
	const read = () => [x, x]
	const before = read()
	arguments[0] = "changed"
	return [before, read()]
}
console.log(mapped(n), captured(n))`,
			},
			"main.cjs",
		);
	});
});

describe.skipIf(!buildsNative)("what a closure finds in a name", () => {
	const KEEP = `const n = +process.argv[2];
const log = (...all) => console.log(...all);
const kept = [];
const keep = (f) => (kept.push(f), f);
const all = () => {
	const found = kept.map((f) => { try { return f(); } catch (error) { return error.name; } });
	kept.length = 0;
	return found;
};
`;
	const closures = async (source: string, entry?: string) => {
		const files = { [entry ?? "main.js"]: KEEP + source };
		await agreeWithNodeInBothRootModes(
			files,
			[["7"], ["1"]],
			[["7"]],
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			entry,
		);
	};

	test("code that runs in another order than it is written", async () => {
		await closures(`function patterns(a) {
	const [[b = a++] = (keep(() => a), [])] = [];
	const { [(keep(() => a), "c")]: c = (a += 2), d = keep(() => a) } = {};
	log(b, c, d(), a, all());
}
function heads() {
	for (let i = 0; i++ < 3; keep(() => i)) keep(() => i);
	log(all());
	for (let i = 0, step = () => i++; i < 6 && kept.length < 4; step(), i += 2) keep(() => i);
	log(all());
	for (const x of [keep(() => typeof x)]) keep(() => x);
	log(all().length);
	for (const x in { p: 1, q: 2 }) keep(() => x);
	log(all());
}
function clauses(x) {
	switch (x) {
		default:
			let late = x;
			keep(() => late);
		case keep(() => x++):
			keep(() => late);
			x += 5;
			break;
		case 7:
			keep(() => late);
	}
	log(all(), x);
}
function classes(a) {
	class A {
		static first = (a = a + 1);
		static self = A.first;
		own = a;
		#hidden() { return a; }
		read() { return [this.#hidden(), A.first]; }
		static { a++; keep(() => [a, A.self]); }
		[(keep(() => A), "key")]() { return A; }
	}
	const made = new A();
	a *= 2;
	class B extends A {
		constructor() { const early = () => this; keep(early); keep(() => super.read()); log(all()); super(); this.late = early() === this; }
	}
	log(made.own, made.read(), new A().own, new B().late, made.key() === A);
}
function cycle(a) {
	const early = () => odd(a);
	try { log(early()); } catch (error) { log(error.name); }
	const even = (m) => (m <= 0 ? a : odd(m - 1)), odd = (m) => (m <= 0 ? -a : even(m - 1));
	log(even(4), odd(4), early());
}
patterns(n); heads(); clauses(n); clauses(1); classes(n); cycle(n);`);
	});

	test("generators, async functions and handlers", async () => {
		await closures(`function* steps(a) {
	const before = () => a;
	const sent = yield before();
	const after = () => [a, sent, before()];
	yield after();
	try { yield () => sent; } finally { yield after(); }
}
async function waits(a) {
	const before = () => a;
	const b = await before();
	const after = () => [a, b, before()];
	for (const c of [1, 2]) { await c; keep(() => [c, after()]); }
	return all();
}
async function apart(a, mode) {
	let calls = 0;
	const now = () => a + ++calls;
	const later = () => [a, now(), calls];
	const both = { now, later, sum: () => calls + a };
	keep(now);
	if (mode) await a;
	try {
		if (mode > 1) keep(later);
		const got = await (mode > 2 ? Promise.reject(now()) : now());
		return [got, both.later(), both.sum()];
	} catch (error) {
		return [error, later()];
	}
}
function handler(a) {
	const f = () => a;
	try { keep(() => [a, f()]); if (a) throw a; } catch { const g = () => [f(), a]; keep(g); }
	log(all());
}
const walk = steps(n);
log(walk.next().value, walk.next(8).value, walk.next().value(), walk.next().value);
handler(n); handler(0);
waits(n).then(log).then(async () => {
	for (const mode of [0, 1, 2, 3]) log(await apart(n, mode), all());
});`);
	});

	test("what a function makes only where it needs it", async () => {
		await closures(`function guarded(a, ...rest) {
	const seen = () => [a, rest.length, total];
	let total = a;
	if (a > 5) { keep(seen); keep(seen); total++; rest.push(total); }
	return a;
}
function rounds(a) {
	const same = () => a;
	const found = [];
	do { var last = [a, () => last.length]; found.push(same); } while (found.length < 3);
	return [new Set(found).size, last[1](), last === last];
}
function cleanup(a) {
	let count = 0;
	const failed = () => ++count + a;
	try { if (a > 5) throw new Error("no"); } catch { return [failed(), failed(), count]; }
	return count;
}
function* passes(...rest) {
	const first = () => rest.concat(yielded);
	let yielded = 0;
	yielded = yield 1;
	if (yielded) yield first();
	rest.length = 0;
	yield first();
}
function ordered(a) {
	log(typeof later === "function", a);
	if (a > 5) { a = later(a); return a; }
	return [again(), a];
	function later(b) { return again() + b; }
	function again() { return a--; }
}
guarded(n, 1, 2); log(all());
log(rounds(n), cleanup(n), ordered(n));
const walk = passes(n, 3);
log(walk.next().value, walk.next(n > 5 ? 8 : 0).value, walk.next().value);`);
	});

	test("sloppy functions in blocks, mapped arguments and variables beside parameters", async () => {
		await closures(
			`function hoisted(a) {
	log(typeof inner, use());
	{ function inner() { return [a, typeof inner]; } inner(); a++; }
	log(inner());
	inner = 3;
	log(typeof inner, use());
	function use() { return typeof inner + a; }
}
function mapped(a, b) {
	const read = () => [a, b, arguments.length];
	arguments[0] = "changed";
	b = 4;
	return [read(), arguments[1]];
}
function defaults(a, b = () => a, c = (a = 5)) { var a; const inner = () => a; a = 6; return [b(), c, inner()]; }
hoisted(n); log(mapped(n, 2), defaults(n));`,
			"main.cjs",
		);
	});
});

describe.skipIf(!buildsNative)(
	"calls and results resolved before the program runs",
	() => {
		const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
		const everywhere = async (files: string | Record<string, string>, entry?: string) => {
			await agreeWithNodeInBothRootModes(files, [["7"], ["abc"]], [["7"]], stress, entry);
		};
		const n = "const n = +process.argv[2];\n";

		test.each<[name: string, main: string, parse: string]>([
			[
				"a writer that runs later",
				"console.log(parse.read(n)); parse.swap(); console.log(parse.read(n))",
				"exports.read = (s) => [1, s]; exports.swap = () => { exports.read = (s) => [2, s] }",
			],
			[
				"a replaced module.exports",
				"console.log(parse.read(n), Object.keys(parse))",
				"exports.read = () => 1; module.exports = { read: (s) => [2, s] }",
			],
			[
				"a mutation through an alias",
				'const alias = require("./parse.cjs"); console.log(use(n)); alias["re" + "ad"] = (s) => `alias ${s}`; console.log(use(n))',
				"exports.read = (s) => `own ${s}`",
			],
			[
				"a getter export",
				"console.log(use(n), use(n), parse.reads)",
				'exports.reads = 0; Object.defineProperty(exports, "read", { get() { exports.reads++; return (s) => [exports.reads, s] } })',
			],
			[
				"the receiver of a required member",
				'console.log(require("./parse.cjs").read(n), (0, parse.read)(n))',
				'exports.mark = "own"; exports.read = function (s) { return [this?.mark, s] }',
			],
			[
				"an export that throws, with its frames",
				"try { use(n) } catch (error) { console.log(error.message, error.stack.split('\\n').slice(1, 3).map((line) => /(\\w+) \\(/.exec(line)[1])) }",
				"exports.read = function read(s) { throw new Error(`no ${s}`) }",
			],
		])("CommonJS: %s", async (_, main, parse) => {
			await everywhere(
				{
					"main.cjs": `${n}const parse = require("./parse.cjs");
function use(s) { return parse.read(s) }
${main}`,
					"parse.cjs": parse,
				},
				"main.cjs",
			);
		});

		test("CommonJS: a cycle that reads an export before and after it exists", async () => {
			await everywhere(
				{
					"main.cjs": `${n}exports.early = (s) => ["early", s];
const other = require("./other.cjs");
exports.late = (s) => ["late", s];
console.log(other.seen, other.use(n))`,
					"other.cjs": `const main = require("./main.cjs");
exports.use = (s) => [main.early(s), main.late(s)];
try { exports.seen = exports.use(0) } catch (error) { exports.seen = error.name }`,
				},
				"main.cjs",
			);
		});

		const store = `${n}class Store {
	constructor(base) { this.base = base }
	at(i) { return this.base + i }
	use(i) { return this.at(i) }
}
const store = new Store(n);
const use = (i) => store.at(i);
`;
		test.each<[name: string, source: string]>([
			[
				"arguments that replace the method",
				"const replace = () => { Store.prototype.at = () => 0; return 1 }; console.log(store.at(replace()), store.at(1))",
			],
			[
				"an own property that shadows the method",
				"console.log(use(1)); store.at = (i) => `own ${i}`; console.log(use(1), store.use(1)); delete store.at; console.log(use(1))",
			],
			[
				"a subclass that overrides the method",
				"class Sub extends Store { at(i) { return [super.at(i), super.use === this.use] } } console.log(new Sub(2).use(1), store.use(1))",
			],
			[
				"a changed prototype",
				"console.log(use(1)); Store.prototype.at = function (i) { return [this.base, i] }; console.log(use(1)); Object.setPrototypeOf(store, { at: () => 3 }); console.log(use(1))",
			],
			[
				"a getter under the method's name",
				"let reads = 0; Object.defineProperty(Store.prototype, `at`, { get() { reads++; return (i) => i } }); console.log(use(1), use(2), reads)",
			],
			[
				"a proxy receiver",
				"const seen = []; const proxy = new Proxy(store, { get: (o, key, r) => { seen.push(key); return Reflect.get(o, key, r) } }); console.log(Store.prototype.use.call(proxy, 1), seen)",
			],
			[
				"a borrowed method and receiver",
				"const borrowed = { base: `b`, at: store.at, use: store.use }; console.log(borrowed.use(1), store.use.call({ at: () => 9 }, 1)); try { store.use.call({}, 1) } catch (error) { console.log(error.name) } try { store.use.call(null, 1) } catch (error) { console.log(error.name) }",
			],
			[
				"a value that is no longer callable",
				"store.at = 4; try { use(1) } catch (error) { console.log(error instanceof TypeError) }",
			],
			[
				"a method that throws, with its frames",
				"class Bad extends Store { at(i) { throw new RangeError(`at ${i}`) } } const bad = new Bad(1); const run = () => bad.use(n); try { run() } catch (error) { console.log(error.message, error.stack.split(`\\n`).slice(1, 4).map((line) => /(\\w+) \\(/.exec(line)[1])) }",
			],
			[
				"generator and async methods",
				"class Many { *each(i) { yield this; yield i } async later(i) { await 0; return [this === many, i] } } const many = new Many(); const go = async () => { console.log([...many.each(n)][1], await many.later(n)); console.log(many.each(1)[Symbol.toStringTag], many.later(1) instanceof Promise) }; go()",
			],
			[
				"closures of one function over other bindings",
				"const make = (k) => ({ get: () => k }); class Box { constructor(k) { this.get = make(k).get } } const a = new Box(1); const b = new Box(n); const read = (box) => box.get(); console.log(read(a), read(b))",
			],
			[
				"missing, extra and heap arguments",
				"class Args { all(a, b) { return [a, b, arguments.length] } } const args = new Args(); console.log(args.all(), args.all(1), args.all({ n }, [n], `x` + n))",
			],
		])("methods: %s", async (_, source) => {
			await everywhere(store + source);
		});

		// Verifying the heap at each allocation of a full stack takes longer than a run may.
		test("methods: a recursion that never ends", async () => {
			await agreeWithNode(
				"class Endless { down() { return 1 + this.down() } } try { new Endless().down() } catch (error) { console.log(error instanceof RangeError) }",
				undefined,
				[[]],
			);
		});

		test.each<[name: string, source: string]>([
			[
				"a string writer next to a number writer",
				"function token(s) { const t = { end: 1 }; if (s > 5) t.end = `end`; return t } console.log(token(n).end + 1, token(1).end + 1)",
			],
			[
				"a second constructor",
				"class A { end = 1 } class B { end = `b` } const token = (s) => s > 5 ? new A() : new B(); function use(s) { return token(s).end + 1 } console.log(use(n), use(1))",
			],
			[
				"an object that escaped",
				"let kept; function token() { const t = { end: 1 }; kept = t; return t } function use(f) { const t = token(); f(); return t.end + 1 } console.log(use(() => {}), use(() => { kept.end = `kept` }))",
			],
			[
				"a getter that changes a field between the call and its read",
				"let runs = 0; class Token { end = 1; get next() { runs++; this.end = `next`; return 0 } } function token() { return new Token() } class Maker { token() { return new Token() } } const maker = new Maker(); function exact() { const t = token(); t.next; return t.end + 1 } function guarded() { const t = maker.token(); return [t.end + 1, t.next, t.end + 1] } function looped() { const t = token(); let sum = 0; for (let i = 0; i < 3; i++) { sum += t.end + 1; t.next } return sum } console.log(exact(), guarded(), looped(), runs)",
			],
			[
				"two results of one function, of which one runs a getter that changes a field",
				"class Token { end = 1; get next() { this.end = `next`; return 0 } } class Maker { token() { return new Token() } } const maker = new Maker(); function first() { const a = maker.token(), x = a.end + 1, b = maker.token(); b.next; return [x, b.end + 1] } function last() { const b = maker.token(); b.next; const y = b.end + 1, a = maker.token(); return [a.end + 1, y] } console.log(first(), last())",
			],
			[
				"a subclass that adds and redefines a field",
				"class Base { end = 1 } class Sub extends Base { extra = 2; end = `sub` } function token(s) { return s ? new Sub() : new Base() } console.log(token(1).end + 1, token(0).end + 1, token(1).extra + 1)",
			],
			[
				"a constructor that returns another object",
				"class Token { end = 1; constructor(s) { if (s > 5) return { end: `other` } } } function token(s) { return new Token(s) } console.log(token(n).end + 1, token(1).end + 1)",
			],
			[
				"a field read before it is written",
				"class Token { end; constructor(s) { this.before = this.end; this.end = s | 0 } } function token(s) { return new Token(s) } const t = token(n); console.log(token(n).before + 1, token(n).end + 1)",
			],
			[
				"a setter an assignment would reach",
				"class Base { set end(value) {} get end() { return `inherited` } } class Token extends Base { constructor() { super(); this.end = 1 } } function token() { return new Token() } function own() { return { end: 1 } } console.log(token().end + 1, own().end + 1)",
			],
			[
				"a Number result whose method is replaced by one that returns a string",
				"class Size { get size() { return 1 } count(i) { return i | 0 } } const size = new Size(); function use(i) { let sum = 0; for (let k = 0; k < 3; k++) { sum = sum + size.count(i) + 1; if (k === 1) Size.prototype.count = () => `text` } return sum } console.log(use(n))",
			],
			[
				"a Number result of a method that throws inside a handler",
				"class Size { count(i) { if (i > 1) throw new Error(`big`); return i | 0 } } const size = new Size(); function use(i) { let sum = 1; try { sum = size.count(i) + sum } catch (error) { sum = `${error.message} ${sum}` } return sum } console.log(use(n), use(1))",
			],
		])("results: %s", async (_, source) => {
			await everywhere(n + source);
		});
	},
);

describe.skipIf(!buildsNative)("values of which a caller asks only a part", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const everywhere = async (source: string) => {
		await agreeWithNodeInBothRootModes(source, [["7"], ["abc"]], [["7"]], stress);
	};

	test.each<[name: string, source: string]>([
		[
			"a second caller that keeps the object",
			`
function place(i) { return { line: i | 0, column: [i], text: "at " + i } }
const kept = []
const use = (i) => { const at = place(i); return at.line + at.column.length + at.text }
const keep = (i) => { const at = place(i); kept.push(at); return at.line }
console.log(use(n), keep(n), use(1), keep(2))
kept[0].line = "changed"
console.log(kept, kept[0] === kept[1], use(n))`,
		],
		[
			"a field nobody reads whose initializer throws, and what ran before it",
			`
const log = []
const step = (name, value) => { log.push(name); if (value === n) throw new Error(name); return value }
function make(i) { return { a: step("a", 1), unread: step("unread", i), b: step("b", 2) } }
function use(i) { const { a, b } = make(i); return a + b }
for (const i of [n, 0]) {
  try { console.log(use(i)) }
  catch (error) { console.log(error.message, error.stack.split("\\n").slice(1, 4).map((line) => /at (\\w+)/.exec(line)?.[1])) }
}
console.log(log.join())`,
		],
		[
			"a getter, a setter and a prototype in the literal",
			`
let reads = 0
const base = { from: "base" }
function lazy(i) { return { i, get twice() { reads++; return this.i * 2 }, set twice(v) { reads += v } } }
function derived(i) { return { i, __proto__: base } }
function own(i) { return { i, ["__proto__"]: "own" } }
const use = (i) => { const one = lazy(i); return [one.twice, one.twice, derived(i).from, derived(i).i, own(i).i, own(i)["__proto__"]] }
console.log(use(n), use(2), reads)`,
		],
		[
			"a function replaced while the program runs",
			`
function make(i) { return { a: i, b: 1 } }
function use(i) { const made = make(i); return [made.a, made.b] }
console.log(use(n))
make = (i) => ({ a: "replaced", get b() { return i } })
console.log(use(n))`,
		],
		[
			"a recursive factory",
			`
function depth(i, seen) { if (i <= 0) return { size: 0, seen }; const below = depth(i - 1, seen + "," + i); return { size: below.size + 1, seen: below.seen } }
function use(i) { const { size, seen } = depth(i, "s"); return size + seen }
console.log(use(5), use(40).length, use(n))
function endless(i) { const { a, b } = endless(i + 1); return { a: b, b: a } }
try { endless(0).a } catch (error) { console.log(error instanceof RangeError) }`,
		],
		[
			"a result used after a suspension",
			`
function make(i) { return { a: [i], b: { i }, c: i + 0.5 } }
const later = async (i) => { const made = make(i); await null; const a = made.a; await null; return [a, made.b, made.c] }
function* each(i) { const { a, b } = make(i); yield a; yield b; return make(i).c }
later(n).then((all) => console.log(all, [...each(n)]))
const table = { x: 1, y: 2 }
const counted = async () => { const keys = Object.keys(table); await null; table.z = 3; return keys.length + Object.keys(table).length }
counted().then(console.log)`,
		],
		[
			"joins of two functions, and one with a value of another kind",
			`
function near(i) { return { x: i, y: "near" } }
function far(i) { return { y: ["far"], z: 0, x: i * 1.5 } }
function use(i, c) { let at = near(i); if (c) at = far(i); return [at.x, at.y] }
function loop(count) { let at = near(0); for (let i = 0; i < count; i++) at = i % 2 ? near(at.x + 1) : far(at.x + 1); return [at.x, at.y] }
function mixed(i, other) { const at = i > 1 ? near(i) : other; return at.x }
console.log(use(n, 0), use(n, 1), loop(5), loop(0), mixed(2), mixed(0, { x: "other" }))
try { mixed(0) } catch (error) { console.log(error.name) }`,
		],
		[
			"calls inside a handler",
			`
function make(i) { if (i === 1) throw new TypeError("one"); return { a: i, b: [i] } }
function first(i) { let seen = "none"; try { seen = make(i).a } catch (error) { return [seen, error.message] } finally { seen = "done" } return seen }
function both(i) { let seen = 0; try { const { a, b } = make(i); seen = a; seen = b.length } catch (error) { return [seen, error.message] } return seen }
console.log(first(1), first(n), both(1), both(n))`,
		],
		[
			"more fields than arguments, of every kind of value",
			`
function make() { return { a: n, b: -0, c: NaN, d: 0.1, e: "text" + n, f: [n], g: null, h: undefined, i: 7n, j: Symbol.iterator, k: () => n, l: true, m: 2 ** 40 } }
function use() { const { a, b, c, d, e, f, g, h, i, j, k, l, m } = make(); return [a, Object.is(b, -0), c, d + 1, e, f, g, h, i, String(j), k(), l, m + 1] }
function some(x, y, z) { const { m, b, f } = make(x, y, z); return [m, 1 / b, f] }
console.log(use(), some(1, 2, 3))`,
		],
		[
			"a pattern with a default and a nested pattern",
			`
function make(i) { return { a: i > 1 ? i : undefined, inner: { b: i, c: [i, 2] } } }
function use(i) { const { a = "default", inner: { b, c: [, second] } } = make(i); return [a, b, second] }
console.log(use(n), use(0))`,
		],
		[
			"a trace that leaves out the frames up to the function itself",
			`
function make(i, at) { Error.captureStackTrace(at, make); return { a: i, b: [i] } }
const caller = (at) => /at (\\w+)/.exec(at.stack.split("\\n")[1])[1]
function use(i) { const at = {}, { a, b } = make(i, at); return [a, b.length, caller(at)] }
function keep(i) { const at = {}, made = make(i, at); return [made, caller(at)] }
console.log(use(n), keep(n))`,
		],
	])("fields: %s", async (_, source) => {
		await everywhere(`const n = +process.argv[2];${source}`);
	});

	test.each<[name: string, source: string]>([
		[
			"accessors, which values read and keys leave alone",
			`
let reads = 0
const table = { a: 1, get b() { reads++; return this.a }, set c(value) {} }
console.log(keys(table), reads, values(table), reads)
const throws = { get a() { throw new Error("read") }, b: 1 }
console.log(keys(throws), attempt(() => values(throws)))
const grows = { get a() { this.z = 1; delete this.b; return 0 }, b: 2, c: 3 }
console.log(keys(grows), values(grows), keys(grows))`,
		],
		[
			"symbols, deleted, hidden, integer and inherited properties",
			`
const table = { a: 1, [Symbol("s")]: 2, 7: 3, b: 4, "-1": 5 }
delete table.a
Object.defineProperty(table, "hidden", { value: 6, enumerable: false })
const child = Object.create(table, { own: { value: 1, enumerable: true } })
for (const each of [table, child, Object.create(null), Object.freeze({ x: 1 }), new (class { p = 1; #q = 2; m() {} })(n)])
  console.log(keys(each), values(each))
const large = {}
for (let i = 0; i < 300; i++) large["key" + i] = large[i * 3] = i
for (let i = 0; i < 100; i++) delete large["key" + i * 2]
console.log(keys(large), values(large))`,
		],
		[
			"arrays, strings, other exotic objects and primitives",
			`
const list = [1, , 3]
list.name = "list"
class Named extends Array { get extra() { return 1 } }
for (const each of [list, [], Named.of(1, 2), "text", "\\u{1F600}", new String("ab"), 5, n, true, 7n, Symbol.iterator, () => 1, new Map([[1, 2]]), new Uint8Array(3), new Date(0), /x/g])
  console.log(keys(each), values(each))
const own = (function () { return arguments })(1, 2)
console.log(keys(own), values(own), keys(globalThis) === Object.keys(globalThis).length)`,
		],
		[
			"a proxy, with every trap it sees",
			`
const log = []
const traps = new Proxy({}, { get: (_, trap) => (target, ...rest) => { log.push([trap, ...rest.filter((item) => typeof item !== "object").map(String)].join(" ")); return Reflect[trap](target, ...rest) } })
const proxy = new Proxy({ a: 1, get b() { return 2 }, [Symbol("s")]: 3 }, traps)
console.log(keys(proxy), log.splice(0).join())
console.log(values(proxy), log.splice(0).join())
const refuses = new Proxy({}, { ownKeys() { throw new Error("refused") } })
console.log(attempt(() => keys(refuses)), attempt(() => values(refuses)))`,
		],
		[
			"null and undefined",
			"console.log(attempt(() => keys(null)), attempt(() => values(undefined)), attempt(() => keys()))",
		],
		[
			"a change between the call and the read of its length",
			`
function change(table) { const all = Object.keys(table), rest = Object.values(table); table.added = 1; delete table.a; return [all.length, rest.length, Object.keys(table).length] }
console.log(change({ a: 1, b: 2 }), change({}))
function either(table, c) { const all = c ? Object.keys(table) : c === 0 ? Object.values(table) : [1, 2, 3]; return all.length }
console.log(either({ a: 1 }, 1), either({ a: 1 }, 0), either({ a: 1 }))
function required(table) { const { length } = Object.keys(table); return length > 1 ? "many" : length }
console.log(required({ a: 1 }), required({ a: 1, b: 2 }))
function guarded(table) { try { return Object.keys(table).length } catch (error) { return error.name } }
console.log(guarded({ a: 1 }), guarded(null))`,
		],
	])("counts: %s", async (_, source) => {
		await everywhere(`const n = +process.argv[2];
const keys = (value) => Object.keys(value).length
const values = (value) => { const all = Object.values(value); return all.length }
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
${source}`);
	});
});

/** Code for `x` and `pad`. What a pass may add to a function is a share of what it has. */
