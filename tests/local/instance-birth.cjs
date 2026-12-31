// Breaks what a compiled `new` remembers: the prototype, the shape of the constructor, its size, and the cell.
const log = [];
const N = 600;
const say = (name, ...values) =>
	log.push(
		`${name}: ${values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")}`,
	);
const names = (o) => Reflect.ownKeys(o).map(String).join(",");
const proto = (o, map) => map.get(Object.getPrototypeOf(o)) ?? "?";
const tally = (list) => {
	const seen = {};
	for (const item of list) seen[item] = (seen[item] ?? 0) + 1;
	return seen;
};
const keep = (length) => {
	const ring = Array(length);
	return { put: (i, v) => (ring[i % length] = v), ring };
};

class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}
class Node0 {
	constructor(i, more) {
		this.type = "";
		this.start = i;
		if (more) this.loc = { i };
		if (i % 3 === 0) this.range = [i];
	}
}
class Empty {}
class Late {
	constructor(i) {
		note(i);
		this.a = i;
		this.b = note(i);
	}
}
let noted = 0;
function note(i) {
	noted += i & 1;
	return noted;
}
{
	let s = 0;
	const r = keep(8);
	for (let i = 0; i < N; i++) {
		const p = new Point(i, -i);
		r.put(i, p);
		s += p.x + p.y * 2;
	}
	say("points", s, r.ring);
}
{
	const r = keep(9);
	for (let i = 0; i < N; i++) r.put(i, new Node0(i, i % 5 === 0));
	say("nodes", r.ring, r.ring.map(names));
}
{
	const r = keep(4);
	for (let i = 0; i < N; i++) {
		const e = new Empty();
		e["k" + (i % 3)] = i;
		r.put(i, e);
	}
	say(
		"empty",
		r.ring,
		r.ring.every((e) => e instanceof Empty),
	);
}
{
	const r = keep(4);
	for (let i = 0; i < N; i++) r.put(i, new Late(i));
	say("late", r.ring);
}

// The `prototype` of a function is another object from some point on, then no object, then one again.
{
	function Made(i) {
		this.i = i;
	}
	function Bare(i) {
		if (i < 0) this.never = 1;
	}
	const first = { name: "first" },
		second = {
			name: "second",
			set i(v) {
				log.push(`set ${v}`);
			},
		},
		third = Object.freeze({ name: "third" });
	for (const F of [Made, Bare]) {
		const own = F.prototype;
		const map = new Map([
			[own, "own"],
			[first, "first"],
			[second, "second"],
			[third, "third"],
			[Object.prototype, "Object"],
		]);
		const seen = [];
		for (let i = 0; i < N; i++) {
			if (i === 200) F.prototype = first;
			if (i === 300 && F === Bare) F.prototype = second;
			if (i === 400) F.prototype = 5;
			if (i === 450) F.prototype = third;
			if (i === 500) F.prototype = own;
			const o = new F(i);
			seen.push(proto(o, map) + ":" + names(o));
		}
		say(F.name, tally(seen));
	}
	Made.prototype = second;
	let caught = 0;
	for (let i = 0; i < 3; i++) {
		const o = new Made(i);
		caught += names(o).length;
	}
	say("setter", caught);
}
// A setter, a value that can't be written, and another parent turn up behind the prototype.
for (const change of ["setter", "frozen", "parent", "accessor on Object"]) {
	class Made {
		constructor(i) {
			this.first = i;
			this.second = i + 1;
			this.third = 2;
		}
	}
	const got = [];
	const seen = [];
	for (let i = 0; i < N; i++) {
		if (i === 300) {
			if (change === "setter")
				Object.defineProperty(Made.prototype, "second", {
					set(v) {
						got.push(names(this) + v);
					},
					configurable: true,
				});
			else if (change === "frozen")
				Object.defineProperty(Made.prototype, "second", {
					value: 0,
					writable: false,
					configurable: true,
				});
			else
				Object.setPrototypeOf(
					Made.prototype,
					change === "parent"
						? {
								set third(v) {
									got.push(v);
								},
							}
						: Object.create(null, {
								first: {
									get() {
										return "got";
									},
									set() {
										got.push("first");
									},
									configurable: true,
								},
							}),
				);
		}
		if (i === 500) {
			delete Made.prototype.second;
			Object.setPrototypeOf(Made.prototype, Object.prototype);
		}
		try {
			const o = new Made(i);
			seen.push(names(o));
		} catch (error) {
			seen.push(error.name);
		}
	}
	say(change, tally(seen), got.length, got.slice(0, 2));
}
// Statics come and go: written in the constructor, by the dozen, as accessors, and deleted.
{
	class Counted {
		static made = 0;
		constructor() {
			this.id = Counted.made++;
			this.kind = "c";
		}
	}
	let sum = 0;
	for (let i = 0; i < N; i++) sum += new Counted().id;
	say("counted", sum, Counted.made);
	class Many {
		constructor(i) {
			this.i = i;
			if (i % 100 === 7) for (let k = 0; k < 9; k++) Many["s" + i + k] = k;
		}
	}
	let ok = 0;
	for (let i = 0; i < N; i++) {
		const m = new Many(i);
		if (m instanceof Many && m.i === i) ok++;
	}
	say("many", ok, Object.keys(Many).length);
	class Turned {
		static value = 1;
		constructor(i) {
			this.i = i;
		}
	}
	const seen = [];
	for (let i = 0; i < N; i++) {
		if (i === 100)
			Object.defineProperty(Turned, "value", {
				get() {
					return 2;
				},
				configurable: true,
			});
		if (i === 200) delete Turned.value;
		if (i === 300) delete Turned.name;
		if (i === 400) Object.freeze(Turned);
		const o = new Turned(i);
		seen.push(Object.getPrototypeOf(o) === Turned.prototype && o.i === i);
	}
	say("turned", tally(seen));
}
// Each round makes constructors of its own and drops them, so their cells come back as others.
{
	const mix = (Base, k) =>
		class extends Base {
			constructor(i) {
				super(i);
				this["m" + k] = i;
			}
		};
	const factory = (k) => {
		class Local {
			constructor(i) {
				this.i = i;
				this.k = k;
			}
			get double() {
				return this.k * 2;
			}
		}
		return Local;
	};
	const bare = () =>
		function Plain(i) {
			if (i < 0) this.a = i;
		};
	const make = (C, i) => new C(i);
	let good = 0,
		total = 0;
	for (let k = 0; k < 90; k++) {
		const A = factory(k),
			B = bare(),
			C = mix(A, k % 4);
		B.prototype = { k };
		for (let i = 0; i < 12; i++) {
			const a = make(A, i),
				b = make(B, i),
				c = make(C, i);
			total += 3;
			if (a.double === k * 2 && Object.getPrototypeOf(a) === A.prototype) good++;
			if (b.k === k && names(b) === "") good++;
			if (
				c.double === k * 2 &&
				c instanceof A &&
				c instanceof C &&
				names(c) === "i,k,m" + (k % 4)
			)
				good++;
		}
	}
	say("dropped", good, total);
}
// Constructed for another target, and as the base of a class that adds fields.
{
	class Base {
		constructor(i) {
			this.i = i;
			if (i % 2) this.odd = true;
		}
	}
	class Mid extends Base {
		constructor(i) {
			super(i);
			this.mid = -i;
		}
	}
	class Top extends Mid {
		extra = [this.i];
		constructor(i) {
			super(i);
			this.top = "t";
		}
	}
	const other = function () {};
	other.prototype = { other: true };
	const list = [Base, Mid, Top];
	const seen = [];
	for (let i = 0; i < N; i++) {
		const o =
			i % 7 === 0
				? Reflect.construct(Base, [i], other)
				: i % 11 === 0
					? Reflect.construct(Mid, [i], Top)
					: new list[i % 3](i);
		seen.push(`${names(o)}|${o.constructor.name}|${o.other ?? ""}`);
	}
	say("targets", tally(seen));
}
// What a constructor returns, and when it throws or closes its object.
{
	class Returns {
		constructor(i) {
			this.i = i;
			if (i % 4 === 0) return { other: i };
			if (i % 4 === 1) return undefined;
		}
	}
	function Primitive(i) {
		this.i = i;
		return i % 2 ? 5 : "s";
	}
	class Throws {
		constructor(i) {
			this.i = i;
			if (i % 5 === 0) throw new RangeError("r" + i);
			this.after = 1;
		}
	}
	class Closed {
		constructor(i) {
			this.i = i;
			if (i % 3 === 0) Object.freeze(this);
			if (i % 3 === 1) Object.preventExtensions(this);
			try {
				this.more = i;
			} catch (error) {
				this.i === i || log.push("lost");
			}
		}
	}
	const seen = [];
	for (let i = 0; i < N; i++) {
		seen.push(names(new Returns(i)));
		seen.push(names(new Primitive(i)));
		try {
			seen.push(names(new Throws(i)));
		} catch (error) {
			seen.push(error.name);
		}
		const c = new Closed(i);
		seen.push(names(c) + Object.isFrozen(c) + Object.isExtensible(c));
	}
	say("returns", tally(seen));
}
// Later instances get many more fields than the first ones, so they need other cells.
{
	class Grows {
		constructor(i) {
			this.a = i;
		}
	}
	const r = keep(3);
	let sum = 0;
	for (let i = 0; i < 4 * N; i++) {
		const g = new Grows(i);
		if (i > 100) for (let k = 0; k < i % 24; k++) g["f" + k] = i + k;
		r.put(i, g);
		sum += Object.keys(g).length;
	}
	say(
		"grows",
		sum,
		r.ring.map((g) => Object.values(g).reduce((x, y) => x + y, 0)),
	);
	class Private {
		#x;
		#y = 2;
		z = 3;
		constructor(i) {
			this.#x = i;
			this.w = i;
		}
		get sum() {
			return this.#x + this.#y + this.z + this.w;
		}
	}
	let all = 0;
	for (let i = 0; i < N; i++) all += new Private(i).sum;
	say("private", all);
}
// A class seen through a Proxy, bound, and from a function that is asked for it each time.
{
	class Seen {
		constructor(i) {
			this.i = i;
			this.target = new.target === Seen;
		}
	}
	const traps = [];
	const P = new Proxy(Seen, {
		get(t, k, r) {
			traps.push(String(k));
			return Reflect.get(t, k, r);
		},
	});
	const B = Seen.bind(null, 7);
	const all = [Seen, P, B];
	const seen = [];
	for (let i = 0; i < N; i++) {
		const o = new all[i % 3](i);
		seen.push(`${o.i === 7 || o.i === i}${o.target}${o instanceof Seen}`);
	}
	say("seen", tally(seen), traps.length);
	const order = [];
	class Ordered {
		constructor(a, b) {
			this.a = a;
			this.b = b;
		}
	}
	const arg = (n) => {
		order.push(n);
		return n;
	};
	for (let i = 0; i < 40; i++) {
		try {
			new Ordered(arg("a"), i === 39 ? missing : arg("b"));
		} catch (error) {
			order.push(error.name);
		}
	}
	say("order", order.length, order.slice(-3));
}
// Values that are only in registers while the object is made, and objects that point at each other.
{
	class Link {
		constructor(next, value) {
			this.next = next;
			this.value = value;
		}
	}
	let head = null;
	for (let i = 0; i < N; i++) head = new Link(head, i % 2 ? { i } : i * 0.5);
	let n = 0,
		sum = 0;
	for (let at = head; at; at = at.next) {
		n++;
		sum += typeof at.value === "object" ? at.value.i : at.value;
	}
	say("links", n, sum);
	const doubles = (i) => {
		const a = i * 0.25,
			b = i * 1.5,
			c = `s${i}`,
			d = [i];
		const p = new Point(a, b);
		const e = new Empty();
		const q = new Point(c, d);
		return a + b + c.length + d[0] + p.x + p.y + q.x.length + q.y[0] + names(e).length;
	};
	let t = 0;
	for (let i = 0; i < N; i++) t += doubles(i);
	say("registers", t);
}
console.log(log.join("\n"));
