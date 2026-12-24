import { INT32_CLASS, STATIC_CLASS_HIGH, Value } from "../abi.ts";
import type {
	DoubleRelation,
	DoubleTest,
	IntegerKind,
	Machine,
	Relation,
	Roles,
	Rounding,
	Shift,
} from "../machine.ts";
import {
	Assembler,
	Cc,
	invert,
	RAX,
	RBP,
	RBX,
	RCX,
	RDI,
	RDX,
	RSI,
	RSP,
	R8,
	R9,
	R10,
	R11,
} from "./assembler.ts";
import type { AluOp, Condition, ShiftOp, SseOp, X64Relocation } from "./assembler.ts";
import { elfSymbol } from "./elf.ts";

const ARGUMENTS = [RDI, RSI, RDX, RCX, R8, R9] as const;
export const roles: Roles = {
	ARGS: ARGUMENTS,
	RET: RAX,
	ENTRY: [RDX, R8, R10, RCX],
	CELL: R8,
	ROW: R9,
	WORD: RDI,
	LOADED: R10,
	CALLEE: RAX,
	T0: RAX,
	T1: RCX,
	T2: RDX,
	DIVIDEND: R8,
	TAG: R11,
	SPARE: R11,
	VM: RBX,
	FP: RBP,
	D0: 0,
	D1: 1,
	D2: 2,
	D3: 3,
	D4: 4,
	SLOT_DOUBLE: 12,
	CYCLE_DOUBLE: 13,
};

const { TAG, D3 } = roles;
const SCRATCH = 14;
const OTHER_SCRATCH = 15;
const PAGE = 4096;
const INDEX_TAG = Number(BigInt.asIntN(64, Value.int32Tag) >> 31n);
const CONDITIONS: Readonly<Record<Relation, Condition>> = {
	eq: Cc.e,
	ne: Cc.ne,
	lt: Cc.l,
	le: Cc.le,
	gt: Cc.g,
	ge: Cc.ge,
	lo: Cc.b,
	ls: Cc.be,
	hi: Cc.a,
	hs: Cc.ae,
};
const FLOAT_CONDITIONS: Readonly<Record<DoubleRelation, Condition>> = {
	eq: Cc.e,
	ne: Cc.ne,
	lt: Cc.a,
	le: Cc.ae,
	gt: Cc.a,
	ge: Cc.ae,
};
const SHIFT_OPS: Readonly<Record<Shift, ShiftOp>> = {
	left: "shl",
	right: "sar",
	rightUnsigned: "shr",
};
const WORD = new DataView(new ArrayBuffer(8));

/** SSE2 and the System V integer calling convention. */
export class X64Machine implements Machine<X64Relocation> {
	readonly #asm = new Assembler();
	#shared = false;
	#sharedStackArguments = false;

	label(): number {
		return this.#asm.label();
	}

	bind(label: number): void {
		this.#asm.bind(label);
	}

	near(label: number): number {
		return label;
	}

	jump(label: number): void {
		this.#asm.jmp(label);
	}

	branch32(relation: Relation, a: number, b: number, to: number): void {
		this.#asm.alu("cmp", 32, a, b);
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	branch64(relation: Relation, a: number, b: number, to: number): void {
		this.#asm.alu("cmp", 64, a, b);
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	#compareImmediate(bits: 32 | 64, a: number, imm: number): void {
		if (imm === 0) this.#asm.test(bits, a, a);
		else this.#asm.aluImm("cmp", bits, a, bits === 32 ? imm | 0 : imm);
	}

	branch32Immediate(relation: Relation, a: number, imm: number, to: number): void {
		this.#compareImmediate(32, a, imm);
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	branch64Immediate(relation: Relation, a: number, imm: number, to: number): void {
		this.#compareImmediate(64, a, imm);
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	// An operand can occupy the nominal scratch register. Borrow a volatile
	// register through a private XMM register when every suitable GP is live.
	#borrow(a: number, b = -1, c = -1): number {
		let reg = TAG;
		if (reg === a || reg === b || reg === c) reg = RCX;
		if (reg === a || reg === b || reg === c) reg = RAX;
		if (reg === a || reg === b || reg === c) reg = RDX;
		this.#asm.movqToXmm(SCRATCH, reg);
		return reg;
	}

	#restore(reg: number): void {
		this.#asm.movqFromXmm(reg, SCRATCH);
	}

	branch64Constant(
		relation: "eq" | "ne",
		a: number,
		value: bigint,
		temp: number,
		to: number,
	): void {
		const signed = BigInt.asIntN(64, value);
		if (signed === BigInt.asIntN(32, signed)) {
			this.branch64Immediate(relation, a, Number(signed), to);
			return;
		}
		const borrow = temp === a && a === TAG;
		const reg = borrow ? this.#borrow(a) : temp === a ? TAG : temp;
		this.constant64(reg, value);
		this.#asm.alu("cmp", 64, a, reg);
		if (borrow) this.#restore(reg);
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	branchZero32(a: number, zero: boolean, to: number): void {
		this.branch32Immediate(zero ? "eq" : "ne", a, 0, to);
	}

	branchZero64(a: number, zero: boolean, to: number): void {
		this.branch64Immediate(zero ? "eq" : "ne", a, 0, to);
	}

	branchNegative32(a: number, to: number): void {
		this.#asm.test(32, a, a);
		this.#asm.jcc(Cc.s, to);
	}

	branchBit(a: number, bit: number, set: boolean, to: number): void {
		if (bit < 32) this.branchTest32(a, 1 << bit, set, to);
		else {
			this.#asm.bit("bt", a, bit);
			this.#asm.jcc(set ? Cc.b : Cc.ae, to);
		}
	}

	branchTest32(a: number, mask: number, any: boolean, to: number): void {
		this.#asm.testImm(32, a, mask);
		this.#asm.jcc(any ? Cc.ne : Cc.e, to);
	}

	branchByte(a: number, nonzero: boolean, to: number): void {
		this.#asm.test(8, a, a);
		this.#asm.jcc(nonzero ? Cc.ne : Cc.e, to);
	}

	branchDouble(test: DoubleTest, a: number, b: number, to: number): void {
		const { relation, negated } = test;
		const swap = relation === "lt" || relation === "le";
		this.#asm.sse("ucomisd", swap ? b : a, swap ? a : b);
		const cond = FLOAT_CONDITIONS[relation];
		if ((relation === "eq" && negated) || (relation === "ne" && !negated)) {
			this.#asm.jcc(Cc.p, to);
		} else if (relation === "eq" || relation === "ne") {
			const unordered = this.label();
			this.#asm.jcc(Cc.p, unordered);
			this.#asm.jcc(negated ? invert(cond) : cond, to);
			this.bind(unordered);
			return;
		}
		this.#asm.jcc(negated ? invert(cond) : cond, to);
	}

	branchDoubleFalsy(a: number, to: number): void {
		this.#asm.sse("xorpd", SCRATCH, SCRATCH);
		this.#asm.sse("ucomisd", a, SCRATCH);
		// UCOMISD sets ZF for both equality and unordered.
		this.#asm.jcc(Cc.e, to);
	}

	move32(to: number, from: number): void {
		this.#asm.mov(32, to, from);
	}

	move64(to: number, from: number): void {
		if (to !== from) this.#asm.mov(64, to, from);
	}

	zero(to: number): void {
		this.#asm.alu("xor", 32, to, to);
	}

	constant32(to: number, value: number): void {
		if ((value | 0) === 0) this.zero(to);
		else this.#asm.movImm32(to, value);
	}

	constant64(to: number, value: bigint): void {
		if (value === 0n) this.zero(to);
		else this.#asm.movImm(to, value);
	}

	moveDouble(to: number, from: number): void {
		if (to !== from) this.#asm.sse("movapd", to, from);
	}

	constantDouble(to: number, value: number): void {
		if (Object.is(value, 0)) this.#asm.sse("xorpd", to, to);
		else {
			WORD.setFloat64(0, value, true);
			this.constant64(TAG, WORD.getBigUint64(0, true));
			this.#bitsToDouble(to, TAG);
		}
	}

	#bitsToDouble(to: number, from: number): void {
		this.#asm.movqToXmm(to, from);
	}

	doubleToBits(to: number, from: number): void {
		this.#asm.movqFromXmm(to, from);
	}

	symbolAddress(to: number, symbol: string): void {
		this.#asm.leaSymbol(to, elfSymbol(symbol), 0);
	}

	load8(to: number, base: number, offset: number): void {
		this.#asm.loadNarrowAt(1, false, to, base, offset);
	}

	load16(to: number, base: number, offset: number): void {
		this.#asm.loadNarrowAt(2, false, to, base, offset);
	}

	load32(to: number, base: number, offset: number): void {
		this.#asm.loadAt(32, to, base, offset);
	}

	load64(to: number, base: number, offset: number): void {
		this.#asm.loadAt(64, to, base, offset);
	}

	store32(from: number, base: number, offset: number): void {
		this.#asm.storeAt(32, base, offset, from);
	}

	store64(from: number, base: number, offset: number): void {
		this.#asm.storeAt(64, base, offset, from);
	}

	storePair64(a: number, b: number, base: number, offset: number): void {
		this.store64(a, base, offset);
		this.store64(b, base, offset + 8);
	}

	storeZero64(base: number, offset: number): void {
		this.#asm.storeImmAt(64, base, offset, 0);
	}

	storeConstant32(value: number, base: number, offset: number): void {
		this.#asm.storeImmAt(32, base, offset, value);
	}

	storeWithConstant32(from: number, value: number, base: number, offset: number): void {
		this.store32(from, base, offset);
		this.storeConstant32(value, base, offset + 4);
	}

	loadFar64(to: number, base: number, offset: number): void {
		this.load64(to, base, offset);
	}

	storeRelease64(from: number, base: number, offset: number): void {
		// x86 orders ordinary stores with earlier stores.
		this.store64(from, base, offset);
	}

	#index(base: number, index: number, storeValue = -1): number {
		const reg = base === TAG || storeValue === TAG ? this.#borrow(base, storeValue) : TAG;
		this.move32(reg, index);
		return reg;
	}

	loadIndexed64(to: number, base: number, index: number): void {
		const reg = this.#index(base, index);
		this.#asm.loadAt(64, to, base, 0, reg, 8);
		if (reg !== TAG && reg !== to) this.#restore(reg);
	}

	storeIndexed64(from: number, base: number, index: number): void {
		const reg = this.#index(base, index, from);
		this.#asm.storeAt(64, base, 0, from, reg, 8);
		if (reg !== TAG) this.#restore(reg);
	}

	loadInteger(kind: IntegerKind, to: number, base: number, index: number): void {
		const reg = this.#index(base, index);
		switch (kind) {
			case "i8":
			case "u8":
				this.#asm.loadNarrowAt(1, kind === "i8", to, base, 0, reg);
				break;
			case "i16":
			case "u16":
				this.#asm.loadNarrowAt(2, kind === "i16", to, base, 0, reg);
				break;
			case "i32":
				this.#asm.loadAt(32, to, base, 0, reg, 4);
		}
		if (reg !== TAG && reg !== to) this.#restore(reg);
	}

	storeInteger(bytes: 1 | 2 | 4, from: number, base: number, index: number): void {
		const reg = this.#index(base, index, from);
		const width = bytes === 1 ? 8 : bytes === 2 ? 16 : 32;
		this.#asm.storeAt(width, base, 0, from, reg, bytes);
		if (reg !== TAG) this.#restore(reg);
	}

	loadFloat(bytes: 2 | 4 | 8, to: number, base: number, index: number): void {
		if (bytes === 2) throw new RangeError("x64 does not support inline Float16");
		const reg = this.#index(base, index);
		this.#asm.sseAt(bytes === 4 ? "cvtss2sd" : "movsd", to, base, 0, reg, bytes);
		if (reg !== TAG) this.#restore(reg);
	}

	storeFloat(bytes: 2 | 4 | 8, from: number, base: number, index: number): void {
		if (bytes === 2) throw new RangeError("x64 does not support inline Float16");
		const reg = this.#index(base, index);
		if (bytes === 4) this.#asm.sse("cvtsd2ss", D3, from);
		this.#asm.storeFloatAt(bytes, base, 0, bytes === 4 ? D3 : from, reg);
		if (reg !== TAG) this.#restore(reg);
	}

	#frameOffset(offset: number): number {
		return this.#shared ? offset + 8 : offset;
	}

	loadFrame(to: number, offset: number): void {
		this.load64(to, RSP, this.#frameOffset(offset));
	}

	storeFrame(from: number, offset: number): void {
		this.store64(from, RSP, this.#frameOffset(offset));
	}

	storeFrameZero(offset: number): void {
		this.#asm.storeImmAt(64, RSP, this.#frameOffset(offset), 0);
	}

	loadFrameDouble(to: number, offset: number): void {
		this.#asm.sseAt("movsd", to, RSP, this.#frameOffset(offset));
	}

	storeFrameDouble(from: number, offset: number): void {
		this.#asm.storeFloatAt(8, RSP, this.#frameOffset(offset), from);
	}

	frameAddress(to: number, offset: number): void {
		this.#asm.leaAt(to, RSP, this.#frameOffset(offset));
	}

	add64(to: number, a: number, b: number): void {
		if (to === a) this.#asm.alu("add", 64, to, b);
		else if (to === b) this.#asm.alu("add", 64, to, a);
		else this.#asm.leaAt(to, a, 0, b, 1);
	}

	sub64(to: number, a: number, b: number): void {
		if (to === b && to !== a) {
			this.#asm.unary("neg", 64, to);
			this.#asm.alu("add", 64, to, a);
		} else this.#subtract(64, to, a, b);
	}

	#subtract(bits: 32 | 64, to: number, a: number, b: number): void {
		if (to !== b || to === a) {
			if (to !== a) this.#asm.mov(bits, to, a);
			this.#asm.alu("sub", bits, to, b);
			return;
		}
		const reg = this.#borrow(a, b);
		this.#asm.mov(bits, reg, b);
		this.#asm.mov(bits, to, a);
		this.#asm.alu("sub", bits, to, reg);
		this.#restore(reg);
	}

	add64Immediate(to: number, a: number, imm: number): void {
		if (to === a) this.#asm.aluImm("add", 64, to, imm);
		else this.#asm.leaAt(to, a, imm);
	}

	sub64Immediate(to: number, a: number, imm: number): void {
		if (imm === -(2 ** 31)) {
			this.move64(to, a);
			this.#asm.aluImm("sub", 64, to, imm);
		} else this.add64Immediate(to, a, -imm);
	}

	addOffset64(to: number, a: number, offset: number): void {
		this.add64Immediate(to, a, offset);
	}

	add64Shifted(to: number, a: number, b: number, shift: number): void {
		if (shift === 0) this.add64(to, a, b);
		else if (shift <= 3) this.#asm.leaAt(to, a, 0, b, (1 << shift) as 2 | 4 | 8);
		else {
			const reg = to === a ? this.#borrow(a, b) : to;
			this.move64(reg, b);
			this.#asm.shift("shl", 64, reg, shift);
			this.add64(to, a, reg);
			if (to === a) this.#restore(reg);
		}
	}

	add64Index(to: number, a: number, b: number): void {
		const reg = to === a ? this.#borrow(a, b) : to;
		this.move32(reg, b);
		this.add64(to, a, reg);
		if (to === a) this.#restore(reg);
	}

	shiftRight64(to: number, a: number, by: number): void {
		this.move64(to, a);
		if (by !== 0) this.#asm.shift("shr", 64, to, by);
	}

	#commute32(
		op: Exclude<AluOp, "cmp" | "sub"> | "imul",
		to: number,
		a: number,
		b: number,
	): void {
		if (to === b) b = a;
		else if (to !== a) this.move32(to, a);
		if (op === "imul") this.#asm.imul(32, to, b);
		else this.#asm.alu(op, 32, to, b);
	}

	and32(to: number, a: number, b: number): void {
		this.#commute32("and", to, a, b);
	}

	or32(to: number, a: number, b: number): void {
		this.#commute32("or", to, a, b);
	}

	xor32(to: number, a: number, b: number): void {
		this.#commute32("xor", to, a, b);
	}

	not32(to: number, a: number): void {
		if (to !== a) this.move32(to, a);
		this.#asm.unary("not", 32, to);
	}

	lowBits32(to: number, a: number, bits: number): void {
		if (bits === 0) this.zero(to);
		else {
			this.move32(to, a);
			if (bits < 32) this.#asm.aluImm("and", 32, to, (2 ** bits - 1) | 0);
		}
	}

	shift32(kind: Shift, to: number, a: number, by: number): void {
		const reg = to === RCX ? TAG : to;
		if (by === RCX) this.move32(reg, a);
		else if (reg !== by) {
			this.move32(reg, a);
			this.move32(RCX, by);
		} else if (a !== RCX) {
			this.move32(RCX, by);
			this.move32(reg, a);
		} else if (reg === TAG) this.#asm.xchg32(RCX, TAG);
		else {
			this.move32(TAG, RCX);
			this.move32(RCX, by);
			this.move32(reg, TAG);
		}
		this.#asm.shiftCl(SHIFT_OPS[kind], 32, reg);
		// A count of zero can leave the destination untouched by the shift.
		if (reg !== to) this.move32(to, reg);
	}

	multiply32To64(to: number, a: number, b: number): void {
		if (a === b) {
			this.#asm.movsxd(to, a);
			this.#asm.imul(64, to, to);
			return;
		}
		const input = to === b ? b : a;
		const other = to === b ? a : b;
		const reg = this.#borrow(to, a, b);
		this.#asm.movsxd(reg, other);
		this.#asm.movsxd(to, input);
		this.#asm.imul(64, to, reg);
		this.#restore(reg);
	}

	add32(to: number, a: number, b: number, overflow?: number): void {
		this.#commute32("add", to, a, b);
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	sub32(to: number, a: number, b: number, overflow?: number): void {
		if (overflow === undefined && to === b && to !== a) {
			this.#asm.unary("neg", 32, to);
			this.#asm.alu("add", 32, to, a);
		} else {
			this.#subtract(32, to, a, b);
			if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
		}
	}

	multiply32(to: number, a: number, b: number, overflow?: number): void {
		this.#commute32("imul", to, a, b);
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	negate32(to: number, a: number, overflow?: number): void {
		if (to !== a) this.move32(to, a);
		this.#asm.unary("neg", 32, to);
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	#arithmeticImmediate32(
		op: "add" | "sub",
		to: number,
		a: number,
		imm: number,
		cond: Condition,
		exit?: number,
	): void {
		if (to !== a) this.move32(to, a);
		this.#asm.aluImm(op, 32, to, imm | 0);
		if (exit !== undefined) this.#asm.jcc(cond, exit);
	}

	add32Immediate(to: number, a: number, imm: number, overflow?: number): void {
		this.#arithmeticImmediate32("add", to, a, imm, Cc.o, overflow);
	}

	sub32Immediate(to: number, a: number, imm: number, overflow?: number): void {
		this.#arithmeticImmediate32("sub", to, a, imm, Cc.o, overflow);
	}

	sub32OrZero(to: number, a: number, b: number): void {
		const positive = this.label();
		this.#subtract(32, to, a, b);
		this.#asm.jcc(Cc.g, positive);
		this.zero(to);
		this.bind(positive);
	}

	add32UnlessNegative(to: number, a: number, imm: number, negative: number): void {
		this.#arithmeticImmediate32("add", to, a, imm, Cc.s, negative);
	}

	sub32UnlessBorrow(to: number, a: number, imm: number, borrow: number): void {
		this.#arithmeticImmediate32("sub", to, a, imm, Cc.b, borrow);
	}

	#divide(bits: 32 | 64, signed: boolean, divisor: number): void {
		if (!signed) this.zero(RDX);
		else if (bits === 32) this.#asm.cdq();
		else this.#asm.cqo();
		this.#asm.unary(signed ? "idiv" : "div", bits, divisor);
	}

	#remainder(bits: 32 | 64, to: number, a: number, b: number): void {
		const divide = this.label();
		const done = this.label();
		this.#asm.aluImm("cmp", bits, b, -1);
		this.#asm.jcc(Cc.ne, divide);
		this.zero(to);
		this.jump(done);
		this.bind(divide);
		const copyDivisor = b === RAX || b === RDX;
		const borrow = copyDivisor && (to === a || to === RAX || to === RDX);
		const divisor = borrow ? this.#borrow(a, b) : copyDivisor ? to : b;
		if (copyDivisor) this.#asm.mov(bits, divisor, b);
		if (a !== RAX) this.#asm.mov(bits, RAX, a);
		this.#divide(bits, true, divisor);
		if (borrow) this.#restore(divisor);
		if (to !== RDX) this.#asm.mov(bits, to, RDX);
		this.bind(done);
	}

	remainder32(to: number, a: number, b: number): void {
		this.#remainder(32, to, a, b);
	}

	remainder32Constant(to: number, a: number, divisor: number, signed: boolean): void {
		if (divisor === 1) {
			this.zero(to);
			return;
		}
		if (!signed && (divisor & (divisor - 1)) === 0) {
			this.lowBits32(to, a, 32 - Math.clz32(divisor - 1));
			return;
		}
		const wide = signed && divisor > 0x7fff_ffff;
		if (wide) this.#asm.movsxd(RAX, a);
		else if (a !== RAX) this.move32(RAX, a);
		this.constant32(RCX, divisor);
		this.#divide(wide ? 64 : 32, signed, RCX);
		this.move32(to, RDX);
	}

	remainder64(to: number, a: number, b: number): void {
		this.#remainder(64, to, a, b);
	}

	remainder64Constant(to: number, a: number, divisor: bigint): void {
		if (divisor === 1n || divisor === -1n) {
			this.zero(to);
			return;
		}
		this.move64(RAX, a);
		this.constant64(RCX, divisor);
		this.#divide(64, true, RCX);
		this.move64(to, RDX);
	}

	#select(to: number, cond: Condition, yes: number, no: number): void {
		if (yes === no) this.move64(to, yes);
		else if (to === yes) this.#asm.cmov(invert(cond), 64, to, no);
		else {
			this.move64(to, no);
			this.#asm.cmov(cond, 64, to, yes);
		}
	}

	select64(
		to: number,
		relation: Relation,
		bits: 32 | 64,
		a: number,
		b: number,
		yes: number,
		no: number,
	): void {
		this.#asm.alu("cmp", bits, a, b);
		this.#select(to, CONDITIONS[relation], yes, no);
	}

	select64Immediate(
		to: number,
		relation: Relation,
		bits: 32 | 64,
		a: number,
		imm: number,
		yes: number,
		no: number,
	): void {
		this.#compareImmediate(bits, a, imm);
		this.#select(to, CONDITIONS[relation], yes, no);
	}

	zeroUnless64(to: number, test: number): void {
		if (to === test) return;
		const done = this.label();
		this.branchZero64(test, false, done);
		this.zero(to);
		this.bind(done);
	}

	replaceConstant64(to: number, was: bigint, by: bigint): void {
		const done = this.label();
		this.branch64Constant("ne", to, was, TAG, done);
		this.constant64(to, by);
		this.bind(done);
	}

	embeddedOrPointer(
		to: number,
		base: number,
		offset: number,
		a: number,
		imm: number,
		_temp: number,
	): void {
		const embedded = this.label();
		const done = this.label();
		this.branch32Immediate("eq", a, imm, embedded);
		this.load64(to, base, offset);
		this.jump(done);
		this.bind(embedded);
		this.#asm.leaAt(to, base, offset);
		this.bind(done);
	}

	branchClass(a: number, valueClass: number, is: boolean, to: number): void {
		this.move64(TAG, a);
		this.#asm.shift("shr", 64, TAG, 48);
		this.branch32Immediate(is ? "eq" : "ne", TAG, valueClass & 0xffff, to);
	}

	branchUnlessNumber(a: number, to: number): void {
		if (a === TAG) {
			this.#asm.shift("shr", 64, TAG, 48);
			this.branch32Immediate("hs", TAG, STATIC_CLASS_HIGH, to);
		} else {
			this.constant64(TAG, BigInt(STATIC_CLASS_HIGH) << 48n);
			this.branch64("hs", a, TAG, to);
		}
	}

	branchUnlessIndex(a: number, to: number): void {
		this.move64(TAG, a);
		this.#asm.shift("sar", 64, TAG, 31);
		this.branch64Immediate("ne", TAG, INDEX_TAG, to);
	}

	boxInt32(to: number, from: number): void {
		this.move32(to, from);
		if (to === TAG) {
			this.#asm.shift("rol", 64, to, 16);
			this.#asm.aluImm("or", 64, to, INT32_CLASS & 0xffff);
			this.#asm.shift("ror", 64, to, 16);
		} else {
			this.constant64(TAG, Value.int32Tag);
			this.#asm.alu("or", 64, to, TAG);
		}
	}

	box(to: number, from: number): void {
		const notInt = this.label();
		const integer = this.label();
		const done = this.label();
		this.#asm.cvttsd2si(32, TAG, from);
		this.#asm.cvtsi2sd(SCRATCH, 32, TAG);
		this.#asm.sse("ucomisd", from, SCRATCH);
		this.#asm.jcc(Cc.ne, notInt);
		this.#asm.jcc(Cc.p, notInt);
		this.branchZero32(TAG, false, integer);
		this.doubleToBits(to, from);
		this.branchBit(to, 63, true, done);
		this.bind(integer);
		this.boxInt32(to, TAG);
		this.jump(done);
		this.bind(notInt);
		this.doubleToBits(to, from);
		this.#asm.sse("ucomisd", from, from);
		this.#asm.jcc(Cc.np, done);
		this.constant64(to, Value.nan);
		this.bind(done);
	}

	unbox(to: number, from: number): void {
		const double = this.label();
		const done = this.label();
		if (from === TAG) this.#bitsToDouble(SCRATCH, from);
		this.branchClass(from, INT32_CLASS, false, double);
		if (from === TAG) this.doubleToBits(TAG, SCRATCH);
		this.int32ToDouble(to, from);
		this.jump(done);
		this.bind(double);
		if (from === TAG) this.moveDouble(to, SCRATCH);
		else this.#bitsToDouble(to, from);
		this.bind(done);
	}

	payload(to: number, from: number): void {
		this.move64(to, from);
		this.#asm.shift("shl", 64, to, 16);
		this.#asm.shift("shr", 64, to, 16);
	}

	boxPointerOrZero(to: number, from: number): void {
		const done = this.label();
		this.move64(to, from);
		this.branchZero64(to, true, done);
		this.#asm.shift("rol", 64, to, 16);
		this.#asm.aluImm("and", 64, to, -0x1_0000);
		this.#asm.aluImm("or", 64, to, Value.objectClass);
		this.#asm.shift("ror", 64, to, 16);
		this.bind(done);
	}

	#boolean(to: number, cond: Condition): void {
		this.constant64(to, Value.true);
		// The low byte differs only in the false value's bottom bit.
		this.#asm.setcc(invert(cond), to);
		this.#asm.aluImm("or", 8, to, Number(Value.true & 0xffn));
	}

	boolean(
		to: number,
		relation: Relation,
		bits: 32 | 64,
		a: number,
		b: number,
		_temp: number,
	): void {
		this.#asm.alu("cmp", bits, a, b);
		this.#boolean(to, CONDITIONS[relation]);
	}

	booleanImmediate(
		to: number,
		relation: Relation,
		bits: 32 | 64,
		a: number,
		imm: number,
		_temp: number,
	): void {
		this.#compareImmediate(bits, a, imm);
		this.#boolean(to, CONDITIONS[relation]);
	}

	booleanByte(to: number, a: number, nonzero: boolean, _temp: number): void {
		this.#asm.test(8, a, a);
		this.#boolean(to, nonzero ? Cc.ne : Cc.e);
	}

	booleanDouble(to: number, test: DoubleTest, a: number, b: number, _temp: number): void {
		const yes = this.label();
		const done = this.label();
		this.branchDouble(test, a, b, yes);
		this.constant64(to, Value.false);
		this.jump(done);
		this.bind(yes);
		this.constant64(to, Value.true);
		this.bind(done);
	}

	#binaryDouble(op: SseOp, to: number, a: number, b: number): void {
		if (to === b && to !== a) {
			if (op === "addsd" || op === "mulsd") b = a;
			else {
				this.moveDouble(SCRATCH, b);
				this.moveDouble(to, a);
				b = SCRATCH;
			}
		} else this.moveDouble(to, a);
		this.#asm.sse(op, to, b);
	}

	addDouble(to: number, a: number, b: number): void {
		this.#binaryDouble("addsd", to, a, b);
	}

	subDouble(to: number, a: number, b: number): void {
		this.#binaryDouble("subsd", to, a, b);
	}

	multiplyDouble(to: number, a: number, b: number): void {
		this.#binaryDouble("mulsd", to, a, b);
	}

	divideDouble(to: number, a: number, b: number): void {
		this.#binaryDouble("divsd", to, a, b);
	}

	#extremeDouble(min: boolean, to: number, a: number, b: number): void {
		if (a === b) {
			this.moveDouble(to, a);
			return;
		}
		if (to === b) b = a;
		else this.moveDouble(to, a);
		const different = this.label();
		const unordered = this.label();
		const done = this.label();
		this.#asm.sse("ucomisd", to, b);
		this.#asm.jcc(Cc.ne, different);
		this.#asm.jcc(Cc.p, unordered);
		// Equal nonzero values have the same bits. At zero, OR prefers the
		// negative sign and AND prefers the positive sign.
		this.#asm.sse(min ? "orpd" : "andpd", to, b);
		this.jump(done);
		this.bind(unordered);
		this.#asm.sse("addsd", to, b);
		this.jump(done);
		this.bind(different);
		this.#asm.sse(min ? "minsd" : "maxsd", to, b);
		this.bind(done);
	}

	minDouble(to: number, a: number, b: number): void {
		this.#extremeDouble(true, to, a, b);
	}

	maxDouble(to: number, a: number, b: number): void {
		this.#extremeDouble(false, to, a, b);
	}

	negateDouble(to: number, from: number): void {
		this.#asm.sse("pcmpeqd", SCRATCH, SCRATCH);
		this.#asm.packedShift64("left", SCRATCH, 63);
		this.moveDouble(to, from);
		this.#asm.sse("xorpd", to, SCRATCH);
	}

	absDouble(to: number, from: number): void {
		this.#asm.sse("pcmpeqd", SCRATCH, SCRATCH);
		this.#asm.packedShift64("right", SCRATCH, 1);
		this.moveDouble(to, from);
		this.#asm.sse("andpd", to, SCRATCH);
	}

	sqrtDouble(to: number, from: number): void {
		this.#asm.sse("sqrtsd", to, from);
	}

	round(kind: Rounding, to: number, from: number): void {
		const keep = this.label();
		const rounded = this.label();
		const done = this.label();
		this.#asm.cvttsd2si(64, TAG, from);
		// The indefinite result and -2^63 have the same bits. Both mean
		// that the input can be returned directly.
		this.#asm.aluImm("cmp", 64, TAG, 1);
		this.#asm.jcc(Cc.o, keep);
		this.#asm.cvtsi2sd(SCRATCH, 64, TAG);
		this.#asm.sse("ucomisd", from, SCRATCH);
		this.#asm.jcc(Cc.e, keep);
		if (kind === "round") {
			const negative = this.label();
			this.#asm.jcc(Cc.b, negative);
			this.constantDouble(OTHER_SCRATCH, 0.5);
			this.#asm.sse("addsd", OTHER_SCRATCH, SCRATCH);
			this.#asm.sse("ucomisd", from, OTHER_SCRATCH);
			this.#asm.jcc(Cc.b, rounded);
			this.constantDouble(OTHER_SCRATCH, 1);
			this.#asm.sse("addsd", SCRATCH, OTHER_SCRATCH);
			this.jump(rounded);
			this.bind(negative);
			this.constantDouble(OTHER_SCRATCH, -0.5);
			this.#asm.sse("addsd", OTHER_SCRATCH, SCRATCH);
			this.#asm.sse("ucomisd", from, OTHER_SCRATCH);
			this.#asm.jcc(Cc.ae, rounded);
			this.constantDouble(OTHER_SCRATCH, 1);
			this.#asm.sse("subsd", SCRATCH, OTHER_SCRATCH);
		} else if (kind === "floor" || kind === "ceil") {
			this.#asm.jcc(kind === "floor" ? Cc.a : Cc.b, rounded);
			this.#asm.aluImm(kind === "floor" ? "sub" : "add", 64, TAG, 1);
			this.#asm.cvtsi2sd(SCRATCH, 64, TAG);
		}
		this.bind(rounded);
		if (kind !== "floor") {
			this.#asm.sse("pcmpeqd", OTHER_SCRATCH, OTHER_SCRATCH);
			this.#asm.packedShift64("left", OTHER_SCRATCH, 63);
			this.#asm.sse("andpd", OTHER_SCRATCH, from);
			this.#asm.sse("orpd", SCRATCH, OTHER_SCRATCH);
		}
		this.moveDouble(to, SCRATCH);
		this.jump(done);
		this.bind(keep);
		this.moveDouble(to, from);
		this.bind(done);
	}

	int32ToDouble(to: number, from: number): void {
		this.#asm.cvtsi2sd(to, 32, from);
	}

	uint32ToDouble(to: number, from: number): void {
		this.move32(TAG, from);
		this.int64ToDouble(to, TAG);
	}

	int64ToDouble(to: number, from: number): void {
		this.#asm.cvtsi2sd(to, 64, from);
	}

	truncateToInt32(to: number, from: number): void {
		this.#asm.cvttsd2si(32, to, from);
	}

	toInt32(to: number, from: number): void {
		const huge = this.label();
		const zero = this.label();
		const positive = this.label();
		const shifted = this.label();
		const done = this.label();
		this.#asm.cvttsd2si(64, to, from);
		this.#asm.aluImm("cmp", 64, to, 1);
		this.#asm.jcc(Cc.o, huge);
		this.move32(to, to);
		this.jump(done);
		this.bind(huge);
		// For exponents 63 through 83, only the low mantissa word can
		// contribute to the result. Larger exponents contribute zero.
		this.doubleToBits(TAG, from);
		this.move64(RCX, TAG);
		this.#asm.shift("shl", 64, RCX, 1);
		this.#asm.shift("shr", 64, RCX, 53);
		this.#asm.aluImm("sub", 32, RCX, 1023 + 52);
		this.branch32Immediate("hi", RCX, 31, zero);
		this.#asm.test(64, TAG, TAG);
		this.#asm.jcc(Cc.ns, positive);
		this.#asm.shiftCl("shl", 32, TAG);
		this.#asm.unary("neg", 32, TAG);
		this.jump(shifted);
		this.bind(positive);
		this.#asm.shiftCl("shl", 32, TAG);
		this.bind(shifted);
		if (to !== TAG) this.move32(to, TAG);
		this.jump(done);
		this.bind(zero);
		this.zero(to);
		this.bind(done);
	}

	toInt64Exact(to: number, from: number, fail: number): void {
		this.#asm.cvttsd2si(64, to, from);
		this.#asm.cvtsi2sd(SCRATCH, 64, to);
		this.#asm.sse("ucomisd", from, SCRATCH);
		this.#asm.jcc(Cc.p, fail);
		this.#asm.jcc(Cc.ne, fail);
	}

	clampToUint8(to: number, from: number): void {
		const zero = this.label();
		const max = this.label();
		const increment = this.label();
		const done = this.label();
		this.#asm.sse("xorpd", SCRATCH, SCRATCH);
		this.#asm.sse("ucomisd", from, SCRATCH);
		this.#asm.jcc(Cc.be, zero);
		this.constantDouble(SCRATCH, 255);
		this.#asm.sse("ucomisd", from, SCRATCH);
		this.#asm.jcc(Cc.ae, max);
		this.constantDouble(OTHER_SCRATCH, -0.5);
		this.truncateToInt32(to, from);
		this.int32ToDouble(SCRATCH, to);
		this.#asm.sse("subsd", SCRATCH, from);
		this.#asm.sse("ucomisd", SCRATCH, OTHER_SCRATCH);
		this.#asm.jcc(Cc.b, increment);
		this.#asm.jcc(Cc.a, done);
		this.branchBit(to, 0, false, done);
		this.bind(increment);
		this.#asm.aluImm("add", 32, to, 1);
		this.jump(done);
		this.bind(max);
		this.constant32(to, 255);
		this.jump(done);
		this.bind(zero);
		this.zero(to);
		this.bind(done);
	}

	call(symbol: string): void {
		this.#asm.call(elfSymbol(symbol));
	}

	#outgoingOffset(position: number): number {
		if (this.#shared) {
			// A shared call needs an odd number of words for alignment.
			// Keep both outgoing words below its own return address.
			this.#sharedStackArguments = true;
			return (position - 6) * 8 - 24;
		}
		return (position - 6) * 8;
	}

	passArgument(position: number, from: number): void {
		if (position < ARGUMENTS.length) this.move64(ARGUMENTS[position]!, from);
		else this.store64(from, RSP, this.#outgoingOffset(position));
	}

	#storeConstant64(value: bigint, base: number, offset: number): void {
		const signed = BigInt.asIntN(64, value);
		const low = BigInt.asIntN(32, signed);
		if (signed === low) this.#asm.storeImmAt(64, base, offset, Number(low));
		else {
			this.storeConstant32(Number(low), base, offset);
			this.storeConstant32(Number(signed >> 32n), base, offset + 4);
		}
	}

	passArgumentConstant(position: number, value: bigint): void {
		if (position < ARGUMENTS.length) this.constant64(ARGUMENTS[position]!, value);
		else this.#storeConstant64(value, RSP, this.#outgoingOffset(position));
	}

	replaceIncomingArgument(position: number, value: bigint): void {
		if (position < ARGUMENTS.length) this.constant64(ARGUMENTS[position]!, value);
		else this.#storeConstant64(value, RBP, 16 + (position - 6) * 8);
	}

	storeIncomingArgument(position: number, offset: number): void {
		if (position < ARGUMENTS.length) this.storeFrame(ARGUMENTS[position]!, offset);
		else {
			this.#asm.sseAt("movsd", SCRATCH, RBP, 16 + (position - 6) * 8);
			this.storeFrameDouble(SCRATCH, offset);
		}
	}

	enterFrame(): void {
		this.#asm.push(RBP);
		this.move64(RBP, RSP);
	}

	branchIfFrameFits(limitOffset: number, size: number, fits: number): void {
		this.#asm.leaAt(RAX, RSP, -size);
		this.#asm.aluLoadAt("cmp", 64, RAX, RDI, limitOffset);
		this.#asm.jcc(Cc.ae, fits);
	}

	allocateFrame(size: number): void {
		for (let remaining = size; remaining > 0; remaining -= PAGE) {
			this.#asm.aluImm("sub", 64, RSP, Math.min(remaining, PAGE));
			if (size > PAGE) this.#asm.storeImmAt(64, RSP, 0, 0);
		}
	}

	leaveFrame(): void {
		this.#asm.leave();
		this.#asm.ret();
	}

	branchStackBelow(limitOffset: number, _temp: number, below: number): void {
		this.#asm.aluLoadAt("cmp", 64, RSP, RBX, limitOffset);
		this.#asm.jcc(Cc.b, below);
	}

	callLocal(body: number): void {
		this.#asm.callLocal(body);
	}

	beginShared(): void {
		this.#shared = true;
		this.#sharedStackArguments = false;
	}

	callFromShared(symbol: string): void {
		const bytes = this.#sharedStackArguments ? 24 : 8;
		this.#asm.aluImm("sub", 64, RSP, bytes);
		this.call(symbol);
		this.#asm.aluImm("add", 64, RSP, bytes);
		this.#sharedStackArguments = false;
	}

	returnFromShared(): void {
		this.#asm.ret();
		this.#shared = false;
	}

	leaveSharedWhen(byteOffset: number, value: number, to: number): void {
		const keep = this.label();
		this.#asm.aluImmAt("cmp", 8, RBX, byteOffset, value);
		this.#asm.jcc(Cc.ne, keep);
		this.#asm.aluImm("add", 64, RSP, 8);
		this.jump(to);
		this.bind(keep);
	}

	finish(): ReturnType<Assembler["finish"]> {
		return this.#asm.finish();
	}
}
