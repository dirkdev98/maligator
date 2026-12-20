/**
 * x86-64 instruction encoding for the forms the code generator selects, and a
 * single-pass assembler with local labels and relocations against symbols. Every
 * form is a row of `FORMS`; the same rows drive `decode`, which the verifier uses to
 * walk emitted code instruction by instruction, so the decoder covers exactly what
 * the encoder can produce. Operands are range-checked: an operand a form cannot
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

export interface Memory {
	/** A general register, or `RIP`. */
	readonly base: number;
	readonly index?: Gpr;
	readonly scale?: 1 | 2 | 4 | 8;
	readonly disp: number;
}

export type Operand = Gpr | Memory;

export function memory(
	base: number,
	disp = 0,
	index?: Gpr,
	scale?: 1 | 2 | 4 | 8,
): Memory {
	return index === undefined ? { base, disp } : { base, disp, index, scale: scale ?? 1 };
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

/**
 * How the bytes after an opcode are formed: a ModRM operand, a register in the
 * opcode's low three bits, a 32-bit branch displacement, or nothing.
 */
const Shape = { none: 0, modrm: 1, plusReg: 2, rel32: 3 } as const;
type ShapeKind = (typeof Shape)[keyof typeof Shape];

/** One encoding: mandatory prefix, REX.W, opcode bytes and what follows them. */
interface Form {
	readonly prefix?: 0x66 | 0xf2 | 0xf3;
	readonly w?: boolean;
	readonly opcode: ReadonlyArray<number>;
	readonly shape: ShapeKind;
	/** ModRM.reg when it extends the opcode instead of naming a register. */
	readonly digit?: number;
	/** Immediate bytes after the operand; 8 only for `mov r64, imm64`. */
	readonly imm?: 1 | 4 | 8;
}

/** `/digit` of each two-operand ALU operation; its register forms are `8 * digit + {0, 1, 3}`. */
export const ALU = { add: 0, or: 1, and: 4, sub: 5, xor: 6, cmp: 7 } as const;
export type AluOp = keyof typeof ALU;
/** `/digit` of the 0xF7 group. */
export const UNARY = { not: 2, neg: 3, idiv: 7 } as const;
export type UnaryOp = keyof typeof UNARY;
/** `/digit` of the 0xC1 and 0xD3 shifts. */
export const SHIFT = { shl: 4, shr: 5, sar: 7 } as const;
export type ShiftOp = keyof typeof SHIFT;
/** `/digit` of the 0x0F 0xBA bit tests. */
export const BIT = { bt: 4, bts: 5, btr: 6, btc: 7 } as const;
export type BitOp = keyof typeof BIT;

/** Scalar double operations of the form `op xmm, xmm/m64`. */
export const SSE = {
	movsd: { prefix: 0xf2, opcode: [0x0f, 0x10] },
	movapd: { prefix: 0x66, opcode: [0x0f, 0x28] },
	sqrtsd: { prefix: 0xf2, opcode: [0x0f, 0x51] },
	andpd: { prefix: 0x66, opcode: [0x0f, 0x54] },
	orpd: { prefix: 0x66, opcode: [0x0f, 0x56] },
	xorpd: { prefix: 0x66, opcode: [0x0f, 0x57] },
	addsd: { prefix: 0xf2, opcode: [0x0f, 0x58] },
	mulsd: { prefix: 0xf2, opcode: [0x0f, 0x59] },
	subsd: { prefix: 0xf2, opcode: [0x0f, 0x5c] },
	minsd: { prefix: 0xf2, opcode: [0x0f, 0x5d] },
	divsd: { prefix: 0xf2, opcode: [0x0f, 0x5e] },
	maxsd: { prefix: 0xf2, opcode: [0x0f, 0x5f] },
	ucomisd: { prefix: 0x66, opcode: [0x0f, 0x2e] },
} as const satisfies Record<
	string,
	{ prefix: 0x66 | 0xf2; opcode: ReadonlyArray<number> }
>;
export type SseOp = keyof typeof SSE;

/** ROUNDSD immediates: round down, up or toward zero, without the precision exception. */
export const Rounding = { floor: 0x9, ceil: 0xa, trunc: 0xb } as const;

const modrm = (opcode: ReadonlyArray<number>, extra: Partial<Form> = {}): Form => ({
	opcode,
	shape: Shape.modrm,
	...extra,
});

/** Every form the assembler emits. */
const FORMS = {
	aluStore8: (op: AluOp) => modrm([8 * ALU[op]]),
	aluStore: (op: AluOp) => modrm([8 * ALU[op] + 1]),
	aluLoad: (op: AluOp) => modrm([8 * ALU[op] + 3]),
	aluImm8Byte: (op: AluOp) => modrm([0x80], { digit: ALU[op], imm: 1 }),
	aluImm32: (op: AluOp) => modrm([0x81], { digit: ALU[op], imm: 4 }),
	aluImm8: (op: AluOp) => modrm([0x83], { digit: ALU[op], imm: 1 }),
	test8: modrm([0x84]),
	test: modrm([0x85]),
	movStore8: modrm([0x88]),
	movStore: modrm([0x89]),
	movLoad: modrm([0x8b]),
	lea: modrm([0x8d]),
	movImm8: modrm([0xc6], { digit: 0, imm: 1 }),
	movImm32: modrm([0xc7], { digit: 0, imm: 4 }),
	testImm8: modrm([0xf6], { digit: 0, imm: 1 }),
	testImm32: modrm([0xf7], { digit: 0, imm: 4 }),
	unary: (op: UnaryOp) => modrm([0xf7], { digit: UNARY[op] }),
	shift: (op: ShiftOp) => modrm([0xc1], { digit: SHIFT[op], imm: 1 }),
	shiftCl: (op: ShiftOp) => modrm([0xd3], { digit: SHIFT[op] }),
	bit: (op: BitOp) => modrm([0x0f, 0xba], { digit: BIT[op], imm: 1, w: true }),
	imul: modrm([0x0f, 0xaf]),
	movzx8: modrm([0x0f, 0xb6]),
	setcc: (cc: Condition) => modrm([0x0f, 0x90 + cc], { digit: 0 }),
	cmov: (cc: Condition) => modrm([0x0f, 0x40 + cc]),
	sse: (op: SseOp) => modrm(SSE[op].opcode, { prefix: SSE[op].prefix }),
	movsdStore: modrm([0x0f, 0x11], { prefix: 0xf2 }),
	movqToXmm: modrm([0x0f, 0x6e], { prefix: 0x66, w: true }),
	movqFromXmm: modrm([0x0f, 0x7e], { prefix: 0x66, w: true }),
	cvtsi2sd: modrm([0x0f, 0x2a], { prefix: 0xf2 }),
	cvttsd2si: modrm([0x0f, 0x2c], { prefix: 0xf2 }),
	roundsd: modrm([0x0f, 0x3a, 0x0b], { prefix: 0x66, imm: 1 }),
	movRegImm32: { opcode: [0xb8], shape: Shape.plusReg, imm: 4 } as Form,
	movRegImm64: { opcode: [0xb8], shape: Shape.plusReg, imm: 8, w: true } as Form,
	push: { opcode: [0x50], shape: Shape.plusReg } as Form,
	pop: { opcode: [0x58], shape: Shape.plusReg } as Form,
	cdq: { opcode: [0x99], shape: Shape.none } as Form,
	cqo: { opcode: [0x99], shape: Shape.none, w: true } as Form,
	ret: { opcode: [0xc3], shape: Shape.none } as Form,
	leave: { opcode: [0xc9], shape: Shape.none } as Form,
	ud2: { opcode: [0x0f, 0x0b], shape: Shape.none } as Form,
	call: { opcode: [0xe8], shape: Shape.rel32 } as Form,
	jmp: { opcode: [0xe9], shape: Shape.rel32 } as Form,
	jcc: (cc: Condition) => ({ opcode: [0x0f, 0x80 + cc], shape: Shape.rel32 }) as Form,
} as const;

const CONDITIONS: ReadonlyArray<Condition> = Object.values(Cc);

/** The keys each parameterized family of `FORMS` is instantiated with. */
const FAMILY_KEYS: { readonly [K in keyof typeof FORMS]?: ReadonlyArray<unknown> } = {
	aluStore8: Object.keys(ALU),
	aluStore: Object.keys(ALU),
	aluLoad: Object.keys(ALU),
	aluImm8Byte: Object.keys(ALU),
	aluImm32: Object.keys(ALU),
	aluImm8: Object.keys(ALU),
	unary: Object.keys(UNARY),
	shift: Object.keys(SHIFT),
	shiftCl: Object.keys(SHIFT),
	bit: Object.keys(BIT),
	setcc: CONDITIONS,
	cmov: CONDITIONS,
	sse: Object.keys(SSE),
	jcc: CONDITIONS,
};

/** Every row of `FORMS`, with each parameterized family expanded. */
function allForms(): Array<Form> {
	return Object.entries(FORMS).flatMap(([name, entry]): Array<Form> => {
		if (typeof entry !== "function") return [entry];
		const keys = FAMILY_KEYS[name as keyof typeof FORMS];
		if (keys === undefined) throw new Error(`x64: no keys for the ${name} forms`);
		return keys.map((key) => (entry as (key: never) => Form)(key as never));
	});
}

/** Bytes appended by the encoder; the assembler owns the buffer. */
class Bytes {
	#bytes = new Uint8Array(1024);
	#size = 0;

	get size(): number {
		return this.#size;
	}

	byte(value: number): void {
		if (this.#size === this.#bytes.length) {
			const grown = new Uint8Array(2 * this.#bytes.length);
			grown.set(this.#bytes);
			this.#bytes = grown;
		}
		this.#bytes[this.#size++] = value & 0xff;
	}

	u32(value: number): void {
		for (let shift = 0; shift < 32; shift += 8) this.byte(value >>> shift);
	}

	u64(value: bigint): void {
		const word = BigInt.asUintN(64, value);
		this.u32(Number(word & 0xffff_ffffn));
		this.u32(Number(word >> 32n));
	}

	patch32(at: number, value: number): void {
		for (let shift = 0; shift < 32; shift += 8)
			this.#bytes[at + shift / 8] = (value >>> shift) & 0xff;
	}

	view(): Uint8Array {
		return this.#bytes.subarray(0, this.#size);
	}
}

/** Which register operands of a form are byte registers. */
const ByteRegs = { none: 0, rm: 1, both: 2 } as const;
type ByteRegsKind = (typeof ByteRegs)[keyof typeof ByteRegs];

/**
 * Emits one instruction. `reg` fills ModRM.reg (or the opcode's register for
 * `plusReg`). A byte register numbered 4-7 needs a REX prefix to name SPL-DIL
 * rather than AH-BH, so `byteRegs` says which operands are byte registers. Returns
 * the offset of a RIP-relative displacement, or -1.
 */
function encode(
	out: Bytes,
	form: Form,
	reg: number,
	rm: Operand | undefined,
	immediate: number | bigint = 0,
	byteRegs: ByteRegsKind = ByteRegs.none,
): number {
	let rex = form.w ? 8 : 0;
	const field = form.digit ?? reg;
	if (form.shape === Shape.plusReg) {
		if (gpr(reg) & 8) rex |= 1;
	} else if (form.shape === Shape.modrm) {
		if (field & 8) rex |= 4;
		if (typeof rm === "number") {
			if (gpr(rm) & 8) rex |= 1;
		} else if (rm !== undefined) {
			if (rm.index !== undefined && gpr(rm.index) & 8) rex |= 2;
			if (rm.base !== RIP && gpr(rm.base) & 8) rex |= 1;
		}
	}
	const lowByteRegister = (value: number | undefined) =>
		value !== undefined && value >= 4 && value <= 7;
	const forceRex =
		(byteRegs === ByteRegs.both && form.digit === undefined && lowByteRegister(reg)) ||
		(byteRegs !== ByteRegs.none && typeof rm === "number" && lowByteRegister(rm));
	if (form.prefix !== undefined) out.byte(form.prefix);
	if (rex !== 0 || forceRex) out.byte(0x40 | rex);
	const opcode = form.opcode;
	for (let index = 0; index < opcode.length - 1; index++) out.byte(opcode[index]!);
	const last = opcode[opcode.length - 1]!;
	let ripAt = -1;
	switch (form.shape) {
		case Shape.plusReg:
			out.byte(last + (reg & 7));
			break;
		case Shape.modrm: {
			out.byte(last);
			if (rm === undefined) fail("missing operand");
			const r = (field & 7) << 3;
			if (typeof rm === "number") {
				out.byte(0xc0 | r | (rm & 7));
				break;
			}
			const disp = int32(rm.disp, "displacement");
			if (rm.base === RIP) {
				if (rm.index !== undefined) fail("RIP-relative operand with an index");
				out.byte(0x05 | r);
				ripAt = out.size;
				out.u32(disp);
				break;
			}
			const base = gpr(rm.base) & 7;
			const mod = disp === 0 && base !== 5 ? 0 : isInt8(disp) ? 1 : 2;
			if (rm.index === undefined) {
				out.byte((mod << 6) | r | (base === 4 ? 4 : base));
				if (base === 4) out.byte(0x24);
			} else {
				if (rm.index === RSP) fail("RSP as an index");
				const scale = rm.scale ?? 1;
				const ss = scale === 1 ? 0 : scale === 2 ? 1 : scale === 4 ? 2 : 3;
				out.byte((mod << 6) | r | 4);
				out.byte((ss << 6) | ((rm.index & 7) << 3) | base);
			}
			if (mod === 1) out.byte(disp);
			else if (mod === 2) out.u32(disp);
			break;
		}
		case Shape.rel32:
			out.byte(last);
			out.u32(0);
			break;
		default:
			out.byte(last);
	}
	switch (form.imm) {
		case 1:
			if (
				typeof immediate !== "number" ||
				!(isInt8(immediate) || (immediate >= 0 && immediate <= 0xff))
			)
				fail(`imm8 ${immediate}`);
			out.byte(immediate);
			break;
		case 4:
			if (
				typeof immediate !== "number" ||
				!(immediate >= -(2 ** 31) && immediate < 2 ** 32)
			)
				fail(`imm32 ${immediate}`);
			out.u32(immediate >>> 0);
			break;
		case 8:
			out.u64(BigInt(immediate));
			break;
	}
	return ripAt;
}

/**
 * A reference the linker resolves: a call through the PLT or directly, a
 * RIP-relative 32-bit displacement, or a 64-bit absolute pointer in data.
 */
export interface X64Relocation {
	/** Byte offset of the relocated field in its section. */
	readonly offset: number;
	readonly symbol: string;
	readonly kind: "plt32" | "pc32" | "abs64";
	readonly addend: number;
}

interface LabelFixup {
	/** Offset of the rel32 field; the displacement counts from its end. */
	readonly at: number;
	readonly label: number;
}

export class Assembler {
	readonly #out = new Bytes();
	#labels: Array<number> = [];
	#fixups: Array<LabelFixup> = [];
	#relocations: Array<X64Relocation> = [];

	get offset(): number {
		return this.#out.size;
	}

	label(): number {
		this.#labels.push(-1);
		return this.#labels.length - 1;
	}

	bind(label: number): void {
		if (this.#labels[label] !== -1) fail(`label ${label} bound twice`);
		this.#labels[label] = this.#out.size;
	}

	#branch(form: Form, label: number): void {
		encode(this.#out, form, 0, undefined);
		this.#fixups.push({ at: this.#out.size - 4, label });
	}

	jmp(label: number): void {
		this.#branch(FORMS.jmp, label);
	}

	jcc(cond: Condition, label: number): void {
		this.#branch(FORMS.jcc(cond), label);
	}

	/** CALL rel32 to a symbol; the linker routes it through the PLT when the symbol is preemptible. */
	call(symbol: string): void {
		encode(this.#out, FORMS.call, 0, undefined);
		this.#relocations.push({
			offset: this.#out.size - 4,
			symbol,
			kind: "plt32",
			addend: -4,
		});
	}

	/** LEA dst, [RIP + symbol + addend]. */
	leaSymbol(dst: Gpr, symbol: string, addend: number): void {
		const at = encode(this.#out, { ...FORMS.lea, w: true }, dst, memory(RIP));
		this.#relocations.push({ offset: at, symbol, kind: "pc32", addend: addend - 4 });
	}

	alu(op: AluOp, width: Width, dst: Operand, src: Gpr): void {
		const form = width === 8 ? FORMS.aluStore8(op) : FORMS.aluStore(op);
		encode(
			this.#out,
			{ ...form, w: width === 64 },
			src,
			dst,
			0,
			width === 8 ? ByteRegs.both : ByteRegs.none,
		);
	}

	aluLoad(op: AluOp, width: 32 | 64, dst: Gpr, src: Memory): void {
		encode(this.#out, { ...FORMS.aluLoad(op), w: width === 64 }, dst, src);
	}

	aluImm(op: AluOp, width: Width, dst: Operand, imm: number): void {
		if (width === 8) {
			encode(this.#out, FORMS.aluImm8Byte(op), 0, dst, imm, ByteRegs.rm);
			return;
		}
		int32(imm, "immediate");
		const form = isInt8(imm) ? FORMS.aluImm8(op) : FORMS.aluImm32(op);
		encode(this.#out, { ...form, w: width === 64 }, 0, dst, imm);
	}

	mov(width: Width, dst: Operand, src: Gpr): void {
		const form = width === 8 ? FORMS.movStore8 : FORMS.movStore;
		encode(
			this.#out,
			{ ...form, w: width === 64 },
			src,
			dst,
			0,
			width === 8 ? ByteRegs.both : ByteRegs.none,
		);
	}

	load(width: 32 | 64, dst: Gpr, src: Memory): void {
		encode(this.#out, { ...FORMS.movLoad, w: width === 64 }, dst, src);
	}

	/** dst = value, in the shortest form: zero-extended imm32, sign-extended imm32, or imm64. */
	movImm(dst: Gpr, value: bigint): void {
		const word = BigInt.asUintN(64, value);
		const signed = BigInt.asIntN(64, word);
		if (word <= 0xffff_ffffn)
			encode(this.#out, FORMS.movRegImm32, dst, undefined, Number(word));
		else if (signed < 0n && signed >= -(2n ** 31n))
			encode(this.#out, { ...FORMS.movImm32, w: true }, 0, dst, Number(signed));
		else encode(this.#out, FORMS.movRegImm64, dst, undefined, word);
	}

	/** MOV r64, imm64 regardless of the value, so its bytes never vary with the constant. */
	movabs(dst: Gpr, value: bigint): void {
		encode(this.#out, FORMS.movRegImm64, dst, undefined, BigInt.asUintN(64, value));
	}

	/** Stores an immediate; a 64-bit store sign-extends its imm32. */
	storeImm(width: Width, dst: Memory, imm: number): void {
		if (width === 8) encode(this.#out, FORMS.movImm8, 0, dst, imm);
		else
			encode(
				this.#out,
				{ ...FORMS.movImm32, w: width === 64 },
				0,
				dst,
				int32(imm, "imm32"),
			);
	}

	lea(dst: Gpr, src: Memory): void {
		if (src.base === RIP) fail("use leaSymbol for RIP-relative addresses");
		encode(this.#out, { ...FORMS.lea, w: true }, dst, src);
	}

	test(width: Width, left: Operand, right: Gpr): void {
		const form = width === 8 ? FORMS.test8 : FORMS.test;
		encode(
			this.#out,
			{ ...form, w: width === 64 },
			right,
			left,
			0,
			width === 8 ? ByteRegs.both : ByteRegs.none,
		);
	}

	testImm(width: Width, operand: Operand, imm: number): void {
		const form = width === 8 ? FORMS.testImm8 : FORMS.testImm32;
		// The 64-bit form sign-extends its imm32.
		if (width === 64) int32(imm, "imm32");
		encode(
			this.#out,
			{ ...form, w: width === 64 },
			0,
			operand,
			imm,
			width === 8 ? ByteRegs.rm : ByteRegs.none,
		);
	}

	imul(width: 32 | 64, dst: Gpr, src: Operand): void {
		encode(this.#out, { ...FORMS.imul, w: width === 64 }, dst, src);
	}

	unary(op: UnaryOp, width: 32 | 64, operand: Operand): void {
		encode(this.#out, { ...FORMS.unary(op), w: width === 64 }, 0, operand);
	}

	shift(op: ShiftOp, width: 32 | 64, operand: Operand, count: number): void {
		if (!(Number.isInteger(count) && count >= 0 && count < width)) fail(`shift ${count}`);
		encode(this.#out, { ...FORMS.shift(op), w: width === 64 }, 0, operand, count);
	}

	/** Shifts by CL, which the processor takes modulo the operand width. */
	shiftCl(op: ShiftOp, width: 32 | 64, operand: Operand): void {
		encode(this.#out, { ...FORMS.shiftCl(op), w: width === 64 }, 0, operand);
	}

	/** BT/BTS/BTR/BTC on a 64-bit operand. */
	bit(op: BitOp, operand: Operand, bit: number): void {
		if (!(Number.isInteger(bit) && bit >= 0 && bit < 64)) fail(`bit ${bit}`);
		encode(this.#out, FORMS.bit(op), 0, operand, bit);
	}

	/** Sign-extends EAX into EDX, for a 32-bit IDIV. */
	cdq(): void {
		encode(this.#out, FORMS.cdq, 0, undefined);
	}

	cqo(): void {
		encode(this.#out, FORMS.cqo, 0, undefined);
	}

	/** MOVZX r32, r/m8. */
	movzxByte(dst: Gpr, src: Operand): void {
		encode(this.#out, FORMS.movzx8, dst, src, 0, ByteRegs.rm);
	}

	setcc(cond: Condition, dst: Gpr): void {
		encode(this.#out, FORMS.setcc(cond), 0, dst, 0, ByteRegs.rm);
	}

	cmov(cond: Condition, width: 32 | 64, dst: Gpr, src: Operand): void {
		encode(this.#out, { ...FORMS.cmov(cond), w: width === 64 }, dst, src);
	}

	push(reg: Gpr): void {
		encode(this.#out, FORMS.push, reg, undefined);
	}

	pop(reg: Gpr): void {
		encode(this.#out, FORMS.pop, reg, undefined);
	}

	ret(): void {
		encode(this.#out, FORMS.ret, 0, undefined);
	}

	leave(): void {
		encode(this.#out, FORMS.leave, 0, undefined);
	}

	ud2(): void {
		encode(this.#out, FORMS.ud2, 0, undefined);
	}

	sse(op: SseOp, dst: Xmm, src: Xmm | Memory): void {
		if (typeof src === "number") gpr(src);
		encode(this.#out, FORMS.sse(op), gpr(dst), src);
	}

	movsdStore(dst: Memory, src: Xmm): void {
		encode(this.#out, FORMS.movsdStore, gpr(src), dst);
	}

	/** MOVQ xmm, r64: the bits of a general register. */
	movqToXmm(dst: Xmm, src: Gpr): void {
		encode(this.#out, FORMS.movqToXmm, gpr(dst), src);
	}

	/** MOVQ r64, xmm: the bits of a double register. */
	movqFromXmm(dst: Gpr, src: Xmm): void {
		encode(this.#out, FORMS.movqFromXmm, gpr(src), dst);
	}

	cvtsi2sd(dst: Xmm, width: 32 | 64, src: Operand): void {
		encode(this.#out, { ...FORMS.cvtsi2sd, w: width === 64 }, gpr(dst), src);
	}

	/** Truncates; a NaN or out-of-range input gives the integer indefinite, the minimum value. */
	cvttsd2si(width: 32 | 64, dst: Gpr, src: Xmm): void {
		encode(this.#out, { ...FORMS.cvttsd2si, w: width === 64 }, gpr(dst), gpr(src));
	}

	roundsd(dst: Xmm, src: Xmm, mode: number): void {
		encode(this.#out, FORMS.roundsd, gpr(dst), gpr(src), mode);
	}

	finish(): { code: Uint8Array; relocations: ReadonlyArray<X64Relocation> } {
		for (const { at, label } of this.#fixups) {
			const target = this.#labels[label];
			if (target === undefined || target < 0) fail(`unbound label ${label}`);
			this.#out.patch32(at, target - (at + 4));
		}
		return { code: this.#out.view().slice(), relocations: this.#relocations };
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
	/** The absolute target of a rel32 branch or call, else -1. */
	readonly target: number;
	/** Offset of a rel32 or RIP-relative displacement field, else -1. */
	readonly displacementAt: number;
}

interface OpcodeRow {
	readonly shape: ShapeKind;
	/** Immediate size per ModRM.reg value; one entry when it does not depend on it. */
	readonly imm: ReadonlyArray<number>;
}

/** The decoder's view of `FORMS`: opcode bytes to operand shape and immediate size. */
const OPCODE_ROWS: ReadonlyMap<number, OpcodeRow> = (() => {
	const rows = new Map<number, OpcodeRow>();
	for (const form of allForms()) {
		const key = form.opcode.reduce((value, byte) => value * 256 + byte, 0);
		const codes =
			form.shape === Shape.plusReg ? [0, 1, 2, 3, 4, 5, 6, 7].map((r) => key + r) : [key];
		for (const code of codes) {
			const existing = rows.get(code);
			if (form.digit !== undefined) {
				const sizes = existing ? [...existing.imm] : new Array<number>(8).fill(-1);
				if (sizes.length !== 8)
					throw new Error(`x64: opcode ${code.toString(16)} mixes forms`);
				sizes[form.digit] = form.imm ?? 0;
				rows.set(code, { shape: form.shape, imm: sizes });
				continue;
			}
			// MOV r32, imm32 and MOV r64, imm64 share opcodes; `decode` sizes by REX.W.
			const imm = key === 0xb8 ? 4 : (form.imm ?? 0);
			if (existing && existing.imm[0] !== imm)
				throw new Error(`x64: opcode ${code.toString(16)} has two immediate sizes`);
			rows.set(code, { shape: form.shape, imm: [imm] });
		}
	}
	return rows;
})();

/**
 * Decodes the instruction at `at` in `code`, which must be one the assembler emits.
 * An unknown opcode or a truncated instruction throws.
 */
export function decode(code: Uint8Array, at: number): Decoded {
	let pc = at;
	const next = () => {
		if (pc >= code.length) fail(`truncated instruction at ${at}`);
		return code[pc++]!;
	};
	let prefix = 0;
	let byte = next();
	if (byte === 0x66 || byte === 0xf2 || byte === 0xf3) {
		prefix = byte;
		byte = next();
	}
	let rex = 0;
	if ((byte & 0xf0) === 0x40) {
		rex = byte;
		byte = next();
	}
	let opcode = byte;
	if (byte === 0x0f) {
		opcode = 0x0f00 | next();
		if (opcode === 0x0f3a) opcode = 0x0f3a00 | next();
	}
	const row = OPCODE_ROWS.get(opcode);
	if (row === undefined) fail(`unknown opcode ${opcode.toString(16)} at ${at}`);
	const w = (rex & 8) !== 0;
	let reg = 0;
	let rm = -1;
	let mem: Memory | undefined;
	let target = -1;
	let displacementAt = -1;
	let immSize = row.imm[0] ?? 0;
	const readSigned32 = () => next() | (next() << 8) | (next() << 16) | (next() << 24);
	if (row.shape === Shape.plusReg) {
		reg = (opcode & 7) | ((rex & 1) << 3);
		opcode &= ~7;
		if (opcode === 0xb8 && w) immSize = 8;
	} else if (row.shape === Shape.rel32) {
		displacementAt = pc;
		const disp = readSigned32();
		target = pc + disp;
	} else if (row.shape === Shape.modrm) {
		const modrmByte = next();
		const mod = modrmByte >>> 6;
		reg = ((modrmByte >>> 3) & 7) | ((rex & 4) << 1);
		if (row.imm.length > 1) {
			immSize = row.imm[(modrmByte >>> 3) & 7]!;
			if (immSize < 0) fail(`unknown /digit of ${opcode.toString(16)} at ${at}`);
		}
		const low = modrmByte & 7;
		if (mod === 3) rm = low | ((rex & 1) << 3);
		else if (mod === 0 && low === 5) {
			displacementAt = pc;
			mem = { base: RIP, disp: readSigned32() };
		} else {
			let base = low | ((rex & 1) << 3);
			let index: number | undefined;
			let scale: 1 | 2 | 4 | 8 = 1;
			if (low === 4) {
				const sib = next();
				base = (sib & 7) | ((rex & 1) << 3);
				const indexField = ((sib >>> 3) & 7) | ((rex & 2) << 2);
				if (indexField !== RSP) {
					index = indexField;
					scale = (1 << (sib >>> 6)) as 1 | 2 | 4 | 8;
				}
				if (mod === 0 && (sib & 7) === 5) fail(`base-less SIB at ${at}`);
			}
			let disp = 0;
			if (mod === 1) disp = (next() << 24) >> 24;
			else if (mod === 2) disp = readSigned32();
			mem = index === undefined ? { base, disp } : { base, disp, index, scale };
		}
	}
	let immediate = 0;
	if (immSize === 1) immediate = (next() << 24) >> 24;
	else if (immSize === 4) immediate = readSigned32();
	else if (immSize === 8) {
		pc += 8;
		if (pc > code.length) fail(`truncated instruction at ${at}`);
	}
	return {
		length: pc - at,
		opcode,
		prefix,
		w,
		reg,
		rm,
		memory: mem,
		immediate,
		target,
		displacementAt,
	};
}

/** Opcode keys `decode` reports, for the verifier's checks. */
export const Opcode = {
	call: 0xe8,
	jmp: 0xe9,
	ret: 0xc3,
	leave: 0xc9,
	push: 0x50,
	pop: 0x58,
	lea: 0x8d,
	movStore: 0x89,
	movLoad: 0x8b,
	aluImm8: 0x83,
	aluImm32: 0x81,
	movImm32: 0xc7,
	isJcc: (opcode: number) => opcode >= 0x0f80 && opcode <= 0x0f8f,
} as const;
