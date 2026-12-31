// Tests whose answer goes straight to a branch, through joins of inlined predicates and past
// the operations between the two.
const isBreak = (code) =>
	code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
const isPlain = (code) => !(code === 10 || code === 13) && code !== undefined;
function kindOf(value) {
	if (value === null) return false;
	if (typeof value === "string") return true;
	return value > 5;
}
const isLess = (left, right) => left < right || left === right;

const halves = new Float64Array([5, 6.5, 7]);
const values = [
	10,
	halves[0] + halves[0],
	halves[1] * 2,
	0x2028,
	-0,
	0,
	NaN,
	undefined,
	null,
	true,
	"10",
	"a\nb".charCodeAt(1),
	"ab".charCodeAt(9),
	10n,
	{},
	[10],
];

function classify(value) {
	let text = "";
	text += isBreak(value) ? "break " : "other ";
	if (isPlain(value)) text += "plain ";
	if (kindOf(value)) text += "kind ";
	return text;
}

function compareLate(left, right, holder) {
	const same = left === right;
	const missing = left === undefined;
	const text = typeof left === "string";
	const seen = holder.seen;
	holder.seen = seen + 1;
	return (
		(same ? "same " : "") + (missing ? "missing " : "") + (text ? "text " : "") + seen
	);
}

function countUnits(text, units) {
	let same = 0;
	for (let at = 0; at < text.length; at++) {
		const unit = text.charCodeAt(at);
		for (let entry = 0; entry < units.length; entry++) {
			const equal = unit === units[entry];
			const next = units[entry + 1];
			if (equal) same += next === undefined ? 100 : 1;
		}
	}
	return same;
}

const log = [];
const ordered = {
	valueOf() {
		log.push("converted");
		return 1;
	},
};
function compareThrows(left, right, holder) {
	const less = left < right;
	const seen = holder.seen;
	return less ? seen : -seen;
}

for (let round = 0; round < 3; round++) {
	for (const value of values) console.log(String(value), classify(value));
	const holder = { seen: 0 };
	for (const left of values)
		console.log(values.map((right) => compareLate(left, right, holder)).join("|"));
	console.log(
		countUnits("hello, world", [
			104,
			halves[0] + 103,
			"l",
			NaN,
			undefined,
			111,
			halves[1],
			108,
		]),
	);
	const reading = {
		get seen() {
			log.push("read");
			return 2;
		},
	};
	console.log(compareThrows(ordered, 2, reading), compareThrows(3, ordered, reading));
	try {
		compareThrows(Symbol("no"), 2, reading);
	} catch (error) {
		log.push(error.constructor.name);
	}
	console.log(isLess(1, 2), isLess(2, 2), isLess(NaN, NaN), isLess("a", "b"));
}
console.log(log.join());
