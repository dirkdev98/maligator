// Makers that add the same names in different orders, so that the compiler chooses where the
// fields are, and everything that can happen to such an object.
const out = [];
const say = (...parts) =>
	out.push(
		parts
			.map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
			.join(" "),
	);
const show = (object) => {
	const names = [];
	for (const name in object) names.push(name);
	return `${Object.keys(object)}|${names}|${Reflect.ownKeys(object).map(String)}|${JSON.stringify(object)}|${Object.values(object)}|${JSON.stringify(Object.entries(object))}`;
};
// The same names in every order, some missing.
function leaf(kind, start) {
	return { kind, start, end: start + 1, flags: 0 };
}
function branch(kind, left) {
	return { start: left.start, kind, left, end: left.end, flags: 1 };
}
function odd(kind, extra) {
	const node = { flags: 2, end: 9, kind };
	if (extra) node.start = extra;
	node.left = undefined;
	return node;
}
function late(kind) {
	const node = {};
	node.end = 4;
	node.kind = kind;
	node.flags = 3;
	node.start = 2;
	return node;
}
class Token {
	constructor(kind, start) {
		this.start = start;
		this.kind = kind;
		this.end = start + 2;
	}
}
class Wide extends Token {
	constructor(kind, start) {
		super(kind, start);
		this.flags = 8;
		this.left = this.kind;
	}
}
function Old(kind, start) {
	if (start > 2) this.start = start;
	this.kind = kind;
	this.flags = 5;
	this.end = 0;
}
function Child(kind) {
	this.flags = 7;
	Old.call(this, kind, 3);
	this.more = 1;
}
Child.prototype = Object.create(Old.prototype, {
	constructor: { value: Child, writable: true, configurable: true },
});
class Fields {
	flags = 1;
	kind;
	#hidden = 4;
	start = this.kind;
	end = 6;
	hidden() {
		return this.#hidden++;
	}
	static has(object) {
		return #hidden in object;
	}
}
const makers = [
	(n) => leaf("leaf", n),
	(n) => branch("branch", leaf("in", n)),
	(n) => odd("odd", n),
	(n) => odd("odd", 0),
	(n) => late("late" + n),
	(n) => new Token("token", n),
	(n) => new Wide("wide", n),
	(n) => new Old("old", n),
	(n) => new Child("child"),
	() => new Fields(),
];
function sum(node) {
	return `${node.kind}:${node.start}:${node.end}:${node.flags}`;
}
function put(node, value) {
	node.end = value;
	node.start = value + 1;
	node.flags++;
	return node;
}
const all = [];
for (let round = 0; round < 8; round++)
	for (const make of makers) all.push(make(round % 5));
for (const node of all.slice(0, 50)) say(sum(node), show(node));
for (const node of all) put(node, 5);
for (const node of all.slice(20, 60)) say(sum(node), show(node));
const breaks = {
	delete(o) {
		delete o.kind;
	},
	deleteAll(o) {
		for (const name of Object.keys(o)) delete o[name];
	},
	deleteBack(o) {
		delete o.kind;
		o.kind = "again";
	},
	deleteLast(o) {
		const names = Object.keys(o);
		delete o[names[names.length - 1]];
		o.zz = 1;
	},
	getter(o) {
		Object.defineProperty(o, "end", {
			get() {
				return this.kind + "!";
			},
			configurable: true,
			enumerable: true,
		});
	},
	setter(o) {
		Object.defineProperty(o, "start", {
			set(value) {
				this.seen = value;
			},
			configurable: true,
		});
	},
	hide(o) {
		Object.defineProperty(o, "kind", { enumerable: false });
	},
	readonly(o) {
		Object.defineProperty(o, "flags", { writable: false });
	},
	freeze: Object.freeze,
	seal: Object.seal,
	prevent: Object.preventExtensions,
	proto(o) {
		Object.setPrototypeOf(o, {
			start: "inherited",
			left: "inherited",
			kind: "inherited",
		});
	},
	bare(o) {
		Object.setPrototypeOf(o, null);
	},
	many(o) {
		for (let n = 0; n < 40; n++) o["m" + n] = n;
	},
	index(o) {
		o[3] = 3;
		o[1] = 1;
	},
	symbol(o) {
		o[Symbol.for("s")] = 1;
	},
	undef(o) {
		o.start = undefined;
		o.kind = null;
	},
	assign(o) {
		Object.assign(o, { left: 1, start: 2, brand: 3 });
	},
};
for (const [name, act] of Object.entries(breaks))
	for (const make of makers) {
		const node = make(3);
		try {
			act(node);
		} catch (error) {
			say(name, error.constructor.name);
		}
		say(
			name,
			sum(node),
			show(node),
			"left" in node,
			"start" in node,
			node.hasOwnProperty?.("start"),
			Object.getOwnPropertyDescriptors(node),
		);
		try {
			put(node, 1);
		} catch (error) {
			say(name, error.constructor.name, error.message);
		}
		say(
			sum(node),
			show(node),
			show({ ...node }),
			show(Object.assign({ end: 0 }, node)),
			show(structuredClone(JSON.parse(JSON.stringify(node)))),
		);
		const { kind, ...rest } = node;
		say(
			kind,
			show(rest),
			show({ start: 9, ...node, end: 9 }),
			show({ ...node, left: 1 }),
		);
	}
for (const make of makers) {
	const node = make(1),
		seen = [];
	const proxy = new Proxy(node, {
		get(t, k, r) {
			seen.push("get " + String(k));
			return Reflect.get(t, k, r);
		},
		set(t, k, v, r) {
			seen.push("set " + String(k));
			return Reflect.set(t, k, v, r);
		},
		ownKeys(t) {
			seen.push("keys");
			return Reflect.ownKeys(t);
		},
		defineProperty(t, k, d) {
			seen.push("define " + String(k));
			return Reflect.defineProperty(t, k, d);
		},
	});
	say(sum(put(proxy, 2)), show({ ...proxy }), seen);
	say(
		show(Object.fromEntries(Object.entries(node))),
		show(JSON.parse(JSON.stringify(node))),
		sum(JSON.parse(JSON.stringify(node))),
	);
}
// The names of one object on another, which may list them in another order.
const readAll = (from, node) => {
	const seen = [];
	for (const name in from) seen.push(name, node[name], name in node);
	return seen;
};
const writeAll = (from, node) => {
	const names = Object.keys(from);
	for (let index = 0; index < names.length; index++) {
		const name = names[index];
		node[name] = index;
	}
	return show(node);
};
for (const from of makers)
	for (const make of makers) say(readAll(from(1), make(2)), writeAll(from(1), make(3)));
// A constructor called for what isn't its own, for other receivers, and through Reflect.
for (const target of [
	{},
	{ kind: 0 },
	[],
	function named() {},
	new Map(),
	Object.create(null),
	new Token("a", 1),
	Object.freeze({}),
	new Proxy({}, {}),
]) {
	try {
		Old.call(target, "called", 4);
		say(
			typeof target,
			sum(target),
			Array.isArray(target) ? Object.keys(target) : show(target),
		);
	} catch (error) {
		say(error.constructor.name);
	}
}
class Far extends Array {}
class Mapped extends Map {}
say(
	show(Reflect.construct(Token, ["r", 1], Wide)),
	sum(Reflect.construct(Old, ["r", 4], Far)),
	Reflect.construct(Old, [1, 4], Mapped) instanceof Map,
);
class Returns {
	constructor(other) {
		this.start = 1;
		if (other) return other;
		this.kind = "returns";
		this.end = 2;
		this.flags = 0;
	}
}
say(
	sum(new Returns()),
	sum(new Returns(leaf("other", 4))),
	show(new Returns({ end: 1 })),
);
class Throws {
	constructor(n) {
		this.end = n;
		if (n === 3) throw new RangeError("three");
		this.kind = "t";
		this.start = 0;
		this.flags = 0;
	}
}
for (let n = 0; n < 6; n++)
	try {
		say(sum(new Throws(n)), show(new Throws(n)));
	} catch (error) {
		say(error.message);
	}
const odds = new Fields();
say(odds.hidden(), odds.hidden(), Fields.has(odds), Fields.has({}), show(odds));
// Reads of a name before it is written, and what the prototype has under it.
class Early {
	constructor(a) {
		this.seen = this.start;
		this.start = a;
		this.was = "start" in this;
		this.kind = this.end;
		this.end = 1;
		this.flags = this.hasOwnProperty("end");
	}
}
Early.prototype.start = "from the prototype";
say(show(new Early(1)), show(new Early(2)), sum(new Early(3)));
class Setter {
	set start(value) {
		this.other = value * 2;
	}
	get end() {
		return "accessor";
	}
	constructor() {
		this.start = 4;
		this.kind = "s";
		try {
			this.end = 1;
		} catch (error) {
			this.flags = error.constructor.name;
		}
	}
}
say(show(new Setter()), sum(new Setter()));
// One that lacks a name before those that it has, after another of its kind got that name.
class Late {
	constructor(kind, first) {
		if (first) this.first = first;
		this.second = kind;
		this.third = 3;
	}
}
const whole = (n) => ({ first: n, second: "whole", third: 1 });
const firstOf = (node) => `${node.first}:${node.second}:${node.third}`;
say(firstOf(whole(1)), firstOf(new Late("a", 0)));
const filled = new Late("filled", 0);
filled.first = 1;
for (let n = 0; n < 6; n++) {
	const lacking = new Late("lacking", 0);
	const extended = new Late("extended", 0);
	extended["more" + n] = n;
	say(
		firstOf(whole(n)),
		firstOf(filled),
		firstOf(lacking),
		firstOf(extended),
		"first" in lacking,
	);
	extended.first = n;
	say(firstOf(extended), show(extended), show(lacking));
}
// One store that adds the missing name to objects of many layouts.
function addFirst(node, value) {
	node.first = value;
	return node;
}
for (let n = 0; n < 60; n++) {
	const node = new Late("added", 0);
	if (n % 6) node["extra" + (n % 6)] = n;
	addFirst(node, n);
	if (n > 40) say(firstOf(node), show(node));
}
let grown = 0;
for (let n = 0; n < 300; n++) {
	const node = makers[n % 10](n);
	node["x" + (n % 7)] = n;
	delete node["x" + (n % 3)];
	node.kind = node.kind + "k";
	grown += sum(node).length + Object.keys(node).length;
}
say(grown);
const kept = [];
for (let n = 0; n < 1000; n++) {
	const node = makers[n % 10](n % 100);
	kept.push(node);
	if (n % 11 === 0) node.left = [n];
}
let hash = 0;
for (const node of kept)
	for (const c of sum(node) + JSON.stringify(node.left ?? null))
		hash = (hash * 31 + c.charCodeAt(0)) | 0;
say(hash, kept.length);
console.log(out.join("\n"));
