import {
	addImm,
	addsW,
	addsWImm,
	asr,
	Assembler,
	cmnImm,
	cmp,
	cmpSxtw,
	cmpWImm,
	Cond,
	FP,
	LR,
	ldpPost,
	ldr,
	mov,
	movW,
	movz,
	orr,
	orrW,
	RET,
	SP,
	smull,
	stpPre,
	str,
	subImm,
	subsWImm,
	tstByte,
} from "./arm64.ts";
import type { ExternalBranch } from "./arm64.ts";
import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { HELPERS } from "./source.ts";

/**
 * Lowers one family to A64 for the runtime's `MalCompiledFunction` ABI (AAPCS64):
 * x0 vm, x1 this, x2 args, w3 arg_count, x4 new_target, x5 env, x6 callee,
 * x7 entry_state; the result returns in x0 and a throw is reported through the
 * runtime's pending exception, which is tested after every call that can throw.
 *
 * This is the spill-everything reference backend: every SSA value owns a stack
 * slot, so values stay visible to the runtime's conservative stack scan across
 * helper calls, and no register allocator is needed. Arithmetic takes an inline
 * int32 fast path and leaves everything else, including overflow and -0, to the
 * runtime's generic helper on an out-of-line path.
 */

const VALUE_UNDEFINED = 0xfff9_0000_0000_0003n;
const VALUE_NAN = 0x7ff8_0000_0000_0000n;
const INT32_TAG_HIGH = 0xfff8;
/** `value >> 48` (arithmetic) of an int32-tagged value. */
const INT32_CLASS = -8;
const STATIC_CLASS_HIGH = 0xfff9;

/** The runtime's canonical boxing: int32 when integral and in range (never -0), one NaN. */
export function boxNumber(value: number): bigint {
	if (
		Number.isInteger(value) &&
		value >= -(2 ** 31) &&
		value < 2 ** 31 &&
		!Object.is(value, -0)
	) {
		return 0xfff8_0000_0000_0000n | BigInt(value >>> 0);
	}
	if (Number.isNaN(value)) return VALUE_NAN;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value, true);
	return view.getBigUint64(0, true);
}

function int32Constant(ir: FamilyIr, value: number): number | undefined {
	if (ir.op[value] !== Op.Number) return undefined;
	const number = ir.constants[ir.a[value]!]!;
	const boxed = boxNumber(number);
	return boxed >> 48n === 0xfff8n ? number : undefined;
}

export interface MachineFunction {
	readonly code: Uint8Array;
	readonly externals: ReadonlyArray<ExternalBranch>;
	readonly frameSize: number;
}

export class CodegenLimit extends Error {
	readonly position: number;

	constructor(message: string, position: number) {
		super(message);
		this.position = position;
	}
}

/** Largest frame a single `sub sp, sp, #imm` reserves; larger families are rejected. */
const MAX_FRAME = 4080;

export function generate(
	ir: FamilyIr,
	resolveCallee: (index: number) => string,
): MachineFunction {
	let maxArguments = 0;
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] === Op.Call || ir.op[index] === Op.ConsoleLog) {
			maxArguments = Math.max(maxArguments, ir.c[index]!);
		}
	}
	const outgoing = maxArguments * 8;
	const vmSlot = outgoing;
	const argsSlot = outgoing + 8;
	const argcSlot = outgoing + 16;
	const slot = (value: number) => outgoing + 24 + value * 8;
	const frameSize = Math.ceil(slot(ir.length) / 16) * 16;
	if (frameSize > MAX_FRAME) {
		throw new CodegenLimit(
			`unsupported function size: ${ir.length} operations need a ${frameSize}-byte frame (limit ${MAX_FRAME})`,
			ir.position[0] ?? 0,
		);
	}

	const asm = new Assembler();
	const exit = asm.label();
	const throwExit = asm.label();
	const cold: Array<() => void> = [];

	const checkException = () => {
		asm.emit(ldr(0, SP, vmSlot));
		asm.bl(HELPERS.exceptionPending);
		asm.emit(tstByte(0));
		asm.bcond(Cond.NE, throwExit);
	};
	const requireInt32 = (reg: number, slow: number) => {
		asm.emit(asr(12, reg, 48), cmnImm(12, -INT32_CLASS));
		asm.bcond(Cond.NE, slow);
	};
	const boxInt32 = (reg: number) => {
		asm.emit(movz(13, INT32_TAG_HIGH, 3), orr(reg, reg, 13));
	};
	const storeArguments = (index: number) => {
		const start = ir.b[index]!;
		for (let argument = 0; argument < ir.c[index]!; argument++) {
			asm.emit(
				ldr(9, SP, slot(ir.operands[start + argument]!)),
				str(9, SP, argument * 8),
			);
		}
	};
	/** A generic helper call on the cold path, then a jump back to the hot path. */
	const slowBinary = (index: number, helper: string, slow: number, resume: number) => {
		cold.push(() => {
			asm.bind(slow);
			asm.emit(
				ldr(0, SP, vmSlot),
				ldr(1, SP, slot(ir.a[index]!)),
				ldr(2, SP, slot(ir.b[index]!)),
			);
			asm.bl(helper);
			asm.emit(str(0, SP, slot(index)));
			checkException();
			asm.b(resume);
		});
	};

	asm.emit(stpPre(FP, LR, SP, -16), addImm(FP, SP, 0), subImm(SP, SP, frameSize));
	asm.emit(str(0, SP, vmSlot));
	if (ir.params > 0) asm.emit(str(2, SP, argsSlot), str(3, SP, argcSlot));

	for (let index = 0; index < ir.length; index++) {
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		switch (ir.op[index]) {
			case Op.Param: {
				const done = asm.label();
				asm.movConstant(11, VALUE_UNDEFINED);
				asm.emit(ldr(9, SP, argcSlot), cmpWImm(9, a));
				asm.bcond(Cond.LE, done);
				asm.emit(ldr(10, SP, argsSlot), ldr(11, 10, a * 8));
				asm.bind(done);
				asm.emit(str(11, SP, slot(index)));
				break;
			}
			case Op.Number:
				asm.movConstant(9, boxNumber(ir.constants[a]!));
				asm.emit(str(9, SP, slot(index)));
				break;
			case Op.Undefined:
				asm.movConstant(9, VALUE_UNDEFINED);
				asm.emit(str(9, SP, slot(index)));
				break;
			case Op.Add:
			case Op.Mul: {
				const slow = asm.label();
				const resume = asm.label();
				const left = int32Constant(ir, a);
				const right = int32Constant(ir, b);
				if (left === undefined) {
					asm.emit(ldr(9, SP, slot(a)));
					requireInt32(9, slow);
				} else asm.movInt32(9, left);
				const isAdd = ir.op[index] === Op.Add;
				if (isAdd && right !== undefined && right >= 0 && right < 4096) {
					asm.emit(addsWImm(11, 9, right));
				} else if (isAdd && right !== undefined && right < 0 && right > -4096) {
					asm.emit(subsWImm(11, 9, -right));
				} else {
					if (right === undefined) {
						asm.emit(ldr(10, SP, slot(b)));
						requireInt32(10, slow);
					} else asm.movInt32(10, right);
					if (isAdd) asm.emit(addsW(11, 9, 10));
				}
				if (isAdd) {
					asm.bcond(Cond.VS, slow);
				} else {
					// The product must fit in int32, and a zero product is -0 when either
					// factor is negative, which only the double path can represent.
					const box = asm.label();
					asm.emit(smull(11, 9, 10), cmpSxtw(11, 11));
					asm.bcond(Cond.NE, slow);
					asm.cbnzW(11, box);
					asm.emit(orrW(12, 9, 10));
					asm.tbnz(12, 31, slow);
					asm.bind(box);
					asm.emit(movW(11, 11));
				}
				boxInt32(11);
				asm.emit(str(11, SP, slot(index)));
				asm.bind(resume);
				slowBinary(index, isAdd ? HELPERS.add : HELPERS.mul, slow, resume);
				break;
			}
			case Op.ToNumber: {
				const slow = asm.label();
				const resume = asm.label();
				asm.emit(ldr(9, SP, slot(a)), movz(12, STATIC_CLASS_HIGH, 3), cmp(9, 12));
				asm.bcond(Cond.HS, slow);
				asm.emit(str(9, SP, slot(index)));
				asm.bind(resume);
				cold.push(() => {
					asm.bind(slow);
					asm.emit(ldr(0, SP, vmSlot), ldr(1, SP, slot(a)));
					asm.bl(HELPERS.toNumber);
					asm.emit(str(0, SP, slot(index)));
					checkException();
					asm.b(resume);
				});
				break;
			}
			case Op.ProcessArgv:
				asm.emit(ldr(0, SP, vmSlot));
				asm.movInt32(1, a);
				asm.bl(HELPERS.processArgv);
				asm.emit(str(0, SP, slot(index)));
				// Allocating the argument string can fail and throw.
				checkException();
				break;
			case Op.Call:
				storeArguments(index);
				asm.emit(ldr(0, SP, vmSlot));
				asm.movConstant(1, VALUE_UNDEFINED);
				asm.emit(addImm(2, SP, 0));
				asm.movInt32(3, ir.c[index]!);
				asm.emit(mov(4, 1), movz(5, 0, 0), mov(6, 1), movz(7, 0, 0));
				asm.bl(resolveCallee(a));
				asm.emit(str(0, SP, slot(index)));
				checkException();
				break;
			case Op.ConsoleLog:
				storeArguments(index);
				asm.emit(ldr(0, SP, vmSlot), addImm(1, SP, 0));
				asm.movInt32(2, ir.c[index]!);
				asm.bl(HELPERS.consoleLog);
				asm.movConstant(9, VALUE_UNDEFINED);
				asm.emit(str(9, SP, slot(index)));
				checkException();
				break;
			case Op.Return:
				asm.emit(ldr(0, SP, slot(a)));
				break;
			default:
				throw new Error(`unknown operation ${ir.op[index]} in ${ir.name}`);
		}
	}

	asm.bind(exit);
	asm.emit(addImm(SP, FP, 0), ldpPost(FP, LR, SP, 16), RET);
	asm.bind(throwExit);
	asm.movConstant(0, VALUE_UNDEFINED);
	asm.b(exit);
	for (const emitCold of cold) emitCold();

	const { code, externals } = asm.finish();
	return { code, externals, frameSize };
}
