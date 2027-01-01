function dispatch(read) {
	switch (typeof read()) {
		case "number":
			return 1;
		case "string":
			return 2;
		case "function":
			return 3;
		default:
			return 4;
	}
}

let reads = 0;
const values = [1, 2, 3];
const read = () => {
	reads++;
	return values[2] + 1;
};
for (const value of [3, "three", undefined]) {
	values[2] = value;
	console.log(dispatch(read));
}
values.length = 2;
console.log(dispatch(read), reads);
console.log(
	dispatch(() => read),
	dispatch(() => null),
);
try {
	dispatch(() => {
		throw new RangeError();
	});
} catch (error) {
	console.log(error.name);
}

// The text is wanted on the failing path alone, and in both of these at once.
function requireText(value) {
	if (typeof value !== "string")
		throw new TypeError(`Expected text, got ${typeof value}`);
	return value.length;
}
function describe(value) {
	const kind = typeof value;
	return kind === "string" ? `${kind}:${value.length}` : `${typeof value}/${kind}`;
}
for (const value of [1.5, "text", undefined, null, true, 10n, Symbol("s"), [], read]) {
	console.log(describe(value));
	try {
		console.log(requireText(value));
	} catch (error) {
		console.log(error.message);
	}
}
