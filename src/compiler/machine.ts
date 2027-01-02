/**
 * What the lowering asks of a machine: the instructions of one target, with the choice of
 * encoding, and nothing about operations, types, sites or object layouts.
 *
 * Every operation follows the same rules, so the lowering is written once:
 *
 * - No operation leaves flags that another one reads. What compares and what uses the
 *   answer are one operation.
 * - Inputs are read before outputs are written: a destination may be any operand, and an
 *   operand that isn't a destination or a listed clobber keeps its value on every edge.
 * - An operation changes its destination, the clobbers its comment lists and nothing else.
 *   The list is the union over the targets, so code that is right for it is right for both.
 *   `TAG`, `T1`, `T2`, `RET`, `ARG2` and `D0` to `D4` are `Roles`; `temp` is a
 *   register the caller gives up, which may hold an operand but isn't the destination. A
 *   machine's own scratch registers are no role, or `SPARE`, which never keeps a value.
 * - No operand or destination is in a register that the operation lists, unless its comment
 *   allows that one.
 * - A machine calls a symbol only in `call` and `callFromShared`.
 * - 32-bit results leave the upper half of a register zero, unless the operation says
 *   otherwise. A 32-bit input's upper half may hold anything.
 * - An immediate is in `Target.immediates` unless the operation says otherwise.
 */

export type General = number;
export type Double = number;
/** From `label()`, or `near(label)` for a branch that never leaves the reach of the shortest form. */
export type Label = number;

export type Relation =
	| "eq"
	| "ne"
	| "lt"
	| "le"
	| "gt"
	| "ge"
	| "lo"
	| "ls"
	| "hi"
	| "hs";
/** Relations of doubles as JavaScript has them: every one but `ne` is false for a NaN. */
export type DoubleRelation = "eq" | "ne" | "lt" | "le" | "gt" | "ge";
/** The complement of a `DoubleRelation`, true for a NaN where the relation is false. */
export type DoubleTest = { readonly relation: DoubleRelation; readonly negated: boolean };
export type IntegerKind = "i8" | "u8" | "i16" | "u16" | "i32";
/** An integer whose bytes can be in the other order. */
export type SwappedKind = "i16" | "u16" | "i32" | "i64";
export type Shift = "left" | "right" | "rightUnsigned";
export type Logical = "and" | "or" | "xor";
/** Which element an access takes: that of a register, or one of the first `FIXED_ELEMENTS`. */
export type ElementIndex = General | { readonly fixed: number };
/** How many elements every target can reach from their base with no index in a register. */
export const FIXED_ELEMENTS = 4096;
export type Rounding = "floor" | "ceil" | "trunc" | "round";

/** Instructions, with zeros where a relocation will put what it stands for. */
export interface MachineCode<Relocation = unknown> {
	readonly code: Uint8Array;
	readonly relocations: ReadonlyArray<Relocation>;
}

/**
 * Which argument of a compiled function is what. The VM isn't one of them: it is in
 * `Roles.VM`, which every function preserves, so a call neither passes nor saves it.
 *
 * The first two registers can be homes of values, and other arguments may still read those.
 * So they get what a site can write last: the receiver, and then a count, which is no value.
 */
export const EntryArgument = {
	receiver: 0,
	/** The complement of the number of arguments in registers, or the length of the vector. */
	count: 1,
	/** The first argument, or the vector. */
	first: 2,
	/** The second argument, or new.target. */
	second: 3,
	captures: 4,
	callee: 5,
	/** The third argument, or what a coroutine resumes. */
	third: 6,
} as const;

/**
 * The registers that the lowering names, by what it uses them for. No value is allocated to
 * any of them. A target may give two roles one register where the lowering never needs both
 * at once, which the comments here say.
 */
export interface Roles {
	/** The first six arguments of any call, by their position. */
	readonly ARGS: readonly [General, General, General, General, General, General];
	/** The result of a call. */
	readonly RET: General;
	/**
	 * Where a private entry takes its parameters by position: a Number in the double register
	 * of that number, anything else in one of these. The first three are those of any call that
	 * passes arguments in registers. The fourth is that of the callee, which it doesn't take.
	 */
	readonly ENTRY: readonly [General, General, General, General];
	// A property hit keeps its state in these four, next to an object and a key in the second
	// and third argument and a value in the fourth.
	readonly CELL: General;
	readonly ROW: General;
	readonly WORD: General;
	readonly LOADED: General;
	/** Where the elements of an Array or a view are. May be WORD, or T0. */
	readonly ELEMENTS: General;
	/** Where a call has its callee, which a guarded one compares before it passes the rest. */
	readonly CALLEE: General;
	/** Temporaries for operands and results. T0 may be RET. */
	readonly T0: General;
	readonly T1: General;
	readonly T2: General;
	/** The int32 dividend of a remainder, whose sign is read behind it. No operation lists it. */
	readonly DIVIDEND: General;
	/** Holds nothing across an operation that lists it. */
	readonly TAG: General;
	/**
	 * Keeps what a small allocation needs on both sides of taking its cell. A machine without
	 * a register to spare finds it again.
	 */
	readonly HELD?: General;
	/** Only a `temp` next to a TAG that holds an operand, and may be TAG itself. */
	readonly SPARE: General;
	/** The VM, always: a function gets it there and no code writes the register. */
	readonly VM: General;
	/** The frame record, for the whole body. */
	readonly FP: General;
	/** Operands and results of double operations, then the conversions' own. */
	readonly D0: Double;
	readonly D1: Double;
	readonly D2: Double;
	readonly D3: Double;
	readonly D4: Double;
	/** A double on its way from or to a frame slot. */
	readonly SLOT_DOUBLE: Double;
	/** A double that a cycle of moves parks. */
	readonly CYCLE_DOUBLE: Double;
}

/**
 * How a row for a name on the prototype chain has its shape word: `negated` from the runtime,
 * and `complemented` once the value is the function that the site calls. Shape words are even
 * and leave two high bits clear, so neither form answers for the other, for an address or for
 * a small number, which rows of other kinds have there.
 */
export type RowShape = "negated" | "complemented";

/** Refuses an operand that an operation overwrites before it reads it. */
export function requireNot(
	clobbered: General,
	...operands: ReadonlyArray<General>
): void {
	if (operands.includes(clobbered))
		throw new Error(`register ${clobbered} is lost before it is read`);
}

export interface Machine<Relocation = unknown> {
	/** Grows with every instruction, so as long as it is the same none came in between. */
	readonly offset: number;
	/** The operation reserves the target's conditional word scratch. */
	reserveWordScratch?(reserved: boolean): void;
	/** Debug audit of the fixed general registers used by one inline template. */
	generalWritesSince?(offset: number): number;
	// Labels and branches
	label(): Label;
	/** Whether a branch so far goes to the label. */
	isUsed(label: Label): boolean;
	bind(label: Label): void;
	/**
	 * Takes back a branch that compared a register with zero, which is all the code from `offset`
	 * on, unless a label is behind it.
	 */
	takeBack(offset: number): boolean;
	/** Says whether a loop runs the code from here on, for a target that places jumps by that. */
	enterCode?(inLoop: boolean): void;
	/** Native entry offsets that callers name cannot move when local branches relax. */
	keepLastBranchSize?(): void;
	near(label: Label): Label;
	/** Whether a conditional branch to a label that isn't `near` takes a jump as well. */
	readonly isFar?: boolean;
	jump(label: Label): void;
	branch32(relation: Relation, a: General, b: General, to: Label): void;
	branch64(relation: Relation, a: General, b: General, to: Label): void;
	/** Compares with `imm`, which is in `Target.immediates` or its negation. */
	branch32Immediate(relation: Relation, a: General, imm: number, to: Label): void;
	/** As `branch32Immediate`, over all 64 bits with `imm` sign-extended. */
	branch64Immediate(relation: Relation, a: General, imm: number, to: Label): void;
	/** Clobbers `temp` and TAG, which may be `temp`. */
	branch64Constant(
		relation: Relation,
		a: General,
		value: bigint,
		temp: General,
		to: Label,
	): void;
	/** To `to` unless `a` is lower than `limit` without their signs, and `b` is `imm`, below 32. */
	branch32UnlessBelowAnd(
		a: General,
		limit: General,
		b: General,
		imm: number,
		to: Label,
	): void;
	branchZero32(a: General, zero: boolean, to: Label): void;
	branchZero64(a: General, zero: boolean, to: Label): void;
	/** Whether `b` is the negation of `a`, or isn't. Clobbers `a`. */
	branchNegation64(a: General, b: General, negation: boolean, to: Label): void;
	branchNegative32(a: General, to: Label): void;
	branchNegative64(a: General, to: Label): void;
	branchBit(a: General, bit: number, set: boolean, to: Label): void;
	/** Whether the low 32 bits of `a` have any bit of `mask`. */
	branchTest32(a: General, mask: number, any: boolean, to: Label): void;
	branch32At(
		relation: Relation,
		a: General,
		base: General,
		offset: number,
		temp: General,
		to: Label,
	): void;
	branch64At(
		relation: Relation,
		a: General,
		base: General,
		offset: number,
		temp: General,
		to: Label,
	): void;
	/**
	 * Unless the word at `offset` is `a` in this `form`, whether or not `a` has the bit
	 * `ignored`, and the one behind it is `b`. Clobbers `temp`.
	 */
	branchUnlessPairAt(
		form: RowShape,
		a: General,
		b: General,
		base: General,
		offset: number,
		ignored: number,
		temp: General,
		to: Label,
	): void;
	/**
	 * Unless the low half of `counted` is above `index`, unsigned 32 bits each, and its upper
	 * half has every bit of `set` and none of `clear`, which adjoin. Clobbers TAG.
	 */
	branchUnlessCounted(
		counted: General,
		index: General,
		set: number,
		clear: number,
		to: Label,
	): void;
	/** On the low byte, which is all that a C `bool` defines. */
	branchByte(a: General, nonzero: boolean, to: Label): void;
	/** Branches on a byte in memory. May clobber TAG. */
	branchByteAt(base: General, offset: number, nonzero: boolean, to: Label): void;
	branchDouble(test: DoubleTest, a: Double, b: Double, to: Label): void;
	/** To `to` for both zeros and NaN. */
	branchDoubleFalsy(a: Double, to: Label): void;

	// Moves and constants
	/** Clears the upper half of `to`, also when it is `from`. */
	move32(to: General, from: General): void;
	move64(to: General, from: General): void;
	zero(to: General): void;
	constant32(to: General, value: number): void;
	constant64(to: General, value: bigint): void;
	moveDouble(to: Double, from: Double): void;
	/** Clobbers TAG. */
	constantDouble(to: Double, value: number): void;
	doubleToBits(to: General, from: Double): void;
	bitsToDouble(to: Double, from: General): void;
	/** The double of the single whose bits are the low half of `from`. */
	singleBitsToDouble(to: Double, from: General): void;
	/** The bits of the nearest single, with a zero upper half. Clobbers D3, which may be `from`. */
	doubleToSingleBits(to: General, from: Double): void;
	symbolAddress(to: General, symbol: string): void;
	/** `to` = the VM + the signed word at `offset` from a data symbol. */
	addressFromVm(to: General, symbol: string, offset: number): void;
	/**
	 * Branches unless the number in the shape word of the object at address `object` is one of
	 * the `count` from `number` on. Both are symbols with those values. Clobbers TAG.
	 */
	branchUnlessLayout(
		object: General,
		layout: { readonly number: string; readonly count: string },
		to: Label,
	): void;
	/**
	 * Where that branched and TAG is as it left it: branches when only the state of the object,
	 * which is above the number, kept it from being one of them. Clobbers TAG.
	 */
	branchIfOnlyState(layout: { readonly count: string }, to: Label): void;

	// Memory: a base and a signed byte offset, or a base and an index
	load8(to: General, base: General, offset: number): void;
	load16(to: General, base: General, offset: number): void;
	load32(to: General, base: General, offset: number): void;
	load64(to: General, base: General, offset: number): void;
	/** Loads `a` from `offset` and `b` from behind it. One of them may be the base. */
	loadPair64(a: General, b: General, base: General, offset: number): void;
	/** The unsigned words at `offset` and behind it. `a` isn't `base`. */
	loadPair32(a: General, b: General, base: General, offset: number): void;
	store32(from: General, base: General, offset: number): void;
	store64(from: General, base: General, offset: number): void;
	loadDouble(to: Double, base: General, offset: number): void;
	storeDouble(from: Double, base: General, offset: number): void;
	/** Stores `a` at `offset` and `b` behind it. */
	storePair64(a: General, b: General, base: General, offset: number): void;
	storeZero64(base: General, offset: number): void;
	/** Clears pairs of words from `from` up to `end`, which is where `from` is then. */
	clearPairs(from: General, end: General): void;
	/** Clears the words at `offset` and behind it. */
	storeZeroPair64(base: General, offset: number): void;
	/** Clobbers TAG. */
	storeConstant32(value: number, base: General, offset: number): void;
	/** For any positive offset below 16 MiB, where the direct forms may not reach. */
	loadFar64(to: General, base: General, offset: number): void;
	/** Publishes `from` to other threads after everything stored before it. Clobbers TAG. */
	storeRelease64(from: General, base: General, offset: number): void;
	// An index counts elements in its low 32 bits, unsigned. The upper half may hold a tag,
	// since a boxed key arrives as it is. The index and a loaded result may be in TAG, and an
	// index there keeps its low 32 bits. No other operand may be, which each machine refuses.
	/** Clobbers TAG. `zeroExtendedIndex` promises the index's upper half is clear. */
	loadIndexed64(
		to: General,
		base: General,
		index: ElementIndex,
		zeroExtendedIndex?: true,
	): void;
	/** Clobbers TAG. `zeroExtendedIndex` as for `loadIndexed64`. */
	storeIndexed64(
		from: General,
		base: General,
		index: ElementIndex,
		zeroExtendedIndex?: true,
	): void;
	/** 8- and 16-bit kinds extend to 32 bits by their sign. Clobbers TAG. */
	loadInteger(kind: IntegerKind, to: General, base: General, index: ElementIndex): void;
	/** Clobbers TAG. */
	storeInteger(bytes: 1 | 2 | 4, from: General, base: General, index: ElementIndex): void;
	/** Reads a float of `bytes` as a double. Two bytes only where `Target.float16` holds. Clobbers TAG. */
	loadFloat(bytes: 2 | 4 | 8, to: Double, base: General, index: ElementIndex): void;
	/** Clobbers TAG and D3, which may be `from`. */
	storeFloat(bytes: 2 | 4 | 8, from: Double, base: General, index: ElementIndex): void;

	// The frame, by offset from its lowest address
	loadFrame(to: General, offset: number): void;
	/** The low half of a word of the frame; the upper half of `to` can be anything. */
	loadFrame32(to: General, offset: number): void;
	storeFrame(from: General, offset: number): void;
	storeFrameZero(offset: number): void;
	/** Is told each store to the frame, but for the registers that the prologue saves there. */
	onFrameStore?: (offset: number) => void;
	/** Stores registers in words that follow each other, the first at `offset`. */
	saveRegisters(registers: ReadonlyArray<General>, offset: number, first?: number): void;
	restoreRegisters(
		registers: ReadonlyArray<General>,
		offset: number,
		first?: number,
	): void;
	loadFrameDouble(to: Double, offset: number): void;
	storeFrameDouble(from: Double, offset: number): void;
	frameAddress(to: General, offset: number): void;

	// Integers
	add64(to: General, a: General, b: General): void;
	sub64(to: General, a: General, b: General): void;
	add64Immediate(to: General, a: General, imm: number): void;
	sub64Immediate(to: General, a: General, imm: number): void;
	/** Adds any positive int32. */
	addOffset64(to: General, a: General, offset: number): void;
	/** The low part of a nonnegative offset that fits the loads through `tail`. */
	loadDisplacement?(offset: number, tail: number): number;
	/** `a + (b << shift)`. A shift above 3 clobbers TAG, which may be `a` unless `to` is too. */
	add64Shifted(to: General, a: General, b: General, shift: number): void;
	/** `a` plus the unsigned low 32 bits of `b`, shifted by up to four. Clobbers TAG. */
	add64Index(to: General, a: General, b: General, shift?: number): void;
	/** `a` plus or minus the low 32 bits of `b`, with their sign or without. Clobbers TAG. */
	arithmeticExtended64(
		op: "add" | "sub",
		to: General,
		a: General,
		b: General,
		signed: boolean,
	): void;
	/**
	 * `index` = the position of the lowest set bit of `bits`, which isn't zero, and clears that
	 * bit. `index` isn't `bits`. Clobbers TAG.
	 */
	takeLowestBit64(index: General, bits: General): void;
	/** How many zeros the low half of `from` starts with. */
	leadingZeros32(to: General, from: General): void;
	/** The low 64 bits of the product. */
	multiply64(to: General, a: General, b: General): void;
	/** `a + b * c`. Clobbers TAG. */
	multiplyAdd64(to: General, a: General, b: General, c: General): void;
	/** The int32 in the low half of `from`, with its sign in the upper half. */
	signExtend64(to: General, from: General): void;
	/** Shifts zeros in. */
	shiftRight64(to: General, a: General, by: number): void;
	/** The `count` bits of `a` from bit `from`, below 32 of them. */
	bits64(to: General, a: General, from: number, count: number): void;
	/** Applies a sign-extended int32 mask that is an ARM64 logical immediate. */
	and64Immediate(to: General, a: General, mask: number): void;
	/** Applies a mask of a run of ones that may go on from the highest bit to the lowest. */
	and64Constant(to: General, a: General, mask: bigint): void;
	and32(to: General, a: General, b: General): void;
	or32(to: General, a: General, b: General): void;
	xor32(to: General, a: General, b: General): void;
	/**
	 * `a` and the int32 `bits` by `op`. False, with nothing emitted, where the target has no
	 * instruction that holds them.
	 */
	logical32Immediate(op: Logical, to: General, a: General, bits: number): boolean;
	/** `a` and `b` shifted by 1 to 31, by `op`. Clobbers TAG, which is no operand. */
	logicalShifted32(
		op: Logical,
		to: General,
		a: General,
		b: General,
		kind: Shift,
		by: number,
	): void;
	/** The `bits` bits of `a` from bit `from` on, which end at the highest one at most. */
	extractBits32(to: General, a: General, from: number, bits: number): void;
	/** As `extractBits32`, with the bits of `above` too, which are all above the field. Clobbers TAG. */
	placeBits32(to: General, a: General, from: number, bits: number, above: number): void;
	/** `a ^ (b >>> by | b << 64 - by)`. Clobbers TAG, which may be `b`. */
	xorRotated64(to: General, a: General, b: General, by: number): void;
	/** `to` is not `b`. */
	xor64(to: General, a: General, b: General): void;
	not32(to: General, a: General): void;
	/**
	 * The low bytes of `from`, as many as `kind` has, in the other order. 16-bit kinds extend
	 * to 32 bits by their sign, and the bits of `from` above them may be anything.
	 */
	swapBytes(kind: SwappedKind, to: General, from: General): void;
	/** The lowest `bits` bits of `a`. */
	lowBits32(to: General, a: General, bits: number): void;
	/** By the low five bits of `by`. Clobbers TAG, and T1 unless that holds `by`. */
	shift32(kind: Shift, to: General, a: General, by: General): void;
	/** By 1 to 31. */
	shift32Immediate(kind: Shift, to: General, a: General, by: number): void;
	/**
	 * The lowest 32 bits of `high` and `low` side by side, shifted to the right by 1 to 31. That
	 * rotates one register that is both. May clobber TAG.
	 */
	rotateRight32(to: General, high: General, low: General, by: number): void;
	// The checked forms branch to `overflow` when the int32 result is wrong. A sum or difference
	// is in `to` then as it wrapped, which may be an operand, but not `b` of a difference.
	// Otherwise `to` is no operand.
	add32(to: General, a: General, b: General, overflow?: Label): void;
	sub32(to: General, a: General, b: General, overflow?: Label): void;
	/** Leaves the upper half of `to` unspecified, but zero under a product in [0, 2^31). */
	multiply32(to: General, a: General, b: General, overflow?: Label): void;
	/** The multiply by an immediate leaves the upper half zero. */
	multiply32Immediate(to: General, a: General, imm: number, overflow?: Label): void;
	negate32(to: General, a: General, overflow?: Label): void;
	negate64(to: General, a: General): void;
	add32Immediate(to: General, a: General, imm: number, overflow?: Label): void;
	sub32Immediate(to: General, a: General, imm: number, overflow?: Label): void;
	/** `a - b`, or 0 when that is negative. `to` isn't `b`. */
	sub32OrZero(to: General, a: General, b: General): void;
	/** To `negative` when the 32-bit sum has its sign bit set, whether or not it overflowed. */
	add32UnlessNegative(to: General, a: General, imm: number, negative: Label): void;
	/** To `borrow` when unsigned `a` is below `imm`. */
	sub32UnlessBorrow(to: General, a: General, imm: number, borrow: Label): void;
	/**
	 * `b` isn't zero. INT32_MIN % -1 is 0. Clobbers T2, RET and ARG2. `a` may be in RET, and
	 * `to` in any of them.
	 */
	remainder32(to: General, a: General, b: General): void;
	/**
	 * `divisor` is positive, up to 2^31. `signed` is false when `a` can't be negative. Leaves the
	 * upper half of `to` unspecified. Clobbers TAG, T1, T2, RET and ARG2, and `to` may be in
	 * T2, RET or ARG2.
	 */
	remainder32Constant(to: General, a: General, divisor: number, signed: boolean): void;
	/** As `remainder32`. */
	remainder64(to: General, a: General, b: General): void;
	/** `divisor` is positive. Clobbers T1, RET and ARG2. `a` may be in RET, and `to` in RET or ARG2. */
	remainder64Constant(to: General, a: General, divisor: bigint): void;

	// Selects
	/** `to = relation(a, b) ? yes : no`, all 64 bits; `bits` says how much is compared. */
	select64(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		b: General,
		yes: General,
		no: General,
	): void;
	/** As `select64`, with an immediate as `branch32Immediate` takes it. */
	select64Immediate(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		imm: number,
		yes: General,
		no: General,
	): void;
	/** `to = relation(a, b) ? 1 : 0` for two int32s. */
	flag32(to: General, relation: Relation, a: General, b: General): void;
	/** As `flag32`, with an immediate as `branch32Immediate` takes it. */
	flag32Immediate(to: General, relation: Relation, a: General, imm: number): void;
	/** `to = test === 0 ? 0 : to`. */
	zeroUnless64(to: General, test: General): void;
	/** `if (to === was) to = by`. Clobbers TAG. */
	replaceConstant64(to: General, was: bigint, by: bigint): void;
	/**
	 * `to = a === imm ? base + offset : *(base + offset)` with a 32-bit `a`: where a record
	 * keeps data either in itself or behind a pointer at the same place. Clobbers `temp`.
	 */
	embeddedOrPointer(
		to: General,
		base: General,
		offset: number,
		a: General,
		imm: number,
		temp: General,
	): void;

	/**
	 * Operations with their right operand in a frame slot, held as in a register. A machine
	 * has all of these or none.
	 */
	arithmeticFrame?(
		op: "add" | "sub",
		bits: 32 | 64,
		to: General,
		a: General,
		offset: number,
		overflow?: Label,
	): void;
	branchFrame?(
		relation: Relation,
		bits: 32 | 64,
		a: General,
		offset: number,
		to: Label,
	): void;
	booleanFrame?(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		offset: number,
	): void;

	// Boxed values
	/** Whether `a` has that class. TAG gets the sign-extended upper 16 bits of `a`. */
	branchClass(a: General, valueClass: number, is: boolean, to: Label): void;
	/** `branchClass` for the signed class already in TAG. Keeps TAG. */
	branchOtherClass(valueClass: number, is: boolean, to: Label): void;
	/**
	 * `to` = the payload of `a` when `a` has that class, and else to `other`, where
	 * `branchMissedClass` can ask for another one. That is the class of a string, a BigInt or
	 * an object. `to` isn't `a`, and has nothing of use at `other`. Clobbers TAG.
	 */
	takeClass(to: General, a: General, valueClass: number, other: Label): void;
	/**
	 * `takeClass` of the string `a`, which goes to `other` as well unless `index` is an int32.
	 * `to` isn't `index` either.
	 */
	takeStringAt(to: General, a: General, index: General, other: Label): void;
	/** `branchOtherClass` for a value that `takeClass` found not to have class `missed`. Keeps TAG. */
	branchMissedClass(missed: number, valueClass: number, is: boolean, to: Label): void;
	/** Whether `a` is an int32. Clobbers TAG. */
	branchInt32(a: General, is: boolean, to: Label): void;
	/** Clobbers TAG. */
	branchUnlessNumber(a: General, to: Label): void;
	/** To `to` unless `a` is an int32 that isn't negative. Clobbers TAG. */
	branchUnlessIndex(a: General, to: Label): void;
	/** Clobbers TAG. */
	boxInt32(to: General, from: General): void;
	/** As `boxInt32`, for an int32 that a 32-bit operation wrote. Clobbers TAG. */
	tagInt32(to: General, from?: General): void;
	/** The runtime's one form of a Number: an int32 where it fits and isn't -0, and one NaN. Clobbers TAG. */
	box(to: General, from: Double): void;
	/**
	 * A boxed Number as a double, branching to `notNumber` if supplied and the word is
	 * another type. A read expecting int32 words may emit the double path out of line.
	 * Clobbers TAG.
	 */
	unbox(
		to: Double,
		from: General,
		notNumber?: Label,
		deferDouble?: (emit: () => void) => void,
	): void;
	payload(to: General, from: General): void;
	/** An object of the pointer in `from`, or zero for a null pointer. */
	boxPointerOrZero(to: General, from: General): void;
	/** The reference to the cell at `from` in the class that has `least` as its first value. Clobbers TAG. */
	boxPointer(to: General, from: General, least: bigint): void;
	// A comparison as a boxed boolean. Clobbers `temp`.
	boolean(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		b: General,
		temp: General,
	): void;
	booleanImmediate(
		to: General,
		relation: Relation,
		bits: 32 | 64,
		a: General,
		imm: number,
		temp: General,
	): void;
	booleanDouble(to: General, test: DoubleTest, a: Double, b: Double, temp: General): void;

	// Doubles
	addDouble(to: Double, a: Double, b: Double): void;
	subDouble(to: Double, a: Double, b: Double): void;
	multiplyDouble(to: Double, a: Double, b: Double): void;
	divideDouble(to: Double, a: Double, b: Double): void;
	/** As `Math.min` and `Math.max`: a NaN wins, and -0 is below 0. */
	minDouble(to: Double, a: Double, b: Double): void;
	maxDouble(to: Double, a: Double, b: Double): void;
	negateDouble(to: Double, from: Double): void;
	absDouble(to: Double, from: Double): void;
	sqrtDouble(to: Double, from: Double): void;
	/** The nearest value with single precision, still as a double. */
	roundToSingle(to: Double, from: Double): void;
	/** As the `Math` function, with its zero signs. Clobbers TAG, D1, D3 and D4. */
	round(kind: Rounding, to: Double, from: Double): void;
	int32ToDouble(to: Double, from: General): void;
	/** Clobbers TAG. */
	uint32ToDouble(to: Double, from: General): void;
	int64ToDouble(to: Double, from: General): void;
	/** Truncates a double that is not above the int32 range. One below it or a NaN gives 0 or less. */
	truncateToInt32(to: General, from: Double): void;
	/** ToInt32 of any double, without a call. Clobbers TAG, T1, D0 and D1. `to` may be T1. */
	toInt32(to: General, from: Double): void;
	/** To `fail` unless the double is an integer in the int64 range. 2^63 fails, -2^63 doesn't. Clobbers TAG and D3. */
	toInt64Exact(to: General, from: Double, fail: Label): void;
	/** ToUint8Clamp: ties go to even and a NaN becomes 0. Clobbers TAG. */
	clampToUint8(to: General, from: Double): void;

	// Calls and the frame's own shape. Positions count the arguments of a compiled call or a helper.
	/**
	 * Binds `returnsTo` where the call returns to, by which a stack walk finds the site.
	 * `entryOffset` is that of an entry behind the start of the function.
	 */
	call(symbol: string, returnsTo?: Label, entryOffset?: number): void;
	/**
	 * Calls code of the pack that calls nothing itself, from an entry that has no frame. `home`
	 * keeps the address that the entry returns to, where the machine has that in a register.
	 */
	callFromEntry(symbol: string, home: Double): void;
	/** Calls the code at the address in `to`. */
	callRegister(to: General, returnsTo?: Label): void;
	/** The byte offset of a bound label, which is only known once the code is finished. */
	labelOffset(label: Label): number;
	/** Goes on in other code, which returns where this code would. Only code of the pack does. */
	continueAt(symbol: string): void;
	/**
	 * The same for code that writes to the `Target.stackArguments` of its caller, whether or not
	 * this code's caller keeps any.
	 */
	continueAtLikeSite(symbol: string): void;
	continueAtRegister(to: General): void;
	/**
	 * One without a register goes to the lowest words of the frame, `Target.stackArguments`
	 * bytes of them. A shared body replaces the ones that its site passed.
	 */
	passArgument(position: number, from: General): void;
	passArgumentConstant(position: number, value: bigint): void;
	/** Puts a constant where the argument at `position` came in, for `storeIncomingArgument`. */
	replaceIncomingArgument(position: number, value: bigint): void;
	/** Keeps the argument that came in at `position` in the frame. */
	storeIncomingArgument(position: number, offset: number): void;
	/** Saves the caller's frame pointer and return address and points the frame pointer here. */
	enterFrame(): void;
	/** To `fits` when `size` more bytes stay above the limit in the VM. Clobbers TAG and T0. */
	branchIfFrameFits(limitOffset: number, size: number, fits: Label): void;
	/**
	 * Reserves the frame, touching every page on the way. Returns how many registers it
	 * saved at the base while reserving, so the caller can start its separate saves after those.
	 */
	allocateFrame(size: number, savedAtBase?: ReadonlyArray<General>): number;
	/** Undoes both and returns to the caller. */
	leaveFrame(): void;
	/** To `below` when the stack pointer is below the limit in the VM. Clobbers TAG. */
	branchStackBelow(limitOffset: number, below: Label): void;
	/** To `reached` when the frame record is at or above the address in the VM. Clobbers TAG. */
	branchFrameAtOrAbove(limitOffset: number, reached: Label): void;

	// Bodies that sites of this function share. They run on the frame of the site that called them.
	callLocal(body: Label, returnsTo?: Label): void;
	/** At the first instruction of a body. */
	beginShared(): void;
	/** Links a frame for the call, so that a stack walk finds the site by where the body returns. */
	callFromShared(symbol: string): void;
	returnFromShared(): void;
	/** Leaves the body and the site for `to`. */
	leaveShared(to: Label): void;
	/** Leaves the body and the site for `to`, a `near` label, unless a byte in the VM is zero. Clobbers TAG. */
	leaveSharedUnlessZero(byteOffset: number, to: Label): void;

	/**
	 * The code, whose length suits a table of 32-bit numbers behind it. Throws `BranchRange`
	 * when a branch doesn't reach and a machine of a longer `Reach` would.
	 */
	finish(): MachineCode<Relocation>;
}

/** The function has to be emitted again by a machine of a longer `Reach`. */
export class BranchRange extends Error {}

/** How far the branches of a function go. The shorter ones take fewer instructions. */
export const Reach = { short: 0, usual: 1, any: 2 } as const;
export type Reach = (typeof Reach)[keyof typeof Reach];
