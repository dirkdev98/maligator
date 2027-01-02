import {
	doubleBits,
	INT32_CLASS,
	OBJECT_LAYOUT_BITS,
	OBJECT_LAYOUT_OFFSET,
	STATIC_CLASS_HIGH,
	Value,
	VM_ADDRESS_LOW,
	VM_WORDS,
	VM_WORDS_OFFSET,
} from "../abi.ts";
import { divisionMagic } from "../division.ts";
import type {
	Double,
	DoubleRelation,
	DoubleTest,
	ElementIndex,
	General,
	IntegerKind,
	Label,
	Logical,
	Machine,
	Relation,
	RowShape,
	Roles,
	Rounding,
	Shift,
	SwappedKind,
} from "../machine.ts";
import { Reach, requireNot } from "../machine.ts";
import {
	add,
	and,
	clz,
	clzW,
	rbit,
	addImm,
	addImmHigh,
	addLsl,
	addLsr,
	addsImm,
	addsW,
	addsWImm,
	addUxtw,
	andImm,
	andW,
	arithmeticExtended,
	andWLowBits,
	asr,
	asrvW,
	asrW,
	Assembler,
	ccmpEq,
	ccmpWEq,
	ccmpWLoImm,
	eorImm,
	eorLsl,
	blr,
	br,
	cmn,
	cmnImm,
	cmp,
	cmpImm,
	cmpLsl,
	constantLength,
	cmpSp,
	cmpSxtw,
	cmpW,
	cmpWImm,
	Cond,
	bfxilW,
	csel,
	cset,
	csnegW,
	eon,
	eorRotated,
	eorW,
	extrW,
	fabs,
	fadd,
	fcmp,
	fcmpZero,
	fcsel,
	fcvtDFromH,
	fcvtDFromS,
	fcvtHFromD,
	fcvtnuW,
	fcvtSFromD,
	fcvtzsW,
	fcvtzsX,
	fdiv,
	fjcvtzs,
	fmax,
	fmin,
	fmovD,
	fmovFromX,
	fmovSFromW,
	fmovImm,
	fmovImmediate,
	fmovToX,
	fmovWFromS,
	fmul,
	fneg,
	FP,
	frintm,
	frintp,
	frintz,
	fsqrt,
	fsub,
	ldp,
	ldpW,
	ldpPost,
	ldrPost,
	ldr,
	ldrb,
	ldrD,
	ldrFloatIndexed,
	ldrh,
	ldrIndexed,
	ldrIntIndexed,
	ldrW,
	ldur,
	LR,
	logicalShiftedW,
	logicalWImm,
	lslvW,
	lslW,
	lsr,
	ubfx,
	lsrvW,
	lsrW,
	mov,
	movk,
	movSp,
	movW,
	movz,
	msub,
	madd,
	mul,
	msubW,
	mvnW,
	negsW,
	orrImm,
	orrLsl,
	orrLsr,
	orrW,
	RET as RETURN,
	scvtfW,
	scvtfX,
	sdiv,
	sdivW,
	smulh,
	smull,
	SP,
	stlr,
	stp,
	stpPost,
	stpPre,
	strPre,
	str,
	strD,
	strFloatIndexed,
	strIndexed,
	strIntIndexed,
	strW,
	stur,
	sturW,
	sub,
	subAsr,
	subImm,
	subImmHigh,
	subsW,
	subsWImm,
	sxthW,
	sxtw,
	rev,
	rev16W,
	revW,
	tstByte,
	tstImm,
	tstWImm,
	ucvtfW,
	ZR,
	ubfxW,
} from "./assembler.ts";
import type { Condition, Relocation } from "./assembler.ts";

/**
 * AAPCS64 passes the first eight arguments in x0 to x7, which leaves the roles of a
 * property hit there too: the call on its miss path sets them up anew.
 */
export const roles: Roles = {
	ARGS: [0, 1, 2, 3, 4, 5],
	RET: 0,
	ENTRY: [2, 3, 6, 5],
	CELL: 4,
	ROW: 5,
	WORD: 6,
	LOADED: 7,
	ELEMENTS: 6,
	CALLEE: 5,
	T0: 9,
	T1: 10,
	T2: 11,
	DIVIDEND: 9,
	TAG: 16,
	HELD: 1,
	SPARE: 17,
	VM: 20,
	FP,
	D0: 0,
	D1: 1,
	D2: 2,
	D3: 3,
	D4: 4,
	SLOT_DOUBLE: 28,
	CYCLE_DOUBLE: 29,
};
const { T0, T1, T2, TAG, VM, D0, D1, D3, D4 } = roles;
/** Where the VM has the constants that take more than one instruction to make. */
const WORDS: ReadonlyMap<bigint, number> = new Map(
	VM_WORDS.map((word, index) => [word, VM_WORDS_OFFSET + index * 8] as const).filter(
		([word]) => constantLength(word) > 1,
	),
);

/** Frame addressing out of direct reach; the verifier tracks it as a frame base. */
const SCRATCH = 17;
const UNBOX_DOUBLE = 30;
const BOX_DOUBLE = 31;

/** Largest offset the scaled 8-byte forms encode. */
export const DIRECT_OFFSET = 4095 * 8;
const PROBE_STEP = 4096;
/** Largest offset that a pair of 8-byte registers encodes. */
const PAIR_OFFSET = 63 * 8;
/** What the VM's register is when a compare shifts it by 32 bits. */
const LEAST_OBJECT = BigInt(VM_ADDRESS_LOW) << 32n;
/** What it is when an addition shifts it by one more. */
const LEAST_STRING = BigInt.asUintN(64, LEAST_OBJECT << 1n);
/** The shift that leaves the bits of the VM's address in the low half of an int32. */
const INT32_SHIFT = 34;
/** Set in a label from `near`. */
const NEAR = 2 ** 30;

const CONDITIONS: Readonly<Record<Relation, Condition>> = {
	eq: Cond.EQ,
	ne: Cond.NE,
	lt: Cond.LT,
	le: Cond.LE,
	gt: Cond.GT,
	ge: Cond.GE,
	lo: Cond.LO,
	ls: Cond.LS,
	hi: Cond.HI,
	hs: Cond.HS,
};

/** FCMP conditions that are false when either operand is NaN, except NE. */
const DOUBLE_CONDITIONS: Readonly<Record<DoubleRelation, Condition>> = {
	eq: Cond.EQ,
	ne: Cond.NE,
	lt: Cond.MI,
	le: Cond.LS,
	gt: Cond.GT,
	ge: Cond.GE,
};

/** The condition that holds exactly when `cond` does not, NaN included. */
function invert(cond: Condition): Condition {
	return (cond ^ 1) as Condition;
}

function doubleCondition({ relation, negated }: DoubleTest): Condition {
	const cond = DOUBLE_CONDITIONS[relation];
	return negated ? invert(cond) : cond;
}

function isScaled(offset: number, bytes: number): boolean {
	return offset >= 0 && offset % bytes === 0;
}

/** A64 code for one function. */
export class Arm64Machine extends Assembler implements Machine<Relocation> {
	/** Restores the registers which allocated the frame, and brings SP back to FP. */
	#popFrame = 0;
	/** Whether conditional branches take the form that reaches any label. */
	readonly #far: boolean;
	/** Whether a branch on one bit takes the form that reaches 32 KiB. */
	readonly #short: boolean;
	readonly #fjcvtzs: boolean;

	constructor(reach: Reach, fjcvtzs: boolean) {
		super();
		this.#far = reach === Reach.any;
		this.#short = reach === Reach.short;
		this.#fjcvtzs = fjcvtzs;
	}

	get isFar(): boolean {
		return this.#far;
	}

	near(label: Label): Label {
		return label + NEAR;
	}

	jump(label: Label): void {
		this.b(label >= NEAR ? label - NEAR : label);
	}

	#branchOn(cond: Condition, to: Label): void {
		if (to >= NEAR) this.bcond(cond, to - NEAR);
		else if (this.#far) this.bcondFar(cond, to);
		else this.bcond(cond, to);
	}

	branch32(relation: Relation, a: General, b: General, to: Label): void {
		this.emit(cmpW(a, b));
		this.#branchOn(CONDITIONS[relation], to);
	}

	branch64(relation: Relation, a: General, b: General, to: Label): void {
		this.emit(cmp(a, b));
		this.#branchOn(CONDITIONS[relation], to);
	}

	branch32UnlessBelowAnd(
		a: General,
		limit: General,
		b: General,
		imm: number,
		to: Label,
	): void {
		this.emit(cmpW(a, limit));
		this.emit(ccmpWLoImm(b, imm));
		this.#branchOn(Cond.NE, to);
	}

	#compare32Immediate(a: General, imm: number): void {
		this.emit(imm < 0 ? addsWImm(ZR, a, -imm) : cmpWImm(a, imm));
	}

	#compare64Immediate(a: General, imm: number): void {
		this.emit(imm < 0 ? cmnImm(a, -imm) : cmpImm(a, imm));
	}

	/** The branch on how `a` compares to zero, when that takes no compare. */
	#branchOnZero(relation: Relation, a: General, bits: 32 | 64, to: Label): boolean {
		switch (relation) {
			case "eq":
			case "ls":
			case "ne":
			case "hi": {
				if (to < NEAR && this.#far) return false;
				const zero = relation === "eq" || relation === "ls";
				if (bits === 32) this.branchZero32(a, zero, to);
				else this.branchZero64(a, zero, to);
				return true;
			}
			case "lt":
			case "ge":
				return this.#branchOnBit(a, bits - 1, relation === "lt", to);
			default:
				return false;
		}
	}

	/** Branches on one bit when the label is close enough for that. */
	#branchOnBit(a: General, bit: number, set: boolean, to: Label): boolean {
		if (to < NEAR && !this.#short) return false;
		const label = to >= NEAR ? to - NEAR : to;
		if (set) this.tbnz(a, bit, label);
		else this.tbz(a, bit, label);
		return true;
	}

	branch32Immediate(relation: Relation, a: General, imm: number, to: Label): void {
		if (imm === 0 && this.#branchOnZero(relation, a, 32, to)) return;
		this.#compare32Immediate(a, imm);
		this.#branchOn(CONDITIONS[relation], to);
	}

	branch64Immediate(relation: Relation, a: General, imm: number, to: Label): void {
		if (imm === 0 && this.#branchOnZero(relation, a, 64, to)) return;
		this.#compare64Immediate(a, imm);
		this.#branchOn(CONDITIONS[relation], to);
	}

	branch64Constant(
		relation: Relation,
		a: General,
		value: bigint,
		temp: General,
		to: Label,
	): void {
		if (value === LEAST_OBJECT || value === LEAST_STRING) {
			this.emit(cmpLsl(a, VM, value === LEAST_OBJECT ? 32 : 33));
			this.#branchOn(CONDITIONS[relation], to);
			return;
		}
		const constant = temp === a ? TAG : temp;
		this.constant64(constant, value);
		this.branch64(relation, a, constant, to);
	}

	branchNegation64(a: General, b: General, negation: boolean, to: Label): void {
		this.emit(cmn(a, b));
		this.#branchOn(CONDITIONS[negation ? "eq" : "ne"], to);
	}

	branchZero32(a: General, zero: boolean, to: Label): void {
		if (to < NEAR && this.#far) {
			const past = this.label();
			if (zero) this.cbnzW(a, past);
			else this.cbzW(a, past);
			this.b(to);
			this.bind(past);
			return;
		}
		const label = to >= NEAR ? to - NEAR : to;
		if (zero) this.cbzW(a, label);
		else this.cbnzW(a, label);
	}

	branchZero64(a: General, zero: boolean, to: Label): void {
		if (to < NEAR && this.#far) {
			this.branch64Immediate(zero ? "eq" : "ne", a, 0, to);
			return;
		}
		const label = to >= NEAR ? to - NEAR : to;
		if (zero) this.cbz(a, label);
		else this.cbnz(a, label);
	}

	branchNegative32(a: General, to: Label): void {
		this.branch32Immediate("lt", a, 0, to);
	}

	branchNegative64(a: General, to: Label): void {
		this.branch64Immediate("lt", a, 0, to);
	}

	branchBit(a: General, bit: number, set: boolean, to: Label): void {
		if (this.#branchOnBit(a, bit, set, to)) return;
		// A single bit always fits the immediate.
		this.emit(tstImm(a, 1n << BigInt(bit))!);
		this.#branchOn(set ? Cond.NE : Cond.EQ, to);
	}

	branchTest32(a: General, mask: number, any: boolean, to: Label): void {
		const bit = 31 - Math.clz32(mask);
		if (mask >>> 0 === (1 << bit) >>> 0 && this.#branchOnBit(a, bit, any, to)) return;
		this.emit(tstWImm(a, mask));
		this.#branchOn(any ? Cond.NE : Cond.EQ, to);
	}

	branch32At(
		relation: Relation,
		a: General,
		base: General,
		offset: number,
		temp: General,
		to: Label,
	): void {
		this.load32(temp, base, offset);
		this.branch32(relation, a, temp, to);
	}

	branch64At(
		relation: Relation,
		a: General,
		base: General,
		offset: number,
		temp: General,
		to: Label,
	): void {
		this.load64(temp, base, offset);
		this.branch64(relation, a, temp, to);
	}

	branchUnlessPairAt(
		form: RowShape,
		a: General,
		b: General,
		base: General,
		offset: number,
		ignored: number,
		temp: General,
		to: Label,
	): void {
		this.loadPair64(temp, SCRATCH, base, offset);
		this.emit(form === "negated" ? add(temp, a, temp) : eon(temp, a, temp));
		const test = tstImm(temp, BigInt.asUintN(64, ~(1n << BigInt(ignored))));
		if (test === undefined) throw new RangeError(`arm64: bit ${ignored}`);
		this.emit(test);
		this.emit(ccmpEq(b, SCRATCH));
		this.#branchOn(Cond.NE, to);
	}

	branchUnlessCounted(
		counted: General,
		index: General,
		set: number,
		clear: number,
		to: Label,
	): void {
		if (set !== 0) this.emit(eorImm(TAG, counted, BigInt(set) << 32n));
		const flags = set === 0 ? counted : TAG;
		const test = tstImm(flags, BigInt(set | clear) << 32n);
		if (test === undefined) throw new RangeError(`arm64: flags ${set} and ${clear}`);
		this.emit(test);
		this.emit(ccmpWEq(counted, index));
		this.#branchOn(Cond.LS, to);
	}

	branchByteAt(base: General, offset: number, nonzero: boolean, to: Label): void {
		this.load8(TAG, base, offset);
		this.branchZero32(TAG, !nonzero, to);
	}

	branchByte(a: General, nonzero: boolean, to: Label): void {
		this.emit(tstByte(a));
		this.#branchOn(nonzero ? Cond.NE : Cond.EQ, to);
	}

	branchDouble(test: DoubleTest, a: Double, b: Double, to: Label): void {
		this.emit(fcmp(a, b));
		this.#branchOn(doubleCondition(test), to);
	}

	branchDoubleFalsy(a: Double, to: Label): void {
		this.emit(fcmpZero(a));
		this.#branchOn(Cond.EQ, to);
		this.#branchOn(Cond.VS, to);
	}

	move32(to: General, from: General): void {
		if (to !== from || !this.isNarrow(to)) this.emit(movW(to, from));
	}

	move64(to: General, from: General): void {
		if (to !== from) this.emit(mov(to, from));
	}

	zero(to: General): void {
		this.emit(mov(to, ZR));
	}

	constant32(to: General, value: number): void {
		this.movInt32(to, value);
	}

	constant64(to: General, value: bigint): void {
		const word = WORDS.get(BigInt.asUintN(64, value));
		if (word === undefined) this.movConstant(to, value);
		else this.load64(to, VM, word);
	}

	moveDouble(to: Double, from: Double): void {
		if (to !== from) this.emit(fmovD(to, from));
	}

	constantDouble(to: Double, value: number): void {
		const immediate = fmovImmediate(value);
		if (immediate !== undefined) this.emit(fmovImm(to, immediate));
		else if (Object.is(value, 0)) this.emit(fmovFromX(to, ZR));
		else {
			this.movConstant(TAG, doubleBits(value));
			this.emit(fmovFromX(to, TAG));
		}
	}

	doubleToBits(to: General, from: Double): void {
		this.emit(fmovToX(to, from));
	}

	bitsToDouble(to: Double, from: General): void {
		this.emit(fmovFromX(to, from));
	}

	singleBitsToDouble(to: Double, from: General): void {
		this.emit(fmovSFromW(to, from));
		this.emit(fcvtDFromS(to, to));
	}

	doubleToSingleBits(to: General, from: Double): void {
		this.emit(fcvtSFromD(D3, from));
		this.emit(fmovWFromS(to, D3));
	}

	swapBytes(kind: SwappedKind, to: General, from: General): void {
		if (kind === "i64") this.emit(rev(to, from));
		else if (kind === "i32") this.emit(revW(to, from));
		else {
			this.emit(rev16W(to, from));
			this.emit(kind === "i16" ? sxthW(to, to) : andWLowBits(to, to, 16));
		}
	}

	symbolAddress(to: General, symbol: string): void {
		this.address(to, symbol);
	}

	addressFromVm(to: General, symbol: string, offset: number): void {
		this.loadSigned32At(to, symbol, offset);
		this.add64(to, VM, to);
	}

	branchUnlessLayout(
		object: General,
		{ number, count }: { number: string; count: string },
		to: Label,
	): void {
		this.emit(ldrh(TAG, object, OBJECT_LAYOUT_OFFSET));
		this.subSymbol(TAG, TAG, number);
		this.subSymbol(ZR, TAG, count, true);
		this.#branchOn(Cond.HS, to);
	}

	branchIfOnlyState({ count }: { count: string }, to: Label): void {
		// What a lower number left is a whole turn below it, which is past any count.
		this.emit(andWLowBits(TAG, TAG, OBJECT_LAYOUT_BITS));
		this.subSymbol(ZR, TAG, count, true);
		this.#branchOn(Cond.LO, to);
	}

	load8(to: General, base: General, offset: number): void {
		this.emit(ldrb(to, base, offset));
	}

	load16(to: General, base: General, offset: number): void {
		this.emit(ldrh(to, base, offset));
	}

	load32(to: General, base: General, offset: number): void {
		this.emit(ldrW(to, base, offset));
	}

	load64(to: General, base: General, offset: number): void {
		this.emit(isScaled(offset, 8) ? ldr(to, base, offset) : ldur(to, base, offset));
	}

	loadPair64(a: General, b: General, base: General, offset: number): void {
		if (offset <= PAIR_OFFSET) this.emit(ldp(a, b, base, offset));
		else if (a === base) {
			this.load64(b, base, offset + 8);
			this.load64(a, base, offset);
		} else {
			this.load64(a, base, offset);
			this.load64(b, base, offset + 8);
		}
	}

	loadPair32(a: General, b: General, base: General, offset: number): void {
		this.emit(ldpW(a, b, base, offset));
	}

	store32(from: General, base: General, offset: number): void {
		this.emit(isScaled(offset, 4) ? strW(from, base, offset) : sturW(from, base, offset));
	}

	store64(from: General, base: General, offset: number): void {
		if (!isScaled(offset, 8)) this.emit(stur(from, base, offset));
		else if (!this.joinStore(from, base, offset)) this.emit(str(from, base, offset));
	}

	loadDouble(to: Double, base: General, offset: number): void {
		this.emit(ldrD(to, base, offset));
	}

	storeDouble(from: Double, base: General, offset: number): void {
		this.emit(strD(from, base, offset));
	}

	storePair64(a: General, b: General, base: General, offset: number): void {
		this.emit(stp(a, b, base, offset));
	}

	storeZeroPair64(base: General, offset: number): void {
		this.emit(stp(ZR, ZR, base, offset));
	}

	clearPairs(from: General, end: General): void {
		const done = this.label();
		const more = this.label();
		this.branch64("hs", from, end, this.near(done));
		this.bind(more);
		this.emit(stpPost(ZR, ZR, from, 16));
		this.branch64("lo", from, end, this.near(more));
		this.bind(done);
	}

	storeZero64(base: General, offset: number): void {
		this.store64(ZR, base, offset);
	}

	storeConstant32(value: number, base: General, offset: number): void {
		if (value !== 0) this.movInt32(TAG, value);
		this.store32(value === 0 ? ZR : TAG, base, offset);
	}

	loadFar64(to: General, base: General, offset: number): void {
		if (offset <= 0x7ff8) {
			this.emit(ldr(to, base, offset));
			return;
		}
		this.emit(addImmHigh(to, base, offset >>> 12));
		this.emit(ldr(to, to, offset & 0xfff));
	}

	storeRelease64(from: General, base: General, offset: number): void {
		if (offset === 0) {
			this.emit(stlr(from, base));
			return;
		}
		if (offset > 0xfff) this.emit(addImmHigh(TAG, base, offset >>> 12));
		this.emit(addImm(TAG, offset > 0xfff ? TAG : base, offset & 0xfff));
		this.emit(stlr(from, TAG));
	}

	loadIndexed64(to: General, base: General, index: ElementIndex): void {
		requireNot(TAG, base);
		this.emit(ldrIndexed(to, base, index));
	}

	storeIndexed64(from: General, base: General, index: ElementIndex): void {
		requireNot(TAG, from, base);
		this.emit(strIndexed(from, base, index));
	}

	loadInteger(kind: IntegerKind, to: General, base: General, index: ElementIndex): void {
		requireNot(TAG, base);
		this.emit(ldrIntIndexed(to, base, index, kind));
	}

	storeInteger(
		bytes: 1 | 2 | 4,
		from: General,
		base: General,
		index: ElementIndex,
	): void {
		requireNot(TAG, from, base);
		this.emit(strIntIndexed(from, base, index, bytes));
	}

	loadFloat(bytes: 2 | 4 | 8, to: Double, base: General, index: ElementIndex): void {
		requireNot(TAG, base);
		this.emit(ldrFloatIndexed(to, base, index, bytes));
		if (bytes === 2) this.emit(fcvtDFromH(to, to));
		if (bytes === 4) this.emit(fcvtDFromS(to, to));
	}

	storeFloat(bytes: 2 | 4 | 8, from: Double, base: General, index: ElementIndex): void {
		requireNot(TAG, base);
		if (bytes === 2) this.emit(fcvtHFromD(D3, from));
		if (bytes === 4) this.emit(fcvtSFromD(D3, from));
		this.emit(strFloatIndexed(bytes === 8 ? from : D3, base, index, bytes));
	}

	/** The base from which the scaled forms reach `offset` in the frame, by its low 12 bits. */
	#farFrame(offset: number): General {
		this.emit(addImmHigh(SCRATCH, SP, offset >>> 12));
		return SCRATCH;
	}

	loadFrame32(to: General, offset: number): void {
		this.loadFrame(to, offset);
	}

	loadFrame(to: General, offset: number): void {
		// Memory gives what was just stored some cycles later than the register has it.
		const stored = this.justStored(SP, offset);
		if (stored !== undefined) {
			if (stored !== to) this.emit(mov(to, stored));
			return;
		}
		if (offset <= DIRECT_OFFSET) this.emit(ldr(to, SP, offset));
		else this.emit(ldr(to, this.#farFrame(offset), offset & 0xfff));
	}

	onFrameStore?: (offset: number) => void;

	storeFrame(from: General, offset: number): void {
		this.onFrameStore?.(offset);
		if (this.joinStore(from, SP, offset)) return;
		if (offset <= DIRECT_OFFSET) this.emit(str(from, SP, offset));
		else this.emit(str(from, this.#farFrame(offset), offset & 0xfff));
	}

	storeFrameZero(offset: number): void {
		this.storeFrame(ZR, offset);
	}

	saveRegisters(registers: ReadonlyArray<General>, offset: number, first = 0): void {
		const paired = offset + registers.length * 8 <= PAIR_OFFSET + 16;
		for (let at = first; at < registers.length; at += paired ? 2 : 1) {
			const into = offset + at * 8;
			if (paired && at + 1 < registers.length)
				this.emit(stp(registers[at]!, registers[at + 1]!, SP, into));
			else this.storeFrame(registers[at]!, into);
		}
	}

	restoreRegisters(registers: ReadonlyArray<General>, offset: number, first = 0): void {
		const paired = offset + registers.length * 8 <= PAIR_OFFSET + 16;
		for (let at = first; at < registers.length; at += paired ? 2 : 1) {
			const from = offset + at * 8;
			if (paired && at + 1 < registers.length)
				this.emit(ldp(registers[at]!, registers[at + 1]!, SP, from));
			else this.loadFrame(registers[at]!, from);
		}
	}

	loadFrameDouble(to: Double, offset: number): void {
		if (offset <= DIRECT_OFFSET) this.emit(ldrD(to, SP, offset));
		else this.emit(ldrD(to, this.#farFrame(offset), offset & 0xfff));
	}

	storeFrameDouble(from: Double, offset: number): void {
		this.onFrameStore?.(offset);
		if (offset <= DIRECT_OFFSET) this.emit(strD(from, SP, offset));
		else this.emit(strD(from, this.#farFrame(offset), offset & 0xfff));
	}

	frameAddress(to: General, offset: number): void {
		if (offset > 0xfff) this.emit(addImmHigh(to, SP, offset >>> 12));
		this.emit(addImm(to, offset > 0xfff ? to : SP, offset & 0xfff));
	}

	add64(to: General, a: General, b: General): void {
		this.emit(add(to, a, b));
	}

	sub64(to: General, a: General, b: General): void {
		this.emit(sub(to, a, b));
	}

	add64Immediate(to: General, a: General, imm: number): void {
		this.emit(addImm(to, a, imm));
	}

	sub64Immediate(to: General, a: General, imm: number): void {
		this.emit(subImm(to, a, imm));
	}

	loadDisplacement(offset: number, tail: number): number {
		const low = offset & 0xfff;
		return offset < 2 ** 24 && low % 8 === 0 && low + tail <= PAIR_OFFSET ? low : 0;
	}

	addOffset64(to: General, a: General, offset: number): void {
		if (offset >= 2 ** 24) {
			this.movInt32(SCRATCH, offset);
			this.emit(add(to, a, SCRATCH));
			return;
		}
		let base = a;
		if (offset > 0xfff) {
			this.emit(addImmHigh(to, a, offset >>> 12));
			base = to;
		}
		if ((offset & 0xfff) > 0) this.emit(addImm(to, base, offset & 0xfff));
		else this.move64(to, base);
	}

	add64Shifted(to: General, a: General, b: General, shift: number): void {
		this.emit(addLsl(to, a, b, shift));
	}

	add64Index(to: General, a: General, b: General, shift = 0): void {
		this.emit(addUxtw(to, a, b, shift));
	}

	arithmeticExtended64(
		op: "add" | "sub",
		to: General,
		a: General,
		b: General,
		signed: boolean,
	): void {
		this.emit(arithmeticExtended(op, to, a, b, signed));
	}

	takeLowestBit64(index: General, bits: General): void {
		this.emit(rbit(index, bits));
		this.emit(clz(index, index));
		this.emit(subImm(TAG, bits, 1));
		this.emit(and(bits, bits, TAG));
	}

	leadingZeros32(to: General, from: General): void {
		this.emit(clzW(to, from));
	}

	multiply64(to: General, a: General, b: General): void {
		this.emit(mul(to, a, b));
	}

	multiplyAdd64(to: General, a: General, b: General, c: General): void {
		this.emit(madd(to, b, c, a));
	}

	signExtend64(to: General, from: General): void {
		this.emit(sxtw(to, from));
	}

	shiftRight64(to: General, a: General, by: number): void {
		this.emit(lsr(to, a, by));
	}

	bits64(to: General, a: General, from: number, count: number): void {
		this.emit(ubfx(to, a, from, count));
	}

	and64Immediate(to: General, a: General, mask: number): void {
		this.emit(andImm(to, a, BigInt.asUintN(64, BigInt(mask))));
	}

	and64Constant(to: General, a: General, mask: bigint): void {
		this.emit(andImm(to, a, mask));
	}

	and32(to: General, a: General, b: General): void {
		this.emit(andW(to, a, b));
	}

	or32(to: General, a: General, b: General): void {
		this.emit(orrW(to, a, b));
	}

	xor32(to: General, a: General, b: General): void {
		this.emit(eorW(to, a, b));
	}

	logical32Immediate(op: Logical, to: General, a: General, bits: number): boolean {
		const instruction = logicalWImm(op, to, a, bits);
		if (instruction === undefined) return false;
		this.emit(instruction);
		return true;
	}

	logicalShifted32(
		op: Logical,
		to: General,
		a: General,
		b: General,
		kind: Shift,
		by: number,
	): void {
		this.emit(logicalShiftedW(op, to, a, b, kind, by));
	}

	extractBits32(to: General, a: General, from: number, bits: number): void {
		this.emit(ubfxW(to, a, from, bits));
	}

	placeBits32(to: General, a: General, from: number, bits: number, above: number): void {
		// The bits above it don't wait for `a`, so the result is there one step after that.
		const at = to === a ? TAG : to;
		this.constant32(at, above);
		this.emit(bfxilW(at, a, from, bits));
		if (at !== to) this.move32(to, at);
	}

	xorRotated64(to: General, a: General, b: General, by: number): void {
		this.emit(eorRotated(to, a, b, by));
	}

	xor64(to: General, a: General, b: General): void {
		this.emit(eorRotated(to, a, b, 0));
	}

	not32(to: General, a: General): void {
		this.emit(mvnW(to, a));
	}

	lowBits32(to: General, a: General, bits: number): void {
		this.emit(andWLowBits(to, a, bits));
	}

	shift32(kind: Shift, to: General, a: General, by: General): void {
		if (kind === "left") this.emit(lslvW(to, a, by));
		else if (kind === "right") this.emit(asrvW(to, a, by));
		else this.emit(lsrvW(to, a, by));
	}

	shift32Immediate(kind: Shift, to: General, a: General, by: number): void {
		if (kind === "left") this.emit(lslW(to, a, by));
		else if (kind === "right") this.emit(asrW(to, a, by));
		else this.emit(lsrW(to, a, by));
	}

	rotateRight32(to: General, high: General, low: General, by: number): void {
		this.emit(extrW(to, high, low, by));
	}

	add32(to: General, a: General, b: General, overflow?: Label): void {
		this.emit(addsW(to, a, b));
		if (overflow !== undefined) this.#branchOn(Cond.VS, overflow);
	}

	sub32(to: General, a: General, b: General, overflow?: Label): void {
		this.emit(subsW(to, a, b));
		if (overflow !== undefined) this.#branchOn(Cond.VS, overflow);
	}

	multiply32(to: General, a: General, b: General, overflow?: Label): void {
		this.emit(smull(to, a, b));
		if (overflow === undefined) return;
		this.emit(cmpSxtw(to, to));
		this.#branchOn(Cond.NE, overflow);
	}

	multiply32Immediate(to: General, a: General, imm: number, overflow?: Label): void {
		if (imm === -1) this.negate32(to, a, overflow);
		else if (imm === 0 || imm === 1) this.move32(to, imm === 0 ? ZR : a);
		else throw new Error("ARM64 int32 multiply immediate");
	}

	negate32(to: General, a: General, overflow?: Label): void {
		this.emit(negsW(to, a));
		if (overflow !== undefined) this.#branchOn(Cond.VS, overflow);
	}

	negate64(to: General, a: General): void {
		this.emit(sub(to, ZR, a));
	}

	add32Immediate(to: General, a: General, imm: number, overflow?: Label): void {
		this.emit(imm < 0 ? subsWImm(to, a, -imm) : addsWImm(to, a, imm));
		if (overflow !== undefined) this.#branchOn(Cond.VS, overflow);
	}

	sub32Immediate(to: General, a: General, imm: number, overflow?: Label): void {
		this.emit(imm < 0 ? addsWImm(to, a, -imm) : subsWImm(to, a, imm));
		if (overflow !== undefined) this.#branchOn(Cond.VS, overflow);
	}

	sub32OrZero(to: General, a: General, b: General): void {
		const positive = this.label();
		this.emit(subsW(to, a, b));
		this.bcond(Cond.GT, positive);
		this.emit(movW(to, ZR));
		this.bind(positive);
	}

	add32UnlessNegative(to: General, a: General, imm: number, negative: Label): void {
		this.emit(addsWImm(to, a, imm));
		this.#branchOn(Cond.MI, negative);
	}

	sub32UnlessBorrow(to: General, a: General, imm: number, borrow: Label): void {
		this.emit(subsWImm(to, a, imm));
		this.#branchOn(Cond.LO, borrow);
	}

	// SDIV gives INT32_MIN for INT32_MIN / -1, which leaves 0 here.
	remainder32(to: General, a: General, b: General): void {
		this.emit(sdivW(T2, a, b));
		this.emit(msubW(to, T2, b, a));
	}

	remainder32Constant(to: General, a: General, divisor: number, signed: boolean): void {
		const bits = Math.log2(divisor);
		if (divisor === 1) this.emit(movW(to, ZR));
		else if (Number.isInteger(bits) && !signed) this.emit(andWLowBits(to, a, bits));
		else if (Number.isInteger(bits)) {
			// Mask |a| and give it a's sign: N after NEGS means a > 0, and INT32_MIN,
			// whose negation overflows, has no low bits to keep.
			this.emit(negsW(TAG, a));
			this.emit(andWLowBits(T1, a, bits));
			this.emit(andWLowBits(TAG, TAG, bits));
			this.emit(csnegW(to, T1, TAG, Cond.MI));
		} else {
			this.emit(sxtw(TAG, a));
			this.#remainderByConstant(to, TAG, BigInt(divisor), T2, T2, signed);
		}
	}

	// SDIV gives INT64_MIN for INT64_MIN / -1, which leaves 0 here.
	remainder64(to: General, a: General, b: General): void {
		this.emit(sdiv(T2, a, b));
		this.emit(msub(to, T2, b, a));
	}

	remainder64Constant(to: General, a: General, divisor: bigint): void {
		if (divisor === 1n) this.zero(to);
		else this.#remainderByConstant(to, a, divisor, T1, to === a ? SCRATCH : to, true);
	}

	/** Clobbers `factor`, `quotient` and T1, none of which is `a`. */
	#remainderByConstant(
		to: General,
		a: General,
		divisor: bigint,
		factor: General,
		quotient: General,
		signed: boolean,
	): void {
		const { multiplier, shift } = divisionMagic(divisor);
		this.movConstant(factor, multiplier);
		this.emit(smulh(quotient, a, factor));
		if (multiplier >= 1n << 63n) this.emit(add(quotient, quotient, a));
		if (shift > 0) this.emit(asr(quotient, quotient, shift));
		// Truncation toward zero corrects a negative quotient by one.
		if (signed) this.emit(addLsr(quotient, quotient, quotient, 63));
		this.movConstant(T1, divisor);
		this.emit(msub(to, quotient, T1, a));
	}

	select64(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		b: General,
		yes: General,
		no: General,
	): void {
		this.emit(bits === 32 ? cmpW(a, b) : cmp(a, b));
		this.emit(csel(to, yes, no, CONDITIONS[relation]));
	}

	select64Immediate(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		imm: number,
		yes: General,
		no: General,
	): void {
		if (bits === 32) this.#compare32Immediate(a, imm);
		else this.#compare64Immediate(a, imm);
		this.emit(csel(to, yes, no, CONDITIONS[relation]));
	}

	flag32(to: General, relation: Relation, a: General, b: General): void {
		this.emit(cmpW(a, b));
		this.emit(cset(to, CONDITIONS[relation]));
	}

	flag32Immediate(to: General, relation: Relation, a: General, imm: number): void {
		this.#compare32Immediate(a, imm);
		this.emit(cset(to, CONDITIONS[relation]));
	}

	zeroUnless64(to: General, test: General): void {
		this.emit(cmpImm(test, 0));
		this.emit(csel(to, to, ZR, Cond.NE));
	}

	replaceConstant64(to: General, was: bigint, by: bigint): void {
		this.movConstant(TAG, was);
		this.emit(cmp(to, TAG));
		this.movConstant(TAG, by);
		this.emit(csel(to, TAG, to, Cond.EQ));
	}

	embeddedOrPointer(
		to: General,
		base: General,
		offset: number,
		a: General,
		imm: number,
		temp: General,
	): void {
		this.emit(cmpWImm(a, imm));
		if (to === base) {
			this.emit(ldr(temp, base, offset));
			this.emit(addImm(to, base, offset));
		} else {
			this.emit(addImm(to, base, offset));
			this.emit(ldr(temp, base, offset));
		}
		this.emit(csel(to, to, temp, Cond.EQ));
	}

	#compareClass(a: General, valueClass: number): void {
		this.emit(asr(TAG, a, 48));
		this.emit(cmnImm(TAG, -valueClass));
	}

	branchClass(a: General, valueClass: number, is: boolean, to: Label): void {
		this.#compareClass(a, valueClass);
		this.#branchOn(is ? Cond.EQ : Cond.NE, to);
	}

	branchOtherClass(valueClass: number, is: boolean, to: Label): void {
		this.emit(cmnImm(TAG, -valueClass));
		this.#branchOn(is ? Cond.EQ : Cond.NE, to);
	}

	takeClass(to: General, a: General, valueClass: number, other: Label): void {
		if (to === a) throw new RangeError("arm64: the miss needs the value");
		const bits = BigInt(valueClass & 0xffff) << 48n;
		// What has no bits of the class left is the payload.
		if (bits === LEAST_OBJECT) this.emit(eorLsl(to, a, VM, 32));
		else if (bits === LEAST_STRING) this.emit(eorLsl(to, a, VM, 33));
		else this.emit(eorImm(to, a, bits));
		this.emit(lsr(TAG, to, 48));
		this.branchZero32(TAG, false, other);
	}

	takeStringAt(to: General, a: General, index: General, other: Label): void {
		if (to === a || to === index)
			throw new RangeError("arm64: the miss needs the operands");
		this.emit(eorLsl(to, a, VM, 33));
		this.emit(subAsr(TAG, VM, index, INT32_SHIFT));
		this.emit(orrLsr(TAG, TAG, to, 48));
		this.branchZero32(TAG, false, other);
	}

	branchMissedClass(missed: number, valueClass: number, is: boolean, to: Label): void {
		this.branch32Immediate(is ? "eq" : "ne", TAG, missed ^ valueClass, to);
	}

	branchInt32(a: General, is: boolean, to: Label): void {
		this.emit(subAsr(TAG, VM, a, INT32_SHIFT));
		this.branchZero32(TAG, is, to);
	}

	branchUnlessNumber(a: General, to: Label): void {
		this.emit(movz(TAG, STATIC_CLASS_HIGH, 3));
		this.branch64("hs", a, TAG, to);
	}

	branchUnlessIndex(a: General, to: Label): void {
		this.branchInt32(a, false, to);
		this.branchBit(a, 31, true, to);
	}

	boxInt32(to: General, from: General): void {
		this.emit(movW(to, from));
		this.tagInt32(to);
	}

	tagInt32(to: General, from = to): void {
		this.emit(orrLsl(to, from, VM, INT32_SHIFT));
	}

	/** Clobbers d31. */
	box(to: General, from: Double): void {
		const notInt = this.label();
		const isInt = this.label();
		const done = this.label();
		this.emit(fcvtzsW(TAG, from));
		this.emit(scvtfW(BOX_DOUBLE, TAG));
		this.emit(fcmp(from, BOX_DOUBLE));
		this.bcond(Cond.NE, notInt);
		this.cbnzW(TAG, isInt);
		this.emit(fmovToX(to, from));
		this.tbnz(to, 63, done);
		this.bind(isInt);
		this.boxInt32(to, TAG);
		this.b(done);
		this.bind(notInt);
		this.emit(fmovToX(to, from));
		this.emit(fcmp(from, from));
		this.bcond(Cond.VC, done);
		this.movConstant(to, Value.nan);
		this.bind(done);
	}

	/** Clobbers d30. */
	unbox(
		to: Double,
		from: General,
		notNumber?: Label,
		deferDouble?: (emit: () => void) => void,
	): void {
		this.#compareClass(from, INT32_CLASS);
		// Unsigned, the sign-extended int32 class is immediately below all other tags.
		if (deferDouble !== undefined) {
			const double = this.label();
			const done = this.label();
			this.#branchOn(Cond.NE, double);
			this.int32ToDouble(to, from);
			this.bind(done);
			deferDouble(() => {
				this.bind(double);
				if (notNumber !== undefined) this.#branchOn(Cond.HI, notNumber);
				this.bitsToDouble(to, from);
				this.jump(done);
			});
			return;
		}
		if (notNumber !== undefined) this.#branchOn(Cond.HI, notNumber);
		this.emit(scvtfW(UNBOX_DOUBLE, from));
		this.emit(fmovFromX(to, from));
		this.emit(fcsel(to, UNBOX_DOUBLE, to, Cond.EQ));
	}

	payload(to: General, from: General): void {
		this.emit(andImm(to, from, Value.payload));
	}

	boxPointer(to: General, from: General, least: bigint): void {
		if (least === LEAST_OBJECT) this.emit(addLsl(to, from, VM, 32));
		else if (least === LEAST_STRING) this.emit(addLsl(to, from, VM, 33));
		else this.emit(orrImm(to, from, least));
	}

	boxPointerOrZero(to: General, from: General): void {
		this.emit(mov(to, from));
		this.emit(cmpImm(to, 0));
		this.emit(movk(to, Value.objectClass, 3));
		this.emit(csel(to, to, ZR, Cond.NE));
	}

	/** `to` = true or false from a condition already in the flags: true is one above false. */
	#booleanFromFlags(to: General, cond: Condition): void {
		this.emit(cset(to, cond));
		this.emit(orrImm(to, to, Value.false - Value.null));
		this.emit(movk(to, STATIC_CLASS_HIGH, 3));
	}

	boolean(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		b: General,
		_temp: General,
	): void {
		this.emit(bits === 32 ? cmpW(a, b) : cmp(a, b));
		this.#booleanFromFlags(to, CONDITIONS[relation]);
	}

	booleanImmediate(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		imm: number,
		_temp: General,
	): void {
		if (bits === 32) this.#compare32Immediate(a, imm);
		else this.#compare64Immediate(a, imm);
		this.#booleanFromFlags(to, CONDITIONS[relation]);
	}

	booleanDouble(
		to: General,
		test: DoubleTest,
		a: Double,
		b: Double,
		_temp: General,
	): void {
		this.emit(fcmp(a, b));
		this.#booleanFromFlags(to, doubleCondition(test));
	}

	addDouble(to: Double, a: Double, b: Double): void {
		this.emit(fadd(to, a, b));
	}

	subDouble(to: Double, a: Double, b: Double): void {
		this.emit(fsub(to, a, b));
	}

	multiplyDouble(to: Double, a: Double, b: Double): void {
		this.emit(fmul(to, a, b));
	}

	divideDouble(to: Double, a: Double, b: Double): void {
		this.emit(fdiv(to, a, b));
	}

	minDouble(to: Double, a: Double, b: Double): void {
		this.emit(fmin(to, a, b));
	}

	maxDouble(to: Double, a: Double, b: Double): void {
		this.emit(fmax(to, a, b));
	}

	negateDouble(to: Double, from: Double): void {
		this.emit(fneg(to, from));
	}

	absDouble(to: Double, from: Double): void {
		this.emit(fabs(to, from));
	}

	sqrtDouble(to: Double, from: Double): void {
		this.emit(fsqrt(to, from));
	}

	roundToSingle(to: Double, from: Double): void {
		this.emit(fcvtSFromD(to, from));
		this.emit(fcvtDFromS(to, to));
	}

	round(kind: Rounding, to: Double, from: Double): void {
		if (kind === "floor") this.emit(frintm(to, from));
		else if (kind === "ceil") this.emit(frintp(to, from));
		else if (kind === "trunc") this.emit(frintz(to, from));
		else {
			// floor(x), plus one when x - floor(x) >= 0.5, then a zero result takes x's sign;
			// FRINTA would round -2.5 away from zero.
			const floor = to === from ? D3 : to;
			const skip = this.label();
			const keep = this.label();
			this.emit(frintm(floor, from));
			this.emit(fsub(D1, from, floor));
			this.constantDouble(D4, 0.5);
			this.emit(fcmp(D1, D4));
			this.bcond(Cond.LT, skip);
			this.constantDouble(D4, 1);
			this.emit(fadd(floor, floor, D4));
			this.bind(skip);
			this.emit(fcmpZero(floor));
			this.bcond(Cond.NE, keep);
			this.emit(fcmpZero(from));
			this.bcond(Cond.PL, keep);
			this.emit(fneg(floor, floor));
			this.bind(keep);
			this.moveDouble(to, floor);
		}
	}

	int32ToDouble(to: Double, from: General): void {
		this.emit(scvtfW(to, from));
	}

	uint32ToDouble(to: Double, from: General): void {
		this.emit(ucvtfW(to, from));
	}

	int64ToDouble(to: Double, from: General): void {
		this.emit(scvtfX(to, from));
	}

	truncateToInt32(to: General, from: Double): void {
		this.emit(fcvtzsW(to, from));
	}

	toInt32(to: General, from: Double): void {
		if (from === D0 || from === D1) throw new Error("toInt32 overwrites its operand");
		if (this.#fjcvtzs) {
			this.emit(fjcvtzs(to, from));
			return;
		}
		// Reducing modulo 2^32 before FCVTZS keeps the truncated result in range.
		// Power-of-two scaling and cancellation preserve the finite remainder.
		// An infinity subtracts itself, leaving a NaN that FCVTZS maps to zero.
		this.constantDouble(D0, 2 ** -32);
		this.emit(fmul(D1, from, D0));
		this.emit(frintz(D1, D1));
		this.constantDouble(D0, 2 ** 32);
		this.emit(fmul(D1, D1, D0));
		this.emit(fsub(D1, from, D1));
		this.emit(fcvtzsX(to, D1));
		this.emit(movW(to, to));
	}

	toInt64Exact(to: General, from: Double, fail: Label): void {
		this.emit(fcvtzsX(to, from));
		this.emit(scvtfX(D3, to));
		this.emit(fcmp(from, D3));
		this.#branchOn(Cond.NE, fail);
		// FCVTZS saturates, and only 2^63 itself converts back equal from INT64_MAX.
		this.emit(addsImm(TAG, to, 1));
		this.#branchOn(Cond.VS, fail);
	}

	clampToUint8(to: General, from: Double): void {
		this.emit(fcvtnuW(to, from));
		this.emit(cmpWImm(to, 255));
		this.emit(movz(TAG, 255, 0));
		this.emit(csel(to, to, TAG, Cond.LS));
	}

	call(symbol: string, returnsTo?: Label, entryOffset?: number): void {
		this.bl(symbol, entryOffset);
		if (returnsTo !== undefined) this.bind(returnsTo);
	}

	callFromEntry(symbol: string, home: Double): void {
		this.bitsToDouble(home, LR);
		this.call(symbol);
		this.doubleToBits(LR, home);
	}

	callRegister(to: General, returnsTo?: Label): void {
		this.emit(blr(to));
		if (returnsTo !== undefined) this.bind(returnsTo);
	}

	continueAt(symbol: string): void {
		this.bSymbol(symbol);
	}

	continueAtLikeSite(symbol: string): void {
		this.continueAt(symbol);
	}

	continueAtRegister(to: General): void {
		this.emit(br(to));
	}

	passArgument(position: number, from: General): void {
		this.move64(position, from);
	}

	passArgumentConstant(position: number, value: bigint): void {
		this.constant64(position, value);
	}

	replaceIncomingArgument(position: number, value: bigint): void {
		this.constant64(position, value);
	}

	storeIncomingArgument(position: number, offset: number): void {
		this.storeFrame(position, offset);
	}

	enterFrame(): void {
		this.#popFrame = 0;
		this.#linkFrame();
	}

	#linkFrame(): void {
		this.emit(stpPre(FP, LR, SP, -16));
		this.emit(movSp(FP, SP));
	}

	branchIfFrameFits(limitOffset: number, size: number, fits: Label): void {
		this.emit(ldr(TAG, VM, limitOffset));
		this.addOffset64(TAG, TAG, size);
		this.emit(movSp(T0, SP));
		this.branch64("hs", T0, TAG, fits);
	}

	allocateFrame(size: number, savedAtBase?: ReadonlyArray<General>): number {
		const [first, second] = savedAtBase ?? [];
		if (first !== undefined && size > 0 && size % 16 === 0) {
			if (second !== undefined && size <= PAIR_OFFSET) {
				this.emit(stpPre(first, second, SP, -size));
				this.#popFrame = ldpPost(first, second, SP, size);
				return 2;
			}
			if (size <= 255) {
				this.emit(strPre(first, SP, -size));
				this.#popFrame = ldrPost(first, SP, size);
				return 1;
			}
		}
		for (let remaining = size; remaining > 0;) {
			const step = Math.min(remaining, PROBE_STEP);
			this.emit(step === PROBE_STEP ? subImmHigh(SP, SP, 1) : subImm(SP, SP, step));
			remaining -= step;
			if (size > PROBE_STEP) this.emit(str(ZR, SP, 0));
		}
		return 0;
	}

	leaveFrame(): void {
		this.emit(this.#popFrame || movSp(SP, FP));
		this.emit(ldpPost(FP, LR, SP, 16));
		this.emit(RETURN);
	}

	branchStackBelow(limitOffset: number, below: Label): void {
		this.emit(ldr(TAG, VM, limitOffset));
		this.emit(cmpSp(TAG));
		this.#branchOn(Cond.LO, below);
	}

	branchFrameAtOrAbove(limitOffset: number, reached: Label): void {
		this.emit(ldr(TAG, VM, limitOffset));
		this.emit(cmp(FP, TAG));
		this.#branchOn(Cond.HS, reached);
	}

	callLocal(body: Label, returnsTo?: Label): void {
		this.blLocal(body);
		if (returnsTo !== undefined) this.bind(returnsTo);
	}

	/** The return address stays in LR until the body calls. */
	beginShared(): void {}

	callFromShared(symbol: string): void {
		this.#linkFrame();
		this.bl(symbol);
		this.emit(ldpPost(FP, LR, SP, 16));
	}

	returnFromShared(): void {
		this.emit(RETURN);
	}

	leaveShared(to: Label): void {
		this.jump(to);
	}

	leaveSharedUnlessZero(byteOffset: number, to: Label): void {
		this.branchByteAt(VM, byteOffset, true, to);
	}
}
