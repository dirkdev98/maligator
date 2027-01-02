const log = [];
const say = (value) => (log.push(value), value);
const show = (key) => (typeof key === "symbol" ? key.toString() : JSON.stringify(key));

function describe(object) {
	const keys = Reflect.ownKeys(object);
	// The first and last fields of a wide object say enough.
	if (keys.length > 30) keys.splice(3, keys.length - 25, `${keys.length} in all`);
	const fields = keys.map((key) => {
		const field = Object.getOwnPropertyDescriptor(object, key);
		if (field === undefined) return key;
		const flags = [field.writable, field.enumerable, field.configurable];
		const value =
			"value" in field
				? typeof field.value === "function"
					? "function"
					: JSON.stringify(field.value)
				: "accessor";
		return `${show(key)}=${value}/${flags.map(Number).join("")}`;
	});
	const parent = Object.getPrototypeOf(object);
	const kind = parent === Object.prototype ? "" : parent === null ? " null" : " other";
	return `{${fields.join(" ")}}${kind}${Object.isExtensible(object) ? "" : " closed"}`;
}

/** Runs one literal for every source a few times, so that it meets shapes it knows and new ones. */
function run(name, make, sources) {
	const lines = new Set();
	for (const source of sources)
		for (let turn = 0; turn < 4; turn++) {
			log.length = 0;
			let result;
			try {
				result = describe(make(source, turn));
			} catch (error) {
				result = `${error.name}: ${error.message}`;
			}
			lines.add(`${result}${log.length === 0 ? "" : ` after ${log.join(",")}`}`);
		}
	console.log(`${name}\n\t${[...lines].join("\n\t")}`);
}

const symbol = Symbol("key");
const hidden = Object.defineProperty({ shown: 1 }, "a", { value: 2 });
class WithPrivate {
	#secret = 1;
	open = 2;
	static has(object) {
		return #secret in object;
	}
}
const deleted = { a: 1, b: 2, c: 3 };
delete deleted.b;
const wide = (count) =>
	Object.fromEntries(Array.from({ length: count }, (_, at) => [`w${at}`, at]));
const withGetters = () => ({
	get first() {
		say("first");
		return this === undefined ? "lost" : Object.keys(this).length;
	},
	middle: "middle",
	get last() {
		return say("last");
	},
});
const proxied = new Proxy(
	{ x: 1, a: 2 },
	{
		ownKeys: (target) => (say("keys"), Reflect.ownKeys(target)),
		getOwnPropertyDescriptor: (target, key) => (
			say(`own ${key}`),
			Reflect.getOwnPropertyDescriptor(target, key)
		),
		get: (target, key) => (say(`get ${key}`), target[key]),
	},
);
const counted = function named() {};
counted.a = "own";

const sources = [
	{},
	{ x: 1 },
	{ x: 1, y: 2 },
	{ a: 0, x: 1 },
	{ x: 1, b: 0, a: 0 },
	{ z: 0, 7: "seven", a: 1, 3: "three" },
	{ [symbol]: "symbol", x: 1 },
	hidden,
	new WithPrivate(),
	deleted,
	Object.freeze({ x: 1, a: 2 }),
	Object.seal({ x: 1, a: 2 }),
	Object.create({ inherited: 1 }, { own: { value: 1, enumerable: true } }),
	Object.assign(Object.create(null), { x: 1 }),
	JSON.parse('{ "__proto__": 5, "x": 1 }'),
	wide(12),
	wide(63),
	wide(64),
	wide(90),
	withGetters(),
	proxied,
	["zero", , "two"],
	"text",
	null,
	undefined,
	5,
	counted,
	new Date(0),
	(function () {
		return arguments;
	})(1, 2),
];

run("one more", (o, i) => ({ ...o, a: i }), sources);
run("several", (o, i) => ({ ...o, a: i, b: i + 1, c: `${i}`, d: [i] }), sources);
run("indices", (o, i) => ({ ...o, b: i, 5: "five", a: 1, 0: "zero" }), sources);
run("twice", (o) => ({ ...o, a: say(1), b: 2, a: say(3), b: 4 }), sources);
run("prototype", (o) => ({ ...o, a: 1, __proto__: null, b: 2 }), sources);
run("own prototype", (o) => ({ ...o, a: 1, ["__proto__"]: 3, b: 2 }), sources);
run(
	"accessor",
	(o) => ({
		...o,
		a: 1,
		get b() {
			return 2;
		},
		a: 3,
	}),
	sources,
);
run("another spread", (o) => ({ ...o, a: 1, ...{ a: 2, q: 3 }, b: 4 }), sources);
run("computed", (o, i) => ({ ...o, a: 1, [`k${i}`]: 2, [symbol]: 3, b: 4 }), sources);
run(
	"nested",
	(o, i) => ({ ...o, a: { ...o, i }, b: () => i, c: { d: [o === null] } }),
	sources,
);
run("inner", (o, i) => ({ ...{ ...o, a: i }, b: i, a: "last" }), sources);
run("many", (o) => ({ ...o, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 10, k: 11, l: 12, m: 13, n: 14, p: 15, q: 16, r: 17, s: 18 }), sources); // prettier-ignore
run("method", (o) => ({ ...o, a: 1, m() { return super.valueOf; }, b: 2 }), sources); // prettier-ignore
run(
	"protected",
	(o, i) => {
		try {
			return { ...o, a: i, b: i === 1 ? say(null).x : i };
		} catch {
			return { ...o, caught: true };
		}
	},
	sources,
);

const order = (o) => {
	let seen = "before";
	let count = 1;
	const from = {
		...o,
		get changes() {
			seen = "changed";
			count += 1;
			return 0;
		},
	};
	// The spread at the start copies the value of the getter, so the last one is put back.
	Object.defineProperty(from, "changes", {
		get() {
			seen = "changed";
			count += 1;
			return seen;
		},
		enumerable: true,
	});
	return { ...from, seen, count, next: count + 1, tail: "constant" };
};
run("values after getters", order, [{ x: 1 }, { x: 1, y: 2 }]);

const later = (o) => ({ ...o, a: (o.x = 9), b: o.x, c: (o.added = 1), d: 4 });
for (let turn = 0; turn < 5; turn++) console.log(describe(later({ x: turn })));

const growing = {
	get x() {
		growing.y = 1;
		return 1;
	},
};
for (let turn = 0; turn < 3; turn++) console.log(describe({ ...growing, a: turn }));

const numbers = { valueOf: () => (say("converted"), 2) };
run("conversions", (o, i) => ({ ...o, a: 1, b: numbers + i, c: i * 2, d: -numbers }), [
	{ x: 1 },
	withGetters(),
]);

const arithmetic = (o, x) => ({ ...o, a: x - 1, b: x * 2, c: -x, d: x % 5, e: `${x}` });
for (const x of [7, numbers, "4", 1n, symbol])
	run(`computed with ${typeof x}`, (o) => arithmetic(o, x), [{ x: 1 }, withGetters()]);

function throwing() {
	return {
		x: 1,
		get broken() {
			throw new Error("broken");
		},
	};
}
function copyOf(o, i) {
	return { ...o, a: i, b: i + 1 };
}
for (let turn = 0; turn < 3; turn++) {
	copyOf({ x: 1 }, turn);
	try {
		copyOf(throwing(), turn);
	} catch (error) {
		const names = error.stack.split("\n").slice(0, 3);
		console.log(names.map((line) => line.trim().split(" (")[0]).join(" | "));
	}
}

const shared = { list: [1] };
const kept = Array.from({ length: 6 }, (_, i) => ({ ...shared, own: [i], i }));
kept[2].list.push(2);
kept[3].list = "replaced";
kept[4].later = 1;
delete kept[5].own;
console.log(JSON.stringify(kept), kept[0].list === kept[1].list, JSON.stringify(shared));
console.log(WithPrivate.has({ ...new WithPrivate(), a: 1 }));

// More shapes than one literal remembers, twice.
const shapes = Array.from({ length: 50 }, (_, at) => ({ [`s${at}`]: at, a: at }));
let sum = 0;
for (const o of [...shapes, ...shapes]) {
	const copy = { ...o, a: sum, b: 1 };
	sum += copy.a - sum + copy.b + Object.keys(copy).length;
}
console.log(sum);

// Two literals that meet the same shapes in turn each have names of their own.
const alternating = [
	(o, i) => ({ ...o, a: i, left: [i] }),
	(o, i) => ({ ...o, right: [i], b: i, a: -i }),
];
const met = new Set();
for (let turn = 0; turn < 4; turn++)
	for (const source of sources)
		for (const make of alternating) {
			const copy = make(source, turn);
			met.add(describe(copy));
			if (copy.left?.[0] === turn || copy.right?.[0] === turn) continue;
			console.log("lost", turn);
		}
console.log([...met].join("\n"));

let last;
for (let i = 0; i < 600; i++)
	last = { ...shared, value: i, next: i + 1, previous: [last?.value] };
console.log(JSON.stringify(last));

function* steps(o) {
	return { ...o, a: 1, b: yield "one", c: 3, d: yield "two" };
}
for (let turn = 0; turn < 3; turn++) {
	const running = steps({ x: turn, c: 0 });
	console.log(
		running.next().value,
		running.next(5).value,
		describe(running.next(6).value),
	);
}
const waiting = async (o, i) => ({ ...o, a: i, b: await i, c: i + 1, d: await null });
for (let turn = 0; turn < 3; turn++)
	console.log(describe(await waiting({ x: 1, c: 0 }, turn)));

Object.defineProperty(Object.prototype, "a", {
	set() {
		console.log("a setter ran");
	},
	configurable: true,
});
for (let turn = 0; turn < 3; turn++)
	console.log(Object.keys({ ...shared, a: turn, z: 1 }).join());
delete Object.prototype.a;
