// Literals of constants that code only looks something up in: names and keys of every kind, absent
// and inherited ones, and literals that change or go elsewhere.
function unit(name) {
	return {
		year: "years",
		years: "years",
		month: "months",
		day: "days",
		none: null,
		zero: -0,
		half: 0.5,
		not: undefined,
		yes: true,
	}[name];
}
const units = (name) => ({ s: 1000, m: 60000 })[name && name.toLowerCase()] ?? 1;
const days = (month) => [31, null, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month];
function both(one, other) {
	const table = { a: 1, b: 2, c: 3 };
	return `${table[one]} ${table[other]}`;
}
function loop(text) {
	let sum = 0;
	for (const c of text) sum += { a: 1, b: 2, c: 3 }[c] ?? 10;
	return sum;
}
const nested = (key) => ({ a: { x: 1 }, b: { x: 2 } })[key];
function changed(key, value) {
	const table = { a: 1, b: 2 };
	const before = table[key];
	table[key] = value;
	return `${before} ${table[key]} ${Object.keys(table)}`;
}
function called(key) {
	try {
		return typeof { a: 1, b: 2 }[key]();
	} catch (error) {
		return error.constructor.name;
	}
}
const own = (key) => ({ a: 1, b: 2 })[key];
const listed = (key) => ["a", "b", "c", "d", "e"][key];
const show = (value) =>
	typeof value === "function"
		? `function ${value.name}`
		: Object.is(value, -0)
			? "-0"
			: String(value);
const keys = [
	"year",
	"years",
	"month",
	"day",
	"none",
	"zero",
	"half",
	"not",
	"yes",
	"Year",
	"",
];
const odd = [
	0,
	1,
	-1,
	1.5,
	NaN,
	null,
	undefined,
	true,
	7n,
	Symbol.iterator,
	Symbol("x"),
	["day"],
	"0",
	"-1",
	"length",
	"a",
	"toString",
	"constructor",
	"__proto__",
	"1e3",
];
for (let round = 0; round < 3; round++) {
	console.log(keys.map((key) => show(unit(key))).join());
	console.log(
		["S", "m", "x", "", undefined].map(units).join(),
		loop("abcabcx"),
		both("a", "c"),
		both("b", "z"),
	);
	console.log(
		odd
			.map((key) =>
				show(typeof own(key) === "object" && own(key) !== null ? "object" : own(key)),
			)
			.join(),
	);
	console.log(
		odd
			.map((key) =>
				show(
					typeof listed(key) === "object" && listed(key) !== null
						? "object"
						: listed(key),
				),
			)
			.join(),
	);
	console.log([0, 1, 2, 11, 12, -1, 2 ** 32].map(days).join());
}
console.log(
	nested("a") === nested("a"),
	nested("b").x,
	changed("a", 5),
	changed("c", 6),
	changed("a", 7),
);
console.log(called("a"), called("toString"), called("valueOf"), called("zz"));
const text = ["d", "ay"];
console.log(
	unit(text.join("")),
	unit(`${text[0]}ay`),
	unit({ toString: () => "month" }),
	days("2"),
	days("length"),
);
let converted = 0;
const key = {
	toString() {
		converted++;
		return converted % 2 ? "year" : "nothing";
	},
};
console.log(unit(key), unit(key), converted);
for (const wrong of [
	() => unit({ toString: () => ({}), valueOf: () => ({}) }),
	() =>
		unit({
			toString() {
				throw new RangeError("no");
			},
		}),
])
	try {
		wrong();
	} catch (error) {
		console.log(error.constructor.name, error.message.length > 0);
	}

// No other code sees a literal that is read more than once.
const pair = (one, other) => {
	const table = { ["__proto__"]: 1, a: 2, b: 3 };
	return [table[one], table[other]];
};
const elements = (one, other) => {
	const table = [1, 2, 3, 4];
	return [table[one] === Array.prototype, table[other]];
};
const accessed = [];
const spy = new Proxy(Object.prototype, {
	get(target, name, receiver) {
		accessed.push(receiver);
		receiver.a = accessed.length;
		return receiver;
	},
});
function behind(one, other) {
	const table = { __proto__: spy, a: 0, b: 0 };
	return [table[one], table[other], table.a];
}
function placed(one, other) {
	const table = { a: 0, b: 0 };
	Object.setPrototypeOf(table, spy);
	return [table[one], table[other], table.a];
}
function receiver(one, other) {
	const table = { a: 0, b: 0 };
	return [table[one](), table[other]()];
}
console.log(pair("__proto__", "a"), pair("__proto__", "__proto__"));
console.log(both("__proto__", "__proto__"), elements("__proto__", 3));
for (const see of [behind, placed]) {
	const [one, other, last] = see("x", "y");
	console.log(one === other, one === accessed.at(-1), last, accessed.length);
}
const [one, other] = receiver("valueOf", "valueOf");
console.log(one === other, receiver("toString", "toLocaleString"));
