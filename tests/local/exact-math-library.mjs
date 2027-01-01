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

/*
 * Powers of integers. Up to 2 ** 53 every result is exact; past that these are still the
 * nearest double or far from the middle of two.
 */
const powers = [
	...[
		[10, 0],
		[10, 1],
		[10, 7],
		[10, 15],
		[10, 16],
		[10, 22],
	],
	...[
		[-10, 3],
		[-10, 4],
		[-3, 33],
		[3, 33],
		[3, 34],
		[7, 18],
		[7, 19],
	],
	...[
		[208063, 3],
		[208064, 3],
		[94906265, 2],
		[94906267, 2],
	],
	...[
		[2, 52],
		[2, 53],
		[-2, 53],
		[2, 54],
		[2, 1023],
		[2, 1024],
	],
	...[
		[2 ** 53, 1],
		[-(2 ** 53), 1],
		[2 ** 60, 1],
		[2 ** 60, 0],
	],
	...[
		[0, 0],
		[-0, 0],
		[0, 3],
		[-0, 3],
		[-0, 4],
		[-0, 1],
	],
	...[
		[1, 53],
		[-1, 53],
		[-1, 52],
		[1, Infinity],
		[-1, NaN],
		[NaN, 0],
		[Infinity, 3],
	],
	...[
		[1.5, 3],
		[4, 0.5],
		[2, -3],
		[-8, 3.5],
		[-0, -3],
	],
];
for (const [base, exponent] of powers)
	for (const result of [Math.pow(base, exponent), base ** exponent])
		console.log("pow", base, exponent, Object.is(result, -0) ? "-0" : String(result));

const inexactPowers = [];
for (let exponent = -1074; exponent < 1024; exponent++)
	if (Math.log2(2 ** exponent) !== exponent) inexactPowers.push(exponent);
console.log("inexact powers", inexactPowers.length, inexactPowers[0]);
console.log("exp(1) is E", Math.exp(1) === Math.E, Math.exp(-1) === 1 / Math.E);
console.log("log2(E) is LOG2E", Math.log2(Math.E) === Math.LOG2E);
