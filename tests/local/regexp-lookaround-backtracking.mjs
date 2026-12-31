const results = {
	"failed assertion preserves the enclosing alternative":
		/^(?:(a)(?=(b|bc)d)d|(ab))$/d.exec("ab"),
	"successful assertion stays atomic": /^(?=(a|ab))\1c$/d.exec("abc"),
	"discarded assertion restores captures on outer backtracking":
		/^(?:(?=(ab))aX|\1(ab))$/d.exec("ab"),
	"negative assertion keeps its captures unset": /^(?!(a(?=(b|bc))\2Z))\1\2abc$/d.exec(
		"abc",
	),
	"nested backward and forward assertions preserve wide capture offsets":
		/(?<=(\u{1f600}|\u{1f600}a)(?=a?b))b/du.exec("x😀ab"),
};

function warmed(pattern, subjects, start = 0) {
	for (let round = 0; round < 12; round++) {
		for (const subject of subjects) {
			pattern.lastIndex = start;
			pattern.exec(subject);
		}
	}
	return subjects.map((subject) => {
		pattern.lastIndex = start;
		const match = pattern.exec(subject);
		return {
			captures: match && [...match],
			indices: match?.indices,
			lastIndex: pattern.lastIndex,
		};
	});
}

const matches = Object.fromEntries(
	Object.entries(results).map(([name, match]) => [
		name,
		match && { captures: [...match], indices: match.indices },
	]),
);

console.log(
	JSON.stringify({
		...matches,
		"one-unit alternatives scan through a failed lookahead": warmed(/[;:]|\/(?=\*)/dg, [
			"q/abc/def;",
			"é./*:",
			"q/abc/def",
			"\u{1f600}/*",
		]),
		"deferred wide execution observes surrogate branches": warmed(
			/[\x00-\x1f]|\uD800(?!\uDC00)|(?:^|[^x])\uDC00/dgu,
			["latin1 é", "x\t", "\uD800\uDC00", "x\uD800", "\uDC00"],
		),
		"possible whole-subject matches preserve captures and alternative order": warmed(
			/^(?:(?:(?!(?:^|\/)\.).)*?\/)?((a)|(b))+c$/dy,
			["p/abac", "abc", "aa/bc", ".p/abc", "q".repeat(390) + "/abc"],
		),
		"sticky search uses the requested position and advances lastIndex": warmed(
			/[;:]|\/(?=\*)/dy,
			["ab;z", "ab/q", "ab/*z", "ab"],
			2,
		),
	}),
);
