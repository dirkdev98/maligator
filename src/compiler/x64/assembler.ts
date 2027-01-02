/**
 * x86-64 instruction encoding with local labels and relocations against symbols.
 * The assembler relaxes local jumps before returning the finished layout. The same
 * forms drive `decode`, so the verifier can walk every instruction the encoder
 * produces. Operands are range-checked: an operand a form cannot
 * express throws instead of encoding a different instruction.
 */

export type Gpr = number;
export type Xmm = number;

export const RAX = 0;
export const RCX = 1;
export const RDX = 2;
export const RBX = 3;
export const RSP = 4;
export const RBP = 5;
export const RSI = 6;
export const RDI = 7;
/** Distinguishes the temporary from an allocation to the same physical register. */
export const WORD_SCRATCH = 32 + RDI;
export const R8 = 8;
export const R9 = 9;
export const R10 = 10;
export const R11 = 11;
export const R12 = 12;
export const R13 = 13;
export const R14 = 14;
export const R15 = 15;
/** A memory base that addresses relative to the next instruction. */
export const RIP = 16;

/** Condition codes, as the low nibble of Jcc, SETcc and CMOVcc. */
export const Cc = {
	o: 0,
	no: 1,
	b: 2,
	ae: 3,
	e: 4,
	ne: 5,
	be: 6,
	a: 7,
	s: 8,
	ns: 9,
	p: 10,
	np: 11,
	l: 12,
	ge: 13,
	le: 14,
	g: 15,
} as const;
export type Condition = (typeof Cc)[keyof typeof Cc];

/** The condition that holds exactly when `cond` does not. */
export function invert(cond: Condition): Condition {
	return (cond ^ 1) as Condition;
}

type Scale = 1 | 2 | 4 | 8;

export interface Memory {
	/** A general register, or `RIP`. */
	readonly base: number;
	readonly index?: Gpr;
	readonly scale?: Scale;
	readonly disp: number;
}

export type Width = 8 | 32 | 64;

function fail(message: string): never {
	throw new RangeError(`x64: ${message}`);
}

function gpr(value: number): number {
	if (!(Number.isInteger(value) && value >= 0 && value <= 15)) fail(`register ${value}`);
	return value;
}

function int32(value: number, what: string): number {
	if (!(Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31))
		fail(`${what} ${value}`);
	return value;
}

const isInt8 = (value: number) => value >= -128 && value <= 127;

const Shape = { none: 0, modrm: 1, plusReg: 2, relative: 3 } as const;
type ShapeKind = (typeof Shape)[keyof typeof Shape];

type Form = number;
// Bits 0-15 hold the opcode. The remaining fields describe what surrounds it.
const OPCODE_MASK = 0xffff;
const SHAPE_SHIFT = 16;
const PREFIX_SHIFT = 18;
const REX_W = 1 << 20;
const DIGIT_SHIFT = 21;
const IMM_SHIFT = 25;
const WRITES_SHIFT = 27;
/** What an instruction changes that can hold the word of a frame slot: a general register or memory. */
const Writes = {
	nothing: 0,
	/** The register in ModRM.reg, or the one of a `plusReg` opcode. */
	reg: 1,
	/** What ModRM.rm names: a register, or memory when it has a displacement. */
	rm: 2,
	/** A register that no operand names, or what the code it goes to changes. */
	any: 3,
} as const;
type WritesKind = (typeof Writes)[keyof typeof Writes];
/** Set on a form that can leave the upper half of the register that it changes as it was. */
const KEEPS_UPPER = 1 << 29;
const PREFIXES = [0, 0x66, 0xf2, 0xf3];
const forms: Array<Form> = [];

function form(
	opcode: number,
	shape: ShapeKind,
	imm: 0 | 1 | 4 | 8 = 0,
	digit = -1,
	prefix = 0,
	w = false,
	writes: WritesKind = Writes.nothing,
): Form {
	const immCode = imm <= 1 ? imm : imm === 4 ? 2 : 3;
	const packed =
		opcode |
		(shape << SHAPE_SHIFT) |
		(PREFIXES.indexOf(prefix) << PREFIX_SHIFT) |
		(w ? REX_W : 0) |
		((digit + 1) << DIGIT_SHIFT) |
		(immCode << IMM_SHIFT);
	forms.push(packed);
	return packed | (writes << WRITES_SHIFT);
}

function wide(form: Form, width: Width): Form {
	return width === 64 ? form | REX_W : form;
}

/** `/digit` of each two-operand ALU operation, whose opcode is `8 * digit + 1`. */
export const ALU = { add: 0, or: 1, and: 4, sub: 5, xor: 6, cmp: 7 } as const;
export type AluOp = keyof typeof ALU;
/** `/digit` of the 0xF7 group, whose multiplications and divisions use RDX:RAX. */
export const UNARY = { not: 2, neg: 3, imul: 5, idiv: 7 } as const;
export type UnaryOp = keyof typeof UNARY;
/** `/digit` of the 0xC1 and 0xD3 shifts. */
export const SHIFT = { rol: 0, ror: 1, shl: 4, shr: 5, sar: 7 } as const;
export type ShiftOp = keyof typeof SHIFT;

/** Scalar double operations of the form `op xmm, xmm/m64`. */
export const SSE = {
	movsd: { prefix: 0xf2, opcode: [0x0f, 0x10] },
	cvtss2sd: { prefix: 0xf3, opcode: [0x0f, 0x5a] },
	cvtsd2ss: { prefix: 0xf2, opcode: [0x0f, 0x5a] },
	pcmpeqd: { prefix: 0x66, opcode: [0x0f, 0x76] },
	movapd: { prefix: 0x66, opcode: [0x0f, 0x28] },
	sqrtsd: { prefix: 0xf2, opcode: [0x0f, 0x51] },
	andpd: { prefix: 0x66, opcode: [0x0f, 0x54] },
	orpd: { prefix: 0x66, opcode: [0x0f, 0x56] },
	xorpd: { prefix: 0x66, opcode: [0x0f, 0x57] },
	xorps: { prefix: 0, opcode: [0x0f, 0x57] },
	addsd: { prefix: 0xf2, opcode: [0x0f, 0x58] },
	mulsd: { prefix: 0xf2, opcode: [0x0f, 0x59] },
	subsd: { prefix: 0xf2, opcode: [0x0f, 0x5c] },
	minsd: { prefix: 0xf2, opcode: [0x0f, 0x5d] },
	divsd: { prefix: 0xf2, opcode: [0x0f, 0x5e] },
	maxsd: { prefix: 0xf2, opcode: [0x0f, 0x5f] },
	ucomisd: { prefix: 0x66, opcode: [0x0f, 0x2e] },
} as const satisfies Record<
	string,
	{ prefix: 0 | 0x66 | 0xf2 | 0xf3; opcode: ReadonlyArray<number> }
>;
export type SseOp = keyof typeof SSE;

function digitForms(
	digits: Record<string, number>,
	make: (digit: number) => Form,
): Array<Form> {
	const rows: Array<Form> = [];
	for (const digit of Object.values(digits)) rows[digit] = make(digit);
	return rows;
}

const modrm = (
	opcode: number,
	imm: 0 | 1 | 4 | 8 = 0,
	digit = -1,
	prefix = 0,
	w = false,
) => form(opcode, Shape.modrm, imm, digit, prefix, w);
/** A `modrm` form that changes the register in ModRM.reg. */
const intoReg = (...form: Parameters<typeof modrm>) =>
	modrm(...form) | (Writes.reg << WRITES_SHIFT);
/** A `modrm` form that changes the register or the memory in ModRM.rm. */
const intoRm = (...form: Parameters<typeof modrm>) =>
	modrm(...form) | (Writes.rm << WRITES_SHIFT);
const byteRm = (...form: Parameters<typeof modrm>) => intoRm(...form) | KEEPS_UPPER;

const JMP_SHORT = 0xeb;
const JCC_SHORT = 0x70;
const NO_FIXUPS = new Uint32Array(1);
/**
 * Intel processors from Skylake up to Comet Lake decode a block of this size again each time
 * it runs when a jump, with a comparison fused to it, reaches its end or crosses it.
 */
export const JUMP_BLOCK = 32;
/** The place of a label in a fixup that is room to move the jump after it to the next block. */
const ROOM = -1;
/** An instruction has at most 15 bytes, and what is fused with a jump rarely needs more. */
const ROOM_SIZE = 15;

/** Every form the assembler emits. */
const FORMS = {
	nop: form(0x90, Shape.none),
	longNop: modrm(0x0f1f, 0, 0),
	alu: digitForms(ALU, (digit) => (digit === ALU.cmp ? modrm : intoRm)(8 * digit + 1)),
	aluLoad: digitForms(ALU, (digit) =>
		(digit === ALU.cmp ? modrm : intoReg)(8 * digit + 3),
	),
	aluImm8Byte: digitForms(ALU, (digit) =>
		(digit === ALU.cmp ? modrm : byteRm)(0x80, 1, digit),
	),
	aluImm32: digitForms(ALU, (digit) =>
		(digit === ALU.cmp ? modrm : intoRm)(0x81, 4, digit),
	),
	aluImm8: digitForms(ALU, (digit) =>
		(digit === ALU.cmp ? modrm : intoRm)(0x83, 1, digit),
	),
	test8: modrm(0x84),
	test: modrm(0x85),
	movStore8: byteRm(0x88),
	movStore: intoRm(0x89),
	movStore16: byteRm(0x89, 0, -1, 0x66),
	movsxd: intoReg(0x63, 0, -1, 0, true),
	movLoad: intoReg(0x8b),
	lea: intoReg(0x8d),
	movImm32: intoRm(0xc7, 4, 0),
	testImm32: modrm(0xf7, 4, 0),
	unary: digitForms(
		UNARY,
		(digit) =>
			modrm(0xf7, 0, digit) |
			// The multiplications and divisions change RAX and RDX.
			((digit === UNARY.not || digit === UNARY.neg ? Writes.rm : Writes.any) <<
				WRITES_SHIFT),
	),
	shift: digitForms(SHIFT, (digit) => intoRm(0xc1, 1, digit)),
	// A shift by zero writes nothing.
	shiftCl: digitForms(SHIFT, (digit) => intoRm(0xd3, 0, digit) | KEEPS_UPPER),
	shrd: intoRm(0x0fac, 1),
	bt: modrm(0x0fba, 1, 4, 0, true),
	btr: intoRm(0x0fba, 1, 6, 0, true),
	imul: intoReg(0x0faf),
	// Neither do these when there is no bit to find.
	tzcnt: intoReg(0x0fbc, 0, -1, 0xf3) | KEEPS_UPPER,
	bsr: intoReg(0x0fbd) | KEEPS_UPPER,
	imulImm32: intoReg(0x69, 4),
	imulImm8: intoReg(0x6b, 1),
	movzx8: intoReg(0x0fb6),
	movzx16: intoReg(0x0fb7),
	movsx8: intoReg(0x0fbe),
	movsx16: intoReg(0x0fbf),
	setcc: Object.values(Cc).map((cc) => byteRm(0x0f90 + cc, 0, 0)),
	cmov: Object.values(Cc).map((cc) => intoReg(0x0f40 + cc)),
	sse: Object.fromEntries<Form>(
		Object.entries(SSE).map(([op, { prefix, opcode }]) => [
			op,
			modrm(0x0f00 | opcode[1], 0, -1, prefix),
		]),
	),
	movsdStore: intoRm(0x0f11, 0, -1, 0xf2),
	movssStore: intoRm(0x0f11, 0, -1, 0xf3),
	psrlq: modrm(0x0f73, 1, 2, 0x66),
	psllq: modrm(0x0f73, 1, 6, 0x66),
	movqToXmm: modrm(0x0f6e, 0, -1, 0x66, true),
	movqFromXmm: intoRm(0x0f7e, 0, -1, 0x66, true),
	cvtsi2sd: modrm(0x0f2a, 0, -1, 0xf2),
	cvttsd2si: intoReg(0x0f2c, 0, -1, 0xf2),
	movRegImm32: form(0xb8, Shape.plusReg, 4, -1, 0, false, Writes.reg),
	movRegImm64: form(0xb8, Shape.plusReg, 8, -1, 0, true, Writes.reg),
	push: form(0x50, Shape.plusReg, 0, -1, 0, false, Writes.any),
	bswap: form(0x0fc8, Shape.plusReg, 0, -1, 0, false, Writes.reg),
	cdq: form(0x99, Shape.none, 0, -1, 0, false, Writes.any),
	cqo: form(0x99, Shape.none, 0, -1, 0, true, Writes.any),
	ret: form(0xc3, Shape.none, 0, -1, 0, false, Writes.any),
	leave: form(0xc9, Shape.none, 0, -1, 0, false, Writes.any),
	call: form(0xe8, Shape.relative, 4, -1, 0, false, Writes.any),
	callRegister: modrm(0xff, 0, 2) | (Writes.any << WRITES_SHIFT),
	jmp: form(0xe9, Shape.relative, 4),
	jcc: Object.values(Cc).map((cc) => form(0x0f80 + cc, Shape.relative, 4)),
	jmpShort: form(JMP_SHORT, Shape.relative, 1),
	jccShort: Object.values(Cc).map((cc) => form(JCC_SHORT + cc, Shape.relative, 1)),
} as const;

/** What a processor runs as one with a jump on a condition right after it. */
const COMPARISONS: ReadonlySet<Form> = new Set([
	FORMS.alu[ALU.cmp]!,
	FORMS.aluLoad[ALU.cmp]!,
	FORMS.aluImm8Byte[ALU.cmp]!,
	FORMS.aluImm8[ALU.cmp]!,
	FORMS.aluImm32[ALU.cmp]!,
	FORMS.test8,
	FORMS.test,
	FORMS.testImm32,
]);
/** An instruction of each size that does nothing, from one byte up. */
const NOPS = [
	[0x90],
	[0x66, 0x90],
	[0x0f, 0x1f, 0x00],
	[0x0f, 0x1f, 0x40, 0x00],
	[0x0f, 0x1f, 0x44, 0x00, 0x00],
	[0x66, 0x0f, 0x1f, 0x44, 0x00, 0x00],
	[0x0f, 0x1f, 0x80, 0x00, 0x00, 0x00, 0x00],
	[0x0f, 0x1f, 0x84, 0x00, 0x00, 0x00, 0x00, 0x00],
	[0x66, 0x0f, 0x1f, 0x84, 0x00, 0x00, 0x00, 0x00, 0x00],
];

/** Only code of the pack ends this way, so the decoder refuses it in a function. */
const JMP_REGISTER = modrm(0xff, 0, 4);

function aluImmediateForm(op: AluOp, width: Width, immediate: number): Form {
	const digit = ALU[op];
	if (width === 8) return FORMS.aluImm8Byte[digit]!;
	int32(immediate, "immediate");
	return wide((isInt8(immediate) ? FORMS.aluImm8 : FORMS.aluImm32)[digit]!, width);
}

function storeForm(width: Width): Form {
	return width === 8 ? FORMS.movStore8 : wide(FORMS.movStore, width);
}

/** Bytes appended by the encoder; the assembler owns the buffer. */
class Bytes {
	wordReserved = true;
	/** The last instruction and where it starts, or -1 when something can enter after it. */
	last: Form = 0;
	lastAt = -1;
	bytes = new Uint8Array(1024);
	view = new DataView(this.bytes.buffer);
	size = 0;
	/** Per general register: the displacement of a frame slot whose low half it holds, or -1. */
	readonly slotIn = new Int32Array(16).fill(-1);
	/** Whether any register may hold one. */
	holdsSlots = false;
	/** A bit per general register that holds the whole word of its slot. */
	wholeSlots = 0;
	/** A bit per general register whose upper half is zero, as an operation on 32 bits leaves it. */
	narrow = 0;

	grow(): void {
		const grown = new Uint8Array(2 * this.bytes.length);
		grown.set(this.bytes);
		this.bytes = grown;
		this.view = new DataView(grown.buffer);
	}
}

/** Which register operands of a form are byte registers. */
const ByteRegs = { none: 0, rm: 1, both: 2 } as const;
type ByteRegsKind = (typeof ByteRegs)[keyof typeof ByteRegs];

function forgetSlots(out: Bytes): void {
	out.slotIn.fill(-1);
	out.holdsSlots = false;
}

/** Ends what registers hold of the frame where the instruction changes one of the two. */
function forget(
	out: Bytes,
	form: Form,
	reg: number,
	rm: number | undefined,
	disp: number | undefined,
	index: number | undefined,
): void {
	const writes = (form >>> WRITES_SHIFT) & 3;
	if (writes === Writes.nothing) return;
	const { slotIn } = out;
	if (writes === Writes.reg) {
		slotIn[reg] = -1;
		if (reg === RSP) forgetSlots(out);
	} else if (writes === Writes.any || rm === undefined) forgetSlots(out);
	else if (disp === undefined) {
		slotIn[rm] = -1;
		if (rm === RSP) forgetSlots(out);
	} else if (rm === RSP && index === undefined) {
		for (let register = 0; register < 16; register++)
			if (Math.abs(slotIn[register]! - disp) < 8) slotIn[register] = -1;
	}
	// The record of the frame lies past its slots. Any other address can be one of a slot.
	else if (rm !== RBP || index !== undefined) forgetSlots(out);
}

/** Keeps `narrow` up to date with what the instruction writes. */
function noteUpper(
	out: Bytes,
	form: Form,
	reg: number,
	rm: number | undefined,
	disp: number | undefined,
): void {
	const writes = (form >>> WRITES_SHIFT) & 3;
	if (writes === Writes.nothing) return;
	if (writes === Writes.any) {
		out.narrow = 0;
		return;
	}
	const register = writes === Writes.reg ? reg : disp === undefined ? rm! : -1;
	if (register < 0) return;
	if ((form & REX_W) !== 0) out.narrow &= ~(1 << register);
	else if ((form & KEEPS_UPPER) === 0) out.narrow |= 1 << register;
}

/**
 * With a displacement, `rm` names a memory base. Otherwise it is a register.
 * Byte registers 4-7 need a REX prefix to name SPL-DIL. Returns the offset of a
 * RIP-relative displacement, or -1.
 */
function encode(
	out: Bytes,
	form: Form,
	reg: number,
	rm?: number,
	immediate: number | bigint = 0,
	byteRegs: ByteRegsKind = ByteRegs.none,
	disp?: number,
	index?: Gpr,
	scale: Scale = 1,
): number {
	out.last = form;
	out.lastAt = out.size;
	const usesWord = reg === WORD_SCRATCH || rm === WORD_SCRATCH || index === WORD_SCRATCH;
	if (usesWord) {
		if (!out.wordReserved)
			fail(`the word scratch at ${out.size} may be the home of a value`);
		if (reg === WORD_SCRATCH) reg = RDI;
		if (rm === WORD_SCRATCH) rm = RDI;
		if (index === WORD_SCRATCH) index = RDI;
	}
	if (out.holdsSlots) forget(out, form, reg, rm, disp, index);
	noteUpper(out, form, reg, rm, disp);
	const shape = (form >>> SHAPE_SHIFT) & 3;
	const digit = ((form >>> DIGIT_SHIFT) & 15) - 1;
	let rex = (form & REX_W) >>> 17;
	let field = reg;
	if (shape === Shape.plusReg) {
		rex |= gpr(reg) >>> 3;
	} else if (shape === Shape.modrm) {
		if (rm === undefined) fail("missing operand");
		field = digit >= 0 ? digit : gpr(reg);
		rex |= (field & 8) >>> 1;
		if (disp === undefined || rm !== RIP) rex |= gpr(rm) >>> 3;
		if (index !== undefined) rex |= (gpr(index) & 8) >>> 2;
	}
	const forceRex =
		(byteRegs === ByteRegs.both && digit < 0 && reg >= 4 && reg <= 7) ||
		(byteRegs !== ByteRegs.none &&
			disp === undefined &&
			rm !== undefined &&
			rm >= 4 &&
			rm <= 7);
	// At most 15 bytes in an x86 instruction, so growth and bounds are handled once.
	let pc = out.size;
	if (pc + 15 > out.bytes.length) out.grow();
	const bytes = out.bytes;
	const view = out.view;
	const prefix = (form >>> PREFIX_SHIFT) & 3;
	if (prefix !== 0) bytes[pc++] = PREFIXES[prefix]!;
	if (rex !== 0 || forceRex) bytes[pc++] = 0x40 | rex;
	const opcode = form & OPCODE_MASK;
	if (opcode > 0xff) bytes[pc++] = opcode >>> 8;
	bytes[pc++] = opcode + (shape === Shape.plusReg ? reg & 7 : 0);

	let ripAt = -1;
	if (shape === Shape.modrm && rm !== undefined) {
		const r = (field & 7) << 3;
		const base = rm & 7;
		if (disp === undefined) bytes[pc++] = 0xc0 | r | base;
		else {
			int32(disp, "displacement");
			if (rm === RIP) {
				if (index !== undefined) fail("RIP-relative operand with an index");
				bytes[pc++] = 0x05 | r;
				ripAt = pc;
				view.setInt32(pc, disp, true);
				pc += 4;
			} else {
				const mod = disp === 0 && base !== 5 ? 0 : isInt8(disp) ? 1 : 2;
				if (index === undefined) {
					bytes[pc++] = (mod << 6) | r | base;
					if (base === 4) bytes[pc++] = 0x24;
				} else {
					if (index === RSP) fail("RSP as an index");
					const ss = scale === 1 ? 0 : scale === 2 ? 1 : scale === 4 ? 2 : 3;
					bytes[pc++] = (mod << 6) | r | 4;
					bytes[pc++] = (ss << 6) | ((index & 7) << 3) | base;
				}
				if (mod === 1) bytes[pc++] = disp;
				else if (mod === 2) {
					view.setInt32(pc, disp, true);
					pc += 4;
				}
			}
		}
	}
	switch ((form >>> IMM_SHIFT) & 3) {
		case 1:
			if (typeof immediate !== "number" || !(immediate >= -128 && immediate <= 0xff))
				fail(`imm8 ${immediate}`);
			bytes[pc++] = immediate;
			break;
		case 2:
			if (
				typeof immediate !== "number" ||
				!(immediate >= -(2 ** 31) && immediate < 2 ** 32)
			)
				fail(`imm32 ${immediate}`);
			view.setUint32(pc, immediate, true);
			pc += 4;
			break;
		case 3:
			view.setBigUint64(
				pc,
				typeof immediate === "bigint" ? immediate : BigInt(immediate),
				true,
			);
			pc += 8;
			break;
	}
	out.size = pc;
	return ripAt;
}

/**
 * A reference the linker resolves: a call, a RIP-relative address, the value of a symbol as
 * an immediate, or a 64-bit absolute or relative address in data.
 */
export interface X64Relocation {
	/** Byte offset of the relocated field in its section. */
	readonly offset: number;
	readonly symbol: string;
	readonly kind: "plt32" | "pc32" | "abs32" | "abs64" | "pc64";
	readonly addend: number;
}

/** Fills a range with as few instructions as possible, each of which takes time to run. */
function fillWithNops(bytes: Uint8Array, at: number, end: number): void {
	while (at < end) {
		const nop = NOPS[Math.min(end - at, NOPS.length) - 1]!;
		bytes.set(nop, at);
		at += nop.length;
	}
}

/** Where a label is that has no place yet, without and with a branch that goes there. */
const UNUSED = -1;
const USED = -2;

export class Assembler {
	readonly #out = new Bytes();
	readonly #labels: Array<number> = [];
	readonly #labelFixups: Array<number> = [];
	readonly #fixups: Array<number> = [];
	readonly #relocations: Array<X64Relocation & { offset: number }> = [];
	#removed: Uint32Array | undefined;
	#hasRoom = false;
	/** Where the last label is. */
	#bound = -1;
	/** Whether a jump gets room that keeps it within a `JUMP_BLOCK`, as one in a loop should. */
	#fixedBranch = -1;
	keepsJumpsWhole = false;

	/** The offset in the emission stream, where every jump still occupies its long form. */
	get offset(): number {
		return this.#out.size;
	}

	reserveWordScratch(reserved: boolean): void {
		this.#out.wordReserved = reserved;
	}

	label(): number {
		this.#labels.push(UNUSED);
		return this.#labels.length - 1;
	}

	/** Whether a branch so far goes to the label. */
	isUsed(label: number): boolean {
		return this.#labels[label] !== UNUSED;
	}

	bind(label: number): void {
		if (this.#labels[label]! >= 0) fail(`label ${label} bound twice`);
		this.#labels[label] = this.#bound = this.#out.size;
		this.#labelFixups[label] = this.#fixups.length / 2;
		this.#out.lastAt = -1;
		if (this.#out.holdsSlots) forgetSlots(this.#out);
		this.#out.narrow = 0;
	}

	takeBack(offset: number): boolean {
		if (this.#bound === this.#out.size) return false;
		this.#out.size = offset;
		this.#out.lastAt = -1;
		while (this.#fixups.at(-2)! >= offset) this.#fixups.length -= 2;
		return true;
	}

	/**
	 * Reserves room before a jump, or before the comparison that it runs as one with. Only a
	 * relocation of that knows where it is yet, as a label after it ends the pair.
	 */
	#makeRoom(isConditional: boolean): void {
		const out = this.#out;
		const isFused =
			isConditional && out.lastAt >= 0 && COMPARISONS.has(out.last & ~REX_W);
		const from = isFused ? out.lastAt : out.size;
		while (out.size + ROOM_SIZE > out.bytes.length) out.grow();
		out.bytes.copyWithin(from + ROOM_SIZE, from, out.size);
		out.size += ROOM_SIZE;
		const last = this.#relocations.at(-1);
		if (last !== undefined && last.offset >= from) last.offset += ROOM_SIZE;
		this.#fixups.push(from, ROOM);
		this.#hasRoom = true;
	}

	/** The byte offset of a bound label in the code returned by the last finish. */
	labelOffset(label: number): number {
		if (this.#removed === undefined) fail("code layout is unfinished");
		const target = this.#labels[label];
		if (target === undefined || target < 0) fail(`unbound label ${label}`);
		return target - this.#removed[this.#labelFixups[label]!]!;
	}

	#branch(form: Form, label: number): void {
		const at = this.#out.size;
		encode(this.#out, form, 0);
		this.#fixups.push(at, label);
		if (this.#labels[label]! < 0) this.#labels[label] = USED;
	}

	keepLastBranchSize(): void {
		this.#fixedBranch = this.#fixups.length / 2 - 1;
	}

	jmp(label: number): void {
		if (this.keepsJumpsWhole) this.#makeRoom(false);
		this.#branch(FORMS.jmp, label);
	}

	jcc(cond: Condition, label: number): void {
		if (this.keepsJumpsWhole) this.#makeRoom(true);
		this.#branch(FORMS.jcc[cond]!, label);
	}

	callLocal(label: number): void {
		this.#branch(FORMS.call, label);
	}

	/** CALL r64. */
	callRegister(target: Gpr): void {
		encode(this.#out, FORMS.callRegister, 0, target);
	}

	/** JMP r64. */
	jmpRegister(target: Gpr): void {
		encode(this.#out, JMP_REGISTER, 0, target);
	}

	/** CALL rel32 to a symbol; the linker routes it through the PLT when the symbol is preemptible. */
	call(symbol: string, addend = 0): void {
		this.#symbolic(FORMS.call, symbol, addend);
	}

	/** JMP rel32 to a symbol, as `call`. */
	jmpSymbol(symbol: string): void {
		this.#symbolic(FORMS.jmp, symbol);
	}

	#symbolic(form: Form, symbol: string, addend = 0): void {
		encode(this.#out, form, 0);
		this.#relocations.push({
			offset: this.#out.size - 4,
			symbol,
			kind: "plt32",
			addend: addend - 4,
		});
	}

	/** LEA dst, [RIP + symbol + addend]. */
	leaSymbol(dst: Gpr, symbol: string, addend: number): void {
		this.#ripRelative(FORMS.lea | REX_W, dst, symbol, addend);
	}

	/** MOVSXD dst, dword ptr [RIP + symbol + addend]. */
	loadSymbolSigned32(dst: Gpr, symbol: string, addend: number): void {
		this.#ripRelative(FORMS.movsxd, dst, symbol, addend);
	}

	#ripRelative(form: Form, dst: Gpr, symbol: string, addend: number): void {
		const at = encode(this.#out, form, dst, RIP, 0, ByteRegs.none, 0);
		this.#relocations.push({ offset: at, symbol, kind: "pc32", addend: addend - 4 });
	}

	alu(op: AluOp, width: 32 | 64, dst: Gpr, src: Gpr): void {
		encode(this.#out, wide(FORMS.alu[ALU[op]]!, width), src, dst);
	}

	aluLoadAt(op: AluOp, width: 32 | 64, left: Gpr, base: Gpr, disp: number): void {
		const held = base === RSP ? this.#registerOf(width, disp) : -1;
		if (held >= 0) {
			this.alu(op, width, left, held);
			return;
		}
		const form = wide(FORMS.aluLoad[ALU[op]]!, width);
		encode(this.#out, form, left, base, 0, ByteRegs.none, disp);
	}

	cmpLoadAt(width: 32 | 64, left: Gpr, base: Gpr, disp: number): void {
		this.aluLoadAt("cmp", width, left, base, disp);
	}

	aluImm(op: AluOp, width: Width, dst: Gpr, imm: number): void {
		const byteRegs = width === 8 ? ByteRegs.rm : ByteRegs.none;
		encode(this.#out, aluImmediateForm(op, width, imm), 0, dst, imm, byteRegs);
	}

	/** `aluImm` with the value of a symbol, in the form with 32 bits for it. */
	aluSymbol(op: AluOp, dst: Gpr, symbol: string): void {
		encode(this.#out, aluImmediateForm(op, 32, 0x7fffffff), 0, dst, 0);
		this.#relocations.push({
			offset: this.#out.size - 4,
			symbol,
			kind: "abs32",
			addend: 0,
		});
	}

	aluImmAt(op: AluOp, width: Width, base: Gpr, disp: number, imm: number): void {
		const form = aluImmediateForm(op, width, imm);
		encode(this.#out, form, 0, base, imm, ByteRegs.none, disp);
	}

	mov(width: 32 | 64, dst: Gpr, src: Gpr): void {
		const wasNarrow = this.isNarrow(src);
		encode(this.#out, wide(FORMS.movStore, width), src, dst);
		if (wasNarrow) this.#out.narrow |= 1 << (dst === WORD_SCRATCH ? RDI : dst);
	}

	/** Whether the upper half of the register is known to be zero. */
	isNarrow(register: Gpr): boolean {
		const at = register === WORD_SCRATCH ? RDI : register;
		return ((this.#out.narrow >>> at) & 1) !== 0;
	}

	loadAt(
		width: 32 | 64,
		dst: Gpr,
		base: number,
		disp = 0,
		index?: Gpr,
		scale?: Scale,
	): void {
		const isSlot = base === RSP && index === undefined;
		const held = isSlot ? this.#registerOf(width, disp) : -1;
		const to = dst === WORD_SCRATCH ? RDI : dst;
		if (held >= 0) {
			if (held !== to || (width === 32 && !this.isNarrow(to))) {
				this.mov(width, dst, held);
				this.#holds(width, to, disp);
			}
			return;
		}
		encode(
			this.#out,
			wide(FORMS.movLoad, width),
			dst,
			base,
			0,
			ByteRegs.none,
			disp,
			index,
			scale,
		);
		if (isSlot) this.#holds(width, to, disp);
	}

	/** A register with the word of the frame slot at `disp`, or with its low half, or -1. */
	#registerOf(width: 32 | 64, disp: number): number {
		const { holdsSlots, slotIn, wholeSlots } = this.#out;
		if (!holdsSlots) return -1;
		let register = slotIn.indexOf(disp);
		while (register >= 0 && width === 64 && ((wholeSlots >>> register) & 1) === 0)
			register = slotIn.indexOf(disp, register + 1);
		return register;
	}

	#holds(width: 32 | 64, register: Gpr, disp: number): void {
		const out = this.#out;
		out.slotIn[register] = disp;
		out.holdsSlots = true;
		if (width === 64) out.wholeSlots |= 1 << register;
		else out.wholeSlots &= ~(1 << register);
	}

	storeAt(
		width: Width | 16,
		base: number,
		disp: number,
		src: Gpr,
		index?: Gpr,
		scale?: Scale,
	): void {
		encode(
			this.#out,
			width === 16 ? FORMS.movStore16 : storeForm(width),
			src,
			base,
			0,
			width === 8 ? ByteRegs.both : ByteRegs.none,
			disp,
			index,
			scale,
		);
		if (width === 64 && base === RSP && index === undefined)
			this.#holds(64, src === WORD_SCRATCH ? RDI : src, disp);
	}

	movImm32(dst: Gpr, value: number): void {
		encode(this.#out, FORMS.movRegImm32, dst, undefined, value);
	}

	/** dst = value, in the shortest form: zero-extended imm32, sign-extended imm32, or imm64. */
	movImm(dst: Gpr, value: bigint): void {
		const word = BigInt.asUintN(64, value);
		const signed = BigInt.asIntN(64, word);
		if (word <= 0xffff_ffffn)
			encode(this.#out, FORMS.movRegImm32, dst, undefined, Number(word));
		else if (signed < 0n && signed >= -(2n ** 31n))
			encode(this.#out, FORMS.movImm32 | REX_W, 0, dst, Number(signed));
		else encode(this.#out, FORMS.movRegImm64, dst, undefined, word);
	}

	/** Stores an immediate; a 64-bit store sign-extends its imm32. */
	storeImmAt(width: 32 | 64, base: Gpr, disp: number, imm: number): void {
		int32(imm, "imm32");
		const form = wide(FORMS.movImm32, width);
		encode(this.#out, form, 0, base, imm, ByteRegs.none, disp);
	}

	leaAt(dst: Gpr, base: number, disp = 0, index?: Gpr, scale?: Scale): void {
		if (base === RIP) fail("use leaSymbol for RIP-relative addresses");
		encode(this.#out, FORMS.lea | REX_W, dst, base, 0, ByteRegs.none, disp, index, scale);
	}

	test(width: Width, left: Gpr, right: Gpr): void {
		const form = width === 8 ? FORMS.test8 : wide(FORMS.test, width);
		const byteRegs = width === 8 ? ByteRegs.both : ByteRegs.none;
		encode(this.#out, form, right, left, 0, byteRegs);
	}

	testImm(operand: Gpr, imm: number): void {
		encode(this.#out, FORMS.testImm32, 0, operand, imm);
	}

	/**
	 * dst = the position of the lowest set bit of `src`, which has one. A processor that
	 * doesn't know this instruction runs it as `bsf`, which finds the same for any but zero,
	 * and which is slow on many of those that do know it.
	 */
	tzcnt(width: 32 | 64, dst: Gpr, src: Gpr): void {
		encode(this.#out, wide(FORMS.tzcnt, width), dst, src);
	}

	bsr(width: 32 | 64, dst: Gpr, src: Gpr): void {
		encode(this.#out, wide(FORMS.bsr, width), dst, src);
	}

	imul(width: 32 | 64, dst: Gpr, src: Gpr): void {
		encode(this.#out, wide(FORMS.imul, width), dst, src);
	}

	/** dst = the low `width` bits of src * imm. */
	imulImm(width: 32 | 64, dst: Gpr, src: Gpr, imm: number): void {
		int32(imm, "immediate");
		const form = isInt8(imm) ? FORMS.imulImm8 : FORMS.imulImm32;
		encode(this.#out, wide(form, width), dst, src, imm);
	}

	unary(op: UnaryOp, width: 32 | 64, operand: Gpr): void {
		encode(this.#out, wide(FORMS.unary[UNARY[op]]!, width), 0, operand);
	}

	shift(op: ShiftOp, width: 32 | 64, operand: Gpr, count: number): void {
		if (!(Number.isInteger(count) && count >= 0 && count < width)) fail(`shift ${count}`);
		encode(this.#out, wide(FORMS.shift[SHIFT[op]]!, width), 0, operand, count);
	}

	/** Shifts a 32-bit operand to the right, with the lowest bits of `from` in what comes free. */
	shrd(operand: Gpr, from: Gpr, count: number): void {
		if (!(Number.isInteger(count) && count >= 1 && count < 32)) fail(`shift ${count}`);
		encode(this.#out, FORMS.shrd, from, operand, count);
	}

	/** Shifts by CL, which the processor takes modulo the operand width. */
	shiftCl(op: ShiftOp, width: 32 | 64, operand: Gpr): void {
		encode(this.#out, wide(FORMS.shiftCl[SHIFT[op]]!, width), 0, operand);
	}

	/** Copies a bit of a 64-bit operand to the carry flag. */
	bt(operand: Gpr, bit: number): void {
		if (!(Number.isInteger(bit) && bit >= 0 && bit < 64)) fail(`bit ${bit}`);
		encode(this.#out, FORMS.bt, 0, operand, bit);
	}

	/** Clears a bit of a 64-bit operand, which says nothing of what is left. */
	btr(operand: Gpr, bit: number): void {
		if (!(Number.isInteger(bit) && bit >= 0 && bit < 64)) fail(`bit ${bit}`);
		encode(this.#out, FORMS.btr, 0, operand, bit);
	}

	/** Sign-extends EAX into EDX, for a 32-bit IDIV. */
	cdq(): void {
		encode(this.#out, FORMS.cdq, 0);
	}

	cqo(): void {
		encode(this.#out, FORMS.cqo, 0);
	}

	loadNarrowAt(
		bytes: 1 | 2,
		signed: boolean,
		dst: Gpr,
		base: Gpr,
		disp: number,
		index?: Gpr,
	): void {
		const form =
			bytes === 1
				? signed
					? FORMS.movsx8
					: FORMS.movzx8
				: signed
					? FORMS.movsx16
					: FORMS.movzx16;
		encode(this.#out, form, dst, base, 0, ByteRegs.none, disp, index, bytes);
	}

	movsxd(dst: Gpr, src: Gpr): void {
		encode(this.#out, FORMS.movsxd, dst, src);
	}

	/** Reverses the bytes of a register in place. */
	bswap(width: 32 | 64, operand: Gpr): void {
		encode(this.#out, wide(FORMS.bswap, width), operand);
	}

	setcc(cond: Condition, dst: Gpr): void {
		encode(this.#out, FORMS.setcc[cond]!, 0, dst, 0, ByteRegs.rm);
	}

	cmov(cond: Condition, width: 32 | 64, dst: Gpr, src: Gpr): void {
		encode(this.#out, wide(FORMS.cmov[cond]!, width), dst, src);
	}

	push(reg: Gpr): void {
		encode(this.#out, FORMS.push, reg, undefined);
	}

	ret(): void {
		encode(this.#out, FORMS.ret, 0);
	}

	leave(): void {
		encode(this.#out, FORMS.leave, 0);
	}

	sse(op: SseOp, dst: Xmm, src: Xmm): void {
		encode(this.#out, FORMS.sse[op]!, dst, src);
	}

	sseAt(op: SseOp, dst: Xmm, base: Gpr, disp: number, index?: Gpr, scale?: Scale): void {
		encode(this.#out, FORMS.sse[op]!, dst, base, 0, ByteRegs.none, disp, index, scale);
	}

	storeFloatAt(bytes: 4 | 8, base: Gpr, disp: number, src: Xmm, index?: Gpr): void {
		const form = bytes === 4 ? FORMS.movssStore : FORMS.movsdStore;
		encode(this.#out, form, src, base, 0, ByteRegs.none, disp, index, bytes);
	}

	packedShift64(direction: "left" | "right", dst: Xmm, count: number): void {
		encode(this.#out, direction === "left" ? FORMS.psllq : FORMS.psrlq, 0, dst, count);
	}

	/** MOVQ xmm, r64: the bits of a general register. */
	movqToXmm(dst: Xmm, src: Gpr): void {
		encode(this.#out, FORMS.movqToXmm, dst, src);
	}

	/** MOVQ r64, xmm: the bits of a double register. */
	movqFromXmm(dst: Gpr, src: Xmm): void {
		encode(this.#out, FORMS.movqFromXmm, src, dst);
	}

	cvtsi2sd(dst: Xmm, width: 32 | 64, src: Gpr): void {
		encode(this.#out, wide(FORMS.cvtsi2sd, width), dst, src);
	}

	/** Truncates; a NaN or out-of-range input gives the integer indefinite, the minimum value. */
	cvttsd2si(width: 32 | 64, dst: Gpr, src: Xmm): void {
		encode(this.#out, wide(FORMS.cvttsd2si, width), dst, src);
	}

	#relax(): Uint32Array {
		const { bytes } = this.#out;
		const fixups = this.#fixups;
		const count = fixups.length / 2;
		const removed = new Uint32Array(count + 1);
		let saved = 0;
		let prior: number;
		do {
			prior = saved;
			saved = 0;
			let oldBefore = 0;
			for (let i = 0; i < count; i++) {
				const oldAfter = removed[i + 1]!;
				const at = fixups[2 * i]!;
				const label = fixups[2 * i + 1]!;
				if (label === ROOM) {
					removed[i + 1] = saved;
					oldBefore = oldAfter;
					continue;
				}
				const target = this.#labels[label];
				if (target === undefined || target < 0) fail(`unbound label ${label}`);
				const opcode = bytes[at]!;
				if (oldAfter !== oldBefore) saved += oldAfter - oldBefore;
				else if (opcode !== 0xe8 && i !== this.#fixedBranch) {
					const longSize = opcode === 0xe9 ? 5 : 6;
					const to = this.#labelFixups[label]!;
					// Backward targets see this pass's prefix and forward targets see the
					// preceding pass's suffix. Only deletions between the endpoints count.
					const disp =
						to <= i
							? target - (at + 2) + saved - removed[to]!
							: target - (at + longSize) - (removed[to]! - oldAfter);
					if (isInt8(disp)) saved += longSize - 2;
				}
				removed[i + 1] = saved;
				oldBefore = oldAfter;
			}
		} while (saved !== prior);
		if (!this.#hasRoom) return removed;
		// The jumps have their size with all of the room left, and taking room away only
		// brings what they go to closer.
		let unused = 0;
		for (let i = 0; i < count; i++) {
			if (fixups[2 * i + 1] === ROOM) {
				const jump = fixups[2 * i + 2]!;
				const start = fixups[2 * i]! - removed[i]!;
				const jumpSize =
					(bytes[jump] === 0xe9 ? 5 : 6) - (removed[i + 2]! - removed[i + 1]!);
				const end = start + jump - fixups[2 * i]! - ROOM_SIZE + jumpSize;
				const left = JUMP_BLOCK - (start % JUMP_BLOCK);
				unused += end - start < left || left > ROOM_SIZE ? ROOM_SIZE : ROOM_SIZE - left;
			}
			removed[i + 1]! += unused;
		}
		return removed;
	}

	/** Finalizes offsets in the owned bytes and relocations. */
	finish(): { code: Uint8Array; relocations: ReadonlyArray<X64Relocation> } {
		if (this.#removed !== undefined) fail("code layout is already finished");
		const { bytes, size, view } = this.#out;
		const relocations = this.#relocations;
		const fixups = this.#fixups;
		if (fixups.length === 0) {
			this.#removed = NO_FIXUPS;
			return { code: bytes.subarray(0, size), relocations };
		}
		const removed = this.#relax();
		const saved = removed[removed.length - 1]!;
		let copied = 0;
		let relocation = 0;
		for (let i = 0; i < fixups.length / 2; i++) {
			const at = fixups[2 * i]!;
			const label = fixups[2 * i + 1]!;
			const before = removed[i]!;
			const after = removed[i + 1]!;
			const isRoom = label === ROOM;
			const end = at + (isRoom ? ROOM_SIZE : bytes[at] === 0x0f ? 6 : 5);
			const kept = isRoom ? end - (after - before) : at;
			if (isRoom) fillWithNops(bytes, at, kept);
			const target = isRoom
				? 0
				: this.#labels[label]! - removed[this.#labelFixups[label]!]!;
			if (before === after) {
				if (!isRoom) view.setInt32(end - 4, target - (end - before), true);
				continue;
			}
			// Each unchanged span moves once. A relocation preceding this jump has
			// only the deletions from earlier jumps to account for.
			while (relocation < relocations.length && relocations[relocation]!.offset < at) {
				relocations[relocation]!.offset -= before;
				relocation++;
			}
			if (before !== 0) bytes.copyWithin(copied - before, copied, kept);
			if (!isRoom) {
				const start = at - before;
				bytes[start] = bytes[at] === 0xe9 ? JMP_SHORT : JCC_SHORT + (bytes[at + 1]! & 15);
				bytes[start + 1] = target - (start + 2);
			}
			copied = end;
		}
		if (saved !== 0) {
			bytes.copyWithin(copied - saved, copied, size);
			for (; relocation < relocations.length; relocation++)
				relocations[relocation]!.offset -= saved;
		}
		this.#removed = removed;
		return { code: bytes.subarray(0, size - saved), relocations };
	}
}

/** What `decode` reports about one instruction. */
export interface Decoded {
	readonly length: number;
	/** The opcode bytes after any prefixes and REX, as one big-endian number. */
	readonly opcode: number;
	readonly prefix: number;
	readonly w: boolean;
	/** ModRM.reg with REX.R, or the register of a `plusReg` opcode. */
	readonly reg: number;
	/** The register operand when ModRM names one, else -1. */
	readonly rm: number;
	readonly memory: Memory | undefined;
	/** A sign-extended imm8 or imm32; zero for no immediate and for imm64, which is skipped. */
	readonly immediate: number;
	/** The absolute target of a relative branch or call, else -1. */
	readonly target: number;
	/** Offset of a branch, call or RIP-relative displacement field, else -1. */
	readonly displacementAt: number;
}

const GROUP = 1 << 2;
const IMMEDIATES = [0, 1, 4, 8];

function opcodeIndex(opcode: number): number {
	return (opcode & 0xff) + (opcode <= 0xff ? 0 : 256);
}

/**
 * Opcode row shape in bits 0-1. Group rows use bits 3-26 for eight three-bit
 * immediate codes; zero denotes an absent digit. Other rows have one immediate
 * code each for the unprefixed and REX.W forms.
 */
const OPCODE_ROWS = (() => {
	const rows = new Uint32Array(512);
	for (const form of forms) {
		const opcode = form & OPCODE_MASK;
		const shape = (form >>> SHAPE_SHIFT) & 3;
		const digit = ((form >>> DIGIT_SHIFT) & 15) - 1;
		const imm = (form >>> IMM_SHIFT) + 1;
		const first = opcodeIndex(opcode);
		const count = shape === Shape.plusReg ? 8 : 1;
		for (let index = first; index < first + count; index++) {
			const row = rows[index]!;
			if (row !== 0 && ((row & 3) !== shape || Boolean(row & GROUP) !== digit >= 0))
				throw new Error(`x64: opcode ${opcode.toString(16)} mixes forms`);
			const shift = digit >= 0 ? 3 + 3 * digit : form & REX_W ? 6 : 3;
			const prior = (row >>> shift) & 7;
			if (prior !== 0 && prior !== imm)
				throw new Error(`x64: opcode ${opcode.toString(16)} has two immediate sizes`);
			rows[index] = row | shape | (digit >= 0 ? GROUP : 0) | (imm << shift);
		}
	}
	return rows;
})();

function truncated(at: number): never {
	return fail(`truncated instruction at ${at}`);
}

/** Reuses the decoded fields when walking a stream of instructions. */
export class InstructionDecoder {
	readonly #code: Uint8Array;
	readonly #view: DataView;
	opcode = 0;
	prefix = 0;
	w = false;
	reg = 0;
	rm = -1;
	base = -1;
	index = -1;
	scale: Scale = 1;
	disp = 0;
	immediate = 0;
	target = -1;
	displacementAt = -1;

	constructor(code: Uint8Array) {
		this.#code = code;
		this.#view = new DataView(code.buffer, code.byteOffset, code.byteLength);
	}

	/** Decodes at a byte offset and returns the offset of the next instruction. */
	read(at: number): number {
		const code = this.#code;
		const end = code.length;
		let pc = at;
		let prefix = 0;
		let byte = code[pc++]!;
		if (byte === 0x66 || byte === 0xf2 || byte === 0xf3) {
			prefix = byte;
			byte = code[pc++]!;
		}
		let rex = 0;
		if ((byte & 0xf0) === 0x40) {
			rex = byte;
			byte = code[pc++]!;
		}
		let opcode = byte;
		let key = byte;
		if (byte === 0x0f) {
			key = 256 + code[pc++]!;
			opcode = 0x0f00 | (key & 0xff);
		}
		if (pc > end) truncated(at);
		const row = OPCODE_ROWS[key]!;
		if (!row) fail(`unknown opcode ${opcode.toString(16)} at ${at}`);
		const shape = row & 3;
		const w = (rex & 8) !== 0;
		let immCode = (row >>> 3) & 7;
		if ((row & GROUP) === 0)
			immCode = (row >>> (w ? 6 : 3)) & 7 || (row >>> (w ? 3 : 6)) & 7;
		let reg = 0;
		let rm = -1;
		let base = -1;
		let index = -1;
		let scale: Scale = 1;
		let disp = 0;
		let target = -1;
		let displacementAt = -1;
		if (shape === Shape.plusReg) {
			reg = (opcode & 7) | ((rex & 1) << 3);
			opcode &= ~7;
		} else if (shape === Shape.relative) {
			displacementAt = pc;
			if (immCode === 2) {
				if (++pc > end) truncated(at);
				target = pc + this.#view.getInt8(displacementAt);
			} else {
				pc += 4;
				if (pc > end) truncated(at);
				target = pc + this.#view.getInt32(displacementAt, true);
			}
			immCode = 1;
		} else if (shape === Shape.modrm) {
			const modrmByte = code[pc++]!;
			if (pc > end) truncated(at);
			const mod = modrmByte >>> 6;
			const digit = (modrmByte >>> 3) & 7;
			reg = digit | ((rex & 4) << 1);
			if (row & GROUP) {
				immCode = (row >>> (3 + 3 * digit)) & 7;
				if (immCode === 0) fail(`unknown /digit of ${opcode.toString(16)} at ${at}`);
			}
			const low = modrmByte & 7;
			if (mod === 3) rm = low | ((rex & 1) << 3);
			else if (mod === 0 && low === 5) {
				displacementAt = pc;
				pc += 4;
				if (pc > end) truncated(at);
				base = RIP;
				disp = this.#view.getInt32(displacementAt, true);
			} else {
				base = low | ((rex & 1) << 3);
				if (low === 4) {
					const sib = code[pc++]!;
					if (pc > end) truncated(at);
					base = (sib & 7) | ((rex & 1) << 3);
					const indexField = ((sib >>> 3) & 7) | ((rex & 2) << 2);
					if (indexField !== RSP) {
						index = indexField;
						scale = (1 << (sib >>> 6)) as Scale;
					}
					if (mod === 0 && (sib & 7) === 5) fail(`base-less SIB at ${at}`);
				}
				if (mod === 1) disp = (code[pc++]! << 24) >> 24;
				else if (mod === 2) {
					pc += 4;
					if (pc > end) truncated(at);
					disp = this.#view.getInt32(pc - 4, true);
				}
			}
		}
		let immediate = 0;
		const immSize = IMMEDIATES[immCode - 1]!;
		pc += immSize;
		if (pc > end) truncated(at);
		if (immSize === 1) immediate = (code[pc - 1]! << 24) >> 24;
		else if (immSize === 4) immediate = this.#view.getInt32(pc - 4, true);
		this.opcode = opcode;
		this.prefix = prefix;
		this.w = w;
		this.reg = reg;
		this.rm = rm;
		this.base = base;
		this.index = index;
		this.scale = scale;
		this.disp = disp;
		this.immediate = immediate;
		this.target = target;
		this.displacementAt = displacementAt;
		return pc;
	}
}

/**
 * Decodes the instruction at `at` in `code`, with independently owned fields.
 * An unknown opcode or a truncated instruction throws.
 */
export function decode(code: Uint8Array, at: number): Decoded {
	const reader = new InstructionDecoder(code);
	const end = reader.read(at);
	const {
		opcode,
		prefix,
		w,
		reg,
		rm,
		base,
		disp,
		index,
		scale,
		immediate,
		target,
		displacementAt,
	} = reader;
	return {
		length: end - at,
		opcode,
		prefix,
		w,
		reg,
		rm,
		memory:
			base < 0 ? undefined : index < 0 ? { base, disp } : { base, disp, index, scale },
		immediate,
		target,
		displacementAt,
	};
}

/** What fills the space that never runs. */
export const INT3 = 0xcc;

/** Opcode keys `decode` reports, for the verifier's checks. */
export const Opcode = {
	call: 0xe8,
	callRegister: 0xff,
	jmp: 0xe9,
	ret: 0xc3,
	leave: 0xc9,
	push: 0x50,
	lea: 0x8d,
	movStore: 0x89,
	movsxd: 0x63,
	movLoad: 0x8b,
	aluImm8: 0x83,
	aluImm32: 0x81,
	movImm32: 0xc7,
	isJmp: (opcode: number) => opcode === 0xe9 || opcode === JMP_SHORT,
	isJcc: (opcode: number) =>
		(opcode >= JCC_SHORT && opcode < JCC_SHORT + 16) ||
		(opcode >= 0x0f80 && opcode <= 0x0f8f),
} as const;
