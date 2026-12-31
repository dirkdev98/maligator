// Objects that keep slots for their names, some of which only hold objects of one maker, and
// every way to give those something else.
class State {
	constructor(n) {
		this.count = n;
		this.name = "s" + n;
		this.next = null;
	}
	bump() {
		return ++this.count;
	}
}
class Options {
	constructor() {
		this.strict = true;
		this.depth = 3;
	}
}
class Machine {
	constructor(n) {
		this.state = new State(n);
		this.options = new Options();
		this.log = [];
		this.id = n;
	}
	read() {
		return (
			this.state.count +
			":" +
			this.state.name +
			":" +
			this.options.depth +
			":" +
			this.options.strict
		);
	}
	step() {
		this.state.count += 1;
		this.state.name = "t" + this.state.count;
		return this.state.count;
	}
	swap(s) {
		const old = this.state;
		this.state = s;
		return old;
	}
	setOptions(o) {
		this.options = o;
	}
	deep() {
		return this.state.next === null ? "none" : this.state.next.count;
	}
}
function makeLiteral(n) {
	return { inner: { a: n, b: n + 1 }, tail: { c: n, d: "d" }, k: n };
}
function readLiteral(o) {
	return o.inner.a + "," + o.inner.b + "," + o.tail.c + "," + o.tail.d + "," + o.k;
}
const out = [];
const show = (label, f) => {
	let r;
	try {
		r = f();
	} catch (e) {
		r = e.constructor.name;
	}
	out.push(label + " " + String(r));
};
const wrong = [
	["plain", () => ({ count: 100, name: "plain" })],
	["reversed", () => ({ name: "reversed", count: 101 })],
	["options", () => new Options()],
	["machine", () => new Machine(7)],
	["array", () => [1, 2]],
	["function", () => function count() {}],
	["null", () => null],
	["undefined", () => undefined],
	["number", () => 5],
	["string", () => "text"],
	[
		"getter",
		() => ({
			get count() {
				return 55;
			},
			name: "getter",
		}),
	],
	["proxy", () => new Proxy({}, { get: (_, k) => (k === "count" ? 77 : "p") })],
	["frozen", () => Object.freeze(new State(9))],
	[
		"sub",
		() => {
			class Sub extends State {
				constructor() {
					super(33);
					this.extra = 1;
				}
			}
			return new Sub();
		},
	],
	["created", () => Object.create(new State(44))],
	["spread", () => ({ ...new State(66) })],
	[
		"deleted",
		() => {
			const s = new State(12);
			delete s.name;
			return s;
		},
	],
	[
		"accessor",
		() => {
			const s = new State(13);
			Object.defineProperty(s, "count", {
				get() {
					return 1300;
				},
			});
			return s;
		},
	],
	[
		"table",
		() => {
			const s = new State(14);
			for (let i = 0; i < 200; i++) s["k" + i] = i;
			for (let i = 0; i < 200; i += 2) delete s["k" + i];
			return s;
		},
	],
	["right", () => new State(15)],
];
const ways = [
	["method", (m, v) => m.swap(v)],
	[
		"assign",
		(m, v) => {
			m.state = v;
		},
	],
	[
		"key",
		(m, v) => {
			m[["sta", "te"].join("")] = v;
		},
	],
	["Object.assign", (m, v) => Object.assign(m, { state: v })],
	["Reflect.set", (m, v) => Reflect.set(m, "state", v)],
	[
		"define",
		(m, v) =>
			Object.defineProperty(m, "state", {
				value: v,
				writable: true,
				enumerable: true,
				configurable: true,
			}),
	],
	[
		"delete, add",
		(m, v) => {
			delete m.state;
			m.state = v;
		},
	],
	[
		"destructure",
		(m, v) => {
			[m.state] = [v];
		},
	],
	[
		"for of",
		(m, v) => {
			for (m.state of [v]);
		},
	],
];
function use(m) {
	let r = m.read();
	r += "|" + m.step();
	r += "|" + m.read();
	return r;
}
for (let round = 0; round < 3; round++)
	for (const [how, write] of ways)
		for (const [what, make] of wrong) {
			const m = new Machine(round);
			use(m);
			write(m, make());
			show(how + " " + what + " " + round, () => use(m));
			show(how + " " + what + " again", () => use(m));
			write(m, new State(500));
			show(how + " " + what + " back", () => use(m));
		}
for (const [what, make] of wrong) {
	const l = makeLiteral(1);
	l.inner = make();
	show("literal " + what, () => readLiteral(l));
	const copy = { ...makeLiteral(2), inner: make() };
	show("copy " + what, () => readLiteral(copy));
	const copied = { ...l };
	show("copied " + what, () => readLiteral(copied));
	l.inner = { a: 8, b: 9 };
	show("literal back " + what, () => readLiteral(l));
	const s = new State(3);
	s.next = make();
	const m = new Machine(4);
	m.state = s;
	show("deep " + what, () => m.deep());
}
class Loose {
	constructor(s) {
		this.state = s;
		this.n = 0;
	}
	get() {
		return this.state.count + this.state.name;
	}
}
for (let i = 0; i < 60; i++) {
	const [what, make] = wrong[i % wrong.length];
	show("ctor " + what, () => new Loose(make()).get());
	show("ctor state", () => new Loose(new State(i)).get());
}
// A site that first met plain objects and then typed ones.
function put(o, v) {
	o.state = v;
}
for (let i = 0; i < 40; i++) {
	const p = { state: 1, options: 2, log: 3, id: 4 };
	put(p, make1(i));
	const m = new Machine(i);
	put(m, make1(i));
	show("site " + i, () => m.read() + "/" + p.state.count);
}
function make1(i) {
	return wrong[i % wrong.length][1]() ?? { count: "none", name: "none" };
}
// The value changes after it was stored.
for (const change of [
	(s) => {
		delete s.count;
	},
	(s) => {
		s.count = { valueOf: () => 4 };
	},
	(s) => {
		Object.freeze(s);
	},
	(s) => {
		Object.defineProperty(s, "count", { get: () => 321, set() {} });
	},
	(s) => {
		Object.setPrototypeOf(s, { count: 1 });
	},
	(s) => {
		delete s.count;
		s.count = 5;
	},
	(s) => {
		for (let i = 0; i < 100; i++) s["x" + i] = i;
	},
	(s) => {
		Object.create(s).y = 1;
	},
]) {
	const m = new Machine(20);
	use(m);
	change(m.state);
	show("changed", () => use(m));
	show("changed again", () => use(m));
	const s = m.swap(new State(1));
	m.state = s;
	show("changed and put back", () => use(m));
}
// The runtime can store zero as a double, whose word is that of a slot without a value.
class Span {
	constructor(from, size) {
		this.from = from;
		this.size = size;
	}
	has(at) {
		return at >= this.from && at < this.from + this.size;
	}
}
for (const [what, zero] of [
	["Number", () => Number("0")],
	["parseFloat", () => parseFloat("0.0")],
	["bigint", () => Number(0n)],
	["typed array", () => new Float64Array(1)[0]],
	["view", () => new DataView(new ArrayBuffer(8)).getFloat64(0)],
	["JSON", () => JSON.parse("[0.0]")[0]],
	["minus", () => -0],
]) {
	const span = new Span(1, 5);
	span.from = zero();
	show("zero " + what, () => span.has(0) + "," + (span.from + 1) + "," + 1 / span.from);
	show("made with zero " + what, () => new Span(zero(), 2).has(1));
}
console.log(out.join("\n"));
