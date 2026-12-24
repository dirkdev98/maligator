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

type Scale = 1 | 2 | 4 | 8;

export interface Memory {
	/** A general register, or `RIP`. */
	readonly base: number;
	readonly index?: Gpr;
	readonly scale?: Scale;
	readonly disp: number;
}

export type Operand = Gpr | Memory;

export function memory(base: number, disp = 0, index?: Gpr, scale?: Scale): Memory {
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

const Shape = { none: 0, modrm: 1, plusReg: 2, rel32: 3 } as const;
type ShapeKind = (typeof Shape)[keyof typeof Shape];

type Form = number;
// Bits 0-19 hold the opcode. The remaining fields describe what surrounds it.
const OPCODE_MASK = 0xfffff;
const SHAPE_SHIFT = 20;
const PREFIX_SHIFT = 22;
const REX_W = 1 << 24;
const DIGIT_SHIFT = 25;
const IMM_SHIFT = 29;
const PREFIXES = [0, 0x66, 0xf2, 0xf3];
const forms: Array<Form> = [];

function form(
	opcode: number,
	shape: ShapeKind,
	imm: 0 | 1 | 4 | 8 = 0,
	digit = -1,
	prefix = 0,
	w = false,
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
	return packed;
}

function wide(form: Form, width: Width): Form {
	return width === 64 ? form | REX_W : form;
}

/** `/digit` of each two-operand ALU operation; its register forms are `8 * digit + {0, 1, 3}`. */
export const ALU = { add: 0, or: 1, and: 4, sub: 5, xor: 6, cmp: 7 } as const;
export type AluOp = keyof typeof ALU;
/** `/digit` of the 0xF7 group, whose multiplications and divisions use RDX:RAX. */
export const UNARY = { not: 2, neg: 3, imul: 5, div: 6, idiv: 7 } as const;
export type UnaryOp = keyof typeof UNARY;
/** `/digit` of the 0xC1 and 0xD3 shifts. */
export const SHIFT = { rol: 0, ror: 1, shl: 4, shr: 5, sar: 7 } as const;
export type ShiftOp = keyof typeof SHIFT;
/** `/digit` of the 0x0F 0xBA bit tests. */
export const BIT = { bt: 4, bts: 5, btr: 6, btc: 7 } as const;
export type BitOp = keyof typeof BIT;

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
	addsd: { prefix: 0xf2, opcode: [0x0f, 0x58] },
	mulsd: { prefix: 0xf2, opcode: [0x0f, 0x59] },
	subsd: { prefix: 0xf2, opcode: [0x0f, 0x5c] },
	minsd: { prefix: 0xf2, opcode: [0x0f, 0x5d] },
	divsd: { prefix: 0xf2, opcode: [0x0f, 0x5e] },
	maxsd: { prefix: 0xf2, opcode: [0x0f, 0x5f] },
	ucomisd: { prefix: 0x66, opcode: [0x0f, 0x2e] },
} as const satisfies Record<
	string,
	{ prefix: 0x66 | 0xf2 | 0xf3; opcode: ReadonlyArray<number> }
>;
export type SseOp = keyof typeof SSE;

/** ROUNDSD immediates: round down, up or toward zero, without the precision exception. */
export const Rounding = { floor: 0x9, ceil: 0xa, trunc: 0xb } as const;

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

/** Every form the assembler emits. */
const FORMS = {
	aluStore8: digitForms(ALU, (digit) => modrm(8 * digit)),
	aluStore: digitForms(ALU, (digit) => modrm(8 * digit + 1)),
	aluLoad: digitForms(ALU, (digit) => modrm(8 * digit + 3)),
	aluImm8Byte: digitForms(ALU, (digit) => modrm(0x80, 1, digit)),
	aluImm32: digitForms(ALU, (digit) => modrm(0x81, 4, digit)),
	aluImm8: digitForms(ALU, (digit) => modrm(0x83, 1, digit)),
	test8: modrm(0x84),
	test: modrm(0x85),
	movStore8: modrm(0x88),
	movStore: modrm(0x89),
	movStore16: modrm(0x89, 0, -1, 0x66),
	movsxd: modrm(0x63, 0, -1, 0, true),
	xchg: modrm(0x87),
	movLoad: modrm(0x8b),
	lea: modrm(0x8d),
	movImm8: modrm(0xc6, 1, 0),
	movImm32: modrm(0xc7, 4, 0),
	testImm8: modrm(0xf6, 1, 0),
	testImm32: modrm(0xf7, 4, 0),
	unary: digitForms(UNARY, (digit) => modrm(0xf7, 0, digit)),
	shift: digitForms(SHIFT, (digit) => modrm(0xc1, 1, digit)),
	shiftCl: digitForms(SHIFT, (digit) => modrm(0xd3, 0, digit)),
	bit: digitForms(BIT, (digit) => modrm(0x0fba, 1, digit, 0, true)),
	imul: modrm(0x0faf),
	imulImm32: modrm(0x69, 4),
	imulImm8: modrm(0x6b, 1),
	movzx8: modrm(0x0fb6),
	movzx16: modrm(0x0fb7),
	movsx8: modrm(0x0fbe),
	movsx16: modrm(0x0fbf),
	setcc: Object.values(Cc).map((cc) => modrm(0x0f90 + cc, 0, 0)),
	cmov: Object.values(Cc).map((cc) => modrm(0x0f40 + cc)),
	sse: Object.fromEntries<Form>(
		Object.entries(SSE).map(([op, { prefix, opcode }]) => [
			op,
			modrm(0x0f00 | opcode[1], 0, -1, prefix),
		]),
	),
	movsdStore: modrm(0x0f11, 0, -1, 0xf2),
	movssStore: modrm(0x0f11, 0, -1, 0xf3),
	psrlq: modrm(0x0f73, 1, 2, 0x66),
	psllq: modrm(0x0f73, 1, 6, 0x66),
	movqToXmm: modrm(0x0f6e, 0, -1, 0x66, true),
	movqFromXmm: modrm(0x0f7e, 0, -1, 0x66, true),
	cvtsi2sd: modrm(0x0f2a, 0, -1, 0xf2),
	cvttsd2si: modrm(0x0f2c, 0, -1, 0xf2),
	roundsd: modrm(0x0f3a0b, 1, -1, 0x66),
	movRegImm32: form(0xb8, Shape.plusReg, 4),
	movRegImm64: form(0xb8, Shape.plusReg, 8, -1, 0, true),
	push: form(0x50, Shape.plusReg),
	pop: form(0x58, Shape.plusReg),
	cdq: form(0x99, Shape.none),
	cqo: form(0x99, Shape.none, 0, -1, 0, true),
	ret: form(0xc3, Shape.none),
	leave: form(0xc9, Shape.none),
	ud2: form(0x0f0b, Shape.none),
	call: form(0xe8, Shape.rel32),
	jmp: form(0xe9, Shape.rel32),
	jcc: Object.values(Cc).map((cc) => form(0x0f80 + cc, Shape.rel32)),
} as const;

function aluImmediateForm(op: AluOp, width: Width, immediate: number): Form {
	const digit = ALU[op];
	if (width === 8) return FORMS.aluImm8Byte[digit]!;
	int32(immediate, "immediate");
	return wide((isInt8(immediate) ? FORMS.aluImm8 : FORMS.aluImm32)[digit]!, width);
}

function storeForm(width: Width): Form {
	return width === 8 ? FORMS.movStore8 : wide(FORMS.movStore, width);
}

function testImmediateForm(width: Width, immediate: number): Form {
	// TEST r/m64 sign-extends the immediate.
	if (width === 64) int32(immediate, "imm32");
	return width === 8 ? FORMS.testImm8 : wide(FORMS.testImm32, width);
}

/** Bytes appended by the encoder; the assembler owns the buffer. */
class Bytes {
	bytes = new Uint8Array(1024);
	view = new DataView(this.bytes.buffer);
	size = 0;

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

function encode(
	out: Bytes,
	form: Form,
	reg: number,
	rm: Operand | undefined,
	immediate: number | bigint = 0,
	byteRegs: ByteRegsKind = ByteRegs.none,
): number {
	return typeof rm === "object"
		? encodeOperand(
				out,
				form,
				reg,
				rm.base,
				immediate,
				byteRegs,
				rm.disp,
				rm.index,
				rm.scale,
			)
		: encodeOperand(out, form, reg, rm, immediate, byteRegs);
}

/**
 * With a displacement, `rm` names a memory base. Otherwise it is a register.
 * Byte registers 4-7 need a REX prefix to name SPL-DIL. Returns the offset of a
 * RIP-relative displacement, or -1.
 */
function encodeOperand(
	out: Bytes,
	form: Form,
	reg: number,
	rm: number | undefined,
	immediate: number | bigint,
	byteRegs: ByteRegsKind,
	disp?: number,
	index?: Gpr,
	scale: Scale = 1,
): number {
	const shape = (form >>> SHAPE_SHIFT) & 3;
	const digit = ((form >>> DIGIT_SHIFT) & 15) - 1;
	let rex = (form & REX_W) >>> 21;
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
	if (opcode > 0xffff) bytes[pc++] = opcode >>> 16;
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
	} else if (shape === Shape.rel32) {
		view.setUint32(pc, 0, true);
		pc += 4;
	}
	switch (form >>> IMM_SHIFT) {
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

export class Assembler {
	readonly #out = new Bytes();
	#labels: Array<number> = [];
	#fixups: Array<number> = [];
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
		this.#fixups.push(this.#out.size - 4, label);
	}

	jmp(label: number): void {
		this.#branch(FORMS.jmp, label);
	}

	jcc(cond: Condition, label: number): void {
		this.#branch(FORMS.jcc[cond]!, label);
	}

	callLocal(label: number): void {
		this.#branch(FORMS.call, label);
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
		const at = encodeOperand(this.#out, FORMS.lea | REX_W, dst, RIP, 0, ByteRegs.none, 0);
		this.#relocations.push({ offset: at, symbol, kind: "pc32", addend: addend - 4 });
	}

	alu(op: AluOp, width: Width, dst: Operand, src: Gpr): void {
		const form = width === 8 ? FORMS.aluStore8[ALU[op]]! : FORMS.aluStore[ALU[op]]!;
		encode(
			this.#out,
			wide(form, width),
			src,
			dst,
			0,
			width === 8 ? ByteRegs.both : ByteRegs.none,
		);
	}

	aluLoad(op: AluOp, width: 32 | 64, dst: Gpr, src: Memory): void {
		this.aluLoadAt(op, width, dst, src.base, src.disp, src.index, src.scale);
	}

	aluLoadAt(
		op: AluOp,
		width: 32 | 64,
		dst: Gpr,
		base: number,
		disp = 0,
		index?: Gpr,
		scale?: Scale,
	): void {
		encodeOperand(
			this.#out,
			wide(FORMS.aluLoad[ALU[op]]!, width),
			dst,
			base,
			0,
			ByteRegs.none,
			disp,
			index,
			scale,
		);
	}

	aluImm(op: AluOp, width: Width, dst: Operand, imm: number): void {
		encode(
			this.#out,
			aluImmediateForm(op, width, imm),
			0,
			dst,
			imm,
			width === 8 ? ByteRegs.rm : ByteRegs.none,
		);
	}

	aluImmAt(
		op: AluOp,
		width: Width,
		base: number,
		disp: number,
		imm: number,
		index?: Gpr,
		scale?: Scale,
	): void {
		encodeOperand(
			this.#out,
			aluImmediateForm(op, width, imm),
			0,
			base,
			imm,
			ByteRegs.none,
			disp,
			index,
			scale,
		);
	}

	mov(width: Width, dst: Operand, src: Gpr): void {
		encode(
			this.#out,
			storeForm(width),
			src,
			dst,
			0,
			width === 8 ? ByteRegs.both : ByteRegs.none,
		);
	}

	load(width: 32 | 64, dst: Gpr, src: Memory): void {
		this.loadAt(width, dst, src.base, src.disp, src.index, src.scale);
	}

	loadAt(
		width: 32 | 64,
		dst: Gpr,
		base: number,
		disp = 0,
		index?: Gpr,
		scale?: Scale,
	): void {
		encodeOperand(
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
	}

	storeAt(
		width: Width | 16,
		base: number,
		disp: number,
		src: Gpr,
		index?: Gpr,
		scale?: Scale,
	): void {
		encodeOperand(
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

	/** MOV r64, imm64 regardless of the value, so its bytes never vary with the constant. */
	movabs(dst: Gpr, value: bigint): void {
		encode(this.#out, FORMS.movRegImm64, dst, undefined, value);
	}

	/** Stores an immediate; a 64-bit store sign-extends its imm32. */
	storeImm(width: Width, dst: Memory, imm: number): void {
		this.storeImmAt(width, dst.base, dst.disp, imm, dst.index, dst.scale);
	}

	storeImmAt(
		width: Width,
		base: number,
		disp: number,
		imm: number,
		index?: Gpr,
		scale?: Scale,
	): void {
		const form = width === 8 ? FORMS.movImm8 : FORMS.movImm32;
		if (width !== 8) int32(imm, "imm32");
		encodeOperand(
			this.#out,
			wide(form, width),
			0,
			base,
			imm,
			ByteRegs.none,
			disp,
			index,
			scale,
		);
	}

	lea(dst: Gpr, src: Memory): void {
		this.leaAt(dst, src.base, src.disp, src.index, src.scale);
	}

	leaAt(dst: Gpr, base: number, disp = 0, index?: Gpr, scale?: Scale): void {
		if (base === RIP) fail("use leaSymbol for RIP-relative addresses");
		encodeOperand(
			this.#out,
			FORMS.lea | REX_W,
			dst,
			base,
			0,
			ByteRegs.none,
			disp,
			index,
			scale,
		);
	}

	test(width: Width, left: Operand, right: Gpr): void {
		const form = width === 8 ? FORMS.test8 : FORMS.test;
		encode(
			this.#out,
			wide(form, width),
			right,
			left,
			0,
			width === 8 ? ByteRegs.both : ByteRegs.none,
		);
	}

	testImm(width: Width, operand: Operand, imm: number): void {
		encode(
			this.#out,
			testImmediateForm(width, imm),
			0,
			operand,
			imm,
			width === 8 ? ByteRegs.rm : ByteRegs.none,
		);
	}

	testImmAt(
		width: Width,
		base: number,
		disp: number,
		imm: number,
		index?: Gpr,
		scale?: Scale,
	): void {
		encodeOperand(
			this.#out,
			testImmediateForm(width, imm),
			0,
			base,
			imm,
			ByteRegs.none,
			disp,
			index,
			scale,
		);
	}

	imul(width: 32 | 64, dst: Gpr, src: Operand): void {
		encode(this.#out, wide(FORMS.imul, width), dst, src);
	}

	/** dst = the low `width` bits of src * imm. */
	imulImm(width: 32 | 64, dst: Gpr, src: Gpr, imm: number): void {
		int32(imm, "immediate");
		const form = isInt8(imm) ? FORMS.imulImm8 : FORMS.imulImm32;
		encode(this.#out, wide(form, width), dst, src, imm);
	}

	unary(op: UnaryOp, width: 32 | 64, operand: Operand): void {
		encode(this.#out, wide(FORMS.unary[UNARY[op]]!, width), 0, operand);
	}

	shift(op: ShiftOp, width: 32 | 64, operand: Operand, count: number): void {
		if (!(Number.isInteger(count) && count >= 0 && count < width)) fail(`shift ${count}`);
		encode(this.#out, wide(FORMS.shift[SHIFT[op]]!, width), 0, operand, count);
	}

	/** Shifts by CL, which the processor takes modulo the operand width. */
	shiftCl(op: ShiftOp, width: 32 | 64, operand: Operand): void {
		encode(this.#out, wide(FORMS.shiftCl[SHIFT[op]]!, width), 0, operand);
	}

	/** BT/BTS/BTR/BTC on a 64-bit operand. */
	bit(op: BitOp, operand: Operand, bit: number): void {
		if (!(Number.isInteger(bit) && bit >= 0 && bit < 64)) fail(`bit ${bit}`);
		encode(this.#out, FORMS.bit[BIT[op]]!, 0, operand, bit);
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
		encodeOperand(this.#out, form, dst, base, 0, ByteRegs.none, disp, index, bytes);
	}

	movsxd(dst: Gpr, src: Gpr): void {
		encode(this.#out, FORMS.movsxd, dst, src);
	}

	xchg32(a: Gpr, b: Gpr): void {
		encode(this.#out, FORMS.xchg, b, a);
	}

	setcc(cond: Condition, dst: Gpr): void {
		encode(this.#out, FORMS.setcc[cond]!, 0, dst, 0, ByteRegs.rm);
	}

	cmov(cond: Condition, width: 32 | 64, dst: Gpr, src: Operand): void {
		encode(this.#out, wide(FORMS.cmov[cond]!, width), dst, src);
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
		encode(this.#out, FORMS.sse[op]!, dst, src);
	}

	sseAt(op: SseOp, dst: Xmm, base: Gpr, disp: number, index?: Gpr, scale?: Scale): void {
		encodeOperand(
			this.#out,
			FORMS.sse[op]!,
			dst,
			base,
			0,
			ByteRegs.none,
			disp,
			index,
			scale,
		);
	}

	storeFloatAt(bytes: 4 | 8, base: Gpr, disp: number, src: Xmm, index?: Gpr): void {
		const form = bytes === 4 ? FORMS.movssStore : FORMS.movsdStore;
		encodeOperand(this.#out, form, src, base, 0, ByteRegs.none, disp, index, bytes);
	}

	packedShift64(direction: "left" | "right", dst: Xmm, count: number): void {
		encode(this.#out, direction === "left" ? FORMS.psllq : FORMS.psrlq, 0, dst, count);
	}

	movsdStore(dst: Memory, src: Xmm): void {
		encode(this.#out, FORMS.movsdStore, src, dst);
	}

	/** MOVQ xmm, r64: the bits of a general register. */
	movqToXmm(dst: Xmm, src: Gpr): void {
		encode(this.#out, FORMS.movqToXmm, dst, src);
	}

	/** MOVQ r64, xmm: the bits of a double register. */
	movqFromXmm(dst: Gpr, src: Xmm): void {
		encode(this.#out, FORMS.movqFromXmm, src, dst);
	}

	cvtsi2sd(dst: Xmm, width: 32 | 64, src: Operand): void {
		encode(this.#out, wide(FORMS.cvtsi2sd, width), dst, src);
	}

	/** Truncates; a NaN or out-of-range input gives the integer indefinite, the minimum value. */
	cvttsd2si(width: 32 | 64, dst: Gpr, src: Xmm): void {
		encode(this.#out, wide(FORMS.cvttsd2si, width), dst, src);
	}

	roundsd(dst: Xmm, src: Xmm, mode: number): void {
		encode(this.#out, FORMS.roundsd, dst, src, mode);
	}

	finish(): { code: Uint8Array; relocations: ReadonlyArray<X64Relocation> } {
		for (let index = 0; index < this.#fixups.length; index += 2) {
			const at = this.#fixups[index]!;
			const label = this.#fixups[index + 1]!;
			const target = this.#labels[label];
			if (target === undefined || target < 0) fail(`unbound label ${label}`);
			this.#out.view.setInt32(at, target - (at + 4), true);
		}
		return {
			code: this.#out.bytes.slice(0, this.#out.size),
			relocations: this.#relocations,
		};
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

const GROUP = 1 << 2;
const IMMEDIATES = [0, 1, 4, 8];

function opcodeIndex(opcode: number): number {
	return (opcode & 0xff) + (opcode <= 0xff ? 0 : opcode <= 0xffff ? 256 : 512);
}

/**
 * Opcode row shape in bits 0-1. Group rows use bits 3-26 for eight three-bit
 * immediate codes; zero denotes an absent digit. Other rows have one immediate
 * code each for the unprefixed and REX.W forms.
 */
const OPCODE_ROWS = (() => {
	const rows = new Uint32Array(768);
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
			if (opcode === 0x0f3a) {
				key = 512 + code[pc++]!;
				opcode = 0x0f3a00 | (key & 0xff);
			}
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
		} else if (shape === Shape.rel32) {
			displacementAt = pc;
			pc += 4;
			if (pc > end) truncated(at);
			target = pc + this.#view.getInt32(displacementAt, true);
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
