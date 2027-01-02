import {
	doubleBits,
	INT32_CLASS,
	OBJECT_LAYOUT_BITS,
	OBJECT_LAYOUT_OFFSET,
	STATIC_CLASS_HIGH,
	STRING_CLASS,
	Value,
	VM_WORDS,
	VM_WORDS_OFFSET,
} from "../abi.ts";
import { divisionMagic, divisionMagic32 } from "../division.ts";
import type {
	DoubleRelation,
	DoubleTest,
	ElementIndex,
	IntegerKind,
	Logical,
	Machine,
	MachineCode,
	Relation,
	RowShape,
	Roles,
	Rounding,
	Shift,
	SwappedKind,
} from "../machine.ts";
import { requireNot } from "../machine.ts";
import {
	Assembler,
	Cc,
	INT3,
	invert,
	RAX,
	RBP,
	RCX,
	RDI,
	RDX,
	RSI,
	RSP,
	R8,
	WORD_SCRATCH,
	R9,
	R10,
	R11,
	R13,
} from "./assembler.ts";
import type { AluOp, Condition, ShiftOp, SseOp, X64Relocation } from "./assembler.ts";

const ARGUMENTS = [RDI, RSI, RDX, RCX, R8, R9] as const;
export const roles: Roles = {
	ARGS: ARGUMENTS,
	RET: RAX,
	ENTRY: [RDX, RCX, R10, R9],
	CELL: R8,
	ROW: R9,
	WORD: WORD_SCRATCH,
	LOADED: R10,
	ELEMENTS: RAX,
	CALLEE: R9,
	T0: RAX,
	T1: RCX,
	T2: RDX,
	DIVIDEND: R8,
	TAG: R11,
	SPARE: R11,
	VM: R13,
	FP: RBP,
	D0: 0,
	D1: 1,
	D2: 2,
	D3: 3,
	D4: 4,
	SLOT_DOUBLE: 12,
	CYCLE_DOUBLE: 13,
};

const { TAG, VM, D3 } = roles;
const SCRATCH = 14;
const OTHER_SCRATCH = 15;
const PAGE = 4096;
const WORDS: ReadonlyMap<bigint, number> = new Map(
	VM_WORDS.map((word, index) => [word, VM_WORDS_OFFSET + index * 8]),
);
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

/** SSE2 and the System V integer calling convention. */
export class X64Machine implements Machine<X64Relocation> {
	readonly #asm = new Assembler();
	#shared = false;
	/**
	 * Where the VM has `value`, or 0. An ALU operation that reads it there is 6 to 10 bytes
	 * shorter than one that first puts it in a register.
	 */
	#wordAt(value: bigint): number {
		return WORDS.get(BigInt.asUintN(64, value)) ?? 0;
	}

	get offset(): number {
		return this.#asm.offset;
	}

	reserveWordScratch(reserved: boolean): void {
		this.#asm.reserveWordScratch(reserved);
	}

	enterCode(inLoop: boolean): void {
		this.#asm.keepsJumpsWhole = inLoop;
	}

	label(): number {
		return this.#asm.label();
	}

	isUsed(label: number): boolean {
		return this.#asm.isUsed(label);
	}

	bind(label: number): void {
		this.#asm.bind(label);
	}

	takeBack(offset: number): boolean {
		return this.#asm.takeBack(offset);
	}

	keepLastBranchSize(): void {
		this.#asm.keepLastBranchSize();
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

	branch64Constant(
		relation: Relation,
		a: number,
		value: bigint,
		temp: number,
		to: number,
	): void {
		const word = this.#wordAt(value);
		if (word !== 0) {
			this.#asm.cmpLoadAt(64, a, VM, word);
			this.#asm.jcc(CONDITIONS[relation], to);
			return;
		}
		const constant = temp === a ? TAG : temp;
		this.constant64(constant, value);
		this.branch64(relation, a, constant, to);
	}

	branchNegation64(a: number, b: number, negation: boolean, to: number): void {
		this.#asm.alu("add", 64, a, b);
		this.#asm.jcc(negation ? Cc.e : Cc.ne, to);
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

	branchNegative64(a: number, to: number): void {
		this.#asm.test(64, a, a);
		this.#asm.jcc(Cc.s, to);
	}

	branchBit(a: number, bit: number, set: boolean, to: number): void {
		if (bit < 32) this.branchTest32(a, 1 << bit, set, to);
		else {
			this.#asm.bt(a, bit);
			this.#asm.jcc(set ? Cc.b : Cc.ae, to);
		}
	}

	branchTest32(a: number, mask: number, any: boolean, to: number): void {
		this.#asm.testImm(a, mask);
		this.#asm.jcc(any ? Cc.ne : Cc.e, to);
	}

	branch32UnlessBelowAnd(
		a: number,
		limit: number,
		b: number,
		imm: number,
		to: number,
	): void {
		this.branch32("hs", a, limit, to);
		this.branch32Immediate("ne", b, imm, to);
	}

	branch32At(
		relation: Relation,
		a: number,
		base: number,
		offset: number,
		_temp: number,
		to: number,
	): void {
		this.#asm.cmpLoadAt(32, a, base, offset);
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	branch64At(
		relation: Relation,
		a: number,
		base: number,
		offset: number,
		_temp: number,
		to: number,
	): void {
		this.#asm.cmpLoadAt(64, a, base, offset);
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	branchUnlessPairAt(
		form: RowShape,
		a: number,
		b: number,
		base: number,
		offset: number,
		ignored: number,
		temp: number,
		to: number,
	): void {
		this.load64(temp, base, offset);
		if (form === "negated") this.#asm.alu("add", 64, temp, a);
		else this.#asm.leaAt(temp, temp, 1, a, 1);
		this.#asm.btr(temp, ignored);
		this.#asm.test(64, temp, temp);
		this.#asm.jcc(Cc.ne, to);
		this.branch64At("ne", b, base, offset + 8, temp, to);
	}

	branchUnlessCounted(
		counted: number,
		index: number,
		set: number,
		clear: number,
		to: number,
	): void {
		this.branch32("ls", counted, index, to);
		const flags = set | clear;
		if (flags === 0) return;
		if ((flags & (flags - 1)) === 0) {
			this.branchBit(counted, 63 - Math.clz32(flags), set === 0, to);
			return;
		}
		this.move64(TAG, counted);
		this.#asm.shift("shr", 64, TAG, 32);
		if (set !== 0) this.#asm.aluImm("xor", 32, TAG, set);
		this.branchTest32(TAG, flags, true, to);
	}

	branchByteAt(base: number, offset: number, nonzero: boolean, to: number): void {
		this.#asm.aluImmAt("cmp", 8, base, offset, 0);
		this.#asm.jcc(nonzero ? Cc.ne : Cc.e, to);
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
		if (to !== from || !this.#asm.isNarrow(to)) this.#asm.mov(32, to, from);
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
		else {
			const word = this.#wordAt(value);
			if (word === 0) this.#asm.movImm(to, value);
			else this.#asm.loadAt(64, to, VM, word);
		}
	}

	moveDouble(to: number, from: number): void {
		if (to !== from) this.#asm.sse("movapd", to, from);
	}

	constantDouble(to: number, value: number): void {
		if (Object.is(value, 0)) this.#asm.sse("xorpd", to, to);
		else {
			this.constant64(TAG, doubleBits(value));
			this.#bitsToDouble(to, TAG);
		}
	}

	#bitsToDouble(to: number, from: number): void {
		this.#asm.movqToXmm(to, from);
	}

	doubleToBits(to: number, from: number): void {
		this.#asm.movqFromXmm(to, from);
	}

	bitsToDouble(to: number, from: number): void {
		this.#asm.movqToXmm(to, from);
	}

	singleBitsToDouble(to: number, from: number): void {
		this.#asm.movqToXmm(to, from);
		this.#asm.sse("cvtss2sd", to, to);
	}

	doubleToSingleBits(to: number, from: number): void {
		this.#asm.sse("cvtsd2ss", D3, from);
		this.#asm.movqFromXmm(to, D3);
		// The conversion leaves the upper half of the register as it was.
		this.move32(to, to);
	}

	swapBytes(kind: SwappedKind, to: number, from: number): void {
		const width = kind === "i64" ? 64 : 32;
		if (to !== from) this.#asm.mov(width, to, from);
		this.#asm.bswap(width, to);
		if (kind === "i16") this.#asm.shift("sar", 32, to, 16);
		else if (kind === "u16") this.#asm.shift("shr", 32, to, 16);
	}

	symbolAddress(to: number, symbol: string): void {
		this.#asm.leaSymbol(to, symbol, 0);
	}

	addressFromVm(to: number, symbol: string, offset: number): void {
		this.#asm.loadSymbolSigned32(to, symbol, offset);
		this.add64(to, to, VM);
	}

	load8(to: number, base: number, offset: number): void {
		this.#asm.loadNarrowAt(1, false, to, base, offset);
	}

	branchUnlessLayout(
		object: number,
		{ number, count }: { number: string; count: string },
		to: number,
	): void {
		this.load16(TAG, object, OBJECT_LAYOUT_OFFSET);
		this.#asm.aluSymbol("sub", TAG, number);
		this.#asm.aluSymbol("cmp", TAG, count);
		this.#asm.jcc(Cc.ae, to);
	}

	branchIfOnlyState({ count }: { count: string }, to: number): void {
		// What a lower number left is a whole turn below it, which is past any count.
		this.#asm.aluImm("and", 32, TAG, (1 << OBJECT_LAYOUT_BITS) - 1);
		this.#asm.aluSymbol("cmp", TAG, count);
		this.#asm.jcc(Cc.b, to);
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

	loadPair64(a: number, b: number, base: number, offset: number): void {
		const last = a === base ? a : b;
		if (last === a) this.load64(b, base, offset + 8);
		this.load64(a, base, offset);
		if (last === b) this.load64(b, base, offset + 8);
	}

	loadPair32(a: number, b: number, base: number, offset: number): void {
		this.load32(a, base, offset);
		this.load32(b, base, offset + 4);
	}

	store32(from: number, base: number, offset: number): void {
		this.#asm.storeAt(32, base, offset, from);
	}

	store64(from: number, base: number, offset: number): void {
		this.#asm.storeAt(64, base, offset, from);
	}

	loadDouble(to: number, base: number, offset: number): void {
		this.#asm.sseAt("movsd", to, base, offset);
	}

	storeDouble(from: number, base: number, offset: number): void {
		this.#asm.storeFloatAt(8, base, offset, from);
	}

	storePair64(a: number, b: number, base: number, offset: number): void {
		this.store64(a, base, offset);
		this.store64(b, base, offset + 8);
	}

	storeZeroPair64(base: number, offset: number): void {
		this.storeZero64(base, offset);
		this.storeZero64(base, offset + 8);
	}

	clearPairs(from: number, end: number): void {
		const done = this.label();
		const more = this.label();
		this.branch64("hs", from, end, this.near(done));
		this.bind(more);
		this.storeZeroPair64(from, 0);
		this.add64Immediate(from, from, 16);
		this.branch64("lo", from, end, this.near(more));
		this.bind(done);
	}

	storeZero64(base: number, offset: number): void {
		this.#asm.storeImmAt(64, base, offset, 0);
	}

	storeConstant32(value: number, base: number, offset: number): void {
		this.#asm.storeImmAt(32, base, offset, value);
	}

	loadFar64(to: number, base: number, offset: number): void {
		this.load64(to, base, offset);
	}

	storeRelease64(from: number, base: number, offset: number): void {
		// x86 orders ordinary stores with earlier stores.
		this.store64(from, base, offset);
	}

	/**
	 * An address takes a whole register as its index, so one that may have an upper half goes
	 * to TAG without it. The other registers of the access are `used` after that.
	 */
	#index(index: number, ...used: ReadonlyArray<number>): number {
		if (this.#asm.isNarrow(index)) return index;
		requireNot(TAG, ...used);
		this.move32(TAG, index);
		return TAG;
	}

	/** The displacement and the register that reach an element of `bytes` from its base. */
	#element(
		index: ElementIndex,
		bytes: number,
		...used: ReadonlyArray<number>
	): readonly [number, number | undefined] {
		return typeof index === "number"
			? [0, this.#index(index, ...used)]
			: [index.fixed * bytes, undefined];
	}

	loadIndexed64(
		to: number,
		base: number,
		index: ElementIndex,
		zeroExtendedIndex?: true,
	): void {
		if (zeroExtendedIndex && typeof index === "number")
			this.#asm.loadAt(64, to, base, 0, index, 8);
		else this.#asm.loadAt(64, to, base, ...this.#element(index, 8, base), 8);
	}

	storeIndexed64(
		from: number,
		base: number,
		index: ElementIndex,
		zeroExtendedIndex?: true,
	): void {
		const [offset, reg] =
			zeroExtendedIndex && typeof index === "number"
				? [0, index]
				: this.#element(index, 8, from, base);
		this.#asm.storeAt(64, base, offset, from, reg, 8);
	}

	loadInteger(kind: IntegerKind, to: number, base: number, index: ElementIndex): void {
		const bytes = kind === "i32" ? 4 : kind === "i8" || kind === "u8" ? 1 : 2;
		const [offset, reg] = this.#element(index, bytes, base);
		if (bytes === 4) this.#asm.loadAt(32, to, base, offset, reg, 4);
		else {
			const signed = kind === "i8" || kind === "i16";
			this.#asm.loadNarrowAt(bytes, signed, to, base, offset, reg);
		}
	}

	storeInteger(bytes: 1 | 2 | 4, from: number, base: number, index: ElementIndex): void {
		const width = bytes === 1 ? 8 : bytes === 2 ? 16 : 32;
		const [offset, reg] = this.#element(index, bytes, from, base);
		this.#asm.storeAt(width, base, offset, from, reg, bytes);
	}

	loadFloat(bytes: 2 | 4 | 8, to: number, base: number, index: ElementIndex): void {
		if (bytes === 2) throw new RangeError("x64 does not support inline Float16");
		const op = bytes === 4 ? "cvtss2sd" : "movsd";
		this.#asm.sseAt(op, to, base, ...this.#element(index, bytes, base), bytes);
	}

	storeFloat(bytes: 2 | 4 | 8, from: number, base: number, index: ElementIndex): void {
		if (bytes === 2) throw new RangeError("x64 does not support inline Float16");
		if (bytes === 4) this.#asm.sse("cvtsd2ss", D3, from);
		const value = bytes === 4 ? D3 : from;
		const [offset, reg] = this.#element(index, bytes, base);
		this.#asm.storeFloatAt(bytes, base, offset, value, reg);
	}

	/** The lowest word is the return address in a shared body. */
	#frameOffset(offset: number): number {
		return this.#shared ? offset + 8 : offset;
	}

	loadFrame32(to: number, offset: number): void {
		this.load32(to, RSP, this.#frameOffset(offset));
	}

	loadFrame(to: number, offset: number): void {
		this.load64(to, RSP, this.#frameOffset(offset));
	}

	onFrameStore?: (offset: number) => void;

	storeFrame(from: number, offset: number): void {
		this.onFrameStore?.(offset);
		this.store64(from, RSP, this.#frameOffset(offset));
	}

	storeFrameZero(offset: number): void {
		this.onFrameStore?.(offset);
		this.#asm.storeImmAt(64, RSP, this.#frameOffset(offset), 0);
	}

	saveRegisters(registers: ReadonlyArray<number>, offset: number): void {
		for (const [at, register] of registers.entries())
			this.storeFrame(register, offset + at * 8);
	}

	restoreRegisters(registers: ReadonlyArray<number>, offset: number): void {
		for (const [at, register] of registers.entries())
			this.loadFrame(register, offset + at * 8);
	}

	loadFrameDouble(to: number, offset: number): void {
		this.#asm.sseAt("movsd", to, RSP, this.#frameOffset(offset));
	}

	storeFrameDouble(from: number, offset: number): void {
		this.onFrameStore?.(offset);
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
		this.#subtract(64, to, a, b);
	}

	/** Leaves the flags of the subtraction, unless `to` is `b` alone. */
	#subtract(bits: 32 | 64, to: number, a: number, b: number): void {
		if (to === b && to !== a) {
			this.#asm.unary("neg", bits, to);
			this.#asm.alu("add", bits, to, a);
			return;
		}
		if (to !== a) this.#asm.mov(bits, to, a);
		this.#asm.alu("sub", bits, to, b);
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
			const reg = to === a ? TAG : to;
			this.move64(reg, b);
			this.#asm.shift("shl", 64, reg, shift);
			this.add64(to, a, reg);
		}
	}

	add64Index(to: number, a: number, b: number, shift = 0): void {
		if (this.#asm.isNarrow(b)) {
			this.add64Shifted(to, a, b, shift);
			return;
		}
		const reg = to === a ? TAG : to;
		this.move32(reg, b);
		this.add64Shifted(to, a, reg, shift);
	}

	arithmeticExtended64(
		op: "add" | "sub",
		to: number,
		a: number,
		b: number,
		signed: boolean,
	): void {
		const reg = to === a || op === "sub" ? TAG : to;
		if (signed) this.signExtend64(reg, b);
		else this.move32(reg, b);
		if (op === "add") this.add64(to, a, reg);
		else this.sub64(to, a, reg);
	}

	takeLowestBit64(index: number, bits: number): void {
		this.#asm.tzcnt(64, index, bits);
		this.#asm.leaAt(TAG, bits, -1);
		this.#asm.alu("and", 64, bits, TAG);
	}

	leadingZeros32(to: number, from: number): void {
		// The highest bit of 2x + 1 is one place above that of x, and there for 0 too.
		this.move32(to, from);
		this.#asm.leaAt(to, to, 1, to, 1);
		this.#asm.bsr(64, to, to);
		this.#asm.unary("neg", 32, to);
		this.#asm.aluImm("add", 32, to, 32);
	}

	multiply64(to: number, a: number, b: number): void {
		if (to === b) b = a;
		else this.move64(to, a);
		this.#asm.imul(64, to, b);
	}

	multiplyAdd64(to: number, a: number, b: number, c: number): void {
		this.move64(TAG, b);
		this.#asm.imul(64, TAG, c);
		this.add64(to, a, TAG);
	}

	signExtend64(to: number, from: number): void {
		this.#asm.movsxd(to, from);
	}

	shiftRight64(to: number, a: number, by: number): void {
		this.move64(to, a);
		if (by !== 0) this.#asm.shift("shr", 64, to, by);
	}

	bits64(to: number, a: number, from: number, count: number): void {
		this.shiftRight64(to, a, from);
		this.lowBits32(to, to, count);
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

	and64Immediate(to: number, a: number, mask: number): void {
		this.move64(to, a);
		this.#asm.aluImm("and", 64, to, mask);
	}

	and64Constant(to: number, a: number, mask: bigint): void {
		const word = this.#wordAt(mask);
		const lead = Math.clz32(Number(mask >> 32n));
		if (word !== 0) {
			this.move64(to, a);
			this.#asm.aluLoadAt("and", 64, to, VM, word);
		} else if (lead === 0) {
			// One clear bit in the upper half, or as many as leave no shorter way.
			if (to === a) throw new Error("a mask from the highest bit needs a register");
			this.#asm.movImm(to, mask);
			this.#asm.alu("and", 64, to, a);
		} else {
			this.move64(to, a);
			this.#asm.shift("shl", 64, to, lead);
			this.#asm.shift("shr", 64, to, lead);
		}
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

	logical32Immediate(op: Logical, to: number, a: number, bits: number): boolean {
		if (to !== a) this.move32(to, a);
		this.#asm.aluImm(op, 32, to, bits);
		return true;
	}

	logicalShifted32(
		op: Logical,
		to: number,
		a: number,
		b: number,
		kind: Shift,
		by: number,
	): void {
		this.move32(TAG, b);
		this.#asm.shift(SHIFT_OPS[kind], 32, TAG, by);
		this.#commute32(op, to, a, TAG);
	}

	extractBits32(to: number, a: number, from: number, bits: number): void {
		if (to !== a) this.move32(to, a);
		if (from > 0) this.#asm.shift("shr", 32, to, from);
		if (from + bits < 32) this.#asm.aluImm("and", 32, to, (2 ** bits - 1) | 0);
	}

	placeBits32(to: number, a: number, from: number, bits: number, above: number): void {
		this.extractBits32(to, a, from, bits);
		this.logical32Immediate("or", to, to, above);
	}

	xorRotated64(to: number, a: number, b: number, by: number): void {
		this.move64(TAG, b);
		this.#asm.shift("ror", 64, TAG, by);
		if (to !== a) this.move64(to, a);
		this.#asm.alu("xor", 64, to, TAG);
	}

	xor64(to: number, a: number, b: number): void {
		if (to !== a) this.move64(to, a);
		this.#asm.alu("xor", 64, to, b);
	}

	not32(to: number, a: number): void {
		if (to !== a) this.move32(to, a);
		this.#asm.unary("not", 32, to);
	}

	lowBits32(to: number, a: number, bits: number): void {
		if (bits === 0) this.zero(to);
		else {
			if (to !== a || bits === 32) this.move32(to, a);
			if (bits < 32) this.#asm.aluImm("and", 32, to, (2 ** bits - 1) | 0);
		}
	}

	shift32(kind: Shift, to: number, a: number, by: number): void {
		const reg = to === RCX ? TAG : to;
		if (by !== RCX) this.move32(RCX, by);
		// A shift by zero leaves the upper half of its destination as it is, and the move clears it.
		this.move32(reg, a);
		this.#asm.shiftCl(SHIFT_OPS[kind], 32, reg);
		if (reg !== to) this.move32(to, reg);
	}

	shift32Immediate(kind: Shift, to: number, a: number, by: number): void {
		if (to !== a) this.move32(to, a);
		this.#asm.shift(SHIFT_OPS[kind], 32, to, by);
	}

	rotateRight32(to: number, high: number, low: number, by: number): void {
		const reg = to === high && high !== low ? TAG : to;
		if (reg !== low) this.move32(reg, low);
		if (high === low) this.#asm.shift("ror", 32, reg, by);
		else this.#asm.shrd(reg, high, by);
		if (reg !== to) this.move32(to, reg);
	}

	add32(to: number, a: number, b: number, overflow?: number): void {
		this.#commute32("add", to, a, b);
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	sub32(to: number, a: number, b: number, overflow?: number): void {
		this.#subtract(32, to, a, b);
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	multiply32(to: number, a: number, b: number, overflow?: number): void {
		this.#commute32("imul", to, a, b);
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	multiply32Immediate(to: number, a: number, imm: number, overflow?: number): void {
		if (imm === 0) this.zero(to);
		else if (imm === 1) this.move32(to, a);
		else if (imm === -1) this.negate32(to, a, overflow);
		else {
			this.#asm.imulImm(32, to, a, imm);
			if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
		}
	}

	negate32(to: number, a: number, overflow?: number): void {
		if (to !== a) this.move32(to, a);
		this.#asm.unary("neg", 32, to);
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	negate64(to: number, a: number): void {
		if (to !== a) this.move64(to, a);
		this.#asm.unary("neg", 64, to);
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

	/** IDIV divides RDX:RAX, and traps where the quotient of the lowest integer by -1 doesn't fit. */
	#remainder(bits: 32 | 64, to: number, a: number, b: number): void {
		const minusOne = this.label();
		const done = this.label();
		this.#asm.aluImm("cmp", bits, b, -1);
		this.#asm.jcc(Cc.e, minusOne);
		if (a !== RAX) this.#asm.mov(bits, RAX, a);
		if (bits === 32) this.#asm.cdq();
		else this.#asm.cqo();
		this.#asm.unary("idiv", bits, b);
		this.#asm.mov(bits, to, RDX);
		this.jump(done);
		this.bind(minusOne);
		this.zero(to);
		this.bind(done);
	}

	remainder32(to: number, a: number, b: number): void {
		this.#remainder(32, to, a, b);
	}

	// Multiplication by an inverse takes about twice the instructions of IDIV and a fraction of
	// its time.
	remainder32Constant(to: number, a: number, divisor: number, signed: boolean): void {
		const bits = Math.log2(divisor);
		if (divisor === 1) this.zero(to);
		else if (Number.isInteger(bits) && !signed) this.lowBits32(to, a, bits);
		else if (Number.isInteger(bits)) {
			// Adding divisor - 1 to a negative dividend before the mask, and taking it off
			// after, leaves its own sign.
			this.move32(RAX, a);
			this.#asm.cdq();
			this.#asm.shift("shr", 32, RDX, 32 - bits);
			this.#asm.alu("add", 32, RAX, RDX);
			this.#asm.aluImm("and", 32, RAX, divisor - 1);
			this.#asm.alu("sub", 32, RAX, RDX);
			this.move32(to, RAX);
		} else {
			const { multiplier, shift } = divisionMagic32(divisor);
			if (signed) this.#asm.movsxd(RAX, a);
			else this.move32(RAX, a);
			this.constant32(RCX, multiplier);
			this.#asm.imul(64, RCX, RAX);
			this.#asm.shift("sar", 64, RCX, shift);
			if (signed) {
				this.move32(RDX, RAX);
				this.#asm.shift("shr", 32, RDX, 31);
				this.#asm.alu("add", 32, RCX, RDX);
			}
			this.#asm.imulImm(32, RCX, RCX, divisor);
			this.#asm.alu("sub", 32, RAX, RCX);
			this.move32(to, RAX);
		}
	}

	remainder64(to: number, a: number, b: number): void {
		this.#remainder(64, to, a, b);
	}

	remainder64Constant(to: number, a: number, divisor: bigint): void {
		if (divisor === 1n) {
			this.zero(to);
			return;
		}
		const { multiplier, shift } = divisionMagic(divisor);
		this.move64(RCX, a);
		this.constant64(RAX, multiplier);
		this.#asm.unary("imul", 64, RCX);
		if (multiplier >= 1n << 63n) this.#asm.alu("add", 64, RDX, RCX);
		if (shift > 0) this.#asm.shift("sar", 64, RDX, shift);
		this.move64(RAX, RCX);
		this.#asm.shift("shr", 64, RAX, 63);
		this.#asm.alu("add", 64, RDX, RAX);
		if (divisor < 1n << 31n) this.#asm.imulImm(64, RDX, RDX, Number(divisor));
		else {
			this.constant64(RAX, divisor);
			this.#asm.imul(64, RDX, RAX);
		}
		this.#asm.alu("sub", 64, RCX, RDX);
		this.move64(to, RCX);
	}

	#select(to: number, cond: Condition, yes: number, no: number): void {
		if (yes === no) this.move64(to, yes);
		else if (to === yes) this.#asm.cmov(invert(cond), 64, to, no);
		else {
			this.move64(to, no);
			this.#asm.cmov(cond, 64, to, yes);
		}
	}

	arithmeticFrame(
		op: "add" | "sub",
		bits: 32 | 64,
		to: number,
		a: number,
		offset: number,
		overflow?: number,
	): void {
		if (to !== a) this.#asm.mov(bits, to, a);
		this.#asm.aluLoadAt(op, bits, to, RSP, this.#frameOffset(offset));
		if (overflow !== undefined) this.#asm.jcc(Cc.o, overflow);
	}

	branchFrame(
		relation: Relation,
		bits: 32 | 64,
		a: number,
		offset: number,
		to: number,
	): void {
		this.#asm.aluLoadAt("cmp", bits, a, RSP, this.#frameOffset(offset));
		this.#asm.jcc(CONDITIONS[relation], to);
	}

	booleanFrame(
		to: number,
		relation: Relation,
		bits: 32 | 64,
		a: number,
		offset: number,
	): void {
		this.#asm.aluLoadAt("cmp", bits, a, RSP, this.#frameOffset(offset));
		this.#boolean(to, CONDITIONS[relation]);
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

	flag32(to: number, relation: Relation, a: number, b: number): void {
		this.#asm.alu("cmp", 32, a, b);
		this.#flag(to, CONDITIONS[relation]);
	}

	flag32Immediate(to: number, relation: Relation, a: number, imm: number): void {
		this.#compareImmediate(32, a, imm);
		this.#flag(to, CONDITIONS[relation]);
	}

	/** `to` may have been compared, so it is only cleared now, by what leaves the flags alone. */
	#flag(to: number, cond: Condition): void {
		this.#asm.movImm(to, 0n);
		this.#asm.setcc(cond, to);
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
		this.#asm.shift("sar", 64, TAG, 48);
		this.branchOtherClass(valueClass, is, to);
	}

	branchOtherClass(valueClass: number, is: boolean, to: number): void {
		this.branch32Immediate(is ? "eq" : "ne", TAG, valueClass, to);
	}

	takeClass(to: number, a: number, valueClass: number, other: number): void {
		this.branchClass(a, valueClass, false, other);
		this.payload(to, a);
	}

	takeStringAt(to: number, a: number, index: number, other: number): void {
		this.branchInt32(index, false, other);
		this.takeClass(to, a, STRING_CLASS, other);
	}

	branchMissedClass(_missed: number, valueClass: number, is: boolean, to: number): void {
		this.branchOtherClass(valueClass, is, to);
	}

	branchInt32(a: number, is: boolean, to: number): void {
		this.branchClass(a, INT32_CLASS, is, to);
	}

	branchUnlessNumber(a: number, to: number): void {
		this.branch64Constant("hs", a, BigInt(STATIC_CLASS_HIGH) << 48n, TAG, to);
	}

	branchUnlessIndex(a: number, to: number): void {
		this.move64(TAG, a);
		this.#asm.shift("sar", 64, TAG, 31);
		this.branch64Immediate("ne", TAG, INDEX_TAG, to);
	}

	boxInt32(to: number, from: number): void {
		this.move32(to, from);
		this.tagInt32(to);
	}

	tagInt32(to: number, from = to): void {
		this.move64(to, from);
		const word = this.#wordAt(Value.int32Tag);
		if (word !== 0) this.#asm.aluLoadAt("or", 64, to, VM, word);
		else if (to === TAG) {
			// SPARE aliases TAG. Rotate the empty tag field into reach of an immediate OR.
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
		this.#integerToDouble(SCRATCH, 32, TAG);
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

	unbox(
		to: number,
		from: number,
		notNumber?: number,
		deferDouble?: (emit: () => void) => void,
	): void {
		const double = this.label();
		const done = this.label();
		this.move64(TAG, from);
		this.#asm.shift("sar", 64, TAG, 48);
		this.branch64Immediate("ne", TAG, INT32_CLASS, double);
		this.int32ToDouble(to, from);
		const readDouble = () => {
			this.bind(double);
			// Signed extraction lets the compare use an imm8. Unsigned above means another tag.
			if (notNumber !== undefined) this.#asm.jcc(Cc.a, notNumber);
			this.#bitsToDouble(to, from);
		};
		if (deferDouble !== undefined) {
			this.bind(done);
			deferDouble(() => {
				readDouble();
				this.jump(done);
			});
		} else {
			this.jump(done);
			readDouble();
			this.bind(done);
		}
	}

	payload(to: number, from: number): void {
		const word = this.#wordAt(Value.payload);
		if (word !== 0) {
			this.move64(to, from);
			this.#asm.aluLoadAt("and", 64, to, VM, word);
			return;
		}
		if (to !== from) {
			this.#asm.movImm(to, Value.payload);
			this.#asm.alu("and", 64, to, from);
			return;
		}
		this.#asm.shift("shl", 64, to, 16);
		this.#asm.shift("shr", 64, to, 16);
	}

	boxPointer(to: number, from: number, least: bigint): void {
		this.constant64(TAG, least);
		this.add64(to, from, TAG);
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
		this.constant64(to, Value.false);
		// The low byte differs only in the true value's bottom bit.
		this.#asm.setcc(cond, to);
		this.#asm.aluImm("or", 8, to, Number(Value.false & 0xffn));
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

	roundToSingle(to: number, from: number): void {
		this.#asm.sse("cvtsd2ss", to, from);
		this.#asm.sse("cvtss2sd", to, to);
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
		this.#integerToDouble(SCRATCH, 64, TAG);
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
			this.#integerToDouble(SCRATCH, 64, TAG);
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

	/**
	 * The conversion leaves the upper half of its register alone, so on its own it waits for
	 * whatever computed that last, such as the conversion before it.
	 */
	#integerToDouble(to: number, width: 32 | 64, from: number): void {
		this.#asm.sse("xorps", to, to);
		this.#asm.cvtsi2sd(to, width, from);
	}

	int32ToDouble(to: number, from: number): void {
		this.#integerToDouble(to, 32, from);
	}

	uint32ToDouble(to: number, from: number): void {
		this.move32(TAG, from);
		this.int64ToDouble(to, TAG);
	}

	int64ToDouble(to: number, from: number): void {
		this.#integerToDouble(to, 64, from);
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
		this.#integerToDouble(SCRATCH, 64, to);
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

	call(symbol: string, returnsTo?: number, entryOffset?: number): void {
		this.#asm.call(symbol, entryOffset);
		if (returnsTo !== undefined) this.bind(returnsTo);
	}

	callFromEntry(symbol: string): void {
		this.call(symbol);
	}

	callRegister(to: number, returnsTo?: number): void {
		this.#asm.callRegister(to);
		if (returnsTo !== undefined) this.bind(returnsTo);
	}

	labelOffset(label: number): number {
		return this.#asm.labelOffset(label);
	}

	continueAt(symbol: string): void {
		this.#asm.jmpSymbol(symbol);
	}

	continueAtLikeSite(symbol: string): void {
		this.enterFrame();
		// Twice what the argument takes, as the stack is aligned at a call.
		this.#asm.aluImm("sub", 64, RSP, 16);
		this.call(symbol);
		this.#asm.leave();
		this.#asm.ret();
	}

	continueAtRegister(to: number): void {
		this.#asm.jmpRegister(to);
	}

	#outgoingOffset(position: number): number {
		return this.#frameOffset((position - 6) * 8);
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
		this.#asm.cmpLoadAt(64, RAX, VM, limitOffset);
		this.#asm.jcc(Cc.ae, fits);
	}

	allocateFrame(size: number): number {
		for (let remaining = size; remaining > 0; remaining -= PAGE) {
			this.#asm.aluImm("sub", 64, RSP, Math.min(remaining, PAGE));
			if (size > PAGE) this.#asm.storeImmAt(64, RSP, 0, 0);
		}
		return 0;
	}

	leaveFrame(): void {
		this.#asm.leave();
		this.#asm.ret();
	}

	branchStackBelow(limitOffset: number, below: number): void {
		this.#asm.cmpLoadAt(64, RSP, VM, limitOffset);
		this.#asm.jcc(Cc.b, below);
	}

	branchFrameAtOrAbove(limitOffset: number, reached: number): void {
		this.#asm.cmpLoadAt(64, RBP, VM, limitOffset);
		this.#asm.jcc(Cc.ae, reached);
	}

	callLocal(body: number, returnsTo?: number): void {
		this.#asm.callLocal(body);
		if (returnsTo !== undefined) this.bind(returnsTo);
	}

	beginShared(): void {
		this.#shared = true;
	}

	callFromShared(symbol: string): void {
		this.enterFrame();
		this.call(symbol);
		// The call left the stack where the frame pointer is.
		this.#asm.leave();
	}

	returnFromShared(): void {
		this.#asm.ret();
		this.#shared = false;
	}

	leaveShared(to: number): void {
		this.#asm.aluImm("add", 64, RSP, 8);
		this.jump(to);
		this.#shared = false;
	}

	leaveSharedUnlessZero(byteOffset: number, to: number): void {
		const keep = this.label();
		this.branchByteAt(VM, byteOffset, false, keep);
		this.#asm.aluImm("add", 64, RSP, 8);
		this.jump(to);
		this.bind(keep);
	}

	/**
	 * The position table that follows holds 32-bit numbers, so INT3 aligns the code's end,
	 * unless the code `continues` in what is behind it.
	 */
	finish(continues = false): MachineCode<X64Relocation> {
		const { code, relocations } = this.#asm.finish();
		if (continues) return { code, relocations };
		const padded = new Uint8Array(Math.ceil(code.length / 8) * 8).fill(INT3);
		padded.set(code);
		return { code: padded, relocations };
	}
}
