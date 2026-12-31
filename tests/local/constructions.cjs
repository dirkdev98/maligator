"use strict";
// Every way in which a `new` or a `super()` ends up somewhere else than the last time.
const out = [];
const log = (...parts) =>
	out.push(
		parts
			.map((p) => (typeof p === "object" && p !== null ? JSON.stringify(p) : String(p)))
			.join(" "),
	);
const attempt = (name, run) => {
	try {
		log(name, "ok", run());
	} catch (error) {
		log(name, error?.name, error?.message ?? error);
	}
};
const kept = [];
class Base {
	constructor(a, ...more) {
		this.a = a;
		this.count = more.length;
	}
	get twice() {
		return this.a * 2;
	}
}
class Plain extends Base {
	constructor(a, b) {
		super(a, b);
		this.b = b;
	}
}
class Implicit extends Base {}
class Fields extends Base {
	x = 1;
	#y = 2;
	get y() {
		return this.#y;
	}
}
class Rest extends Base {
	constructor(...all) {
		super(...all);
		this.all = all.length;
	}
}
class Named extends Base {
	constructor(first, ...all) {
		super(...all);
		this.first = first;
	}
}
class Leading extends Base {
	constructor(first, ...all) {
		super(first, ...all);
		this.rest = all;
	}
}
class Deep extends Named {
	constructor(a, b, c) {
		super(a, b, c);
		this.c = c;
	}
}
const make = (C, ...args) => new C(...args);
const two = (C, a, b) => new C(a, b);
for (let i = 0; i < 60; i++) {
	for (const C of [Base, Plain, Implicit, Fields, Rest, Named, Leading, Deep]) {
		const o = two(C, i, i + 1),
			p = make(C, i, 2, 3, 4, 5, 6, 7, 8, 9, 10),
			q = new C();
		if (i % 20 === 0)
			log(
				C.name,
				o,
				p,
				q,
				o.twice,
				o instanceof C,
				Object.getPrototypeOf(p) === C.prototype,
				o.y,
				Object.keys(p).join(),
			);
		kept.push(o, p, q);
	}
}
// What a constructor returns.
class Gives extends Base {
	constructor(what) {
		super(1);
		this.own = 1;
		return what;
	}
}
class Without extends Base {
	constructor(what) {
		return what;
	}
}
class Twice extends Base {
	constructor(n) {
		super(1);
		if (n) super(2);
	}
}
class Early extends Base {
	constructor(n) {
		if (n) this.a = 1;
		super(n);
	}
}
class BaseGives {
	constructor(what) {
		this.z = 1;
		return what;
	}
}
function Old(what) {
	this.old = 1;
	return what;
}
class FromOld extends Old {
	constructor(what) {
		super(what);
		this.sub = 1;
	}
}
for (let i = 0; i < 20; i++)
	for (const what of [
		undefined,
		null,
		1,
		"s",
		{ other: 1 },
		[1, 2],
		() => 1,
		Symbol.iterator,
		0n,
	]) {
		for (const C of [Gives, Without, BaseGives, Old, FromOld]) {
			let shown;
			try {
				const o = two(C, what);
				shown = typeof o + Object.keys(o).join() + (o === what);
			} catch (error) {
				shown = error.name + error.message;
			}
			if (i === 0 || i === 19) log(C.name, typeof what, shown);
		}
	}
for (let i = 0; i < 12; i++) {
	const n = i % 3 === 2 ? 1 : 0;
	for (const C of [Twice, Early]) {
		let s;
		try {
			s = JSON.stringify(two(C, n));
		} catch (e) {
			s = e.name + e.message;
		}
		if (i > 8) log(C.name, n, s);
	}
}
// Prototypes and parents that change.
function Swap(a) {
	this.a = a;
}
class Sub extends Base {
	constructor(a) {
		super(a, 1);
		this.s = a;
	}
}
for (let i = 0; i < 40; i++) {
	if (i === 10) Swap.prototype = { swapped: 10 };
	if (i === 20) Swap.prototype = null;
	if (i === 30) Swap.prototype = Array.prototype;
	const o = two(Swap, i);
	if (i % 10 === 5)
		log(
			"swap",
			o.swapped,
			Object.getPrototypeOf(o) === Object.prototype,
			o instanceof Object,
			Array.isArray(o),
			typeof o.push,
		);
}
const parents = [
	Base,
	Old,
	Map,
	Error,
	Array,
	class extends Base {},
	Old.bind(null, 7),
	new Proxy(Base, {}),
	new Proxy(Base, {
		construct(t, args, target) {
			return Reflect.construct(t, [args[0] * 10], target);
		},
	}),
	() => 1,
	null,
	Function.prototype,
	{ a: 1 },
	function* () {},
	Base,
];
for (const [at, parent] of parents.entries()) {
	Object.setPrototypeOf(Sub, parent);
	for (let i = 0; i < 12; i++) {
		let s;
		try {
			const o = two(Sub, i === 3 ? undefined : 2);
			s = [
				Object.keys(o).join(),
				o instanceof Sub,
				o instanceof Base,
				o.a,
				o.old,
				o.length,
				o.size,
			].join("|");
		} catch (e) {
			s = e.name;
		}
		if (i > 9 || i === 3) log("parent", at, s);
	}
}
// Another new.target.
function Other() {}
Other.prototype = { other: true };
const bound = Other.bind();
for (let i = 0; i < 30; i++) {
	const targets = [Base, Other, Plain, Map, bound, i % 2 ? Other : Base];
	const o = targets.map((t) => {
		try {
			const r = Reflect.construct(Rest, [i, 1], t);
			return [r.a, r.all, r.other, r instanceof Base].join();
		} catch (e) {
			return e.message;
		}
	});
	if (i % 10 === 9) log("target", o.join(" / "));
}
class Shows {
	constructor() {
		this.t = new.target.name;
	}
}
class ShowsSub extends Shows {
	constructor(...a) {
		super(...a);
	}
}
log(two(Shows).t, two(ShowsSub).t, Reflect.construct(ShowsSub, [], Other).t);
// More constructors than there are rows.
const many = Array.from({ length: 200 }, (_, n) => {
	const o = {
		[`C${n}`]: class {
			constructor(a) {
				this[`f${n % 7}`] = a;
				this.n = n;
			}
		},
	};
	return n % 3 === 0 ? class extends o[`C${n}`] {} : o[`C${n}`];
});
let sum = 0;
for (let round = 0; round < 30; round++)
	for (const [n, C] of many.entries()) {
		const o = two(C, round);
		sum += o.n + o[`f${n % 7}`];
		if (Object.getPrototypeOf(o) !== C.prototype) log("wrong prototype", n);
	}
log("many", sum);
// Exceptions out of constructors, and where they land.
class Throws {
	constructor(n) {
		this.n = n;
		if (n % 5 === 4) throw new RangeError("at " + n);
	}
}
class ThrowsSub extends Throws {
	constructor(n) {
		super(n);
		if (n % 5 === 3) throw n;
		this.done = 1;
	}
}
let caught = "";
for (let i = 0; i < 25; i++) {
	let o = null;
	try {
		o = new ThrowsSub(i);
		caught += o.done;
	} catch (e) {
		caught += typeof e === "number" ? "n" + e : e.message + (o === null);
	} finally {
		caught += ";";
	}
}
log(caught);
function* lazily() {
	for (let i = 0; i < 10; i++) {
		try {
			yield new ThrowsSub(i).n;
		} catch (e) {
			yield String(e);
		}
	}
}
log([...lazily()].join());
for (const f of [
	() => 1,
	{ m() {} }.m,
	async function () {},
	function* () {},
	Symbol,
	1,
	undefined,
	{},
	Math.max,
	"s",
])
	attempt("not", () => typeof two(f));
// Garbage made on the way.
class Garbage extends Base {
	constructor(n) {
		super([n, n + 1], ...Array.from({ length: n % 9 }, () => ({})));
		this.t = [this.a.length, `${n}x`];
	}
}
let g = 0;
for (let i = 0; i < 400; i++) {
	const o = two(Garbage, i);
	kept.push(o);
	g += o.a[1] + o.t[1].length + o.count;
}
log("garbage", g);
Object.freeze(Plain);
Object.freeze(Plain.prototype);
for (let i = 0; i < 10; i++) kept.push(two(Plain, i, 2));
let check = 0;
for (const o of kept)
	for (const k of Object.keys(o))
		check =
			(check * 31 + String(o[k]).length + (typeof o[k] === "number" ? o[k] : 0)) | 0;
log("check", check, kept.length);
Promise.resolve().then(async () => {
	try {
		await new ThrowsSub(4);
	} catch (e) {
		log("async", e.message);
	}
	console.log(out.join("\n"));
});
