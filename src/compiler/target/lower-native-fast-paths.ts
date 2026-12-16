import type {
	FfiScalarEntry,
	FfiScalarValue,
	FfiViewArray,
} from "../../build-config-values.ts";
import { coreNumericTypedArrayKind } from "../core/core-heap-brands.ts";
import { ARRAY_INITIALIZATION_LIMITS } from "../shared/array-initialization.ts";
import { DATA_VIEW_ACCESSOR_TYPES } from "../shared/builtin-registry.ts";
import type { CompilerNumericTypedArrayKind } from "../shared/compiler-instruction.ts";
import {
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_NULLISH,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_TOP,
	compilerBuiltinInputKindsAreValid,
} from "../shared/compiler-value-kinds.ts";
import {
	instructionInputIntegerRange,
	instructionInputIsInt32,
	instructionInputKind,
} from "../shared/instruction-facts.ts";
import type { InstructionFacts } from "../shared/instruction-facts.ts";
import { stringConstantEquals } from "../shared/string-constant.ts";
import { bytecodeLoopInstructions } from "./bytecode-loops.ts";
import { selectNativeStringTransform } from "./lower-native-string-transforms.ts";
import type { NativeStringTransformPlan } from "./lower-native-string-transforms.ts";
import { selectNativeArrayInitializations } from "./native-array-initialization.ts";
import type { NativeArrayInitialization } from "./native-array-initialization.ts";
import {
	analyzeNativeBodyFacts,
	bytecodeDominates,
	bytecodePredecessors,
	functionEntryChain,
	registerLiveAt,
	singleWriters,
} from "./native-body-facts.ts";
import type { NativeBodyFacts } from "./native-body-facts.ts";
import { selectNativeMapEntries } from "./native-map-entry-plan.ts";
import type { NativeMapEntryPlan } from "./native-map-entry-plan.ts";
import { selectNativeObjectEnumerationSnapshots } from "./native-object-enumeration-snapshot.ts";
import type { NativeObjectEnumerationSnapshotPlan } from "./native-object-enumeration-snapshot.ts";
import { nativeRecordGraphIsPrivate } from "./native-record-columns.ts";
import { analyzeRecordIteration } from "./native-record-iteration.ts";
import type { NativeRecordIterationGraph } from "./native-record-iteration.ts";
import {
	nativeGuardedMathArity,
	NUMBER_PREDICATES,
	nativeMathNumberArity,
} from "./native-scalar-operators.ts";
import { selectNativeSpanContinuations } from "./native-span-continuation.ts";
import type { NativeSpanContinuation } from "./native-span-continuation.ts";
import { createNativeStringLiteralQuery } from "./native-string-literals.ts";
import { nativePlanKeepsOrdinaryLowering, nativeRecordCallIps } from "./program-image.ts";
import type {
	NativeDirectEntryPlan,
	NativeFunctionPlan,
	NativeInstructionPlan,
	VmRegisterRepresentation,
} from "./program-image.ts";
import {
	decodeVmValueOperand,
	vmExceptionHandlerTargets,
	vmInstructionReadRegisters,
	vmInstructionUsesRegister,
	vmInstructionWriteRegisters,
} from "./runtime-image.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
	DecodedVmValueOperand,
} from "./runtime-image.ts";

type StaticPropertyLoad = Extract<
	BytecodeInstruction,
	{ opcode: "LOAD_PROPERTY_STATIC" }
>;

export type NativePropertyProjectionOperand =
	| { readonly kind: "load"; readonly index: number }
	| { readonly kind: "step"; readonly index: number }
	| { readonly kind: "register"; readonly register: number };

export interface NativePropertyProjectionStep {
	readonly ip: number;
	readonly left: NativePropertyProjectionOperand;
	readonly right: NativePropertyProjectionOperand;
}

export interface NativePropertyProjectionPlan {
	readonly id: number;
	readonly object: number;
	readonly loads: ReadonlyArray<{ readonly ip: number; readonly icIndex: number }>;
	readonly steps: ReadonlyArray<NativePropertyProjectionStep>;
	readonly boxedRegisters: ReadonlyArray<number>;
	readonly skippedIps: ReadonlyArray<number>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly fallback: "original-instructions";
	readonly terminalStore?: {
		readonly ip: number;
	};
}

type StaticPropertyStore = Extract<
	BytecodeInstruction,
	{ opcode: "STORE_PROPERTY_STATIC" }
>;

export interface NativePropertyNumericUpdatePlan {
	readonly id: number;
	readonly loadIp: number;
	readonly storeIp: number;
	readonly operationIp: number;
	readonly constantIp?: number;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly materializations: ReadonlyArray<{
		readonly ip: number;
		readonly register: number;
		readonly value: "old" | "new";
	}>;
	readonly fallback: "original-instructions";
	readonly operation:
		| { readonly kind: "unary"; readonly operator: "increment" | "decrement" }
		| {
				readonly kind: "binary";
				readonly operator: string;
				readonly propertyIsLeft: boolean;
				readonly right:
					| { readonly kind: "literal"; readonly value: number }
					| { readonly kind: "register"; readonly register: number };
		  };
}

export interface NativePropertyNumericUpdateAction {
	readonly plan: NativePropertyNumericUpdatePlan;
	readonly role: "load" | "constant" | "skip";
	readonly load: StaticPropertyLoad;
	readonly store: StaticPropertyStore;
}

export type NativePropertyProjectionAction =
	| {
			readonly role: "load";
			readonly plan: NativePropertyProjectionPlan;
			readonly index: number;
	  }
	| {
			readonly role: "step";
			readonly plan: NativePropertyProjectionPlan;
			readonly index: number;
	  }
	| { readonly role: "store"; readonly plan: NativePropertyProjectionPlan }
	| { readonly role: "skip"; readonly plan: NativePropertyProjectionPlan };

/** A decline resumes the retained instructions and cannot reuse this admission. */
export interface NativePropertyReadRegionPlan {
	readonly id: number;
	readonly object: number;
	readonly endIp: number;
	readonly loads: ReadonlyArray<{
		readonly ip: number;
		readonly icIndex: number;
	}>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly continuation: "remaining-instructions";
}

export interface NativePropertyReadRegionAction {
	readonly plan: NativePropertyReadRegionPlan;
	readonly index: number;
}

/**
 * One receiver admission covers every number field access of an acyclic,
 * single-entry region. A decline runs the original instructions; an admission
 * computes in locals, writes the stored fields back, and continues at `exitIp`.
 */
export interface NativeNumberRecordRegionPlan {
	readonly id: number;
	readonly object: number;
	readonly exitIp: number;
	/** A stored field's proving row is a store row, which also proves it writable. */
	readonly fields: ReadonlyArray<{
		readonly stringIndex: number;
		readonly icIndex: number;
		readonly stored: boolean;
	}>;
	/** Registers the region can read before writing them, admitted as numbers or Booleans. */
	readonly inputs: ReadonlyArray<number>;
	/** Region results read after the exit. */
	readonly outputs: ReadonlyArray<number>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly fallback: "original-instructions";
}

interface NativeNumericLoopRegionBase {
	/** The loop header; control reaches it from outside only through `entryIp`'s jump. */
	readonly id: number;
	readonly entryIp: number;
	/** Registers an iteration can read before writing them. */
	readonly inputs: ReadonlyArray<number>;
	/** Written inputs, restored from the iteration's start when a guard sends it back to the header. */
	readonly carried: ReadonlyArray<number>;
	/**
	 * Written boxed registers that are not inputs but that the original loop may read
	 * after an exit or a restart. Each keeps the value it entered with until the region
	 * writes it, so the entry need not admit that value, and an exit or restart
	 * materializes it only once the region has written it.
	 */
	readonly kept?: ReadonlyArray<number>;
	readonly exits: ReadonlyArray<{
		readonly targetIp: number;
		/** Written registers read after this exit. */
		readonly outputs: ReadonlyArray<number>;
	}>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	/** Member moves the region skips, which `numericLoopElidedView` presents as jumps. */
	readonly elided?: ReadonlyArray<number>;
	readonly fallback: "original-instructions";
	/**
	 * One access site per binding the region holds as a Number. It writes each binding it
	 * stores back at every exit, the iteration's starting value when a guard restarts it.
	 */
	readonly slotSites?: ReadonlyArray<number>;
	/**
	 * Static property loads of objects the loop never replaces, and slot reads of a bound
	 * function it never replaces. The entry performs each once into its register, a
	 * property load through a cache row that runs no code, declining on a miss: nothing
	 * inside runs JavaScript or stores a named property, and nothing changes a bound
	 * function's slots, so every iteration would read the same value.
	 */
	readonly invariantLoads?: ReadonlyArray<number>;
	/**
	 * Inlined calls' callee checks and bound function checks of an invariant callee,
	 * which the entry performs once. The branches a failed check takes are not members.
	 */
	readonly calleeGuards?: ReadonlyArray<number>;
	/**
	 * Guarded Math calls of an invariant callee. The entry checks once that the callee
	 * is the builtin, which nothing inside can replace, and the region performs each as
	 * the known call `numericLoopBuiltinCallView` presents.
	 */
	readonly builtinCalls?: ReadonlyArray<number>;
}

/** A counted loop's index, which the header compares with a bound and each iteration steps once. */
export interface NativeNumericLoopCounter {
	readonly index: number;
	readonly bound: number;
	/** The view whose length the header loads into `bound` on every iteration. */
	readonly boundObject?: number;
	/** The header comparison, whose operands may each be `index` or `bound` plus a constant. */
	readonly comparison: number;
	/** The loop continues while `index` compares to `bound + limitOffset` as the comparison does. */
	readonly limitOffset: number;
	readonly stride: number;
}

export type NativeNumericLoopRegionPlan = NativeNumericLoopRegionBase &
	(
		| { readonly kind: "integer" }
		| {
				/** One invariant receiver whose own Number fields the entry admits. */
				readonly kind: "number-record";
				readonly storeIp: number;
		  }
		| {
				/** A for-of over an Array whose deferred cursor the header steps. */
				readonly kind: "array-iteration";
				readonly initializeIp: number;
				readonly iterator: number;
				readonly records?: ReadonlyArray<number>;
				readonly recordGraph?: NativeRecordIterationGraph;
				readonly privateColumns?: true;
				/**
				 * Alternative allocations that set the columns' runtime privacy flag.
				 * Generic calls compare their callee and receiver with the realm's own;
				 * certified calls set it directly. Absent when every producer is exact.
				 */
				readonly columnsProducers?: ReadonlyArray<number>;
		  }
		| {
				readonly kind: "fixed-numeric";
				/** Absent when every view access is a read that checks its own key. */
				readonly counter?: NativeNumericLoopCounter;
				/** Every access stays in an admitted int32 prefix and every store preserves it. */
				readonly int32PrefixLength?: number;
				/** Registers holding an Array view's object element, used only to read its fields. */
				readonly records?: ReadonlyArray<number>;
				readonly views: ReadonlyArray<{
					readonly object: number;
					readonly writable: boolean;
					readonly minOffset: number;
					readonly maxOffset: number;
					/** Read through keys unrelated to the index, each checked against the view's length. */
					readonly checked?: true;
					/** A primitive string read through a world-licensed `charCodeAt`. */
					readonly text?: true;
					/**
					 * A DataView, accessed through its intrinsic accessors at bytes `byteScale`
					 * times the index plus an offset, with `minOffset` and `maxOffset` bounding
					 * every byte an access covers.
					 */
					readonly byteScale?: number;
					/** The typed array kind a C library call receives this view's storage as. */
					readonly lend?: FfiViewArray;
					/** Only C library calls use the view, so no index bounds its length. */
					readonly lentOnly?: true;
					/**
					 * The typed array kind every construction of the view names through a
					 * global constructor. Mutable primordials leave it a prediction, which a
					 * body specialized for it checks at entry.
					 */
					readonly expectedKind?: CompilerNumericTypedArrayKind;
				}>;
				/** The DataView accessor calls the region performs on its byte views. */
				readonly dataViewCalls?: ReadonlyArray<NativeDataViewCall>;
				/** Calls of C library scalar entries, which receive the admitted views. */
				readonly foreignCalls?: ReadonlyArray<number>;
		  }
	);

export type NativeDataViewAccessorType = (typeof DATA_VIEW_ACCESSOR_TYPES)[number];

/** An accessor call of `DataView.prototype` at `ip`. */
export interface NativeDataViewCall {
	readonly ip: number;
	readonly set: boolean;
	readonly type: NativeDataViewAccessorType;
}

export const DATA_VIEW_ELEMENT_SIZES: Readonly<
	Record<NativeDataViewAccessorType, number>
> = {
	Int8: 1,
	Uint8: 1,
	Int16: 2,
	Uint16: 2,
	Int32: 4,
	Uint32: 4,
	Float32: 4,
	Float64: 8,
};

/** The accessor a `DataView.prototype` method name selects, if compiled code performs it inline. */
export function nativeDataViewAccessor(
	method: string,
): Omit<NativeDataViewCall, "ip"> | undefined {
	const kind = method.slice(0, 3);
	const type = DATA_VIEW_ACCESSOR_TYPES.find(
		(candidate) => method.slice(3) === candidate,
	);
	return (kind === "get" || kind === "set") && type !== undefined
		? { set: kind === "set", type }
		: undefined;
}

export interface NativePropertyReadPairPlan {
	/** The second name when the first read supplies a constructor prototype. */
	readonly prototypeMember?: number;
	readonly id: number;
	readonly object: number;
	readonly loads: ReadonlyArray<{ readonly ip: number; readonly icIndex: number }>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly fallback: "original-instructions";
}

export interface NativePropertyReadPairAction {
	readonly plan: NativePropertyReadPairPlan;
	readonly role: "first" | "second";
}

export interface NativeArrayPresencePlan {
	readonly membershipIp: number;
	readonly loadIp: number;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly fallback: "original-instructions";
}

export interface NativeArrayPairDestructurePlan {
	readonly regionIndex: number;
	readonly initializeIp: number;
	readonly firstStepIp: number;
	readonly secondStepIp: number;
	readonly closeIp: number;
	readonly continuationIp: number;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly fallback: "original-iterator-protocol";
}

export interface NativeLiteralPropertyDefinitionPlan {
	readonly instructionIp: number;
	readonly stringIndex: number;
}

export interface NativeMathCallPlan {
	readonly instructionIp: number;
	readonly operation: string;
	readonly arity: 1 | 2;
}

export const NATIVE_NUMBER_PREDICATE_MODES = [
	"boxed",
	"non-number",
	"integer",
	"number",
] as const;

export interface NativeNumberPredicatePlan {
	readonly instructionIp: number;
	readonly mode: (typeof NATIVE_NUMBER_PREDICATE_MODES)[number];
}

export interface NativeFastPathPlans {
	readonly literalPropertyDefinitions: ReadonlyArray<NativeLiteralPropertyDefinitionPlan>;
	readonly mathCalls: ReadonlyArray<NativeMathCallPlan>;
	readonly numberPredicates: ReadonlyArray<NativeNumberPredicatePlan>;
	readonly stringTransforms: ReadonlyArray<NativeStringTransformPlan>;
	readonly arrayInitializations: ReadonlyArray<NativeArrayInitialization>;
	readonly mapEntries: ReadonlyArray<NativeMapEntryPlan>;
	readonly objectEnumerationSnapshots: ReadonlyArray<NativeObjectEnumerationSnapshotPlan>;
	readonly spanContinuations: ReadonlyArray<NativeSpanContinuation>;
	readonly propertyNumericUpdates: ReadonlyArray<NativePropertyNumericUpdatePlan>;
	readonly propertyProjections: ReadonlyArray<NativePropertyProjectionPlan>;
	readonly propertyReadRegions: ReadonlyArray<NativePropertyReadRegionPlan>;
	readonly propertyReadPairs: ReadonlyArray<NativePropertyReadPairPlan>;
	readonly numberRecordRegions: ReadonlyArray<NativeNumberRecordRegionPlan>;
	readonly numericLoopRegions: ReadonlyArray<NativeNumericLoopRegionPlan>;
	readonly pairedArrayLoops: ReadonlyArray<NativePairedArrayLoopPlan>;
	readonly arrayPresence: ReadonlyArray<NativeArrayPresencePlan>;
	readonly arrayPairDestructure: ReadonlyArray<NativeArrayPairDestructurePlan>;
	readonly constructorInitialization?: NativeConstructorInitializationPlan;
	readonly privateFieldReserve?: NativePrivateFieldReservePlan;
}

export interface NativeFastPathLowering extends NativeFastPathPlans {
	readonly propertyNumericUpdateActions: ReadonlyMap<
		number,
		NativePropertyNumericUpdateAction
	>;
	readonly propertyProjectionActions: ReadonlyMap<number, NativePropertyProjectionAction>;
	readonly propertyReadRegionActions: ReadonlyMap<number, NativePropertyReadRegionAction>;
	readonly propertyReadPairActions: ReadonlyMap<number, NativePropertyReadPairAction>;
	readonly pairedArrayLoopActions: ReadonlyMap<number, NativePairedArrayLoopAction>;
	readonly constructorInitializationActions: ReadonlyMap<
		number,
		NativeConstructorInitializationAction
	>;
}

export interface NativeIndexedLoopElement {
	readonly lengthLoadIp: number;
	readonly elementLoadIp: number;
	readonly object: number;
	readonly key: number;
	readonly result: number;
}

export interface NativePairedArrayLoopPlan {
	readonly id: number;
	readonly lengthLoadIp: number;
	readonly primaryLoadIp: number;
	readonly primaryObject: number;
	readonly secondaryLoadIp: number;
	readonly secondaryObject: number;
	readonly key: number;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
}

export type NativePairedArrayLoopAction =
	| { readonly role: "admit"; readonly plan: NativePairedArrayLoopPlan }
	| { readonly role: "load"; readonly plan: NativePairedArrayLoopPlan };

export interface NativeConstructorInitializationPlan {
	readonly id: number;
	readonly stores: ReadonlyArray<number>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
}

export interface NativeConstructorInitializationAction {
	readonly plan: NativeConstructorInitializationPlan;
	readonly index: number;
	readonly stores: ReadonlyArray<StaticPropertyStore>;
}

export interface NativePrivateFieldReservePlan {
	readonly id: number;
	readonly count: number;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
}

const NATIVE_NUMBER_BINARY_OPERATORS = new Set([
	"+",
	"-",
	"*",
	"/",
	"%",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
]);

function isNumericRepresentation(representation: VmRegisterRepresentation): boolean {
	return representation === "number" || representation === "int32";
}

// Moving later property reads ahead of these instructions must not allocate, poll, or run JavaScript.
function harmlessScalarInstruction(
	instruction: BytecodeInstruction,
	representations: ReadonlyArray<VmRegisterRepresentation>,
): boolean {
	return (
		instruction.opcode === "CREATE_NUMBER" ||
		instruction.opcode === "CREATE_F64" ||
		instruction.opcode === "CREATE_BOOLEAN" ||
		(instruction.opcode === "MOVE" &&
			representations[instruction.src] !== "boxed" &&
			representations[instruction.dst] !== "boxed")
	);
}

export const NATIVE_PROPERTY_UPDATE_OPERATORS = [
	"increment",
	"decrement",
	...NATIVE_NUMBER_BINARY_OPERATORS,
];

function registerEscapesPlan(
	fn: BytecodeFunction,
	register: number,
	startIp: number,
	handlerTargets: ReadonlyArray<number | undefined>,
): boolean {
	const pending = [startIp];
	const visited = new Set<number>();
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (ip === fn.instructions.length) continue;
		if (ip < 0 || ip > fn.instructions.length) return true;
		if (visited.has(ip)) continue;
		visited.add(ip);
		const instruction = fn.instructions[ip]!;
		if (vmInstructionUsesRegister(instruction, register)) return true;
		const handlerIp = handlerTargets[ip];
		if (handlerIp !== undefined) pending.push(handlerIp);
		if (
			instruction.opcode === "YIELD" ||
			instruction.opcode === "AWAIT" ||
			instruction.opcode === "GENERATOR_START" ||
			instruction.opcode === "TRY_BEGIN"
		)
			return true;
		if (vmInstructionWriteRegisters(instruction).includes(register)) continue;
		if (instruction.opcode === "JUMP") {
			pending.push(instruction.targetIp);
		} else if (instruction.opcode === "JUMP_IF") {
			pending.push(instruction.targetIp, ip + 1);
		} else if (instruction.opcode !== "RETURN" && instruction.opcode !== "THROW") {
			pending.push(ip + 1);
		}
	}
	return false;
}

function lowerPropertyNumericUpdate(
	fn: BytecodeFunction,
	firstIp: number,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	jumpTargets: ReadonlySet<number>,
	conflicts: (ip: number) => boolean,
	transparentJumpTargets: ReadonlySet<number>,
	materializeAll: boolean,
	body?: NativeBodyFacts,
): NativePropertyNumericUpdatePlan | undefined {
	const load = fn.instructions[firstIp];
	const numericOutput = (register: number) =>
		representations[register] === "boxed" || representations[register] === "number";
	if (
		load?.opcode !== "LOAD_PROPERTY_STATIC" ||
		load.object === load.dst ||
		representations[load.object] !== "boxed" ||
		!numericOutput(load.dst) ||
		conflicts(firstIp)
	)
		return undefined;
	const aliases = new Map<number, "old" | "new">([[load.dst, "old"]]);
	const outputs: Array<NativePropertyNumericUpdatePlan["materializations"][number]> = [
		{ ip: firstIp, register: load.dst, value: "old" },
	];
	let constantIp: number | undefined;
	let literalRegister: number | undefined;
	let literal: number | undefined;
	let operationIp: number | undefined;
	let operation: NativePropertyNumericUpdatePlan["operation"] | undefined;
	const limit = Math.min(fn.instructions.length, firstIp + 24);
	for (let ip = firstIp + 1; ip < limit; ip++) {
		if ((jumpTargets.has(ip) && !transparentJumpTargets.has(ip)) || conflicts(ip))
			return undefined;
		const op = fn.instructions[ip]!;
		if (op.opcode === "JUMP" && op.targetIp === ip + 1) continue;
		if (op.opcode === "THROW_IF_TDZ" && aliases.has(op.src)) continue;
		if (
			op.opcode === "STORE_PROPERTY_STATIC" &&
			op.object === load.object &&
			aliases.get(op.value) === "new" &&
			operation !== undefined
		) {
			const claimedIps = Array.from({ length: ip - firstIp + 1 }, (_, i) => firstIp + i);
			const externalUses = materializeAll
				? undefined
				: new Set(
						fn.instructions.flatMap((instruction, useIp) =>
							useIp >= firstIp && useIp <= ip
								? []
								: (body?.reads[useIp] ?? vmInstructionReadRegisters(instruction)),
						),
					);
			return Object.freeze({
				id: firstIp,
				loadIp: firstIp,
				storeIp: ip,
				operationIp: operationIp!,
				...(constantIp === undefined ? {} : { constantIp }),
				operation,
				claimedIps,
				borrowedRegisters: borrowedRegisters(fn, claimedIps, body),
				materializations: outputs.filter(
					({ register }) => externalUses === undefined || externalUses.has(register),
				),
				fallback: "original-instructions",
			});
		}
		if (
			!("dst" in op) ||
			op.dst === load.object ||
			(!numericOutput(op.dst) &&
				!(
					(op.opcode === "CREATE_NUMBER" || op.opcode === "CREATE_F64") &&
					representations[op.dst] === "int32"
				))
		)
			return undefined;
		let value: "old" | "new" | undefined;
		if (op.opcode === "MOVE") value = aliases.get(op.src);
		else if (
			op.opcode === "UNARY" &&
			op.operator === "tonumeric" &&
			aliases.get(op.src) === "old" &&
			operation === undefined
		)
			value = "old";
		else if (
			(op.opcode === "CREATE_NUMBER" || op.opcode === "CREATE_F64") &&
			operation === undefined &&
			literalRegister === undefined &&
			!aliases.has(op.dst)
		) {
			constantIp = ip;
			literalRegister = op.dst;
			literal = op.value;
			continue;
		} else if (
			operation === undefined &&
			literalRegister === undefined &&
			op.opcode === "UNARY" &&
			(op.operator === "increment" || op.operator === "decrement") &&
			aliases.get(op.src) === "old"
		) {
			operation = { kind: "unary", operator: op.operator };
			operationIp = ip;
			value = "new";
		} else if (
			operation === undefined &&
			op.opcode === "BINARY" &&
			NATIVE_NUMBER_BINARY_OPERATORS.has(op.operator) &&
			(aliases.get(op.left) === "old" || aliases.get(op.right) === "old")
		) {
			const propertyIsLeft = aliases.get(op.left) === "old";
			const other = propertyIsLeft ? op.right : op.left;
			if (
				aliases.has(other) ||
				other === load.object ||
				(literalRegister !== undefined && other !== literalRegister) ||
				(literalRegister === undefined &&
					representations[other] !== "boxed" &&
					!isNumericRepresentation(representations[other]!))
			)
				return undefined;
			operation = {
				kind: "binary",
				operator: op.operator,
				propertyIsLeft,
				right:
					literalRegister === other
						? { kind: "literal", value: literal! }
						: { kind: "register", register: other },
			};
			operationIp = ip;
			value = "new";
		}
		if (value === undefined || op.dst === literalRegister) return undefined;
		aliases.set(op.dst, value);
		outputs.push({ ip, register: op.dst, value });
	}
	return undefined;
}

function lowerPropertyProjection(
	fn: BytecodeFunction,
	firstIp: number,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	jumpTargets: ReadonlySet<number>,
	conflicts: (ip: number) => boolean,
	terminalFusion: (
		ip: number,
	) => { readonly id: number; readonly role: "start" | "finish" | "link" } | undefined,
	transparentJumpTargets: ReadonlySet<number>,
	handlerTargets: ReadonlyArray<number | undefined>,
	body?: NativeBodyFacts,
): NativePropertyProjectionPlan | undefined {
	const first = fn.instructions[firstIp];
	if (
		first?.opcode !== "LOAD_PROPERTY_STATIC" ||
		first.dst === first.object ||
		representations[first.dst] !== "boxed" ||
		conflicts(firstIp)
	) {
		return undefined;
	}
	const loads: Array<{ ip: number; instruction: StaticPropertyLoad }> = [
		{ ip: firstIp, instruction: first },
	];
	const aliases = new Map<number, NativePropertyProjectionOperand>([
		[first.dst, { kind: "load", index: 0 }],
	]);
	const produced = new Map<number, number>([[first.dst, firstIp]]);
	const usedLoads = new Set<number>();
	const boxedRegisters = new Map<number, number>();
	const skippedIps = new Set<number>();
	const steps: Array<
		NativePropertyProjectionStep & {
			instruction: Extract<BytecodeInstruction, { opcode: "BINARY" }>;
		}
	> = [];
	let receiverClobbered = false;
	const limit = Math.min(fn.instructions.length, firstIp + 20);
	for (let ip = firstIp + 1; ip < limit; ip++) {
		if ((jumpTargets.has(ip) && !transparentJumpTargets.has(ip)) || conflicts(ip)) break;
		const instruction = fn.instructions[ip]!;
		if (instruction.opcode === "JUMP" && instruction.targetIp === ip + 1) {
			skippedIps.add(ip);
			continue;
		}
		if (
			instruction.opcode === "LOAD_PROPERTY_STATIC" &&
			instruction.object === first.object &&
			!receiverClobbered &&
			representations[instruction.dst] === "boxed" &&
			loads.length < 4
		) {
			const index = loads.length;
			loads.push({ ip, instruction });
			aliases.set(instruction.dst, { kind: "load", index });
			produced.set(instruction.dst, ip);
			receiverClobbered = instruction.dst === first.object;
			continue;
		}
		if (instruction.opcode === "THROW_IF_TDZ" && aliases.has(instruction.src)) {
			skippedIps.add(ip);
			continue;
		}
		if (instruction.opcode === "MOVE" && aliases.has(instruction.src)) {
			if (representations[instruction.dst] !== "boxed") break;
			aliases.set(instruction.dst, aliases.get(instruction.src)!);
			produced.set(instruction.dst, ip);
			skippedIps.add(ip);
			receiverClobbered ||= instruction.dst === first.object;
			continue;
		}
		if (
			instruction.opcode === "BINARY" &&
			NATIVE_NUMBER_BINARY_OPERATORS.has(instruction.operator)
		) {
			const operand = (register: number): NativePropertyProjectionOperand | undefined =>
				aliases.get(register) ??
				(isNumericRepresentation(representations[register]!) ||
				representations[register] === "boxed"
					? { kind: "register", register }
					: undefined);
			const left = operand(instruction.left);
			const right = operand(instruction.right);
			const consumesProjection =
				aliases.has(instruction.left) || aliases.has(instruction.right);
			const consumesPrevious =
				steps.length === 0 ||
				(left?.kind === "step" && left.index === steps.length - 1) ||
				(right?.kind === "step" && right.index === steps.length - 1);
			if (
				left === undefined ||
				right === undefined ||
				!consumesProjection ||
				!consumesPrevious
			) {
				break;
			}
			for (const candidate of [left, right]) {
				if (candidate.kind === "load") usedLoads.add(candidate.index);
				if (
					candidate.kind === "register" &&
					representations[candidate.register] === "boxed"
				)
					boxedRegisters.set(candidate.register, ip);
			}
			const index = steps.length;
			steps.push({ ip, instruction, left, right });
			aliases.set(instruction.dst, { kind: "step", index });
			produced.set(instruction.dst, ip);
			receiverClobbered ||= instruction.dst === first.object;
			continue;
		}
		const touchesProjection = [...aliases.keys()].some(
			(register) =>
				vmInstructionUsesRegister(instruction, register) ||
				(body?.writes[ip] ?? vmInstructionWriteRegisters(instruction)).includes(register),
		);
		if (
			touchesProjection ||
			(body?.writes[ip] ?? vmInstructionWriteRegisters(instruction)).includes(
				first.object,
			) ||
			!harmlessScalarInstruction(instruction, representations)
		)
			break;
	}
	if (steps.length === 0) return undefined;
	// A fused step leaves its result unmaterialized for the next step, which consumes it.
	// Rendering publishes such a value only from a final start, so every other fused value
	// must pass between neighboring steps of this projection, through a chain's links too.
	for (const [index, step] of steps.entries()) {
		const role = terminalFusion(step.ip)?.role;
		if (role === undefined) continue;
		const previous = index === 0 ? undefined : terminalFusion(steps[index - 1]!.ip)?.role;
		const next =
			index === steps.length - 1 ? undefined : terminalFusion(steps[index + 1]!.ip)?.role;
		if (role !== "start" && previous !== "start" && previous !== "link") return undefined;
		if (
			role !== "finish" &&
			next !== "finish" &&
			next !== "link" &&
			!(role === "start" && next === undefined)
		)
			return undefined;
	}
	const lastIp = steps.at(-1)!.ip;
	if (loads.length < 2 || loads.some((_load, index) => !usedLoads.has(index))) {
		return undefined;
	}
	for (const [register, consumingIp] of boxedRegisters) {
		for (let ip = firstIp + 1; ip <= lastIp; ip++) {
			if (
				ip !== consumingIp &&
				(body?.writes[ip] ?? vmInstructionWriteRegisters(fn.instructions[ip]!)).includes(
					register,
				)
			)
				return undefined;
		}
	}
	const finalRegister = steps.at(-1)!.instruction.dst;
	for (const [register, producedIp] of produced) {
		if (producedIp > lastIp) continue;
		if (register === finalRegister) continue;
		if (registerEscapesPlan(fn, register, lastIp + 1, handlerTargets)) return undefined;
	}
	const storeIp = lastIp + 1;
	const store = fn.instructions[storeIp];
	const fusedSteps =
		steps.length === 2 &&
		terminalFusion(steps[0]!.ip)?.role === "start" &&
		terminalFusion(lastIp)?.role === "finish" &&
		terminalFusion(steps[0]!.ip)?.id === terminalFusion(lastIp)?.id;
	const standaloneSteps = steps.every((step) => terminalFusion(step.ip) === undefined);
	const terminalStore =
		loads.length === 2 &&
		(fusedSteps || standaloneSteps) &&
		loads[1]!.instruction.dst !== first.object &&
		finalRegister !== first.object &&
		representations[finalRegister] === "boxed" &&
		store?.opcode === "STORE_PROPERTY_STATIC" &&
		store.object === first.object &&
		store.stringIndex === first.stringIndex &&
		store.value === finalRegister &&
		!jumpTargets.has(storeIp) &&
		!conflicts(storeIp) &&
		terminalFusion(storeIp) === undefined &&
		!registerEscapesPlan(fn, finalRegister, storeIp + 1, handlerTargets)
			? { ip: storeIp, instruction: store }
			: undefined;
	const skipped = [...skippedIps].filter((ip) => ip <= lastIp);
	const claimedIps = [
		...loads.filter((load) => load.ip <= lastIp).map((load) => load.ip),
		...steps.map((step) => step.ip),
		...skipped,
		...(terminalStore === undefined ? [] : [terminalStore.ip]),
	].sort((left, right) => left - right);
	return Object.freeze({
		id: firstIp,
		object: first.object,
		loads: loads.map(({ ip, instruction }) => ({ ip, icIndex: instruction.icIndex })),
		steps: steps.map(({ ip, left, right }) => ({ ip, left, right })),
		boxedRegisters: Object.freeze([...boxedRegisters.keys()]),
		skippedIps: skipped,
		claimedIps,
		borrowedRegisters: borrowedRegisters(fn, claimedIps, body),
		fallback: "original-instructions",
		...(terminalStore === undefined ? {} : { terminalStore: { ip: terminalStore.ip } }),
	});
}

const PROPERTY_REGION_COMPARE_OPERATORS = new Set([
	"===",
	"!==",
	"==",
	"!=",
	"<",
	"<=",
	">",
	">=",
]);

const PROPERTY_REGION_UNARY_OPERATORS = new Set([
	"+",
	"-",
	"~",
	"!",
	"tonumeric",
	"increment",
	"decrement",
]);

function propertyReadRegionPureInstruction(
	instruction: BytecodeInstruction,
	representations: ReadonlyArray<VmRegisterRepresentation>,
): boolean {
	switch (instruction.opcode) {
		case "CREATE_NUMBER":
		case "CREATE_F64":
		case "CREATE_BOOLEAN":
		case "CREATE_STRING":
		case "CREATE_NULL":
		case "CREATE_UNDEFINED":
		case "TYPEOF_COMPARE":
		case "IS_EMPTY":
			return true;
		case "MOVE":
			return (
				representations[instruction.src] === representations[instruction.dst] ||
				(isNumericRepresentation(representations[instruction.src]!) &&
					isNumericRepresentation(representations[instruction.dst]!))
			);
		case "BINARY":
			return (
				instruction.operator === "===" ||
				instruction.operator === "!==" ||
				(isNumericRepresentation(representations[instruction.left]!) &&
					isNumericRepresentation(representations[instruction.right]!) &&
					(isNumericRepresentation(representations[instruction.dst]!) ||
						representations[instruction.dst] === "boolean") &&
					(NATIVE_NUMBER_BINARY_OPERATORS.has(instruction.operator) ||
						PROPERTY_REGION_COMPARE_OPERATORS.has(instruction.operator)))
			);
		case "UNARY":
			return (
				instruction.operator === "!" ||
				(isNumericRepresentation(representations[instruction.src]!) &&
					(isNumericRepresentation(representations[instruction.dst]!) ||
						representations[instruction.dst] === "boolean") &&
					PROPERTY_REGION_UNARY_OPERATORS.has(instruction.operator))
			);
		default:
			return false;
	}
}

const PROPERTY_READ_REGION_WINDOW = 128;

/** Opcodes after which a property read region's scan never falls through. */
const PROPERTY_READ_REGION_STOPS: ReadonlySet<BytecodeInstruction["opcode"]> = new Set([
	"JUMP",
	"RETURN",
	"THROW",
	"LOAD_UNDECLARED",
]);

const furthestBranchTargetCache = new WeakMap<NativeBodyFacts, Int32Array>();

/** Each instruction's furthest branch target in the body's branch sources, or -1. */
function furthestBranchTargets(fn: BytecodeFunction, body: NativeBodyFacts): Int32Array {
	const cached = furthestBranchTargetCache.get(body);
	if (cached !== undefined) return cached;
	const furthest = new Int32Array(fn.instructions.length).fill(-1);
	for (const [target, sources] of body.branchSources)
		for (const source of sources)
			if (source >= 0 && source < furthest.length && target > furthest[source]!)
				furthest[source] = target;
	furthestBranchTargetCache.set(body, furthest);
	return furthest;
}

function lowerPropertyReadRegion(
	fn: BytecodeFunction,
	firstIp: number,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	jumpTargets: ReadonlySet<number>,
	conflicts: (ip: number) => boolean,
	body: NativeBodyFacts,
	limit: number,
): NativePropertyReadRegionPlan | undefined {
	const first = fn.instructions[firstIp];
	if (
		first?.opcode !== "LOAD_PROPERTY_STATIC" ||
		first.object === first.dst ||
		representations[first.object] !== "boxed" ||
		representations[first.dst] !== "boxed" ||
		conflicts(firstIp)
	) {
		return undefined;
	}
	const loads = [{ ip: firstIp, instruction: first }];
	const admitted = new Map([[firstIp, new Set([first.object])]]);
	const claimed = [firstIp];
	const branchReach = furthestBranchTargets(fn, body);
	// The furthest instruction an admitted branch reaches.
	let reach = branchReach[firstIp]!;
	for (let ip = firstIp + 1; ip < limit; ip++) {
		// Admission needs an admitted predecessor, so once neither the previous
		// instruction nor an admitted branch reaches this far, nothing later qualifies.
		if (reach < ip && !admitted.has(ip - 1)) break;
		const sources = body.branchSources.get(ip) ?? [];
		const previous = fn.instructions[ip - 1]!;
		const fallsThrough = !PROPERTY_READ_REGION_STOPS.has(previous.opcode);
		// Every incoming edge must retain the admission; an unsafe arm poisons its join.
		if (
			body.externalEntries.has(ip) ||
			(jumpTargets.has(ip) && sources.length === 0) ||
			(fallsThrough && !admitted.has(ip - 1)) ||
			sources.some((source) => source >= ip || !admitted.has(source)) ||
			(!fallsThrough && sources.length === 0) ||
			conflicts(ip)
		)
			continue;
		const predecessors = [...(fallsThrough ? [ip - 1] : []), ...sources];
		const aliases = new Set(admitted.get(predecessors[0]!));
		for (const predecessor of predecessors.slice(1))
			for (const alias of aliases)
				if (!admitted.get(predecessor)!.has(alias)) aliases.delete(alias);
		if (aliases.size === 0) continue;
		const instruction = fn.instructions[ip]!;
		if (
			instruction.opcode === "LOAD_PROPERTY_STATIC" &&
			aliases.has(instruction.object) &&
			representations[instruction.dst] === "boxed"
		) {
			loads.push({ ip, instruction });
			claimed.push(ip);
			if (loads.length === 32) break;
			aliases.delete(instruction.dst);
			if (aliases.size > 0) {
				admitted.set(ip, aliases);
				reach = Math.max(reach, branchReach[ip]!);
			}
			continue;
		}
		const forwardBranch =
			(instruction.opcode === "JUMP" || instruction.opcode === "JUMP_IF") &&
			instruction.targetIp > ip;
		if (
			!forwardBranch &&
			!propertyReadRegionPureInstruction(instruction, representations)
		) {
			continue;
		}
		const copiesReceiver = instruction.opcode === "MOVE" && aliases.has(instruction.src);
		for (const register of body.writes[ip]!) aliases.delete(register);
		if (copiesReceiver && instruction.opcode === "MOVE") aliases.add(instruction.dst);
		if (aliases.size === 0) continue;
		admitted.set(ip, aliases);
		reach = Math.max(reach, branchReach[ip]!);
		claimed.push(ip);
	}
	if (loads.length < 2 || (loads.length === 2 && loads[1]!.ip === firstIp + 1)) {
		// Preserve the smaller existing adjacent-pair admission.
		return undefined;
	}
	const claimedIps = claimed.filter((ip) => ip <= loads.at(-1)!.ip);
	if (
		claimedIps.some((ip) => {
			const opcode = fn.instructions[ip]!.opcode;
			return opcode === "JUMP" || opcode === "JUMP_IF";
		})
	) {
		const members = new Set(claimedIps);
		const readIps = new Set(loads.map(({ ip }) => ip));
		const minimumReads = new Map([[firstIp, 0]]);
		for (const ip of claimedIps) {
			const before = minimumReads.get(ip);
			if (before === undefined) continue;
			const count = before + (readIps.has(ip) ? 1 : 0);
			for (const successor of numberRecordSuccessors(fn.instructions[ip]!, ip)) {
				if (!members.has(successor)) {
					// Mutually exclusive loads cannot amortize retained storage on a short arm.
					if (count < 3) return undefined;
				} else {
					minimumReads.set(
						successor,
						Math.min(minimumReads.get(successor) ?? count, count),
					);
				}
			}
		}
	}
	return Object.freeze({
		id: firstIp,
		object: first.object,
		endIp: loads.at(-1)!.ip,
		loads: Object.freeze(
			loads.map(({ ip, instruction }) =>
				Object.freeze({ ip, icIndex: instruction.icIndex }),
			),
		),
		claimedIps,
		borrowedRegisters: borrowedRegisters(fn, claimedIps, body),
		continuation: "remaining-instructions",
	});
}

const NUMBER_RECORD_INSTRUCTION_LIMIT = 128;
const NUMBER_RECORD_FIELD_LIMIT = 32;
const NUMBER_RECORD_UNARY_OPERATORS = new Set([
	"+",
	"-",
	"~",
	"!",
	"tonumeric",
	"increment",
	"decrement",
]);

export type NativeNumberRecordKind = "number" | "boolean";

export interface NativeNumberRecordDataflow {
	/** Scalar storage kinds for region registers outside the tagged output paths. */
	readonly kinds: ReadonlyMap<number, NativeNumberRecordKind>;
	/** Loop results kept as JavaScript values until an exit or restart. */
	readonly taggedOutputs: ReadonlySet<number>;
	/** Registers some path reads before the region writes them. */
	readonly inputs: ReadonlySet<number>;
	readonly written: ReadonlySet<number>;
	readonly assignedAtExit: ReadonlySet<number>;
	/** Registers every path writes before reaching each visited instruction or terminal. */
	readonly assigned: ReadonlyMap<number, ReadonlySet<number>>;
}

function numberRecordInstruction(
	instruction: BytecodeInstruction,
	object: number,
): boolean {
	switch (instruction.opcode) {
		case "CALL_KNOWN":
		case "MATH_UNARY_NUMBER":
		case "MATH_BINARY_NUMBER": {
			const builtin = nativeNumericBuiltinInstruction(instruction);
			return (
				builtin !== undefined &&
				instruction.dst !== object &&
				builtin.arguments.every(
					(argument) => argument.kind === "number" || argument.register !== object,
				)
			);
		}
		case "LOAD_PROPERTY_STATIC":
			return instruction.object === object && instruction.dst !== object;
		case "STORE_PROPERTY_STATIC":
			return instruction.object === object && instruction.value !== object;
		case "CREATE_NUMBER":
		case "CREATE_F64":
		case "CREATE_BOOLEAN":
		case "LOAD_INTRINSIC":
			return instruction.dst !== object;
		case "MOVE":
			return instruction.dst !== object && instruction.src !== object;
		case "BINARY":
			return (
				(NATIVE_NUMBER_BINARY_OPERATORS.has(instruction.operator) ||
					PROPERTY_REGION_COMPARE_OPERATORS.has(instruction.operator)) &&
				![instruction.dst, instruction.left, instruction.right].includes(object)
			);
		case "UNARY":
			return (
				NUMBER_RECORD_UNARY_OPERATORS.has(instruction.operator) &&
				instruction.dst !== object &&
				instruction.src !== object
			);
		case "JUMP":
			return true;
		case "JUMP_IF":
			return instruction.cond !== object;
		default:
			return false;
	}
}

function numberRecordAdmittedCheck(
	fn: BytecodeFunction,
	ip: number,
	object: number,
): readonly [BytecodeInstruction, BytecodeInstruction] | undefined {
	const load = fn.instructions[ip - 1];
	const check = fn.instructions[ip];
	if (
		load?.opcode !== "LOAD_PROPERTY_STATIC" ||
		load.object !== object ||
		check?.opcode !== "TYPEOF_COMPARE" ||
		check.src !== load.dst
	)
		return undefined;
	return numberRecordAssumeNumber(fn, ip);
}

function numberRecordAssumeNumber(
	fn: BytecodeFunction,
	ip: number,
): readonly [BytecodeInstruction, BytecodeInstruction] | undefined {
	const check = fn.instructions[ip];
	const branch = fn.instructions[ip + 1];
	if (
		check?.opcode !== "TYPEOF_COMPARE" ||
		check.expected !== "number" ||
		branch?.opcode !== "JUMP_IF" ||
		branch.cond !== check.dst
	)
		return undefined;
	return [
		{ opcode: "CREATE_BOOLEAN", dst: check.dst, value: !check.negated },
		{ opcode: "JUMP", targetIp: check.negated ? ip + 2 : branch.targetIp },
	];
}

/** Replay a Number record plan under its entry checks for the fields it reads. */
export function numberRecordAdmittedView(
	fn: BytecodeFunction,
	members: ReadonlySet<number>,
	object: number,
): BytecodeFunction {
	let instructions: Array<BytecodeInstruction> | undefined;
	for (const ip of members) {
		if (
			fn.instructions[ip]?.opcode !== "TYPEOF_COMPARE" ||
			!members.has(ip - 1) ||
			!members.has(ip + 1)
		)
			continue;
		const check = numberRecordAdmittedCheck(fn, ip, object);
		if (check === undefined) continue;
		instructions ??= [...fn.instructions];
		[instructions[ip], instructions[ip + 1]] = check;
	}
	return instructions === undefined ? fn : { ...fn, instructions };
}

export function numberRecordSuccessors(
	instruction: BytecodeInstruction,
	ip: number,
): Array<number> {
	if (instruction.opcode === "JUMP") return [instruction.targetIp];
	if (instruction.opcode === "JUMP_IF") return [instruction.targetIp, ip + 1];
	return [ip + 1];
}

/**
 * The instructions reachable from `startIp` before `exitIp`, in topological
 * order, when every path stays acyclic among members until it reaches the exit.
 */
export function numberRecordOrder(
	fn: BytecodeFunction,
	startIp: number,
	exitIp: number,
	member: (ip: number) => boolean,
): ReadonlyArray<number> | undefined {
	const state = new Map<number, "open" | "done">();
	const postorder: Array<number> = [];
	const visit = (ip: number): boolean => {
		if (ip === exitIp) return true;
		const seen = state.get(ip);
		if (seen !== undefined) return seen === "done";
		if (
			ip >= fn.instructions.length ||
			!member(ip) ||
			postorder.length >= NUMBER_RECORD_INSTRUCTION_LIMIT
		)
			return false;
		state.set(ip, "open");
		for (const successor of numberRecordSuccessors(fn.instructions[ip]!, ip))
			if (!visit(successor)) return false;
		state.set(ip, "done");
		postorder.push(ip);
		return true;
	};
	return visit(startIp) ? postorder.reverse() : undefined;
}

function numberRecordInputKind(
	representation: VmRegisterRepresentation | undefined,
): NativeNumberRecordKind | undefined {
	if (representation === "boolean") return "boolean";
	return representation === "number" ||
		representation === "int32" ||
		representation === "boxed"
		? "number"
		: undefined;
}

type LoopBinding = Extract<
	BytecodeInstruction,
	{ opcode: "LOAD_GLOBAL" | "STORE_GLOBAL" | "LOAD_CAPTURED" | "STORE_CAPTURED" }
>;

export function numericLoopSlotKey(op: LoopBinding): number | string {
	return "ownerFunctionIndex" in op ? `${op.ownerFunctionIndex}:${op.index}` : op.index;
}

function taggedLoopOutputs(
	fn: BytecodeFunction,
	order: ReadonlyArray<number>,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	untypedInputs: Array<number>,
): ReadonlySet<number> | undefined {
	const moves: Array<Extract<BytecodeInstruction, { opcode: "MOVE" }>> = [];
	const products = new Set<number>();
	const scalar = new Set<number>();
	for (const ip of order) {
		const op = fn.instructions[ip]!;
		if (op.opcode === "MOVE") {
			moves.push(op);
			continue;
		}
		for (const reg of vmInstructionReadRegisters(op)) scalar.add(reg);
		if (op.opcode === "BINARY" && op.operator === "*") products.add(op.dst);
		else for (const reg of vmInstructionWriteRegisters(op)) scalar.add(reg);
	}
	if (untypedInputs.length === 0 && products.size === 0) return new Set();
	// A register feeding an in-loop consumer, even through a join, stays scalar.
	const sources = Map.groupBy(moves, (move) => move.dst);
	const destinations = Map.groupBy(moves, (move) => move.src);
	for (const { dst } of moves)
		if (representations[dst] !== "boxed" && representations[dst] !== "number")
			scalar.add(dst);
	for (const reg of scalar)
		for (const move of sources.get(reg) ?? []) scalar.add(move.src);
	const tagged = new Set(untypedInputs);
	for (const reg of tagged) {
		if (scalar.has(reg) || representations[reg] !== "boxed") return undefined;
		for (const move of destinations.get(reg) ?? []) tagged.add(move.dst);
	}
	// A product that only leaves the loop can round as a JavaScript Number,
	// including to negative zero, without restarting the integer recurrence.
	for (const reg of products)
		if (
			!scalar.has(reg) &&
			(representations[reg] === "boxed" || representations[reg] === "number")
		)
			tagged.add(reg);
	for (const reg of tagged)
		for (const move of destinations.get(reg) ?? []) tagged.add(move.dst);
	return tagged;
}

export function numberRecordDataflow(
	fn: BytecodeFunction,
	order: ReadonlyArray<number>,
	exitIp: number,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	indexed = false,
	// `charCodeAt` calls a string region reads as code units.
	codeUnitReads?: ReadonlySet<number>,
	// Loop regions load the bindings they read at entry; record regions do not.
	bindingLoads = indexed,
	// DataView accessor calls a loop region performs on its byte views.
	dataViewCalls: ReadonlyMap<number, NativeDataViewCall> = new Map(),
	// C library calls a loop region makes with the views it admitted.
	foreignCalls: ReadonlyMap<number, FfiScalarEntry> = new Map(),
	// Bindings kept in locals enter as Numbers and only accept numeric stores.
	slots: ReadonlyMap<number | string, number> = new Map(),
	// Static loads and callee checks a loop region's entry performs.
	entry: {
		readonly loads: ReadonlySet<number>;
		readonly guards: ReadonlySet<number>;
		readonly numberChecks?: ReadonlyMap<number, number>;
	} = { loads: new Set(), guards: new Set() },
	// Moves a loop region performs on the frame registers themselves.
	frameCopies: ReadonlySet<number> = new Set(),
): NativeNumberRecordDataflow | undefined {
	const kinds = new Map<number, NativeNumberRecordKind>();
	const inputs = new Set<number>();
	const written = new Set<number>();
	const methods = numericLoopCallMethods(
		fn,
		order,
		codeUnitReads ?? new Set(),
		dataViewCalls,
	);
	const numericReads = new Set<number>();
	const intrinsics = new Set<number>();
	const bindings = new Set<number>();
	const slotLoadRegisters = new Set<number>();
	// Results of the entry's callee checks, and of those that hold throughout.
	const checked = new Set(
		[...entry.guards].flatMap((ip) => vmInstructionWriteRegisters(fn.instructions[ip]!)),
	);
	const passed = numericLoopPassedGuards(fn, entry.guards);
	const unify = (register: number, kind: NativeNumberRecordKind): boolean => {
		const known = kinds.get(register);
		if (known === undefined) kinds.set(register, kind);
		return known === undefined || known === kind;
	};
	// Topological order visits each instruction after all of its predecessors.
	const assigned = new Map<number, Set<number>>([[order[0]!, new Set()]]);
	const join = (target: number, from: ReadonlySet<number>): void => {
		const prior = assigned.get(target);
		if (prior === undefined) assigned.set(target, new Set(from));
		else for (const register of prior) if (!from.has(register)) prior.delete(register);
	};
	for (const ip of order) {
		const before = assigned.get(ip)!;
		const instruction = fn.instructions[ip]!;
		const read = (register: number, kind?: NativeNumberRecordKind): boolean => {
			if (intrinsics.has(register)) return false;
			if (!before.has(register)) {
				inputs.add(register);
				const input = numberRecordInputKind(representations[register]);
				if (input === undefined || !unify(register, input)) return false;
			}
			if (kind === "number") numericReads.add(register);
			return kind === undefined || kinds.get(register) === kind;
		};
		const write = (
			register: number,
			kind: NativeNumberRecordKind | undefined,
		): boolean => {
			written.add(register);
			return kind !== undefined && !intrinsics.has(register) && unify(register, kind);
		};
		let admitted: boolean;
		const codeUnit =
			codeUnitReads === undefined
				? undefined
				: numericLoopCodeUnitRead(fn, ip, codeUnitReads);
		const data = dataViewCalls.get(ip);
		const foreign = foreignCalls.get(ip);
		if (foreign !== undefined && instruction.opcode === "CALL") {
			// The call plan fixed the C binding, so the callee is never read. Views are
			// admitted at entry and never region values.
			admitted =
				foreign.parameters.every((parameter, index) => {
					const operand = decodeVmValueOperand(instruction.arguments[index]!);
					return (
						parameter.kind === "view" ||
						operand.kind !== "register" ||
						read(operand.register, parameter.kind === "boolean" ? "boolean" : "number")
					);
				}) &&
				(foreign.result.kind === "undefined" ||
					write(
						instruction.dst,
						foreign.result.kind === "boolean" ? "boolean" : "number",
					));
		} else if (data !== undefined && instruction.opcode === "CALL") {
			const [key, value] = instruction.arguments;
			const littleEndian = instruction.arguments[data.set ? 2 : 1];
			// Like a code unit read's, the callee is the method the entry proved.
			admitted =
				intrinsics.has(instruction.callee) &&
				before.has(instruction.callee) &&
				read(key!, "number") &&
				(!data.set ||
					decodeVmValueOperand(value!).kind !== "register" ||
					read(value!, "number")) &&
				(littleEndian === undefined ||
					decodeVmValueOperand(littleEndian).kind !== "register" ||
					read(littleEndian)) &&
				(data.set || write(instruction.dst, "number"));
		} else if (codeUnit !== undefined) {
			// Every write of the callee loads the method from this receiver, so one this
			// iteration made it the builtin.
			admitted =
				(codeUnit.callee === undefined ||
					(intrinsics.has(codeUnit.callee) && before.has(codeUnit.callee))) &&
				(decodeVmValueOperand(codeUnit.key).kind === "number" ||
					read(codeUnit.key, "number")) &&
				write(codeUnit.dst, "number");
		} else if (methods.has(ip) && instruction.opcode === "LOAD_PROPERTY_STATIC") {
			// Like an intrinsic, the method may only be the callee the next call ignores.
			admitted = !kinds.has(instruction.dst) && !inputs.has(instruction.dst);
			intrinsics.add(instruction.dst);
		} else if (
			bindingLoads &&
			(((instruction.opcode === "LOAD_PROPERTY_STATIC" ||
				instruction.opcode === "LOAD_GLOBAL_PROPERTY" ||
				instruction.opcode === "LOAD_BOUND_FUNCTION_SLOT") &&
				entry.loads.has(ip)) ||
				instruction.opcode === "LOAD_THIS")
		) {
			// Like a binding's, the entry loads the value, which reads inside see as an input.
			admitted = representations[instruction.dst] === "boxed";
			bindings.add(instruction.dst);
		} else if (numericLoopEntryCheck(instruction) && entry.guards.has(ip)) {
			admitted = bindingLoads;
		} else if (frameCopies.has(ip) && instruction.opcode === "MOVE") {
			// Like an intrinsic, the copy holds no region value, so nothing inside may read it.
			admitted = !kinds.has(instruction.dst) && !inputs.has(instruction.dst);
			intrinsics.add(instruction.dst);
		} else if (instruction.opcode === "JUMP_IF" && passed.has(instruction.cond)) {
			admitted = true;
		} else
			switch (instruction.opcode) {
				case "CALL_KNOWN":
				case "MATH_UNARY_NUMBER":
				case "MATH_BINARY_NUMBER": {
					const builtin = nativeNumericBuiltinInstruction(instruction);
					admitted =
						builtin !== undefined &&
						builtin.arguments.every(
							(argument) =>
								argument.kind === "number" || read(argument.register, "number"),
						) &&
						write(instruction.dst, builtin.resultKind);
					break;
				}
				case "LOAD_PROPERTY":
				case "TO_PROPERTY_KEY":
					admitted =
						indexed &&
						read(instruction.key, "number") &&
						write(instruction.dst, "number");
					break;
				case "STORE_PROPERTY":
					admitted =
						indexed &&
						read(instruction.key, "number") &&
						read(instruction.value, "number");
					break;
				case "LOAD_PROPERTY_STATIC_ARRAY_LENGTH":
					admitted = indexed && write(instruction.dst, "number");
					break;
				case "REQUIRE_COERCIBLE":
					admitted = indexed;
					break;
				case "ITERATOR_STEP":
					admitted =
						indexed &&
						write(instruction.valueDst, "number") &&
						write(instruction.doneDst, "boolean");
					break;
				case "LOAD_PROPERTY_STATIC":
				case "CREATE_NUMBER":
				case "CREATE_F64":
					admitted = write(instruction.dst, "number");
					break;
				case "CREATE_BOOLEAN":
					admitted = write(instruction.dst, "boolean");
					break;
				// The load can neither collect nor throw, so the region performs it on the register
				// itself; inside, only a numeric builtin's ignored receiver may name that register.
				case "LOAD_INTRINSIC":
					admitted =
						!kinds.has(instruction.dst) &&
						!inputs.has(instruction.dst) &&
						!written.has(instruction.dst);
					intrinsics.add(instruction.dst);
					break;
				// A region runs no JavaScript, so the entry loads each binding the loop does not
				// store once into its register, which reads inside then see as an input.
				case "LOAD_GLOBAL":
				case "LOAD_CAPTURED":
					if (slots.has(numericLoopSlotKey(instruction))) {
						admitted = bindingLoads && write(instruction.dst, "number");
						slotLoadRegisters.add(instruction.dst);
						break;
					}
					admitted = bindingLoads && representations[instruction.dst] === "boxed";
					bindings.add(instruction.dst);
					break;
				case "STORE_GLOBAL":
				case "STORE_CAPTURED":
					admitted =
						slots.has(numericLoopSlotKey(instruction)) && read(instruction.src, "number");
					break;
				case "THROW_IF_TDZ":
					admitted =
						bindings.has(instruction.src) ||
						(slotLoadRegisters.has(instruction.src) && read(instruction.src, "number"));
					break;
				case "STORE_PROPERTY_STATIC":
					admitted = read(instruction.value, "number");
					break;
				case "MOVE":
					admitted =
						read(instruction.src) && write(instruction.dst, kinds.get(instruction.src));
					break;
				case "BINARY":
					admitted =
						read(instruction.left, "number") &&
						read(instruction.right, "number") &&
						write(
							instruction.dst,
							NATIVE_NUMBER_BINARY_OPERATORS.has(instruction.operator)
								? "number"
								: "boolean",
						);
					break;
				case "UNARY":
					admitted =
						read(instruction.src, instruction.operator === "!" ? undefined : "number") &&
						write(instruction.dst, instruction.operator === "!" ? "boolean" : "number");
					break;
				case "JUMP_IF":
					admitted = read(instruction.cond);
					break;
				default:
					admitted = instruction.opcode === "JUMP";
			}
		const checkedNumber = entry.numberChecks?.get(ip);
		if (!admitted || (checkedNumber !== undefined && !read(checkedNumber, "number")))
			return undefined;
		const after = new Set(before);
		const entryLoad =
			((instruction.opcode === "LOAD_GLOBAL" ||
				instruction.opcode === "LOAD_CAPTURED" ||
				instruction.opcode === "LOAD_THIS" ||
				instruction.opcode === "LOAD_PROPERTY_STATIC" ||
				instruction.opcode === "LOAD_GLOBAL_PROPERTY" ||
				instruction.opcode === "LOAD_BOUND_FUNCTION_SLOT") &&
				bindings.has(instruction.dst) &&
				!(
					(instruction.opcode === "LOAD_GLOBAL" ||
						instruction.opcode === "LOAD_CAPTURED") &&
					slots.has(numericLoopSlotKey(instruction))
				)) ||
			(numericLoopEntryCheck(instruction) &&
				checked.has(numericLoopCheckResult(instruction)));
		if (!entryLoad)
			for (const register of vmInstructionWriteRegisters(instruction))
				after.add(register);
		for (const successor of numericLoopRegionSuccessors(instruction, ip, passed))
			join(successor, after);
	}
	// A move into a register read as a Number reads its source as one too.
	for (let changed = true; changed;) {
		changed = false;
		for (const ip of order) {
			const instruction = fn.instructions[ip]!;
			if (
				instruction.opcode === "MOVE" &&
				numericReads.has(instruction.dst) &&
				!numericReads.has(instruction.src)
			) {
				numericReads.add(instruction.src);
				changed = true;
			}
		}
	}
	const untypedInputs = [...inputs].filter(
		(register) => representations[register] === "boxed" && !numericReads.has(register),
	);
	const taggedOutputs =
		bindingLoads && !indexed
			? taggedLoopOutputs(fn, order, representations, untypedInputs)
			: untypedInputs.length === 0
				? new Set<number>()
				: undefined;
	if (taggedOutputs === undefined) return undefined;
	return {
		kinds,
		taggedOutputs,
		inputs,
		written,
		assignedAtExit: assigned.get(exitIp) ?? new Set(),
		assigned,
	};
}

function registersLiveAt(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	entryIp: number,
	registers: ReadonlySet<number>,
): ReadonlyArray<number> {
	return [...registers]
		.filter((register) => registerLiveAt(fn, body, entryIp, register))
		.sort((a, b) => a - b);
}

function numberRecordFields(
	fn: BytecodeFunction,
	order: ReadonlyArray<number>,
	inLoop: boolean,
): NativeNumberRecordRegionPlan["fields"] | undefined {
	const fields = new Map<
		number,
		{ readonly stringIndex: number; readonly icIndex: number; readonly stored: boolean }
	>();
	let accesses = 0;
	for (const ip of [...order].sort((a, b) => a - b)) {
		const instruction = fn.instructions[ip]!;
		if (instruction.opcode === "LOAD_PROPERTY_STATIC") {
			accesses++;
			if (!fields.has(instruction.stringIndex))
				fields.set(instruction.stringIndex, {
					stringIndex: instruction.stringIndex,
					icIndex: instruction.icIndex,
					stored: false,
				});
		} else if (instruction.opcode === "STORE_PROPERTY_STATIC") {
			accesses++;
			if (fields.get(instruction.stringIndex)?.stored !== true)
				fields.set(instruction.stringIndex, {
					stringIndex: instruction.stringIndex,
					icIndex: instruction.icIndex,
					stored: true,
				});
		}
	}
	if (accesses < (inLoop ? 2 : 4) || fields.size > NUMBER_RECORD_FIELD_LIMIT)
		return undefined;
	if (![...fields.values()].some((field) => field.stored)) {
		const builtin = order.some(
			(ip) => nativeNumericBuiltinInstruction(fn.instructions[ip]!) !== undefined,
		);
		const arithmetic = order.some((ip) => {
			const instruction = fn.instructions[ip]!;
			return (
				instruction.opcode === "BINARY" &&
				NATIVE_NUMBER_BINARY_OPERATORS.has(instruction.operator)
			);
		});
		// Existing pair/triple/quad projections already cover small linear read-only arithmetic.
		if (!builtin && ((!inLoop && accesses <= 4) || !arithmetic)) return undefined;
	}
	return Object.freeze([...fields.values()]);
}

export function numericLoopNumberRecordFields(
	fn: BytecodeFunction,
	ips: ReadonlyArray<number>,
	entryLoads: ReadonlySet<number>,
): NativeNumberRecordRegionPlan["fields"] | undefined {
	return numberRecordFields(
		fn,
		ips.filter((ip) => !entryLoads.has(ip)),
		true,
	);
}

/** The scalar dataflow must prove every Number test this view assumes. */
export function numericLoopNumberRecordView(
	fn: BytecodeFunction,
	members: ReadonlySet<number>,
) {
	let instructions: Array<BytecodeInstruction> | undefined;
	const numberChecks = new Map<number, number>();
	for (const ip of members) {
		const op = fn.instructions[ip]!;
		if (op.opcode !== "TYPEOF_COMPARE" || !members.has(ip + 1)) continue;
		const assumed = numberRecordAssumeNumber(fn, ip);
		if (assumed === undefined) continue;
		instructions ??= [...fn.instructions];
		[instructions[ip], instructions[ip + 1]] = assumed;
		numberChecks.set(ip, op.src);
	}
	return {
		fn: instructions === undefined ? fn : { ...fn, instructions },
		numberChecks,
	};
}

function admitNumberRecordRegion(
	fn: BytecodeFunction,
	view: BytecodeFunction,
	startIp: number,
	order: ReadonlyArray<number>,
	exitIp: number,
	fields: NativeNumberRecordRegionPlan["fields"],
	representations: ReadonlyArray<VmRegisterRepresentation>,
	body: NativeBodyFacts,
): NativeNumberRecordRegionPlan | undefined {
	const members = new Set(order);
	// Control enters only at the start: a later member's predecessors are all members.
	for (const ip of order) {
		if (ip === startIp) continue;
		const previous = fn.instructions[ip - 1];
		if (
			body.externalEntries.has(ip) ||
			body.branchSources.get(ip)?.some((source) => !members.has(source)) ||
			(!members.has(ip - 1) &&
				previous !== undefined &&
				previous.opcode !== "JUMP" &&
				previous.opcode !== "RETURN" &&
				previous.opcode !== "THROW")
		)
			return undefined;
	}
	const flow = numberRecordDataflow(view, order, exitIp, representations);
	if (flow === undefined) return undefined;
	// The exit resumes ordinary code, where subsequent Number tests can fail.
	const outputs = registersLiveAt(fn, body, exitIp, flow.written);
	const inputs = new Set(flow.inputs);
	for (const register of outputs) {
		const representation = representations[register];
		const kind = flow.kinds.get(register);
		if (
			kind === "number"
				? representation !== "number" &&
					representation !== "int32" &&
					representation !== "boxed"
				: representation !== "boolean" && representation !== "boxed"
		)
			return undefined;
		// A path that skips the write leaves the output with the value it entered with.
		if (!flow.assignedAtExit.has(register)) {
			if (numberRecordInputKind(representation) !== kind) return undefined;
			inputs.add(register);
		}
	}
	const claimedIps = [...order].sort((a, b) => a - b);
	return Object.freeze({
		id: startIp,
		object: (fn.instructions[startIp] as StaticPropertyLoad).object,
		exitIp,
		fields,
		inputs: Object.freeze([...inputs].sort((a, b) => a - b)),
		outputs: Object.freeze(outputs),
		claimedIps,
		borrowedRegisters: borrowedRegisters(fn, claimedIps, body),
		fallback: "original-instructions",
	});
}

function lowerNumberRecordRegion(
	fn: BytecodeFunction,
	startIp: number,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	body: NativeBodyFacts,
	conflicts: (ip: number) => boolean,
	inLoop: boolean,
): NativeNumberRecordRegionPlan | undefined {
	const first = fn.instructions[startIp];
	if (
		first?.opcode !== "LOAD_PROPERTY_STATIC" ||
		representations[first.object] !== "boxed"
	)
		return undefined;
	const closure = new Set<number>();
	const exits = new Set<number>();
	const pending = [startIp];
	const checks: Array<number> = [];
	let instructions: Array<BytecodeInstruction> | undefined;
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (closure.has(ip) || exits.has(ip)) continue;
		if (ip >= fn.instructions.length) return undefined;
		const op = instructions?.[ip] ?? fn.instructions[ip]!;
		if (
			op.opcode === "TYPEOF_COMPARE" &&
			closure.has(ip - 1) &&
			!body.jumpTargets.has(ip) &&
			!body.jumpTargets.has(ip + 1) &&
			!conflicts(ip) &&
			!conflicts(ip + 1)
		) {
			// Admission establishes the field's Number value before the region runs.
			// A failed admission still executes the original check and bailout.
			const check = numberRecordAdmittedCheck(fn, ip, first.object);
			if (check !== undefined) {
				instructions ??= [...fn.instructions];
				[instructions[ip], instructions[ip + 1]] = check;
				checks.push(ip);
			}
		}
		const admitted = instructions?.[ip] ?? op;
		if (
			conflicts(ip) ||
			!numberRecordInstruction(admitted, first.object) ||
			closure.size >= NUMBER_RECORD_INSTRUCTION_LIMIT
		) {
			exits.add(ip);
			continue;
		}
		closure.add(ip);
		pending.push(...numberRecordSuccessors(admitted, ip));
	}
	const view = instructions === undefined ? fn : { ...fn, instructions };
	if (closure.size < 4) return undefined;
	// Any member or closure exit can serve as the single exit of a smaller region.
	const candidates: Array<{
		readonly order: ReadonlyArray<number>;
		readonly exitIp: number;
		readonly fields: NativeNumberRecordRegionPlan["fields"];
	}> = [];
	for (const exitIp of [...closure, ...exits]) {
		if (exitIp === startIp || exitIp >= fn.instructions.length) continue;
		const order = numberRecordOrder(view, startIp, exitIp, (ip) => closure.has(ip));
		if (
			order !== undefined &&
			checks.some((ip) => order.includes(ip) && !order.includes(ip + 1))
		)
			continue;
		const fields =
			order === undefined ? undefined : numberRecordFields(fn, order, inLoop);
		if (order !== undefined && fields !== undefined)
			candidates.push({ order, exitIp, fields });
	}
	candidates.sort((a, b) => b.order.length - a.order.length || a.exitIp - b.exitIp);
	for (const { order, exitIp, fields } of candidates) {
		const plan = admitNumberRecordRegion(
			fn,
			view,
			startIp,
			order,
			exitIp,
			fields,
			representations,
			body,
		);
		if (plan !== undefined) return plan;
	}
	return undefined;
}

const NUMERIC_LOOP_INSTRUCTION_LIMIT = 128;
const FIXED_NUMERIC_LOOP_ACCESS_LIMIT = 32;

/**
 * Exact and contained TypedArray accesses, which a fixed-numeric region replaces: its
 * entry admits each view's storage itself, so it needs neither access's proof.
 */
function typedArrayElementPlan(kind: NativeInstructionPlan["kind"] | undefined): boolean {
	return (
		kind === "exact-typed-array-element" || kind === "contained-fixed-typed-array-element"
	);
}

// Their double lowering converts to int32 or divides, which a safe-integer iteration avoids.
// Sums, products and counters alone stay in doubles: their overflow checks cost about
// what the double arithmetic does, and a double element makes the entry pay a restart.
const INTEGER_LOOP_PROFITABLE_OPERATORS = new Set([
	"/",
	"%",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
]);

function integerLoopInstruction(instruction: BytecodeInstruction): boolean {
	switch (instruction.opcode) {
		case "CREATE_NUMBER":
		case "CREATE_F64":
			return Number.isSafeInteger(instruction.value) && !Object.is(instruction.value, -0);
		case "CREATE_BOOLEAN":
		case "MOVE":
		case "JUMP":
		case "JUMP_IF":
			return true;
		case "BINARY":
			return (
				NATIVE_NUMBER_BINARY_OPERATORS.has(instruction.operator) ||
				PROPERTY_REGION_COMPARE_OPERATORS.has(instruction.operator)
			);
		case "UNARY":
			return NUMBER_RECORD_UNARY_OPERATORS.has(instruction.operator);
		case "CALL_KNOWN":
		case "MATH_UNARY_NUMBER":
		case "MATH_BINARY_NUMBER": {
			const operation = nativeNumericBuiltinInstruction(instruction)?.operation;
			return operation === "Math.imul" || operation === "Math.clz32";
		}
		default:
			return false;
	}
}

/** A sole store followed only by local work, so a guard can never replay it. */
export function numericLoopHasTerminalStore(
	fn: BytecodeFunction,
	header: number,
	order: ReadonlyArray<number>,
	arithmetic: "number" | "checked-integer" = "number",
): boolean {
	const stores = order.filter((ip) => fn.instructions[ip]!.opcode === "STORE_PROPERTY");
	if (stores.length !== 1) return false;
	if (
		order.some((ip) =>
			numberRecordSuccessors(fn.instructions[ip]!, ip).some(
				(next) => next <= ip && next !== header,
			),
		)
	)
		return false;
	const members = new Set(order);
	const seen = new Set<number>();
	const pending = numberRecordSuccessors(fn.instructions[stores[0]!]!, stores[0]!);
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (ip === header || !members.has(ip) || seen.has(ip)) continue;
		seen.add(ip);
		const op = fn.instructions[ip]!;
		if (
			arithmetic === "checked-integer" &&
			((op.opcode === "BINARY" && ["+", "-", "*", "/", "%"].includes(op.operator)) ||
				(op.opcode === "UNARY" && ["-", "increment", "decrement"].includes(op.operator)))
		)
			return false;
		if (
			!integerLoopInstruction(op) &&
			!["LOAD_GLOBAL", "STORE_GLOBAL", "LOAD_CAPTURED", "THROW_IF_TDZ"].includes(
				op.opcode,
			)
		)
			return false;
		pending.push(...numberRecordSuccessors(op, ip));
	}
	return true;
}

/** Checked arithmetic must finish before a store, so a failure can resume its iteration. */
export function numericLoopSupportsCheckedIntegers(
	fn: BytecodeFunction,
	header: number,
	order: ReadonlyArray<number>,
): boolean {
	if (
		!order.some((ip) => {
			const op = fn.instructions[ip]!;
			return (
				(op.opcode === "BINARY" && INTEGER_LOOP_PROFITABLE_OPERATORS.has(op.operator)) ||
				(op.opcode === "UNARY" && op.operator === "~")
			);
		})
	)
		return false;
	if (
		!order.every((ip) => {
			const op = fn.instructions[ip]!;
			return (
				integerLoopInstruction(op) ||
				[
					"ITERATOR_STEP",
					"REQUIRE_COERCIBLE",
					"LOAD_PROPERTY",
					"STORE_PROPERTY",
					"TO_PROPERTY_KEY",
					"LOAD_PROPERTY_STATIC",
					"LOAD_PROPERTY_STATIC_ARRAY_LENGTH",
					"LOAD_GLOBAL",
					"LOAD_CAPTURED",
					"THROW_IF_TDZ",
				].includes(op.opcode)
			);
		})
	)
		return false;
	return (
		!order.some((ip) => fn.instructions[ip]!.opcode === "STORE_PROPERTY") ||
		numericLoopHasTerminalStore(fn, header, order, "checked-integer")
	);
}

/** Whether some path from an entry reaches `target` without running `avoided`. */
type NumericLoopBypass = (avoided: number, target: number) => boolean;

const numericLoopBypassCache = new WeakMap<
	NativeBodyFacts,
	WeakMap<ReadonlyArray<BytecodeInstruction>, Array<NumericLoopBypass | undefined>>
>();

/**
 * Reachability around a would-be loop header along the edges a loop's members follow,
 * from function entry and every external entry. A handler is entered from the
 * instructions it protects, so with `handled` the edges include those and a handler
 * entry is not an entry of its own.
 *
 * Loop shapes ask it about each predecessor of each header. Rather than walk the
 * function per header, each body records the lowest bound under which an entry reaches
 * each instruction through lower instructions only, which answers for most
 * predecessors before the header. Any other target searches backward, stopping at
 * the header, until it meets an entry or an instruction the bound reaches; behind a
 * back edge that search stays within the loop.
 */
function numericLoopBypass(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	handled: boolean,
): NumericLoopBypass {
	let byInstructions = numericLoopBypassCache.get(body);
	if (byInstructions === undefined) {
		byInstructions = new WeakMap();
		numericLoopBypassCache.set(body, byInstructions);
	}
	let cached = byInstructions.get(fn.instructions);
	if (cached === undefined) {
		cached = [];
		byInstructions.set(fn.instructions, cached);
	}
	const slot = handled ? 1 : 0;
	return (cached[slot] ??= computeNumericLoopBypass(fn, body, handled));
}

function computeNumericLoopBypass(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	handled: boolean,
): NumericLoopBypass {
	const count = fn.instructions.length;
	// Up to three successors per instruction: its handler, its jump target, the next one.
	const successors = new Int32Array(3 * count).fill(-1);
	const predecessorStart = new Int32Array(count + 1);
	for (let ip = 0; ip < count; ip++) {
		const instruction = fn.instructions[ip]!;
		const handler = handled ? body.handlerTargets[ip] : undefined;
		if (handler !== undefined && handler >= 0 && handler < count)
			successors[3 * ip] = handler;
		if (instruction.opcode !== "RETURN" && instruction.opcode !== "THROW") {
			if (
				(instruction.opcode === "JUMP" || instruction.opcode === "JUMP_IF") &&
				instruction.targetIp >= 0 &&
				instruction.targetIp < count
			)
				successors[3 * ip + 1] = instruction.targetIp;
			if (instruction.opcode !== "JUMP" && ip + 1 < count)
				successors[3 * ip + 2] = ip + 1;
		}
		for (let edge = 3 * ip; edge < 3 * ip + 3; edge++)
			if (successors[edge] !== -1) predecessorStart[successors[edge]! + 1]!++;
	}
	for (let ip = 0; ip < count; ip++) predecessorStart[ip + 1]! += predecessorStart[ip]!;
	const predecessors = new Int32Array(predecessorStart[count]!);
	const fill = predecessorStart.slice(0, count);
	for (let edge = 0; edge < successors.length; edge++)
		if (successors[edge] !== -1)
			predecessors[fill[successors[edge]!]!++] = Math.floor(edge / 3);
	const entry = new Uint8Array(count);
	if (count > 0) entry[0] = 1;
	for (const ip of body.externalEntries)
		if (ip < count && (!handled || !body.handlerEntries.has(ip))) entry[ip] = 1;
	// The smallest bound such that an entry reaches the instruction through instructions
	// no greater than it, so a path under any header above it avoids that header. An
	// edge into a lower instruction keeps the current bound, and one into a higher
	// instruction raises the bound to that instruction, so each instruction is settled
	// once, in bound order.
	const bound = new Int32Array(count).fill(count);
	for (let ip = 0; ip < count; ip++) if (entry[ip] === 1) bound[ip] = ip;
	const settle: Array<number> = [];
	for (let level = 0; level < count; level++) {
		if (bound[level] !== level) continue;
		settle.push(level);
		while (settle.length > 0) {
			const ip = settle.pop()!;
			for (let edge = 3 * ip; edge < 3 * ip + 3; edge++) {
				const next = successors[edge]!;
				if (next === -1) continue;
				const raised = Math.max(level, next);
				if (raised >= bound[next]!) continue;
				bound[next] = raised;
				if (raised === level) settle.push(next);
			}
		}
	}
	const seen = new Int32Array(count);
	let stamp = 0;
	return (avoided, target) => {
		if (target === avoided || target >= count) return false;
		if (bound[target]! < avoided) return true;
		if (stamp === 0x7fffffff) {
			seen.fill(0);
			stamp = 0;
		}
		const search = ++stamp;
		const pending = [target];
		while (pending.length > 0) {
			const ip = pending.pop()!;
			if (ip === avoided || seen[ip] === search) continue;
			if (entry[ip] === 1 || bound[ip]! < avoided) return true;
			seen[ip] = search;
			for (let edge = predecessorStart[ip]!; edge < predecessorStart[ip + 1]!; edge++)
				pending.push(predecessors[edge]!);
		}
		return false;
	};
}

export interface NativeNumericLoopShape {
	readonly members: ReadonlySet<number>;
	/** Members in an order that visits each after its forward predecessors within one iteration. */
	readonly order: ReadonlyArray<number>;
	readonly entryIp: number;
	/** The header of each loop nested in this one, with that loop's members. */
	readonly inner: ReadonlyMap<number, ReadonlySet<number>>;
}

/**
 * The loop headed at `header` when control enters it only through one jump to the
 * header and its body is acyclic apart from the edges back to the header, or with
 * `nested`, apart from the back edges of reducible loops inside it.
 *
 * With `handled`, the body may protect code with handlers whose code rejoins the loop.
 * Only an exception that an iteration of the original loop throws enters that code, so
 * it is not a member, and its jumps into the loop are not entries. A region never
 * throws: what would throw restarts the iteration in the original loop, where the
 * handler runs exactly as it would have.
 */
export function numericLoopShape(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	header: number,
	nested = false,
	handled = false,
): NativeNumericLoopShape | undefined {
	if (body.externalEntries.has(header)) return undefined;
	const predecessors = bytecodePredecessors(fn, body, header);
	if (!predecessors.some((source) => source >= header)) return undefined;
	// A back edge leaves an instruction that every path from an entry reaches through the
	// header.
	const outside = numericLoopBypass(fn, body, handled);
	const reach = new Set([header]);
	const backward = predecessors.filter((source) => !outside(header, source));
	if (backward.length === 0) return undefined;
	while (backward.length > 0) {
		const ip = backward.pop()!;
		if (reach.has(ip)) continue;
		if (reach.size >= NUMERIC_LOOP_INSTRUCTION_LIMIT) return undefined;
		reach.add(ip);
		backward.push(...bytecodePredecessors(fn, body, ip));
	}
	// Members are what an iteration reaches from the header without an exception.
	let members: Set<number> = reach;
	if (handled) {
		members = new Set<number>();
		const forward = [header];
		while (forward.length > 0) {
			const ip = forward.pop()!;
			if (members.has(ip) || !reach.has(ip)) continue;
			members.add(ip);
			for (const successor of numberRecordSuccessors(fn.instructions[ip]!, ip))
				if (successor !== header) forward.push(successor);
		}
	}
	let entryIp: number | undefined;
	for (const source of predecessors) {
		if (reach.has(source)) continue;
		const jump = fn.instructions[source]!;
		if (entryIp !== undefined || jump.opcode !== "JUMP") return undefined;
		entryIp = source;
	}
	if (entryIp === undefined) return undefined;
	for (const ip of reach) {
		if (ip === header) continue;
		if (
			(body.externalEntries.has(ip) &&
				(members.has(ip) || !body.handlerEntries.has(ip))) ||
			bytecodePredecessors(fn, body, ip).some((source) => !reach.has(source))
		)
			return undefined;
	}
	if (members !== reach) {
		// The original loop runs handler code between region entries, so that code may
		// not change a register an iteration reads but never writes, which the region
		// treats as invariant.
		const memberWrites = new Set([...members].flatMap((ip) => body.writes[ip]!));
		const memberReads = new Set([...members].flatMap((ip) => body.reads[ip]!));
		for (const ip of reach)
			if (
				!members.has(ip) &&
				body.writes[ip]!.some(
					(register) => memberReads.has(register) && !memberWrites.has(register),
				)
			)
				return undefined;
	}
	const order = numericLoopOrder(fn, header, members, nested);
	if (order === undefined) return undefined;
	const inner = numericLoopInnerBodies(fn, header, members, order);
	return inner === undefined ? undefined : { members, order, entryIp, inner };
}

/**
 * One iteration's members in topological order of its forward edges, when only edges
 * to the header close a cycle, or with `nested`, also edges back to an open inner header.
 */
export function numericLoopOrder(
	fn: BytecodeFunction,
	header: number,
	members: ReadonlySet<number>,
	nested = false,
): ReadonlyArray<number> | undefined {
	const state = new Map<number, "open" | "done">();
	const postorder: Array<number> = [];
	const visit = (ip: number): boolean => {
		const seen = state.get(ip);
		if (seen !== undefined) return seen === "done" || nested;
		state.set(ip, "open");
		for (const successor of numberRecordSuccessors(fn.instructions[ip]!, ip))
			if (successor !== header && members.has(successor) && !visit(successor))
				return false;
		state.set(ip, "done");
		postorder.push(ip);
		return true;
	};
	return visit(header) && postorder.length === members.size
		? postorder.reverse()
		: undefined;
}

/**
 * Each inner loop's members, keyed by its header, when every edge against the order
 * targets a header that dominates its source, so the inner loops are reducible.
 */
export function numericLoopInnerBodies(
	fn: BytecodeFunction,
	header: number,
	members: ReadonlySet<number>,
	order: ReadonlyArray<number>,
): Map<number, Set<number>> | undefined {
	const position = new Map(order.map((ip, index) => [ip, index]));
	const predecessors = new Map<number, Array<number>>();
	for (const ip of order)
		for (const successor of numberRecordSuccessors(fn.instructions[ip]!, ip))
			if (successor !== header && members.has(successor))
				predecessors.set(successor, [...(predecessors.get(successor) ?? []), ip]);
	const bodies = new Map<number, Set<number>>();
	for (const source of order)
		for (const target of numberRecordSuccessors(fn.instructions[source]!, source)) {
			if (
				target === header ||
				!members.has(target) ||
				position.get(target)! > position.get(source)!
			)
				continue;
			const reached = new Set<number>([header]);
			const pending = [header];
			while (pending.length > 0) {
				const ip = pending.pop()!;
				for (const successor of numberRecordSuccessors(fn.instructions[ip]!, ip))
					if (
						successor !== target &&
						successor !== header &&
						members.has(successor) &&
						!reached.has(successor)
					) {
						reached.add(successor);
						pending.push(successor);
					}
			}
			if (reached.has(source)) return undefined;
			const loop = bodies.get(target) ?? new Set([target]);
			const walk = [source];
			while (walk.length > 0) {
				const ip = walk.pop()!;
				if (loop.has(ip)) continue;
				loop.add(ip);
				walk.push(...(predecessors.get(ip) ?? []));
			}
			bodies.set(target, loop);
		}
	return bodies;
}

/** A register's value as `scale * index + offset`, or the constant `offset`. */
type NumericLoopIndexFact =
	| { readonly base: "constant"; readonly offset: number }
	| { readonly base: "index"; readonly scale: number; readonly offset: number };

/** A DataView key's bytes per index step; the bound keeps every byte key an exact double. */
const NUMERIC_LOOP_BYTE_SCALE_LIMIT = 0x10000;

function numericLoopOffset(value: number): boolean {
	return Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;
}

/** Loop invariants whose last write on the entry path is an offset-sized integer constant. */
function numericLoopEntryConstants(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	shape: NativeNumericLoopShape,
): Map<number, number> {
	const seen = new Set(
		shape.order.flatMap((ip) => vmInstructionWriteRegisters(fn.instructions[ip]!)),
	);
	const constants = new Map<number, number>();
	let cursor = shape.entryIp;
	const visited = new Set<number>();
	// Only a unique predecessor chain proves hoisted constants on every entry path.
	for (let work = 0; work < NUMERIC_LOOP_INSTRUCTION_LIMIT; work++) {
		if (body.externalEntries.has(cursor)) break;
		const predecessors = bytecodePredecessors(fn, body, cursor);
		if (predecessors.length !== 1) break;
		const ip = predecessors[0]!;
		if (shape.members.has(ip) || visited.has(ip)) break;
		visited.add(ip);
		const op = fn.instructions[ip]!;
		for (const register of vmInstructionWriteRegisters(op)) {
			if (seen.has(register)) continue;
			seen.add(register);
			if (
				(op.opcode === "CREATE_NUMBER" || op.opcode === "CREATE_F64") &&
				numericLoopOffset(op.value)
			)
				constants.set(register, op.value);
		}
		cursor = ip;
	}
	// A constant hoisted past an enclosing loop's header is still the register's only
	// write, and every entry path runs it before the loop: either the function's entry
	// chain holds it, or it dominates the loop's entry.
	for (const ip of shape.order)
		for (const register of vmInstructionReadRegisters(fn.instructions[ip]!)) {
			if (seen.has(register)) continue;
			seen.add(register);
			const writerIp = singleWriters(body).get(register);
			const writer = writerIp === undefined ? undefined : fn.instructions[writerIp];
			if (
				register >= fn.parameterCount &&
				(writer?.opcode === "CREATE_NUMBER" || writer?.opcode === "CREATE_F64") &&
				numericLoopOffset(writer.value) &&
				(functionEntryChain(fn, body).has(writerIp!) ||
					bytecodeDominates(fn, body, writerIp!, shape.entryIp))
			)
				constants.set(register, writer.value);
		}
	return constants;
}

/** A write of `src` plus a constant, as `+`, `-`, increment or decrement. */
function numericLoopConstantStep(
	op: BytecodeInstruction,
	constants: ReadonlyMap<number, number>,
): { readonly dst: number; readonly src: number; readonly offset: number } | undefined {
	if (
		op.opcode === "UNARY" &&
		(op.operator === "increment" || op.operator === "decrement")
	)
		return { dst: op.dst, src: op.src, offset: op.operator === "increment" ? 1 : -1 };
	if (op.opcode !== "BINARY" || (op.operator !== "+" && op.operator !== "-"))
		return undefined;
	const right = constants.get(op.right);
	if (right !== undefined)
		return { dst: op.dst, src: op.left, offset: op.operator === "+" ? right : -right };
	const left = constants.get(op.left);
	return left !== undefined && op.operator === "+"
		? { dst: op.dst, src: op.right, offset: left }
		: undefined;
}

function numericLoopIndexFacts(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	shape: NativeNumericLoopShape,
	index: number,
	keys: ReadonlyMap<number, number>,
): {
	/** Keys at the index plus an offset. */
	readonly offsets: ReadonlyMap<number, number>;
	/** Keys at any positive multiple of the index plus an offset. */
	readonly windows: ReadonlyMap<
		number,
		{ readonly scale: number; readonly offset: number }
	>;
	readonly increments: ReadonlyMap<number, number>;
} {
	const initial = new Map<number, NumericLoopIndexFact>([
		...[...numericLoopEntryConstants(fn, body, shape)].map(
			([register, offset]): [number, NumericLoopIndexFact] => [
				register,
				{ base: "constant", offset },
			],
		),
		[index, { base: "index", scale: 1, offset: 0 }],
	]);
	const before = new Map<number, Map<number, NumericLoopIndexFact>>([
		[shape.order[0]!, initial],
	]);
	const offsets = new Map<number, number>();
	const windows = new Map<number, { scale: number; offset: number }>();
	const increments = new Map<number, number>();
	for (const ip of shape.order) {
		const facts = new Map(before.get(ip));
		// Its forward predecessors miss what the inner loop's own iterations write.
		for (const member of shape.inner.get(ip) ?? [])
			for (const register of vmInstructionWriteRegisters(fn.instructions[member]!))
				facts.delete(register);
		const op = fn.instructions[ip]!;
		const keyRegister = keys.get(ip);
		if (keyRegister !== undefined) {
			const key = facts.get(keyRegister);
			if (key?.base === "index") {
				windows.set(ip, { scale: key.scale, offset: key.offset });
				if (key.scale === 1) offsets.set(ip, key.offset);
			}
		}
		let result: NumericLoopIndexFact | undefined;
		if (
			(op.opcode === "CREATE_NUMBER" || op.opcode === "CREATE_F64") &&
			numericLoopOffset(op.value)
		)
			result = { base: "constant", offset: op.value };
		else if (
			op.opcode === "MOVE" ||
			(op.opcode === "UNARY" && (op.operator === "tonumeric" || op.operator === "+"))
		)
			result = facts.get(op.src);
		else if (op.opcode === "TO_PROPERTY_KEY") result = facts.get(op.key);
		else if (
			op.opcode === "UNARY" &&
			(op.operator === "increment" || op.operator === "decrement")
		) {
			const source = facts.get(op.src);
			const step = op.operator === "increment" ? 1 : -1;
			if (source !== undefined && numericLoopOffset(source.offset + step))
				result = { ...source, offset: source.offset + step };
		} else if (op.opcode === "BINARY" && (op.operator === "+" || op.operator === "-")) {
			const left = facts.get(op.left),
				right = facts.get(op.right);
			if (
				left !== undefined &&
				right !== undefined &&
				(right.base === "constant" || (left.base === "constant" && op.operator === "+"))
			) {
				const offset =
					op.operator === "+" ? left.offset + right.offset : left.offset - right.offset;
				const indexed =
					left.base === "index" ? left : right.base === "index" ? right : undefined;
				if (numericLoopOffset(offset))
					result =
						indexed === undefined
							? { base: "constant", offset }
							: { base: "index", scale: indexed.scale, offset };
			}
		} else if (op.opcode === "BINARY" && op.operator === "*") {
			const left = facts.get(op.left),
				right = facts.get(op.right);
			const factor =
				right?.base === "constant" ? right : left?.base === "constant" ? left : undefined;
			const scaled = factor === right ? left : right;
			const offset = (scaled?.offset ?? 0) * (factor?.offset ?? 0);
			if (
				factor !== undefined &&
				scaled !== undefined &&
				factor.offset > 0 &&
				numericLoopOffset(offset)
			)
				result =
					scaled.base === "constant"
						? { base: "constant", offset }
						: scaled.scale * factor.offset <= NUMERIC_LOOP_BYTE_SCALE_LIMIT
							? { base: "index", scale: scaled.scale * factor.offset, offset }
							: undefined;
		}
		if (
			result?.base === "index" &&
			result.scale === 1 &&
			result.offset !== 0 &&
			(op.opcode === "BINARY" ||
				(op.opcode === "UNARY" &&
					(op.operator === "increment" || op.operator === "decrement")))
		)
			increments.set(ip, result.offset);
		for (const register of vmInstructionWriteRegisters(op)) facts.delete(register);
		if (result !== undefined && "dst" in op) facts.set(op.dst, result);
		for (const successor of numberRecordSuccessors(op, ip)) {
			if (successor === shape.order[0] || !shape.members.has(successor)) continue;
			const incoming = before.get(successor);
			if (incoming === undefined) before.set(successor, new Map(facts));
			else
				for (const [register, fact] of incoming) {
					const other = facts.get(register);
					if (
						other?.base !== fact.base ||
						other.offset !== fact.offset ||
						(other.base === "index" &&
							fact.base === "index" &&
							other.scale !== fact.scale)
					)
						incoming.delete(register);
				}
		}
	}
	return { offsets, windows, increments };
}

/** Only proven builtin identities whose numeric bodies cannot call user code or collect. */
export function nativeNumericBuiltinInstruction(instruction: BytecodeInstruction):
	| {
			readonly operation: string;
			readonly resultKind: NativeNumberRecordKind;
			readonly arguments: ReadonlyArray<
				Extract<DecodedVmValueOperand, { kind: "register" | "number" }>
			>;
	  }
	| undefined {
	if (instruction.opcode === "MATH_UNARY_NUMBER")
		return {
			operation: instruction.operation,
			resultKind: "number",
			arguments: [{ kind: "register", register: instruction.src }],
		};
	if (instruction.opcode === "MATH_BINARY_NUMBER")
		return {
			operation: instruction.operation,
			resultKind: "number",
			arguments: [
				{ kind: "register", register: instruction.left },
				{ kind: "register", register: instruction.right },
			],
		};
	if (
		instruction.opcode !== "CALL_KNOWN" ||
		instruction.construct ||
		instruction.argumentMode !== undefined ||
		(instruction.specialized !== undefined &&
			(!NUMBER_PREDICATES.has(instruction.operation) ||
				instruction.specialized !== instruction.operation))
	)
		return undefined;
	if (NUMBER_PREDICATES.has(instruction.operation)) {
		const first = instruction.arguments[0];
		const argument = first === undefined ? undefined : decodeVmValueOperand(first);
		return {
			operation: instruction.operation,
			resultKind: "boolean",
			arguments:
				argument?.kind === "register" || argument?.kind === "number" ? [argument] : [],
		};
	}
	const arity = nativeMathNumberArity(
		instruction.operation,
		instruction.arguments.length,
	);
	if (arity === undefined) return undefined;
	const arguments_ = Array.from({ length: arity }, (_, index) => {
		const operand = instruction.arguments[index];
		const value =
			operand === undefined
				? { kind: "undefined" as const }
				: decodeVmValueOperand(operand);
		if (value.kind === "undefined") return { kind: "number" as const, value: NaN };
		if (value.kind === "null" || value.kind === "boolean")
			return {
				kind: "number" as const,
				value: value.kind === "boolean" && value.value ? 1 : 0,
			};
		return value;
	});
	return arguments_.every(
		(argument) => argument.kind === "register" || argument.kind === "number",
	)
		? { operation: instruction.operation, resultKind: "number", arguments: arguments_ }
		: undefined;
}

/**
 * The guarded Math calls a region may perform as builtins, by instruction: each one's
 * operation and callee register. Mutable primordials leave the callee a loaded value,
 * so only an entry that checks it can stand in for the locked world's known call.
 */
export function numericLoopBuiltinCallCandidates(
	fn: BytecodeFunction,
	plans: (ip: number) => NativeInstructionPlan | undefined,
): ReadonlyMap<
	number,
	{ readonly operation: string; readonly arity: 1 | 2; readonly callee: number }
> {
	const candidates = new Map<
		number,
		{ operation: string; arity: 1 | 2; callee: number }
	>();
	for (const [ip, op] of fn.instructions.entries()) {
		const plan = plans(ip);
		const operation =
			plan?.kind === "call" ? plan.guardedBuiltinCall?.operation : undefined;
		if (op.opcode !== "CALL" || operation === undefined) continue;
		const arity = nativeGuardedMathArity(operation, op.arguments.length);
		const callee = decodeVmValueOperand(op.callee);
		if (arity !== undefined && callee.kind === "register")
			candidates.set(ip, { operation, arity, callee: callee.register });
	}
	return candidates;
}

/**
 * The function as a region whose entry admitted `calls` sees it: each guarded call
 * becomes the known call of its operation, which reads neither its callee nor its
 * receiver.
 */
export function numericLoopBuiltinCallView(
	fn: BytecodeFunction,
	calls: ReadonlyMap<number, { readonly operation: string }>,
): BytecodeFunction {
	if (calls.size === 0) return fn;
	return {
		...fn,
		instructions: fn.instructions.map((op, ip) => {
			const call = calls.get(ip);
			if (call === undefined) return op;
			if (op.opcode !== "CALL") throw new Error("Invalid numeric loop builtin call");
			return {
				opcode: "CALL_KNOWN",
				dst: op.dst,
				thisValue: op.thisValue,
				argumentCount: op.argumentCount,
				arguments: op.arguments,
				operation: call.operation,
			};
		}),
	};
}

/**
 * The typed array kind each register is expected to hold: the one global
 * constructor every write to it names, or Int32Array for a view passed to
 * Atomics.wait or Atomics.notify. The region checks each predicted kind on
 * entry, so a reassigned register or a replaced global constructor only takes
 * the generic path.
 */
function predictedTypedArrayKinds(
	fn: BytecodeFunction,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
): ReadonlyMap<number, CompilerNumericTypedArrayKind> {
	const writers = new Map<number, Array<BytecodeInstruction>>();
	const kinds = new Map<number, CompilerNumericTypedArrayKind>();
	for (const op of fn.instructions) {
		if (
			op.opcode === "CALL_KNOWN" &&
			(op.operation === "Atomics.wait" || op.operation === "Atomics.notify") &&
			op.arguments[0] !== undefined
		) {
			// Of the two waitable view kinds, only Int32Array stores Numbers.
			const view = decodeVmValueOperand(op.arguments[0]);
			if (view.kind === "register") kinds.set(view.register, "Int32Array");
		}
		for (const register of vmInstructionWriteRegisters(op))
			writers.set(register, [...(writers.get(register) ?? []), op]);
	}
	const only = <T>(values: ReadonlyArray<T | undefined>): T | undefined =>
		values.length > 0 && values.every((value) => value === values[0])
			? values[0]
			: undefined;
	const named = (register: number) =>
		only(
			(writers.get(register) ?? []).map((op) => {
				if (op.opcode !== "LOAD_GLOBAL_PROPERTY") return undefined;
				const name = String.fromCharCode(...(stringConstants[op.nameStringIndex] ?? []));
				return coreNumericTypedArrayKind(name);
			}),
		);
	for (const [register, ops] of writers) {
		const kind = only(
			ops.map((op) => {
				if (op.opcode !== "CONSTRUCT") return undefined;
				const callee = decodeVmValueOperand(op.callee);
				return callee.kind === "register" ? named(callee.register) : undefined;
			}),
		);
		if (kind !== undefined) kinds.set(register, kind);
	}
	return kinds;
}

function withExpectedViewKinds(
	plan: NativeNumericLoopRegionPlan,
	kinds: ReadonlyMap<number, CompilerNumericTypedArrayKind>,
): NativeNumericLoopRegionPlan {
	if (plan.kind !== "fixed-numeric" || (plan.records?.length ?? 0) > 0) return plan;
	return {
		...plan,
		views: plan.views.map((view) => {
			const expectedKind = kinds.get(view.object);
			return expectedKind === undefined ||
				view.text === true ||
				view.byteScale !== undefined ||
				view.lentOnly === true
				? view
				: { ...view, expectedKind };
		}),
	};
}

/**
 * Element registers whose every use reads one of the element's own fields or moves
 * it to another such register; anything else keeps the element a Number.
 */
function numericLoopRecords(
	fn: BytecodeFunction,
	shape: NativeNumericLoopShape,
	elements: ReadonlyArray<number>,
): Set<number> | undefined {
	const writers = new Map<number, number>();
	for (const ip of shape.order)
		for (const register of vmInstructionWriteRegisters(fn.instructions[ip]!))
			writers.set(register, (writers.get(register) ?? 0) + 1);
	const candidates = new Set<number>();
	for (const register of elements)
		if (writers.get(register) === 1) candidates.add(register);
	for (let changed = true; changed;) {
		changed = false;
		for (const ip of shape.order) {
			const op = fn.instructions[ip]!;
			if (
				op.opcode === "MOVE" &&
				candidates.has(op.src) &&
				!candidates.has(op.dst) &&
				writers.get(op.dst) === 1
			) {
				candidates.add(op.dst);
				changed = true;
			}
		}
	}
	const fieldReads = new Set<number>();
	for (const ip of shape.order) {
		const op = fn.instructions[ip]!;
		for (const register of vmInstructionReadRegisters(op)) {
			if (!candidates.has(register)) continue;
			if (op.opcode === "LOAD_PROPERTY_STATIC" && op.object === register) {
				fieldReads.add(register);
				continue;
			}
			if (op.opcode === "MOVE" && candidates.has(op.dst)) continue;
			// Destructuring's check passes for every element the region admits as an object.
			if (op.opcode === "REQUIRE_COERCIBLE") continue;
			candidates.delete(register);
		}
	}
	// A dropped candidate may have been the source of a kept move.
	for (const ip of shape.order) {
		const op = fn.instructions[ip]!;
		if (op.opcode === "MOVE" && candidates.has(op.dst) && !candidates.has(op.src))
			return undefined;
	}
	for (const register of candidates)
		if (
			!fieldReads.has(register) &&
			!shape.order.some((ip) => {
				const op = fn.instructions[ip]!;
				return op.opcode === "MOVE" && op.src === register;
			})
		)
			candidates.delete(register);
	return candidates;
}

/** The index a counted loop compares and steps, with each access's offset from it. */
function fixedNumericLoopCounter(
	fn: BytecodeFunction,
	shape: NativeNumericLoopShape,
	body: NativeBodyFacts,
	lengthLoads: ReadonlySet<number>,
	memory: ReadonlyArray<NumericLoopAccess>,
	bindings: NumericLoopBindings,
):
	| {
			readonly counter: NativeNumericLoopCounter;
			readonly offsets: ReadonlyMap<number, number>;
			readonly windows: ReadonlyMap<
				number,
				{ readonly scale: number; readonly offset: number }
			>;
			readonly lengthLoad?: {
				readonly ip: number;
				readonly object: number;
				readonly dst: number;
			};
	  }
	| undefined {
	// Before comparing, the header may reload a view's length, which no region instruction
	// can change, and step either operand by a constant, as `i + 1 < a.length` does. Its
	// entry loads, such as `this.data` in `i < this.data.length`, happen before the loop.
	const constants = numericLoopEntryConstants(fn, body, shape);
	let lengthLoad: { ip: number; object: number; dst: number } | undefined;
	let step: { ip: number; dst: number; src: number; offset: number } | undefined;
	let comparisonIp: number | undefined;
	let scanned = 0;
	for (const [position, ip] of shape.order.entries()) {
		const op = fn.instructions[ip]!;
		if (ip !== shape.order[0]! + position) return undefined;
		if (
			numericLoopBindingInstruction(fn, ip, bindings) &&
			op.opcode !== "STORE_GLOBAL" &&
			op.opcode !== "STORE_CAPTURED" &&
			!(
				(op.opcode === "LOAD_GLOBAL" || op.opcode === "LOAD_CAPTURED") &&
				bindings.slots.has(numericLoopSlotKey(op))
			)
		)
			continue;
		if (++scanned > 4) return undefined;
		if (op.opcode === "BINARY" && ["<", "<=", ">", ">="].includes(op.operator)) {
			comparisonIp = ip;
			break;
		}
		if (
			lengthLoad === undefined &&
			lengthLoads.has(ip) &&
			(op.opcode === "LOAD_PROPERTY_STATIC" ||
				op.opcode === "LOAD_PROPERTY_STATIC_ARRAY_LENGTH")
		) {
			lengthLoad = { ip, object: op.object, dst: op.dst };
			continue;
		}
		if (
			(op.opcode === "CREATE_NUMBER" || op.opcode === "CREATE_F64") &&
			numericLoopOffset(op.value)
		) {
			constants.set(op.dst, op.value);
			continue;
		}
		const constantStep =
			step === undefined ? numericLoopConstantStep(op, constants) : undefined;
		if (constantStep === undefined) return undefined;
		step = { ip, ...constantStep };
	}
	const comparison =
		comparisonIp === undefined ? undefined : fn.instructions[comparisonIp];
	if (comparisonIp === undefined || comparison?.opcode !== "BINARY") return undefined;
	if (
		step !== undefined &&
		((comparison.left !== step.dst && comparison.right !== step.dst) ||
			shape.order.some((ip) => ip !== step.ip && body.writes[ip]!.includes(step.dst)))
	)
		return undefined;
	const operand = (register: number) =>
		register === step?.dst
			? { register: step.src, offset: step.offset }
			: { register, offset: 0 };
	const writtenInLoop = (register: number) =>
		shape.order.some(
			(ip) => ip !== lengthLoad?.ip && body.writes[ip]!.includes(register),
		);
	const left = operand(comparison.left);
	const right = operand(comparison.right);
	const leftWritten = writtenInLoop(left.register);
	const rightWritten = writtenInLoop(right.register);
	if (leftWritten === rightWritten) return undefined;
	const index = leftWritten ? left.register : right.register;
	const bound = leftWritten ? right.register : left.register;
	// `index + a < bound + b` continues exactly while `index < bound + (b - a)`.
	const limitOffset = leftWritten
		? right.offset - left.offset
		: left.offset - right.offset;
	if (!numericLoopOffset(limitOffset)) return undefined;
	if (lengthLoad !== undefined && bound !== lengthLoad.dst) return undefined;
	const branch = fn.instructions[comparisonIp + 1];
	if (
		branch?.opcode !== "JUMP_IF" ||
		branch.cond !== comparison.dst ||
		!shape.members.has(branch.targetIp) ||
		shape.members.has(comparisonIp + 2)
	)
		return undefined;
	const { offsets, windows, increments } = numericLoopIndexFacts(
		fn,
		body,
		shape,
		index,
		new Map(memory.map((access) => [access.ip, access.op.key])),
	);
	const indexWrites = shape.order.filter((ip) =>
		vmInstructionWriteRegisters(fn.instructions[ip]!).includes(index),
	);
	if (indexWrites.length !== 1) return undefined;
	const update = fn.instructions[indexWrites[0]!]!;
	if (update.opcode !== "MOVE") return undefined;
	const candidates = [...increments].filter(([ip]) => {
		const op = fn.instructions[ip]!;
		return "dst" in op && op.dst === update.src;
	});
	if (candidates.length !== 1) return undefined;
	const [incrementIp, stride] = candidates[0]!;
	if (
		[...shape.inner.values()].some(
			(loop) => loop.has(incrementIp) || loop.has(indexWrites[0]!),
		)
	)
		return undefined;
	const ascending = leftWritten
		? comparison.operator === "<" || comparison.operator === "<="
		: comparison.operator === ">" || comparison.operator === ">=";
	if (ascending !== stride > 0) return undefined;
	const increment = fn.instructions[incrementIp]!;
	if (!("dst" in increment) || increment.dst === index) return undefined;
	if (
		update.src !== increment.dst ||
		shape.order.indexOf(indexWrites[0]!) <= shape.order.indexOf(incrementIp)
	)
		return undefined;
	// Every access sees this iteration's index, so none may follow the increment.
	const afterIncrement = new Set<number>();
	const following = numberRecordSuccessors(increment, incrementIp);
	while (following.length > 0) {
		const ip = following.pop()!;
		if (ip === shape.order[0] || !shape.members.has(ip) || afterIncrement.has(ip))
			continue;
		afterIncrement.add(ip);
		following.push(...numberRecordSuccessors(fn.instructions[ip]!, ip));
	}
	if (memory.some(({ ip }) => afterIncrement.has(ip))) return undefined;
	if (
		shape.order.some(
			(ip) =>
				ip !== incrementIp &&
				vmInstructionWriteRegisters(fn.instructions[ip]!).includes(increment.dst),
		)
	)
		return undefined;
	for (const required of [incrementIp, indexWrites[0]!]) {
		const pending = [branch.targetIp],
			seen = new Set<number>();
		while (pending.length > 0) {
			const ip = pending.pop()!;
			if (ip === shape.order[0]) return undefined;
			if (ip === required || seen.has(ip) || !shape.members.has(ip)) continue;
			seen.add(ip);
			pending.push(...numberRecordSuccessors(fn.instructions[ip]!, ip));
		}
	}
	return {
		counter: {
			index,
			bound,
			...(lengthLoad === undefined ? {} : { boundObject: lengthLoad.object }),
			comparison: comparisonIp,
			limitOffset,
			stride,
		},
		offsets,
		windows,
		...(lengthLoad === undefined ? {} : { lengthLoad }),
	};
}

interface NumericLoopAccess {
	readonly ip: number;
	readonly op:
		| Extract<BytecodeInstruction, { opcode: "LOAD_PROPERTY" | "STORE_PROPERTY" }>
		| {
				readonly opcode: "LOAD_PROPERTY";
				readonly object: number;
				readonly key: number;
				readonly dst: number;
		  }
		| {
				readonly opcode: "STORE_PROPERTY";
				readonly object: number;
				readonly key: number;
				readonly value: number;
		  };
	readonly text?: true;
	readonly data?: NativeDataViewCall;
}

/**
 * Calls whose callee every write loads from the call's receiver by a DataView accessor's
 * name; a region's entry proves that name selects the intrinsic.
 */
function numericLoopDataViewCalls(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	callPlan: (ip: number) => NativeInstructionPlan | undefined,
	writers: ReadonlyMap<number, ReadonlyArray<BytecodeInstruction>>,
): ReadonlyMap<number, NativeDataViewCall> {
	const calls = new Map<number, NativeDataViewCall>();
	for (const ip of body.callIps) {
		const call = fn.instructions[ip]!;
		if (call.opcode !== "CALL" || call.callee === call.thisValue) continue;
		const names = new Set(
			(writers.get(call.callee) ?? []).map((writer) =>
				writer.opcode === "LOAD_PROPERTY_STATIC" && writer.object === call.thisValue
					? String.fromCharCode(...(stringConstants[writer.stringIndex] ?? []))
					: undefined,
			),
		);
		const [method] = names;
		const accessor =
			names.size === 1 && method !== undefined
				? nativeDataViewAccessor(method)
				: undefined;
		const plan = callPlan(ip);
		const [key, value] = call.arguments;
		const littleEndian = call.arguments[accessor?.set === true ? 2 : 1];
		if (
			accessor === undefined ||
			(plan !== undefined &&
				(plan.kind !== "call" ||
					plan.guardedBuiltinCall?.operation !== `DataView.prototype.${method}`)) ||
			call.arguments.length < (accessor.set ? 2 : 1) ||
			call.arguments.length > (accessor.set ? 3 : 2) ||
			// Keys are counted registers; a stored value is a Number, and the region folds a
			// constant byte order, which no string spells.
			key === undefined ||
			decodeVmValueOperand(key).kind !== "register" ||
			(accessor.set &&
				decodeVmValueOperand(value!).kind !== "register" &&
				decodeVmValueOperand(value!).kind !== "number") ||
			(littleEndian !== undefined &&
				decodeVmValueOperand(littleEndian).kind === "string") ||
			// A setter's result is undefined, which no region register holds.
			(accessor.set && registersLiveAt(fn, body, ip + 1, new Set([call.dst])).length > 0)
		)
			continue;
		calls.set(ip, { ip, ...accessor });
	}
	return calls;
}

/**
 * Calls of C library bindings whose scalar entry lends views, and otherwise takes
 * Numbers and Booleans, which convert without a guard. A region admits each view
 * at entry, so its iterations call C with the storage directly; nothing inside can
 * restart an iteration, which would repeat the call.
 */
/**
 * Whether a C integer parameter receives `operand` exactly: a constant in its range, or
 * a register its facts prove holds only integers that fit, so no conversion can fail.
 */
export function ffiIntegerArgumentFits(
	operand: number,
	type: Extract<FfiScalarValue, { kind: "integer" }>,
	facts: InstructionFacts | undefined,
	representation: VmRegisterRepresentation | undefined,
): boolean {
	const minimum = type.signed ? -(2 ** (type.bits - 1)) : 0;
	const maximum = type.signed ? 2 ** (type.bits - 1) - 1 : 2 ** type.bits - 1;
	const decoded = decodeVmValueOperand(operand);
	if (decoded.kind === "number")
		return (
			Number.isInteger(decoded.value) &&
			decoded.value >= minimum &&
			decoded.value <= maximum
		);
	if (decoded.kind !== "register") return false;
	if (
		type.signed &&
		type.bits === 32 &&
		(representation === "int32" || instructionInputIsInt32(facts, decoded.register))
	)
		return true;
	const range = instructionInputIntegerRange(facts, decoded.register);
	return (
		range?.exactSafeIntegers === true &&
		range.minimum >= minimum &&
		range.maximum <= maximum
	);
}

export function numericLoopForeignCalls(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	callPlan: (ip: number) => NativeInstructionPlan | undefined,
	facts: (ip: number) => InstructionFacts | undefined,
	representations: ReadonlyArray<VmRegisterRepresentation>,
): ReadonlyMap<number, FfiScalarEntry> {
	const calls = new Map<number, FfiScalarEntry>();
	for (const ip of body.callIps) {
		const call = fn.instructions[ip]!;
		if (call.opcode !== "CALL") continue;
		const plan = callPlan(ip);
		const scalar = plan?.kind === "call" ? plan.foreignCall?.scalar : undefined;
		if (
			scalar === undefined ||
			!scalar.parameters.some((parameter) => parameter.kind === "view") ||
			call.arguments.length < scalar.parameters.length ||
			!scalar.parameters.every((parameter, index) => {
				const argument = call.arguments[index]!;
				const operand = decodeVmValueOperand(argument);
				// A conversion that could fail would restart an iteration after C ran.
				if (parameter.kind === "integer")
					return ffiIntegerArgumentFits(
						argument,
						parameter,
						facts(ip),
						operand.kind === "register" ? representations[operand.register] : undefined,
					);
				return (
					operand.kind === "register" ||
					(parameter.kind === "number" && operand.kind === "number") ||
					(parameter.kind === "boolean" && operand.kind === "boolean")
				);
			}) ||
			// An undefined result is no region value, so nothing may read it.
			(scalar.result.kind === "undefined" &&
				registersLiveAt(fn, body, ip + 1, new Set([call.dst])).length > 0)
		)
			continue;
		calls.set(ip, scalar);
	}
	return calls;
}

/** The `charCodeAt` call at `ip` as a read of its receiver's code unit. */
export function numericLoopCodeUnitRead(
	fn: BytecodeFunction,
	ip: number,
	codeUnitReads: ReadonlySet<number>,
) {
	const call = fn.instructions[ip];
	if (call?.opcode !== "CALL" && call?.opcode !== "CALL_KNOWN") return undefined;
	if (
		call.opcode === "CALL"
			? !codeUnitReads.has(ip)
			: call.operation !== "String.prototype.charCodeAt" ||
				call.construct ||
				call.argumentMode !== undefined
	)
		return undefined;
	if (
		call.arguments.length !== 1 ||
		decodeVmValueOperand(call.thisValue).kind !== "register"
	)
		return undefined;
	const key = call.arguments[0]!;
	const operand = decodeVmValueOperand(key);
	if (operand.kind !== "register" && operand.kind !== "number") return undefined;
	return {
		object: call.thisValue,
		key,
		dst: call.dst,
		callee: call.opcode === "CALL" ? call.callee : undefined,
	};
}

/**
 * The loads whose only use is as the callee of a code unit read or DataView accessor
 * call, which a region skips.
 */
export function numericLoopCallMethods(
	fn: BytecodeFunction,
	order: ReadonlyArray<number>,
	codeUnitReads: ReadonlySet<number>,
	dataViewCalls: ReadonlyMap<number, NativeDataViewCall> = new Map(),
): ReadonlySet<number> {
	const callees = new Set(
		order.flatMap((ip) => {
			const call = fn.instructions[ip];
			if (dataViewCalls.has(ip) && call?.opcode === "CALL") return [call.callee];
			const read = numericLoopCodeUnitRead(fn, ip, codeUnitReads);
			return read?.callee === undefined ? [] : [read.callee];
		}),
	);
	return new Set(
		order.filter((ip) => {
			const op = fn.instructions[ip]!;
			return op.opcode === "LOAD_PROPERTY_STATIC" && callees.has(op.dst);
		}),
	);
}

/**
 * What a numeric loop region reads from outside its registers. Nothing in a region runs
 * JavaScript or stores a named property, so the entry performs each invariant load once
 * into its register: a binding the loop does not store, `this`, a global name or static
 * property of an object the loop never replaces, a slot of a bound function it never
 * replaces, and an inlined call's callee or bound function check. Mutable bindings live
 * in region locals until an exit or restart. The getter a probe finds is invariant the
 * same way, so a guarded inline of it reads its body's bindings once at the entry too.
 */
interface NumericLoopBindings {
	/** Registers the entry loads an unchanging value into. */
	readonly invariant: ReadonlySet<number>;
	/** One access site per binding kept in a local. */
	readonly slots: ReadonlyMap<number | string, number>;
	/** Registers the loop loads a slot kept in a local into. */
	readonly slotLoads: ReadonlySet<number>;
	/** Static property, global name and bound function slot loads the entry performs. */
	readonly loads: ReadonlySet<number>;
	/** Callee checks and getter probes the entry performs, whose results only select branches. */
	readonly guards: ReadonlySet<number>;
}

function numericLoopBindings(
	fn: BytecodeFunction,
	shape: NativeNumericLoopShape,
	body: NativeBodyFacts,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	// Static loads whose key names an ordinary property the region never stores.
	invariantLoadCandidates: ReadonlySet<number>,
): NumericLoopBindings | undefined {
	const writers = new Map<number, number>();
	for (const ip of shape.order)
		for (const register of vmInstructionWriteRegisters(fn.instructions[ip]!))
			writers.set(register, (writers.get(register) ?? 0) + 1);
	const writesElsewhere = (ip: number, register: number) =>
		(writers.get(register) ?? 0) >
		(vmInstructionWriteRegisters(fn.instructions[ip]!).includes(register) ? 1 : 0);
	const slots = new Map<number | string, number>();
	for (const ip of shape.order) {
		const op = fn.instructions[ip]!;
		if (op.opcode === "STORE_CAPTURED" || op.opcode === "LOAD_CAPTURED") {
			// The entry can only resolve outer cells: a function may create its own
			// environment lazily after the loop starts.
			if (fn.capturedCount > 0 || op.ownerFunctionIndex < 0) return undefined;
		}
		if (op.opcode === "STORE_GLOBAL" || op.opcode === "STORE_CAPTURED")
			slots.set(numericLoopSlotKey(op), ip);
		else if (
			op.opcode === "LOAD_GLOBAL" &&
			writesElsewhere(ip, op.dst) &&
			!slots.has(op.index)
		)
			slots.set(op.index, ip);
	}
	const invariant = new Set<number>();
	const slotLoads = new Set<number>();
	const loads = new Set<number>();
	for (const ip of shape.order) {
		const op = fn.instructions[ip]!;
		if (
			(op.opcode === "LOAD_GLOBAL" || op.opcode === "LOAD_CAPTURED") &&
			slots.has(numericLoopSlotKey(op))
		) {
			slotLoads.add(op.dst);
			continue;
		}
		// A derived constructor's `this` stays uninitialized until `super()` returns.
		if (op.opcode === "LOAD_THIS") {
			if (!fn.isDerivedConstructor && !writesElsewhere(ip, op.dst)) invariant.add(op.dst);
			continue;
		}
		// Like a static load, a global name the entry resolves to a data property without
		// running code keeps that value while nothing inside stores it.
		if (op.opcode === "LOAD_GLOBAL_PROPERTY") {
			if (invariantLoadCandidates.has(ip) && !writesElsewhere(ip, op.dst)) {
				loads.add(ip);
				invariant.add(op.dst);
			}
			continue;
		}
		if (op.opcode !== "LOAD_GLOBAL" && op.opcode !== "LOAD_CAPTURED") continue;
		if (writesElsewhere(ip, op.dst)) return undefined;
		invariant.add(op.dst);
	}
	const unchanged = (register: number) =>
		representations[register] === "boxed" &&
		(!writers.has(register) || invariant.has(register));
	const onlySelectsBranches = (register: number) =>
		!shape.order.some((other) => {
			const use = fn.instructions[other]!;
			return (
				vmInstructionReadRegisters(use).includes(register) &&
				!(use.opcode === "JUMP_IF" && use.cond === register)
			);
		});
	// Getter probes and callee checks the entry performs, whose results only select
	// branches; a probe's getter is invariant like a loaded value.
	const guards = new Set<number>();
	// A loaded object can itself be the receiver of another invariant load. A bound
	// function's slots never change, so its target, `this` and bound arguments are
	// invariant whenever the bound function is; read from anything else they are
	// undefined, which the entry's bound function check then declines.
	for (let changed = true; changed;) {
		changed = false;
		for (const ip of shape.order) {
			const op = fn.instructions[ip]!;
			if (op.opcode === "PROBE_READ") {
				if (
					op.readKind !== "getter" ||
					!invariantLoadCandidates.has(ip) ||
					guards.has(ip) ||
					representations[op.dst] !== "boxed" ||
					representations[op.success] !== "boolean" ||
					!unchanged(op.object) ||
					writesElsewhere(ip, op.dst) ||
					writesElsewhere(ip, op.success) ||
					!onlySelectsBranches(op.success)
				)
					continue;
				guards.add(ip);
				invariant.add(op.dst);
				invariant.add(op.success);
				changed = true;
				continue;
			}
			const source =
				op.opcode === "LOAD_PROPERTY_STATIC" && invariantLoadCandidates.has(ip)
					? op.object
					: op.opcode === "LOAD_BOUND_FUNCTION_SLOT" &&
						  representations[op.dst] === "boxed"
						? op.callee
						: undefined;
			if (
				source === undefined ||
				(op.opcode !== "LOAD_PROPERTY_STATIC" &&
					op.opcode !== "LOAD_BOUND_FUNCTION_SLOT") ||
				loads.has(ip) ||
				op.dst === source ||
				!unchanged(source) ||
				writesElsewhere(ip, op.dst)
			)
				continue;
			loads.add(ip);
			invariant.add(op.dst);
			changed = true;
		}
	}
	for (const ip of shape.order) {
		const op = fn.instructions[ip]!;
		if (
			(op.opcode !== "GUARD_FUNCTION_INDEX" &&
				op.opcode !== "GUARD_BOUND_FUNCTION" &&
				// The entry resolves an outer owner's scope; this function's own
				// environment may not exist yet where the loop starts.
				(op.opcode !== "GUARD_CLOSURE_ENVIRONMENT" ||
					fn.capturedCount > 0 ||
					op.ownerFunctionIndex < 0)) ||
			representations[op.dst] !== "boolean" ||
			!unchanged(op.callee) ||
			writesElsewhere(ip, op.dst) ||
			!onlySelectsBranches(op.dst)
		)
			continue;
		guards.add(ip);
		invariant.add(op.dst);
	}
	// The entry loads each value into its register, which only a header that read the
	// register before reloading it could observe.
	return registersLiveAt(fn, body, shape.order[0]!, invariant).length > 0
		? undefined
		: { invariant, slots, slotLoads, loads, guards };
}

/**
 * A region's admitted callee checks grouped into dispatch chains, in check order. A
 * finite dispatch tests one candidate after another on the same callee, branching to
 * the next test when one fails; the entry performs every test, and requires one of each
 * chain to pass, so inside the region the last test of a chain always passes when it is
 * reached and its failure branch, the generic call, is not a member. A bound function
 * check, a closure environment check and a getter probe each form a chain of their own.
 */
export function numericLoopCalleeGuardChains(
	fn: BytecodeFunction,
	guards: Iterable<number>,
): ReadonlyArray<ReadonlyArray<number>> {
	const admitted = new Set(guards);
	if (admitted.size === 0) return [];
	const predecessors = new Map<number, number>();
	for (const [ip, op] of fn.instructions.entries())
		for (const successor of numberRecordSuccessors(op, ip))
			predecessors.set(successor, (predecessors.get(successor) ?? 0) + 1);
	const next = new Map<number, number>();
	for (const ip of admitted) {
		const op = fn.instructions[ip]!;
		const branch = fn.instructions[ip + 1];
		if (branch?.opcode !== "JUMP_IF" || branch.cond !== numericLoopCheckResult(op))
			continue;
		// The failure branch falls through, possibly across jumps, to the next test, which
		// nothing else reaches: arriving there means every earlier test failed.
		let target = ip + 2;
		let only = predecessors.get(target) === 1;
		for (let hops = 0; hops < 4 && fn.instructions[target]?.opcode === "JUMP"; hops++) {
			const jump = fn.instructions[target]!;
			if (jump.opcode === "JUMP") target = jump.targetIp;
			only &&= predecessors.get(target) === 1;
		}
		const candidate = fn.instructions[target];
		if (
			only &&
			admitted.has(target) &&
			op.opcode === "GUARD_FUNCTION_INDEX" &&
			candidate?.opcode === "GUARD_FUNCTION_INDEX" &&
			candidate.callee === op.callee
		)
			next.set(ip, target);
	}
	const reached = new Set(next.values());
	return [...admitted]
		.filter((ip) => !reached.has(ip))
		.sort((a, b) => a - b)
		.map((head) => {
			const chain = [head];
			for (
				let ip = next.get(head);
				ip !== undefined && !chain.includes(ip);
				ip = next.get(ip)
			)
				chain.push(ip);
			return chain;
		});
}

/** Whether a region's entry may perform `instruction` as a check that selects branches. */
export function numericLoopEntryCheck(instruction: BytecodeInstruction): boolean {
	return (
		instruction.opcode === "GUARD_FUNCTION_INDEX" ||
		instruction.opcode === "GUARD_BOUND_FUNCTION" ||
		instruction.opcode === "GUARD_CLOSURE_ENVIRONMENT" ||
		instruction.opcode === "PROBE_READ"
	);
}

/** The register holding whether an entry check passed. */
export function numericLoopCheckResult(instruction: BytecodeInstruction): number {
	if (instruction.opcode === "PROBE_READ") return instruction.success;
	if (
		instruction.opcode === "GUARD_FUNCTION_INDEX" ||
		instruction.opcode === "GUARD_BOUND_FUNCTION" ||
		instruction.opcode === "GUARD_CLOSURE_ENVIRONMENT"
	)
		return instruction.dst;
	throw new Error("Invalid numeric loop callee guard");
}

/** The branch conditions that hold true throughout a region: each chain's last check. */
export function numericLoopPassedGuards(
	fn: BytecodeFunction,
	guards: Iterable<number>,
): ReadonlySet<number> {
	return new Set(
		numericLoopCalleeGuardChains(fn, guards).map((chain) =>
			numericLoopCheckResult(fn.instructions[chain.at(-1)!]!),
		),
	);
}

/** An instruction's successors inside a region, whose passed callee checks always branch. */
export function numericLoopRegionSuccessors(
	instruction: BytecodeInstruction,
	ip: number,
	passed: ReadonlySet<number>,
): Array<number> {
	return instruction.opcode === "JUMP_IF" && passed.has(instruction.cond)
		? [instruction.targetIp]
		: numberRecordSuccessors(instruction, ip);
}

/**
 * The loop without the branches its admitted callee checks take on failure, which an
 * entry that performed each check never reaches, with the bindings of what remains.
 */
function numericLoopGuardedShape(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	shape: NativeNumericLoopShape,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	invariantLoadCandidates: ReadonlySet<number>,
):
	| { readonly shape: NativeNumericLoopShape; readonly bindings: NumericLoopBindings }
	| undefined {
	const bindings = numericLoopBindings(
		fn,
		shape,
		body,
		representations,
		invariantLoadCandidates,
	);
	if (bindings === undefined) return undefined;
	if (bindings.guards.size === 0) return { shape, bindings };
	const header = shape.order[0]!;
	const passed = numericLoopPassedGuards(fn, bindings.guards);
	const members = new Set<number>();
	const pending = [header];
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (members.has(ip) || !shape.members.has(ip)) continue;
		members.add(ip);
		pending.push(...numericLoopRegionSuccessors(fn.instructions[ip]!, ip, passed));
	}
	const order = shape.order.filter((ip) => members.has(ip));
	if (
		!order.some((ip) =>
			numericLoopRegionSuccessors(fn.instructions[ip]!, ip, passed).includes(header),
		)
	)
		return undefined;
	const inner = numericLoopInnerBodies(fn, header, members, order);
	if (inner === undefined) return undefined;
	const guarded = { members, order, entryIp: shape.entryIp, inner };
	const kept = numericLoopBindings(
		fn,
		guarded,
		body,
		representations,
		invariantLoadCandidates,
	);
	return kept === undefined || [...bindings.guards].some((ip) => !kept.guards.has(ip))
		? undefined
		: { shape: guarded, bindings: kept };
}

/** Whether a region admits the instruction at `ip` as an entry load, a slot store or a TDZ check. */
function numericLoopBindingInstruction(
	fn: BytecodeFunction,
	ip: number,
	bindings: NumericLoopBindings,
): boolean {
	const op = fn.instructions[ip]!;
	switch (op.opcode) {
		case "LOAD_GLOBAL":
		case "LOAD_CAPTURED":
			return true;
		case "LOAD_THIS":
			return bindings.invariant.has(op.dst);
		case "LOAD_PROPERTY_STATIC":
		case "LOAD_GLOBAL_PROPERTY":
		case "LOAD_BOUND_FUNCTION_SLOT":
			return bindings.loads.has(ip);
		case "GUARD_FUNCTION_INDEX":
		case "GUARD_BOUND_FUNCTION":
		case "GUARD_CLOSURE_ENVIRONMENT":
		case "PROBE_READ":
			return bindings.guards.has(ip);
		case "STORE_GLOBAL":
		case "STORE_CAPTURED":
			return bindings.slots.has(numericLoopSlotKey(op));
		// The entry declines a binding still in its temporal dead zone, and a slot kept in
		// a local holds a Number throughout.
		case "THROW_IF_TDZ":
			return bindings.invariant.has(op.src) || bindings.slotLoads.has(op.src);
		default:
			return false;
	}
}

/**
 * The loop's static loads an entry may perform. A loop that stores a binding, which the
 * global object or a module namespace may expose as a property, or that calls C, which
 * can write memory a cached row reads, keeps every load in the original code.
 */
function numericLoopInvariantLoadCandidates(
	fn: BytecodeFunction,
	shape: NativeNumericLoopShape,
	candidates: ReadonlySet<number>,
	methods: ReadonlySet<number>,
	foreignCalls: ReadonlyMap<number, FfiScalarEntry> = new Map(),
): ReadonlySet<number> {
	if (
		shape.order.some(
			(ip) =>
				fn.instructions[ip]!.opcode === "STORE_GLOBAL" ||
				fn.instructions[ip]!.opcode === "STORE_CAPTURED" ||
				foreignCalls.has(ip),
		)
	)
		return new Set();
	return new Set(shape.order.filter((ip) => candidates.has(ip) && !methods.has(ip)));
}

/**
 * The guarded calls among a region's members, when its entry can check each one's
 * callee: a boxed register that nothing inside writes except an entry load.
 */
function numericLoopBuiltinCalls(
	fn: BytecodeFunction,
	order: ReadonlyArray<number>,
	bindings: Pick<NumericLoopBindings, "invariant"> | undefined,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	candidates: ReadonlyMap<number, { readonly callee: number }>,
): ReadonlyArray<number> | undefined {
	const calls = order.filter((ip) => candidates.has(ip));
	if (calls.length === 0) return calls;
	const written = new Set(
		order.flatMap((ip) => vmInstructionWriteRegisters(fn.instructions[ip]!)),
	);
	return calls.every((ip) => {
		const callee = candidates.get(ip)!.callee;
		return (
			representations[callee] === "boxed" &&
			(!written.has(callee) || bindings?.invariant.has(callee) === true)
		);
	})
		? calls
		: undefined;
}

/** The plan fields that name a region's entry loads and checks. */
function numericLoopEntryFields(
	bindings: NumericLoopBindings | undefined,
	builtinCalls: ReadonlyArray<number> = [],
): {
	readonly invariantLoads?: ReadonlyArray<number>;
	readonly calleeGuards?: ReadonlyArray<number>;
	readonly builtinCalls?: ReadonlyArray<number>;
} {
	return {
		...(bindings === undefined || bindings.loads.size === 0
			? {}
			: { invariantLoads: Object.freeze([...bindings.loads].sort((a, b) => a - b)) }),
		...(bindings === undefined || bindings.guards.size === 0
			? {}
			: { calleeGuards: Object.freeze([...bindings.guards].sort((a, b) => a - b)) }),
		...(builtinCalls.length === 0
			? {}
			: { builtinCalls: Object.freeze([...builtinCalls].sort((a, b) => a - b)) }),
	};
}

// A read after a committed store cannot restart the iteration. The entry scan
// proves every accessible slot is int32, and these operations preserve that fact.
function int32LoopPrefix(
	fn: BytecodeFunction,
	shape: NativeNumericLoopShape,
	memory: ReadonlyArray<NumericLoopAccess>,
	body: NativeBodyFacts,
	facts: NativeFunctionPlan["facts"],
): number | undefined {
	if (
		shape.inner.size !== 0 ||
		!shape.order.every((ip) => {
			const op = fn.instructions[ip]!;
			return (
				op.opcode === "LOAD_PROPERTY" ||
				op.opcode === "STORE_PROPERTY" ||
				integerLoopInstruction(op)
			);
		})
	)
		return undefined;
	const loads = new Set(
		memory.filter(({ op }) => op.opcode === "LOAD_PROPERTY").map(({ ip }) => ip),
	);
	const writers = singleWriters(body);
	const fromPrefix = (register: number, store: number): boolean => {
		const load = writers.get(register);
		return (
			load !== undefined && loads.has(load) && bytecodeDominates(fn, body, load, store)
		);
	};
	let length = 0;
	for (const { ip, op } of memory) {
		const range = instructionInputIntegerRange(facts?.[ip], op.key);
		if (
			range === undefined ||
			range.minimum < 0 ||
			range.maximum >= 8192 ||
			(op.opcode === "STORE_PROPERTY" &&
				!instructionInputIsInt32(facts?.[ip], op.value) &&
				!fromPrefix(op.value, ip))
		)
			return undefined;
		length = Math.max(length, range.maximum + 1);
	}
	return length;
}

function fixedNumericLoopStorage(
	fn: BytecodeFunction,
	shape: NativeNumericLoopShape,
	body: NativeBodyFacts,
	lengthLoads: ReadonlySet<number>,
	codeUnitReads: ReadonlySet<number>,
	dataViewCalls: ReadonlyMap<number, NativeDataViewCall>,
	foreignCalls: ReadonlyMap<number, FfiScalarEntry>,
	bindings: NumericLoopBindings,
	facts: NativeFunctionPlan["facts"],
):
	| Pick<
			Extract<NativeNumericLoopRegionPlan, { kind: "fixed-numeric" }>,
			| "counter"
			| "int32PrefixLength"
			| "records"
			| "views"
			| "dataViewCalls"
			| "foreignCalls"
	  >
	| undefined {
	const memory = shape.order.flatMap((ip): Array<NumericLoopAccess> => {
		const op = fn.instructions[ip]!;
		if (op.opcode === "LOAD_PROPERTY" || op.opcode === "STORE_PROPERTY")
			return [{ ip, op }];
		const data = dataViewCalls.get(ip);
		if (data !== undefined && op.opcode === "CALL") {
			const [key, value] = op.arguments;
			return [
				{
					ip,
					op: data.set
						? { opcode: "STORE_PROPERTY", object: op.thisValue, key: key!, value: value! }
						: { opcode: "LOAD_PROPERTY", object: op.thisValue, key: key!, dst: op.dst },
					data,
				},
			];
		}
		const read = numericLoopCodeUnitRead(fn, ip, codeUnitReads);
		return read === undefined
			? []
			: [{ ip, op: { opcode: "LOAD_PROPERTY", ...read }, text: true }];
	});
	const methodLoads = numericLoopCallMethods(
		fn,
		shape.order,
		codeUnitReads,
		dataViewCalls,
	);
	const lends = shape.order.flatMap((ip) => {
		const op = fn.instructions[ip]!;
		const scalar = foreignCalls.get(ip);
		if (scalar === undefined || op.opcode !== "CALL") return [];
		return scalar.parameters.flatMap((parameter, index) => {
			const operand = decodeVmValueOperand(op.arguments[index]!);
			return parameter.kind === "view" && operand.kind === "register"
				? [
						{
							ip,
							object: operand.register,
							array: parameter.array,
							writable: parameter.writable,
						},
					]
				: [];
		});
	});
	if (
		(memory.length === 0 && lends.length === 0) ||
		memory.length > FIXED_NUMERIC_LOOP_ACCESS_LIMIT
	)
		return undefined;
	const provenCounter = fixedNumericLoopCounter(
		fn,
		shape,
		body,
		lengthLoads,
		memory,
		bindings,
	);
	const checkedStore = memory.some(
		({ ip, op, data }) =>
			op.opcode === "STORE_PROPERTY" &&
			!(data === undefined
				? provenCounter?.offsets.has(ip)
				: provenCounter?.windows.has(ip)),
	);
	const terminalStore = numericLoopHasTerminalStore(fn, shape.order[0]!, shape.order);
	const int32PrefixLength =
		checkedStore && !terminalStore && provenCounter !== undefined
			? int32LoopPrefix(fn, shape, memory, body, facts)
			: undefined;

	if (checkedStore && !terminalStore && int32PrefixLength === undefined) return undefined;
	const counted =
		checkedStore && int32PrefixLength === undefined ? undefined : provenCounter;
	const offsets = counted?.offsets ?? new Map<number, number>();
	const windows =
		counted?.windows ?? new Map<number, { scale: number; offset: number }>();
	const lengthLoad = counted?.lengthLoad;
	const bound = counted?.counter.bound;
	// A restart repeats the whole iteration, so a region that calls C admits only
	// accesses its entry proved: no checked reads, strings or DataViews.
	if (
		lends.length > 0 &&
		memory.some(
			({ ip, text, data }) => text === true || data !== undefined || !offsets.has(ip),
		)
	)
		return undefined;
	const views = new Map<
		number,
		{
			writable: boolean;
			minOffset: number;
			maxOffset: number;
			checked?: true;
			text?: true;
			byteScale?: number;
			lend?: FfiViewArray;
			lentOnly?: true;
		}
	>();
	for (const { ip, op, text, data } of memory) {
		const offset = offsets.get(ip);
		const previous = views.get(op.object);
		// One admission decides whether a view is a string, a DataView or an element view.
		if (
			previous !== undefined &&
			((previous.text === true) !== (text === true) ||
				(previous.byteScale !== undefined) !== (data !== undefined))
		)
			return undefined;
		if (data !== undefined) {
			// Entry guards prove every byte in range, so a DataView key needs a counted window.
			const window = windows.get(ip);
			if (
				window === undefined ||
				(previous?.byteScale !== undefined && previous.byteScale !== window.scale)
			)
				return undefined;
			const last = window.offset + DATA_VIEW_ELEMENT_SIZES[data.type] - 1;
			if (!numericLoopOffset(last)) return undefined;
			views.set(op.object, {
				writable: previous?.writable === true || data.set,
				minOffset: Math.min(previous?.minOffset ?? window.offset, window.offset),
				maxOffset: Math.max(previous?.maxOffset ?? last, last),
				byteScale: window.scale,
			});
			continue;
		}
		// A terminal checked store validates its own key before the iteration commits.
		if (offset === undefined) {
			views.set(op.object, {
				writable: previous?.writable === true || op.opcode === "STORE_PROPERTY",
				minOffset: previous?.minOffset ?? 0,
				maxOffset: previous?.maxOffset ?? 0,
				...(int32PrefixLength === undefined ? { checked: true as const } : {}),
				...(text === true ? { text: true as const } : {}),
			});
			continue;
		}
		views.set(op.object, {
			writable: previous?.writable === true || op.opcode === "STORE_PROPERTY",
			minOffset: Math.min(previous?.minOffset ?? offset, offset),
			maxOffset: Math.max(previous?.maxOffset ?? offset, offset),
			...(previous?.checked === true ? { checked: true as const } : {}),
			...(text === true ? { text: true as const } : {}),
		});
	}
	for (const lend of lends) {
		const previous = views.get(lend.object);
		if (previous?.lend !== undefined && previous.lend !== lend.array) return undefined;
		views.set(lend.object, {
			writable: previous?.writable === true || lend.writable,
			minOffset: previous?.minOffset ?? 0,
			maxOffset: previous?.maxOffset ?? 0,
			lend: lend.array,
			...(previous === undefined || previous.lentOnly === true
				? { lentOnly: true as const }
				: {}),
		});
	}
	// A failed checked read restarts the iteration in the original code, which would
	// repeat any store the iteration already made.
	const afterStores = new Set<number>();
	const pending = memory.flatMap(({ ip, op }) =>
		op.opcode === "STORE_PROPERTY"
			? numberRecordSuccessors(fn.instructions[ip]!, ip)
			: [],
	);
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (ip === shape.order[0] || !shape.members.has(ip) || afterStores.has(ip)) continue;
		afterStores.add(ip);
		pending.push(...numberRecordSuccessors(fn.instructions[ip]!, ip));
	}
	// Counted DataView reads never restart; entry guards proved their bytes.
	if (
		memory.some(
			({ ip, op, data }) =>
				op.opcode === "LOAD_PROPERTY" &&
				data === undefined &&
				int32PrefixLength === undefined &&
				!offsets.has(ip) &&
				afterStores.has(ip),
		)
	)
		return undefined;
	const textual = new Set(memory.map((access) => access.text === true));
	const bounding = lengthLoad === undefined ? undefined : views.get(lengthLoad.object);
	if (lengthLoad !== undefined && bounding?.lentOnly === true) {
		// The length bound reads the view's element storage too.
		views.set(lengthLoad.object, {
			writable: bounding.writable,
			minOffset: bounding.minOffset,
			maxOffset: bounding.maxOffset,
			...(bounding.lend === undefined ? {} : { lend: bounding.lend }),
		});
	} else if (lengthLoad !== undefined && !views.has(lengthLoad.object)) {
		// A length bound whose object no access reads takes the kind of every other view.
		if (textual.size > 1) return undefined;
		views.set(lengthLoad.object, {
			writable: false,
			minOffset: 0,
			maxOffset: 0,
			...(textual.has(true) ? { text: true as const } : {}),
		});
	}
	const records = numericLoopRecords(
		fn,
		shape,
		memory.flatMap(({ op, text, data }) =>
			op.opcode === "LOAD_PROPERTY" && text !== true && data === undefined
				? [op.dst]
				: [],
		),
	);
	const dataViews = [...views.values()].some((view) => view.byteScale !== undefined);
	// Records restart iterations, and a known Array length needs Array views, which C
	// cannot receive.
	if (
		lends.length > 0 &&
		(records === undefined ||
			records.size > 0 ||
			fn.instructions[lengthLoad?.ip ?? -1]?.opcode ===
				"LOAD_PROPERTY_STATIC_ARRAY_LENGTH")
	)
		return undefined;
	// Record regions admit Array views only, never string spans; DataViews admit with
	// element views, never alongside strings or Arrays.
	if (
		records === undefined ||
		(records.size > 0 && (textual.has(true) || dataViews)) ||
		(dataViews &&
			(textual.has(true) ||
				fn.instructions[lengthLoad?.ip ?? -1]?.opcode ===
					"LOAD_PROPERTY_STATIC_ARRAY_LENGTH")) ||
		// A DataView has no `length` the region could bound by.
		(lengthLoad !== undefined && views.get(lengthLoad.object)?.byteScale !== undefined)
	)
		return undefined;
	// Record guards can restart an iteration; a known Array length permits only the
	// terminal-store alternative, whose overwrite cannot change that length.
	if (
		(records.size > 0 ||
			(fn.instructions[lengthLoad?.ip ?? -1]?.opcode ===
				"LOAD_PROPERTY_STATIC_ARRAY_LENGTH" &&
				!terminalStore)) &&
		[...views.values()].some((view) => view.writable)
	)
		return undefined;
	if (
		views.size > 8 ||
		(counted !== undefined && (views.has(counted.counter.index) || views.has(bound!)))
	)
		return undefined;
	const foreignIps = [...new Set(lends.map((lend) => lend.ip))];
	const viewCalls = new Set([
		...memory.flatMap((access) =>
			access.text === true || access.data !== undefined ? [access.ip] : [],
		),
		...foreignIps,
	]);
	for (const ip of shape.order) {
		if (ip === lengthLoad?.ip) continue;
		const op = fn.instructions[ip]!;
		if (viewCalls.has(ip)) {
			if (
				vmInstructionWriteRegisters(op).some(
					(register) => register === bound || views.has(register),
				)
			)
				return undefined;
			continue;
		}
		// Only the view calls use the method, so the region need not produce it.
		if (methodLoads.has(ip) && op.opcode === "LOAD_PROPERTY_STATIC") {
			if (
				shape.order.some(
					(other) =>
						!viewCalls.has(other) &&
						vmInstructionReadRegisters(fn.instructions[other]!).includes(op.dst),
				)
			)
				return undefined;
			continue;
		}
		if (op.opcode === "LOAD_PROPERTY_STATIC" && records.has(op.object)) continue;
		if (op.opcode === "REQUIRE_COERCIBLE" && records.has(op.src)) continue;
		if (numericLoopBindingInstruction(fn, ip, bindings)) {
			// A borrowed view keeps its entry identity throughout the region.
			if (
				vmInstructionWriteRegisters(op).some(
					(reg) => views.has(reg) && !bindings.invariant.has(reg),
				)
			)
				return undefined;
			continue;
		}
		if (
			vmInstructionWriteRegisters(op).some(
				(register) => register === bound || views.has(register),
			)
		)
			return undefined;
		if (op.opcode === "TO_PROPERTY_KEY") {
			// An admitted receiver is coercible; the Number key remains private to its accesses.
			if (
				!views.has(op.object) ||
				shape.order.some((other) => {
					const use = fn.instructions[other]!;
					return (
						vmInstructionReadRegisters(use).includes(op.dst) &&
						!(
							(use.opcode === "LOAD_PROPERTY" || use.opcode === "STORE_PROPERTY") &&
							use.key === op.dst &&
							use.object !== op.dst &&
							(use.opcode !== "STORE_PROPERTY" || use.value !== op.dst)
						)
					);
				})
			)
				return undefined;
			continue;
		}
		if (op.opcode === "LOAD_PROPERTY" || op.opcode === "STORE_PROPERTY") continue;
		if (
			(op.opcode !== "CREATE_NUMBER" &&
				op.opcode !== "CREATE_F64" &&
				!integerLoopInstruction(op) &&
				nativeNumericBuiltinInstruction(op) === undefined) ||
			vmInstructionReadRegisters(op).some((register) => views.has(register))
		)
			return undefined;
	}
	const calls = memory.flatMap(({ data }) => (data === undefined ? [] : [data]));
	return {
		...(counted === undefined ? {} : { counter: counted.counter }),
		...(int32PrefixLength === undefined ? {} : { int32PrefixLength }),
		...(records.size === 0 ? {} : { records: [...records].sort((a, b) => a - b) }),
		views: [...views].map(([object, window]) => ({ object, ...window })),
		...(calls.length === 0 ? {} : { dataViewCalls: calls }),
		...(foreignIps.length === 0 ? {} : { foreignCalls: foreignIps }),
	};
}

/**
 * A region may replace an existing property specialization only when its own
 * entry or element guards cover that operation.
 */
type NumericLoopLoadUse =
	| "entry-load"
	| "record-field"
	| "number-record-field"
	| "int32-element"
	| undefined;

function numericLoopLoadUse(
	fn: BytecodeFunction,
	ip: number,
	entryLoads: ReadonlySet<number>,
	records: ReadonlySet<number>,
): NumericLoopLoadUse {
	if (entryLoads.has(ip)) return "entry-load";
	const op = fn.instructions[ip]!;
	return op.opcode === "LOAD_PROPERTY_STATIC" && records.has(op.object)
		? "record-field"
		: undefined;
}

/**
 * Moves between boxed registers of a value the loop never changes into a register it
 * never reads, such as the iterator and done flag a for-of's close handler reads. The
 * region performs them on the frame registers themselves, which then hold what the
 * original code leaves at every exit. A restart repeats the copies on the same path
 * before anything can read them.
 */
export function numericLoopFrameCopies(
	fn: BytecodeFunction,
	order: ReadonlyArray<number>,
	representations: ReadonlyArray<VmRegisterRepresentation>,
): ReadonlySet<number> {
	const written = new Set<number>();
	const read = new Set<number>();
	for (const ip of order) {
		const op = fn.instructions[ip]!;
		for (const register of vmInstructionWriteRegisters(op)) written.add(register);
		for (const register of vmInstructionReadRegisters(op)) read.add(register);
	}
	return new Set(
		order.filter((ip) => {
			const op = fn.instructions[ip]!;
			return (
				op.opcode === "MOVE" &&
				!written.has(op.src) &&
				!read.has(op.dst) &&
				representations[op.src] === "boxed" &&
				representations[op.dst] === "boxed"
			);
		}),
	);
}

/**
 * Moves a region skips because skipping them changes nothing it or the original loop
 * observes: a move into a register that already holds the moved value, such as a
 * variable a catch block may assign carried around the iteration's normal path, and a
 * move whose destination nothing inside reads and neither a restart nor an exit reads
 * before writing it, such as the copy a try block keeps for its catch block.
 */
function numericLoopElidedMoves(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	shape: NativeNumericLoopShape,
	passed: ReadonlySet<number>,
	// The original loop's code that a region exit continues at.
	exitIps: ReadonlyArray<number>,
): ReadonlySet<number> {
	const header = shape.order[0]!;
	const elided = new Set<number>();
	// Inner loops' back edges would need a fixed point; their moves stay.
	if (shape.inner.size === 0) {
		// Each register's value as a symbol: its value at the header, a write, or a join
		// of differing values. A move whose source and destination hold the same symbol
		// copies the value the destination holds already.
		const states = new Map<number, Map<number, string>>([[header, new Map()]]);
		for (const ip of shape.order) {
			const state = states.get(ip)!;
			const value = (register: number) => state.get(register) ?? `in${register}`;
			const op = fn.instructions[ip]!;
			const after = new Map(state);
			if (op.opcode === "MOVE" && value(op.src) === value(op.dst)) elided.add(ip);
			else if (op.opcode === "MOVE") after.set(op.dst, value(op.src));
			else
				for (const register of vmInstructionWriteRegisters(op))
					after.set(register, `${ip}:${register}`);
			for (const successor of numericLoopRegionSuccessors(op, ip, passed)) {
				if (successor === header || !shape.members.has(successor)) continue;
				const prior = states.get(successor);
				if (prior === undefined) {
					states.set(successor, new Map(after));
					continue;
				}
				for (const register of new Set([...prior.keys(), ...after.keys()]))
					if (
						(prior.get(register) ?? `in${register}`) !==
						(after.get(register) ?? `in${register}`)
					)
						prior.set(register, `${successor}:${register}`);
			}
		}
	}
	const live = (register: number) =>
		[header, ...exitIps].some(
			(ip) => registersLiveAt(fn, body, ip, new Set([register])).length > 0,
		);
	for (let changed = true; changed;) {
		changed = false;
		const read = new Set(
			shape.order.flatMap((ip) =>
				elided.has(ip) ? [] : vmInstructionReadRegisters(fn.instructions[ip]!),
			),
		);
		for (const ip of shape.order) {
			const op = fn.instructions[ip]!;
			if (op.opcode !== "MOVE" || elided.has(ip) || read.has(op.dst) || live(op.dst))
				continue;
			elided.add(ip);
			changed = true;
		}
	}
	return elided;
}

/** The function as a region sees it, with the moves it skips as jumps to the next instruction. */
export function numericLoopElidedView(
	fn: BytecodeFunction,
	elided: ReadonlyArray<number> | ReadonlySet<number> | undefined,
): BytecodeFunction {
	const skipped = new Set(elided);
	return skipped.size === 0
		? fn
		: {
				...fn,
				instructions: fn.instructions.map((op, ip): BytecodeInstruction =>
					skipped.has(ip) ? { opcode: "JUMP", targetIp: ip + 1 } : op,
				),
			};
}

function lowerArrayIterationRegion(
	fn: BytecodeFunction,
	header: number,
	// The cursor's step, which only moves precede in the header's block.
	stepIp: number,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	body: NativeBodyFacts,
	// Whether another plan owns `ip`, which the region would perform as `use`.
	conflicts: (ip: number, use: NumericLoopLoadUse) => boolean,
	cursor: { readonly initializeIp: number; readonly iterator: number },
	functions: ReadonlyArray<BytecodeFunction>,
	invariantLoadCandidates: ReadonlySet<number>,
	builtinCallCandidates: ReadonlyMap<number, { readonly callee: number }>,
): NativeNumericLoopRegionPlan | undefined {
	const step = fn.instructions[stepIp]!;
	if (step.opcode !== "ITERATOR_STEP" || conflicts(header, undefined)) return undefined;
	const loop = numericLoopShape(fn, body, header);
	if (loop === undefined) return undefined;
	const guarded = numericLoopGuardedShape(
		fn,
		body,
		loop,
		representations,
		numericLoopInvariantLoadCandidates(fn, loop, invariantLoadCandidates, new Set()),
	);
	// This region keeps no global slot in a local.
	const entry =
		guarded !== undefined && guarded.bindings.slots.size === 0 ? guarded : undefined;
	const shape = entry?.shape ?? loop;
	const records = numericLoopRecords(fn, shape, [step.valueDst]);
	const entryLoads = entry?.bindings.loads ?? new Set<number>();
	const use = (ip: number) =>
		numericLoopLoadUse(fn, ip, entryLoads, records ?? new Set());
	if (
		conflicts(shape.entryIp, undefined) ||
		shape.order.some((ip) => conflicts(ip, use(ip)))
	)
		return undefined;
	const branch = fn.instructions[stepIp + 1];
	if (
		branch?.opcode !== "JUMP_IF" ||
		branch.cond !== step.doneDst ||
		shape.members.has(branch.targetIp) ||
		!shape.members.has(stepIp + 2)
	)
		return undefined;
	if (
		shape.order.some((ip) =>
			vmInstructionWriteRegisters(fn.instructions[ip]!).some(
				(register) => register === step.iterator || register === step.next,
			),
		)
	)
		return undefined;
	const recordEntryLoads = recordIterationEntryLoads(fn, shape.order, entry?.bindings);
	const recordFlow = analyzeRecordIteration(
		fn,
		shape.order,
		step.valueDst,
		representations,
		nativeNumericBuiltinInstruction,
		recordEntryLoads,
	);
	// The record region's entry performs only its own loads, so they alone fix a callee.
	const recordBuiltinCalls = numericLoopBuiltinCalls(
		fn,
		shape.order,
		{
			invariant: new Set(
				[...recordEntryLoads].flatMap((ip) =>
					vmInstructionWriteRegisters(fn.instructions[ip]!),
				),
			),
		},
		representations,
		builtinCallCandidates,
	);
	if (
		stepIp === header &&
		recordFlow !== undefined &&
		recordBuiltinCalls !== undefined &&
		// The record graph reads its fields through column handles, not layout cells.
		!shape.order.some(
			(ip) =>
				use(ip) === "record-field" &&
				!recordEntryLoads.has(ip) &&
				conflicts(ip, undefined),
		) &&
		(recordFlow.graph.references.length > 1 ||
			recordFlow.graph.fields.some((field) => field.stored || field.kind !== "number"))
	) {
		const inputs = new Set(recordFlow.inputs);
		const targets = new Set<number>();
		for (const ip of shape.order)
			for (const successor of numberRecordSuccessors(fn.instructions[ip]!, ip))
				if (!shape.members.has(successor)) targets.add(successor);
		const exits: Array<NativeNumericLoopRegionPlan["exits"][number]> = [];
		for (const targetIp of [...targets].sort((a, b) => a - b)) {
			if (targetIp >= fn.instructions.length) return undefined;
			const outputs = registersLiveAt(fn, body, targetIp, recordFlow.written);
			for (const register of outputs) {
				const kind = recordFlow.kinds.get(register);
				const rep = representations[register];
				if (
					recordFlow.references.has(register) ||
					register === step.valueDst ||
					(kind !== COMPILER_VALUE_KIND_NUMBER && kind !== COMPILER_VALUE_KIND_BOOLEAN) ||
					(rep !== "boxed" &&
						rep !== (kind === COMPILER_VALUE_KIND_NUMBER ? "number" : "boolean") &&
						!(kind === COMPILER_VALUE_KIND_NUMBER && rep === "int32"))
				)
					return undefined;
				if (!recordFlow.assigned.get(targetIp)?.has(register)) inputs.add(register);
			}
			exits.push({ targetIp, outputs });
		}
		const privacy = nativeRecordGraphIsPrivate(
			fn,
			functions,
			cursor.initializeIp,
			[...shape.members, shape.entryIp],
			recordFlow,
		);
		return Object.freeze({
			kind: "array-iteration" as const,
			initializeIp: cursor.initializeIp,
			iterator: cursor.iterator,
			recordGraph: recordFlow.graph,
			...(privacy === undefined ? {} : { privateColumns: true as const }),
			...(privacy?.checkedProducers === undefined
				? {}
				: { columnsProducers: privacy.checkedProducers }),
			id: header,
			entryIp: shape.entryIp,
			inputs: [...inputs].sort((a, b) => a - b),
			carried: [...inputs]
				.filter((register) => recordFlow.written.has(register))
				.sort((a, b) => a - b),
			exits,
			claimedIps: [...shape.members, shape.entryIp].sort((a, b) => a - b),
			borrowedRegisters: borrowedRegisters(fn, [...shape.members, shape.entryIp], body),
			fallback: "original-instructions" as const,
			...(recordEntryLoads.size === 0
				? {}
				: {
						invariantLoads: Object.freeze([...recordEntryLoads].sort((a, b) => a - b)),
					}),
			...numericLoopEntryFields(undefined, recordBuiltinCalls),
		});
	}
	const bindings = entry?.bindings;
	const builtinCalls = numericLoopBuiltinCalls(
		fn,
		shape.order,
		bindings,
		representations,
		builtinCallCandidates,
	);
	if (records === undefined || builtinCalls === undefined) return undefined;
	const copies = numericLoopFrameCopies(fn, shape.order, representations);
	for (const ip of shape.order) {
		if (ip === stepIp || copies.has(ip)) continue;
		const op = fn.instructions[ip]!;
		if (op.opcode === "LOAD_PROPERTY_STATIC" && records.has(op.object)) continue;
		if (op.opcode === "REQUIRE_COERCIBLE" && records.has(op.src)) continue;
		if (
			(op.opcode !== "CREATE_NUMBER" &&
				op.opcode !== "CREATE_F64" &&
				!integerLoopInstruction(op) &&
				nativeNumericBuiltinInstruction(op) === undefined &&
				(bindings === undefined || !numericLoopBindingInstruction(fn, ip, bindings))) ||
			vmInstructionReadRegisters(op).some(
				(register) => register === step.iterator || register === step.next,
			)
		)
			return undefined;
	}
	const flow = numberRecordDataflow(
		fn,
		shape.order,
		-1,
		representations,
		true,
		undefined,
		true,
		undefined,
		undefined,
		undefined,
		bindings,
		copies,
	);
	if (flow === undefined) return undefined;
	const inputs = new Set(flow.inputs);
	const targets = new Set<number>();
	const passed = numericLoopPassedGuards(fn, bindings?.guards ?? []);
	for (const ip of shape.order)
		for (const successor of numericLoopRegionSuccessors(fn.instructions[ip]!, ip, passed))
			if (!shape.members.has(successor)) targets.add(successor);
	const exits: Array<NativeNumericLoopRegionPlan["exits"][number]> = [];
	for (const targetIp of [...targets].sort((a, b) => a - b)) {
		if (targetIp >= fn.instructions.length) return undefined;
		const outputs = registersLiveAt(fn, body, targetIp, flow.written);
		const assigned = flow.assigned.get(targetIp) ?? new Set<number>();
		for (const register of outputs) {
			// The step leaves its value undefined once done, which a Number local cannot hold.
			// Every other exit leaves an iteration that stepped to an element.
			if (
				records.has(register) ||
				(register === step.valueDst && targetIp === branch.targetIp)
			)
				return undefined;
			const representation = representations[register];
			const kind = flow.kinds.get(register);
			if (
				kind === "number"
					? representation !== "number" &&
						representation !== "int32" &&
						representation !== "boxed"
					: representation !== "boolean" && representation !== "boxed"
			)
				return undefined;
			if (!assigned.has(register)) {
				if (numberRecordInputKind(representation) !== kind) return undefined;
				inputs.add(register);
			}
		}
		exits.push(Object.freeze({ targetIp, outputs: Object.freeze(outputs) }));
	}
	if ([...inputs].some((register) => records.has(register))) return undefined;
	const claimedIps = [...shape.members, shape.entryIp].sort((a, b) => a - b);
	return Object.freeze({
		kind: "array-iteration" as const,
		initializeIp: cursor.initializeIp,
		iterator: cursor.iterator,
		...(records.size === 0 ? {} : { records: [...records].sort((a, b) => a - b) }),
		id: header,
		entryIp: shape.entryIp,
		inputs: Object.freeze([...inputs].sort((a, b) => a - b)),
		carried: Object.freeze(
			[...inputs].filter((register) => flow.written.has(register)).sort((a, b) => a - b),
		),
		exits: Object.freeze(exits),
		claimedIps: Object.freeze(claimedIps),
		borrowedRegisters: borrowedRegisters(fn, claimedIps, body),
		fallback: "original-instructions",
		...numericLoopEntryFields(bindings, builtinCalls),
	});
}

/**
 * The entry loads a record iteration region performs: every static or global name load
 * the bindings admit, unless the region stores a field of the same name, which could
 * then be the very property an entry load read.
 */
function recordIterationEntryLoads(
	fn: BytecodeFunction,
	order: ReadonlyArray<number>,
	bindings: Pick<NumericLoopBindings, "loads"> | undefined,
): ReadonlySet<number> {
	if (bindings === undefined || bindings.loads.size === 0) return new Set();
	const stored = new Set(
		order.flatMap((ip) => {
			const op = fn.instructions[ip]!;
			return op.opcode === "STORE_PROPERTY_STATIC" ? [op.stringIndex] : [];
		}),
	);
	const loads = [...bindings.loads].filter((ip) => order.includes(ip));
	return loads.some((ip) => {
		const op = fn.instructions[ip]!;
		return stored.has(
			op.opcode === "LOAD_GLOBAL_PROPERTY"
				? op.nameStringIndex
				: op.opcode === "LOAD_PROPERTY_STATIC"
					? op.stringIndex
					: -1,
		);
	})
		? new Set()
		: new Set(loads);
}

function numericLoopNumberRecordCandidate(
	fn: BytecodeFunction,
	shape: NativeNumericLoopShape,
	body: NativeBodyFacts,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	invariantLoadCandidates: ReadonlySet<number>,
	strings: ReadonlyArray<ReadonlyArray<number>>,
) {
	if (shape.inner.size !== 0) return undefined;
	const stores = shape.order.filter(
		(ip) => fn.instructions[ip]!.opcode === "STORE_PROPERTY_STATIC",
	);
	if (stores.length !== 1) return undefined;
	const storeIp = stores[0]!;
	const store = fn.instructions[storeIp] as StaticPropertyStore;
	if (representations[store.object] !== "boxed") return undefined;

	const guards = shape.order.filter(
		(ip) => fn.instructions[ip]!.opcode === "GUARD_FUNCTION_INDEX",
	);
	if (guards.length !== 1) return undefined;
	const guardIp = guards[0]!;
	const guard = fn.instructions[guardIp] as Extract<
		BytecodeInstruction,
		{ opcode: "GUARD_FUNCTION_INDEX" }
	>;
	const methods = shape.order.filter((ip) => {
		const op = fn.instructions[ip]!;
		return op.opcode === "LOAD_PROPERTY_STATIC" && op.dst === guard.callee;
	});
	if (methods.length !== 1) return undefined;
	const methodIp = methods[0]!;
	const method = fn.instructions[methodIp] as StaticPropertyLoad;
	if (
		method.object !== store.object ||
		!invariantLoadCandidates.has(methodIp) ||
		!bytecodeDominates(fn, body, storeIp, methodIp) ||
		!bytecodeDominates(fn, body, methodIp, guardIp)
	)
		return undefined;

	const storeKey = strings[store.stringIndex];
	if (storeKey === undefined || stringConstantIsArrayIndex(storeKey)) return undefined;
	const sameStoreKey = (stringIndex: number) => {
		const key = strings[stringIndex];
		return (
			key?.length === storeKey.length &&
			key.every((unit, index) => unit === storeKey[index])
		);
	};
	if (sameStoreKey(method.stringIndex)) return undefined;
	let readsStoredField = false;
	for (const ip of shape.order) {
		const op = fn.instructions[ip]!;
		if (op.opcode !== "LOAD_PROPERTY_STATIC" || ip === methodIp) continue;
		if (
			op.object !== store.object ||
			!invariantLoadCandidates.has(ip) ||
			op.stringIndex === method.stringIndex
		)
			return undefined;
		if (sameStoreKey(op.stringIndex)) {
			if (
				op.stringIndex !== store.stringIndex ||
				!bytecodeDominates(fn, body, storeIp, ip)
			)
				return undefined;
			readsStoredField = true;
		}
	}
	if (!readsStoredField) return undefined;
	const view = numericLoopNumberRecordView(fn, shape.members);
	// No edge may enter the rewritten branch with a different condition.
	if ([...view.numberChecks.keys()].some((ip) => body.jumpTargets.has(ip + 1)))
		return undefined;
	return { storeIp, methodIp, object: store.object, view };
}

function lowerNumericLoopRegion(
	source: BytecodeFunction,
	header: number,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	body: NativeBodyFacts,
	conflicts: (ip: number, use: NumericLoopLoadUse) => boolean,
	lengthLoads: ReadonlySet<number>,
	cursorSteps: ReadonlyMap<number, { initializeIp: number; iterator: number }>,
	codeUnitReads: ReadonlySet<number>,
	dataViewCalls: ReadonlyMap<number, NativeDataViewCall>,
	foreignCalls: ReadonlyMap<number, FfiScalarEntry>,
	functions: ReadonlyArray<BytecodeFunction>,
	invariantLoadCandidates: ReadonlySet<number>,
	// Guarded calls `fn` presents as known calls, by their callee registers.
	builtinCallCandidates: ReadonlyMap<number, { readonly callee: number }>,
	facts: NativeFunctionPlan["facts"],
	recordKeys: ReadonlyArray<ReadonlyArray<number>> | undefined,
): NativeNumericLoopRegionPlan | undefined {
	const first = source.instructions[header];
	// A for-of nested in another's body first copies the outer close handler's state.
	let stepIp = header;
	while (source.instructions[stepIp]?.opcode === "MOVE") stepIp++;
	const cursor =
		source.instructions[stepIp]?.opcode === "ITERATOR_STEP"
			? cursorSteps.get(stepIp)
			: undefined;
	if (cursor !== undefined)
		return lowerArrayIterationRegion(
			source,
			header,
			stepIp,
			representations,
			body,
			conflicts,
			cursor,
			functions,
			invariantLoadCandidates,
			builtinCallCandidates,
		);
	// Fixed-storage headers are comparisons, a view's length load, a checked element read,
	// or an entry load.
	if (
		first === undefined ||
		(!integerLoopInstruction(first) &&
			!lengthLoads.has(header) &&
			first.opcode !== "LOAD_PROPERTY" &&
			first.opcode !== "LOAD_PROPERTY_STATIC" &&
			first.opcode !== "LOAD_GLOBAL" &&
			first.opcode !== "LOAD_GLOBAL_PROPERTY" &&
			first.opcode !== "LOAD_CAPTURED" &&
			first.opcode !== "LOAD_THIS") ||
		conflicts(header, undefined)
	)
		return undefined;
	const loop = numericLoopShape(source, body, header, true, true);
	if (loop === undefined) return undefined;
	const numberRecord =
		recordKeys === undefined
			? undefined
			: numericLoopNumberRecordCandidate(
					source,
					loop,
					body,
					representations,
					invariantLoadCandidates,
					recordKeys,
				);
	const fn = numberRecord?.view.fn ?? source;
	const methods = numericLoopCallMethods(fn, loop.order, codeUnitReads, dataViewCalls);
	const guarded = numericLoopGuardedShape(
		fn,
		body,
		loop,
		representations,
		numberRecord !== undefined
			? new Set([numberRecord.methodIp])
			: numericLoopInvariantLoadCandidates(
					fn,
					loop,
					invariantLoadCandidates,
					methods,
					foreignCalls,
				),
	);
	if (guarded === undefined) return undefined;
	const { shape, bindings } = guarded;
	if (conflicts(shape.entryIp, undefined)) return undefined;
	if (numberRecord !== undefined) {
		// In the guarded copy the only write is an admitted own data slot.
		// No coercion, setter, or call can change the receiver or its prototype.
		if (
			bindings.loads.size !== 1 ||
			!bindings.loads.has(numberRecord.methodIp) ||
			bindings.guards.size !== 1 ||
			shape.order.some((ip) => {
				const op = fn.instructions[ip]!;
				return (
					!bindings.loads.has(ip) &&
					!bindings.guards.has(ip) &&
					(!numberRecordInstruction(op, numberRecord.object) ||
						nativeNumericBuiltinInstruction(op) !== undefined)
				);
			}) ||
			(numericLoopNumberRecordFields(fn, shape.order, bindings.loads)?.length ?? 0) < 2
		)
			return undefined;
	}
	const builtinCalls = numericLoopBuiltinCalls(
		fn,
		shape.order,
		bindings,
		representations,
		builtinCallCandidates,
	);
	if (builtinCalls === undefined) return undefined;
	const storage =
		numberRecord !== undefined
			? undefined
			: fixedNumericLoopStorage(
					fn,
					shape,
					body,
					lengthLoads,
					codeUnitReads,
					dataViewCalls,
					foreignCalls,
					bindings,
					facts,
				);
	if (
		storage?.views.some(
			({ object }) =>
				representations[object] !== "boxed" && representations[object] !== "string",
		)
	)
		return undefined;
	const records = new Set(storage?.records ?? []);
	if (
		shape.order.some((ip) => {
			const opcode = fn.instructions[ip]!.opcode;
			const use =
				numberRecord !== undefined &&
				(opcode === "LOAD_PROPERTY_STATIC" || opcode === "STORE_PROPERTY_STATIC") &&
				!bindings.loads.has(ip)
					? "number-record-field"
					: storage?.int32PrefixLength !== undefined &&
						  (opcode === "LOAD_PROPERTY" || opcode === "STORE_PROPERTY")
						? "int32-element"
						: numericLoopLoadUse(fn, ip, bindings.loads, records);
			return conflicts(ip, use);
		}) ||
		(storage === undefined &&
			!integerLoopInstruction(first) &&
			!numericLoopBindingInstruction(fn, header, bindings))
	)
		return undefined;
	// Scalar loops need a profitable operation or a binding they keep unboxed.
	if (
		numberRecord === undefined &&
		storage === undefined &&
		(shape.order.some(
			(ip) =>
				!integerLoopInstruction(fn.instructions[ip]!) &&
				!numericLoopBindingInstruction(fn, ip, bindings),
		) ||
			(bindings.loads.size === 0 &&
				!shape.order.some((ip) => {
					const instruction = fn.instructions[ip]!;
					return (
						(instruction.opcode === "BINARY" &&
							INTEGER_LOOP_PROFITABLE_OPERATORS.has(instruction.operator)) ||
						nativeNumericBuiltinInstruction(instruction) !== undefined
					);
				})))
	)
		return undefined;
	const passed = numericLoopPassedGuards(fn, bindings.guards);
	const targets = new Set<number>();
	for (const ip of shape.order)
		for (const successor of numericLoopRegionSuccessors(fn.instructions[ip]!, ip, passed))
			if (!shape.members.has(successor)) targets.add(successor);
	if (targets.size === 0) return undefined;
	// An inner back edge polls by leaving at its header, since the iteration's stores
	// already happened and a restart would repeat them.
	const exitIps = [...targets, ...shape.inner.keys()].sort((a, b) => a - b);
	// The scalar proof still reads the operands of replaced type checks.
	const elided =
		numberRecord === undefined
			? numericLoopElidedMoves(fn, body, shape, passed, exitIps)
			: new Set<number>();
	const flow = numberRecordDataflow(
		numericLoopElidedView(fn, elided),
		shape.order,
		-1,
		representations,
		storage !== undefined || numberRecord !== undefined,
		storage?.views.some((view) => view.text === true) === true
			? codeUnitReads
			: undefined,
		true,
		new Map(storage?.dataViewCalls?.map((call) => [call.ip, call])),
		new Map(
			(storage?.foreignCalls ?? []).map((ip): [number, FfiScalarEntry] => [
				ip,
				foreignCalls.get(ip)!,
			]),
		),
		bindings.slots,
		numberRecord === undefined
			? bindings
			: { ...bindings, numberChecks: numberRecord.view.numberChecks },
	);
	if (flow === undefined) return undefined;
	const inputs = new Set(flow.inputs);
	const kept = new Set<number>();
	const representable = (register: number) => {
		const representation = representations[register];
		return flow.kinds.get(register) === "number"
			? representation === "number" ||
					representation === "int32" ||
					representation === "boxed"
			: representation === "boolean" || representation === "boxed";
	};
	// The original loop can read a written register before writing it again after an
	// exit that skipped the write, or after a restart, which continues at the header.
	// Nothing inside reads such a register first, so a boxed one keeps the value it
	// entered with until the region writes it, which the entry need not admit.
	const restore = (register: number): boolean => {
		if (!representable(register)) return false;
		if (!inputs.has(register))
			(representations[register] === "boxed" ? kept : inputs).add(register);
		return true;
	};
	const exits: Array<NativeNumericLoopRegionPlan["exits"][number]> = [];
	for (const targetIp of exitIps) {
		if (targetIp >= fn.instructions.length) return undefined;
		const outputs = registersLiveAt(fn, body, targetIp, flow.written);
		const assigned = flow.assigned.get(targetIp) ?? new Set<number>();
		if (
			!outputs.every((register) =>
				assigned.has(register) ? representable(register) : restore(register),
			)
		)
			return undefined;
		exits.push(Object.freeze({ targetIp, outputs: Object.freeze(outputs) }));
	}
	// Handler code that the original loop runs after a throw can read what an earlier
	// iteration wrote.
	if (!registersLiveAt(fn, body, header, flow.written).every(restore)) return undefined;
	const preparedKeys = shape.order.flatMap((ip) => {
		const op = fn.instructions[ip]!;
		return op.opcode === "TO_PROPERTY_KEY" ? [op.dst] : [];
	});
	if (
		preparedKeys.some(
			(key) =>
				inputs.has(key) ||
				kept.has(key) ||
				exits.some((exit) => exit.outputs.includes(key)),
		)
	)
		return undefined;
	// A record is an iteration's borrowed element, never a Number to pass in or out.
	if (
		[...inputs, ...kept].some((register) => records.has(register)) ||
		exits.some((exit) => exit.outputs.some((register) => records.has(register)))
	)
		return undefined;
	// Field reads guard on shapes the original loop caches, and a restart finishes the
	// whole region there; an inner loop entered per iteration retries once they are warm.
	if (shape.inner.size > 0 && records.size > 0) return undefined;
	const claimedIps = [...shape.members, shape.entryIp].sort((a, b) => a - b);
	return Object.freeze({
		...(numberRecord !== undefined
			? { kind: "number-record" as const, storeIp: numberRecord.storeIp }
			: storage === undefined
				? { kind: "integer" as const }
				: { kind: "fixed-numeric" as const, ...storage }),
		id: header,
		entryIp: shape.entryIp,
		inputs: Object.freeze([...inputs].sort((a, b) => a - b)),
		carried: Object.freeze(
			[...inputs].filter((register) => flow.written.has(register)).sort((a, b) => a - b),
		),
		...(kept.size === 0 ? {} : { kept: Object.freeze([...kept].sort((a, b) => a - b)) }),
		exits: Object.freeze(exits),
		claimedIps: Object.freeze(claimedIps),
		borrowedRegisters: borrowedRegisters(fn, claimedIps, body),
		...(elided.size === 0
			? {}
			: { elided: Object.freeze([...elided].sort((a, b) => a - b)) }),
		fallback: "original-instructions",
		...(bindings.slots.size === 0
			? {}
			: { slotSites: Object.freeze([...bindings.slots.values()].sort((a, b) => a - b)) }),
		...numericLoopEntryFields(bindings, builtinCalls),
	});
}

function lowerConstructorInitialization(
	fn: BytecodeFunction,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	jumpTargets: ReadonlySet<number>,
	conflicts: (ip: number) => boolean,
): NativeConstructorInitializationPlan | undefined {
	if (fn.isDerivedConstructor) return undefined;
	// A base constructor initializes `this`; elsewhere an inlined construction
	// initializes the fresh receiver it creates. One plan admits a single receiver.
	const ownReceiver = fn.isClassConstructor;
	let createdReceiver = false;
	const thisAliases = new Set<number>();
	const stores: Array<{ ip: number; instruction: StaticPropertyStore }> = [];
	const pureIps = new Set<number>();
	let thisEscaped = false;
	for (let ip = 0; ip < fn.instructions.length; ip++) {
		const instruction = fn.instructions[ip]!;
		if (ownReceiver && instruction.opcode === "LOAD_THIS") {
			thisAliases.add(instruction.dst);
			pureIps.add(ip);
			continue;
		}
		if (!ownReceiver && instruction.opcode === "CREATE_BASE_CONSTRUCT_RECEIVER") {
			if (createdReceiver) break;
			createdReceiver = true;
			thisAliases.add(instruction.dst);
			continue;
		}
		if (instruction.opcode === "MOVE") {
			const aliasesThis = thisAliases.has(instruction.src);
			thisAliases.delete(instruction.dst);
			if (aliasesThis) thisAliases.add(instruction.dst);
			if (propertyReadRegionPureInstruction(instruction, representations))
				pureIps.add(ip);
			continue;
		}
		const usesThis = [...thisAliases].some((register) =>
			vmInstructionUsesRegister(instruction, register),
		);
		if (
			propertyReadRegionPureInstruction(instruction, representations) ||
			(instruction.opcode === "THROW_IF_TDZ" &&
				(thisAliases.has(instruction.src) ||
					["number", "int32", "boolean"].includes(representations[instruction.src]!)))
		)
			pureIps.add(ip);
		const initialization =
			(instruction.opcode === "DEFINE_PROPERTY" ||
				instruction.opcode === "DEFINE_PRIVATE" ||
				instruction.opcode === "INIT_PRIVATE_FIELDS") &&
			thisAliases.has(instruction.object);
		if (
			instruction.opcode === "STORE_PROPERTY_STATIC" &&
			thisAliases.has(instruction.object) &&
			!thisEscaped &&
			!conflicts(ip)
		) {
			stores.push({ ip, instruction });
		} else if (
			usesThis &&
			!initialization &&
			!(instruction.opcode === "THROW_IF_TDZ" && thisAliases.has(instruction.src))
		) {
			thisEscaped = true;
		}
		for (const register of vmInstructionWriteRegisters(instruction)) {
			thisAliases.delete(register);
		}
	}
	if (stores.length < 2 || stores.length > 32) return undefined;
	const firstIp = stores[0]!.ip;
	const lastIp = stores.at(-1)!.ip;
	const storeIps = stores.map(({ ip }) => ip);
	const claimedIps = Array.from({ length: lastIp - firstIp + 1 }, (_, i) => firstIp + i);
	if (
		stores.some(({ ip }) => ip > firstIp && jumpTargets.has(ip)) ||
		[...jumpTargets].some((ip) => ip > firstIp && ip <= lastIp) ||
		// Admission publishes the final shape before the first store; no intervening effect may observe it.
		claimedIps.some((ip) => !storeIps.includes(ip) && (conflicts(ip) || !pureIps.has(ip)))
	) {
		return undefined;
	}
	return Object.freeze({
		id: firstIp,
		stores: Object.freeze(storeIps),
		claimedIps,
		borrowedRegisters: borrowedRegisters(fn, claimedIps),
	});
}

function lowerPrivateFieldReserve(
	fn: BytecodeFunction,
): NativePrivateFieldReservePlan | undefined {
	if (!fn.isClassConstructor || fn.isDerivedConstructor) return undefined;
	const thisAliases = new Set<number>();
	let firstIp: number | undefined;
	let count = 0;
	const claimedIps: Array<number> = [];
	for (let ip = 0; ip < fn.instructions.length; ip++) {
		const instruction = fn.instructions[ip]!;
		if (instruction.opcode === "LOAD_THIS") {
			thisAliases.add(instruction.dst);
			continue;
		}
		if (instruction.opcode === "MOVE") {
			const aliasesThis = thisAliases.has(instruction.src);
			thisAliases.delete(instruction.dst);
			if (aliasesThis) thisAliases.add(instruction.dst);
			continue;
		}
		const privateCount =
			instruction.opcode === "DEFINE_PRIVATE" && thisAliases.has(instruction.object)
				? 1
				: instruction.opcode === "INIT_PRIVATE_FIELDS" &&
					  thisAliases.has(instruction.object)
					? instruction.keyRegisters.length
					: 0;
		if (privateCount > 0) {
			firstIp ??= ip;
			count += privateCount;
			claimedIps.push(ip);
		}
		for (const register of vmInstructionWriteRegisters(instruction)) {
			thisAliases.delete(register);
		}
	}
	return firstIp === undefined || count < 2
		? undefined
		: Object.freeze({
				id: firstIp,
				count,
				claimedIps,
				borrowedRegisters: borrowedRegisters(fn, claimedIps),
			});
}

function borrowedRegisters(
	fn: BytecodeFunction,
	ips: ReadonlyArray<number>,
	body?: NativeBodyFacts,
): ReadonlyArray<number> {
	const registers = new Set<number>();
	for (const ip of ips) {
		for (const register of body?.reads[ip] ??
			vmInstructionReadRegisters(fn.instructions[ip]!))
			registers.add(register);
		for (const register of body?.writes[ip] ??
			vmInstructionWriteRegisters(fn.instructions[ip]!))
			registers.add(register);
	}
	return [...registers].sort((a, b) => a - b);
}

function lowerPairedArrayLoops(
	fn: BytecodeFunction,
	indexedLoops: ReadonlyArray<NativeIndexedLoopElement>,
	jumpTargets: ReadonlySet<number>,
	conflicts: (ip: number) => boolean,
	receiverObjectPossible: (ip: number) => boolean,
): ReadonlyArray<NativePairedArrayLoopPlan> {
	const plans: Array<NativePairedArrayLoopPlan> = [];
	for (const indexed of indexedLoops) {
		if (plans.some((plan) => plan.lengthLoadIp === indexed.lengthLoadIp)) continue;
		const primary = fn.instructions[indexed.elementLoadIp];
		if (
			primary?.opcode !== "LOAD_PROPERTY" ||
			!receiverObjectPossible(indexed.lengthLoadIp) ||
			!receiverObjectPossible(indexed.elementLoadIp) ||
			primary.object !== indexed.object ||
			primary.key !== indexed.key ||
			primary.dst !== indexed.result
		)
			continue;
		const limit = Math.min(fn.instructions.length, indexed.elementLoadIp + 8);
		let secondary:
			| {
					readonly ip: number;
					readonly instruction: Extract<BytecodeInstruction, { opcode: "LOAD_PROPERTY" }>;
			  }
			| undefined;
		for (let ip = indexed.elementLoadIp + 1; ip < limit; ip++) {
			if (jumpTargets.has(ip)) break;
			const instruction = fn.instructions[ip]!;
			if (
				instruction.opcode === "LOAD_PROPERTY" &&
				instruction.key === indexed.key &&
				instruction.object !== indexed.object &&
				receiverObjectPossible(ip) &&
				!conflicts(ip)
			) {
				secondary = { ip, instruction };
				break;
			}
			if (instruction.opcode !== "THROW_IF_TDZ") break;
		}
		if (secondary === undefined) continue;
		const comparison = fn.instructions[secondary.ip + 1];
		if (
			comparison?.opcode !== "BINARY" ||
			comparison.operator !== "===" ||
			!(
				(comparison.left === indexed.result &&
					comparison.right === secondary.instruction.dst) ||
				(comparison.right === indexed.result &&
					comparison.left === secondary.instruction.dst)
			) ||
			conflicts(secondary.ip + 1)
		)
			continue;
		let secondaryStable = true;
		// The receiver stays live across the backedge, so later register reuse begins after the loop.
		for (let ip = indexed.lengthLoadIp + 1; ip < secondary.ip; ip++) {
			if (
				vmInstructionWriteRegisters(fn.instructions[ip]!).includes(
					secondary.instruction.object,
				)
			) {
				secondaryStable = false;
				break;
			}
		}
		if (!secondaryStable) continue;
		const claimedIps = [
			indexed.lengthLoadIp,
			indexed.elementLoadIp,
			secondary.ip,
			secondary.ip + 1,
		];
		plans.push(
			Object.freeze({
				id: indexed.lengthLoadIp,
				lengthLoadIp: indexed.lengthLoadIp,
				primaryLoadIp: indexed.elementLoadIp,
				primaryObject: indexed.object,
				secondaryLoadIp: secondary.ip,
				secondaryObject: secondary.instruction.object,
				key: indexed.key,
				claimedIps,
				// The admitted receiver pointer survives loop backedges under the parent indexed-loop certificate.
				borrowedRegisters: borrowedRegisters(fn, claimedIps),
			}),
		);
	}
	return Object.freeze(plans);
}

export function lowerNativeFastPaths(
	fn: BytecodeFunction,
	representations: ReadonlyArray<VmRegisterRepresentation>,
	jumpTargets: ReadonlySet<number>,
	conflicts: (ip: number) => boolean,
	selection:
		| {
				readonly kind: "select";
				readonly stringConstants?: ReadonlyArray<ReadonlyArray<number>>;
		  }
		| {
				readonly kind: "render";
				readonly plans: NativeFastPathPlans;
		  },
	indexedLoops: ReadonlyArray<NativeIndexedLoopElement> = [],
	terminalFusion: (
		ip: number,
	) =>
		| { readonly id: number; readonly role: "start" | "finish" | "link" }
		| undefined = () => undefined,
	transparentJumpTargets: ReadonlySet<number> = new Set(),
	materializeUpdateOutputs = true,
	selectUpdates = true,
	body?: NativeBodyFacts,
	numberInputsPossible: (ip: number) => boolean = () => true,
	receiverObjectPossible: (ip: number) => boolean = () => true,
): NativeFastPathLowering {
	let propertyLoadIps: ReadonlyArray<number> = [];
	if (selection.kind === "select") {
		if (body !== undefined) propertyLoadIps = body.staticPropertyLoadIps;
		else {
			const candidates: Array<number> = [];
			for (const [ip, op] of fn.instructions.entries())
				if (op.opcode === "LOAD_PROPERTY_STATIC") candidates.push(ip);
			propertyLoadIps = candidates;
		}
	}
	const handlerTargets =
		selection.kind === "render"
			? []
			: (body?.handlerTargets ??
				(fn.handlers.length === 0
					? []
					: vmExceptionHandlerTargets(fn.instructions.length, fn.handlers)));
	const pairedArrayLoops =
		selection.kind === "render"
			? selection.plans.pairedArrayLoops
			: lowerPairedArrayLoops(
					fn,
					indexedLoops,
					jumpTargets,
					conflicts,
					receiverObjectPossible,
				);
	const pairedArrayLoopActions = new Map<number, NativePairedArrayLoopAction>();
	for (const plan of pairedArrayLoops) {
		pairedArrayLoopActions.set(plan.lengthLoadIp, { role: "admit", plan });
		pairedArrayLoopActions.set(plan.secondaryLoadIp, { role: "load", plan });
	}
	const propertyNumericUpdates: Array<NativePropertyNumericUpdatePlan> = [];
	const propertyNumericUpdateActions = new Map<
		number,
		NativePropertyNumericUpdateAction
	>();
	const updateAction = (
		plan: NativePropertyNumericUpdatePlan,
		role: NativePropertyNumericUpdateAction["role"],
	): NativePropertyNumericUpdateAction => {
		const load = fn.instructions[plan.loadIp]!,
			store = fn.instructions[plan.storeIp]!;
		if (
			load.opcode !== "LOAD_PROPERTY_STATIC" ||
			store.opcode !== "STORE_PROPERTY_STATIC"
		)
			throw new Error("Invalid native property update references");
		return { plan, role, load, store };
	};
	if (selection.kind === "render")
		propertyNumericUpdates.push(...selection.plans.propertyNumericUpdates);
	else {
		let nextUpdateIp = 0;
		for (const ip of propertyLoadIps) {
			if (!selectUpdates) break;
			if (ip < nextUpdateIp) continue;
			const plan = lowerPropertyNumericUpdate(
				fn,
				ip,
				representations,
				jumpTargets,
				(candidate) =>
					conflicts(candidate) ||
					!numberInputsPossible(candidate) ||
					!receiverObjectPossible(candidate) ||
					pairedArrayLoopActions.has(candidate) ||
					propertyNumericUpdateActions.has(candidate),
				transparentJumpTargets,
				materializeUpdateOutputs,
				body,
			);
			if (plan === undefined) continue;
			propertyNumericUpdates.push(plan);
			for (const claimedIp of plan.claimedIps)
				propertyNumericUpdateActions.set(claimedIp, updateAction(plan, "skip"));
			nextUpdateIp = plan.storeIp + 1;
		}
	}
	propertyNumericUpdateActions.clear();
	for (const plan of propertyNumericUpdates) {
		for (const ip of plan.claimedIps)
			propertyNumericUpdateActions.set(ip, updateAction(plan, "skip"));
		propertyNumericUpdateActions.set(plan.loadIp, updateAction(plan, "load"));
		if (plan.constantIp !== undefined)
			propertyNumericUpdateActions.set(plan.constantIp, updateAction(plan, "constant"));
	}

	const propertyProjections: Array<NativePropertyProjectionPlan> = [];
	const propertyProjectionActions = new Map<number, NativePropertyProjectionAction>();
	for (const ip of propertyLoadIps) {
		if (ip + 1 >= fn.instructions.length) break;
		if (propertyProjectionActions.has(ip)) continue;
		const plan = lowerPropertyProjection(
			fn,
			ip,
			representations,
			jumpTargets,
			(candidate) =>
				conflicts(candidate) ||
				!numberInputsPossible(candidate) ||
				!receiverObjectPossible(candidate) ||
				pairedArrayLoopActions.has(candidate) ||
				propertyNumericUpdateActions.has(candidate) ||
				propertyProjectionActions.has(candidate),
			terminalFusion,
			transparentJumpTargets,
			handlerTargets,
			body,
		);
		if (plan === undefined) continue;
		propertyProjections.push(plan);
		for (const claimedIp of plan.claimedIps)
			propertyProjectionActions.set(claimedIp, { role: "skip", plan });
	}
	if (selection.kind === "render")
		propertyProjections.push(...selection.plans.propertyProjections);
	propertyProjectionActions.clear();
	for (const plan of propertyProjections) {
		for (const [index, load] of plan.loads.entries()) {
			propertyProjectionActions.set(load.ip, { role: "load", plan, index });
		}
		for (const [index, step] of plan.steps.entries()) {
			propertyProjectionActions.set(step.ip, { role: "step", plan, index });
		}
		for (const skippedIp of plan.skippedIps) {
			propertyProjectionActions.set(skippedIp, { role: "skip", plan });
		}
		if (plan.terminalStore !== undefined) {
			propertyProjectionActions.set(plan.terminalStore.ip, { role: "store", plan });
		}
	}
	const propertyReadRegions: Array<NativePropertyReadRegionPlan> = [];
	const propertyReadRegionActions = new Map<number, NativePropertyReadRegionAction>();
	if (selection.kind === "render")
		propertyReadRegions.push(...selection.plans.propertyReadRegions);
	else {
		const regionBody = body ?? analyzeNativeBodyFacts(fn);
		let nextRegionIp = 0;
		let windowEnd = 0;
		for (let index = 0; index < propertyLoadIps.length; index++) {
			const ip = propertyLoadIps[index]!;
			if (ip < nextRegionIp) continue;
			let limit = Math.min(fn.instructions.length, ip + PROPERTY_READ_REGION_WINDOW);
			// Only a later static load can lengthen the claimed prefix.
			if (regionBody.projection === undefined) {
				windowEnd = Math.max(windowEnd, index);
				while (
					windowEnd + 1 < propertyLoadIps.length &&
					propertyLoadIps[windowEnd + 1]! < limit
				)
					windowEnd++;
				if (
					windowEnd === index ||
					(windowEnd === index + 1 && propertyLoadIps[windowEnd] === ip + 1)
				)
					continue;
				limit = propertyLoadIps[windowEnd]! + 1;
			}
			const plan = lowerPropertyReadRegion(
				fn,
				ip,
				representations,
				jumpTargets,
				(candidate) =>
					conflicts(candidate) ||
					!receiverObjectPossible(candidate) ||
					terminalFusion(candidate) !== undefined ||
					pairedArrayLoopActions.has(candidate) ||
					propertyNumericUpdateActions.has(candidate) ||
					propertyProjectionActions.has(candidate),
				regionBody,
				limit,
			);
			if (plan === undefined) continue;
			propertyReadRegions.push(plan);
			nextRegionIp = plan.endIp + 1;
		}
	}
	for (const plan of propertyReadRegions)
		for (const [index, load] of plan.loads.entries())
			propertyReadRegionActions.set(load.ip, { plan, index });
	const readRegionClaims = new Set(
		selection.kind === "select"
			? propertyReadRegions.flatMap((plan) => plan.claimedIps)
			: [],
	);
	const propertyReadPairs: Array<NativePropertyReadPairPlan> = [];
	const propertyReadPairActions = new Map<number, NativePropertyReadPairAction>();
	if (selection.kind === "render")
		propertyReadPairs.push(...selection.plans.propertyReadPairs);
	else {
		let nextPairIp = 0;
		for (const ip of propertyLoadIps) {
			if (ip < nextPairIp) continue;
			if (ip + 1 >= fn.instructions.length) break;
			const first = fn.instructions[ip]!,
				second = fn.instructions[ip + 1]!;
			if (
				first.opcode !== "LOAD_PROPERTY_STATIC" ||
				second.opcode !== "LOAD_PROPERTY_STATIC"
			)
				continue;
			const prototypeMember =
				first.dst === second.object &&
				stringConstantEquals(selection.stringConstants?.[first.stringIndex], "prototype")
					? second.stringIndex
					: undefined;
			if (
				(prototypeMember === undefined && first.object !== second.object) ||
				first.dst === first.object ||
				representations[first.dst] !== "boxed" ||
				representations[second.dst] !== "boxed" ||
				jumpTargets.has(ip + 1) ||
				[ip, ip + 1].some(
					(candidate) =>
						conflicts(candidate) ||
						(prototypeMember === undefined && !receiverObjectPossible(candidate)) ||
						pairedArrayLoopActions.has(candidate) ||
						propertyNumericUpdateActions.has(candidate) ||
						propertyProjectionActions.has(candidate) ||
						readRegionClaims.has(candidate),
				)
			)
				continue;
			propertyReadPairs.push(
				Object.freeze({
					id: ip,
					...(prototypeMember === undefined ? {} : { prototypeMember }),
					object: first.object,
					loads: [
						{ ip, icIndex: first.icIndex },
						{ ip: ip + 1, icIndex: second.icIndex },
					],
					claimedIps: [ip, ip + 1],
					borrowedRegisters: [...new Set([first.object, first.dst, second.dst])].sort(
						(a, b) => a - b,
					),
					fallback: "original-instructions",
				}),
			);
			nextPairIp = ip + 2;
		}
	}
	for (const plan of propertyReadPairs) {
		propertyReadPairActions.set(plan.loads[0]!.ip, { plan, role: "first" });
		propertyReadPairActions.set(plan.loads[1]!.ip, { plan, role: "second" });
	}

	const constructorInitialization =
		selection.kind === "render"
			? selection.plans.constructorInitialization
			: lowerConstructorInitialization(
					fn,
					representations,
					jumpTargets,
					(candidate) =>
						conflicts(candidate) ||
						pairedArrayLoopActions.has(candidate) ||
						propertyNumericUpdateActions.has(candidate) ||
						propertyProjectionActions.has(candidate),
				);
	const privateFieldReserve =
		selection.kind === "render"
			? selection.plans.privateFieldReserve
			: lowerPrivateFieldReserve(fn);
	const constructorInitializationActions = new Map<
		number,
		NativeConstructorInitializationAction
	>();
	const constructorStores =
		constructorInitialization?.stores.map((ip) => {
			const instruction = fn.instructions[ip]!;
			if (instruction.opcode !== "STORE_PROPERTY_STATIC")
				throw new Error("Invalid native constructor store reference");
			return instruction;
		}) ?? [];
	for (const [index, store] of constructorInitialization?.stores.entries() ?? []) {
		constructorInitializationActions.set(store, {
			plan: constructorInitialization!,
			index,
			stores: constructorStores,
		});
	}
	return Object.freeze({
		literalPropertyDefinitions:
			selection.kind === "render" ? selection.plans.literalPropertyDefinitions : [],
		mathCalls: selection.kind === "render" ? selection.plans.mathCalls : [],
		numberPredicates: selection.kind === "render" ? selection.plans.numberPredicates : [],
		stringTransforms: selection.kind === "render" ? selection.plans.stringTransforms : [],
		arrayInitializations:
			selection.kind === "render" ? selection.plans.arrayInitializations : [],
		mapEntries: selection.kind === "render" ? selection.plans.mapEntries : [],
		objectEnumerationSnapshots:
			selection.kind === "render" ? selection.plans.objectEnumerationSnapshots : [],
		spanContinuations:
			selection.kind === "render" ? selection.plans.spanContinuations : [],
		arrayPresence: selection.kind === "render" ? selection.plans.arrayPresence : [],
		arrayPairDestructure:
			selection.kind === "render" ? selection.plans.arrayPairDestructure : [],
		pairedArrayLoops,
		pairedArrayLoopActions,
		propertyNumericUpdates: Object.freeze(propertyNumericUpdates),
		propertyNumericUpdateActions,
		propertyProjections: Object.freeze(propertyProjections),
		propertyProjectionActions,
		propertyReadRegions: Object.freeze(propertyReadRegions),
		propertyReadRegionActions,
		propertyReadPairs: Object.freeze(propertyReadPairs),
		propertyReadPairActions,
		numberRecordRegions:
			selection.kind === "render" ? selection.plans.numberRecordRegions : [],
		numericLoopRegions:
			selection.kind === "render" ? selection.plans.numericLoopRegions : [],
		...(constructorInitialization === undefined ? {} : { constructorInitialization }),
		constructorInitializationActions,
		...(privateFieldReserve === undefined ? {} : { privateFieldReserve }),
	});
}

function selectArrayWindows(
	native: NativeFunctionPlan,
	reserved: ReadonlySet<number>,
	pairedArrayLoops: ReadonlyArray<NativePairedArrayLoopPlan>,
	body: NativeBodyFacts,
	receiverObjectPossible: (ip: number) => boolean,
): Pick<NativeFastPathPlans, "arrayPresence" | "arrayPairDestructure"> {
	const fn = native.body;
	const entries = body.externalEntries;
	const polls = new Set(
		native.gc.safepoints
			.filter((point) => point.kind === "loop-backedge")
			.map((point) => point.instructionIp),
	);
	const incoming = body.branchSources;
	const owners = new Map<number, Array<number>>();
	for (const [index, region] of native.specializations.entries())
		for (const ip of region.claimedIps) {
			const regions = owners.get(ip) ?? [];
			regions.push(index);
			owners.set(ip, regions);
		}
	const claimed = new Set(reserved);
	const pairWindow = (regionIndex: number, start: number, end: number) => {
		const ips = Array.from({ length: end - start + 1 }, (_, index) => start + index);
		if (
			pairedArrayLoops.some((plan) =>
				plan.claimedIps.some((ip) => ip >= start && ip <= end),
			) ||
			ips.some(
				(ip) => claimed.has(ip) || polls.has(ip) || (ip > start && entries.has(ip)),
			) ||
			ips.some((ip) =>
				(owners.get(ip) ?? []).some((index) => {
					if (index === regionIndex) return false;
					const parent = native.specializations[regionIndex]!,
						region = native.specializations[index]!;
					// Result virtualization is the cursor's noncollecting step overlay.
					return !(
						parent.kind === "array-values-iterator-cursor" &&
						region.kind === "iterator-result-virtualization" &&
						region.stepIps.every((step) => parent.stepIps.includes(step))
					);
				}),
			) ||
			ips.some(
				(ip) =>
					ip > start &&
					(incoming.get(ip) ?? []).some((source) => source < start || source > end),
			)
		)
			return undefined;
		return ips;
	};
	const borrow = (ips: ReadonlyArray<number>) =>
		[...new Set(ips.flatMap((ip) => [...body.reads[ip]!, ...body.writes[ip]!]))].sort(
			(left, right) => left - right,
		);
	const arrayPresence: Array<NativeArrayPresencePlan> = [];
	const arrayPairDestructure: Array<NativeArrayPairDestructurePlan> = [];
	for (const [regionIndex, region] of native.specializations.entries()) {
		if (region.kind === "array-values-iterator-cursor" && region.stepIps.length === 2) {
			const initializeIp = region.initializeIp,
				[firstStepIp, secondStepIp] = region.stepIps as [number, number];
			const initialize = fn.instructions[initializeIp],
				first = fn.instructions[firstStepIp],
				second = fn.instructions[secondStepIp],
				branch = fn.instructions[secondStepIp + 1],
				closeJump = fn.instructions[secondStepIp + 2],
				closeIp = secondStepIp + 3,
				close = fn.instructions[closeIp],
				afterClose = fn.instructions[secondStepIp + 4],
				continuationIp = secondStepIp + 5;
			if (
				fn.isAsync ||
				fn.isGenerator ||
				initialize?.opcode !== "GET_ITERATOR" ||
				!receiverObjectPossible(initializeIp) ||
				firstStepIp !== initializeIp + 1 ||
				secondStepIp !== firstStepIp + 1 ||
				first?.opcode !== "ITERATOR_STEP" ||
				second?.opcode !== "ITERATOR_STEP" ||
				branch?.opcode !== "JUMP_IF" ||
				branch.cond !== second.doneDst ||
				branch.targetIp !== continuationIp ||
				closeJump?.opcode !== "JUMP" ||
				closeJump.targetIp !== closeIp ||
				close?.opcode !== "ITERATOR_CLOSE" ||
				!close.normal ||
				close.iterator !== region.iterator ||
				afterClose?.opcode !== "JUMP" ||
				afterClose.targetIp !== continuationIp ||
				[first, second].some(
					(step) =>
						native.registerRepresentations[step.valueDst] !== "boxed" ||
						!["boolean", "boxed"].includes(native.registerRepresentations[step.doneDst]!),
				)
			)
				continue;
			const claimedIps = pairWindow(regionIndex, initializeIp, continuationIp - 1);
			if (claimedIps === undefined) continue;
			arrayPairDestructure.push({
				regionIndex,
				initializeIp,
				firstStepIp,
				secondStepIp,
				closeIp,
				continuationIp,
				claimedIps,
				borrowedRegisters: borrow(claimedIps),
				fallback: "original-iterator-protocol",
			});
			for (const ip of claimedIps) claimed.add(ip);
		}
	}
	// Only the true edge carries the dense value. The absent edge may loop,
	// call or collect before it reaches another membership test.
	for (const membershipIp of body.membershipIps) {
		const membership = fn.instructions[membershipIp]!;
		const branchIp = membershipIp + 1;
		const branch = fn.instructions[branchIp];
		if (
			membership.opcode !== "BINARY" ||
			branch?.opcode !== "JUMP_IF" ||
			branch.cond !== membership.dst ||
			branch.targetIp <= branchIp + 1 ||
			membership.dst === membership.left ||
			membership.dst === membership.right ||
			!receiverObjectPossible(membershipIp) ||
			!["boolean", "boxed"].includes(native.registerRepresentations[membership.dst]!) ||
			!["int32", "number"].includes(native.registerRepresentations[membership.left]!)
		)
			continue;
		const claimedIps = [membershipIp, branchIp];
		let loadIp = branch.targetIp;
		while (loadIp < branch.targetIp + 4) {
			const move = fn.instructions[loadIp];
			if (
				move?.opcode !== "MOVE" ||
				move.dst === membership.left ||
				move.dst === membership.right
			)
				break;
			claimedIps.push(loadIp++);
		}
		const load = fn.instructions[loadIp];
		if (
			load?.opcode !== "LOAD_PROPERTY" ||
			load.key !== membership.left ||
			load.object !== membership.right
		)
			continue;
		claimedIps.push(loadIp);
		if (
			claimedIps.some((ip, index) => {
				if (
					claimed.has(ip) ||
					polls.has(ip) ||
					!nativePlanKeepsOrdinaryLowering(native.instructions[ip])
				)
					return true;
				if (
					(owners.get(ip) ?? []).some(
						(owner) =>
							native.specializations[owner]!.kind !== "indexed-length-loop" ||
							!owners.get(loadIp)?.includes(owner),
					)
				)
					return true;
				if (index === 0) return false;
				const preds = bytecodePredecessors(fn, body, ip);
				return (
					entries.has(ip) || preds.length !== 1 || preds[0] !== claimedIps[index - 1]
				);
			}) ||
			pairedArrayLoops.some((plan) =>
				plan.claimedIps.some(
					(ip) =>
						claimedIps.includes(ip) && !(ip === loadIp && ip === plan.primaryLoadIp),
				),
			)
		)
			continue;
		arrayPresence.push({
			membershipIp,
			loadIp,
			claimedIps,
			borrowedRegisters: borrow(claimedIps),
			fallback: "original-instructions",
		});
		for (const ip of claimedIps) claimed.add(ip);
	}
	return { arrayPresence, arrayPairDestructure };
}

function stringConstantIsArrayIndex(units: ReadonlyArray<number>): boolean {
	if (units.length === 0) return false;
	if (units[0] === 0x30) return units.length === 1;
	if (units[0]! < 0x31 || units[0]! > 0x39) return false;
	let index = 0;
	for (const unit of units) {
		if (unit < 0x30 || unit > 0x39) return false;
		index = index * 10 + unit - 0x30;
		if (index > 0xffff_fffe) return false;
	}
	return true;
}

function selectLiteralPropertyDefinitions(
	native: NativeFunctionPlan,
	body: NativeBodyFacts,
	strings: ReadonlyArray<ReadonlyArray<number>>,
	groups: ReadonlyArray<ReadonlyArray<number>>,
): Array<NativeLiteralPropertyDefinitionPlan> {
	if (!body.hasStringLiteral) return [];
	let literalAt: ReturnType<typeof createNativeStringLiteralQuery> | undefined;
	const plans: Array<NativeLiteralPropertyDefinitionPlan> = [];
	for (const ip of body.propertyDefinitionIps) {
		const op = native.body.instructions[ip]!;
		if (op.opcode !== "DEFINE_PROPERTY" || body.projection?.unreachable.has(ip)) continue;
		const representation = native.registerRepresentations[op.key];
		if (
			representation === "number" ||
			representation === "int32" ||
			representation === "boolean"
		)
			continue;
		const prior = native.body.instructions[ip - 1];
		const index =
			prior?.opcode === "CREATE_STRING" &&
			prior.dst === op.key &&
			!body.jumpTargets.has(ip)
				? prior.stringIndex
				: (literalAt ??= createNativeStringLiteralQuery(native, body, {
						externalGroups: groups,
						literalFact: (index) => index,
					}))(ip, op.key);
		const units = index === undefined ? undefined : strings[index];
		if (index !== undefined && units !== undefined && !stringConstantIsArrayIndex(units))
			plans.push({ instructionIp: ip, stringIndex: index });
	}
	return plans;
}

export function analyzeNativeFastPaths(
	native: NativeFunctionPlan,
	entry?: NativeDirectEntryPlan,
	stringConstants: ReadonlyArray<ReadonlyArray<number>> = [],
	body = analyzeNativeBodyFacts(native.body),
	functions: ReadonlyArray<BytecodeFunction> = [],
): {
	readonly plans: NativeFastPathPlans;
	readonly refineForControlFlow: (body: NativeBodyFacts) => NativeFastPathPlans;
} {
	const fn = native.body;
	const { handlerEntries, jumpTargets, branchSources } = body;
	const loopHeaders: Array<number> = [];
	let hasBackedge = false;
	for (const [header, sources] of branchSources) {
		if (!sources.some((source) => source >= header)) continue;
		hasBackedge = true;
		if (jumpTargets.has(header) && !body.externalEntries.has(header))
			loopHeaders.push(header);
	}
	loopHeaders.sort((left, right) => left - right);
	const literalPropertyDefinitions: Array<NativeLiteralPropertyDefinitionPlan> = [];
	const mathCalls: Array<NativeMathCallPlan> = [];
	const numberPredicates: Array<NativeNumberPredicatePlan> = [];
	const stringTransforms: Array<NativeStringTransformPlan> = [];
	for (const ip of body.callIps) {
		const op = fn.instructions[ip]!;
		if (op.opcode === "CALL_KNOWN") {
			const transform = selectNativeStringTransform(native, ip, stringConstants);
			if (transform !== undefined) stringTransforms.push(transform);
		}
		if (
			op.opcode === "CALL_KNOWN" &&
			!op.construct &&
			op.argumentMode === undefined &&
			NUMBER_PREDICATES.has(op.operation)
		) {
			const first = op.arguments[0];
			const input = first === undefined ? undefined : decodeVmValueOperand(first);
			const rep =
				input?.kind === "register"
					? native.registerRepresentations[input.register]
					: undefined;
			const masks = native.facts?.[ip]?.inputKindMasks;
			const exactNumber =
				masks !== undefined &&
				compilerBuiltinInputKindsAreValid(masks, op.arguments.length + 1) &&
				masks[1] === COMPILER_VALUE_KIND_NUMBER;
			const mode =
				input === undefined ||
				(input.kind !== "register" && input.kind !== "number") ||
				rep === "string" ||
				rep === "boolean" ||
				(masks !== undefined &&
					((masks[1] ?? COMPILER_VALUE_KIND_TOP) & COMPILER_VALUE_KIND_NUMBER) === 0)
					? "non-number"
					: rep === "int32" || native.facts?.[ip]?.inputIntegerRanges?.[1] !== undefined
						? "integer"
						: input.kind === "number" || rep === "number" || exactNumber
							? "number"
							: "boxed";
			numberPredicates.push({ instructionIp: ip, mode });
		}
		const plan = native.instructions[ip];
		const builtin = plan?.kind === "call" ? plan.guardedBuiltinCall : undefined;
		if (op.opcode !== "CALL" || builtin === undefined) continue;
		const arity = nativeGuardedMathArity(builtin.operation, op.arguments.length);
		if (arity === undefined) continue;
		mathCalls.push({
			instructionIp: ip,
			operation: builtin.operation,
			arity,
		});
	}
	for (const ip of body.propertyDefinitionIps) {
		const op = fn.instructions[ip]!;
		const prior = fn.instructions[ip - 1];
		if (
			op.opcode === "DEFINE_PROPERTY" &&
			prior?.opcode === "CREATE_STRING" &&
			prior.dst === op.key &&
			!jumpTargets.has(ip)
		) {
			const units = stringConstants[prior.stringIndex];
			if (units !== undefined && !stringConstantIsArrayIndex(units)) {
				literalPropertyDefinitions.push({
					instructionIp: ip,
					stringIndex: prior.stringIndex,
				});
			}
		}
	}
	const transparent = new Set<number>();
	if (native.mode === "direct" && (native.literalSwitches?.length ?? 0) === 0) {
		for (const [ip, op] of fn.instructions.entries()) {
			if (
				op.opcode === "JUMP" &&
				op.targetIp === ip + 1 &&
				branchSources.get(ip + 1)?.length === 1 &&
				!handlerEntries.has(ip + 1)
			)
				transparent.add(ip + 1);
		}
	}
	const blocked = new Set([
		...(entry?.fieldParameters?.loads.map((load) => load.instructionIp) ?? []),
		...nativeRecordCallIps(native),
	]);
	// A physically forward copy edge can still poll on a native or exceptional cycle.
	const pollingEdges = new Set(
		native.gc.safepoints.flatMap((point) =>
			point.kind === "loop-backedge" ? [point.instructionIp] : [],
		),
	);
	const unavailable = (ip: number) => blocked.has(ip) || pollingEdges.has(ip);
	const numberInputsPossible = (ip: number): boolean => {
		const op = fn.instructions[ip];
		if (op?.opcode !== "BINARY" && op?.opcode !== "UNARY") return true;
		if (op?.opcode === "UNARY" && (op.operator === "!" || op.operator === "typeof"))
			return true;
		const masks = native.facts?.[ip]?.inputKindMasks;
		if (
			op.opcode === "BINARY" &&
			["==", "!=", "===", "!=="].includes(op.operator) &&
			masks?.some((mask) => mask !== 0 && (mask & ~COMPILER_VALUE_KIND_NULLISH) === 0)
		)
			return true;
		return (
			masks === undefined ||
			masks.every((mask) => (mask & COMPILER_VALUE_KIND_NUMBER) !== 0)
		);
	};
	const receiverObjectPossible = (ip: number): boolean => {
		const op = fn.instructions[ip];
		let receiver: number;
		if (op?.opcode === "GET_ITERATOR") receiver = op.source;
		else if (op?.opcode === "BINARY" && op.operator === "in") receiver = op.right;
		else if (
			op?.opcode === "LOAD_PROPERTY_STATIC" ||
			op?.opcode === "STORE_PROPERTY_STATIC" ||
			op?.opcode === "LOAD_PROPERTY" ||
			op?.opcode === "STORE_PROPERTY"
		)
			receiver = op.object;
		else return true;
		return (
			((instructionInputKind(native.facts?.[ip], receiver) ?? COMPILER_VALUE_KIND_TOP) &
				COMPILER_VALUE_KIND_OBJECT) !==
			0
		);
	};
	for (const site of native.fieldCalls ?? [])
		for (let ip = site.allocationIp; ip <= site.callIp; ip++) blocked.add(ip);
	for (const site of native.literalSwitches ?? [])
		for (let ip = site.instructionIp; ip <= site.endIp; ip++) blocked.add(ip);
	const fusions = new Map<
		number,
		{
			readonly id: number;
			readonly finishIp: number;
			readonly role: "start" | "finish" | "link";
		}
	>();
	const mapEntryBlocked = new Set(blocked);
	const snapshotOverlayIps = new Set<number>();
	const snapshotBlocked = new Set(blocked);
	const snapshotStackObservations = new Map<number, Set<number>>();
	for (const [index, region] of native.specializations.entries()) {
		if (region.kind !== "stack-object-plan") continue;
		const observations = new Set<number>();
		for (const site of region.sites) {
			for (const materialization of site.materializations) {
				const op = fn.instructions[materialization.ip];
				if (
					materialization.kind === "observe" &&
					(op?.opcode === "CALL" || op?.opcode === "CALL_KNOWN")
				)
					observations.add(materialization.ip);
			}
		}
		snapshotStackObservations.set(index, observations);
		for (const ip of observations) snapshotOverlayIps.add(ip);
	}
	// Numeric loop regions keep indexed-length loop, Array cursor and charCodeAt chain code
	// as their fallback.
	const numericLoopBlocked = new Set(blocked);
	const cursorSteps = new Map<number, { initializeIp: number; iterator: number }>();
	const indexedLoops: Array<NativeIndexedLoopElement> = [];
	for (const action of native.regionActions) {
		const region = native.specializations[action.regionIndex]!;
		if (region.kind !== "indexed-length-loop")
			for (const ip of region.claimedIps)
				if (!snapshotStackObservations.get(action.regionIndex)?.has(ip))
					snapshotBlocked.add(ip);
		if (region.kind !== "builtin-collection-call-chain")
			for (const ip of region.claimedIps) mapEntryBlocked.add(ip);
		if (region.kind !== "numeric-fusion") {
			blocked.add(action.ip);
			for (const ip of region.claimedIps) blocked.add(ip);
		}
		if (
			region.kind !== "numeric-fusion" &&
			region.kind !== "indexed-length-loop" &&
			region.kind !== "array-values-iterator-cursor" &&
			region.kind !== "iterator-result-virtualization" &&
			region.kind !== "string-method-chain"
		) {
			numericLoopBlocked.add(action.ip);
			for (const ip of region.claimedIps) numericLoopBlocked.add(ip);
		}
		if (
			region.kind === "array-values-iterator-cursor" &&
			region.stateSynchronization === "materialize-before-observation"
		)
			for (const stepIp of region.stepIps)
				cursorSteps.set(stepIp, {
					initializeIp: region.initializeIp,
					iterator: region.iterator,
				});
		switch (region.kind) {
			case "numeric-fusion": {
				if (action.role === "source") {
					blocked.add(action.ip);
					numericLoopBlocked.add(action.ip);
					break;
				}
				if (
					region.carried !== undefined &&
					(action.role === "materialize" ||
						action.ip === region.carried.nodeIp ||
						action.ip === region.pairs.at(-1)?.finishIp)
				) {
					blocked.add(action.ip);
					numericLoopBlocked.add(action.ip);
					snapshotBlocked.add(action.ip);
					mapEntryBlocked.add(action.ip);
				}
				if (action.role === "materialize") break;
				const pair = region.pairs[action.primaryIndex!]!;
				if (
					native.instructions[pair.firstIp]?.kind !== "unsigned-arithmetic" &&
					native.instructions[pair.finishIp]?.kind !== "unsigned-arithmetic"
				) {
					if (action.role !== "start" && action.role !== "finish")
						throw new Error("Invalid numeric-fusion action");
					// A chain's interior finishes one pair and starts the next.
					fusions.set(
						action.ip,
						fusions.has(action.ip)
							? { id: pair.firstIp, finishIp: pair.finishIp, role: "link" }
							: { id: pair.firstIp, finishIp: pair.finishIp, role: action.role },
					);
				}
				break;
			}
			case "indexed-length-loop": {
				snapshotOverlayIps.add(action.ip);
				blocked.add(action.ip);
				const site = region.sites[action.primaryIndex!]!;
				// A numeric loop restart spills the bytecode registers, while a reverse
				// indexed fallback reads its own induction local initialized before the loop.
				if (site.reverseInduction !== undefined) numericLoopBlocked.add(action.ip);
				const element =
					action.role === "element" ? site.elements[action.secondaryIndex!] : undefined;
				const op = fn.instructions[action.ip]!;
				if (
					element?.kind === "load" &&
					element.arrayIndexIsUint32 &&
					op.opcode === "LOAD_PROPERTY"
				)
					indexedLoops.push({
						lengthLoadIp: site.loadIp,
						elementLoadIp: action.ip,
						object: op.object,
						key: op.key,
						result: op.dst,
					});
				break;
			}
		}
	}
	const claim = (ip: number) => {
		blocked.add(ip);
		numericLoopBlocked.add(ip);
	};
	const spanBlocked = new Set([...blocked, ...pollingEdges, ...fusions.keys()]);
	const enumerationBlocked = new Set([
		...[...blocked].filter((ip) => !snapshotOverlayIps.has(ip)),
		...snapshotBlocked,
		...pollingEdges,
	]);
	const spanContinuations = selectNativeSpanContinuations(
		native,
		body,
		stringConstants,
		(ip) => unavailable(ip) || fusions.has(ip),
	);
	for (const plan of spanContinuations) for (const ip of plan.claimedIps) claim(ip);
	const mapEntries = selectNativeMapEntries(
		native,
		body,
		(ip) => mapEntryBlocked.has(ip) || pollingEdges.has(ip),
	);
	for (const plan of mapEntries) for (const ip of plan.claimedIps) claim(ip);
	const arrayBlocked = new Set([...blocked, ...pollingEdges]);
	const arrayInitializations = selectNativeArrayInitializations(
		native,
		body,
		stringConstants,
		unavailable,
	);
	for (const plan of arrayInitializations) for (const ip of plan.claimedIps) claim(ip);
	const numberRecordRegions: Array<NativeNumberRecordRegionPlan> = [];
	const numericLoopRegions: Array<NativeNumericLoopRegionPlan> = [];
	const objectEnumerationSnapshots = selectNativeObjectEnumerationSnapshots(
		native,
		body,
		stringConstants,
		(ip) =>
			(blocked.has(ip) && !snapshotOverlayIps.has(ip)) ||
			snapshotBlocked.has(ip) ||
			pollingEdges.has(ip),
	);
	for (const plan of objectEnumerationSnapshots)
		for (const ip of plan.claimedIps) claim(ip);
	// Profiled sites observe each original instruction.
	if (fn.profileSiteIds === undefined) {
		if (native.mode === "direct") {
			const loops =
				body.staticPropertyLoadIps.length > 0 &&
				(hasBackedge || body.projection !== undefined)
					? bytecodeLoopInstructions(fn)
					: undefined;
			for (const ip of body.staticPropertyLoadIps) {
				if (unavailable(ip)) continue;
				const plan = lowerNumberRecordRegion(
					fn,
					ip,
					native.registerRepresentations,
					body,
					(candidate) => {
						return (
							unavailable(candidate) ||
							!numberInputsPossible(candidate) ||
							!receiverObjectPossible(candidate) ||
							!nativePlanKeepsOrdinaryLowering(native.instructions[candidate])
						);
					},
					loops?.[ip] === 1,
				);
				if (plan === undefined) continue;
				const members = new Set(plan.claimedIps);
				// Fallback fusion temporaries cannot enter or leave the admitted record state.
				if (
					plan.claimedIps.some((ip) => {
						const fusion = fusions.get(ip);
						return (
							fusion !== undefined &&
							(!members.has(fusion.id) || !members.has(fusion.finishIp))
						);
					})
				)
					continue;
				numberRecordRegions.push(plan);
				// A loop region keeps a number-record region's code as its per-iteration fallback.
				for (const claimedIp of plan.claimedIps) blocked.add(claimedIp);
			}
			// Paired Array loops compare elements of any type, so numeric regions leave them alone.
			for (const plan of lowerPairedArrayLoops(
				fn,
				indexedLoops,
				jumpTargets,
				(ip) =>
					unavailable(ip) || !nativePlanKeepsOrdinaryLowering(native.instructions[ip]),
				receiverObjectPossible,
			))
				for (const ip of plan.claimedIps) numericLoopBlocked.add(ip);
		}

		if (loopHeaders.length > 0) {
			// An Array view's length is an own data property, so any `.length` load can bound its loop.
			const lengthLoads = new Set<number>();
			// Element and length stores, the only ones a region makes, never change other keys,
			// and a region stores no global name.
			const invariantLoadCandidates = new Set<number>();
			for (const [ip, op] of fn.instructions.entries()) {
				if (op.opcode === "LOAD_PROPERTY_STATIC_ARRAY_LENGTH") lengthLoads.add(ip);
				else if (op.opcode === "LOAD_GLOBAL_PROPERTY") invariantLoadCandidates.add(ip);
				else if (op.opcode === "LOAD_PROPERTY_STATIC") {
					const units = stringConstants[op.stringIndex];
					if (units !== undefined && String.fromCharCode(...units) === "length")
						lengthLoads.add(ip);
					else if (units !== undefined && !stringConstantIsArrayIndex(units))
						invariantLoadCandidates.add(ip);
				} else if (op.opcode === "PROBE_READ" && op.readKind === "getter") {
					// Like a value, the getter such a key resolves to stays while the region
					// stores only elements and lengths.
					const units = stringConstants[op.stringIndex];
					if (
						units !== undefined &&
						String.fromCharCode(...units) !== "length" &&
						!stringConstantIsArrayIndex(units)
					)
						invariantLoadCandidates.add(ip);
				}
			}
			// World facts alone make these the builtin on any primitive string, so a region
			// reads their code units directly once its entry admits the string.
			const calleeWriters = new Map<number, Array<BytecodeInstruction>>();
			for (const [ip, op] of fn.instructions.entries()) {
				const written =
					body.projection === undefined
						? body.writes[ip]!
						: vmInstructionWriteRegisters(op);
				for (const register of written) {
					const writers = calleeWriters.get(register);
					if (writers === undefined) calleeWriters.set(register, [op]);
					else writers.push(op);
				}
			}
			const codeUnitReads = new Set<number>();
			for (const ip of body.callIps) {
				const call = fn.instructions[ip]!;
				const plan = native.instructions[ip];
				if (
					call.opcode === "CALL" &&
					plan?.kind === "call" &&
					plan.guardedBuiltinCall?.operation === "String.prototype.charCodeAt" &&
					plan.guardedBuiltinCall.guard.dependencies.every(
						(dependency) => dependency.kind === "world",
					) &&
					call.callee !== call.thisValue &&
					(calleeWriters.get(call.callee) ?? []).every(
						(writer) =>
							writer.opcode === "LOAD_PROPERTY_STATIC" &&
							writer.object === call.thisValue &&
							String.fromCharCode(...(stringConstants[writer.stringIndex] ?? [])) ===
								"charCodeAt",
					)
				)
					codeUnitReads.add(ip);
			}
			const dataViewCalls = numericLoopDataViewCalls(
				fn,
				body,
				stringConstants,
				(ip) => native.instructions[ip],
				calleeWriters,
			);
			const foreignCalls = numericLoopForeignCalls(
				fn,
				body,
				(ip) => native.instructions[ip],
				(ip) => native.facts?.[ip],
				native.registerRepresentations,
			);
			const builtinCalls = numericLoopBuiltinCallCandidates(
				fn,
				(ip) => native.instructions[ip],
			);
			const builtinCallView = numericLoopBuiltinCallView(fn, builtinCalls);
			const expectedKinds = predictedTypedArrayKinds(fn, stringConstants);
			for (const header of loopHeaders) {
				if (numericLoopBlocked.has(header)) continue;
				const plan = lowerNumericLoopRegion(
					builtinCallView,
					header,
					native.registerRepresentations,
					body,
					// Its back edge polls by returning the iteration to the original loop.
					(candidate, use) => {
						const plan = native.instructions[candidate];
						const kind = plan?.kind;
						return (
							numericLoopBlocked.has(candidate) ||
							!numberInputsPossible(candidate) ||
							// Operand kind proofs refine the double lowering; the region replaces it.
							(!nativePlanKeepsOrdinaryLowering(native.instructions[candidate]) &&
								kind !== "unsigned-arithmetic" &&
								!(use === "int32-element" && kind === "exact-contained-array-element") &&
								!typedArrayElementPlan(kind) &&
								kind !== "contained-fixed-typed-array-length" &&
								!(
									kind === "call" &&
									(codeUnitReads.has(candidate) ||
										dataViewCalls.has(candidate) ||
										foreignCalls.has(candidate) ||
										builtinCalls.has(candidate))
								) &&
								kind !== "primitive-string-length" &&
								kind !== "exact-array-length" &&
								// Layout proofs choose a field read's lowering; the entry guards its own,
								// and an element's field read checks the same class cells first.
								!(
									use === "entry-load" &&
									(kind === "class-layout" ||
										kind === "exact-own-slot" ||
										kind === "known-own-data")
								) &&
								!(
									use === "record-field" &&
									plan?.kind === "class-layout" &&
									plan.site.kind === "slot"
								) &&
								!(
									use === "number-record-field" &&
									(kind === "exact-own-slot" ||
										kind === "known-own-data" ||
										(plan?.kind === "class-layout" && plan.site.kind === "slot"))
								))
						);
					},
					lengthLoads,
					cursorSteps,
					codeUnitReads,
					dataViewCalls,
					foreignCalls,
					functions,
					invariantLoadCandidates,
					builtinCalls,
					native.facts,
					native.mode === "direct" ? stringConstants : undefined,
				);
				// numericLoopShape treats resume and handler labels as independent entries.
				// Coroutine frames do not allocate record-column storage for the loop.
				if (
					plan === undefined ||
					(native.mode === "resumable" &&
						plan.kind === "array-iteration" &&
						plan.recordGraph !== undefined)
				)
					continue;
				// Without a counter the trip count is unknown, and proven element accesses are
				// already cheaper than admitting a view for a few iterations.
				if (
					plan.kind === "fixed-numeric" &&
					plan.counter === undefined &&
					plan.claimedIps.some((ip) =>
						typedArrayElementPlan(native.instructions[ip]?.kind),
					)
				)
					continue;
				const members = new Set(plan.claimedIps);
				// A retained fallback fusion cannot carry its private intermediate across a region boundary.
				if (
					plan.claimedIps.some((ip) => {
						const fusion = fusions.get(ip);
						return (
							fusion !== undefined &&
							(!members.has(fusion.id) || !members.has(fusion.finishIp))
						);
					})
				)
					continue;
				numericLoopRegions.push(withExpectedViewKinds(plan, expectedKinds));
				for (const claimedIp of plan.claimedIps) claim(claimedIp);
			}
		}
	}
	const selected = lowerNativeFastPaths(
		fn,
		native.registerRepresentations,
		jumpTargets,
		(ip) => unavailable(ip) || !nativePlanKeepsOrdinaryLowering(native.instructions[ip]),
		{ kind: "select", stringConstants },
		indexedLoops,
		(ip) => fusions.get(ip),
		transparent,
		// Every other consumer reads its registers through bytecode operands.
		fn.profileSiteIds !== undefined,
		// Fusion can keep a preceding RHS in its private temporary rather than the semantic local.
		!native.specializations.some((region) => region.kind === "numeric-fusion"),
		body,
		numberInputsPossible,
		receiverObjectPossible,
	);
	const plans: NativeFastPathPlans = {
		literalPropertyDefinitions,
		mathCalls,
		numberPredicates,
		stringTransforms,
		arrayInitializations,
		mapEntries,
		objectEnumerationSnapshots,
		spanContinuations,
		...selectArrayWindows(
			native,
			new Set([
				...(entry?.fieldParameters?.loads.map((load) => load.instructionIp) ?? []),
				...nativeRecordCallIps(native),
				...(native.fieldCalls ?? []).flatMap((site) =>
					Array.from(
						{ length: site.callIp - site.allocationIp + 1 },
						(_, index) => site.allocationIp + index,
					),
				),
				...(native.literalSwitches ?? []).flatMap((site) =>
					Array.from(
						{ length: site.endIp - site.instructionIp + 1 },
						(_, index) => site.instructionIp + index,
					),
				),
				...[
					...selected.propertyProjections,
					...selected.propertyNumericUpdates,
					...selected.propertyReadRegions,
					...selected.propertyReadPairs,
					...numberRecordRegions,
					...numericLoopRegions,
					...arrayInitializations,
					...mapEntries,
					...objectEnumerationSnapshots,
					...spanContinuations,
					...(selected.constructorInitialization === undefined
						? []
						: [selected.constructorInitialization]),
					...(selected.privateFieldReserve === undefined
						? []
						: [selected.privateFieldReserve]),
				].flatMap((plan) => plan.claimedIps),
			]),
			selected.pairedArrayLoops,
			body,
			receiverObjectPossible,
		),
		propertyProjections: selected.propertyProjections,
		propertyNumericUpdates: selected.propertyNumericUpdates,
		propertyReadRegions: selected.propertyReadRegions,
		propertyReadPairs: selected.propertyReadPairs,
		numberRecordRegions,
		numericLoopRegions,
		pairedArrayLoops: selected.pairedArrayLoops,
		...(selected.constructorInitialization === undefined
			? {}
			: { constructorInitialization: selected.constructorInitialization }),
		...(selected.privateFieldReserve === undefined
			? {}
			: { privateFieldReserve: selected.privateFieldReserve }),
	};
	return {
		plans,
		refineForControlFlow(projected) {
			const windows = nativeFastPathWindows(plans, false);
			const literalPropertyDefinitions = selectLiteralPropertyDefinitions(
				native,
				projected,
				stringConstants,
				windows.map((window) => window.claimedIps),
			);
			if (projected.projection === undefined)
				return { ...plans, literalPropertyDefinitions };
			// Overlay consumers own storage but never introduce helper entry points.
			const reserved = new Set<number>();
			for (const window of windows) for (const ip of window.claimedIps) reserved.add(ip);
			const unavailable = new Set([...spanBlocked, ...reserved]);
			for (const plan of plans.objectEnumerationSnapshots)
				for (const ip of plan.claimedIps) unavailable.add(ip);
			for (const plan of plans.mapEntries)
				for (const ip of plan.claimedIps) unavailable.add(ip);
			for (const plan of plans.arrayInitializations)
				for (const ip of plan.claimedIps) unavailable.add(ip);
			const spanContinuations = selectNativeSpanContinuations(
				native,
				projected,
				stringConstants,
				(ip) => unavailable.has(ip),
			);
			const enumerationUnavailable = new Set([...enumerationBlocked, ...reserved]);
			for (const plan of spanContinuations)
				for (const ip of plan.claimedIps) enumerationUnavailable.add(ip);
			for (const plan of plans.mapEntries)
				for (const ip of plan.claimedIps) enumerationUnavailable.add(ip);
			for (const plan of plans.arrayInitializations)
				for (const ip of plan.claimedIps) enumerationUnavailable.add(ip);
			const objectEnumerationSnapshots = selectNativeObjectEnumerationSnapshots(
				native,
				projected,
				stringConstants,
				(ip) => enumerationUnavailable.has(ip),
			);
			const mapUnavailable = new Set([...mapEntryBlocked, ...pollingEdges, ...reserved]);
			for (const plan of [...spanContinuations, ...objectEnumerationSnapshots])
				for (const ip of plan.claimedIps) mapUnavailable.add(ip);
			for (const plan of plans.arrayInitializations)
				for (const ip of plan.claimedIps) mapUnavailable.add(ip);
			const unreachable = projected.projection.unreachable;
			const survives = (plan: { readonly claimedIps: ReadonlyArray<number> }) =>
				plan.claimedIps.some((ip) => !unreachable.has(ip));
			const liveSite = (plan: { readonly instructionIp: number }) =>
				!unreachable.has(plan.instructionIp);
			const mapEntries = selectNativeMapEntries(native, projected, (ip) =>
				mapUnavailable.has(ip),
			);
			const arrayInitializations = plans.arrayInitializations.filter(survives);
			if (arrayInitializations.length < ARRAY_INITIALIZATION_LIMITS.maximumCandidates) {
				const unavailable = new Set([...arrayBlocked, ...reserved]);
				for (const plan of [
					...spanContinuations,
					...objectEnumerationSnapshots,
					...mapEntries,
					...arrayInitializations,
				])
					for (const ip of plan.claimedIps) unavailable.add(ip);
				arrayInitializations.push(
					...selectNativeArrayInitializations(native, projected, stringConstants, (ip) =>
						unavailable.has(ip),
					).slice(
						0,
						ARRAY_INITIALIZATION_LIMITS.maximumCandidates - arrayInitializations.length,
					),
				);
				arrayInitializations.sort(
					(left, right) => left.allocationIp - right.allocationIp,
				);
			}
			const { constructorInitialization, privateFieldReserve, ...remaining } = plans;
			return {
				...remaining,
				literalPropertyDefinitions,
				mathCalls: plans.mathCalls.filter(liveSite),
				numberPredicates: plans.numberPredicates.filter(liveSite),
				stringTransforms: plans.stringTransforms.filter(liveSite),
				arrayInitializations,
				propertyNumericUpdates: plans.propertyNumericUpdates.filter(survives),
				propertyProjections: plans.propertyProjections.filter(survives),
				propertyReadRegions: plans.propertyReadRegions.filter(survives),
				propertyReadPairs: plans.propertyReadPairs.filter(survives),
				numberRecordRegions: plans.numberRecordRegions.filter(survives),
				numericLoopRegions: plans.numericLoopRegions.filter(survives),
				pairedArrayLoops: plans.pairedArrayLoops.filter(survives),
				arrayPresence: plans.arrayPresence.filter(survives),
				arrayPairDestructure: plans.arrayPairDestructure.filter(survives),
				...(constructorInitialization !== undefined && survives(constructorInitialization)
					? { constructorInitialization }
					: {}),
				...(privateFieldReserve !== undefined && survives(privateFieldReserve)
					? { privateFieldReserve }
					: {}),
				spanContinuations,
				objectEnumerationSnapshots,
				mapEntries,
			};
		},
	};
}

export function nativeFastPathWindows(
	fastPaths: NativeFastPathPlans,
	includeOverlays = true,
) {
	return [
		...fastPaths.propertyProjections,
		...fastPaths.propertyNumericUpdates,
		...fastPaths.propertyReadRegions,
		...fastPaths.propertyReadPairs,
		...fastPaths.numberRecordRegions,
		...fastPaths.numericLoopRegions,
		...(includeOverlays
			? [
					...fastPaths.arrayInitializations,
					...fastPaths.mapEntries,
					...fastPaths.objectEnumerationSnapshots,
					...fastPaths.spanContinuations,
				]
			: []),
		...fastPaths.pairedArrayLoops,
		...fastPaths.arrayPresence,
		...fastPaths.arrayPairDestructure,
		...(fastPaths.constructorInitialization === undefined
			? []
			: [fastPaths.constructorInitialization]),
		...(fastPaths.privateFieldReserve === undefined
			? []
			: [fastPaths.privateFieldReserve]),
	];
}
