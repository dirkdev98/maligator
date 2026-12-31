import {
	NAME_HASH_BUCKET_BITS,
	NAME_HASH_LENGTH_BITS,
	NAME_HASH_LONG_BASE,
	NAME_HASH_LONG_PRIME,
	NAME_HASH_LONG_SEED,
	NAME_HASH_MIX,
	NAME_HASH_SHORT_BASE,
	NAME_HASH_SHORT_MASK,
	NAME_HASH_SHORT_SEED,
} from "./abi.ts";

const LOW_WORD_MASK = 0xffffffffn;
const LOW_HALF_MASK = 0xffff;
const HALF_RANGE = 0x10000;
const LOW_MULTIPLIER = Number(NAME_HASH_SHORT_BASE & LOW_WORD_MASK);
const HIGH_MULTIPLIER = Number(NAME_HASH_SHORT_BASE >> 32n);
const LOW_MULTIPLIER_HALF = LOW_MULTIPLIER & LOW_HALF_MASK;
const HIGH_MULTIPLIER_HALF = LOW_MULTIPLIER >>> 16;
const HIGH_HASH_MASK = Number(NAME_HASH_SHORT_MASK >> 32n);
const MAX_BUCKET = (1n << BigInt(NAME_HASH_BUCKET_BITS)) - 1n;
const TAG_SHIFT = NAME_HASH_BUCKET_BITS + NAME_HASH_LENGTH_BITS;

function shortStringHash(bytes: Uint8Array): bigint {
	let low = Number(NAME_HASH_SHORT_SEED & LOW_WORD_MASK);
	let high = Number((NAME_HASH_SHORT_SEED & NAME_HASH_SHORT_MASK) >> 32n);
	for (let index = 0; index < bytes.length; index++) {
		const unit = bytes[index]!;
		// Exact 16-bit products form the low word and the carry discarded by imul.
		const lowHalf = low & LOW_HALF_MASK;
		const highHalf = low >>> 16;
		const first = lowHalf * LOW_MULTIPLIER_HALF + unit;
		const middle =
			lowHalf * HIGH_MULTIPLIER_HALF + highHalf * LOW_MULTIPLIER_HALF + (first >>> 16);
		const carry = highHalf * HIGH_MULTIPLIER_HALF + Math.floor(middle / HALF_RANGE);
		high =
			(Math.imul(high, LOW_MULTIPLIER) + Math.imul(low, HIGH_MULTIPLIER) + carry) &
			HIGH_HASH_MASK;
		low = ((middle & LOW_HALF_MASK) << 16) | (first & LOW_HALF_MASK);
	}
	return (BigInt(high) << 32n) | BigInt(low >>> 0);
}

export function mixPropertyHash(hash: bigint): bigint {
	const product = hash * NAME_HASH_MIX;
	return BigInt.asUintN(64, product) ^ (product >> 64n);
}

/** Match the property table's hash of a Latin-1 key. */
export function propertyNameHash(bytes: Uint8Array): bigint {
	if (bytes.length < 1 << NAME_HASH_LENGTH_BITS)
		return mixPropertyHash(shortStringHash(bytes));
	let hash = NAME_HASH_LONG_SEED;
	for (const unit of bytes) {
		hash = (hash * NAME_HASH_LONG_BASE + BigInt(unit + 1)) % NAME_HASH_LONG_PRIME;
	}
	return mixPropertyHash(hash);
}

/** Keep the length and the atom index's bucket and tag bits in an existing name row. */
export function preparedNameLength(bytes: Uint8Array, units: number): number {
	const { length } = bytes;
	if (length >= 1 << NAME_HASH_LENGTH_BITS || units !== length) return length;
	const mixed = mixPropertyHash(shortStringHash(bytes));
	return (
		length |
		(Number(mixed & MAX_BUCKET) << NAME_HASH_LENGTH_BITS) |
		(Number(mixed >> 57n) << TAG_SHIFT) |
		(1 << 31)
	);
}
