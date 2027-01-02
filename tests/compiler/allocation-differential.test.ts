import { readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { buildsNative, prepareHostPack } from "../poc/support.ts";
import {
	agreeWithNode,
	buildAll,
	buildFixtureProducts,
	buildFixtureProductsAfterRestart,
	buildNative,
	buildNativeAndPortable,
	compareWithNode,
	fixtureOptions,
	pack,
	portableProduct,
	report,
	run,
	runProducts,
	runners,
	workspace,
	propertyQueries,
	setupAllocationTests,
} from "./allocation-testing.ts";
import type { Workspace } from "./allocation-testing.ts";
import { repositoryRoot } from "./program.ts";

setupAllocationTests();

let loops: ReturnType<typeof buildAll> | undefined;
const loopProducts = () => (loops ??= buildAll(LOOPS));

describe.skipIf(!buildsNative)("runtime errors in compiled code", () => {
	test("calling a noncallable constant evaluates arguments before throwing", async () => {
		await agreeWithNode(
			`
const f = 1;
function attempt() { f(console.log("argument")); }
try {
  if (process.argv[2]) attempt();
} catch (error) { console.log(error.name); }
console.log("done");
`,
			undefined,
			[[], ["call"]],
		);
	});

	test("assigning to a const evaluates the RHS before throwing", async () => {
		await agreeWithNode(
			`
const value = 3;
let seen = 0;
function attempt() { value = ++seen; }
try {
  if (process.argv[2]) attempt();
} catch (error) { console.log(error.name); }
console.log(value, seen);
`,
			undefined,
			[[], ["assign"]],
		);
	});

	test("a locked global rejects writes after evaluating the RHS", async () => {
		const { space, allocated, spillOnly, image } = await buildAll(`
function attempt() { Number = (console.log("right"), () => 99); }
try {
  if (process.argv[2]) attempt();
} catch (error) {
  console.log(error.name);
}
console.log(Number("7"));
`);
		const runner = runnerForImage(runners, readFileSync(image));
		const lock =
			'data:text/javascript,Object.defineProperty(globalThis,"Number",{writable:false})';
		for (const args of [[], ["assign"]]) {
			const node = run(process.execPath, ["--import", lock, space.entry, ...args]);
			expect(run(allocated, args)).toEqual(node);
			expect(run(spillOnly, args)).toEqual(node);
			expect(run(runner, [image, ...args])).toEqual(node);
		}
	});
});

describe.skipIf(!buildsNative)("mutable primordials", () => {
	let mutablePack: string;
	let mutableRunners: ReturnType<typeof prepareRunner>;
	beforeAll(() => {
		mutablePack = prepareHostPack({ primordials: "mutable" }).packJson;
		mutableRunners = prepareRunner(mutablePack);
	}, 30 * 60_000);

	test.each([
		[
			"observes a rebound global function even when its old result could fold",
			`
			const read = () => Number("27") === 27
			console.log(read())
			Number = () => "Juniper"
			console.log(read())
		`,
		],
		[
			"calls the console method obtained before a mutating argument runs",
			`
			const original = console.log
			function replace() {
				console.log = function (message) {
					original(this === console, "patched", message)
				}
				return "first"
			}
			console.log(replace())
			console.log("second")
		`,
		],
		[
			"answers for the numbers that name properties of an object and for those around them",
			`
const read = (table, key) => table[key];
const range = (from, step, size) => {
	const table = {};
	for (let at = 0; at < size; at++) table[from + at * step] = "v" + (from + at * step);
	return table;
};
const tables = {
	up: range(10, 1, 9), down: range(18, -1, 9), zero: range(0, 1, 6), apart: range(3, 2, 9), few: range(5, 1, 3),
	last: range(4294967294, -1, 7), holed: range(10, 1, 9), headless: range(10, 1, 9), named: Object.assign(range(10, 1, 9), { name: 1 }),
	bare: Object.setPrototypeOf(range(10, 1, 9), null), inheriting: Object.setPrototypeOf(range(10, 1, 9), { 9: "inherited", 30: "far" }),
	behind: Object.setPrototypeOf(range(10, 1, 9), new Proxy({}, { get: (target, key) => "asked for " + key })),
};
delete tables.holed[14];
delete tables.headless[10];
const keys = [0, 1, 4, 5, 8, 9, 10, 14, 18, 19, 27, 30, -1, -10, 4294967287, 4294967288, 4294967294, 4294967295, 10.5];
const show = (when) => {
	for (const name in tables) console.log(when, name, keys.map((key) => String(read(tables[name], key))).join(" "));
};
show("first");
show("again");
Object.defineProperty(Object.prototype, 19, { configurable: true, get() { return "from " + Object.keys(this).length } });
show("inherited");
delete Object.prototype[19];
show("without");
`,
		],
		[
			"reads what an array inherits for its holes, and asks the iteration of the moment",
			`
			const pair = ([a, b]) => a + ":" + b;
			const loop = (m) => { let s = ""; for (const [k, v] of m) s += k + "=" + v + ";"; return s };
			const rest = (l) => { const [a, ...r] = l; return JSON.stringify([a, r]) + (1 in r) };
			Array.prototype[1] = "inherited";
			console.log("hole", pair(["x", , 3]));
			console.log("rest", rest([1, 2, , 4]).length);
			delete Array.prototype[1];
			Array.prototype[2] = "third";
			console.log("rest", rest([1, 2, , 4]));
			delete Array.prototype[2];
			const map = new Map([[1, 2]]);
			const original = Array.prototype[Symbol.iterator];
			Array.prototype[Symbol.iterator] = function* () { yield "own"; yield "iterator" };
			const seen = loop(map);
			Array.prototype[Symbol.iterator] = original;
			console.log("entry", seen);
		`,
		],
		[
			"iterates array literals and entries as the program says",
			`
			const original = Array.prototype[Symbol.iterator]
			const map = new Map([["k", 1]])
			const swap = (a, b) => { [a, b] = [b, a]; return a + ":" + b }
			const named = (p = [1, 2]) => { const q = [p[0], p[1]]; const [x, y] = q; return x + "," + y + "," + q.length }
			const pairs = (source) => { let out = ""; for (const [k, v] of source) out += k + "=" + v + ";"; return out }
			const kinds = (k) => [[k, "b"].includes("a"), [k, 2].join("+"), Math.max(...[1, 2])].join("|")
			const run = () => console.log(swap("a", "b"), named(), pairs(map), pairs([[5, 6]].entries()), kinds("a"))
			run()
			let calls = 0
			Array.prototype[Symbol.iterator] = function () { calls++; const copy = []; for (let i = 0; i < this.length; i++) copy.push(this[i] + "?"); return original.call(copy) }
			run()
			console.log(calls > 0)
			Array.prototype[Symbol.iterator] = original
			Array.prototype.includes = () => "includes"
			Array.prototype.join = function () { return "joined" + this.length }
			run()
			Array.prototype[3] = "inherited"
			const missing = () => { const p = [1, 2]; const [, , , last] = [1, 2, 3, , 5]; return p[3] + last }
			console.log(missing())
		`,
		],
		[
			"finds names that Object.prototype gained and lost",
			`${propertyQueries}
			const plain = { x: 1 }, table = Object.fromEntries(Array.from({ length: 400 }, (_, at) => ["n" + at, at]))
			const report = () => console.log([plain, table].map((object) => about(object, "later")), listed(plain), walked(plain), named(plain))
			report()
			Object.prototype.later = 2; report()
			delete Object.prototype.later; report()
			console.log(Object.keys(write({}, "later", 3)))
			Object.defineProperty(Object.prototype, "later", { configurable: true, get() { return Object.keys(this).length }, set(value) { console.log("set", value) } })
			report()
			console.log(Object.keys(write({}, "later", 4)))
			delete Object.prototype.later; report()
			console.log(Object.keys(write({}, "later", 5)))
		`,
		],
		[
			"keeps the shape's own list of names from what the program puts in the way",
			`${propertyQueries}
			const object = { a: 1, b: 2 }
			const original = Object.keys, iterate = Array.prototype[Symbol.iterator], caught = []
			console.log(all(object))
			Object.keys = (value) => original(value).reverse()
			console.log(listed(object))
			Object.keys = original
			Array.prototype[Symbol.iterator] = function () { caught.push(this); this.push("more"); return iterate.call(this) }
			console.log(listed(object), listed(object))
			Array.prototype[Symbol.iterator] = iterate
			console.log(caught, caught[0] === caught[1], all(object))
			const steps = Object.getPrototypeOf([].values()), next = steps.next
			steps.next = function () { const step = next.call(this); return step.done ? step : { done: false, value: step.value + "!" } }
			console.log(listed(object))
			steps.next = next
			console.log(all(object))
		`,
		],
		[
			"iterates a list of names as the code after its call left iterating",
			`${propertyQueries}
			const object = { a: 1, b: 2 }, iterate = Array.prototype[Symbol.iterator]
			const spoil = () => { Array.prototype[Symbol.iterator] = function () { this.reverse(); return iterate.call(this) } }
			const late = (object) => { const list = Object.keys(object); spoil(); let seen = ""; for (const name of list) seen += name; return seen }
			const seen = [late(object), late(object), late(object)]
			Array.prototype[Symbol.iterator] = iterate
			console.log(seen, all(object))
		`,
		],
		[
			"keeps a list of names that more than the loop reads, and leaves out names that went",
			`
			const own = (object) => { let list, seen = ""; for (const name of (list = Object.keys(object))) seen += name; list.push("extra"); return seen + list.length }
			const left = (object) => { const seen = []; for (const name in object) { seen.push(name); if (name === "a") delete object.b } return seen.join() }
			const other = (object, next) => { const seen = []; for (const name in object) { if (name === "b") object = next; if (Object.hasOwn(object, name)) seen.push(name) } return seen.join() }
			const make = (at) => at % 2 ? { a: 1, b: 2, c: 3 } : { a: 1, b: 2, c: 3, d: 4 }
			for (let at = 0; at < 6; at++) console.log(own(make(at)), left(make(at)), other(make(at), { b: 1 }))
		`,
		],
		[
			"counts what another function in the place of Object.keys returns",
			`
			const keys = (value) => Object.keys(value).length
			const values = (value) => { const all = Object.values(value); return all.length }
			const attempt = (run) => { try { return run() } catch (error) { return error.name } }
			const original = Object.keys
			let reads = 0
			console.log(keys({ a: 1 }), values({ a: 1 }))
			Object.keys = function (value) {
				return this === Object && value === 7 ? { get length() { return ++reads } } : original(value)
			}
			console.log(keys(7), keys(7), keys({ a: 1 }), reads)
			Object.values = original
			console.log(values({ a: 1, get b() { reads++ } }), values("abc"), reads)
			Object.keys = Object.getOwnPropertyNames
			console.log(keys([1, 2]), keys({ a: 1 }))
			Object.keys = () => undefined
			console.log(attempt(() => keys({})))
			Object.keys = 5
			console.log(attempt(() => keys({})))
		`,
		],
		[
			"reads a field that a private record lacks from Object.prototype, and its own ones from itself",
			`
			const missing = (flag) => { const p = flag ? { end: 1 } : { size: 2 }; return p.end }
			const own = (value) => { const p = { end: 0 }; p.end = value; return p.end }
			const added = (value) => { const p = { size: 0 }; p.end = value; return p.end }
			function store(p, enabled) { if (enabled) p.end = 1; return p.end }
			const passed = (enabled) => [store({ size: 2 }, enabled), store({ end: 2 }, enabled)]
			console.log(missing(true), missing(false), own(3), added(4), passed(true), passed(false))
			let writes = 0
			Object.defineProperty(Object.prototype, "end", {
				configurable: true,
				get() { return "inherited " + Object.keys(this) },
				set(value) { writes += value },
			})
			console.log(missing(true), missing(false), own(3), added(4), passed(true), passed(false), writes)
		`,
		],
		[
			"looks up a replaced Math global even after the numeric kernel ran",
			`
			const find = () => Math.max(12, 21)
			console.log(find())
			Math = { max() { return this.label }, label: "Juniper" }
			console.log(find())
		`,
		],
		[
			"reads a Math member accessor defined after the first call",
			`
			const find = () => Math.max(12, 21)
			console.log(find())
			let reads = 0
			Object.defineProperty(Math, "max", {
				get() {
					reads++
					return () => "Juniper"
				}
			})
			console.log(find(), reads)
		`,
		],
		[
			"runs an inherited getter that changes a field of a returned object once",
			`
			const token = () => ({ end: 1 })
			const find = () => {
				const made = token()
				made.next
				return made.end + 1
			}
			console.log(find())
			let reads = 0
			Object.defineProperty(Object.prototype, "next", {
				get() {
					reads++
					this.end = "Juniper"
				}
			})
			console.log(find(), reads)
		`,
		],
		[
			"throws when a previously resolved Math global is deleted",
			`
			const find = () => Math.max(12, 21)
			console.log(find())
			delete globalThis.Math
			try { find() } catch (error) { console.log(error.name) }
		`,
		],
		[
			"reads a replaced Array prototype method on an existing array",
			`
			const items = [9, 12]
			const render = () => items.join(",")
			console.log(render())
			Array.prototype.join = function (separator) { return this[1] + separator + "Juniper" }
			console.log(render())
		`,
		],
	])("%s", async (_name, source) => {
		const { space, image, ...executables } = await buildAll(
			source,
			undefined,
			mutablePack,
		);
		const runner = runnerForImage(mutableRunners, readFileSync(image));
		const node = run(process.execPath, [space.entry]);
		expect(node.status).toBe(0);
		for (const [mode, executable] of Object.entries(executables))
			expect(run(executable, []), mode).toEqual(node);
		expect(run(runner, [image]), "portable").toEqual(node);
	});

	test("the operands of a replaced Math function survive collections in its call", async () => {
		const { space, image, ...executables } = await buildAll(
			`
			const make = (x) => ({ x })
			const pick = (a, b) => Math.max(make(a), make(b))
			console.log(pick(1, 2))
			Math.max = (a, b) => ({ sum: a.x + b.x })
			console.log(pick(1, 2).sum)
		`,
			undefined,
			mutablePack,
			true,
		);
		const runner = runnerForImage(mutableRunners, readFileSync(image));
		const node = run(process.execPath, [space.entry]);
		expect(node.status).toBe(0);
		const collecting = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
		for (const [mode, executable] of Object.entries(executables))
			expect(run(executable, [], collecting), mode).toEqual(node);
		expect(run(runner, [image], collecting), "portable").toEqual(node);
	});

	test("keeps locked and mutable products distinct across rebuilds", () => {
		const space = workspace(`
			try { globalThis.Number = () => "Juniper" } catch {}
			console.log(Number("27"))
		`);
		const native = path.join(space.root, "app");
		for (const [primordials, expected, runtimePack, runtimeRunners] of [
			["locked", "27\n", pack, runners],
			["mutable", "Juniper\n", mutablePack, mutableRunners],
			["locked", "27\n", pack, runners],
		] as const) {
			const image = portableProduct(space, false, primordials);
			buildFixtureProductsAfterRestart([
				{
					...fixtureOptions(space),
					product: "native",
					pack: runtimePack,
					output: native,
				},
				image,
			]);
			const runner = runnerForImage(runtimeRunners, readFileSync(image.output));
			expect(run(native, [])).toEqual({ stdout: expected, status: 0, signal: null });
			expect(run(runner, [image.output])).toEqual({
				stdout: expected,
				status: 0,
				signal: null,
			});
		}
	});
});

async function agreeWithNodeInStoreModes(source: string) {
	await agreeWithNode(
		{
			"main.js": 'import "./sloppy.cjs"; import "./strict.cjs";',
			"sloppy.cjs": source,
			"strict.cjs": `"use strict";\n${source}`,
		},
		undefined,
		[[]],
	);
}

describe.skipIf(!buildsNative)("allocated registers against spill-only frames", () => {
	test("a zero int32 remainder takes the sign of its dividend, whatever the divisor's", async () => {
		await agreeWithNode(
			`
let divisor = -2;
for (let value = -4; value <= 4; value += 4) {
  console.log(value % divisor);
  divisor = -divisor;
}
`,
			undefined,
			[[]],
		);
	});

	test("sums and rotations of int32s stay right where an exit takes over in between", async () => {
		const chains = path.join(repositoryRoot, "tests/local/int32-chains.mjs");
		await agreeWithNode(readFileSync(chains, "utf8"), undefined, [[]]);
	});

	test("integer results agree that overwrite an operand, or that an immediate or an inverse gives", async () => {
		const results = path.join(repositoryRoot, "tests/local/int32-results.mjs");
		await agreeWithNode(readFileSync(results, "utf8"), undefined, [[]]);
	});

	test("elements agree whose keys share one comparison with a length that is too short for some", async () => {
		const elements = path.join(repositoryRoot, "tests/local/bounded-elements.mjs");
		await agreeWithNode(readFileSync(elements, "utf8"), undefined, [[]]);
	});

	test("a spill-only build emits other code than the allocated build sharing its store", async () => {
		const { allocated, spillOnly } = await loopProducts();
		expect(readFileSync(spillOnly).equals(readFileSync(allocated))).toBe(false);
	});

	test("a function agrees that takes more parameters than registers pass, however many it gets", async () => {
		await agreeWithNode(
			`
const functions = [
	(a, b, c, d, e) => [a, b, c, d, e],
	(a, b, c, d, e) => [e, a],
	(a, b = a, c = 3, d = b, e = "e") => [a, b, c, d, e],
	function (a, _b, c, d) { return [d, c, a, arguments.length]; },
	function* (a, b, c, d, e) { yield e; yield d; yield [a, b, c]; },
];
for (const [index, take] of functions.entries())
	for (let count = 0; count <= 6; count++) {
		const passed = Array.from({ length: count }, (_, at) => ({ at }));
		const { 0: a, 1: b, 2: c, 3: d, 4: e, 5: f } = passed;
		const results = [
			take(...passed),
			[
				() => take(),
				() => take(a),
				() => take(a, b),
				() => take(a, b, c),
				() => take(a, b, c, d),
				() => take(a, b, c, d, e),
				() => take(a, b, c, d, e, f),
			][count](),
		];
		for (const result of results) console.log(index, count, JSON.stringify([...result]));
	}
`,
			undefined,
			[[]],
		);
	});

	test("arguments moved into calls and rotated through loop phis agree", async () => {
		await agreeWithNode(ARGUMENT_MOVES);
	});

	test("a function agrees whose own call decides whether its entry is worth it", async () => {
		const file = "tests/local/recursive-fast-entry-cycle.mjs";
		await agreeWithNode(
			readFileSync(path.join(repositoryRoot, file), "utf8"),
			undefined,
			[[]],
		);
	});

	test.each([
		["elements of every kind of view", "typed-array-element-kinds"],
		["private members of objects that may not have them", "private-brands"],
	])("%s agree", async (_, name) => {
		const file = path.join(repositoryRoot, `tests/local/${name}.mjs`);
		await agreeWithNode(readFileSync(file, "utf8"), undefined, [[]]);
	});

	test("private accessors share one brand and use the original receiver", async () => {
		await agreeWithNode(
			`
			class Box {
				#value = 1;
				get #item() { return this.#value; }
				set #item(value) { this.#value = value; }
				static read(box) { return box.#item; }
				static write(box, value) { box.#item = value; }
				static has(box) { return #item in box; }
			}
			class Child extends Box {}
			const child = new Child();
			const unbranded = Object.create(child);
			Box.write(child, 8);
			console.log(Box.read(child), Box.has(child), Box.has(unbranded));
			try { Box.read(unbranded); } catch (error) { console.log(error.name); }
		`,
			undefined,
			[[]],
		);
	});

	test("static private accessors are installed before static fields and require their own brand", async () => {
		await agreeWithNode(
			`
			let value = 1;
			class Base {
				static initial = this.#item;
				static set #item(next) { value = next; }
				static get #item() { return value; }
				static read() { return this.#item; }
				static write(next) { this.#item = next; }
			}
			class Child extends Base {}
			Base.write(2);
			console.log(Base.initial, Base.read());
			try { Child.read(); } catch (error) { console.log(error.name); }
		`,
			undefined,
			[[]],
		);
	});

	test("missing private getter and setter throw at access time", async () => {
		await agreeWithNode(
			`
			class C {
				get #readonly() { return 1; }
				set #writeonly(value) { console.log(value); }
				read() { return this.#writeonly; }
				write() { this.#readonly = 3; }
			}
			const c = new C();
			try { c.read(); } catch (error) { console.log(error.name, error.message); }
			try { c.write(); } catch (error) { console.log(error.name, error.message); }
		`,
			undefined,
			[[]],
		);
	});

	test("nested arrows keep super's home and the original receiver", async () => {
		await agreeWithNode(
			`
			class Base {
				get item() { return this.value; }
				set item(value) { this.value = value; }
				read() { return this.value * 2; }
				static label() { return this.name; }
			}
			class Child extends Base {
				arrow() { return () => (value) => { super.item = value; return super.item + super.read(); }; }
				static labelArrow = () => super.label();
			}
			const fn = new Child().arrow()();
			console.log(fn.call({ value: 100 }, 4), Child.labelArrow());
			Object.setPrototypeOf(Child.prototype, { item: 1, read() { return this.item; } });
			console.log(fn(3));
		`,
			undefined,
			[[]],
		);
	});

	test("an arrow's super call binds the enclosing derived constructor receiver", async () => {
		await agreeWithNode(
			`
			const field = 12;
			class Base { constructor(value) { this.value = value; this.target = new.target.name; } }
			class Child extends Base {
				field = field;
				constructor(field) {
					const read = () => this.value;
					const create = () => (field) => super(field + 1);
					try { read(); } catch (error) { console.log(error.name); }
					const result = create()(field);
					console.log(result === this, read());
				}
			}
			const child = new Child(3);
			console.log(child.field, child.target);
		`,
			undefined,
			[[]],
		);
	});

	test("a super() run by the parent constructor makes the outer super() throw", async () => {
		await agreeWithNode(
			`
			let constructed = 0;
			class Base { constructor(callback) { constructed++; if (callback) callback(); } }
			class Child extends Base {
				constructor(spread) {
					const inner = () => super();
					try {
						if (spread) super(...[inner]); else super(inner);
						console.log("bound twice");
					} catch (error) {
						console.log(error.name, constructed, this instanceof Child);
					}
				}
			}
			new Child(false);
			new Child(true);
		`,
			undefined,
			[[]],
		);
	});

	test("an object method's arrow uses the method's home after the method is borrowed", async () => {
		await agreeWithNode(
			`
			const proto = { get item() { return this.value; } };
			const home = { __proto__: proto, arrow() { return () => super.item; } };
			const other = { value: 7, arrow: home.arrow };
			const read = other.arrow();
			console.log(read());
			Object.setPrototypeOf(home, { get item() { return this.value * 2; } });
			console.log(read());
		`,
			undefined,
			[[]],
		);
	});

	test("BigInt updates coerce once and preserve the postfix value", async () => {
		await agreeWithNode(
			`
			let conversions = 0;
			let value = { [Symbol.toPrimitive]() { conversions++; return 9007199254740993n; } };
			console.log(String(value++), String(value), conversions);
			console.log(String(--value), typeof value);
			console.log(String(value *= 2n), String(value >>= 1n));
		`,
			undefined,
			[[]],
		);
	});

	test("BigInt member updates read and write through accessors in order", async () => {
		await agreeWithNode(
			`
			let value = 10n;
			const object = {
				get item() { console.log('get'); return value; },
				set item(next) { console.log('set', typeof next); value = next; },
			};
			console.log(String(object.item--), String(value));
			console.log(String(++object.item), String(value));
			console.log(String(object.item += 8n));
		`,
			undefined,
			[[]],
		);
	});

	test("object spread reads enumerable own keys in order and defines data properties", async () => {
		await agreeWithNode(
			`
			const marker = Symbol('marker');
			const source = {
				get x() { console.log('get x'); return 3; },
				get 1() { console.log('get index'); return 4; },
				[marker]: 5, ['__proto__']: 6,
			};
			Object.setPrototypeOf(source, { inherited: 7 });
			Object.defineProperty(source, 'hidden', { value: 8 });
			function last() { console.log('last'); return 9; }
			const copy = { set x(value) { console.log('setter', value); }, ...source,
				...null, ...'xy', last: last() };
			console.log(Object.keys(copy).join(','), copy.x, copy[marker], copy['__proto__']);
			console.log(copy[0], copy[1], copy.inherited, copy.hidden, Object.getPrototypeOf(copy) === Object.prototype);
		`,
			undefined,
			[[]],
		);
	});

	test("a spread of literals adds the fields of the one that applies, in order", async () => {
		await agreeWithNode(
			`
			const log = (value) => (console.log("made", value), value);
			const show = (object) => console.log(JSON.stringify(
				Object.entries(Object.getOwnPropertyDescriptors(object)).map(([key, d]) =>
					[key, String(d.value), d.writable, d.enumerable, d.configurable])));
			const read = { get lid() { return log("read"); } };
			for (const crate of [undefined, 1, 0, "", "ab", null, false, NaN, 5n]) {
				show({ a: 1, ...(crate === undefined ? {} : { crate }), b: 2 });
				show({ a: 1, ...(crate && { a: log(3), 7: 1, b: log(2), 3: 4 }), 5: 1 });
				show({ ...(crate ? { a: 1 } : crate === undefined ? { b: 2 } : { ...read, [log("k")]: log(4) }), c: 0 });
				show({ ...{ a: 1, ...{ b: 2, ...(crate && { d: 3 }) } }, a: 4 });
				show({ ...(log(crate) ? { a: 1 } : { get a() { return log(9); } }) });
				show({ ...(crate ? { __proto__: { inherited: 1 }, a: 1 } : { ["__proto__"]: 5 }) });
			}
			const { shelve, Shelf } = { ...(log(1) ? { shelve: () => {}, Shelf: class {} } : {}) };
			console.log(shelve.name, Shelf.name);
			function* filled(isFull) {
				return { a: yield 1, ...(isFull ? { b: yield 2, c: yield 3 } : {}), d: yield 4 };
			}
			for (const isFull of [false, true]) {
				const steps = filled(isFull);
				let step = steps.next(), given = 10;
				while (!step.done) step = steps.next(given++);
				show(step.value);
			}
			try {
				show({ a: 1, ...(log(1) ? { b: (() => { throw new Error("full"); })() } : {}) });
			} catch (error) { console.log(error.message); }
			show({ set lid(value) { console.log("setter", value); }, ...(log(1) ? { lid: 1 } : {}) });
		`,
			undefined,
			[[]],
		);
	});

	test("an object keeps every field that code adds to its literal", async () => {
		await agreeWithNode(
			`
			const kept = [];
			const show = (object) => JSON.stringify([Object.keys(object), Object.values(object)]);
			function shelf(at) {
				const none = {};
				if (at % 2) none.lid = [at];
				none.label = "crate" + at;
				if (at % 3) none.next = { at };
				const some = { a: at, b: at / 2, set l(value) { this.k.push(value); } };
				if (at % 2) some.c = none;
				some.d = at + 0.5;
				some.a = [some.a];
				some.e = 1; some.f = 2; some.g = 3; some.h = 4; some.i = 5; some.j = 6; some.k = [7]; some.l = at;
				if (at % 5 === 0) delete some.b;
				if (at % 7 === 0) Object.freeze(some);
				try { some.late = at; } catch (error) { console.log(error.name); }
				return { none, some };
			}
			for (let at = 0; at < 400; at++) {
				const made = shelf(at);
				if (at % 23 === 0) kept.push(made);
			}
			for (const { none, some } of kept) console.log(show(none), show(some), "lid" in none);
		`,
			[undefined, { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" }],
			[[]],
		);
	});

	test("int32 and double operators, overflow, -0 and Math calls agree", async () => {
		await agreeWithNode(NUMBERS);
	});

	test("a call leaves what the caller was called with alone, whatever the callee writes", async () => {
		await agreeWithNode(
			`
function count() { return arguments.length; }
function both(first) { const inner = count(); return arguments.length * 10 + inner + first; }
console.log(both(1, 2, 3), both(1), both(0, 1, 2, 3, 4, 5));
`,
			undefined,
			[[]],
		);
	});

	test("a call keeps the function it calls while it passes arguments that need memory", async () => {
		await agreeWithNode(
			`
const words = [1, 2, 3, 4, 5];
const plain = (call, w) => call(w[0], w[1], w[2], w[3], w[4]);
const method = (object, w) => object.take(w[0], w[1], () => "last", w[3]);
const halves = (object, a, b) => object.take(a / 2, b * 1.5, a, b, a + b);
const create = (Class, w) => new Class(w[0], w[1], w[2], w[3]).kept;
const text = (all) => all.map((one) => (typeof one === "function" ? one() : one)).join();
const objects = [
	{ tag: "a", take(...all) { return this.tag + text(all); } },
	{ tag: "b", take(a, b, c, d) { return this.tag + text([d, c, b, a]); } },
	{ tag: "c", take: (a) => a },
];
class Keeps { constructor(...all) { this.kept = text(all); } }
function Sums(a, b, c, d) { this.kept = a + b + c + d; }
for (let round = 0; round < 3; round++) {
	console.log(plain((a, b, c, d, e) => text([e, d, c, b, a]), words), plain(Math.max, words));
	for (const object of objects) console.log(method(object, words), halves(object, round, 3));
	console.log(create(Keeps, words), create(Sums, words));
}
`,
			undefined,
			[[]],
		);
	});

	test("loops agree whose bounds stay unknown, and counters that stop at the end of int32 or pass it", async () => {
		await agreeWithNode(
			`
// Each variable feeds the others, so nothing about one of them can be told in time.
function tangled() {
  const seen = [];
  let p = 1, q = 2, r = 3, s = 5, trail = 0;
  for (let i = 0; i < 60; i++) {
    const t = q - r;
    q = r - s; r = s - p; s = p - t; p = t;
    trail = (trail + i * 1000) % 977;
    if (i % 12 === 11) seen.push(p, q, r, s, trail);
  }
  return seen.join();
}
function edge(rounds) {
  let a = 2147483640, b = 2147483646, c = -2147483640, d = 7;
  for (let i = 0; i < rounds; i++) {
    const t = b - d;
    b = a - 1; a = d - c; c = t - a; d = c - b;
  }
  return [a, b, c, d].join();
}
function up() { let n = 0; for (let i = 2147483645; i < 2147483647; i++) n += i; return n }
function past() { let last = 0; for (let i = 2147483645; i <= 2147483647; i++) { last = i + 1; if (last > 2147483649) break } return last }
function down() { let last = 0; for (let i = -2147483646; i >= -2147483648; i--) last = i - 1; return last }
function twice() { const all = []; for (let i = 1; i < 2147483647; i *= 2) all.push(i * 2); return all.join() }
console.log(tangled(), up(), past(), down(), twice());
for (let rounds = 0; rounds < 9; rounds++) console.log(edge(rounds));
`,
			undefined,
			[[]],
		);
	});

	test("integers agree that wrap around, are a uint32 or leave a remainder, also when an operand is none", async () => {
		await agreeWithNode(
			`
const bytes = Uint8Array.from({ length: 64 }, (_, i) => i * 37);
const words = Uint32Array.from({ length: 64 }, (_, i) => Math.imul(i + 1, 0x9e3779b1));
const text = "The quick brown fox";
const show = (value) => (Object.is(value, -0) ? "-0" : typeof value === "bigint" ? value + "n" : String(value));
const hashes = {
  signed(h, m) { for (let i = 0; i < 40; i++) h = (h * 31 + text.charCodeAt(i % 19)) | 0; return h },
  unsigned(h, m) { for (let i = 0; i < 40; i++) h = ((h << 5) + h + bytes[i]) >>> 0; return h },
  fnv(h, m) { for (let i = 0; i < 40; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0; return h },
  shifts(h, m) { let sum = 0; for (let i = 0; i < 40; i++) { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; sum += h >>> 0 } return sum },
  generator(h, m) { for (let i = 0; i < 40; i++) h = (h * 1664525 + 1013904223) >>> 0; return h },
  inexact(h, m) { for (let i = 0; i < 40; i++) h = (h * 16777619 + 1) >>> 0; return h },
  multiplied(h, m) { for (let i = 0; i < 40; i++) h = (h * 48271) % 2147483647; return h },
  uint32Divisor(h, m) { for (let i = 0; i < 40; i++) h = (h * 69069 + 1) % 4294967296; return h },
  signOfZero(h, m) { let last = 1; for (let i = -3; i < 3; i++) last = (i * 65536 * m) % 65536; return last },
  divisor(h, m) { let sum = 0; for (let i = 1; i < 40; i++) sum = (sum + (h * i >>> 0)) % m; return sum },
  words(h, m) { let sum = 0; for (let i = 0; i < 40; i++) { sum += words[i]; words[i] = words[i] * 3 + h } return sum + words[7] },
  difference(h, m) { let sum = 0; for (let i = 0; i < 40; i++) sum = (sum - words[i] * 5 + (h >>> 0)) & -8; return sum },
  counter(h, m) { let seen = 0; for (let i = 4294967290; i >>> 0 > 100; i++) seen = seen * 3 + i | 0; return seen },
  choice(h, m) { let x = 0; for (let i = 0; i < 40; i++) x = (i & 1 ? h >>> 0 : 4294967296) - x | 0; return x },
  mixed(h, m) { let x = 1; for (let i = 0; i < 9; i++) x = ((x * 33 + (i === 5 ? m : i)) ^ h) >>> 0; return x },
};
const objects = [{ valueOf() { console.log("asked"); return 77; } }, { valueOf: () => 5n }];
for (const [name, hash] of Object.entries(hashes))
  for (const [h, m] of [[5381, 7], [0, -1], [-1, 65521], [0x811c9dc5, 0], [4294967295, 2147483648], [0.5, 2.5], [-0, "9"], [1e300, NaN], [3n, 2n], [1, 2n], [objects[0], objects[0]], [1, objects[1]]]) {
    let result;
    try { result = show(hash(h, m)) } catch (error) { result = error.name }
    console.log(name, result);
  }
`,
			undefined,
			[[]],
		);
	});

	test("the reader of a text agrees whose text or place turns out to be something else", async () => {
		await agreeWithNode(
			`
const seen = []
class Reader {
	constructor(text, at) { this.text = text; this.at = at; this.before = undefined; this.column = 0 }
	next() {
		const { text, at } = this
		this.before = at
		this.at = at + 1
		if (at >= text.length) return -1
		const unit = text.charCodeAt(at)
		this.column++
		if (unit < 0xd800) return unit
		const low = text.charCodeAt(at + 1)
		this.at = at + 2
		return (unit - 0xd800) * 1024 + low - 0xdc00 + 0x10000
	}
}
const guarded = (text, at) => {
	try {
		return at < text.length ? text.charCodeAt(at) * text.charCodeAt(at + 1) : at + 2
	} catch (error) {
		const { name } = error
		return name.length + name.charCodeAt(0) + name.trim() + (at > 1 ? at - 1 : 0)
	}
}
const search = (text, at, unit) => {
	while (at < text.length && text.charCodeAt(at) !== unit) at = at + 1
	return at + 1
}
const shown = (value) => Object.is(value, -0) ? "-0" : typeof value === "object" ? "object" : typeof value + " " + String(value)
const asks = (name, value) => ({ [Symbol.toPrimitive](hint) { seen.push(name + " " + hint); return value } })
const other = {
	get length() { seen.push("length"); return 3 },
	charCodeAt(at) { seen.push("unit " + shown(at)); return asks("unit", 70) },
}
const n = process.argv.length
const texts = ["ab\u{1f600}c", "\u{1f600}", "", other, { length: 9, charCodeAt: () => 65.5 }, Object("wrapped"), [1, 2], null, undefined, n]
const places = [0, n, 2, -1, 0.5, -0, NaN, 2147483647, 4294967296.5, "1", "x", 1n, undefined, null, asks("place", 1), Symbol.iterator]
for (const text of texts)
	for (const place of places) {
		for (const read of [guarded, (text, at) => search(text, at, 98)]) {
			try { seen.push(shown(read(text, place))) } catch (error) { seen.push(error.constructor.name) }
		}
		const reader = new Reader(text, place)
		for (let turn = 0; turn < 3; turn++) {
			try { seen.push(shown(reader.next())) } catch (error) { seen.push(error.constructor.name) }
			seen.push(shown(reader.before), shown(reader.at), reader.column)
		}
		console.log(seen.splice(0).join())
	}
`,
		);
	});

	describe("array mutation and Math calls", () => {
		test("push leaves a hole absent", async () => {
			await agreeWithNode(
				`
const baskets = [4, , 7];
console.log(baskets.push(9), 1 in baskets, baskets[3]);
`,
				undefined,
				[[]],
			);
		});

		test("pop reads an inherited index after the prototype changes", async () => {
			await agreeWithNode(
				`
function take(baskets) { return baskets.pop(); }
const baskets = [4, 7];
console.log(take(baskets));
baskets.length = 2;
const prototype = Object.create(Array.prototype, {
  1: { get() { console.log("inherited"); return 11; } },
});
Object.setPrototypeOf(baskets, prototype);
console.log(take(baskets), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("push uses an inherited index setter after the prototype changes", async () => {
			await agreeWithNode(
				`
function add(baskets, parcel) { return baskets.push(parcel); }
const baskets = [4];
console.log(add(baskets, 7));
const prototype = Object.create(Array.prototype);
Object.setPrototypeOf(baskets, prototype);
Object.defineProperty(prototype, "2", {
  set(parcel) { console.log("inherited", parcel, this === baskets); },
});
console.log(add(baskets, 11), Object.hasOwn(baskets, "2"), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("pop reads and deletes an accessor in a non-dense array", async () => {
			await agreeWithNode(
				`
const baskets = [4];
Object.defineProperty(baskets, "4", {
  configurable: true,
  get() { console.log("own"); return 7; },
});
console.log(baskets.pop(), baskets.length, Object.hasOwn(baskets, "4"));
`,
				undefined,
				[[]],
			);
		});

		test("push rejects a non-writable length before creating the index", async () => {
			await agreeWithNode(
				`
const baskets = [4];
Object.defineProperty(baskets, "length", { writable: false });
try { baskets.push(7); } catch (error) { console.log(error.name); }
console.log(baskets.length, 1 in baskets);
`,
				undefined,
				[[]],
			);
		});

		test("pop deletes the own index before a non-writable length rejects the update", async () => {
			await agreeWithNode(
				`
const baskets = [4, 7];
Object.defineProperty(baskets, "length", { writable: false });
try { baskets.pop(); } catch (error) { console.log(error.name); }
console.log(baskets.length, 1 in baskets);
`,
				undefined,
				[[]],
			);
		});

		test.each(["push", "pop"])("%s rejects a frozen array", async (method) => {
			await agreeWithNode(
				`
const baskets = Object.freeze([4, 7]);
try { baskets.${method}(${method === "push" ? "11" : ""}); }
catch (error) { console.log(error.name); }
console.log(baskets.length, baskets[1]);
`,
				undefined,
				[[]],
			);
		});

		test.each(["push", "pop"])("%s never consults array species", async (method) => {
			await agreeWithNode(
				`
const baskets = [4, 7];
baskets.constructor = {
  get [Symbol.species]() { throw new Error("species was read"); },
};
console.log(baskets.${method}(${method === "push" ? "11" : ""}), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("a shadowing push getter runs before the argument and its method keeps the receiver", async () => {
			await agreeWithNode(
				`
const baskets = [4];
function add() {
  return baskets.push((console.log("argument"), 7));
}
console.log(add());
Object.defineProperty(baskets, "push", { get() {
  console.log("getter");
  return function (parcel) { return this[0] + parcel; };
} });
console.log(add(), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("push and pop retain a heap value across a collection", async () => {
			await agreeWithNode(
				`
const baskets = [4];
baskets.push(7);
baskets.pop();
baskets.push({ parcel: 11 });
const scratch = [];
for (let index = 0; index < 32; index++) scratch.push({ index });
console.log(baskets.pop().parcel, scratch.length);
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});

		test("Math.max converts both operands in order even when the first becomes NaN", async () => {
			await agreeWithNode(
				`
function maximum(values) { return Math.max(values[0], values[1]); }
console.log(Number.isNaN(maximum([
  { valueOf() { console.log("first"); return NaN; } },
  { valueOf() { console.log("second"); return 7; } },
])));
`,
				undefined,
				[[]],
			);
		});

		test("Math.max propagates NaN and prefers positive zero", async () => {
			await agreeWithNode(
				`
function maximum(values) { return Math.max(values[0], values[1]); }
console.log(Number.isNaN(maximum([NaN, 7])));
console.log(Object.is(maximum([-0, -0]), -0), Object.is(maximum([-0, 0]), 0));
`,
				undefined,
				[[]],
			);
		});

		test("Math.trunc calls valueOf exactly once", async () => {
			await agreeWithNode(
				`
const measurements = [{ valueOf() { console.log("coerce"); return -7.5; } }];
console.log(Math.trunc(measurements[0]));
`,
				undefined,
				[[]],
			);
		});

		test("Math.trunc preserves NaN and the sign of a negative value truncated to zero", async () => {
			await agreeWithNode(
				`
function truncate(values) { return Math.trunc(values[0]); }
console.log(Number.isNaN(truncate([NaN])));
console.log(Object.is(truncate([-0.5]), -0), Object.is(truncate([-0]), -0));
`,
				undefined,
				[[]],
			);
		});
	});

	test("loops that nothing reaches leave the code around them as it is", async () => {
		await agreeWithNode(
			`
function returned(a, b) { return a; while (b) ; return b; }
function thrown(a, b) { try { throw a; for (; b;) ; } catch (error) { return error; } return b; }
function left(a, b) { while (a) { break; do ; while (b); } return a; }
const from = process.argv.length;
console.log(returned(from + 1), thrown(from + 2), left(from + 3));
`,
			undefined,
			[[]],
		);
	});

	test("calls, recursion, returns and values live across calls agree", async () => {
		await agreeWithNode(CALLS);
	});

	test("values reaching catch and finally handlers through exception edges agree", async () => {
		await agreeWithNode(EXCEPTIONS);
	});

	test("nested loops with break, continue and more live values than registers agree", async () => {
		compareWithNode(await loopProducts());
	});

	test("bitwise, shift and exponent operators on int32s, doubles, conversions and BigInts agree", async () => {
		await agreeWithNode(OPERATORS);
	});

	test("free globals read, assign, update and throw ReferenceError as in Node", async () => {
		await agreeWithNode(GLOBALS);
	});

	test("string and template values, concatenation, comparison and string methods agree", async () => {
		await agreeWithNode(STRINGS);
	});

	test("constructors, receivers, function values and spread arguments agree", async () => {
		await agreeWithNode(CONSTRUCTION);
	});

	test("switch, optional chaining and nullish coalescing agree", async () => {
		await agreeWithNode(BRANCHING);
	});

	test("for-of loops step and close iterators as in Node", async () => {
		await agreeWithNode(ITERATION);
	});

	test.each([
		["conservative", false],
		["exact", true],
	])(
		"loops keep their place while they nest, recurse and collect with %s roots",
		async (_, exact) => {
			await agreeWithNode(
				PLACES_OF_LOOPS,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
				undefined,
				exact,
			);
		},
	);

	test("an array nothing else holds is collected once its loop or pattern ended, while the function goes on", async () => {
		const words = Array.from({ length: 64 }, (_, index) => `word${index}`);
		const space = workspace(`
			const buffers = () => Array.from({ length: 8 }, () => new ArrayBuffer(1 << 20));
			/** Leaves Numbers in the stack, where the frames of earlier calls had the array. */
			function overwrite(depth) {
				const ${words.map((word, index) => `${word} = depth / ${index + 3}`).join(", ")};
				if (depth > 0) overwrite(depth - 1);
				return ${words.join(" + ")};
			}
			function live() {
				globalThis.__mal_collect_garbage();
				return process.memoryUsage().arrayBuffers >> 20;
			}
			function finished() {
				let bytes = 0;
				for (const buffer of buffers()) bytes += buffer.byteLength;
				overwrite(8);
				return live();
			}
			function left() {
				for (const buffer of buffers()) if (buffer.byteLength > 0) break;
				overwrite(8);
				return live();
			}
			function compared(given) {
				for (const buffer of buffers()) if (buffer === given) break;
				overwrite(8);
				return live();
			}
			function searched(make) {
				for (const buffer of make()) if (buffer === null) break;
				overwrite(8);
				return live();
			}
			const search = () => searched(() => [new ArrayBuffer(8 << 20), null]);
			const searches = [];
			for (let turn = 0; turn < 3; turn++) {
				// The frame of a search has a word that only some of its calls write.
				overwrite(8);
				searches.push(search());
			}
			function pattern() {
				const [{ byteLength }] = buffers();
				overwrite(8);
				return live();
			}
			console.log([finished(), left(), compared(live), Math.min(...searches), pattern()].map((count) => count < 3).join());
		`);
		const native = path.join(space.root, "app");
		await buildNative(space, native);
		// A register may still hold the last buffer that was read.
		expect(run(native, [], { MAL_HOST_GC: "1" })).toEqual({
			stdout: "true,true,true,true,true\n",
			status: 0,
			signal: null,
		});
	});

	test("object and array patterns with defaults and rest, and rest parameters, agree", async () => {
		await agreeWithNode(PATTERNS);
	});

	test("class methods, accessors and fields use the derived receiver and new.target", async () => {
		await agreeWithNode(
			{
				"base.js": `export class Base {
  static label = "base"
  n = 1
  constructor(value) { this.n += value; this.target = new.target.name }
  get doubled() { return this.n * 2 }
  set doubled(value) { this.n = value / 2 }
  describe() { return this.target + ":" + this.doubled }
  static describe() { return this.label }
}
`,
				"main.js": `import { Base } from "./base.js"
let order = ""
function key() { order += "key "; return "extra" }
class Child extends Base {
  static label = order + "child";
  [key()] = this.n + 3
  constructor(value) { super(value); super.doubled = this.doubled + 4 }
  describe() { return super.describe() + ":" + this.extra }
  static describe() { return super.describe() + "!" }
}
class Grandchild extends Child {}
const result = new Grandchild(5)
console.log(result.describe(), Child.describe())
console.log(result instanceof Grandchild, result instanceof Child, result instanceof Base, Base instanceof Child)
console.log(Object.keys(result).join(","), Object.keys(Child.prototype).join(","), new Base(2).target)
`,
			},
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("instanceof invokes a custom hook and preserves the invalid operand error", async () => {
		await agreeWithNode(
			`
class Checker { static [Symbol.hasInstance](value) { return value === 4 } }
class Point {}
console.log(new Point() instanceof Point, 4 instanceof Checker, 3 instanceof Checker)
try { console.log(0 instanceof 7) } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("private fields keep distinct brands, including on derived instances", async () => {
		await agreeWithNode(
			`
const outer = 8
class Base {
  #n = outer
  constructor(outer) { this.#n += outer }
  update() { return ++this.#n }
  static owns(value) { return #n in value }
}
class Child extends Base {
  #n = outer * 2
  constructor(outer) { super(outer) }
  read() { return this.#n }
  static owns(value) { return #n in value }
}
const base = new Base(2)
const child = new Child(3)
console.log(base.update(), child.update(), child.read())
console.log(Base.owns(base), Base.owns(child), Child.owns(base), Child.owns(child))
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("class constructor and derived receiver errors match Node", async () => {
		await agreeWithNode(
			`
class Base {}
class Missing extends Base { constructor() {} }
class Early extends Base { constructor() { console.log(this); super() } }
class Twice extends Base { constructor() { super(); super() } }
class Primitive extends Base { constructor() { return 7 } }
try { Base() } catch (error) { console.log(error.name, error.message) }
try { new Missing() } catch (error) { console.log(error.name, error.message) }
try { new Early() } catch (error) { console.log(error.name, error.message) }
try { new Twice() } catch (error) { console.log(error.name, error.message) }
try { new Primitive() } catch (error) { console.log(error.name, error.message) }
try { class Invalid extends 7 {} } catch (error) { console.log(error.name, error.message) }
function Parent() {}
Parent.prototype = 0
try { class Invalid extends Parent {} } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("new.target is lexical for an arrow and undefined on an ordinary call", async () => {
		await agreeWithNode(
			`
function Sample() { const target = () => new.target; console.log(target()?.name) }
Sample()
new Sample()
`,
			undefined,
			[[]],
		);
	});

	test("nested closures read and assign a shared binding through their parent", async () => {
		await agreeWithNode(
			`
function counter(initial) {
  let total = initial
  return () => {
    let calls = 0
    return (step) => { calls++; total += step; return calls + ":" + total }
  }
}
const make = counter(2)
const first = make()
const second = make()
console.log(first(3), second(5), first(-4))
console.log(counter(99)()(1))
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("closures in loop bodies keep per-iteration bindings across mutation and continue", async () => {
		await agreeWithNode(
			`
function collect() {
  const closures = []
  let shared = 10
  for (let i = 0; i < 5; i++) {
    if (i === 1) continue
    let value = i * 2
    closures.push(() => () => { i += 10; return [i, ++value, shared++] })
  }
  for (const [index, item] of closures.entries()) console.log(index, item()(), item()())
}
collect()
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("a closure created before a declaration sees its TDZ and later initialization", async () => {
		await agreeWithNode(
			`
function factory() {
  const read = () => () => later
  const get = read()
  try { get() } catch (error) { console.log(error.name, error.message) }
  let later = 7
  return get
}
console.log(factory()())
`,
			undefined,
			[[]],
		);
	});

	test("BigInt literals parse each radix and retain full precision without a global read", async () => {
		await agreeWithNode(
			`
const mask = 0xff_00n
function wide() { return (1n << 100n) + mask }
console.log(String(wide()), String(-0b11n), String(0o763n ** 2n))
console.log(1n === 1, 1n == 1, 1n < 2, Number(0xffn), Number({ valueOf() { return 16n } }))
try { console.log(+1n) } catch (error) { console.log(error.name, error.message) }
try { console.log(1n + 1) } catch (error) { console.log(error.name, error.message) }
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("switch case declarations share scope with fallthrough and obey their TDZ", async () => {
		await agreeWithNode(
			`
function select(k) {
  switch (k) {
    case 1:
      const value = "defined"
    case 2:
      return value
    default:
      return "other"
  }
}
function discriminate() {
  const name = "outer"
  switch (name) {
    case typeof name:
      const name = "inner"
      return name
  }
}
console.log(select(1), select(0))
try { select(2) } catch (error) { console.log(error.name, error.message) }
try { discriminate() } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("computed and numeric object keys are evaluated once in order and define own properties", async () => {
		await agreeWithNode(
			`
const events = []
const accessor = { [Symbol.toPrimitive]() { events.push("key"); return "computed" } }
function value() { events.push("value"); return 8 }
const symbol = Symbol("method")
const obj = {
  [accessor]: value(),
  8: "eight",
  "2": "two",
  [symbol]() { return this.computed },
  get [3]() { return this.computed * 2 },
  set [3](next) { this.computed = next },
  ["__proto__"]: 7
}
console.log(events.join(","), Object.keys(obj).join(","), obj[symbol](), obj[3], obj[symbol].name)
obj[3] = 9
console.log(obj.computed, obj["__proto__"])
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("instance fields read the outer local and parameter at each construction", async () => {
		await agreeWithNode(
			`
function sample(parameter) {
  let x = 1
  class Box { value = x; input = parameter }
  const first = new Box()
  x = 2
  parameter = 7
  const second = new Box()
  console.log(first.value, first.input, second.value, second.input)
}
sample(5)
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("a static block writes the outer binding before code after the class reads it", async () => {
		await agreeWithNode(
			`
function sample() {
  let label = "before"
  class Box { static { label = "after" } }
  console.log(Box.name, label)
}
sample()
`,
			undefined,
			[[]],
		);
	});

	test("a class in a loop keeps the iteration binding used by its fields", async () => {
		await agreeWithNode(
			`
function sample() {
  const constructors = []
  for (let i = 0; i < 3; i++) {
    class Box { value = i }
    constructors.push(Box)
  }
  console.log(constructors.map((Box) => new Box().value).join(","))
}
sample()
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("private methods are shared by instances and reject reassignment", async () => {
		await agreeWithNode(
			`
class Steps {
  #step(value) { return value + 1 }
  read() { return this.#step }
  run() { return this.#step(3) }
  replace() { this.#step = () => 0 }
}
const first = new Steps()
const second = new Steps()
console.log(first.read() === second.read(), first.read().name, first.run())
try { first.replace() } catch (error) { console.log(error.name, error.message) }
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("spread, iteration and construction report the source operand and preserve getter throws", async () => {
		await agreeWithNode(
			`
const value = 4
try { for (const item of value) console.log(item) } catch (error) { console.log(error.name, error.message) }
try { console.log([...value]) } catch (error) { console.log(error.name, error.message) }
try { console.log(Math.max(...value)) } catch (error) { console.log(error.name, error.message) }
try { value(...[]) } catch (error) { console.log(error.name, error.message) }
try { new value() } catch (error) { console.log(error.name, error.message) }
try { new value(...[]) } catch (error) { console.log(error.name, error.message) }
const explosive = { get [Symbol.iterator]() { throw new RangeError("iterator getter") } }
try { console.log([...explosive]) } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("a stack overflow names the overflowing function at the position Node names", async () => {
		await agreeWithNode(OVERFLOW);
	});

	test("values a loop that calls nothing keeps in registers survive the collections its polls run", async () => {
		// Stress leaves a requested collection pending, so every loop header polls the
		// runtime and every 64th poll collects.
		await agreeWithNode(POLLED_LOOP, { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" });
	});

	test("precise roots preserve loop and exception locals through collecting calls", async () => {
		await agreeWithNode(
			`
function grow(seed) {
	let value = { weight: seed }
	let total = 0.5
	for (let step = 0; step < 70; step++) {
		const previous = value
		const use = () => previous.weight
		try {
			const scratch = { step, use }
			if (step % 3 === 0) throw { delta: scratch.use() }
			value = { weight: previous.weight + scratch.step }
		} catch (error) {
			total += error.delta / 2
			value = { weight: use() + 1 }
		}
	}
	return [value.weight, total]
}
console.log(grow(Number(process.argv[2])).join(","))
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[["7"], ["-3"]],
			undefined,
			true,
		);
	});

	test("precise roots stay complete around comparisons, captured writes, exceptions and resumptions", async () => {
		await agreeWithNode(
			`
async function walk(seed) {
	let kept = { weight: seed }
	let seen = 0
	const grow = () => { kept = { weight: kept.weight + 1 } }
	for (let step = 0; step < 40; step++) {
		const held = { text: "key" + (step % 4) }
		if (held.text === "key" + (step % 3)) seen++
		grow()
		const before = kept
		await step
		try {
			if (step % 5 === 0) throw { delta: before.weight }
		} catch (error) {
			seen += error.delta + held.text.length
		}
	}
	return [kept.weight, seen]
}
walk(Number(process.argv[2])).then((result) => console.log(result.join(",")))
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[["7"], ["-3"]],
			undefined,
			true,
		);
	});

	test("termination stops a loop that calls nothing and runs none of its finally blocks", async () => {
		const { allocated, spillOnly, image } = await buildNativeAndPortable(SPIN);
		// The pack requests termination with a terminated worker's status 1.
		const watchdog = { MAL_POC_WATCHDOG_MS: "200" };
		const terminated = { stdout: "0\n", status: 1, signal: null };
		expect({
			allocated: run(allocated, ["7"], watchdog),
			spillOnly: run(spillOnly, ["7"], watchdog),
			reference: run(
				runnerForImage(runners, readFileSync(image)),
				[image, "7"],
				watchdog,
			),
		}).toEqual({ allocated: terminated, spillOnly: terminated, reference: terminated });
	});

	describe("exception landing", () => {
		test("preserves a folded local value when a catch conditionally updates it", async () => {
			await agreeWithNode(
				`function g(x) { if (x) throw 1 }
function f(c) {
  let acc = 0;
  try { acc = acc * 31; g(c); } catch (e) { if (c) acc = 2; }
  return acc;
}
console.log(f(0), f(1));`,
				undefined,
				[[]],
			);
		});
	});

	test("a warmed named read follows own shadowing and inherited getter replacement", async () => {
		await agreeWithNode(
			`
function read(receiver) { return receiver.value.number; }
class Box {
  #data = { number: 2 };
  get value() { return this.#data; }
}
const box = new Box();
console.log(read(box), read(box));
Object.defineProperty(box, "value", { value: { number: 3 }, configurable: true });
console.log(read(box));
const other = new Box();
console.log(read(other));
Object.defineProperty(Box.prototype, "value", {
  get() { return { number: this === other ? 4 : -1 }; }
});
console.log(read(other), read(other));
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[[]],
		);
	});

	test("a warmed inherited getter still propagates its exception", async () => {
		await agreeWithNode(
			`
function read(box) { return box.value; }
class Box {
  fail = false;
  get value() {
    if (this.fail) throw new RangeError("getter failed");
    return 7;
  }
}
const box = new Box();
console.log(read(box), read(box));
box.fail = true;
try { read(box); } catch (error) { console.log(error.name, error.message); }
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[[]],
		);
	});

	test("a named method read switches receivers after warming on a builtin", async () => {
		await agreeWithNode(
			`
function read(receiver) { return receiver.isInteger; }
const original = Number.isInteger;
console.log(read(Number) === original, read(Number) === original);
const other = { isInteger: (value) => value === 1.5 };
console.log(read(other)(1.5), read(Number)(1.5));
`,
			undefined,
			[[]],
		);
	});

	describe("integer-indexed views", () => {
		test("accesses that follow each other agree when one between them takes the bytes away", async () => {
			await agreeWithNode(`
class Reader {
	constructor(bytes, at) { this.bytes = bytes; this.at = at }
	clear() { this.bytes = new Uint8Array(4) }
	integer(mask, last) {
		const { bytes, at } = this
		const low = bytes[at] & mask
		const high = (bytes[at + 1] & 255) << 8 | bytes[at + 2] << 16
		this.at = at + 4
		return [low, high, bytes[last] & 255, bytes[at]]
	}
}
const write = ({ bytes: out }, at, value, last) => {
	out[at] = value >>> 24
	out[at + 1] = value >>> 16 & last
	out[at + 2] = value
	out[at + 3] = value & 255
}
const guarded = ({ bytes }, at, mask) => {
	let seen = bytes[at] & 255
	try {
		seen += bytes[at + 1] & mask
	} catch {
		seen += 1000 * (bytes[at + 1] & 255) + (bytes[at] & 255)
	}
	return seen + (bytes[at] & 255)
}
const shown = (value) => Array.isArray(value) ? value.map(shown).join("/") : typeof value + " " + String(value)
const run = (...steps) => {
	const shows = []
	for (const step of steps) try { shows.push(shown(step())) } catch (error) { shows.push(error.constructor.name) }
	console.log(shows.join(" | "))
}
const n = process.argv.length
const filled = (size = 6) => Uint8Array.from({ length: size }, (_, at) => 200 + at + n)
/** A Number that takes the memory of \`bytes\` when something asks for it. */
const taking = (bytes, kept, value = 255, throws = false) => ({
	valueOf() {
		if (bytes.buffer.detached === false) kept.push(bytes.buffer.transfer())
		if (throws) throw new RangeError("taken")
		return value
	}
})
const others = [
	() => new Uint8ClampedArray(filled()), () => Int16Array.from(filled()), () => Float64Array.of(1.5, 2.5, -3.5, 4),
	() => Array.from(filled()), () => [1, , { valueOf: () => 77 }, "9"], () => Object.freeze([1, 2, 3, 4]),
	() => new Uint8Array(new ArrayBuffer(6, { maxByteLength: 8 })), () => filled().subarray(2, 4), () => new Uint8Array(0),
	() => ({ 0: 5, 1: 6, get 2() { return 7 }, set 3(value) { this[1] = value } }), () => "text", () => null, () => undefined,
	() => new Proxy([9, 8, 7, 6], { get: (target, key) => typeof key === "string" ? Number(target[key]) + 1 : target[key] }),
]
for (const make of [filled, ...others]) {
	const [bytes, out] = [make(), make()]
	run(
		() => new Reader(bytes, 0).integer(255, 3), () => new Reader(bytes, 1).integer(15, -1), () => new Reader(bytes, 0.5).integer(15, "1"),
		() => write({ bytes: out }, 0, 0x81828384 + n, 255), () => write({ bytes: out }, n, 2 ** 40 + 0.5, 7), () => out && Array.from(out),
		() => guarded({ bytes }, 0, 255), () => guarded({ bytes }, 1, 1n), () => guarded({ bytes }, 0, { valueOf() { throw new TypeError() } }),
	)
}
for (const throws of [false, true]) {
	const bytes = Array.from({ length: 7 }, () => filled())
	const kept = []
	const moved = () => kept.splice(0).map((buffer) => Array.from(new Uint8Array(buffer)))
	run(
		() => new Reader(bytes[0], 0).integer(taking(bytes[0], kept, 15, throws), 3), moved,
		() => new Reader(bytes[1], { valueOf: () => taking(bytes[1], kept, 1, throws).valueOf() }).integer(255, 3), moved,
		() => write({ bytes: bytes[2] }, 0, taking(bytes[2], kept, 0x11223344, throws), 255), moved,
		() => write({ bytes: bytes[3] }, 0, 0x11223344, taking(bytes[3], kept, 255, throws)), moved,
		() => write({ bytes: bytes[4] }, 0, 0x11223344, { [Symbol.toPrimitive]: () => taking(bytes[4], kept, 255, throws).valueOf() }), moved,
		() => guarded({ bytes: bytes[5] }, 0, taking(bytes[5], kept, 255, throws)), moved,
		() => new Reader(bytes[6], 0).integer(255, { toString: () => String(taking(bytes[6], kept, 2, throws).valueOf()) }), moved,
	)
}
`);
		});

		test("the length of a field that mostly has a view agrees for whatever else it gets", async () => {
			await agreeWithNode(`
class Room {
	constructor(bytes) { this.bytes = bytes }
	clear() { this.bytes = new Uint8Array(4) }
	left(used) { return this.bytes.length - used }
	fits(size) {
		const last = size | 0
		if (last < this.bytes.length) return "fits"
		return "full"
	}
}
const filled = (size = 6) => Uint8Array.from({ length: size }, (_, at) => at)
const moved = () => { const bytes = filled(); bytes.buffer.transfer(); return bytes }
const grown = () => {
	const bytes = new Uint8Array(new ArrayBuffer(2, { maxByteLength: 8 }))
	bytes.buffer.resize(8)
	return bytes
}
class Counted extends Uint8Array { get length() { return super.length * 2 } }
const makers = {
	filled, moved, grown, empty: () => new Uint8Array(0), part: () => filled().subarray(2, 4), doubles: () => Float64Array.of(1, 2, 3, 4, 5),
	own: () => Object.defineProperty(filled(), "length", { value: 2 }), named: () => Object.assign(filled(), { name: "six" }),
	counted: () => new Counted(3), bare: () => Object.setPrototypeOf(filled(), null), other: () => Object.setPrototypeOf(filled(), { length: 5 }),
	array: () => [1, , 3, 4], huge: () => new Array(2 ** 32 - 1), text: () => "text", joined: () => "te".repeat(process.argv.length),
	object: () => ({ length: "4" }), getter: () => ({ get length() { throw new RangeError("asked") } }), missing: () => ({}),
	callable: () => (a, b, c, d) => a, number: () => 5, nothing: () => null, absent: () => undefined,
	proxy: () => new Proxy([9, 8], { get: (target, key) => key === "length" ? 7 : target[key] }),
}
const run = (name, bytes) => {
	const shows = [name]
	const room = new Room(bytes)
	for (const step of [() => room.left(1), () => room.fits(3), () => room.fits("7")])
		try { shows.push(String(step())) } catch (error) { shows.push(error.constructor.name) }
	console.log(shows.join(" "))
}
for (const name in makers) for (const each of ["filled", "filled", name, name, "filled"]) run(each, makers[each]())
`);
		});

		const indexed = `
function read(view, key) { return view[key] }
function write(view, key, value) { view[key] = value }
`;

		test("numeric element kinds round, narrow and read back at a nonzero byte offset", async () => {
			await agreeWithNode(
				`${indexed}
const kinds = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float16Array, Float32Array, Float64Array
]
const values = [-65537, -129, -0, 0.5, 1.5, 2.5, 127.5, 254.5, 255.5,
  65537, 2147483648, 4294967295, 1.00048828125, 1.0000000596046448, NaN, Infinity, -Infinity]
for (const Kind of kinds) {
  const width = Kind.BYTES_PER_ELEMENT
  const buffer = new ArrayBuffer((values.length + 2) * width)
  const view = new Kind(buffer, width, values.length)
  const full = new Kind(buffer)
  for (let i = 0; i < values.length; i++) write(view, i, values[i])
  console.log(Kind.name, full[0], full[values.length + 1])
  for (let i = 0; i < values.length; i++) {
    const result = read(view, i)
    console.log(Object.is(result, -0) ? "-0" : String(result))
  }
}
`,
				undefined,
				[[]],
			);
		});

		test("numeric misses retain coercion while other keys and receivers use property semantics", async () => {
			await agreeWithNode(
				`${indexed}
const view = new Uint8Array([5, 9])
let coerced = 0
const value = { valueOf() { return ++coerced + 20 } }
const prototype = Object.create(Object.getPrototypeOf(view))
Object.defineProperty(prototype, "01", { get() { return this[1] + 80 } })
Object.setPrototypeOf(view, prototype)
for (const key of [0, -0, -1, 2, 0.25, NaN, "1", "-0", "01"]) {
  console.log(String(key), read(view, key))
  try { write(view, key, value) } catch (error) { console.log(error.name) }
}
console.log(coerced, view[0], view[1], read({ 0: 123 }, 0), read([456], 0), read("abc", 0))
const accessor = { get 0() { return view[0] + 100 } }
console.log(read(accessor, 0))
try { write(view, 100, Symbol()) } catch (error) { console.log(error.name) }
const signed = new BigInt64Array(1)
const unsigned = new BigUint64Array(1)
write(signed, 0, 9223372036854775808n)
write(unsigned, 0, "-1")
console.log(String(read(signed, 0)), String(read(unsigned, 0)))
const whole = new Uint8Array([83, 91, 47])
const narrow = new Uint8Array(whole.buffer, 1, 1)
console.log(read(narrow, 1))
write(narrow, 1, 101)
console.log(whole[2])
`,
				undefined,
				[[]],
			);
		});

		test("a callback can detach the active view and replace its owner's field", async () => {
			await agreeWithNode(
				`${indexed}
function sweep(owner, change) {
  const first = owner.column
  for (let i = 0; i < 4; i++) {
    if (i === 1) change(owner)
    write(first, i, i + 10)
    console.log(read(first, i), read(owner.column, i))
  }
}
sweep({ column: new Uint8Array(4) }, (owner) => {
  const old = owner.column.buffer.transfer()
  owner.column = new Int32Array(4).fill(new Uint8Array(old)[0] + 50)
})
const view = new Uint8Array([2])
write(view, 0, { valueOf() { view.buffer.transfer(); return 255 } })
console.log(read(view, 0))
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});

		test("a private own data field keeps its view through calls that receive the view", async () => {
			await agreeWithNode(
				`
function update(view, index) { view[index] += 5 }
function kernel(length) {
  const owner = { column: new Int32Array(1), column: new Uint8Array(length) }
  for (let i = 0; i < length; i++) {
    update(owner.column, i)
    owner.column[i] += i
  }
  return owner.column[length - 1]
}
console.log(kernel(Number(process.argv[2])))
`,
				undefined,
				[["9"], ["513"]],
			);
		});

		test("fixed-length and length-tracking views recheck their extent after shrink and growth", async () => {
			await agreeWithNode(
				`${indexed}
const buffer = new ArrayBuffer(16, { maxByteLength: 32 })
const fixed = new Int32Array(buffer, 4, 3)
const tracking = new Int32Array(buffer, 4)
for (const bytes of [16, 8, 0, 16, 24]) {
  buffer.resize(bytes)
  console.log(fixed.length, tracking.length, read(fixed, 0), read(tracking, 0))
  write(fixed, 2, 33)
  write(tracking, 3, 44)
  console.log(read(fixed, 2), read(tracking, 2), read(tracking, 3))
}
const shared = new SharedArrayBuffer(4, { maxByteLength: 8 })
const words = new Int32Array(shared)
const alias = new Int32Array(shared)
write(words, 0, 123)
console.log(read(alias, 0), read(words, 1))
shared.grow(8)
write(alias, 1, 456)
console.log(read(words, 1))
`,
				undefined,
				[[]],
			);
		});

		test("a leaf loop can keep the view as the sole root for its backing buffer", async () => {
			await agreeWithNode(
				`
function kernel(view) {
  const length = view.length | 0
  let sum = 0
  for (let i = 0; i < length; i++) {
    view[i] = i - 257
    sum += view[i]
  }
  return sum
}
console.log(kernel(new Int32Array(Number(process.argv[2]))))
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[["9"], ["513"]],
			);
		});
	});

	describe("private field hints", () => {
		test("a field at the hinted index of another class does not satisfy the private brand", async () => {
			await agreeWithNode(
				`
class Owner {
  #value = 1
  static read(receiver) { return receiver.#value }
  static write(receiver, value) { receiver.#value = value }
}
class Other {
  #value = 2
  read() { return this.#value }
}
const owner = new Owner()
const other = new Other()
console.log(Owner.read(owner))
Owner.write(owner, { number: 3 })
for (const receiver of [other, Object.create(owner), null, 4]) {
  try { console.log(Owner.read(receiver)) } catch (error) { console.log(error.name) }
  try { Owner.write(receiver, 9); console.log("write succeeded") } catch (error) { console.log(error.name) }
}
console.log(Owner.read(owner).number, other.read())
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});
	});

	describe("ordinary function expressions", () => {
		test("the name refers to the same closure after the outer binding changes", async () => {
			await agreeWithNode(
				`
				let outer = function self() { return () => self; };
				const copy = outer;
				outer = null;
				console.log(copy.name, copy()() === copy, typeof self);
			`,
				undefined,
				[[]],
			);
		});

		test("the name of a module constant is available on direct calls", async () => {
			await agreeWithNode(
				`
				const invoke = function self() { return self; };
				console.log(invoke() === invoke);
			`,
				undefined,
				[[]],
			);
		});

		test("writing the private name of a strict function throws at runtime", async () => {
			await agreeWithNode(
				`
				const invoke = function self() {
					try { self = 1; } catch (error) { console.log(error.name, error.message); }
				};
				invoke();
			`,
				undefined,
				[[]],
			);
		});

		test("writing the private name of a sloppy function leaves the name bound", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const invoke = function self() {
						console.log(self = 1, self === invoke);
					};
					invoke();
				`,
				},
				undefined,
				[[]],
			);
		});

		test("function expressions have dynamic receivers and are constructible", async () => {
			await agreeWithNode(
				`
				const object = {value: 42, fn: function (x) { return () => [this.value, x]; }};
				const maker = [function (x) { this.value = x; }][0];
				console.log(object.fn(9)().join(":"), new maker(12).value);
			`,
				undefined,
				[[]],
			);
		});

		test("new.target is retained by an arrow inside a constructor", async () => {
			await agreeWithNode(
				`
				const make = [function named() {
					if (new.target) this.target = () => new.target;
					else return new.target;
				}][0];
				console.log(make() === undefined, new make().target() === make);
			`,
				undefined,
				[[]],
			);
		});

		test("strict arguments are unmapped and captured by arrows", async () => {
			await agreeWithNode(
				`
				const fn = [function (x) {
					const read = () => arguments;
					x = 10;
					const args = read();
					console.log(args.length, args[0], args[1], x);
				}][0];
				fn(2, 4);
			`,
				undefined,
				[[]],
			);
		});

		test("mapped arguments and a parameter read each other's writes", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const fn = [function self(x) {
						x = 10;
						console.log(arguments[0], arguments.callee === self);
						arguments[0] = 20;
						console.log(x);
					}][0];
					fn(2);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("redefining a mapped arguments index can disconnect the parameter", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const fn = [function (x) {
						Object.defineProperty(arguments, "0", { value: 20, writable: false });
						console.log(x);
						x = 30;
						console.log(Object.getOwnPropertyDescriptor(arguments, "0").value);
					}][0];
					fn(2);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("one sloppy call boxes its primitive receiver once", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const fn = [function () {
						console.log(this === (() => this)(), typeof this, this.valueOf());
					}][0];
					fn.call(2);
				`,
				},
				undefined,
				[[]],
			);
		});
	});

	describe("nested function declarations", () => {
		test("body declarations are available before their statement and capture their peers", async () => {
			await agreeWithNode(
				`
				function outer(x) {
					return first();
					function first() { return second(); }
					function second() { return x; }
				}
				console.log(outer(42));
			`,
				undefined,
				[[]],
			);
		});

		test("strict block declarations are hoisted only inside the block", async () => {
			await agreeWithNode(
				`
				function outer(x) {
					{
						console.log(inner());
						function inner() { return x; }
					}
					console.log(typeof inner);
				}
				outer(42);
			`,
				undefined,
				[[]],
			);
		});

		test("a sloppy block declaration copies its value out when evaluated", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					function outer(enter) {
						console.log(typeof chosen);
						if (enter) {
							console.log(chosen());
							function chosen() { return 42; }
						}
						console.log(typeof chosen);
					}
					outer(false);
					outer(true);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("Annex B preserves an enclosing lexical binding", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					let chosen = 1;
					{
						{
							function chosen() { return 42; }
							console.log(chosen());
						}
						console.log(chosen);
					}
				`,
				},
				undefined,
				[[]],
			);
		});

		test("switch declarations are instantiated before selecting a case", async () => {
			await agreeWithNode(
				`
				function outer(x) {
					switch (x) {
						case choose(): return "yes";
						case 2: function choose() { return 1; }
					}
				}
				console.log(outer(1));
			`,
				undefined,
				[[]],
			);
		});
	});
	describe("property store strictness", () => {
		test("frozen stores preserve assignment results in sloppy code and throw in strict code", async () => {
			await agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3, zero: 0, empty: null });
				const array = Object.freeze([3]);
				let index = 0;
				try { console.log(object.value = 5); } catch (error) { console.log(error.name); }
				try { console.log(array[index] += 2); } catch (error) { console.log(error.name); }
				try { console.log(object.value &&= 5); } catch (error) { console.log(error.name); }
				try { console.log(object.zero ||= 5); } catch (error) { console.log(error.name); }
				try { console.log(object.empty ??= 5); } catch (error) { console.log(error.name); }
				try { console.log(++object.value); } catch (error) { console.log(error.name); }
				try { console.log(array[index]--); } catch (error) { console.log(error.name); }
				console.log(object.value, object.zero, object.empty, array[index]);
			`);
		});

		test("destructuring continues past frozen targets only in sloppy code", async () => {
			await agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3 });
				let after = 0;
				try {
					[object.value, after] = [5, 6];
					console.log("array", object.value, after);
				} catch (error) { console.log(error.name, after); }
				try {
					({ value: object["value"], after } = { value: 7, after: 8 });
					console.log("object", object.value, after);
				} catch (error) { console.log(error.name, after); }
			`);
		});

		test("frozen loop targets run the body only in sloppy code", async () => {
			await agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3 });
				try {
					for (object.value in { key: 1 }) console.log("in", object.value);
				} catch (error) { console.log(error.name); }
				try {
					for (object.value of [5]) console.log("of", object.value);
				} catch (error) { console.log(error.name); }
			`);
		});

		test("a warmed store observes a transition to a frozen receiver", async () => {
			await agreeWithNodeInStoreModes(`
				const object = { value: 0 };
				function write(value) { return object.value = value; }
				for (let i = 1; i <= 8; i++) write(i);
				Object.freeze(object);
				try { console.log(write(9)); } catch (error) { console.log(error.name); }
				console.log(object.value);
			`);
		});

		test("failed ordinary and super stores respect strictness on inherited properties", async () => {
			await agreeWithNodeInStoreModes(`
				const prototype = Object.defineProperty({}, "value", { value: 3 });
				const object = {
					__proto__: prototype,
					get item() { return 7; },
					write(value) { return super.value = value; },
				};
				try { console.log(object.value = 5); } catch (error) { console.log(error.name); }
				try { console.log(object.write(6)); } catch (error) { console.log(error.name); }
				try { console.log(object.item = 8); } catch (error) { console.log(error.name); }
				console.log(Object.hasOwn(object, "value"), object.value, object.item);
			`);
		});

		test("class definitions are strict within sloppy code", async () => {
			await agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3 });
				try {
					class Box { static result = (object.value = 5); }
					console.log(Box.result);
				} catch (error) { console.log(error.name); }
				try {
					class Box { result = (object.value = 6); }
					console.log(new Box().result);
				} catch (error) { console.log(error.name); }
				try { console.log(object.value = 7); } catch (error) { console.log(error.name); }
			`);
		});

		test("a primitive receiver rejects an own property store only in strict code", async () => {
			await agreeWithNodeInStoreModes(`
				try { console.log("s".x = 1); } catch (error) { console.log(error.name); }
				console.log("s".x);
			`);
		});

		test("a setter exception escapes a store in either mode", async () => {
			await agreeWithNodeInStoreModes(`
				const object = { set value(value) { throw value; } };
				try { object.value = "setter threw"; } catch (error) { console.log(error); }
			`);
		});

		test("a false Proxy set trap rejects the write and throws only in strict code", async () => {
			await agreeWithNodeInStoreModes(`
				const target = { value: 3 };
				const object = new Proxy(target, {
					set(target, key, value) { console.log(key, value); return false; },
				});
				try { console.log(object.value = 5); } catch (error) { console.log(error.name); }
				console.log(target.value);
			`);
		});
	});

	describe("expression operators and array elisions", () => {
		test("delete removes an own property without reading its getter", async () => {
			await agreeWithNode(
				`
				const obj = { get key() { console.log("getter"); return 1; } };
				console.log(delete obj.key, Object.hasOwn(obj, "key"));
			`,
				undefined,
				[[]],
			);
		});

		test("delete on an optional member skips the key when its base is nullish", async () => {
			await agreeWithNode(
				`
				const read = () => { console.log("key"); return "value"; };
				let obj = null;
				console.log(delete obj?.[read()]);
				obj = {value: 1};
				console.log(delete obj?.[read()], Object.hasOwn(obj, "value"));
			`,
				undefined,
				[[]],
			);
		});

		test("strict delete throws for a non-configurable own property", async () => {
			await agreeWithNode(
				`
				const object = {};
				Object.defineProperty(object, "x", { value: 1 });
				try { delete object.x; } catch (error) { console.log(error.name); }
			`,
				undefined,
				[[]],
			);
		});

		test("delete of a super reference evaluates the key without coercing it", async () => {
			await agreeWithNode(
				`
				class Parent {}
				class Child extends Parent {
					remove() {
						const key = () => {
							console.log("key");
							return { toString() { console.log("coerce"); return "value"; } };
						};
						try { delete super[key()]; } catch (error) { console.log(error.name); }
					}
				}
				new Child().remove();
			`,
				undefined,
				[[]],
			);
		});

		test("sloppy delete returns false for a non-configurable own property", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `console.log(delete "x".length);`,
				},
				undefined,
				[[]],
			);
		});

		test("sloppy identifier delete distinguishes global properties and local bindings", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					globalThis.exampleDelete = 42;
					let local = 1;
					console.log(delete exampleDelete, typeof exampleDelete, delete local, local);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("void evaluates its operand and produces undefined", async () => {
			await agreeWithNode(
				`
				const object = { get value() { console.log("read"); return 2; } };
				console.log(void object.value);
			`,
				undefined,
				[[]],
			);
		});

		test("a sequence evaluates operands from left to right and yields the last value", async () => {
			await agreeWithNode(
				`
				const step = (x) => { console.log(x); return x; };
				console.log((step(1), step(2), step(3)));
			`,
				undefined,
				[[]],
			);
		});

		test("in checks inherited properties without calling getters", async () => {
			await agreeWithNode(
				`
				const parent = { get name() { console.log("getter"); } };
				const object = Object.create(parent);
				console.log("name" in object, "missing" in object);
			`,
				undefined,
				[[]],
			);
		});

		test("in checks the right operand before coercing the left operand", async () => {
			await agreeWithNode(
				`
				const key = { toString() { console.log("coerce"); return "x"; } };
				const right = () => { console.log("right"); return 1; };
				try { console.log(key in right()); } catch (error) { console.log(error.name); }
			`,
				undefined,
				[[]],
			);
		});

		test("logical assignment evaluates the right side only for a matching value", async () => {
			await agreeWithNode(
				`
				let a = 0, b = 5, c = false, d = null;
				const right = (x) => { console.log("right", x); return x; };
				console.log(a &&= right(1), b ||= right(2), c ??= right(3), d ??= right(4));
				console.log(a ||= right(5), b &&= right(6), c, d);
			`,
				undefined,
				[[]],
			);
		});

		test("a logical assignment errors on an immutable binding only when it stores", async () => {
			await agreeWithNode(
				`
				const filled = 42;
				const empty = null;
				console.log(filled ??= 0);
				try { empty ??= (console.log("right"), 1); } catch (error) { console.log(error.name); }
			`,
				undefined,
				[[]],
			);
		});

		test("logical assignment reads and writes through one evaluation of its object and key", async () => {
			await agreeWithNode(
				`
				const obj = { get value() { console.log("get"); return null; },
					set value(x) { console.log("set", x); } };
				const base = () => { console.log("base"); return obj; };
				const key = () => { console.log("key"); return "value"; };
				console.log(base()[key()] ??= (console.log("right"), 42));
			`,
				undefined,
				[[]],
			);
		});

		test("a declaration named constructor links like other functions", async () => {
			await agreeWithNode(
				`
				function constructor() { return 42; }
				console.log(constructor());
			`,
				undefined,
				[[]],
			);
		});

		test("array holes increase length and remain absent across spread and trailing positions", async () => {
			await agreeWithNode(
				`
				const items = [, 1, , ...[2], , 3, ,];
				console.log(items.length, Object.keys(items).join(":"), items[2], items[4]);
			`,
				undefined,
				[[]],
			);
		});
	});
	describe("literal evaluation and module metadata", () => {
		test("string literals keep unpaired UTF-16 code units", async () => {
			await agreeWithNode(
				String.raw`
				const text = "\uD800x\uDC00\uD83D\uDE80";
				console.log(text.length, text.charCodeAt(0), text.charCodeAt(2), text.codePointAt(3));
			`,
				undefined,
				[[]],
			);
		});

		test("an unpaired code unit can name a property in a literal and a binding pattern", async () => {
			await agreeWithNode(
				String.raw`
				const object = { "\uD800": 42 };
				const { "\uD800": value } = object;
				console.log(Object.keys(object)[0].charCodeAt(0), value, object["\uD800"]);
			`,
				undefined,
				[[]],
			);
		});

		test("a regexp literal uses the intrinsic constructor and retains its flags", async () => {
			await agreeWithNode(
				`
				const RegExp = () => { throw new Error("local constructor"); };
				const pattern = /a+[b-d]/gi;
				console.log(pattern.source, pattern.flags, pattern.test("AAc"), typeof RegExp);
			`,
				undefined,
				[[]],
			);
		});

		test("each evaluation of a regexp literal starts with a fresh lastIndex", async () => {
			await agreeWithNode(
				`
				const regex = () => /a/g;
				const first = regex();
				first.test("a");
				const second = regex();
				console.log(first === second, first.lastIndex, second.lastIndex);
			`,
				undefined,
				[[]],
			);
		});

		test("for-in visits integer keys before string keys and suppresses shadowed prototype keys", async () => {
			await agreeWithNode(
				`
				const parent = { inherited: 1, hidden: 1, own: 1 };
				const object = Object.create(parent);
				object.own = 1;
				object[10] = 1;
				object[2] = 1;
				Object.defineProperty(object, "hidden", { value: 1 });
				const keys = [];
				for (const key in object) keys.push(key);
				console.log(keys.join(":"));
			`,
				undefined,
				[[]],
			);
		});

		test("for-in skips a key deleted before visiting it", async () => {
			await agreeWithNode(
				`
				const object = { first: 1, removed: 2, last: 3 };
				const keys = [];
				for (const key in object) {
					keys.push(key);
					if (key === "first") delete object.removed;
				}
				console.log(keys.join(":"));
			`,
				undefined,
				[[]],
			);
		});

		test("for-in allocates a fresh lexical binding for each iteration", async () => {
			await agreeWithNode(
				`
				const read = [];
				for (let key in { first: 1, second: 2 }) read.push(() => key);
				console.log(read[0](), read[1]());
			`,
				undefined,
				[[]],
			);
		});

		test("reading a later module constant throws when its initializer runs", async () => {
			await agreeWithNode(
				{
					"main.js": `import("./fail.js").catch(error => console.log(error.name, error.message));`,
					"fail.js": "const A = B + 1; const B = 2; console.log(A);",
				},
				undefined,
				[[]],
			);
		});

		test("for-of assigns a hoisted var binding", async () => {
			await agreeWithNode(
				`
				function run() {
					console.log(typeof last);
					const get = () => last;
					for (var last of [4, 9]) console.log(get());
					console.log(last);
				}
				run();
			`,
				undefined,
				[[]],
			);
		});

		test("a tagged template preserves a separate frozen strings object at each site", async () => {
			await agreeWithNode(
				"const tag = (strings) => strings; " +
					"const first = () => tag`abc`; const other = () => tag`abc`; " +
					"const value = first(); console.log(value === first(), value === other(), " +
					"Object.isFrozen(value), Object.isFrozen(value.raw));",
				undefined,
				[[]],
			);
		});

		test("a tag receives its member receiver, raw escape, and substitutions", async () => {
			await agreeWithNode(
				"const object = { tag(parts, value) { " +
					"console.log(this === object, parts[0], JSON.stringify(parts.raw[0]), value); } }; " +
					"object.tag`\\xG${42}`;",
				undefined,
				[[]],
			);
		});

		test("parenthesizing an optional member tag retains its receiver", async () => {
			await agreeWithNode(
				"const target = { tag() { console.log(this === target); } }; " +
					"(target?.tag)`x`;",
				undefined,
				[[]],
			);
		});

		test("import.meta has one mutable null-prototype object per module", async () => {
			await agreeWithNode(
				{
					"main.js": `
					import { child } from "./dep.mjs";
					const original = import.meta;
					original.sample = 42;
					console.log(Object.keys(original).join(":"), Object.getPrototypeOf(original) === null);
					console.log(import.meta === original, import.meta !== child(), child() === child());
					console.log(import.meta.main, child().main, import.meta.sample);
				`,
					"dep.mjs": "export const child = () => import.meta;",
				},
				undefined,
				[[]],
			);
		});

		test("import.meta names and resolves relative to the original source file", async () => {
			await agreeWithNode(
				{
					"main.js": 'import "./space file.mjs";',
					"space file.mjs": `
					console.log(import.meta.url, import.meta.filename, import.meta.dirname);
					console.log(import.meta.resolve("./other file.mjs"), import.meta.resolve("fs"));
					console.log(new URL("./other file.mjs", import.meta.url).href);
				`,
				},
				undefined,
				[[]],
			);
		});
		test("import.meta resolves bare packages and package import patterns", async () => {
			await agreeWithNode(
				{
					"package.json": JSON.stringify({
						type: "module",
						imports: { "#asset/*": "./assets/*" },
					}),
					"main.js": `
					console.log(import.meta.resolve("example-pack"));
					const specifier = "#asset/" + process.argv[2];
					console.log(import.meta.resolve(specifier));
				`,
					"node_modules/example-pack/package.json": JSON.stringify({
						exports: "./index.mjs",
					}),
					"node_modules/example-pack/index.mjs": "export {};",
				},
				undefined,
				[["missing.json"]],
			);
		});
	});

	describe("generators", () => {
		test("parameters initialize at invocation and the body waits for next", async () => {
			await agreeWithNode(
				`
const steps = [];
function* parcels(item = steps.push("parameter")) {
  steps.push("body");
  return item;
}
const parcelsHere = parcels();
console.log(steps.join());
console.log(JSON.stringify(parcelsHere.next(7)), steps.join());
`,
				undefined,
				[[]],
			);
		});

		test("generator methods keep their receiver and inherit the function's instance prototype", async () => {
			await agreeWithNode(
				`
class Shelf {
  *items() { yield this.item; }
}
const shelf = new Shelf();
shelf.item = "label";
const items = shelf.items();
console.log(Object.getPrototypeOf(items) === Shelf.prototype.items.prototype);
console.log(items[Symbol.iterator]() === items, items.next().value);
try { new Shelf.prototype.items(); } catch (error) { console.log(error.name); }
`,
				undefined,
				[[]],
			);
		});

		test("live locals and sent values survive repeated yields under GC stress", async () => {
			await agreeWithNode(
				`
function* labels(item) {
  const format = (index) => item.name + index;
  let total = 0;
  for (let index = 0; index < 3; index++) total += yield {label: format(index), total};
  return total;
}
const iterator = labels({name: "shelf"});
console.log(JSON.stringify([iterator.next(), iterator.next(3), iterator.next(4), iterator.next(5)]));
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});

		test("a return remains pending through a yield in finally", async () => {
			await agreeWithNode(
				`
function* parcels() {
  try { yield "open"; } finally { yield "closing"; }
}
const iterator = parcels();
console.log(JSON.stringify([iterator.next(), iterator.return("sealed"), iterator.next("ignored")]));
`,
				undefined,
				[[]],
			);
		});

		test("a throw reaches the enclosing catch after a yield in finally", async () => {
			await agreeWithNode(
				`
function* parcels() {
  try {
    try { yield "open"; } finally { yield "closing"; }
  } catch (reason) { return reason; }
}
const iterator = parcels();
console.log(JSON.stringify([iterator.next(), iterator.throw("torn"), iterator.next()]));
`,
				undefined,
				[[]],
			);
		});

		test("re-entering a running generator throws and closes an uncaught activation", async () => {
			await agreeWithNode(
				`
function* parcels() { iterator.next(); }
const iterator = parcels();
try { iterator.next(); } catch (error) { console.log(error.name); }
console.log(JSON.stringify(iterator.next()));
`,
				undefined,
				[[]],
			);
		});

		test("yield star passes through inner results and forwards every completion", async () => {
			await agreeWithNode(
				`
const log = [];
const packet = { get done() { log.push("done"); return false; }, get value() { log.push("value"); return 7; } };
const source = {
  [Symbol.iterator]() { return this; },
  next(value) { log.push("next", arguments.length, value); return packet; },
  throw(value) { log.push("throw", value); return packet; },
  return(value) { log.push("return", value); return {done: true, value: "closed"}; }
};
function* labels() { return yield* source; }
const iterator = labels();
console.log(iterator.next("ignored") === packet, iterator.next("sent") === packet, iterator.throw("torn") === packet);
console.log(JSON.stringify(iterator.return("close")), JSON.stringify(log));
`,
				undefined,
				[[]],
			);
		});

		test("yield star closes an inner iterator with no throw method", async () => {
			await agreeWithNode(
				`
const inner = {
  [Symbol.iterator]() { return this; },
  next() { return {value: 7}; },
  return() { console.log("close", arguments.length); return {}; }
};
function* outer() { yield* inner; }
const iterator = outer();
iterator.next();
try { iterator.throw("broken"); } catch (error) { console.log(error.name); }
`,
				undefined,
				[[]],
			);
		});

		test("synchronous consumers use the generator iterator protocol", async () => {
			await agreeWithNode(
				`
function* parcels() { yield "blue"; yield "gold"; }
const [first, ...rest] = parcels();
let sequence = "";
for (const item of parcels()) sequence += item;
console.log(first, rest.join(), sequence, [...parcels()].join(), Array.from(parcels()).join());
`,
				undefined,
				[[]],
			);
		});

		test("async generator requests settle in queue order", async () => {
			await agreeWithNode(
				`
async function* parcels() {
  yield Promise.resolve("first");
  yield (await Promise.resolve("second")).toUpperCase();
  return Promise.resolve("sealed");
}
const iterator = parcels();
Promise.all([iterator.next(), iterator.next(), iterator.next(), iterator.next()])
  .then(values => console.log(JSON.stringify(values)));
`,
				undefined,
				[[]],
			);
		});

		test("async yield star preserves a promise supplied as an asynchronous iterator value", async () => {
			await agreeWithNode(
				`
const label = Promise.resolve("blue");
const source = {
  [Symbol.asyncIterator]() { return this; },
  next() { return { value: label }; },
};
async function* parcels() { yield* source; }
parcels().next().then(item => console.log(item.value === label));
`,
				undefined,
				[[]],
			);
		});

		test("async yield star forwards a rejected return operand to throw", async () => {
			const { allocated, spillOnly, image } = await buildNativeAndPortable(`
const source = {
  [Symbol.asyncIterator]() { return this; },
  next() { return { value: "blue" }; },
  throw(reason) { return { done: true, value: reason }; },
};
async function* parcels() { return yield* source; }
const iterator = parcels();
iterator.next()
  .then(() => iterator.return(Promise.reject("torn")))
  .then(item => console.log(item.value, item.done));
`);
			const runner = runnerForImage(runners, readFileSync(image));
			const expected = { stdout: "torn true\n", status: 0, signal: null };
			expect(run(allocated, [])).toEqual(expected);
			expect(run(spillOnly, [])).toEqual(expected);
			expect(run(runner, [image])).toEqual(expected);
		});

		test("for await unwraps promises yielded by a synchronous iterator", async () => {
			await agreeWithNode(
				`
function* parcels() { yield Promise.resolve("blue"); yield "gold"; }
async function open() {
  let sequence = "";
  for await (const item of parcels()) sequence += item;
  console.log(sequence);
}
open();
`,
				undefined,
				[[]],
			);
		});

		test("breaking for await waits for an asynchronous iterator's return", async () => {
			await agreeWithNode(
				`
async function* parcels() {
  try { yield "blue"; } finally { console.log(await Promise.resolve("closing")); }
}
async function open() {
  for await (const item of parcels()) {
    console.log(item);
    break;
  }
  console.log("closed");
}
open();
`,
				undefined,
				[[]],
			);
		});
		test("for await preserves a body throw when closing rejects", async () => {
			await agreeWithNode(
				`
const source = {
  [Symbol.asyncIterator]() { return this; },
  next() { return { value: "blue" }; },
  return() { console.log("closing"); return Promise.reject("close"); },
};
async function open() {
  try {
    for await (const ignored of source) throw "body";
  } catch (reason) { console.log(reason); }
}
open();
`,
				undefined,
				[[]],
			);
		});
	});

	describe("async functions", () => {
		test("awaits interleave with promise reactions in Node's order", async () => {
			await agreeWithNode(
				`
const log = []
const ready = Promise.resolve()
async function plain() {
  log.push("plain 1")
  await undefined
  log.push("plain 2")
  await ready
  log.push("plain 3")
}
async function thenable() {
  log.push("thenable 1")
  const value = await { then(resolve) { log.push("then called"); resolve(7) } }
  log.push("thenable " + value)
}
async function forwards() { return Promise.resolve(5) }
async function direct() { return 6 }
plain()
thenable()
forwards().then((value) => log.push("forwards " + value))
direct().then((value) => log.push("direct " + value))
ready.then(() => log.push("tick 1")).then(() => log.push("tick 2"))
  .then(() => log.push("tick 3")).then(() => log.push("tick 4"))
log.push("sync")
setTimeout(() => console.log(log.join("\\n")), 0)
`,
				undefined,
				[[]],
			);
		});

		test("returns, throws and breaks pass through finally blocks that await", async () => {
			await agreeWithNode(
				`
const steps = []
async function overrides() {
  try { return "try" } finally { await null; steps.push("finally ran") }
}
async function rethrows() {
  try { await Promise.reject(new TypeError("first")) } finally { steps.push("cleanup"); await 1 }
}
async function replaces() {
  try { throw new Error("inner") }
  catch (error) { await 0; throw new RangeError("wrapped " + error.message) }
  finally { steps.push("replaces finally") }
}
async function exits() {
  for (let i = 0; i < 5; i++) {
    try {
      if (i === 2) break
      await i
      steps.push("loop " + i)
    } finally { steps.push("loop finally " + i) }
  }
  return "done"
}
const report = (label) => [
  (value) => steps.push(label + " fulfilled " + value),
  (error) => steps.push(label + " rejected " + error.name + ": " + error.message),
]
overrides().then(...report("overrides"))
rethrows().then(...report("rethrows"))
replaces().then(...report("replaces"))
exits().then(...report("exits"))
setTimeout(() => console.log(steps.join("\\n")), 0)
`,
				undefined,
				[[]],
			);
		});

		test("a throwing parameter default rejects the promise instead of throwing", async () => {
			await agreeWithNode(
				`
async function configured(value = Number(process.argv[2]) > 0 ? missing.value : 1) {
  return value
}
const pending = configured()
console.log(typeof pending.then)
pending.then((value) => console.log("fulfilled", value), (error) => console.log("rejected", error.name))
`,
				undefined,
				[["1"], ["0"]],
			);
		});

		test("closures capture per-iteration bindings and values that live across awaits", async () => {
			await agreeWithNode(
				`
const readers = []
async function collect(count) {
  let shared = 0
  const tag = { name: "batch" }
  for (let i = 0; i < count; i++) {
    const label = "item " + i
    await null
    shared += i
    readers.push(() => label + " of " + tag.name + " sees " + shared)
  }
  const bump = () => shared++
  await bump()
  return bump
}
collect(Number(process.argv[2])).then((bump) => {
  bump()
  console.log(readers.map((read) => read()).join(", "))
})
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[["3"], ["0"]],
			);
		});

		test("async arrows, methods and class methods keep their receiver across awaits", async () => {
			await agreeWithNode(
				`
const counter = {
  total: 10,
  async add(amount) {
    await null
    this.total += amount
    const later = async () => { await null; return this.total }
    return later()
  },
}
class Account {
  #balance = 0
  constructor(owner) { this.owner = owner }
  async deposit(amount) {
    const before = this.#balance
    await Promise.resolve()
    this.#balance = before + amount
    return this.owner + " has " + this.#balance
  }
  static async open(owner, amount) {
    const account = new Account(owner)
    await account.deposit(amount)
    return account
  }
}
const square = async (value) => (await value) * (await value)
async function main() {
  console.log(await counter.add(5), counter.total)
  const account = await Account.open("Robin", 4)
  console.log(await account.deposit(3))
  console.log(await square(Promise.resolve(9)))
}
main()
`,
				undefined,
				[[]],
			);
		});

		test("a call that throws before its await rejects or reaches the enclosing catch", async () => {
			await agreeWithNode(
				`
const fail = (message) => { throw new Error(message) }
async function guarded(input) {
  try {
    await (input > 0 ? fail("inside try") : input)
    return "awaited " + input
  } catch (error) {
    return "caught " + error.message
  }
}
async function unguarded() {
  const value = await fail("unguarded")
  return value
}
guarded(Number(process.argv[2])).then(console.log)
const result = unguarded()
console.log(typeof result.then)
result.catch((error) => console.log("rejected", error.message))
`,
				undefined,
				[["1"], ["0"]],
			);
		});

		test("awaited dynamic imports evaluate a module once and catch its failure", async () => {
			await agreeWithNode(
				{
					"main.js": `
globalThis.evaluations = (globalThis.evaluations ?? 0) + 1
export const label = "entry"
async function load() {
  const self = await import("./main.js")
  const again = await import("./main.js")
  console.log(self === again, self.label, globalThis.evaluations)
  try {
    await import("./fail.js")
  } catch (error) {
    console.log("caught", error.message)
  }
  const { answer } = await import("./answer.js")
  return answer
}
load().then((answer) => console.log("answer", answer))
console.log("sync")
`,
					"fail.js": 'throw new Error("broken module")',
					"answer.js": "export const answer = 42",
				},
				undefined,
				[[]],
			);
		});

		test("async functions and methods are not constructors and have no prototype property", async () => {
			await agreeWithNode(
				`
async function declared(a, b = 1) {}
const expression = async function () {}
const holder = { async method() {} }
class Owner { async run() {} }
for (const fn of [declared, expression, holder.method, Owner.prototype.run]) {
  let constructed = "constructed"
  try { new fn() } catch (error) { constructed = error.name }
  console.log(fn.name, fn.length, fn.constructor.name, Object.hasOwn(fn, "prototype"), constructed)
}
`,
				undefined,
				[[]],
			);
		});

		test("async function expressions keep their name, arguments and hoisted bindings across awaits", async () => {
			await agreeWithNode(
				`
const named = async function twice(value) {
  const first = await value
  return typeof twice + " " + first * 2 + " " + arguments.length
}
function outer(label) {
  async function inner(delay) {
    var hoisted = label
    await null
    return hoisted + ":" + delay + ":" + [...arguments].join("+")
  }
  return inner
}
async function main() {
  console.log(await named(Promise.resolve(Number(process.argv[2])), "extra"))
  console.log(await outer("box")(4, 5))
  console.log(await (async function () { return "anonymous" })())
}
main()
`,
				undefined,
				[["21"], ["abc"]],
			);
		});

		test("awaits inside operands, switch discriminants and loops keep partial results", async () => {
			await agreeWithNode(
				`
const later = (value) => new Promise((resolve) => setTimeout(() => resolve(value), 0))
async function operands(input) {
  const parts = [1, await 2, 3]
  const record = { first: await later("x"), second: parts.length }
  const sum = (await 4) + (await later(5)) * 2
  const chosen = input > 0 ? await "positive" : await "other"
  const fallback = (await null) ?? (await "default")
  const largest = Math.max(await 3, parts[0], await later(input))
  return [parts.join(","), record.first, record.second, sum, chosen, fallback, largest].join(" ")
}
async function branch(kind) {
  switch (await kind) {
    case "one": return 1
    case "two": { const value = await later(2); return value }
    default: return -1
  }
}
async function iterate() {
  const seen = []
  for (const letter of ["p", "q", "r"]) seen.push(await letter)
  const closing = {
    [Symbol.iterator]() {
      let step = 0
      return { next: () => ({ value: step, done: step++ > 3 }), return: () => { seen.push("closed"); return {} } }
    },
  }
  for (const value of closing) {
    await null
    if (value === 2) break
    seen.push(value)
  }
  let count = 0
  while ((await count) < 3) count++
  seen.push(count)
  return seen.join(" ")
}
async function main() {
  console.log(await operands(Number(process.argv[2])))
  console.log(await branch("one"), await branch("two"), await branch("three"))
  console.log(await iterate())
  let total = 0
  for (let i = 0; i < 2000; i++) total += await i
  console.log(total)
}
main()
`,
				undefined,
				[["7"], ["-3"], ["abc"]],
			);
		});
	});
	describe("unhandled rejections", () => {
		const failsAfterAwait = `async function fails(label) {
  await null
  throw new TypeError(label + " thrown after await")
}
console.log("start")
`;

		test.each([
			[
				"a Node module",
				`import { EventEmitter } from "node:events"
const emitter = new EventEmitter()
emitter.on("ready", (label) => fails(label))
${failsAfterAwait}emitter.emit("ready", "job")
`,
			],
			[
				"setImmediate next to web timers",
				`${failsAfterAwait}setTimeout(() => setImmediate(() => fails("job")), 0)\n`,
			],
		])(
			"a program that uses %s exits as Node does and names the reason",
			async (_use, source) => {
				const built = await buildAll(source);
				const node = report(process.execPath, [built.space.entry]);
				const reason = node.stderr.split("\n").find((line) => /^[A-Z]\w*: /.test(line));
				expect(reason, node.stderr).toBeDefined();
				for (const [mode, product] of Object.entries(runProducts(built))) {
					expect({ status: product.status, stdout: product.stdout }, mode).toEqual({
						status: node.status,
						stdout: node.stdout,
					});
					expect(product.stderr, mode).toContain(reason);
				}
			},
		);

		test.each([
			["no host API", 'Promise.reject(new Error("unobserved"))'],
			["only web timers", 'setTimeout(() => Promise.reject(new Error("unobserved")), 0)'],
			[
				"only Web APIs",
				'new AbortController()\nnew Response("x").text().then(() => Promise.reject(new Error("unobserved")))',
			],
		])(
			"a program that uses %s reports the rejection and exits with status 0",
			async (_use, rejection) => {
				const built = await buildAll(`console.log("start")\n${rejection}\n`);
				for (const [mode, product] of Object.entries(runProducts(built))) {
					expect({ status: product.status, stdout: product.stdout }, mode).toEqual({
						status: 0,
						stdout: "start\n",
					});
					expect(product.stderr, mode).toContain(
						"Uncaught (in promise) Error: unobserved",
					);
				}
			},
		);
	});
	describe("global script declarations", () => {
		/** Builds the three products of `entry` with the given Script goals and runs each. */
		async function runScriptProgram(
			space: Workspace,
			scriptGoals: Record<string, "sloppy" | "strict">,
		) {
			const options = {
				entry: realpathSync(space.entry),
				store: space.store,
				scriptGoals,
				persistence: "off",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			} as const;
			const allocated = path.join(space.root, "allocated");
			const spilled = path.join(space.root, "spilled");
			const image = path.join(space.root, "program.image");
			await buildFixtureProducts([
				{ ...options, pack, output: allocated },
				{ ...options, pack, output: spilled, allocation: "spill-only" },
				{ ...options, product: "portable", output: image },
			]);
			return [
				run(allocated, []),
				run(spilled, []),
				run(runnerForImage(runners, readFileSync(image)), [image]),
			];
		}

		/**
		 * An entry module imports the sloppy scripts in order; Node runs the same
		 * scripts in order in its main context, whose loader takes their imports.
		 */
		async function expectScriptsAgreeWithNode(scripts: Record<string, string>) {
			const names = Object.keys(scripts);
			const space = workspace(
				{
					...scripts,
					"main.mjs": names.map((name) => `import "./${name}";`).join("\n"),
					"reference.cjs": `const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { constants, runInThisContext } = require("node:vm");
for (const name of ${JSON.stringify(names)}) {
	const filename = join(__dirname, name);
	runInThisContext(readFileSync(filename, "utf8"), {
		filename,
		importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
	});
}
`,
				},
				"main.mjs",
			);
			const directory = path.dirname(realpathSync(space.entry));
			const results = await runScriptProgram(
				space,
				Object.fromEntries(
					names.map((name) => [path.join(directory, name), "sloppy"] as const),
				),
			);
			const expected = run(process.execPath, [path.join(directory, "reference.cjs")]);
			for (const result of results) expect(result).toEqual(expected);
		}

		test.each(["sloppy", "strict"] as const)(
			"the last function declaration wins in a %s script",
			async (goal) => {
				const source = `
				${goal === "strict" ? '"use strict";' : ""}
				console.log(read());
				function read() { return "first"; }
				var read;
				function read() { return "last"; }
			`;
				const space = workspace(source, "main.cjs");
				const entry = realpathSync(space.entry);
				const expected = run(process.execPath, [entry]);
				for (const result of await runScriptProgram(space, { [entry]: goal }))
					expect(result).toEqual(expected);
			},
		);

		test("a script that imports its own file evaluates it once more, as a module", async () => {
			await expectScriptsAgreeWithNode({
				"self.js": `
					var evaluations = (globalThis.evaluations ?? 0) + 1;
					globalThis.evaluations = evaluations;
					console.log("evaluation", evaluations, typeof this);
					if (evaluations === 1)
						Promise.all([import("./self.js"), import("./self.js")]).then(async ([first, second]) => {
							const third = await import("./self.js");
							console.log(first === second, first === third, first[Symbol.toStringTag], globalThis.evaluations);
						});
				`,
			});
		});

		test("later scripts share a script's lexical bindings and their dead zone", async () => {
			await expectScriptsAgreeWithNode({
				"first.js": `
					let counter = 1;
					const label = "first";
					class Shape {}
					function readLater() { return later; }
				`,
				"second.js": `
					try { readLater(); } catch (error) { console.log(error.constructor.name); }
					let later = "later";
					console.log(readLater(), counter, label, typeof Shape, "counter" in globalThis);
					counter++;
					try { label = "changed"; } catch (error) { console.log(error.constructor.name); }
				`,
				"third.js": `console.log(counter, label);`,
			});
		});

		test("a global lexical declaration hides the global property a site cached", async () => {
			await expectScriptsAgreeWithNode({
				"first.js": `
					globalThis.shadowed = "property";
					function read() { return shadowed; }
					function write(value) { shadowed = value; }
					for (let i = 0; i < 3; i++) read();
					write("written");
					console.log(read());
				`,
				"second.js": `
					let shadowed = "lexical";
					console.log(read(), globalThis.shadowed);
					write("assigned");
					console.log(shadowed, globalThis.shadowed);
				`,
			});
		});

		test("cached global data accesses follow descriptor changes and deletion", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function read() { return changing; }
					function type() { return typeof changing; }
					function write(value) { "use strict"; changing = value; }
					function get(object) { return object.changing; }
					function set(object, value) { object.changing = value; }
					function attempt(action) {
						try { console.log(action()); }
						catch (error) { console.log(error.name); }
					}

					globalThis.changing = 1;
					write(2);
					set(globalThis, 3);
					console.log(read(), type(), get(globalThis));

					Object.defineProperty(globalThis, "changing", { value: 4 });
					console.log(read(), get(globalThis));
					Object.defineProperty(globalThis, "changing", { writable: false });
					attempt(() => write(5));
					set(globalThis, 5);
					console.log(read(), get(globalThis));

					delete globalThis.changing;
					attempt(read);
					attempt(() => write(6));
					console.log(type(), get(globalThis));

					let backing = "getter";
					Object.defineProperty(globalThis, "changing", {
						configurable: true,
						get() { return backing; },
						set(value) { backing = value; }
					});
					console.log(read(), type(), get(globalThis));
					write("bare");
					console.log(get(globalThis));
					set(globalThis, "named");
					console.log(read());
				`,
			});
		});

		test("a deleted global resolves through a prototype or is created by a sloppy store", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function read() { return drifting; }
					function type() { return typeof drifting; }
					function write(value) { drifting = value; }
					write(1);
					write(2);
					console.log(read(), type());
					delete globalThis.drifting;
					console.log(type());
					const prototype = Object.create(Object.getPrototypeOf(globalThis));
					Object.setPrototypeOf(globalThis, prototype);
					prototype.drifting = "inherited";
					console.log(read(), type());
					write(3);
					console.log(read(), prototype.drifting);
				`,
			});
		});

		test("named sites distinguish the global receiver and follow its table through growth", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function get(object) { return object.stored; }
					function set(object, value) { object.stored = value; }
					for (let i = 0; i < 32; i++) globalThis["padding" + i] = i;
					set(globalThis, "global");
					set(globalThis, "before");
					console.log(get(globalThis));
					for (let i = 32; i < 512; i++) globalThis["padding" + i] = i;
					for (let i = 0; i < 512; i++) delete globalThis["padding" + i];
					set(globalThis, "after");
					console.log(get(globalThis));
					const ordinary = { stored: "ordinary" };
					console.log(get(ordinary));
					set(ordinary, "changed");
					console.log(get(globalThis), get(ordinary));
				`,
			});
		});

		test("cached global stores invalidate inherited reads after the global becomes a prototype", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function write(value) { inheritedFromGlobal = value; }
					function read(object) { return object.inheritedFromGlobal; }
					write("first");
					write("before");
					const child = Object.create(globalThis);
					console.log(read(child));
					write("after");
					console.log(read(child));
				`,
			});
		});

		test("a script whose lexical declaration collides runs none of its code", async () => {
			await expectScriptsAgreeWithNode({
				"first.js": `let taken = 1; console.log("first");`,
				"second.js": `console.log("second"); let taken = 2;`,
			});
		});
	});

	describe("labeled control flow", () => {
		test("continue and break resolve nested labels on the same loop", async () => {
			await agreeWithNode(
				`
				let n = 0;
				outer: alias: while (n < 10) {
					while (true) {
						n++;
						if (n < 4) continue alias;
						break outer;
					}
				}
				console.log(n);
			`,
				undefined,
				[[]],
			);
		});

		test("a labeled break exits a block from its nested loop", async () => {
			await agreeWithNode(
				`
				region: {
					for (const value of [1, 2]) {
						console.log(value);
						break region;
					}
					console.log("still in region");
				}
				console.log("done");
			`,
				undefined,
				[[]],
			);
		});

		test("a labeled continue runs finally and closes the iterator it leaves", async () => {
			await agreeWithNode(
				`
				const iterable = {
					[Symbol.iterator]() {
						return { next() { return { value: 1, done: false }; },
							return() { console.log("close"); return {}; } };
					}
				};
				next: for (const step of [1, 2]) {
					for (const value of iterable) {
						try { continue next; }
						finally { console.log("finally", step, value); }
					}
				}
			`,
				undefined,
				[[]],
			);
		});
	});
	describe("assignment references", () => {
		test("an array rest assignment makes its reference before draining the iterator", async () => {
			await agreeWithNode(
				`
				const events = [];
				const target = { set value(array) { events.push("set:" + array.length); } };
				const key = { toString() { events.push("coerce"); return "value"; } };
				const iterable = {
					[Symbol.iterator]() {
						events.push("iterator");
						return { next() { events.push("next"); return { done: true }; } };
					}
				};
				const base = () => { events.push("base"); return target; };
				const property = () => { events.push("property"); return key; };
				[...base()[property()]] = iterable;
				console.log(events.join(":"));
			`,
				undefined,
				[[]],
			);
		});

		test("destructuring can replace a hoisted function binding", async () => {
			await agreeWithNode(
				`
				function read() { return 1; }
				const original = read;
				[read] = [() => 2];
				console.log(original(), read());
			`,
				undefined,
				[[]],
			);
		});

		test("assigning before let initialization throws after evaluating the right side", async () => {
			await agreeWithNode(
				`
				try {
					late = (console.log("right"), 1);
					let late;
				} catch (error) { console.log(error.name, error.message); }
			`,
				undefined,
				[[]],
			);
		});
	});
});

const ARGUMENT_MOVES = `const n = Number(process.argv[2])
function weigh(a, b, c, d, e, f, g, h, i, j) {
  return a * 1 + b * 2 + c * 3 + d * 4 + e * 5 + f * 6 + g * 7 + h * 8 + i * 9 + j * 10
}
function shuffle(a, b, c, d, e, f, g, h, i, j) {
  return weigh(j, a, i, b, h, c, g, d, f, e) - weigh(b, c, d, e, f, g, h, i, j, a)
}
let a = n
let b = n + 1
let c = 0.5
let d = -n
for (let k = 0; k < 7; k++) {
  const t = a
  a = b
  b = c
  c = d
  d = t
}
console.log(shuffle(n, 1, 2, 3, 4, 5, 6, 7, 8, 9), shuffle(9, 8, 7, 6, 5, 4, 3, 2, 1, n))
console.log(a, b, c, d, weigh(n), weigh())
`;

const NUMBERS = `const n = Number(process.argv[2])
function mix(x, y) {
  const sum = x + y
  const difference = x - y
  const product = x * y
  const quotient = x / y
  const rest = x % y
  console.log(sum, difference, product, quotient, rest, -x, -y)
  console.log(x < y, x <= y, x > y, x >= y, x === y, x !== y, x == y, x != y)
}
mix(n, 3)
mix(n * 1000003, 2147483647)
mix(n + 0.25, -0.5)
mix(-0, n)
mix(n, 0)
let big = 2147483600 + n
let fraction = n / 7
let count = 0
for (let k = 0; k < 100; k++) {
  big = big + k
  fraction = fraction * 1.01 + (k % 4)
  count = count - k * 3
}
console.log(big, fraction, count, -count % 7, Math.sqrt(big), Math.floor(fraction), Math.round(-2.5 * n))
console.log(Math.max(big, fraction, n), Math.min(-0, 0), Math.abs(count), Math.trunc(-fraction), Math.ceil(n / 3))
`;

const CALLS = `const n = Number(process.argv[2])
function fib(k) { return k < 2 ? k : fib(k - 1) + fib(k - 2) }
function pick(x) {
  if (x > 5) return x / 2
  if (x < 0) return -x
  return x === 0 ? 0.5 : x
}
function keep(x) {
  const a = x + 1
  const b = x * 2
  const c = x / 3
  const d = fib(10) + a
  const e = fib(5) * b
  const f = pick(c) - pick(-a)
  return a + b + c + d + e + f + pick(x)
}
function count(x, depth) { return depth > 0 ? count(x + depth, depth - 1) + 1 : x }
console.log(fib(15), keep(n), keep(n + 0.5), pick(n), pick(-n), count(n, 40))
`;

const EXCEPTIONS = `const n = Number(process.argv[2])
function risky(i) { if (i % 3 === 0) throw i; return i * 2 }
let sum = 0
let scaled = 0.5
let caught = 0
for (let i = 0; i < 12; i = i + 1) {
  try {
    sum = sum + risky(i + n)
    scaled = scaled * 1.5
  } catch (e) {
    sum = sum - e
    caught = caught + 1
  } finally {
    scaled = scaled + 1
  }
}
function nested(x) {
  const a = x
  const b = x * 2
  const c = x / 4
  try {
    try { if (x > 0) throw a + b } catch (e) { throw e + c }
    return a - b
  } catch (e) {
    return e * 2 + a
  } finally {
    console.log(a, b, c)
  }
}
let big = 2147483646 + n
let steps = 0
const empty = {}
for (let i = 0; i < 4; i = i + 1) {
  try { big = big + 1; steps = steps + 1; empty.missing.value } catch (e) { console.log(big, steps) }
}
console.log(sum, scaled, caught, nested(n), nested(-n), big, steps)
`;

const LOOPS = `const n = Number(process.argv[2])
function touch(x) { return x + 1 }
let total = 0
let product = 1
let alternating = 0.5
for (let i = 0; i < 30; i++) {
  if (i % 5 === 4) continue
  if (i > n + 20) break
  for (let j = 0; j < i % 4; j++) {
    total = total + i * j
    product = product * 1.0001 + j
  }
  alternating = -alternating + i / 3
}
let k = n
let steps = 0
do { k = k - 3; steps++ } while (k > 0 && steps < 1000)
let w = 0
while (w < n * 2 && w < 50) w = w + 1.5
let v0 = n
let v1 = n + 1
let v2 = n * 2
let v3 = n / 3
let v4 = 0.25
let v5 = -n
let v6 = n * n
let v7 = 1
let v8 = 2.5
let v9 = n - 7
let v10 = 3
let v11 = n % 4
let v12 = 1.75
let v13 = 4
for (let i = 0; i < 9; i++) {
  v0 = touch(v1 + i)
  v1 = v2 - v3
  v2 = v4 * 2 + v5
  v3 = v6 / 4 + v7
  v4 = v8 - v9
  v5 = touch(v10 + v11)
  v6 = v12 * v13 - i
  v7 = v0 + v13
  v8 = v1 * 0.5
  v9 = v2 + v4
  v10 = v3 - v5
  v11 = v6 % 5
  v12 = v7 / 3
  v13 = v8 + v9
}
console.log(total, product, alternating, k, steps, w)
console.log(v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13)
`;

// The exponent RangeError and the assignment to `undefined` print only the error's
// name: the runtime words those two messages differently from V8.
const OPERATORS = `const text = process.argv[2]
const n = Number(text)
function bits(x, y) {
  console.log(x | y, x & y, x ^ y, ~x, x << y, x >> y, x >>> y, x ** y)
}
bits(n, 3)
bits(n, 33)
bits(n, -1)
bits(-n, 31)
bits(n * 2147483648, 32)
bits(n + 4294967296, 0)
bits(-0, n)
bits(n / 0, 1)
bits(text, n)
bits(true, n)
bits(undefined, false)
let hash = 0
for (let i = 0; i < 50; i++) hash = (hash * 31 + i + n) | 0
let rotate = -1640531527
for (let i = 0; i < 20; i++) rotate = (rotate << 5) | (rotate >>> 27)
let unsigned = 0
for (let i = 0; i < 40; i++) unsigned = (unsigned + 123456789 * i) >>> 0
let flags = n | 0
flags |= 12
flags &= ~4
flags ^= 3
flags <<= 2
flags >>= 1
flags >>>= 0
let power = 2
power **= n
console.log(hash, rotate, unsigned, flags, power, 2 ** 31 | 0, 2 ** 32 >>> 0, -1 >>> 0, (-1 >>> 0) | 0, 2 ** -1, (-2) ** 0.5, 0 ** -1, (-8) ** (1 / 3))
const first = { valueOf() { console.log(1); return n } }
const second = { valueOf() { console.log(2); return 3 }, toString() { return text } }
console.log(first | second, first << second, first ** second)
const named = { toString() { console.log(3); return text } }
console.log(named >>> 1, ~named)
const big = BigInt(5)
function attempt(compute) {
  try { console.log(compute()) } catch (e) { console.log(e.name, e.message) }
}
attempt(() => big | BigInt(3))
attempt(() => big << BigInt(2))
attempt(() => big >> BigInt(1))
attempt(() => big ** BigInt(3))
attempt(() => ~big)
attempt(() => big ^ n)
attempt(() => big >>> BigInt(1))
attempt(() => n ** big)
try { big ** BigInt(-1) } catch (e) { console.log(e.name) }
console.log(typeof n, typeof text, typeof first, typeof (() => n), typeof big, typeof undefined)
`;

const GLOBALS = `const n = Number(process.argv[2])
globalThis.counter = n
counter = counter + 1
counter++
++counter
counter |= 0
counter **= 2
counter -= 1
console.log(counter, globalThis.counter, typeof counter, typeof missing)
function bump(step) { counter += step; return typeof missing === typeof undefined ? counter : -1 }
console.log(bump(2), bump(-1), globalThis.counter)
const calls = { count: 0 }
const probe = () => { calls.count = calls.count + 1; return calls.count }
try { undeclared = probe() } catch (e) { console.log(e.name, e.message, calls.count) }
try { console.log(undeclared) } catch (e) { console.log(e.name, e.message) }
try { undeclaredCount++ } catch (e) { console.log(e.name, e.message) }
try { undeclared += probe() } catch (e) { console.log(e.name, e.message, calls.count) }
try { undefined = n } catch (e) { console.log(e.name) }
console.log(typeof undeclared, typeof globalThis.undeclared, Infinity - n, NaN === NaN, undefined)
globalThis.undeclared = 3
undeclared = undeclared * n
console.log(undeclared, globalThis.Math === Math, Math.max(n, 2), typeof Math.max)
`;

const STRINGS = `const input = process.argv[2] ?? "none"
const n = Number(input)
const greeting = "h\u00e9llo"
const quoted = 'it\\'s'
console.log(greeting, quoted, greeting.length, greeting.charCodeAt(1), greeting.slice(1, 3), greeting.indexOf("l"), greeting[4])
console.log(\`\${input}:\${n + 1}\`, \`plain\`, \`\${n}\${n}\`, "a" + n, n + "b", "x" + true + null + undefined)
console.log(input < "5", "abc" < "abd", "b" > "a", input == n, "10" == 10, input === "7")
let built = ""
for (let i = 0; i < 4; i++) built = built + String.fromCharCode(97 + i) + i
console.log(built, built.length, built.toUpperCase(), built.includes("c2"))
const named = { toString() { return "named" }, valueOf() { return 42 } }
console.log(\`\${named}\`, "" + named, named + 1)
try { console.log(\`\${Symbol("s")}\`) } catch (error) { console.log(error.name, error.message) }
`;

const CONSTRUCTION = `const n = Number(process.argv[2])
function Point(x, y) {
  this.x = x
  this.y = y
}
function Replaced(value) {
  this.ignored = true
  return { value }
}
function Kept(value) {
  this.kept = value
  return 5
}
function Counter(start) {
  this.count = start
  const bump = () => { this.count = this.count + 1 }
  bump()
}
function sum(a, b, c) { return a + b + c }
function strictThis() { return typeof this }
const point = new Point(n, 2)
console.log(point.x, point.y, new Replaced(n).value, new Replaced(n).ignored, new Kept(n).kept, new Counter(n).count)
console.log(typeof sum, sum.name, sum.length, Point.length, strictThis())
const alias = sum
const values = [n, 2, 3]
console.log(alias(1, 2, 3), alias === sum, sum(...values), sum(0, ...[n, 6]), Math.max(...values, 9))
console.log([0, ...values, 4].length, [...values, ...values].join("-"), new Point(...values).y)
console.log(new Error("boom " + n).message, new Point().x)
const arrow = () => 1
try { new arrow() } catch (error) { console.log(error.name) }
try { new n() } catch (error) { console.log(error.name) }
try { sum(...n) } catch (error) { console.log(error.name) }
`;

const BRANCHING = `const n = Number(process.argv[2])
function classify(value) {
  switch (typeof value) {
    case "number":
      if (value > 5) return "big"
    case "bigint":
      return "numeric"
    default:
      return "other"
    case "string":
      break
  }
  return "text"
}
function letters(k) {
  let out = ""
  switch (k) {
    default:
      out += "?"
    case 1:
      out += "a"
    case 2:
      out += "b"
      break
    case 7:
      out += "c"
  }
  return out
}
console.log(classify(n), classify("s"), classify(null), letters(n), letters(1), letters(2))
const holder = { inner: { value: n }, method() { return this.inner.value } }
const missing = n > 5 ? undefined : null
console.log(missing?.x, holder?.inner.value, holder.absent?.value, holder.inner?.["value"], missing?.a.b.c)
console.log(missing?.(), holder.method?.(), holder.absent?.(), holder?.method())
console.log(missing ?? "fallback", n ?? 1, 0 ?? 1, "" ?? "x", null == undefined, null === undefined, typeof null)
`;

const ITERATION = `const n = Number(process.argv[2])
function total(values) {
  let sum = 0
  for (const value of values) {
    if (value < 0) continue
    if (value > 100) break
    sum += value
  }
  return sum
}
function firstOver(values, limit) {
  for (const value of values) if (value > limit) return value
  return -1
}
function trace(limit) {
  const log = []
  const iterator = {
    count: 0,
    next() {
      this.count = this.count + 1
      log.push("next" + this.count)
      return { value: this.count, done: this.count > 3 }
    },
    return() {
      log.push("return")
      return {}
    },
  }
  const iterable = {}
  iterable[Symbol.iterator] = () => {
    iterator.count = 0
    return iterator
  }
  for (const value of iterable) if (value === limit) break
  try {
    for (const value of iterable) if (value === 1) throw new Error("stop")
  } catch (error) {
    log.push(error.message)
  }
  for (const value of iterable) log.push("v" + value)
  return log.join(" ")
}
let text = ""
for (const ch of "h\u00e9" + n) text += ch.toUpperCase()
console.log(total([1, 2, -5, n, 200, 7]), firstOver([1, n, 9], 4), text, trace(n))
for (const [index, value] of ["x", "y"].entries()) console.log(index, value)
try { for (const value of n) console.log(value) } catch (error) { console.log(error.name) }
`;

const PLACES_OF_LOOPS = `const log = [];
function counted(n, name, closes) {
  return {
    [Symbol.iterator]() {
      let i = 0;
      return {
        next: () => (i < n ? { value: { i: i++ }, done: false } : { value: "end", done: true }),
        return() { log.push(name); return closes(); },
      };
    },
  };
}
const attempt = (f) => { try { return f() } catch (error) { return error.name + ": " + error.message } };
const pairs = (left, right) => {
  const out = [];
  for (const x of left) for (const y of right) { if (y === 3) break; out.push(x + ":" + y); }
  return out.join();
};
const find = (values) => { for (const value of values) if (value.i === 1) return "at " + value.i; return "none"; };
const fails = (values) => { for (const value of values) if (value.i === 1) throw new RangeError("in the loop"); };
const grows = (values) => { let seen = 0; for (const value of values) { if (seen < 5) values.push([value]); seen++; } return seen; };
const shrinks = (values) => { const seen = []; for (const value of values) { seen.push(value); values.length = 2; } return seen.join(); };
const each = (values) => { const seen = []; for (const value of values) seen.push(String(value)); return seen.join("|"); };
const takeApart = ([a, , b = "none " + a, ...rest]) => [a, b, rest.length].join();
const depth = (node) => { let total = node.length; for (const child of node) total += depth(child); return total; };
function* steps(values) {
  let total = 0;
  for (const value of values) total += value;
  yield total;
  for (const value of values) yield value * 2;
  yield* values;
  yield* "h\u00e9\u{1F600}";
}
async function waits(values) {
  let total = 0;
  for (const value of values) { for (const other of values) total += other; total += await value; }
  return total;
}
const fine = () => ({});
console.log(pairs([1, 2], [2, 3, 4]), pairs("ab", new Set([1, 2])), find(counted(3, "a", fine)), find([{ i: 0 }]));
console.log(attempt(() => fails(counted(3, "b", fine))), attempt(() => fails(counted(3, "c", () => { throw new Error("closing") }))));
console.log(attempt(() => find(counted(3, "d", () => { throw new Error("closing") }))), attempt(() => find(counted(3, "e", () => 5))));
console.log(grows([1]), shrinks([1, 2, 3, 4]), each([1, , 3]), each("a\u{1F600}b" + log.length), each(new Map([[1, 2]])));
console.log(takeApart([1, 2]), takeApart("abcdef"), takeApart(new Set([5, 6, 7, 8])), depth([[[]], [[], [[]]]]));
console.log([...steps([1, 2, 3])].join());
for (const wrong of [5, undefined, { [Symbol.iterator]: () => 3 }, { [Symbol.iterator]: () => ({ next: 7 }) }, { [Symbol.iterator]: () => ({ next: () => "x" }) }])
  console.log(attempt(() => each(wrong)));
const accessor = [1, 2, 3];
Object.defineProperty(accessor, 1, { get: () => "read" });
class Own extends Array { *[Symbol.iterator]() { yield "own"; } }
console.log(each(accessor), each(Own.of(1, 2)));
waits([1, 2, 3]).then((total) => console.log(total, log.join()));
`;

const PATTERNS = `const double = (x) => x * 2
const n = Number(process.argv[2])
function point({ x, y = 0, ...rest }) {
  return x + "," + y + "," + Object.keys(rest).join("|")
}
function options({ verbose = false, depth: level = 1 } = {}) {
  return verbose + ":" + level
}
function collect(first, ...others) {
  return first + ":" + others.length + ":" + others.join("+")
}
function nested(n) {
  const { a: { b }, c: [d, ...e] } = { a: { b: n }, c: [2, 3, 4] }
  const [f, [g, h] = [5, 6], ...i] = [7, undefined, 8, 9]
  const { 0: zero, ["k" + 1]: k1 } = Object.assign(["z"], { k1: "one" })
  const [late = double(n)] = []
  return [b, d, e.join(""), f, g, h, i.join(""), zero, k1, late].join(" ")
}
console.log(point({ x: n, z: 3, w: 4 }), point({ x: 2, y: n }), options(), options({ verbose: true, depth: n }))
console.log(collect(n), collect(1, 2, n), collect.length, double.name, nested(n))
try { const { missing } = null } catch (error) { console.log(error.message) }
try { point() } catch (error) { console.log(error.message) }
const holder = { inner: undefined }
try { const { field } = holder.inner } catch (error) { console.log(error.message) }
try { for (const { a } of [undefined]) console.log(a) } catch (error) { console.log(error.message) }
`;

// `sum` makes no call, not even a comparison that could run `valueOf`, so its loop
// values take caller-saved registers.
const POLLED_LOOP = `const n = Number(process.argv[2])
function churn(k) {
  const junk = []
  for (let i = 0; i < k; i++) junk[i] = [i]
  return junk.length
}
function sum(limit) {
  const bound = limit | 0
  let total = 0
  let mixed = 0
  let scaled = 0.5
  for (let i = 0; i < bound; i++) {
    total = (total + i) | 0
    mixed = mixed ^ (i * 7)
    scaled = scaled * 1.0001 + 0.25
  }
  return total + mixed * 2 + scaled
}
churn(500)
console.log(sum(20000 + n))
churn(500)
console.log(sum(30000))
`;

const SPIN = `function spin(limit) {
  let total = 0
  try {
    for (let i = 0; ; i++) total = (total + i * limit) | 0
  } finally {
    console.log(-1)
  }
  return total
}
console.log(0)
console.log(spin(Number(process.argv[2])))
`;

// Node names where each function's entry check would stop: the first statement, a
// first declaration's initializer, the parameter list when a default runs first, or
// the operator of an arrow's expression body.
const OVERFLOW = `const n = Number(process.argv[2])
function declared(x) { const next = x + 1; return declared(next) + 1 }
function defaulted(x = n) { return defaulted(x + 1) + 1 }
const arrow = (x) => arrow(x + 1) + 1
const expression = function (x) {
  if (x < 0) return 0
  return expression(x + 1) + 1
}
function top(overflow) {
  try {
    return overflow(n)
  } catch (error) {
    return error.stack.split("\\n").slice(0, 3).join("\\n")
  }
}
console.log(top(declared))
console.log(top(defaulted))
console.log(top(arrow))
console.log(top(expression))
`;
