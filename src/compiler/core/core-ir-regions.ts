import type { CompilerGuardPlan, KnownBuiltinCall } from "../shared/compiler-facts.ts";
import type { CompilerInstruction } from "../shared/compiler-instruction.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import type { CoreBigIntWrapCarry, CoreBigIntWrapLeaf } from "./core-bigint-wrap.ts";
import type { CoreExactCollectionBrand } from "./core-heap-brands.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreRepresentation,
	CoreValueId,
} from "./core-ir.ts";
import type { CoreInstructionFactPlan } from "./core-native-instruction-facts.ts";
import type {
	CorePrivateNumericArrayElementPlan,
	CorePrivatePackedRestArrayElementPlan,
	CoreUnsignedArithmeticPlan,
} from "./core-native-numeric-analysis.ts";
import type { CoreRecordStorageWidths } from "./core-record-storage-widths.ts";
import type { CoreSpecializationRecipeTable } from "./core-specialization-recipes.ts";
import type { CoreFunctionVersions, CoreProgramVersions } from "./core-store.ts";
import type { CoreTransformBudgetStatistics } from "./core-transform-candidates.ts";

export type CorePlanSpecializationKind =
	| "guarded-direct-call"
	| "stack-object-plan"
	| "dense-array-plan"
	| "numeric-fusion"
	| "string-split-projection"
	| "regexp-exec-projection"
	| "regexp-iterator-projection"
	| "string-span"
	| "string-method-chain"
	| "builtin-collection-call-chain"
	| "array-values-iterator-cursor"
	| "string-iterator-cursor"
	| "typed-array-iterator-cursor"
	| "map-iterator-cursor"
	| "set-iterator-cursor"
	| "iterator-result-virtualization"
	| "iterator-entry-pair-virtualization"
	| "fresh-array-length"
	| "indexed-length-loop"
	| "function-call-chain"
	| "string-split-cursor";

export type CorePlanRepresentation = Exclude<
	CoreRepresentation,
	"string-span" | "projected-elements" | "dense-elements" | "scalarized-object"
>;

export interface CorePlanVersionStamp {
	readonly key: string;
	readonly program: CoreProgramVersions;
	readonly functions: ReadonlyArray<{
		readonly function: CoreFunctionId;
		readonly versions: CoreFunctionVersions;
	}>;
}

export interface CorePlanCost {
	readonly generatedCode: number;
	readonly compilerWork: number;
	readonly runtimeBenefit: number;
}

export interface CorePlanAdmission {
	readonly anchor: CoreInstructionId;
	readonly mode: "capture" | "stable" | "per-use";
}

interface CorePlanSpecializationBase<Kind extends CorePlanSpecializationKind> {
	readonly id: string;
	readonly kind: Kind;
	readonly function: CoreFunctionId;
	readonly anchors: ReadonlyArray<CoreInstructionId>;
	readonly claimedInstructions: ReadonlyArray<CoreInstructionId>;
	readonly ordinaryBlocks: ReadonlyArray<CoreBlockId>;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
	readonly representation: string;
	readonly requiredRepresentations: ReadonlyArray<{
		readonly value: CoreValueId;
		readonly representation: CoreRepresentation;
	}>;
	readonly target: "native";
	readonly fallback: "canonical-core";
	readonly semanticProtectors: ReadonlyArray<string>;
	readonly targetFunctions: ReadonlyArray<CoreFunctionId>;
	readonly admission: CorePlanAdmission;
	readonly composition: "exclusive" | "overlay";
	readonly cost: CorePlanCost;
}

/**
 * Where a stack object leaves its storage: a return or an observing call copies it to
 * the heap, while a lending call borrows the stack object itself for its duration.
 */
export interface CoreStackObjectMaterialization {
	readonly instruction: CoreInstructionId;
	readonly kind: "return" | "observe" | "lend";
	readonly values?: ReadonlyArray<CoreValueId>;
}

export interface CorePlanStackObjectSpecialization extends CorePlanSpecializationBase<"stack-object-plan"> {
	readonly stackObject: {
		readonly allocation: CoreInstructionId;
		readonly mode: "elided" | "activation-local";
		readonly slotCount: number;
		readonly accesses: ReadonlyArray<{
			readonly instruction: CoreInstructionId;
			readonly slot: number;
		}>;
		readonly materializations: ReadonlyArray<CoreStackObjectMaterialization>;
		/** For a call allocation, the string constant of each field's key. */
		readonly keys?: ReadonlyArray<number>;
	};
}

export interface CorePlanDenseArraySpecialization extends CorePlanSpecializationBase<"dense-array-plan"> {
	readonly denseArray: {
		readonly allocation: CoreInstructionId;
		readonly store: CoreInstructionId;
		readonly loopHeader: CoreBlockId;
		readonly length: number;
	};
}

export interface CorePlanStringSplitProjectionSpecialization extends CorePlanSpecializationBase<"string-split-projection"> {
	readonly stringSplitProjection: {
		readonly guard: CompilerGuardPlan;
		readonly builtinCall: KnownBuiltinCall;
		readonly property?: CoreInstructionId;
		readonly propertyPlacement: CorePropertyPlacement;
		readonly splitIdentity: CoreBuiltinIdentityDecision;
		readonly call: CoreInstructionId;
		readonly separator: CoreInstructionId;
		readonly separatorStringIndex: number;
		readonly resultValues: ReadonlyArray<CoreValueId>;
		readonly loads: ReadonlyArray<
			| {
					readonly instruction: CoreInstructionId;
					readonly kind: "element";
					readonly index: number;
					readonly key: CoreInstructionId;
			  }
			| {
					readonly instruction: CoreInstructionId;
					readonly kind: "length";
			  }
		>;
	};
}

export const CORE_STRING_SPAN_RANGE_METHODS = [
	"slice",
	"substring",
	"substr",
	"trim",
	"trimStart",
	"trimEnd",
	"trimLeft",
	"trimRight",
	"toString",
	"valueOf",
	"charAt",
] as const;
export type CoreStringSpanRangeOperation =
	(typeof CORE_STRING_SPAN_RANGE_METHODS)[number];

export function coreStringSpanRangeAcceptsArgumentCount(
	operation: CoreStringSpanRangeOperation,
	count: number,
): boolean {
	if (operation === "charAt") return count <= 1;
	return (
		count <= 2 ||
		operation.startsWith("trim") ||
		operation === "toString" ||
		operation === "valueOf"
	);
}

export const CORE_STRING_SPAN_CHARACTER_METHODS = [
	"charCodeAt",
	"codePointAt",
	"charAt",
	"at",
] as const;

export const CORE_STRING_SPAN_SEARCH_METHODS = [
	"indexOf",
	"lastIndexOf",
	"includes",
	"startsWith",
	"endsWith",
] as const;

export const CORE_STRING_SPAN_METHODS = [
	"replace",
	"replaceAll",
	"concat",
	"localeCompare",
	"toLocaleLowerCase",
	"toLocaleUpperCase",
	"isWellFormed",
	"toWellFormed",
	"normalize",
	"toLowerCase",
	"toUpperCase",
	"repeat",
	"padStart",
	"padEnd",
	...CORE_STRING_SPAN_CHARACTER_METHODS,
	...CORE_STRING_SPAN_SEARCH_METHODS,
] as const;

export function coreStringSpanMethodArgumentLimit(
	method: (typeof CORE_STRING_SPAN_METHODS)[number],
): number {
	if (method === "concat") return 32;
	if (
		method === "replace" ||
		method === "replaceAll" ||
		method === "localeCompare" ||
		method === "toLowerCase" ||
		method === "toUpperCase" ||
		method === "normalize" ||
		method === "toLocaleLowerCase" ||
		method === "toLocaleUpperCase" ||
		method === "isWellFormed" ||
		method === "toWellFormed"
	)
		return Infinity;
	return method === "padStart" ||
		method === "padEnd" ||
		CORE_STRING_SPAN_SEARCH_METHODS.some((name) => name === method)
		? 2
		: 1;
}

export interface CoreStringSpanConsumer {
	readonly instruction: CoreInstructionId;
	readonly value: CoreValueId;
	readonly kind:
		| "length"
		| "equal"
		| "number"
		| "parseInt"
		| "parseFloat"
		| "isFinite"
		| "isNaN"
		| "replaceProperty"
		| "replaceCall"
		| "replaceAllProperty"
		| "replaceAllCall"
		| "concatProperty"
		| "concatCall"
		| "repeatProperty"
		| "repeatCall"
		| "padStartProperty"
		| "padStartCall"
		| "padEndProperty"
		| "padEndCall"
		| "toLowerCaseProperty"
		| "toLowerCaseCall"
		| "toUpperCaseProperty"
		| "toUpperCaseCall"
		| "normalizeProperty"
		| "normalizeCall"
		| "localeCompareProperty"
		| "localeCompareCall"
		| "localeComparePrepared"
		| "toLocaleLowerCaseProperty"
		| "toLocaleLowerCaseCall"
		| "toLocaleUpperCaseProperty"
		| "toLocaleUpperCaseCall"
		| "isWellFormedProperty"
		| "isWellFormedCall"
		| "toWellFormedProperty"
		| "toWellFormedCall"
		| "charCodeAtProperty"
		| "charCodeAtCall"
		| "codePointAtProperty"
		| "codePointAtCall"
		| "charAtProperty"
		| "charAtCall"
		| "atProperty"
		| "indexOfProperty"
		| "lastIndexOfProperty"
		| "includesProperty"
		| "startsWithProperty"
		| "endsWithProperty"
		| "atCall"
		| "indexOfCall"
		| "lastIndexOfCall"
		| "includesCall"
		| "startsWithCall"
		| "endsWithCall"
		| "materialize";
}

export interface CorePlanStringSpanSpecialization extends CorePlanSpecializationBase<"string-span"> {
	readonly stringSpan: {
		readonly rangeOperation: CoreStringSpanRangeOperation;
		readonly guard: CompilerGuardPlan;
		readonly builtinCall: KnownBuiltinCall;
		readonly property?: CoreInstructionId;
		readonly propertyPlacement: CorePropertyPlacement;
		readonly builtinIdentities: CoreBuiltinIdentityDecision;
		readonly call: CoreInstructionId;
		readonly resultValues: ReadonlyArray<CoreValueId>;
		readonly consumers: ReadonlyArray<CoreStringSpanConsumer>;
	};
}

export type CoreRegExpProjectionSelector =
	| { readonly kind: "capture"; readonly index: number }
	| { readonly kind: "match-index" }
	| { readonly kind: "groups" }
	| { readonly kind: "named-capture"; readonly nameStringIndex: number };

export interface CorePlanRegExpExecProjectionSpecialization extends CorePlanSpecializationBase<"regexp-exec-projection"> {
	readonly regexpExecProjection: {
		readonly guard: CompilerGuardPlan;
		readonly builtinCall: KnownBuiltinCall;
		readonly property?: CoreInstructionId;
		readonly propertyPlacement: CorePropertyPlacement;
		readonly call: CoreInstructionId;
		readonly resultValues: ReadonlyArray<CoreValueId>;
		readonly groupsValues: ReadonlyArray<CoreValueId>;
		readonly nullChecks: ReadonlyArray<{
			readonly comparison: CoreInstructionId;
			readonly nullValue: CoreInstructionId;
		}>;
		readonly lockedLiteral?: {
			readonly constructorIntrinsic: CoreInstructionId;
			readonly construct: CoreInstructionId;
		};
		readonly loads: ReadonlyArray<{
			readonly instruction: CoreInstructionId;
			readonly key?: CoreInstructionId;
			readonly selector: CoreRegExpProjectionSelector;
			readonly consumer?:
				| { readonly kind: "length"; readonly property: CoreInstructionId }
				| {
						readonly kind: "charCodeAtZero";
						readonly methodIdentity: CoreBuiltinIdentityDecision;
						readonly property: CoreInstructionId;
						readonly call: CoreInstructionId;
						readonly zero?: CoreInstructionId;
				  }
				| {
						readonly kind: "number";
						readonly intrinsic?: CoreInstructionId;
						readonly call: CoreInstructionId;
				  }
				| {
						readonly kind: "asciiCaseLength";
						readonly methodIdentity: CoreBuiltinIdentityDecision;
						readonly upperProperty: CoreInstructionId;
						readonly upperCall: CoreInstructionId;
						readonly lowerProperty: CoreInstructionId;
						readonly lowerCall: CoreInstructionId;
						readonly resultMoves: ReadonlyArray<CoreInstructionId>;
						readonly lengthProperty: CoreInstructionId;
				  };
		}>;
	};
}

export interface CorePlanRegExpIteratorProjectionSpecialization extends CorePlanSpecializationBase<"regexp-iterator-projection"> {
	readonly regexpIteratorProjection: {
		readonly guard: CompilerGuardPlan;
		readonly step: CoreInstructionId;
		readonly doneBranch: CoreInstructionId;
		readonly exitBlock: CoreBlockId;
		readonly resultValues: ReadonlyArray<CoreValueId>;
		readonly loads: ReadonlyArray<{
			readonly instruction: CoreInstructionId;
			readonly key: CoreInstructionId;
			readonly captureIndex: number;
			readonly numberIntrinsic?: CoreInstructionId;
			readonly numberCall: CoreInstructionId;
		}>;
	};
}

/**
 * String methods a call on a property load can run directly once the receiver is a
 * primitive string, without loading the method: on a primitive string the load reaches
 * the String.prototype data property that the builtin identity guard covers.
 */
export const CORE_STRING_METHOD_CHAIN_OPERATIONS = [
	"String.prototype.charCodeAt",
	"String.prototype.toLowerCase",
	"String.prototype.toUpperCase",
	"String.prototype.indexOf",
	"String.prototype.lastIndexOf",
	"String.prototype.includes",
	"String.prototype.startsWith",
	"String.prototype.endsWith",
	"String.prototype.slice",
	"String.prototype.substring",
	"String.prototype.substr",
	"String.prototype.codePointAt",
	"String.prototype.charAt",
	"String.prototype.padStart",
	"String.prototype.padEnd",
] as const;

export type CoreStringMethodChainOperation =
	(typeof CORE_STRING_METHOD_CHAIN_OPERATIONS)[number];

/** Array searches whose guessed call sites also test for the String method of the same name. */
export const CORE_STRING_METHOD_CHAIN_ARRAY_SEARCHES = {
	"String.prototype.indexOf": "Array.prototype.indexOf",
	"String.prototype.lastIndexOf": "Array.prototype.lastIndexOf",
	"String.prototype.includes": "Array.prototype.includes",
} as const satisfies Partial<Record<CoreStringMethodChainOperation, string>>;

export function isCoreStringMethodChainOperation(
	operation: unknown,
): operation is CoreStringMethodChainOperation {
	return (CORE_STRING_METHOD_CHAIN_OPERATIONS as ReadonlyArray<unknown>).includes(
		operation,
	);
}

export interface CorePlanStringMethodChainSpecialization extends CorePlanSpecializationBase<"string-method-chain"> {
	readonly stringMethodChain: {
		readonly guard: CompilerGuardPlan;
		readonly builtinCall: KnownBuiltinCall;
		readonly property: CoreInstructionId;
		readonly call: CoreInstructionId;
		readonly operation: CoreStringMethodChainOperation;
		readonly methodIdentity: CoreBuiltinIdentityDecision;
		/** Only for `charCodeAt`: a loop bound proves the position is an in-bounds index. */
		readonly bounded?: {
			readonly length: CoreInstructionId;
			readonly comparison: CoreInstructionId;
			readonly update: CoreInstructionId;
		};
	};
}

export interface CorePlanBuiltinCollectionCallSpecialization extends CorePlanSpecializationBase<"builtin-collection-call-chain"> {
	readonly builtinCollectionCall: {
		readonly guard: CompilerGuardPlan;
		readonly builtinCall: KnownBuiltinCall;
		readonly property: CoreInstructionId;
		readonly call: CoreInstructionId;
		readonly operation: CoreCollectionBuiltinOperation;
		readonly receiverBrand?: CoreExactCollectionBrand;
		readonly calleeGuard: "elided" | "required";
	};
}

export type CorePlanIteratorCursorKind =
	| "array-values-iterator-cursor"
	| "string-iterator-cursor"
	| "typed-array-iterator-cursor"
	| "map-iterator-cursor"
	| "set-iterator-cursor";

export type CorePlanIteratorCursorProtocol =
	| "array-values"
	| "string"
	| "typed-array-values"
	| "map"
	| "set";

export interface CorePlanIteratorCursorSpecialization extends CorePlanSpecializationBase<CorePlanIteratorCursorKind> {
	readonly iteratorCursor: {
		readonly initialize: CoreInstructionId;
		readonly steps: ReadonlyArray<CoreInstructionId>;
		readonly protocol: CorePlanIteratorCursorProtocol;
		/** The only other consumers of the iterator; lets an array cursor defer the object. */
		readonly closes?: ReadonlyArray<CoreInstructionId>;
	};
}

export interface CorePlanIteratorResultVirtualizationSpecialization extends CorePlanSpecializationBase<"iterator-result-virtualization"> {
	readonly iteratorResultVirtualization: {
		readonly guard: CompilerGuardPlan;
		readonly steps: ReadonlyArray<CoreInstructionId>;
	};
}

export interface CorePlanIteratorEntryPairVirtualizationSpecialization extends CorePlanSpecializationBase<"iterator-entry-pair-virtualization"> {
	readonly iteratorEntryPairVirtualization: {
		readonly guard: CompilerGuardPlan;
		readonly cursorInitialize: CoreInstructionId;
		readonly outerStep: CoreInstructionId;
		readonly innerInitialize: CoreInstructionId;
		readonly innerSteps: readonly [CoreInstructionId, CoreInstructionId];
		readonly innerCloses: ReadonlyArray<CoreInstructionId>;
	};
}

export interface CorePlanFreshArrayLengthSpecialization extends CorePlanSpecializationBase<"fresh-array-length"> {
	readonly freshArrayLength: {
		readonly allocation: CoreInstructionId;
		readonly load: CoreInstructionId;
		readonly length: number;
	};
}

export interface CorePlanIndexedLengthLoopSpecialization extends CorePlanSpecializationBase<"indexed-length-loop"> {
	readonly indexedLengthLoop: {
		readonly load: CoreInstructionId;
		readonly comparison: CoreInstructionId;
		readonly lengthPosition: 1 | 2;
		readonly reverseInduction?: {
			readonly coercion: CoreInstructionId;
			readonly update: CoreInstructionId;
		};
		readonly elements: ReadonlyArray<{
			readonly instruction: CoreInstructionId;
			readonly kind: "load" | "store";
			readonly arrayIndexIsUint32: boolean;
			readonly index?: CoreInstructionId;
		}>;
	};
}

export interface CorePlanFunctionCallChainSpecialization extends CorePlanSpecializationBase<"function-call-chain"> {
	readonly functionCall: {
		readonly property: CoreInstructionId;
		readonly call: CoreInstructionId;
		readonly targetFunction?: CoreFunctionId;
	};
}

export interface CorePlanStringSplitCursorSpecialization extends CorePlanSpecializationBase<"string-split-cursor"> {
	readonly stringSplitCursor: {
		readonly guard: CompilerGuardPlan;
		readonly splitBuiltinCall: KnownBuiltinCall;
		readonly trimBuiltinCall: KnownBuiltinCall;
		readonly property?: CoreInstructionId;
		readonly propertyPlacement: CorePropertyPlacement;
		readonly splitIdentity: CoreBuiltinIdentityDecision;
		readonly trimIdentity: CoreBuiltinIdentityDecision;
		readonly call: CoreInstructionId;
		readonly length: CoreInstructionId;
		readonly compare: CoreInstructionId;
		readonly branch: CoreInstructionId;
		readonly element: CoreInstructionId;
		readonly trimProperty: CoreInstructionId;
		readonly trimCall: CoreInstructionId;
		readonly advance?: CoreInstructionId;
		readonly increment: CoreInstructionId;
		readonly backedge: CoreInstructionId;
		readonly resultValues: ReadonlyArray<CoreValueId>;
		readonly primitiveStringLengths: ReadonlyArray<CoreInstructionId>;
		readonly exitBlock: CoreBlockId;
	};
}

export type CorePlanSpecialization =
	| CorePlanSpecializationBase<"guarded-direct-call">
	| (CorePlanSpecializationBase<"numeric-fusion"> & {
			readonly bigIntWrapLeaves?: ReadonlyArray<CoreBigIntWrapLeaf>;
			readonly carried?: CoreBigIntWrapCarry;
	  })
	| CorePlanStackObjectSpecialization
	| CorePlanDenseArraySpecialization
	| CorePlanStringSplitProjectionSpecialization
	| CorePlanStringSpanSpecialization
	| CorePlanRegExpExecProjectionSpecialization
	| CorePlanRegExpIteratorProjectionSpecialization
	| CorePlanStringMethodChainSpecialization
	| CorePlanBuiltinCollectionCallSpecialization
	| CorePlanIteratorCursorSpecialization
	| CorePlanIteratorResultVirtualizationSpecialization
	| CorePlanIteratorEntryPairVirtualizationSpecialization
	| CorePlanFreshArrayLengthSpecialization
	| CorePlanIndexedLengthLoopSpecialization
	| CorePlanFunctionCallChainSpecialization
	| CorePlanStringSplitCursorSpecialization;

export interface CoreDirectEntryCallSite {
	readonly caller: CoreFunctionId;
	readonly instruction: CoreInstructionId;
	readonly guarded?: true;
	readonly builtinCallbackOperation?: string;
	readonly builtinCallbackNumbers?: true;
	readonly numericSortCallback?: "sort" | "toSorted";
	readonly numericSortCallbackViaCall?: true;
	readonly fieldObject?: CoreInstructionId;
	readonly fieldValueRepresentations?: ReadonlyArray<CorePlanRepresentation>;
	/** Every use of the call's record result, whose fields the entry returns in caller storage. */
	readonly recordUses?: CoreRecordUses;
	/** Object literals this call hands to record parameters, kept in caller storage instead. */
	readonly recordObjects?: ReadonlyArray<CoreRecordObject>;
}

/**
 * An object literal the caller keeps in storage, with every use of it, because a call
 * hands it to a record parameter. Every call that does so carries the same uses.
 */
export interface CoreRecordObject {
	readonly argument: number;
	readonly allocation: CoreInstructionId;
	readonly uses: CoreRecordUses;
}

export interface CoreRecordFieldAccess {
	readonly instruction: CoreInstructionId;
	readonly field: number;
}

/**
 * The uses of a record kept in caller storage. Field reads and writes use that
 * storage until the first observer on a path creates the object from it; from
 * then on the object is the record, for these accesses as well.
 */
export interface CoreRecordUses {
	readonly loads: ReadonlyArray<CoreRecordFieldAccess>;
	readonly stores: ReadonlyArray<CoreRecordFieldAccess>;
	readonly observers: ReadonlyArray<CoreInstructionId>;
	/**
	 * Exact calls that take the record as an argument a record parameter can read. A call
	 * that enters no such parameter observes the record instead.
	 */
	readonly passes?: ReadonlyArray<CoreRecordPass>;
}

export interface CoreRecordPass {
	readonly instruction: CoreInstructionId;
	readonly argument: number;
	/** The call's exact target, a planning fact like a forward's. */
	readonly target: CoreFunctionId;
}

/** The fields of a record in caller storage, in storage order. */
export interface CoreRecordLayout {
	readonly keys: ReadonlyArray<number>;
	/** Each literal's keys as field indices, when the literals differ; a shape index follows the fields. */
	readonly shapes?: ReadonlyArray<ReadonlyArray<number>>;
}

/**
 * A parameter the entry receives as caller storage holding a record of this layout,
 * with the parameter's uses in the entry. The entry accesses that storage, and an
 * observer creates the object there, so the caller sees it as well.
 */
export interface CoreEntryRecordParameter extends CoreRecordLayout {
	readonly index: number;
	readonly uses: CoreRecordUses;
}

/**
 * Every reachable return of the entry returns one of these fresh object literals,
 * each with the same keys and no use but the return, so the entry hands the field
 * values to caller storage instead of creating the object.
 */
export interface CoreEntryResultFields extends CoreRecordLayout {
	readonly allocations: ReadonlyArray<CoreInstructionId>;
	/**
	 * When the literals differ in keys, each allocation's keys as field indices in its own
	 * key order. A missing field reads as undefined, as its key is on no prototype.
	 */
	readonly shapes?: ReadonlyArray<ReadonlyArray<number>>;
	/**
	 * Some reachable return hands back another value. The entry returns it as usual, and
	 * the empty value for a record in caller storage.
	 */
	readonly escapes?: true;
	/**
	 * Calls whose result the entry returns unchanged. The callee returns one of its own
	 * literals with the same keys, so its fields can go straight to the caller's storage.
	 */
	readonly forwards?: ReadonlyArray<CoreRecordForward>;
}

export interface CoreRecordForward {
	readonly instruction: CoreInstructionId;
	readonly target: CoreFunctionId;
}

export interface CoreDirectBuiltinCallbackPlan {
	readonly caller: CoreFunctionId;
	readonly instruction: CoreInstructionId;
	readonly target: CoreFunctionId;
}

export interface CoreEntryFields {
	readonly sources: ReadonlyArray<{ readonly parameter: number; readonly key: number }>;
	readonly representations: ReadonlyArray<CorePlanRepresentation>;
	readonly loads: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly field: number;
	}>;
	/** Calls of world-invariant Math builtins, the only calls whose result is known to be a Number. */
	readonly numericCalls: ReadonlyArray<CoreInstructionId>;
}

export interface CoreDirectEntryPlan {
	readonly id: number;
	readonly function: CoreFunctionId;
	readonly callSites: ReadonlyArray<CoreDirectEntryCallSite>;
	/** Outgoing calls selected only while executing this representation variant. */
	readonly callOverrides?: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly target: CoreFunctionId;
		readonly entryId: number;
		readonly guarded?: true;
	}>;
	readonly parameterRepresentations: ReadonlyArray<CorePlanRepresentation>;
	readonly resultRepresentation: CorePlanRepresentation;
	/**
	 * The canonical entry runs this variant whenever its arguments already have the
	 * parameter representations, so calls whose target or argument kinds stay unknown
	 * at compile time still reach it.
	 */
	readonly canonicalDispatch?: true;
	readonly fieldParameters?: CoreEntryFields;
	readonly resultFields?: CoreEntryResultFields;
	readonly recordParameters?: ReadonlyArray<CoreEntryRecordParameter>;
	readonly valueRepresentations?: ReadonlyArray<CorePlanRepresentation>;
	readonly argumentRepresentations?: ReadonlyArray<CorePlanRepresentation>;
	readonly instructionFacts?: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly masks: ReadonlyArray<number>;
		readonly results: ReadonlyArray<number>;
		readonly inputIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
		readonly resultIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
		readonly effectMask: number;
	}>;
	readonly constantBooleans?: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly value: boolean;
	}>;
	readonly target: "native";
	readonly fallback: "canonical-core";
	readonly cost: CorePlanCost;
}

export interface CoreOptimizationPlanStatistics extends CoreTransformBudgetStatistics {
	readonly discovery: {
		readonly opportunities: number;
		readonly attempted: number;
		readonly skipped: number;
		readonly compilerWork: number;
		readonly skippedByReason: Readonly<Record<string, number>>;
	};
	readonly admittedFunctions: number;
	readonly discoveredByKind: Readonly<Record<string, number>>;
	readonly selectedByKind: Readonly<Record<string, number>>;
	readonly declinedByPlanReason: Readonly<Record<string, number>>;
	readonly verificationMs: number;
}

/** Immutable target advice. Canonical Core remains complete when every entry is ignored. */
export interface CoreOptimizationPlan {
	readonly version: CorePlanVersionStamp;
	readonly liveFunctions: ReadonlyArray<CoreFunctionId>;
	readonly specializedOnlyFunctions?: ReadonlyArray<CoreFunctionId>;
	readonly runOnceFunctions?: ReadonlyArray<CoreFunctionId>;
	readonly commonJsInitializers?: ReadonlyArray<CoreFunctionId>;
	readonly blockOrders: ReadonlyArray<{
		readonly function: CoreFunctionId;
		readonly blocks: ReadonlyArray<CoreBlockId>;
		readonly omittedBlocks: ReadonlyArray<CoreBlockId>;
	}>;
	readonly directEntries: ReadonlyArray<CoreDirectEntryPlan>;
	readonly recordStorageWidths?: CoreRecordStorageWidths;
	readonly directBuiltinCallbacks?: ReadonlyArray<CoreDirectBuiltinCallbackPlan>;
	readonly instructionFacts?: ReadonlyArray<CoreInstructionFactPlan>;
	readonly privateNumericArrayElements?: ReadonlyArray<CorePrivateNumericArrayElementPlan>;
	readonly privatePackedRestArrayElements?: ReadonlyArray<CorePrivatePackedRestArrayElementPlan>;
	readonly unsignedArithmetic?: ReadonlyArray<CoreUnsignedArithmeticPlan>;
	readonly recipes: CoreSpecializationRecipeTable;
	readonly statistics: CoreOptimizationPlanStatistics;
}

declare const VERIFIED_CORE_OPTIMIZATION_PLAN: unique symbol;

export type VerifiedCoreOptimizationPlan = CoreOptimizationPlan & {
	readonly [VERIFIED_CORE_OPTIMIZATION_PLAN]: true;
};

/**
 * Post-allocation form of a Core speculative-region certificate. Core owns the
 * proof; register allocation only replaces SSA and instruction identities with
 * the concrete identities consumed by VM target lowering.
 */
export interface CoreAllocatedRegionEnvelope<
	Kind extends string,
	Representation extends string,
	Materialization extends "none" | "on-demand" | "whole-region",
	Anchors extends ReadonlyArray<CompilerInstruction>,
	Guard = CompilerGuardPlan,
> {
	readonly kind: Kind;
	readonly license: {
		readonly guard: Guard;
		readonly genericTwin: "retained";
		readonly materialization: Materialization;
		/**
		 * Where the license's semantic-epoch dependencies are admitted, and whether
		 * that one admission covers every licensed use. Core owns the proof; a
		 * backend reads the decision instead of rediscovering it from emitted
		 * adjacency. See `core-ir-region-validity.ts`.
		 */
		readonly admission: {
			readonly anchor: CompilerInstruction;
			readonly mode: "capture" | "stable" | "per-use";
		};
	};
	readonly representation: Representation;
	/** Overlay regions may share instructions with an exclusive representation. */
	readonly composition?: "overlay";
	readonly anchors: Anchors;
	readonly claimedInstructions: ReadonlyArray<CompilerInstruction>;
	readonly controlFlow: {
		readonly ordinaryBlocks: ReadonlyArray<number>;
		readonly exceptionalBlocks: ReadonlyArray<number>;
	};
	readonly cost: {
		readonly score: number;
		readonly metadataOperations: number;
	};
}

/**
 * Core's placement decision for a region's ordinary property producer.
 * `call-fallback` licenses a backend to run the load only on the path where the
 * region's fast operation declines; Core owns the proof that the load is
 * unobservable, dead on the fast path, and covered by the call's handler.
 * `in-place` keeps the load exactly where Core scheduled it.
 *
 * A backend must read this field instead of inferring the same choice from the
 * emitted distance between the producer and its call.
 */
export type CorePropertyPlacement = "in-place" | "call-fallback";

/**
 * Core's decision about a builtin identity used by a selected region.
 * `authority-invariant` permits a backend to erase the property identity check;
 * `runtime-guarded` requires the ordinary watched-method lookup and fallback.
 */
export type CoreBuiltinIdentityDecision = "authority-invariant" | "runtime-guarded";

export const CORE_STRING_SPLIT_LENGTH_READ_LIMIT = 8;

/** Closed String#split projected-result certificate after register allocation. */
export interface CoreAllocatedStringSplitProjectionRegion extends CoreAllocatedRegionEnvelope<
	"string-split-projection",
	"projected-elements",
	"whole-region",
	readonly [
		Extract<CompilerInstruction, { type: "call" | "callKnown" }>,
		Extract<CompilerInstruction, { type: "loadProperty" | "loadPropertyStatic" }>,
	]
> {
	/** Ordinary property producer retained by a dynamic-call twin. */
	readonly property?: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly splitIdentity: CoreBuiltinIdentityDecision;
	readonly separator: Extract<CompilerInstruction, { type: "createString" }>;
	readonly separatorStringIndex: number;
	/** Allocated registers for every Core SSA alias licensed as the call result. */
	readonly resultRegisters: ReadonlyArray<number>;
	readonly loads: ReadonlyArray<
		| {
				readonly instruction: Extract<CompilerInstruction, { type: "loadProperty" }>;
				readonly kind: "element";
				readonly index: number;
				readonly key: Extract<CompilerInstruction, { type: "createNumber" }>;
		  }
		| {
				readonly instruction: Extract<
					CompilerInstruction,
					{ type: "loadPropertyStatic" }
				>;
				readonly kind: "length";
		  }
	>;
}

/** Closed RegExp.prototype.exec capture projection after register allocation. */
export interface CoreAllocatedRegExpExecProjectionRegion extends CoreAllocatedRegionEnvelope<
	"regexp-exec-projection",
	"regexp-capture-spans",
	"whole-region",
	| readonly [Extract<CompilerInstruction, { type: "call" | "callKnown" }>]
	| readonly [
			Extract<CompilerInstruction, { type: "call" | "callKnown" }>,
			Extract<CompilerInstruction, { type: "loadProperty" | "loadPropertyStatic" }>,
	  ]
> {
	readonly property?: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly groupsRegisters: ReadonlyArray<number>;
	readonly nullChecks: ReadonlyArray<{
		readonly comparison: Extract<CompilerInstruction, { type: "binary" }>;
		readonly nullValue: Extract<CompilerInstruction, { type: "createNull" }>;
	}>;
	readonly lockedLiteral?: {
		readonly constructorIntrinsic: Extract<
			CompilerInstruction,
			{ type: "loadIntrinsic" | "loadPrimordial" }
		>;
		readonly construct: Extract<CompilerInstruction, { type: "construct" | "callKnown" }>;
	};
	readonly lastIndexEffect: "retained-call-twin";
	readonly loads: ReadonlyArray<{
		readonly instruction: Extract<
			CompilerInstruction,
			{ type: "loadProperty" | "loadPropertyStatic" }
		>;
		readonly key?: Extract<CompilerInstruction, { type: "createNumber" }>;
		readonly selector: CoreRegExpProjectionSelector;
		readonly consumer?:
			| {
					readonly kind: "length";
					readonly property: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
			  }
			| {
					readonly kind: "charCodeAtZero";
					readonly methodIdentity: CoreBuiltinIdentityDecision;
					readonly property: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
					readonly call: Extract<CompilerInstruction, { type: "call" }>;
					readonly zero?: Extract<CompilerInstruction, { type: "createNumber" }>;
			  }
			| {
					readonly kind: "number";
					readonly intrinsic?: Extract<CompilerInstruction, { type: "loadIntrinsic" }>;
					readonly call: Extract<CompilerInstruction, { type: "call" | "callKnown" }>;
			  }
			| {
					readonly kind: "asciiCaseLength";
					readonly methodIdentity: CoreBuiltinIdentityDecision;
					readonly upperProperty: Extract<
						CompilerInstruction,
						{ type: "loadPropertyStatic" }
					>;
					readonly upperCall: Extract<CompilerInstruction, { type: "call" }>;
					readonly lowerProperty: Extract<
						CompilerInstruction,
						{ type: "loadPropertyStatic" }
					>;
					readonly lowerCall: Extract<CompilerInstruction, { type: "call" }>;
					readonly resultMoves: ReadonlyArray<
						Extract<CompilerInstruction, { type: "move" }>
					>;
					readonly lengthProperty: Extract<
						CompilerInstruction,
						{ type: "loadPropertyStatic" }
					>;
			  };
	}>;
}

/** Closed RegExp String Iterator capture projection after register allocation. */
export interface CoreAllocatedRegExpIteratorProjectionRegion extends CoreAllocatedRegionEnvelope<
	"regexp-iterator-projection",
	"regexp-iterator-capture-spans",
	"on-demand",
	readonly [
		Extract<CompilerInstruction, { type: "iteratorStep" }>,
		Extract<CompilerInstruction, { type: "jumpIf" }>,
		Extract<CompilerInstruction, { type: "loadProperty" }>,
	]
> {
	readonly doneBranch: Extract<CompilerInstruction, { type: "jumpIf" }>;
	readonly exitBlock: number;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly statefulEffect: "iterator-last-index-retained-step";
	readonly runtimeGuard: "exact-brand-next-realm-regexp";
	readonly loads: ReadonlyArray<{
		readonly instruction: Extract<CompilerInstruction, { type: "loadProperty" }>;
		readonly key: Extract<CompilerInstruction, { type: "createNumber" }>;
		readonly captureIndex: number;
		readonly numberIntrinsic?: Extract<CompilerInstruction, { type: "loadIntrinsic" }>;
		readonly numberCall: Extract<CompilerInstruction, { type: "call" | "callKnown" }>;
	}>;
}

export interface CoreAllocatedStringSpanRegion extends CoreAllocatedRegionEnvelope<
	"string-span",
	"primitive-string-span",
	"on-demand",
	readonly [
		Extract<CompilerInstruction, { type: "call" | "callKnown" }>,
		CompilerInstruction,
	]
> {
	readonly rangeOperation: CoreStringSpanRangeOperation;
	readonly property?: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly builtinIdentities: CoreBuiltinIdentityDecision;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly consumers: ReadonlyArray<{
		readonly instruction: CompilerInstruction;
		readonly value: number;
		readonly kind: CoreStringSpanConsumer["kind"];
	}>;
}

export interface CoreAllocatedStringMethodChainRegion extends CoreAllocatedRegionEnvelope<
	"string-method-chain",
	"captured-string-method",
	"none",
	readonly [
		Extract<CompilerInstruction, { type: "loadPropertyStatic" }>,
		Extract<CompilerInstruction, { type: "call" }>,
	]
> {
	readonly property: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
	readonly call: Extract<CompilerInstruction, { type: "call" }>;
	readonly operation: CoreStringMethodChainOperation;
	readonly methodIdentity: CoreBuiltinIdentityDecision;
	readonly runtimeGuard: "primitive-string-receiver";
	readonly evaluationOrder: "capture-property-before-arguments";
}

export type CoreCollectionBuiltinOperation =
	| "Map.prototype.get"
	| "Map.prototype.set"
	| "Map.prototype.has"
	| "Map.prototype.delete"
	| "Set.prototype.add"
	| "Set.prototype.has"
	| "Set.prototype.delete"
	| "WeakMap.prototype.get"
	| "WeakMap.prototype.set"
	| "WeakMap.prototype.has"
	| "WeakMap.prototype.delete"
	| "WeakSet.prototype.has"
	| "WeakSet.prototype.add"
	| "WeakSet.prototype.delete";

export function coreCollectionCalleeGuard(
	guard: CompilerGuardPlan,
	unmodifiedReceiver: boolean,
): "elided" | "required" {
	const dependency = guard.dependencies[0];
	return unmodifiedReceiver &&
		guard.dependencies.length === 1 &&
		dependency?.kind === "world" &&
		dependency.fact === "primordials.locked"
		? "elided"
		: "required";
}

export interface CoreAllocatedBuiltinCollectionCallChainRegion extends CoreAllocatedRegionEnvelope<
	"builtin-collection-call-chain",
	"captured-collection-method",
	"none",
	readonly [
		Extract<CompilerInstruction, { type: "loadPropertyStatic" }>,
		Extract<CompilerInstruction, { type: "call" }>,
	]
> {
	readonly property: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
	readonly call: Extract<CompilerInstruction, { type: "call" }>;
	readonly operation: CoreCollectionBuiltinOperation;
	readonly runtimeGuard: "exact-collection-method";
	readonly calleeGuard: "elided" | "required";
	readonly evaluationOrder: "capture-property-before-arguments";
}

type CoreAllocatedIteratorCursorRegion<
	Kind extends
		| "array-values-iterator-cursor"
		| "string-iterator-cursor"
		| "typed-array-iterator-cursor"
		| "map-iterator-cursor"
		| "set-iterator-cursor",
	Representation extends string,
	Protocol extends "array-values" | "string" | "typed-array-values" | "map" | "set",
	Synchronization extends
		| "authoritative-language-object"
		| "materialize-before-observation" = "authoritative-language-object",
> = CoreAllocatedRegionEnvelope<
	Kind,
	Representation,
	"none",
	readonly [
		Extract<CompilerInstruction, { type: "getIterator" }>,
		Extract<CompilerInstruction, { type: "iteratorStep" }>,
	],
	"structural"
> & {
	readonly initialize: Extract<CompilerInstruction, { type: "getIterator" }>;
	readonly steps: ReadonlyArray<Extract<CompilerInstruction, { type: "iteratorStep" }>>;
	readonly protocol: Protocol;
	readonly runtimeGuard: "exact-iterator-brand-next-target";
	readonly stateSynchronization: Synchronization;
	readonly suspension: "forbidden";
};

export type CoreAllocatedArrayValuesIteratorCursorRegion =
	CoreAllocatedIteratorCursorRegion<
		"array-values-iterator-cursor",
		"array-values-authoritative-cursor",
		"array-values",
		"authoritative-language-object" | "materialize-before-observation"
	> & {
		/** Empty unless the iterator may stay unallocated until one of these observes it. */
		readonly closes: ReadonlyArray<
			Extract<CompilerInstruction, { type: "iteratorClose" }>
		>;
	};

export type CoreAllocatedStringIteratorCursorRegion = CoreAllocatedIteratorCursorRegion<
	"string-iterator-cursor",
	"string-authoritative-cursor",
	"string"
>;

export type CoreAllocatedTypedArrayIteratorCursorRegion =
	CoreAllocatedIteratorCursorRegion<
		"typed-array-iterator-cursor",
		"typed-array-authoritative-cursor",
		"typed-array-values"
	>;

export type CoreAllocatedMapIteratorCursorRegion = CoreAllocatedIteratorCursorRegion<
	"map-iterator-cursor",
	"map-authoritative-cursor",
	"map",
	"authoritative-language-object" | "materialize-before-observation"
> & {
	/** Empty unless the iterator may stay unallocated until one of these observes it. */
	readonly closes: ReadonlyArray<Extract<CompilerInstruction, { type: "iteratorClose" }>>;
};

export type CoreAllocatedSetIteratorCursorRegion = CoreAllocatedIteratorCursorRegion<
	"set-iterator-cursor",
	"set-authoritative-cursor",
	"set",
	"authoritative-language-object" | "materialize-before-observation"
> & {
	/** Empty unless the iterator may stay unallocated until one of these observes it. */
	readonly closes: ReadonlyArray<Extract<CompilerInstruction, { type: "iteratorClose" }>>;
};

export interface CoreAllocatedIteratorResultVirtualizationRegion extends CoreAllocatedRegionEnvelope<
	"iterator-result-virtualization",
	"virtual-iterator-result",
	"on-demand",
	readonly [Extract<CompilerInstruction, { type: "iteratorStep" }>]
> {
	readonly composition: "overlay";
	readonly steps: ReadonlyArray<Extract<CompilerInstruction, { type: "iteratorStep" }>>;
	readonly runtimeGuard: "exact-builtin-iterator-next";
	readonly correspondence: "done-value-observation";
	readonly fallback: "materialize-result-then-observe";
}

export interface CoreAllocatedIteratorEntryPairVirtualizationRegion extends CoreAllocatedRegionEnvelope<
	"iterator-entry-pair-virtualization",
	"virtual-iterator-entry-pair",
	"on-demand",
	readonly [
		Extract<CompilerInstruction, { type: "iteratorStep" }>,
		Extract<CompilerInstruction, { type: "getIterator" }>,
	]
> {
	readonly composition: "overlay";
	readonly cursorInitialize: Extract<CompilerInstruction, { type: "getIterator" }>;
	readonly outerStep: Extract<CompilerInstruction, { type: "iteratorStep" }>;
	readonly innerInitialize: Extract<CompilerInstruction, { type: "getIterator" }>;
	readonly innerSteps: readonly [
		Extract<CompilerInstruction, { type: "iteratorStep" }>,
		Extract<CompilerInstruction, { type: "iteratorStep" }>,
	];
	readonly innerCloses: ReadonlyArray<
		Extract<CompilerInstruction, { type: "iteratorClose" }>
	>;
	readonly runtimeGuard: "exact-entry-pair-cursor";
	readonly correspondence: "entry-pair-elements";
	readonly stateSynchronization: "authoritative-language-object";
	readonly fallback: "materialize-entry-pair-then-iterate";
}

/** Closed indexed String#split consumer loop after register allocation. */
export interface CoreAllocatedStringSplitCursorRegion extends CoreAllocatedRegionEnvelope<
	"string-split-cursor",
	"split-cursor-spans",
	"on-demand",
	readonly [
		Extract<CompilerInstruction, { type: "call" | "callKnown" }>,
		Extract<CompilerInstruction, { type: "jumpIf" }>,
		Extract<CompilerInstruction, { type: "loadPropertyStatic" }>,
		Extract<CompilerInstruction, { type: "jump" }>,
	]
> {
	/** Ordinary property producer retained by a dynamic-call twin. */
	readonly property?: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly splitIdentity: CoreBuiltinIdentityDecision;
	readonly trimIdentity: CoreBuiltinIdentityDecision;
	readonly compare: Extract<CompilerInstruction, { type: "binary" }>;
	readonly element: Extract<CompilerInstruction, { type: "loadProperty" }>;
	readonly trimProperty: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
	readonly trimCall: Extract<CompilerInstruction, { type: "call" }>;
	readonly advance?: Extract<CompilerInstruction, { type: "unary" }>;
	readonly increment: Extract<CompilerInstruction, { type: "unary" }>;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly primitiveStringLengths: ReadonlyArray<
		Extract<CompilerInstruction, { type: "loadPropertyStatic" }>
	>;
	readonly exitBlock: number;
}

/**
 * Structural chain of one-use binary pairs after register allocation. A wrapping
 * BigInt chain alone ends at the known call that reads its value modulo 2^64.
 */
export interface CoreAllocatedNumericFusionRegion extends CoreAllocatedRegionEnvelope<
	"numeric-fusion",
	"binary-pairs-f64" | "binary-pairs-truncating-i32" | "bigint-wrap-u64",
	"none",
	readonly [
		Extract<CompilerInstruction, { type: "binary" }>,
		Extract<CompilerInstruction, { type: "binary" | "callKnown" }>,
	],
	"structural"
> {
	readonly composition: "overlay";
	readonly runtimeGuard:
		| "primitive-number-operands"
		| "int32-operands"
		| "bigint-operands";
	readonly pairs: ReadonlyArray<{
		readonly first: Extract<CompilerInstruction, { type: "binary" }>;
		readonly finish: Extract<CompilerInstruction, { type: "binary" | "callKnown" }>;
		readonly firstUsePosition: 1 | 2;
	}>;
	readonly bigIntWrapLeaves?: ReadonlyArray<{
		readonly kind: CoreBigIntWrapLeaf["kind"];
		readonly node: Extract<CompilerInstruction, { type: "binary" }>;
		readonly position: CoreBigIntWrapLeaf["position"];
		readonly definition: Extract<
			CompilerInstruction,
			{ type: "createBigint" | "callKnown" }
		>;
	}>;
	readonly carried?: Omit<CoreBigIntWrapCarry, "node" | "exitBlock"> & {
		readonly node: Extract<CompilerInstruction, { type: "binary" }>;
		readonly exitBlock?: number;
	};
}

export interface CoreAllocatedIndexedLengthLoopRegion extends CoreAllocatedRegionEnvelope<
	"indexed-length-loop",
	"live-indexed-length-loops",
	"none",
	ReadonlyArray<CompilerInstruction>,
	"structural"
> {
	readonly runtimeGuard: "array-or-numeric-typed-array";
	readonly sites: ReadonlyArray<{
		readonly load: Extract<CompilerInstruction, { type: "loadPropertyStatic" }>;
		readonly comparison: Extract<CompilerInstruction, { type: "binary" }>;
		readonly lengthPosition: 1 | 2;
		readonly reverseInduction?: {
			readonly coercion: Extract<CompilerInstruction, { type: "unary" }>;
			readonly update: Extract<CompilerInstruction, { type: "unary" }>;
		};
		readonly elements: ReadonlyArray<{
			readonly instruction: Extract<
				CompilerInstruction,
				{ type: "loadProperty" | "storeProperty" }
			>;
			readonly kind: "load" | "store";
			readonly arrayIndexIsUint32: boolean;
			readonly index?: Extract<CompilerInstruction, { type: "binary" }>;
		}>;
	}>;
}

/** Fixed-shape stack-object table after register allocation. */
export interface CoreAllocatedStackObjectPlanRegion extends CoreAllocatedRegionEnvelope<
	"stack-object-plan",
	"activation-local-fixed-shape-objects",
	"none" | "on-demand",
	readonly [
		Extract<
			CompilerInstruction,
			{ type: "createObject" | "createObjectShaped" | "call" }
		>,
	]
> {
	readonly sites: ReadonlyArray<{
		readonly mode: "elided" | "activation-local";
		/** An object literal, or a C library call that writes its struct result into the object. */
		readonly allocation: Extract<
			CompilerInstruction,
			{ type: "createObject" | "createObjectShaped" | "call" }
		>;
		/** For a call allocation, the string constant of each field's key. */
		readonly keys?: ReadonlyArray<number>;
		readonly slotCount: number;
		readonly accesses: ReadonlyArray<{
			readonly instruction: Extract<
				CompilerInstruction,
				{
					type:
						| "loadProperty"
						| "loadPropertyStatic"
						| "storeProperty"
						| "storePropertyStatic";
				}
			>;
			readonly slot: number;
		}>;
		readonly inheritedAccess?: Extract<
			CompilerInstruction,
			{ type: "loadProperty" | "loadPropertyStatic" }
		>;
		readonly materializations: ReadonlyArray<{
			readonly instruction: CompilerInstruction;
			readonly kind: "return" | "observe" | "lend";
			readonly values?: ReadonlyArray<number>;
		}>;
	}>;
}

/** Tagged post-allocation Core proof table consumed only by VM target lowering. */
export type CoreAllocatedRegion =
	| CoreAllocatedIndexedLengthLoopRegion
	| CoreAllocatedArrayValuesIteratorCursorRegion
	| CoreAllocatedBuiltinCollectionCallChainRegion
	| CoreAllocatedIteratorEntryPairVirtualizationRegion
	| CoreAllocatedIteratorResultVirtualizationRegion
	| CoreAllocatedMapIteratorCursorRegion
	| CoreAllocatedNumericFusionRegion
	| CoreAllocatedRegExpExecProjectionRegion
	| CoreAllocatedRegExpIteratorProjectionRegion
	| CoreAllocatedStackObjectPlanRegion
	| CoreAllocatedStringMethodChainRegion
	| CoreAllocatedStringIteratorCursorRegion
	| CoreAllocatedStringSpanRegion
	| CoreAllocatedStringSplitProjectionRegion
	| CoreAllocatedStringSplitCursorRegion
	| CoreAllocatedSetIteratorCursorRegion
	| CoreAllocatedTypedArrayIteratorCursorRegion;
