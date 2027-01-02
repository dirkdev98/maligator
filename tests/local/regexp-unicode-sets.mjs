const subjects = [
	"a2b\u{1F600}b",
	"street rhythm2 STREET ſK",
	"xabcab\u{1F600}a",
	"0a9 5_　é",
	"\ud800a\udc00b\ud83d",
	"-&}\u{1F601}ac bc",
	"\u{1F44B}\u{1F3FD}\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u{1F1F3}\u{1F1F1}1\ufe0f\u20e3\u2764\u200d",
];
const specs = {
	subtraction: ["(?<letter>[[a-c]--[b]])(?<digit>2)?", "gv"],
	intersection: ["(?<letter>[[a-c]&&[b-d]])(?<digit>2)?", "gv"],
	consonants: ["([[a-z]--[aeiou]]{2,})(\\d)?", "gv"],
	consonantsIgnoreCase: ["[[a-z]--[aeiou]]+", "giv"],
	foldedWordSubtraction: ["[\\w--[a-r]]", "giv"],
	foldedNestedComplement: ["[[^A-R]&&\\w]", "giv"],
	foldedPropertySubtraction: ["[\\p{Lowercase_Letter}--[A-R]]", "giv"],
	foldedNegativeProperty: ["\\P{Lowercase_Letter}", "giv"],
	foldedWordComplement: ["[\\W]", "giv"],
	foldedStringsIntersection: ["[\\q{AB|BC}&&\\q{ab}]", "giv"],
	wordNotDigit: ["[\\w--\\d]+", "gv"],
	nestedNegation: ["[[^a-z]&&[\\x20-\\x7e]]", "gv"],
	shorthandComplement: ["[\\D&&[0-9a]]", "gv"],
	asciiOnly: ["[[\\s\\w]--[\\x80-\\u{10FFFF}]]+", "gv"],
	singleStrings: ["[\\q{a|\\u00e9|x}\\d]+", "gv"],
	emptyClassString: ["[\\q{}a]", "gv"],
	emptyStringLast: ["[a\\q{|ab|}]", "gv"],
	emptyStringLookbehind: ["(?<=([a\\q{ab|}]))c", "gv"],
	emptyStringBacktracking: ["[a\\q{ab|}]ab", "gv"],
	removedEmptyString: ["[\\q{a|}--\\q{}]", "gv"],
	longestString: ["[\\q{abc|ab|x}]", "gv"],
	longestStringWithSharedEnds: ["[\\q{ab|cab|xab|xabc|b|bcab}]a?", "gv"],
	foldedStrings: ["[\\q{STR|eet|street|Rh|\u017fk}]", "giv"],
	emoji: ["\\p{RGI_Emoji}", "gv"],
	emojiBefore: ["(?<=(\\p{RGI_Emoji}))", "gv"],
	emojiIgnoreCase: ["\\p{RGI_Emoji}+", "giv"],
	emojiOfSomeKinds: ["[[\\p{RGI_Emoji}--\\p{Emoji_Keycap_Sequence}]\\q{1}]", "gv"],
	wholeEmoji: ["^\\p{RGI_Emoji}$", "v"],
	astralString: ["[\\q{\\u{1F600}|a}]+", "gv"],
	property: ["[\\p{ASCII_Hex_Digit}--[a-f]]+", "gv"],
	negatedAstral: ["[^\\d--[5]]", "gv"],
	astralMembers: ["[[\\u{1F600}-\\u{1F601}]--[\\uD83D\\uDE00]]", "gv"],
	loneSurrogate: ["[\\uD800--[a]]", "gv"],
	characterOperands: ["[a--b]c", "gv"],
	escapes: ["[\\-\\&\\q{\\}}]", "gv"],
	sticky: ["[\\w--\\d]", "yv"],
	stickyIgnoreCase: ["[[a-z]--[aeiou]]", "iyv"],
	plain: ["[[a-c]--[b]]2?", "v"],
};
function exec(pattern, subject) {
	const match = pattern.exec(subject);
	return match && { match: [...match], index: match.index, groups: match.groups ?? null };
}
const output = {};
for (const [name, [source, flags]] of Object.entries(specs)) {
	const pattern = new RegExp(source, flags);
	const literalPattern = new RegExp(pattern);
	const results = [];
	for (const subject of subjects) {
		pattern.lastIndex = 0;
		const steps = [];
		for (let i = 0; i < 8; i++) steps.push([pattern.test(subject), pattern.lastIndex]);
		const starts = [];
		for (let start = 0; start <= subject.length + 1; start++) {
			pattern.lastIndex = start;
			starts.push([exec(pattern, subject), pattern.lastIndex]);
		}
		literalPattern.lastIndex = 0;
		results.push({
			steps,
			starts,
			replaced: subject.replace(literalPattern, "<$&>"),
			split: subject.split(literalPattern),
			all: pattern.global
				? [...subject.matchAll(pattern)].map((m) => [m[0], m.index])
				: null,
		});
	}
	output[name] = results;
}
let reused = 0;
const hot = /(?<letter>[[a-c]--[b]])(?<digit>2)?/gv;
for (let i = 0; i < 20000; i++) {
	if (i % 7 === 0) hot.lastIndex = 0;
	if (hot.test(subjects[i % subjects.length])) reused += hot.lastIndex;
}
output.reused = reused;
console.log(JSON.stringify(output));
