/**
 * The handful of A64 encodings the publication image needs. Registers are numbers;
 * 31 means `wzr`/`xzr` or `sp` exactly as the instruction defines it.
 */

export const SP = 31;
export const ZR = 31;

function reg(value: number): number {
	if (!Number.isInteger(value) || value < 0 || value > 31) {
		throw new RangeError(`register ${value}`);
	}
	return value;
}

function unsigned(value: number, bits: number, what: string): number {
	if (!Number.isInteger(value) || value < 0 || value >= 2 ** bits) {
		throw new RangeError(`${what} ${value} does not fit ${bits} unsigned bits`);
	}
	return value;
}

function signed(value: number, bits: number, what: string): number {
	const limit = 2 ** (bits - 1);
	if (!Number.isInteger(value) || value < -limit || value >= limit) {
		throw new RangeError(`${what} ${value} does not fit ${bits} signed bits`);
	}
	return value & (2 ** bits - 1);
}

const word = (value: number) => value >>> 0;

export const movz = (rd: number, imm16: number, shift: 0 | 16 = 0, wide = false) =>
	word(
		(wide ? 0xd2800000 : 0x52800000) |
			((shift / 16) << 21) |
			(unsigned(imm16, 16, "movz") << 5) |
			reg(rd),
	);

export const movk = (
	rd: number,
	imm16: number,
	shift: 0 | 16 | 32 | 48 = 0,
	wide = false,
) =>
	word(
		(wide ? 0xf2800000 : 0x72800000) |
			((shift / 16) << 21) |
			(unsigned(imm16, 16, "movk") << 5) |
			reg(rd),
	);

export const addImm = (rd: number, rn: number, imm12: number, wide = false) =>
	word(
		(wide ? 0x91000000 : 0x11000000) |
			(unsigned(imm12, 12, "add") << 10) |
			(reg(rn) << 5) |
			reg(rd),
	);

export const subImm = (rd: number, rn: number, imm12: number, wide = false) =>
	word(
		(wide ? 0xd1000000 : 0x51000000) |
			(unsigned(imm12, 12, "sub") << 10) |
			(reg(rn) << 5) |
			reg(rd),
	);

/** `cmp rn, #imm12` */
export const cmpImm = (rn: number, imm12: number, wide = false) =>
	word(
		(wide ? 0xf1000000 : 0x71000000) |
			(unsigned(imm12, 12, "cmp") << 10) |
			(reg(rn) << 5) |
			ZR,
	);

/** Shifted-register data processing with LSL. */
function shifted(base: number, rd: number, rn: number, rm: number, lsl: number) {
	return word(
		base | (reg(rm) << 16) | (unsigned(lsl, 6, "shift") << 10) | (reg(rn) << 5) | reg(rd),
	);
}

export const addReg = (rd: number, rn: number, rm: number, lsl = 0, wide = false) =>
	shifted(wide ? 0x8b000000 : 0x0b000000, rd, rn, rm, lsl);
export const subReg = (rd: number, rn: number, rm: number, lsl = 0, wide = false) =>
	shifted(wide ? 0xcb000000 : 0x4b000000, rd, rn, rm, lsl);
export const eorReg = (rd: number, rn: number, rm: number, lsl = 0, wide = false) =>
	shifted(wide ? 0xca000000 : 0x4a000000, rd, rn, rm, lsl);
export const cmpReg = (rn: number, rm: number, wide = false) =>
	shifted(wide ? 0xeb000000 : 0x6b000000, ZR, rn, rm, 0);
export const movReg = (rd: number, rm: number, wide = false) =>
	shifted(wide ? 0xaa000000 : 0x2a000000, rd, ZR, rm, 0);

export const madd = (rd: number, rn: number, rm: number, ra: number, wide = false) =>
	word(
		(wide ? 0x9b000000 : 0x1b000000) |
			(reg(rm) << 16) |
			(reg(ra) << 10) |
			(reg(rn) << 5) |
			reg(rd),
	);
export const mul = (rd: number, rn: number, rm: number, wide = false) =>
	madd(rd, rn, rm, ZR, wide);
export const msub = (rd: number, rn: number, rm: number, ra: number, wide = false) =>
	word(madd(rd, rn, rm, ra, wide) | 0x8000);
export const udiv = (rd: number, rn: number, rm: number, wide = false) =>
	word((wide ? 0x9ac00800 : 0x1ac00800) | (reg(rm) << 16) | (reg(rn) << 5) | reg(rd));

/** `ror rd, rn, #amount` as `extr rd, rn, rn, #amount` (32-bit). */
export const rorImm = (rd: number, rn: number, amount: number) =>
	word(
		0x13800000 |
			(reg(rn) << 16) |
			(unsigned(amount, 5, "ror") << 10) |
			(reg(rn) << 5) |
			reg(rd),
	);

/** `lsr rd, rn, #amount` as UBFM. */
export const lsrImm = (rd: number, rn: number, amount: number, wide = false) =>
	wide
		? word(0xd340fc00 | (unsigned(amount, 6, "lsr") << 16) | (reg(rn) << 5) | reg(rd))
		: word(0x53007c00 | (unsigned(amount, 5, "lsr") << 16) | (reg(rn) << 5) | reg(rd));

export const ldrImm = (rt: number, rn: number, offset: number, wide = true) => {
	const scale = wide ? 8 : 4;
	if (offset % scale !== 0) throw new RangeError(`ldr offset ${offset}`);
	return word(
		(wide ? 0xf9400000 : 0xb9400000) |
			(unsigned(offset / scale, 12, "ldr") << 10) |
			(reg(rn) << 5) |
			reg(rt),
	);
};

export const strImm = (rt: number, rn: number, offset: number, wide = true) => {
	const scale = wide ? 8 : 4;
	if (offset % scale !== 0) throw new RangeError(`str offset ${offset}`);
	return word(
		(wide ? 0xf9000000 : 0xb9000000) |
			(unsigned(offset / scale, 12, "str") << 10) |
			(reg(rn) << 5) |
			reg(rt),
	);
};

export const ldrbImm = (rt: number, rn: number, offset: number) =>
	word(0x39400000 | (unsigned(offset, 12, "ldrb") << 10) | (reg(rn) << 5) | reg(rt));
export const strbImm = (rt: number, rn: number, offset: number) =>
	word(0x39000000 | (unsigned(offset, 12, "strb") << 10) | (reg(rn) << 5) | reg(rt));

/** `lsl xd, xn, #amount` as UBFM (64-bit). */
export const lslImm64 = (rd: number, rn: number, amount: number) =>
	word(
		0xd3400000 |
			(unsigned((64 - amount) % 64, 6, "lsl") << 16) |
			(unsigned(63 - amount, 6, "lsl") << 10) |
			(reg(rn) << 5) |
			reg(rd),
	);

/** `ldr wt, [xn, xm, lsl #2]` */
export const ldrWordIndexed = (rt: number, rn: number, rm: number) =>
	word(0xb8607800 | (reg(rm) << 16) | (reg(rn) << 5) | reg(rt));
/** `ldrb wt, [xn, xm]` */
export const ldrbIndexed = (rt: number, rn: number, rm: number) =>
	word(0x38606800 | (reg(rm) << 16) | (reg(rn) << 5) | reg(rt));
/** `strb wt, [xn, xm]` */
export const strbIndexed = (rt: number, rn: number, rm: number) =>
	word(0x38206800 | (reg(rm) << 16) | (reg(rn) << 5) | reg(rt));

function pair(base: number, rt: number, rt2: number, rn: number, offset: number) {
	if (offset % 8 !== 0) throw new RangeError(`pair offset ${offset}`);
	return word(
		base |
			(signed(offset / 8, 7, "pair") << 15) |
			(reg(rt2) << 10) |
			(reg(rn) << 5) |
			reg(rt),
	);
}

export const stpPre = (rt: number, rt2: number, rn: number, offset: number) =>
	pair(0xa9800000, rt, rt2, rn, offset);
export const stp = (rt: number, rt2: number, rn: number, offset: number) =>
	pair(0xa9000000, rt, rt2, rn, offset);
export const ldpPost = (rt: number, rt2: number, rn: number, offset: number) =>
	pair(0xa8c00000, rt, rt2, rn, offset);
export const ldp = (rt: number, rt2: number, rn: number, offset: number) =>
	pair(0xa9400000, rt, rt2, rn, offset);

/** `mov x29, sp` */
export const movFromSp = (rd: number) => addImm(rd, SP, 0, true);

export const ADRP_BASE = 0x90000000;

export function adrp(rd: number, pageDelta: number): number {
	const imm = signed(pageDelta, 21, "adrp");
	return word(ADRP_BASE | ((imm & 3) << 29) | ((imm >>> 2) << 5) | reg(rd));
}

/** The +/-128 MiB reach of B and BL. */
export const BRANCH26_REACH = 2 ** 27;

export function branchInRange(from: number, to: number): boolean {
	const delta = to - from;
	return delta >= -BRANCH26_REACH && delta < BRANCH26_REACH;
}

export const B_BASE = 0x14000000;
export const BL_BASE = 0x94000000;

function branch26(base: number, from: number, to: number): number {
	const delta = to - from;
	if (delta % 4 !== 0) throw new RangeError(`unaligned branch ${from} -> ${to}`);
	return word(base | signed(delta / 4, 26, "branch26"));
}

export const b = (from: number, to: number) => branch26(B_BASE, from, to);
export const bl = (from: number, to: number) => branch26(BL_BASE, from, to);

/** Decodes the target of a B or BL at `from`. */
export function branch26Target(instruction: number, from: number): number {
	const imm = instruction & 0x3ffffff;
	return from + ((imm << 6) >> 6) * 4;
}

export const COND = {
	eq: 0,
	ne: 1,
	hs: 2,
	lo: 3,
	hi: 8,
	ls: 9,
	ge: 10,
	lt: 11,
	gt: 12,
	le: 13,
};

export const bCond = (cond: number, from: number, to: number) => {
	const delta = to - from;
	return word(0x54000000 | (signed(delta / 4, 19, "b.cond") << 5) | cond);
};

export const cbz = (rt: number, from: number, to: number, wide = false) =>
	word(
		(wide ? 0xb4000000 : 0x34000000) |
			(signed((to - from) / 4, 19, "cbz") << 5) |
			reg(rt),
	);
export const cbnz = (rt: number, from: number, to: number, wide = false) =>
	word(
		(wide ? 0xb5000000 : 0x35000000) |
			(signed((to - from) / 4, 19, "cbnz") << 5) |
			reg(rt),
	);

export const tbz = (rt: number, bit: number, from: number, to: number) =>
	word(
		0x36000000 |
			((bit >> 5) << 31) |
			((bit & 31) << 19) |
			(signed((to - from) / 4, 14, "tbz") << 5) |
			reg(rt),
	);

export const tbnz = (rt: number, bit: number, from: number, to: number) =>
	word(
		0x37000000 |
			((bit >> 5) << 31) |
			((bit & 31) << 19) |
			(signed((to - from) / 4, 14, "tbnz") << 5) |
			reg(rt),
	);

export const br = (rn: number) => word(0xd61f0000 | (reg(rn) << 5));
export const blr = (rn: number) => word(0xd63f0000 | (reg(rn) << 5));
export const RET = 0xd65f03c0;
export const NOP = 0xd503201f;
export const brk = (imm16: number) =>
	word(0xd4200000 | (unsigned(imm16, 16, "brk") << 5));
