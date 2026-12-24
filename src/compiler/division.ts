/**
 * The multiplier and shift that turn signed 64-bit division by `divisor` (at least
 * 2) into SMULH, an add when the multiplier is negative as a signed word, an
 * arithmetic shift and a correction toward zero: Hacker's Delight's signed magic
 * numbers, exact for every int64 dividend.
 */
export function divisionMagic(divisor: bigint): { multiplier: bigint; shift: number } {
	const two63 = 1n << 63n;
	const anc = two63 - 1n - (two63 % divisor);
	let p = 63;
	let q1 = two63 / anc;
	let r1 = two63 - q1 * anc;
	let q2 = two63 / divisor;
	let r2 = two63 - q2 * divisor;
	let delta: bigint;
	do {
		p++;
		q1 *= 2n;
		r1 *= 2n;
		if (r1 >= anc) {
			q1++;
			r1 -= anc;
		}
		q2 *= 2n;
		r2 *= 2n;
		if (r2 >= divisor) {
			q2++;
			r2 -= divisor;
		}
		delta = divisor - r2;
	} while (q1 < delta || (q1 === delta && r1 === 0n));
	return { multiplier: BigInt.asUintN(64, q2 + 1n), shift: p - 64 };
}

/**
 * The same for int32 division by `divisor` (at least 2), as a 64-bit product, an arithmetic
 * shift and a correction toward zero. The multiplier fits 32 bits unsigned, so the product
 * with a sign-extended dividend fits 64 bits signed.
 */
export function divisionMagic32(divisor: number): { multiplier: number; shift: number } {
	// Rounded up, also for an exact quotient, so that the product of a negative dividend is
	// always below its quotient and the correction by one is right.
	const shift = 31 + Math.ceil(Math.log2(divisor));
	return { multiplier: Number((1n << BigInt(shift)) / BigInt(divisor) + 1n), shift };
}
