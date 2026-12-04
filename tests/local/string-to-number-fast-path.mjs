// Short signed decimal text takes the int32 fast path in every StringToNumber
// caller; every other spelling, storage shape and operand kind must keep the
// full grammar, the coercion order and the exact results, including -0.
const show = (value) => (Object.is(value, -0) ? "-0" : String(value));

const spellings = [
	"0",
	"1",
	"22",
	"007",
	"-007",
	"+5",
	"-5",
	"-0",
	"+0",
	"-",
	"+",
	"",
	" 12 ",
	"\t42\n",
	"12 ",
	" 12",
	"1e3",
	"1E3",
	"0x10",
	"0X1f",
	"0b101",
	"0o17",
	"-0x10",
	"12abc",
	"abc",
	"1_000",
	"1.5",
	".5",
	"5.",
	"-.5",
	"Infinity",
	"-Infinity",
	"+Infinity",
	"NaN",
	"123456789",
	"999999999",
	"-999999999",
	"1234567890",
	"2147483647",
	"2147483648",
	"-2147483648",
	"-2147483649",
	"4294967295",
	"00000000001",
	"000000000",
	"-000000000",
	"9007199254740993",
	"٣",
	"１２",
	"12 ",
	"1 2",
	"++1",
	"--1",
	"+-1",
	"0.0",
];

const word = "x";
// The same text in other string storage: owned beyond the inline cell, a rope,
// a dependent slice and a two-byte string with digits.
function storages(text) {
	return [
		text,
		(text + "                                        ").slice(0, text.length),
		text.length > 1 ? text.slice(0, 1) + text.slice(1) : text,
		(word + text).slice(1),
		(text + "Ā").slice(0, text.length),
	];
}

function conversions(text) {
	let increment = text;
	increment++;
	let decrement = text;
	decrement--;
	return [
		Number(text),
		+text,
		text * 1,
		text - 0,
		text / 1,
		text % 1000,
		text | 0,
		text >>> 0,
		text ** 1,
		-text,
		increment,
		decrement,
		5 - text,
		text * text,
		parseInt(text, 10),
		parseInt(text),
		parseInt(text, 0),
		parseInt(text, 16),
		parseInt(text, 10.5),
		parseFloat(text),
		Math.abs(text),
		isNaN(text),
	]
		.map(show)
		.join(" ");
}

for (const text of spellings) {
	const results = new Set(storages(text).map(conversions));
	console.log(JSON.stringify(text), [...results].join(" | "));
}

// Number over mixed operand kinds: numbers stay identical, strings parse and
// objects still run their coercion once, in order.
const log = [];
const counted = (label, value) => ({
	valueOf() {
		log.push(label);
		return value;
	},
});
const mixed = [
	1,
	"22",
	-0,
	"-0",
	NaN,
	" 7 ",
	1.5,
	"0x10",
	"",
	undefined,
	null,
	true,
	12n,
];
let sum = 0;
const converted = [];
for (const value of mixed) {
	const number = Number(value);
	converted.push(show(number));
	if (number === number) sum += number;
}
console.log("mixed", converted.join(" "), sum);
const objects = ["3", counted("a", "4"), 5, counted("b", 6)];
console.log(
	"objects",
	objects.map((value) => show(Number(value))).join(" "),
	log.join(","),
);
const symbolic = ["8", Symbol("s")];
for (const value of symbolic) {
	try {
		console.log("symbol", show(Number(value)), show(+value));
	} catch (error) {
		console.log("symbol", error.constructor.name);
	}
}

// Hot loops keep the compiled code on its typed paths.
function hot(texts, rounds) {
	let number = 0;
	let plus = 0;
	let product = 0;
	let parsed = 0;
	let nans = 0;
	let negativeZeros = 0;
	for (let i = 0; i < rounds; i++) {
		const text = texts[i % texts.length];
		const value = Number(text);
		if (value !== value) nans++;
		else number += value;
		if (Object.is(+text, -0)) negativeZeros++;
		const scaled = text * 2;
		if (scaled === scaled) product += scaled;
		const integer = parseInt(text, 10);
		if (integer === integer) parsed += integer;
		if (text !== "x") plus += +text;
	}
	return [number, plus, product, parsed, nans, negativeZeros].map(show).join(" ");
}
console.log("hot", hot(["1", "22", "-3", "007", "1e2", "-0", "x"], 7000));
console.log("hot-digits", hot(["1", "22", "-3", "007", "123456789"], 5000));
const built = [];
for (let i = 0; i < 40; i++) built.push(String(i * 37 - 500));
console.log("hot-built", hot(built, 4000));
