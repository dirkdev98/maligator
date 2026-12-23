import {
	CACHE_VALUE_OFFSET,
	CACHE_OBJECT_OFFSET,
	CACHE_PROTO_OFFSET,
	CACHE_WATCHED_EPOCH_OFFSET,
	CACHE_POLY_COUNT_OFFSET,
	CACHE_RECEIVER_TYPE_OFFSET,
	CACHE_MODE_INHERITED_VALUE,
	CACHE_MODE_WATCHED_VALUE,
	VM_WATCHED_METHODS_EPOCH_OFFSET,
	VM_ARRAY_PROTOTYPE_OFFSET,
	VM_ARRAY_PUSH_OFFSET,
	VM_ARRAY_POP_OFFSET,
	VM_ARRAY_ELEMENTS_EPOCH_OFFSET,
	OBJECT_PROTOTYPE_OFFSET,
	ARRAY_LENGTH_OFFSET,
	ARRAY_CAPACITY_OFFSET,
	OBJECT_EXTENSIBLE_FLAG,
	OBJECT_EXTERNAL_STORAGE,
	MATH_CALLBACKS,
	FUNCTION_ENVIRONMENT_OFFSET,
	FUNCTION_INDEX_OFFSET,
	NATIVE_CALLBACK_OFFSET,
	ARRAY_LENGTH_WRITABLE_FLAG,
	ARRAY_DEOPTED_FLAG,
	ARRAY_CONFIGURABLE_FLAG,
	ARRAY_SHIFTED_FLAG,
	ARRAY_BUFFER_DATA_OFFSET,
	AwaitWord,
	ARRAY_BUFFER_SHARED_MEMORY_OFFSET,
	ARRAY_DENSE_COUNT_OFFSET,
	ACTIVE_ARRAY_CURSOR,
	ARRAY_ELEMENTS_OFFSET,
	ARRAY_FLAGS_OFFSET,
	ARRAY_WRITABLE_FLAG,
	BinaryCode,
	boxNumber,
	CACHE_MODE_OFFSET,
	CACHE_MODE_SHAPE,
	CACHE_SHAPE_OFFSET,
	CACHE_SLOT_OFFSET,
	CAPTURE_SLOTS_OFFSET,
	HEAP_DIRTY_OFFSET,
	HEAP_MARK_OFFSET,
	HEAP_OLD,
	HEAP_REMEMBERED,
	ISOLATE_MARKING_OFFSET,
	VM_ISOLATE_OFFSET,
	COMPLETION_THROW,
	DEFERRED_ITERATOR_RECORD_SLOTS,
	DefinitionField,
	directRuntimeHelper,
	EXHAUSTED_ARRAY_CURSOR,
	FRAME_RECORD_SIZE,
	FrameRecord,
	FRAMES_SYMBOL,
	HEAP_TYPE_OFFSET,
	HIDDEN_FRAME,
	HeapType,
	HELPERS,
	INT32_CLASS,
	KEY_SIZE,
	ITERATOR_RECORD_COUNT_OFFSET,
	int32Of,
	OBJECT_COMPACT_FIELDS_OFFSET,
	OBJECT_FLAGS_OFFSET,
	OBJECT_PROTOTYPE_FLAG,
	OBJECT_SHAPE_OFFSET,
	SHAPE_COUNT_OFFSET,
	SHAPE_PROPERTIES_OFFSET,
	SHAPE_PROPERTY_SIZE,
	SYMBOL_FLAGS_OFFSET,
	SYMBOL_HINT_SHIFT,
	OBJECT_STORAGE_MASK,
	OBJECT_STORAGE_OFFSET,
	SEMANTIC_EPOCH_INITIAL,
	NAME_SIZE,
	SITE_CACHE_OFFSET,
	SITE_CONSTANT_OFFSET,
	SITE_SIZE,
	UnaryCode,
	SITE_SYMBOL,
	STATIC_CLASS_HIGH,
	STORAGE_FIELDS_OFFSET,
	STRING_CLASS,
	STRING_FLAGS_OFFSET,
	STRING_INDIRECT_STORAGE,
	STRING_INLINE_STORAGE,
	STRING_LATIN1_BIT,
	STRING_LENGTH_OFFSET,
	STRING_STORAGE_SHIFT,
	STRING_UNITS_OFFSET,
	TYPED_ARRAY_BUFFER_OFFSET,
	TYPED_ARRAY_BYTE_OFFSET,
	TYPED_ARRAY_FIXED_BOUNDS_OFFSET,
	TYPED_ARRAY_KIND_OFFSET,
	TYPED_ARRAY_LENGTH_OFFSET,
	TypedArrayKind,
	Value,
	STATE_MODULE_CELLS_OFFSET,
	VM_COMPILED_STATE_OFFSET,
	VM_ROOT_FRAME_HEAD_OFFSET,
	RootFrame,
	VM_COMPLETION_KIND_OFFSET,
	VM_ENTRY_STACK_LIMIT_OFFSET,
	VM_PRIMORDIAL_EPOCH_OFFSET,
	RealmVm,
	RealmHeapType,
	VM_STACK_LIMIT_OFFSET,
} from "./abi.ts";
import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import {
	addImm,
	addImmHigh,
	addLsl,
	addLsr,
	addUxtw,
	addsImm,
	add,
	addsW,
	addsWImm,
	andImm,
	andW,
	andWLowBits,
	asr,
	asrvW,
	Assembler,
	cmnImm,
	cmp,
	cmpImm,
	cmpLsr,
	cmpSxtw,
	cmpW,
	cmpWImm,
	Cond,
	cset,
	csel,
	csnegW,
	eorW,
	fabs,
	fadd,
	fcmp,
	fcmpZero,
	fcsel,
	fcvtDFromH,
	fcvtDFromS,
	fcvtHFromD,
	fcvtSFromD,
	fcvtnuW,
	fcvtzsW,
	fcvtzsX,
	fdiv,
	fjcvtzs,
	fmax,
	fmin,
	fmovD,
	fmovFromX,
	fmovImm,
	fmovImmediate,
	fmovToX,
	fmul,
	fneg,
	FP,
	frintm,
	frintp,
	frintz,
	fsqrt,
	fsub,
	LR,
	ldpPost,
	ldr,
	stlr,
	ldrb,
	ldrD,
	ldrFloatIndexed,
	ldrh,
	ldrIndexed,
	ldur,
	ldrIntIndexed,
	ldrW,
	lslvW,
	lsr,
	lsrvW,
	mov,
	movk,
	movSp,
	movW,
	movz,
	msub,
	msubW,
	mvnW,
	negsW,
	orrW,
	RET,
	scvtfW,
	scvtfX,
	sdiv,
	sdivW,
	smulh,
	smull,
	SP,
	stp,
	stpPre,
	stpW,
	str,
	strD,
	strFloatIndexed,
	strIndexed,
	strW,
	strIntIndexed,
	stur,
	sturW,
	sub,
	subImm,
	subImmHigh,
	subsW,
	subsWImm,
	sxtw,
	tstByte,
	tstWImm,
	ucvtfW,
	ZR,
} from "./arm64.ts";
import type { Condition, FRegister, Register, Relocation } from "./arm64.ts";
import { dominates } from "./dominators.ts";
import { effectsOf, OBSERVABLE, pollsOnReturn } from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import {
	describeExitRoots,
	exitIsShared,
	exitOf,
	exitRead,
	publishesRoots,
} from "./exits.ts";
import type { Exit, ExitSite } from "./exits.ts";
import { ENTRY_LAUNCHER } from "./graph.ts";
import {
	isConstant,
	argumentVectorReads,
	IN_REGISTERS,
	parametersLead,
	parametersOf,
	passesInRegisters,
	readsRegistersAlone,
	REGISTER_ARGUMENTS,
	calledSignature,
	definesValue,
	equalityImmediate,
	GlobalRead,
	GlobalWrite,
	guardedPrefix,
	isBinary,
	isBitwise,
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
	RUNTIME,
	runtime,
	successors,
} from "./ir.ts";
import type { FamilyIr, PositionTable, Signature } from "./ir.ts";
import {
	allocate,
	DOUBLE_BASE,
	IN_SLOT,
	liveAfter,
	liveness,
	NO_LOCATION,
	RegClass,
} from "./regalloc.ts";
import type { AllocationMode, Liveness } from "./regalloc.ts";
import type { Allocator } from "./scratch.ts";
import { layoutSites } from "./sites.ts";
import {
	analyzeInt32,
	Hazard,
	inferInt32,
	PRIMITIVE,
	guessesResults,
	speculatesResult,
	Type,
} from "./types.ts";

/**
 * Lowers one family to A64 for the runtime's `MalCompiledFunction` ABI (AAPCS64):
 * x0 vm, x1 this, x2 args, w3 arg_count, x4 new_target, x5 env, x6 callee,
 * x7 entry_state; the result returns in x0, and a throw is reported through the
 * runtime's pending exception, tested after every helper that can throw. The entry
 * body is `mal_app_main(vm)` and reads only x0.
 *
 * A pending exception leaves through the block's `Check` edge into its handler, or
 * else returns undefined so the caller's own test propagates it. Every entry
 * compares SP with the VM's entry limit once the frame is allocated: below it, the
 * runtime throws a stack overflow or services a collection or termination that
 * waits for the next entry. Loop headers poll the same limit, and so does the return
 * of a family that calls another. The runtime polls after the calls it makes for an
 * operation, such as a getter's, so between two safepoints runs at most one path
 * through one body, however deep the recursion it unwinds.
 *
 * Values inferred to be Numbers live unboxed in double registers; every other value
 * keeps the runtime's NaN-boxed word. Registers come from linear scan, with each
 * value's frame slot as its home when none is free. Arithmetic, comparisons and
 * `Math` builtins run inline on Numbers and leave every other operand to the
 * runtime's generic helper on an out-of-line path.
 *
 * A `MathCall` is typed Number, and a guarded call what its callee is known to return.
 * When `Math` was modified and the call it then makes returns something else, or the
 * guard fails, the code exits to a generic version of the same family,
 * emitted after it in the same function: every value lives boxed in its slot there,
 * so the exit stores the live values and continues at the next operation.
 */

export interface CodegenInputs {
	/** The family's own definition row, whose function index finds its state. */
	readonly row: string;
	/** The definition row of the function its frame record names. */
	readonly reported: string;
	/** The family's position table, whose rows its frame record names during calls. */
	readonly positions: PositionTable;
	/** The symbol each `callees` entry links to. */
	readonly callee: (index: number) => string;
	/** The definition row symbol of each `closures` entry. */
	readonly definition: (index: number) => string;
	/** The definition row symbol of each `callees` entry, which names its function object. */
	readonly calleeRow: (index: number) => string;
	/** How many runtime calls may get a guarded hit in front of them. */
	readonly guards: () => number;
	/** How many `OptionalRevisits` the plan of the family left. */
	readonly revisits: number;
	/** In an owner: the binding held by each capture vector slot. */
	readonly layout: ReadonlyArray<string>;
	/** In a closure: the vector slot of each owner binding it reads. */
	readonly slots: ReadonlyMap<string, number>;
}

export interface CodegenOptions {
	/** Use the baseline Armv8-A instruction set, including for Number-to-int32 conversion. */
	readonly baseline?: boolean;
	/** `linear-scan` unless set. */
	readonly allocation?: AllocationMode;
	readonly preciseRoots?: true;
	readonly realms?: true;
}

export interface MachineFunction {
	/** The instructions, then the position table at `codeSize`. */
	readonly code: Uint8Array;
	readonly codeSize: number;
	readonly positionCount: number;
	readonly relocations: ReadonlyArray<Relocation>;
	readonly frameSize: number;
	/**
	 * The family's site section, addressed through `SITE_SYMBOL`: its names and object
	 * literal rows, which nothing writes at run time. Empty when the family names
	 * nothing.
	 */
	readonly sites: Uint8Array;
	/** The `MalPocSite` rows and interned-key words of its state block in each isolate. */
	readonly siteCount: number;
	readonly keyCount: number;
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
/**
 * The runtime keeps 512 KiB of stack below its limit for one frame and the helpers
 * it calls before the next entry check. A larger frame checks that it fits before
 * its probes walk down toward the guard page.
 */
const UNCHECKED_FRAME = 64 * 1024;
/** Largest SP-relative offset `ldr`/`str` encode directly. */
const DIRECT_OFFSET = 4095 * 8;
const PROBE_STEP = 4096;

/** The VM pointer, in a callee-saved register for the whole body. */
const VM = 19;
/** Frame addressing beyond `DIRECT_OFFSET`; the verifier tracks it as a frame base. */
const SCRATCH = 17;
/** From how many sites on a function's code out of line shares a body. */
const SHARED_SITES = 4;
const LOAD_PRIVATE = runtime("loadPrivate");
/** The most a guarded hit adds to the code of a private read, its cold arm included. */
export const GUARDED_READ_BYTES = 144;
/**
 * Where a private entry takes its parameters by position: a Number in the double register
 * of that number, anything else in one of these. No value lives in any of them.
 */
const ENTRY_REGISTERS = [2, 4, 7, 3] as const;
/** Where such an entry takes the vector it leaves its further fields in. */
const ENTRY_VECTOR = 6;
/** General temporaries no value is allocated to. x16 is reserved for tag tests. */
const T0 = 9;
const T1 = 10;
const T2 = 11;
const TAG = 16;
/** Double temporaries: operands and results, then the conversions' own. */
const D0 = 0;
const D1 = 1;
const D2 = 2;
const D3 = 3;
const D4 = 4;
const SLOT_DOUBLE = 28;
const CYCLE_DOUBLE = 29;
const UNBOX_DOUBLE = 30;
const BOX_DOUBLE = 31;
const CYCLE_GENERAL = 11;

const BOXED = 0;
const DOUBLE = 1;
/** An int32 in the low half of a general register or slot; the high half is unspecified. */
const INT32 = 2;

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

/** Signed int32 comparison conditions. */
const INT_CONDITIONS: Readonly<Record<number, Condition>> = {
	[Op.Lt]: Cond.LT,
	[Op.Le]: Cond.LE,
	[Op.Gt]: Cond.GT,
	[Op.Ge]: Cond.GE,
	[Op.Eq]: Cond.EQ,
	[Op.Ne]: Cond.NE,
	[Op.StrictEq]: Cond.EQ,
	[Op.StrictNe]: Cond.NE,
};

/** FCMP conditions that are false when either operand is NaN, except `!=`. */
const DOUBLE_CONDITIONS: Readonly<Record<number, Condition>> = {
	[Op.Lt]: Cond.MI,
	[Op.Le]: Cond.LS,
	[Op.Gt]: Cond.GT,
	[Op.Ge]: Cond.GE,
	[Op.Eq]: Cond.EQ,
	[Op.Ne]: Cond.NE,
	[Op.StrictEq]: Cond.EQ,
	[Op.StrictNe]: Cond.NE,
};

interface BranchTargets {
	readonly truthy: number;
	readonly falsy: number;
	/** The label of the block emitted right after the branch, if any. */
	readonly next: number | undefined;
}

/** The condition that holds exactly when `cond` does not, NaN included. */
function invert(cond: Condition): Condition {
	return (cond ^ 1) as Condition;
}

/** How one version of the body represents and places each value. */
interface Plan {
	/**
	 * Results are taken to be what `speculatesResult` expects; the code exits when one
	 * is not.
	 */
	readonly guesses: boolean;
	readonly types: Uint8Array;
	/** Values speculated to stay int32; the code exits when one does not. */
	readonly int32: Uint8Array;
	/** The `Hazard` exits each int32 operation needs. */
	readonly hazards: Uint8Array;
	/** Int32 values that are never negative. */
	readonly nonNegative: Uint8Array;
	/** `INT32` for a speculated int32, `DOUBLE` for an unboxed Number, else `BOXED`. */
	readonly rep: Uint8Array;
	/** Per value: a general register, `DOUBLE_BASE` + a double register, or a sentinel. */
	readonly location: Int16Array;
}

/** `&`, `|`, `^`, the shifts and `~`, which apply ToInt32 to Number operands. */
function isInt32Operator(op: number): boolean {
	return isBitwise(op) || op === Op.BitNot;
}

/**
 * Whether a bitwise operator converts every operand inline: constants, speculated
 * int32 values and Numbers convert without running code, anything else through
 * the runtime's helper.
 */
function int32OperandsInline(
	ir: FamilyIr,
	index: number,
	types: Uint8Array,
	int32: Uint8Array,
): boolean {
	const inline = (value: number) =>
		isConstant(ir.op[value]!) || int32[value] === 1 || types[value] === Type.number;
	return inline(ir.a[index]!) && (ir.op[index] === Op.BitNot || inline(ir.b[index]!));
}

/** What the versions of one body share, since none of it depends on representations. */
interface Body {
	readonly numericUse: Uint8Array;
	/** A comparison emitted as part of the branch that follows it. */
	readonly fused: Uint8Array;
	/** `RegClass.general` for each value that needs a location, else `RegClass.none`. */
	readonly located: Uint8Array;
	/** The private reads, in runs that are each in the order of the source, as blocks mostly are. */
	readonly privateReads: ReadonlyArray<ReadonlyArray<number>>;
	readonly analysis: FamilyAnalysis;
}

function analyzeBody(ir: FamilyIr, analysis: FamilyAnalysis): Body {
	const { userStart, users } = analysis.uses;
	const alloc = analysis.scratch;
	const numericUse = alloc.uint8(ir.length);
	const fused = alloc.uint8(ir.length);
	const located = alloc.uint8(ir.length);
	const privateReads: Array<Array<number>> = [];
	for (let index = 0; index < ir.length; index++) {
		const reads = userStart[index + 1]! - userStart[index]!;
		for (let use = userStart[index]!; use < userStart[index + 1]!; use++) {
			const user = ir.op[users[use]!]!;
			if (
				isBinary(user) ||
				user === Op.Neg ||
				user === Op.BitNot ||
				user === Op.ToNumber ||
				user === Op.Not ||
				user === Op.Branch ||
				user === Op.MathCall ||
				user === Op.Jump
			) {
				numericUse[index] = 1;
				break;
			}
		}
		const op = ir.op[index]!;
		if (
			(isComparison(op) || op === Op.UnitEq || op === Op.UnitNe || op === Op.IsCallee) &&
			reads === 1 &&
			ir.op[index + 1] === Op.Branch &&
			ir.a[index + 1] === index
		)
			fused[index] = 1;
		located[index] =
			!definesValue(op) ||
			reads === 0 ||
			isConstant(op) ||
			fused[index] === 1 ||
			op === Op.Destructure
				? RegClass.none
				: RegClass.general;
		if (op === Op.Runtime && ir.a[index] === LOAD_PRIVATE) {
			const run = privateReads.at(-1);
			if (run !== undefined && ir.position[run.at(-1)!]! <= ir.position[index]!)
				run.push(index);
			else privateReads.push([index]);
		}
	}
	// An entry takes and gives its Numbers unboxed.
	const unboxes =
		ir.signature !== undefined ||
		ir.callees.some((callee) => callee.kind === "symbol" && callee.entry !== undefined);
	for (let index = 0; unboxes && index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.Return && ir.signature?.returns === Type.number)
			numericUse[ir.a[index]!] = 1;
		if (op !== Op.Call && !isGuardedCall(op)) continue;
		const first = ir.b[index]! + (op === Op.Call ? 0 : guardedPrefix(op));
		calledSignature(ir, index)?.parameters.forEach((kinds, at) => {
			if (kinds === Type.number) numericUse[ir.operands[first + at]!] = 1;
		});
	}
	return { numericUse, fused, located, privateReads, analysis };
}

/** `DOUBLE` for a Number worth keeping unboxed, else `BOXED`. */
function unboxedRep(ir: FamilyIr, body: Body, types: Uint8Array, value: number): number {
	return types[value] === Type.number &&
		(ir.op[value] === Op.Phi || body.numericUse[value] === 1)
		? DOUBLE
		: BOXED;
}

function registerClasses(body: Body, rep: Uint8Array, alloc: Allocator): Uint8Array {
	const classes = alloc.uint8(rep.length);
	for (let value = 0; value < rep.length; value++) {
		if (body.located[value] === RegClass.none) continue;
		classes[value] = rep[value] === DOUBLE ? RegClass.double : RegClass.general;
	}
	return classes;
}

function mayCalls(
	ir: FamilyIr,
	types: Uint8Array,
	int32: Uint8Array,
	fused: Uint8Array,
	alloc: Allocator,
): Uint8Array {
	const mayCall = alloc.uint8(ir.length);
	for (let index = 0; index < ir.length; index++)
		mayCall[index] = mayCallAt(ir, index, types, int32, fused) ? 1 : 0;
	return mayCall;
}

/**
 * The versions of one body, as `encode` describes them, and how each places its
 * values. The int32 and doubles versions differ only in the representation of the
 * speculated int32 values, so they share one allocation in which each such value
 * also gets a place for its double: every other value has the same place in both,
 * an exit moves only the speculated values, and the doubles version can rejoin the
 * first one wherever none of them is live.
 */
interface Versions {
	readonly first: Plan;
	readonly doubles: Plan | undefined;
	readonly generic: Plan | undefined;
	readonly live: Liveness;
	readonly savedGeneral: ReadonlyArray<number>;
	readonly savedDouble: ReadonlyArray<number>;
}

function planVersions(
	ir: FamilyIr,
	body: Body,
	mode: AllocationMode,
	optional: OptionalRevisits,
	alloc: Allocator,
): Versions {
	const count = ir.length;
	const { analysis } = body;
	const types = analysis.speculativeTypes;
	const int32 = inferInt32(ir, analysis, optional, alloc);
	const { hazards, nonNegative } = analyzeInt32(ir, analysis, int32, optional, alloc);
	// A bitwise operator's helper returns a BigInt for an operand whose ToNumeric is
	// one, which only an object or a BigInt can produce; `>>>` throws for it instead.
	const mayBeBigInt = (value: number) =>
		int32[value] === 0 &&
		!isConstant(ir.op[value]!) &&
		(types[value]! & (Type.object | Type.bigint)) !== 0;
	for (let value = 0; value < count; value++) {
		const op = ir.op[value]!;
		if (int32[value] === 0 || !isInt32Operator(op) || op === Op.ShiftRightUnsigned)
			continue;
		if (mayBeBigInt(ir.a[value]!) || (op !== Op.BitNot && mayBeBigInt(ir.b[value]!)))
			hazards[value]! |= Hazard.bigint;
	}
	const firstRep = alloc.uint8(count);
	const doublesRep = alloc.uint8(count);
	// Only an int32 operation with a hazard exits; without one, no doubles version.
	let speculates = false;
	for (let value = 0; value < count; value++) {
		doublesRep[value] = unboxedRep(ir, body, types, value);
		firstRep[value] = int32[value] === 1 ? INT32 : doublesRep[value]!;
		if (
			int32[value] === 1 &&
			hazards[value] !== 0 &&
			body.located[value] !== RegClass.none
		)
			speculates = true;
	}
	const none = alloc.uint8(count);
	let shadowClass: Uint8Array | undefined;
	let marked: Uint8Array | undefined;
	if (speculates) {
		shadowClass = alloc.uint8(count);
		marked = alloc.uint8(count);
		for (let value = 0; value < count; value++) {
			if (int32[value] === 0 || body.located[value] === RegClass.none) continue;
			marked[value] = 1;
			if (doublesRep[value] === DOUBLE) shadowClass[value] = RegClass.double;
		}
	}
	const live = liveness(ir, analysis, body.located, marked, alloc);
	// Values live across an operation that calls in either version keep a
	// callee-saved register in both; only the doubles version's `%` adds calls.
	const allocation = allocate(
		ir,
		live,
		registerClasses(body, firstRep, alloc),
		mayCalls(ir, types, speculates ? none : int32, body.fused, alloc),
		shadowClass ? { shadowClass, mode } : { mode },
		alloc,
	);
	const first: Plan = {
		guesses: true,
		types,
		int32,
		hazards,
		nonNegative,
		rep: firstRep,
		location: allocation.location,
	};
	let doubles: Plan | undefined;
	if (shadowClass) {
		const location = alloc.int16(count);
		location.set(allocation.location);
		for (let value = 0; value < count; value++)
			if (shadowClass[value] !== RegClass.none)
				location[value] = allocation.shadow[value]!;
		doubles = {
			guesses: true,
			types,
			int32: none,
			hazards: none,
			nonNegative: none,
			rep: doublesRep,
			location,
		};
	}
	const savedGeneral = new Set(allocation.savedGeneral);
	const savedDouble = new Set(allocation.savedDouble);
	let generic: Plan | undefined;
	if (guessesResults(ir)) {
		const genericTypes = analysis.types;
		const rep = alloc.uint8(count);
		for (let value = 0; value < count; value++)
			rep[value] = unboxedRep(ir, body, genericTypes, value);
		const own = allocate(
			ir,
			live,
			registerClasses(body, rep, alloc),
			mayCalls(ir, genericTypes, none, body.fused, alloc),
			{ preferred: (doubles ?? first).location, mode },
			alloc,
		);
		for (const register of own.savedGeneral) savedGeneral.add(register);
		for (const register of own.savedDouble) savedDouble.add(register);
		generic = {
			guesses: false,
			types: genericTypes,
			int32: none,
			hazards: none,
			nonNegative: none,
			rep,
			location: own.location,
		};
	}
	return {
		first,
		doubles,
		generic,
		live,
		savedGeneral: [...savedGeneral].sort((left, right) => left - right),
		savedDouble: [...savedDouble].sort((left, right) => left - right),
	};
}

/** Whether an operation's code, fast or slow path, can call a helper. */
function mayCallAt(
	ir: FamilyIr,
	index: number,
	types: Uint8Array,
	int32: Uint8Array,
	fused: Uint8Array,
): boolean {
	const number = (value: number) => types[value] === Type.number;
	const a = ir.a[index]!;
	const b = ir.b[index]!;
	if (isInt32Operator(ir.op[index]!))
		return !int32OperandsInline(ir, index, types, int32);
	// An int32 operation's exits compute their result inline.
	if (int32[index] === 1) return false;
	switch (ir.op[index]) {
		case Op.Phi:
		case Op.Number:
		case Op.Boolean:
		case Op.Undefined:
		case Op.Null:
		case Op.Param:
		case Op.Element:
		case Op.This:
		case Op.Invocation:
		case Op.CaptureRead:
		case Op.Jump:
		case Op.Check:
		case Op.IsEmpty:
		case Op.IsNullish:
		case Op.IsCallee:
		case Op.Resuming:
		case Op.Restore:
			return false;
		// An empty cell throws, so only a handler still needs a value after that call.
		case Op.ModuleRead:
			return ir.c[index]! >= 0 && ir.op[index + 1] === Op.Check;
		case Op.ToString:
			return types[a] !== Type.string;
		case Op.Add:
		case Op.Sub:
		case Op.Mul:
		case Op.Div:
		case Op.Lt:
		case Op.Le:
		case Op.Gt:
		case Op.Ge:
			return !(number(a) && number(b));
		case Op.Eq:
		case Op.Ne:
			return !(
				(number(a) && number(b)) ||
				equalityImmediate(ir.op[a]!, false) ||
				equalityImmediate(ir.op[b]!, false)
			);
		case Op.StrictEq:
		case Op.StrictNe:
			return !(
				number(a) ||
				number(b) ||
				equalityImmediate(ir.op[a]!, true) ||
				equalityImmediate(ir.op[b]!, true)
			);
		case Op.Neg:
		case Op.ToNumber:
			return !number(a);
		case Op.Not:
			return truthinessCalls(types[a]!);
		case Op.Branch:
			return fused[a] === 1 ? false : truthinessCalls(types[a]!);
		default:
			return true;
	}
}

/** ToBoolean is inline for Numbers, booleans, undefined and null. */
function truthinessCalls(type: number): boolean {
	return (
		type !== Type.number &&
		(type & ~(Type.boolean | Type.undefined | Type.null | Type.number)) !== 0
	);
}

/**
 * The private reads of `runs` that get one of `count` guards: the first in the source, so
 * that the order of the blocks doesn't decide. No two have the same position, and none is
 * from a copied body, since reading the private name captures it. The next one is at the head
 * of some run, and `revisits` pay for the look at each head. When they run out, the other
 * reads get none.
 */
function firstPrivateReads(
	runs: Body["privateReads"],
	position: Int32Array,
	count: number,
	revisits: OptionalRevisits,
): ReadonlySet<number> {
	if (runs.reduce((sum, run) => sum + run.length, 0) <= count)
		return new Set(runs.flat());
	const chosen = new Set<number>();
	const heads = runs.map(() => 0);
	while (chosen.size < count && revisits.spend(runs.length)) {
		let first = -1;
		runs.forEach((run, at) => {
			const read = run[heads[at]!];
			if (read === undefined) return;
			if (first < 0 || position[read]! < position[runs[first]![heads[first]!]!]!)
				first = at;
		});
		chosen.add(runs[first]![heads[first]!++]!);
	}
	return chosen;
}

export function generate(
	ir: FamilyIr,
	inputs: CodegenInputs,
	options: CodegenOptions = {},
): MachineFunction {
	const analysis = FamilyAnalysis.begin(ir, "arm64");
	const plan = planFunction(ir, analysis, inputs, options);
	let machine: MachineFunction;
	try {
		machine = encode(ir, analysis, plan, inputs, false, options);
	} catch (error) {
		// Conditional branches reach 1 MiB; a body beyond that takes the far forms.
		if (!(error instanceof RangeError && error.message.includes("displacement")))
			throw error;
		machine = encode(ir, analysis, plan, inputs, true, options);
	}
	analysis.finish();
	return machine;
}

interface ExitRequest {
	readonly target: Plan;
	/** The operation after which the target version continues. */
	readonly after: number;
	readonly label: number;
}

/**
 * Everything the code of a function follows from except how far its branches reach: the
 * versions of the body, and where the frame that they share keeps what. Encoding only
 * reads it, so a function that needs far branches is encoded again from the same plan.
 */
type FunctionPlan = ReturnType<typeof planFunction>;

function planFunction(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	inputs: CodegenInputs,
	options: CodegenOptions,
) {
	const { scratch } = analysis;
	const body = analyzeBody(ir, analysis);
	const vectorReads = argumentVectorReads(ir, analysis.uses);
	const optional = new OptionalRevisits(inputs.revisits);
	const versions = planVersions(
		ir,
		body,
		options.allocation ?? "linear-scan",
		optional,
		scratch,
	);
	const { first, doubles, generic, live } = versions;

	const sites = layoutSites(ir);
	const stateful = sites.siteCount + sites.keyCount > 0;

	// Frame, from SP up: outgoing arguments, the saved entry registers, two words a
	// `MathCall` fallback keeps its receiver and method in, the isolate's state block
	// of the family when it has one, destructuring outputs, the callee-saved
	// registers, the caller-saved ones a loop poll keeps, a word per loop proof, one slot
	// per operation, then the frame record right below the frame pointer.
	let outgoing = 0;
	const regions = new Map<number, number>();
	let regionBytes = 0;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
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
			outgoing = Math.max(
				outgoing,
				ir.c[index]! * 8,
				op === Op.Call ? furtherFields(ir, index) * 8 : 0,
			);
		else if (op === Op.CallMethod) outgoing = Math.max(outgoing, (ir.c[index]! - 1) * 8);
		else if (isGuardedCall(op))
			outgoing = Math.max(outgoing, (ir.c[index]! - guardedPrefix(op)) * 8);
		else if (op === Op.Suspend)
			outgoing = Math.max(outgoing, (AwaitWord.operands + ir.c[index]!) * 8);
		else if (op === Op.Destructure || op === Op.Resume) {
			regions.set(index, regionBytes);
			regionBytes += (op === Op.Resume ? ir.a[index]! : ir.c[index]!) * 8;
		}
	}
	const argsSlot = outgoing;
	const argcSlot = argsSlot + 8;
	const envSlot = argsSlot + 16;
	const thisSlot = argsSlot + 24;
	const receiverSlot = argsSlot + 32;
	const methodSlot = argsSlot + 40;
	const stateSlot = argsSlot + 48;
	const invocationSlot = stateSlot + (stateful ? 8 : 0);
	// A resumable family keeps new.target, the callee and the entry state: a
	// resumption receives its mode, sent value and activation in their registers.
	const resumable = ir.op[0] === Op.Resuming;
	const invocation = ir.op.includes(Op.Invocation);
	const takes = ir.signature ?? (readsRegistersAlone(ir) ? IN_REGISTERS : undefined);
	/** Where a function that needs a vector writes the arguments it gets in registers. */
	const passedSlot = invocationSlot + (resumable ? 24 : invocation ? 16 : 0);
	const takesVector = takes === undefined && (ir.kind !== "module" || resumable);
	const regionBase = passedSlot + (takesVector ? REGISTER_ARGUMENTS * 8 : 0);
	const capacity = resumable ? ir.a[ir.op.indexOf(Op.Resume)]! : 0;
	const savedGeneral = [VM, ...versions.savedGeneral];
	const savedDouble = versions.savedDouble;
	// A loop that calls nothing never reaches a function entry, so each loop header
	// polls the entry limit too. In reverse postorder, an edge that does not go
	// forward enters a loop header.
	const loopHeader = scratch.uint8(ir.blocks);
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		const op = ir.op[last];
		if (op === Op.Jump && ir.a[last]! <= block) loopHeader[ir.a[last]!] = 1;
		else if (op === Op.Branch || op === Op.Check) {
			if (ir.b[last]! <= block) loopHeader[ir.b[last]!] = 1;
			if (ir.c[last]! <= block) loopHeader[ir.c[last]!] = 1;
		}
	}
	// A poll's helper call clobbers the caller-saved registers, so it saves those
	// holding a value live across it, each in its own word of the frame, where the
	// collector's conservative scan sees it.
	const callerSaved = (at: number) =>
		(at >= 0 && at < 19) || (at >= DOUBLE_BASE + 16 && at < DOUBLE_BASE + 32);
	const pollSlot = new Map<number, number>();
	if (loopHeader.includes(1))
		for (const plan of [first, doubles, generic])
			for (const at of plan?.location ?? [])
				if (callerSaved(at) && !pollSlot.has(at)) pollSlot.set(at, pollSlot.size);
	const saveBase = regionBase + regionBytes;
	const pollBase = saveBase + (savedGeneral.length + savedDouble.length) * 8;
	const { loopChecks } = analysis;
	const proofBase = pollBase + pollSlot.size * 8;
	const slotBase = proofBase + loopChecks.count * 8;
	const slot = (value: number) => slotBase + value * 8;
	const rootBase = slot(ir.length);
	const enterStateSlot = invocationSlot + 16;
	const exitRoots = options.preciseRoots
		? describeExitRoots(
				analysis,
				body.located,
				live,
				{
					args: takesVector ? argsSlot : undefined,
					env: envSlot,
					thisValue: thisSlot,
					newTarget: invocationSlot,
					callee: invocationSlot + 8,
					entryState: enterStateSlot,
					region: (producer) => regionBase + regions.get(producer)!,
				},
				vectorReads,
			)
		: undefined;
	// The guarded Math path owns its argument vector and up to two temporary values, and the
	// entry check what came in registers.
	const rootCapacity =
		exitRoots === undefined ? 0 : exitRoots.capacity + outgoing / 8 + REGISTER_ARGUMENTS;
	const rootBytes = exitRoots === undefined ? 0 : RootFrame.values + 8 * rootCapacity;
	const frameSize = Math.ceil((rootBase + rootBytes + FRAME_RECORD_SIZE) / 16) * 16;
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

	return {
		/** How many `OptionalRevisits` are left, for each attempt to encode the function. */
		revisits: optional.left,
		body,
		vectorReads,
		first,
		doubles,
		generic,
		live,
		sites,
		stateful,
		regions,
		argsSlot,
		argcSlot,
		envSlot,
		thisSlot,
		receiverSlot,
		methodSlot,
		stateSlot,
		invocationSlot,
		resumable,
		invocation,
		takes,
		passedSlot,
		takesVector,
		regionBase,
		capacity,
		savedGeneral,
		savedDouble,
		loopHeader,
		callerSaved,
		pollSlot,
		saveBase,
		pollBase,
		loopChecks,
		proofBase,
		slot,
		rootBase,
		enterStateSlot,
		exitRoots,
		rootCapacity,
		frameSize,
	};
}

/**
 * Up to three versions of the body share one frame: the first speculates int32
 * values and call results, the second only call results, the third nothing. A failed
 * int32 speculation exits to the second, a call that may have returned something else
 * to the third, so each exit lands in a version whose assumptions still hold. A
 * version is emitted only when an exit targets it.
 *
 * The doubles version holds only the blocks an exit reaches while a speculated
 * int32 value is live. Its edges into any other block rejoin the first version
 * there: no speculated value crosses them, and every other value has the same
 * place and representation in both, so the first version's code continues as is.
 * A loop counter that may overflow thus costs a second copy of its loop, not of
 * the function.
 */
function encode(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	plan: FunctionPlan,
	inputs: CodegenInputs,
	far: boolean,
	options: CodegenOptions,
): MachineFunction {
	const baseline = options.baseline === true;
	const realms = options.realms === true;
	const heapType = realms ? RealmHeapType : HeapType;
	const { scratch } = analysis;
	const optional = new OptionalRevisits(plan.revisits);
	const {
		body,
		vectorReads,
		first,
		doubles,
		generic,
		live,
		sites,
		stateful,
		regions,
		argsSlot,
		argcSlot,
		envSlot,
		thisSlot,
		receiverSlot,
		methodSlot,
		stateSlot,
		invocationSlot,
		resumable,
		invocation,
		takes,
		passedSlot,
		takesVector,
		regionBase,
		capacity,
		savedGeneral,
		savedDouble,
		loopHeader,
		callerSaved,
		pollSlot,
		saveBase,
		pollBase,
		loopChecks,
		proofBase,
		slot,
		rootBase,
		enterStateSlot,
		exitRoots,
		rootCapacity,
		frameSize,
	} = plan;

	const asm = new Assembler();
	const exceptionExit = asm.label();
	/** Where a return goes while a collection waits, or -1 when returns do not poll. */
	const leavePoll = pollsOnReturn(ir) ? asm.label() : -1;
	const returnsDouble = ir.signature?.returns === Type.number;
	let current = first;
	/** Marks the blocks that the current version has, when it doesn't have all of them. */
	let emittedBlocks: Uint8Array | undefined;
	/** The guards left for the operations after this one, once something asks for any. */
	let guards: number | undefined;
	/** The private reads of the current version that get one. */
	let guarded: ReadonlySet<number> | undefined;
	/** Whether the private read at `index` gets a guard. A version gets what earlier ones left. */
	const takesGuard = (index: number): boolean => {
		guards ??= Math.max(0, inputs.guards());
		guarded ??= firstPrivateReads(
			emittedBlocks === undefined
				? body.privateReads
				: body.privateReads.map((run) =>
						run.filter((read) => emittedBlocks![analysis.blockOf[read]!] === 1),
					),
			ir.position,
			guards,
			optional,
		);
		if (guards === 0 || !guarded.has(index)) return false;
		guards--;
		return true;
	};
	let blockLabels: Array<number> = [];
	/** The block emitted after the current one in the current version, or -1. */
	let following = -1;
	let deferred: Array<() => void> = [];
	const exits: Array<ExitRequest> = [];
	/** Where an exception pending after the current block's helper calls goes. */
	let handler = exceptionExit;
	/** The operation whose code is being emitted. */
	let site = 0;

	const frameAccess = (
		offset: number,
		encode: (base: Register, at: number) => number,
	): void => {
		if (offset <= DIRECT_OFFSET) asm.emit(encode(SP, offset));
		else
			asm.emit(addImmHigh(SCRATCH, SP, offset >>> 12), encode(SCRATCH, offset & 0xfff));
	};
	const load = (reg: Register, offset: number) =>
		frameAccess(offset, (base, at) => ldr(reg, base, at));
	const store = (reg: Register, offset: number) =>
		frameAccess(offset, (base, at) => str(reg, base, at));
	const loadDouble = (reg: FRegister, offset: number) =>
		frameAccess(offset, (base, at) => ldrD(reg, base, at));
	const storeDouble = (reg: FRegister, offset: number) =>
		frameAccess(offset, (base, at) => strD(reg, base, at));
	const frameAddress = (reg: Register, offset: number) => {
		if (offset <= 0xfff) asm.emit(addImm(reg, SP, offset));
		else asm.emit(addImmHigh(reg, SP, offset >>> 12), addImm(reg, reg, offset & 0xfff));
	};
	/** x<reg> = the address of a row in the site section. */
	const siteAddress = (reg: Register, offset: number) => {
		asm.address(reg, SITE_SYMBOL);
		if (offset >>> 12 > 0) asm.emit(addImmHigh(reg, reg, offset >>> 12));
		if ((offset & 0xfff) > 0) asm.emit(addImm(reg, reg, offset & 0xfff));
	};
	/** x<reg> = the address of a site or key in the running isolate's state block. */
	const stateAddress = (reg: Register, offset: number) => {
		load(reg, stateSlot);
		if (offset >>> 12 > 0) asm.emit(addImmHigh(reg, reg, offset >>> 12));
		if ((offset & 0xfff) > 0) asm.emit(addImm(reg, reg, offset & 0xfff));
	};
	/** A conditional branch to a label that may lie beyond the 1 MiB B.cond range. */
	const branchTo = (cond: Condition, label: number) => {
		if (far) asm.bcondFar(cond, label);
		else asm.bcond(cond, label);
	};
	/**
	 * Branches to `label` when w<reg> is negative. One test branch would do, but it
	 * reaches 32 KiB, and a body it overflows is emitted twice and takes every branch far.
	 */
	const branchIfNegative = (reg: Register, label: number) => {
		asm.emit(cmpWImm(reg, 0));
		branchTo(Cond.LT, label);
	};
	/** Branches to `label` when x<reg> is zero. */
	const branchIfZero = (reg: Register, label: number) => {
		if (!far) asm.cbz(reg, label);
		else {
			asm.emit(cmpImm(reg, 0));
			asm.bcondFar(Cond.EQ, label);
		}
	};
	/**
	 * Names the current operation's position in the frame record, for a stack trace
	 * captured during the call that follows. Clobbers x16.
	 */
	const storePosition = () => {
		const entry = positionRow(inputs.positions, ir.position[site]!) + 1;
		if (entry === 0) {
			asm.emit(sturW(ZR, FP, FrameRecord.position));
			return;
		}
		asm.movInt32(TAG, entry);
		asm.emit(sturW(TAG, FP, FrameRecord.position));
	};
	/** Leaves the function out of a trace that is captured from here on. Clobbers x16. */
	const hideFrame = () => {
		asm.movInt32(TAG, HIDDEN_FRAME);
		asm.emit(sturW(TAG, FP, FrameRecord.function));
	};
	/**
	 * Publishes the AAPCS64 allocation's live values before the callee can collect.
	 * The copy area is private to the collector. No allocator home can be cleared
	 * by the shadow-stack walker or by a callee's register spills.
	 */
	const publishRoots = (read: number, site: ExitSite = {}) => {
		if (exitRoots === undefined) return;
		const { references, args, env } = exitRoots.at(read, site);
		let count = 0;
		const homes = new Set<number>();
		const copy = (reg: Register) => {
			if (count >= rootCapacity)
				throw new Error(`${ir.name}: root map exceeds its frame`);
			store(reg, rootBase + RootFrame.values + 8 * count++);
		};
		const boxPointer = (from: Register) => {
			asm.emit(mov(TAG, from), cmpImm(TAG, 0), movk(TAG, Value.objectClass, 3));
			asm.emit(csel(TAG, TAG, ZR, Cond.NE));
			return TAG;
		};
		for (const { value, word, raw } of references) {
			let from: Register = TAG;
			if (value < 0) load(TAG, word);
			else {
				if (current.rep[value] !== BOXED) continue;
				const at = current.location[value]!;
				const key = at === IN_SLOT ? slot(value) : -1 - at;
				if ((at < 0 && at !== IN_SLOT) || at >= DOUBLE_BASE || homes.has(key))
					throw new Error(`${ir.name}: v${value} has no unique tagged home at ${read}`);
				homes.add(key);
				if (at === IN_SLOT) load(TAG, slot(value));
				else from = at;
			}
			copy(raw ? boxPointer(from) : from);
		}
		if (args) {
			load(TAG, argsSlot);
			load(T0, argcSlot);
			asm.emit(cmpImm(TAG, 0), csel(T0, T0, ZR, Cond.NE));
			store(TAG, rootBase + RootFrame.args);
			store(T0, rootBase + RootFrame.argc);
		} else store(ZR, rootBase + RootFrame.argc);
		if (env) load(TAG, envSlot);
		store(env ? TAG : ZR, rootBase + RootFrame.env);
		asm.movConstant(TAG, BigInt(count) << 32n);
		store(TAG, rootBase + RootFrame.descriptorOffset);
		frameAddress(TAG, rootBase);
		asm.emit(str(TAG, VM, VM_ROOT_FRAME_HEAD_OFFSET));
	};
	const unpublishRoots = () => {
		if (exitRoots === undefined) return;
		load(TAG, rootBase + RootFrame.prev);
		asm.emit(str(TAG, VM, VM_ROOT_FRAME_HEAD_OFFSET));
	};
	/** The last helper or function called whose exception the code after it has yet to answer. */
	let unanswered: string | undefined;
	const requireAnswered = () => {
		if (unanswered !== undefined)
			throw new Error(`${ir.name}: v${site} ignores an exception of ${unanswered}`);
	};
	/** Refuses code that answers an exception in another way than its exit describes. */
	const answer = (as: Exit["answer"]) => {
		if (unanswered === undefined || exitOf(unanswered).answer !== as)
			throw new Error(`${ir.name}: v${site} has no exception to ${as}`);
		unanswered = undefined;
	};
	/** What an exit asks before the call of `symbol`. */
	const beginExit = (symbol: string, from: ExitSite = {}) => {
		requireAnswered();
		const exit = exitOf(symbol, { ir, index: site });
		const read = exitRead(ir, from.taker ?? site, exit, leavePoll >= 0);
		if (exit.traces) {
			if (from.taker === "end") hideFrame();
			else storePosition();
		}
		if (publishesRoots(exit)) publishRoots(read, from);
	};
	const endExit = (symbol: string) => {
		const exit = exitOf(symbol, { ir, index: site });
		if (publishesRoots(exit)) unpublishRoots();
		if (exit.answer !== "none") unanswered = symbol;
	};
	const callHelper = (symbol: string, from?: ExitSite) => {
		beginExit(symbol, from);
		asm.emit(mov(0, VM));
		asm.bl(symbol);
		endExit(symbol);
	};
	/** Leaves the block after a call that always throws. */
	const leaveWithException = (to: number) => {
		answer("leave");
		asm.b(to);
	};
	/** Whether an exception is pending, in the flags. Clobbers x16. */
	const testException = () => {
		asm.emit(ldrb(TAG, VM, VM_COMPLETION_KIND_OFFSET), cmpWImm(TAG, COMPLETION_THROW));
	};
	/** Leaves for the handler when an exception is pending. Clobbers x16. */
	const checkException = () => {
		// Lowering ends a protected block only after operations that may throw, so an
		// exception it does not expect would skip the handler.
		if (!mayThrow(ir.op[site]!))
			throw new Error(`${ir.name}: v${site} tests for an exception it cannot throw`);
		answer("test");
		testException();
		branchTo(Cond.EQ, handler);
	};
	/** Ends the function past its handlers unless the flag in w0 says that it goes on. */
	const leaveUnlessEntered = () => {
		answer("flag");
		asm.emit(tstByte(0));
		branchTo(Cond.EQ, exceptionExit);
	};
	/**
	 * Code out of line that is the same at every site of its kind, emitted once behind
	 * the function's blocks and entered by a local call. A site passes what differs in
	 * registers that hold no allocated value, and goes on where the body returns, if it
	 * does.
	 *
	 * `named` and `string` call the runtime for a miss, where `exitIsShared` lets the
	 * site: it passes its row, position and operands and gets the result in x0. `named`
	 * leaves for the exception exit itself. A hit never gets here.
	 */
	const sharedBody = (helper: string) => ({
		helper,
		label: asm.label(),
		sites: 0,
		used: false,
	});
	const shared = {
		named: sharedBody(HELPERS.getNamed),
		string: sharedBody(HELPERS.string),
		uninitialized: sharedBody(HELPERS.throwUninitialized),
	};
	type SharedBody = typeof shared.named;
	/** Whether enough sites came before this code, which runs behind the blocks. */
	const isShared = ({ helper, sites }: SharedBody) =>
		sites >= SHARED_SITES &&
		exitIsShared(helper, {
			leavesFunction: handler === exceptionExit,
			preciseRoots: exitRoots !== undefined,
		});
	const callShared = (body: SharedBody) => {
		requireAnswered();
		body.used = true;
		const exit = exitOf(body.helper);
		exitRead(ir, site, exit, leavePoll >= 0);
		if (exit.traces)
			asm.movInt32(3, positionRow(inputs.positions, ir.position[site]!) + 1);
		if (exit.answer === "leave") asm.b(body.label);
		else asm.blLocal(body.label);
	};
	/** A shared call of `helper`, whose site passed its position in w3 if the exit traces. */
	const emitSharedCall = ({ label, helper }: SharedBody, passOperands: () => void) => {
		requireAnswered();
		asm.bind(label);
		const exit = exitOf(helper);
		if (exit.traces) asm.emit(sturW(3, FP, FrameRecord.position));
		passOperands();
		asm.emit(mov(0, VM));
		if (exit.answer === "leave") {
			asm.bl(helper);
			endExit(helper);
			leaveWithException(exceptionExit);
			return;
		}
		asm.emit(stpPre(FP, LR, SP, -16));
		asm.bl(helper);
		asm.emit(ldpPost(FP, LR, SP, 16));
		endExit(helper);
		if (exit.answer !== "none") {
			answer("test");
			testException();
			// The exit follows the shared bodies, whatever the size of the function.
			asm.bcond(Cond.EQ, exceptionExit);
		}
		asm.emit(RET);
	};
	const emitSharedBodies = () => {
		if (shared.named.used)
			// In: x1 the receiver, w2 the row of the name and its site.
			emitSharedCall(shared.named, () => {
				load(TAG, stateSlot);
				asm.movInt32(3, SITE_SIZE);
				asm.emit(smull(3, 2, 3), add(3, TAG, 3));
				siteAddress(TAG, 0);
				asm.emit(addLsl(2, TAG, 2, Math.log2(NAME_SIZE)));
			});
		if (shared.string.used)
			// In: w1 which of the distinct strings.
			emitSharedCall(shared.string, () => {
				stateAddress(2, sites.strings.state);
				siteAddress(TAG, sites.strings.offset);
				asm.emit(
					addLsl(2, 2, 1, Math.log2(KEY_SIZE)),
					addLsl(1, TAG, 1, Math.log2(NAME_SIZE)),
				);
			});
		if (shared.uninitialized.used)
			// In: x1 the name.
			emitSharedCall(shared.uninitialized, () => {});
	};
	/** Emits `code` after the current version's blocks, for the same operation and handler. */
	const later = (code: () => void) => {
		const at = { handler, site };
		deferred.push(() => {
			handler = at.handler;
			site = at.site;
			code();
		});
	};

	/** Branches to `notInt32` unless x<reg> holds an int32. Clobbers x16. */
	const requireInt32 = (reg: Register, notInt32: number) => {
		asm.emit(asr(TAG, reg, 48), cmnImm(TAG, -INT32_CLASS));
		branchTo(Cond.NE, notInt32);
	};
	/** Branches to `notNumber` unless x<reg> holds a Number. Clobbers x16. */
	const requireNumber = (reg: Register, notNumber: number) => {
		asm.emit(movz(TAG, STATIC_CLASS_HIGH, 3), cmp(reg, TAG));
		branchTo(Cond.HS, notNumber);
	};
	/** d<to> = the Number boxed in x<from>, an int32 or a double. Clobbers x16 and d30. */
	const unbox = (to: FRegister, from: Register) => {
		asm.emit(
			asr(TAG, from, 48),
			cmnImm(TAG, -INT32_CLASS),
			scvtfW(UNBOX_DOUBLE, from),
			fmovFromX(to, from),
			fcsel(to, UNBOX_DOUBLE, to, Cond.EQ),
		);
	};
	/**
	 * x<to> = d<from> boxed the runtime's canonical way: an int32 when integral, in
	 * range and not -0, and NaN as the one quiet NaN. Clobbers x16 and d31.
	 */
	const box = (to: Register, from: FRegister) => {
		const notInt = asm.label();
		const isInt = asm.label();
		const done = asm.label();
		asm.emit(fcvtzsW(TAG, from), scvtfW(BOX_DOUBLE, TAG), fcmp(from, BOX_DOUBLE));
		asm.bcond(Cond.NE, notInt);
		asm.cbnzW(TAG, isInt);
		asm.emit(fmovToX(to, from));
		asm.tbnz(to, 63, done);
		asm.bind(isInt);
		asm.emit(movW(to, TAG), movk(to, 0xfff8, 3));
		asm.b(done);
		asm.bind(notInt);
		asm.emit(fmovToX(to, from), fcmp(from, from));
		asm.bcond(Cond.VC, done);
		asm.movConstant(to, Value.nan);
		asm.bind(done);
	};
	const materializeDouble = (to: FRegister, value: number) => {
		const immediate = fmovImmediate(value);
		if (immediate !== undefined) asm.emit(fmovImm(to, immediate));
		else if (Object.is(value, 0)) asm.emit(fmovFromX(to, ZR));
		else {
			const view = new DataView(new ArrayBuffer(8));
			view.setFloat64(0, value, true);
			asm.movConstant(TAG, view.getBigUint64(0, true));
			asm.emit(fmovFromX(to, TAG));
		}
	};
	const constantBoxed = (index: number): bigint => {
		switch (ir.op[index]) {
			case Op.Number:
				return boxNumber(ir.constants[ir.a[index]!]!);
			case Op.Boolean:
				return ir.a[index] === 1 ? Value.true : Value.false;
			case Op.Null:
				return Value.null;
			default:
				return Value.undefined;
		}
	};
	const constantNumber = (index: number): number => {
		switch (ir.op[index]) {
			case Op.Number:
				return ir.constants[ir.a[index]!]!;
			case Op.Boolean:
				return ir.a[index] === 1 ? 1 : 0;
			case Op.Null:
				return 0;
			default:
				return Number.NaN;
		}
	};

	const locationOf = (value: number) => current.location[value]!;
	const isNumber = (value: number) => current.types[value] === Type.number;
	/** Whether the value is an int32 in this version: a speculated one or a constant. */
	const isInt32 = (value: number) => current.int32[value] === 1;
	/** w<reg> holding a value `isInt32` accepts. */
	const readInt = (value: number, temp: Register): Register => {
		if (ir.op[value] === Op.Number) {
			asm.movInt32(temp, constantNumber(value));
			return temp;
		}
		const at = locationOf(value);
		if (at >= 0) return at;
		load(temp, slot(value));
		return temp;
	};
	/** x<to> = the int32 in w<from>, boxed. */
	const boxInt32 = (to: Register, from: Register) => {
		asm.emit(movW(to, from), movk(to, 0xfff8, 3));
	};
	/** x<reg> holding the boxed value, `temp` when it is not already in a register. */
	const readBoxed = (value: number, temp: Register): Register => {
		if (isConstant(ir.op[value]!)) {
			asm.movConstant(temp, constantBoxed(value));
			return temp;
		}
		const at = locationOf(value);
		if (current.rep[value] === BOXED) {
			if (at >= 0) return at;
			load(temp, slot(value));
			return temp;
		}
		if (current.rep[value] === INT32) {
			boxInt32(temp, readInt(value, temp));
			return temp;
		}
		let from: FRegister;
		if (at >= DOUBLE_BASE) from = at - DOUBLE_BASE;
		else {
			loadDouble(SLOT_DOUBLE, slot(value));
			from = SLOT_DOUBLE;
		}
		box(temp, from);
		return temp;
	};
	/** d<reg> holding a value known to be a Number. */
	const readDouble = (value: number, temp: FRegister, general = T1): FRegister => {
		if (isConstant(ir.op[value]!)) {
			materializeDouble(temp, constantNumber(value));
			return temp;
		}
		const at = locationOf(value);
		if (current.rep[value] === DOUBLE) {
			if (at >= DOUBLE_BASE) return at - DOUBLE_BASE;
			loadDouble(temp, slot(value));
			return temp;
		}
		if (current.rep[value] === INT32) {
			asm.emit(scvtfW(temp, readInt(value, general)));
			return temp;
		}
		unbox(temp, readBoxed(value, general));
		return temp;
	};
	/** d<reg> holding the value when it is a Number; otherwise branches to `notNumber`. */
	const readNumber = (
		value: number,
		temp: FRegister,
		notNumber: number,
		general: Register,
	): FRegister => {
		if (isNumber(value)) return readDouble(value, temp, general);
		const from = readBoxed(value, general);
		requireNumber(from, notNumber);
		unbox(temp, from);
		return temp;
	};

	/**
	 * w<reg> holding a `CodeUnit`, the unit or -1. Nothing reads one as a Number, so it
	 * is never kept as a double, and a boxed int32's low word is the int32 itself.
	 */
	const readUnit = (value: number, temp: Register): Register => {
		if (current.rep[value] === DOUBLE)
			throw new Error(`${ir.name}: v${value} is a double`);
		return current.rep[value] === INT32 ? readInt(value, temp) : readBoxed(value, temp);
	};
	/** The register a general result is computed in, before `commitGeneral`. */
	const defGeneral = (value: number): Register => {
		const at = locationOf(value);
		return at >= 0 && at < DOUBLE_BASE ? at : T0;
	};
	const commitGeneral = (value: number, reg: Register) => {
		const at = locationOf(value);
		if (at === IN_SLOT) store(reg, slot(value));
		else if (at >= 0 && at !== reg) asm.emit(mov(at, reg));
	};
	const defDouble = (value: number): FRegister => {
		const at = locationOf(value);
		return at >= DOUBLE_BASE ? at - DOUBLE_BASE : D0;
	};
	const commitDouble = (value: number, reg: FRegister) => {
		const at = locationOf(value);
		if (at === IN_SLOT) storeDouble(reg, slot(value));
		else if (at >= DOUBLE_BASE && at - DOUBLE_BASE !== reg)
			asm.emit(fmovD(at - DOUBLE_BASE, reg));
	};
	/** Stores a boxed result; a Number held unboxed is unboxed on the way. */
	const resultBoxed = (value: number, from: Register) => {
		if (locationOf(value) === NO_LOCATION) return;
		if (current.rep[value] === INT32) throw new Error(`${ir.name}: v${value} is int32`);
		if (current.rep[value] === DOUBLE) {
			const to = defDouble(value);
			unbox(to, from);
			commitDouble(value, to);
		} else commitGeneral(value, from);
	};
	const resultDouble = (value: number, from: FRegister) => {
		if (locationOf(value) === NO_LOCATION) return;
		if (current.rep[value] === INT32) throw new Error(`${ir.name}: v${value} is int32`);
		if (current.rep[value] === DOUBLE) commitDouble(value, from);
		else {
			const to = defGeneral(value);
			box(to, from);
			commitGeneral(value, to);
		}
	};
	const emitStringConversion = (index: number, input: number, keepNumber: boolean) => {
		const from = readBoxed(input, T0);
		const type = current.types[input]!;
		if (
			type === Type.string ||
			(keepNumber && (type & ~(Type.string | Type.number)) === 0)
		) {
			resultBoxed(index, from);
			return;
		}
		const slow = asm.label();
		const done = asm.label();
		asm.emit(asr(TAG, from, 48), cmnImm(TAG, -STRING_CLASS));
		if (keepNumber) {
			const ready = asm.label();
			branchTo(Cond.EQ, ready);
			requireNumber(from, slow);
			asm.bind(ready);
		} else branchTo(Cond.NE, slow);
		resultBoxed(index, from);
		asm.bind(done);
		later(() => {
			asm.bind(slow);
			if (from !== 1) asm.emit(mov(1, from));
			callHelper(HELPERS.toString);
			resultBoxed(index, 0);
			checkException();
			asm.b(done);
		});
	};
	/** x<to> = true or false from a condition already in the flags. */
	const booleanFromFlags = (to: Register, cond: Condition) => {
		asm.emit(cset(TAG, cond));
		asm.movConstant(to, Value.false);
		asm.emit(sub(to, to, TAG));
	};
	const storeArguments = (start: number, count: number) => {
		for (let entry = 0; entry < count; entry++)
			store(readBoxed(ir.operands[start + entry]!, T0), entry * 8);
	};

	const callRuntime = (index: number, code: number, start: number, count: number) => {
		const name = RUNTIME[code]!.name;
		const direct = directRuntimeHelper(name);
		if (direct !== undefined) {
			for (let argument = 0; argument < count; argument++) {
				const to = argument + 1;
				const from = readBoxed(ir.operands[start + argument]!, to);
				if (from !== to) asm.emit(mov(to, from));
			}
			callHelper(HELPERS[direct]);
		} else {
			storeArguments(start, count);
			asm.movInt32(1, code);
			asm.emit(movSp(2, SP));
			asm.movInt32(3, count);
			callHelper(name === "assetHandle" ? HELPERS.assetHandle : HELPERS.runtime);
		}
		resultBoxed(index, 0);
		checkException();
	};

	// Both scope contexts and capture vectors have atomic MalEnv slots. The mutator
	// owns the SATB flag, so no collection can start between this check and the store.
	const storeCapture = (owner: Register, value: Register, slot: number, slow: number) => {
		const store = asm.label();
		asm.emit(
			ldr(TAG, VM, VM_ISOLATE_OFFSET),
			ldrb(TAG, TAG, ISOLATE_MARKING_OFFSET),
			cmpWImm(TAG, 0),
		);
		branchTo(Cond.NE, slow);
		asm.emit(ldrb(TAG, owner, HEAP_MARK_OFFSET), tstWImm(TAG, HEAP_OLD));
		branchTo(Cond.EQ, store);
		asm.emit(ldrb(TAG, owner, HEAP_DIRTY_OFFSET), cmpWImm(TAG, HEAP_REMEMBERED));
		branchTo(Cond.EQ, store);
		asm.movConstant(TAG, Value.heapLow);
		asm.emit(cmp(value, TAG));
		branchTo(Cond.LO, store);
		asm.emit(
			andImm(TAG, value, Value.payload),
			ldrb(TAG, TAG, HEAP_MARK_OFFSET),
			tstWImm(TAG, HEAP_OLD),
		);
		branchTo(Cond.EQ, slow);
		asm.bind(store);
		const offset = CAPTURE_SLOTS_OFFSET + slot * 8;
		let base = owner;
		if (offset >= 4096) {
			asm.emit(addImmHigh(TAG, base, offset >> 12));
			base = TAG;
		}
		asm.emit(addImm(TAG, base, offset & 4095), stlr(value, TAG));
	};

	const slowCaptureStore = (
		owner: number,
		value: number,
		slot: number,
		boxed: boolean,
	) => {
		const item = readBoxed(value, 3);
		if (item !== 3) asm.emit(mov(3, item));
		const env = readBoxed(owner, 1);
		if (boxed) asm.emit(andImm(1, env, Value.payload));
		else if (env !== 1) asm.emit(mov(1, env));
		asm.movInt32(2, slot);
		callHelper(HELPERS.captureStore);
	};

	/**
	 * Branches on ToBoolean of a value. Numbers, booleans, undefined and null answer
	 * inline; anything else asks the pack, which never throws or runs code for it.
	 */
	const truthiness = (value: number, truthy: number, falsy: number) => {
		if (current.rep[value] === INT32) {
			asm.emit(cmpWImm(readInt(value, T0), 0));
			branchTo(Cond.EQ, falsy);
			asm.b(truthy);
			return;
		}
		if (current.rep[value] === DOUBLE || isNumber(value)) {
			const from = readDouble(value, D0);
			asm.emit(fcmpZero(from));
			branchTo(Cond.EQ, falsy);
			branchTo(Cond.VS, falsy);
			asm.b(truthy);
			return;
		}
		const from = readBoxed(value, T0);
		asm.movConstant(T1, Value.true);
		asm.emit(cmp(from, T1));
		branchTo(Cond.EQ, truthy);
		asm.movConstant(T1, Value.false);
		asm.emit(cmp(from, T1));
		branchTo(Cond.EQ, falsy);
		asm.movConstant(T1, Value.undefined);
		asm.emit(cmp(from, T1));
		branchTo(Cond.EQ, falsy);
		asm.movConstant(T1, Value.null);
		asm.emit(cmp(from, T1));
		branchTo(Cond.EQ, falsy);
		const notInt32 = asm.label();
		requireInt32(from, notInt32);
		asm.emit(cmpWImm(from, 0));
		branchTo(Cond.EQ, falsy);
		asm.b(truthy);
		asm.bind(notInt32);
		if ((current.types[value]! & Type.number) !== 0) {
			// A double is falsy as -0 or NaN.
			const notNumber = asm.label();
			requireNumber(from, notNumber);
			unbox(D0, from);
			asm.emit(fcmpZero(D0));
			branchTo(Cond.EQ, falsy);
			branchTo(Cond.VS, falsy);
			asm.b(truthy);
			asm.bind(notNumber);
		}
		if (!truthinessCalls(current.types[value]!)) {
			asm.b(truthy);
			return;
		}
		asm.emit(mov(1, from));
		callHelper(HELPERS.toBoolean);
		asm.emit(tstByte(0));
		branchTo(Cond.NE, truthy);
		asm.b(falsy);
	};

	/**
	 * The out-of-line path every binary operator shares: box both operands, apply
	 * the operator with the complete language semantics and continue at `done`.
	 */
	const binarySlowPath = (index: number, slow: number, done: number) => {
		later(() => {
			asm.bind(slow);
			const left = readBoxed(ir.a[index]!, 2);
			if (left !== 2) asm.emit(mov(2, left));
			const right = readBoxed(ir.b[index]!, 3);
			if (right !== 3) asm.emit(mov(3, right));
			asm.movInt32(1, BINARY_CODES[ir.op[index]!]!);
			callHelper(HELPERS.binary);
			checkException();
			resultBoxed(index, 0);
			asm.b(done);
		});
	};

	/** w9 = left, w10 = right when both hold int32 values; else branches. */
	const int32Operands = (index: number, notInt32: number): [Register, Register] => {
		const operand = (value: number, temp: Register) => {
			if (current.rep[value] === INT32) return readInt(value, temp);
			const reg = readBoxed(value, temp);
			if (!(isConstant(ir.op[value]!) && int32Of(constantNumber(value)) !== undefined))
				requireInt32(reg, notInt32);
			return reg;
		};
		return [operand(ir.a[index]!, T0), operand(ir.b[index]!, T1)];
	};
	const mayBeInt32 = (value: number) =>
		isConstant(ir.op[value]!)
			? ir.op[value] === Op.Number && int32Of(constantNumber(value)) !== undefined
			: current.rep[value] === INT32 ||
				(current.rep[value] === BOXED && (current.types[value]! & Type.number) !== 0);

	/** The divisor of a `%` when it is a nonzero integral constant `remainder` can embed. */
	const constantDivisor = (index: number): number | undefined => {
		const divisor = ir.b[index]!;
		if (ir.op[divisor] !== Op.Number) return undefined;
		const value = constantNumber(divisor);
		return Number.isSafeInteger(value) && value !== 0 ? value : undefined;
	};

	/**
	 * Number % Number on int64 integers: both operands integral doubles in range, else
	 * `slow`. The divisor is in d<right>, or a constant from `constantDivisor`.
	 */
	const remainder = (
		index: number,
		left: FRegister,
		right: FRegister | undefined,
		slow: number,
	) => {
		asm.emit(fcvtzsX(T0, left), scvtfX(D3, T0), fcmp(left, D3));
		branchTo(Cond.NE, slow);
		// FCVTZS saturates, and only 2^63 itself converts back equal from INT64_MAX.
		asm.emit(addsImm(TAG, T0, 1));
		branchTo(Cond.VS, slow);
		const constant = constantDivisor(index);
		if (constant === undefined) {
			const divisor = right ?? D1;
			asm.emit(fcvtzsX(T1, divisor), scvtfX(D3, T1), fcmp(divisor, D3));
			branchTo(Cond.NE, slow);
			asm.emit(addsImm(TAG, T1, 1));
			branchTo(Cond.VS, slow);
			asm.emit(cmpImm(T1, 0));
			branchTo(Cond.EQ, slow);
			// INT64_MIN % -1 leaves 0 here, the -0 the sign test below produces.
			asm.emit(sdiv(T2, T0, T1), msub(T2, T2, T1, T0));
		} else {
			// The remainder's sign follows the dividend's alone, so x % -d is x % d.
			const divisor = Math.abs(constant);
			if (divisor === 1) asm.emit(mov(T2, ZR));
			else {
				const { multiplier, shift } = divisionMagic(BigInt(divisor));
				asm.movConstant(T1, multiplier);
				asm.emit(smulh(T2, T0, T1));
				if (multiplier >= 1n << 63n) asm.emit(add(T2, T2, T0));
				if (shift > 0) asm.emit(asr(T2, T2, shift));
				asm.emit(addLsr(T2, T2, T2, 63));
				asm.movConstant(T1, BigInt(divisor));
				asm.emit(msub(T2, T2, T1, T0));
			}
		}
		// A zero remainder takes the dividend's sign. The result may reuse the
		// dividend's register, so the sign is read first.
		asm.emit(fmovToX(TAG, left));
		const done = asm.label();
		if (
			current.rep[index] === BOXED &&
			constant !== undefined &&
			Math.abs(constant) <= 2 ** 31
		) {
			// |remainder| < |divisor|, so a nonzero remainder is an int32.
			const zero = asm.label();
			const to = defGeneral(index);
			asm.cbz(T2, zero);
			asm.emit(movW(to, T2), movk(to, 0xfff8, 3));
			asm.b(done);
			asm.bind(zero);
			asm.movConstant(to, Value.int32Tag);
			asm.tbz(TAG, 63, done);
			asm.movConstant(to, 0x8000_0000_0000_0000n);
			asm.bind(done);
			commitGeneral(index, to);
			return;
		}
		const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
		asm.emit(scvtfX(to, T2));
		asm.cbnz(T2, done);
		asm.tbz(TAG, 63, done);
		asm.emit(fneg(to, to));
		asm.bind(done);
		resultDouble(index, to);
	};

	/**
	 * The exit of a speculated int32 operation whose result is not an int32:
	 * `result` boxes the right Number into x0 from the operands, which the fast path
	 * left untouched, and the doubles version continues.
	 */
	const int32Exit = (index: number, result: () => void): number => {
		const label = asm.label();
		later(() => {
			asm.bind(label);
			result();
			exitTo(doubles, index, 0);
		});
		return label;
	};
	const exitWith = (value: number) => () => asm.movConstant(0, boxNumber(value));

	/** `+`, `-`, `*`, `%` and negation of int32 values, kept int32 or exiting. */
	const emitInt32Arithmetic = (index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const left = readInt(a, T0);
		const constant = op === Op.Mod ? constantDivisor(index) : undefined;
		const immediate =
			(op === Op.Add || op === Op.Sub) && ir.op[b] === Op.Number ? constantNumber(b) : -1;
		const small = immediate >= 0 && immediate <= 0xfff;
		const right = op === Op.Neg || constant !== undefined || small ? T1 : readInt(b, T1);
		// The result goes straight to its register unless that holds an operand, which
		// an exit still needs.
		const dest = defGeneral(index);
		const out =
			current.hazards[index] === 0 || (dest !== T0 && dest !== left && dest !== right)
				? dest
				: T2;
		const overflow = (combine: (to: FRegister, l: FRegister, r: FRegister) => number) =>
			int32Exit(index, () => {
				asm.emit(combine(D2, readDouble(a, D0, T0), readDouble(b, D1, T1)));
				box(0, D2);
			});
		const hazard = (bit: number) => (current.hazards[index]! & bit) !== 0;
		// For `%`, the -0 hazard means a dividend that can be negative.
		const signedDividend = hazard(Hazard.negativeZero);
		// The sign test is out of line, so the usual nonzero result branches nowhere.
		const negativeZeroUnless = (nonzero: Register, sign: Register) => {
			const check = asm.label();
			const back = asm.label();
			if (far) {
				const skip = asm.label();
				asm.cbnzW(nonzero, skip);
				asm.b(check);
				asm.bind(skip);
			} else asm.cbzW(nonzero, check);
			asm.bind(back);
			later(() => {
				asm.bind(check);
				asm.emit(cmpWImm(sign, 0));
				branchTo(Cond.LT, int32Exit(index, exitWith(-0)));
				asm.b(back);
			});
		};
		switch (op) {
			case Op.Neg:
				if (hazard(Hazard.negativeZero)) {
					asm.emit(cmpWImm(left, 0));
					branchTo(Cond.EQ, int32Exit(index, exitWith(-0)));
				}
				asm.emit(negsW(out, left));
				if (hazard(Hazard.overflow))
					branchTo(Cond.VS, int32Exit(index, exitWith(2 ** 31)));
				break;
			case Op.Add:
				asm.emit(small ? addsWImm(out, left, immediate) : addsW(out, left, right));
				if (hazard(Hazard.overflow)) branchTo(Cond.VS, overflow(fadd));
				break;
			case Op.Sub:
				asm.emit(small ? subsWImm(out, left, immediate) : subsW(out, left, right));
				if (hazard(Hazard.overflow)) branchTo(Cond.VS, overflow(fsub));
				break;
			case Op.Mul:
				asm.emit(smull(out, left, right));
				if (hazard(Hazard.overflow)) {
					asm.emit(cmpSxtw(out, out));
					branchTo(Cond.NE, overflow(fmul));
				}
				// A zero product with a negative factor is -0.
				if (hazard(Hazard.negativeZero)) {
					asm.emit(orrW(TAG, left, right));
					negativeZeroUnless(out, TAG);
				}
				break;
			default:
				if (constant !== undefined) {
					// The sign follows the dividend alone, so x % -d is x % d.
					const divisor = Math.abs(constant);
					const bits = Math.log2(divisor);
					if (divisor === 1) asm.emit(movW(out, ZR));
					else if (Number.isInteger(bits) && !signedDividend)
						asm.emit(andWLowBits(out, left, bits));
					else if (Number.isInteger(bits)) {
						// Mask |x| and give it x's sign: N after NEGS means x > 0, and
						// INT32_MIN, whose negation overflows, has no low bits to keep.
						asm.emit(
							negsW(TAG, left),
							andWLowBits(T1, left, bits),
							andWLowBits(TAG, TAG, bits),
							csnegW(out, T1, TAG, Cond.MI),
						);
					} else {
						const { multiplier, shift } = divisionMagic(BigInt(divisor));
						asm.emit(sxtw(TAG, left));
						asm.movConstant(T2, multiplier);
						asm.emit(smulh(T2, TAG, T2));
						if (multiplier >= 1n << 63n) asm.emit(add(T2, T2, TAG));
						if (shift > 0) asm.emit(asr(T2, T2, shift));
						// Truncation toward zero corrects a negative quotient by one.
						if (signedDividend) asm.emit(addLsr(T2, T2, T2, 63));
						asm.movConstant(T1, BigInt(divisor));
						asm.emit(msub(out, T2, T1, TAG));
					}
				} else {
					if (hazard(Hazard.zeroDivisor)) {
						asm.emit(cmpWImm(right, 0));
						branchTo(Cond.EQ, int32Exit(index, exitWith(Number.NaN)));
					}
					// INT32_MIN % -1 leaves 0 here, which the dividend's sign turns into -0.
					asm.emit(sdivW(T2, left, right), msubW(out, T2, right, left));
				}
				if (signedDividend) negativeZeroUnless(out, left);
		}
		commitGeneral(index, out);
	};

	const emitArithmetic = (index: number) => {
		if (current.rep[index] === INT32) {
			emitInt32Arithmetic(index);
			return;
		}
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const slow = asm.label();
		const done = asm.label();
		const doubleOp = (to: FRegister, left: FRegister, right: FRegister) => {
			switch (op) {
				case Op.Add:
					asm.emit(fadd(to, left, right));
					break;
				case Op.Sub:
					asm.emit(fsub(to, left, right));
					break;
				case Op.Mul:
					asm.emit(fmul(to, left, right));
					break;
				default:
					asm.emit(fdiv(to, left, right));
			}
		};
		const doublePath = () => {
			const left = readNumber(a, D0, slow, T0);
			if (op === Op.Mod) {
				const right =
					constantDivisor(index) === undefined ? readNumber(b, D1, slow, T1) : undefined;
				remainder(index, left, right, slow);
			} else {
				const right = readNumber(b, D1, slow, T1);
				const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
				doubleOp(to, left, right);
				resultDouble(index, to);
			}
		};
		if (isNumber(a) && isNumber(b) && op !== Op.Mod) {
			const left = readDouble(a, D0);
			const right = readDouble(b, D1);
			const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
			doubleOp(to, left, right);
			resultDouble(index, to);
			return;
		}
		const numbers =
			(current.types[a]! & Type.number) !== 0 && (current.types[b]! & Type.number) !== 0;
		if (
			numbers &&
			op !== Op.Div &&
			current.rep[index] === BOXED &&
			mayBeInt32(a) &&
			mayBeInt32(b)
		) {
			// Boxed int32 operands stay int32 unless the result leaves the range or is -0.
			const notInt32 = asm.label();
			const [left, right] = int32Operands(index, notInt32);
			if (op === Op.Add || op === Op.Sub) {
				asm.emit(op === Op.Add ? addsW(T2, left, right) : subsW(T2, left, right));
				branchTo(Cond.VS, notInt32);
			} else if (op === Op.Mul) {
				const nonzero = asm.label();
				asm.emit(smull(T2, left, right), cmpSxtw(T2, T2));
				branchTo(Cond.NE, notInt32);
				// A zero product with a negative factor is -0, which only a double holds.
				asm.cbnzW(T2, nonzero);
				asm.emit(orrW(TAG, left, right), cmpWImm(TAG, 0));
				branchTo(Cond.LT, notInt32);
				asm.bind(nonzero);
			} else {
				// A non-negative dividend keeps the result's sign and never meets INT32_MIN / -1.
				asm.emit(cmpWImm(left, 0));
				branchTo(Cond.LT, notInt32);
				asm.emit(cmpWImm(right, 0));
				branchTo(Cond.EQ, notInt32);
				asm.emit(sdivW(T2, left, right), msubW(T2, T2, right, left));
			}
			asm.emit(movW(T2, T2), movk(T2, 0xfff8, 3));
			resultBoxed(index, T2);
			asm.bind(done);
			later(() => {
				asm.bind(notInt32);
				doublePath();
				asm.b(done);
			});
			binarySlowPath(index, slow, done);
			return;
		}
		if (numbers) doublePath();
		else asm.b(slow);
		asm.bind(done);
		binarySlowPath(index, slow, done);
	};

	/**
	 * A comparison, as a branch when `targets` is given and as a boolean otherwise.
	 * Numbers compare inline; boxed operands try int32, then Numbers, then the helper.
	 */
	const emitComparison = (index: number, targets?: BranchTargets) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const done = asm.label();
		/** `last` marks code the next block follows directly, which may fall through. */
		const finish = (cond: Condition, last = false) => {
			if (targets) {
				const next = last ? targets.next : undefined;
				if (targets.truthy === next) branchTo(invert(cond), targets.falsy);
				else {
					branchTo(cond, targets.truthy);
					if (targets.falsy !== next) asm.b(targets.falsy);
				}
			} else {
				const to = defGeneral(index);
				booleanFromFlags(to, cond);
				commitGeneral(index, to);
			}
		};
		const constantResult = (value: boolean) => {
			if (targets) asm.b(value ? targets.truthy : targets.falsy);
			else {
				const to = defGeneral(index);
				asm.movConstant(to, value ? Value.true : Value.false);
				commitGeneral(index, to);
			}
		};
		if (op === Op.IsCallee) {
			const miss = targets?.falsy ?? asm.label();
			requireCell(T1, readBoxed(b, T0), heapType.function, miss);
			asm.address(T2, inputs.calleeRow(a));
			asm.emit(
				ldrW(T2, T2, DefinitionField.function),
				ldrW(TAG, T1, FUNCTION_INDEX_OFFSET),
				cmpW(TAG, T2),
			);
			// Whatever branches here compared unequal, so the flags hold the answer.
			if (targets === undefined) asm.bind(miss);
			finish(Cond.EQ, true);
			return;
		}
		if (op === Op.UnitEq || op === Op.UnitNe) {
			const cond = op === Op.UnitEq ? Cond.EQ : Cond.NE;
			const unit = ir.c[index]!;
			const element = asm.label();
			const read = readUnit(a, T0);
			branchIfNegative(read, element);
			if (unit <= 0xfff) asm.emit(cmpWImm(read, unit));
			else {
				asm.movInt32(T1, unit);
				asm.emit(cmpW(read, T1));
			}
			finish(cond, true);
			asm.bind(done);
			later(() => {
				asm.bind(element);
				const other = readBoxed(b, 1);
				if (other !== 1) asm.emit(mov(1, other));
				asm.movInt32(2, unit);
				callHelper(HELPERS.stringEqualsCodeUnit);
				asm.movConstant(TAG, Value.true);
				asm.emit(cmp(0, TAG));
				finish(cond);
				if (!targets) asm.b(done);
			});
			return;
		}
		if (isInt32(a) && isInt32(b)) {
			const left = readInt(a, T0);
			const immediate = ir.op[b] === Op.Number ? constantNumber(b) : -1;
			if (immediate >= 0 && immediate <= 0xfff) asm.emit(cmpWImm(left, immediate));
			else asm.emit(cmpW(left, readInt(b, T1)));
			finish(INT_CONDITIONS[op]!, true);
			return;
		}
		if (isNumber(a) && isNumber(b)) {
			asm.emit(fcmp(readDouble(a, D0), readDouble(b, D1)));
			finish(DOUBLE_CONDITIONS[op]!, true);
			return;
		}
		const strict = op === Op.StrictEq || op === Op.StrictNe;
		const equality = strict || op === Op.Eq || op === Op.Ne;
		const unequal = op === Op.StrictNe || op === Op.Ne;
		if (equality) {
			const immediate = equalityImmediate(ir.op[a]!, strict) ? a : b;
			if (equalityImmediate(ir.op[immediate]!, strict)) {
				const other = readBoxed(immediate === a ? b : a, T0);
				if (strict) {
					asm.emit(cmp(other, readBoxed(immediate, T1)));
					finish(unequal ? Cond.NE : Cond.EQ, true);
				} else {
					asm.movConstant(TAG, Value.null);
					asm.emit(sub(TAG, other, TAG), cmpImm(TAG, 1));
					finish(unequal ? Cond.HI : Cond.LS, true);
				}
				return;
			}
		}
		if (strict && (isNumber(a) || isNumber(b))) {
			// A Number is strictly equal only to a Number.
			const notNumber = asm.label();
			const left = readNumber(a, D0, notNumber, T0);
			const right = readNumber(b, D1, notNumber, T1);
			asm.emit(fcmp(left, right));
			finish(DOUBLE_CONDITIONS[op]!);
			if (!targets) asm.b(done);
			asm.bind(notNumber);
			constantResult(op === Op.StrictNe);
			asm.bind(done);
			return;
		}
		if (strict) {
			const unitA = literalCodeUnit(ir, a);
			const unit = unitA ?? literalCodeUnit(ir, b);
			if (unit !== undefined) {
				const other = readBoxed(unitA === undefined ? a : b, 1);
				if (other !== 1) asm.emit(mov(1, other));
				asm.movInt32(2, unit);
				callHelper(HELPERS.stringEqualsCodeUnit);
				asm.movConstant(TAG, Value.true);
				asm.emit(cmp(0, TAG));
				finish(unequal ? Cond.NE : Cond.EQ, true);
				return;
			}
		}
		const slow = asm.label();
		const notInt32 = asm.label();
		const numbers =
			(current.types[a]! & Type.number) !== 0 && (current.types[b]! & Type.number) !== 0;
		if (numbers && mayBeInt32(a) && mayBeInt32(b)) {
			const [left, right] = int32Operands(index, notInt32);
			asm.emit(cmpW(left, right));
			finish(INT_CONDITIONS[op]!, true);
			if (!targets) asm.b(done);
		} else asm.b(notInt32);
		later(() => {
			asm.bind(notInt32);
			if (numbers && op !== Op.Eq && op !== Op.Ne) {
				asm.emit(fcmp(readNumber(a, D0, slow, T0), readNumber(b, D1, slow, T1)));
				finish(DOUBLE_CONDITIONS[op]!);
				if (!targets) asm.b(done);
			} else asm.b(slow);
			asm.bind(slow);
			const first = strict ? 1 : 2;
			const left = readBoxed(a, first);
			if (left !== first) asm.emit(mov(first, left));
			const right = readBoxed(b, first + 1);
			if (right !== first + 1) asm.emit(mov(first + 1, right));
			if (strict) {
				callHelper(HELPERS.strictEquals);
				asm.emit(tstByte(0));
				finish(unequal ? Cond.EQ : Cond.NE);
				if (!targets) asm.b(done);
				return;
			}
			asm.movInt32(1, BINARY_CODES[op]!);
			callHelper(HELPERS.binary);
			checkException();
			if (targets) {
				asm.movConstant(T0, Value.true);
				asm.emit(cmp(0, T0));
				finish(Cond.EQ);
			} else {
				commitGeneral(index, 0);
				asm.b(done);
			}
		});
		asm.bind(done);
	};

	const emitNegate = (index: number) => {
		if (current.rep[index] === INT32) {
			emitInt32Arithmetic(index);
			return;
		}
		const a = ir.a[index]!;
		const slow = asm.label();
		const done = asm.label();
		if (isNumber(a)) {
			const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
			asm.emit(fneg(to, readDouble(a, D0)));
			resultDouble(index, to);
			return;
		}
		if (current.rep[index] === BOXED && mayBeInt32(a)) {
			const notInt32 = asm.label();
			const from = readBoxed(a, T0);
			requireInt32(from, notInt32);
			// -0 and -INT32_MIN are doubles.
			asm.emit(cmpWImm(from, 0));
			branchTo(Cond.EQ, notInt32);
			asm.emit(negsW(T2, from));
			branchTo(Cond.VS, notInt32);
			asm.emit(movW(T2, T2), movk(T2, 0xfff8, 3));
			resultBoxed(index, T2);
			asm.b(done);
			asm.bind(notInt32);
		}
		if ((current.types[a]! & Type.number) !== 0) {
			const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
			asm.emit(fneg(to, readNumber(a, D0, slow, T0)));
			resultDouble(index, to);
		} else asm.b(slow);
		asm.bind(done);
		later(() => {
			asm.bind(slow);
			const from = readBoxed(a, 1);
			if (from !== 1) asm.emit(mov(1, from));
			callHelper(HELPERS.negate);
			checkException();
			resultBoxed(index, 0);
			asm.b(done);
		});
	};

	const emitToNumber = (index: number) => {
		const a = ir.a[index]!;
		if (current.rep[index] === INT32) {
			commitGeneral(index, readInt(a, T0));
			return;
		}
		if (isNumber(a)) {
			if (current.rep[index] === BOXED && current.rep[a] === BOXED)
				commitGeneral(index, readBoxed(a, T0));
			else resultDouble(index, readDouble(a, D0));
			return;
		}
		const slow = asm.label();
		const done = asm.label();
		const from = readBoxed(a, T0);
		requireNumber(from, slow);
		resultBoxed(index, from);
		asm.bind(done);
		later(() => {
			asm.bind(slow);
			asm.emit(mov(1, from));
			callHelper(ir.b[index] === 1 ? HELPERS.number : HELPERS.toNumber);
			checkException();
			resultBoxed(index, 0);
			asm.b(done);
		});
	};

	const doubleToInt32 = (temp: Register, from: FRegister) => {
		if (!baseline) {
			asm.emit(fjcvtzs(temp, from));
			return;
		}
		// Reducing modulo 2^32 before FCVTZS keeps the truncated result in range.
		// Power-of-two scaling and cancellation preserve the finite remainder.
		// An infinity subtracts itself, leaving a NaN that FCVTZS maps to zero.
		materializeDouble(D0, 2 ** -32);
		asm.emit(fmul(D1, from, D0), frintz(D1, D1));
		materializeDouble(D0, 2 ** 32);
		asm.emit(fmul(D1, D1, D0), fsub(D1, from, D1), fcvtzsX(temp, D1));
	};

	/**
	 * w<temp> = ToInt32 of a constant, a speculated int32 or a value that may be a
	 * Number; anything else branches to `slow`.
	 */
	const toInt32 = (value: number, temp: Register, slow: number): Register => {
		if (isConstant(ir.op[value]!)) {
			asm.movInt32(temp, constantNumber(value) | 0);
			return temp;
		}
		if (current.rep[value] === INT32) return readInt(value, temp);
		if (current.rep[value] === DOUBLE) {
			doubleToInt32(temp, readDouble(value, D3, temp));
			return temp;
		}
		const boxed = readBoxed(value, temp);
		const notInt32 = asm.label();
		const done = asm.label();
		requireInt32(boxed, notInt32);
		asm.emit(movW(temp, boxed));
		asm.bind(done);
		later(() => {
			asm.bind(notInt32);
			if (!isNumber(value)) requireNumber(boxed, slow);
			unbox(D3, boxed);
			doubleToInt32(temp, D3);
			asm.b(done);
		});
		return temp;
	};

	/**
	 * `&`, `|`, `^`, the shifts and `~`. Number operands convert inline and the result
	 * is an int32, or for `>>>` a uint32; any other operand takes the helper, whose
	 * result may be a BigInt. A speculated int32 result exits when `>>>` leaves the
	 * int32 range or the helper's result is not an int32.
	 */
	const emitBitwise = (index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const slow = asm.label();
		const back = asm.label();
		const done = asm.label();
		const int32Result = current.rep[index] === INT32;
		const located = locationOf(index) !== NO_LOCATION;
		const exits = int32Result && located && current.hazards[index] !== 0;
		const dest = int32Result ? defGeneral(index) : T2;
		const inline = (value: number) =>
			isConstant(ir.op[value]!) ||
			current.rep[value] !== BOXED ||
			(current.types[value]! & Type.number) !== 0;
		if (inline(a) && (op === Op.BitNot || inline(b))) {
			const left = toInt32(a, T0, slow);
			const right = op === Op.BitNot ? ZR : toInt32(b, T1, slow);
			switch (op) {
				case Op.BitAnd:
					asm.emit(andW(dest, left, right));
					break;
				case Op.BitOr:
					asm.emit(orrW(dest, left, right));
					break;
				case Op.BitXor:
					asm.emit(eorW(dest, left, right));
					break;
				case Op.ShiftLeft:
					asm.emit(lslvW(dest, left, right));
					break;
				case Op.ShiftRight:
					asm.emit(asrvW(dest, left, right));
					break;
				case Op.ShiftRightUnsigned:
					asm.emit(lsrvW(dest, left, right));
					break;
				default:
					asm.emit(mvnW(dest, left));
			}
			if (exits && (current.hazards[index]! & Hazard.overflow) !== 0) {
				asm.emit(cmpWImm(dest, 0));
				branchTo(
					Cond.LT,
					int32Exit(index, () => {
						asm.emit(ucvtfW(D2, dest));
						box(0, D2);
					}),
				);
			}
		} else asm.b(slow);
		asm.bind(back);
		if (int32Result) commitGeneral(index, dest);
		else if (located && op === Op.ShiftRightUnsigned) {
			asm.emit(ucvtfW(D2, dest));
			resultDouble(index, D2);
		} else if (located && current.rep[index] === DOUBLE) {
			const to = defDouble(index);
			asm.emit(scvtfW(to, dest));
			commitDouble(index, to);
		} else if (located) {
			const to = defGeneral(index);
			boxInt32(to, dest);
			commitGeneral(index, to);
		}
		asm.bind(done);
		later(() => {
			asm.bind(slow);
			const left = readBoxed(a, 2);
			if (left !== 2) asm.emit(mov(2, left));
			if (op === Op.BitNot) {
				asm.movInt32(1, UnaryCode.bitNot);
				callHelper(HELPERS.unary);
			} else {
				const right = readBoxed(b, 3);
				if (right !== 3) asm.emit(mov(3, right));
				asm.movInt32(1, BINARY_CODES[op]!);
				callHelper(HELPERS.binary);
			}
			checkException();
			if (!int32Result) {
				resultBoxed(index, 0);
				asm.b(done);
				return;
			}
			if (exits) {
				const notInt32 = asm.label();
				requireInt32(0, notInt32);
				asm.emit(movW(dest, 0));
				asm.b(back);
				asm.bind(notInt32);
				exitTo(doubles, index, 0);
				return;
			}
			// The types rule out a BigInt and the bounds a uint32 above the int32 range,
			// so the result is an int32, which the helper may still have boxed as a double.
			if (located) {
				unbox(D3, 0);
				asm.emit(fcvtzsW(dest, D3));
			}
			asm.b(back);
		});
	};

	/** `**`, which always takes the helper. */
	const emitPow = (index: number) => {
		const left = readBoxed(ir.a[index]!, 2);
		if (left !== 2) asm.emit(mov(2, left));
		const right = readBoxed(ir.b[index]!, 3);
		if (right !== 3) asm.emit(mov(3, right));
		asm.movInt32(1, BinaryCode.pow);
		callHelper(HELPERS.binary);
		checkException();
		resultBoxed(index, 0);
	};

	/**
	 * `Math.<name>(...)`: while the runtime's primordial-binding epoch is still the
	 * initial one, `Math` and its members are the realm's own, so reading them runs
	 * no code and the builtin can be computed here on Number arguments. Otherwise the
	 * fallback reads both and calls the member, as the source does.
	 */
	const emitMathCall = (index: number) => {
		const intrinsic = MATH_INTRINSICS[ir.a[index]!]!;
		const start = ir.b[index]!;
		const count = ir.c[index]!;
		const fallback = asm.label();
		const done = asm.label();
		loadVmWord(TAG, realms ? RealmVm.primordialEpoch : VM_PRIMORDIAL_EPOCH_OFFSET);
		asm.emit(cmpImm(TAG, SEMANTIC_EPOCH_INITIAL));
		branchTo(Cond.NE, fallback);
		const argument = (entry: number, temp: FRegister) =>
			readNumber(ir.operands[start + entry]!, temp, fallback, T0);
		let result: FRegister;
		const to = current.rep[index] === DOUBLE ? defDouble(index) : D2;
		if (intrinsic.arity < 0) {
			if (count === 0) {
				materializeDouble(to, intrinsic.name === "max" ? -Infinity : Infinity);
			} else {
				let accumulator = argument(0, D0);
				for (let entry = 1; entry < count; entry++) {
					const next = argument(entry, D1);
					asm.emit(
						intrinsic.name === "max"
							? fmax(D0, accumulator, next)
							: fmin(D0, accumulator, next),
					);
					accumulator = D0;
				}
				if (accumulator !== to) asm.emit(fmovD(to, accumulator));
			}
			result = to;
		} else {
			const x = argument(0, D0);
			switch (intrinsic.name) {
				case "sqrt":
					asm.emit(fsqrt(to, x));
					break;
				case "floor":
					asm.emit(frintm(to, x));
					break;
				case "ceil":
					asm.emit(frintp(to, x));
					break;
				case "trunc":
					asm.emit(frintz(to, x));
					break;
				case "abs":
					asm.emit(fabs(to, x));
					break;
				default: {
					// round: floor(x), plus one when x - floor(x) >= 0.5, then a zero result
					// takes x's sign; FRINTA would round -2.5 away from zero.
					const floor = to === x ? D3 : to;
					const skip = asm.label();
					const keep = asm.label();
					asm.emit(frintm(floor, x), fsub(D1, x, floor), fmovImm(D4, 0x60), fcmp(D1, D4));
					asm.bcond(Cond.LT, skip);
					asm.emit(fmovImm(D4, 0x70), fadd(floor, floor, D4));
					asm.bind(skip);
					asm.emit(fcmpZero(floor));
					asm.bcond(Cond.NE, keep);
					asm.emit(fcmpZero(x));
					asm.bcond(Cond.PL, keep);
					asm.emit(fneg(floor, floor));
					asm.bind(keep);
					if (floor !== to) asm.emit(fmovD(to, floor));
				}
			}
			result = to;
		}
		resultDouble(index, result);
		asm.bind(done);
		const offset = sites.offsets.get(index)!;
		const state = sites.state.get(index)!;
		const speculative = current.guesses;
		later(() => {
			asm.bind(fallback);
			storeArguments(start, count);
			siteAddress(1, offset);
			stateAddress(2, state);
			const argumentsOnStack = Array.from({ length: count }, (_, entry) => entry * 8);
			callHelper(HELPERS.global);
			checkException();
			store(0, receiverSlot);
			asm.emit(mov(1, 0));
			siteAddress(2, offset + NAME_SIZE);
			stateAddress(3, state + SITE_SIZE);
			callHelper(HELPERS.getNamed, {
				words: [...argumentsOnStack, receiverSlot],
				usedOperands: true,
			});
			checkException();
			store(0, methodSlot);
			asm.emit(mov(1, 0));
			load(2, receiverSlot);
			asm.emit(movSp(3, SP));
			asm.movInt32(4, count);
			callHelper(HELPERS.callMethod, {
				words: [...argumentsOnStack, receiverSlot, methodSlot],
				usedOperands: true,
			});
			checkException();
			if (!speculative) {
				resultBoxed(index, 0);
				asm.b(done);
				return;
			}
			const exit = asm.label();
			requireNumber(0, exit);
			resultBoxed(index, 0);
			asm.b(done);
			asm.bind(exit);
			exitTo(generic, index, 0);
		});
	};

	const passBoxed = (value: number, at: number) => {
		const to = ENTRY_REGISTERS[at]!;
		const from = readBoxed(value, to);
		if (from !== to) asm.emit(mov(to, from));
	};
	/** Puts the arguments of a call where a private entry with this signature takes them. */
	const passArguments = ({ parameters }: Signature, start: number, count: number) => {
		for (const [at, kinds] of parameters.entries()) {
			const value = at < count ? ir.operands[start + at]! : undefined;
			if (kinds === Type.number) {
				if (value === undefined || !isNumber(value))
					throw new Error(`${ir.name}: v${site} passes no Number as argument ${at}`);
				const from = readDouble(value, at);
				if (from !== at) asm.emit(fmovD(at, from));
				continue;
			}
			if (value === undefined) asm.movConstant(ENTRY_REGISTERS[at]!, Value.undefined);
			else passBoxed(value, at);
		}
	};
	const passRegisters = (start: number, count: number) => {
		for (let at = 0; at < count; at++) passBoxed(ir.operands[start + at]!, at);
		asm.movInt32(3, ~count);
	};
	/** Takes the result of a call that a private entry with this signature answered. */
	const takeResult = (index: number, { returns }: Signature) => {
		if (returns === Type.number) resultDouble(index, D0);
		else resultBoxed(index, 0);
		checkException();
	};
	/**
	 * The parameters that come in registers. They stay there when the body reads them all
	 * before anything else. Otherwise the prologue spills them.
	 */
	const parameters = takes === undefined ? [] : parametersOf(ir);
	const inRegisters = parametersLead(ir);
	const spillParameters = (move: typeof store, moveDouble: typeof storeDouble) => {
		for (const index of parameters) {
			const at = ir.a[index]!;
			if (takes!.parameters[at] === Type.number) moveDouble(at, slot(index));
			else move(ENTRY_REGISTERS[at]!, slot(index));
		}
	};
	const takeParameter = (index: number, kinds: number) => {
		const at = ir.a[index]!;
		if (kinds === Type.number) {
			if (!inRegisters) loadDouble(D0, slot(index));
			resultDouble(index, inRegisters ? at : D0);
		} else {
			if (!inRegisters) load(T0, slot(index));
			resultBoxed(index, inRegisters ? ENTRY_REGISTERS[at]! : T0);
		}
	};

	/**
	 * Gets the parameters the body reads into their registers when they are not there: from
	 * the vector an ordinary call passes, or `undefined` for one that a direct call left out.
	 */
	const loadParameters = () => {
		const incomplete = asm.label();
		const vector = asm.label();
		const taken = asm.label();
		const read = [...new Set(parameters.map((index) => ir.a[index]!))];
		// The complement of a count is at most that of a smaller one.
		asm.emit(addsWImm(ZR, 3, Math.max(...read) + 2));
		branchTo(Cond.GT, incomplete);
		asm.bind(taken);
		later(() => {
			asm.bind(incomplete);
			asm.movConstant(T0, Value.undefined);
			asm.tbz(3, 31, vector);
			for (const at of read) {
				const to = ENTRY_REGISTERS[at]!;
				asm.emit(addsWImm(ZR, 3, at + 2), csel(to, to, T0, Cond.LE));
			}
			asm.b(taken);
			asm.bind(vector);
			asm.emit(mov(T0, 2));
			for (const at of read) {
				const missing = asm.label();
				asm.movConstant(ENTRY_REGISTERS[at]!, Value.undefined);
				asm.emit(cmpWImm(3, at));
				asm.bcond(Cond.LE, missing);
				asm.emit(ldr(ENTRY_REGISTERS[at]!, T0, at * 8));
				asm.bind(missing);
			}
			asm.b(taken);
		});
	};
	/** Writes arguments that came in registers to a vector of the function's own. */
	const buildVector = () => {
		const passed = asm.label();
		const built = asm.label();
		branchIfNegative(3, passed);
		asm.bind(built);
		later(() => {
			asm.bind(passed);
			for (let at = 0; at < REGISTER_ARGUMENTS; at++)
				store(ENTRY_REGISTERS[at]!, passedSlot + at * 8);
			frameAddress(2, passedSlot);
			asm.emit(mvnW(3, 3));
			asm.movConstant(4, Value.undefined);
			asm.movConstant(7, 0n);
			asm.b(built);
		});
	};

	/**
	 * Calls the loaded function directly when its code is the callee's. The property or
	 * binding read that loaded it already ran, so the comparison also covers a replaced
	 * method, an override, a getter and a borrowed receiver.
	 */
	const emitGuardedCall = (index: number) => {
		const op = ir.op[index]!;
		const start = ir.b[index]!;
		const prefix = guardedPrefix(op);
		const count = ir.c[index]! - prefix;
		const returned = asm.label();
		const speculative = current.guesses && speculatesResult(ir, index);
		// The runtime takes the callee's registers, so a miss only changes the target.
		const callLoaded = () => {
			asm.bl(HELPERS.callLoaded);
			if (!speculative) return;
			endExit(HELPERS.callLoaded);
			checkException();
			exitTo(generic, index, 0);
		};
		const signature = realms ? undefined : calledSignature(ir, index);
		// Only the callee's own code takes registers, so a miss writes the vector first.
		const passes = signature !== undefined || (!realms && passesInRegisters(count));
		const passVector = () => {
			asm.emit(movSp(2, SP));
			asm.movInt32(3, count);
			asm.movConstant(4, Value.undefined);
			asm.movConstant(7, 0n);
		};
		if (!passes) storeArguments(start + prefix, count);
		beginExit(HELPERS.callLoaded);
		const callee = readBoxed(ir.operands[start]!, 6);
		if (callee !== 6) asm.emit(mov(6, callee));
		if (op === Op.GuardedCallMethod) {
			const receiver = readBoxed(ir.operands[start + 1]!, 1);
			if (receiver !== 1) asm.emit(mov(1, receiver));
		} else asm.movConstant(1, Value.undefined);
		asm.emit(mov(0, VM));
		if (!passes) passVector();
		// Entering a function of another realm switches realms, which the runtime does.
		if (realms) callLoaded();
		else {
			const miss = asm.label();
			requireCell(5, 6, heapType.function, miss);
			asm.address(T0, inputs.calleeRow(ir.a[index]!));
			asm.emit(
				ldrW(T0, T0, DefinitionField.function),
				ldrW(TAG, 5, FUNCTION_INDEX_OFFSET),
				cmpW(TAG, T0),
			);
			branchTo(Cond.NE, miss);
			asm.emit(ldr(5, 5, FUNCTION_ENVIRONMENT_OFFSET));
			if (signature !== undefined) passArguments(signature, start + prefix, count);
			else if (passes) passRegisters(start + prefix, count);
			asm.bl(inputs.callee(ir.a[index]!));
			const unboxed = signature?.returns === Type.number;
			if (unboxed) {
				endExit(HELPERS.callLoaded);
				takeResult(index, signature);
				asm.bind(returned);
			}
			later(() => {
				asm.bind(miss);
				if (passes) {
					storeArguments(start + prefix, count);
					passVector();
				}
				callLoaded();
				if (speculative) return;
				if (unboxed) {
					endExit(HELPERS.callLoaded);
					resultBoxed(index, 0);
					checkException();
				}
				asm.b(returned);
			});
			if (unboxed) return;
		}
		if (realms && speculative) return;
		asm.bind(returned);
		endExit(HELPERS.callLoaded);
		resultBoxed(index, 0);
		checkException();
	};

	/**
	 * Leaves the current version after `index`, whose boxed result is in x<result>,
	 * for `target`: every value live past `index` moves to its place there, converted
	 * to that version's representation, and `target` continues with the next
	 * operation. Exits run no helper, so caller-saved registers still hold their
	 * values here.
	 */
	const exitTo = (target: Plan | undefined, index: number, result: Register) => {
		if (!target) throw new Error(`${ir.name}: exit from v${index} without a target`);
		const label = asm.label();
		exits.push({ target, after: index, label });
		const place = (version: Plan, value: number): Place => ({
			value,
			at: version.location[value]!,
			rep: version.rep[value]!,
		});
		const pending: Array<{ from: Place; to: Place }> = [];
		if (target.location[index] !== NO_LOCATION)
			pending.push({
				from: { value: index, at: result, rep: BOXED },
				to: place(target, index),
			});
		const here = current.location;
		const there = target.location;
		for (const value of liveAcross(2 * index + 1)) {
			if (value === index) continue;
			if (here[value] === there[value] && current.rep[value] === target.rep[value])
				continue;
			pending.push({ from: place(current, value), to: place(target, value) });
		}
		parallelMove(pending);
		asm.b(label);
	};

	/**
	 * The located values live across `position`, from a sweep over values in the
	 * order their ranges start, then without the values in a hole there, whose
	 * registers other values may hold. Every version locates the same values. Exits
	 * ask in nearly increasing order, so the sweep restarts only when a position goes
	 * backwards.
	 */
	let sweepPosition = -1;
	let sweepNext = 0;
	let sweepActive: Array<number> = [];
	const liveAcross = (position: number): ReadonlyArray<number> => {
		if (position < sweepPosition) {
			sweepNext = 0;
			sweepActive = [];
		}
		for (; sweepNext < ir.length && 2 * sweepNext + 1 <= position; sweepNext++)
			if (locationOf(sweepNext) !== NO_LOCATION) sweepActive.push(sweepNext);
		sweepActive = sweepActive.filter((value) => live.end[value]! > position);
		sweepPosition = position;
		return sweepActive.filter((value) => liveAfter(live, value, position));
	};

	interface Place {
		readonly value: number;
		readonly at: number;
		readonly rep: number;
	}
	/** One move between places, converting the representation on the way. */
	const move = (from: Place, to: Place) => {
		if (
			from.at === to.at &&
			from.rep === to.rep &&
			(from.at >= 0 || from.value === to.value)
		)
			return;
		const constant = from.at === NO_LOCATION && isConstant(ir.op[from.value]!);
		if (to.rep === DOUBLE) {
			const target = to.at >= DOUBLE_BASE ? to.at - DOUBLE_BASE : SLOT_DOUBLE;
			if (constant) materializeDouble(target, constantNumber(from.value));
			else if (from.rep === DOUBLE) {
				if (from.at >= DOUBLE_BASE) {
					if (from.at - DOUBLE_BASE !== target)
						asm.emit(fmovD(target, from.at - DOUBLE_BASE));
				} else loadDouble(target, slot(from.value));
			} else {
				const reg = from.at >= 0 ? from.at : T1;
				if (from.at < 0) load(T1, slot(from.value));
				if (from.rep === INT32) asm.emit(scvtfW(target, reg));
				else unbox(target, reg);
			}
			if (to.at === IN_SLOT) storeDouble(target, slot(to.value));
			return;
		}
		const target = to.at >= 0 ? to.at : T1;
		if (to.rep === INT32) {
			// Only int32 values and constants flow into an int32 phi.
			if (constant) asm.movInt32(target, constantNumber(from.value));
			else if (from.rep !== INT32)
				throw new Error(`${ir.name}: v${from.value} moves into int32 v${to.value}`);
			else if (from.at >= 0) {
				if (from.at !== target) asm.emit(mov(target, from.at));
			} else load(target, slot(from.value));
		} else if (constant) asm.movConstant(target, constantBoxed(from.value));
		else if (from.rep === BOXED) {
			if (from.at >= 0) {
				if (from.at !== target) asm.emit(mov(target, from.at));
			} else load(target, slot(from.value));
		} else if (from.rep === INT32) {
			const reg = from.at >= 0 ? from.at : T1;
			if (from.at < 0) load(T1, slot(from.value));
			boxInt32(target, reg);
		} else {
			let source: FRegister;
			if (from.at >= DOUBLE_BASE) source = from.at - DOUBLE_BASE;
			else {
				loadDouble(SLOT_DOUBLE, slot(from.value));
				source = SLOT_DOUBLE;
			}
			box(target, source);
		}
		if (to.at === IN_SLOT) store(target, slot(to.value));
	};

	// Scratch for `parallelMove`, indexed by place key; every call leaves it reset.
	const pendingReads = scratch.int32(64 + ir.length);
	const writerOf = scratch.int32(64 + ir.length).fill(-1);
	const firstReader = scratch.int32(64 + ir.length).fill(-1);
	// And indexed by move, grown to the largest move so far: every jump that passes
	// phi arguments makes a move, too many to allocate for each.
	let moveSource: Int32Array = new Int32Array(8);
	let moveDestination: Int32Array = new Int32Array(8);
	let moveNextReader: Int32Array = new Int32Array(8);
	let moveDone: Uint8Array = new Uint8Array(8);
	// Registers are numbered below 64 and slots above; -1 is no place, such as a
	// constant source, and never blocks a move.
	const placeKey = (place: Place) =>
		place.at >= 0 ? place.at : place.at === IN_SLOT ? 64 + place.value : -1;

	/**
	 * Performs moves as if all at once: a move waits while another still reads its
	 * destination, and a cycle parks one source in a register no move writes.
	 *
	 * Exits of wide functions move hundreds of values, so readiness is tracked with
	 * reader counts per place instead of rescanning the pending moves. Every place
	 * has at most one writer, so once no move is ready the rest form disjoint simple
	 * cycles; parking one source lets its whole cycle drain before the next park
	 * reuses the cycle register.
	 */
	const parallelMove = (moves: ReadonlyArray<{ from: Place; to: Place }>) => {
		const count = moves.length;
		if (count <= 1) {
			if (count === 1) move(moves[0]!.from, moves[0]!.to);
			return;
		}
		const from = moves.map((entry) => entry.from);
		if (count > moveSource.length) {
			moveSource = scratch.int32(2 * count);
			moveDestination = scratch.int32(2 * count);
			moveNextReader = scratch.int32(2 * count);
			moveDone = scratch.uint8(2 * count);
		}
		const source = moveSource;
		const destination = moveDestination;
		const nextReader = moveNextReader;
		const done = moveDone.fill(0, 0, count);
		for (let index = 0; index < count; index++) {
			const read = placeKey(from[index]!);
			const write = placeKey(moves[index]!.to);
			source[index] = read;
			destination[index] = write;
			if (read >= 0) {
				pendingReads[read] = pendingReads[read]! + 1;
				nextReader[index] = firstReader[read]!;
				firstReader[read] = index;
			}
			if (write >= 0) {
				// A second writer would never become ready, and the cycle breaking would spin.
				if (writerOf[write]! >= 0)
					throw new Error(
						`${ir.name}: two moves write v${moves[index]!.to.value}'s place`,
					);
				writerOf[write] = index;
			}
		}
		const isReady = (index: number) => {
			const place = destination[index]!;
			return place < 0 || pendingReads[place]! - (source[index] === place ? 1 : 0) === 0;
		};
		const ready: Array<number> = [];
		for (let index = 0; index < count; index++) if (isReady(index)) ready.push(index);
		const release = (place: number) => {
			const freed = writerOf[place]!;
			if (freed >= 0 && !done[freed] && isReady(freed)) ready.push(freed);
		};
		let remaining = count;
		let scan = 0;
		while (remaining > 0) {
			const index = ready.pop();
			if (index === undefined) {
				while (done[scan]) scan++;
				const parkedFrom = from[scan]!;
				const parked: Place =
					parkedFrom.rep === DOUBLE
						? { value: parkedFrom.value, at: DOUBLE_BASE + CYCLE_DOUBLE, rep: DOUBLE }
						: { value: parkedFrom.value, at: CYCLE_GENERAL, rep: parkedFrom.rep };
				move(parkedFrom, parked);
				const place = source[scan]!;
				for (
					let reader = firstReader[place]!;
					reader >= 0;
					reader = nextReader[reader]!
				) {
					if (done[reader]) continue;
					from[reader] = parked;
					source[reader] = -1;
				}
				pendingReads[place] = 0;
				release(place);
				continue;
			}
			if (done[index]) continue;
			done[index] = 1;
			remaining--;
			move(from[index]!, moves[index]!.to);
			const place = source[index]!;
			if (place < 0) continue;
			pendingReads[place] = pendingReads[place]! - 1;
			release(place);
		}
		for (const { from: read, to: write } of moves) {
			const readKey = placeKey(read);
			const writeKey = placeKey(write);
			if (readKey >= 0) {
				pendingReads[readKey] = 0;
				firstReader[readKey] = -1;
			}
			if (writeKey >= 0) writerOf[writeKey] = -1;
		}
	};

	/** Moves the arguments of a jump into its target's phis. */
	const jumpMoves = (index: number) => {
		const target = ir.a[index]!;
		const pending: Array<{ from: Place; to: Place }> = [];
		for (let entry = 0; entry < ir.c[index]!; entry++) {
			const phi = ir.blockStart[target]! + entry;
			if (locationOf(phi) === NO_LOCATION) continue;
			const value = ir.operands[ir.b[index]! + entry]!;
			pending.push({
				from: { value, at: locationOf(value), rep: current.rep[value]! },
				to: { value: phi, at: locationOf(phi), rep: current.rep[phi]! },
			});
		}
		parallelMove(pending);
	};

	/**
	 * Services a collection or termination that waits for the next function entry.
	 * SP is the one the entry check passed, so the helper cannot throw a stack
	 * overflow here; what it leaves pending is a termination, which leaves past
	 * every handler, as `Op.Exception` sends it.
	 */
	// Live across a header's poll: a range holding the read position of the header's
	// first operation after its phis. Headers are in position order, so each range
	// finds the ones it covers by binary search.
	const headers: Array<number> = [];
	const headerReads: Array<number> = [];
	for (let block = 0; block < ir.blocks; block++) {
		if (loopHeader[block] !== 1) continue;
		let after = ir.blockStart[block]!;
		while (ir.op[after] === Op.Phi) after++;
		headers.push(block);
		headerReads.push(2 * after);
	}
	const keptByPlan = new Map<Plan, Map<number, Set<number>>>();
	const keptAt = (plan: Plan, block: number): ReadonlySet<number> => {
		let kept = keptByPlan.get(plan);
		if (kept === undefined) {
			kept = new Map();
			for (let value = 0; value < ir.length; value++) {
				const at = plan.location[value]!;
				if (!callerSaved(at)) continue;
				for (
					let range = live.rangeIndex[value]!;
					range < live.rangeIndex[value + 1]!;
					range += 2
				) {
					const from = live.ranges[range]!;
					const to = live.ranges[range + 1]!;
					let low = 0;
					let high = headerReads.length;
					while (low < high) {
						const middle = (low + high) >>> 1;
						if (headerReads[middle]! < from) low = middle + 1;
						else high = middle;
					}
					for (
						let header = low;
						header < headers.length && headerReads[header]! <= to;
						header++
					) {
						const registers = kept.get(headers[header]!) ?? new Set<number>();
						registers.add(at);
						kept.set(headers[header]!, registers);
					}
				}
			}
			keptByPlan.set(plan, kept);
		}
		return kept.get(block) ?? new Set();
	};
	const poll = (block: number) => {
		const kept = keptAt(current, block);
		const slow = asm.label();
		const resume = asm.label();
		asm.emit(
			ldr(TAG, VM, VM_ENTRY_STACK_LIMIT_OFFSET),
			movSp(SCRATCH, SP),
			cmp(SCRATCH, TAG),
		);
		branchTo(Cond.LO, slow);
		asm.bind(resume);
		later(() => {
			asm.bind(slow);
			for (const at of kept) {
				const offset = pollBase + pollSlot.get(at)! * 8;
				if (at >= DOUBLE_BASE) storeDouble(at - DOUBLE_BASE, offset);
				else store(at, offset);
			}
			callHelper(HELPERS.enter, { taker: { poll: block } });
			for (const at of kept) {
				const offset = pollBase + pollSlot.get(at)! * 8;
				if (at >= DOUBLE_BASE) loadDouble(at - DOUBLE_BASE, offset);
				else load(at, offset);
			}
			leaveUnlessEntered();
			asm.b(resume);
		});
	};

	/**
	 * Emits `version`, entered at the top or through the exits that target it. With
	 * `region`, only its blocks: a branch or jump to any other block goes to the
	 * first version's code for it, which `firstLabels` holds.
	 */
	let firstLabels: Array<number> = [];
	const emitVersion = (version: Plan, region?: Uint8Array) => {
		current = version;
		emittedBlocks = region;
		guarded = undefined;
		blockLabels = new Array<number>(ir.blocks);
		for (let block = 0; block < ir.blocks; block++)
			blockLabels[block] =
				region === undefined || region[block] === 1 ? asm.label() : firstLabels[block]!;
		if (version === first) firstLabels = blockLabels;
		const entries = exits
			.filter((exit) => exit.target === version)
			.sort((left, right) => left.after - right.after);
		let entry = 0;
		const nextBlock = (block: number) => {
			let next = block + 1;
			if (region !== undefined) while (next < ir.blocks && region[next] === 0) next++;
			return next < ir.blocks ? next : -1;
		};
		for (let block = nextBlock(-1); block >= 0; block = following) {
			following = nextBlock(block);
			asm.bind(blockLabels[block]!);
			const last = ir.blockStart[block + 1]! - 1;
			handler = ir.op[last] === Op.Check ? blockLabels[ir.c[last]!]! : exceptionExit;
			if (loopHeader[block] === 1) poll(block);
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				while (entry < entries.length && entries[entry]!.after + 1 === index)
					asm.bind(entries[entry++]!.label);
				emitOperation(block, index);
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
	};

	/**
	 * The blocks of the doubles version: those an exit to it lands in, and every
	 * block they reach before one no speculated int32 value is live into.
	 */
	const doublesRegion = (): Uint8Array => {
		const region = scratch.uint8(ir.blocks);
		const stack: Array<number> = [];
		for (const exit of exits) {
			if (exit.target !== doubles) continue;
			const block = analysis.blockOf[exit.after + 1]!;
			if (region[block] === 1) continue;
			region[block] = 1;
			stack.push(block);
		}
		while (stack.length > 0) {
			for (const next of successors(ir, stack.pop()!)) {
				if (region[next] === 1 || live.markedLiveIn[next] === 0) continue;
				region[next] = 1;
				stack.push(next);
			}
		}
		return region;
	};

	/**
	 * A property hit works in argument registers beside x16 and x17: no allocated value
	 * lives in x0-x7, and the miss path's helper call sets them up anew.
	 */
	const CELL = 4;
	const ROW = 5;
	const WORD = 6;
	const LOADED = 7;
	const mayBeString = (value: number) =>
		current.rep[value] === BOXED && (current.types[value]! & Type.string) !== 0;
	/** Values that may be a heap reference, which a store hit can't take without a barrier. */
	const mayBeHeap = (value: number) =>
		current.rep[value] === BOXED &&
		!isConstant(ir.op[value]!) &&
		(current.types[value]! & (Type.string | Type.object | Type.bigint | Type.symbol)) !==
			0;
	/** Branches to `miss` when x<reg> is a heap reference; expects `Value.heapLow` in x16. */
	const requireNotHeap = (reg: Register, miss: number) => {
		asm.emit(cmp(reg, TAG));
		branchTo(Cond.HS, miss);
	};
	const loadHeapLow = () => asm.emit(movz(TAG, Number(Value.heapLow >> 48n), 3));
	/** x<cell> = the cell x<value> references when it has heap type `type`; else branches to `miss`. */
	const requireCell = (cell: Register, value: Register, type: number, miss: number) => {
		loadHeapLow();
		asm.emit(cmp(value, TAG));
		branchTo(Cond.LO, miss);
		asm.emit(
			andImm(cell, value, Value.payload),
			ldrb(TAG, cell, HEAP_TYPE_OFFSET),
			cmpWImm(TAG, type),
		);
		branchTo(Cond.NE, miss);
	};
	/**
	 * Moves x<CELL>, an object with at least one field and its flags in w<TAG>, so that
	 * `OBJECT_COMPACT_FIELDS_OFFSET` from it reaches the first field. A shape with fields
	 * never sits on deferred storage. When they aren't in the cell, that leaves embedded
	 * storage, whose record begins after the prefix, and external storage, which points at
	 * its record there.
	 */
	const fieldBase = () => {
		const stored = asm.label();
		const fields = asm.label();
		asm.emit(tstWImm(TAG, OBJECT_STORAGE_MASK));
		branchTo(Cond.NE, stored);
		asm.bind(fields);
		later(() => {
			const record = asm.label();
			asm.bind(stored);
			asm.emit(addImm(CELL, CELL, OBJECT_STORAGE_OFFSET));
			asm.tbz(TAG, Math.log2(OBJECT_EXTERNAL_STORAGE), record);
			asm.emit(ldr(CELL, CELL, 0));
			asm.bind(record);
			asm.emit(
				ldr(CELL, CELL, STORAGE_FIELDS_OFFSET),
				subImm(CELL, CELL, OBJECT_COMPACT_FIELDS_OFFSET),
			);
			asm.b(fields);
		});
	};
	/**
	 * x<CELL> = the address of the own data field a named access's site caches for the
	 * object in x<object>, less `OBJECT_COMPACT_FIELDS_OFFSET`; otherwise branches to
	 * `miss`. This is the runtime's monomorphic hit, `mal_vm_property_try_load_static`
	 * or `mal_vm_object_try_store_static`; a store also needs an object that is no
	 * prototype. Objects that outgrew their cell keep their fields behind a storage
	 * record, which the out-of-line half follows.
	 */
	const namedField = (
		object: Register,
		stateOffset: number,
		miss: number,
		store: boolean,
	) => {
		requireCell(CELL, object, heapType.object, miss);
		// The state block's base reaches every cache field of the early sites directly.
		let at = stateOffset + SITE_CACHE_OFFSET;
		if (at + CACHE_MODE_OFFSET <= 0xfff) load(ROW, stateSlot);
		else {
			stateAddress(ROW, at);
			at = 0;
		}
		asm.emit(ldrb(TAG, ROW, at + CACHE_MODE_OFFSET), cmpWImm(TAG, CACHE_MODE_SHAPE));
		branchTo(Cond.NE, miss);
		asm.emit(
			ldr(TAG, CELL, OBJECT_SHAPE_OFFSET),
			ldr(WORD, ROW, at + CACHE_SHAPE_OFFSET),
			cmp(TAG, WORD),
		);
		branchTo(Cond.NE, miss);
		asm.emit(ldrh(TAG, CELL, OBJECT_FLAGS_OFFSET));
		if (store) {
			asm.emit(tstWImm(TAG, OBJECT_PROTOTYPE_FLAG));
			branchTo(Cond.NE, miss);
		}
		fieldBase();
		asm.emit(ldrb(TAG, ROW, at + CACHE_SLOT_OFFSET), addLsl(CELL, CELL, TAG, 3));
	};
	/**
	 * The own field that a private name's hint points at, loaded into x<LOADED>. The
	 * hint is a one-based index into the shape's properties that any instance may have
	 * set, so the property there has to carry the name itself. A miss, which leaves for
	 * `miss`, says nothing yet about whether the object has the field.
	 */
	const privateField = (object: Register, key: Register, miss: number) => {
		requireCell(CELL, object, heapType.object, miss);
		asm.emit(
			andImm(ROW, key, Value.payload),
			ldrW(ROW, ROW, SYMBOL_FLAGS_OFFSET),
			lsr(ROW, ROW, SYMBOL_HINT_SHIFT),
			subsWImm(ROW, ROW, 1),
			ldr(WORD, CELL, OBJECT_SHAPE_OFFSET),
			ldrh(TAG, WORD, SHAPE_COUNT_OFFSET),
			cmpW(ROW, TAG),
		);
		branchTo(Cond.HS, miss);
		asm.emit(
			ldr(WORD, WORD, SHAPE_PROPERTIES_OFFSET),
			addLsl(WORD, WORD, ROW, Math.log2(SHAPE_PROPERTY_SIZE)),
			ldr(WORD, WORD, 0),
			cmp(WORD, key),
		);
		branchTo(Cond.NE, miss);
		asm.emit(ldrh(TAG, CELL, OBJECT_FLAGS_OFFSET));
		fieldBase();
		asm.emit(addLsl(CELL, CELL, ROW, 3), ldr(LOADED, CELL, OBJECT_COMPACT_FIELDS_OFFSET));
	};
	/**
	 * A register whose low word holds an element access's key as an array index, when
	 * the key is an int32 in [0, 2^31); otherwise branches to `miss`. `boxed` says
	 * whether the register holds the boxed key, which the miss path passes on.
	 */
	const elementIndex = (key: number, miss: number): { reg: Register; boxed: boolean } => {
		if (ir.op[key] === Op.Number && (int32Of(constantNumber(key)) ?? -1) >= 0) {
			asm.movInt32(2, constantNumber(key));
			return { reg: 2, boxed: false };
		}
		if (current.rep[key] === INT32) {
			const reg = readInt(key, 2);
			if (current.nonNegative[key] !== 1) {
				asm.emit(cmpWImm(reg, 0));
				branchTo(Cond.LT, miss);
			}
			return { reg, boxed: false };
		}
		const reg = readBoxed(key, 2);
		// Bits 31-63 of such a key are the int32 tag followed by a clear sign bit.
		asm.movConstant(TAG, Value.int32Tag >> 31n);
		asm.emit(cmpLsr(TAG, reg, 31));
		branchTo(Cond.NE, miss);
		return { reg, boxed: true };
	};
	/** x2 = the boxed key `elementIndex` read. */
	const boxedKey = ({ reg, boxed }: { reg: Register; boxed: boolean }) => {
		if (!boxed) boxInt32(2, reg);
		else if (reg !== 2) asm.emit(mov(2, reg));
	};
	/**
	 * x<WORD> = the dense elements of the Array in x<object> when they hold a present
	 * element at the index in w<index>, which is loaded into x<LOADED>; otherwise
	 * branches to `miss`. `mal_array_object_dense_has` decides the same way.
	 */
	const denseElement = (index: Register, miss: number) => {
		asm.emit(ldrW(WORD, CELL, ARRAY_DENSE_COUNT_OFFSET), cmpW(WORD, index));
		branchTo(Cond.LS, miss);
		asm.emit(ldr(WORD, CELL, ARRAY_ELEMENTS_OFFSET), cmpImm(WORD, 0));
		branchTo(Cond.EQ, miss);
		asm.emit(ldrIndexed(LOADED, WORD, index));
		asm.movConstant(TAG, Value.hole);
		asm.emit(cmp(LOADED, TAG));
		branchTo(Cond.EQ, miss);
	};

	const mayBeTypedArray = (object: number, key: number) =>
		(current.types[object]! & Type.object) !== 0 &&
		(current.types[key]! & Type.number) !== 0 &&
		ir.op[object] !== Op.Array &&
		ir.op[object] !== Op.Object;

	/**
	 * The active Array record remembers the intrinsic next from acquisition. Re-read
	 * length and elements on each step because the loop can mutate either.
	 */
	const emitIteratorStep = (
		index: number,
		code: number,
		start: number,
		count: number,
	) => {
		const miss = asm.label();
		const exhausted = asm.label();
		const done = asm.label();
		const record = readBoxed(ir.operands[start]!, T0);
		asm.emit(
			andImm(T0, record, Value.payload),
			ldrW(WORD, T0, ITERATOR_RECORD_COUNT_OFFSET),
			cmpWImm(WORD, DEFERRED_ITERATOR_RECORD_SLOTS),
		);
		branchTo(Cond.NE, miss);
		asm.emit(ldr(WORD, T0, CAPTURE_SLOTS_OFFSET + 16));
		asm.movConstant(TAG, ACTIVE_ARRAY_CURSOR);
		asm.emit(cmp(WORD, TAG));
		branchTo(Cond.NE, miss);
		asm.emit(
			ldr(CELL, T0, CAPTURE_SLOTS_OFFSET),
			ldr(T2, T0, CAPTURE_SLOTS_OFFSET + 8),
			andImm(CELL, CELL, Value.payload),
			ldrW(WORD, CELL, ARRAY_LENGTH_OFFSET),
			cmpW(T2, WORD),
		);
		branchTo(Cond.HS, exhausted);
		denseElement(T2, miss);
		// The unsigned index stays in range because it was below a u32 length.
		// Both cursor writes store immediates, so tracing needs no release store.
		asm.emit(addImm(T2, T2, 1), str(T2, T0, CAPTURE_SLOTS_OFFSET + 8));
		resultBoxed(index, LOADED);
		asm.bind(done);
		later(() => {
			asm.bind(exhausted);
			asm.movConstant(WORD, EXHAUSTED_ARRAY_CURSOR);
			asm.emit(str(WORD, T0, CAPTURE_SLOTS_OFFSET + 16));
			asm.movConstant(LOADED, Value.empty);
			resultBoxed(index, LOADED);
			asm.b(done);
			asm.bind(miss);
			callRuntime(index, code, start, count);
			asm.b(done);
		});
	};

	/**
	 * x<ROW> = the buffer of the typed array in x<CELL> when its extent is fixed and its
	 * memory writable and unshared; otherwise branches to `miss`.
	 */
	const requireFixedView = (miss: number) => {
		// The runtime sets this bit only for views whose extent cannot resize.
		asm.emit(ldrb(TAG, CELL, TYPED_ARRAY_FIXED_BOUNDS_OFFSET), cmpWImm(TAG, 0));
		branchTo(Cond.EQ, miss);
		asm.emit(
			ldr(ROW, CELL, TYPED_ARRAY_BUFFER_OFFSET),
			ldr(WORD, ROW, ARRAY_BUFFER_SHARED_MEMORY_OFFSET),
			cmpImm(WORD, 0),
		);
		branchTo(Cond.NE, miss);
	};
	/**
	 * x<WORD> = the current base of a fixed, writable, unshared view, with kind
	 * in w<ROW>. Keep the boxed receiver in its original location for the slow
	 * path. Only leaf instructions may run between checking and using the bytes.
	 */
	const fixedTypedElement = (index: Register, miss: number) => {
		asm.emit(cmpWImm(TAG, heapType.typedArray));
		branchTo(Cond.NE, miss);
		requireFixedView(miss);
		asm.emit(ldrW(TAG, CELL, TYPED_ARRAY_LENGTH_OFFSET), cmpW(index, TAG));
		branchTo(Cond.HS, miss);
		// Detach clears data, including for buffers backed by their own inline bytes.
		asm.emit(ldr(WORD, ROW, ARRAY_BUFFER_DATA_OFFSET), cmpImm(WORD, 0));
		branchTo(Cond.EQ, miss);
		asm.emit(
			ldrW(LOADED, CELL, TYPED_ARRAY_BYTE_OFFSET),
			ldrW(ROW, CELL, TYPED_ARRAY_KIND_OFFSET),
			addUxtw(WORD, WORD, LOADED),
		);
	};

	/**
	 * Evaluates the loop proofs that hold in the loop at `header`, on an edge into it.
	 * A proof's word is the kind of the view it is about, or negative when it failed,
	 * and stays that until the loop is entered again: `LoopChecks` says why nothing the
	 * loop does can end one. A guard only looks, so an access under a failed proof has
	 * nothing to undo.
	 */
	const guardLoop = (header: number) => {
		for (let leader = 0; leader < loopChecks.count; leader++) {
			if (loopChecks.header[leader] !== header) continue;
			const receiver = loopChecks.receiver[leader]!;
			const isSame = (proof: number) =>
				loopChecks.header[proof] === header && loopChecks.receiver[proof] === receiver;
			let earlier = 0;
			while (!isSame(earlier)) earlier++;
			if (earlier < leader) continue;
			const failed = asm.label();
			const done = asm.label();
			requireCell(CELL, readBoxed(receiver, 1), heapType.typedArray, failed);
			requireFixedView(failed);
			asm.emit(ldrW(ROW, CELL, TYPED_ARRAY_KIND_OFFSET));
			for (let proof = leader; proof < loopChecks.count; proof++) {
				if (!isSame(proof)) continue;
				const word = proofBase + proof * 8;
				if (loopChecks.limit[proof]! < 0) store(ROW, word);
				else {
					const unbounded = asm.label();
					asm.movInt32(T0, -1);
					const { reg } = elementIndex(loopChecks.limit[proof]!, unbounded);
					// The sum of two 32-bit words fits the 64-bit comparison.
					asm.emit(
						movW(2, reg),
						addImm(2, 2, loopChecks.extra[proof]!),
						ldrW(LOADED, CELL, TYPED_ARRAY_LENGTH_OFFSET),
						cmp(LOADED, 2),
						csel(T0, ROW, T0, Cond.HS),
					);
					asm.bind(unbounded);
					store(T0, word);
				}
			}
			asm.bind(done);
			later(() => {
				asm.bind(failed);
				asm.movInt32(T0, -1);
				for (let proof = leader; proof < loopChecks.count; proof++)
					if (isSame(proof)) store(T0, proofBase + proof * 8);
				asm.b(done);
			});
		}
	};
	/**
	 * `fixedTypedElement` for the access at `access`, which leaves out what a proof of
	 * its loop holds. A detach can still have taken the memory since the guard, or since
	 * the last access, so the data pointer is loaded and tested here every time.
	 */
	const typedElement = (access: number, index: Register, miss: number) => {
		const proof = loopChecks.proofOf[access]! - 1;
		if (proof < 0) {
			fixedTypedElement(index, miss);
			return;
		}
		const unproven = asm.label();
		const ready = asm.label();
		load(ROW, proofBase + proof * 8);
		branchIfNegative(ROW, unproven);
		if (loopChecks.limit[proof]! < 0) {
			asm.emit(ldrW(TAG, CELL, TYPED_ARRAY_LENGTH_OFFSET), cmpW(index, TAG));
			branchTo(Cond.HS, miss);
		}
		asm.emit(
			ldr(WORD, CELL, TYPED_ARRAY_BUFFER_OFFSET),
			ldrW(LOADED, CELL, TYPED_ARRAY_BYTE_OFFSET),
			ldr(WORD, WORD, ARRAY_BUFFER_DATA_OFFSET),
		);
		branchIfZero(WORD, miss);
		asm.emit(addUxtw(WORD, WORD, LOADED));
		asm.bind(ready);
		later(() => {
			asm.bind(unproven);
			fixedTypedElement(index, miss);
			asm.b(ready);
		});
	};

	const arrayReceiver = (object: Register, notArray: number, miss: number) => {
		loadHeapLow();
		asm.emit(cmp(object, TAG));
		branchTo(Cond.LO, miss);
		asm.emit(andImm(CELL, object, Value.payload), ldrb(TAG, CELL, HEAP_TYPE_OFFSET));
		asm.emit(cmpWImm(TAG, heapType.array));
		branchTo(Cond.NE, notArray);
	};

	const loadVmWord = (to: Register, offset: number) => {
		asm.emit(addImmHigh(to, VM, offset >>> 12), ldr(to, to, offset & 0xfff));
	};
	const checkWatchedMethod = (cache: Register, miss: number) => {
		loadVmWord(
			TAG,
			realms ? RealmVm.watchedMethodsEpoch : VM_WATCHED_METHODS_EPOCH_OFFSET,
		);
		asm.emit(ldrW(LOADED, cache, CACHE_WATCHED_EPOCH_OFFSET), cmp(TAG, LOADED));
		branchTo(Cond.NE, miss);
	};
	const emitCachedArrayMethod = (object: Register, state: number, miss: number) => {
		requireCell(CELL, object, heapType.array, miss);
		stateAddress(ROW, state + SITE_CACHE_OFFSET);
		asm.emit(ldrb(TAG, ROW, CACHE_MODE_OFFSET), cmpWImm(TAG, CACHE_MODE_INHERITED_VALUE));
		branchTo(Cond.NE, miss);
		asm.emit(ldrb(TAG, ROW, CACHE_RECEIVER_TYPE_OFFSET), cmpWImm(TAG, heapType.array));
		branchTo(Cond.NE, miss);
		asm.emit(
			ldr(TAG, CELL, OBJECT_SHAPE_OFFSET),
			ldr(WORD, ROW, CACHE_SHAPE_OFFSET),
			cmp(TAG, WORD),
		);
		branchTo(Cond.NE, miss);
		// Compact and deferred receivers have no public overflow to shadow a row.
		const prototype = asm.label();
		asm.emit(ldrh(TAG, CELL, OBJECT_FLAGS_OFFSET), tstWImm(TAG, OBJECT_STORAGE_MASK));
		asm.bcond(Cond.EQ, prototype);
		asm.movInt32(WORD, OBJECT_STORAGE_MASK);
		asm.emit(andW(TAG, TAG, WORD), cmpW(TAG, WORD));
		branchTo(Cond.NE, miss);
		asm.bind(prototype);
		const watched = asm.label();
		const compare = asm.label();
		asm.emit(
			ldr(WORD, CELL, OBJECT_PROTOTYPE_OFFSET),
			ldrb(TAG, ROW, CACHE_POLY_COUNT_OFFSET),
		);
		asm.cbzW(TAG, watched);
		asm.emit(ldr(TAG, ROW, CACHE_PROTO_OFFSET));
		asm.b(compare);
		asm.bind(watched);
		checkWatchedMethod(ROW, miss);
		asm.emit(ldr(TAG, ROW, CACHE_OBJECT_OFFSET));
		asm.bind(compare);
		asm.emit(cmp(TAG, WORD));
		branchTo(Cond.NE, miss);
		asm.emit(ldr(LOADED, ROW, CACHE_VALUE_OFFSET));
	};
	const emitCachedMathMember = (object: Register, state: number, miss: number) => {
		requireCell(CELL, object, heapType.object, miss);
		stateAddress(ROW, state + SITE_CACHE_OFFSET);
		asm.emit(ldrb(TAG, ROW, CACHE_MODE_OFFSET), cmpWImm(TAG, CACHE_MODE_WATCHED_VALUE));
		branchTo(Cond.NE, miss);
		asm.emit(ldr(WORD, ROW, CACHE_OBJECT_OFFSET), cmp(CELL, WORD));
		branchTo(Cond.NE, miss);
		checkWatchedMethod(ROW, miss);
		asm.emit(ldr(LOADED, ROW, CACHE_VALUE_OFFSET));
	};
	const emitMathMethod = (
		index: number,
		callee: number,
		start: number,
		name: keyof typeof MATH_CALLBACKS,
		miss: number,
	) => {
		// The callee was resolved before argument evaluation. Its identity survives
		// any effects in those arguments, including a replacement of Math itself.
		requireCell(CELL, readBoxed(callee, T1), heapType.nativeFunction, miss);
		asm.address(WORD, MATH_CALLBACKS[name]);
		asm.emit(ldr(TAG, CELL, NATIVE_CALLBACK_OFFSET), cmp(TAG, WORD));
		branchTo(Cond.NE, miss);
		const left = readNumber(ir.operands[start]!, D0, miss, T0);
		if (name === "trunc") asm.emit(frintz(D2, left));
		else {
			const right = readNumber(ir.operands[start + 1]!, D1, miss, T1);
			asm.emit(name === "max" ? fmax(D2, left, right) : fmin(D2, left, right));
		}
		resultDouble(index, D2);
	};
	const emitArrayMutation = (
		index: number,
		receiver: number,
		callee: number,
		argument: number | undefined,
		miss: number,
	) => {
		const push = argument !== undefined;
		const method = readBoxed(callee, T1);
		loadHeapLow();
		asm.emit(cmp(method, TAG));
		branchTo(Cond.LO, miss);
		if (realms) {
			loadVmWord(TAG, RealmVm.intrinsics);
			asm.emit(ldr(TAG, TAG, push ? RealmVm.arrayPush : RealmVm.arrayPop));
		} else loadVmWord(TAG, push ? VM_ARRAY_PUSH_OFFSET : VM_ARRAY_POP_OFFSET);
		asm.emit(cmp(method, TAG));
		branchTo(Cond.NE, miss);
		arrayReceiver(readBoxed(receiver, 2), miss, miss);
		asm.emit(ldrh(ROW, CELL, OBJECT_FLAGS_OFFSET), tstWImm(ROW, OBJECT_PROTOTYPE_FLAG));
		branchTo(Cond.NE, miss);
		asm.emit(ldrW(WORD, CELL, ARRAY_FLAGS_OFFSET));
		const required = ARRAY_LENGTH_WRITABLE_FLAG | (push ? 0 : ARRAY_CONFIGURABLE_FLAG);
		const prohibited = ARRAY_DEOPTED_FLAG | (push ? 0 : ARRAY_SHIFTED_FLAG);
		asm.movInt32(TAG, required | prohibited);
		asm.emit(andW(WORD, WORD, TAG), cmpWImm(WORD, required));
		branchTo(Cond.NE, miss);
		asm.emit(
			ldrW(T2, CELL, ARRAY_LENGTH_OFFSET),
			ldrW(WORD, CELL, ARRAY_DENSE_COUNT_OFFSET),
		);
		asm.emit(cmpW(T2, WORD));
		branchTo(Cond.NE, miss);
		if (push) {
			// Appending sets a missing index. Only the protected intrinsic chain
			// excludes an inherited setter or a non-writable indexed property.
			asm.emit(tstWImm(ROW, OBJECT_EXTENSIBLE_FLAG));
			branchTo(Cond.EQ, miss);
			asm.movInt32(TAG, OBJECT_STORAGE_MASK);
			asm.emit(andW(ROW, ROW, TAG));
			asm.movInt32(TAG, OBJECT_EXTERNAL_STORAGE);
			asm.emit(cmpW(ROW, TAG));
			branchTo(Cond.EQ, miss);
			loadVmWord(
				TAG,
				realms ? RealmVm.arrayElementsEpoch : VM_ARRAY_ELEMENTS_EPOCH_OFFSET,
			);
			asm.emit(cmpImm(TAG, SEMANTIC_EPOCH_INITIAL));
			branchTo(Cond.NE, miss);
			if (realms) {
				loadVmWord(TAG, RealmVm.intrinsics);
				asm.emit(ldr(TAG, TAG, RealmVm.arrayPrototype));
			} else loadVmWord(TAG, VM_ARRAY_PROTOTYPE_OFFSET);
			asm.emit(andImm(TAG, TAG, Value.payload), ldr(ROW, CELL, OBJECT_PROTOTYPE_OFFSET));
			asm.emit(cmp(TAG, ROW));
			branchTo(Cond.NE, miss);
			asm.emit(ldrW(WORD, CELL, ARRAY_CAPACITY_OFFSET), cmpW(T2, WORD));
			branchTo(Cond.HS, miss);
			asm.emit(addsWImm(ROW, T2, 1));
			branchTo(Cond.MI, miss);
			const value = readBoxed(argument, T0);
			if (mayBeHeap(argument)) {
				loadHeapLow();
				requireNotHeap(value, miss);
			}
			asm.emit(ldr(WORD, CELL, ARRAY_ELEMENTS_OFFSET), strIndexed(value, WORD, T2));
			asm.emit(
				strW(ROW, CELL, ARRAY_DENSE_COUNT_OFFSET),
				strW(ROW, CELL, ARRAY_LENGTH_OFFSET),
			);
			boxInt32(LOADED, ROW);
		} else {
			asm.emit(subsWImm(T2, T2, 1));
			branchTo(Cond.LO, miss);
			asm.emit(ldr(WORD, CELL, ARRAY_ELEMENTS_OFFSET), ldrIndexed(LOADED, WORD, T2));
			asm.movConstant(ROW, Value.hole);
			asm.emit(cmp(LOADED, ROW));
			branchTo(Cond.EQ, miss);
			loadHeapLow();
			requireNotHeap(LOADED, miss);
			// Removing a present own primitive tail neither consults its prototype
			// nor needs the collector's deletion barrier.
			asm.emit(strIndexed(ROW, WORD, T2));
			asm.emit(
				strW(T2, CELL, ARRAY_DENSE_COUNT_OFFSET),
				strW(T2, CELL, ARRAY_LENGTH_OFFSET),
			);
		}
		resultBoxed(index, LOADED);
	};

	const loadTypedElement = (
		access: number,
		key: Register,
		miss: number,
		done: number,
	) => {
		typedElement(access, key, miss);
		const intResult = asm.label();
		const uint32 = asm.label();
		const floats = [
			[TypedArrayKind.float64, 8],
			[TypedArrayKind.float32, 4],
		] as Array<readonly [number, 2 | 4 | 8]>;
		if (!baseline) floats.push([TypedArrayKind.float16, 2]);
		const integerLoads = [
			[TypedArrayKind.uint8, "u8"],
			[TypedArrayKind.int32, "i32"],
			[TypedArrayKind.int8, "i8"],
			[TypedArrayKind.int16, "i16"],
			[TypedArrayKind.uint16, "u16"],
		] as const;
		const integerLabels = integerLoads.map(() => asm.label());
		const floatLabels = floats.map(() => asm.label());
		const kindIs = (kind: number, label: number) => {
			asm.emit(cmpWImm(ROW, kind));
			asm.bcond(Cond.EQ, label);
		};
		kindIs(TypedArrayKind.uint8, integerLabels[0]!);
		kindIs(TypedArrayKind.int32, integerLabels[1]!);
		kindIs(TypedArrayKind.float64, floatLabels[0]!);
		kindIs(TypedArrayKind.clamped, integerLabels[0]!);
		kindIs(TypedArrayKind.uint32, uint32);
		for (let n = 2; n < integerLoads.length; n++)
			kindIs(integerLoads[n]![0], integerLabels[n]!);
		for (let n = 1; n < floats.length; n++) kindIs(floats[n]![0], floatLabels[n]!);
		asm.b(miss);
		for (let n = 0; n < integerLoads.length; n++) {
			asm.bind(integerLabels[n]!);
			asm.emit(ldrIntIndexed(LOADED, WORD, key, integerLoads[n]![1]));
			asm.b(intResult);
		}
		asm.bind(uint32);
		asm.emit(ldrIntIndexed(LOADED, WORD, key, "i32"));
		asm.tbz(LOADED, 31, intResult);
		// This half of uint32 cannot be represented by an int32 tag.
		asm.emit(ucvtfW(D0, LOADED), fmovToX(LOADED, D0));
		commitGeneral(access, LOADED);
		asm.b(done);
		asm.bind(intResult);
		boxInt32(LOADED, LOADED);
		commitGeneral(access, LOADED);
		asm.b(done);
		for (let n = 0; n < floats.length; n++) {
			asm.bind(floatLabels[n]!);
			const bytes = floats[n]![1];
			asm.emit(ldrFloatIndexed(D0, WORD, key, bytes));
			if (bytes === 2) asm.emit(fcvtDFromH(D0, D0));
			if (bytes === 4) asm.emit(fcvtDFromS(D0, D0));
			resultDouble(access, D0);
			asm.b(done);
		}
	};

	const storeTypedElement = (
		access: number,
		value: number,
		key: Register,
		miss: number,
		done: number,
	) => {
		typedElement(access, key, miss);
		const clamped = asm.label();
		const float64 = asm.label();
		const float32 = asm.label();
		const float16 = baseline ? undefined : asm.label();
		asm.emit(cmpWImm(ROW, TypedArrayKind.uint32));
		const integer = asm.label();
		asm.bcond(Cond.LS, integer);
		asm.emit(cmpWImm(ROW, TypedArrayKind.float64));
		asm.bcond(Cond.EQ, float64);
		asm.emit(cmpWImm(ROW, TypedArrayKind.float32));
		asm.bcond(Cond.EQ, float32);
		if (float16 !== undefined) {
			asm.emit(cmpWImm(ROW, TypedArrayKind.float16));
			asm.bcond(Cond.EQ, float16);
		}
		asm.b(miss);
		asm.bind(integer);
		asm.emit(cmpWImm(ROW, TypedArrayKind.clamped));
		asm.bcond(Cond.EQ, clamped);
		const converted = toInt32(value, LOADED, miss);
		const byte = asm.label();
		const half = asm.label();
		asm.emit(cmpWImm(ROW, TypedArrayKind.clamped));
		asm.bcond(Cond.LO, byte);
		asm.emit(cmpWImm(ROW, TypedArrayKind.int32));
		asm.bcond(Cond.LO, half);
		asm.emit(strIntIndexed(converted, WORD, key, 4));
		asm.b(done);
		asm.bind(half);
		asm.emit(strIntIndexed(converted, WORD, key, 2));
		asm.b(done);
		asm.bind(byte);
		asm.emit(strIntIndexed(converted, WORD, key, 1));
		asm.b(done);
		asm.bind(clamped);
		const number = readNumber(value, D3, miss, LOADED);
		asm.emit(
			fcvtnuW(LOADED, number),
			cmpWImm(LOADED, 255),
			movz(TAG, 255, 0),
			csel(LOADED, LOADED, TAG, Cond.LS),
			strIntIndexed(LOADED, WORD, key, 1),
		);
		asm.b(done);
		asm.bind(float64);
		asm.emit(strFloatIndexed(readNumber(value, D3, miss, LOADED), WORD, key, 8));
		asm.b(done);
		asm.bind(float32);
		asm.emit(fcvtSFromD(D3, readNumber(value, D3, miss, LOADED)));
		asm.emit(strFloatIndexed(D3, WORD, key, 4));
		asm.b(done);
		if (float16 !== undefined) {
			asm.bind(float16);
			asm.emit(fcvtHFromD(D3, readNumber(value, D3, miss, LOADED)));
			asm.emit(strFloatIndexed(D3, WORD, key, 2));
			asm.b(done);
		}
	};

	/** `object[key]`: Array and typed-array elements inline, anything else through the pack. */
	const emitElementRead = (index: number, a: number, b: number) => {
		const object = readBoxed(a, 1);
		const miss = asm.label();
		const done = asm.label();
		if (vectorReads.has(a)) {
			const materialized = asm.label();
			asm.movConstant(TAG, Value.undefined);
			asm.emit(cmp(object, TAG));
			branchTo(Cond.NE, materialized);
			load(CELL, argsSlot);
			const base = ir.op[a] === Op.Rest ? ir.a[a]! : 0;
			asm.emit(ldr(LOADED, CELL, (base + constantNumber(b)) * 8));
			commitGeneral(index, LOADED);
			asm.b(done);
			asm.bind(materialized);
		}
		const key = elementIndex(b, miss);
		const typed = mayBeTypedArray(a, b) ? asm.label() : miss;
		arrayReceiver(object, typed, miss);
		denseElement(key.reg, miss);
		commitGeneral(index, LOADED);
		asm.bind(done);
		later(() => {
			if (typed !== miss) {
				asm.bind(typed);
				loadTypedElement(index, key.reg, miss, done);
			}
			asm.bind(miss);
			if (object !== 1) asm.emit(mov(1, object));
			boxedKey(key);
			stateAddress(3, sites.state.get(index)!);
			callHelper(HELPERS.getElement);
			resultBoxed(index, 0);
			checkException();
			asm.b(done);
		});
	};

	/** What the types of the version being emitted say about an operand. */
	const versionFacts: EffectFacts = {
		// A speculated int32 value is one, or its operation has left this version.
		isPrimitive: (value) =>
			current.int32[value] === 1 || (current.types[value]! & ~PRIMITIVE) === 0,
		mayBeString: (value) => (current.types[value]! & Type.string) !== 0,
	};
	const emitOperation = (block: number, index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		site = index;
		// Nothing reads the value, or its readers compute it where they need it.
		if (
			locationOf(index) === NO_LOCATION &&
			(effectsOf(ir, index, versionFacts) & OBSERVABLE) === 0
		)
			return;
		const helperResult = () => {
			resultBoxed(index, 0);
			checkException();
		};
		switch (op) {
			case Op.Phi:
			case Op.Number:
			case Op.Boolean:
			case Op.Undefined:
			case Op.Null:
				return;
			case Op.Param: {
				if (takes !== undefined) {
					takeParameter(index, takes.parameters[a]!);
					return;
				}
				const missing = asm.label();
				const to = defGeneral(index);
				load(T1, argsSlot);
				load(TAG, argcSlot);
				asm.movConstant(to, Value.undefined);
				asm.emit(cmpWImm(TAG, a));
				asm.bcond(Cond.LE, missing);
				asm.emit(ldr(to, T1, a * 8));
				asm.bind(missing);
				commitGeneral(index, to);
				return;
			}
			case Op.Add:
			case Op.Sub:
			case Op.Mul:
			case Op.Div:
			case Op.Mod:
				emitArithmetic(index);
				return;
			case Op.Pow:
				emitPow(index);
				return;
			case Op.BitAnd:
			case Op.BitOr:
			case Op.BitXor:
			case Op.ShiftLeft:
			case Op.ShiftRight:
			case Op.ShiftRightUnsigned:
			case Op.BitNot:
				emitBitwise(index);
				return;
			case Op.TypeOf: {
				const from = readBoxed(a, 1);
				if (from !== 1) asm.emit(mov(1, from));
				callHelper(HELPERS.typeof);
				resultBoxed(index, 0);
				return;
			}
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
				if (body.fused[index] === 0) emitComparison(index);
				return;
			case Op.Neg:
				emitNegate(index);
				return;
			case Op.Not: {
				const truthy = asm.label();
				const falsy = asm.label();
				const done = asm.label();
				const to = defGeneral(index);
				truthiness(a, truthy, falsy);
				asm.bind(truthy);
				asm.movConstant(to, Value.false);
				asm.b(done);
				asm.bind(falsy);
				asm.movConstant(to, Value.true);
				asm.bind(done);
				commitGeneral(index, to);
				return;
			}
			case Op.ToNumber:
				emitToNumber(index);
				return;
			case Op.MathCall:
				emitMathCall(index);
				return;
			case Op.Call: {
				const signature = calledSignature(ir, index);
				if (signature !== undefined) {
					const callee = inputs.callee(a);
					beginExit(callee);
					passArguments(signature, b, c);
					asm.emit(mov(0, VM));
					asm.movConstant(1, Value.undefined);
					asm.movConstant(5, 0n);
					if (furtherFields(ir, index) > 0) asm.emit(movSp(ENTRY_VECTOR, SP));
					asm.bl(callee);
					endExit(callee);
					takeResult(index, signature);
					return;
				}
				const inRegisters = passesInRegisters(c) && furtherFields(ir, index) === 0;
				if (!inRegisters) storeArguments(b, c);
				const callee = inputs.callee(a);
				beginExit(callee);
				asm.emit(mov(0, VM));
				asm.movConstant(1, Value.undefined);
				if (inRegisters) passRegisters(b, c);
				else {
					asm.emit(movSp(2, SP));
					asm.movInt32(3, c);
					asm.movConstant(4, Value.undefined);
					asm.movConstant(7, 0n);
				}
				asm.movConstant(5, 0n);
				asm.movConstant(6, Value.undefined);
				asm.bl(callee);
				endExit(callee);
				helperResult();
				return;
			}
			case Op.CallValue: {
				storeArguments(b, c);
				const callee = readBoxed(a, 1);
				if (callee !== 1) asm.emit(mov(1, callee));
				asm.emit(movSp(2, SP));
				asm.movInt32(3, c);
				callHelper(HELPERS.call);
				helperResult();
				return;
			}
			case Op.Captures:
				// Closures that capture nothing get no vector.
				if (inputs.layout.length === 0) {
					commitGeneral(index, ZR);
					return;
				}
				asm.movInt32(1, inputs.layout.length);
				callHelper(HELPERS.captures);
				helperResult();
				return;
			case Op.Closure: {
				const vector = readBoxed(b, 2);
				if (vector !== 2) asm.emit(mov(2, vector));
				asm.address(1, inputs.definition(a));
				callHelper(HELPERS.closure);
				helperResult();
				return;
			}
			case Op.CaptureRead: {
				const vector = inputs.slots.get(ir.bindings[a]!);
				if (vector === undefined)
					throw new Error(`${ir.name}: no capture slot for ${ir.bindings[a]}`);
				const to = defGeneral(index);
				load(T1, envSlot);
				asm.emit(ldr(to, T1, CAPTURE_SLOTS_OFFSET + vector * 8));
				commitGeneral(index, to);
				return;
			}
			case Op.CaptureStore: {
				// A binding no live closure reads has no slot, and its stores vanish.
				const vector = inputs.layout.indexOf(ir.bindings[a]!);
				if (vector < 0) return;
				const captures = ir.c[index]!;
				const item = readBoxed(b, T2);
				const owner = readBoxed(captures, T1);
				const slow = asm.label();
				const done = asm.label();
				storeCapture(owner, item, vector, slow);
				asm.bind(done);
				later(() => {
					asm.bind(slow);
					slowCaptureStore(captures, b, vector, false);
					asm.b(done);
				});
				return;
			}
			case Op.ConstantRead:
				throw new Error(
					`${ir.name}: constant read v${index} reached code generation unresolved`,
				);
			case Op.Array:
				storeArguments(b, c);
				asm.emit(movSp(1, SP));
				asm.movInt32(2, c);
				callHelper(HELPERS.array);
				helperResult();
				return;
			case Op.Destructure: {
				const iterable = readBoxed(a, 1);
				if (iterable !== 1) asm.emit(mov(1, iterable));
				frameAddress(2, regionBase + regions.get(index)!);
				asm.movInt32(3, c);
				if (b !== 0) asm.movInt32(4, b);
				callHelper(b === 0 ? HELPERS.destructure : HELPERS.destructureSkipping);
				checkException();
				return;
			}
			case Op.Element: {
				const to = defGeneral(index);
				load(
					to,
					ir.op[a] === Op.Call ? (b - 1) * 8 : regionBase + regions.get(a)! + b * 8,
				);
				resultBoxed(index, to);
				return;
			}
			case Op.Invocation: {
				const to = defGeneral(index);
				load(to, invocationSlot + a * 8);
				commitGeneral(index, to);
				return;
			}
			case Op.This: {
				const to = defGeneral(index);
				load(to, thisSlot);
				commitGeneral(index, to);
				return;
			}
			case Op.String: {
				const offset = sites.offsets.get(index)!;
				const key = sites.state.get(index)!;
				const slow = asm.label();
				const done = asm.label();
				const to = defGeneral(index);
				if (key <= DIRECT_OFFSET) {
					load(T1, stateSlot);
					asm.emit(ldr(to, T1, key));
				} else {
					stateAddress(T1, key);
					asm.emit(ldr(to, T1, 0));
				}
				asm.emit(cmpImm(to, 0));
				branchTo(Cond.EQ, slow);
				commitGeneral(index, to);
				asm.bind(done);
				shared.string.sites++;
				later(() => {
					asm.bind(slow);
					if (isShared(shared.string)) {
						asm.movInt32(1, (offset - sites.strings.offset) / NAME_SIZE);
						callShared(shared.string);
					} else {
						siteAddress(1, offset);
						stateAddress(2, key);
						callHelper(HELPERS.string);
					}
					resultBoxed(index, 0);
					asm.b(done);
				});
				return;
			}
			case Op.ToString:
				emitStringConversion(index, a, false);
				return;
			case Op.IsEmpty: {
				const from = readBoxed(a, T0);
				const to = defGeneral(index);
				asm.movConstant(TAG, Value.empty);
				asm.emit(cmp(from, TAG), cset(SCRATCH, Cond.EQ));
				// true is one below false.
				asm.movConstant(to, Value.false);
				asm.emit(sub(to, to, SCRATCH));
				commitGeneral(index, to);
				return;
			}
			case Op.IsNullish: {
				const from = readBoxed(a, T0);
				const to = defGeneral(index);
				// undefined is one above null, so the difference is at most one, unsigned,
				// for exactly those two.
				asm.movConstant(TAG, Value.null);
				asm.emit(sub(TAG, from, TAG), cmpImm(TAG, 1), cset(SCRATCH, Cond.LS));
				asm.movConstant(to, Value.false);
				asm.emit(sub(to, to, SCRATCH));
				commitGeneral(index, to);
				return;
			}
			case Op.ModuleRead: {
				const to = defGeneral(index);
				asm.address(T0, inputs.calleeRow(a));
				asm.emit(
					ldrW(T0, T0, DefinitionField.function),
					ldr(T1, VM, VM_COMPILED_STATE_OFFSET),
					ldur(T1, T1, STATE_MODULE_CELLS_OFFSET),
					ldrIndexed(T1, T1, T0),
				);
				const offset = (c < 0 ? ~c : c) * 8;
				if (offset <= DIRECT_OFFSET) asm.emit(ldr(to, T1, offset));
				else {
					asm.movInt32(TAG, offset >>> 3);
					asm.emit(ldrIndexed(to, T1, TAG));
				}
				asm.movConstant(TAG, Value.empty);
				asm.emit(cmp(to, TAG));
				if (c < 0) {
					asm.movConstant(TAG, Value.undefined);
					asm.emit(csel(to, TAG, to, Cond.EQ));
					resultBoxed(index, to);
					return;
				}
				if (handler !== exceptionExit && ir.op[index + 1] !== Op.Check)
					throw new Error(`${ir.name}: v${index} may throw inside its block`);
				const empty = asm.label();
				branchTo(Cond.EQ, empty);
				resultBoxed(index, to);
				// An empty cell always throws, so this never comes back.
				later(() => {
					asm.bind(empty);
					asm.address(1, inputs.calleeRow(a));
					siteAddress(2, sites.offsets.get(index)!);
					asm.movInt32(3, c);
					callHelper(HELPERS.moduleRead);
					leaveWithException(handler);
				});
				return;
			}
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				storeArguments(b, c);
				asm.address(1, inputs.calleeRow(a));
				asm.emit(movSp(2, SP));
				asm.movInt32(3, op - Op.ModuleRead);
				callHelper(HELPERS.moduleBinding);
				helperResult();
				return;
			case Op.Runtime: {
				const name = RUNTIME[a]!.name;
				if (vectorReads.has(index)) {
					const actual = readBoxed(ir.operands[b]!, T0);
					const materialized = asm.label();
					const done = asm.label();
					asm.movConstant(TAG, Value.undefined);
					asm.emit(cmp(actual, TAG));
					branchTo(Cond.NE, materialized);
					commitGeneral(index, TAG);
					asm.bind(done);
					later(() => {
						asm.bind(materialized);
						callRuntime(index, a, b, c);
						asm.b(done);
					});
					return;
				}
				if (name === "templatePart") {
					emitStringConversion(index, ir.operands[b]!, true);
					return;
				}
				if (name === "toNumeric" || name === "numericUpdate") {
					const unit = ir.operands[b + 1]!;
					const delta = ir.op[unit] === Op.Number ? constantNumber(unit) : 0;
					if (name === "toNumeric" || delta === 1 || delta === -1) {
						const miss = asm.label();
						const done = asm.label();
						const input = readBoxed(ir.operands[b]!, T0);
						if (name === "toNumeric") {
							requireNumber(input, miss);
							resultBoxed(index, input);
						} else {
							requireInt32(input, miss);
							asm.emit(
								delta === 1 ? addsWImm(LOADED, input, 1) : subsWImm(LOADED, input, 1),
							);
							branchTo(Cond.VS, miss);
							boxInt32(LOADED, LOADED);
							resultBoxed(index, LOADED);
						}
						asm.bind(done);
						later(() => {
							asm.bind(miss);
							callRuntime(index, a, b, c);
							asm.b(done);
						});
						return;
					}
				}
				if (name === "loadPrivate" && takesGuard(index)) {
					const miss = asm.label();
					const done = asm.label();
					const object = readBoxed(ir.operands[b]!, T0);
					privateField(object, readBoxed(ir.operands[b + 1]!, T1), miss);
					resultBoxed(index, LOADED);
					asm.bind(done);
					later(() => {
						asm.bind(miss);
						callRuntime(index, a, b, c);
						asm.b(done);
					});
					return;
				}
				// Skipping an active array cursor differs from a step only in the runtime call.
				if (name === "iteratorStep" || name === "iteratorSkip") {
					emitIteratorStep(index, a, b, c);
					return;
				}
				const read = name === "rawContext" || name === "readContext";
				const write = name === "initializeContext" || name === "assignContext";
				const slotValue = ir.operands[b + 1]!;
				const slot =
					(read || write) && ir.op[slotValue] === Op.Number
						? constantNumber(slotValue)
						: -1;
				const offset = CAPTURE_SLOTS_OFFSET + slot * 8;
				if (slot < 0 || offset > DIRECT_OFFSET) {
					callRuntime(index, a, b, c);
					return;
				}
				const context = ir.operands[b]!;
				const owner = readBoxed(context, T1);
				asm.emit(andImm(T1, owner, Value.payload));
				const tdz = name === "readContext" || name === "assignContext";
				const miss = tdz ? asm.label() : -1;
				const done = asm.label();
				if (read || tdz) asm.emit(ldr(LOADED, T1, offset));
				if (tdz) {
					asm.movConstant(TAG, Value.empty);
					asm.emit(cmp(LOADED, TAG));
					branchTo(Cond.EQ, miss);
				}
				if (write) {
					const value = ir.operands[b + 2]!;
					const item = readBoxed(value, T2);
					const slow = asm.label();
					const stored = asm.label();
					storeCapture(T1, item, slot, slow);
					asm.bind(stored);
					later(() => {
						asm.bind(slow);
						slowCaptureStore(context, value, slot, true);
						asm.b(stored);
					});
					if (locationOf(index) !== NO_LOCATION) {
						asm.movConstant(LOADED, Value.undefined);
						resultBoxed(index, LOADED);
					}
				} else resultBoxed(index, LOADED);
				asm.bind(done);
				if (tdz) {
					shared.uninitialized.sites++;
					// An empty slot always throws, so this never comes back.
					later(() => {
						asm.bind(miss);
						const name = readBoxed(ir.operands[b + c - 1]!, 1);
						if (name !== 1) asm.emit(mov(1, name));
						if (isShared(shared.uninitialized)) callShared(shared.uninitialized);
						else {
							callHelper(HELPERS.throwUninitialized);
							leaveWithException(handler);
						}
					});
				}
				return;
			}
			case Op.Rest: {
				const limit = vectorReads.get(index);
				const allocate = () => {
					const counted = asm.label();
					load(1, argsSlot);
					load(2, argcSlot);
					asm.movInt32(TAG, a);
					asm.emit(subsW(2, 2, TAG));
					asm.bcond(Cond.GT, counted);
					asm.emit(movW(2, ZR));
					asm.bind(counted);
					asm.movInt32(TAG, a * 8);
					asm.emit(add(1, 1, TAG));
					callHelper(HELPERS.array);
					helperResult();
				};
				if (limit === undefined) allocate();
				else {
					const materialize = asm.label();
					const done = asm.label();
					load(TAG, argcSlot);
					asm.emit(cmpWImm(TAG, limit));
					branchTo(Cond.LT, materialize);
					asm.movConstant(LOADED, Value.undefined);
					commitGeneral(index, LOADED);
					asm.bind(done);
					later(() => {
						asm.bind(materialize);
						allocate();
						asm.b(done);
					});
				}
				return;
			}
			case Op.FunctionValue:
				asm.address(1, inputs.calleeRow(a));
				callHelper(HELPERS.functionValue);
				resultBoxed(index, 0);
				return;
			case Op.Global: {
				const state = sites.state.get(index)!;
				if (realms || b === GlobalRead.typeof) {
					siteAddress(1, sites.offsets.get(index)!);
					stateAddress(2, state);
					callHelper(b === GlobalRead.typeof ? HELPERS.globalTypeof : HELPERS.global);
					helperResult();
					return;
				}
				const miss = asm.label();
				const done = asm.label();
				stateAddress(ROW, state);
				asm.emit(ldr(LOADED, ROW, SITE_CONSTANT_OFFSET));
				asm.emit(cmpImm(LOADED, 0));
				branchTo(Cond.EQ, miss);
				resultBoxed(index, LOADED);
				asm.bind(done);
				later(() => {
					asm.bind(miss);
					siteAddress(1, sites.offsets.get(index)!);
					stateAddress(2, state);
					callHelper(HELPERS.global);
					helperResult();
					asm.b(done);
				});
				return;
			}
			case Op.SetGlobal: {
				const value = readBoxed(c, 3);
				if (value !== 3) asm.emit(mov(3, value));
				siteAddress(1, sites.offsets.get(index)!);
				stateAddress(2, sites.state.get(index)!);
				callHelper(
					b === GlobalWrite.sloppy ? HELPERS.setGlobalSloppy : HELPERS.setGlobal,
				);
				checkException();
				return;
			}
			case Op.GetNamed: {
				const siteOffset = sites.offsets.get(index)!;
				const stateOffset = sites.state.get(index)!;
				const object = readBoxed(a, 1);
				const miss = asm.label();
				const done = asm.label();
				const name = ir.names[b]!;
				if (vectorReads.has(a)) {
					const materialized = asm.label();
					asm.movConstant(TAG, Value.undefined);
					asm.emit(cmp(object, TAG));
					branchTo(Cond.NE, materialized);
					load(LOADED, argcSlot);
					boxInt32(LOADED, LOADED);
					resultBoxed(index, LOADED);
					asm.b(done);
					asm.bind(materialized);
				}
				const arrayMethod = name === "push" || name === "pop";
				const mathMember = ir.op[a] === Op.Global && ir.names[ir.a[a]!] === "Math";
				const specialized = arrayMethod || mathMember || name === "length";
				const emitOwnSlot = (fallback: number) => {
					namedField(object, stateOffset, fallback, false);
					const to = defGeneral(index);
					asm.emit(ldr(to, CELL, OBJECT_COMPACT_FIELDS_OFFSET));
					resultBoxed(index, to);
				};
				if (arrayMethod) {
					emitCachedArrayMethod(object, stateOffset, miss);
					resultBoxed(index, LOADED);
				} else if (mathMember) {
					emitCachedMathMember(object, stateOffset, miss);
					resultBoxed(index, LOADED);
				} else if (name === "length") {
					// A string's length is its own property, which no prototype can shadow.
					const measured = asm.label();
					if (mayBeString(a)) {
						const array = asm.label();
						asm.emit(asr(TAG, object, 48), cmnImm(TAG, -STRING_CLASS));
						asm.bcond(Cond.NE, array);
						asm.emit(
							andImm(CELL, object, Value.payload),
							ldrW(LOADED, CELL, STRING_LENGTH_OFFSET),
						);
						asm.b(measured);
						asm.bind(array);
					}
					requireCell(CELL, object, heapType.array, miss);
					asm.emit(ldrW(LOADED, CELL, ARRAY_LENGTH_OFFSET));
					asm.bind(measured);
					asm.emit(cmpWImm(LOADED, 0));
					branchTo(Cond.MI, miss);
					boxInt32(LOADED, LOADED);
					resultBoxed(index, LOADED);
				} else emitOwnSlot(miss);
				asm.bind(done);
				shared.named.sites++;
				later(() => {
					asm.bind(miss);
					if (specialized) {
						const fallback = asm.label();
						emitOwnSlot(fallback);
						asm.b(done);
						asm.bind(fallback);
					}
					if (object !== 1) asm.emit(mov(1, object));
					if (isShared(shared.named)) {
						const row = siteOffset / NAME_SIZE;
						if (row * SITE_SIZE !== stateOffset)
							throw new Error(`${ir.name}: v${index} has no site at its name's row`);
						asm.movInt32(2, row);
						callShared(shared.named);
						resultBoxed(index, 0);
					} else {
						siteAddress(2, siteOffset);
						stateAddress(3, stateOffset);
						callHelper(HELPERS.getNamed);
						helperResult();
					}
					asm.b(done);
				});
				return;
			}
			case Op.SetNamed:
			case Op.SetNamedSloppy: {
				const siteOffset = sites.offsets.get(index)!;
				const stateOffset = sites.state.get(index)!;
				const object = readBoxed(a, 1);
				const value = readBoxed(c, 3);
				const miss = asm.label();
				const done = asm.label();
				namedField(object, stateOffset, miss, true);
				asm.emit(ldr(WORD, CELL, OBJECT_COMPACT_FIELDS_OFFSET));
				loadHeapLow();
				requireNotHeap(WORD, miss);
				if (mayBeHeap(c)) requireNotHeap(value, miss);
				asm.emit(str(value, CELL, OBJECT_COMPACT_FIELDS_OFFSET));
				asm.bind(done);
				later(() => {
					asm.bind(miss);
					if (object !== 1) asm.emit(mov(1, object));
					asm.emit(mov(4, value));
					siteAddress(2, siteOffset);
					stateAddress(3, stateOffset);
					callHelper(op === Op.SetNamed ? HELPERS.setNamed : HELPERS.setNamedSloppy);
					checkException();
					asm.b(done);
				});
				return;
			}
			case Op.GetElement:
				emitElementRead(index, a, b);
				return;
			case Op.CodeUnit: {
				const object = readBoxed(a, 1);
				const to = defGeneral(index);
				const minusOne = asm.label();
				const indirect = asm.label();
				const twoByte = asm.label();
				const loaded = asm.label();
				const done = asm.label();
				asm.emit(asr(TAG, object, 48), cmnImm(TAG, -STRING_CLASS));
				branchTo(Cond.NE, minusOne);
				// A boxed int32's low word is the int32, so the bounds check and the
				// indexed load take either form.
				const unboxed = current.rep[b] === INT32;
				const key = unboxed ? readInt(b, 2) : readBoxed(b, 2);
				if (!unboxed) requireInt32(key, minusOne);
				asm.emit(
					andImm(3, object, Value.payload),
					ldrW(4, 3, STRING_LENGTH_OFFSET),
					cmpW(key, 4),
				);
				branchTo(Cond.HS, minusOne);
				// A flat string reads its unit in place; slices and ropes walk to theirs
				// in the pack.
				asm.emit(
					ldr(4, 3, STRING_FLAGS_OFFSET),
					lsr(5, 4, STRING_STORAGE_SHIFT),
					tstWImm(5, STRING_INDIRECT_STORAGE),
				);
				branchTo(Cond.NE, indirect);
				asm.emit(
					andWLowBits(5, 5, 3),
					cmpWImm(5, STRING_INLINE_STORAGE),
					addImm(6, 3, STRING_UNITS_OFFSET),
					ldr(7, 3, STRING_UNITS_OFFSET),
					csel(6, 6, 7, Cond.EQ),
				);
				asm.tbz(4, STRING_LATIN1_BIT, twoByte);
				asm.emit(ldrIntIndexed(0, 6, key, "u8"));
				asm.b(loaded);
				asm.bind(twoByte);
				asm.emit(ldrIntIndexed(0, 6, key, "u16"));
				asm.bind(loaded);
				boxInt32(to, 0);
				asm.bind(done);
				commitGeneral(index, to);
				later(() => {
					asm.bind(indirect);
					if (object !== 1) asm.emit(mov(1, object));
					if (unboxed) boxInt32(2, key);
					else if (key !== 2) asm.emit(mov(2, key));
					callHelper(HELPERS.codeUnit);
					boxInt32(to, 0);
					asm.b(done);
					asm.bind(minusOne);
					asm.movConstant(to, Value.int32Tag | 0xffff_ffffn);
					asm.b(done);
				});
				return;
			}
			case Op.UnitElement: {
				const read = asm.label();
				const done = asm.label();
				const unit = readUnit(c, T1);
				branchIfNegative(unit, read);
				asm.emit(movW(1, unit));
				callHelper(HELPERS.cachedCodeUnit);
				branchIfZero(0, read);
				resultBoxed(index, 0);
				asm.bind(done);
				later(() => {
					asm.bind(read);
					emitElementRead(index, a, b);
					asm.b(done);
				});
				return;
			}
			case Op.PropertyKey: {
				const object = readBoxed(a, 1);
				const miss = asm.label();
				const done = asm.label();
				const key = elementIndex(b, miss);
				// RequireObjectCoercible: null and undefined are the two words from null up.
				asm.movConstant(TAG, Value.null);
				asm.emit(sub(WORD, object, TAG), cmpImm(WORD, 1));
				branchTo(Cond.LS, miss);
				const to = defGeneral(index);
				if (!key.boxed) boxInt32(to, key.reg);
				else if (to !== key.reg) asm.emit(mov(to, key.reg));
				commitGeneral(index, to);
				asm.bind(done);
				later(() => {
					asm.bind(miss);
					if (object !== 1) asm.emit(mov(1, object));
					boxedKey(key);
					callHelper(HELPERS.propertyKey);
					helperResult();
					asm.b(done);
				});
				return;
			}
			case Op.SetElement:
			case Op.SetElementSloppy: {
				const object = readBoxed(a, 1);
				const miss = asm.label();
				const done = asm.label();
				const key = elementIndex(b, miss);
				const typed = mayBeTypedArray(a, b) ? asm.label() : miss;
				arrayReceiver(object, typed, miss);
				denseElement(key.reg, miss);
				const value = readBoxed(c, 3);
				asm.emit(ldrW(TAG, CELL, ARRAY_FLAGS_OFFSET), tstWImm(TAG, ARRAY_WRITABLE_FLAG));
				branchTo(Cond.EQ, miss);
				loadHeapLow();
				requireNotHeap(LOADED, miss);
				if (mayBeHeap(c)) requireNotHeap(value, miss);
				asm.emit(strIndexed(value, WORD, key.reg));
				asm.bind(done);
				later(() => {
					if (typed !== miss) {
						asm.bind(typed);
						storeTypedElement(index, c, key.reg, miss, done);
					}
					asm.bind(miss);
					if (object !== 1) asm.emit(mov(1, object));
					boxedKey(key);
					const from = readBoxed(c, 3);
					if (from !== 3) asm.emit(mov(3, from));
					callHelper(
						op === Op.SetElement ? HELPERS.setElement : HELPERS.setElementSloppy,
					);
					checkException();
					asm.b(done);
				});
				return;
			}
			case Op.Object:
				storeArguments(b, c);
				siteAddress(1, sites.offsets.get(index)!);
				stateAddress(2, sites.state.get(index)!);
				asm.emit(movSp(3, SP));
				asm.movInt32(4, c);
				callHelper(HELPERS.object);
				helperResult();
				return;
			case Op.CallMethod: {
				const receiver = ir.operands[b]!;
				const emitCall = () => {
					storeArguments(b + 1, c - 1);
					const calleeReg = readBoxed(a, 1);
					if (calleeReg !== 1) asm.emit(mov(1, calleeReg));
					const receiverReg = readBoxed(receiver, 2);
					if (receiverReg !== 2) asm.emit(mov(2, receiverReg));
					asm.emit(movSp(3, SP));
					asm.movInt32(4, c - 1);
					callHelper(HELPERS.callMethod);
					helperResult();
				};
				const name = ir.op[a] === Op.GetNamed ? ir.names[ir.b[a]!] : undefined;
				const array = (name === "push" && c === 2) || (name === "pop" && c === 1);
				const math =
					ir.op[receiver] === Op.Global &&
					ir.names[ir.a[receiver]!] === "Math" &&
					((name === "trunc" && c === 2) ||
						((name === "max" || name === "min") && c === 3));
				if (array || math) {
					const miss = asm.label();
					const done = asm.label();
					if (math) emitMathMethod(index, a, b + 1, name, miss);
					else
						emitArrayMutation(
							index,
							receiver,
							a,
							c === 2 ? ir.operands[b + 1]! : undefined,
							miss,
						);
					asm.bind(done);
					later(() => {
						asm.bind(miss);
						emitCall();
						asm.b(done);
					});
				} else emitCall();
				return;
			}
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				emitGuardedCall(index);
				return;
			case Op.Return: {
				if (ir.generator) {
					const value = readBoxed(a, 2);
					if (value !== 2) asm.emit(mov(2, value));
					load(1, invocationSlot + 16);
					callHelper(HELPERS.generatorComplete);
				} else {
					if (c > 0) {
						load(CELL, argsSlot);
						for (let entry = 0; entry < c; entry++)
							asm.emit(str(readBoxed(ir.operands[b + entry]!, T0), CELL, entry * 8));
					}
					if (returnsDouble) {
						if (!isNumber(a)) throw new Error(`${ir.name}: v${index} returns no Number`);
						const value = readDouble(a, D0);
						if (value !== D0) asm.emit(fmovD(D0, value));
					} else {
						const value = readBoxed(a, 0);
						if (value !== 0) asm.emit(mov(0, value));
					}
				}
				if (leavePoll >= 0) {
					asm.emit(ldr(TAG, VM, VM_ENTRY_STACK_LIMIT_OFFSET), cmnImm(TAG, 1));
					branchTo(Cond.EQ, leavePoll);
				}
				epilogue();
				return;
			}
			case Op.Jump:
				if (loopChecks.count > 0 && !dominates(analysis.dominators, a, block))
					guardLoop(a);
				jumpMoves(index);
				if (a !== following) asm.b(blockLabels[a]!);
				return;
			case Op.Branch: {
				const truthy = blockLabels[b]!;
				const falsy = blockLabels[c]!;
				site = a;
				if (body.fused[a] === 1)
					emitComparison(a, {
						truthy,
						falsy,
						next: following >= 0 ? blockLabels[following] : undefined,
					});
				else truthiness(a, truthy, falsy);
				return;
			}
			case Op.Check:
				if (b !== following) asm.b(blockLabels[b]!);
				return;
			case Op.Throw: {
				const value = readBoxed(a, 1);
				if (value !== 1) asm.emit(mov(1, value));
				callHelper(HELPERS.throw);
				leaveWithException(exceptionExit);
				return;
			}
			case Op.Resuming: {
				const to = defGeneral(index);
				load(T0, invocationSlot + 16);
				asm.emit(cmpImm(T0, 0));
				booleanFromFlags(to, Cond.NE);
				commitGeneral(index, to);
				return;
			}
			case Op.Resume:
				load(1, invocationSlot + 16);
				frameAddress(2, regionBase + regions.get(index)!);
				asm.movInt32(3, a);
				callHelper(HELPERS.resume);
				boxInt32(0, 0);
				resultBoxed(index, 0);
				return;
			case Op.Restore:
				load(T0, regionBase + regions.get(a)! + b * 8);
				resultBoxed(index, T0);
				return;
			case Op.ResumeMode:
				load(0, argcSlot);
				boxInt32(0, 0);
				resultBoxed(index, 0);
				return;
			case Op.Resumed: {
				if (a !== 0) {
					load(T0, invocationSlot);
					resultBoxed(index, T0);
					return;
				}
				// A resumption passes its mode as the argument count and the sent value
				// as new.target.
				const thrown = asm.label();
				load(T0, argcSlot);
				asm.emit(cmpWImm(T0, 1));
				branchTo(Cond.EQ, thrown);
				load(T0, invocationSlot);
				resultBoxed(index, T0);
				later(() => {
					asm.bind(thrown);
					load(1, invocationSlot);
					callHelper(HELPERS.throw);
					leaveWithException(handler);
				});
				return;
			}
			case Op.Suspend: {
				for (let entry = 0; entry < c; entry++)
					store(readBoxed(ir.operands[b + entry]!, T0), (AwaitWord.operands + entry) * 8);
				load(T0, thisSlot);
				store(T0, AwaitWord.this * 8);
				const owner = ir.generator && (a & 3) !== Suspension.start;
				load(T0, invocationSlot + (owner ? 16 : 8));
				store(T0, AwaitWord.callee * 8);
				load(T0, envSlot);
				store(T0, AwaitWord.captures * 8);
				asm.movInt32(T0, positionRow(inputs.positions, ir.position[index]!) + 1);
				store(T0, AwaitWord.position * 8);
				asm.emit(movSp(1, SP));
				asm.movInt32(2, c);
				asm.movInt32(3, a);
				asm.movInt32(4, capacity);
				asm.address(5, inputs.row);
				callHelper(HELPERS.await);
				epilogue();
				return;
			}
			case Op.Exception:
				callHelper(HELPERS.catch);
				answer("terminated");
				testException();
				branchTo(Cond.EQ, exceptionExit);
				resultBoxed(index, 0);
				return;
			default:
				throw new Error(`${ir.name}: no code for operation ${op} at v${index}`);
		}
	};

	// Prologue: frame record, then SP lowered in probed steps so no guard page is
	// skipped, then the record the runtime's stack walk reads. A frame too large for
	// the stack throws before it has one, so its overflow names no frame of its own.
	asm.emit(stpPre(FP, LR, SP, -16), movSp(FP, SP));
	if (frameSize > UNCHECKED_FRAME) {
		// No callee-saved register is in use yet, so overflowing returns through the
		// frame record alone. 0 as the limit leaves the check to the guard page.
		const fits = asm.label();
		asm.emit(ldr(TAG, 0, VM_STACK_LIMIT_OFFSET), addImmHigh(TAG, TAG, frameSize >>> 12));
		if ((frameSize & 0xfff) !== 0) asm.emit(addImm(TAG, TAG, frameSize & 0xfff));
		asm.emit(movSp(T0, SP), cmp(T0, TAG));
		asm.bcond(Cond.HS, fits);
		beginExit(HELPERS.stackOverflow, { taker: "entry" });
		asm.bl(HELPERS.stackOverflow);
		endExit(HELPERS.stackOverflow);
		answer("leave");
		asm.movConstant(0, Value.undefined);
		asm.emit(movSp(SP, FP), ldpPost(FP, LR, SP, 16), RET);
		asm.bind(fits);
	}
	for (let remaining = frameSize; remaining > 0;) {
		const step = Math.min(remaining, PROBE_STEP);
		if (step === PROBE_STEP) asm.emit(subImmHigh(SP, SP, 1));
		else asm.emit(subImm(SP, SP, step));
		remaining -= step;
		if (frameSize > PROBE_STEP) asm.emit(str(ZR, SP, 0));
	}
	// Before the entry check, whose stack overflow captures a trace through this frame.
	asm.address(TAG, FRAMES_SYMBOL);
	asm.emit(stp(TAG, FP, FP, FrameRecord.descriptor));
	asm.address(TAG, inputs.row);
	asm.emit(ldrW(TAG, TAG, DefinitionField.function));
	if (stateful) {
		asm.emit(ldr(T0, 0, VM_COMPILED_STATE_OFFSET), ldrIndexed(T0, T0, TAG));
		store(T0, stateSlot);
	}
	if (inputs.reported !== inputs.row) {
		asm.address(TAG, inputs.reported);
		asm.emit(ldrW(TAG, TAG, DefinitionField.function));
	}
	if (ir.name === ENTRY_LAUNCHER) asm.movInt32(TAG, HIDDEN_FRAME);
	const entryRow = positionRow(inputs.positions, ir.entry) + 1;
	if (entryRow === 0) asm.emit(stpW(TAG, ZR, FP, FrameRecord.function));
	else {
		asm.movInt32(SCRATCH, entryRow);
		asm.emit(stpW(TAG, SCRATCH, FP, FrameRecord.function));
	}
	savedGeneral.forEach((reg, entry) => store(reg, saveBase + entry * 8));
	savedDouble.forEach((reg, entry) =>
		storeDouble(reg, saveBase + (savedGeneral.length + entry) * 8),
	);
	asm.emit(mov(VM, 0));
	// A module body reads no arguments, unless top-level await makes it resumable.
	if (ir.kind !== "module" || resumable) {
		if (takesVector) {
			buildVector();
			store(2, argsSlot);
			store(3, argcSlot);
		} else if (ir.signature === undefined) {
			if (parameters.length > 0) loadParameters();
		} else {
			if (returnedFields(ir) > 0) store(ENTRY_VECTOR, argsSlot);
			if (!inRegisters) spillParameters(store, storeDouble);
		}
		store(5, envSlot);
		if (resumable || ir.op.includes(Op.This)) store(1, thisSlot);
		if (resumable || invocation) {
			store(4, invocationSlot);
			store(6, invocationSlot + 8);
		}
		if (resumable) store(7, invocationSlot + 16);
	}
	if (options.preciseRoots) {
		asm.emit(ldr(TAG, VM, VM_ROOT_FRAME_HEAD_OFFSET));
		store(TAG, rootBase + RootFrame.prev);
		frameAddress(TAG, rootBase + RootFrame.descriptorOffset);
		store(TAG, rootBase + RootFrame.descriptor);
		frameAddress(TAG, rootBase + RootFrame.values);
		store(TAG, rootBase + RootFrame.slots);
		store(ZR, rootBase + RootFrame.inactive);
		store(ZR, rootBase + RootFrame.inactiveTail);
		store(ZR, rootBase + RootFrame.inactiveCount);
	}
	// What the entry check's call clobbers is in the frame, or put there around it.
	const entered = asm.label();
	const enterLimit = asm.label();
	asm.emit(ldr(TAG, VM, VM_ENTRY_STACK_LIMIT_OFFSET), movSp(T0, SP), cmp(T0, TAG));
	branchTo(Cond.LO, enterLimit);
	asm.bind(entered);

	// The doubles version's own exits target the generic one, so it is emitted first.
	emitVersion(first);
	if (doubles && exits.some((exit) => exit.target === doubles))
		emitVersion(doubles, doublesRegion());
	if (generic && exits.some((exit) => exit.target === generic)) emitVersion(generic);

	asm.bind(enterLimit);
	if (inRegisters) spillParameters(store, storeDouble);
	// The caller of a private entry keeps what it passes alive; the runtime does not.
	callHelper(HELPERS.enter, {
		taker: "entry",
		...(ir.signature === undefined && { words: parameters.map(slot) }),
	});
	leaveUnlessEntered();
	if (inRegisters) spillParameters(load, loadDouble);
	asm.b(entered);

	// Only what it returns is live, and the helper roots that.
	if (leavePoll >= 0) {
		asm.bind(leavePoll);
		if (returnsDouble) {
			storeDouble(D0, slot(0));
			asm.movConstant(0, Value.undefined);
		}
		asm.emit(mov(1, 0), mov(0, VM));
		const further = returnedFields(ir);
		if (further > 0) {
			load(2, argsSlot);
			asm.movInt32(3, further);
		}
		const leave = further > 0 ? HELPERS.leaveFields : HELPERS.leave;
		beginExit(leave, { taker: "end" });
		asm.bl(leave);
		endExit(leave);
		if (returnsDouble) loadDouble(D0, slot(0));
		epilogue();
	}

	emitSharedBodies();
	// A pending exception returns undefined; the caller's own check propagates it.
	asm.bind(exceptionExit);
	if (ir.generator) {
		load(1, invocationSlot + 16);
		asm.movConstant(2, Value.undefined);
		callHelper(HELPERS.generatorComplete, { taker: "end", words: [enterStateSlot] });
	} else asm.movConstant(0, Value.undefined);
	epilogue();

	const { code, relocations } = asm.finish();
	const table = positionTableBytes(inputs.positions);
	const text = new Uint8Array(code.length + table.length);
	text.set(code);
	text.set(table, code.length);
	return {
		code: text,
		codeSize: code.length,
		positionCount: inputs.positions.offsets.length,
		relocations,
		frameSize,
		sites: sites.bytes,
		siteCount: sites.siteCount,
		keyCount: sites.keyCount,
	};

	/** Returns, which leaves a pending exception to the caller's own test. */
	function epilogue(): void {
		if (unanswered !== undefined) answer("return");
		asm.emit(stur(ZR, FP, FrameRecord.descriptor));
		savedGeneral.forEach((reg, entry) => load(reg, saveBase + entry * 8));
		savedDouble.forEach((reg, entry) =>
			loadDouble(reg, saveBase + (savedGeneral.length + entry) * 8),
		);
		asm.emit(movSp(SP, FP), ldpPost(FP, LR, SP, 16), RET);
	}
}

/** A position table as `MalPocPosition` rows. */
export function positionTableBytes(table: PositionTable): Uint8Array {
	const bytes = new Uint8Array(table.rows.length * 4);
	const view = new DataView(bytes.buffer);
	table.rows.forEach((value, index) => view.setInt32(index * 4, value, true));
	return bytes;
}

/**
 * The multiplier and shift that turn signed 64-bit division by `divisor` (at least
 * 2) into SMULH, an add when the multiplier is negative as a signed word, an
 * arithmetic shift and a correction toward zero: Hacker's Delight's signed magic
 * numbers, exact for every int64 dividend.
 */
function divisionMagic(divisor: bigint): { multiplier: bigint; shift: number } {
	const two63 = 1n << 63n;
	const anc = two63 - 1n - (two63 % divisor);
	let p = 63;
	let q1 = two63 / anc;
	let r1 = two63 - q1 * anc;
	let q2 = two63 / divisor;
	let r2 = two63 - q2 * divisor;
	let delta: bigint;
	do {
		p++;
		q1 *= 2n;
		r1 *= 2n;
		if (r1 >= anc) {
			q1++;
			r1 -= anc;
		}
		q2 *= 2n;
		r2 *= 2n;
		if (r2 >= divisor) {
			q2++;
			r2 -= divisor;
		}
		delta = divisor - r2;
	} while (q1 < delta || (q1 === delta && r1 === 0n));
	return { multiplier: BigInt.asUintN(64, q2 + 1n), shift: p - 64 };
}
