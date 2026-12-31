"use strict";
const out = [];
const log = (name, value) => out.push(name + ": " + String(value));
const attempt = (f) => {
	try {
		return f();
	} catch (e) {
		return e.constructor.name + " " + e.message;
	}
};
const times = (n, f) => {
	let r;
	for (let i = 0; i < n; i++) r = f(i);
	return r;
};

// The plain case, with and without captures in the callee.
let total = 0;
class Plain {
	constructor(v) {
		this.v = v;
	}
	read() {
		return this.v;
	}
	add(a, b) {
		return this.v + a + b;
	}
	count() {
		total++;
		return total;
	}
}
const plainCall = (o) => o.read() + o.add(1, 2) + o.count() * 0;
log(
	"plain",
	times(50, (i) => plainCall(new Plain(i))),
);

// Replaced on the prototype, by a function of the same code and by another.
class Replaced {
	m() {
		return "first";
	}
}
const callM = (o) => o.m();
const replaced = new Replaced();
log(
	"before",
	times(20, () => callM(replaced)),
);
Replaced.prototype.m = function () {
	return "second";
};
log(
	"after",
	times(20, () => callM(replaced)),
);

// Functions of one code with other captures, at two prototypes and then at one.
const make = (tag) =>
	function tagged() {
		return tag + this.n;
	};
function Left() {
	this.n = 1;
}
function Right() {
	this.n = 2;
}
Left.prototype.tagged = make("left");
Right.prototype.tagged = make("right");
const callTagged = (o) => o.tagged();
const pair = [new Left(), new Right()];
log(
	"captures",
	times(41, (i) => callTagged(pair[i & 1])) + times(40, (i) => callTagged(pair[i & 1])),
);
log(
	"one",
	times(30, () => callTagged(pair[0])),
);
Left.prototype.tagged = make("again");
log(
	"again",
	callTagged(pair[0]) + callTagged(pair[1]) + times(30, () => callTagged(pair[0])),
);

// An own property of one object, then of its shape, then gone.
class Shadowed {
	constructor() {
		this.a = 1;
	}
	who() {
		return "prototype";
	}
}
const who = (o) => o.who();
const some = [new Shadowed(), new Shadowed(), new Shadowed()];
log(
	"shadow 0",
	times(30, (i) => who(some[i % 3])),
);
some[1].who = function () {
	return "own";
};
log(
	"shadow 1",
	[0, 1, 2, 1, 0].map((i) => who(some[i])),
);
delete some[1].who;
log(
	"shadow 2",
	[0, 1, 2, 1, 0].map((i) => who(some[i])),
);
some[2].who = Shadowed.prototype.who;
log(
	"shadow 3",
	times(9, (i) => who(some[i % 3])),
);

// The row goes from the prototype to an own field, the prototype changes, and the first shape is back.
class Back {
	constructor(own) {
		if (own) this.go = () => "own";
		else this.x = 1;
	}
	go() {
		return "old";
	}
}
const go = (o) => o.go();
const inherits = new Back(false),
	owns = new Back(true);
log(
	"back 0",
	times(20, () => go(inherits)),
);
log(
	"back 1",
	times(20, () => go(owns)),
);
Back.prototype.go = function () {
	return "new";
};
log("back 2", go(inherits) + go(owns) + times(20, () => go(inherits)));

// Another prototype for the same shape.
class Base {
	name() {
		return "base";
	}
}
class Derived extends Base {
	name() {
		return "derived";
	}
}
const nameOf = (o) => o.name();
const moved = new Derived();
log(
	"moved 0",
	times(20, () => nameOf(moved)),
);
Object.setPrototypeOf(moved, Base.prototype);
log("moved 1", nameOf(moved));
Object.setPrototypeOf(moved, { name: () => "literal" });
log("moved 2", nameOf(moved));
Object.setPrototypeOf(moved, null);
log(
	"moved 3",
	attempt(() => nameOf(moved)),
);
Object.setPrototypeOf(moved, Derived.prototype);
log("moved 4", nameOf(moved));
delete Derived.prototype.name;
log("moved 5", nameOf(moved) + times(20, () => nameOf(moved)));
delete Base.prototype.name;
log(
	"moved 6",
	attempt(() => nameOf(moved)),
);

// An accessor whose row has two shapes with one prototype, before and after a method there.
class Access {
	constructor(k) {
		this.a = 1;
		if (k) this.b = 2;
	}
	act() {
		return "method";
	}
}
const act = (o) => o.act();
const shapes = [new Access(false), new Access(true)];
log(
	"access 0",
	times(20, (i) => act(shapes[i & 1])),
);
let reads = 0;
Object.defineProperty(Access.prototype, "act", {
	configurable: true,
	get() {
		reads++;
		const self = this;
		return () => "getter " + ("b" in self);
	},
});
log(
	"access 1",
	times(21, (i) => act(shapes[i & 1])) + times(20, (i) => act(shapes[i & 1])) + reads,
);
Object.defineProperty(Access.prototype, "act", {
	configurable: true,
	writable: true,
	value() {
		return "value";
	},
});
log("access 2", times(21, (i) => act(shapes[i & 1])) + reads);
const readAct = (o) => o.act;
log("access 3", typeof times(20, (i) => readAct(shapes[i & 1])));
Object.defineProperty(Access.prototype, "act", {
	configurable: true,
	get() {
		return 7;
	},
});
log("access 4", times(20, (i) => readAct(shapes[i & 1])) + attempt(() => act(shapes[0])));

// Receivers that aren't ordinary objects, or that are prototypes themselves.
class Odd {
	hit(x) {
		return "hit" + (x === undefined ? "" : x);
	}
}
const hit = (o, x) => o.hit(x);
const odd = new Odd();
log(
	"odd 0",
	times(20, (i) => hit(odd, i)),
);
log(
	"odd proxy",
	hit(
		new Proxy(odd, {
			get(t, k) {
				return k === "hit" ? () => "trap" : t[k];
			},
		}),
	),
);
log(
	"odd proto",
	hit(Odd.prototype) + hit(Object.create(odd)) + hit(Object.freeze(new Odd())),
);
log(
	"odd undefined",
	attempt(() => hit(undefined)),
);
log(
	"odd number",
	attempt(() => hit(5)),
);
const arr = [1];
arr.hit = Odd.prototype.hit;
log("odd array", hit(arr, 1));
function fn() {}
fn.hit = Odd.prototype.hit;
log("odd function", hit(fn, 2));
const dictionary = Object.create(Odd.prototype);
for (let i = 0; i < 200; i++) dictionary["k" + i] = i;
for (let i = 0; i < 150; i++) delete dictionary["k" + i];
log(
	"odd dictionary",
	times(20, () => hit(dictionary, 3)),
);

// A change while the arguments are evaluated comes too late, one while the object is evaluated doesn't.
class Late {
	run(x) {
		return "early" + x;
	}
}
const late = new Late();
const change = (r) => {
	Late.prototype.run = function (x) {
		return "late" + x + r;
	};
	return 1;
};
const runLate = (o, f) => o.run(f());
log(
	"late 0",
	times(20, () => runLate(late, () => 0)),
);
log(
	"late 1",
	runLate(late, () => change("a")),
);
log(
	"late 2",
	runLate(late, () => 2),
);
const runEarly = (f, x) => f().run(x);
log(
	"late 3",
	runEarly(() => (change("b"), late), 3),
);

// Recursion through one site while its row changes.
class Tree {
	constructor(d) {
		this.d = d;
		this.kids = d > 0 ? [new Tree(d - 1), new Tree(d - 1)] : [];
	}
	sum() {
		let s = 1;
		for (const k of this.kids) s += k.sum();
		if (this.d === 2) Tree.prototype.sum = Tree.prototype.sum === first ? second : first;
		return s;
	}
}
const first = Tree.prototype.sum;
const second = function () {
	return 100;
};
log("tree", new Tree(4).sum() + "," + new Tree(3).sum());

// Exceptions, and what their stack says.
class Thrower {
	fail(x) {
		if (x > 18) throw new RangeError("no " + x);
		return x;
	}
}
const failAt = (o, x) => o.fail(x);
const thrower = new Thrower();
log(
	"throws",
	attempt(() => times(30, (i) => failAt(thrower, i))),
);
try {
	failAt(thrower, 50);
} catch (e) {
	log(
		"stack",
		e.stack
			.split("\n")
			.slice(1, 3)
			.map((l) =>
				l
					.trim()
					.replace("Thrower.", "")
					.replace(/\(.*[\\/]/, "("),
			)
			.join(" | "),
	);
}
log(
	"missing",
	attempt(() => failAt({}, 1)),
);

// A field and then a method of a value that turns out to be a primitive.
class Sized {
	constructor(size) {
		this.size = size;
	}
	toString() {
		return "sized";
	}
}
const describe = (value) => value.size + value.toString();
const wrapped = new Sized(4);
log(
	"primitives",
	[
		times(10, () => describe(wrapped)),
		...[5, "text", true, Symbol("mark"), 7n, wrapped].map(describe),
		attempt(() => describe(null)),
	].join(),
);

// Calls that pass more, fewer and spread arguments, and a method that is a class or a generator.
class Shapes {
	args() {
		return arguments.length;
	}
	two(a, b) {
		return a + "" + b;
	}
	*gen() {
		yield 1;
		yield 2;
	}
	async as() {
		return 3;
	}
}
const sh = new Shapes(),
	list = [1, 2, 3];
log(
	"arguments",
	times(10, () =>
		[
			sh.args(1, 2, 3, 4, 5, 6, 7, 8),
			sh.args(),
			sh.args(...list),
			sh.two(1),
			[...sh.gen()].length,
		].join(),
	),
);
sh.as().then((v) => {
	log("async", v);
	console.log(out.join("\n"));
});
