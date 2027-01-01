const show = (value) => {
	if (Object.is(value, -0)) return "-0";
	if (typeof value === "bigint") return `${value}n`;
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "function") return "function";
	if (typeof value === "object" && value !== null) return "object";
	return String(value);
};
const attempt = (run) => {
	try {
		return show(run());
	} catch (error) {
		return error.name;
	}
};

let conversions = 0;
const counting = {
	valueOf() {
		conversions++;
		return 5;
	},
};
const values = [
	0,
	-0,
	1,
	5,
	1.5,
	NaN,
	Infinity,
	2147483647,
	-2147483648,
	"",
	"5",
	"a",
	0n,
	5n,
	true,
	false,
	null,
	undefined,
	Symbol("s"),
	counting,
	[],
	() => 1,
];

// The unread subtraction has to run wherever the test doesn't rule out code in it.
const unread = {
	number(x) {
		if (typeof x === "number") x - 1;
	},
	notNumber(x) {
		if (typeof x !== "number") x - 1;
	},
	object(x) {
		if (typeof x === "object") x - 1;
	},
	notObject(x) {
		if (typeof x !== "object") x - 1;
	},
	nullish(x) {
		if (x == null) x - 1;
	},
	notNullish(x) {
		if (x != null) x - 1;
	},
	falsy(x) {
		if (!x) x - 1;
	},
	falsyObject(x) {
		if (!x && typeof x === "object") x - 1;
	},
	truthy(x) {
		if (x) x - 1;
	},
	looselyFive(x) {
		if (x == 5) x - 1;
	},
	strictlyFive(x) {
		if (x === 5) x - 1;
	},
	notStrictlyFive(x) {
		if (x !== 5) x - 1;
	},
	joined(x) {
		if (typeof x === "number") conversions += 0;
		x - 1;
	},
	either(x) {
		if (typeof x === "number" || x === counting) x - 1;
	},
	replaced(x) {
		for (let again = true; again && typeof x !== "number"; again = false) {
			x = counting;
			x - 1;
		}
	},
	handled(x) {
		try {
			if (typeof x !== "object") throw x;
			null.missing;
		} catch {
			x - 1;
		}
	},
};
for (const [name, run] of Object.entries(unread)) {
	conversions = 0;
	const errors = values.map((value) => attempt(() => run(value)));
	console.log(name, conversions, errors.filter((error) => error !== "undefined").length);
}

// What computes with a value that is a Number only here gets it as any other value is kept.
const computed = {
	add: (x, y) => (typeof x === "number" && typeof y === "number" ? x + y : "no"),
	subtract: (x, y) => (typeof x === "number" && typeof y === "number" ? x - y : "no"),
	multiply: (x, y) => (typeof x === "number" && typeof y === "number" ? x * y : "no"),
	divide: (x, y) => (typeof x === "number" && typeof y === "number" ? x / y : "no"),
	remainder: (x, y) => (typeof x === "number" && typeof y === "number" ? x % y : "no"),
	less: (x, y) => (typeof x === "number" && typeof y === "number" ? x < y : "no"),
	notLess: (x, y) => (typeof x === "number" && typeof y === "number" ? !(x < y) : "no"),
	equal: (x, y) => (typeof x === "number" && typeof y === "number" ? x == y : "no"),
	same: (x, y) => (typeof x === "number" && typeof y === "number" ? x === y : "no"),
	shifted: (x, y) => (typeof x === "number" && typeof y === "number" ? x >>> y : "no"),
	either: (x, y) => (typeof x === "number" && typeof y === "number" ? x | y : "no"),
};
for (const [name, run] of Object.entries(computed))
	console.log(
		name,
		values.map((x) => values.map((y) => attempt(() => run(x, y))).join()).join(";"),
	);

const single = {
	negated(x) {
		return typeof x === "number" ? -x : -1;
	},
	againstFive(x) {
		if (typeof x !== "number") return "no";
		return [x < 5, x >= 5, !(x < 5), x === 5, x !== 5, 5 > x].join("");
	},
	increased(x) {
		if (typeof x === "string") return x;
		const before = x++;
		return [before, x].map(show).join("");
	},
	numberIncreased(x) {
		if (typeof x !== "number") return "no";
		const before = x++;
		return [before, x].map(show).join("");
	},
	truthy(x) {
		if (typeof x === "number") return x ? "yes" : "no";
		if (typeof x === "string") return x ? "text" : "empty";
		return x ? "other" : "none";
	},
	text(x) {
		return typeof x === "number" || typeof x === "string" ? `<${x}>` : "no";
	},
	numberText(x) {
		return typeof x === "number" ? `<${x}>` : "no";
	},
	converted(x) {
		return typeof x === "number" ? +x : "no";
	},
	largest(x) {
		return typeof x === "number" ? Math.max(x, 3) + Math.floor(x) : "no";
	},
	classified(x) {
		if (typeof x === "object") return x === null ? "null" : "object";
		if (typeof x === "function") return x === null ? "null" : "function";
		return x === null ? "null" : typeof x;
	},
	falsyKinds(x) {
		if (x) return "truthy";
		return [x === 0, x === "", x === 0n, x === null, x === undefined, x === false].join();
	},
	looselyFive(x) {
		return x == 5 ? typeof x : "no";
	},
	element(x) {
		return typeof x === "number" ? ["a", "b"][x] : "no";
	},
	integer(x) {
		return Number.isInteger(x) ? x + 1 : typeof x;
	},
};
for (const [name, run] of Object.entries(single))
	console.log(name, values.map((value) => attempt(() => run(value))).join());

// Several closures share the count, so it is kept as any value is, also past an int32.
function counted(start) {
	let count = +start;
	const steps = [
		() => ++count,
		() => count--,
		() => (count = -count),
		() => (count *= 2),
		() => count < 2147483647,
		() => count === -2147483648,
		() => count - 2147483647,
		() => (count += 1),
	];
	return [...steps, ...steps].map((step) => show(step())).join("");
}
for (const value of [...values, 1073741824, -1073741824])
	console.log(attempt(() => counted(value)));

// A variable that only takes Numbers keeps them unboxed, also those from a boxed parameter.
function lastNumber(list) {
	let last = 0.5;
	let sum = 0;
	for (const value of list) {
		if (typeof value === "number") last = value;
		sum = sum * 0.5 + last;
	}
	return `${show(last)} ${sum}`;
}
console.log(lastNumber(values), lastNumber([1, "2", 3, counting]), lastNumber([-0]));

function* suspended(x) {
	if (typeof x === "number") {
		const sent = yield x + 1;
		x = typeof sent === "number" ? sent + x : sent;
		yield x;
	}
	return typeof x === "string" ? x + 1 : x;
}
for (const [start, sent] of [
	[1, 2],
	[1.5, "a"],
	["a", 1],
	[2147483647, 1],
	[NaN, counting],
]) {
	const steps = suspended(start);
	const seen = [steps.next(), steps.next(sent), steps.next()];
	console.log(seen.map(({ value, done }) => `${show(value)}${done}`).join());
}

// The caller of `sumOf` passes it Numbers, which a suspension or a search among cases that comes
// between the test and the call may not take back.
function sumOf(x, y) {
	return x + y;
}
function* kept(x, whole) {
	const half = whole / 2;
	const known = whole > 1 ? half : undefined;
	if (typeof x !== "number") return yield show(x);
	yield half;
	yield sumOf(x + 1 + 1, half);
	if (known === undefined) return "small";
	yield 0;
	yield sumOf(known + 1, x);
	for (let i = 0; i < 2; i++) yield sumOf(-(x + i), known);
	return known;
}
for (const value of values) console.log([...kept(value, 3)].map(show).join());
console.log([...kept(1.5, 1)].join(), [...kept(-0, 2.5)].map(show).join());

// Until the test this may be undefined, so it is kept as any value is, and an integer then has
// other bits than the double that is taken back.
function* perhaps(isKnown, more) {
	let known;
	if (isKnown) known = 3;
	if (more) yield "more";
	if (known === undefined) return "unknown";
	yield "known";
	yield known;
	yield known / 2;
}
for (const isKnown of [true, false])
	console.log([...perhaps(isKnown, true)].join(), [...perhaps(isKnown, false)].join());

async function awaited(x, wait) {
	const isNumber = typeof x === "number";
	await wait;
	if (!isNumber) return show(x);
	let sum = sumOf(x + 1 + 1, 4);
	await wait;
	if (typeof x !== "number") return "changed";
	await wait;
	for (let i = 0; i < 2; i++) {
		sum = sumOf(-(x + i), sum);
		await wait;
	}
	try {
		await Promise.reject(x);
	} catch (error) {
		return sumOf(x + 1 + 1, sum) + (error === x ? 1 : 0);
	}
}

function chosen(box) {
	const x = box.value;
	let result = 0;
	if (x === 1) result = x + 1;
	else if (x === 5) result = sumOf(-(x + 1), 4);
	else if (x === 2147483647) result = x + 1;
	else if (x === -2147483648) return `least ${x}`;
	return sumOf(result, 4);
}
console.log(values.map((value) => chosen({ value })).join());

const view = new Uint8Array([1, 2, 3]);
function summed(limit) {
	let sum = "";
	for (let i = 0; ; i++) {
		if (!(i < limit)) break;
		sum += view[i];
	}
	return sum;
}
console.log(summed(3), summed(5), summed(NaN), summed("2"), summed(undefined));

function passed() {
	if (!(arguments.length < 2)) return arguments[1];
	return arguments[1] === undefined ? "missing" : arguments[1];
}
console.log(passed(), passed(1), passed(1, 2), passed(1, 2, 3));

const saw = [];
class Base {
	constructor(returned) {
		saw.push(this == null ? "none" : typeof this);
		this.name = "base";
		return returned;
	}
	static make() {
		return this == null ? "none" : typeof this;
	}
	own() {
		return this == null ? "none" : typeof this;
	}
}
class Derived extends Base {
	constructor(early, returned) {
		if (early) saw.push(typeof this);
		super(returned);
		saw.push(this.name === undefined ? "replaced" : this.name);
	}
}
const { make } = Base;
const { own } = Base.prototype;
console.log(
	new Base().name,
	new Base(counting) === counting,
	new Base(1).name,
	new Derived(false).name,
	new Derived(false, {}).name,
	attempt(() => new Derived(true)),
	attempt(() => Base()),
	make(),
	own(),
	own.call(1),
	Base.make(),
	saw.join(),
);

function stored(x, observe) {
	const point = { a: 1, b: x };
	point.a = x;
	const before = point.a;
	observe(point);
	point.a;
	return [before, point.a].map(show).join("");
}
let reads = 0;
const observed = stored(5, (point) =>
	Object.defineProperty(point, "a", {
		get() {
			reads++;
			return "read";
		},
	}),
);
console.log(
	observed,
	reads,
	stored(counting, () => {}),
);

function measured(text, width) {
	if (typeof width === "number") return { width: width + 1, label: text };
	return { width: 0, label: "none" };
}
function widened(text, width) {
	const box = measured(text, width);
	return box.width + 1;
}
console.log(values.map((value) => widened("a", value)).join(), measured("c", 3).label);

for (const value of values) console.log(show(value), show(await awaited(value, null)));
