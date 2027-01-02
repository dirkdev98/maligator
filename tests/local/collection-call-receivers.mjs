const foreign = globalThis.$262?.createRealm().global ?? globalThis;

/** What runs between the read of a method and its call, which no compiler can know. */
let between = (value) => value;

/** Every method, called right behind the read of it and with an argument in between. */
const calls = {
	get: [(on, key) => on.get(key), (on, key) => on.get(between(key))],
	has: [(on, key) => on.has(key), (on, key) => on.has(between(key))],
	set: [(on, key) => on.set(key, 1), (on, key) => on.set(between(key), 1)],
	add: [(on, key) => on.add(key), (on, key) => on.add(between(key))],
	delete: [(on, key) => on.delete(key), (on, key) => on.delete(between(key))],
};
const names = Object.keys(calls);

const answers = (label) =>
	Object.fromEntries(
		names.map((name) => [
			name,
			function (...args) {
				return `${label} ${name} ${args.length} ${typeof this}`;
			},
		]),
	);
class Overrides extends Map {
	get(key) {
		return ["overrides", super.get(key)].join(" ");
	}
}
class Inherits extends Map {}
class InheritsSet extends Set {}
class Instance {
	#values = new Map([["k", "private"]]);
	get(key) {
		return this.#values.get(key);
	}
	has(key) {
		return this.#values.has(key);
	}
}
class Statics {
	static get(key) {
		return `static ${key}`;
	}
}

const receivers = {
	map: () => new Map([["k", 0]]),
	set: () => new Set(["k"]),
	emptyMap: () => new Map(),
	emptySet: () => new Set(),
	mapWithOwnMethods: () => Object.assign(new Map([["k", 0]]), answers("own")),
	setWithOwnMethods: () => Object.assign(new Set(["k"]), answers("own")),
	mapWithOtherField: () => Object.assign(new Map([["k", 0]]), { other: 1 }),
	overrides: () => new Overrides([["k", 0]]),
	inherits: () => new Inherits([["k", 0]]),
	inheritsSet: () => new InheritsSet(["k"]),
	mapWithOtherPrototype: () =>
		Object.setPrototypeOf(new Map([["k", 0]]), answers("other")),
	mapAsSet: () => Object.setPrototypeOf(new Map([["k", 0]]), Set.prototype),
	setAsMap: () => Object.setPrototypeOf(new Set(["k"]), Map.prototype),
	mapWithoutPrototype: () => Object.setPrototypeOf(new Map(), null),
	onlyInheritsFromMap: () => Object.create(Map.prototype),
	foreignMap: () => new foreign.Map([["k", 0]]),
	foreignSet: () => new foreign.Set(["k"]),
	frozenMap: () => Object.freeze(new Map([["k", 0]])),
	instance: () => new Instance(),
	ownMethods: () => answers("object"),
	inheritedMethods: () => Object.create(answers("inherited")),
	functionWithStatics: () => Statics,
	functionWithMethods: () => Object.assign(() => 0, answers("function")),
	arrayWithMethods: () => Object.assign([1, 2], answers("array")),
	getter: () => ({
		get get() {
			return (key) => `got ${key}`;
		},
	}),
	throwingGetter: () => ({
		get has() {
			throw new RangeError("no method");
		},
	}),
	notCallable: () => ({ get: 1, has: null, set: "text", add: {}, delete: undefined }),
	trapped: () =>
		new Proxy({}, { get: (_, name) => (name === "size" ? 0 : () => `trap ${name}`) }),
	bound: () => ({ get: Map.prototype.get.bind(new Map([["k", "bound"]])) }),
	borrowed: () => ({ get: Map.prototype.get }),
	bytes: () => new Uint8Array(2),
	plain: () => ({}),
	array: () => [],
	string: () => "text",
	number: () => 1,
	undefined: () => undefined,
	null: () => null,
};

function shown(value, on) {
	if (value === on && typeof on === "object") return "receiver";
	return typeof value === "string" ? value : String(value);
}
function outcome(call, on, key) {
	try {
		return shown(call(on, key), on);
	} catch (error) {
		const own = /(?:undefined|null) \(reading|is not a function/.test(error.message);
		return own ? error.message : error.name;
	}
}

function sizeOf(on) {
	try {
		return on.size;
	} catch (error) {
		return error.name;
	}
}

// Each site meets every receiver more than once, as what it remembers may not be for the next.
for (let round = 0; round < 3; round++)
	for (const [label, make] of Object.entries(receivers))
		for (const name of names) {
			const results = calls[name].flatMap((call) =>
				["k", "absent"].map((key) => {
					const on = make();
					return [outcome(call, on, key), sizeOf(on)].join(" ");
				}),
			);
			console.log(round, label, name, results.join());
		}

// A site for which the same receiver is all there is.
const counts = new Map();
for (const word of "a b a c b a".split(" "))
	counts.set(word, (counts.get(word) ?? 0) + 1);
console.log([...counts].join(" "));

// The method is read before the arguments run, and called on what the receiver is by then.
const changes = {
	"own method": (on) => Object.assign(on, answers("late")),
	"other prototype": (on) => Object.setPrototypeOf(on, answers("late")),
	"no prototype": (on) => Object.setPrototypeOf(on, null),
	cleared: (on) => on.clear(),
};
for (const [label, change] of Object.entries(changes))
	for (const name of names)
		for (const make of [receivers.map, receivers.set]) {
			const on = make();
			between = (value) => (change(on), value);
			const result = outcome(calls[name][1], on, "k");
			between = (value) => value;
			console.log(label, name, result, outcome(calls[name][0], on, "k"));
		}
between = () => {
	throw new RangeError("argument");
};
for (const name of names)
	for (const make of [receivers.map, receivers.undefined, receivers.plain])
		console.log("throwing argument", name, outcome(calls[name][1], make(), "k"));
between = (value) => value;

// Keys that are equal without being the same value.
const long = "a long enough text to stay apart ";
const keys = {
	nan: [NaN, Number("x")],
	zero: [-0, 0],
	double: [1.5, 3 / 2],
	integer: [7, 3.5 * 2],
	bigint: [123456789012345678901n, BigInt("123456789012345678901")],
	text: [long + names.length, long + calls.get.length * 2.5],
	symbol: [Symbol.for("key"), Symbol.for("key")],
};
for (const [label, [stored, asked]] of Object.entries(keys))
	for (const way of [0, 1]) {
		const map = new Map();
		const set = new Set();
		console.log(
			label,
			calls.set[way](map, stored) === map,
			calls.add[way](set, stored) === set,
			calls.get[way](map, asked),
			calls.has[way](map, asked),
			calls.has[way](set, asked),
			calls.delete[way](map, asked),
			calls.delete[way](set, asked),
			calls.delete[way](set, asked),
			map.size + set.size,
		);
	}

// Objects that only the collection holds, through growth of its table.
const grown = new Map();
const members = new Set();
for (let i = 0; i < 300; i++) {
	calls.set[i & 1](grown, { index: i });
	calls.add[i & 1](members, [i]);
	grown.set(i, { index: -i });
}
let total = 0;
for (const [key] of grown) total += key.index ?? calls.get[key & 1](grown, key).index;
for (const member of members)
	total += calls.has[member[0] & 1](members, member) ? 1 : 1000;
console.log(grown.size, members.size, total);

// A method that stays read while the function that reads it waits.
function* asks(on) {
	return on.get(yield "asked") ?? on.has(yield "again");
}
async function waits(on) {
	return on.has(await "k") && on.set(await "other", 2) === on;
}
for (const make of [receivers.map, receivers.overrides, receivers.ownMethods]) {
	const on = make();
	const asking = asks(on);
	console.log(asking.next().value, asking.next("absent").value, asking.next("k").value);
	console.log(await waits(on), on.size);
}

// The stack ends in one of these calls or in the next one. A collection at every allocation
// would go through all of it each time.
function descends(map, depth) {
	calls.set[depth & 1](map, depth);
	return calls.has[depth & 1](map, depth) ? descends(map, depth + 1) + 1 : 0;
}
if (globalThis.process?.argv[2] !== "shallow") {
	const deep = new Map();
	console.log(outcome(descends, deep, 0), deep.size > 100, deep.has(0), deep.has(-1));
}
console.log("collection-call-receivers PASS");
