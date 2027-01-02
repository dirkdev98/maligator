// Reads `length` of everything that can come to a place, where the code around the read
// suggests a string and where nothing does.
class Text {
	constructor(input) {
		this.input = input;
	}
	size() {
		return this.input.length;
	}
	first() {
		return this.input.charCodeAt(0);
	}
}
const reads = {
	unknown: (value) => value.length,
	compared: (value) => (value.length > 2 ? "long" : "short"),
	beforeText: (value) => `${value.length}${value.charAt(0)}`,
	ofTextField: (value) => new Text(value).size(),
	untilLength(value) {
		if (value.length === 0) return "none";
		for (let at = 0; at < Math.min(value.length, 9); at++)
			if (value.length === at + 1) return at;
		return "more";
	},
	fromEnd(value) {
		let turns = 0;
		for (let at = value.length - 1; at >= 0; at--)
			if (value[at] !== undefined || ++turns > 5) return at;
		return turns;
	},
};
function argumentsOf() {
	return arguments;
}
class Derived extends Array {}
const values = {
	empty: "",
	unit: "a",
	wide: "é€".repeat(9),
	joined: "x".repeat(300) + String(300),
	noElements: [],
	holey: [1, , 3],
	unallocated: new Array(5),
	pastInt32: new Array(2147483648),
	longest: new Array(4294967295),
	derived: Derived.of(1, 2, 3),
	bytes: new Uint8Array(3),
	doubles: new Float64Array(0),
	buffer: Buffer.from("four"),
	field: { length: 7 },
	textField: { length: "9" },
	fraction: { length: 2.5 },
	bigintField: { length: 4n },
	getter: {
		get length() {
			return 11;
		},
	},
	inherited: Object.create([1, 2]),
	callable: (a, b) => [a, b],
	boxedString: new String("boxed"),
	argumentsObject: argumentsOf(1, 2),
	proxy: new Proxy([1, 2, 3, 4], {}),
	symbol: Symbol.iterator,
	number: 12,
	bigint: 1n,
	boolean: true,
	null: null,
	undefined,
};
const attempt = (read, value) => {
	try {
		const result = read(value);
		return `${typeof result} ${String(result)}`;
	} catch (error) {
		return error.name;
	}
};
// The first round finds a site that has seen nothing yet.
for (let round = 0; round < 3; round++)
	for (const [name, value] of Object.entries(values))
		console.log(name, ...Object.values(reads).map((read) => attempt(read, value)));

/** Reads variables that have no value yet, and again once they have one. */
function readsEarly(value) {
	const plain = () => list.length;
	const asText = () => text.length + text.charCodeAt(0);
	console.log(attempt(plain), attempt(asText));
	const list = value;
	const text = value;
	console.log(attempt(plain), attempt(asText));
}
readsEarly("text");
readsEarly([1, 2]);
readsEarly(new Uint8Array(3));
