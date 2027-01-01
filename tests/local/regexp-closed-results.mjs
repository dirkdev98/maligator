function projected(pattern, subject) {
	const match = pattern.exec(subject);
	return match
		? [
				match[0].length,
				match.index,
				match.groups ? match.groups.tag.length : match[1].length,
				pattern.lastIndex,
			]
		: null;
}
function named(pattern, subject) {
	const match = pattern.exec(subject);
	if (match === null) return null;
	return match.groups.tag;
}
function unknown(pattern, subject) {
	const match = pattern.exec(subject);
	if (match === null) return null;
	return match.groups.missing;
}
function protoName(pattern, subject) {
	const match = pattern.exec(subject);
	if (match === null) return null;
	return match.groups.__proto__;
}
function namedChain(pattern, subject) {
	const match = pattern.exec(subject);
	if (match === null) return -1;
	return match.groups.tag.trim().slice(1).length;
}
function index(pattern, subject) {
	const match = pattern.exec(subject);
	return match.index;
}
function escapedGroups(pattern, subject) {
	const match = pattern.exec(subject);
	if (match === null) return null;
	return match.groups;
}
function escapedResult(pattern, subject) {
	return pattern.exec(subject);
}
function caught(run) {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
}
const output = {};
output.named = projected(new RegExp("(?<tag>ab)\\k<tag>", "gu"), "zzabab");
output.unnamed = projected(new RegExp("(ab)\\1", "gu"), "zzabab");
output.wide = projected(new RegExp("(?<tag>Σ😀)\\k<tag>", "gu"), "😀Σ😀Σ😀");
output.lone = projected(new RegExp("(?<tag>\\uD800)\\k<tag>", "g"), "Σ\ud800\ud800");
output.miss = projected(new RegExp("(?<tag>ab)\\k<tag>", "gu"), "zzacac");
const sticky = new RegExp("(?<tag>ab)\\k<tag>", "uy");
sticky.lastIndex = 2;
output.sticky = projected(sticky, "zzabab");
output.stickyMiss = projected(new RegExp("(?<tag>ab)\\k<tag>", "uy"), "zzabab");
const optional = named(new RegExp("(?<tag>a)?b", "u"), "b");
output.optional = [typeof optional, optional];
output.duplicate = named(new RegExp("(?:(?<tag>a)|(?<tag>b))", "u"), "b");
const missing = unknown(new RegExp("(?<tag>a)", "u"), "a");
output.unknown = [typeof missing, missing];
output.absent = caught(() => named(new RegExp("(a)", "u"), "a"));
output.null = caught(() => index(new RegExp("a", "u"), "b"));
const reentrant = new RegExp("(?<tag>a)", "g");
reentrant.lastIndex = {
	valueOf() {
		reentrant.compile("(?<other>b)", "g");
		return 0;
	},
};
const replaced = named(reentrant, "b");
output.reentrant = [typeof replaced, replaced];
const retainedPattern = new RegExp("(?<tag>[a-z]+)", "gu");
const first = named(retainedPattern, "Σalpha beta");
const second = named(retainedPattern, "Σalpha beta");
const garbage = Array.from({ length: 1000 }, (_, i) => ({ value: i }));
output.retained = [first, second, garbage.length];
const groups = escapedGroups(new RegExp("(?<tag>a)", "u"), "a");
output.groups = [groups.tag, Object.getPrototypeOf(groups) === null, Object.keys(groups)];
const result = escapedResult(new RegExp("(?<tag>a)", "du"), "Σa");
output.result = [result[0], result.index, result.groups.tag, result.indices.groups.tag];
const calls = [];
const custom = {
	lastIndex: 0,
	exec() {
		calls.push("exec");
		return {
			0: "abab",
			index: 2,
			get groups() {
				calls.push("groups");
				return { tag: "ab" };
			},
		};
	},
};
output.custom = projected(custom, "ignored");
output.order = calls;
output.protoName = protoName(new RegExp("(?<tag>a)|(?<__proto__>b)", "u"), "b");
output.chain = namedChain(new RegExp("(?<tag> +abc +)", "u"), "Σ abc ");
function version(pattern, subject) {
	const match = subject.match(pattern);
	if (!match) return null;
	const major = +match[1];
	const minor = match[2] * 1;
	return [
		String(major),
		Object.is(minor, -0) ? "-0" : String(minor),
		String(-match[3]),
		match[4] ? match[4].split(".") : typeof match[4],
		match[5] === undefined,
	];
}
function joined(pattern, subject) {
	const match = subject.match(pattern);
	return [match[1] + 1, match[1] - 1, match[2] ? "set" : "empty", +match[2]];
}
const versions = {
	strict: new RegExp("^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([a-z\\d.]+))?(\\+x)?$"),
	loose: new RegExp("(.*?)\\.(.*?)\\.(.*?)(?:-(.*))?(?:!(.*))?$", "s"),
	sticky: new RegExp("(\\d+)\\.(\\d+)\\.(\\d+)()()", "y"),
	global: new RegExp("\\d+", "g"),
	few: new RegExp("(\\d+)\\.(\\d+)"),
	text: "(\\d+).(\\d+).(\\d+)(-)?(x)?",
	custom: {
		[Symbol.match]: (subject) => [subject, "7", { valueOf: () => 8 }, true, "a.b"],
	},
};
const subjects = [
	"1.2.3",
	"v10.020.300-beta.2+x",
	"999999999.1000000000.2147483648",
	"1e3.0x1f. 7 -",
	"..",
	"-0.-0.+5!",
	"Σ1.2.3",
	"１.2.3",
	"4.5.6 7.8.9",
	"none",
];
output.versions = Object.entries(versions).map(([name, pattern]) => [
	name,
	subjects.map((subject) => caught(() => version(pattern, subject))),
]);
versions.sticky.lastIndex = 6;
output.stickyVersion = [
	version(versions.sticky, "4.5.6 7.8.9"),
	versions.sticky.lastIndex,
];
output.joined = [
	joined(/(\d)(\d)/, "10"),
	joined(/(\d)(\d?)/, "1"),
	joined(versions.few, "12.0"),
];
function negativeZero(subject) {
	const match = subject.match(/(\d)/);
	return Object.is(-match[1], -0);
}
function lastGroup(pattern, subject) {
	const match = subject.match(pattern);
	return [match[31] - 1, match[30] * 2, match.index, match.length];
}
output.negativeZero = [negativeZero("0"), negativeZero("1")];
output.lastGroup = lastGroup(new RegExp("(\\d)".repeat(31)), `x${"12345".repeat(7)}`);
function scaled(pattern, subject) {
	const match = subject.match(pattern);
	let total = 0;
	for (let round = 0; round < 3; round++) total += match[1] * round - match.index * round;
	return total;
}
function minutes(subject) {
	const match = subject.match(/(\d+):(\d+)/);
	return match ? match[1] * 60 + match[1] + match[2] : 0;
}
output.numbersAgain = [
	scaled(new RegExp("(\\d+):(\\d+)"), "at 5:6"),
	scaled(new RegExp("(x)?:(\\d+)"), ":6"),
	scaled(new RegExp("\\d+", "g"), "12 34 56"),
	caught(() => scaled(new RegExp("x"), "5:6")),
	minutes("at 5:6"),
	minutes("noon"),
];
const overridden = new RegExp("(\\d+)\\.(\\d+)");
overridden[Symbol.match] = () => ["", "5", "6"];
output.overridden = joined(overridden, "1.2");
console.log(JSON.stringify(output));
