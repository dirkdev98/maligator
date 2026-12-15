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
