// Leading lookbehinds read the units before each candidate start, including
// across a global search's lastIndex, a sticky start, surrogate pairs and
// Latin-1 subjects.
const patterns = [
	["(?<=a)(?<letter>2)(?<digit>b)?", "g"],
	["(?<=a)(?<letter>2)(?<digit>b)?", "y"],
	["(?<!a)(2)(b)?", "g"],
	["(?<=[ab]c)\\d+", "g"],
	["(?<![a-z_])x", "g"],
	["(?<=A)b", "gi"],
	["(?<=\\$)\\d+(?:\\.\\d+)?", "g"],
	["(?<=a)(?<!ba)c", "g"],
	["^(?<=a)b", ""],
	["^(?<!a)b", "g"],
	["(?<=\\u{1F680})b", "gu"],
	["(?<!a)b", "gu"],
	["(?<=é)x", "g"],
	["(?<=\\ud83d)\\ude80", "g"],
	["(?<=(?<first>a)(?<second>2))b", "g"],
	["(?<=(a)(?<digit>\\d))(?<letter>b)|(?<=(?<space> )(?<other>\\w))2", ""],
];
const subjects = [
	"a2b\u{1F680}b",
	"a2b2b a2 2",
	"ac12 bc3 c4",
	"ax _x x",
	"ab Ab aB",
	"$12.5 13 $7",
	"ac bac aac",
	"ab",
	"b",
	"\u{1F680}b b ab",
	"éx ex éx",
	"\u{1F680}\ude80",
];
const codeUnits = (text) =>
	text === undefined
		? null
		: Array.from(text, (c) => c.codePointAt(0).toString(16)).join(" ");
const rows = [];
for (const [source, flags] of patterns) {
	for (const subject of subjects) {
		const pattern = new RegExp(source, flags);
		const tests = [];
		for (let i = 0; i < 6; i++)
			tests.push(`${pattern.test(subject)}@${pattern.lastIndex}`);
		pattern.lastIndex = 0;
		const exec = pattern.exec(subject);
		const all = flags.includes("g")
			? Array.from(subject.matchAll(pattern), (m) => [m.index, ...m.map(codeUnits)])
			: null;
		rows.push([
			source,
			flags,
			codeUnits(subject),
			tests.join(","),
			exec && [exec.index, ...exec.map(codeUnits), exec.groups ?? null],
			all,
			codeUnits(subject.replace(pattern, "<$&>")),
			subject.split(new RegExp(source, flags.replace(/[gy]/g, ""))).map(codeUnits),
		]);
	}
}
console.log(JSON.stringify(rows));
