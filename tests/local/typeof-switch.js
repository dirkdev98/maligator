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
