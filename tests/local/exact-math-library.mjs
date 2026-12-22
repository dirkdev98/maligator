/*
 * Inputs whose result every library with an error below 0.55 ulp rounds alike, because
 * the exact result is further than that from the middle of two doubles. Math libraries
 * may differ elsewhere, as at exp(2 ** -53), exp(-(2 ** -54)) and log2(3).
 */
const special = [NaN, 0, -0, Infinity, -Infinity];
const inputs = {
	exp: [
		...special,
		...[1, -1, 2, -2, 0.5, 10, 100, -100],
		...[Number.MIN_VALUE, -Number.MIN_VALUE, 2 ** -52, 2 ** -54, -(2 ** -53)],
		// Either side of overflow, of the smallest normal result and of underflow to zero.
		...[709.782712893384, 709.7827128933841],
		...[-708.3964185322641, -708.3964185322642, -710, -740],
		...[-745.1332191019411, -745.1332191019412],
	],
	log2: [
		...special,
		...[-1, -Number.MIN_VALUE, 5, 7, 10, Math.E],
		...[1 + 2 ** -52, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE],
		...[3 * Number.MIN_VALUE, 2 ** -1022 - Number.MIN_VALUE],
	],
};
for (const [name, values] of Object.entries(inputs))
	for (const value of values) {
		const result = Math[name](value);
		console.log(name, value, Object.is(result, -0) ? "-0" : String(result));
	}

const inexactPowers = [];
for (let exponent = -1074; exponent < 1024; exponent++)
	if (Math.log2(2 ** exponent) !== exponent) inexactPowers.push(exponent);
console.log("inexact powers", inexactPowers.length, inexactPowers[0]);
console.log("exp(1) is E", Math.exp(1) === Math.E, Math.exp(-1) === 1 / Math.E);
console.log("log2(E) is LOG2E", Math.log2(Math.E) === Math.LOG2E);
