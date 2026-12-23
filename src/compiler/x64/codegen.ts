import {
	AwaitWord,
	BinaryCode,
	boxNumber,
	CAPTURE_SLOTS_OFFSET,
	HEAP_DIRTY_OFFSET,
	HEAP_MARK_OFFSET,
	HEAP_OLD,
	HEAP_REMEMBERED,
	HEAP_TYPE_OFFSET,
	HeapType,
	ISOLATE_MARKING_OFFSET,
	VM_ISOLATE_OFFSET,
	COMPLETION_THROW,
	DefinitionField,
	FRAME_RECORD_SIZE,
	FrameRecord,
	FRAMES_SYMBOL,
	FUNCTION_ENVIRONMENT_OFFSET,
	FUNCTION_INDEX_OFFSET,
	HELPERS,
	HIDDEN_FRAME,
	INT32_CLASS,
	int32Of,
	NAME_SIZE,
	RootFrame,
	SEMANTIC_EPOCH_INITIAL,
	SITE_SIZE,
	SITE_SYMBOL,
	STATIC_CLASS_HIGH,
	STRING_CLASS,
	UnaryCode,
	Value,
	STATE_MODULE_CELLS_OFFSET,
	VM_COMPILED_STATE_OFFSET,
	VM_COMPLETION_KIND_OFFSET,
	VM_ENTRY_STACK_LIMIT_OFFSET,
	VM_PRIMORDIAL_EPOCH_OFFSET,
	RealmVm,
	VM_ROOT_FRAME_HEAD_OFFSET,
	VM_STACK_LIMIT_OFFSET,
} from "../abi.ts";
import { FamilyAnalysis } from "../analysis.ts";
import { CodegenLimit } from "../codegen.ts";
import { pollsOnReturn } from "../effects.ts";
import {
	describeExitRoots,
	exitOf,
	exitRead,
	nativeCall,
	publishesRoots,
} from "../exits.ts";
import type { Exit, ExitSite, TakenExit } from "../exits.ts";
import { ENTRY_LAUNCHER } from "../graph.ts";
import {
	positionTableBytes,
	isConstant,
	argumentVectorReads,
	calledSignature,
	IN_REGISTERS,
	parametersOf,
	passesInRegisters,
	readsRegistersAlone,
	REGISTER_ARGUMENTS,
	definesValue,
	equalityImmediate,
	GlobalRead,
	GlobalWrite,
	guardedPrefix,
	isComparison,
	isGuardedCall,
	literalCodeUnit,
	MATH_INTRINSICS,
	mayThrow,
	Op,
	furtherFields,
	returnedFields,
	Suspension,
	positionRow,
	successors,
} from "../ir.ts";
import type { FamilyIr, PositionTable, Signature } from "../ir.ts";
import { liveness } from "../liveness.ts";
import { RUNTIME } from "../runtime-operations.ts";
import { layoutSites } from "../sites.ts";
import { Type } from "../value-types.ts";
import {
	Assembler,
	Cc,
	invert,
	memory,
	R8,
	R9,
	R10,
	R11,
	RAX,
	RBP,
	RBX,
	RCX,
	RDI,
	RDX,
	RSI,
	RSP,
	Rounding,
} from "./assembler.ts";
import type { Condition, Gpr, Memory, SseOp, X64Relocation, Xmm } from "./assembler.ts";
import { elfSymbol } from "./elf.ts";

/**
 * Lowers one family to x86-64 for the runtime's `MalCompiledFunction` under the
 * System V ABI: rdi vm, rsi this, rdx args, ecx arg_count, r8 new_target, r9 env,
 * and the callee and entry state on the stack above the return address; the result
 * returns in rax. A throw is reported through the runtime's pending exception, which
 * the code tests after every helper that can throw, exactly where the arm64 backend
 * does, and a pending exception leaves through the block's `Check` edge or returns
 * undefined.
 *
 * This is the spill-everything reference backend: every value lives NaN-boxed in its
 * own frame slot, so no register is live across a call, every heap reference sits in
 * the frame where the conservative collector scans it, and the only callee-saved
 * register in use is rbx, which holds the VM. Arithmetic and comparisons try int32
 * operands inline, then Numbers in SSE2 registers, then the runtime's generic
 * helper; property access and calls always use their helpers. With no speculation
 * there is one version of the body and no exit.
 */

export interface X64CodegenInputs {
	/** The ELF symbol of the family's own definition row, whose function index finds its state. */
	readonly row: string;
	/** The ELF symbol of the definition row of the function its frame record names. */
	readonly reported: string;
	/** The family's position table, whose rows its frame record names during calls. */
	readonly positions: PositionTable;
	/** The ELF symbol each `callees` entry links to. */
	readonly callee: (index: number) => string;
	/** The ELF symbol of each `closures` entry's definition row. */
	readonly definition: (index: number) => string;
	/** The ELF symbol of each `callees` entry's definition row, which names its function object. */
	readonly calleeRow: (index: number) => string;
	/** In an owner: the binding held by each capture vector slot. */
	readonly layout: ReadonlyArray<string>;
	/** In a closure: the vector slot of each owner binding it reads. */
	readonly slots: ReadonlyMap<string, number>;
}

/** CPU features the code may use beyond the x86-64 baseline. */
export interface X64Features {
	/** SSE4.1 `roundsd`; without it `Math.floor`, `ceil`, `trunc` and `round` call the builtin. */
	readonly sse41: boolean;
	readonly preciseRoots?: true;
	readonly realms?: true;
}

export interface X64Function {
	/** The instructions, padded with `int3` to the position table at `codeSize`. */
	readonly code: Uint8Array;
	readonly codeSize: number;
	readonly positionCount: number;
	readonly relocations: ReadonlyArray<X64Relocation>;
	readonly frameSize: number;
	/** Frame offset of the saved rbx, which the verifier checks every return restores. */
	readonly savedRbx: number;
	/** Whether the entry reads its seventh argument, the callee, from the caller's stack. */
	readonly incomingCallee: boolean;
	/** Whether the entry reads its eighth argument, a resumption's activation, from there. */
	readonly incomingEntryState: boolean;
	/** The family's site section, in the layout `layoutSites` describes. */
	readonly sites: Uint8Array;
	/** The `MalPocSite` rows and interned-key words of its state block in each isolate. */
	readonly siteCount: number;
	readonly keyCount: number;
}

/** A displacement reaches 2 GiB; a larger frame is rejected. */
const MAX_FRAME = 2 ** 31 - 2 ** 20;
/** As in the arm64 backend: the runtime's stack margin covers a frame this large. */
const UNCHECKED_FRAME = 64 * 1024;
/** Probes stay within the smallest guard page of every supported target. */
const PROBE_STEP = 4096;
/** Arguments 7 and 8 of `MalCompiledFunction` go on the stack under System V. */
const STACK_ARGUMENTS = 16;

const VM = RBX;
const FRAMES_SYMBOL_ELF = elfSymbol(FRAMES_SYMBOL);
/** Padding between the instructions and the position table, which never runs. */
export const INT3 = 0xcc;
const POSITION_TABLE_ALIGNMENT = 8;
/** General scratch for tag tests and constants; no operand is ever loaded into it. */
const TAG = R11;
/**
 * Where a private entry takes its parameters, by position, and any other function what a
 * direct call passes in registers. This backend keeps every value boxed in the frame, so a
 * Number is passed boxed too and its kind saves the checks. The vector for further fields
 * takes the place of the callee, which no such entry reads.
 */
const ENTRY_REGISTERS: ReadonlyArray<Gpr> = [RDX, R8, R10, RCX];
const XMM0 = 0;
const XMM1 = 1;
const XMM2 = 2;
const XMM3 = 3;
const XMM4 = 4;
const BOX_XMM = 15;

const BINARY_CODES: Readonly<Record<number, number>> = {
	[Op.Add]: BinaryCode.add,
	[Op.Sub]: BinaryCode.sub,
	[Op.Mul]: BinaryCode.mul,
	[Op.Div]: BinaryCode.div,
	[Op.Mod]: BinaryCode.mod,
	[Op.Pow]: BinaryCode.pow,
	[Op.BitAnd]: BinaryCode.bitAnd,
	[Op.BitOr]: BinaryCode.bitOr,
	[Op.BitXor]: BinaryCode.bitXor,
	[Op.ShiftLeft]: BinaryCode.shiftLeft,
	[Op.ShiftRight]: BinaryCode.shiftRight,
	[Op.ShiftRightUnsigned]: BinaryCode.shiftRightUnsigned,
	[Op.Lt]: BinaryCode.lt,
	[Op.Le]: BinaryCode.le,
	[Op.Gt]: BinaryCode.gt,
	[Op.Ge]: BinaryCode.ge,
	[Op.Eq]: BinaryCode.eq,
	[Op.Ne]: BinaryCode.ne,
	[Op.StrictEq]: BinaryCode.strictEq,
	[Op.StrictNe]: BinaryCode.strictNe,
};

const INT_CONDITIONS: Readonly<Record<number, Condition>> = {
	[Op.Lt]: Cc.l,
	[Op.Le]: Cc.le,
	[Op.Gt]: Cc.g,
	[Op.Ge]: Cc.ge,
	[Op.Eq]: Cc.e,
	[Op.Ne]: Cc.ne,
	[Op.StrictEq]: Cc.e,
	[Op.StrictNe]: Cc.ne,
};

const SSE_ARITHMETIC: Readonly<Record<number, SseOp>> = {
	[Op.Add]: "addsd",
	[Op.Sub]: "subsd",
	[Op.Mul]: "mulsd",
	[Op.Div]: "divsd",
};

const helper = (role: keyof typeof HELPERS) => elfSymbol(HELPERS[role]);
const SITES = elfSymbol(SITE_SYMBOL);

/** ToBoolean is inline for Numbers, booleans, undefined and null. */
function truthinessCalls(type: number): boolean {
	return (type & ~(Type.boolean | Type.undefined | Type.null | Type.number)) !== 0;
}

export function generateX64(
	ir: FamilyIr,
	inputs: X64CodegenInputs,
	features: X64Features,
): X64Function {
	const analysis = FamilyAnalysis.begin(ir, "x64");
	const { types } = analysis;
	const { userStart } = analysis.uses;
	const vectorReads = argumentVectorReads(ir, analysis.uses);
	const fused = new Uint8Array(ir.length);
	const located = new Uint8Array(ir.length);
	for (let value = 0; value < ir.length; value++) {
		const op = ir.op[value]!;
		const reads = userStart[value + 1]! - userStart[value]!;
		if (
			(isComparison(op) || op === Op.UnitEq || op === Op.UnitNe || op === Op.IsCallee) &&
			reads === 1 &&
			ir.op[value + 1] === Op.Branch &&
			ir.a[value + 1] === value
		)
			fused[value] = 1;
		located[value] =
			definesValue(op) &&
			reads > 0 &&
			!isConstant(op) &&
			fused[value] === 0 &&
			op !== Op.Destructure
				? 1
				: 0;
	}

	const sites = layoutSites(ir);
	const stateful = sites.siteCount + sites.keyCount > 0;

	// Frame, from RSP up: the stack arguments of a direct call, the argument vector
	// helpers and calls read, the saved entry registers, two words a `MathCall`
	// fallback keeps its receiver and method in, the isolate's state block of the
	// family when it has one, destructuring outputs, a staging area for phi moves, the
	// saved rbx, one slot per operation, then the frame record right below the frame
	// pointer.
	let vectorBytes = 0;
	let regionBytes = 0;
	let stagingBytes = 0;
	let directCall = false;
	const regions = new Map<number, number>();
	for (let value = 0; value < ir.length; value++) {
		const op = ir.op[value]!;
		const c = ir.c[value]!;
		if (
			op === Op.Call ||
			op === Op.CallValue ||
			op === Op.Array ||
			op === Op.Object ||
			op === Op.MathCall ||
			op === Op.Runtime ||
			op === Op.ModuleInitialize ||
			op === Op.ModuleAssign
		)
			vectorBytes = Math.max(
				vectorBytes,
				c * 8,
				op === Op.Call ? furtherFields(ir, value) * 8 : 0,
			);
		else if (op === Op.CallMethod) vectorBytes = Math.max(vectorBytes, (c - 1) * 8);
		else if (isGuardedCall(op))
			vectorBytes = Math.max(vectorBytes, (c - guardedPrefix(op)) * 8);
		else if (op === Op.Suspend)
			vectorBytes = Math.max(vectorBytes, (AwaitWord.operands + c) * 8);
		else if (op === Op.Destructure || op === Op.Resume) {
			regions.set(value, regionBytes);
			regionBytes += (op === Op.Resume ? ir.a[value]! : c) * 8;
		} else if (op === Op.Jump) stagingBytes = Math.max(stagingBytes, c * 8);
		if (op === Op.Call || isGuardedCall(op)) directCall = true;
	}
	const vectorBase = directCall ? STACK_ARGUMENTS : 0;
	const argsSlot = vectorBase + vectorBytes;
	const argcSlot = argsSlot + 8;
	const envSlot = argsSlot + 16;
	const thisSlot = argsSlot + 24;
	const receiverSlot = argsSlot + 32;
	const methodSlot = argsSlot + 40;
	const stateSlot = argsSlot + 48;
	const invocationSlot = stateSlot + (stateful ? 8 : 0);
	const newTarget = ir.op.some((op, index) => op === Op.Invocation && ir.a[index] === 0);
	const incomingCallee = ir.op.some(
		(op, index) => op === Op.Invocation && ir.a[index] === 1,
	);
	// A resumable family keeps new.target, the callee and the entry state: a
	// resumption receives its mode, sent value and activation in their places.
	const resumable = ir.op[0] === Op.Resuming;
	const capacity = resumable ? ir.a[ir.op.indexOf(Op.Resume)]! : 0;
	const takes = ir.signature ?? (readsRegistersAlone(ir) ? IN_REGISTERS : undefined);
	/** Where a function that needs a vector writes the arguments it gets in registers. */
	const passedSlot =
		invocationSlot + (resumable ? 24 : incomingCallee ? 16 : newTarget ? 8 : 0);
	const takesVector = takes === undefined && (ir.kind !== "module" || resumable);
	const regionBase = passedSlot + (takesVector ? REGISTER_ARGUMENTS * 8 : 0);
	const stagingBase = regionBase + regionBytes;
	const saveBase = stagingBase + stagingBytes;
	const slotBase = saveBase + 8;
	const rootBase = slotBase + 8 * ir.length;
	// A loop that calls nothing never reaches a function entry, so each loop header,
	// which an edge that does not go forward in reverse postorder enters, polls the
	// entry limit too, before its first operation after the phis.
	const loopHeader = new Uint8Array(ir.blocks);
	for (let block = 0; block < ir.blocks; block++)
		for (const target of successors(ir, block))
			if (target <= block) loopHeader[target] = 1;
	const entryState = invocationSlot + 16;
	const exitRoots = features.preciseRoots
		? describeExitRoots(
				analysis,
				located,
				liveness(ir, analysis, located, undefined),
				{
					args: takesVector ? argsSlot : undefined,
					env: envSlot,
					thisValue: thisSlot,
					newTarget: invocationSlot,
					callee: invocationSlot + 8,
					entryState,
					region: (producer) => regionBase + regions.get(producer)!,
				},
				vectorReads,
			)
		: undefined;
	const rootCapacity =
		exitRoots === undefined ? 0 : exitRoots.capacity + REGISTER_ARGUMENTS;
	const rootBytes = exitRoots === undefined ? 0 : RootFrame.values + 8 * rootCapacity;
	const frameSize = Math.ceil((rootBase + rootBytes + FRAME_RECORD_SIZE) / 16) * 16;
	if (frameSize > MAX_FRAME)
		throw new CodegenLimit(
			`unsupported function size: ${ir.length} operations need a ${frameSize}-byte frame (limit ${MAX_FRAME})`,
			ir.position[0] ?? 0,
		);

	const siteOf = (value: number): number => {
		const offset = sites.offsets.get(value);
		if (offset === undefined) throw new Error(`${ir.name}: no site for v${value}`);
		return offset;
	};
	const stateOf = (value: number): number => {
		const offset = sites.state.get(value);
		if (offset === undefined) throw new Error(`${ir.name}: no state for v${value}`);
		return offset;
	};
	const asm = new Assembler();
	const at = (offset: number): Memory => memory(RSP, offset);
	const slot = (value: number): Memory => at(slotBase + 8 * value);
	const exceptionExit = asm.label();
	/** Where a return goes while a collection waits, or -1 when returns do not poll. */
	const leavePoll = pollsOnReturn(ir) ? asm.label() : -1;
	let blockLabels: Array<number> = [];
	let deferred: Array<() => void> = [];
	let handler = exceptionExit;
	let site = 0;

	const later = (code: () => void) => {
		const saved = { handler, site };
		deferred.push(() => {
			handler = saved.handler;
			site = saved.site;
			code();
		});
	};
	const constantNumber = (value: number): number => {
		switch (ir.op[value]) {
			case Op.Number:
				return ir.constants[ir.a[value]!]!;
			case Op.Boolean:
				return ir.a[value] === 1 ? 1 : 0;
			case Op.Null:
				return 0;
			default:
				return Number.NaN;
		}
	};
	const constantBoxed = (value: number): bigint => {
		switch (ir.op[value]) {
			case Op.Number:
				return boxNumber(constantNumber(value));
			case Op.Boolean:
				return ir.a[value] === 1 ? Value.true : Value.false;
			case Op.Null:
				return Value.null;
			default:
				return Value.undefined;
		}
	};
	const isInt32Constant = (value: number) =>
		ir.op[value] === Op.Number && int32Of(constantNumber(value)) !== undefined;
	const mayBeNumber = (value: number) =>
		isConstant(ir.op[value]!)
			? ir.op[value] === Op.Number
			: (types[value]! & Type.number) !== 0;
	const isNumber = (value: number) =>
		isConstant(ir.op[value]!) ? ir.op[value] === Op.Number : types[value] === Type.number;
	const mayBeInt32 = (value: number) =>
		isConstant(ir.op[value]!) ? isInt32Constant(value) : mayBeNumber(value);

	const loadBoxed = (reg: Gpr, value: number) => {
		if (isConstant(ir.op[value]!)) asm.movImm(reg, constantBoxed(value));
		else asm.load(64, reg, slot(value));
	};
	const storeResult = (value: number, reg: Gpr) => {
		if (located[value] === 1) asm.mov(64, slot(value), reg);
	};
	const record = (field: number): Memory => memory(RBP, field);
	/** `reg` = the address of a site or key in the running isolate's state block. */
	const stateAddress = (reg: Gpr, offset: number) => {
		asm.load(64, reg, at(stateSlot));
		if (offset > 0) asm.lea(reg, memory(reg, offset));
	};
	/** Names the current operation's position in the frame record, for a stack trace captured during the call that follows. */
	const storePosition = () => {
		const entry = positionRow(inputs.positions, ir.position[site]!) + 1;
		asm.storeImm(32, record(FrameRecord.position), entry);
	};
	const rootRegister = (raw: boolean) => {
		if (!raw) return;
		const empty = asm.label();
		asm.test(64, TAG, TAG);
		asm.jcc(Cc.e, empty);
		asm.movImm(R10, BigInt(Value.objectClass) << 48n);
		asm.alu("or", 64, TAG, R10);
		asm.bind(empty);
	};
	const publishRoots = (read: number, site: ExitSite = {}) => {
		if (exitRoots === undefined) return;
		const { references, args, env } = exitRoots.at(read, site);
		if (references.length > rootCapacity)
			throw new Error(`${ir.name}: root map exceeds its frame`);
		for (const [index, { value, word, raw }] of references.entries()) {
			if (value >= 0 && located[value] !== 1)
				throw new Error(`${ir.name}: v${value} has no tagged home at ${read}`);
			asm.load(64, TAG, value < 0 ? at(word) : slot(value));
			rootRegister(raw);
			asm.mov(64, at(rootBase + RootFrame.values + 8 * index), TAG);
		}
		if (args) {
			asm.load(64, TAG, at(argsSlot));
			asm.mov(64, at(rootBase + RootFrame.args), TAG);
			asm.load(32, R10, at(argcSlot));
			asm.test(64, TAG, TAG);
			asm.cmov(Cc.e, 32, R10, TAG);
			asm.mov(32, at(rootBase + RootFrame.argc), R10);
		} else asm.storeImm(32, at(rootBase + RootFrame.argc), 0);
		if (env) {
			asm.load(64, TAG, at(envSlot));
			asm.mov(64, at(rootBase + RootFrame.env), TAG);
		} else asm.storeImm(64, at(rootBase + RootFrame.env), 0);
		asm.storeImm(32, at(rootBase + RootFrame.slotCount), references.length);
		asm.lea(TAG, at(rootBase));
		asm.mov(64, memory(VM, VM_ROOT_FRAME_HEAD_OFFSET), TAG);
	};
	const unpublishRoots = () => {
		if (exitRoots === undefined) return;
		asm.load(64, TAG, at(rootBase + RootFrame.prev));
		asm.mov(64, memory(VM, VM_ROOT_FRAME_HEAD_OFFSET), TAG);
	};
	/** The last helper or function called whose exception the code after it has yet to answer. */
	let unanswered: TakenExit | undefined;
	const requireAnswered = () => {
		if (unanswered !== undefined)
			throw new Error(
				`${ir.name}: v${site} ignores an exception of ${unanswered.symbol}`,
			);
	};
	/** Refuses code that answers an exception in another way than its exit describes. */
	const answer = (as: Exit["answer"]) => {
		if (unanswered === undefined || unanswered.exit.answer !== as)
			throw new Error(`${ir.name}: v${site} has no exception to ${as}`);
		unanswered = undefined;
	};
	/** What an exit asks before the call of `symbol`. */
	const beginExit = (symbol: string, from: ExitSite = {}): TakenExit => {
		requireAnswered();
		const exit = exitOf(symbol, { ir, index: site });
		const read = exitRead(ir, from.taker ?? site, symbol, exit, leavePoll >= 0);
		if (exit.traces) {
			// A trace captured after the last operation leaves the function out.
			if (from.taker === "end")
				asm.storeImm(32, record(FrameRecord.function), HIDDEN_FRAME);
			else storePosition();
		}
		if (publishesRoots(exit)) publishRoots(read, from);
		return { symbol, exit };
	};
	/** What it asks after the call. */
	const endExit = (taken: TakenExit) => {
		if (publishesRoots(taken.exit)) unpublishRoots();
		if (taken.exit.answer !== "none") unanswered = taken;
	};
	const callHelper = (role: keyof typeof HELPERS, from?: ExitSite) => {
		const taken = beginExit(HELPERS[role], from);
		asm.mov(64, RDI, VM);
		asm.call(helper(role));
		endExit(taken);
	};
	/** Leaves the block after a call that always throws. */
	const leaveWithException = (to: number) => {
		answer("leave");
		asm.jmp(to);
	};
	/**
	 * A compiled function's entry registers and stack words, but for its receiver and
	 * callee.
	 */
	const loadEntryArguments = (count: number) => {
		asm.mov(64, RDI, VM);
		asm.lea(RDX, at(vectorBase));
		asm.movImm(RCX, BigInt(count));
		asm.movImm(R8, Value.undefined);
		asm.movImm(R9, 0n);
		asm.storeImm(64, at(8), 0);
	};
	/** Whether an exception is pending, in the flags. */
	const testException = () => {
		asm.aluImm("cmp", 8, memory(VM, VM_COMPLETION_KIND_OFFSET), COMPLETION_THROW);
	};
	/** Leaves for the handler when an exception is pending. */
	const checkException = () => {
		// Lowering ends a protected block only after operations that may throw, so an
		// exception it does not expect would skip the handler.
		if (!mayThrow(ir.op[site]!))
			throw new Error(`${ir.name}: v${site} tests for an exception it cannot throw`);
		answer("test");
		testException();
		asm.jcc(Cc.e, handler);
	};
	/** Ends the function past its handlers unless the flag in RAX says that it goes on. */
	const leaveUnlessEntered = () => {
		answer("flag");
		asm.test(8, RAX, RAX);
		asm.jcc(Cc.e, exceptionExit);
	};
	const helperResult = (value: number) => {
		storeResult(value, RAX);
		checkException();
	};

	// Aligned x86 stores have release ordering. The SATB flag belongs to the mutator,
	// which cannot start a collection between the check and the store.
	const storeCapture = (owner: Gpr, value: Gpr, slot: number, slow: number) => {
		const store = asm.label();
		asm.load(64, TAG, memory(VM, VM_ISOLATE_OFFSET));
		asm.aluImm("cmp", 8, memory(TAG, ISOLATE_MARKING_OFFSET), 0);
		asm.jcc(Cc.ne, slow);
		asm.testImm(8, memory(owner, HEAP_MARK_OFFSET), HEAP_OLD);
		asm.jcc(Cc.e, store);
		asm.aluImm("cmp", 8, memory(owner, HEAP_DIRTY_OFFSET), HEAP_REMEMBERED);
		asm.jcc(Cc.e, store);
		asm.movImm(TAG, Value.heapLow);
		asm.alu("cmp", 64, value, TAG);
		asm.jcc(Cc.b, store);
		asm.movImm(TAG, Value.payload);
		asm.alu("and", 64, TAG, value);
		asm.testImm(8, memory(TAG, HEAP_MARK_OFFSET), HEAP_OLD);
		asm.jcc(Cc.e, slow);
		asm.bind(store);
		asm.mov(64, memory(owner, CAPTURE_SLOTS_OFFSET + 8 * slot), value);
	};

	/** Branches to `notInt32` unless `reg` holds an int32. */
	const requireInt32 = (reg: Gpr, notInt32: number) => {
		asm.mov(64, TAG, reg);
		asm.shift("sar", 64, TAG, 48);
		asm.aluImm("cmp", 32, TAG, INT32_CLASS);
		asm.jcc(Cc.ne, notInt32);
	};
	/** Branches to `notNumber` unless `reg` holds a Number. */
	const requireNumber = (reg: Gpr, notNumber: number) => {
		asm.movImm(TAG, BigInt(STATIC_CLASS_HIGH) << 48n);
		asm.alu("cmp", 64, reg, TAG);
		asm.jcc(Cc.ae, notNumber);
	};
	const emitStringConversion = (value: number, input: number, keepNumber: boolean) => {
		const type = types[input]!;
		loadBoxed(RSI, input);
		asm.mov(64, RAX, RSI);
		if (
			type !== Type.string &&
			(!keepNumber || (type & ~(Type.string | Type.number)) !== 0)
		) {
			const done = asm.label();
			asm.mov(64, TAG, RSI);
			asm.shift("sar", 64, TAG, 48);
			asm.aluImm("cmp", 32, TAG, STRING_CLASS);
			asm.jcc(Cc.e, done);
			if (keepNumber) {
				const slow = asm.label();
				requireNumber(RSI, slow);
				asm.jmp(done);
				asm.bind(slow);
			}
			callHelper("toString");
			checkException();
			asm.bind(done);
		}
		storeResult(value, RAX);
	};
	/** xmm = the Number boxed in `reg`, an int32 or a double. */
	const unbox = (xmm: Xmm, reg: Gpr) => {
		const double = asm.label();
		const done = asm.label();
		asm.mov(64, TAG, reg);
		asm.shift("sar", 64, TAG, 48);
		asm.aluImm("cmp", 32, TAG, INT32_CLASS);
		asm.jcc(Cc.ne, double);
		asm.cvtsi2sd(xmm, 32, reg);
		asm.jmp(done);
		asm.bind(double);
		asm.movqToXmm(xmm, reg);
		asm.bind(done);
	};
	/** xmm = the boxed `value` in `reg` when it is a Number; otherwise branches. */
	const readNumber = (xmm: Xmm, reg: Gpr, value: number, notNumber: number) => {
		if (!isNumber(value)) requireNumber(reg, notNumber);
		unbox(xmm, reg);
	};
	/** reg = its low word, an int32, boxed. */
	const boxInt32 = (reg: Gpr) => {
		asm.mov(32, reg, reg);
		asm.movImm(TAG, Value.int32Tag);
		asm.alu("or", 64, reg, TAG);
	};
	/**
	 * reg = the double in xmm boxed the runtime's canonical way: an int32 when
	 * integral, in range and not -0, and NaN as the one quiet NaN.
	 */
	const box = (reg: Gpr, xmm: Xmm) => {
		const notInt = asm.label();
		const isInt = asm.label();
		const done = asm.label();
		asm.cvttsd2si(32, TAG, xmm);
		asm.cvtsi2sd(BOX_XMM, 32, TAG);
		asm.sse("ucomisd", xmm, BOX_XMM);
		asm.jcc(Cc.ne, notInt);
		asm.jcc(Cc.p, notInt);
		asm.test(32, TAG, TAG);
		asm.jcc(Cc.ne, isInt);
		// Zero: -0 keeps its double bits.
		asm.movqFromXmm(reg, xmm);
		asm.test(64, reg, reg);
		asm.jcc(Cc.s, done);
		asm.bind(isInt);
		asm.mov(32, reg, TAG);
		asm.movImm(TAG, Value.int32Tag);
		asm.alu("or", 64, reg, TAG);
		asm.jmp(done);
		asm.bind(notInt);
		asm.movqFromXmm(reg, xmm);
		asm.sse("ucomisd", xmm, xmm);
		asm.jcc(Cc.np, done);
		asm.movImm(reg, Value.nan);
		asm.bind(done);
	};
	/** xmm = -xmm, by its sign bit. */
	const negateDouble = (xmm: Xmm) => {
		asm.movqFromXmm(TAG, xmm);
		asm.bit("btc", TAG, 63);
		asm.movqToXmm(xmm, TAG);
	};
	const storeArguments = (start: number, count: number) => {
		for (let entry = 0; entry < count; entry++) {
			loadBoxed(RAX, ir.operands[start + entry]!);
			asm.mov(64, at(vectorBase + 8 * entry), RAX);
		}
	};
	const jumpUnless = (label: number, next: number | undefined) => {
		if (label !== next) asm.jmp(label);
	};

	/**
	 * Branches on ToBoolean of a value. Numbers, booleans, undefined and null answer
	 * inline; anything else asks the pack, which never throws or runs code for it.
	 */
	const truthiness = (value: number, truthy: number, falsy: number) => {
		if (isConstant(ir.op[value]!)) {
			const number = constantNumber(value);
			asm.jmp(number !== 0 && !Number.isNaN(number) ? truthy : falsy);
			return;
		}
		const type = types[value]!;
		loadBoxed(RAX, value);
		const equals = (constant: bigint, target: number) => {
			asm.movImm(TAG, constant);
			asm.alu("cmp", 64, RAX, TAG);
			asm.jcc(Cc.e, target);
		};
		if ((type & Type.boolean) !== 0) {
			equals(Value.true, truthy);
			equals(Value.false, falsy);
		}
		if ((type & Type.undefined) !== 0) equals(Value.undefined, falsy);
		if ((type & Type.null) !== 0) equals(Value.null, falsy);
		if ((type & Type.number) !== 0) {
			const notInt32 = asm.label();
			requireInt32(RAX, notInt32);
			asm.test(32, RAX, RAX);
			asm.jcc(Cc.e, falsy);
			asm.jmp(truthy);
			asm.bind(notInt32);
			// A double is falsy as ±0 or NaN.
			const notNumber = asm.label();
			if (type !== Type.number) requireNumber(RAX, notNumber);
			asm.movqToXmm(XMM0, RAX);
			asm.sse("xorpd", XMM1, XMM1);
			asm.sse("ucomisd", XMM0, XMM1);
			asm.jcc(Cc.p, falsy);
			asm.jcc(Cc.e, falsy);
			asm.jmp(truthy);
			asm.bind(notNumber);
		}
		if (!truthinessCalls(type)) {
			asm.jmp(truthy);
			return;
		}
		asm.mov(64, RSI, RAX);
		callHelper("toBoolean");
		// A C `bool` result is defined in AL only.
		asm.test(8, RAX, RAX);
		asm.jcc(Cc.ne, truthy);
		asm.jmp(falsy);
	};

	/** rax = `object[key]`, through the pack. */
	const emitElementRead = (value: number, a: number, b: number) => {
		const done = asm.label();
		loadBoxed(RSI, a);
		if (vectorReads.has(a)) {
			const materialized = asm.label();
			asm.movImm(RAX, Value.undefined);
			asm.alu("cmp", 64, RSI, RAX);
			asm.jcc(Cc.ne, materialized);
			asm.load(64, RCX, at(argsSlot));
			const base = ir.op[a] === Op.Rest ? ir.a[a]! : 0;
			asm.load(64, RAX, memory(RCX, 8 * (base + ir.constants[ir.a[b]!]!)));
			asm.jmp(done);
			asm.bind(materialized);
		}
		loadBoxed(RDX, b);
		stateAddress(RCX, stateOf(value));
		callHelper("getElement");
		checkException();
		asm.bind(done);
	};

	/** The flags of `ucomisd` for one comparison of xmm0 with xmm1, then its branches. */
	const doubleBranch = (op: number, truthy: number, falsy: number, next?: number) => {
		switch (op) {
			case Op.Lt:
			case Op.Le:
				// Swapped, so an unordered result (CF set) reads as false.
				asm.sse("ucomisd", XMM1, XMM0);
				asm.jcc(op === Op.Lt ? Cc.a : Cc.ae, truthy);
				break;
			case Op.Gt:
			case Op.Ge:
				asm.sse("ucomisd", XMM0, XMM1);
				asm.jcc(op === Op.Gt ? Cc.a : Cc.ae, truthy);
				break;
			case Op.Eq:
			case Op.StrictEq:
				asm.sse("ucomisd", XMM0, XMM1);
				asm.jcc(Cc.p, falsy);
				asm.jcc(Cc.e, truthy);
				break;
			default:
				asm.sse("ucomisd", XMM0, XMM1);
				asm.jcc(Cc.p, truthy);
				asm.jcc(Cc.ne, truthy);
		}
		jumpUnless(falsy, next);
	};

	/** rax = the cell of the function in rax when its code is the callee's; else jumps to `miss`. */
	const requireCode = (callee: number, miss: number) => {
		asm.movImm(TAG, Value.heapLow);
		asm.alu("cmp", 64, RAX, TAG);
		asm.jcc(Cc.b, miss);
		asm.movImm(TAG, Value.payload);
		asm.alu("and", 64, RAX, TAG);
		asm.aluImm("cmp", 8, memory(RAX, HEAP_TYPE_OFFSET), HeapType.function);
		asm.jcc(Cc.ne, miss);
		asm.leaSymbol(TAG, inputs.calleeRow(callee), 0);
		asm.load(32, TAG, memory(TAG, DefinitionField.function));
		asm.aluLoad("cmp", 32, TAG, memory(RAX, FUNCTION_INDEX_OFFSET));
		asm.jcc(Cc.ne, miss);
	};

	/**
	 * A comparison as a branch. Boxed operands try int32, then Numbers (except for
	 * loose equality, which the helper decides), then the helper. Only code emitted
	 * last may fall through to `next`, so the other paths go out of line.
	 */
	const compareBranch = (value: number, truthy: number, falsy: number, next?: number) => {
		const op = ir.op[value]!;
		const a = ir.a[value]!;
		const b = ir.b[value]!;
		if (op === Op.IsCallee) {
			loadBoxed(RAX, b);
			requireCode(a, falsy);
			jumpUnless(truthy, next);
			return;
		}
		if (op === Op.UnitEq || op === Op.UnitNe) {
			const equal = op === Op.UnitEq ? Cc.e : Cc.ne;
			const unit = ir.c[value]!;
			const element = asm.label();
			loadBoxed(RAX, a);
			asm.test(32, RAX, RAX);
			asm.jcc(Cc.s, element);
			asm.aluImm("cmp", 32, RAX, unit);
			asm.jcc(equal, truthy);
			jumpUnless(falsy, next);
			later(() => {
				asm.bind(element);
				loadBoxed(RSI, b);
				asm.movImm(RDX, BigInt(unit));
				callHelper("stringEqualsCodeUnit");
				asm.movImm(TAG, Value.true);
				asm.alu("cmp", 64, RAX, TAG);
				asm.jcc(equal, truthy);
				asm.jmp(falsy);
			});
			return;
		}
		const strict = op === Op.StrictEq || op === Op.StrictNe;
		const equality = strict || op === Op.Eq || op === Op.Ne;
		const unequal = op === Op.StrictNe || op === Op.Ne;
		if (equality) {
			const immediate = equalityImmediate(ir.op[a]!, strict) ? a : b;
			if (equalityImmediate(ir.op[immediate]!, strict)) {
				loadBoxed(RAX, immediate === a ? b : a);
				if (strict) {
					loadBoxed(TAG, immediate);
					asm.alu("cmp", 64, RAX, TAG);
					asm.jcc(unequal ? Cc.ne : Cc.e, truthy);
				} else {
					asm.movImm(TAG, Value.null);
					asm.alu("sub", 64, RAX, TAG);
					asm.aluImm("cmp", 64, RAX, 1);
					asm.jcc(unequal ? Cc.a : Cc.be, truthy);
				}
				jumpUnless(falsy, next);
				return;
			}
		}
		if (strict) {
			const unitA = literalCodeUnit(ir, a);
			const unit = unitA ?? literalCodeUnit(ir, b);
			if (unit !== undefined) {
				loadBoxed(RSI, unitA === undefined ? a : b);
				asm.movImm(RDX, BigInt(unit));
				callHelper("stringEqualsCodeUnit");
				asm.movImm(TAG, Value.true);
				asm.alu("cmp", 64, RAX, TAG);
				asm.jcc(unequal ? Cc.ne : Cc.e, truthy);
				jumpUnless(falsy, next);
				return;
			}
		}
		const numbers = mayBeNumber(a) && mayBeNumber(b);
		const general = (tail: number | undefined) => {
			const slow = asm.label();
			if (numbers && op !== Op.Eq && op !== Op.Ne) {
				loadBoxed(RAX, a);
				loadBoxed(RCX, b);
				readNumber(XMM0, RAX, a, slow);
				readNumber(XMM1, RCX, b, slow);
				doubleBranch(op, truthy, falsy);
			} else asm.jmp(slow);
			asm.bind(slow);
			if (strict) {
				loadBoxed(RSI, a);
				loadBoxed(RDX, b);
				callHelper("strictEquals");
				asm.test(8, RAX, RAX);
				asm.jcc(op === Op.StrictEq ? Cc.ne : Cc.e, truthy);
				jumpUnless(falsy, tail);
				return;
			}
			asm.movImm(RSI, BigInt(BINARY_CODES[op]!));
			loadBoxed(RDX, a);
			loadBoxed(RCX, b);
			callHelper("binary");
			checkException();
			asm.movImm(TAG, Value.true);
			asm.alu("cmp", 64, RAX, TAG);
			asm.jcc(Cc.e, truthy);
			jumpUnless(falsy, tail);
		};
		if (!(numbers && mayBeInt32(a) && mayBeInt32(b))) {
			general(next);
			return;
		}
		const notInt32 = asm.label();
		loadBoxed(RAX, a);
		loadBoxed(RCX, b);
		if (!isInt32Constant(a)) requireInt32(RAX, notInt32);
		if (!isInt32Constant(b)) requireInt32(RCX, notInt32);
		asm.alu("cmp", 32, RAX, RCX);
		const cond = INT_CONDITIONS[op]!;
		if (truthy === next) asm.jcc(invert(cond), falsy);
		else {
			asm.jcc(cond, truthy);
			jumpUnless(falsy, next);
		}
		later(() => {
			asm.bind(notInt32);
			general(undefined);
		});
	};

	const booleanFrom = (
		value: number,
		branch: (truthy: number, falsy: number) => void,
	) => {
		const truthy = asm.label();
		const falsy = asm.label();
		const done = asm.label();
		branch(truthy, falsy);
		asm.bind(truthy);
		asm.movImm(RAX, Value.true);
		asm.jmp(done);
		asm.bind(falsy);
		asm.movImm(RAX, Value.false);
		asm.bind(done);
		storeResult(value, RAX);
	};

	/** The out-of-line path every binary operator shares, with the complete language semantics. */
	const binarySlowPath = (value: number, slow: number, done: number) => {
		later(() => {
			asm.bind(slow);
			asm.movImm(RSI, BigInt(BINARY_CODES[ir.op[value]!]!));
			loadBoxed(RDX, ir.a[value]!);
			loadBoxed(RCX, ir.b[value]!);
			callHelper("binary");
			helperResult(value);
			asm.jmp(done);
		});
	};

	/** `+`, `-`, `*`, `/` and `%`: int32 with overflow and -0 checks, then doubles, then the helper. */
	const emitArithmetic = (value: number) => {
		const op = ir.op[value]!;
		const a = ir.a[value]!;
		const b = ir.b[value]!;
		const slow = asm.label();
		const done = asm.label();
		const doublePath = () => {
			if (op === Op.Mod) {
				asm.jmp(slow);
				return;
			}
			loadBoxed(RAX, a);
			loadBoxed(RCX, b);
			readNumber(XMM0, RAX, a, slow);
			readNumber(XMM1, RCX, b, slow);
			asm.sse(SSE_ARITHMETIC[op]!, XMM0, XMM1);
			box(RAX, XMM0);
			storeResult(value, RAX);
		};
		if (mayBeNumber(a) && mayBeNumber(b)) {
			if (op !== Op.Div && mayBeInt32(a) && mayBeInt32(b)) {
				const notInt32 = asm.label();
				loadBoxed(RAX, a);
				loadBoxed(RCX, b);
				if (!isInt32Constant(a)) requireInt32(RAX, notInt32);
				if (!isInt32Constant(b)) requireInt32(RCX, notInt32);
				switch (op) {
					case Op.Add:
					case Op.Sub:
						asm.mov(32, RDX, RAX);
						asm.alu(op === Op.Add ? "add" : "sub", 32, RDX, RCX);
						asm.jcc(Cc.o, notInt32);
						break;
					case Op.Mul: {
						asm.mov(32, RDX, RAX);
						asm.imul(32, RDX, RCX);
						asm.jcc(Cc.o, notInt32);
						// A zero product with a negative factor is -0, which only a double holds.
						const nonzero = asm.label();
						asm.test(32, RDX, RDX);
						asm.jcc(Cc.ne, nonzero);
						asm.mov(32, RSI, RAX);
						asm.alu("or", 32, RSI, RCX);
						asm.jcc(Cc.s, notInt32);
						asm.bind(nonzero);
						break;
					}
					default:
						// A non-negative dividend keeps the result's sign and never meets
						// INT32_MIN / -1.
						asm.test(32, RAX, RAX);
						asm.jcc(Cc.s, notInt32);
						asm.test(32, RCX, RCX);
						asm.jcc(Cc.e, notInt32);
						asm.cdq();
						asm.unary("idiv", 32, RCX);
				}
				boxInt32(RDX);
				storeResult(value, RDX);
				asm.bind(done);
				later(() => {
					asm.bind(notInt32);
					doublePath();
					asm.jmp(done);
				});
				binarySlowPath(value, slow, done);
				return;
			}
			doublePath();
		} else asm.jmp(slow);
		asm.bind(done);
		binarySlowPath(value, slow, done);
	};

	const emitNegate = (value: number) => {
		const a = ir.a[value]!;
		const slow = asm.label();
		const done = asm.label();
		if (mayBeNumber(a)) {
			loadBoxed(RAX, a);
			if (mayBeInt32(a)) {
				// -0 and -INT32_MIN are doubles.
				const notInt32 = asm.label();
				requireInt32(RAX, notInt32);
				asm.test(32, RAX, RAX);
				asm.jcc(Cc.e, notInt32);
				asm.mov(32, RDX, RAX);
				asm.unary("neg", 32, RDX);
				asm.jcc(Cc.o, notInt32);
				boxInt32(RDX);
				storeResult(value, RDX);
				asm.jmp(done);
				asm.bind(notInt32);
			}
			readNumber(XMM0, RAX, a, slow);
			negateDouble(XMM0);
			box(RAX, XMM0);
			storeResult(value, RAX);
		} else asm.jmp(slow);
		asm.bind(done);
		later(() => {
			asm.bind(slow);
			loadBoxed(RSI, a);
			callHelper("negate");
			helperResult(value);
			asm.jmp(done);
		});
	};

	/**
	 * The low word of `reg` = ToInt32 of a value that may be a Number; anything else
	 * branches to `slow`. CVTTSD2SI truncates a double below 2^63 in magnitude to the
	 * int64 whose low word is ToInt32; its indefinite result, for NaN, the
	 * infinities and larger magnitudes, takes `slow` too.
	 */
	const toInt32 = (reg: Gpr, value: number, slow: number) => {
		if (isConstant(ir.op[value]!)) {
			asm.movImm(reg, BigInt(constantNumber(value) | 0));
			return;
		}
		loadBoxed(reg, value);
		const notInt32 = asm.label();
		const ready = asm.label();
		requireInt32(reg, notInt32);
		asm.bind(ready);
		later(() => {
			asm.bind(notInt32);
			if (!isNumber(value)) requireNumber(reg, slow);
			asm.movqToXmm(XMM0, reg);
			asm.cvttsd2si(64, reg, XMM0);
			asm.movImm(TAG, 0x8000_0000_0000_0000n);
			asm.alu("cmp", 64, reg, TAG);
			asm.jcc(Cc.e, slow);
			asm.jmp(ready);
		});
	};

	/** `&`, `|`, `^`, the shifts and `~`: Numbers through ToInt32, anything else through the helper. */
	const emitBitwise = (value: number) => {
		const op = ir.op[value]!;
		const a = ir.a[value]!;
		const b = ir.b[value]!;
		const slow = asm.label();
		const done = asm.label();
		if (mayBeNumber(a) && (op === Op.BitNot || mayBeNumber(b))) {
			toInt32(RAX, a, slow);
			if (op !== Op.BitNot) toInt32(RCX, b, slow);
			switch (op) {
				case Op.BitAnd:
					asm.alu("and", 32, RAX, RCX);
					break;
				case Op.BitOr:
					asm.alu("or", 32, RAX, RCX);
					break;
				case Op.BitXor:
					asm.alu("xor", 32, RAX, RCX);
					break;
				case Op.ShiftLeft:
					asm.shiftCl("shl", 32, RAX);
					break;
				case Op.ShiftRight:
					asm.shiftCl("sar", 32, RAX);
					break;
				case Op.ShiftRightUnsigned:
					asm.shiftCl("shr", 32, RAX);
					break;
				default:
					asm.unary("not", 32, RAX);
			}
			if (op === Op.ShiftRightUnsigned) {
				// A uint32 above the int32 range is a double, whose bits are its boxing.
				const large = asm.label();
				asm.test(32, RAX, RAX);
				asm.jcc(Cc.s, large);
				boxInt32(RAX);
				storeResult(value, RAX);
				asm.jmp(done);
				asm.bind(large);
				asm.mov(32, RAX, RAX);
				asm.cvtsi2sd(XMM0, 64, RAX);
				asm.movqFromXmm(RAX, XMM0);
			} else boxInt32(RAX);
			storeResult(value, RAX);
		} else asm.jmp(slow);
		asm.bind(done);
		later(() => {
			asm.bind(slow);
			loadBoxed(RDX, a);
			if (op === Op.BitNot) {
				asm.movImm(RSI, BigInt(UnaryCode.bitNot));
				callHelper("unary");
			} else {
				asm.movImm(RSI, BigInt(BINARY_CODES[op]!));
				loadBoxed(RCX, b);
				callHelper("binary");
			}
			helperResult(value);
			asm.jmp(done);
		});
	};

	const emitToNumber = (value: number) => {
		const a = ir.a[value]!;
		if (isNumber(a)) {
			if (located[value] === 0) return;
			loadBoxed(RAX, a);
			storeResult(value, RAX);
			return;
		}
		loadBoxed(RAX, a);
		const slow = asm.label();
		const done = asm.label();
		requireNumber(RAX, slow);
		storeResult(value, RAX);
		asm.bind(done);
		later(() => {
			asm.bind(slow);
			loadBoxed(RSI, a);
			callHelper(ir.b[value] === 1 ? "number" : "toNumber");
			helperResult(value);
			asm.jmp(done);
		});
	};

	/**
	 * `Math.<name>(...)`: while the primordial-binding epoch is the initial one, the
	 * builtin is computed here on Number arguments. Otherwise, or for another
	 * argument, the fallback reads `Math` and the member and calls it. Rounding needs
	 * SSE4.1, so without it those calls always take the fallback.
	 */
	const emitMathCall = (value: number) => {
		const intrinsic = MATH_INTRINSICS[ir.a[value]!]!;
		const start = ir.b[value]!;
		const count = ir.c[value]!;
		const fallback = asm.label();
		const done = asm.label();
		const rounding =
			intrinsic.name === "floor" ||
			intrinsic.name === "ceil" ||
			intrinsic.name === "trunc" ||
			intrinsic.name === "round";
		if (rounding && !features.sse41) asm.jmp(fallback);
		else {
			asm.load(
				64,
				TAG,
				memory(
					VM,
					features.realms ? RealmVm.primordialEpoch : VM_PRIMORDIAL_EPOCH_OFFSET,
				),
			);
			asm.aluImm("cmp", 64, TAG, SEMANTIC_EPOCH_INITIAL);
			asm.jcc(Cc.ne, fallback);
			const argument = (entry: number, xmm: Xmm) => {
				const operand = ir.operands[start + entry]!;
				loadBoxed(RAX, operand);
				readNumber(xmm, RAX, operand, fallback);
			};
			const constantDouble = (xmm: Xmm, number: number) => {
				asm.movImm(RAX, doubleBits(number));
				asm.movqToXmm(xmm, RAX);
			};
			if (intrinsic.arity < 0) {
				const max = intrinsic.name === "max";
				if (count === 0) constantDouble(XMM0, max ? -Infinity : Infinity);
				else {
					argument(0, XMM0);
					for (let entry = 1; entry < count; entry++) {
						argument(entry, XMM1);
						// MAXSD and MINSD return the second operand for NaN and for equal
						// zeros, so both cases are decided first.
						const nan = asm.label();
						const ordinary = asm.label();
						const next = asm.label();
						asm.sse("ucomisd", XMM0, XMM1);
						asm.jcc(Cc.p, nan);
						asm.jcc(Cc.ne, ordinary);
						// Equal: +0 wins a max and -0 a min, by their sign bits.
						asm.sse(max ? "andpd" : "orpd", XMM0, XMM1);
						asm.jmp(next);
						asm.bind(ordinary);
						asm.sse(max ? "maxsd" : "minsd", XMM0, XMM1);
						asm.jmp(next);
						asm.bind(nan);
						asm.sse("addsd", XMM0, XMM1);
						asm.bind(next);
					}
				}
			} else {
				argument(0, XMM0);
				switch (intrinsic.name) {
					case "sqrt":
						asm.sse("sqrtsd", XMM0, XMM0);
						break;
					case "abs":
						asm.movqFromXmm(TAG, XMM0);
						asm.bit("btr", TAG, 63);
						asm.movqToXmm(XMM0, TAG);
						break;
					case "floor":
					case "ceil":
					case "trunc":
						asm.roundsd(XMM0, XMM0, Rounding[intrinsic.name]);
						break;
					default: {
						// round: floor(x), plus one when x - floor(x) >= 0.5, then a zero
						// result takes x's sign.
						const skip = asm.label();
						const keep = asm.label();
						asm.roundsd(XMM1, XMM0, Rounding.floor);
						asm.sse("movapd", XMM2, XMM0);
						asm.sse("subsd", XMM2, XMM1);
						constantDouble(XMM3, 0.5);
						asm.sse("ucomisd", XMM2, XMM3);
						asm.jcc(Cc.b, skip);
						constantDouble(XMM3, 1);
						asm.sse("addsd", XMM1, XMM3);
						asm.bind(skip);
						asm.sse("xorpd", XMM4, XMM4);
						asm.sse("ucomisd", XMM1, XMM4);
						asm.jcc(Cc.ne, keep);
						asm.jcc(Cc.p, keep);
						asm.sse("ucomisd", XMM0, XMM4);
						asm.jcc(Cc.ae, keep);
						negateDouble(XMM1);
						asm.bind(keep);
						asm.sse("movapd", XMM0, XMM1);
					}
				}
			}
			box(RAX, XMM0);
			storeResult(value, RAX);
		}
		asm.bind(done);
		const offset = siteOf(value);
		const state = stateOf(value);
		later(() => {
			asm.bind(fallback);
			storeArguments(start, count);
			asm.leaSymbol(RSI, SITES, offset);
			stateAddress(RDX, state);
			callHelper("global");
			checkException();
			asm.mov(64, at(receiverSlot), RAX);
			asm.mov(64, RSI, RAX);
			asm.leaSymbol(RDX, SITES, offset + NAME_SIZE);
			stateAddress(RCX, state + SITE_SIZE);
			callHelper("getNamed", { words: [receiverSlot] });
			checkException();
			asm.mov(64, at(methodSlot), RAX);
			asm.mov(64, RSI, RAX);
			asm.load(64, RDX, at(receiverSlot));
			asm.lea(RCX, at(vectorBase));
			asm.movImm(R8, BigInt(count));
			callHelper("callMethod", { words: [receiverSlot, methodSlot] });
			helperResult(value);
			asm.jmp(done);
		});
	};

	/** Puts the arguments of a call where a private entry with this signature takes them. */
	const passArguments = ({ parameters }: Signature, start: number, count: number) => {
		for (const [entry, kinds] of parameters.entries()) {
			const value = entry < count ? ir.operands[start + entry]! : undefined;
			if (kinds === Type.number && (value === undefined || !isNumber(value)))
				throw new Error(`${ir.name}: v${site} passes no Number as argument ${entry}`);
			const to = ENTRY_REGISTERS[entry]!;
			if (value === undefined) asm.movImm(to, Value.undefined);
			else loadBoxed(to, value);
		}
	};
	/** The entry registers of a call that passes no vector, but for receiver and callee. */
	const passRegisters = (start: number, count: number) => {
		for (let entry = 0; entry < count; entry++)
			loadBoxed(ENTRY_REGISTERS[entry]!, ir.operands[start + entry]!);
		asm.mov(64, RDI, VM);
		asm.movImm(RCX, BigInt(~count));
		asm.movImm(R9, 0n);
		asm.storeImm(64, at(8), 0);
	};

	/**
	 * Calls the loaded function directly when its code is the callee's, as in the arm64
	 * backend. The runtime takes the callee's registers, so a miss only changes the target.
	 */
	const emitGuardedCall = (value: number) => {
		const op = ir.op[value]!;
		const start = ir.b[value]!;
		const prefix = guardedPrefix(op);
		const count = ir.c[value]! - prefix;
		const signature = features.realms ? undefined : calledSignature(ir, value);
		// Only the callee's own code takes registers, so a miss writes the vector first.
		const passes =
			signature !== undefined || (!features.realms && passesInRegisters(count));
		if (!passes) storeArguments(start + prefix, count);
		const taken = beginExit(HELPERS.callLoaded);
		if (!passes) loadEntryArguments(count);
		else asm.mov(64, RDI, VM);
		if (op === Op.GuardedCallMethod) loadBoxed(RSI, ir.operands[start + 1]!);
		else asm.movImm(RSI, Value.undefined);
		loadBoxed(RAX, ir.operands[start]!);
		asm.mov(64, at(0), RAX);
		const returned = asm.label();
		// Entering a function of another realm switches realms, which the runtime does.
		if (features.realms) asm.call(helper("callLoaded"));
		else {
			const callee = ir.a[value]!;
			const miss = asm.label();
			requireCode(callee, miss);
			if (signature !== undefined) passArguments(signature, start + prefix, count);
			else if (passes) passRegisters(start + prefix, count);
			asm.load(64, R9, memory(RAX, FUNCTION_ENVIRONMENT_OFFSET));
			asm.call(inputs.callee(callee));
			later(() => {
				asm.bind(miss);
				if (passes) {
					storeArguments(start + prefix, count);
					loadEntryArguments(count);
				}
				asm.call(helper("callLoaded"));
				asm.jmp(returned);
			});
		}
		asm.bind(returned);
		endExit(taken);
		helperResult(value);
	};

	/** Moves a jump's arguments into its target's phis, as if all at once. */
	const jumpMoves = (jump: number) => {
		const target = ir.a[jump]!;
		const moves: Array<{ value: number; phi: number }> = [];
		for (let entry = 0; entry < ir.c[jump]!; entry++) {
			const phi = ir.blockStart[target]! + entry;
			const value = ir.operands[ir.b[jump]! + entry]!;
			if (located[phi] === 1 && value !== phi) moves.push({ value, phi });
		}
		const sources = new Set(moves.map((move) => move.value));
		if (!moves.some((move) => sources.has(move.phi))) {
			for (const { value, phi } of moves) {
				loadBoxed(RAX, value);
				asm.mov(64, slot(phi), RAX);
			}
			return;
		}
		// A phi that another move still reads: stage every source first.
		moves.forEach(({ value }, entry) => {
			loadBoxed(RAX, value);
			asm.mov(64, at(stagingBase + 8 * entry), RAX);
		});
		moves.forEach(({ phi }, entry) => {
			asm.load(64, RAX, at(stagingBase + 8 * entry));
			asm.mov(64, slot(phi), RAX);
		});
	};

	const emitOperation = (value: number, next: number | undefined) => {
		const op = ir.op[value]!;
		const a = ir.a[value]!;
		const b = ir.b[value]!;
		const c = ir.c[value]!;
		site = value;
		switch (op) {
			case Op.Phi:
			case Op.Number:
			case Op.Boolean:
			case Op.Undefined:
			case Op.Null:
				return;
			case Op.Param: {
				// The prologue stores what comes in registers.
				if (located[value] === 0 || takes !== undefined) return;
				const missing = asm.label();
				asm.movImm(RAX, Value.undefined);
				asm.aluImm("cmp", 32, at(argcSlot), a);
				asm.jcc(Cc.le, missing);
				asm.load(64, RCX, at(argsSlot));
				asm.load(64, RAX, memory(RCX, 8 * a));
				asm.bind(missing);
				storeResult(value, RAX);
				return;
			}
			case Op.Add:
			case Op.Sub:
			case Op.Mul:
			case Op.Div:
			case Op.Mod:
				emitArithmetic(value);
				return;
			case Op.Pow:
				asm.movImm(RSI, BigInt(BinaryCode.pow));
				loadBoxed(RDX, a);
				loadBoxed(RCX, b);
				callHelper("binary");
				helperResult(value);
				return;
			case Op.BitAnd:
			case Op.BitOr:
			case Op.BitXor:
			case Op.ShiftLeft:
			case Op.ShiftRight:
			case Op.ShiftRightUnsigned:
			case Op.BitNot:
				emitBitwise(value);
				return;
			case Op.TypeOf:
				if (located[value] === 0) return;
				loadBoxed(RSI, a);
				callHelper("typeof");
				storeResult(value, RAX);
				return;
			case Op.Lt:
			case Op.Le:
			case Op.Gt:
			case Op.Ge:
			case Op.Eq:
			case Op.Ne:
			case Op.StrictEq:
			case Op.StrictNe:
			case Op.UnitEq:
			case Op.UnitNe:
			case Op.IsCallee:
				if (fused[value] === 0)
					booleanFrom(value, (truthy, falsy) => compareBranch(value, truthy, falsy));
				return;
			case Op.Neg:
				emitNegate(value);
				return;
			case Op.Not:
				// The boolean is the negation, so its branches swap.
				booleanFrom(value, (truthy, falsy) => truthiness(a, falsy, truthy));
				return;
			case Op.ToNumber:
				emitToNumber(value);
				return;
			case Op.MathCall:
				emitMathCall(value);
				return;
			case Op.Call: {
				const callee = inputs.callee(a);
				const signature = calledSignature(ir, value);
				if (signature !== undefined) {
					const taken = beginExit(callee);
					asm.lea(RAX, at(vectorBase));
					asm.mov(64, at(0), RAX);
					passArguments(signature, b, c);
					asm.mov(64, RDI, VM);
					asm.movImm(RSI, Value.undefined);
					asm.movImm(R9, 0n);
					asm.call(callee);
					endExit(taken);
					helperResult(value);
					return;
				}
				let taken: TakenExit;
				if (passesInRegisters(c) && furtherFields(ir, value) === 0) {
					taken = beginExit(callee);
					passRegisters(b, c);
				} else {
					storeArguments(b, c);
					taken = beginExit(callee);
					loadEntryArguments(c);
				}
				asm.movImm(RSI, Value.undefined);
				asm.movImm(RAX, Value.undefined);
				asm.mov(64, at(0), RAX);
				asm.call(callee);
				endExit(taken);
				helperResult(value);
				return;
			}
			case Op.CallValue:
				storeArguments(b, c);
				loadBoxed(RSI, a);
				asm.lea(RDX, at(vectorBase));
				asm.movImm(RCX, BigInt(c));
				callHelper("call");
				helperResult(value);
				return;
			case Op.Captures:
				if (located[value] === 0) return;
				// Closures that capture nothing get no vector.
				if (inputs.layout.length === 0) {
					asm.storeImm(64, slot(value), 0);
					return;
				}
				asm.movImm(RSI, BigInt(inputs.layout.length));
				callHelper("captures");
				helperResult(value);
				return;
			case Op.Closure:
				loadBoxed(RDX, b);
				asm.leaSymbol(RSI, inputs.definition(a), 0);
				callHelper("closure");
				helperResult(value);
				return;
			case Op.CaptureRead: {
				const vector = inputs.slots.get(ir.bindings[a]!);
				if (vector === undefined)
					throw new Error(`${ir.name}: no capture slot for ${ir.bindings[a]}`);
				if (located[value] === 0) return;
				asm.load(64, RAX, at(envSlot));
				asm.load(64, RAX, memory(RAX, CAPTURE_SLOTS_OFFSET + 8 * vector));
				storeResult(value, RAX);
				return;
			}
			case Op.CaptureStore: {
				// A binding no live closure reads has no slot, and its stores vanish.
				const vector = inputs.layout.indexOf(ir.bindings[a]!);
				if (vector < 0) return;
				loadBoxed(RCX, b);
				loadBoxed(RSI, c);
				const slow = asm.label();
				const done = asm.label();
				storeCapture(RSI, RCX, vector, slow);
				asm.jmp(done);
				asm.bind(slow);
				asm.movImm(RDX, BigInt(vector));
				callHelper("captureStore");
				asm.bind(done);
				return;
			}
			case Op.ConstantRead:
				throw new Error(
					`${ir.name}: constant read v${value} reached code generation unresolved`,
				);
			case Op.Array:
				storeArguments(b, c);
				asm.lea(RSI, at(vectorBase));
				asm.movImm(RDX, BigInt(c));
				callHelper("array");
				helperResult(value);
				return;
			case Op.Destructure:
				loadBoxed(RSI, a);
				asm.lea(RDX, at(regionBase + regions.get(value)!));
				asm.movImm(RCX, BigInt(c));
				if (b !== 0) asm.movImm(R8, BigInt(b));
				callHelper(b === 0 ? "destructure" : "destructureSkipping");
				checkException();
				return;
			case Op.Element:
				if (located[value] === 0) return;
				asm.load(
					64,
					RAX,
					at(
						ir.op[a] === Op.Call
							? vectorBase + 8 * (b - 1)
							: regionBase + regions.get(a)! + 8 * b,
					),
				);
				storeResult(value, RAX);
				return;
			case Op.Invocation:
				if (located[value] === 0) return;
				asm.load(64, RAX, at(invocationSlot + a * 8));
				storeResult(value, RAX);
				return;
			case Op.This:
				if (located[value] === 0) return;
				asm.load(64, RAX, at(thisSlot));
				storeResult(value, RAX);
				return;
			case Op.String: {
				if (located[value] === 0) return;
				const done = asm.label();
				stateAddress(RDX, stateOf(value));
				asm.load(64, RAX, memory(RDX, 0));
				asm.test(64, RAX, RAX);
				asm.jcc(Cc.ne, done);
				asm.leaSymbol(RSI, SITES, siteOf(value));
				callHelper("string");
				asm.bind(done);
				storeResult(value, RAX);
				return;
			}
			case Op.ToString:
				emitStringConversion(value, a, false);
				return;
			case Op.IsEmpty:
				if (located[value] === 0) return;
				booleanFrom(value, (truthy, falsy) => {
					loadBoxed(RAX, a);
					asm.movImm(TAG, Value.empty);
					asm.alu("cmp", 64, RAX, TAG);
					asm.jcc(Cc.e, truthy);
					asm.jmp(falsy);
				});
				return;
			case Op.IsNullish:
				if (located[value] === 0) return;
				booleanFrom(value, (truthy, falsy) => {
					// undefined is one above null, so the difference is at most one, unsigned,
					// for exactly those two.
					loadBoxed(RAX, a);
					asm.movImm(TAG, Value.null);
					asm.alu("sub", 64, RAX, TAG);
					asm.aluImm("cmp", 64, RAX, 1);
					asm.jcc(Cc.be, truthy);
					asm.jmp(falsy);
				});
				return;
			case Op.ModuleRead: {
				asm.leaSymbol(RAX, inputs.calleeRow(a), 0);
				asm.load(32, RAX, memory(RAX, DefinitionField.function));
				asm.load(64, RCX, memory(VM, VM_COMPILED_STATE_OFFSET));
				asm.load(64, RCX, memory(RCX, STATE_MODULE_CELLS_OFFSET));
				asm.load(64, RCX, memory(RCX, 0, RAX, 8));
				asm.load(64, RAX, memory(RCX, (c < 0 ? ~c : c) * 8));
				asm.movImm(TAG, Value.empty);
				asm.alu("cmp", 64, RAX, TAG);
				if (c < 0) {
					asm.movImm(RCX, Value.undefined);
					asm.cmov(Cc.e, 64, RAX, RCX);
					storeResult(value, RAX);
					return;
				}
				const empty = asm.label();
				asm.jcc(Cc.e, empty);
				storeResult(value, RAX);
				// An empty cell always throws, so this never comes back.
				later(() => {
					asm.bind(empty);
					asm.leaSymbol(RSI, inputs.calleeRow(a), 0);
					asm.leaSymbol(RDX, SITES, sites.offsets.get(value)!);
					asm.movImm(RCX, BigInt(c));
					callHelper("moduleRead");
					leaveWithException(handler);
				});
				return;
			}
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				storeArguments(b, c);
				asm.leaSymbol(RSI, inputs.calleeRow(a), 0);
				asm.lea(RDX, at(vectorBase));
				asm.movImm(RCX, BigInt(op - Op.ModuleRead));
				callHelper("moduleBinding");
				helperResult(value);
				return;
			case Op.Runtime: {
				const name = RUNTIME[a]!.name;
				if (name === "templatePart") {
					emitStringConversion(value, ir.operands[b]!, true);
					return;
				}
				const done = asm.label();
				if (name === "toNumeric" || name === "numericUpdate") {
					const unit = ir.operands[b + 1]!;
					const delta = ir.op[unit] === Op.Number ? constantNumber(unit) : 0;
					if (name === "toNumeric" || delta === 1 || delta === -1) {
						const miss = asm.label();
						loadBoxed(RAX, ir.operands[b]!);
						if (name === "toNumeric") requireNumber(RAX, miss);
						else {
							requireInt32(RAX, miss);
							asm.aluImm("add", 32, RAX, delta);
							asm.jcc(Cc.o, miss);
							boxInt32(RAX);
						}
						asm.jmp(done);
						asm.bind(miss);
					}
				}
				if (vectorReads.has(value)) {
					const materialized = asm.label();
					loadBoxed(RAX, ir.operands[b]!);
					asm.movImm(TAG, Value.undefined);
					asm.alu("cmp", 64, RAX, TAG);
					asm.jcc(Cc.ne, materialized);
					asm.jmp(done);
					asm.bind(materialized);
				}
				const read = name === "rawContext" || name === "readContext";
				const write = name === "initializeContext" || name === "assignContext";
				const slotValue = ir.operands[b + 1]!;
				if ((read || write) && ir.op[slotValue] === Op.Number) {
					const index = constantNumber(slotValue);
					const offset = CAPTURE_SLOTS_OFFSET + 8 * index;
					const tdz = name === "readContext" || name === "assignContext";
					const miss = tdz ? asm.label() : -1;
					loadBoxed(RSI, ir.operands[b]!);
					asm.movImm(TAG, Value.payload);
					asm.alu("and", 64, RSI, TAG);
					if (read || tdz) asm.load(64, RAX, memory(RSI, offset));
					if (tdz) {
						asm.movImm(TAG, Value.empty);
						asm.alu("cmp", 64, RAX, TAG);
						asm.jcc(Cc.e, miss);
					}
					if (write) {
						const slow = asm.label();
						const stored = asm.label();
						loadBoxed(RCX, ir.operands[b + 2]!);
						storeCapture(RSI, RCX, index, slow);
						asm.jmp(stored);
						asm.bind(slow);
						asm.movImm(RDX, BigInt(index));
						callHelper("captureStore");
						asm.bind(stored);
						if (located[value] !== 0) asm.movImm(RAX, Value.undefined);
					}
					storeResult(value, RAX);
					if (tdz)
						// An empty slot always throws, so this never comes back.
						later(() => {
							asm.bind(miss);
							loadBoxed(RSI, ir.operands[b + c - 1]!);
							callHelper("throwUninitialized");
							leaveWithException(handler);
						});
					return;
				}
				const { by, passes } = nativeCall(a);
				if (passes === "arguments") {
					const registers = [RSI, RDX, RCX] as const;
					if (c > registers.length)
						throw new Error(`${ir.name}: v${value} passes ${c} operands to ${name}`);
					for (let operand = 0; operand < c; operand++)
						loadBoxed(registers[operand]!, ir.operands[b + operand]!);
				} else {
					storeArguments(b, c);
					asm.movImm(RSI, BigInt(a));
					asm.lea(RDX, at(vectorBase));
					asm.movImm(RCX, BigInt(c));
				}
				callHelper(by);
				checkException();
				asm.bind(done);
				storeResult(value, RAX);
				return;
			}
			case Op.Rest: {
				const limit = vectorReads.get(value);
				const done = asm.label();
				if (limit !== undefined) {
					const materialize = asm.label();
					asm.aluImm("cmp", 32, at(argcSlot), limit);
					asm.jcc(Cc.l, materialize);
					asm.movImm(RAX, Value.undefined);
					asm.jmp(done);
					asm.bind(materialize);
				}
				const counted = asm.label();
				asm.load(64, RSI, at(argsSlot));
				asm.load(32, RDX, at(argcSlot));
				asm.aluImm("sub", 32, RDX, a);
				asm.jcc(Cc.g, counted);
				asm.alu("xor", 32, RDX, RDX);
				asm.bind(counted);
				asm.aluImm("add", 64, RSI, a * 8);
				callHelper("array");
				checkException();
				asm.bind(done);
				storeResult(value, RAX);
				return;
			}
			case Op.FunctionValue:
				if (located[value] === 0) return;
				asm.leaSymbol(RSI, inputs.calleeRow(a), 0);
				callHelper("functionValue");
				storeResult(value, RAX);
				return;
			case Op.Global:
				asm.leaSymbol(RSI, SITES, siteOf(value));
				stateAddress(RDX, stateOf(value));
				callHelper(b === GlobalRead.typeof ? "globalTypeof" : "global");
				helperResult(value);
				return;
			case Op.SetGlobal:
				asm.leaSymbol(RSI, SITES, siteOf(value));
				stateAddress(RDX, stateOf(value));
				loadBoxed(RCX, c);
				callHelper(b === GlobalWrite.sloppy ? "setGlobalSloppy" : "setGlobal");
				checkException();
				return;
			case Op.GetNamed: {
				const done = asm.label();
				loadBoxed(RSI, a);
				if (vectorReads.has(a)) {
					const materialized = asm.label();
					asm.movImm(RAX, Value.undefined);
					asm.alu("cmp", 64, RSI, RAX);
					asm.jcc(Cc.ne, materialized);
					asm.load(32, RAX, at(argcSlot));
					boxInt32(RAX);
					asm.jmp(done);
					asm.bind(materialized);
				}
				asm.leaSymbol(RDX, SITES, siteOf(value));
				stateAddress(RCX, stateOf(value));
				callHelper("getNamed");
				checkException();
				asm.bind(done);
				storeResult(value, RAX);
				return;
			}
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				loadBoxed(RSI, a);
				asm.leaSymbol(RDX, SITES, siteOf(value));
				stateAddress(RCX, stateOf(value));
				loadBoxed(R8, c);
				callHelper(op === Op.SetNamed ? "setNamed" : "setNamedSloppy");
				checkException();
				return;
			case Op.GetElement:
				emitElementRead(value, a, b);
				storeResult(value, RAX);
				return;
			case Op.CodeUnit: {
				if (located[value] === 0) return;
				const done = asm.label();
				loadBoxed(RSI, a);
				asm.movImm(RAX, Value.int32Tag | 0xffff_ffffn);
				asm.mov(64, TAG, RSI);
				asm.shift("sar", 64, TAG, 48);
				asm.aluImm("cmp", 32, TAG, STRING_CLASS);
				asm.jcc(Cc.ne, done);
				loadBoxed(RDX, b);
				callHelper("codeUnit");
				boxInt32(RAX);
				asm.bind(done);
				storeResult(value, RAX);
				return;
			}
			case Op.UnitElement: {
				const read = asm.label();
				const done = asm.label();
				loadBoxed(RSI, c);
				asm.test(32, RSI, RSI);
				asm.jcc(Cc.s, read);
				callHelper("cachedCodeUnit");
				asm.test(64, RAX, RAX);
				asm.jcc(Cc.e, read);
				asm.bind(done);
				storeResult(value, RAX);
				later(() => {
					asm.bind(read);
					emitElementRead(value, a, b);
					asm.jmp(done);
				});
				return;
			}
			case Op.SetElement:
			case Op.SetElementSloppy:
				loadBoxed(RSI, a);
				loadBoxed(RDX, b);
				loadBoxed(RCX, c);
				callHelper(op === Op.SetElement ? "setElement" : "setElementSloppy");
				checkException();
				return;
			case Op.PropertyKey:
				loadBoxed(RSI, a);
				loadBoxed(RDX, b);
				callHelper("propertyKey");
				helperResult(value);
				return;
			case Op.Object:
				storeArguments(b, c);
				asm.leaSymbol(RSI, SITES, siteOf(value));
				stateAddress(RDX, stateOf(value));
				asm.lea(RCX, at(vectorBase));
				asm.movImm(R8, BigInt(c));
				callHelper("object");
				helperResult(value);
				return;
			case Op.CallMethod:
				storeArguments(b + 1, c - 1);
				loadBoxed(RSI, a);
				loadBoxed(RDX, ir.operands[b]!);
				asm.lea(RCX, at(vectorBase));
				asm.movImm(R8, BigInt(c - 1));
				callHelper("callMethod");
				helperResult(value);
				return;
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				emitGuardedCall(value);
				return;
			case Op.Return:
				if (ir.generator) {
					loadBoxed(RDX, a);
					asm.load(64, RSI, at(invocationSlot + 16));
					callHelper("generatorComplete");
				} else {
					if (c > 0) asm.load(64, RCX, at(argsSlot));
					for (let entry = 0; entry < c; entry++) {
						loadBoxed(RAX, ir.operands[b + entry]!);
						asm.mov(64, memory(RCX, 8 * entry), RAX);
					}
					loadBoxed(RAX, a);
				}
				if (leavePoll >= 0) {
					asm.aluImm("cmp", 64, memory(VM, VM_ENTRY_STACK_LIMIT_OFFSET), -1);
					asm.jcc(Cc.e, leavePoll);
				}
				epilogue();
				return;
			case Op.Jump:
				jumpMoves(value);
				jumpUnless(blockLabels[a]!, next);
				return;
			case Op.Branch:
				if (fused[a] === 1) {
					site = a;
					compareBranch(a, blockLabels[b]!, blockLabels[c]!, next);
				} else truthiness(a, blockLabels[b]!, blockLabels[c]!);
				return;
			case Op.Check:
				jumpUnless(blockLabels[b]!, next);
				return;
			case Op.Throw:
				loadBoxed(RSI, a);
				callHelper("throw");
				leaveWithException(exceptionExit);
				return;
			case Op.Resuming:
				if (located[value] === 0) return;
				booleanFrom(value, (truthy, falsy) => {
					asm.aluImm("cmp", 64, at(invocationSlot + 16), 0);
					asm.jcc(Cc.ne, truthy);
					asm.jmp(falsy);
				});
				return;
			case Op.Resume:
				asm.load(64, RSI, at(invocationSlot + 16));
				asm.lea(RDX, at(regionBase + regions.get(value)!));
				asm.movImm(RCX, BigInt(a));
				callHelper("resume");
				// The point, boxed as an int32.
				asm.mov(32, RAX, RAX);
				asm.movImm(TAG, Value.int32Tag);
				asm.alu("or", 64, RAX, TAG);
				storeResult(value, RAX);
				return;
			case Op.Restore:
				if (located[value] === 0) return;
				asm.load(64, RAX, at(regionBase + regions.get(a)! + 8 * b));
				storeResult(value, RAX);
				return;
			case Op.ResumeMode:
				asm.load(32, RAX, at(argcSlot));
				boxInt32(RAX);
				storeResult(value, RAX);
				return;
			case Op.Resumed: {
				if (a !== 0) {
					asm.load(64, RAX, at(invocationSlot));
					storeResult(value, RAX);
					return;
				}
				// A resumption passes its mode as the argument count and the sent value
				// as new.target.
				const thrown = asm.label();
				asm.aluImm("cmp", 32, at(argcSlot), 1);
				asm.jcc(Cc.e, thrown);
				asm.load(64, RAX, at(invocationSlot));
				storeResult(value, RAX);
				later(() => {
					asm.bind(thrown);
					asm.load(64, RSI, at(invocationSlot));
					callHelper("throw");
					leaveWithException(handler);
				});
				return;
			}
			case Op.Suspend: {
				for (let entry = 0; entry < c; entry++) {
					loadBoxed(RAX, ir.operands[b + entry]!);
					asm.mov(64, at(vectorBase + 8 * (AwaitWord.operands + entry)), RAX);
				}
				asm.load(64, RAX, at(thisSlot));
				asm.mov(64, at(vectorBase + 8 * AwaitWord.this), RAX);
				const owner = ir.generator && (a & 3) !== Suspension.start;
				asm.load(64, RAX, at(invocationSlot + (owner ? 16 : 8)));
				asm.mov(64, at(vectorBase + 8 * AwaitWord.callee), RAX);
				asm.load(64, RAX, at(envSlot));
				asm.mov(64, at(vectorBase + 8 * AwaitWord.captures), RAX);
				asm.storeImm(
					64,
					at(vectorBase + 8 * AwaitWord.position),
					positionRow(inputs.positions, ir.position[value]!) + 1,
				);
				asm.lea(RSI, at(vectorBase));
				asm.movImm(RDX, BigInt(c));
				asm.movImm(RCX, BigInt(a));
				asm.movImm(R8, BigInt(capacity));
				asm.leaSymbol(R9, inputs.row, 0);
				callHelper("await");
				epilogue();
				return;
			}
			case Op.Exception:
				callHelper("catch");
				answer("terminated");
				testException();
				asm.jcc(Cc.e, exceptionExit);
				storeResult(value, RAX);
				return;
			default:
				throw new Error(`${ir.name}: no code for operation ${op} at v${value}`);
		}
	};

	/** The parameters that come in registers and are read. */
	const parameters =
		takes === undefined ? [] : parametersOf(ir).filter((value) => located[value] === 1);
	/**
	 * Gets the parameters the body reads into their registers when they are not there: from
	 * the vector an ordinary call passes, or `undefined` for one that a direct call left out.
	 */
	const loadParameters = () => {
		const incomplete = asm.label();
		const vector = asm.label();
		const taken = asm.label();
		const read = [...new Set(parameters.map((value) => ir.a[value]!))];
		// The complement of a count is at most that of a smaller one.
		asm.aluImm("cmp", 32, RCX, ~(Math.max(...read) + 1));
		asm.jcc(Cc.g, incomplete);
		asm.bind(taken);
		later(() => {
			asm.bind(incomplete);
			asm.movImm(RAX, Value.undefined);
			asm.test(32, RCX, RCX);
			asm.jcc(Cc.ns, vector);
			for (const entry of read) {
				asm.aluImm("cmp", 32, RCX, ~(entry + 1));
				asm.cmov(Cc.g, 64, ENTRY_REGISTERS[entry]!, RAX);
			}
			asm.jmp(taken);
			asm.bind(vector);
			asm.mov(64, RAX, RDX);
			for (const entry of read) {
				const missing = asm.label();
				asm.movImm(ENTRY_REGISTERS[entry]!, Value.undefined);
				asm.aluImm("cmp", 32, RCX, entry);
				asm.jcc(Cc.le, missing);
				asm.load(64, ENTRY_REGISTERS[entry]!, memory(RAX, 8 * entry));
				asm.bind(missing);
			}
			asm.jmp(taken);
		});
	};
	/** Writes arguments that came in registers to a vector of the function's own. */
	const buildVector = () => {
		const passed = asm.label();
		const built = asm.label();
		asm.test(32, RCX, RCX);
		asm.jcc(Cc.s, passed);
		asm.bind(built);
		later(() => {
			asm.bind(passed);
			for (let entry = 0; entry < REGISTER_ARGUMENTS; entry++)
				asm.mov(64, at(passedSlot + 8 * entry), ENTRY_REGISTERS[entry]!);
			asm.lea(RDX, at(passedSlot));
			asm.aluImm("xor", 32, RCX, -1);
			asm.movImm(R8, Value.undefined);
			asm.jmp(built);
		});
	};

	/** Returns, which leaves a pending exception to the caller's own test. */
	function epilogue(): void {
		if (unanswered !== undefined) answer("return");
		asm.storeImm(64, record(FrameRecord.descriptor), 0);
		asm.load(64, RBX, at(saveBase));
		asm.leave();
		asm.ret();
	}

	// Prologue: frame pointer, then RSP lowered in probed steps so no guard page is skipped.
	asm.push(RBP);
	asm.mov(64, RBP, RSP);
	if (frameSize > UNCHECKED_FRAME) {
		// Nothing is saved yet, so overflowing returns through the frame pointer alone.
		// 0 as the limit leaves the check to the guard page.
		const fits = asm.label();
		asm.load(64, RAX, memory(RDI, VM_STACK_LIMIT_OFFSET));
		asm.aluImm("add", 64, RAX, frameSize);
		asm.alu("cmp", 64, RSP, RAX);
		asm.jcc(Cc.ae, fits);
		const taken = beginExit(HELPERS.stackOverflow, { taker: "entry" });
		asm.call(helper("stackOverflow"));
		endExit(taken);
		answer("leave");
		asm.movImm(RAX, Value.undefined);
		asm.leave();
		asm.ret();
		asm.bind(fits);
	}
	for (let remaining = frameSize; remaining > 0;) {
		const step = Math.min(remaining, PROBE_STEP);
		asm.aluImm("sub", 64, RSP, step);
		remaining -= step;
		if (frameSize > PROBE_STEP) asm.storeImm(64, at(0), 0);
	}
	asm.mov(64, at(saveBase), RBX);
	asm.mov(64, VM, RDI);
	// Before the entry check, whose stack overflow captures a trace through this frame.
	asm.leaSymbol(RAX, FRAMES_SYMBOL_ELF, 0);
	asm.mov(64, record(FrameRecord.descriptor), RAX);
	asm.mov(64, record(FrameRecord.frame), RBP);
	asm.leaSymbol(RAX, inputs.reported, 0);
	asm.load(32, RAX, memory(RAX, DefinitionField.function));
	if (ir.name === ENTRY_LAUNCHER)
		asm.storeImm(32, record(FrameRecord.function), HIDDEN_FRAME);
	else asm.mov(32, record(FrameRecord.function), RAX);
	if (stateful) {
		if (inputs.reported !== inputs.row) {
			asm.leaSymbol(RAX, inputs.row, 0);
			asm.load(32, RAX, memory(RAX, DefinitionField.function));
		}
		// rcx still holds the argument count, which the frame takes below.
		asm.load(64, R11, memory(VM, VM_COMPILED_STATE_OFFSET));
		asm.load(64, R11, memory(R11, 0, RAX, 8));
		asm.mov(64, at(stateSlot), R11);
	}
	asm.storeImm(
		32,
		record(FrameRecord.position),
		positionRow(inputs.positions, ir.entry) + 1,
	);
	// A module body reads no arguments, unless top-level await makes it resumable.
	if (ir.kind !== "module" || resumable) {
		if (takesVector) {
			buildVector();
			asm.mov(64, at(argsSlot), RDX);
			asm.mov(64, at(argcSlot), RCX);
		} else {
			if (ir.signature === undefined && parameters.length > 0) loadParameters();
			for (const value of parameters)
				asm.mov(64, slot(value), ENTRY_REGISTERS[ir.a[value]!]!);
			if (returnedFields(ir) > 0) {
				asm.load(64, RAX, memory(RBP, 16));
				asm.mov(64, at(argsSlot), RAX);
			}
		}
		asm.mov(64, at(envSlot), R9);
		if (resumable || ir.op.includes(Op.This)) asm.mov(64, at(thisSlot), RSI);
		if (resumable || newTarget) asm.mov(64, at(invocationSlot), R8);
		if (resumable || incomingCallee) {
			asm.load(64, RAX, memory(RBP, 16));
			asm.mov(64, at(invocationSlot + 8), RAX);
		}
		if (resumable) {
			asm.load(64, RAX, memory(RBP, 24));
			asm.mov(64, at(invocationSlot + 16), RAX);
		}
	}
	if (features.preciseRoots) {
		asm.load(64, TAG, memory(VM, VM_ROOT_FRAME_HEAD_OFFSET));
		asm.mov(64, at(rootBase + RootFrame.prev), TAG);
		asm.lea(TAG, at(rootBase + RootFrame.descriptorOffset));
		asm.mov(64, at(rootBase + RootFrame.descriptor), TAG);
		asm.lea(TAG, at(rootBase + RootFrame.values));
		asm.mov(64, at(rootBase + RootFrame.slots), TAG);
		asm.storeImm(64, at(rootBase + RootFrame.inactive), 0);
		asm.storeImm(64, at(rootBase + RootFrame.inactiveTail), 0);
		asm.storeImm(64, at(rootBase + RootFrame.inactiveCount), 0);
		asm.storeImm(32, at(rootBase + RootFrame.descriptorOffset), 0);
	}
	// Every argument is in the frame, so the entry check's call clobbers nothing live.
	const entered = asm.label();
	const enterLimit = asm.label();
	asm.load(64, RAX, memory(VM, VM_ENTRY_STACK_LIMIT_OFFSET));
	asm.alu("cmp", 64, RSP, RAX);
	asm.jcc(Cc.b, enterLimit);
	asm.bind(entered);

	// SP is the one the entry check passed, so a loop's poll cannot throw a stack
	// overflow; a termination leaves past every handler.
	const poll = (block: number) => {
		const slow = asm.label();
		const resume = asm.label();
		asm.load(64, RAX, memory(VM, VM_ENTRY_STACK_LIMIT_OFFSET));
		asm.alu("cmp", 64, RSP, RAX);
		asm.jcc(Cc.b, slow);
		asm.bind(resume);
		later(() => {
			asm.bind(slow);
			callHelper("enter", { taker: { poll: block } });
			leaveUnlessEntered();
			asm.jmp(resume);
		});
	};

	blockLabels = Array.from({ length: ir.blocks }, () => asm.label());
	for (let block = 0; block < ir.blocks; block++) {
		asm.bind(blockLabels[block]!);
		const last = ir.blockStart[block + 1]! - 1;
		handler = ir.op[last] === Op.Check ? blockLabels[ir.c[last]!]! : exceptionExit;
		if (loopHeader[block] === 1) poll(block);
		const next = block + 1 < ir.blocks ? blockLabels[block + 1] : undefined;
		for (let value = ir.blockStart[block]!; value <= last; value++) {
			emitOperation(value, next);
			requireAnswered();
		}
	}
	while (deferred.length > 0) {
		const pending = deferred;
		deferred = [];
		for (const code of pending) {
			code();
			requireAnswered();
		}
	}

	asm.bind(enterLimit);
	// The caller of a private entry keeps what it passes alive; the runtime does not.
	callHelper("enter", {
		taker: "entry",
		...(ir.signature === undefined && {
			words: parameters.map((value) => slotBase + 8 * value),
		}),
	});
	leaveUnlessEntered();
	asm.jmp(entered);

	// Only what it returns is live, and the helper roots that.
	if (leavePoll >= 0) {
		asm.bind(leavePoll);
		asm.mov(64, RSI, RAX);
		asm.mov(64, RDI, VM);
		const further = returnedFields(ir);
		if (further > 0) {
			asm.load(64, RDX, at(argsSlot));
			asm.movImm(RCX, BigInt(further));
		}
		const leave = further > 0 ? "leaveFields" : "leave";
		const taken = beginExit(HELPERS[leave], { taker: "end" });
		asm.call(helper(leave));
		endExit(taken);
		epilogue();
	}

	// A pending exception returns undefined; the caller's own check propagates it.
	asm.bind(exceptionExit);
	if (ir.generator) {
		asm.load(64, RSI, at(invocationSlot + 16));
		asm.movImm(RDX, Value.undefined);
		callHelper("generatorComplete", { taker: "end", words: [entryState] });
	} else asm.movImm(RAX, Value.undefined);
	epilogue();

	const { code, relocations } = asm.finish();
	analysis.finish();
	// Table rows are read as int32 pairs, so the table starts aligned.
	const codeSize =
		Math.ceil(code.length / POSITION_TABLE_ALIGNMENT) * POSITION_TABLE_ALIGNMENT;
	const table = positionTableBytes(inputs.positions);
	const text = new Uint8Array(codeSize + table.length).fill(INT3, code.length, codeSize);
	text.set(code);
	text.set(table, codeSize);
	return {
		code: text,
		codeSize,
		positionCount: inputs.positions.offsets.length,
		relocations,
		frameSize,
		savedRbx: saveBase,
		incomingCallee:
			resumable ||
			incomingCallee ||
			(ir.signature !== undefined && returnedFields(ir) > 0),
		incomingEntryState: resumable,
		sites: sites.bytes,
		siteCount: sites.siteCount,
		keyCount: sites.keyCount,
	};
}

function doubleBits(value: number): bigint {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value, true);
	return view.getBigUint64(0, true);
}
