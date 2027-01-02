// Lengths around the point where a built text no longer fits the cell of its string, per encoding.
const lengths = [1, 118, 119, 120, 121, 122, 238, 239, 240, 241, 242, 500];

function text(length, wideAt) {
	let out = "";
	for (let index = 0; index < length; index++)
		out += index === wideAt ? "☃" : String.fromCharCode(97 + (index % 26));
	return out;
}

function texts(length) {
	return [-1, 0, length >> 1, length - 1].map((wideAt) => text(length, wideAt));
}

function check(name, actual, expected) {
	if (actual !== expected)
		throw new Error(
			`${name}: ${JSON.stringify(actual)} is not ${JSON.stringify(expected)}`,
		);
}

class Scanner extends RegExp {
	exec(input) {
		return super.exec(input);
	}
}

const kept = [];
let results = 0;
function keep(name, actual, expected) {
	check(name, actual, expected);
	if (results++ % 5 === 0) kept.push([name, actual, expected]);
}

for (const length of lengths) {
	for (const value of texts(length)) {
		const name = `${length} ${value.indexOf("☃")}`;
		keep(`quoted ${name}`, JSON.stringify(value), '"' + value + '"');
		keep(
			`record ${name}`,
			JSON.stringify({ key: value, list: [1, value] }),
			'{"key":"' + value + '","list":[1,"' + value + '"]}',
		);
		keep(`indented ${name}`, JSON.stringify([value], null, 1), '[\n "' + value + '"\n]');
		keep(`escaped ${name}`, JSON.stringify(value + "\n"), '"' + value + '\\n"');
		const subject = "<" + value + ">";
		const swapped = ">" + value + "<";
		for (const pattern of [/(<)(.*)(>)/g, new Scanner("(<)(.*)(>)", "g")]) {
			keep(`template ${name}`, subject.replace(pattern, "$3$2$1"), swapped);
			keep(
				`function ${name}`,
				subject.replace(pattern, (_, open, body, close) => close + body + open),
				swapped,
			);
		}
		keep(
			`searched ${name}`,
			subject.replace("<", () => value),
			value + value + ">",
		);
		keep(`literal ${name}`, subject.replace(/[<>]/g, "-"), "-" + value + "-");
		keep(`grown ${name}`, subject.replace(/[<>]/g, "$&$&$&"), "<<<" + value + ">>>");
	}
}

for (const [name, actual, expected] of kept) check("kept " + name, actual, expected);
console.log(`text-result-boundaries ${results}`);
