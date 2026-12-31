import { doubleBits, INT32_CLASS } from "./abi.ts";
import { isArrayIndex } from "./ir.ts";
import { mixPropertyHash, propertyNameHash } from "./string-name-hash.ts";

const GROUP_WIDTH = 16;
const MAX_FIELDS = 32_768;
const encoder = new TextEncoder();
const INT32_TAG = BigInt(INT32_CLASS & 0xffff) << 48n;

function propertyIndexHash(index: number): bigint {
	const bits = index <= 0x7fff_ffff ? INT32_TAG | BigInt(index) : doubleBits(index);
	return mixPropertyHash(bits);
}

/** Replays the property table's empty-slot probe over final insertion order. */
export function moduleDictionarySlots(
	fields: ReadonlyArray<string>,
): Uint32Array | undefined {
	if (fields.length > MAX_FIELDS) return undefined;
	let capacity = GROUP_WIDTH;
	while (fields.length > capacity - (capacity >>> 3)) capacity *= 2;
	const occupied = new Uint8Array(capacity);
	const slots = new Uint32Array(fields.length);
	const mask = capacity - 1;
	const hashMask = BigInt(mask);
	for (const [row, field] of fields.entries()) {
		const hash = isArrayIndex(field)
			? propertyIndexHash(Number(field))
			: propertyNameHash(encoder.encode(field));
		let group = Number(hash & hashMask) & ~(GROUP_WIDTH - 1);
		let stride = 0;
		for (;;) {
			let slot = group;
			while (slot < group + GROUP_WIDTH && occupied[slot] !== 0) slot++;
			if (slot < group + GROUP_WIDTH) {
				occupied[slot] = 1;
				slots[row] = slot;
				break;
			}
			stride += GROUP_WIDTH;
			group = (group + stride) & mask;
		}
	}
	return slots;
}
