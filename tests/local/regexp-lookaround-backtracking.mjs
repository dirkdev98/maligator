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

console.log(
	JSON.stringify(
		Object.fromEntries(
			Object.entries(results).map(([name, match]) => [
				name,
				match && { captures: [...match], indices: match.indices },
			]),
		),
	),
);
