const units = (text) =>
	text === undefined
		? null
		: Array.from({ length: text.length }, (_, index) =>
				text.charCodeAt(index).toString(16),
			).join(" ");

function run(pattern, flags, subject) {
	try {
		const match = new RegExp(pattern, flags).exec(subject);
		return match === null ? null : [match.index, ...Array.from(match, units)];
	} catch (error) {
		return error.name;
	}
}

const each = (patterns, flags, subjects) =>
	patterns.flatMap((pattern) =>
		flags.flatMap((flag) => subjects.map((subject) => run(pattern, flag, subject))),
	);

const frog = "\u{1f438}";

console.log(
	JSON.stringify({
		"a loop over a character the subject's encoding cannot hold matches zero times": each(
			["€?", "a€*b", "a€*?b", "€{0,2}$", "(?:€?|x)b", "€+", "(?<=€?)b", "[^b]€??b"],
			["", "i", "s", "u", "v"],
			["ab", "a", "b", "éb", "a€b"],
		),
		"the halves of a surrogate pair are two characters outside Unicode mode": each(
			[
				`${frog}?`,
				`[${frog}]`,
				`[^${frog}]`,
				`${frog}{2}`,
				"\\ud83d\\udc38?",
				"[\\ud83d\\udc38]+?",
			],
			["", "i", "m", "s"],
			[frog, "\ud83d", "\udc38", "a", `${frog}\udc38`],
		),
		"a surrogate pair is one character in Unicode mode": each(
			[
				`${frog}?`,
				`[${frog}]`,
				`${frog}{2}`,
				"\\ud83d\\udc38?",
				"[\\ud83d\\udc38]+?",
				"\\ud83d",
			],
			["u", "iu", "v"],
			[frog, "\ud83d", "\udc38", "a", `${frog}${frog}`],
		),
		"a lead surrogate escape leaves another escape after it alone": each(
			["\\ud83d\\u0041", "\\ud83d\\u{41}", "\\ud83d\\ud83d", "\\ud83d\\x41"],
			["", "u"],
			["\ud83dA", "\ud83d\ud83d", "\ud83d"],
		),
		"a group name holds an astral character in every mode": each(
			["(?<𝒜>a)\\k<𝒜>", "(?<\\u{1d49c}>a)", "(?<\\ud835\\udc9c>a)", "(?<\\ud835>a)"],
			["", "u"],
			["aa"],
		),
		"a word boundary takes no quantifier": each(
			["\\b*", "\\B?", "\\b{2}", "\\b+?a", "\\b{"],
			["", "u", "v"],
			["a{"],
		),
		"an escaped b in a class is a backspace": each(
			["[\\b]", "[\\b-\\t]", "[\\q{\\b|x}]"],
			["", "u", "v"],
			["\b", "b", "\t"],
		),
		"a code point escape needs Unicode mode": each(
			["\\u{3}", "\\u{41}", "[\\u{41}]", "\\u{110000}", "\\u{}"],
			["", "i", "u"],
			["uuu", "A", "{", "u{}"],
		),
		"escape digits are hexadecimal digits only": each(
			["\\u+041", "\\u{+41}", "\\u004", "\\x+4", "\\u00g1"],
			["", "u"],
			["A", "u+041", "u{{{41}", "u004", "x+4", "u00g1"],
		),
		"case folding outside Unicode mode keeps other characters off ASCII letters": each(
			[
				"k",
				"[k]",
				"\u212a",
				"s",
				"\u017f",
				"[^\u017f]",
				"\\w",
				"[a-z]",
				"\xdf",
				"\u1e9e",
			],
			["i", "iu"],
			["k", "K", "\u212a", "s", "\u017f", "\xdf", "\u1e9e"],
		),
		"case folding outside Unicode mode uses single uppercase characters": each(
			[
				"\xb5",
				"\u03bc",
				"\xff",
				"\u0178",
				"\u1f80",
				"\u1fb3",
				"\u01c5",
				"\u2126",
				"\u03d1",
			],
			["i", "iu"],
			[
				"\xb5",
				"\u039c",
				"\xff",
				"\u0178",
				"\u1f88",
				"\u1fbc",
				"\u01c4",
				"\u01c6",
				"\u03c9",
				"\u03b8",
			],
		),
		"a negated class escape is complemented after its case variants are added": each(
			["\\W", "[\\W]", "[^\\W]", "[^\\w]", "[\\W_]", "\\D", "[^\\D]"],
			["i", "iu", "iv"],
			["s", "S", "k", "\u017f", "\u212a", "_", "1", "-"],
		),
		"a whole-input alternative compares the whole word after selecting its width": [
			"be",
			"beet",
			"beer",
			"Berry",
			"BERrY",
			"beet\n",
			"bé",
			"be\u{100}",
		].map((subject) => [
			/^(?:be|berry|beet|bench|band)$/di.exec(subject)?.indices ?? null,
			new RegExp("^(?:be|berry|beet|bench|band)$", "di").exec(subject)?.indices ?? null,
		]),
		"disjoint alternatives preserve the ranges of their captures": [
			"17.0-3",
			"17.0",
			"17.00",
			"17.9-",
			"0.1",
			"17.0-٣",
		].map(
			(subject) =>
				/^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-(\d+))?$/d.exec(subject)?.indices ?? null,
		),
		"a Unicode lookahead tests the scalar that the run will consume": [
			"",
			"é猫𐐷",
			"🍎a\nÉ",
			"🍎x\nÉ",
			"🍎\uFEFF",
			"\ud800a",
			"a\udfff",
		].map(
			(subject) =>
				/^(?:(?![x]|\uFEFF)[\u0000-\u{10ffff}])*$/du.exec(subject)?.indices ?? null,
		),
		"searching the second unit still rejects a preceding line terminator": [
			"\n/x:猫/a",
			"a\n\r/x",
			"no delimiter",
			"é:",
			":",
			"🍎/",
		].map((subject) => [
			/.[/:]/dg.exec(subject)?.indices ?? null,
			/.[/:]/dy.exec(subject)?.indices ?? null,
		]),
		"a source keeps the pattern when a backslash precedes what it escapes": [
			"\\\n",
			"\\\\\n",
			"\\\r/",
			"\\\u2028[\\\u2029/\n]",
			"\\/",
			"\\\\/",
			"[\\]/]/",
		].map((pattern) => {
			const { source } = new RegExp(pattern);
			return [source, new RegExp(source).source === source];
		}),
	}),
);
