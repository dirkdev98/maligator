// Constructors that give their object several fields one after another, and everything that a
// program can do between two of those objects to see each of the stores on its own.
const log = [];
const show = (value) =>
	JSON.stringify(value, (key, x) => (typeof x === "function" ? "function" : x)) +
	" " +
	(Object(value) === value ? Reflect.ownKeys(value).map(String).join() : typeof value);
const say = (label, f) => {
	let result;
	try {
		result = f();
	} catch (error) {
		result = error.constructor.name;
	}
	log.push(label + " " + (typeof result === "string" ? result : show(result)));
};
class Point {
	constructor(line, column, index) {
		this.line = line;
		this.column = column;
		this.index = index;
	}
	total() {
		return this.line * 10000 + this.column * 100 + this.index;
	}
}
function Node(kind, start) {
	this.kind = kind;
	this.start = start;
	this.end = 0;
	this.parts = [];
	this.name = "n" + start;
}
Node.prototype.width = function () {
	return this.end - this.start + this.parts.length + this.name.length;
};
class Fields {
	a = 1;
	b = "b";
	c = [];
	constructor(n) {
		this.d = n;
		this.e = { n };
	}
	all() {
		return [this.a, this.b, this.c.length, this.d, this.e.n].join();
	}
}
class Twice {
	constructor(n) {
		this.first = n;
		this.second = n + 1;
		this.first = n + 2;
	}
}
const grandparent = {};
Object.setPrototypeOf(Point.prototype, grandparent);
Object.setPrototypeOf(Node.prototype, grandparent);
const rounds = (label, make, use) => {
	for (let i = 0; i < 3; i++) say(label + i, () => use(make(i)));
};
const points = (label) =>
	rounds(
		label,
		(i) => new Point(i, i + 1, i + 2),
		(p) => p.total() + show(p),
	);
const nodes = (label) =>
	rounds(
		label,
		(i) => new Node("k", i),
		(n) => n.width() + show(n),
	);
const all = (label) => {
	points(label + " point ");
	nodes(label + " node ");
	rounds(
		label + " fields ",
		(i) => new Fields(i),
		(f) => f.all() + show(f),
	);
	rounds(label + " twice ", (i) => new Twice(i), show);
};
all("plain");

// A setter sees which fields the object has by then.
const seen = [];
const setter = (name) => ({
	configurable: true,
	get() {
		return seen.length;
	},
	set(value) {
		seen.push(name + "=" + String(value) + " of " + Reflect.ownKeys(this).join());
	},
});
for (const [target, name] of [
	[Point.prototype, "column"],
	[Node.prototype, "parts"],
	[Fields.prototype, "d"],
	[Twice.prototype, "first"],
	[grandparent, "index"],
	[grandparent, "name"],
]) {
	Object.defineProperty(target, name, setter(name));
	all("setter " + name);
	delete target[name];
	all("no setter " + name);
}
log.push(seen.join("\n"));

// A field that nobody can write stops the constructor halfway, or is skipped without a word.
Object.defineProperty(Point.prototype, "index", {
	value: 9,
	writable: false,
	configurable: true,
});
points("read-only point ");
delete Point.prototype.index;
Object.defineProperty(Node.prototype, "end", { get: () => 5, configurable: true });
nodes("getter node ");
delete Node.prototype.end;
all("after");

// Another prototype, for all objects or for one.
const old = Node.prototype;
Node.prototype = { width: () => "other" };
nodes("other prototype ");
Node.prototype = old;
nodes("old prototype ");
class Marked extends Node {
	constructor(kind, start) {
		super(kind, start);
		this.mark = kind + start;
		this.end = start + 4;
	}
}
rounds(
	"reflect ",
	(i) => Reflect.construct(Node, ["r", i], Marked),
	(n) => n.width() + show(n) + (n instanceof Marked),
);

// One parent for more classes than a site remembers.
const kinds = [1, 2, 3, 4, 5, 6, 7].map(
	(k) =>
		class extends Point {
			constructor(i) {
				super(k, i, k + i);
				this.own = k;
				this["only" + k] = i;
			}
			sum() {
				return this.total() + this.own;
			}
		},
);
for (let i = 0; i < 80; i++) {
	const made = new kinds[i % 7](i);
	if (i % 9 === 0 || i > 70) say("kind " + i, () => made.sum() + show(made));
}
rounds(
	"marked ",
	(i) => new Marked("m", i),
	(n) => n.width() + n.mark + show(n),
);

// A constructor called on an object that was there before.
class Loose {}
const targets = {
	empty: () => ({}),
	loose: () => new Loose(),
	full: () => ({ name: "x", kind: "y", other: 1 }),
	array: () => [1, 2],
	function: () => () => 1,
	sealed: () => Object.seal({ kind: 1, start: 2 }),
	frozen: () => Object.freeze({ kind: 1 }),
	closed: () => Object.preventExtensions({}),
	bare: () => Object.create(null),
	setter: () => ({
		set parts(value) {
			seen.push(value.length);
		},
	}),
	inherits: () => Object.create(new Node("i", 1)),
	proxy: () =>
		new Proxy(
			{},
			{
				defineProperty(target, name, descriptor) {
					seen.push("define " + String(name));
					return Reflect.defineProperty(target, name, descriptor);
				},
			},
		),
	number: () => 5,
};
for (const [name, target] of Object.entries(targets))
	rounds("call on " + name + " ", target, (object) => {
		Node.call(object, "called", 3);
		return show(object);
	});
log.push(seen.length + " " + seen.slice(-12).join());

// A parent that answers something else than the object that was made for it.
let answer = () => undefined;
class Parent {
	constructor(n) {
		this.parent = n;
		return answer(n);
	}
}
class Child extends Parent {
	constructor(n) {
		super(n);
		this.left = n;
		this.right = n + 1;
		this.both = [n];
	}
	see() {
		return [this.parent, this.left, this.right, this.both].join();
	}
}
// Converting a value can run code, before or after a setter of the field ahead of it.
class Converted {
	constructor(low, high, unsigned) {
		this.low = low | 0;
		this.high = high | 0;
		this.unsigned = !!unsigned;
	}
}
const converted = (i) => new Converted(i << 1, i << 2, i & 1);
const spied = (i) =>
	new Converted(
		{ valueOf: () => (log.push("low"), i) },
		{ valueOf: () => (log.push("high"), i) },
		i,
	);
rounds("converted ", converted, show);
rounds("spied ", spied, show);
Object.defineProperty(Converted.prototype, "low", {
	set(value) {
		log.push("set low " + value + Object.keys(this));
	},
	configurable: true,
});
rounds("converted with a setter ", converted, show);
rounds("spied with a setter ", spied, show);
const kept = {};
for (const [name, next] of Object.entries({
	itself: () => undefined,
	plain: (n) => ({ parent: "plain", n }),
	same: () => kept,
	closed: () => Object.preventExtensions({}),
	array: () => [],
	instance: (n) => new Point(n, n, n),
	again: () => undefined,
})) {
	answer = next;
	rounds(
		"parent " + name + " ",
		(i) => new Child(i),
		(c) => Child.prototype.see.call(c) + show(c),
	);
}
for (let i = 0; i < 40; i++) {
	Object.defineProperty(Child.prototype, "right", {
		value: i,
		writable: i % 2 === 0,
		configurable: true,
	});
	if (i % 13 < 2) say("changing " + i, () => new Child(i).see());
	else
		try {
			new Child(i);
		} catch {
			log.push("stopped");
		}
}
delete Child.prototype.right;
rounds(
	"settled ",
	(i) => new Child(i),
	(c) => c.see() + show(c),
);
console.log(log.join("\n"));
