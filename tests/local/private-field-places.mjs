// Private fields of classes that are evaluated once, whose names are constants of the program.
// They are found like any property and differ from one in all that a program can tell.
import * as util from "node:util";

const { inspect } = util;

const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return error.constructor.name;
	}
};
const log = (...values) =>
	console.log(
		...values.map((value) =>
			typeof value === "string" ? value : Object.is(value, -0) ? "-0" : inspect(value),
		),
	);

class Point {
	#x;
	#y = 1;
	label = "p";
	constructor(x) {
		this.#x = x;
	}
	get x() {
		return this.#x;
	}
	set x(value) {
		this.#x = value;
	}
	get y() {
		return this.#y;
	}
	bump() {
		return [this.#x++, ++this.#y, (this.#x += 2), (this.#y ??= 5), (this.#x &&= 7)];
	}
	static read(value) {
		return value.#x;
	}
	static maybe(value) {
		return value?.#x;
	}
	static write(value, x) {
		value.#x = x;
		return value.#x;
	}
	static add(value) {
		return (value.#y += 1);
	}
	static has(value) {
		return #x in value;
	}
	static unused(value) {
		value.#x;
		return "no error";
	}
	static literal() {
		const other = { x: 1, "#x": 2 };
		return other.#x;
	}
	static storeLiteral() {
		const other = { x: 1 };
		other.#x = 5;
		return other.#x;
	}
	static text() {
		return "text".#x;
	}
	static number() {
		return (5).#x;
	}
	static nothing() {
		return undefined.#x;
	}
	static list() {
		return [1, 2].#y;
	}
	static destructure(value) {
		const { label } = value;
		[value.#x, value.#y] = [label, 3];
		return [value.#x, value.#y];
	}
	static call(value) {
		return value.#x(4);
	}
	sum(others) {
		let sum = 0;
		for (const other of others) sum += other.#x;
		return sum;
	}
}
class Other {
	#x = "other";
	#y = -0;
	static read(value) {
		return value.#x;
	}
	get y() {
		return this.#y;
	}
}
class Derived extends Point {
	#x = "derived";
	#z;
	constructor(x, z) {
		super(x);
		this.#z = z;
	}
	both() {
		return [this.#x, super.x, this.#z];
	}
	static read(value) {
		return value.#x;
	}
}

const point = new Point(3);
log(point.x, point.y, point.bump(), point.x, point.y);
log(new Other().y, Other.read(new Other()));
const derived = new Derived(4, { z: 1 });
log(derived.both(), Point.read(derived), Derived.read(derived), Point.has(derived));

const strangers = {
	point: () => new Point(8),
	derived: () => new Derived(9, 1),
	other: () => new Other(),
	like: () => ({ x: 1, y: 2, label: "l", "#x": 3, "#y": 4 }),
	inherits: () => Object.create(new Point(1)),
	proxy: () => new Proxy(new Point(1), {}),
	prototype: () => Point.prototype,
	function: () => Point,
	array: () => [1, 2],
	map: () => new Map(),
	null: () => null,
	undefined: () => undefined,
	text: () => "x",
	number: () => 0,
	symbol: () => Symbol("x"),
};
const ways = ["read", "maybe", "add", "has", "unused", "destructure"];
for (let round = 0; round < 3; round++)
	for (const [name, make] of Object.entries(strangers))
		log(
			name,
			...ways.map((way) => attempt(() => Point[way](make()))),
			attempt(() => Point.write(make(), -0)),
			attempt(() => Derived.read(make())),
		);
for (const way of ["literal", "storeLiteral", "text", "number", "nothing", "list"])
	log(way, attempt(Point[way]));
log(
	attempt(() => Point.call(point)),
	attempt(() => Point.call(new Point((n) => n * 2))),
);
log(
	point.sum([new Point(1), new Point(2)]),
	attempt(() => point.sum([new Point(1), {}])),
);

for (const way of ["read", "add", "write", "has"])
	for (const value of [{}, null, undefined, 5, "text", [1], new Other()])
		try {
			log(Point[way](value, 1));
		} catch ({ message }) {
			log(way, message);
		}

// Nothing lists them, and no attribute or integrity level reaches them.
for (const value of [new Point(5), new Derived(6, 7)]) {
	log(
		Object.keys(value),
		Reflect.ownKeys(value),
		Object.entries(value),
		JSON.stringify(value),
		{ ...value },
		Object.assign({}, value),
		Object.getOwnPropertyDescriptors(value),
		structuredClone(value),
	);
	const { label, ...rest } = value;
	log(label, rest, value);
	for (const key in value) log("in", key);
	for (const lock of [Object.preventExtensions, Object.seal, Object.freeze]) {
		lock(value);
		log(
			Point.write(value, lock.name),
			value.x,
			attempt(() => (value.label = 1)),
			value.label,
		);
	}
	log(
		Object.isFrozen(value),
		attempt(() => value.bump()),
	);
}

// A property with the text that a compiler may have for the name is another thing.
const spelled = new Point(1);
for (const name of ["#x", "x", "\u0005#x", "\u0001#x"]) spelled[name] = `at ${name}`;
log(Point.read(spelled), Reflect.ownKeys(spelled));

// An object that a constructor returns gets the fields of the class as well, once.
class Returned {
	constructor(value) {
		return value;
	}
}
class Stamp extends Returned {
	#mark = "marked";
	#count;
	static of(value) {
		return [value.#mark, value.#count, #mark in value];
	}
	static set(value, mark) {
		value.#mark = mark;
	}
}
const targets = {
	object: {},
	frozen: Object.freeze({ a: 1 }),
	array: [1, 2],
	function: () => 1,
	proxy: new Proxy({}, { defineProperty: () => false }),
	stamped: new Stamp({ b: 2 }),
	many: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, i])),
	point: new Point(12),
};
for (const [name, target] of Object.entries(targets)) {
	log(
		name,
		attempt(() => Stamp.of(new Stamp(target))),
		attempt(() => new Stamp(target)) === target,
	);
	log(
		name,
		attempt(() => Stamp.of(target)),
		attempt(() => Stamp.set(target, name)),
		attempt(() => Stamp.of(target)),
	);
	log(name, Object.keys(target).length, Reflect.ownKeys(target).length);
}
log(Point.read(targets.point));

// An object that becomes a table, loses properties and gets them back keeps its fields.
const grown = new Point(20);
for (let i = 0; i < 400; i++) grown[`n${i}`] = i;
log(grown.x, grown.y, grown.bump(), Point.has(grown));
for (let i = 0; i < 400; i++) delete grown[`n${i}`];
delete grown.label;
log(grown.x, grown.y, grown.bump(), Reflect.ownKeys(grown));
Object.defineProperty(grown, "label", { get: () => grown.x, configurable: true });
Object.setPrototypeOf(grown, null);
log(Point.read(grown), grown.label, Point.add(grown));

// Evaluated more than once, each class has names of its own.
const make = (start) =>
	class {
		#own = start;
		static read(value) {
			return value.#own;
		}
	};
const [First, Second] = [make(1), make(2)];
log(
	First.read(new First()),
	Second.read(new Second()),
	attempt(() => First.read(new Second())),
);
const classes = [];
for (let i = 0; i < 3; i++)
	classes.push(
		class {
			#turn = i;
			static read(value) {
				return value.#turn;
			}
		},
	);
log(classes.map((A) => classes.map((B) => attempt(() => A.read(new B())))));

// Fields that refer to each other, see half of an object and are used before they are there.
class Order {
	#first = this.#peek(() => this.#second);
	#second = this.#first;
	#third = () => this.#second;
	before = attempt(() => this.#late);
	#late = "late";
	#peek(read) {
		return attempt(read);
	}
	all() {
		return [this.#first, this.#second, this.#third(), this.before, this.#late];
	}
}
log(new Order().all());

class Link {
	#next;
	#value;
	constructor(value, next) {
		this.#value = value;
		this.#next = next;
	}
	sum() {
		let sum = 0;
		for (let at = this; at !== undefined; at = at.#next) sum += at.#value;
		return sum;
	}
	last() {
		let at = this;
		while (at.#next !== undefined) at = at.#next;
		return at;
	}
	cut(next) {
		this.last().#next = next;
		return attempt(() => this.sum());
	}
}
const links = (count) => {
	let at;
	for (let i = 0; i < count; i++) at = new Link(i % 7, at);
	return at;
};
log(links(1000).sum(), links(5000).last().sum());
for (const end of [{}, 5, null, [1], new Point(1), links(3)]) log(links(10).cut(end));

class Words {
	#words = new Uint32Array(4);
	#length = 0;
	push(word) {
		if (this.#length === this.#words.length) {
			const next = new Uint32Array(this.#words.length * 2);
			next.set(this.#words);
			this.#words = next;
		}
		this.#words[this.#length++] = word;
	}
	fill(count) {
		for (let i = 0; i < count; i++) this.push(i * 3);
		return this;
	}
	total() {
		let sum = 0;
		for (let i = 0; i < this.#length; i++) sum += this.#words[i];
		return sum;
	}
	take(words) {
		this.#words = words;
		return attempt(() => this.total());
	}
}
log(new Words().fill(1000).total(), new Words().fill(7).take([1, 2, "3", 4]));
const words = new Words().fill(300);
log(
	[[1, 2], "12345", null, { 0: 1 }, new Float64Array(300).fill(0.5)].map((value) =>
		words.take(value),
	),
);

// What the program knows of a field only goes for objects that have it.
class Fixed {
	#five = 5;
	#run = () => "ran";
	#items = ["a", "b"];
	#inner = { deep: 1 };
	static five(value) {
		return value.#five;
	}
	static run(value) {
		return value.#run();
	}
	static items(value) {
		let all = "";
		for (const item of value.#items) all += item;
		return all + value.#items.length;
	}
	static deep(value) {
		return value.#inner.deep;
	}
	static optional(value) {
		return [value?.#inner?.deep, value?.#run?.()];
	}
	static typed(value) {
		return [typeof value.#five, value.#five === 5, value.#five ? 1 : 2, !value.#inner];
	}
	static local() {
		const value = new Fixed();
		return [value.#five, value.#run(), value.#inner.deep, #five in value];
	}
	static part() {
		const part = { five: 5, inner: { deep: 2 } };
		if (#five in part) return part.#five;
		return attempt(() => part.#inner.deep);
	}
}
for (const make of [...Object.values(strangers), () => new Fixed()])
	log(
		...["five", "run", "items", "deep", "optional", "typed"].map((way) =>
			attempt(() => Fixed[way](make())),
		),
	);
log(Fixed.local(), Fixed.part());

// A field that always had one kind of object gets others.
class Holder {
	#held = new Point(0);
	#list = [1];
	get() {
		return attempt(() => this.#held.x);
	}
	length() {
		return attempt(() => this.#list.length);
	}
	put(value) {
		this.#held = value;
		this.#list = value;
		return [this.get(), this.length()];
	}
}
for (const make of Object.values(strangers)) {
	const holder = new Holder();
	log(holder.get(), holder.length(), holder.put(make()));
}

// Objects that the program knows everything of lack the fields as well.
const plain = { x: 1, y: 2 };
const nested = { inner: { x: 1 } };
const numbers = [1, 2, 3];
class Known {
	#x = 1;
	#y;
	static shapes = [
		() => plain.#x,
		() => nested.inner.#x,
		() => numbers.#x,
		() => globalThis.#x,
		() => Math.#x,
		() => process.#x,
		() => JSON.#x,
		() => util.#x,
		() => inspect.#x,
		() => Known.#x,
		() => this.#x,
		() => Known.prototype.#x,
		() => (() => 1).#x,
		() => new Map().#x,
		() => /x/.#x,
		() => `a${plain.x}`.#x,
		() => (plain.x + 1).#x,
		() => [...numbers].#x,
		() => ({ ...plain }).#x,
		() => Known.#give({ x: 1 }),
		() => Known.#give({ x: 1 }, 1),
		() => Known.#make(3).#x,
		() => Known.#make(3).x,
		() => (plain.#x = 1),
		() => (Math.#x = 1),
		() => (numbers.#x = 1),
		() => ("text".#x = 1),
		() => (null.#x = 1),
		() => ((5).#x += 1),
		() => (util.#x = 1),
		() => new Known().#x,
		() => (new Known().#y = 4),
	];
	static #give(value, more) {
		return more === undefined ? value.#x : (value.#x = more);
	}
	static #make(x) {
		return { x, y: x };
	}
}
for (let round = 0; round < 3; round++) log(...Known.shapes.map(attempt));
log(Object.keys(plain), Object.keys(nested.inner), numbers.length);
