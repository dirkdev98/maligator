function match(re, subject, start = 0) {
	re.lastIndex = start;
	const result = re.exec(subject);
	return result === null
		? { lastIndex: re.lastIndex }
		: {
				match: Array.from(result),
				index: result.index,
				indices: result.indices,
				lastIndex: re.lastIndex,
			};
}

const line = "A long ASCII line with punctuation, whitespace, and digits 1234";

console.log(
	JSON.stringify({
		"lazy runs preserve the first successful exit and its capture": [
			match(/^((?:.|\n(?!#))+?)\n(=+|-+)(?:\n|$)/d, line + "\n=\nmore\n---"),
			match(/^((?:.|\n(?!#))+?)\n(=+|-+)(?:\n|$)/d, line + "\n==x\nnext\n---"),
		],
		"runs honor lower and upper repetition bounds": [
			match(/^((?:.|\n(?!#)){3,5}?)\n=/d, "ab\n="),
			match(/^((?:.|\n(?!#)){3,5}?)\n=/d, "abc\n="),
			match(/^((?:.|\n(?!#)){3,5}?)\n=/d, "abcde\n="),
			match(/^((?:.|\n(?!#)){3,5}?)\n=/d, "abcdef\n="),
		],
		"greedy runs preserve the last successful exit across an alternative": [
			match(/^((?:.|\n(?!#))+)\n(=+|-+)(?:\n|$)/d, line + "\n=\nmore\n---"),
			match(/^((?:.|\n(?!#))+)\n(=+|-+)(?:\n|$)/d, line + "\n=\n# ---"),
		],
		"overlapping alternatives and captures remain available after failure": [
			match(/^(?:(.)|a\d){1,2}\n=/d, "a1b\n="),
			match(/^((?:.|ab){1,2})\n=/d, "abc\n="),
		],
		"lazy runs may exit where the body can also consume the character": [
			match(/^((?:.|\n(?!#))+?)=/d, line + "=first=second"),
		],
		"disjoint greedy continuations preserve captures and alternate on failure": [
			match(/^(?:([a-z]+)(@)(?=\d)|([a-z]+)@)/d, "token@8"),
			match(/^(?:([a-z]+)(@)(?=\d)|([a-z]+)@)/d, "token@x"),
			match(/^(?:([a-z]{2,4})(@)|([a-z]+)$)/d, "abcdef"),
			match(/^(?:([a-z]+)(@)|([a-z]+)$)/d, "abcdef"),
		],
		"greedy continuations can overlap or match empty": [
			match(/^([a-z]+)([a-z]@)/d, "token@"),
			match(/^([a-z]+)([a-z]@)?/d, "token@"),
			match(/^([a-z]+)(?=$|n)/d, "token!"),
		],
		"sticky runs retain the full subject for lookbehind and reset on misses": [
			match(/(?<=:)((?:.|\n(?!#))+?)\n(=+|-+)/dy, ":" + line + "\n=", 1),
			match(/(?<=:)((?:.|\n(?!#))+?)\n(=+|-+)/dy, ":" + line + "\n=", 2),
			match(/(?<=([a-z]+)@)\d/dg, "word@1 word@2", 7),
		],
		"wide runs preserve code-point bounds and line terminators": [
			match(/^((?:.|\n(?!#)){2,3}?)\n=/du, "a🙂b\n="),
			match(/^((?:.|\n(?!#)){2,3}?)\n=/d, "a🙂b\n="),
			match(/^((?:.|\n(?!#))+?)\n=/du, "é\u2028\n="),
			match(/^((?:.|\n(?!#))+?)\n=/du, "é\u00ff\n="),
		],
	}),
);
