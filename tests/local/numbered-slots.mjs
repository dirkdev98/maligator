// Objects with number keys keep those apart from their named fields, which stay where they were
// until there are too many of them.
const names = Array.from({ length: 24 }, (_, at) => `f${at}`);
const print = (...answers) => console.log(...answers.map(String));

class Row {
	constructor(at, numbered) {
		if (numbered) this[at] = `element ${at}`;
		this.first = `first ${at}`;
		this.second = at;
	}
	get both() {
		return `${this.first} and ${this.second}`;
	}
	third() {
		return `third of ${this.second}`;
	}
}
const readFirst = (row) => row.first;
const readSecond = (row) => row.second;
const storeFirst = (row, value) => {
	row.first = value;
};
const grow = (row, count) => {
	for (const name of names.slice(0, count)) row[name] = name;
	return row;
};

const kinds = {
	numbered: (at) => new Row(at, true),
	later: (at) => Object.assign(new Row(at, false), { [at]: "later" }),
	grown: (at) => grow(new Row(at, true), 24),
	numberedLast: (at) => Object.assign(grow(new Row(at, false), 24), { [at]: "last" }),
	plain: (at) => new Row(at, false),
	plainGrown: (at) => grow(new Row(at, false), 24),
};
// One site of its own for each of them, which all others come to afterwards.
const sites = {
	numbered: [(row) => row.first, (row, value) => void (row.first = value)],
	later: [(row) => row.first, (row, value) => void (row.first = value)],
	grown: [(row) => row.first, (row, value) => void (row.first = value)],
	numberedLast: [(row) => row.first, (row, value) => void (row.first = value)],
	plain: [(row) => row.first, (row, value) => void (row.first = value)],
	plainGrown: [(row) => row.first, (row, value) => void (row.first = value)],
};
for (const [name, make] of Object.entries(kinds)) {
	const [read, store] = sites[name];
	for (let i = 0; i < 4; i++) read(make(i));
	for (let i = 0; i < 4; i++) store(make(i), i);
	for (const other of Object.values(kinds)) {
		const row = other(7);
		const before = read(row);
		store(row, `stored after ${name}`);
		print(
			name,
			before,
			read(row),
			readFirst(row),
			readSecond(row),
			Object.keys(row).length,
		);
	}
}
for (const first of Object.values(kinds))
	for (const second of Object.values(kinds))
		for (const make of [first, first, second, first, second]) {
			const row = make(3);
			storeFirst(row, `${readFirst(row)}!`);
			print(readFirst(row), readSecond(row), row.both, row.third());
		}

// The same object, which outgrows its cell after a site learned where its fields are.
function outgrows(row) {
	const seen = [];
	for (let i = 0; i < names.length; i++) {
		row.first = i;
		row[names[i]] = i;
		seen.push(row.first + row.second + row[names[i]]);
	}
	return seen.join(" ");
}
for (let i = 0; i < 4; i++)
	print(outgrows(new Row(i, true)), outgrows(new Row(i, false)));

// What an object inherits shows through its number keys, but not through a name of its own.
const method = (row) => row.third;
const own = [
	(row) => row,
	(row) => Object.assign(row, { third: "a field" }),
	(row) => Object.defineProperty(row, "third", { value: "hidden" }),
	(row) => Object.defineProperty(row, "third", { get: () => "an accessor" }),
	(row) => Object.assign(grow(row, 24), { third: "a field behind others" }),
	(row) => {
		delete row.first;
		return Object.assign(row, { third: "in a table" });
	},
	(row) => {
		Object.assign(
			row,
			Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`t${i}`, i])),
		);
		return Object.assign(row, { third: "in a large table" });
	},
	(row) => Object.setPrototypeOf(row, { third: "of another prototype" }),
	(row) => Object.setPrototypeOf(row, null),
	(row) => Object.freeze(row),
];
const inherits = (row) =>
	method(row) === Row.prototype.third ? "the method" : method(row);
for (const change of own) {
	for (let i = 0; i < 4; i++) inherits(new Row(i, true));
	print(inherits(change(new Row(5, true))), inherits(change(new Row(5, false))));
}
const original = Row.prototype.third;
Row.prototype.third = "a replacement";
print(inherits(new Row(1, true)), inherits(new Row(1, false)));
Row.prototype.third = original;

// Built-in prototypes have the layout of an empty object, and their names elsewhere.
const readText = (object) => object.toString;
const readValue = (object) => object.valueOf;
const inherited = (read, name, object) => read(object) === Object.prototype[name];
for (let i = 0; i < 4; i++)
	print(inherited(readText, "toString", {}), inherited(readValue, "valueOf", {}));
for (const object of [Date, Error, RegExp, Symbol, Map].map((kind) => kind.prototype))
	print(inherited(readText, "toString", object), inherited(readValue, "valueOf", object));

// A name that is a number is one of the keys.
const counted = Object.create({ 7: "inherited 7", word: "inherited word" });
const readSeven = (object) => object["7"];
const readWord = (object) => object.word;
const empty = Object.assign(Object.create(Object.getPrototypeOf(counted)), { 1: "one" });
const seven = Object.assign(Object.create(Object.getPrototypeOf(counted)), {
	7: "own 7",
});
for (const object of [counted, empty, empty, seven, empty, seven, counted])
	print(readSeven(object), readWord(object));
seven[Symbol.iterator] = "a symbol";
print(readSeven(seven), readWord(seven), seven[Symbol.iterator], empty[Symbol.iterator]);

// Private names, on an object that had number keys before.
class Returned {
	constructor(object) {
		return object;
	}
}
class Stamp extends Returned {
	#mark = "marked";
	static has = (object) => #mark in object;
	static read = (object) => object.#mark;
	static store(object, value) {
		object.#mark = value;
	}
}
for (const make of Object.values(kinds)) {
	const row = make(2);
	print(Stamp.has(row));
	new Stamp(row);
	Stamp.store(row, `${Stamp.read(row)} again`);
	print(Stamp.has(row), Stamp.read(row), row.first, row.third());
	grow(row, 24);
	print(Stamp.read(row), readFirst(row), row.f9);
}

// Other kinds of objects with the same names.
const others = [
	() => Object.assign([1, 2], { first: "an array" }),
	() => Object.assign(() => 1, { first: "a function", 3: "three" }),
	() =>
		grow(
			Object.assign(() => 1, { first: "a large function", 3: "three" }),
			24,
		),
	() => Object.assign(/a/g, { first: "a regular expression", 3: "three" }),
	() => Object.assign(new Map(), { first: "a map", 3: "three" }),
	() => Object.assign(new Date(0), { first: "a date", 3: "three" }),
	() => Object.assign(new Uint8Array(4), { first: "a view", 3: 3 }),
	() => Object.assign(new Error("none"), { first: "an error", 3: "three" }),
	() => Object.freeze(Object.assign({ 3: "three" }, { first: "frozen" })),
];
for (const make of others) {
	for (let i = 0; i < 3; i++) readFirst(new Row(i, true));
	const other = make();
	try {
		storeFirst(other, `${readFirst(other)} stored`);
	} catch (error) {
		print(error instanceof TypeError);
	}
	print(readFirst(other), other[3], String(other.third));
}
const pattern = /b/y;
for (const at of [0, 1, 2, 3]) {
	pattern.lastIndex = at;
	print(pattern.test("abab"), pattern.lastIndex);
}

// What a numbered row goes through before its own methods run again, and while one does.
class Ring {
	constructor(size) {
		this.size = size;
		this.front = 0;
		this.length = 0;
	}
	push(value) {
		this[(this.front + this.length) & (this.size - 1)] = value;
		this.length = this.length + 1;
	}
	shift(change) {
		const front = this.front;
		const value = this[front];
		this[front] = undefined;
		this.front = (front + 1) & (this.size - 1);
		change?.(this);
		this.length--;
		return value;
	}
}
const changes = {
	nothing: () => {},
	frozen: Object.freeze,
	sealed: Object.seal,
	"a parent": (ring) => Object.create(ring),
	accessor: (ring) => {
		let length = ring.length;
		Object.defineProperty(ring, "length", {
			get: () => length + 0.5,
			set: (value) => void (length = value * 2),
			configurable: true,
		});
	},
	"without a field": (ring) => delete ring.length,
	"another kind of value": (ring) => void (ring.length = "3"),
	"more fields": (ring) => grow(ring, 24),
};
for (const [name, change] of Object.entries(changes))
	for (const isInside of [false, true]) {
		const ring = new Ring(8);
		for (let at = 0; at < 6; at++) ring.push(`${name} ${at}`);
		const answers = [ring.shift()];
		try {
			if (!isInside) change(ring);
			answers.push(ring.shift(isInside ? change : undefined), ring.length, ring.front);
			ring.push("last");
			answers.push(ring.shift(), ring.length);
		} catch (error) {
			answers.push(error.constructor.name);
		}
		const child = Object.create(ring);
		answers.push(child.length, child.front, Object.keys(ring).length);
		print(name, isInside, ...answers);
	}
