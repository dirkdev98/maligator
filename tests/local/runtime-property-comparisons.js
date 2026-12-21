function collect() {
	const gc = globalThis.__mal_collect_garbage ?? globalThis.gc;
	gc();
}

function strictChecks(value) {
	return [
		value === null,
		undefined !== value,
		value === false,
		value !== "é",
		"λ" === value,
	];
}

function looseChecks(value) {
	return [value == null, undefined != value];
}

function compare(left, right) {
	return [
		left === right,
		left !== right,
		left == right,
		left < right,
		left <= right,
		left > right,
		left >= right,
	];
}

function arithmetic(left, right) {
	return [left + right, left * right, Object.is(left * right, -0)];
}

function read(receiver, key) {
	return receiver[key];
}

function ownGetter(receiver) {
	return receiver.current;
}

function namedGetterChanges() {
	function receiver() {}
	function alternate() {}
	let calls = 0;
	Object.defineProperty(receiver, "current", {
		configurable: true,
		get() {
			collect();
			return this === receiver ? ++calls : "wrong receiver";
		},
	});
	Object.defineProperty(alternate, "current", {
		get() {
			collect();
			return this === alternate ? "alternate" : "wrong receiver";
		},
	});
	const values = [ownGetter(receiver), ownGetter(receiver), ownGetter(alternate)];
	Object.defineProperty(receiver, "current", { configurable: true, value: "data" });
	values.push(ownGetter(receiver));
	Object.defineProperty(receiver, "current", {
		get() {
			throw new RangeError("getter replaced");
		},
	});
	try {
		values.push(ownGetter(receiver));
	} catch (error) {
		values.push(error.name, error.message);
	}
	return values;
}

function stringIndexMisses() {
	const log = [];
	const key = {
		toString() {
			log.push("key");
			collect();
			return "4";
		},
	};
	Object.defineProperty(String.prototype, "4", {
		configurable: true,
		get() {
			collect();
			return `index on ${this}`;
		},
	});
	Object.defineProperty(String.prototype, "-1", {
		configurable: true,
		value: "negative",
	});
	try {
		return [
			read("abcdefghijkl", 4),
			read("abc", 4),
			read("abc", -1),
			read("abc", key),
			log,
		];
	} finally {
		delete String.prototype[4];
		delete String.prototype[-1];
	}
}

function compareWithCoercion() {
	const log = [];
	const left = {
		valueOf() {
			log.push("left valueOf");
			collect();
			return {};
		},
		toString() {
			log.push("left toString");
			collect();
			return "9";
		},
	};
	const right = {
		valueOf() {
			log.push("right valueOf");
			collect();
			return 10;
		},
	};
	return [left + right, left < right, left == 9, left === "é", log];
}

const input = [
	null,
	undefined,
	false,
	1,
	NaN,
	-0,
	3.25,
	2n,
	Symbol("x"),
	"",
	"λ",
	"élan".slice(0, 1),
];
const rope = "a".repeat(150) + "α😀" + "z".repeat(150);
const slice = rope.slice(140, 180);
console.log(
	JSON.stringify({
		"strict literal equality keeps null, undefined, booleans and UTF-16 units distinct":
			input.map(strictChecks),
		"a loose comparison with a nullish literal invokes no object conversion": [
			input.map(looseChecks),
			looseChecks({
				valueOf() {
					throw new Error("unexpected conversion");
				},
			}),
		],
		"generic comparison keeps NaN unordered, signed zeros equal and BigInt distinct": [
			compare(NaN, NaN),
			compare(-0, 0),
			compare(1, 1.25),
			compare(2147483648, 2147483648n),
			compare("λ", "é"),
		],
		"generic arithmetic preserves overflow, BigInt results and negative zero": [
			arithmetic(2147483647, 2),
			arithmetic(4n, 5n).map(String),
			arithmetic(0, -1),
		],
		"generic concatenation and comparison preserve conversion order":
			compareWithCoercion(),
		"string index reads return own UTF-16 code units from flat strings, ropes and slices":
			[
				read("hello", 1),
				read(rope, 150),
				read(rope, 151).charCodeAt(0),
				read(slice, 12).charCodeAt(0),
				read("abc", -0),
			],
		"string index misses preserve inherited properties and key conversion":
			stringIndexMisses(),
		"named getter reads use the current accessor and preserve its receiver and exception":
			namedGetterChanges(),
	}),
);
