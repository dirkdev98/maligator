// Patterns whose first characters give no start predicate but which contain a
// literal at a bounded distance from the match start, next to look-alikes that
// must not use one. Every operation runs on ASCII, Latin-1 and UTF-16 subjects.
const patterns = {
	quotedDate: String.raw`(^|[^\\])"\\\/Date\((-?[0-9]+)\)\\\/"`,
	wordBounded: String.raw`\bneedle\b`,
	anyBefore: String.raw`.needle`,
	optionalGroup: String.raw`(a|bc)?needle`,
	boundedClass: String.raw`[a-z]{2,4}needle(\d)`,
	spaceDelimited: String.raw`(?:^|\s)needle(?:\s|$)`,
	lineEnd: String.raw`.needle$`,
	unbounded: String.raw`x*needle`,
	lookahead: String.raw`(?=.n)\Sneedle`,
	lookbehind: String.raw`(?<=a)\Sneedle`,
	backreference: String.raw`(\w)\1needle`,
	twoLiterals: String.raw`.ne(e)dle.?haystack`,
	nonAscii: String.raw`.?é€`,
	loneSurrogate: String.raw`.\ud800x`,
	dense: String.raw`.?aa`,
	emptyTail: String.raw`.needle|`,
};
const flagSets = ["", "gi", "gm", "gu", "gv", "gd"];
const needle = "needle";
const subjects = {
	start: `${needle} tail`,
	second: `"${needle}"`,
	end: `head ${needle}`,
	absent: "no literal here at all, only noise ".repeat(3),
	repeated: `a${needle} bc${needle}1 xx${needle}2 ${needle}\n${needle} aa${needle}x`,
	multiline: `one\n${needle}\ntwo ${needle}\n${needle}`,
	caseVariant: `NEEDLE Needle ${needle.toUpperCase()}1 ab${needle.toUpperCase()}`,
	date: String.raw`{"a":"\/Date(123)\/","b":\"\/Date(-4)\/",""\/Date(9)\/"}`,
	dateLatin1: String.raw`é{"a":"\/Date(123)\/","b":\"\/Date(-4)\/"}`,
	dateWide: String.raw`‰{"a":"\/Date(123)\/","b":\"\/Date(-4)\/"}‰`,
	latin1: `é${needle} ü${needle}3 xé€ aé€`,
	wide: `‰${needle} Σ${needle}4 é€ ‰é€`,
	pairs: `😀${needle} 😀😀${needle}5 😀é€`,
	loneSurrogates: `\ud800x a\ud800x \udc00\ud800x ${needle}`,
	dense: "a".repeat(24) + "b" + "a".repeat(3),
	denseWide: "‰" + "a".repeat(24),
	literalAtEnd: `${"x".repeat(12)}${needle}`,
	literalSplitAtEnd: `${"x".repeat(12)}needl`,
};
// Escapes every unit outside printable ASCII without RegExp, so lone surrogates
// survive the comparison and the encoder does not exercise the code under test.
const codeUnits = (text) => {
	if (text === undefined || text === null) return null;
	let printable = true;
	for (let index = 0; printable && index < text.length; index++) {
		const unit = text.charCodeAt(index);
		printable = unit >= 0x20 && unit < 0x7f && unit !== 0x5c;
	}
	if (printable) return text;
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
		? [
				match.index,
				Array.from(match, codeUnits),
				match.indices ? Array.from(match.indices) : null,
				pattern.lastIndex,
			]
		: [null, pattern.lastIndex];

function compile(source, flags) {
	try {
		return new RegExp(source, flags);
	} catch (error) {
		return error.constructor.name;
	}
}

function run(source, flags, subject) {
	const probe = compile(source, flags);
	if (typeof probe === "string") return probe;
	const rows = {};
	const execs = [];
	const pattern = compile(source, flags);
	for (let guard = 0; guard < 16; guard++) {
		const before = pattern.lastIndex;
		const match = pattern.exec(subject);
		execs.push(describe(match, pattern));
		if (!match || !(pattern.global || pattern.sticky)) break;
		if (match[0].length === 0) pattern.lastIndex = before + 1;
	}
	rows.exec = execs;
	const starts = [0, 1, subject.length - needle.length - 1];
	rows.sticky = starts.map((start) => {
		const sticky = compile(source, `${flags.replace(/[gy]/g, "")}y`);
		sticky.lastIndex = start;
		return [start, describe(sticky.exec(subject), sticky)];
	});
	rows.replace = codeUnits(subject.replace(compile(source, flags), "[$&|$1]"));
	rows.split = subject.split(compile(source, flags)).map(codeUnits);
	rows.search = subject.search(compile(source, flags));
	if (flags.includes("g")) {
		rows.replaceAll = codeUnits(
			subject.replaceAll(
				compile(source, flags),
				(match, ...rest) => `<${match.length}@${rest.at(-2)}>`,
			),
		);
	}
	const tester = compile(source, flags);
	rows.test = [tester.test(subject), tester.lastIndex];
	return rows;
}

// GC stress runs take every `stride`th pattern and flag combination.
const stride = Number(process.env.REGEXP_INNER_LITERAL_STRIDE ?? 1);
const output = {};
let combination = 0;
for (const [patternName, source] of Object.entries(patterns))
	for (const flags of flagSets) {
		if (combination++ % stride !== 0) continue;
		const rows = {};
		for (const [subjectName, subject] of Object.entries(subjects))
			rows[subjectName] = run(source, flags, subject);
		output[`${patternName}/${flags || "none"}`] = rows;
	}
console.log(JSON.stringify(output));
