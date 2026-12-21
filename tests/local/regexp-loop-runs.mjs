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
const text = `${line} ${line} ${line}`;

// A slice of a flat two-byte string keeps its parent's encoding, so this ASCII
// text reaches the matcher as UTF-16 code units.
function twoByteSlice(ascii) {
	const parent = String.fromCharCode(
		0x2019,
		...Array.from(ascii, (char) => char.charCodeAt(0)),
	);
	return parent.slice(1);
}

function captureLength(re, subject) {
	return re.exec(subject)?.[1].length ?? null;
}

const offsets = Array.from({ length: 70 }, (_, offset) => offset);
const padding = "\n" + "y".repeat(20);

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
		"ASCII runs in two-byte strings match like byte subjects": [
			match(
				/^((?:.|\n(?!#))+?)\n(=+|-+)(?:\n|$)/d,
				twoByteSlice(text + "\n=\nmore\n---"),
			),
			match(/^((?:.|\n(?!#))+)\n(=+|-+)(?:\n|$)/d, twoByteSlice(text + "\n=\nmore\n---")),
			match(
				/^((?:.|\n(?!#))+?)\n(=+|-+)(?:\n|$)/du,
				twoByteSlice(text + "\n=\nmore\n---"),
			),
			match(/^((?:.|\n(?!#)){40,70}?)\n=/d, twoByteSlice("x".repeat(69) + "\n=")),
			match(/^((?:.|\n(?!#)){40,70}?)\n=/d, twoByteSlice("x".repeat(71) + "\n=")),
		],
		"two-byte runs end at the right unit at every offset across scan blocks": offsets.map(
			(offset) => [
				captureLength(
					/^((?:.|\n(?!#))*?)\n=/,
					twoByteSlice("x".repeat(offset) + "\n=" + padding),
				),
				captureLength(/^((?:.|\n(?!#))*?)\n=/, "x".repeat(offset) + "\u2019xxxxx\n="),
				captureLength(
					/^((?:[^\n\u2019]|\n(?!#))*)/,
					"x".repeat(offset) + "\u2019" + padding,
				),
				captureLength(
					/^((?:.|\n(?!#)){0,40})/,
					twoByteSlice("x".repeat(offset) + padding),
				),
			],
		),
		"a non-Latin-1 character inside a run continues the run": [
			match(/^((?:.|\n(?!#))+?)\n(=+|-+)/d, line + "\u2019" + line + "\n=\n"),
			match(/^((?:.|\n(?!#))+)\n(=+|-+)/d, line + "\u2026" + line + "\n-\n"),
			match(/^((?:.|\n(?!#))+?)\n(=+|-+)/d, line + "\u2028" + line + "\n=\n"),
		],
		"a non-Latin-1 character right after a run ends it at the exit or the body": [
			match(/^((?:.|\n(?!#))+?)\n=/d, line + "\u2026\n="),
			match(/^((?:[^\n\u2019]|\n(?!#))+?)\u2019/d, line + "\u2019 rest"),
			match(/^((?:[^\n\u2019]|\n(?!#))+)\u2019/d, line + "\u2019 rest"),
			match(/^((?:[^\n\u2019]|\n(?!#))+)x/d, line + "\u2019x"),
		],
		"case-insensitive two-byte runs stop at both cases and Unicode folds": [
			match(/^((?:[^k\n]|\n(?!#))+?)k/di, line + "K\u2019"),
			match(/^((?:[^k\n]|\n(?!#))+?)k/diu, line + "\u212a" + line + "k"),
			match(/^((?:[^k\n]|\n(?!#))+?)k/di, line + "\u2019" + line + "k"),
		],
		"surrogate pairs count as one repetition only in Unicode mode": [
			match(/^((?:.|\n(?!#)){40})\n=/du, "x".repeat(39) + "\u{1f642}\n="),
			match(/^((?:.|\n(?!#)){40})\n=/d, "x".repeat(39) + "\u{1f642}\n="),
			match(/^((?:.|\n(?!#))+)\n=/du, line + "\u{1f642}" + line + "\n="),
			match(/^((?:.|\n(?!#))+?)\n=/du, line + "\ud83d" + line + "\n="),
		],
		"sticky two-byte runs reset on misses and keep lookbehind context": [
			match(/((?:.|\n(?!#))+?)\n(=+|-+)/dy, "\u2019" + line + "\n=", 5),
			match(/((?:.|\n(?!#))+?)\n(=+|-+)/dy, "\u2019" + line + " no underline", 5),
			match(/(?<=\u2019)((?:.|\n(?!#))+?)\n=/dy, "\u2019" + line + "\n=", 1),
			match(/(?<=\u2019)((?:.|\n(?!#))+?)\n=/dy, "\u2019" + line + "\n=", 2),
			match(/((?:.|\n(?!#))+?)(?<=\d)\n=/dg, "\u2019" + line + "\n=", 3),
		],
	}),
);
