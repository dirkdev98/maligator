"use strict";
// Accessors that a call site enters by itself once it knows the receiver: the instances of
// two classes, private state, own accessors, and what changes underneath a site that knows.
const lines = [];
const show = (label, value) => lines.push(`${label}: ${value}`);
const attempt = (run) => {
	try {
		return String(run());
	} catch (error) {
		return `${error.name}`;
	}
};
const repeat = (count, run) => {
	let last;
	for (let i = 0; i < count; i++) last = run(i);
	return last;
};
const keep = (value) => ({ value, filler: [value, value] });

class Node {
	#hidden = 0;
	constructor(start) {
		this.start = start;
	}
	get end() {
		return this.start + keep(this).filler.length;
	}
	get counted() {
		return ++this.#hidden + this.start;
	}
	get hidden() {
		return this.#hidden;
	}
	set hidden(value) {
		this.#hidden = keep(value).value;
	}
	get passed() {
		return `${arguments.length} ${new.target} ${this === last}`;
	}
	set passed(value) {
		seen = `${arguments.length} ${new.target} ${this === last} ${value}`;
		return "ignored";
	}
	get defaults() {
		return ((first = this.start) => first)();
	}
}
class Token extends Node {
	kind = "token";
	get end() {
		return super.end * 2;
	}
}
let last;
let seen;
const end = (node) => node.end;
const counted = (node) => node.counted;
const hidden = (node) => node.hidden;
const passed = (node) => node.passed;
const pass = (node, value) => (node.passed = value);
const hide = (node, value) => {
	node.hidden = value;
};
const nodes = [new Node(1), new Token(2), new Node(3), new Token(4)];
show(
	"two receivers",
	repeat(400, (i) => end(nodes[i & 3]) + counted(nodes[i & 1])),
);
show(
	"private",
	repeat(400, (i) => (hide(nodes[i & 3], i), hidden(nodes[i & 3]))),
);
last = nodes[0];
show(
	"arguments of a getter",
	repeat(200, () => passed(last)),
);
show(
	"value of an assignment",
	repeat(200, () => pass(last, "value")),
);
show("arguments of a setter", seen);
show(
	"default parameter",
	repeat(200, () => nodes[1].defaults),
);

const grown = new Node(9);
for (let i = 0; i < 40; i++) grown[`field${i}`] = i;
const plain = Object.create(Node.prototype, { start: { value: 5 } });
const others = [
	grown,
	plain,
	new (class extends Token {})(6),
	{ end: "own" },
	Object.assign(() => {}, { end: "function" }),
	7,
	"text",
	null,
	new Proxy(nodes[0], {}),
];
show("other receivers", others.map((other) => attempt(() => end(other))).join());
show(
	"after others",
	repeat(200, (i) => end(nodes[i & 3])),
);
show(
	"unbranded",
	attempt(() => hidden(plain)),
);

// Own accessors, with and without a setter, and on functions.
const literal = (at) => ({
	at,
	get double() {
		return keep(this.at * 2).value;
	},
	get both() {
		return this.at;
	},
	set both(value) {
		this.at = value;
	},
});
const literals = [literal(1), literal(2)];
const double = (object) => object.double;
const both = (object) => (object.both += 1);
show(
	"own getter",
	repeat(200, (i) => double(literals[i & 1])),
);
show(
	"own pair",
	repeat(200, (i) => both(literals[i & 1])),
);
const logger = Object.defineProperty(() => {}, "double", { get: () => "logger" });
show(
	"own getter of a function",
	repeat(200, () => double(logger)),
);
show("own getter again", double(literals[1]));

// What an accessor is, other than a method: a native, a bound function, a class, an arrow.
const odd = {};
const accessors = {
	size: Object.getOwnPropertyDescriptor(Map.prototype, "size").get,
	bound: function () {
		return this.start;
	}.bind({ start: "bound" }),
	klass: class {},
	arrow: () => typeof keep,
	async: async function () {},
	generator: function* () {
		yield this;
	},
};
for (const [name, get] of Object.entries(accessors))
	Object.defineProperty(odd, name, { get });
class Sized extends Map {
	get length() {
		return super.size;
	}
}
const children = [Object.create(odd), Object.create(odd)];
const sized = new Sized([[1, 1]]);
const readers = {
	size: (object) => object.size,
	bound: (object) => object.bound,
	klass: (object) => object.klass,
	arrow: (object) => object.arrow,
	async: (object) => object.async,
	generator: (object) => object.generator,
};
for (const [name, read] of Object.entries(readers)) {
	const kind = (value) => Object.prototype.toString.call(value);
	show(
		name,
		repeat(100, (i) =>
			attempt(() => {
				const value = read(children[i & 1]);
				return typeof value === "object" ? kind(value) : value;
			}),
		),
	);
}
show(
	"map",
	repeat(100, () => sized.size + sized.length),
);

// Accessors that the runtime enters, at so many sites of a function that they share its code.
const itself = function () {
	return this;
};
const entered = {
	native: Object.prototype.valueOf,
	"bound native": Object.prototype.valueOf.bind({}),
	proxy: new Proxy(itself, {}),
	bound: itself.bind({}),
	generator: accessors.generator,
};
const countRead = (object) => {
	let count = 0;
	if (object.first) count++;
	if (object.second) count++;
	if (object.third) count++;
	if (object.fourth) count++;
	if (object.fifth) count++;
	if (object.sixth) count++;
	return count;
};
const storeAll = (object, value) => {
	object.first = value;
	object.second = value;
	object.third = value;
	object.fourth = value;
	object.fifth = value;
	return value;
};
for (const [name, accessor] of Object.entries(entered)) {
	const prototype = {};
	for (const key of ["first", "second", "third", "fourth", "fifth", "sixth"])
		Object.defineProperty(prototype, key, { get: accessor, set: accessor });
	const object = Object.create(prototype);
	show(
		`${name} read`,
		repeat(20, () => countRead(object)),
	);
	show(
		`${name} stored`,
		repeat(20, (i) => storeAll(object, i)),
	);
}

// A getter that throws, where its caller, or that one's caller, catches.
class Thrower {
	constructor(limit) {
		this.limit = limit;
	}
	get value() {
		if (--this.limit < 0) throw new RangeError("limit");
		return this.limit;
	}
	set value(limit) {
		if (limit > 150) throw new TypeError("value");
		this.limit = limit;
	}
}
const value = (object) => object.value;
const inside = (object) => {
	let kept = object.limit;
	try {
		kept += object.value;
		return kept;
	} catch (error) {
		return `${error.name} ${kept}`;
	} finally {
		seen = kept;
	}
};
const thrower = new Thrower(150);
show(
	"before it throws",
	repeat(150, () => value(thrower)),
);
show(
	"throws to a caller",
	attempt(() => value(thrower)),
);
show("throws inside", `${inside(thrower)} ${seen}`);
show(
	"setter throws",
	attempt(() => repeat(200, (i) => (thrower.value = i))) + thrower.limit,
);
class Traced {
	get trace() {
		return new Error("here").stack;
	}
}
const readTrace = (object) => object.trace;
const traced = new Traced();
show(
	"trace",
	repeat(100, () => readTrace(traced))
		.split("\n")
		.slice(1, 3)
		.map((line) => line.trim().split(" (")[0])
		.join(),
);

// Changes below a site that has the accessor.
const replace = (name, get) =>
	Object.defineProperty(Node.prototype, name, { get, configurable: true });
class Changing {
	constructor(rounds) {
		this.rounds = rounds;
	}
	get state() {
		if (--this.rounds === 0)
			Object.defineProperty(Changing.prototype, "state", {
				get: () => "replaced",
				configurable: true,
			});
		return keep(this.rounds).value;
	}
}
const changing = new Changing(120);
const state = (object) => object.state;
show("replaces itself", [repeat(120, () => state(changing)), state(changing)]);
Object.defineProperty(changing, "state", { value: "own" });
show("own value", state(changing));
replace("counted", () => "redefined");
show("redefined", [counted(nodes[0]), counted(nodes[1])]);
delete Node.prototype.counted;
show("deleted", counted(nodes[0]));
Object.setPrototypeOf(nodes[0], Token.prototype);
show("moved", [end(nodes[0]), end(nodes[2])]);

// As deep as the stack goes, through getters and setters only.
class Linked {
	constructor(next) {
		this.next = next;
	}
	get depth() {
		const at = this.next === undefined ? 0 : this.next.depth;
		return keep(at).value + 1;
	}
	set mark(mark) {
		this.marked = keep(mark).value;
		if (this.next !== undefined) this.next.mark = mark;
	}
}
let list;
for (let i = 0; i < 500; i++) list = new Linked(list);
list.mark = "marked";
let tail = list;
while (tail.next !== undefined) tail = tail.next;
show("deep", `${list.depth} ${tail.marked}`);
tail.next = list;
show(
	"endless getter",
	attempt(() => list.depth),
);
show(
	"endless setter",
	attempt(() => (list.mark = 1)),
);

console.log(lines.join("\n"));
