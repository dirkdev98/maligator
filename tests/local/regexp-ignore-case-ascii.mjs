// Ignore-case patterns on ASCII subjects, which the byte backend matches without the
// u flag, next to Latin-1 and UTF-16 subjects that stay on the UTF-16 backend.
const patterns = {
	literal: String.raw`needle`,
	mixedLiteral: String.raw`NeEdLe\d`,
	lowerRange: String.raw`[a-z]+`,
	upperRange: String.raw`[A-Z]{2,}`,
	negatedRange: String.raw`[^a-z]+`,
	acrossCase: String.raw`[A-z]+`,
	betweenCases: String.raw`[\[-\x60]+`,
	word: String.raw`\b\w+\b`,
	nonWord: String.raw`\W+`,
	backreference: String.raw`(\w)\1`,
	repeatedWord: String.raw`\b(\w+)\s+\1\b`,
	namedBackreference: String.raw`(?<c>[a-z])x\k<c>`,
	lookbehindBackreference: String.raw`(?<=\1(\w))x`,
	alternation: String.raw`cat|DOG|s`,
	anchored: String.raw`^abc$`,
	latin1Letter: String.raw`\u00e9`,
	latin1Range: String.raw`[\u00e0-\u00fe]+`,
	escapedLetter: String.raw`\x4b\x73`,
};
const flagSets = ["i", "gi", "gim", "iy", "giu"];
const subjects = {
	needles: "Needle NEEDLE needle1 NeEdLe2 nEEDLE",
	letters: "AaBb [\\]^_` zZ 09",
	repeated: "the The THE the  is Is",
	ks: "kK sS Ks sk",
	crosses: "x Xx aAx bBX AxA axA",
	mixed: "abcABC123_-! cat Dog DOG",
	multiline: "abc\nABC\nxyz\naBc",
	empty: "",
	latin1: "\u00e9 Needle \u00c9 the THE",
	wide: "\u2030 the THE \u03a3 cat",
};
// Escapes every unit outside printable ASCII without RegExp, so the encoder does
// not exercise the code under test.
const codeUnits = (text) => {
	if (text === undefined || text === null) return null;
	let out = "";
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		out +=
			unit >= 0x20 && unit < 0x7f && unit !== 0x5c
				? text[index]
				: `\\${unit.toString(16).padStart(4, "0")}`;
	}
	return out;
};
const describe = (match, pattern) =>
	match
		? [match.index, Array.from(match, codeUnits), pattern.lastIndex]
		: [null, pattern.lastIndex];

const stride = Number(process.env.REGEXP_IGNORE_CASE_ASCII_STRIDE ?? 1);
const results = {};
let index = 0;
for (const [patternName, source] of Object.entries(patterns)) {
	for (const flags of flagSets) {
		for (const [subjectName, subject] of Object.entries(subjects)) {
			if (index++ % stride !== 0) continue;
			const pattern = new RegExp(source, flags);
			const result = {};
			const matches = [];
			for (let guard = 0; guard < 16; guard++) {
				const match = pattern.exec(subject);
				matches.push(describe(match, pattern));
				if (!match || !pattern.global) break;
				if (match[0] === "") pattern.lastIndex++;
			}
			result.exec = matches;
			pattern.lastIndex = 0;
			result.test = pattern.test(subject);
			pattern.lastIndex = 0;
			result.replace = codeUnits(subject.replace(pattern, "<$&>"));
			result.split = subject.split(pattern).map(codeUnits);
			pattern.lastIndex = 0;
			result.search = subject.search(pattern);
			results[`${patternName}/${flags}/${subjectName}`] = result;
		}
	}
}
console.log(JSON.stringify(results));
