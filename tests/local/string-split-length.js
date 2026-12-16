function fields(value) {
	return value.split(",").length;
}

function pairs(value) {
	return value.split("aa").length;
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
