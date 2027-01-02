/**
 * A64 instruction encoders and a single-pass assembler with local labels and
 * relocations against external symbols. Only the forms the code generator selects
 * exist; every immediate is range-checked so an out-of-range operand fails at
 * encoding instead of producing a different instruction.
 */

import { BranchRange } from "../machine.ts";

export type Register = number;

export const SP = 31;
export const ZR = 31;
export const FP = 29;
export const LR = 30;

export const Cond = {
	EQ: 0,
	NE: 1,
	HS: 2,
	LO: 3,
	MI: 4,
	PL: 5,
	VS: 6,
	VC: 7,
	HI: 8,
	LS: 9,
	GE: 10,
	LT: 11,
	GT: 12,
	LE: 13,
} as const;

export type Condition = (typeof Cond)[keyof typeof Cond];

/** Messages are built only on failure, since encoders run for every instruction. */
function fail(message: string): never {
	throw new RangeError(`arm64: ${message}`);
}

function register(value: Register): number {
	if ((value & 31) !== value) fail(`register ${value}`);
	return value;
}

function unsigned(value: number, bits: number, what: string): number {
	if (value >>> 0 !== value || value >>> bits !== 0) fail(`${what} ${value}`);
	return value;
}

/** STP x<a>, x<b>, [x<base>, #offset]! */
export function stpPre(a: Register, b: Register, base: Register, offset: number): number {
	if (!(offset % 8 === 0 && offset >= -512 && offset <= 504))
		fail(`stp offset ${offset}`);
	return (
		(0xa9800000 |
			(((offset / 8) & 0x7f) << 15) |
			(register(b) << 10) |
			(register(base) << 5) |
			register(a)) >>>
		0
	);
}

/** STP x<a>, x<b>, [x<base>, #offset] */
export function stp(a: Register, b: Register, base: Register, offset: number): number {
	if (!(offset % 8 === 0 && offset >= -512 && offset <= 504))
		fail(`stp offset ${offset}`);
	return (
		(0xa9000000 |
			(((offset / 8) & 0x7f) << 15) |
			(register(b) << 10) |
			(register(base) << 5) |
			register(a)) >>>
		0
	);
}

/** LDP x<a>, x<b>, [x<base>, #offset] */
export function ldp(a: Register, b: Register, base: Register, offset: number): number {
	return (stp(a, b, base, offset) | (1 << 22)) >>> 0;
}

/** STP x<a>, x<b>, [x<base>], #offset */
export function stpPost(
	a: Register,
	b: Register,
	base: Register,
	offset: number,
): number {
	return (stp(a, b, base, offset) - (1 << 23)) >>> 0;
}

/** LDP w<a>, w<b>, [x<base>, #offset] */
export function ldpW(a: Register, b: Register, base: Register, offset: number): number {
	if (!(offset % 4 === 0 && offset >= -256 && offset <= 252))
		fail(`ldp offset ${offset}`);
	return (
		(0x29400000 |
			(((offset / 4) & 0x7f) << 15) |
			(register(b) << 10) |
			(register(base) << 5) |
			register(a)) >>>
		0
	);
}

/** STUR x<t>, [x<n>, #offset] with an unscaled signed 9-bit offset. */
export function stur(t: Register, n: Register, offset: number): number {
	if (!(Number.isInteger(offset) && offset >= -256 && offset <= 255))
		fail(`stur offset ${offset}`);
	return (0xf8000000 | ((offset & 0x1ff) << 12) | (register(n) << 5) | register(t)) >>> 0;
}

/** LDUR x<t>, [x<n>, #offset] with an unscaled signed 9-bit offset. */
export function ldur(t: Register, n: Register, offset: number): number {
	if (!(Number.isInteger(offset) && offset >= -256 && offset <= 255))
		fail(`ldur offset ${offset}`);
	return (0xf8400000 | ((offset & 0x1ff) << 12) | (register(n) << 5) | register(t)) >>> 0;
}

/** STR x<t>, [x<n>, #offset]! */
export function strPre(t: Register, n: Register, offset: number): number {
	return (stur(t, n, offset) | 0xc00) >>> 0;
}

/** LDR x<t>, [x<n>], #offset */
export function ldrPost(t: Register, n: Register, offset: number): number {
	return (ldur(t, n, offset) | 0x400) >>> 0;
}

/** STUR w<t>, [x<n>, #offset] with an unscaled signed 9-bit offset. */
export function sturW(t: Register, n: Register, offset: number): number {
	if (!(Number.isInteger(offset) && offset >= -256 && offset <= 255))
		fail(`stur w offset ${offset}`);
	return (0xb8000000 | ((offset & 0x1ff) << 12) | (register(n) << 5) | register(t)) >>> 0;
}

/** LDP x<a>, x<b>, [x<base>], #offset */
export function ldpPost(
	a: Register,
	b: Register,
	base: Register,
	offset: number,
): number {
	if (!(offset % 8 === 0 && offset >= -512 && offset <= 504))
		fail(`ldp offset ${offset}`);
	return (
		(0xa8c00000 |
			(((offset / 8) & 0x7f) << 15) |
			(register(b) << 10) |
			(register(base) << 5) |
			register(a)) >>>
		0
	);
}

/** ADD x<d>, x<n>, #imm (SP allowed for d and n). */
export function addImm(d: Register, n: Register, imm: number): number {
	return (
		(0x91000000 |
			(unsigned(imm, 12, "add immediate") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** SUB x<d>, x<n>, #imm (SP allowed for d and n). */
export function subImm(d: Register, n: Register, imm: number): number {
	return (
		(0xd1000000 |
			(unsigned(imm, 12, "sub immediate") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** ADDS w<d>, w<n>, #imm: sets V on signed 32-bit overflow. */
export function addsWImm(d: Register, n: Register, imm: number): number {
	return (
		(0x31000000 |
			(unsigned(imm, 12, "adds immediate") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** SUBS w<d>, w<n>, #imm: sets V on signed 32-bit overflow. */
export function subsWImm(d: Register, n: Register, imm: number): number {
	return (
		(0x71000000 |
			(unsigned(imm, 12, "subs immediate") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** ADDS w<d>, w<n>, w<m> */
export function addsW(d: Register, n: Register, m: Register): number {
	return (0x2b000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** SMULL x<d>, w<n>, w<m>: the exact 64-bit product of two int32 values. */
export function smull(d: Register, n: Register, m: Register): number {
	return (0x9b207c00 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** MUL x<d>, x<n>, x<m> */
export function mul(d: Register, n: Register, m: Register): number {
	return (0x9b007c00 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** MADD x<d>, x<n>, x<m>, x<a> */
export function madd(d: Register, n: Register, m: Register, a: Register): number {
	return (
		(0x9b000000 |
			(register(m) << 16) |
			(register(a) << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** CMP x<n>, w<m>, SXTW: equal when x<n> is the sign extension of its low word. */
export function cmpSxtw(n: Register, m: Register): number {
	return (0xeb20c01f | (register(m) << 16) | (register(n) << 5)) >>> 0;
}

/** CMP sp, x<m> */
export function cmpSp(m: Register): number {
	return (0xeb2063ff | (register(m) << 16)) >>> 0;
}

/** CMP x<n>, x<m> */
export function cmp(n: Register, m: Register): number {
	return (0xeb00001f | (register(m) << 16) | (register(n) << 5)) >>> 0;
}

/** CMN x<n>, x<m> */
export function cmn(n: Register, m: Register): number {
	return (0xab00001f | (register(m) << 16) | (register(n) << 5)) >>> 0;
}

/** CMP w<n>, #imm */
export function cmpWImm(n: Register, imm: number): number {
	return (
		(0x7100001f | (unsigned(imm, 12, "cmp immediate") << 10) | (register(n) << 5)) >>> 0
	);
}

/** CMN x<n>, #imm */
export function cmnImm(n: Register, imm: number): number {
	return (
		(0xb100001f | (unsigned(imm, 12, "cmn immediate") << 10) | (register(n) << 5)) >>> 0
	);
}

/** ASR x<d>, x<n>, #shift */
export function asr(d: Register, n: Register, shift: number): number {
	unsigned(shift, 6, "asr shift");
	return (0x9340fc00 | (shift << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** MOV x<d>, x<m> (not SP). */
export function mov(d: Register, m: Register): number {
	return (0xaa0003e0 | (register(m) << 16) | register(d)) >>> 0;
}

/** MOV w<d>, w<m>: also clears the upper half of x<d>. */
export function movW(d: Register, m: Register): number {
	return (0x2a0003e0 | (register(m) << 16) | register(d)) >>> 0;
}

/** ORR w<d>, w<n>, w<m> */
export function orrW(d: Register, n: Register, m: Register): number {
	return (0x2a000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** AND w<d>, w<n>, w<m> */
export function andW(d: Register, n: Register, m: Register): number {
	return (0x0a000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** EOR w<d>, w<n>, w<m> */
export function eorW(d: Register, n: Register, m: Register): number {
	return (0x4a000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** EOR x<d>, x<n>, x<m>, ROR #shift */
export function eorRotated(d: Register, n: Register, m: Register, shift: number): number {
	unsigned(shift, 6, "eor ror shift");
	const from = (register(m) << 16) | (shift << 10) | (register(n) << 5);
	return (0xcac00000 | from | register(d)) >>> 0;
}

/** EON x<d>, x<n>, x<m>: `n` with the bits flipped that `m` doesn't have. */
export function eon(d: Register, n: Register, m: Register): number {
	return (0xca200000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** MVN w<d>, w<m> */
export function mvnW(d: Register, m: Register): number {
	return (0x2a2003e0 | (register(m) << 16) | register(d)) >>> 0;
}

/** LSL w<d>, w<n>, w<m>: shifts by w<m> modulo 32, as JavaScript's `<<` does. */
export function lslvW(d: Register, n: Register, m: Register): number {
	return (0x1ac02000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** LSR w<d>, w<n>, w<m>: shifts by w<m> modulo 32. */
export function lsrvW(d: Register, n: Register, m: Register): number {
	return (0x1ac02400 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** ASR w<d>, w<n>, w<m>: shifts by w<m> modulo 32. */
export function asrvW(d: Register, n: Register, m: Register): number {
	return (0x1ac02800 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** TST w<n>, #0xff: tests a C `bool` result, whose upper bits the ABI leaves unspecified. */
export function tstByte(n: Register): number {
	return (0x72001c1f | (register(n) << 5)) >>> 0;
}

/** MOVZ x<d>, #imm16, LSL #(16 * hw) */
export function movz(d: Register, imm16: number, hw: number): number {
	unsigned(hw, 2, "movz shift");
	return (
		(0xd2800000 | (hw << 21) | (unsigned(imm16, 16, "movz") << 5) | register(d)) >>> 0
	);
}

/** MOVK x<d>, #imm16, LSL #(16 * hw) */
export function movk(d: Register, imm16: number, hw: number): number {
	unsigned(hw, 2, "movk shift");
	return (
		(0xf2800000 | (hw << 21) | (unsigned(imm16, 16, "movk") << 5) | register(d)) >>> 0
	);
}

/** MOVN w<d>, #imm16: w<d> = ~imm16 (upper half of x<d> cleared). */
export function movnW(d: Register, imm16: number): number {
	return (0x12800000 | (unsigned(imm16, 16, "movn") << 5) | register(d)) >>> 0;
}

/** MOVZ w<d>, #imm16 */
export function movzW(d: Register, imm16: number): number {
	return (0x52800000 | (unsigned(imm16, 16, "movz") << 5) | register(d)) >>> 0;
}

/** MOVK w<d>, #imm16, LSL #16 */
export function movkWHigh(d: Register, imm16: number): number {
	return (0x72a00000 | (unsigned(imm16, 16, "movk") << 5) | register(d)) >>> 0;
}

/** STR x<t>, [x<n>, #offset] with an unsigned, 8-byte scaled offset. */
export function str(t: Register, n: Register, offset: number): number {
	if (offset % 8 !== 0) fail(`str offset ${offset}`);
	return (
		(0xf9000000 |
			(unsigned(offset / 8, 12, "str offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** STLR x<t>, [x<n>] publishes an atomic value to concurrent readers. */
export function stlr(t: Register, n: Register): number {
	return (0xc89ffc00 | (register(n) << 5) | register(t)) >>> 0;
}

/** LDR x<t>, [x<n>, #offset] with an unsigned, 8-byte scaled offset. */
export function ldr(t: Register, n: Register, offset: number): number {
	if (offset % 8 !== 0) fail(`ldr offset ${offset}`);
	return (
		(0xf9400000 |
			(unsigned(offset / 8, 12, "ldr offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** ADD x<d>, x<n>, #imm, LSL #12 (SP allowed for d and n). */
export function addImmHigh(d: Register, n: Register, imm: number): number {
	return (
		(0x91400000 |
			(unsigned(imm, 12, "add immediate") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** SUB x<d>, x<n>, #imm, LSL #12 (SP allowed for d and n). */
export function subImmHigh(d: Register, n: Register, imm: number): number {
	return (
		(0xd1400000 |
			(unsigned(imm, 12, "sub immediate") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** SUB x<d>, x<n>, x<m> */
export function sub(d: Register, n: Register, m: Register): number {
	return (0xcb000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** SUBS w<d>, w<n>, w<m>: sets V on signed 32-bit overflow. */
export function subsW(d: Register, n: Register, m: Register): number {
	return (0x6b000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** NEGS w<d>, w<m>: sets V when w<m> is INT32_MIN. */
export function negsW(d: Register, m: Register): number {
	return subsW(d, ZR, m);
}

/** CMP w<n>, w<m> */
export function cmpW(n: Register, m: Register): number {
	return subsW(ZR, n, m);
}

/** SDIV w<d>, w<n>, w<m> */
export function sdivW(d: Register, n: Register, m: Register): number {
	return (0x1ac00c00 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** MSUB w<d>, w<n>, w<m>, w<a>: w<a> - w<n> * w<m>. */
export function msubW(d: Register, n: Register, m: Register, a: Register): number {
	return (
		(0x1b008000 |
			(register(m) << 16) |
			(register(a) << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** CSET w<d>, <cond>: 1 when the condition holds, else 0. */
export function cset(d: Register, cond: Condition): number {
	// CSINC w<d>, wzr, wzr, <inverted cond>
	return (0x1a9f07e0 | ((cond ^ 1) << 12) | register(d)) >>> 0;
}

/** RBIT x<d>, x<n>: reverses the order of the bits. */
export function rbit(d: Register, n: Register): number {
	return (0xdac00000 | (register(n) << 5) | register(d)) >>> 0;
}

/** CLZ x<d>, x<n>: how many zeros come before the highest set bit. */
export function clz(d: Register, n: Register): number {
	return (0xdac01000 | (register(n) << 5) | register(d)) >>> 0;
}

/** CLZ w<d>, w<n>: as `clz` of the lower half. */
export function clzW(d: Register, n: Register): number {
	return (0x5ac01000 | (register(n) << 5) | register(d)) >>> 0;
}

/** AND x<d>, x<n>, x<m> */
export function and(d: Register, n: Register, m: Register): number {
	return (0x8a000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** LSR x<d>, x<n>, #shift */
export function lsr(d: Register, n: Register, shift: number): number {
	unsigned(shift, 6, "lsr shift");
	return (0xd340fc00 | (shift << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** UBFX x<d>, x<n>, #from, #count */
export function ubfx(d: Register, n: Register, from: number, count: number): number {
	unsigned(from + count - 1, 6, "ubfx bits");
	const bits = (from << 16) | ((from + count - 1) << 10);
	return (0xd3400000 | bits | (register(n) << 5) | register(d)) >>> 0;
}

/** LSL w<d>, w<n>, #shift */
export function lslW(d: Register, n: Register, shift: number): number {
	unsigned(shift, 5, "lsl shift");
	const bits = (((32 - shift) & 31) << 16) | ((31 - shift) << 10);
	return (0x53000000 | bits | (register(n) << 5) | register(d)) >>> 0;
}
/** LSR w<d>, w<n>, #shift */
export function lsrW(d: Register, n: Register, shift: number): number {
	unsigned(shift, 5, "lsr shift");
	return (0x53007c00 | (shift << 16) | (register(n) << 5) | register(d)) >>> 0;
}
/** ASR w<d>, w<n>, #shift */
export function asrW(d: Register, n: Register, shift: number): number {
	unsigned(shift, 5, "asr shift");
	return (0x13007c00 | (shift << 16) | (register(n) << 5) | register(d)) >>> 0;
}

const LOGICAL_SHIFTED_W = { and: 0x0a000000, or: 0x2a000000, xor: 0x4a000000 } as const;
const SHIFTED_BY = { left: 0, rightUnsigned: 1, right: 2 } as const;

/** AND, ORR or EOR w<d>, w<n>, w<m>, LSL, LSR or ASR #shift */
export function logicalShiftedW(
	op: keyof typeof LOGICAL_SHIFTED_W,
	d: Register,
	n: Register,
	m: Register,
	kind: keyof typeof SHIFTED_BY,
	shift: number,
): number {
	unsigned(shift, 5, "logical shift");
	const from = (SHIFTED_BY[kind] << 22) | (register(m) << 16) | (shift << 10);
	return (LOGICAL_SHIFTED_W[op] | from | (register(n) << 5) | register(d)) >>> 0;
}

/** UBFX w<d>, w<n>, #lsb, #width */
export function ubfxW(d: Register, n: Register, lsb: number, width: number): number {
	if (!(lsb >= 0 && width >= 1 && lsb + width <= 32)) fail(`ubfx ${lsb} ${width}`);
	const field = (lsb << 16) | ((lsb + width - 1) << 10);
	return (0x53000000 | field | (register(n) << 5) | register(d)) >>> 0;
}

/** BFXIL w<d>, w<n>, #lsb, #width, which keeps the bits of w<d> above the field. */
export function bfxilW(d: Register, n: Register, lsb: number, width: number): number {
	if (!(lsb >= 0 && width >= 1 && lsb + width <= 32)) fail(`bfxil ${lsb} ${width}`);
	const field = (lsb << 16) | ((lsb + width - 1) << 10);
	return (0x33000000 | field | (register(n) << 5) | register(d)) >>> 0;
}

/** EXTR w<d>, w<n>, w<m>, #shift, which is a ROR where both sources are one register. */
export function extrW(d: Register, n: Register, m: Register, shift: number): number {
	unsigned(shift, 5, "extr shift");
	const from = (register(m) << 16) | (shift << 10) | (register(n) << 5);
	return (0x13800000 | from | register(d)) >>> 0;
}

/** MOV to or from SP, which the ORR form of MOV cannot name: ADD x<d>, x<n>, #0. */
export function movSp(d: Register, n: Register): number {
	return addImm(d, n, 0);
}

/** ADD x<d>, x<n>, x<m> */
export function add(d: Register, n: Register, m: Register): number {
	return (0x8b000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** ADD x<d>, x<n>, x<m>, LSL #amount */
export function addLsl(d: Register, n: Register, m: Register, amount: number): number {
	return (
		(0x8b000000 |
			(register(m) << 16) |
			(unsigned(amount, 6, "add shift") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** SUB x<d>, x<n>, x<m>, ASR #amount */
export function subAsr(d: Register, n: Register, m: Register, amount: number): number {
	return (sub(d, n, m) | (2 << 22) | (unsigned(amount, 6, "sub shift") << 10)) >>> 0;
}

/** EOR x<d>, x<n>, x<m>, LSL #amount */
export function eorLsl(d: Register, n: Register, m: Register, amount: number): number {
	return (orrLsl(d, n, m, amount) ^ 0x60000000) >>> 0;
}

/** ORR x<d>, x<n>, x<m>, LSL #amount */
export function orrLsl(d: Register, n: Register, m: Register, amount: number): number {
	const from = (register(m) << 16) | (unsigned(amount, 6, "orr shift") << 10);
	return (0xaa000000 | from | (register(n) << 5) | register(d)) >>> 0;
}

/** ORR x<d>, x<n>, x<m>, LSR #amount */
export function orrLsr(d: Register, n: Register, m: Register, amount: number): number {
	return (orrLsl(d, n, m, amount) | (1 << 22)) >>> 0;
}

/** ADD x<d>, x<n>, w<m>, UXTW #amount. */
export function addUxtw(d: Register, n: Register, m: Register, amount = 0): number {
	const shift = unsigned(amount, 3, "uxtw shift");
	if (shift > 4) throw new RangeError("arm64: uxtw shift exceeds four");
	return (
		(0x8b204000 |
			(register(m) << 16) |
			(shift << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** CMP x<n>, x<m>, LSL #amount */
export function cmpLsl(n: Register, m: Register, amount: number): number {
	return (cmp(n, m) | (unsigned(amount, 6, "cmp shift") << 10)) >>> 0;
}

/** ADD or SUB x<d>, x<n>, w<m>, SXTW or UXTW */
export function arithmeticExtended(
	op: "add" | "sub",
	d: Register,
	n: Register,
	m: Register,
	signed: boolean,
): number {
	return (
		((op === "add" ? 0x8b204000 : 0xcb204000) |
			(signed ? 0x8000 : 0) |
			(register(m) << 16) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

const maskImmediates = new Map<bigint, number | undefined>();

/** `logicalImmediate` for a mask in an instruction, which is one of a few in a program. */
function maskImmediate(bitmask: bigint): number | undefined {
	let encoded = maskImmediates.get(bitmask);
	if (encoded === undefined) {
		encoded = logicalImmediate(bitmask);
		maskImmediates.set(bitmask, encoded);
	}
	return encoded;
}

/** AND x<d>, x<n>, #bitmask */
export function andImm(d: Register, n: Register, bitmask: bigint): number {
	const encoded = maskImmediate(bitmask);
	if (encoded === undefined) fail(`and immediate ${bitmask.toString(16)}`);
	return (0x92000000 | (encoded << 10) | (register(n) << 5) | register(d)) >>> 0;
}

/** ORR x<d>, x<n>, #bitmask */
export function orrImm(d: Register, n: Register, bitmask: bigint): number {
	const encoded = maskImmediate(bitmask);
	if (encoded === undefined) fail(`orr immediate ${bitmask.toString(16)}`);
	return (0xb2000000 | (encoded << 10) | (register(n) << 5) | register(d)) >>> 0;
}

const LOGICAL_W = { and: 0x12000000, or: 0x32000000, xor: 0x52000000 };

/** AND, ORR or EOR w<d>, w<n>, #bitmask, or undefined for bits that are no bitmask immediate. */
export function logicalWImm(
	op: keyof typeof LOGICAL_W,
	d: Register,
	n: Register,
	bitmask: number,
): number | undefined {
	const encoded = elementImmediate(bitmask >>> 0);
	return encoded === undefined
		? undefined
		: (LOGICAL_W[op] | (encoded << 10) | (register(n) << 5) | register(d)) >>> 0;
}

/** TST w<n>, #bitmask */
export function tstWImm(n: Register, bitmask: number): number {
	const pattern = BigInt(bitmask >>> 0);
	const encoded = maskImmediate(pattern | (pattern << 32n));
	if (encoded === undefined) fail(`tst immediate ${bitmask.toString(16)}`);
	return (0x7200001f | (encoded << 10) | (register(n) << 5)) >>> 0;
}

/** TST x<n>, #bitmask, or undefined for a mask that is no bitmask immediate. */
export function tstImm(n: Register, bitmask: bigint): number | undefined {
	const encoded = logicalImmediate(bitmask);
	return encoded === undefined
		? undefined
		: (0xf200001f | (encoded << 10) | (register(n) << 5)) >>> 0;
}

/** CCMP w<n>, w<m>, #0, eq: compares when Z is set, and otherwise leaves that w<n> is lower. */
export function ccmpWEq(n: Register, m: Register): number {
	return (0x7a400000 | (register(m) << 16) | (register(n) << 5)) >>> 0;
}

/** CCMP w<n>, #imm, #0, lo: compares when the carry is clear, and otherwise clears Z. */
export function ccmpWLoImm(n: Register, imm: number): number {
	const field = unsigned(imm, 5, "ccmp immediate");
	return (0x7a403800 | (field << 16) | (register(n) << 5)) >>> 0;
}

/** CCMP x<n>, x<m>, #0, eq: compares when Z is set, and otherwise clears it. */
export function ccmpEq(n: Register, m: Register): number {
	return (0xfa400000 | (register(m) << 16) | (register(n) << 5)) >>> 0;
}

/** EOR x<d>, x<n>, #bitmask */
export function eorImm(d: Register, n: Register, bitmask: bigint): number {
	const encoded = logicalImmediate(bitmask);
	if (encoded === undefined) fail(`eor immediate ${bitmask.toString(16)}`);
	return (0xd2000000 | (encoded << 10) | (register(n) << 5) | register(d)) >>> 0;
}

/** LDRH w<t>, [x<n>, #offset] */
export function ldrh(t: Register, n: Register, offset: number): number {
	if (offset % 2 !== 0) fail(`ldrh offset ${offset}`);
	return (
		(0x79400000 |
			(unsigned(offset / 2, 12, "ldrh offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** STR w<t>, [x<n>, #offset] */
export function strW(t: Register, n: Register, offset: number): number {
	if (offset % 4 !== 0) fail(`str w offset ${offset}`);
	return (
		(0xb9000000 |
			(unsigned(offset / 4, 12, "str w offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** LDR w<t>, [x<n>, #offset] */
export function ldrW(t: Register, n: Register, offset: number): number {
	if (offset % 4 !== 0) fail(`ldr w offset ${offset}`);
	return (
		(0xb9400000 |
			(unsigned(offset / 4, 12, "ldr w offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** A register whose low 32 bits count elements, or their number in the instruction. */
type Index = Register | { readonly fixed: number };

/** LDR x<t>, [x<n>, w<m>, UXTW #3]: the 64-bit element at an unsigned 32-bit index. */
export function ldrIndexed(t: Register, n: Register, m: Index): number {
	return indexed(0xf8605800, t, n, m);
}

/** STR x<t>, [x<n>, w<m>, UXTW #3] */
export function strIndexed(t: Register, n: Register, m: Index): number {
	return indexed(0xf8205800, t, n, m);
}

const indexedIntegerLoads = {
	i8: 0x38e04800,
	u8: 0x38604800,
	i16: 0x78e05800,
	u16: 0x78605800,
	i32: 0xb8605800,
} as const;
const indexedIntegerStores = { 1: 0x38204800, 2: 0x78205800, 4: 0xb8205800 } as const;
const indexedFloatLoads = { 2: 0x7c605800, 4: 0xbc605800, 8: 0xfc605800 } as const;
const indexedFloatStores = { 2: 0x7c205800, 4: 0xbc205800, 8: 0xfc205800 } as const;

/** An access by register, `base`, or its form with an unsigned immediate, which scales alike. */
function indexed(base: number, t: Register, n: Register, m: Index): number {
	const [form, index] =
		typeof m === "number"
			? [base, register(m) << 16]
			: [(base & 0xffc0_0000) | 0x0100_0000, unsigned(m.fixed, 12, "element") << 10];
	return (form | index | (register(n) << 5) | register(t)) >>> 0;
}

/** Integer load into w<t>, sign-extended for i8 and i16, with a scaled UXTW index. */
export function ldrIntIndexed(
	t: Register,
	n: Register,
	m: Index,
	kind: keyof typeof indexedIntegerLoads,
): number {
	return indexed(indexedIntegerLoads[kind], t, n, m);
}

/** Integer store from w<t> with a scaled UXTW index. */
export function strIntIndexed(
	t: Register,
	n: Register,
	m: Index,
	bytes: 1 | 2 | 4,
): number {
	return indexed(indexedIntegerStores[bytes], t, n, m);
}

/** Floating-point load with a scaled UXTW index. */
export function ldrFloatIndexed(
	t: FRegister,
	n: Register,
	m: Index,
	bytes: 2 | 4 | 8,
): number {
	return indexed(indexedFloatLoads[bytes], t, n, m);
}

/** Floating-point store with a scaled UXTW index. */
export function strFloatIndexed(
	t: FRegister,
	n: Register,
	m: Index,
	bytes: 2 | 4 | 8,
): number {
	return indexed(indexedFloatStores[bytes], t, n, m);
}

/** ADD x<d>, x<n>, x<m>, LSR #amount */
export function addLsr(d: Register, n: Register, m: Register, amount: number): number {
	return (
		(0x8b400000 |
			(register(m) << 16) |
			(unsigned(amount, 6, "add shift") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** AND w<d>, w<n>, #(2^bits - 1) */
export function andWLowBits(d: Register, n: Register, bits: number): number {
	if (!(bits >= 1 && bits <= 31)) fail(`and low bits ${bits}`);
	return (0x12000000 | ((bits - 1) << 10) | (register(n) << 5) | register(d)) >>> 0;
}

/** CSNEG w<d>, w<n>, w<m>, <cond>: w<n> when the condition holds, else -w<m>. */
export function csnegW(d: Register, n: Register, m: Register, cond: Condition): number {
	return (
		(0x5a800400 |
			(register(m) << 16) |
			(cond << 12) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** SXTW x<d>, w<n> */
export function sxtw(d: Register, n: Register): number {
	return (0x93407c00 | (register(n) << 5) | register(d)) >>> 0;
}

/** SXTH w<d>, w<n> */
export function sxthW(d: Register, n: Register): number {
	return (0x13003c00 | (register(n) << 5) | register(d)) >>> 0;
}

/** REV16 w<d>, w<n>: swaps the bytes of both halves. */
export function rev16W(d: Register, n: Register): number {
	return (0x5ac00400 | (register(n) << 5) | register(d)) >>> 0;
}

/** REV w<d>, w<n> */
export function revW(d: Register, n: Register): number {
	return (0x5ac00800 | (register(n) << 5) | register(d)) >>> 0;
}

/** REV x<d>, x<n> */
export function rev(d: Register, n: Register): number {
	return (0xdac00c00 | (register(n) << 5) | register(d)) >>> 0;
}

/** SMULH x<d>, x<n>, x<m>: the high 64 bits of the signed 128-bit product. */
export function smulh(d: Register, n: Register, m: Register): number {
	return (0x9b407c00 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** ADDS x<d>, x<n>, #imm: sets V on signed 64-bit overflow. */
export function addsImm(d: Register, n: Register, imm: number): number {
	return (
		(0xb1000000 |
			(unsigned(imm, 12, "adds immediate") << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** CMP x<n>, #imm */
export function cmpImm(n: Register, imm: number): number {
	return (
		(0xf100001f | (unsigned(imm, 12, "cmp immediate") << 10) | (register(n) << 5)) >>> 0
	);
}

/** SDIV x<d>, x<n>, x<m> */
export function sdiv(d: Register, n: Register, m: Register): number {
	return (0x9ac00c00 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** MSUB x<d>, x<n>, x<m>, x<a>: x<a> - x<n> * x<m>. */
export function msub(d: Register, n: Register, m: Register, a: Register): number {
	return (
		(0x9b008000 |
			(register(m) << 16) |
			(register(a) << 10) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** CSEL x<d>, x<n>, x<m>, <cond> */
export function csel(d: Register, n: Register, m: Register, cond: Condition): number {
	return (
		(0x9a800000 |
			(register(m) << 16) |
			(cond << 12) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

/** LDRB w<t>, [x<n>, #offset] */
export function ldrb(t: Register, n: Register, offset: number): number {
	return (
		(0x39400000 |
			(unsigned(offset, 12, "ldrb offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** A double-precision register, v0-v31. */
export type FRegister = number;

function threeFp(base: number, d: FRegister, n: FRegister, m: FRegister): number {
	return (base | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

function twoFp(base: number, d: FRegister, n: Register): number {
	return (base | (register(n) << 5) | register(d)) >>> 0;
}

/** FADD d<d>, d<n>, d<m> */
export const fadd = (d: FRegister, n: FRegister, m: FRegister) =>
	threeFp(0x1e602800, d, n, m);
/** FSUB d<d>, d<n>, d<m> */
export const fsub = (d: FRegister, n: FRegister, m: FRegister) =>
	threeFp(0x1e603800, d, n, m);
/** FMUL d<d>, d<n>, d<m> */
export const fmul = (d: FRegister, n: FRegister, m: FRegister) =>
	threeFp(0x1e600800, d, n, m);
/** FDIV d<d>, d<n>, d<m> */
export const fdiv = (d: FRegister, n: FRegister, m: FRegister) =>
	threeFp(0x1e601800, d, n, m);
/** FMAX d<d>, d<n>, d<m>: NaN when either is NaN, and +0 above -0, as `Math.max`. */
export const fmax = (d: FRegister, n: FRegister, m: FRegister) =>
	threeFp(0x1e604800, d, n, m);
/** FMIN d<d>, d<n>, d<m>: NaN when either is NaN, and -0 below +0, as `Math.min`. */
export const fmin = (d: FRegister, n: FRegister, m: FRegister) =>
	threeFp(0x1e605800, d, n, m);
/** FSQRT d<d>, d<n> */
export const fsqrt = (d: FRegister, n: FRegister) => twoFp(0x1e61c000, d, n);
/** FABS d<d>, d<n> */
export const fabs = (d: FRegister, n: FRegister) => twoFp(0x1e60c000, d, n);
/** FNEG d<d>, d<n> */
export const fneg = (d: FRegister, n: FRegister) => twoFp(0x1e614000, d, n);
/** FMOV d<d>, d<n> */
export const fmovD = (d: FRegister, n: FRegister) => twoFp(0x1e604000, d, n);
/** FRINTM d<d>, d<n>: round toward minus infinity. */
export const frintm = (d: FRegister, n: FRegister) => twoFp(0x1e654000, d, n);
/** FRINTP d<d>, d<n>: round toward plus infinity. */
export const frintp = (d: FRegister, n: FRegister) => twoFp(0x1e64c000, d, n);
/** FRINTZ d<d>, d<n>: round toward zero. */
export const frintz = (d: FRegister, n: FRegister) => twoFp(0x1e65c000, d, n);
/** FMOV d<d>, x<n>: the bits of a general register. */
export const fmovFromX = (d: FRegister, n: Register) => twoFp(0x9e670000, d, n);
/** FMOV x<d>, d<n>: the bits of a double register. */
export const fmovToX = (d: Register, n: FRegister) => twoFp(0x9e660000, d, n);
/** FMOV s<d>, w<n>: the bits of a single. */
export const fmovSFromW = (d: FRegister, n: Register) => twoFp(0x1e270000, d, n);
/** FMOV w<d>, s<n>: the bits of a single. */
export const fmovWFromS = (d: Register, n: FRegister) => twoFp(0x1e260000, d, n);
/** SCVTF d<d>, w<n> */
export const scvtfW = (d: FRegister, n: Register) => twoFp(0x1e620000, d, n);
/** SCVTF d<d>, x<n> */
export const scvtfX = (d: FRegister, n: Register) => twoFp(0x9e620000, d, n);
/** UCVTF d<d>, w<n>: w<n> read as unsigned. */
export const ucvtfW = (d: FRegister, n: Register) => twoFp(0x1e630000, d, n);
/**
 * FJCVTZS w<d>, d<n>: JavaScript's ToInt32 of a Number, modulo 2^32 with NaN and the
 * infinities as 0 (ARMv8.3 JSCVT, which every Apple arm64 core has).
 */
export const fjcvtzs = (d: Register, n: FRegister) => twoFp(0x1e7e0000, d, n);
/** FCVTZS w<d>, d<n>: truncates, saturating at the int32 bounds; NaN gives 0. */
export const fcvtzsW = (d: Register, n: FRegister) => twoFp(0x1e780000, d, n);
/** FCVTZS x<d>, d<n>: truncates, saturating at the int64 bounds; NaN gives 0. */
export const fcvtzsX = (d: Register, n: FRegister) => twoFp(0x9e780000, d, n);

/** FCVT to and from single or half precision. Half precision requires FEAT_FP16. */
export const fcvtDFromS = (d: FRegister, n: FRegister) => twoFp(0x1e22c000, d, n);
export const fcvtSFromD = (d: FRegister, n: FRegister) => twoFp(0x1e624000, d, n);
export const fcvtDFromH = (d: FRegister, n: FRegister) => twoFp(0x1ee2c000, d, n);
export const fcvtHFromD = (d: FRegister, n: FRegister) => twoFp(0x1e63c000, d, n);

/** FCVTNU w<d>, d<n>: saturates to uint32, rounds ties to even, and maps NaN to zero. */
export const fcvtnuW = (d: Register, n: FRegister) => twoFp(0x1e610000, d, n);

/** FCMP d<n>, d<m>. Unordered sets C and V, so MI, LS, GT, GE and EQ are false for NaN. */
export function fcmp(n: FRegister, m: FRegister): number {
	return (0x1e602000 | (register(m) << 16) | (register(n) << 5)) >>> 0;
}

/** FCMP d<n>, #0.0 */
export function fcmpZero(n: FRegister): number {
	return (0x1e602008 | (register(n) << 5)) >>> 0;
}

/** FCSEL d<d>, d<n>, d<m>, <cond> */
export function fcsel(d: FRegister, n: FRegister, m: FRegister, cond: Condition): number {
	return (
		(0x1e600c00 |
			(register(m) << 16) |
			(cond << 12) |
			(register(n) << 5) |
			register(d)) >>>
		0
	);
}

const doubleBits = new DataView(new ArrayBuffer(8));

/** The FMOV immediate encoding of a double, or undefined when it has none. */
export function fmovImmediate(value: number): number | undefined {
	doubleBits.setFloat64(0, value, true);
	const low = doubleBits.getUint32(0, true);
	const high = doubleBits.getUint32(4, true);
	// VFPExpandImm: sign a, exponent NOT(b):bbbbbbbb:cd, fraction efgh then 48 zeros.
	if (low !== 0 || (high & 0xffff) !== 0) return undefined;
	const exponent = (high >>> 20) & 0x7ff;
	const top = exponent >> 2;
	if (top !== 0b1_0000_0000 && top !== 0b0_1111_1111) return undefined;
	return (
		((high >>> 31) << 7) |
		((top & 1) << 6) |
		((exponent & 0b11) << 4) |
		((high >>> 16) & 0xf)
	);
}

/** FMOV d<d>, #imm8 */
export function fmovImm(d: FRegister, imm8: number): number {
	return (0x1e601000 | (unsigned(imm8, 8, "fmov immediate") << 13) | register(d)) >>> 0;
}

/** LDR d<t>, [x<n>, #offset] with an unsigned, 8-byte scaled offset. */
export function ldrD(t: FRegister, n: Register, offset: number): number {
	if (offset % 8 !== 0) fail(`ldr offset ${offset}`);
	return (
		(0xfd400000 |
			(unsigned(offset / 8, 12, "ldr offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** STR d<t>, [x<n>, #offset] with an unsigned, 8-byte scaled offset. */
export function strD(t: FRegister, n: Register, offset: number): number {
	if (offset % 8 !== 0) fail(`str offset ${offset}`);
	return (
		(0xfd000000 |
			(unsigned(offset / 8, 12, "str offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

export const RET = 0xd65f03c0;

/** BLR x<target>. */
export function blr(target: Register): number {
	return (0xd63f0000 | (register(target) << 5)) >>> 0;
}

export function br(target: Register): number {
	return (0xd61f0000 | (register(target) << 5)) >>> 0;
}

/** Sign-extends the low `bits` of an encoded field. */
export function signExtend(value: number, bits: number): number {
	const shift = 32 - bits;
	return (value << shift) >> shift;
}

/** The target of a B or BL at `pc`, or undefined for other instructions. */
export function decodeBranch26(word: number, pc: number): number | undefined {
	const opcode = word >>> 26;
	if (opcode !== 0b000101 && opcode !== 0b100101) return undefined;
	return pc + signExtend(word & 0x3ffffff, 26) * 4;
}

/** The target of a local branch at `pc`: B, B.cond, CBZ/CBNZ or TBZ/TBNZ. BL is not local. */
export function decodeLocalBranch(word: number, pc: number): number | undefined {
	if (word >>> 26 === 0b000101) return pc + signExtend(word & 0x3ffffff, 26) * 4;
	if ((word & 0xff000010) >>> 0 === 0x54000000)
		return pc + signExtend((word >>> 5) & 0x7ffff, 19) * 4;
	if ((word & 0x7e000000) >>> 0 === 0x34000000)
		return pc + signExtend((word >>> 5) & 0x7ffff, 19) * 4;
	if ((word & 0x7e000000) >>> 0 === 0x36000000)
		return pc + signExtend((word >>> 5) & 0x3fff, 14) * 4;
	return undefined;
}

/**
 * The checked entry tests how many arguments came, and goes on to the direct one when those
 * are enough: a branch that is taken costs more, and nearly every call passes enough.
 */
export function isDirectEntryPrelude(compare: number, incomplete: number): boolean {
	return (
		(compare & 0xffc003ff) >>> 0 === 0x3100003f &&
		(incomplete & 0xff00001f) >>> 0 === 0x5400000c
	);
}

export function isBl(word: number): boolean {
	return word >>> 26 === 0b100101;
}

export function isAdrp(word: number): boolean {
	return (word & 0x9f000000) >>> 0 === 0x90000000;
}

/** ADD x<d>, x<n>, #imm (64-bit, unshifted), the second half of an ADRP pair. */
export function isAddImm(word: number): boolean {
	return (word & 0xffc00000) >>> 0 === 0x91000000;
}

/** LDRSW x<t>, [x<n>, #imm], which can complete an ADRP too. */
export function isLoadSigned32(word: number): boolean {
	return (word & 0xffc00000) >>> 0 === 0xb9800000;
}

/** SUB w<d>, w<n>, #imm or its CMP, without a shift. */
export function isSubImm32(word: number): boolean {
	return (word & 0xdfc00000) >>> 0 === 0x51000000;
}

/**
 * A reference from code or data to a symbol the linker resolves: a BL, the page of an ADRP
 * and the page offset in the ADD or the load of a word after it, a 64-bit pointer, or a value
 * of at most 12 bits that an instruction has as its immediate.
 */
export interface Relocation {
	/** Byte offset of the instruction or pointer in its section. */
	readonly offset: number;
	readonly symbol: string;
	readonly kind:
		| "branch26"
		| "page21"
		| "pageoff12"
		| "loadoff12"
		| "pointer64"
		| "value12";
	readonly addend?: number;
}

/** `constantWords` for x0, per constant; a family repeats the same few constants. */
const constantSequences = new Map<bigint, ReadonlyArray<number>>();

function constantSequence(value: bigint): ReadonlyArray<number> {
	const key = BigInt.asUintN(64, value);
	let words = constantSequences.get(key);
	if (words === undefined) {
		words = constantWords(0, key);
		constantSequences.set(key, words);
	}
	return words;
}

/** How many instructions `movConstant` takes for `value`. */
export function constantLength(value: bigint): number {
	return constantSequence(value).length;
}

/**
 * The shortest sequence that puts a 64-bit constant in x<d>: MOVZ or MOVN with MOVKs
 * for the remaining halfwords, or an ORR of a bitmask immediate, alone or followed by
 * one MOVK. The ORR forms cover repeating patterns such as division multipliers.
 */
function constantWords(d: Register, value: bigint): Array<number> {
	const parts = [0, 1, 2, 3].map((hw) => Number((value >> BigInt(16 * hw)) & 0xffffn));
	const fill = (word: number, first: (part: number, hw: number) => number) => {
		const words: Array<number> = [];
		parts.forEach((part, hw) => {
			if (part === word) return;
			words.push(words.length === 0 ? first(part, hw) : movk(d, part, hw));
		});
		return words.length === 0 ? [first(word, 0)] : words;
	};
	let best = fill(0, (part, hw) => movz(d, part, hw));
	const inverted = fill(0xffff, (part, hw) => movn(d, ~part & 0xffff, hw));
	if (inverted.length < best.length) best = inverted;
	if (best.length <= 1) return best;
	const direct = logicalImmediate(value);
	if (direct !== undefined) return [orrImmediate(d, direct)];
	if (best.length <= 2) return best;
	for (let hw = 0; hw < 4; hw++) {
		const shift = BigInt(16 * hw);
		const others = value & ~(0xffffn << shift);
		for (const candidate of new Set([0, 0xffff, ...parts])) {
			const encoded = logicalImmediate(others | (BigInt(candidate) << shift));
			if (encoded !== undefined)
				return [orrImmediate(d, encoded), movk(d, parts[hw]!, hw)];
		}
	}
	return best;
}

/** MOVN x<d>, #imm16, LSL #(16 * hw) */
function movn(d: Register, imm16: number, hw: number): number {
	return (0x92800000 | (hw << 21) | (imm16 << 5) | register(d)) >>> 0;
}

/** ORR x<d>, xzr, #bitmask, with the N:immr:imms field `logicalImmediate` encodes. */
function orrImmediate(d: Register, encoded: number): number {
	return (0xb20003e0 | (encoded << 10) | register(d)) >>> 0;
}

/**
 * The 13-bit N:immr:imms field of a 64-bit bitmask immediate: a rotated run of ones
 * repeated in elements of 2 to 64 bits. Undefined when `value` has no such form,
 * which includes all zeros and all ones. Constant materialization asks this for
 * every candidate, so it works in constant time on 32-bit halves.
 */
function logicalImmediate(value: bigint): number | undefined {
	const low = Number(value & 0xffff_ffffn);
	const high = Number((value >> 32n) & 0xffff_ffffn);
	if (low === high) return elementImmediate(low);
	let start: number;
	let ones: number;
	if (isShiftedMask64(value)) {
		start = trailingZeros64(low, high);
		if (start < 32) {
			ones = trailingOnes32(low >>> start);
			if (ones === 32 - start) ones += trailingOnes32(high);
		} else {
			ones = trailingOnes32(high >>> (start - 32));
		}
	} else {
		// 1^a 0^b 1^c: the complement must be one shifted run of ones.
		if (!isShiftedMask64(~value & 0xffff_ffff_ffff_ffffn)) return undefined;
		const leading = high === 0xffff_ffff ? 32 + Math.clz32(~low) : Math.clz32(~high);
		const trailing =
			low === 0xffff_ffff ? 32 + trailingZeros32(~high) : trailingZeros32(~low);
		start = 64 - leading;
		ones = leading + trailing;
	}
	return (1 << 12) | (((64 - start) & 63) << 6) | (ones - 1);
}

/** `logicalImmediate` for a value whose halves are equal: an element of at most 32 bits. */
function elementImmediate(pattern: number): number | undefined {
	let size = 32;
	while (size > 2) {
		const half = size / 2;
		const mask = 2 ** half - 1;
		if ((pattern & mask) !== ((pattern >>> half) & mask)) break;
		size = half;
	}
	const mask = size === 32 ? 0xffff_ffff : 2 ** size - 1;
	const element = (pattern & mask) >>> 0;
	if (element === 0 || element === mask) return undefined;
	let start: number;
	let ones: number;
	if (isShiftedMask32(element)) {
		start = trailingZeros32(element);
		ones = trailingZeros32(~(element >>> start));
	} else {
		// Fill the bits above the element so the wrapped run reads as 1^a 0^b 1^c in 32 bits.
		const filled = (element | ~mask) >>> 0;
		if (!isShiftedMask32(~filled >>> 0)) return undefined;
		const leading = Math.clz32(~filled);
		start = 32 - leading;
		ones = leading + trailingZeros32(~filled) - (32 - size);
	}
	const immr = (size - start) & (size - 1);
	const imms = ((~(size - 1) << 1) & 0x3f) | (ones - 1);
	return (immr << 6) | imms;
}

function isShiftedMask32(value: number): boolean {
	const filled = (value | (value - 1)) >>> 0;
	return value !== 0 && ((filled + 1) & filled) === 0;
}

function isShiftedMask64(value: bigint): boolean {
	const filled = value | (value - 1n);
	return value !== 0n && ((filled + 1n) & filled) === 0n;
}

/** Trailing zeros of a nonzero 32-bit value. */
function trailingZeros32(value: number): number {
	return 31 - Math.clz32(value & -value);
}

function trailingOnes32(value: number): number {
	return value === 0xffff_ffff ? 32 : trailingZeros32(~value);
}

function trailingZeros64(low: number, high: number): number {
	return low !== 0 ? trailingZeros32(low) : 32 + trailingZeros32(high);
}

/** A64 words are little-endian; a host of the same order copies its words as they are. */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Where a label is that has no place yet, without and with a branch that goes there. */
const UNUSED = -1;
const USED = -2;

/** The largest array of words that is kept for the next function. */
const MAX_IDLE_WORDS = 1 << 16;

export class Assembler {
	/** The words of the last function, which the next one writes over. */
	static #idle: Uint32Array | undefined;

	#words = Assembler.#take();
	/** How many words fit, apart from the array since every instruction asks. */
	#capacity = this.#words.length;
	#size = 0;
	#labels: Array<number> = [];
	/** Where the last label is bound, from which on code doesn't know what came before. */
	#bound = 0;
	// Operation index, target label and displacement width for each local branch.
	#fixups: Array<number> = [];
	#relocations: Array<Relocation> = [];
	/** The first word that nothing outside of the code so far refers to. */
	#open = 0;

	static #take(): Uint32Array {
		const words = Assembler.#idle ?? new Uint32Array(1024);
		Assembler.#idle = undefined;
		return words;
	}

	get offset(): number {
		this.#open = this.#size;
		return this.#size * 4;
	}

	/** General register destinations of the native instructions just emitted, for lowering audits. */
	generalWritesSince(offset: number): number {
		let writes = 0;
		for (let at = offset >>> 2; at < this.#size; at++) {
			const word = this.#words[at]!;
			const group = (word >>> 25) & 15;
			const destination = 1 << (word & 31);
			if ((group & 7) === 4) {
				if ((word & 0x04400000) !== 0x00400000) continue;
				writes |= destination;
				if (((word >>> 27) & 7) === 5) writes |= 1 << ((word >>> 10) & 31);
				continue;
			}
			if ((group & 14) === 8 || (group & 7) === 5) {
				// A conditional comparison has flags there.
				if ((word & 0x1fe00000) !== 0x1a400000) writes |= destination;
				continue;
			}
			switch ((word & 0xfffffc00) >>> 0) {
				case 0x9e660000: // FMOV Xd, Dn
				case 0x1e260000: // FMOV Wd, Sn
				case 0x1e7e0000: // FJCVTZS
				case 0x1e780000: // FCVTZS Wd
				case 0x9e780000: // FCVTZS Xd
				case 0x1e610000: // FCVTNU Wd
					writes |= destination;
			}
		}
		return writes;
	}

	emit(word: number): void {
		const at = this.#size;
		if (at === this.#capacity) {
			this.#capacity = 2 * at;
			const grown = new Uint32Array(this.#capacity);
			grown.set(this.#words);
			this.#words = grown;
		}
		this.#words[at] = word;
		this.#size = at + 1;
	}

	label(): number {
		this.#labels.push(UNUSED);
		return this.#labels.length - 1;
	}

	/** Whether a branch so far goes to the label. */
	isUsed(label: number): boolean {
		return this.#labels[label] !== UNUSED;
	}

	labelOffset(label: number): number {
		const at = this.#labels[label];
		if (at === undefined || at < 0) fail(`unbound label ${label}`);
		return at * 4;
	}

	/** Whether the last instruction wrote x<register> by its lower half, which clears the other. */
	isNarrow(register: Register): boolean {
		if (this.#size === this.#bound) return false;
		const word = this.#words[this.#size - 1]!;
		if ((word & 31) !== register) return false;
		// Loads of a word or less without a sign.
		if ((word & 0x3e000000) === 0x38000000)
			return (word & 0x00c00000) === 0x00400000 && word >>> 30 !== 3;
		// Processing with an immediate, but no address, or with registers.
		return (
			word >>> 31 === 0 &&
			(((word & 0x1c000000) === 0x10000000 && (word & 0x1f000000) !== 0x10000000) ||
				((word & 0x0e000000) === 0x0a000000 &&
					// A conditional comparison has flags there.
					(word & 0x1fe00000) !== 0x1a400000))
		);
	}

	bind(label: number): void {
		if (this.#labels[label]! >= 0) fail(`label ${label} bound twice`);
		this.#labels[label] = this.#size;
		this.#bound = this.#open = this.#size;
	}

	takeBack(offset: number): boolean {
		if (this.#bound === this.#size) return false;
		this.#size = offset / 4;
		while (this.#fixups.at(-3)! >= this.#size) this.#fixups.length -= 3;
		return true;
	}

	/**
	 * Makes one STP of the store of x<reg> at `offset` from x<base> and the instruction right
	 * before it, when that stores what is next to it.
	 */
	joinStore(reg: Register, base: Register, offset: number): boolean {
		const last = this.#size - 1;
		if (last < this.#open) return false;
		const word = this.#words[last]!;
		// STR <Xt>, [<Xn|SP>, #imm12 * 8]
		if (word >>> 22 !== 0x3e4 || ((word >>> 5) & 31) !== base) return false;
		const before = ((word >>> 10) & 0xfff) * 8;
		const low = Math.min(before, offset);
		if (Math.abs(before - offset) !== 8 || low > 63 * 8) return false;
		const other = word & 31;
		this.#words[last] =
			before < offset ? stp(other, reg, base, low) : stp(reg, other, base, low);
		return true;
	}

	/** The register that the instruction right before stored at `offset` from x<base>, if it did. */
	justStored(base: Register, offset: number): Register | undefined {
		const last = this.#size - 1;
		if (last < this.#open) return undefined;
		const word = this.#words[last]!;
		if (((word >>> 5) & 31) !== base) return undefined;
		// STR <Xt>, [<Xn|SP>, #imm12 * 8]
		if (word >>> 22 === 0x3e4)
			return ((word >>> 10) & 0xfff) * 8 === offset ? word & 31 : undefined;
		// STP <Xt>, <Xt2>, [<Xn|SP>, #imm7 * 8]
		if (word >>> 22 !== 0x2a4) return undefined;
		const first = ((word << 10) >> 25) * 8;
		return first === offset
			? word & 31
			: first + 8 === offset
				? (word >>> 10) & 31
				: undefined;
	}

	#branch(word: number, label: number, width: 14 | 19 | 26): void {
		const fixups = this.#fixups;
		fixups.push(this.#size);
		fixups.push(label);
		fixups.push(width);
		if (this.#labels[label]! < 0) this.#labels[label] = USED;
		this.emit(word);
	}

	b(label: number): void {
		this.#branch(0x14000000, label, 26);
	}

	/** B.cond to a nearby label (within 1 MiB). */
	bcond(cond: Condition, label: number): void {
		this.#branch(0x54000000 | cond, label, 19);
	}

	/** A conditional branch to any label of the function: B.<inverse> over a B. */
	bcondFar(cond: Condition, label: number): void {
		this.emit(0x54000000 | (2 << 5) | (cond ^ 1));
		this.b(label);
	}

	/** TBZ <reg>, #bit, label (within 32 KiB); bits 32-63 test the x register. */
	tbz(reg: Register, bit: number, label: number): void {
		this.#testBit(0x36000000, reg, bit, label);
	}

	/** TBNZ <reg>, #bit, label (within 32 KiB); bits 32-63 test the x register. */
	tbnz(reg: Register, bit: number, label: number): void {
		this.#testBit(0x37000000, reg, bit, label);
	}

	#testBit(opcode: number, reg: Register, bit: number, label: number): void {
		unsigned(bit, 6, "test bit");
		this.#branch(
			opcode | ((bit >> 5) << 31) | ((bit & 31) << 19) | register(reg),
			label,
			14,
		);
	}

	/** CBZ w<reg>, label (within 1 MiB). */
	cbzW(reg: Register, label: number): void {
		this.#branch(0x34000000 | register(reg), label, 19);
	}

	/** CBNZ w<reg>, label (within 1 MiB). */
	cbnzW(reg: Register, label: number): void {
		this.#branch(0x35000000 | register(reg), label, 19);
	}

	/** CBZ x<reg>, label (within 1 MiB). */
	cbz(reg: Register, label: number): void {
		this.#branch(0xb4000000 | register(reg), label, 19);
	}

	/** CBNZ x<reg>, label (within 1 MiB). */
	cbnz(reg: Register, label: number): void {
		this.#branch(0xb5000000 | register(reg), label, 19);
	}

	/** BL to an external symbol; the linker fills the displacement. */
	bl(symbol: string, addend = 0): void {
		this.#relocations.push({
			offset: this.offset,
			symbol,
			kind: "branch26",
			...(addend === 0 ? {} : { addend }),
		});
		this.emit(0x94000000);
	}

	/** B to an external symbol; the linker fills the displacement. */
	bSymbol(symbol: string): void {
		this.#relocations.push({ offset: this.offset, symbol, kind: "branch26" });
		this.emit(0x14000000);
	}

	/** BL to a label of the function. */
	blLocal(label: number): void {
		this.#branch(0x94000000, label, 26);
	}

	/** x<d> = the address of an external symbol, through ADRP and ADD. */
	address(d: Register, symbol: string): void {
		this.#relocations.push({ offset: this.offset, symbol, kind: "page21" });
		this.emit((0x90000000 | register(d)) >>> 0);
		this.#relocations.push({ offset: this.offset, symbol, kind: "pageoff12" });
		this.emit(addImm(d, d, 0));
	}

	/** LDRSW x<d>, [the address `addend` bytes from an external symbol], through ADRP. */
	loadSigned32At(d: Register, symbol: string, addend: number): void {
		this.#relocations.push({ offset: this.offset, symbol, kind: "page21", addend });
		this.emit((0x90000000 | register(d)) >>> 0);
		this.#relocations.push({ offset: this.offset, symbol, kind: "loadoff12", addend });
		this.emit((0xb9800000 | (register(d) << 5) | register(d)) >>> 0);
	}

	/** SUB w<d>, w<n>, #value of a symbol, and CMP for the zero register. */
	subSymbol(d: Register, n: Register, symbol: string, flags = false): void {
		this.#relocations.push({ offset: this.offset, symbol, kind: "value12" });
		this.emit(
			((flags ? 0x71000000 : 0x51000000) | (register(n) << 5) | register(d)) >>> 0,
		);
	}

	/** Materializes a 64-bit constant with MOVZ and the fewest MOVKs. */
	movConstant(d: Register, value: bigint): void {
		// Every form in the sequence names its destination in bits 0-4.
		for (const word of constantSequence(value)) this.emit(word | register(d));
	}

	/** Materializes an int32 in w<d>, clearing the upper half of x<d>. */
	movInt32(d: Register, value: number): void {
		if (!(Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31))
			fail(`int32 ${value}`);
		if (value >= 0 && value <= 0xffff) this.emit(movzW(d, value));
		else if (value < 0 && value >= -0x10000) this.emit(movnW(d, ~value & 0xffff));
		else {
			const bits = value >>> 0;
			this.emit(movzW(d, bits & 0xffff));
			this.emit(movkWHigh(d, bits >>> 16));
		}
	}

	finish(): { code: Uint8Array; relocations: ReadonlyArray<Relocation> } {
		const fixups = this.#fixups;
		const labels = this.#labels;
		const words = this.#words;
		for (let index = 0; index < fixups.length; index += 3) {
			const at = fixups[index]!;
			const label = fixups[index + 1]!;
			const width = fixups[index + 2]!;
			const target = labels[label];
			if (target === undefined || target < 0) fail(`unbound label ${label}`);
			const delta = target - at;
			const limit = 1 << (width - 1);
			if (delta < -limit || delta >= limit)
				throw new BranchRange(`arm64: branch displacement ${delta}`);
			const shift = width === 26 ? 0 : 5;
			const mask = (limit * 2 - 1) << shift;
			words[at] = (words[at]! & ~mask) | ((delta << shift) & mask);
		}

		const code = new Uint8Array(words.buffer.slice(0, this.#size * 4));
		if (words.length <= MAX_IDLE_WORDS) Assembler.#idle = words;
		if (!LITTLE_ENDIAN) {
			const view = new DataView(code.buffer);
			for (let index = 0; index < this.#size; index++)
				view.setUint32(index * 4, words[index]!, true);
		}
		return { code, relocations: this.#relocations };
	}
}
