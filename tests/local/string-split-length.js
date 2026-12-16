function fields(value) {
	return value.split(",").length;
}

function pairs(value) {
	return value.split("aa").length;
}

function width(value, extra) {
	const parts = value.split(",");
	return extra ? parts.length + 1 : parts.length;
}

function repeatedLength(value, observe) {
	const parts = value.split(",");
	const first = parts.length;
	observe();
	return [first, parts.length];
}

const scenario = process.env.MAL_TEST_SPLIT_LENGTH;
const inputs =
	scenario === "non-overlapping"
		? ["aaaaa", "a".repeat(400)]
		: scenario === "overridden-method"
			? [{ split: (separator) => ({ length: 41 + separator.length }) }]
			: ["", "a,b,", ",a,,b,", "a,".repeat(200)];
for (let index = 0; index < inputs.length; index++) {
	const input = inputs[index];
	console.log(scenario === "non-overlapping" ? pairs(input) : fields(input));
}
if (scenario === "fields") {
	console.log(width("a,b,", true), width("a,b,", false));
	console.log(JSON.stringify(repeatedLength("a,b,", () => {})));
} else if (scenario === "overridden-method") {
	const effects = [];
	const input = {
		split() {
			effects.push("split");
			let reads = 0;
			return {
				get length() {
					effects.push("length");
					return ++reads;
				},
			};
		},
	};
	console.log(width(input, true), width(input, false));
	console.log(
		JSON.stringify(repeatedLength(input, () => effects.push("observe"))),
		effects.join(","),
	);
}
