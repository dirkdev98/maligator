/**
 * The arm64 instruction forms a published image's code references other code and
 * data through: BL for calls, ADRP with a 64-bit ADD for addresses. Addresses are
 * virtual addresses as plain numbers; they stay far below 2^53.
 */

/** The +/-128 MiB reach of BL. */
export const BRANCH_REACH = 2 ** 27;
const PAGE = 4096;
/** The +/-4 GiB reach of ADRP. */
const ADRP_REACH = 2 ** 32;

export function isBl(word: number): boolean {
	return (word & 0xfc000000) >>> 0 === 0x94000000;
}

export function blTarget(word: number, site: number): number {
	return site + ((word << 6) >> 6) * 4;
}

/** A BL from `site` to `target`, or undefined when the target is out of reach. */
export function encodeBl(site: number, target: number): number | undefined {
	const delta = target - site;
	if (delta % 4 !== 0 || delta < -BRANCH_REACH || delta >= BRANCH_REACH) return undefined;
	return (0x94000000 | ((delta / 4) & 0x3ffffff)) >>> 0;
}

export function isAdrp(word: number): boolean {
	return (word & 0x9f000000) >>> 0 === 0x90000000;
}

/** ADD x<d>, x<n>, #imm12 without a shift: the low half of an ADRP pair. */
export function isAddImm(word: number): boolean {
	return (word & 0xffc00000) >>> 0 === 0x91000000;
}

export function adrpTarget(word: number, site: number): number {
	const imm = (((((word >>> 5) & 0x7ffff) << 2) | ((word >>> 29) & 3)) << 11) >> 11;
	return Math.floor(site / PAGE) * PAGE + imm * PAGE;
}

/** Rewrites the page of an ADRP at `site` to reach `target`'s page; undefined when out of reach. */
export function encodeAdrp(
	word: number,
	site: number,
	target: number,
): number | undefined {
	const pages = Math.floor(target / PAGE) - Math.floor(site / PAGE);
	if (pages * PAGE < -ADRP_REACH || pages * PAGE >= ADRP_REACH) return undefined;
	return (
		((word & 0x9f00001f) | ((pages & 3) << 29) | (((pages >> 2) & 0x7ffff) << 5)) >>> 0
	);
}

/** LDRSW x<t>, [x<n>, #imm12 * 4], the other low half. */
function isLoadSigned32(word: number): boolean {
	return (word & 0xffc00000) >>> 0 === 0xb9800000;
}

/** Whether `word` can complete an ADRP. */
export function isLowHalf(word: number): boolean {
	return isAddImm(word) || isLoadSigned32(word);
}

/** The address that the low half `word` of a pair adds up to from `page`. */
export function lowTarget(word: number, page: number): number {
	return page + ((word >>> 10) & 0xfff) * (isLoadSigned32(word) ? 4 : 1);
}

/** Rewrites the immediate of a low half to `target`'s offset within its page. */
export function encodeLow(word: number, target: number): number {
	const low = (target % PAGE) / (isLoadSigned32(word) ? 4 : 1);
	return ((word & ~(0xfff << 10)) | (low << 10)) >>> 0;
}
