/**
 * A64 instruction encoders and a single-pass assembler with local labels and
 * relocations against external symbols. Only the forms the code generator selects
 * exist; every immediate is range-checked so an out-of-range operand fails at
 * encoding instead of producing a different instruction.
 */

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

function check(condition: boolean, message: string): void {
	if (!condition) throw new RangeError(`arm64: ${message}`);
}

function register(value: Register): number {
	check(Number.isInteger(value) && value >= 0 && value <= 31, `register ${value}`);
	return value;
}

function unsigned(value: number, bits: number, what: string): number {
	check(Number.isInteger(value) && value >= 0 && value < 2 ** bits, `${what} ${value}`);
	return value;
}

/** STP x<a>, x<b>, [x<base>, #offset]! */
export function stpPre(a: Register, b: Register, base: Register, offset: number): number {
	check(offset % 8 === 0 && offset >= -512 && offset <= 504, `stp offset ${offset}`);
	return (
		(0xa9800000 |
			(((offset / 8) & 0x7f) << 15) |
			(register(b) << 10) |
			(register(base) << 5) |
			register(a)) >>>
		0
	);
}

/** LDP x<a>, x<b>, [x<base>], #offset */
export function ldpPost(
	a: Register,
	b: Register,
	base: Register,
	offset: number,
): number {
	check(offset % 8 === 0 && offset >= -512 && offset <= 504, `ldp offset ${offset}`);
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

/** CMP x<n>, w<m>, SXTW: equal when x<n> is the sign extension of its low word. */
export function cmpSxtw(n: Register, m: Register): number {
	return (0xeb20c01f | (register(m) << 16) | (register(n) << 5)) >>> 0;
}

/** CMP x<n>, x<m> */
export function cmp(n: Register, m: Register): number {
	return (0xeb00001f | (register(m) << 16) | (register(n) << 5)) >>> 0;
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

/** ORR x<d>, x<n>, x<m> */
export function orr(d: Register, n: Register, m: Register): number {
	return (0xaa000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** ORR w<d>, w<n>, w<m> */
export function orrW(d: Register, n: Register, m: Register): number {
	return (0x2a000000 | (register(m) << 16) | (register(n) << 5) | register(d)) >>> 0;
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
	check(offset % 8 === 0, `str offset ${offset}`);
	return (
		(0xf9000000 |
			(unsigned(offset / 8, 12, "str offset") << 10) |
			(register(n) << 5) |
			register(t)) >>>
		0
	);
}

/** LDR x<t>, [x<n>, #offset] with an unsigned, 8-byte scaled offset. */
export function ldr(t: Register, n: Register, offset: number): number {
	check(offset % 8 === 0, `ldr offset ${offset}`);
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

/** LSR x<d>, x<n>, #shift */
export function lsr(d: Register, n: Register, shift: number): number {
	unsigned(shift, 6, "lsr shift");
	return (0xd340fc00 | (shift << 16) | (register(n) << 5) | register(d)) >>> 0;
}

/** EOR x<d>, x<n>, #1 */
export function eorOne(d: Register, n: Register): number {
	return (0xd2400000 | (register(n) << 5) | register(d)) >>> 0;
}

/** MOV to or from SP, which the ORR form of MOV cannot name: ADD x<d>, x<n>, #0. */
export function movSp(d: Register, n: Register): number {
	return addImm(d, n, 0);
}

export const RET = 0xd65f03c0;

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

/**
 * A reference from code or data to a symbol the linker resolves: a BL, an
 * ADRP/ADD pair's page and page offset, or a 64-bit pointer.
 */
export interface Relocation {
	/** Byte offset of the instruction or pointer in its section. */
	readonly offset: number;
	readonly symbol: string;
	readonly kind: "branch26" | "page21" | "pageoff12" | "pointer64";
}

type LabelFixup =
	| { readonly at: number; readonly label: number; readonly kind: "b" }
	| {
			readonly at: number;
			readonly label: number;
			readonly kind: "bcond";
			readonly cond: Condition;
	  }
	| {
			readonly at: number;
			readonly label: number;
			readonly kind: "tbz" | "tbnz";
			readonly reg: Register;
			readonly bit: number;
	  }
	| {
			readonly at: number;
			readonly label: number;
			readonly kind: "cbz" | "cbnz";
			readonly reg: Register;
	  };

/** Collects instructions, binds local labels and records relocations. */
export class Assembler {
	#words: Array<number> = [];
	#labels: Array<number> = [];
	#fixups: Array<LabelFixup> = [];
	#relocations: Array<Relocation> = [];

	get offset(): number {
		return this.#words.length * 4;
	}

	emit(...words: ReadonlyArray<number>): void {
		for (const word of words) this.#words.push(word >>> 0);
	}

	label(): number {
		this.#labels.push(-1);
		return this.#labels.length - 1;
	}

	bind(label: number): void {
		check(this.#labels[label] === -1, `label ${label} bound twice`);
		this.#labels[label] = this.#words.length;
	}

	b(label: number): void {
		this.#fixups.push({ at: this.#words.length, label, kind: "b" });
		this.#words.push(0);
	}

	/** B.cond to a nearby label (within 1 MiB). */
	bcond(cond: Condition, label: number): void {
		this.#fixups.push({ at: this.#words.length, label, kind: "bcond", cond });
		this.#words.push(0);
	}

	/** A conditional branch to any label of the function: B.<inverse> over a B. */
	bcondFar(cond: Condition, label: number): void {
		this.emit(0x54000000 | (2 << 5) | (cond ^ 1));
		this.b(label);
	}

	/** TBZ w<reg>, #bit, label (within 32 KiB). */
	tbz(reg: Register, bit: number, label: number): void {
		this.#fixups.push({ at: this.#words.length, label, kind: "tbz", reg, bit });
		this.#words.push(0);
	}

	/** TBNZ w<reg>, #bit, label (within 32 KiB). */
	tbnz(reg: Register, bit: number, label: number): void {
		this.#fixups.push({ at: this.#words.length, label, kind: "tbnz", reg, bit });
		this.#words.push(0);
	}

	/** CBZ w<reg>, label (within 1 MiB). */
	cbzW(reg: Register, label: number): void {
		this.#fixups.push({ at: this.#words.length, label, kind: "cbz", reg });
		this.#words.push(0);
	}

	/** CBNZ w<reg>, label (within 1 MiB). */
	cbnzW(reg: Register, label: number): void {
		this.#fixups.push({ at: this.#words.length, label, kind: "cbnz", reg });
		this.#words.push(0);
	}

	/** BL to an external symbol; the linker fills the displacement. */
	bl(symbol: string): void {
		this.#relocations.push({ offset: this.offset, symbol, kind: "branch26" });
		this.#words.push(0x94000000);
	}

	/** x<d> = the address of an external symbol, through ADRP and ADD. */
	address(d: Register, symbol: string): void {
		this.#relocations.push({ offset: this.offset, symbol, kind: "page21" });
		this.#words.push((0x90000000 | register(d)) >>> 0);
		this.#relocations.push({ offset: this.offset, symbol, kind: "pageoff12" });
		this.#words.push(addImm(d, d, 0));
	}

	/** Materializes a 64-bit constant with MOVZ and the fewest MOVKs. */
	movConstant(d: Register, value: bigint): void {
		const parts = [0, 1, 2, 3].map((hw) => Number((value >> BigInt(16 * hw)) & 0xffffn));
		const first = parts.findIndex((part) => part !== 0);
		if (first === -1) {
			this.emit(movz(d, 0, 0));
			return;
		}
		this.emit(movz(d, parts[first]!, first));
		for (let hw = first + 1; hw < 4; hw++) {
			if (parts[hw] !== 0) this.emit(movk(d, parts[hw]!, hw));
		}
	}

	/** Materializes an int32 in w<d>, clearing the upper half of x<d>. */
	movInt32(d: Register, value: number): void {
		check(
			Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31,
			`int32 ${value}`,
		);
		if (value >= 0 && value <= 0xffff) this.emit(movzW(d, value));
		else if (value < 0 && value >= -0x10000) this.emit(movnW(d, ~value & 0xffff));
		else {
			const bits = value >>> 0;
			this.emit(movzW(d, bits & 0xffff), movkWHigh(d, bits >>> 16));
		}
	}

	finish(): { code: Uint8Array; relocations: ReadonlyArray<Relocation> } {
		for (const fixup of this.#fixups) {
			const target = this.#labels[fixup.label];
			check(target !== undefined && target >= 0, `unbound label ${fixup.label}`);
			const delta = target! - fixup.at;
			let word: number;
			switch (fixup.kind) {
				case "b":
					check(delta >= -(2 ** 25) && delta < 2 ** 25, `b displacement ${delta}`);
					word = 0x14000000 | (delta & 0x3ffffff);
					break;
				case "bcond":
					check(delta >= -(2 ** 18) && delta < 2 ** 18, `b.cond displacement ${delta}`);
					word = 0x54000000 | ((delta & 0x7ffff) << 5) | fixup.cond;
					break;
				case "cbz":
				case "cbnz":
					check(
						delta >= -(2 ** 18) && delta < 2 ** 18,
						`${fixup.kind} displacement ${delta}`,
					);
					word =
						(fixup.kind === "cbz" ? 0x34000000 : 0x35000000) |
						((delta & 0x7ffff) << 5) |
						register(fixup.reg);
					break;
				case "tbz":
				case "tbnz":
					check(
						delta >= -(2 ** 13) && delta < 2 ** 13,
						`${fixup.kind} displacement ${delta}`,
					);
					unsigned(fixup.bit, 5, `${fixup.kind} bit`);
					word =
						(fixup.kind === "tbz" ? 0x36000000 : 0x37000000) |
						(fixup.bit << 19) |
						((delta & 0x3fff) << 5) |
						register(fixup.reg);
					break;
			}
			this.#words[fixup.at] = word >>> 0;
		}
		const code = new Uint8Array(this.#words.length * 4);
		const view = new DataView(code.buffer);
		this.#words.forEach((word, index) => view.setUint32(index * 4, word, true));
		return { code, relocations: this.#relocations };
	}
}
