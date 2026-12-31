import { KEPT_REGISTERS, keptDoubles } from "../abi.ts";
import type {
	Double,
	ElementIndex,
	General,
	IntegerKind,
	Label,
	Logical,
	Roles,
	Rounding,
	Relation,
	Shift,
} from "../machine.ts";
import { registerPool } from "../regalloc.ts";
import type { Target } from "../target.ts";
import { FP, fmovImm, movk, movz } from "./assembler.ts";
import type { Relocation } from "./assembler.ts";
import { Arm64Machine } from "./machine.ts";

/**
 * As x64 has them, where one register plays several of these parts: x8 stands for rax, x0
 * to x5 for the argument registers, x7 for r10 and x16 for r11. A third argument of a compiled
 * function is in x6, where the runtime passes it.
 */
const roles: Roles = {
	ARGS: [0, 1, 2, 3, 4, 5],
	RET: 8,
	ENTRY: [2, 3, 6, 5],
	CELL: 4,
	ROW: 5,
	WORD: 0,
	LOADED: 7,
	ELEMENTS: 8,
	CALLEE: 5,
	T0: 8,
	T1: 3,
	T2: 2,
	DIVIDEND: 4,
	TAG: 16,
	SPARE: 16,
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
const { ARGS, RET, T0, T1, T2, TAG, D0, D1, D2, D3, D4 } = roles;
const ARG2 = ARGS[2];

const registers = {
	general: registerPool([ARGS[1], ARGS[0]], [19, 21, 22, 23]),
	double: registerPool(
		KEPT_REGISTERS.arm64.double.slice(0, KEPT_REGISTERS.x64.double.length),
		[],
	),
};
const noRegisters = { general: registerPool([], []), double: registerPool([], []) };

/** With x6 and x7, which pass arguments 7 and 8. */
const LOST_IN_CALLS = [...ARGS, 6, 7, TAG];
const SCRATCH_DOUBLES = [D1, D2, D3, D4, roles.SLOT_DOUBLE, roles.CYCLE_DOUBLE];

const LOST_DOUBLES = [...SCRATCH_DOUBLES, ...registers.double.all];

/** Neither zero, a value class nor an address that is mapped. */
const GARBAGE = 0x5a5a;

/**
 * Overwrites everything that the contract lets an operation change, on every edge, so that
 * code which reads a clobber fails on the target that leaves it alone too.
 */
class NarrowArm64Machine extends Arm64Machine {
	#spoil(general: ReadonlyArray<General>, double: ReadonlyArray<Double> = []): void {
		for (const register of general) this.emit(movz(register, GARBAGE, 0));
		for (const register of double) this.emit(fmovImm(register, GARBAGE & 0xff));
	}

	#spoilBut(
		to: number,
		general: ReadonlyArray<General>,
		double: ReadonlyArray<Double> = [],
	): void {
		this.#spoil(
			general.filter((register) => register !== to),
			double,
		);
	}

	/** Runs `operation`, then `spoil` whether or not it branched, and only then goes to `to`. */
	#onBothEdges(to: Label, operation: (to: Label) => void, spoil: () => void): void {
		const taken = this.label();
		const done = this.label();
		operation(taken);
		spoil();
		this.jump(done);
		this.bind(taken);
		spoil();
		this.jump(to);
		this.bind(done);
	}

	override branch64Constant(
		relation: Relation,
		a: General,
		value: bigint,
		temp: General,
		to: Label,
	): void {
		this.#onBothEdges(
			to,
			(label) => super.branch64Constant(relation, a, value, temp, label),
			() => this.#spoil([temp, TAG]),
		);
	}

	override constantDouble(to: Double, value: number): void {
		super.constantDouble(to, value);
		this.#spoil([TAG]);
	}

	override storeConstant32(value: number, base: General, offset: number): void {
		super.storeConstant32(value, base, offset);
		this.#spoil([TAG]);
	}

	override storeRelease64(from: General, base: General, offset: number): void {
		super.storeRelease64(from, base, offset);
		this.#spoil([TAG]);
	}

	override loadIndexed64(to: General, base: General, index: ElementIndex): void {
		super.loadIndexed64(to, base, index);
		if (index === TAG) this.#spoilIndex(to);
		else this.#spoilBut(to, [TAG]);
	}

	override storeIndexed64(from: General, base: General, index: ElementIndex): void {
		super.storeIndexed64(from, base, index);
		if (index === TAG) this.#spoilIndex();
		else this.#spoil([TAG]);
	}

	override loadInteger(
		kind: IntegerKind,
		to: General,
		base: General,
		index: ElementIndex,
	): void {
		super.loadInteger(kind, to, base, index);
		if (index === TAG) this.#spoilIndex(to);
		else this.#spoilBut(to, [TAG]);
	}

	override storeInteger(
		bytes: 1 | 2 | 4,
		from: General,
		base: General,
		index: ElementIndex,
	): void {
		super.storeInteger(bytes, from, base, index);
		if (index === TAG) this.#spoilIndex();
		else this.#spoil([TAG]);
	}

	override loadFloat(
		bytes: 2 | 4 | 8,
		to: Double,
		base: General,
		index: ElementIndex,
	): void {
		super.loadFloat(bytes, to, base, index);
		if (index === TAG) this.#spoilIndex();
		else this.#spoil([TAG]);
	}

	override storeFloat(
		bytes: 2 | 4 | 8,
		from: Double,
		base: General,
		index: ElementIndex,
	): void {
		super.storeFloat(bytes, from, base, index);
		if (index === TAG) this.#spoilIndex();
		else this.#spoil([TAG]);
		this.#spoil([], [D3]);
	}

	/** An index in TAG keeps its low half only. */
	#spoilIndex(to?: General): void {
		if (to !== TAG) this.#spoilUpperHalf(TAG);
	}

	#spoilUpperHalf(register: General): void {
		this.emit(movk(register, GARBAGE, 3));
	}

	override add64Shifted(to: General, a: General, b: General, shift: number): void {
		super.add64Shifted(to, a, b, shift);
		if (shift > 3) this.#spoilBut(to, [TAG]);
	}

	override takeLowestBit64(index: General, bits: General): void {
		super.takeLowestBit64(index, bits);
		this.#spoil([TAG]);
	}

	override multiplyAdd64(to: General, a: General, b: General, c: General): void {
		super.multiplyAdd64(to, a, b, c);
		this.#spoilBut(to, [TAG]);
	}

	override boxPointer(to: General, from: General, least: bigint): void {
		super.boxPointer(to, from, least);
		this.#spoilBut(to, [TAG]);
	}

	override add64Index(to: General, a: General, b: General): void {
		super.add64Index(to, a, b);
		this.#spoil([TAG]);
	}

	override arithmeticExtended64(
		op: "add" | "sub",
		to: General,
		a: General,
		b: General,
		signed: boolean,
	): void {
		super.arithmeticExtended64(op, to, a, b, signed);
		this.#spoil([TAG]);
	}

	override shift32(kind: Shift, to: General, a: General, by: General): void {
		super.shift32(kind, to, a, by);
		this.#spoilBut(to, by === T1 ? [TAG] : [TAG, T1]);
	}

	override logicalShifted32(
		op: Logical,
		to: General,
		a: General,
		b: General,
		kind: Shift,
		by: number,
	): void {
		super.logicalShifted32(op, to, a, b, kind, by);
		this.#spoil([TAG]);
	}

	override rotateRight32(to: General, high: General, low: General, by: number): void {
		super.rotateRight32(to, high, low, by);
		this.#spoil([TAG]);
	}

	override remainder32(to: General, a: General, b: General): void {
		super.remainder32(to, a, b);
		this.#spoilBut(to, [T2, RET, ARG2]);
	}

	override remainder32Constant(
		to: General,
		a: General,
		divisor: number,
		signed: boolean,
	): void {
		super.remainder32Constant(to, a, divisor, signed);
		this.#spoilBut(to, [TAG, T1, T2, RET, ARG2]);
		this.#spoilUpperHalf(to);
	}

	override remainder64(to: General, a: General, b: General): void {
		super.remainder64(to, a, b);
		this.#spoilBut(to, [T2, RET, ARG2]);
	}

	override remainder64Constant(to: General, a: General, divisor: bigint): void {
		super.remainder64Constant(to, a, divisor);
		this.#spoilBut(to, [T1, RET, ARG2]);
	}

	override replaceConstant64(to: General, was: bigint, by: bigint): void {
		super.replaceConstant64(to, was, by);
		this.#spoil([TAG]);
	}

	override embeddedOrPointer(
		to: General,
		base: General,
		offset: number,
		a: General,
		imm: number,
		temp: General,
	): void {
		super.embeddedOrPointer(to, base, offset, a, imm, temp);
		this.#spoil([temp]);
	}

	override branchOtherClass(valueClass: number, is: boolean, to: Label): void {
		this.#onBothEdges(
			to,
			(label) => super.branchOtherClass(valueClass, is, label),
			() => this.#spoil([TAG]),
		);
	}

	override branchUnlessNumber(a: General, to: Label): void {
		this.#onBothEdges(
			to,
			(label) => super.branchUnlessNumber(a, label),
			() => this.#spoil([TAG]),
		);
	}

	override branchUnlessIndex(a: General, to: Label): void {
		this.#onBothEdges(
			to,
			(label) => super.branchUnlessIndex(a, label),
			() => this.#spoil([TAG]),
		);
	}

	override boxInt32(to: General, from: General): void {
		super.boxInt32(to, from);
		this.#spoilBut(to, [TAG]);
	}

	override box(to: General, from: Double): void {
		super.box(to, from);
		this.#spoil([TAG]);
	}

	override unbox(
		...[to, from, notNumber, deferDouble]: Parameters<Arm64Machine["unbox"]>
	): void {
		if (notNumber === undefined) {
			super.unbox(to, from, undefined, deferDouble);
			this.#spoil([TAG]);
			return;
		}
		this.#onBothEdges(
			notNumber,
			(label) => super.unbox(to, from, label, deferDouble),
			() => this.#spoil([TAG]),
		);
	}

	override boolean(
		...[to, relation, bits, a, b, temp]: Parameters<Arm64Machine["boolean"]>
	): void {
		super.boolean(to, relation, bits, a, b, temp);
		this.#spoil([temp]);
	}

	override booleanImmediate(
		...[to, relation, bits, a, imm, temp]: Parameters<Arm64Machine["booleanImmediate"]>
	): void {
		super.booleanImmediate(to, relation, bits, a, imm, temp);
		this.#spoil([temp]);
	}

	override booleanDouble(
		...[to, test, a, b, temp]: Parameters<Arm64Machine["booleanDouble"]>
	): void {
		super.booleanDouble(to, test, a, b, temp);
		this.#spoil([temp]);
	}

	override round(kind: Rounding, to: Double, from: Double): void {
		super.round(kind, to, from);
		this.#spoil(
			[TAG],
			[D1, D3, D4].filter((register) => register !== to),
		);
	}

	override uint32ToDouble(to: Double, from: General): void {
		super.uint32ToDouble(to, from);
		this.#spoil([TAG]);
	}

	override toInt32(to: General, from: Double): void {
		super.toInt32(to, from);
		this.#spoilBut(to, [TAG, T1], [D0, D1]);
	}

	override toInt64Exact(to: General, from: Double, fail: Label): void {
		this.#onBothEdges(
			fail,
			(label) => super.toInt64Exact(to, from, label),
			() => this.#spoilBut(to, [TAG], [D3]),
		);
	}

	override clampToUint8(to: General, from: Double): void {
		super.clampToUint8(to, from);
		this.#spoilBut(to, [TAG]);
	}

	/** AAPCS64 returns in x0, where the lowering expects nothing. */
	#afterCall(symbol?: string): void {
		if (symbol?.endsWith("_kept_narrow")) {
			this.#spoil(
				LOST_IN_CALLS.filter((reg) => reg !== ARGS[1] && reg !== ARGS[0]),
				SCRATCH_DOUBLES,
			);
		} else {
			this.move64(RET, 0);
			this.#spoil(
				LOST_IN_CALLS,
				symbol !== undefined && keptDoubles(symbol) ? SCRATCH_DOUBLES : LOST_DOUBLES,
			);
		}
	}

	override call(symbol: string, returnsTo?: Label, entryOffset?: number): void {
		super.call(symbol, returnsTo, entryOffset);
		this.#afterCall(symbol);
	}

	override callRegister(to: General, returnsTo?: Label): void {
		super.callRegister(to, returnsTo);
		this.#afterCall();
	}

	override callFromShared(symbol: string): void {
		super.callFromShared(symbol);
		this.#afterCall(symbol);
	}

	override branchIfFrameFits(limitOffset: number, size: number, fits: Label): void {
		this.#onBothEdges(
			fits,
			(label) => super.branchIfFrameFits(limitOffset, size, label),
			() => this.#spoil([TAG, T0]),
		);
	}

	override leaveFrame(): void {
		this.move64(0, RET);
		super.leaveFrame();
	}

	override branchStackBelow(limitOffset: number, below: Label): void {
		this.#onBothEdges(
			below,
			(label) => super.branchStackBelow(limitOffset, label),
			() => this.#spoil([TAG]),
		);
	}

	override branchFrameAtOrAbove(limitOffset: number, reached: Label): void {
		this.#onBothEdges(
			reached,
			(label) => super.branchFrameAtOrAbove(limitOffset, label),
			() => this.#spoil([TAG]),
		);
	}

	override branch64At(
		relation: Relation,
		a: General,
		base: General,
		offset: number,
		_temp: General,
		to: Label,
	): void {
		super.branch64At(relation, a, base, offset, 17, to);
		this.#spoil([17]);
	}

	override leaveSharedUnlessZero(byteOffset: number, to: Label): void {
		this.#onBothEdges(
			to,
			(label) => super.leaveSharedUnlessZero(byteOffset, label),
			() => this.#spoil([TAG]),
		);
	}
}

/**
 * `target` with the few registers of x64, on hardware that runs ARM64: what tests compare
 * with other allocations to find code that relies on a register the contract gives away.
 * With `spillOnly` every operand passes through the roles, which the few kept registers
 * otherwise hide in a small function.
 */
export function narrowArm64(
	target: Target<Relocation>,
	spillOnly: boolean,
): Target<Relocation> {
	return {
		...target,
		registers: spillOnly ? noRegisters : registers,
		roles,
		sharedCode: false,
		comparesMemory: true,
		narrowEntries: true,
		wordRegister: ARGS[0],
		machine: (reach) => new NarrowArm64Machine(reach, target.float16),
	};
}
