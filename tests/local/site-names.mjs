// Sites that read a name which their object inherits or lacks, or has in a table.
const chainOf = (...holders) =>
	holders.reduce((prototype, holder) => Object.setPrototypeOf(holder, prototype), null);
const withFields = (object, count, first = "field") => {
	for (let index = 0; index < count; index++) object[`${first}${index}`] = index;
	return object;
};

class Base {
	get size() {
		return "getter";
	}
}
Base.prototype.kind = "base";
class Derived extends Base {}
class Other extends Base {}
Other.prototype.kind = "other";
class Large extends Base {
	constructor() {
		super();
		withFields(this, 40);
	}
}
class Hidden extends Base {
	#kind = "private";
	own = this.#kind;
}
const table = (first) => {
	const object = withFields({}, 100, first);
	delete object[`${first}50`];
	return object;
};
const enumeration = Object.assign(table("entry"), { kind: "table", length: "long" });
const reversed = Object.assign(table("other"), { length: "wide", kind: "reversed" });

const receivers = {
	base: () => new Base(),
	derived: () => new Derived(),
	other: () => new Other(),
	large: () => new Large(),
	largeOther: () => Object.setPrototypeOf(new Large(), Other.prototype),
	hidden: () => new Hidden(),
	named: () => Object.assign(new Base(), { kind: "own" }),
	largeNamed: () => Object.assign(new Large(), { kind: "own of large" }),
	first: () => ({ a: 1 }),
	second: () => ({ b: 1 }),
	third: () => ({ c: 1 }),
	fourth: () => ({ d: 1 }),
	fifth: () => ({ e: 1 }),
	grown: () => withFields({}, 40),
	symbol: () => ({ [Symbol.iterator]: null, [Symbol("kind")]: 1 }),
	bare: () => withFields(Object.create(null), 2),
	deep: () => Object.create(Object.create(new Derived())),
	overTable: () => Object.create(enumeration),
	enumeration: () => enumeration,
	reversed: () => reversed,
	plainTable: () => table("plain"),
	baseTable: () => Object.setPrototypeOf(table("plain"), Base.prototype),
	frozenTable: () => Object.freeze(Object.assign(table("ice"), { kind: "frozen" })),
	accessorTable: () => Object.defineProperty(table("get"), "kind", { get: () => "got" }),
	functionTable: () =>
		Object.assign(
			withFields(() => {}, 100),
			{ kind: "function" },
		),
	class: () => Base,
	subclass: () => Derived,
	function: () => (first, second) => first + second,
	likeFunction: () => Object.create(Function.prototype),
	array: () => [1, 2],
	likeArray: () => Object.create(Array.prototype),
	text: () => new String("ab"),
	likeText: () => Object.create(String.prototype),
	regexp: () => /x/g,
	likeRegexp: () => Object.create(RegExp.prototype),
	map: () => new Map([[1, 2]]),
	likeMap: () => Object.create(Map.prototype),
	set: () => new Set(),
	bytes: () => new Uint8Array(3),
	likeBytes: () => Object.create(Uint8Array.prototype),
	date: () => new Date(0),
	error: () => new Error("text"),
	arguments: () =>
		(function () {
			return arguments;
		})(1, 2, 3),
	likeArguments: () => ({ a: 1, b: 2 }),
	proxy: () => new Proxy(new Base(), {}),
	math: () => Math,
	number: () => Number,
	primitive: () => "abc",
	null: () => null,
};

// Each keeps a value across its read in a register that a call may lose.
const names = {
	kind: (object, held) => [object.kind, held],
	kindBesideNumber(object, held) {
		const half = held / 2;
		const value = object.kind;
		return [value, half * 2];
	},
	length: (object, held) => [object.length, held],
	name: (object, held) => [object.name, held],
	size: (object, held) => [object.size, held],
	lastIndex: (object, held) => [object.lastIndex, held],
	callee: (object, held) => [object.callee, held],
	message: (object, held) => [object.message, held],
	toString: (object, held) => [object.toString, held],
	map: (object, held) => [object.map, held],
	max: (object, held) => [object.max, held],
	MAX_VALUE: (object, held) => [object.MAX_VALUE, held],
	nothing: (object, held) => [object.nothing, held],
};

const show = (value) =>
	typeof value === "function" ? `function ${value.name}` : typeof value + String(value);
function attempt(read, object) {
	try {
		const [value, held] = read(object, 1.5);
		return held === 1.5 ? show(value) : `lost ${held}`;
	} catch (error) {
		return error.constructor.name;
	}
}

for (const [name, read] of Object.entries(names)) {
	const answers = {};
	for (const [receiver, make] of Object.entries(receivers))
		answers[receiver] = attempt(read, make());
	console.log(name, JSON.stringify(answers));
	for (const [one, make] of Object.entries(receivers))
		for (const [other, makeOther] of Object.entries(receivers)) {
			const objects = [make(), make(), makeOther(), make(), makeOther()];
			const expected = [one, one, other, one, other].map((from) => answers[from]);
			const got = objects.map((object) => attempt(read, object));
			if (got.join() !== expected.join())
				console.log("wrong", name, one, other, got.join());
		}
}

// What a site and the VM know has to go when a chain or a table changes.
const { kind, nothing } = names;
const instances = ["base", "derived", "other", "large", "largeOther", "hidden", "deep"];
const every = [
	...instances,
	"named",
	"first",
	"second",
	"grown",
	"bare",
	"plainTable",
].map((name) => receivers[name]());
const readAll = (label, read, objects) => {
	for (let round = 0; round < 3; round++)
		for (const object of objects) attempt(read, object);
	console.log(label, objects.map((object) => attempt(read, object)).join(" "));
};
readAll("before", kind, every);
Base.prototype.kind = "changed";
readAll("changed", kind, every);
Derived.prototype.kind = "between";
readAll("between", kind, every);
Object.defineProperty(Base.prototype, "kind", {
	configurable: true,
	get: () => "accessor",
});
readAll("accessor", kind, every);
delete Base.prototype.kind;
delete Derived.prototype.kind;
readAll("deleted", kind, every);
readAll("lacks", nothing, every);
Base.prototype.nothing = "something";
readAll("has", nothing, every);
delete Base.prototype.nothing;
readAll("lacks again", nothing, every);
every[1].nothing = "own";
withFields(every[3], 100, "later").nothing = "own of a table";
Object.setPrototypeOf(every[8], { nothing: "from another prototype" });
readAll("some", nothing, every);

const changing = Object.assign(table("changing"), { kind: "first" });
const both = [changing, enumeration, reversed];
readAll("tables", kind, both);
changing.kind = "second";
readAll("changed row", kind, both);
delete changing.kind;
readAll("no row", kind, both);
changing.added = "takes its place";
changing.kind = "third";
readAll("another row", kind, both);
Object.defineProperty(changing, "kind", { get: () => "accessor" });
readAll("accessor row", kind, both);

const chained = chainOf({ kind: "far" }, { middle: 1 }, { near: 1 });
const ends = [Object.create(chained), withFields(Object.create(chained), 3)];
readAll("far", kind, ends);
Object.getPrototypeOf(chained).kind = "middle";
readAll("middle", kind, ends);

// So many shapes that names, prototypes and shapes share places in what the VM remembers.
const shared = [
	{ kind: "one", message: "one" },
	{ kind: "two", max: "two" },
];
const wide = Array.from({ length: 3000 }, (_, index) => {
	const object = Object.create(shared[index % 2]);
	object[`only${index >> 1}`] = index;
	if (index % 8 > 5) object.kind = `own ${index}`;
	return object;
});
let wrong = 0;
for (let round = 0; round < 3; round++)
	for (const object of wide)
		for (const [name, read] of Object.entries(names)) {
			const expected = Reflect.get(object, name === "kindBesideNumber" ? "kind" : name);
			if (attempt(read, object) !== show(expected)) wrong++;
		}
console.log("wide", wrong);
