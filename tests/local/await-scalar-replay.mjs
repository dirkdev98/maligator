async function sum(input, gate) {
	const i = input | 0;
	const half = i * 0.5;
	const next = i + 1;
	await gate;
	return i + half + next;
}

async function protectedSum(input, gate) {
	const i = input | 0;
	const next = i + 1;
	try {
		await gate;
	} finally {
		console.log("finally", next);
	}
	return i + next;
}

let coercions = 0;
for (const value of [2, 2147483647, -2147483648, -9]) {
	console.log(
		await sum(
			{
				valueOf() {
					coercions++;
					return value;
				},
			},
			0,
		),
	);
}
console.log("coercions", coercions);
try {
	await protectedSum(2147483647, Promise.reject("rejected"));
} catch (error) {
	console.log(error);
}

async function updatedInput(input) {
	let i = input | 0;
	const half = i * 0.5;
	i = (i + 1) | 0;
	await 0;
	return i + half;
}
console.log("updated input", await updatedInput(2147483647), await updatedInput(-4));
