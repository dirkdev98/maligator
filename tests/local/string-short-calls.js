// Calls of string methods whose arguments need no conversion next to those that do, and the
// comparisons and concatenations of short strings, over every way a string can be stored.

function units(value) {
	if (Array.isArray(value)) return `[${value.map(units).join(",")}]`;
	if (typeof value !== "string") return String(value);
	let out = "";
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		out +=
			unit >= 0x20 && unit < 0x7f && unit !== 0x5c
				? value[index]
				: `\\u${unit.toString(16).padStart(4, "0")}`;
	}
	return `"${out}"`;
}

const results = [];
function show(name, value) {
	results.push(`${name}: ${units(value)}`);
}

// Values read through an array keep the receiver type unknown to the compiler, so the
// calls dispatch to the builtins; literal receivers may take compiled direct paths.
const opaque = (value) => [value][0];
const long = (piece, count) => Array.from({ length: count }, () => piece).join("");
// A slice of a wider parent and a concatenation exercise dependent and rope receivers.
const sliced = (value) => opaque(`#${value}#`).slice(1, -1);
const rope = (value) => {
	const middle = value.length >> 1;
	return opaque(value.slice(0, middle)) + opaque(value.slice(middle));
};
const shapes = (value) => [
	["flat", opaque(value)],
	["sliced", sliced(value)],
	["rope", rope(value)],
];

const searchSubjects = [
	"item=3;price=51;quantity=4; café-Σ-😀",
	"0123456789abcdefΣ0123456789abcdef",
	long("abcdefgh", 12) + "Σ" + long("ijkl", 3),
];

// Matches at, before and after every position, in texts that end around a machine word.
for (const length of [1, 7, 8, 9, 15, 16, 17, 31, 40]) {
	const text = long("abcab", 8).slice(0, length);
	for (const [shape, value] of shapes(text)) {
		for (const needle of [
			"a",
			"b",
			"ab",
			"bc",
			"cabab",
			"abcababcab",
			"bcababcababcababc",
		]) {
			const found = [];
			for (let from = -1; from <= length + 1; from++)
				found.push(
					value.indexOf(needle, from),
					value.includes(needle, from),
					value.startsWith(needle, from),
					value.endsWith(needle, from),
					value.lastIndexOf(needle, from),
				);
			show(`positions ${length} ${shape} ${needle}`, found);
		}
	}
}

const positions = [-41, -9, -1, 0, 1, 2, 9, 41, 2 ** 31, NaN, undefined, "3", 1.5];
for (const [index, input] of [...searchSubjects, "", "x", "é", "ab"].entries()) {
	for (const [shape, value] of shapes(input)) {
		for (const start of positions) {
			const width = start === 2 ** 31 ? 300 : start;
			show(`characters ${index} ${shape} ${start}`, [
				value.at(start),
				value.charAt(start),
				value.charCodeAt(start),
				value.codePointAt(start),
				value.padStart(width),
				value.padEnd(width, "é"),
				value.padEnd(width, "Σ-"),
			]);
			for (const end of positions)
				show(`range ${index} ${shape} ${start} ${end}`, [
					value.slice(start, end),
					value.substring(start, end),
				]);
		}
		for (const count of [0, 1, 2, 5, 130])
			show(`repeat ${index} ${shape} ${count}`, value.repeat(count));
	}
}
for (const call of [
	() => "a".repeat(-1),
	() => "ab".startsWith(/a/),
	() => "a".at(Symbol()),
]) {
	try {
		show("no error", call());
	} catch (error) {
		show("error", error.name);
	}
}

// The same text as a name that the program spells and as one that it makes.
for (const name of ["Content-Type", "content-type", "ÀÉ-straße", "ΑΣ", "ǅ", "\0@[`{"]) {
	for (const [shape, value] of [["name", name], ...shapes(name)])
		for (const turn of [1, 2])
			show(`case ${units(name)} ${shape} ${turn}`, [
				value.toLowerCase(),
				value.toUpperCase(),
			]);
}

for (const [index, input] of [...searchSubjects, "", "x", "é", "abcabcab"].entries()) {
	for (const [shape, value] of shapes(input)) {
		for (const start of positions)
			show(`last ${index} ${shape} ${start}`, [
				value.lastIndexOf("", start),
				value.lastIndexOf("abc", start),
				value.lastIndexOf("é", start),
				value.lastIndexOf("Σ", start),
				value.lastIndexOf(value, start),
			]);
		for (const [other, text] of shapes("tail"))
			show(`concat ${index} ${shape} ${other}`, [
				value.concat(text),
				value.concat("", text),
				value.concat(text, "Σ", value),
				value.concat(1.5, -0, null, true),
				value.concat("a", "b", "c", "d", "e"),
				value.concat(),
			]);
	}
}

const asked = [];
const asks = (name, text) => ({ toString: () => (asked.push(name), text) });
for (const [name, value] of Object.entries({
	text: "text",
	small: 7,
	large: 2 ** 40,
	negative: -12,
	zero: -0,
	fraction: 0.1,
	nan: NaN,
	infinite: -Infinity,
	yes: true,
	no: false,
	nil: null,
	nothing: undefined,
	big: 12345678901234567890n,
	symbol: Symbol("s"),
	list: [1, [2, 3]],
	object: asks("object", "own"),
}))
	show(`String of ${name}`, String(opaque(value)));
show("String of none", String());
show("conversions", [
	"a".concat(asks("first", "b"), asks("second", "c")),
	"abc".lastIndexOf(asks("needle", "b"), {
		valueOf: () => (asked.push("position"), 2),
	}),
	asked,
]);
let huge = "ab";
while (huge.length < 2 ** 28) huge = huge.concat(huge);
for (const call of [
	() => huge.concat(huge, huge, huge, huge, huge, huge, huge),
	() => String(Object.create(null)),
	() => "a".concat("b", Symbol("s")),
	() => "a".lastIndexOf(Symbol("s")),
	() => String.prototype.toLowerCase.call(opaque(null)),
	() => String.prototype.concat.call(opaque(undefined), "a"),
]) {
	try {
		show("no error", call());
	} catch (error) {
		show("error", error.name);
	}
}

const ordered = [
	"",
	"a",
	"ab",
	"abcdefgh",
	"abcdefghi",
	"abcdefgh\0",
	"abcdefgé",
	"abcdefgΣ",
	"b",
	"é",
	"Σ",
];
for (const left of ordered) {
	for (const [shape, value] of shapes(left)) {
		show(
			`order ${units(left)} ${shape}`,
			ordered.map((right) =>
				[value < right, value <= right, value > right, value >= right].join(),
			),
		);
	}
}

for (const number of [0, 7, 10, 99, 100, 12345, -1, -2147483648, 2147483647, -0, 1.5]) {
	for (const input of [
		"",
		"k",
		"Σ",
		"é",
		long("0123456789", 3),
		long("Ω", 118),
		long("w", 236),
	]) {
		for (const [shape, value] of shapes(input)) {
			show(`number ${number} ${shape}`, [
				value + number,
				number + value,
				`${value}${number}`,
				`<${number}>${value}</${number}>`,
				`${value}${opaque("")}`,
			]);
		}
	}
}

// Two strings that continue the same prefix don't see each other's units.
let grown = "";
const branches = [];
for (let index = 0; index < 60; index++) {
	grown += opaque("piece");
	if (index % 7 === 0) branches.push(grown + "|", grown + "é", grown + "Σ", grown);
}
show("branches", branches);
show("grown", grown);

const pieces = [
	"",
	"ab",
	"é",
	"Σ",
	7,
	-12,
	1.5,
	long("0123456789", 9),
	long("xyz", 200),
	long("Ωa", 150),
];
for (const first of pieces) {
	for (const second of pieces) {
		for (const third of pieces) {
			const [a, b, c] = [first, second, third].map((piece) =>
				typeof piece === "string" ? rope(piece) : opaque(piece),
			);
			const text = `${a}${b}${c}`;
			const marked = `<${opaque(first)}|${sliced(String(second))}|${c}>`;
			let sum = 0;
			for (let index = 0; index < marked.length; index++)
				sum = (sum * 31 + marked.charCodeAt(index)) | 0;
			show("template", [
				text === String(first) + second + third,
				text.length,
				marked.length,
				sum,
			]);
		}
	}
}
let behind = "";
let before = "";
const steps = [];
for (let index = 0; index < 400; index++) {
	behind = `${behind}item ${index}${index % 90 === 89 ? "Σ" : ""}, `;
	before = `${index};${before}`;
	if (index % 57 === 0) steps.push(`${behind}|`, `${behind}é${index}`, behind, before);
}
show("template steps", steps);
show("grown by templates", [behind, before]);

console.log(results.join("\n"));
