// A RegExp literal that only built-in methods see may be one object at every evaluation.
// These functions evaluate theirs often enough to show anything a call leaves behind.
const times = (count, body) => Array.from({ length: count }, (_, index) => body(index));
const garbage = () => times(20_000, (index) => ({ text: `item ${index}` })).length;

const received = [];
const collector = {
	replace(pattern) {
		pattern.calls = (pattern.calls ?? 0) + 1;
		received.push(pattern);
		return pattern.calls;
	},
	test: (pattern) => pattern,
};
const replaceIn = (target) => target.replace(/a+/g, "-");

function nested(text, depth) {
	return text.replace(/([a-c])(\d)?/g, (all, letter, digit) =>
		depth === 0 ? `<${letter}${digit ?? "?"}>` : nested(all, depth - 1),
	);
}

const matchesDigit = (subject) => /^\d+$/.test(subject);
const reentrant = {
	toString() {
		return String(matchesDigit("x") ? "wrong" : 42);
	},
};
const splitLimited = (text, limit) => text.split(/[,;]/g, limit);

const results = {
	"test without a position": times(3, () => /b/.test("ab")),
	"exec gives a new result each time": times(3, (index) => {
		const match = /(?<letter>[a-z])(\d)?/d.exec(`-${"xyz"[index]}${index}`);
		match.push(index);
		return [...match, match.groups.letter, match.indices[1]];
	}),
	"global test starts at the beginning": times(3, () => /a/g.test("a")),
	"global exec starts at the beginning": times(3, () => /a/g.exec("ba").index),
	"sticky test starts at the beginning": times(3, () => /a/y.test("a")),
	"sticky replace starts at the beginning": times(3, () => "aab".replace(/a/y, "-")),
	"sticky global replace": times(2, () => "aab".replace(/a/gy, "-")),
	"global replace of a string": times(3, () => replaceIn("caandaar")),
	"global replace of a String object": times(2, () => replaceIn(new String("caandaar"))),
	"a method of the program gets a new object": [
		replaceIn(collector),
		replaceIn(collector),
		received[0] === received[1],
		received[0].lastIndex,
	],
	"a literal passed to a function is a new object": times(2, () => {
		const pattern = collector.test(/a/g);
		return [pattern.test("a"), pattern.lastIndex];
	}),
	"callback that runs the same replace": nested("a1-b-c2", 2),
	"subject that runs the same test": [matchesDigit(reentrant), matchesDigit("7")],
	"limit that runs the same split": splitLimited("a,b;c", {
		valueOf: () => splitLimited("1;2;3", 2).length,
	}),
	"search and match keep no position": times(2, () => [
		"xxab".search(/a/g),
		"abab".match(/b/g),
		"abab".match(/(b)/).index,
		"a-b-c".replaceAll(/-/g, "+"),
	]),
	"interleaved iterations of matchAll": times(2, () => {
		const all = () => "a1b2".matchAll(/[a-z](\d)/g);
		const [first, second] = [all(), all()];
		return [first.next(), second.next(), first.next()].map(({ value }) => value[1]);
	}),
	"collections between evaluations": times(12, () => [
		garbage(),
		/(?<year>\d{4})-/.exec("on 2026-01").groups.year,
		"a, b".split(/,\s*/),
	]).at(-1),
	"a thrown conversion leaves the next call alone": times(2, () => {
		try {
			return matchesDigit({
				toString() {
					throw new Error("refused");
				},
			});
		} catch (error) {
			return [error.message, matchesDigit("1")];
		}
	}),
};

console.log(JSON.stringify(results));
