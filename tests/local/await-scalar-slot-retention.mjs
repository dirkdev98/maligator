async function twice(input) {
	const held = input | 0;
	await 0;
	await 1;
	return held;
}

async function withObject(input) {
	const held = input | 0;
	const inspect = { input };
	await 0;
	await 1;
	console.log("object", JSON.stringify(inspect));
	return held;
}

async function phases(input) {
	const first = input | 0;
	await 0;
	console.log("first", first);
	const second = (input + 1) | 0;
	await 1;
	return second;
}

async function guarded(input) {
	const held = input | 0;
	try {
		await 0;
		await Promise.reject("rejected");
	} finally {
		console.log("finally", held);
	}
}

for (const value of [2, -9, 2147483647]) {
	console.log("twice", await twice(value));
	console.log("held", await withObject(value));
	console.log("second", await phases(value));
	try {
		await guarded(value);
	} catch (error) {
		console.log(error);
	}
}
