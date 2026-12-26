const out = [];
/** The result of `f`, or the kind of error, whose words differ between engines. */
const t = (f) => {
	try {
		out.push(String(f()));
	} catch (error) {
		out.push(error.constructor.name);
	}
};
class A {
	#x = 1;
	#m() {
		return this.#x;
	}
	static #s() {
		return "s";
	}
	get #g() {
		return "g" + this.#x;
	}
	set #g(v) {
		this.#x = v;
	}
	static has(o) {
		return #m in o;
	}
	static call(o) {
		return o.#m();
	}
	static read(o) {
		return o.#m;
	}
	static setm(o) {
		o.#m = 1;
	}
	static get(o) {
		return o.#g;
	}
	static set(o, v) {
		o.#g = v;
		return o.#x;
	}
	static x(o) {
		return o.#x;
	}
	static wx(o, v) {
		o.#x = v;
		return o.#x;
	}
	static st() {
		return A.#s();
	}
	static opt(o) {
		return o?.#m();
	}
	static same(a, b) {
		return a.#m === b.#m && a.#m.name;
	}
	static upd(o) {
		o.#x++;
		o.#x += 2;
		return o.#x;
	}
	static twice(o) {
		const f = o.#m;
		const v = o.#m();
		return f === o.#m && v;
	}
}
const a = new A(),
	b = new A();
t(() => A.has(a) + "," + A.has({}));
t(() => A.has(1));
t(() => A.call(a));
t(() => A.call({}));
t(() => A.call(null));
t(() => A.call(new Proxy(a, {})));
t(() => A.read(1));
t(() => A.setm(a));
t(() => A.setm({}));
t(() => A.get(a));
t(() => A.set(a, 5));
t(() => A.x(a));
t(() => A.wx(b, "s"));
t(() => A.wx({}, 2));
t(() => A.wx(null, 2));
t(() => A.st());
t(() => A.opt(undefined));
t(() => A.opt({}));
t(() => A.same(a, b));
t(() => A.upd(a));
t(() => A.twice(a));
class Ret {
	constructor(o) {
		return o;
	}
}
class B extends Ret {
	#m() {
		return "Bm";
	}
	#f = 3;
	static call(o) {
		return o.#m() + o.#f;
	}
}
const o = {};
new B(o);
t(() => B.call(o));
t(() => {
	new B(o);
	return "no";
});
class M extends Ret {
	#m() {
		return "Mm";
	}
	static call(o) {
		return o.#m();
	}
}
const o2 = Object.freeze({});
t(() => {
	new M(o2);
	return M.call(o2);
});
const o3 = {};
new M(o3);
t(() => {
	new M(o3);
	return "no";
});
let calls = 0;
class Early {
	#m() {
		return 7;
	}
	f = (calls++, this.#m());
	static [(() => {
		try {
			return Early.k();
		} catch (e) {
			return e.constructor.name;
		}
	})()] = 1;
	static k() {
		return 1;
	}
}
t(() => new Early().f + Object.keys(Early).join());
let leak;
class C {
	[((leak = (o) => o.#m()), "z")]() {}
	#m() {
		return "late";
	}
}
t(() => leak(new C()));
let leak2;
t(() => {
	class D {
		[((leak2 = (o) => o.#m()), leak2({}), "z")]() {}
		#m() {}
	}
});
class N1 {
	#m() {
		return "out";
	}
	make() {
		const self = this;
		return class {
			#m() {
				return "in";
			}
			both(o) {
				return this.#m() + (#m in o);
			}
		};
	}
	own() {
		return this.#m();
	}
}
t(() => {
	const I = new N1().make();
	return new I().both(new N1()) + new N1().own();
});
t(() => {
	const n = new N1();
	const I1 = n.make(),
		I2 = n.make();
	return new I1().both(new I1()) + new I1().both(new I2());
});
class P {
	v() {
		return "P" + this.q;
	}
}
class S extends P {
	q = 1;
	#m() {
		return super.v();
	}
	v() {
		return "S" + this.#m();
	}
}
t(() => new S().v());
class T extends S {
	#m() {
		return "T";
	}
	v() {
		return this.#m() + super.v();
	}
}
t(() => new T().v());
class G {
	*#g() {
		yield 1;
		yield 2;
	}
	async #a() {
		return 3;
	}
	*#h() {
		yield this.#x;
	}
	#x = 9;
	all() {
		return [...this.#g(), ...this.#h()].join() + (this.#a() instanceof Promise);
	}
}
t(() => new G().all());
class Big {
	constructor(n) {
		for (let i = 0; i < n; i++) this["p" + i] = i;
	}
	#late = 4;
	#m() {
		return this.#late;
	}
	r() {
		return this.#m();
	}
	w(v) {
		this.#late = v;
		return this.#late;
	}
}
t(() => {
	const z = [new Big(0), new Big(100), new Big(3)];
	let s = 0;
	for (let i = 0; i < 300; i++) {
		const q = z[i % 3];
		s += q.r();
		q.w({ i });
		s += q.r().i;
		q.w(4);
	}
	return s;
});
class E1 {
	#m() {
		throw new RangeError("x");
	}
	#v = 1;
	go() {
		try {
			this.#v = 2;
			this.#m();
		} catch (e) {
			return e.message + this.#v;
		}
	}
}
t(() => new E1().go());
class R1 {
	#v = 1;
	cb(f) {
		const before = this.#v;
		f(this);
		return before + "," + this.#v;
	}
	set(v) {
		this.#v = v;
	}
}
t(() => new R1().cb((r) => r.set(8)));
class L {
	#v = 0;
	static alias(p, q) {
		p.#v = 1;
		q.#v = 2;
		return p.#v;
	}
}
t(() => {
	const l = new L();
	return L.alias(l, l) + "" + L.alias(l, new L());
});
class Arr extends Array {
	#n = 2;
	#m() {
		return this.length + this.#n;
	}
	go() {
		this.push(1);
		this.#n = 5;
		return this.#m();
	}
}
t(() => new Arr().go());
class Fn extends Function {
	#m() {
		return this();
	}
	go() {
		return this.#m();
	}
}
class Cnt {
	#a = {};
	churn() {
		for (let i = 0; i < 20000; i++) {
			this.#a = { i, prev: i % 100 ? this.#a : null };
		}
		return this.#a.i + "" + this.#a.prev.i;
	}
}
t(() => new Cnt().churn());
class Meth {
	#m() {
		return new.target === undefined;
	}
	go() {
		return (
			this.#m() +
			"" +
			(() => {
				try {
					new this.#m();
				} catch (e) {
					return e.constructor.name;
				}
			})() +
			this.#m.length +
			this.#m.name +
			("prototype" in this.#m)
		);
	}
}
t(() => new Meth().go());
console.log(out.join("\n"));
