// Classes with parents, whose own fields come behind those of the parent, by every way that an
// object can get them.
const log = [];
const say = (...v) =>
	log.push(
		v
			.map((x) => (typeof x === "object" && x !== null ? JSON.stringify(x) : String(x)))
			.join(" "),
	);
class Pos {
	constructor(l, c) {
		this.line = l;
		this.column = c;
	}
	at() {
		return this.line * 1000 + this.column;
	}
}
class State {
	constructor() {
		this.pos = 0;
		this.start = new Pos(1, 0);
		this.type = "eof";
		this.tokens = [];
	}
	next(n) {
		this.pos += n;
		this.start = new Pos(this.start.line + 1, this.pos);
		return this.start.at();
	}
}
class Base {
	constructor(o) {
		this.options = o;
		this.count = 0;
		this.boot();
	}
	boot() {}
	bump() {
		return ++this.count;
	}
	name() {
		return this.constructor.name + this.count;
	}
}
class Tok extends Base {
	constructor(o, input) {
		super(o);
		this.state = new State();
		this.input = input;
		this.isLook = false;
	}
	next() {
		this.bump();
		return this.state.next(2) + this.input.length;
	}
	peek() {
		const s = this.state;
		const p = s.pos;
		s.pos = 7;
		const r = s.pos;
		s.pos = p;
		return r + (this.isLook ? 1 : 0);
	}
}
class Exp extends Tok {
	constructor(o, input) {
		super(o, input);
		this.depth = 0;
		this.scope = null;
	}
	down() {
		this.depth++;
		this.scope = this.state;
		return this.scope.pos + this.depth;
	}
}
class Leaf extends Exp {
	up() {
		return --this.depth + this.next();
	}
}
class Early extends Tok {
	constructor(o, i) {
		super(o, i);
		this.late = "late";
	}
	boot() {
		this.early = "e";
		this.late = "early";
		this.input = 5;
	}
	see() {
		return [this.early, this.late, this.input, this.state.pos];
	}
}
class Same extends Tok {
	constructor(o, i) {
		super(o, i);
		this.state = new State();
		this.input = i + "!";
		this.own = 1;
	}
	see() {
		return this.own + this.input + this.state.next(1);
	}
}
class FieldP {
	a = 1;
	b = "b";
	sum() {
		return this.a + this.b;
	}
}
class FieldD extends FieldP {
	c = this.a + 1;
	b = "bb";
	d;
	all() {
		return [this.a, this.b, this.c, this.d];
	}
}
class Weird extends Base {
	constructor(o) {
		return (super(o), { fake: 1, options: 2, count: 3 });
	}
}
class FromWeird extends Weird {
	constructor(o) {
		super(o);
		this.mine = 4;
		this.count++;
	}
	all() {
		return [this.mine, this.count, this.options];
	}
}
class Frozen extends Base {
	constructor(o) {
		super(o);
		this.extra = 1;
		Object.freeze(this);
	}
}
class AfterFrozen extends Frozen {
	constructor(o) {
		super(o);
		try {
			this.more = 2;
		} catch (e) {
			say("frozen", e.constructor.name);
		}
	}
}
class Err extends Error {
	constructor(m, c) {
		super(m);
		this.code = c;
		this.where = new Pos(2, c);
	}
	show() {
		return this.code + this.message + this.where.at();
	}
}
class List extends Array {
	constructor(n) {
		super();
		this.label = n;
		this.pos = new Pos(1, 1);
	}
	show() {
		return this.label + this.length + this.pos.at();
	}
}
const Mix = (P) =>
	class Mixed extends P {
		constructor(...a) {
			super(...a);
			this.mixed = new Pos(9, 9);
		}
		mix() {
			return this.mixed.at() + this.next();
		}
	};
class M1 extends Mix(Tok) {
	constructor(o, i) {
		super(o, i);
		this.last = "m1";
	}
	end() {
		return this.last + this.mix();
	}
}
class M2 extends Mix(Exp) {
	constructor(o, i) {
		super(o, i);
		this.last = "m2";
	}
	end() {
		return this.last + this.mix();
	}
}
class Maybe extends Base {
	constructor(o, w) {
		if (w) {
			super(o);
			this.left = 1;
		} else {
			super("no");
			this.right = 2;
		}
		this.both = 3;
	}
	all() {
		return [this.left, this.right, this.both, this.options, this.count];
	}
}
class Tried extends Base {
	constructor(o) {
		try {
			super(o);
		} finally {
			say("finally");
		}
		this.t = new Pos(4, o);
	}
	all() {
		return this.t.at() + this.options;
	}
}
class Arrow extends Base {
	constructor(o) {
		const go = () => super(o);
		go();
		this.ar = 3;
	}
	all() {
		return [this.ar, this.options];
	}
}
class Thrower extends Base {
	boot() {
		if (this.options === 13) throw new Error("boot");
		this.booted = 1;
	}
}
class Thr2 extends Thrower {
	constructor(o) {
		super(o);
		this.z = 26;
	}
	all() {
		return [this.booted, this.z, this.count];
	}
}
class Getter extends Tok {
	get depth() {
		return 40;
	}
	set depth(v) {
		this.setTo = v;
	}
	constructor(o, i) {
		super(o, i);
		this.depth = 5;
	}
	all() {
		return [this.depth, this.setTo];
	}
}
function Old(o) {
	this.options = o;
	this.old = new Pos(3, 3);
}
Old.prototype.see = function () {
	return this.old.at() + this.options;
};
class New extends Old {
	constructor(o) {
		super(o);
		this.fresh = new Pos(5, 5);
	}
	both() {
		return this.see() + this.fresh.at();
	}
}
function Sub(o) {
	Old.call(this, o);
	this.sub = 6;
}
Sub.prototype = Object.create(Old.prototype);
Sub.prototype.constructor = Sub;
Sub.prototype.all = function () {
	return this.see() + this.sub;
};
class Many extends Tok {
	constructor(o, i) {
		super(o, i);
		for (let k = 0; k < 40; k++) this["k" + k] = k;
		this.after = 1;
	}
	all() {
		return this.after + this.k39 + this.next();
	}
}
for (let i = 0; i < 12; i++) {
	const e = new Exp(i, "abc");
	const l = new Leaf(i, "defg");
	say(e.next(), e.peek(), e.down(), e.name(), l.down(), l.up(), l.peek(), l.name(), e);
	const y = new Early(i, "in");
	say(y.see(), y, y.next());
	const s = new Same(i, "same");
	say(s.see(), s.next(), s);
	const d = new FieldD();
	say(d.sum(), d.all(), d, Object.keys(d));
	const w = new FromWeird(i);
	say(w instanceof FromWeird, w.mine, w.count, FromWeird.prototype.all.call(w), w);
	const f = new AfterFrozen(i);
	say(f, Object.isFrozen(f), f.name());
	const r = new Err("m", i);
	say(r.show(), Object.keys(r));
	const a = new List("l");
	a.push(i, 2);
	say(a.show(), a);
	const m1 = new M1(i, "x"),
		m2 = new M2(i, "yy");
	say(m1.end(), m2.end(), m2.down(), m1, m2);
	const mb = new Maybe(i, i % 3);
	say(mb.all(), mb);
	say(new Tried(i).all(), new Arrow(i).all());
	try {
		say(new Thr2(i + 8).all());
	} catch (x) {
		say(x.message);
	}
	const g = new Getter(i, "g");
	say(g.all(), g, g.next());
	const n = new New(i);
	say(n.both(), n);
	const o = new Sub(i);
	say(o.all(), o);
	const many = new Many(i, "many");
	say(many.all(), Object.keys(many).length);
	if (i === 5) {
		e.state = 3;
		try {
			e.next();
		} catch (x) {
			say(x.constructor.name);
		}
		e.state = { pos: 1, start: new Pos(1, 1), next: State.prototype.next };
		say(e.next(), e.peek());
		delete e.input;
		say(e, "input" in e);
		e.input = "z";
		say(e.next(), e);
		Object.defineProperty(e, "count", {
			get() {
				return 77;
			},
		});
		say(e.name());
	}
	if (i === 8) {
		Object.defineProperty(Base.prototype, "scope", {
			set(v) {
				this.caught = v;
			},
			get() {
				return this.caught;
			},
			configurable: true,
		});
	}
	if (i === 10) delete Base.prototype.scope;
}
console.log(log.join("\n"));
