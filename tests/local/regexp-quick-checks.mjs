function run(re, subject, lastIndex = 0) {
	re.lastIndex = lastIndex;
	const match = re.exec(subject);
	return {
		captures: match && [...match],
		index: match?.index,
		lastIndex: re.lastIndex,
	};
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
};

console.log(JSON.stringify(results));
