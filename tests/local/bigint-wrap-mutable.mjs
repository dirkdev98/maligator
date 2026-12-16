async function wrapBeforeAwait(count) {
	let state = 1n;
	for (let i = 0; i < count; i++) state = BigInt.asUintN(64, state * 5n + BigInt(i));
	await 0;
	return state;
}

const wrap = BigInt.asUintN;
let calls = 0;
BigInt.asUintN = (width, value) => {
	calls++;
	return wrap(width, value) + 1n;
};
try {
	console.log(String(await wrapBeforeAwait(5)), calls);
} finally {
	BigInt.asUintN = wrap;
}
