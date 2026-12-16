function hash(bytes) {
	let state = 14695981039346656037n;
	for (let i = 0; i < bytes.length; i++)
		state = BigInt.asUintN(64, (state ^ BigInt(bytes[i])) * 1099511628211n);
	return String(state);
}

function signed(value) {
	return String(BigInt.asIntN(17, (BigInt(value) + 18446744073709551629n) * -19n));
}

function masked(value) {
	try {
		return Number((BigInt(value) - 18446744073709551629n) & 1048575n);
	} catch (error) {
		return error.name;
	}
}

function pair(left, right) {
	try {
		return String(BigInt.asUintN(64, (BigInt(left) ^ 32n) | BigInt(right)));
	} catch (error) {
		return error.name;
	}
}

function shared(value) {
	const converted = BigInt(value);
	return [String(BigInt.asUintN(64, converted + 5n)), String(converted)];
}

function lcg(count, negative) {
	let state = negative ? -1n : 2n ** 70n;
	for (let i = 0; i < count; i++)
		state = BigInt.asUintN(64, state * 6364136223846793005n + 1442695040888963407n);
	return state;
}

function nested(count) {
	const values = [];
	for (let run = 0; run < 3; run++) {
		let state = BigInt(run) + 2n ** 70n;
		for (let i = 0; i < count; i++) state = BigInt.asUintN(32, state * 7n - 11n);
		values.push(String(state));
	}
	return values.join(",");
}

function retryAfterThrow(count, values) {
	const results = [];
	for (let run = 0; run < 3; run++) {
		try {
			let state = BigInt(run) + 2n ** 70n;
			for (let i = 0; i < count; i++)
				state = BigInt.asIntN(17, state * 13n - BigInt(values[run][i]));
			results.push(String(state));
		} catch (error) {
			results.push(error.name);
		}
	}
	return results.join(",");
}

function discard(values) {
	let state = 27n;
	for (let i = 0; i < values.length; i++)
		state = BigInt.asUintN(64, BigInt(values[i]) * 19n + state);
}

function signed64(count) {
	let state = 9223372036854775807n;
	for (let i = 0; i < count; i++) state = BigInt.asIntN(64, state + 2n);
	return state;
}

function readOldState(count) {
	let state = 1n;
	for (let i = 0; i < count; i++) {
		if (state === 0n) break;
		state = BigInt.asUintN(64, state - 1n);
	}
	return state;
}

function breakWithState(count, stop) {
	let state = 1n;
	for (let i = 0; i < count; i++) {
		if (stop(i)) break;
		state = BigInt.asUintN(64, state * 5n + 7n);
	}
	return state;
}

function catchState(count, values) {
	let state = 1n;
	try {
		for (let i = 0; i < count; i++)
			state = BigInt.asUintN(64, state * 5n + BigInt(values[i]));
	} catch {
		return state;
	}
	return state;
}

function* generateState(count) {
	let state = 1n;
	for (let i = 0; i < count; i++) {
		state = BigInt.asUintN(64, state * 5n + 7n);
		yield i;
	}
	yield state;
}

function observeFinish(count, observe) {
	let state = 1n;
	for (let i = 0; i < count; i++) {
		state = BigInt.asUintN(64, state * 5n + 7n);
		observe(state);
	}
	return state;
}

async function hashBeforeAwait(bytes) {
	let state = 14695981039346656037n;
	for (let i = 0; i < bytes.length; i++)
		state = BigInt.asUintN(64, (state ^ BigInt(bytes[i])) * 1099511628211n);
	await 0;
	return state;
}

async function hashAcrossAwait(bytes) {
	let state = 14695981039346656037n;
	for (let i = 0; i < bytes.length; i++) {
		state = BigInt.asUintN(64, (state ^ BigInt(bytes[i])) * 1099511628211n);
		await 0;
	}
	return state;
}

async function wrapWithHandler(values) {
	let state = 1n;
	try {
		for (let i = 0; i < values.length; i++)
			state = BigInt.asIntN(17, state * -19n + BigInt(values[i]));
	} catch {
		return state;
	}
	await 0;
	return state;
}

async function wrapUntilReturn(count, stop) {
	let state = 1n;
	for (let i = 0; i < count; i++) {
		if (i === stop) return state;
		state = BigInt.asUintN(64, state * 5n + 7n);
	}
	await 0;
	return state;
}

async function throwAfterLoop(count, shouldThrow) {
	let value = -1n;
	for (let i = 0; i < count; i++) value = BigInt.asUintN(32, value * 7n + 11n);
	try {
		if (shouldThrow) throw 0;
	} catch {
		value ^= 3n;
	}
	await 0;
	return value;
}

async function wrapAfterResume(count) {
	await 0;
	let state = 9223372036854775807n;
	for (let i = 0; i < count; i++) state = BigInt.asIntN(64, state + 2n);
	await 0;
	return state;
}

const bytes = new Uint8Array([0, 255, 7, 128, 1, 200]);
console.log(hash(bytes));
for (const value of [
	-0,
	-11,
	2147483648,
	2 ** 63 - 1024,
	-(2 ** 63) + 1024,
	2 ** 63,
	-(2 ** 63),
	2 ** 63 + 2048,
	2 ** 70,
	"987654321654321",
	true,
	false,
]) {
	console.log(signed(value), masked(value), pair(value, 3));
}

let calls = 0;
const counted = {
	valueOf() {
		calls++;
		return 117;
	},
};
for (const value of [0.25, NaN, Infinity, -Infinity]) {
	console.log(masked(value), pair(value, counted), calls);
	console.log(pair(counted, value), calls);
}
console.log(signed(counted), calls, shared(counted).join(","), calls);

for (const count of [0, 1, 5]) {
	console.log(
		String(lcg(count, true)),
		String(lcg(count, false)),
		String(signed64(count)),
	);
	console.log(nested(count));
	console.log(
		retryAfterThrow(count, [
			[21, 21, 21, 21, 21],
			[1, 2.5],
			[21, 21, 21, 21, 21],
		]),
	);
}
discard([1, 2, 3]);
try {
	discard([1, 2, 0.5]);
} catch (error) {
	console.log(error.name);
}
console.log(String(readOldState(3)), String(breakWithState(5, (i) => i === 3)));
console.log(String(catchState(6, [1, 2, 0.25, 4, 5, 6])));
console.log([...generateState(4)].join(","));
const observed = [];
console.log(
	String(observeFinish(4, (value) => observed.push(String(value)))),
	observed.join(","),
);

console.log(
	String(await hashBeforeAwait(new Uint8Array())),
	String(await hashBeforeAwait(bytes)),
);
console.log(String(await hashAcrossAwait(bytes)));
console.log(
	String(await wrapWithHandler([1, 2, 0.25])),
	String(await wrapWithHandler([1, 2, 3])),
);
console.log(String(await wrapUntilReturn(5, 3)), String(await wrapUntilReturn(5, -1)));
console.log(
	String(await throwAfterLoop(4, true)),
	String(await throwAfterLoop(4, false)),
);
console.log(String(await wrapAfterResume(0)), String(await wrapAfterResume(4)));
