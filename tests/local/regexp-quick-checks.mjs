function run(re, subject, lastIndex = 0) {
	re.lastIndex = lastIndex;
	const match = re.exec(subject);
	return {
		captures: match && [...match],
		groups: match?.groups,
		index: match?.index,
		lastIndex: re.lastIndex,
	};
}

/** Repeats the call, since the second one takes the methods the first one found. */
function lastIndexAfterMiss(re, method, ...args) {
	return ["abcd", "abcd", "abcd", "abcd".repeat(4)].map((subject) => {
		re.lastIndex = 2;
		return [subject[method](re, ...args), re.lastIndex];
	});
}

function runAll(re, subject) {
	return [...subject.matchAll(re)].map((match) => ({
		captures: [...match],
		index: match.index,
	}));
}

// A trailing `(?!~)` never fails on these subjects. It keeps the pattern off the
// runtime's lookaround-free plans, so the backtracking engine runs it.
const backtracking = (re) => new RegExp(`(?:${re.source})(?!~)`, re.flags);

// marked's GFM inline text rule: an anchored lazy scan whose continuation mixes
// lookaheads, a leading lookbehind, `\b` and `$`.
const inlineText =
	/^(?:[^a-zA-Z0-9](?=(?:mailto|xmpp):)|(`+|~+|[^`~])(?:(?=[`~])|(?= {2,}\n)|(?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)|[\s\S]*?(?:(?=[\\<!\[`*~_]|\b_|[hH][tT][tT][pP][sS]?|[fF][tT][pP]:\/\/|(?<![^\s*_~(])www\.|$)|[^ ](?= {2,}\n)|[^a-zA-Z0-9](?=(?:mailto|xmpp):)|[^a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-](?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@))))/;
// marked's GFM setext heading rule: a lazy loop whose body is not one character.
const setextHeading =
	/^(?! {0,3}(?:[*+-]|\d{1,9}[.)]) |(?: {4}| {0,3}\t)| {0,3}(?:`{3,}|~{3,})| {0,3}>| {0,3}#{1,6}(?:\s|$))((?:.|\n(?!\s*?\n| {0,3}(?:[*+-]|\d{1,9}[.)]) | {0,3}(?:`{3,}|~{3,})| {0,3}>| {0,3}#{1,6}(?:\s|$)))+?)\n {0,3}(=+|-+)[ \t]*(?:\n+|$)/;

// Subjects of every length around a machine word, with the first `stop` at every place
// in them.
const withStopAtEachPlace = (stop) =>
	Array.from({ length: 20 }, (_, length) =>
		Array.from(
			{ length },
			(_, at) => "x".repeat(at) + stop + "é" + stop.repeat(length - at),
		),
	).flat();
const matchLengths = (re, subjects) => subjects.map((s) => re.exec(s)?.[0].length);

const matchPlace = (re, subject) => {
	const match = re.exec(subject);
	return match && [match.index, match[0].length, match[1]];
};
// Runs around the longest one a check follows, each before something that may end it.
const runSubjects = [0, 1, 2, 3, 14, 15, 16, 17, 18, 40].flatMap((length) =>
	["@", "", " ", "-@", ".@", "\n", "\u00e9@", "\u212a", "\u{1f600}@"].map(
		(end) => `- ${"ak".repeat(20).slice(0, length)}${end}`,
	),
);

const quoted = [
	'""',
	'"plain words, long enough to scan"',
	'"an \\" escape"',
	'"ends in one \\\\"',
	'"never ends \\"',
	'"line\nfeed"',
	'"caf\u00e9 \\\u00e9"',
];

// Calls that can settle on the units where a match could begin, each on a RegExp that has
// seen text before.
const startCalls = {
	exec: (re, subject) => re.exec(subject),
	test: (re, subject) => re.test(subject),
	match: (re, subject) => subject.match(re),
	capture: (re, subject) => {
		const match = subject.match(re);
		return match ? match[1] : "none";
	},
	replace: (re, subject) => subject.replace(re, "<$&>"),
	"replace by a function": (re, subject) =>
		subject.replace(re, (text, ...rest) => `<${text}|${rest.length}>`),
	search: (re, subject) => subject.search(re),
	split: (re, subject) => subject.split(re),
};
const gap = "-".repeat(20);
const startSubjects = [
	"",
	"q",
	"-",
	"-q",
	"q-q",
	"--Q-q1",
	`${gap}q1`,
	`${gap}-`,
	`${gap.slice(5)}q`,
	`-${gap}q1`.slice(1),
	`${gap}q`.concat(`1${gap}q`),
	`${gap}\u0101q1`,
	"\u00e9q",
];
const startsOf = (source, flags) => {
	const re = new RegExp(source, flags);
	re.test("seen");
	return Object.entries(startCalls).flatMap(([name, call]) =>
		startSubjects.flatMap((subject) =>
			[0, 1, 20, 90].map((lastIndex) => {
				/(s)een/.exec("seen");
				re.lastIndex = lastIndex;
				const result = call(re, subject);
				return [name, result, result?.index, re.lastIndex, RegExp.lastMatch, RegExp.$1];
			}),
		),
	);
};

const letters = "abcdefghijklmnopqrst";
// More alternatives than one dispatch table holds; the last two share their first letter.
const manyAlternatives = [...letters.slice(0, 18)].map((c) => `${c}(${c})1`);
const longChain = backtracking(new RegExp(`^(?:${manyAlternatives.join("|")}|rr2|)-`));
const manyGroups = backtracking(new RegExp(`${"(a)|".repeat(39)}(b)(c)?`));

const results = {
	"inline text stops before emphasis": run(inlineText, "plain words then *strong*"),
	"inline text stops before a hard break": run(inlineText, "line end  \nnext"),
	"inline text stops before www after a space": run(inlineText, "see www.example.com"),
	"inline text runs through www inside a word": run(inlineText, "xwww.example.com now"),
	"inline text stops before an email": run(inlineText, "mail me@example.com"),
	"inline text stops before mailto": run(inlineText, "go mailto:me@example.com"),
	"inline text stops before an underscore at a word boundary": run(
		inlineText,
		"snake _case",
	),
	"inline text reaches the end of the subject": run(inlineText, "naïve café text"),
	"inline text over UTF-16 code units": run(inlineText, "smile 😀 then `code`"),
	"setext heading over several lines": run(
		setextHeading,
		"Title line\nmore title\n===\n\nnext",
	),
	"setext heading stops at a blank line": run(setextHeading, "para one\n\n---\n"),
	"setext heading at the end of the subject": run(setextHeading, "Title\n---"),

	"nullable alternative reaches the continuation": run(backtracking(/^(?:ab|c?)d/), "d"),
	"nullable lazy continuation matches at the end": run(
		backtracking(/a[\s\S]*?(?:x|)$/),
		"abc",
	),
	"optional group before a required character": run(backtracking(/^(?:x(y)|)z/), "z"),
	"empty loop body exits": run(backtracking(/^(?:a|)*b/), "b"),

	"ignore-case alternative admits the other case": run(backtracking(/(?:x|Q)z/i), "qz"),
	"Unicode ignore-case alternative admits the Kelvin sign": run(/^(?:x|k)y/iu, "\u212Ay"),
	"Unicode ignore-case class admits the long s": run(/^[a-r]*s$/iu, "ab\u017F"),
	"Unicode class admits a non-ASCII first character": run(
		backtracking(/^(?:\p{Lu}|x)\d/u),
		"\u00C91",
	),
	"astral alternative before an ASCII character": run(backtracking(/^(?:😀|x)a/u), "😀a"),
	"Unicode search reads a surrogate pair as one character": run(
		backtracking(/^.a/u),
		"😀a",
	),
	"non-Unicode search reads a surrogate pair as two characters": run(
		backtracking(/^.\uDE00/),
		"😀",
	),
	"Unicode sticky search from inside a surrogate pair": run(
		backtracking(/.a/uy),
		"😀a",
		1,
	),

	"lookbehind-led alternative": run(/a(?:(?<!a)b|(?<=a)c)/, "ac"),
	"negative lookbehind-led alternative": run(/(?:(?<!x)www|w)\./, "xwww."),
	"lookahead inside a lookbehind reads forwards": run(/(?<=(?:ab|b(?=c)))c/, "xbc"),
	"lookbehind-led pattern finds a Latin-1 symbol": run(backtracking(/(?<=a)©/), "b©a©"),
	"lookbehind-led astral pattern finds its start": run(
		backtracking(/(?<=a)😀/u),
		"b😀a😀",
	),
	"global search with a lookbehind start": runAll(
		/(?<!`)()(`+)[^`]+\2(?!`)/g,
		"a `x` and ``y``",
	),

	"end anchor after a character": run(backtracking(/a(?:x|$)/), "a"),
	"required end literal preserves captures and sticky state": [
		["dir/file.js", 4],
		["dir/file.ts", 4],
		["dir/\u0101.js", 4],
		["dir/\u0101.js\n", 4],
		["dir/js", 4],
	].map(([subject, start]) => run(backtracking(/([^/]*?)\.js$/y), subject, start)),
	"a line-end literal can precede more input in multiline mode": run(
		backtracking(/([^/\n]*?)\.js$/m),
		"file.js\nnext.ts",
	),
	"an alternative without an end literal can still match": run(
		backtracking(/([^/]*?)\.js$|readme/),
		"readme.txt",
	),
	"end literal admits equivalent units under Unicode case folding": run(
		backtracking(/([^.]*?)\.ks$/iu),
		"notes.\u212A\u017F",
	),
	"word boundary at the end of the subject": run(backtracking(/a(?:x|\b)/), "a"),
	"multiline end anchor before a line feed": run(/^a(?:x|$)\nb/m, "a\nb"),
	"lazy word stops at a boundary": run(backtracking(/\w+?\b/), "abc def"),

	"sticky search from lastIndex": run(backtracking(/b+/y), "abbc", 1),
	"sticky search fails at a rejected character": run(backtracking(/b+/y), "abbc", 3),
	"anchored global search past the start": run(backtracking(/^a/g), "aa", 1),
	"multiline anchored global search past the start": run(/^b/gm, "a\nb", 1),
	"partly anchored global search": runAll(backtracking(/^a|b/g), "cab"),
	"split tries each position with a sticky search": "a,b,,c".split(backtracking(/,/)),

	"captures of skipped alternatives stay unset": run(
		backtracking(/^(?:(a)x|(a)y|(a)z)/),
		"az",
	),
	"captures reset per loop iteration": run(/(?:(a)|b)*c/, "abc"),
	"lookahead capture of a skipped branch stays unset": run(/(?:(?=(a))a|b)c/, "bc"),
	"negative lookahead that cannot start succeeds with its capture unset": run(
		/(?!(x))a\1/,
		"a",
	),
	"backreference to an unmatched group matches empty": run(/(?:(a)|b)\1c/, "bc"),
	"backreference to a matched group": run(/(a|b)\1/, "abb"),

	"backreference inside its own group matches empty after a retry": run(
		/(\D\1??)(?<!K)[^ab\n]/g,
		"-12aaaa \n-",
		1,
	),
	"backreference inside its own group matches empty in a loop": run(
		backtracking(/^(?:(a\1?|b)c?)+$/),
		"aacb",
	),

	"earlier alternatives win over longer ones": run(backtracking(/^(?:a|ab|abc)/), "abc"),
	"later alternatives are tried after an admitted one fails": run(
		backtracking(/^(?:(ab)x|(a)by|(abc)|a(b))d/),
		"abcd",
	),
	"alternatives that need different second characters": [..."abcde"].map((c) =>
		run(backtracking(/^(?:x(a)|x(b)|x(c)|xd|y)/), `x${c}`),
	),
	"every branch of a long chain": [...letters].map((c) => run(longChain, `${c}${c}1-`)),
	"the last branches of a long chain": ["rr2-", "-", "é-", "", "r"].map((subject) =>
		run(longChain, subject),
	),
	"alternatives at the end of the subject": run(backtracking(/^a(?:b|c|$|d)/), "a"),
	"alternatives over a surrogate pair": run(backtracking(/^(?:a|😀b|😀|.)c/u), "😀c"),
	"more groups than a fixed capture buffer holds": run(manyGroups, "xbc"),

	"negative lookahead in a loop over the subject": run(/^(?:(?!ab|cd)[^])*/, "a-c-b-cd"),
	"lookahead in a loop keeps the captures around it": run(
		/^(?:(\w)(?=\w|-\w)-?)+(.*)/,
		"ab-c-!",
	),
	"nested lookaheads of both kinds": ["ab1", "ab2", "ac1", "b"].map((subject) =>
		run(/^(?!(?=a(?!c)\w)\w+1)\w/, subject),
	),
	"lookahead with a loop inside retries the match around it": run(
		/(?:a|ab)(?=c*d)(?:c|cc)d/,
		"abccd",
	),
	"alternatives before a failed lookahead are still tried": run(
		/^(?:a+|a+b)(?!b|c)(\w?)/,
		"aabd",
	),
	"lookahead inside a lookbehind and the reverse": run(
		/(?<=(?=ab)a(?!c))b(?=(?<=ab)c)/,
		"abbabc",
	),

	"run up to one excluded unit": matchLengths(/^[^\n]*/, withStopAtEachPlace("\n")),
	"run up to the first of three excluded units": matchLengths(
		/^[^"\\\xff]*/,
		withStopAtEachPlace("\xff"),
	),
	"run up to the first of four excluded units": matchLengths(
		/^[^"'\\\xff]*/,
		withStopAtEachPlace("\xff"),
	),
	"run over two-byte units": matchLengths(/^[^\n]*/, withStopAtEachPlace("\u{1f600}\n")),
	"run over neighbours of the excluded unit": run(/^[^b]*/, "acacacac\x00\xffab"),
	"bounded run stops at its limit": run(/^[^\n]{2,9}/, "x".repeat(12)),
	"bounded run is too short": run(/^[^\n]{3,9}/, "xx\nxxxxxxxx"),
	"lazy run in the engine up to an excluded unit": matchLengths(
		backtracking(/^[^\n]*?(?=\n)/),
		withStopAtEachPlace("\n"),
	),
	"repeated misses on short and long subjects": [4, 40, 400].map((length) =>
		[0, 0, 1, length].map((start) => run(/[^x]y/g, "x".repeat(length), start)),
	),
	"repeated searches remember the match of their own start": [
		0, 2, 0, 5, 2, 9, 1, 3, 4, 6, 7, 8, 0, 2, 5, 9, 1, 3,
	].map((start) => run(backtracking(/(a)|(b)/g), "abcabcabc", start)),
	"empty alternative at the end of the subject": ["x", "xab", "xa"].map((subject) =>
		run(/^x(?:ab|cd|)$/, subject),
	),
	"end anchor as an alternative": ["x", "xab", "xa", "xc\u0101"].map((subject) =>
		run(/x(ab|c\u0101|$)/, subject),
	),
	"greedy loop retreats to its continuation": run(backtracking(/^a+ab/), "aaab"),
	"greedy loop with no admitted position fails over": run(backtracking(/a*b/), "aaac b"),
	"greedy loop before the end": run(backtracking(/x*$/), "axx"),
	"lazy loop to its continuation": run(backtracking(/a.*?c/), "abbbc"),
	"bounded lazy loop runs out": run(backtracking(/a.{0,2}?c/), "abbbc"),
	"bounded lazy loop reaches its continuation": run(backtracking(/a.{0,3}?c/), "abbbc"),
	"general lazy loop exits at its continuation": run(
		backtracking(/(?:ab|c)+?d/),
		"ababcd",
	),
	"general greedy loop exits at its continuation": run(
		backtracking(/(?:ab|c)+d/),
		"abcabd",
	),

	"string literals with escapes": quoted.map((text) =>
		runAll(/"(?:\\.|[^"\\])*"/g, `${text} ${text}`),
	),
	"string literals in two-byte text": quoted.map((text) =>
		runAll(/"(?:[^"\\]|\\.)*"/g, `\u0101${text} "\u0101b"`),
	),
	"loop over a class in two-byte text": run(/^(?:[a-z]|-\d)*(?=\u0161)/, "ab-1c\u0161d"),
	"loop body with a class between other alternatives": run(
		/^(?:<\w+>|[\w ]|&\w+;)*(.*)/,
		"some words <b>and &amp; more <",
	),
	"another alternative starts inside the class": [
		run(/^(?:[a-z]|q(\d))*!/, "abq1cq!"),
		run(/^(?:q(\d)|[a-z])*$/, "abq1q2cq"),
		run(/^(?:[a-z]|q\d)*!/, "abq1cq!"),
	],
	"the code after the loop starts inside the class": [
		run(/^(?:[a-z]|\d-)*yz/, "xxyzyzy"),
		run(/^(?:[a-z]|\d-)*?yz/, "xxyzyz"),
	],
	"a character that only starts an iteration": run(/^(?:ab|[xy]|-)*(.*)/, "xyabxaxb"),
	"loop at the end of the pattern": [
		run(/a(?:[^b]|b(?=c))*/, "xaxxbcxxbxx"),
		run(/a(?:[^b]|b(?=c))*?/, "xaxxbcxxbxx"),
		run(/(a(?:[^b]|b(?=c))+)/, "xaxxbcxxbxx"),
	],
	"bounded loop with a class alternative": [
		run(/^(?:[a-z]|-\d){2,5}(.*)/, "abcdefgh"),
		run(/^(?:[a-z]|-\d){2,5}?!/, "abcde!"),
		run(/^(?:[a-z]|-\d){2,5}!/, "abcdef!"),
		run(/^(?:[a-z]|-\d){7,}!/, "abcdef!"),
	],
	"class iterations clear the captures of the body": [
		run(/^(?:-(\d)|[a-z])*;/, "ab-1cde;"),
		run(/^(?:-(\d)|[a-z])*;/, "ab-1;"),
		run(/^(?:-(\d)|[a-z])*(?:\1x|(.))/, "a-1bc1x"),
	],
	"loop that a negative lookahead ends": [
		run(/<!--((?:(?!-->)[^])*)-->/, "a <!-- b - c -- d --> e -->"),
		run(/^(?:(?!ab)[a-z])*/, "xaxbab"),
		run(/^(?:(?!$)[a-z])*/, "xyz"),
	],
	"lookahead after the class does not end the iteration": run(
		/^(?:[a-z](?=[a-z])|\d)*/,
		"abc1d2ef",
	),
	"bounded loop inside a loop counts on after a retry": [
		run(/(?:(?:\S|b+){1,4}?\*){1,2}$/, "b*b*b*b*b*b*"),
		run(/^(?:(?:\w|a-){1,2},){2}$/, "aaa,a-a,"),
		run(/(?:(?:\w|a-){2,3}?,)+$/, "abcd,a-bc,abc,"),
	],

	"search that opens with a run": [
		run(/\s+$/, "a   b    c  "),
		run(/\d+(?=px)/, "1234 56em 78px"),
		run(/\d+(?=px)/, "\u0101 1234 56em 78px"),
		run(/(\w+)\s*=/, "some words, then name  = 1"),
		runAll(/(\d+)-(\d+)/g, "12 34-56 78- 9-10"),
	],
	"later start in a run after a failed one": [
		run(/(?<!a)b+c/, "abbbc"),
		run(/(\w+)-\1!/, "xab-ab!"),
		run(/\d{1,3}px/, "12345px"),
		run(/\d{1,3}(?=px)/, "12345px"),
		run(/[aé][aé][aß]*(?=x)/, "aaéx"),
		run(/(?:\d+a|\d+(?=b))/, "12345b"),
	],

	"lookahead that needs a run and what ends it": [
		/^[^]*?(?:(?=[a-z.]+@)|$)/,
		/^[^]*?(?:(?=[a-z.]*@)|$)/,
		/^[^]*?(?:(?=[a-z.]{3,}@)|$)/,
		/^[^]*?(?:(?=[a-z.]{16,}@)|$)/,
		/^[^]*?(?:(?=(?:[a-z.]+)(@))|$)/,
		/^[^]*?(?:(?=[+-][~ ][a-z.]+@)|$)/,
		/^[^]*?(?:(?=[A-Z.]+@)|$)/i,
		/^[^]*?(?:(?=[^@\s]+@)|$)/u,
		/^[^]*?(?:(?=[a-z.]+\u00e9)|$)/,
		/^[^]*?(?:(?=[a-z.]{1,20}@)|$)/,
		/^[^]*?(?: (?=[a-z.]+@)|$)/,
	].map((re) => runSubjects.map((subject) => matchPlace(re, subject))),
	"lookahead whose run ends the input": [
		/^[^]*?(?=\w+$)/,
		/^[^]*?(?=\w+$)/m,
		/^[^]*?(?:(?=\w{2,}$)|-)/,
	].map((re) => runSubjects.map((subject) => matchPlace(re, subject))),
	"lookahead whose run can give characters back": [
		/^[^]*?(?:(?=[a-z.]+x)|$)/,
		/^[^]*?(?:(?=[a-z.]+\.@)|$)/,
		/^[^]*?(?:(?=[a-z.]+(?:|@))|$)/,
		/^[^]*?(?:(?=[a-z.]{1,4}@)|$)/,
		/^[^]*?(?:(?![a-z.]+@)|$)/,
		/^[^]*?(?: (?![a-z.]+@)|$)/,
		/^[^]*?(?:(?=[k.]+\u212a)|$)/iu,
	].map((re) => runSubjects.map((subject) => matchPlace(re, subject))),
	"search for a class at every distance": [/[<>"']/, /[^x]/, /[<>"'](?=.*)/, /x+</].map(
		(re) => withStopAtEachPlace("<").map((subject) => matchPlace(re, subject)),
	),
	"global search without a match resets lastIndex": [/q/g, /[qz]+y/g].map((re) => [
		lastIndexAfterMiss(re, "match"),
		lastIndexAfterMiss(re, "replace", "-"),
		lastIndexAfterMiss(re, "replace", () => "-"),
		lastIndexAfterMiss(re, "replaceAll", "-"),
	]),
	"pattern that is one repeated class": [
		run(/\d+/, "ab 1234 5"),
		run(/\d{2,3}/g, "1 22 4444", 4),
		run(/\d{2,3}/y, "1 22", 1),
		run(/\d{2,3}/y, "1 22", 2),
		run(/\d{1,2}/, "a123"),
		run(/(\d{0,2})-/, "a123-"),
		run(/\d*/, "ab"),
		run(/\d*/g, "ab12", 2),
		run(/[^]{3}/, "ab"),
	],

	...Object.fromEntries(
		[
			["q(\\d?)", "a unit"],
			["(?<name>q)\\d", "a named group"],
			["(q|\\x2d)$", "units that both start one"],
			["(?<=\\x2d)(q)", "a unit behind another"],
			["\\b(q)", "a word"],
			["(q)?$", "a unit or the end"],
			["(^q|1)", "the start or a unit"],
			["^(q|Q1)$", "one of two words"],
			["(Q|k)", "a letter in either case", "i"],
			["^(q|se)$", "a whole word in either case", "i"],
			["([^\\x2d])", "all units but one"],
		].map(([source, name, more = ""]) => [
			`${name} tells where a match begins`,
			["", "g", "y", "gy"].map((flags) => startsOf(source, flags + more)),
		]),
	),

	"named groups in a lookbehind": run(
		/(?<=(?<first>\w)(?<second>\w))-(?<third>\w)/g,
		"ab-c",
	),
	"class sets with neighbouring punctuators": [
		run(/[.,;!?]+/v, "ab?!;c"),
		run(/[^*`&~]+/v, "`ab c*"),
		["[**]", "[a&&&b]", "[a!!]"].map((source) => {
			try {
				return new RegExp(source, "v").source;
			} catch (error) {
				return error.name;
			}
		}),
	],
};

console.log(JSON.stringify(results));
