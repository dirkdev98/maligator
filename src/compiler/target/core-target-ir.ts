import type { CoreCompilationContext } from "../core/core-compilation.ts";
import type {
	CoreAllocatedRegion,
	CoreDirectEntryPlan,
} from "../core/core-ir-regions.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	SealedCoreProgram,
} from "../core/core-ir.ts";
import type {
	CompilerClassAccessor,
	CompilerInstruction,
} from "../shared/compiler-instruction.ts";
import { probeReadKindIsNamed } from "../shared/compiler-instruction.ts";
import {
	compilerValueKindMaskIsValid,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_STRING,
} from "../shared/compiler-value-kinds.ts";
import {
	COMPILER_INT32_RANGE,
	compilerIntegerRangeIsValid,
	compilerIntegerRangeIsInt32,
	compilerIntegerRangesEqual,
} from "../shared/integer-range.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";

/**
 * Parameters a native body entry takes in registers. Past this, the fixed `vm`,
 * `this_value`, `env` and `callee` push parameters onto the stack on arm64. The
 * runtime has one `mal_vm_construct_body_<count>` helper per count up to it. Target
 * lowering plans recorded calls against it without importing the native renderer,
 * which would pull the whole C backend into the embedded eval compiler.
 */
export const NATIVE_BODY_ENTRY_PARAMETERS = 4;

export function targetInstructionUsesPropertyCache(
	instruction: CompilerInstruction,
): boolean {
	return (
		instruction.type === "loadProperty" ||
		instruction.type === "loadPropertyStatic" ||
		instruction.type === "loadPropertyStaticShapeCase" ||
		(instruction.type === "probeRead" && probeReadKindIsNamed(instruction.readKind)) ||
		instruction.type === "storeProperty" ||
		instruction.type === "storePropertyStatic" ||
		instruction.type === "guardBaseConstructorLayout"
	);
}

/**
 * Shared operation semantics relocated into a backend-owned storage namespace.
 *
 * This boundary is deliberately richer than bytecode: it retains exact register
 * storage, safepoint provenance, simultaneous copies, and typed specialization
 * decisions. Each backend selects storage before consuming these operations; emitters
 * cannot rediscover Core proofs.
 */
export interface CoreTargetProgram {
	readonly core: SealedCoreProgram;
	readonly context: CoreCompilationContext;
	readonly functionMap: CoreTargetFunctionMap;
	readonly functions: ReadonlyArray<CoreTargetFunction>;
	/** Class layouts that class-member sites name by ordinal. */
	readonly classLayouts: ReadonlyArray<CoreTargetClassLayout>;
}

/** A predicted class instance layout, in execution function and image constant indices. */
export interface CoreTargetClassLayout {
	readonly constructor: number;
	/** Own keys in slot order: a string constant index, or `~slot` for a module-private name. */
	readonly keys: ReadonlyArray<number>;
	/** Method name string constant index and method function index, pairwise. */
	readonly methods: ReadonlyArray<number>;
	/**
	 * COMPILE-ONLY: the guarded read each method computes on this layout, by method
	 * ordinal, or null for a method that has none. Accessor call sites name them.
	 */
	readonly accessors?: ReadonlyArray<CompilerClassAccessor | null>;
}

/** Stable Core identities relocated to the dense function table used at runtime. */
export interface CoreTargetFunctionMap {
	readonly coreToExecution: ReadonlyArray<number>;
	readonly executionToCore: ReadonlyArray<CoreFunctionId>;
}

export function coreTargetFunctionIndex(
	map: CoreTargetFunctionMap,
	core: number,
): number {
	if (!Number.isSafeInteger(core) || core < 0) {
		throw new Error(`Invalid Core function reference ${core}`);
	}
	const execution = map.coreToExecution[core];
	if (execution === undefined || execution < 0) {
		throw new Error(`Core function ${core} is not present in the execution plan`);
	}
	return execution;
}

export type CoreTargetMove = Extract<CompilerInstruction, { type: "move" }>;

export type CoreTargetRegisterRepresentation =
	| "boxed"
	| "int32"
	| "number"
	| "boolean"
	| "string";

export interface CoreTargetRecordStorageField {
	readonly integerRange?: CompilerIntegerRange;
	readonly kindMask: number;
	readonly representation: CoreTargetRegisterRepresentation;
}

export function targetRecordShapeIndicesFitInt32(
	shapes: ReadonlyArray<ReadonlyArray<number>> | undefined,
): boolean {
	return (shapes?.length ?? 0) - 1 <= COMPILER_INT32_RANGE.maximum;
}

export function targetRecordStorageFieldsAreValid(
	fields: ReadonlyArray<CoreTargetRecordStorageField>,
	count: number,
): boolean {
	return (
		Array.isArray(fields) &&
		fields.length === count &&
		fields.every(
			(field: CoreTargetRecordStorageField) =>
				compilerValueKindMaskIsValid(field.kindMask, { allowTop: true }) &&
				(field.integerRange === undefined ||
					(field.kindMask === COMPILER_VALUE_KIND_NUMBER &&
						compilerIntegerRangeIsValid(field.integerRange))) &&
				(field.representation === "boxed" ||
					(field.representation === "number" &&
						field.kindMask === COMPILER_VALUE_KIND_NUMBER) ||
					(field.representation === "int32" &&
						field.kindMask === COMPILER_VALUE_KIND_NUMBER &&
						compilerIntegerRangeIsInt32(field.integerRange)) ||
					(field.representation === "boolean" &&
						field.kindMask === COMPILER_VALUE_KIND_BOOLEAN) ||
					(field.representation === "string" &&
						field.kindMask === COMPILER_VALUE_KIND_STRING)),
		)
	);
}

export function targetRecordStorageFieldsEqual(
	left: ReadonlyArray<CoreTargetRecordStorageField>,
	right: ReadonlyArray<CoreTargetRecordStorageField>,
): boolean {
	return (
		left.length === right.length &&
		left.every(
			(field, index) =>
				field.kindMask === right[index]!.kindMask &&
				field.representation === right[index]!.representation &&
				compilerIntegerRangesEqual(field.integerRange, right[index]!.integerRange),
		)
	);
}

export interface CoreTargetBlockOrderSpan {
	readonly first: number;
	readonly last: number;
}

/** A simultaneous assignment and its cycle-safe sequential realization. */
export interface CoreTargetParallelCopy {
	readonly kind: "edge" | "handler-input";
	readonly assignments: ReadonlyArray<{
		readonly destination: number;
		readonly source: number;
	}>;
	readonly moves: ReadonlyArray<CoreTargetMove>;
	readonly temporaries: ReadonlyArray<number>;
}

export interface CoreTargetSafepointRoots {
	/** Union retained by continuously rooted register storage. */
	readonly rootRegisters: ReadonlyArray<number>;
	/** Values needed before the operation runs, excluding output-only old values. */
	readonly incomingRootRegisters: ReadonlyArray<number>;
	/** Values needed after the operation, including outputs observed by a return poll. */
	readonly outgoingRootRegisters: ReadonlyArray<number>;
}

export type CoreTargetSafepoint = CoreTargetSafepointRoots &
	(
		| {
				readonly kind: "operation";
				/** Core instruction that emitted `instruction`. */
				readonly coreInstruction: CoreInstructionId;
				/** Core collection points realized while this operation executes. */
				readonly realizedCoreInstructions: ReadonlyArray<CoreInstructionId>;
				readonly instruction: CompilerInstruction;
		  }
		| {
				readonly kind: "loop-backedge";
				readonly instruction: CompilerInstruction;
		  }
		| {
				/** A captured load that may create the elided closure its binding holds. */
				readonly kind: "closure-materialization";
				readonly instruction: CompilerInstruction;
		  }
	);

/**
 * A Core collection point that a typed entry's realization cannot reach. The
 * verifier checks the reason instead of requiring a safepoint record.
 */
export interface CoreTargetDischargedSafepoint {
	readonly coreInstruction: CoreInstructionId;
	readonly instruction: CompilerInstruction;
	/** The entry ABI supplies the argument, so reading it copies a parameter. */
	readonly reason: "entry-argument";
}

/**
 * One ordinary-call entry contract selected from closed-world call-site facts.
 *
 * The canonical function entry remains boxed and is always the semantic fallback.
 * A direct entry is an additional native-only sibling: an exact callee guard may
 * transport proven scalar parameters and/or a proven scalar result without
 * changing the bytecode ABI or making open-world calls depend on speculation.
 */
/** Every use of a record held in caller storage; see `CoreRecordUses`. */
export interface CoreTargetRecordUses {
	readonly loads: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly field: number;
	}>;
	readonly stores: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly field: number;
	}>;
	readonly observers: ReadonlyArray<CompilerInstruction>;
	readonly passes?: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly argument: number;
	}>;
}

export interface CoreTargetDirectEntry {
	readonly id: number;
	readonly unreachableCopies?: {
		readonly source: CoreDirectEntryPlan;
		readonly copies: ReadonlyArray<{
			readonly edge: number;
			readonly copy: CoreTargetParallelCopy;
		}>;
	};
	readonly callOverrides?: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly functionIndex: number;
		readonly entryId: number;
		readonly guarded?: true;
	}>;
	readonly parameterRepresentations: ReadonlyArray<CoreTargetRegisterRepresentation>;
	readonly resultRepresentation: CoreTargetRegisterRepresentation;
	readonly fieldParameters?: {
		readonly sources: ReadonlyArray<{ readonly parameter: number; readonly key: number }>;
		readonly representations: ReadonlyArray<CoreTargetRegisterRepresentation>;
		readonly loads: ReadonlyArray<{
			readonly instruction: CompilerInstruction;
			readonly field: number;
		}>;
	};
	/** Returns write these record fields to caller storage instead of the object. */
	readonly resultFields?: {
		readonly storage: ReadonlyArray<CoreTargetRecordStorageField>;
		readonly keys: ReadonlyArray<number>;
		readonly allocations: ReadonlyArray<CompilerInstruction>;
		readonly shapes?: ReadonlyArray<ReadonlyArray<number>>;
		readonly escapes?: true;
		readonly forwards?: ReadonlyArray<{
			readonly instruction: CompilerInstruction;
			readonly functionIndex: number;
		}>;
	};
	/** Parameters received as caller storage holding a record, with their uses here. */
	readonly recordParameters?: ReadonlyArray<
		CoreTargetRecordUses & {
			readonly storage: ReadonlyArray<CoreTargetRecordStorageField>;
			readonly index: number;
			readonly keys: ReadonlyArray<number>;
			readonly shapes?: ReadonlyArray<ReadonlyArray<number>>;
		}
	>;
	readonly argumentRepresentations?: ReadonlyArray<CoreTargetRegisterRepresentation>;
	/** The canonical entry runs this variant when the arguments have its representations. */
	readonly canonicalDispatch?: true;
	readonly instructionFacts?: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly masks: ReadonlyArray<number>;
		readonly results: ReadonlyArray<number>;
		readonly inputIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
		readonly resultIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
		readonly effectMask: number;
	}>;
	readonly constantBooleans?: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly value: boolean;
	}>;
	readonly registerRepresentations: ReadonlyArray<CoreTargetRegisterRepresentation>;
	readonly gc: {
		readonly safepoints: ReadonlyArray<CoreTargetSafepoint>;
		readonly discharged?: ReadonlyArray<CoreTargetDischargedSafepoint>;
	};
}

export interface CoreTargetFunction {
	readonly storageValues?: ReadonlyArray<number>;
	readonly specializedOnly?: true;
	readonly runOnce?: true;
	readonly commonJsInitializer?: true;
	/** No code of the closed program can call this function. */
	readonly unreachable?: true;
	/** Class evaluation still creates the method and installs its property. */
	readonly omittedBody?: true;
	readonly sourcePath: string;
	readonly functionIndex: number;
	readonly nameStringIndex: number;
	readonly blocks: ReadonlyArray<{
		readonly instructions: ReadonlyArray<CompilerInstruction>;
		/** Resets carried source attribution when native layout moves a block. */
		readonly sourcePosition?: number;
	}>;
	readonly coreBlocks: ReadonlyArray<CoreBlockId>;
	readonly propertyCacheOrigins: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly coreInstruction: CoreInstructionId;
	}>;
	/** Typed Core decisions, already relocated to allocated registers and blocks. */
	readonly specializations: ReadonlyArray<CoreAllocatedRegion>;
	readonly isGenerator: boolean;
	readonly isAsync: boolean;
	readonly parameterCount: number;
	readonly mappedArgumentSlots: ReadonlyArray<number>;
	readonly mappedArguments: boolean;
	readonly length: number;
	readonly registerCount: number;
	/** First register introduced by execution lowering rather than Core allocation. */
	readonly allocatedRegisterCount: number;
	readonly registerRepresentations: ReadonlyArray<CoreTargetRegisterRepresentation>;
	/** Bounded native-only ordinary-call ABIs; bytecode continues to use boxed entry. */
	readonly directEntries: ReadonlyArray<CoreTargetDirectEntry>;
	readonly literalSwitches?: ReadonlyArray<
		{
			readonly first: CompilerInstruction;
			readonly last: CompilerInstruction;
			readonly selector: number;
			readonly defaultBlock: number;
		} & (
			| {
					readonly kind: "number";
					readonly cases: ReadonlyArray<{
						readonly value: number;
						readonly block: number;
					}>;
			  }
			| {
					readonly kind: "string";
					readonly cases: ReadonlyArray<{
						readonly stringIndex: number;
						readonly block: number;
					}>;
			  }
		)
	>;
	readonly fieldCalls?: ReadonlyArray<{
		readonly allocation: CompilerInstruction;
		readonly call: CompilerInstruction;
		readonly valueRepresentations: ReadonlyArray<CoreTargetRegisterRepresentation>;
		readonly entries: ReadonlyArray<{
			readonly functionIndex: number;
			readonly entryId: number;
		}>;
	}>;
	/** Calls of record-result entries with every use of their results in this function. */
	readonly recordCalls?: ReadonlyArray<
		CoreTargetRecordUses & { readonly call: CompilerInstruction }
	>;
	/** Object literals kept in caller storage for record parameters, with every use. */
	readonly recordObjects?: ReadonlyArray<
		CoreTargetRecordUses & {
			readonly allocation: CompilerInstruction;
			readonly storage: ReadonlyArray<CoreTargetRecordStorageField>;
		}
	>;
	readonly capturedCount: number;
	readonly strict: boolean;
	readonly isClassConstructor: boolean;
	readonly isDerivedConstructor: boolean;
	readonly constructorSlotReserve: number;
	readonly hasPrototype: boolean;
	readonly gc: {
		/** Every operation collection point and native loop-backedge poll. */
		readonly safepoints: ReadonlyArray<CoreTargetSafepoint>;
	};
	readonly parallelCopies: ReadonlyArray<CoreTargetParallelCopy>;
	readonly temporaryRegisters: ReadonlyArray<number>;
}
