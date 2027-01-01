// Templates over Numbers whose spellings cover every Number::toString form.
const numbers = [
	0,
	-0,
	1,
	-1,
	7,
	10,
	99,
	-2147483648,
	2147483647,
	2147483648,
	-2147483649,
	0.25,
	-1.5,
	0.1 + 0.2,
	1e21,
	1e20,
	1e-7,
	1.5e-7,
	-1e-6,
	123e-20,
	123456789.123,
	5e-324,
	1.7976931348623157e308,
	4294967296,
	9007199254740993,
	NaN,
	Infinity,
	-Infinity,
];

function lone(a) {
	return `${+a}`.length;
}

function pair(a, b) {
	return `${+a}:${+b}`.length;
}

function framed(a, b) {
	return `w${+a}${+b}tail`.length;
}

function besideText(a) {
	const spelled = String(a);
	return (a * 2 + " " + spelled + ";").length;
}

function text(a, b) {
	return `w${+a}:${+b}tail`;
}

const lines = [];
for (const value of numbers) {
	for (const other of [3, -0.5, 1e300]) {
		const spelled = String(value);
		const otherSpelled = String(other);
		if (
			lone(value) !== spelled.length ||
			pair(value, other) !== spelled.length + 1 + otherSpelled.length ||
			framed(value, other) !== spelled.length + otherSpelled.length + 5 ||
			text(value, other) !== "w" + spelled + ":" + otherSpelled + "tail"
		)
			lines.push(`mismatch ${spelled} ${otherSpelled}`);
	}
	lines.push(`${label(value)} ${lone(value)}`);
}

// Called from a callback, the kind of the value is open and its sum is checked part by part.
lines.push(numbers.map((value) => besideText(value)).join());

function label(value) {
	return Object.is(value, -0) ? "-0" : String(value);
}

// Parts that are copied in words, by `memcpy`, and into a cell of their own.
for (const length of [0, 1, 2, 3, 5, 9, 16, 17, 31, 52, 53, 64, 65, 120, 240, 241, 400]) {
	const part = "abcdefghijklmnop".repeat(25).slice(0, length);
	const all = [
		`${part}${-2147483648}`,
		`${length}.${part}`,
		`${part}.${length}.${part}`,
		`${part}${""}`,
		`${""}${part}${""}`,
		`é${part}${length}ÿ`,
		`漢${part}${length}`,
	];
	lines.push(`${length} ${all.map((text) => text.length)} ${all.join("|")}`);
}

console.log(lines.join("\n"));
console.log("template-number-length PASS");
