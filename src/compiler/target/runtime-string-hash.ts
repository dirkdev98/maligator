/**
 * The runtime's content hash of a string's UTF-16 code units, as
 * `mal_string_hash_slow` in runtime/src/heap_string.c caches it. Emitted and wire
 * string constants carry it, so an isolate interns its image strings without
 * hashing them. A value that differs from the runtime's splits one property name
 * into two atoms.
 */
export function runtimeStringHash(units: ReadonlyArray<number>): bigint {
	const [high, low] =
		units.length >= LONG_HASH_THRESHOLD ? longHash(units) : shortHash(units);
	return (BigInt(high) << 32n) | BigInt(low);
}

const LONG_HASH_THRESHOLD = 64;
const TWO_32 = 0x1_0000_0000;
const TWO_25 = 0x200_0000;

/** 64-bit FNV-1a over each unit's low then high byte, masked to the 57 cached bits. */
function shortHash(units: ReadonlyArray<number>): [number, number] {
	let high = 0xcbf29ce4;
	let low = 0x84222325;
	for (const unit of units) {
		for (const byte of [unit & 0xff, unit >>> 8]) {
			low = (low ^ byte) >>> 0;
			const product = low * 0x1b3;
			const carry = Math.floor(product / TWO_32);
			high = (Math.imul(high, 0x1b3) + carry + (low << 8)) >>> 0;
			low = product >>> 0;
		}
	}
	return [high & (TWO_25 - 1), low];
}

/**
 * hash = (hash * (2^40 + 435) + unit + 1) mod (2^57 - 13) per unit, from the
 * runtime's seed. The runtime unrolls eight units with the multiplier's powers;
 * the modular result is the same. The state stays as 25 high and 32 low bits,
 * and every partial product stays below 2^53, so doubles compute it exactly;
 * BigInt arithmetic per unit made wire encoding of long strings costly.
 */
function longHash(units: ReadonlyArray<number>): [number, number] {
	let high = 0x1f29ce4;
	let low = 0x84222846;
	for (const unit of units) {
		// 2^57 = 13 (mod p): reduce high * 2^72, low * 2^40 and high * 435 * 2^32.
		const lowTop = low >>> 17;
		const lowBottom = low & 0x1ffff;
		const highProduct = high * 435;
		const highProductTop = Math.floor(highProduct / TWO_25);
		const small =
			high * 425_984 + low * 435 + 13 * lowTop + 13 * highProductTop + unit + 1;
		const smallTop = Math.floor(small / TWO_32);
		const sumHigh = lowBottom * 256 + (highProduct - highProductTop * TWO_25) + smallTop;
		const wraps = Math.floor(sumHigh / TWO_25);
		let nextLow = small - smallTop * TWO_32 + 13 * wraps;
		let nextHigh = sumHigh - wraps * TWO_25;
		if (nextLow >= TWO_32) {
			nextLow -= TWO_32;
			nextHigh += 1;
		}
		if (nextHigh > TWO_25 - 1 || (nextHigh === TWO_25 - 1 && nextLow >= TWO_32 - 13)) {
			nextLow += 13;
			nextHigh -= TWO_25;
			if (nextLow >= TWO_32) {
				nextLow -= TWO_32;
				nextHigh += 1;
			}
		}
		high = nextHigh;
		low = nextLow;
	}
	return [high, low];
}
