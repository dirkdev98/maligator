// `++` and `--` of values that are most likely integers, but can be anything.
const show = (value) =>
	typeof value === "bigint"
		? `${value}n`
		: typeof value === "string"
			? JSON.stringify(value)
			: Object.is(value, -0)
				? "-0"
				: String(value);
const log = [];
const attempt = (run) => {
	try {
		return show(run());
	} catch (error) {
		return error.name;
	}
};
const converting = (to) => ({
	valueOf() {
		log.push(show(to));
		return to;
	},
});
const throwing = {
	valueOf() {
		throw new RangeError("no");
	},
};
const starts = [
	0,
	-1,
	3,
	0.5,
	-0,
	NaN,
	Infinity,
	"4",
	"x",
	"",
	null,
	undefined,
	true,
	0n,
	-2n,
	[7],
	converting(6),
	converting(8n),
	converting("9"),
	throwing,
	Symbol("s"),
];
// Only for loops that count their turns.
const far = [2147483645, -2147483647, 2 ** 53, 2147483646n, -(2n ** 63n)];

function countUp(start, turns) {
	let seen = "";
	let at = start;
	for (let turn = 0; turn < turns; turn++) {
		const before = at++;
		seen += `${typeof before}${typeof at}${show(before)} `;
	}
	return seen + show(at);
}

function countDown(start, turns) {
	let at = start;
	for (let turn = 0; turn < turns; turn++) at--;
	return at;
}

function indexOfBreak(text, at) {
	while (at < text.length && text.charCodeAt(at) !== 10) ++at;
	return at;
}

function sumFrom(list, at) {
	let sum = 0;
	while (at < 5) sum += list[at++];
	return `${show(sum)} ${show(at)}`;
}

function scan(reader, end) {
	const from = reader.at;
	let depth = 0;
	for (; reader.at < end; reader.at++) {
		if (reader.at % 2 == 0) depth++;
		else --depth;
	}
	return `${show(from)} ${show(reader.at)} ${depth}`;
}

// The old value and the new one are both used after the update, and a handler sees either.
function both(value, fails) {
	let at = value;
	let old;
	try {
		for (let turn = 0; turn < 2; turn++) {
			old = at++;
			if (fails && turn === 1) throw new Error("stop");
		}
	} catch {
		return [old, at].map(show).join();
	}
	return [old, at, typeof old].map(show).join();
}

function conversions(value) {
	let explicit = Number(value);
	return [explicit, attempt(() => +value), attempt(() => value++)].map(show).join();
}
function convertsBoth(value) {
	const explicit = Number(value);
	const plain = +value;
	return explicit + plain;
}

function* counting(at) {
	for (let turn = 0; turn < 2; turn++) at += yield at++;
	return at;
}

for (let round = 0; round < 3; round++)
	for (const start of starts) {
		console.log(
			attempt(() => countUp(start, 4)),
			attempt(() => countDown(start, 3)),
			attempt(() => indexOfBreak("a\nbcd\ne", start)),
			attempt(() => sumFrom([1, 2.5, 3, 4, 5], start)),
			attempt(() => scan({ at: start }, 9)),
			attempt(() => both(start, false)),
			attempt(() => both(start, true)),
			attempt(() => conversions(start)),
			attempt(() => convertsBoth(start)),
			attempt(() => {
				const steps = counting(start);
				return [steps.next(), steps.next(2), steps.next(1)]
					.map(({ value }) => show(value))
					.join();
			}),
		);
	}
for (const start of far) console.log(countUp(start, 4), show(countDown(start, 3)));
console.log(log.length, log.join());
