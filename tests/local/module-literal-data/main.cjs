/* Literals large enough for a module body to prepare, in the forms that a recipe could get wrong. */
const seen = new Map();
function describe(value) {
	if (Object.is(value, -0)) return "-0";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "function") return `function ${value.name}`;
	if (typeof value !== "object" || value === null) return String(value);
	if (seen.has(value)) return `#${seen.get(value)}`;
	seen.set(value, seen.size);
	const prototype = Object.getPrototypeOf(value);
	const kind =
		prototype === Object.prototype
			? ""
			: prototype === Array.prototype
				? "array"
				: "other";
	const fields = Reflect.ownKeys(value).map((key) => {
		const { writable, enumerable, configurable, ...found } =
			Object.getOwnPropertyDescriptor(value, key);
		const flags = [writable, enumerable, configurable].map(Number).join("");
		return `${String(key)}:${flags}:${describe("value" in found ? found.value : found.get)}`;
	});
	return `${kind}{${fields.join(",")}}`;
}
function print(name, value) {
	seen.clear();
	console.log(name, describe(value));
}

const numbers = [
	0,
	-0,
	1,
	-1,
	0.5,
	-0.5,
	NaN,
	Infinity,
	-Infinity,
	2147483647,
	-2147483648,
	2147483648,
	-2147483649,
	4294967295,
	4294967296,
	9007199254740991,
	-9007199254740992,
	1e300,
	-1e-300,
	5e-324,
	1.7976931348623157e308,
	0.1,
	255,
	256,
	65535,
	65536,
];
print("numbers", numbers);

const texts = [
	null,
	undefined,
	true,
	false,
	"",
	"a",
	'with "quotes" and \\ and \n and \0',
	"é",
	"日本語",
	"😀",
	"\ud800",
	"a".repeat(300),
	void 0,
	10n,
	2n ** 70n,
	`template`,
	"x" + "y",
	1 + 2,
	[],
	{},
	[[]],
	{ nested: { deeper: [1, { deepest: true }] } },
	"last",
	1,
	2,
	3,
];
print("texts", texts);

const holes = [
	1,
	,
	3,
	,
	,
	6,
	7,
	8,
	9,
	10,
	11,
	12,
	13,
	14,
	15,
	16,
	17,
	18,
	19,
	20,
	21,
	22,
	23,
	,
	25,
	,
];
print("holes", holes);
console.log(1 in holes, holes.length);

const base = { inherited: 1 };
const withPrototype = {
	a: 1,
	b: 2,
	c: 3,
	d: 4,
	e: 5,
	f: 6,
	g: 7,
	h: 8,
	i: 9,
	j: 10,
	k: 11,
	l: 12,
	__proto__: base,
	m: 13,
	n: 14,
	o: 15,
	p: 16,
	q: 17,
	r: 18,
	s: 19,
	t: 20,
	u: 21,
	v: 22,
	w: 23,
	x: 24,
	y: 25,
};
console.log(
	Object.getPrototypeOf(withPrototype) === base,
	Object.keys(withPrototype).length,
);
const computedPrototype = {
	a: 1,
	b: 2,
	c: 3,
	d: 4,
	e: 5,
	f: 6,
	g: 7,
	h: 8,
	i: 9,
	j: 10,
	k: 11,
	l: 12,
	["__proto__"]: 7,
	m: 13,
	n: 14,
	o: 15,
	p: 16,
	q: 17,
	r: 18,
	s: 19,
	t: 20,
	u: 21,
	v: 22,
	w: 23,
	x: 24,
	y: 25,
};
print("own __proto__", computedPrototype);

const keys = {
	b: 1,
	2: "two",
	a: 2,
	1: "one",
	0: "zero",
	"-1": "negative",
	1.5: "fraction",
	"01": "lead",
	4294967294: "last index",
	4294967295: "no index",
	"": "empty",
	constructor: 3,
	length: 7,
	é: 10,
	"\0": 11,
	"a.b": 12,
	a: "repeated",
	c: 3,
	d: 4,
	e: 5,
	f: 6,
	g: 7,
	h: 8,
	i: 9,
	j: 10,
};
print("keys", keys);

const child = { c: 1 };
const shares = [
	child,
	child,
	{ inner: child },
	1,
	2,
	3,
	4,
	5,
	6,
	7,
	8,
	9,
	10,
	11,
	12,
	13,
	14,
	15,
	16,
	17,
	18,
	19,
	20,
	21,
	22,
	23,
	24,
];
print("a child shared inside a literal", shares);
console.log(shares[0] === child, shares[2].inner === child);

const published = [1, 2];
const holdsPublished = [
	published,
	published,
	1,
	2,
	3,
	4,
	5,
	6,
	7,
	8,
	9,
	10,
	11,
	12,
	13,
	14,
	15,
	16,
	17,
	18,
	19,
	20,
	21,
	22,
	23,
	24,
	25,
	26,
];
exports.published = published;
published.push(3);
print("a child that others change", holdsPublished);
console.log(exports.published === holdsPublished[1]);

const changed = { m: 1 };
changed.m = 2;
changed.extra = Object.freeze({ f: 1 });
const holdsChanged = [
	changed,
	changed.extra,
	1,
	2,
	3,
	4,
	5,
	6,
	7,
	8,
	9,
	10,
	11,
	12,
	13,
	14,
	15,
	16,
	17,
	18,
	19,
	20,
	21,
	22,
	23,
	24,
	25,
	26,
];
print("a child changed before it is held", holdsChanged);
console.log(Object.isFrozen(holdsChanged[1]));

const rounds = [];
for (let round = 0; round < 3; round++)
	rounds.push({
		list: [1, 2, 3, { z: 1 }],
		b: 2,
		c: 3,
		d: 4,
		e: 5,
		f: 6,
		g: 7,
		h: 8,
		i: 9,
		j: 10,
		k: 11,
		l: 12,
		m: 13,
		n: 14,
		o: 15,
		p: 16,
		q: 17,
		r: 18,
		s: 19,
		t: 20,
		u: 21,
		v: 22,
		w: 23,
		x: 24,
	});
rounds[0].list.push("added");
rounds[1].list[3].z = 2;
print("each round makes its own", rounds);

const table = {
	a: 1,
	b: 2,
	c: 3,
	d: 4,
	e: 5,
	f: 6,
	g: 7,
	h: 8,
	i: 9,
	j: 10,
	k: 11,
	l: 12,
	m: 13,
	n: 14,
	o: 15,
	p: 16,
	q: 17,
	r: 18,
	s: 19,
	t: 20,
	u: 21,
	v: 22,
	read: () => table.a,
	Kind: class Kind {},
	big: 5n,
	key: Symbol.for("shared"),
};
table.self = table;
print("functions and a cycle", table);
console.log(table.read(), table.key === Symbol.for("shared"));

try {
	const never = {
		a: 1,
		b: 2,
		c: 3,
		d: 4,
		e: 5,
		f: 6,
		g: 7,
		h: 8,
		i: 9,
		j: 10,
		k: 11,
		l: 12,
		m: 13,
		n: 14,
		o: 15,
		p: 16,
		q: 17,
		r: 18,
		s: 19,
		t: 20,
		u: 21,
		v: 22,
		w: 23,
		x: 24,
		y: null.z,
	};
	print("never", never);
} catch (error) {
	console.log(error.name);
}
