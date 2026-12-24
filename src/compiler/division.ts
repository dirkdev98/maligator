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
