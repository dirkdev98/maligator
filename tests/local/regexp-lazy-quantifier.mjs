function observe(pattern, subject, start) {
	pattern.lastIndex = start;
	const match = pattern.exec(subject);
	return {
		match: match && [...match],
		index: match?.index,
		groups: match?.groups,
		indices: match?.indices,
		lastIndex: pattern.lastIndex,
	};
}

function overlappingSubjects() {
	const pattern = /(?<=^|!)\s(?<letter>[a-z])(?=!)/dy;
	const base = ">>\u00a0a! b!" + "word ".repeat(128);
	return [
		observe(pattern, base.slice(5), 0),
		observe(pattern, base.slice(2), 0),
		observe(pattern, base.slice(6), 0),
	];
}

console.log(
	JSON.stringify({
		firstContinuation: observe(
			/^(?<fence>`{3,})\n(?<body>[\s\S]*?)\n\1(?=\n|$)/dg,
			"```\nfirst\n```\n" + "later\n".repeat(4096) + "```",
			0,
		),
		stickyAtLimit: observe(/(?<body>[^!]{1,3}?)END(?=\.)/dy, ">>abcEND.", 2),
		stickyBeyondLimit: observe(/(?<body>[^!]{1,3}?)END(?=\.)/dy, ">>abcdEND.", 2),
		stickyAtClassBoundary: observe(/(?<body>[^!]{1,3}?)END(?=\.)/dy, ">>a!END.", 2),
		zeroLength: observe(/(?<body>[^!]*?)(?=!)/dy, ">>!END.", 2),
		backwardUnicode: observe(/(?<=A(?<body>.{1,2}?))B/du, "A🐚λB", 0),
		overlappingSubjects: overlappingSubjects(),
	}),
);
