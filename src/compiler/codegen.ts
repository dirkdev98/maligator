import {
	BinaryCode,
	boxNumber,
	CAPTURE_SLOTS_OFFSET,
	HELPERS,
	INT32_CLASS,
	Value,
} from "./abi.ts";
import {
	addImm,
	addImmHigh,
	addsW,
	asr,
	Assembler,
	cmnImm,
	cmp,
	cmpSxtw,
	cmpW,
	cmpWImm,
	Cond,
	cset,
	FP,
	LR,
	ldpPost,
	ldr,
	lsr,
	mov,
	movSp,
	movW,
	msubW,
	negsW,
	orr,
	orrW,
	RET,
	sdivW,
	SP,
	smull,
	stpPre,
	str,
	sub,
	subImm,
	subImmHigh,
	subsW,
	tstByte,
	ZR,
} from "./arm64.ts";
import type { Condition, Register, Relocation } from "./arm64.ts";
import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * Lowers one family to A64 for the runtime's `MalCompiledFunction` ABI (AAPCS64):
 * x0 vm, x1 this, x2 args, w3 arg_count, x4 new_target, x5 env, x6 callee,
 * x7 entry_state; the result returns in x0, and a throw is reported through the
 * runtime's pending exception, tested after every helper that can throw. The entry
 * body is `mal_app_main(vm)` and reads only x0.
 *
 * This is the spill-everything reference backend: every SSA value owns a frame
 * slot, so values stay visible to the runtime's conservative stack scan across
 * helper calls and no register allocator is needed. Arithmetic and comparisons
 * take an inline int32 path and leave everything else, including overflow and -0,
 * to the runtime's generic helper.
 */

export interface CodegenInputs {
	/** The symbol each `callees` entry links to. */
	readonly callee: (index: number) => string;
	/** The definition row symbol of each `closures` entry. */
	readonly definition: (index: number) => string;
	/** In an owner: the binding held by each capture vector slot. */
	readonly layout: ReadonlyArray<string>;
	/** In a closure: the vector slot of each owner binding it reads. */
	readonly slots: ReadonlyMap<string, number>;
}

export interface MachineFunction {
	readonly code: Uint8Array;
	readonly relocations: ReadonlyArray<Relocation>;
	readonly frameSize: number;
}

export class CodegenLimit extends Error {
	readonly position: number;

	constructor(message: string, position: number) {
		super(message);
		this.position = position;
	}
}

/** `add x17, sp, #imm, lsl 12` reaches 16 MiB; a larger frame is rejected. */
const MAX_FRAME = 4095 * 4096;
/** Largest SP-relative offset `ldr`/`str` encode directly. */
const DIRECT_OFFSET = 4095 * 8;
const PROBE_STEP = 4096;
const SCRATCH = 17;

const BINARY_CODES: Readonly<Record<number, number>> = {
	[Op.Add]: BinaryCode.add,
	[Op.Sub]: BinaryCode.sub,
	[Op.Mul]: BinaryCode.mul,
	[Op.Div]: BinaryCode.div,
	[Op.Mod]: BinaryCode.mod,
	[Op.Lt]: BinaryCode.lt,
	[Op.Le]: BinaryCode.le,
	[Op.Gt]: BinaryCode.gt,
	[Op.Ge]: BinaryCode.ge,
	[Op.Eq]: BinaryCode.eq,
	[Op.Ne]: BinaryCode.ne,
	[Op.StrictEq]: BinaryCode.strictEq,
	[Op.StrictNe]: BinaryCode.strictNe,
};

const COMPARISONS: Readonly<Record<number, Condition>> = {
	[Op.Lt]: Cond.LT,
	[Op.Le]: Cond.LE,
	[Op.Gt]: Cond.GT,
	[Op.Ge]: Cond.GE,
	[Op.Eq]: Cond.EQ,
	[Op.Ne]: Cond.NE,
	[Op.StrictEq]: Cond.EQ,
	[Op.StrictNe]: Cond.NE,
};

export function generate(ir: FamilyIr, inputs: CodegenInputs): MachineFunction {
	// Frame, from SP up: outgoing arguments, the saved entry registers, a staging area
	// for jump arguments, destructuring outputs, then one slot per operation.
	let outgoing = 0;
	let jumpArguments = 0;
	const regions = new Map<number, number>();
	let regionBytes = 0;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.Call || op === Op.CallValue || op === Op.ConsoleLog || op === Op.Array)
			outgoing = Math.max(outgoing, ir.c[index]! * 8);
		else if (op === Op.Jump) jumpArguments = Math.max(jumpArguments, ir.c[index]! * 8);
		else if (op === Op.Destructure) {
			regions.set(index, regionBytes);
			regionBytes += ir.c[index]! * 8;
		}
	}
	const vmSlot = outgoing;
	const argsSlot = vmSlot + 8;
	const argcSlot = vmSlot + 16;
	const envSlot = vmSlot + 24;
	const vectorSlot = vmSlot + 32;
	const staging = vmSlot + 40;
	const regionBase = staging + jumpArguments;
	const slotBase = regionBase + regionBytes;
	const slot = (value: number) => slotBase + value * 8;
	const frameSize = Math.ceil(slot(ir.length) / 16) * 16;
	if (frameSize > MAX_FRAME) {
		throw new CodegenLimit(
			`unsupported function size: ${ir.length} operations need a ${frameSize}-byte frame (limit ${MAX_FRAME})`,
			ir.position[0] ?? 0,
		);
	}
	for (const binding of ir.bindings) {
		const vectorSlotIndex =
			ir.kind === "closure" ? inputs.slots.get(binding) : inputs.layout.indexOf(binding);
		if (
			vectorSlotIndex !== undefined &&
			CAPTURE_SLOTS_OFFSET + vectorSlotIndex * 8 > DIRECT_OFFSET
		)
			throw new CodegenLimit(
				`unsupported capture vector of ${vectorSlotIndex + 1} slots`,
				ir.position[0] ?? 0,
			);
	}

	const asm = new Assembler();
	const exit = asm.label();
	const blockLabels = Array.from({ length: ir.blocks }, () => asm.label());

	const load = (reg: Register, offset: number) => {
		if (offset <= DIRECT_OFFSET) asm.emit(ldr(reg, SP, offset));
		else
			asm.emit(addImmHigh(SCRATCH, SP, offset >>> 12), ldr(reg, SCRATCH, offset & 0xfff));
	};
	const store = (reg: Register, offset: number) => {
		if (offset <= DIRECT_OFFSET) asm.emit(str(reg, SP, offset));
		else
			asm.emit(addImmHigh(SCRATCH, SP, offset >>> 12), str(reg, SCRATCH, offset & 0xfff));
	};
	const frameAddress = (reg: Register, offset: number) => {
		if (offset <= 0xfff) asm.emit(addImm(reg, SP, offset));
		else asm.emit(addImmHigh(reg, SP, offset >>> 12), addImm(reg, reg, offset & 0xfff));
	};
	const loadVm = () => load(0, vmSlot);
	const checkException = () => {
		loadVm();
		asm.bl(HELPERS.exceptionPending);
		asm.emit(tstByte(0));
		asm.bcondFar(Cond.NE, exit);
	};
	/** Branches to `notInt32` unless x<reg> holds an int32. Clobbers x16. */
	const requireInt32 = (reg: Register, notInt32: number) => {
		asm.emit(asr(16, reg, 48), cmnImm(16, -INT32_CLASS));
		asm.bcond(Cond.NE, notInt32);
	};
	/** x<reg> = the int32 in w<reg>, boxed. Clobbers x16. */
	const boxInt32 = (reg: Register) => {
		asm.movConstant(16, Value.int32Tag);
		asm.emit(movW(reg, reg), orr(reg, reg, 16));
	};
	const storeArguments = (start: number, count: number) => {
		for (let entry = 0; entry < count; entry++) {
			load(9, slot(ir.operands[start + entry]!));
			store(9, entry * 8);
		}
	};
	/** Branches on ToBoolean of x9; may call the pack, which never throws for it. */
	const truthiness = (truthy: number, falsy: number) => {
		const general = asm.label();
		asm.movConstant(10, Value.true);
		asm.emit(cmp(9, 10));
		asm.bcond(Cond.EQ, truthy);
		asm.movConstant(10, Value.false);
		asm.emit(cmp(9, 10));
		asm.bcond(Cond.EQ, falsy);
		requireInt32(9, general);
		asm.cbzW(9, falsy);
		asm.b(truthy);
		asm.bind(general);
		loadVm();
		asm.emit(mov(1, 9));
		asm.bl(HELPERS.toBoolean);
		asm.emit(tstByte(0));
		asm.bcond(Cond.NE, truthy);
		asm.b(falsy);
	};

	// Prologue: frame record, then SP lowered in probed steps so no guard page is skipped.
	asm.emit(stpPre(FP, LR, SP, -16), movSp(FP, SP));
	for (let remaining = frameSize; remaining > 0;) {
		const step = Math.min(remaining, PROBE_STEP);
		if (step === PROBE_STEP) asm.emit(subImmHigh(SP, SP, 1));
		else asm.emit(subImm(SP, SP, step));
		remaining -= step;
		if (frameSize > PROBE_STEP) asm.emit(str(ZR, SP, 0));
	}
	store(0, vmSlot);
	if (ir.kind !== "module") {
		store(2, argsSlot);
		store(3, argcSlot);
		store(5, envSlot);
	}
	if (inputs.layout.length > 0) {
		loadVm();
		asm.movInt32(1, inputs.layout.length);
		asm.bl(HELPERS.captures);
		store(0, vectorSlot);
		checkException();
	}

	for (let block = 0; block < ir.blocks; block++) {
		asm.bind(blockLabels[block]!);
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index]!;
			const a = ir.a[index]!;
			const b = ir.b[index]!;
			const c = ir.c[index]!;
			switch (op) {
				case Op.Phi:
					break;
				case Op.Param: {
					const missing = asm.label();
					load(9, argsSlot);
					load(10, argcSlot);
					asm.movConstant(11, Value.undefined);
					asm.emit(cmpWImm(10, a));
					asm.bcond(Cond.LE, missing);
					asm.emit(ldr(11, 9, a * 8));
					asm.bind(missing);
					store(11, slot(index));
					break;
				}
				case Op.Number:
					asm.movConstant(9, boxNumber(ir.constants[a]!));
					store(9, slot(index));
					break;
				case Op.Boolean:
					asm.movConstant(9, a === 1 ? Value.true : Value.false);
					store(9, slot(index));
					break;
				case Op.Undefined:
					asm.movConstant(9, Value.undefined);
					store(9, slot(index));
					break;
				case Op.Add:
				case Op.Sub:
				case Op.Mul:
				case Op.Div:
				case Op.Mod:
				case Op.Lt:
				case Op.Le:
				case Op.Gt:
				case Op.Ge:
				case Op.Eq:
				case Op.Ne:
				case Op.StrictEq:
				case Op.StrictNe: {
					const slow = asm.label();
					const done = asm.label();
					load(9, slot(a));
					load(10, slot(b));
					if (op !== Op.Div) {
						requireInt32(9, slow);
						requireInt32(10, slow);
						if (op === Op.Add || op === Op.Sub) {
							asm.emit(op === Op.Add ? addsW(11, 9, 10) : subsW(11, 9, 10));
							asm.bcond(Cond.VS, slow);
							boxInt32(11);
						} else if (op === Op.Mul) {
							const nonzero = asm.label();
							asm.emit(smull(11, 9, 10), cmpSxtw(11, 11));
							asm.bcond(Cond.NE, slow);
							// A zero product with a negative factor is -0, which only a double holds.
							asm.cbnzW(11, nonzero);
							asm.emit(orrW(12, 9, 10));
							asm.tbnz(12, 31, slow);
							asm.bind(nonzero);
							boxInt32(11);
						} else if (op === Op.Mod) {
							// A non-negative dividend keeps the result's sign and never meets INT32_MIN / -1.
							asm.tbnz(9, 31, slow);
							asm.cbzW(10, slow);
							asm.emit(sdivW(11, 9, 10), msubW(11, 11, 10, 9));
							boxInt32(11);
						} else {
							asm.emit(cmpW(9, 10), cset(11, COMPARISONS[op]!));
							asm.movConstant(12, Value.false);
							asm.emit(sub(11, 12, 11));
						}
						store(11, slot(index));
						asm.b(done);
					}
					asm.bind(slow);
					loadVm();
					asm.movInt32(1, BINARY_CODES[op]!);
					asm.emit(mov(2, 9), mov(3, 10));
					asm.bl(HELPERS.binary);
					store(0, slot(index));
					checkException();
					asm.bind(done);
					break;
				}
				case Op.Neg: {
					const slow = asm.label();
					const done = asm.label();
					load(9, slot(a));
					requireInt32(9, slow);
					// -0 and -INT32_MIN are doubles.
					asm.cbzW(9, slow);
					asm.emit(negsW(11, 9));
					asm.bcond(Cond.VS, slow);
					boxInt32(11);
					store(11, slot(index));
					asm.b(done);
					asm.bind(slow);
					loadVm();
					asm.emit(mov(1, 9));
					asm.bl(HELPERS.negate);
					store(0, slot(index));
					checkException();
					asm.bind(done);
					break;
				}
				case Op.Not: {
					const truthy = asm.label();
					const falsy = asm.label();
					const done = asm.label();
					load(9, slot(a));
					truthiness(truthy, falsy);
					asm.bind(truthy);
					asm.movConstant(11, Value.false);
					asm.b(done);
					asm.bind(falsy);
					asm.movConstant(11, Value.true);
					asm.bind(done);
					store(11, slot(index));
					break;
				}
				case Op.ToNumber: {
					const isNumber = asm.label();
					const done = asm.label();
					load(9, slot(a));
					// Every double and the int32 class sit below the first non-number class.
					asm.emit(lsr(10, 9, 48));
					asm.movConstant(11, 0xfff8n);
					asm.emit(cmp(10, 11));
					asm.bcond(Cond.LS, isNumber);
					loadVm();
					asm.emit(mov(1, 9));
					asm.bl(HELPERS.toNumber);
					store(0, slot(index));
					checkException();
					asm.b(done);
					asm.bind(isNumber);
					store(9, slot(index));
					asm.bind(done);
					break;
				}
				case Op.ProcessArgv:
					loadVm();
					asm.movInt32(1, a);
					asm.bl(HELPERS.processArgv);
					store(0, slot(index));
					checkException();
					break;
				case Op.ConsoleLog:
					storeArguments(b, c);
					loadVm();
					asm.emit(movSp(1, SP));
					asm.movInt32(2, c);
					asm.bl(HELPERS.consoleLog);
					checkException();
					asm.movConstant(9, Value.undefined);
					store(9, slot(index));
					break;
				case Op.Call:
					storeArguments(b, c);
					loadVm();
					asm.movConstant(1, Value.undefined);
					asm.emit(movSp(2, SP));
					asm.movInt32(3, c);
					asm.movConstant(4, Value.undefined);
					asm.movConstant(5, 0n);
					asm.movConstant(6, Value.undefined);
					asm.movConstant(7, 0n);
					asm.bl(inputs.callee(a));
					store(0, slot(index));
					checkException();
					break;
				case Op.CallValue:
					storeArguments(b, c);
					loadVm();
					load(1, slot(a));
					asm.emit(movSp(2, SP));
					asm.movInt32(3, c);
					asm.bl(HELPERS.call);
					store(0, slot(index));
					checkException();
					break;
				case Op.Closure:
					loadVm();
					asm.address(1, inputs.definition(a));
					if (inputs.layout.length > 0) load(2, vectorSlot);
					else asm.movConstant(2, 0n);
					asm.bl(HELPERS.closure);
					store(0, slot(index));
					checkException();
					break;
				case Op.CaptureRead: {
					const vector = inputs.slots.get(ir.bindings[a]!);
					if (vector === undefined)
						throw new Error(`${ir.name}: no capture slot for ${ir.bindings[a]}`);
					load(9, envSlot);
					asm.emit(ldr(10, 9, CAPTURE_SLOTS_OFFSET + vector * 8));
					store(10, slot(index));
					break;
				}
				case Op.CaptureStore: {
					// A binding no live closure reads has no slot, and its stores vanish.
					const vector = inputs.layout.indexOf(ir.bindings[a]!);
					if (vector < 0) break;
					loadVm();
					load(1, vectorSlot);
					asm.movInt32(2, vector);
					load(3, slot(b));
					asm.bl(HELPERS.captureStore);
					break;
				}
				case Op.ConstantRead:
					throw new Error(
						`${ir.name}: constant read v${index} reached code generation unresolved`,
					);
				case Op.Array:
					storeArguments(b, c);
					loadVm();
					asm.emit(movSp(1, SP));
					asm.movInt32(2, c);
					asm.bl(HELPERS.array);
					store(0, slot(index));
					checkException();
					break;
				case Op.Destructure:
					loadVm();
					load(1, slot(a));
					frameAddress(2, regionBase + regions.get(index)!);
					asm.movInt32(3, c);
					asm.bl(HELPERS.destructure);
					checkException();
					break;
				case Op.Element:
					load(9, regionBase + regions.get(a)! + b * 8);
					store(9, slot(index));
					break;
				case Op.Return:
					load(0, slot(a));
					epilogue();
					break;
				case Op.Jump: {
					const target = a;
					const phis: Array<number> = [];
					for (let phi = ir.blockStart[target]!; ir.op[phi] === Op.Phi; phi++)
						phis.push(phi);
					const moves = phis
						.map((phi, entry) => ({ to: slot(phi), from: slot(ir.operands[b + entry]!) }))
						.filter((move) => move.to !== move.from);
					// Arguments may name the target's own phis, as a loop's rotation does, so
					// they are read before any phi is written.
					const targets = new Set(moves.map((move) => move.to));
					if (moves.some((move) => targets.has(move.from))) {
						moves.forEach((move, entry) => {
							load(9, move.from);
							store(9, staging + entry * 8);
						});
						moves.forEach((move, entry) => {
							load(9, staging + entry * 8);
							store(9, move.to);
						});
					} else {
						for (const move of moves) {
							load(9, move.from);
							store(9, move.to);
						}
					}
					if (target !== block + 1) asm.b(blockLabels[target]!);
					break;
				}
				case Op.Branch: {
					const truthy = asm.label();
					const falsy = asm.label();
					load(9, slot(a));
					truthiness(truthy, falsy);
					asm.bind(truthy);
					asm.b(blockLabels[b]!);
					asm.bind(falsy);
					if (c !== block + 1) asm.b(blockLabels[c]!);
					break;
				}
				default:
					throw new Error(`${ir.name}: no code for operation ${op} at v${index}`);
			}
		}
	}

	// A pending exception returns undefined; the caller's own check propagates it.
	asm.bind(exit);
	asm.movConstant(0, Value.undefined);
	epilogue();

	const { code, relocations } = asm.finish();
	return { code, relocations, frameSize };

	function epilogue(): void {
		asm.emit(movSp(SP, FP), ldpPost(FP, LR, SP, 16), RET);
	}
}
