function numberSuffix(prefix, count) {
	let out = "";
	for (let index = 0; index < count; index++) out += prefix + index * 0.5;
	return out;
}

function numberPrefix(suffix, values) {
	const parts = [];
	for (const value of values) parts.push(value * 1 + suffix);
	return parts.join("|");
}

function flags(label, values) {
	const parts = [];
	for (const value of values) parts.push(label + (value > 1));
	return parts.join(",");
}

function nullish(label, values) {
	const parts = [];
	for (const value of values) parts.push(label + (value > 1 ? null : undefined));
	return parts.join(",");
}

console.log(numberSuffix("x", 6));
console.log(
	numberPrefix(":n", [0, -0, 1.5, -2, 1e21, 1e-7, 2 ** 53, NaN, Infinity, -Infinity]),
);
for (const value of [-2147483648, 7654321, -999, 12]) {
	console.log("é" + value, value + "abcdefghijklmnoéq");
}
function between(head, number, tail) {
	if (typeof head !== "string" || typeof number !== "number" || typeof tail !== "string")
		throw new TypeError("expected a number between strings");
	return head + (number + tail);
}

for (const n of [-2147483648, -0, 42, 1e21, Infinity, NaN]) {
	console.log(between("id:", n, "/"));
	console.log(between("id:", n, "/".repeat(60)));
	console.log(between("é", n, "界\ud800"));
}

console.log(flags("b=", [0, 2, 1, 3]));
console.log(nullish("v=", [0, 2]));
console.log(numberSuffix("", 3).length);

for (const unit of ["é", "雪"]) {
	const pieces = [];
	let value = "";
	for (let length = 1; length <= 35; length++) {
		value += unit;
		if (length >= 15) pieces.push(value);
	}
	collectGarbage();
	console.log(pieces.join("|"));
}

// No short period, so a unit that lands in the wrong place shows.
const distinctText = Array.from(
	{ length: 120 },
	(_, index) => index.toString(36) + "-",
).join("");

function chainedText(text, separator) {
	let out = text;
	out += separator;
	out += text;
	return out;
}

function textOfLength(length) {
	const text = distinctText.slice(7, 7 + length);
	return [
		text + "|",
		"|" + text,
		`${text}/${text}`,
		text + length,
		length + text,
		chainedText(text, "+"),
		JSON.stringify({ text }),
	];
}

for (let length = 0; length <= 70; length++) console.log(textOfLength(length).join("\n"));
for (let length = 222; length <= 242; length++)
	console.log(textOfLength(length).join("\n"));

// Each part fits the cell of a short string or just doesn't, and so does what they make together.
for (let left = 0; left <= 17; left++) {
	for (let right = 0; right <= 17; right++) {
		const head = distinctText.slice(0, left);
		const tail = distinctText.slice(40, 40 + right);
		console.log(head + tail, `${head}${right}${tail}`, `${-left * 1111}${head}:${tail}`);
	}
}

// Every count of digits, next to a text whose cell they share or outgrow.
for (const integer of [
	0, 7, 10, 99, 100, 508, 1000, 9090, 9999, 10000, 2147483647, -1, -10000, -2147483648,
]) {
	for (const length of [1, 6, 12, 15, 16]) {
		const text = distinctText.slice(3, 3 + length);
		console.log(text + integer, integer + text);
	}
}

function normalize(text) {
	const trimmed = text.trim();
	return trimmed + ":" + Math.abs(trimmed.length);
}

const conversions = [];
const customText = {
	trim() {
		conversions.push("trim");
		return {
			[Symbol.toPrimitive](hint) {
				conversions.push(hint);
				return "custom";
			},
			get length() {
				conversions.push("length");
				return {
					valueOf() {
						conversions.push("abs");
						return -6;
					},
				};
			},
		};
	},
};
console.log(normalize("  score  "));
console.log(normalize(customText), conversions.join(","));
for (const value of [17n, Symbol("suffix")]) {
	try {
		console.log(
			normalize({
				trim() {
					return value;
				},
			}),
		);
	} catch (error) {
		console.log(error.name);
	}
}
const failure = { marker: "coercion" };
try {
	normalize({
		trim() {
			return {
				[Symbol.toPrimitive]() {
					throw failure;
				},
			};
		},
	});
} catch (error) {
	console.log(error === failure);
}

function ordinaryKinds(input, flag) {
	const value = flag ? String(input) : Symbol("input");
	console.log(Number.isFinite(value), Number.isNaN(value));
	try {
		return Math.abs(value);
	} catch (error) {
		return error.name;
	}
}
console.log(ordinaryKinds(-7, true), ordinaryKinds(-7, false));
console.log(Math.abs.call(7, undefined), Math.abs.call("receiver", null));

function classify(input, flag) {
	const value = flag ? String(input) : Symbol("input");
	return [
		typeof value === "number",
		typeof value === "object",
		typeof value === "function",
		typeof value === "string",
		Number.isInteger(value),
	].join(",");
}
console.log(classify(7, true), classify(7, false));

const searchEffects = [];
function search(receiver, needle, position) {
	return String.prototype.includes.call(receiver, needle, position);
}
function converted(label, value) {
	return {
		[Symbol.toPrimitive](hint) {
			searchEffects.push(label + ":" + hint);
			return value;
		},
	};
}
console.log(
	search(
		converted("receiver", "abc"),
		converted("needle", "b"),
		converted("position", 1),
	),
	searchEffects.join(","),
);
searchEffects.length = 0;
try {
	search(
		converted("receiver", "abc"),
		converted("needle", Symbol("needle")),
		converted("position", 1),
	);
} catch (error) {
	console.log(error.name, searchEffects.join(","));
}

function truthyKinds(input, flag) {
	const value = flag
		? Symbol(String(input))
		: {
				valueOf() {
					throw new Error("Boolean coercion called user code");
				},
			};
	return value ? !value : true;
}
function nilKinds(flag) {
	const value = flag ? null : undefined;
	return value ? false : !value;
}
console.log(truthyKinds(7, true), truthyKinds(7, false), nilKinds(true), nilKinds(false));

function collectGarbage() {
	if (typeof globalThis.gc === "function") globalThis.gc();
}

function numericSuffix(input) {
	const value = -input;
	collectGarbage();
	return value + ":";
}

function numericPrefix(input) {
	const value = ~input;
	collectGarbage();
	return ":" + value;
}

function* numericResume(input) {
	const value = -input;
	yield value;
	collectGarbage();
	return ":" + value;
}

globalThis.numericSuffix = numericSuffix;
globalThis.numericPrefix = numericPrefix;
globalThis.numericResume = numericResume;

const numericEffects = [];
const coercionFailure = { marker: "numeric coercion" };
const numericInputs = [
	0,
	-0,
	1.5,
	NaN,
	Infinity,
	-Infinity,
	"7",
	null,
	undefined,
	true,
	0n,
	1n,
	-1n,
	170141183460469231731687303715884105727n,
	-170141183460469231731687303715884105727n,
	Object(7n),
	Symbol("numeric"),
	{
		[Symbol.toPrimitive](hint) {
			numericEffects.push(hint);
			collectGarbage();
			return 17n;
		},
	},
	{
		valueOf() {
			numericEffects.push("throw");
			collectGarbage();
			throw coercionFailure;
		},
	},
];
function numericOutcome(run) {
	try {
		return run();
	} catch (error) {
		return error === coercionFailure ? "same failure" : error.name;
	}
}
for (const input of numericInputs) {
	console.log(numericOutcome(() => numericSuffix(input)));
	console.log(numericOutcome(() => numericPrefix(input)));
	console.log(
		numericOutcome(() => {
			const iterator = numericResume(input);
			const first = iterator.next();
			collectGarbage();
			const last = iterator.next();
			return String(first.value) + "," + last.value + "," + last.done;
		}),
	);
}
console.log(numericEffects.join(","));

for (const key of new Set([-0, 3, 3.5, 1023, 1024, -1, NaN, Infinity])) {
	console.log(key + ",", String(key));
}

function addEmpty(value, prefix) {
	return prefix ? "" + value : value + "";
}
const emptyEffects = [];
const hooked = {
	[Symbol.toPrimitive](hint) {
		emptyEffects.push(hint, this === hooked);
		collectGarbage();
		return 17n;
	},
};
for (const prefix of [false, true]) {
	console.log(addEmpty(hooked, prefix));
	console.log(numericOutcome(() => addEmpty({ valueOf: () => Symbol() }, prefix)));
}
console.log(emptyEffects.join(","));

function numericChain(prefix, left, right) {
	return String(prefix) + +left + ":" + +right;
}
for (const [prefix, left, right] of [
	["w", -2147483648, 2147483647],
	["界", -0, 1e21],
	["é".repeat(300), NaN, -Infinity],
	["\ud800", 0.000001, Number.MIN_VALUE],
]) {
	console.log(numericChain(prefix, left, right), `${prefix}${left}:${right}`);
}

const chainCalls = [];
const chainObject = {
	valueOf() {
		chainCalls.push("valueOf");
		return this;
	},
	toString() {
		chainCalls.push("toString");
		collectGarbage();
		return "converted";
	},
};
function withEffects(value) {
	return "first" + value + (chainCalls.push("middle"), ":") + value;
}
console.log(withEffects(chainObject), chainCalls.join(","));
chainCalls.length = 0;
console.log(
	numericOutcome(() => withEffects(Symbol("operand"))),
	chainCalls.length,
);

function sharedPrefix(value, flag) {
	const prefix = "key" + (value | 0);
	const suffix = flag ? 17n : null;
	return [prefix + suffix + !flag, prefix];
}
console.log(sharedPrefix(-12, true).join(","), sharedPrefix(42, false).join(","));

function numberedSuffix(prefix, number, flag) {
	const text = `${prefix}` + (number | 0) + !!flag + ":" + (number >> 1);
	return [text.length, text[0], text.slice(prefix.length - 1)].join("/");
}
for (const prefix of ["界", "é".repeat(257), "界".repeat(240), "x".repeat(65536)]) {
	console.log(numberedSuffix(prefix, -2147483648, false));
}
