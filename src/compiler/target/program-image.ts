import type { FfiDirectEntry } from "../../build-config-values.ts";
import type { CoreModuleInterface } from "../core/core-compilation.ts";
import {
	CORE_STRING_METHOD_CHAIN_ARRAY_SEARCHES,
	CORE_STRING_SPLIT_LENGTH_READ_LIMIT,
} from "../core/core-ir-regions.ts";
import type {
	CoreBuiltinIdentityDecision,
	CoreCollectionBuiltinOperation,
	CorePropertyPlacement,
	CoreStringMethodChainOperation,
	CoreStringSpanRangeOperation,
	CoreRegExpProjectionSelector,
} from "../core/core-ir-regions.ts";
import type { SealedCoreProgram } from "../core/core-ir.ts";
import type { HostExportSelection } from "../frontend/host-export-uses.ts";
import type {
	SourceFunctionOrigin,
	SourceCallSite,
} from "../frontend/source-function-origins.ts";
import { scalarBuiltinInvocationEffects } from "../shared/builtin-invocation-effects.ts";
import {
	BUFFER_NUMBER_ACCESSOR_OPERATIONS,
	builtinOperationDescriptor,
} from "../shared/builtin-registry.ts";
import type { CompilerFactFlowReport } from "../shared/compiler-diagnostics.ts";
import { compilerGuardPlan, knownBuiltinCallProves } from "../shared/compiler-facts.ts";
import type { CompilerGuardPlan, EffectKind } from "../shared/compiler-facts.ts";
import type {
	CompilerClassLayoutSite,
	CompilerExactCollectionBrand,
	CompilerInstruction,
	CompilerNumericTypedArrayKind,
	CompilerNumericSortCallback,
} from "../shared/compiler-instruction.ts";
import {
	linkClassAccessorSite,
	mapClassAccessorStrings,
} from "../shared/compiler-instruction.ts";
import {
	compilerValueKindMaskIsValid,
	COMPILER_VALUE_KIND_OBJECT,
} from "../shared/compiler-value-kinds.ts";
import { EFFECT_DOMAINS } from "../shared/effect-summary.ts";
import {
	INSTRUCTION_MAY_THROW,
	INSTRUCTION_MAY_GC,
	INSTRUCTION_CALLS_USER_CODE,
	INSTRUCTION_MAY_SUSPEND,
} from "../shared/instruction-facts.ts";
import {
	instructionFactsAreValid,
	instructionInputKind,
} from "../shared/instruction-facts.ts";
import type { InstructionFacts } from "../shared/instruction-facts.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import { NATIVE_STRING_SWITCH_CASE_LIMIT } from "../shared/native-string-switch.ts";
import { primordialNodeAt } from "../shared/primordial-catalog.ts";
import type { CoreTargetFamilySchedule } from "./core-target-family-job.ts";
import {
	targetRecordStorageFieldsAreValid,
	targetRecordShapeIndicesFitInt32,
	targetRecordStorageFieldsEqual,
} from "./core-target-ir.ts";
import type {
	CoreTargetClassLayout,
	CoreTargetRecordUses,
	CoreTargetRecordStorageField,
} from "./core-target-ir.ts";
import type { ExecutionFunction, ExecutionSafepointRoots } from "./execution-ir.ts";
import { collectCompilerFactFlowReport } from "./fact-flow-report.ts";
import { lowerNativeFunctionStorage } from "./lower-native-storage.ts";
import type { NativeStoragePlan } from "./lower-native-storage.ts";
import {
	analyzeNativeBodyFacts,
	bytecodePredecessors,
	nativeBodyLinearFlow,
	registerLiveAt,
} from "./native-body-facts.ts";
import type { NativeBodyFacts } from "./native-body-facts.ts";
import { nativeGuardedMathArity } from "./native-scalar-operators.ts";
import { validateNativeStackObject } from "./native-stack-object.ts";
import { validateNativeStringSpan } from "./native-string-span.ts";
import {
	nativeVirtualValueFlow,
	validateNativeVirtualValue,
} from "./native-virtual-value.ts";
import { buildProfileMetadata } from "./profile-metadata.ts";
import type { CompilerRemark, ProfileSite } from "./profile-metadata.ts";
import {
	compactRuntimeImageConstants,
	decodeVmValueOperand,
	buildVerifiedRuntimeProducts,
	validateRuntimeImageMetadata,
	validateVmPropertyCacheLayout,
	vmInstructionReadRegisters,
	vmInstructionUsesPropertyCache,
	vmExceptionHandlerTargets,
} from "./runtime-image.ts";
import type {
	BytecodeExceptionHandler,
	BytecodeFunction,
	BytecodeInstruction,
	RuntimeFunctionLoweringPlan,
	RuntimeImage,
	RuntimeImageSource,
	RuntimeConstantRelocation,
	RuntimeImageConstantRetentionReport,
} from "./runtime-image.ts";

export const VM_GUARDED_BUILTIN_OPERATIONS = [
	"Array.prototype.push",
	"Array.prototype.at",
	"Array.prototype.pop",
	"Array.prototype.shift",
	"Array.prototype.unshift",
	"String.prototype.charCodeAt",
	"String.prototype.slice",
	"String.prototype.substring",
	"String.prototype.substr",
	"String.prototype.split",
	"String.prototype.trim",
	"String.prototype.trimStart",
	"String.prototype.trimEnd",
	"String.prototype.trimLeft",
	"String.prototype.trimRight",
	"String.prototype.toString",
	"String.prototype.valueOf",
	"Map.prototype.get",
	"Map.prototype.set",
	"Map.prototype.has",
	"Map.prototype.delete",
	"Set.prototype.add",
	"Set.prototype.has",
	"Set.prototype.delete",
	"WeakMap.prototype.get",
	"WeakMap.prototype.set",
	"WeakMap.prototype.has",
	"WeakMap.prototype.delete",
	"WeakSet.prototype.has",
	"WeakSet.prototype.add",
	"WeakSet.prototype.delete",
	"Math.abs",
	"Math.floor",
	"Math.ceil",
	"Math.round",
	"Math.trunc",
	"Math.sqrt",
	"Math.cbrt",
	"Math.sign",
	"Math.log",
	"Math.log2",
	"Math.log10",
	"Math.exp",
	"Math.sin",
	"Math.cos",
	"Math.tan",
	"Math.asin",
	"Math.acos",
	"Math.atan",
	"Math.sinh",
	"Math.cosh",
	"Math.tanh",
	"Math.asinh",
	"Math.acosh",
	"Math.atanh",
	"Math.log1p",
	"Math.expm1",
	"Math.fround",
	"Math.min",
	"Math.max",
	"RegExp.prototype.exec",
	"String.prototype.match",
	"Array.prototype.forEach",
	"Map.prototype.forEach",
	"Set.prototype.forEach",
	"Array.prototype.some",
	"Array.prototype.every",
	"Array.prototype.find",
	"Array.prototype.findIndex",
	"Array.prototype.map",
	"Array.prototype.filter",
	"Array.prototype.reduce",
	"Array.prototype.reduceRight",
	"TypedArray.prototype.forEach",
	"TypedArray.prototype.some",
	"TypedArray.prototype.every",
	"TypedArray.prototype.find",
	"TypedArray.prototype.findIndex",
	"TypedArray.prototype.map",
	"TypedArray.prototype.filter",
	"TypedArray.prototype.findLast",
	"TypedArray.prototype.findLastIndex",
	"Collection.prototype.forEach",
	"ArrayOrTypedArray.prototype.some",
	"ArrayOrTypedArray.prototype.every",
	"ArrayOrTypedArray.prototype.find",
	"ArrayOrTypedArray.prototype.findIndex",
	"ArrayOrTypedArray.prototype.map",
	"ArrayOrTypedArray.prototype.filter",
	"ArrayOrTypedArray.prototype.findLast",
	"ArrayOrTypedArray.prototype.findLastIndex",
	"TypedArray.prototype.reduce",
	"TypedArray.prototype.reduceRight",
	"ArrayOrTypedArray.prototype.reduce",
	"ArrayOrTypedArray.prototype.reduceRight",
	"Array.prototype.findLast",
	"Array.prototype.findLastIndex",
	"Array.prototype.flatMap",
	"Number.prototype.toString",
	"Number.prototype.toFixed",
	"Number.prototype.toExponential",
	"Number.prototype.toPrecision",
	"Number.isNaN",
	"Number.isFinite",
	"Number.isInteger",
	"Number.isSafeInteger",
	"Boolean",
	"Boolean.prototype.valueOf",
	"Boolean.prototype.toString",
	"DataView.prototype.getInt8",
	"DataView.prototype.getUint8",
	"DataView.prototype.getInt16",
	"DataView.prototype.getUint16",
	"DataView.prototype.getInt32",
	"DataView.prototype.getUint32",
	"DataView.prototype.getFloat32",
	"DataView.prototype.getFloat64",
	"DataView.prototype.setInt8",
	"DataView.prototype.setUint8",
	"DataView.prototype.setInt16",
	"DataView.prototype.setUint16",
	"DataView.prototype.setInt32",
	"DataView.prototype.setUint32",
	"DataView.prototype.setFloat32",
	"DataView.prototype.setFloat64",
	"Object.is",
	"RegExp.prototype.test",
	"Array.prototype.includes",
	"Array.prototype.indexOf",
	"Array.prototype.lastIndexOf",
	"String.prototype.toLowerCase",
	"String.prototype.toUpperCase",
	"String.prototype.indexOf",
	"String.prototype.lastIndexOf",
	"String.prototype.includes",
	"String.prototype.startsWith",
	"String.prototype.endsWith",
	"String.prototype.codePointAt",
	"String.prototype.charAt",
	"String.prototype.padStart",
	"String.prototype.padEnd",
	...BUFFER_NUMBER_ACCESSOR_OPERATIONS,
] as const;

export type VmGuardedBuiltinOperation = (typeof VM_GUARDED_BUILTIN_OPERATIONS)[number];

function isVmGuardedBuiltinOperation(
	operation: string,
): operation is VmGuardedBuiltinOperation {
	return (VM_GUARDED_BUILTIN_OPERATIONS as ReadonlyArray<string>).includes(operation);
}

export type VmSemanticDependency =
	| { readonly kind: "world"; readonly fact: "primordials.locked" }
	| {
			readonly kind: "epoch";
			readonly family:
				| "primitive-methods"
				| "watched-methods"
				| "array-elements"
				| "global-bindings"
				| "object-shapes";
	  };

export type VmGuardObligation = "fallback" | "materialize";

/** Backend-neutral proof contract retained across frontend-cache serialization. */
export interface VmGuardPlan {
	readonly dependencies: ReadonlyArray<VmSemanticDependency>;
	readonly obligations: ReadonlyArray<VmGuardObligation>;
}

/**
 * Complete backend contract for a speculative region. The ordinary VM
 * instructions are always the semantic twin; `materialization` says how a
 * virtual value becomes observable when either the license or a local guard
 * fails. Keeping this beside the named dependencies prevents individual
 * emitters from silently inventing a guard-only fast path with no deopt plan.
 */
export interface VmRegionLicense {
	readonly guard: VmGuardPlan;
	readonly genericTwin: "retained";
	readonly materialization: "none" | "on-demand" | "whole-region";
	/**
	 * Where the license's semantic-epoch dependencies are admitted, and whether
	 * that one admission covers every licensed use. Core owns the interior proof;
	 * a backend reads this mode instead of rediscovering epoch stability from the
	 * emitted distance between an admission and a use.
	 */
	readonly admission: {
		readonly anchorIp: number;
		readonly mode: "capture" | "stable" | "per-use";
	};
}

export type VmRuntimeSemanticEpochFamily =
	| "primitive-methods"
	| "watched-methods"
	| "array-elements";

/** Program-level semantic facts available to analyses that run after wire loading. */
export interface VmSemanticProtectorFact {
	readonly family: VmRuntimeSemanticEpochFamily;
	readonly guard: VmGuardPlan;
}

/**
 * Resolve one program semantic fact through the same validation contract for
 * every post-wire analysis and backend. Program facts are canonical: a family
 * occurs at most once, names either its matching mutable epoch or the locked
 * primordial world, and always retains the generic operation as its twin.
 *
 * Keeping this query beside the VM fact representation prevents consumers from
 * acquiring subtly different definitions of a valid protector fact.
 */
export function vmSemanticProtectorGuard(
	facts: ReadonlyArray<VmSemanticProtectorFact> | undefined,
	family: VmRuntimeSemanticEpochFamily,
): VmGuardPlan | undefined {
	let result: VmGuardPlan | undefined;
	for (const fact of facts ?? []) {
		if (fact.family !== family) continue;
		if (result !== undefined) throw new Error(`Duplicate ${family} semantic facts`);
		result = fact.guard;
	}
	if (result === undefined) return undefined;
	const dependency = result.dependencies[0];
	if (
		result.dependencies.length !== 1 ||
		dependency === undefined ||
		(dependency.kind === "world"
			? dependency.fact !== "primordials.locked"
			: dependency.family !== family)
	) {
		throw new Error(`${family} semantic fact has a mismatched dependency`);
	}
	if (result.obligations.length !== 1 || result.obligations[0] !== "fallback") {
		throw new Error(`${family} semantic fact lacks its generic twin`);
	}
	return result;
}

function vmSemanticDependencyKey(dependency: VmSemanticDependency): string {
	return dependency.kind === "world"
		? `world:${dependency.fact}`
		: `epoch:${dependency.family}`;
}

/** Merge site facts into one region-sized license without losing obligations. */
export function vmRegionLicense(
	guards: ReadonlyArray<VmGuardPlan | undefined>,
	materialization: VmRegionLicense["materialization"],
	admission: VmRegionLicense["admission"],
): VmRegionLicense | undefined {
	const dependencies = new Map<string, VmSemanticDependency>();
	const obligations = new Set<VmGuardObligation>();
	for (const guard of guards) {
		if (guard === undefined) return undefined;
		for (const dependency of guard.dependencies) {
			dependencies.set(vmSemanticDependencyKey(dependency), dependency);
		}
		for (const obligation of guard.obligations) obligations.add(obligation);
	}
	if (dependencies.size === 0 || !obligations.has("fallback")) return undefined;
	if (materialization !== "none") obligations.add("materialize");
	return {
		guard: {
			dependencies: [...dependencies.entries()]
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([, dependency]) => dependency),
			obligations: [...obligations].sort(),
		},
		genericTwin: "retained",
		materialization,
		admission,
	};
}

/**
 * Check a Core `call-fallback` property placement against the emitted stream.
 * Core owns the proof that the load is unobservable and dead on the fast path;
 * what target lowering still owes is that a load deferred into the call really
 * produces that call's callee and runs under the same exception handlers, so
 * moving it cannot change where its own throw is caught.
 */
function vmPropertyPlacementHolds(
	placement: CorePropertyPlacement,
	propertyIp: number,
	callIp: number,
	instructions: ReadonlyArray<BytecodeInstruction>,
	handlers: ReadonlyArray<BytecodeExceptionHandler>,
): boolean {
	if (placement === "in-place") return true;
	if (placement !== "call-fallback") return false;
	const property = instructions[propertyIp];
	const call = instructions[callIp];
	if (property?.opcode !== "LOAD_PROPERTY_STATIC" || call?.opcode !== "CALL")
		return false;
	if (call.callee !== property.dst) return false;
	const covering = (ip: number): string =>
		handlers
			.filter((handler) => ip >= handler.startIp && ip < handler.endIp)
			.map((handler) => handler.handlerIp)
			.sort((left, right) => left - right)
			.join(",");
	return covering(propertyIp) === covering(callIp);
}

export function vmGuardIsWorldInvariant(guard: VmGuardPlan): boolean {
	return (
		guard.dependencies.length > 0 &&
		guard.dependencies.every((dependency) => dependency.kind === "world")
	);
}

interface VmRegionEnvelope<
	Kind extends string,
	Representation extends string,
	Materialization extends VmRegionLicense["materialization"],
> {
	readonly kind: Kind;
	readonly license: VmRegionLicense & {
		readonly materialization: Materialization;
	};
	readonly representation: Representation;
	/** Overlay regions may share instruction IPs with an exclusive representation. */
	readonly composition?: "overlay";
	readonly anchors: ReadonlyArray<number>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly controlFlow: {
		readonly ordinaryBlockIps: ReadonlyArray<number>;
		readonly exceptionalHandlerIps: ReadonlyArray<number>;
	};
	readonly cost: {
		readonly score: number;
		readonly metadataOperations: number;
	};
}

export type VmStringSplitCursorRegion = VmRegionEnvelope<
	"string-split-cursor",
	"split-cursor-spans",
	"on-demand"
> & {
	readonly propertyIp: number;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly splitIdentity: CoreBuiltinIdentityDecision;
	readonly trimIdentity: CoreBuiltinIdentityDecision;
	readonly callee: number;
	readonly receiver: number;
	readonly separator: number;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly index: number;
	readonly incrementIp: number;
	readonly advanceIp?: number;
	readonly elementIp: number;
	readonly trimPropertyIp: number;
	readonly trimIcIndex: number;
	readonly trimCallIp: number;
	readonly primitiveStringLengthIps: ReadonlyArray<number>;
	readonly exitIp: number;
};

export type VmStringSplitProjectionRegion = VmRegionEnvelope<
	"string-split-projection",
	"projected-elements",
	"whole-region"
> & {
	readonly propertyIp: number;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly splitIdentity: CoreBuiltinIdentityDecision;
	readonly callIp: number;
	readonly callee: number;
	readonly receiver: number;
	readonly separatorIp: number;
	readonly separatorStringIndex: number;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly loads: ReadonlyArray<
		| {
				readonly ip: number;
				readonly kind: "element";
				readonly keyIp: number;
				readonly index: number;
				readonly dst: number;
		  }
		| {
				readonly ip: number;
				readonly kind: "length";
				readonly dst: number;
		  }
	>;
};

export type VmRegExpExecProjectionRegion = VmRegionEnvelope<
	"regexp-exec-projection",
	"regexp-capture-spans",
	"whole-region"
> & {
	readonly propertyIp: number;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly callIp: number;
	readonly lockedFreshLiteral: boolean;
	readonly lockedLiteral?: {
		readonly constructorIntrinsicIp: number;
		readonly constructIp: number;
	};
	readonly callee: number;
	readonly receiver: number;
	readonly input: number;
	readonly result: number;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly groupsRegisters: ReadonlyArray<number>;
	readonly nullChecks: ReadonlyArray<{
		readonly comparisonIp: number;
		readonly nullIp: number;
	}>;
	readonly lastIndexEffect: "retained-call-twin";
	readonly loads: ReadonlyArray<{
		readonly ip: number;
		readonly keyIp: number;
		readonly selector: CoreRegExpProjectionSelector;
		readonly dst: number;
		readonly consumer?:
			| { readonly kind: "length"; readonly propertyIp: number }
			| {
					readonly kind: "charCodeAtZero";
					readonly methodIdentity: CoreBuiltinIdentityDecision;
					readonly propertyIp: number;
					readonly callIp: number;
					readonly zeroIp?: number;
			  }
			| {
					readonly kind: "number";
					readonly intrinsicIp: number;
					readonly callIp: number;
			  }
			| {
					readonly kind: "asciiCaseLength";
					readonly methodIdentity: CoreBuiltinIdentityDecision;
					readonly upperPropertyIp: number;
					readonly upperCallIp: number;
					readonly lowerPropertyIp: number;
					readonly lowerIcIndex: number;
					readonly lowerCallIp: number;
					readonly resultMoveIps: ReadonlyArray<number>;
					readonly lengthPropertyIp: number;
			  };
	}>;
};

export function vmRegExpProjectionLoadMatches(
	instructions: ReadonlyArray<BytecodeInstruction>,
	load: VmRegExpExecProjectionRegion["loads"][number],
	results: ReadonlySet<number>,
	groups: ReadonlySet<number>,
	strings: ReadonlyArray<ReadonlyArray<number>>,
): boolean {
	const instruction = instructions[load.ip];
	if (
		instruction?.opcode !== "LOAD_PROPERTY" &&
		instruction?.opcode !== "LOAD_PROPERTY_STATIC"
	)
		return false;
	if (instruction.dst !== load.dst) return false;
	const selector = load.selector;
	if (selector.kind === "capture") {
		const key = instructions[load.keyIp];
		return (
			instruction.opcode === "LOAD_PROPERTY" &&
			results.has(instruction.object) &&
			key?.opcode === "CREATE_NUMBER" &&
			key.dst === instruction.key &&
			key.value === selector.index &&
			Number.isInteger(selector.index) &&
			selector.index >= 0 &&
			selector.index <= 0xffff
		);
	}
	if (instruction.opcode !== "LOAD_PROPERTY_STATIC" || load.keyIp !== -1) return false;
	if (selector.kind === "named-capture")
		return (
			groups.has(instruction.object) &&
			instruction.stringIndex === selector.nameStringIndex
		);
	return (
		load.consumer === undefined &&
		results.has(instruction.object) &&
		String.fromCharCode(...(strings[instruction.stringIndex] ?? [])) ===
			(selector.kind === "groups" ? "groups" : "index")
	);
}

export type VmRegExpIteratorProjectionRegion = VmRegionEnvelope<
	"regexp-iterator-projection",
	"regexp-iterator-capture-spans",
	"on-demand"
> & {
	readonly stepIp: number;
	readonly doneBranchIp: number;
	readonly exitIp: number;
	readonly iterator: number;
	readonly next: number;
	readonly value: number;
	readonly done: number;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly statefulEffect: "iterator-last-index-retained-step";
	readonly runtimeGuard: "exact-brand-next-realm-regexp";
	readonly loads: ReadonlyArray<{
		readonly ip: number;
		readonly keyIp: number;
		readonly captureIndex: number;
		readonly dst: number;
		readonly numberIntrinsicIp: number;
		readonly numberCallIp: number;
	}>;
};

export type VmStringSpanRegion = VmRegionEnvelope<
	"string-span",
	"primitive-string-span",
	"on-demand"
> & {
	readonly rangeOperation: CoreStringSpanRangeOperation;
	readonly propertyIp: number;
	readonly propertyPlacement: CorePropertyPlacement;
	readonly builtinIdentities: CoreBuiltinIdentityDecision;
	readonly callIp: number;
	readonly receiver: number;
	readonly resultRegisters: ReadonlyArray<number>;
	readonly consumers: ReadonlyArray<{
		readonly ip: number;
		readonly value: number;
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
	}>;
};

export type VmStringMethodChainRegion = VmRegionEnvelope<
	"string-method-chain",
	"captured-string-method",
	"none"
> & {
	readonly propertyIp: number;
	readonly callIp: number;
	readonly operation: CoreStringMethodChainOperation;
	readonly methodIdentity: CoreBuiltinIdentityDecision;
	readonly runtimeGuard: "primitive-string-receiver";
	readonly evaluationOrder: "capture-property-before-arguments";
	readonly propertyIcIndex: number;
	readonly callee: number;
	readonly receiver: number;
	readonly result: number;
};

export type VmBuiltinCollectionCallChainRegion = VmRegionEnvelope<
	"builtin-collection-call-chain",
	"captured-collection-method",
	"none"
> & {
	readonly propertyIp: number;
	readonly callIp: number;
	readonly operation: CoreCollectionBuiltinOperation;
	readonly runtimeGuard: "exact-collection-method";
	readonly calleeGuard: "elided" | "required";
	readonly evaluationOrder: "capture-property-before-arguments";
	readonly propertyIcIndex: number;
	readonly callee: number;
	readonly receiver: number;
	readonly result: number;
};

type VmIteratorCursorRegion<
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
> = VmRegionEnvelope<Kind, Representation, "none"> & {
	readonly initializeIp: number;
	readonly stepIps: ReadonlyArray<number>;
	readonly iterator: number;
	readonly next: number;
	readonly protocol: Protocol;
	readonly runtimeGuard: "exact-iterator-brand-next-target";
	readonly stateSynchronization: Synchronization;
	readonly suspension: "forbidden";
};

export type VmArrayValuesIteratorCursorRegion = VmIteratorCursorRegion<
	"array-values-iterator-cursor",
	"array-values-authoritative-cursor",
	"array-values",
	"authoritative-language-object" | "materialize-before-observation"
> & {
	/** Empty unless the iterator may stay unallocated until one of these observes it. */
	readonly closeIps: ReadonlyArray<number>;
};

export type VmStringIteratorCursorRegion = VmIteratorCursorRegion<
	"string-iterator-cursor",
	"string-authoritative-cursor",
	"string"
>;

export type VmTypedArrayIteratorCursorRegion = VmIteratorCursorRegion<
	"typed-array-iterator-cursor",
	"typed-array-authoritative-cursor",
	"typed-array-values"
>;

export type VmMapIteratorCursorRegion = VmIteratorCursorRegion<
	"map-iterator-cursor",
	"map-authoritative-cursor",
	"map",
	"authoritative-language-object" | "materialize-before-observation"
> & {
	/** Empty unless the iterator may stay unallocated until one of these observes it. */
	readonly closeIps: ReadonlyArray<number>;
};

export type VmSetIteratorCursorRegion = VmIteratorCursorRegion<
	"set-iterator-cursor",
	"set-authoritative-cursor",
	"set",
	"authoritative-language-object" | "materialize-before-observation"
> & {
	/** Empty unless the iterator may stay unallocated until one of these observes it. */
	readonly closeIps: ReadonlyArray<number>;
};

export type VmIteratorResultVirtualizationRegion = VmRegionEnvelope<
	"iterator-result-virtualization",
	"virtual-iterator-result",
	"on-demand"
> & {
	readonly composition: "overlay";
	readonly stepIps: ReadonlyArray<number>;
	readonly runtimeGuard: "exact-builtin-iterator-next";
	readonly correspondence: "done-value-observation";
	readonly fallback: "materialize-result-then-observe";
};

export type VmIteratorEntryPairVirtualizationRegion = VmRegionEnvelope<
	"iterator-entry-pair-virtualization",
	"virtual-iterator-entry-pair",
	"on-demand"
> & {
	readonly composition: "overlay";
	readonly cursorInitializeIp: number;
	readonly outerStepIp: number;
	readonly innerInitializeIp: number;
	readonly innerStepIps: readonly [number, number];
	readonly innerCloseIps: ReadonlyArray<number>;
	readonly runtimeGuard: "exact-entry-pair-cursor";
	readonly correspondence: "entry-pair-elements";
	readonly stateSynchronization: "authoritative-language-object";
	readonly fallback: "materialize-entry-pair-then-iterate";
};

export type VmStackObjectPlanRegion = VmRegionEnvelope<
	"stack-object-plan",
	"activation-local-fixed-shape-objects",
	"none" | "on-demand"
> & {
	readonly sites: ReadonlyArray<{
		readonly mode: "elided" | "activation-local";
		/** An object literal, or a C library call that writes its struct result into the object. */
		readonly allocationIp: number;
		readonly slotCount: number;
		/**
		 * For a call allocation, the string constant of each field's key, or -1 for a key
		 * the program never spells, which no access can name.
		 */
		readonly keys?: ReadonlyArray<number>;
		readonly accesses: ReadonlyArray<{
			readonly ip: number;
			readonly slot: number;
		}>;
		readonly inheritedAccessIp?: number;
		readonly materializations: ReadonlyArray<{
			readonly ip: number;
			/** `lend` passes the stack object itself to a C library call for its duration. */
			readonly kind: "return" | "observe" | "lend";
			readonly values?: ReadonlyArray<number>;
		}>;
	}>;
};

/**
 * The keys of a stack object's slots: an object literal's own, or for a C library call
 * the site's. Undefined when the allocation cannot hold a stack object or the site's
 * keys do not fit it.
 */
export function stackObjectKeys(
	allocation: BytecodeInstruction,
	site: { readonly keys?: ReadonlyArray<number> },
): ReadonlyArray<number> | undefined {
	switch (allocation.opcode) {
		case "CREATE_OBJECT":
			return site.keys === undefined ? [] : undefined;
		case "CREATE_OBJECT_SHAPED":
			return site.keys === undefined ? allocation.keyIndices : undefined;
		case "CALL":
			return site.keys !== undefined && site.keys.length > 0 ? site.keys : undefined;
		default:
			return undefined;
	}
}

/**
 * The materialization ips a stack-object plan claims. Lends stay unclaimed, so several
 * literals can lend to one call.
 */
export function claimedMaterializationIps(
	materializations: VmStackObjectPlanRegion["sites"][number]["materializations"],
): Array<number> {
	return materializations.flatMap(({ ip, kind }) => (kind === "lend" ? [] : [ip]));
}

export type VmBigIntWrapLeaf = {
	readonly nodeIp: number;
	readonly position: 0 | 1;
	readonly definitionIp: number;
} & (
	| { readonly kind: "constant"; readonly bits: bigint }
	| { readonly kind: "number-source" }
);

export interface VmBigIntWrapCarry {
	readonly nodeIp: number;
	readonly position: 0 | 1;
	readonly register: number;
	readonly width: number;
	readonly signed: boolean;
	readonly exitIp?: number;
}

export type VmNumericFusionRegion = VmRegionEnvelope<
	"numeric-fusion",
	"binary-pairs-f64" | "binary-pairs-truncating-i32" | "bigint-wrap-u64",
	"none"
> & {
	readonly composition: "overlay";
	readonly runtimeGuard:
		| "primitive-number-operands"
		| "int32-operands"
		| "bigint-operands";
	readonly pairs: ReadonlyArray<{
		readonly firstIp: number;
		readonly finishIp: number;
		readonly firstUsePosition: 1 | 2;
	}>;
	readonly bigIntWrapLeaves?: ReadonlyArray<VmBigIntWrapLeaf>;
	readonly carried?: VmBigIntWrapCarry;
};

/** The operand guard each numeric-fusion representation implies. */
export const VM_NUMERIC_FUSION_GUARDS: Readonly<
	Record<VmNumericFusionRegion["representation"], VmNumericFusionRegion["runtimeGuard"]>
> = {
	"binary-pairs-f64": "primitive-number-operands",
	"binary-pairs-truncating-i32": "int32-operands",
	"bigint-wrap-u64": "bigint-operands",
};

const VM_BIGINT_WRAP_OPERATORS: ReadonlySet<string> = new Set([
	"+",
	"-",
	"*",
	"&",
	"|",
	"^",
]);

/**
 * Whether a wrapping BigInt pair links one-use ring operations, ending at its last
 * pair only in the `asUintN`/`asIntN` or `Number` call that receives the chain value.
 */
export function vmBigIntWrapPairIsValid(
	first: BytecodeInstruction | undefined,
	finish: BytecodeInstruction | undefined,
	firstUsePosition: number,
	last: boolean,
): boolean {
	if (first?.opcode !== "BINARY" || !VM_BIGINT_WRAP_OPERATORS.has(first.operator))
		return false;
	if (!last)
		return (
			finish?.opcode === "BINARY" &&
			VM_BIGINT_WRAP_OPERATORS.has(finish.operator) &&
			(firstUsePosition === 1 ? finish.left : finish.right) === first.dst &&
			(firstUsePosition === 1 || firstUsePosition === 2)
		);
	if (
		finish?.opcode !== "CALL_KNOWN" ||
		finish.construct ||
		finish.argumentMode !== undefined ||
		firstUsePosition !== 1
	)
		return false;
	return finish.operation === "Number"
		? finish.arguments[0] === first.dst && first.operator === "&"
		: (finish.operation === "BigInt.asUintN" || finish.operation === "BigInt.asIntN") &&
				finish.arguments.length === 2 &&
				finish.arguments[1] === first.dst;
}

function vmAsyncBigIntWrapCarryIsValid(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	finishIp: number,
	result: number,
	{ nodeIp, register, exitIp }: VmBigIntWrapCarry,
): boolean {
	if (
		exitIp === undefined ||
		body.externalEntries.has(exitIp) ||
		bytecodePredecessors(fn, body, exitIp).length !== 1
	)
		return false;

	// Stop at the materialization edge. The ordinary loop cannot leave the native
	// invocation or suspend before it reaches that edge.
	const reached = new Set([exitIp]);
	const pending = [nodeIp];
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (reached.has(ip)) continue;
		reached.add(ip);
		const instruction = fn.instructions[ip];
		if (
			instruction === undefined ||
			instruction.opcode === "AWAIT" ||
			instruction.opcode === "YIELD" ||
			instruction.opcode === "GENERATOR_START" ||
			instruction.opcode === "TERMINAL_YIELD" ||
			instruction.opcode === "RETURN" ||
			instruction.opcode === "THROW" ||
			instruction.opcode === "LOAD_UNDECLARED"
		)
			return false;
		if (instruction.opcode === "JUMP" || instruction.opcode === "JUMP_IF")
			pending.push(instruction.targetIp);
		if (instruction.opcode !== "JUMP") pending.push(ip + 1);
	}

	// The lowered back edge transports the empty sentinel through MOVE. Only the
	// carry input may read it, and the synthetic exit write must precede suspension.
	const exit = fn.instructions[exitIp];
	const boxed =
		exit?.opcode === "MOVE" && exit.src === register ? [register, exit.dst] : [register];
	const flow = nativeVirtualValueFlow(
		fn.instructions,
		finishIp,
		result,
		undefined,
		body.handlerTargets,
		body,
		new Map([[exitIp, boxed]]),
	);
	if (
		!flow.get(nodeIp)?.unmaterialized.has(register) ||
		!flow.get(exitIp)?.unmaterialized.has(register)
	)
		return false;
	for (const [ip, { unmaterialized, expired }] of flow) {
		const instruction = fn.instructions[ip]!;
		const exposed = (alias: number) => alias !== register || ip !== exitIp;
		if (
			body.reads[ip]!.some(
				(alias) =>
					expired.has(alias) ||
					(unmaterialized.has(alias) &&
						exposed(alias) &&
						instruction.opcode !== "MOVE" &&
						!(ip === nodeIp && alias === register)),
			) ||
			(instruction.opcode === "AWAIT" &&
				[...unmaterialized].some(
					(alias) => exposed(alias) && registerLiveAt(fn, body, ip + 1, alias),
				))
		)
			return false;
	}
	return true;
}

export function vmBigIntWrapCarryIsValid(
	fn: BytecodeFunction,
	region: Pick<
		VmNumericFusionRegion,
		"pairs" | "bigIntWrapLeaves" | "carried" | "representation"
	>,
	reps: ReadonlyArray<VmRegisterRepresentation>,
): boolean {
	const carry = region.carried;
	if (carry === undefined) return true;
	const { nodeIp, position, register, width, signed, exitIp } = carry;
	const index = region.pairs.findIndex((pair) => pair.firstIp === nodeIp);
	const node = fn.instructions[nodeIp];
	const finishIp = region.pairs.at(-1)?.finishIp ?? -1;
	const finish = fn.instructions[finishIp];
	if (
		region.representation !== "bigint-wrap-u64" ||
		fn.isGenerator ||
		index < 0 ||
		node?.opcode !== "BINARY" ||
		node.left === node.right ||
		(position !== 0 && position !== 1) ||
		(position === 0 ? node.left : node.right) !== register ||
		(index > 0 && region.pairs[index - 1]!.firstUsePosition === position + 1) ||
		region.bigIntWrapLeaves?.some(
			(leaf) => leaf.nodeIp === nodeIp && leaf.position === position,
		) ||
		!Number.isInteger(width) ||
		width < 1 ||
		width > 64 ||
		typeof signed !== "boolean" ||
		finish?.opcode !== "CALL_KNOWN" ||
		finish.operation !== (signed ? "BigInt.asIntN" : "BigInt.asUintN") ||
		finish.construct ||
		finish.argumentMode !== undefined ||
		finish.arguments.length !== 2 ||
		reps[register] !== "boxed" ||
		reps[finish.dst] !== "boxed" ||
		(exitIp !== undefined &&
			(!Number.isInteger(exitIp) ||
				exitIp <= 0 ||
				exitIp >= fn.instructions.length ||
				region.pairs.some(
					(pair) => pair.firstIp === exitIp || pair.finishIp === exitIp,
				) ||
				!fn.instructions.some(
					(op) =>
						(op.opcode === "JUMP" || op.opcode === "JUMP_IF") && op.targetIp === exitIp,
				)))
	)
		return false;
	const operand = decodeVmValueOperand(finish.arguments[0]!);
	if (
		operand.kind !== "register" &&
		(operand.kind !== "number" || operand.value !== width)
	)
		return false;
	if (operand.kind === "number" && !fn.isAsync) return true;
	const body = analyzeNativeBodyFacts(fn);
	if (fn.isAsync && !vmAsyncBigIntWrapCarryIsValid(fn, body, finishIp, finish.dst, carry))
		return false;
	if (operand.kind === "number") return true;
	return fn.instructions.some(
		(op, ip) =>
			(op.opcode === "CREATE_NUMBER" || op.opcode === "CREATE_F64") &&
			op.dst === operand.register &&
			op.value === width &&
			nativeVirtualValueFlow(
				fn.instructions,
				ip,
				op.dst,
				undefined,
				body.handlerTargets,
				body,
			)
				.get(finishIp)
				?.must.has(op.dst) === true,
	);
}

export function vmBigIntWrapLeavesAreValid(
	fn: BytecodeFunction,
	pairs: VmNumericFusionRegion["pairs"],
	leaves: ReadonlyArray<VmBigIntWrapLeaf>,
	bigintConstants: ReadonlyArray<bigint>,
): boolean {
	if (leaves.length === 0) return true;
	const body = analyzeNativeBodyFacts(fn);
	const linear = nativeBodyLinearFlow(fn, body);
	const nodes = new Map(pairs.map((pair, index) => [pair.firstIp, index]));
	const positions = new Set<number>();
	const flows = new Map<number, ReturnType<typeof nativeVirtualValueFlow>>();
	for (const { kind, nodeIp, position, definitionIp, ...payload } of leaves) {
		const index = nodes.get(nodeIp);
		const node = fn.instructions[nodeIp];
		const definition = fn.instructions[definitionIp];
		const slot = nodeIp * 2 + position;
		if (
			index === undefined ||
			node?.opcode !== "BINARY" ||
			(position !== 0 && position !== 1) ||
			positions.has(slot) ||
			(index > 0 && pairs[index - 1]!.firstUsePosition === position + 1) ||
			(definition?.opcode !== "CREATE_BIGINT" && definition?.opcode !== "CALL_KNOWN")
		)
			return false;
		positions.add(slot);
		const register = position === 0 ? node.left : node.right;
		if (definition.dst !== register) return false;
		if (kind === "constant") {
			if (definition.opcode !== "CREATE_BIGINT" || !("bits" in payload)) return false;
			const value = bigintConstants[definition.bigintIndex];
			if (value === undefined || BigInt.asUintN(64, value) !== payload.bits) return false;
		} else {
			if (
				kind !== "number-source" ||
				definition.opcode !== "CALL_KNOWN" ||
				definition.operation !== "BigInt" ||
				definition.construct ||
				definition.argumentMode !== undefined ||
				definition.arguments.length !== 1 ||
				definitionIp >= nodeIp ||
				node.left === node.right
			)
				return false;
			// A temporary must be initialized on every entry to its consumer, including resumes.
			for (let ip = definitionIp; ip < nodeIp; ip++)
				if (linear.next(ip) !== ip + 1) return false;
		}
		let flow = flows.get(definitionIp);
		if (flow === undefined) {
			flow = nativeVirtualValueFlow(
				fn.instructions,
				definitionIp,
				register,
				undefined,
				body.handlerTargets,
				body,
			);
			flows.set(definitionIp, flow);
		}
		if (!flow.get(nodeIp)?.must.has(register)) return false;
		if (kind === "number-source") {
			for (const [ip, aliases] of flow)
				if (ip !== nodeIp && body.reads[ip]!.some((read) => aliases.may.has(read)))
					return false;
		}
	}
	return true;
}

export type VmIndexedLengthLoopRegion = VmRegionEnvelope<
	"indexed-length-loop",
	"live-indexed-length-loops",
	"none"
> & {
	readonly runtimeGuard: "array-or-numeric-typed-array";
	readonly sites: ReadonlyArray<{
		readonly loadIp: number;
		readonly comparisonIp: number;
		readonly lengthPosition: 1 | 2;
		readonly reverseInduction?: {
			readonly coercionIp: number;
			readonly updateIp: number;
		};
		readonly elements: ReadonlyArray<{
			readonly ip: number;
			readonly kind: "load" | "store";
			readonly arrayIndexIsUint32: boolean;
			readonly indexIp?: number;
		}>;
	}>;
};

export type VmRegion =
	| VmIndexedLengthLoopRegion
	| VmArrayValuesIteratorCursorRegion
	| VmBuiltinCollectionCallChainRegion
	| VmIteratorEntryPairVirtualizationRegion
	| VmIteratorResultVirtualizationRegion
	| VmMapIteratorCursorRegion
	| VmRegExpExecProjectionRegion
	| VmRegExpIteratorProjectionRegion
	| VmStringSpanRegion
	| VmNumericFusionRegion
	| VmStackObjectPlanRegion
	| VmStringMethodChainRegion
	| VmStringIteratorCursorRegion
	| VmStringSplitProjectionRegion
	| VmStringSplitCursorRegion
	| VmSetIteratorCursorRegion
	| VmTypedArrayIteratorCursorRegion;

/** Native storage selected by Core; string retains a boxed word with a known String kind. */
export type VmRegisterRepresentation =
	| "boxed"
	| "int32"
	| "number"
	| "boolean"
	| "string";

export interface VmGuardedBuiltinCall {
	readonly operation: VmGuardedBuiltinOperation;
	/** The shared semantic facts and fallback contract for this specialization. */
	readonly guard: VmGuardPlan;
}

export function vmCallProvesBuiltin(
	plan: Extract<NativeInstructionPlan, { kind: "call" }> | undefined,
	operation: VmGuardedBuiltinOperation,
	requirements?: {
		readonly lowering: string;
		readonly result: string;
		readonly effects: ReadonlyArray<EffectKind>;
	},
): boolean {
	if (plan?.guardedBuiltinCall?.operation !== operation) return false;
	if (requirements === undefined) return true;
	const descriptor = builtinOperationDescriptor(operation);
	return (
		descriptor !== undefined &&
		descriptor.lowerings.includes(requirements.lowering) &&
		descriptor.result === requirements.result &&
		descriptor.effects.join("\0") === requirements.effects.join("\0")
	);
}

/**
 * Whether a String method chain may claim a call. `charCodeAt` sites carry the chain's
 * own builtin proof; any other site keeps its guess, which names the method or an Array
 * search whose call also serves a String receiver.
 */
export function vmStringMethodChainAdmitsCall(
	plan: Extract<NativeInstructionPlan, { kind: "call" }> | undefined,
	operation: CoreStringMethodChainOperation,
): boolean {
	if (operation === "String.prototype.charCodeAt")
		return vmCallProvesBuiltin(plan, operation, {
			lowering: "guarded-primitive-string",
			result: "number",
			effects: ["coerce", "throw"],
		});
	const search: VmGuardedBuiltinOperation | undefined =
		CORE_STRING_METHOD_CHAIN_ARRAY_SEARCHES[
			operation as keyof typeof CORE_STRING_METHOD_CHAIN_ARRAY_SEARCHES
		];
	return (
		vmCallProvesBuiltin(plan, operation) ||
		(search !== undefined && vmCallProvesBuiltin(plan, search))
	);
}

/** Compiler-owned information that must never reach the runtime image. */
export interface ProgramImage {
	readonly runtime: RuntimeImage;
	readonly native: NativePlan;
	readonly profiling?: { readonly sites: ReadonlyArray<ProfileSite> };
	/** What later images of a relocatable program compile against; never serialized. */
	readonly moduleInterfaces?: ReadonlyArray<CoreModuleInterface>;
	readonly diagnostics: {
		sourceCallSites?: ReadonlyArray<SourceCallSite>;
		profileFunctions?: ReadonlyArray<SourceFunctionOrigin | undefined>;
		profileRemarks?: Array<CompilerRemark>;
		factFlow?: CompilerFactFlowReport;
	};
}

export interface NativePlan {
	/** Runtime-backed proof contracts consumed only while rendering native code. */
	readonly semanticProtectors: ReadonlyArray<VmSemanticProtectorFact>;
	readonly functions: ReadonlyArray<NativeFunctionPlan>;
	readonly builtinMemberNames?: ReadonlyArray<string>;
	readonly hostExportSelections?: ReadonlyArray<HostExportSelection>;
	/** Layouts admitted into per-VM cells; `class-layout` instruction plans name them by ordinal. */
	readonly classLayouts?: ReadonlyArray<CoreTargetClassLayout>;
}

export type VmRegionActionRole =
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
	| "access"
	| "allocate"
	| "call"
	| "capture"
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
	| "charCodeAtProperty"
	| "close"
	| "caseLength"
	| "caseLowerCall"
	| "caseLowerProperty"
	| "caseUpperCall"
	| "caseUpperProperty"
	| "compare"
	| "coerce"
	| "equal"
	| "element"
	| "finish"
	| "inherited"
	| "innerClose"
	| "innerInitialize"
	| "innerStep"
	| "initialize"
	| "length"
	| "load"
	| "materialize"
	| "number"
	| "parseInt"
	| "parseFloat"
	| "isFinite"
	| "isNaN"
	| "outerStep"
	| "property"
	| "range"
	| "source"
	| "start"
	| "step"
	| "trimCall"
	| "trimProperty"
	| "update";

export interface VmRegionAction {
	readonly ip: number;
	readonly regionIndex: number;
	readonly role: VmRegionActionRole;
	readonly primaryIndex?: number;
	readonly secondaryIndex?: number;
}

export function vmRegionActions(
	regions: ReadonlyArray<VmRegion>,
): ReadonlyArray<VmRegionAction> {
	const actions: Array<VmRegionAction> = [];
	const add = (
		regionIndex: number,
		ip: number,
		role: VmRegionActionRole,
		primaryIndex?: number,
		secondaryIndex?: number,
	): void => {
		actions.push({
			ip,
			regionIndex,
			role,
			...(primaryIndex === undefined ? {} : { primaryIndex }),
			...(secondaryIndex === undefined ? {} : { secondaryIndex }),
		});
	};
	for (const [regionIndex, region] of regions.entries()) {
		switch (region.kind) {
			case "indexed-length-loop":
				for (const [siteIndex, site] of region.sites.entries()) {
					add(regionIndex, site.loadIp, "load", siteIndex);
					add(regionIndex, site.comparisonIp, "compare", siteIndex);
					if (site.reverseInduction !== undefined) {
						add(regionIndex, site.reverseInduction.coercionIp, "coerce", siteIndex);
						add(regionIndex, site.reverseInduction.updateIp, "update", siteIndex);
					}
					for (const [elementIndex, element] of site.elements.entries()) {
						add(regionIndex, element.ip, "element", siteIndex, elementIndex);
					}
				}
				break;
			case "array-values-iterator-cursor":
			case "string-iterator-cursor":
			case "typed-array-iterator-cursor":
			case "map-iterator-cursor":
			case "set-iterator-cursor":
				add(regionIndex, region.initializeIp, "initialize");
				for (const [stepIndex, stepIp] of region.stepIps.entries()) {
					add(regionIndex, stepIp, "step", stepIndex);
				}
				if (
					region.kind === "array-values-iterator-cursor" ||
					region.kind === "map-iterator-cursor" ||
					region.kind === "set-iterator-cursor"
				) {
					for (const [closeIndex, closeIp] of region.closeIps.entries()) {
						add(regionIndex, closeIp, "close", closeIndex);
					}
				}
				break;
			case "iterator-result-virtualization":
				for (const [stepIndex, stepIp] of region.stepIps.entries()) {
					add(regionIndex, stepIp, "step", stepIndex);
				}
				break;
			case "iterator-entry-pair-virtualization":
				add(regionIndex, region.outerStepIp, "outerStep");
				add(regionIndex, region.innerInitializeIp, "innerInitialize");
				for (const [stepIndex, stepIp] of region.innerStepIps.entries()) {
					add(regionIndex, stepIp, "innerStep", stepIndex);
				}
				for (const [closeIndex, closeIp] of region.innerCloseIps.entries()) {
					add(regionIndex, closeIp, "innerClose", closeIndex);
				}
				break;
			case "numeric-fusion":
				for (const [pairIndex, pair] of region.pairs.entries()) {
					add(regionIndex, pair.firstIp, "start", pairIndex);
					add(regionIndex, pair.finishIp, "finish", pairIndex);
				}
				for (const [index, leaf] of (region.bigIntWrapLeaves ?? []).entries())
					if (leaf.kind === "number-source")
						add(regionIndex, leaf.definitionIp, "source", index);
				if (region.carried?.exitIp !== undefined)
					add(regionIndex, region.carried.exitIp, "materialize");
				break;
			case "stack-object-plan":
				for (const [siteIndex, site] of region.sites.entries()) {
					add(regionIndex, site.allocationIp, "allocate", siteIndex);
					for (const [accessIndex, access] of site.accesses.entries()) {
						add(regionIndex, access.ip, "access", siteIndex, accessIndex);
					}
					if (site.inheritedAccessIp !== undefined) {
						add(regionIndex, site.inheritedAccessIp, "inherited", siteIndex);
					}
					for (const [
						materializationIndex,
						materialization,
					] of site.materializations.entries()) {
						add(
							regionIndex,
							materialization.ip,
							"materialize",
							siteIndex,
							materializationIndex,
						);
					}
				}
				break;
			case "string-method-chain":
			case "builtin-collection-call-chain":
				add(regionIndex, region.propertyIp, "property");
				add(regionIndex, region.callIp, "call");
				break;
			case "string-span":
				if (region.propertyPlacement === "call-fallback")
					add(regionIndex, region.propertyIp, "property");
				add(regionIndex, region.callIp, "range");
				for (const [index, consumer] of region.consumers.entries())
					add(regionIndex, consumer.ip, consumer.kind, index);
				break;
			case "string-split-projection":
				if (region.propertyPlacement === "call-fallback") {
					add(regionIndex, region.propertyIp, "property");
				}
				add(regionIndex, region.callIp, "call");
				for (const [loadIndex, load] of region.loads.entries()) {
					add(regionIndex, load.ip, load.kind, loadIndex);
				}
				break;
			case "string-split-cursor":
				if (region.propertyPlacement === "call-fallback") {
					add(regionIndex, region.propertyIp, "property");
				}
				add(regionIndex, region.anchors[0]!, "call");
				add(regionIndex, region.anchors[2]!, "length");
				add(regionIndex, region.elementIp, "element");
				add(regionIndex, region.trimPropertyIp, "trimProperty");
				add(regionIndex, region.trimCallIp, "trimCall");
				break;
			case "regexp-exec-projection":
				if (region.propertyPlacement === "call-fallback") {
					add(regionIndex, region.propertyIp, "property");
				}
				add(regionIndex, region.callIp, "call");
				for (const [loadIndex, load] of region.loads.entries()) {
					add(regionIndex, load.ip, "capture", loadIndex);
					if (load.consumer?.kind === "length") {
						add(regionIndex, load.consumer.propertyIp, "length", loadIndex);
					} else if (load.consumer?.kind === "charCodeAtZero") {
						add(regionIndex, load.consumer.propertyIp, "charCodeAtProperty", loadIndex);
						add(regionIndex, load.consumer.callIp, "charCodeAtCall", loadIndex);
					} else if (load.consumer?.kind === "number") {
						add(regionIndex, load.consumer.callIp, "number", loadIndex);
					} else if (load.consumer?.kind === "asciiCaseLength") {
						add(
							regionIndex,
							load.consumer.upperPropertyIp,
							"caseUpperProperty",
							loadIndex,
						);
						add(regionIndex, load.consumer.upperCallIp, "caseUpperCall", loadIndex);
						add(
							regionIndex,
							load.consumer.lowerPropertyIp,
							"caseLowerProperty",
							loadIndex,
						);
						add(regionIndex, load.consumer.lowerCallIp, "caseLowerCall", loadIndex);
						add(regionIndex, load.consumer.lengthPropertyIp, "caseLength", loadIndex);
					}
				}
				break;
			case "regexp-iterator-projection":
				add(regionIndex, region.stepIp, "step");
				for (const [loadIndex, load] of region.loads.entries()) {
					add(regionIndex, load.ip, "capture", loadIndex);
					add(regionIndex, load.numberCallIp, "number", loadIndex);
				}
				break;
			default: {
				const unreachable: never = region;
				throw new Error(`Unknown VM region ${(unreachable as VmRegion).kind}`);
			}
		}
	}
	actions.sort(
		(left, right) =>
			left.ip - right.ip ||
			left.regionIndex - right.regionIndex ||
			left.role.localeCompare(right.role) ||
			(left.primaryIndex ?? -1) - (right.primaryIndex ?? -1) ||
			(left.secondaryIndex ?? -1) - (right.secondaryIndex ?? -1),
	);
	return actions;
}

export function vmRegionActionsAreCurrent(
	regions: ReadonlyArray<VmRegion>,
	actions: ReadonlyArray<VmRegionAction>,
): boolean {
	const expected = vmRegionActions(regions);
	return (
		actions.length === expected.length &&
		actions.every(
			(action, index) =>
				action.ip === expected[index]?.ip &&
				action.regionIndex === expected[index]?.regionIndex &&
				action.role === expected[index]?.role &&
				action.primaryIndex === expected[index]?.primaryIndex &&
				action.secondaryIndex === expected[index]?.secondaryIndex,
		)
	);
}

export interface NativeEdgeEffects {
	readonly allocation: boolean;
	readonly collection: boolean;
	readonly reentry: boolean;
	readonly throwing: boolean;
	readonly invalidation: boolean;
}

/** The static cache probe only reads admitted storage; a miss may invoke arbitrary JS. */
export const nativeStaticPropertyEffects: Readonly<{
	probe: NativeEdgeEffects;
	miss: NativeEdgeEffects;
}> = Object.freeze({
	probe: Object.freeze({
		allocation: false,
		collection: false,
		reentry: false,
		throwing: false,
		invalidation: false,
	}),
	miss: Object.freeze({
		allocation: true,
		collection: true,
		reentry: true,
		throwing: true,
		invalidation: true,
	}),
});

/** A cached store may grow slot storage and invalidate assumptions without collecting. */
export const nativeStaticPropertyStoreEffects: Readonly<{
	hit: NativeEdgeEffects;
	miss: NativeEdgeEffects;
}> = Object.freeze({
	hit: Object.freeze({
		allocation: true,
		collection: false,
		reentry: false,
		throwing: false,
		invalidation: true,
	}),
	miss: nativeStaticPropertyEffects.miss,
});

const NATIVE_ALLOCATION_EFFECTS: NativeEdgeEffects = Object.freeze({
	allocation: true,
	collection: false,
	reentry: false,
	throwing: false,
	invalidation: false,
});

const NATIVE_FALLIBLE_ALLOCATION_EFFECTS: NativeEdgeEffects = Object.freeze({
	...NATIVE_ALLOCATION_EFFECTS,
	throwing: true,
});

const NATIVE_BUFFER_WRITE_EFFECTS: NativeEdgeEffects = Object.freeze({
	...nativeStaticPropertyEffects.probe,
	invalidation: true,
});

/** Includes admission and the inline hit; the ordinary CALL miss keeps its own effects. */
export function nativeGuardedBuiltinEffects(
	operation: VmGuardedBuiltinOperation,
): NativeEdgeEffects | undefined {
	if (
		operation === "Array.prototype.at" ||
		operation === "String.prototype.charCodeAt" ||
		operation === "Object.is"
	)
		return nativeStaticPropertyEffects.probe;
	const descriptor = builtinOperationDescriptor(operation);
	if (
		descriptor?.lowerings.includes("guarded-number-predicate") ||
		descriptor?.lowerings.includes("guarded-boolean")
	)
		return operation === "Boolean.prototype.toString"
			? NATIVE_ALLOCATION_EFFECTS
			: nativeStaticPropertyEffects.probe;
	if (descriptor?.lowerings.includes("guarded-data-view-access"))
		return descriptor.key.startsWith("set")
			? NATIVE_BUFFER_WRITE_EFFECTS
			: nativeStaticPropertyEffects.probe;
	if (descriptor?.lowerings.includes("guarded-buffer-number-access"))
		return descriptor.key.startsWith("write")
			? NATIVE_BUFFER_WRITE_EFFECTS
			: nativeStaticPropertyEffects.probe;
	return undefined;
}

/** Allocation requests a later poll; these creation helpers never collect or reenter. */
export function nativeInstructionEffects(
	instruction: BytecodeInstruction,
	facts?: InstructionFacts,
): NativeEdgeEffects {
	const mask = facts?.effectMask;
	// Call and allocation helpers have runtime obligations beyond their semantic effects.
	if (
		mask !== undefined &&
		(instruction.opcode === "UNARY" ||
			instruction.opcode === "BINARY" ||
			instruction.opcode === "LOAD_PRIMORDIAL" ||
			instruction.opcode === "STORE_PROPERTY_STATIC" ||
			instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT")
	) {
		return {
			allocation: (mask & INSTRUCTION_MAY_GC) !== 0,
			collection: (mask & INSTRUCTION_MAY_GC) !== 0,
			reentry: (mask & (INSTRUCTION_CALLS_USER_CODE | INSTRUCTION_MAY_SUSPEND)) !== 0,
			throwing: (mask & INSTRUCTION_MAY_THROW) !== 0,
			invalidation:
				(mask & INSTRUCTION_CALLS_USER_CODE) !== 0 ||
				((mask >>> EFFECT_DOMAINS.length) & ((1 << EFFECT_DOMAINS.length) - 1)) !== 0,
		};
	}
	switch (instruction.opcode) {
		case "QUERY_STATIC_DATA":
			// Long queries retain the helper's internal poll and its completion check.
			return mask === undefined
				? nativeStaticPropertyEffects.miss
				: {
						...nativeStaticPropertyEffects.miss,
						allocation: (mask & INSTRUCTION_MAY_GC) !== 0,
						collection: (mask & INSTRUCTION_MAY_GC) !== 0,
						throwing: (mask & (INSTRUCTION_MAY_THROW | INSTRUCTION_MAY_GC)) !== 0,
						reentry:
							(mask & (INSTRUCTION_CALLS_USER_CODE | INSTRUCTION_MAY_SUSPEND)) !== 0,
						invalidation:
							(mask & INSTRUCTION_CALLS_USER_CODE) !== 0 ||
							((mask >>> EFFECT_DOMAINS.length) & ((1 << EFFECT_DOMAINS.length) - 1)) !==
								0,
					};
		case "CALL_KNOWN":
			return !instruction.construct &&
				instruction.argumentMode === undefined &&
				scalarBuiltinInvocationEffects(instruction.operation) !== undefined
				? nativeStaticPropertyEffects.probe
				: nativeStaticPropertyEffects.miss;
		case "CHECKED_INT32_ADD":
		case "PROBE_READ":
		case "GUARD_FUNCTION_INDEX":
		case "GUARD_CLOSURE_ENVIRONMENT":
		case "READ_SERVICE_EPOCH":
		case "GUARD_SERVICE_EPOCH":
		case "TYPEOF_COMPARE":
		case "MATH_UNARY_NUMBER":
		case "MATH_BINARY_NUMBER":
			return nativeStaticPropertyEffects.probe;
		case "MOVE":
		case "LOAD_CALLEE":
		case "LOAD_ARGUMENT":
		case "LOAD_DYNAMIC_ARGUMENT":
		case "LOAD_ARGUMENT_COUNT":
		case "CREATE_UNDEFINED":
		case "CREATE_NULL":
		case "CREATE_EMPTY":
		case "CREATE_BOOLEAN":
		case "CREATE_NUMBER":
		case "CREATE_F64":
		case "CREATE_STRING":
		case "CREATE_BIGINT":
			return nativeStaticPropertyEffects.probe;
		case "CREATE_OBJECT":
		case "CREATE_OBJECT_SHAPED":
			return NATIVE_FALLIBLE_ALLOCATION_EFFECTS;
		case "CREATE_ARRAY":
			return NATIVE_ALLOCATION_EFFECTS;
		case "STORE_PROPERTY_STATIC":
			return nativeStaticPropertyStoreEffects.miss;
		default:
			return nativeStaticPropertyEffects.miss;
	}
}

function propertyCacheMeaning(
	instruction: Extract<BytecodeInstruction, { icIndex: number }>,
): string {
	switch (instruction.opcode) {
		case "LOAD_SUPER_PROPERTY":
		case "LOAD_PROPERTY":
		case "STORE_PROPERTY":
			return instruction.opcode;
		case "GUARD_BASE_CONSTRUCTOR_LAYOUT":
			return JSON.stringify([
				instruction.opcode,
				instruction.functionIndex,
				instruction.keyStringIndices,
				instruction.methodStringIndex,
				instruction.methodFunctionIndex,
			]);
		case "LOAD_PROPERTY_STATIC_SHAPE_CASE":
			return JSON.stringify([
				instruction.opcode,
				instruction.stringIndex,
				instruction.slots,
			]);
		case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT":
		case "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT":
			return JSON.stringify([
				instruction.opcode,
				instruction.stringIndex,
				instruction.candidates.map(({ shapeFunctionIndex, shapeCacheIndex, slot }) => [
					shapeFunctionIndex,
					shapeCacheIndex,
					slot,
				]),
			]);
		default:
			return JSON.stringify([instruction.opcode, instruction.stringIndex]);
	}
}

export function validateNativeBodyAbis(
	runtime: ReadonlyArray<BytecodeFunction>,
	bodies: ReadonlyArray<BytecodeFunction>,
): void {
	if (runtime.length !== bodies.length) throw new RangeError("Invalid native body table");
	for (const [index, body] of bodies.entries()) {
		const vm = runtime[index]!;
		if (
			(vm.closureCaptureOwners === undefined) !==
				(body.closureCaptureOwners === undefined) ||
			vm.closureCaptureOwners?.length !== body.closureCaptureOwners?.length ||
			vm.closureCaptureOwners?.some(
				(owner, index) => owner !== body.closureCaptureOwners?.[index],
			)
		)
			throw new RangeError("Native body has invalid closure capture owners ABI");
		if (
			(vm.closureCaptureValues === undefined) !==
				(body.closureCaptureValues === undefined) ||
			vm.closureCaptureValues?.length !== body.closureCaptureValues?.length ||
			vm.closureCaptureValues?.some((value, index) => {
				const other = body.closureCaptureValues?.[index];
				return (
					value.ownerFunctionIndex !== other?.ownerFunctionIndex ||
					value.capturedIndex !== other?.capturedIndex
				);
			})
		)
			throw new RangeError("Native body has invalid closure capture values ABI");
		validateVmPropertyCacheLayout(vm);
		validateVmPropertyCacheLayout(body);
		const meanings = new Map(
			vm.instructions
				.filter(vmInstructionUsesPropertyCache)
				.map((op) => [op.icIndex, propertyCacheMeaning(op)]),
		);
		for (const instruction of body.instructions) {
			if (!vmInstructionUsesPropertyCache(instruction)) continue;
			const meaning = meanings.get(instruction.icIndex);
			if (meaning !== undefined && meaning !== propertyCacheMeaning(instruction))
				throw new RangeError("Native body has incompatible property cache identities");
		}
		for (const key of [
			"nameStringIndex",
			"isGenerator",
			"isAsync",
			"parameterCount",
			"length",
			"capturedCount",
			"strict",
			"isClassConstructor",
			"isDerivedConstructor",
			"constructorSlotReserve",
			"hasPrototype",
			"needsArguments",
			"mappedArguments",
			"argumentSnapshotCount",
			"literalShapeCount",
			"propertyIcCount",
			"fileIndex",
		] as const) {
			if (vm[key] !== body[key])
				throw new RangeError(`Native body has an incompatible ${key}`);
		}
		if (
			vm.mappedArgumentSlots.length !== body.mappedArgumentSlots.length ||
			vm.mappedArgumentSlots.some(
				(slot, index) => slot !== body.mappedArgumentSlots[index],
			)
		)
			throw new RangeError("Native body has incompatible argument aliases");
	}
}

/** Edge copies may give the induction update and next header parameter distinct native locals. */
export function nativeLoopUpdateTransportsValue(
	fn: BytecodeFunction,
	incrementIp: number,
	backedgeIp: number,
	headerIp: number,
	index: number,
): boolean {
	const increment = fn.instructions[incrementIp];
	if (
		increment?.opcode !== "UNARY" ||
		!["increment", "decrement"].includes(increment.operator)
	)
		return false;
	const aliases = new Set([increment.dst]);
	const visited = new Set<number>();
	let crossedBackedge = false;
	let ip = incrementIp + 1;
	while (ip !== headerIp) {
		if (visited.has(ip)) return false;
		visited.add(ip);
		const op = fn.instructions[ip];
		if (ip === backedgeIp) crossedBackedge = true;
		if (op?.opcode === "MOVE") {
			if (aliases.has(op.src)) aliases.add(op.dst);
			else aliases.delete(op.dst);
			ip++;
		} else if (op?.opcode === "THROW_IF_TDZ" && aliases.has(op.src)) {
			// A successful increment/decrement cannot produce the uninitialized sentinel.
			ip++;
		} else if (op?.opcode === "JUMP") ip = op.targetIp;
		else return false;
	}
	return (backedgeIp < 0 || crossedBackedge) && aliases.has(index);
}

/** Ordinary edge copies can separate a lowered branch target from its certified Core successor. */
export function targetCopyEdgeReaches(
	fn: BytecodeFunction,
	startIp: number,
	endIp: number,
): boolean {
	if (
		!Number.isInteger(startIp) ||
		!Number.isInteger(endIp) ||
		startIp < 0 ||
		endIp < 0 ||
		endIp > fn.instructions.length
	)
		return false;
	const visited = new Set<number>();
	let ip = startIp;
	while (ip !== endIp) {
		if (visited.has(ip)) return false;
		visited.add(ip);
		const op = fn.instructions[ip];
		if (op?.opcode === "MOVE") ip++;
		else if (op?.opcode === "JUMP") ip = op.targetIp;
		else return false;
	}
	return true;
}

export function validateNativeInstructionFacts(
	fn: BytecodeFunction,
	facts: NativeFunctionPlan["facts"],
	plans: NativeFunctionPlan["instructions"],
): void {
	if (facts !== undefined && facts.length !== fn.instructions.length)
		throw new RangeError("Invalid native instruction facts count");
	for (const [ip, fact] of facts?.entries() ?? []) {
		if (fact === undefined) continue;
		if (!instructionFactsAreValid(fact))
			throw new RangeError("Invalid native instruction facts");
		if (
			fact.registers?.some(
				(register) =>
					!Number.isInteger(register) || register < -1 || register >= fn.registerCount,
			)
		)
			throw new RangeError("Invalid native fact register");
		if (fact.registers === undefined && fact.inputKindMasks !== undefined) {
			const op = fn.instructions[ip]!;
			const count =
				op.opcode === "UNARY"
					? 1
					: op.opcode === "BINARY"
						? 2
						: op.opcode === "CALL_KNOWN"
							? op.arguments.length + 1
							: -1;
			if (fact.inputKindMasks.length !== count)
				throw new RangeError("Invalid native input kind count");
		}
	}
	for (const [ip, plan] of plans.entries()) {
		if (plan?.kind !== "return-completion") continue;
		const op = fn.instructions[ip];
		const immediatePrimitive =
			op?.opcode === "RETURN" &&
			op.value < 0 &&
			decodeVmValueOperand(op.value).kind !== "register";
		const expected =
			op?.opcode !== "RETURN"
				? undefined
				: immediatePrimitive && !fn.isDerivedConstructor
					? "primitive"
					: nativeReturnCompletionKind(
							instructionInputKind(facts?.[ip], op.value),
							fn.isDerivedConstructor,
						);
		if (expected === undefined || plan.result !== expected)
			throw new RangeError("Invalid native return completion proof");
	}
}

function nativeReturnCompletionKind(
	mask: number | undefined,
	derived: boolean,
): "object" | "primitive" | undefined {
	if (mask === COMPILER_VALUE_KIND_OBJECT) return "object";
	return !derived &&
		mask !== undefined &&
		mask !== 0 &&
		(mask & COMPILER_VALUE_KIND_OBJECT) === 0
		? "primitive"
		: undefined;
}

export interface NativeFunctionPlan {
	readonly storage?: NativeStoragePlan;
	readonly body: BytecodeFunction;
	readonly storageValues?: ReadonlyArray<number>;
	readonly specializedOnly?: true;
	readonly runOnce?: true;
	readonly commonJsInitializer?: true;
	/** The closed program never calls this function. */
	readonly unreachable?: true;
	readonly functionIndex: number;
	readonly mode: "direct" | "resumable";
	readonly registerRepresentations: ReadonlyArray<VmRegisterRepresentation>;
	/** Native-only ordinary-call siblings selected by closed-world call facts. */
	readonly directEntries: ReadonlyArray<NativeDirectEntryPlan>;
	readonly literalSwitches?: ReadonlyArray<
		{
			readonly instructionIp: number;
			readonly endIp: number;
			readonly selector: number;
			readonly defaultIp: number;
		} & (
			| {
					readonly kind: "number";
					readonly cases: ReadonlyArray<{
						readonly value: number;
						readonly targetIp: number;
					}>;
			  }
			| {
					readonly kind: "string";
					readonly cases: ReadonlyArray<{
						readonly stringIndex: number;
						readonly targetIp: number;
					}>;
			  }
		)
	>;
	readonly fieldCalls?: ReadonlyArray<{
		readonly allocationIp: number;
		readonly callIp: number;
		readonly valueRepresentations: ReadonlyArray<VmRegisterRepresentation>;
		readonly entries: ReadonlyArray<{
			readonly functionIndex: number;
			readonly entryId: number;
		}>;
	}>;
	/** Calls whose direct entry returns a record's fields; the loads are the result's only reads. */
	readonly recordCalls?: ReadonlyArray<NativeRecordCall>;
	/** Object literals kept in caller storage because calls hand them to record parameters. */
	readonly recordObjects?: ReadonlyArray<NativeRecordObject>;
	/** In a forwarding record entry's contract, the calls that write to its own caller's storage. */
	readonly recordForwardIps?: ReadonlyArray<number>;
	/** In a record parameter entry's contract, the instructions that use that parameter. */
	readonly recordParameterIps?: ReadonlyArray<number>;
	readonly gc: {
		readonly safepoints: ReadonlyArray<
			ExecutionSafepointRoots & {
				readonly kind: "operation" | "loop-backedge" | "conservative";
				readonly instructionIp: number;
			}
		>;
	};
	/** One native-only decision per bytecode IP; absent entries mean generic lowering. */
	readonly instructions: ReadonlyArray<NativeInstructionPlan | undefined>;
	readonly facts?: ReadonlyArray<InstructionFacts | undefined>;
	readonly specializations: ReadonlyArray<VmRegion>;
	readonly regionActions: ReadonlyArray<VmRegionAction>;
	readonly compilerSiteIds?: ReadonlyArray<string | undefined>;
}

export interface NativeRecordFieldAccess {
	readonly instructionIp: number;
	readonly field: number;
}

/** Every use of a record kept in caller storage until an observer needs the object. */
export interface NativeRecordUses {
	readonly loads: ReadonlyArray<NativeRecordFieldAccess>;
	readonly stores: ReadonlyArray<NativeRecordFieldAccess>;
	readonly observerIps: ReadonlyArray<number>;
	/** Calls that hand the storage to a record parameter; a call without one observes. */
	readonly passes?: ReadonlyArray<NativeRecordPass>;
}

export interface NativeRecordPass {
	readonly callIp: number;
	readonly argument: number;
}

/** A record call keeps its result in caller storage. */
export interface NativeRecordCall extends NativeRecordUses {
	readonly callIp: number;
}

/** An object literal kept in caller storage; its keys are the record's fields. */
export interface NativeRecordObject extends NativeRecordUses {
	readonly storage: ReadonlyArray<CoreTargetRecordStorageField>;
	readonly allocationIp: number;
}

/** A parameter received as caller storage holding a record of these fields. */
export interface NativeRecordParameter extends NativeRecordUses {
	readonly storage: ReadonlyArray<CoreTargetRecordStorageField>;
	readonly index: number;
	readonly keys: ReadonlyArray<number>;
	readonly shapes?: ReadonlyArray<ReadonlyArray<number>>;
}

export interface NativeDirectEntryPlan {
	readonly storage?: NativeStoragePlan;
	readonly id: number;
	readonly callOverrides?: ReadonlyArray<{
		readonly instructionIp: number;
		readonly functionIndex: number;
		readonly entryId: number;
		readonly guarded?: true;
	}>;
	readonly parameterRepresentations: ReadonlyArray<VmRegisterRepresentation>;
	readonly resultRepresentation: VmRegisterRepresentation;
	readonly fieldParameters?: {
		readonly sources: ReadonlyArray<{ readonly parameter: number; readonly key: number }>;
		readonly representations: ReadonlyArray<VmRegisterRepresentation>;
		readonly loads: ReadonlyArray<{
			readonly instructionIp: number;
			readonly field: number;
		}>;
	};
	/** Every return hands these fields of a fresh record to the caller's storage. */
	readonly resultFields?: {
		readonly storage: ReadonlyArray<CoreTargetRecordStorageField>;
		readonly keys: ReadonlyArray<number>;
		readonly allocationIps: ReadonlyArray<number>;
		/**
		 * For literals that differ in keys, each allocation's keys as field indices in its
		 * own order. The entry then writes a shape index after the fields.
		 */
		readonly shapes?: ReadonlyArray<ReadonlyArray<number>>;
		/** Other returns hand back their value; a record return hands back the empty value. */
		readonly escapes?: true;
		/** Exact calls of literal record producers whose result is returned unchanged. */
		readonly forwards?: ReadonlyArray<{
			readonly callIp: number;
			readonly functionIndex: number;
		}>;
	};
	readonly recordParameters?: ReadonlyArray<NativeRecordParameter>;
	readonly argumentRepresentations?: ReadonlyArray<VmRegisterRepresentation>;
	/** The canonical entry runs this variant when the arguments have its representations. */
	readonly canonicalDispatch?: true;
	readonly instructionFacts?: ReadonlyArray<{
		readonly instructionIp: number;
		readonly masks: ReadonlyArray<number>;
		readonly results: ReadonlyArray<number>;
		readonly inputIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
		readonly resultIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
		readonly effectMask: number;
	}>;
	readonly constantBooleans?: ReadonlyArray<{
		readonly instructionIp: number;
		readonly value: boolean;
	}>;
	readonly registerRepresentations: ReadonlyArray<VmRegisterRepresentation>;
	readonly gc: NativeFunctionPlan["gc"];
}

export function validateNativeDirectEntry(
	fn: BytecodeFunction,
	entry: NativeDirectEntryPlan,
	functions?: ReadonlyArray<NativeFunctionPlan>,
): void {
	const seenCalls = new Set<number>();
	for (const call of entry.callOverrides ?? []) {
		const instruction = fn.instructions[call.instructionIp];
		if (
			seenCalls.has(call.instructionIp) ||
			instruction?.opcode !== "CALL" ||
			!Number.isSafeInteger(call.functionIndex) ||
			call.functionIndex < 0 ||
			!Number.isSafeInteger(call.entryId) ||
			call.entryId < 0 ||
			(call.guarded !== undefined && call.guarded !== true)
		)
			throw new RangeError("Native direct entry has an invalid call override");
		seenCalls.add(call.instructionIp);
		const target = functions?.[call.functionIndex]?.directEntries[call.entryId];
		if (
			functions !== undefined &&
			(target?.id !== call.entryId ||
				target.fieldParameters !== undefined ||
				target.recordParameters !== undefined ||
				(target.resultFields !== undefined &&
					(call.guarded === true ||
						!(entry.resultFields?.forwards ?? []).some(
							(forward) =>
								forward.callIp === call.instructionIp &&
								forward.functionIndex === call.functionIndex,
						))) ||
				(target.argumentRepresentations !== undefined &&
					target.argumentRepresentations.length !== instruction.argumentCount))
		)
			throw new RangeError("Native direct-entry call override names an incompatible ABI");
		if (
			target?.resultFields !== undefined &&
			(entry.resultFields === undefined ||
				!sameNativeRecordLayout(entry.resultFields, target.resultFields))
		)
			throw new RangeError("Native record forward has incompatible storage");
	}
	const seenInputs = new Set<number>();
	for (const {
		instructionIp,
		masks,
		results,
		inputIntegerRanges,
		resultIntegerRanges,
		effectMask,
	} of entry.instructionFacts ?? []) {
		if (
			!instructionFactsAreValid({
				inputKindMasks: masks,
				resultKindMasks: results,
				inputIntegerRanges,
				resultIntegerRanges,
				effectMask,
			}) ||
			seenInputs.has(instructionIp) ||
			!Number.isInteger(instructionIp) ||
			fn.instructions[instructionIp] === undefined ||
			![...masks, ...results].every((mask) =>
				compilerValueKindMaskIsValid(mask, { allowTop: true }),
			)
		)
			throw new RangeError("Invalid native instruction kinds");
		const op = fn.instructions[instructionIp];
		const count =
			op.opcode === "BINARY"
				? 2
				: op.opcode === "UNARY"
					? 1
					: op.opcode === "CALL_KNOWN"
						? op.arguments.length + 1
						: undefined;
		if (count !== undefined && masks.length !== count)
			throw new RangeError("Invalid native instruction kinds arity");
		seenInputs.add(instructionIp);
	}

	const fields = entry.fieldParameters;
	if (fields !== undefined) {
		if (
			(fn.parameterCount !== 1 && fn.parameterCount !== 2) ||
			entry.argumentRepresentations !== undefined ||
			fields.sources.length === 0 ||
			fields.sources.length > fn.parameterCount * 4 ||
			fields.sources.some(
				({ parameter, key }) =>
					!Number.isInteger(parameter) ||
					parameter < 0 ||
					parameter >= fn.parameterCount ||
					!Number.isInteger(key) ||
					key < 0,
			) ||
			fields.representations.length !== fields.sources.length ||
			fields.representations.some(
				(rep) => !["boxed", "number", "boolean", "string"].includes(rep),
			) ||
			new Set(fields.sources.map(({ parameter, key }) => `${parameter}:${key}`)).size !==
				fields.sources.length ||
			fields.loads.length === 0 ||
			fields.loads.length > 64
		)
			throw new RangeError("Invalid native entry fields");
		const seen = new Set<number>();
		for (const load of fields.loads) {
			const instruction = fn.instructions[load.instructionIp];
			if (
				seen.has(load.instructionIp) ||
				instruction?.opcode !== "LOAD_PROPERTY_STATIC" ||
				fields.sources[load.field]?.parameter !== instruction.object ||
				fields.sources[load.field]?.key !== instruction.stringIndex ||
				(entry.registerRepresentations[instruction.dst] !== "boxed" &&
					entry.registerRepresentations[instruction.dst] !==
						fields.representations[load.field])
			)
				throw new RangeError("Invalid native entry field load");
			seen.add(load.instructionIp);
		}
	}

	if (entry.resultFields !== undefined || entry.recordParameters !== undefined) {
		if (fields !== undefined || entry.argumentRepresentations !== undefined)
			throw new RangeError("Native record entry combines incompatible transports");
		if (entry.resultFields !== undefined)
			validateNativeRecordReturns(fn, entry.resultFields);
		validateNativeRecordParameters(fn, entry);
	}

	const representations = ["boxed", "int32", "number", "boolean", "string"];
	if (
		entry.argumentRepresentations !== undefined &&
		(entry.argumentRepresentations.length > 16 ||
			fn.mappedArguments ||
			entry.argumentRepresentations.some(
				(representation) => !representations.includes(representation),
			) ||
			entry.parameterRepresentations.some(
				(representation, parameter) =>
					representation !== (entry.argumentRepresentations![parameter] ?? "boxed"),
			))
	) {
		throw new RangeError("Native direct entry has an invalid argument signature");
	}
	for (const instruction of fn.instructions) {
		if (
			instruction.opcode === "LOAD_ARGUMENT_COUNT" &&
			entry.argumentRepresentations === undefined
		)
			throw new RangeError("Native direct entry loses argument count");
		if (
			(instruction.opcode === "LOAD_ARGUMENT" ||
				instruction.opcode === "LOAD_STATIC_ARGUMENT") &&
			(entry.argumentRepresentations?.[instruction.index] === undefined ||
				(instruction.opcode === "LOAD_STATIC_ARGUMENT" && instruction.direct < 0))
		)
			throw new RangeError("Native direct entry loses an argument snapshot");
		if (
			instruction.opcode === "CREATE_REST_ARGUMENTS" &&
			(entry.argumentRepresentations === undefined ||
				instruction.startIndex > entry.argumentRepresentations.length)
		)
			throw new RangeError("Native direct entry has an incomplete rest view");
		if (
			instruction.opcode === "CREATE_ARGUMENTS_OBJECT" ||
			instruction.opcode === "LOAD_DYNAMIC_ARGUMENT" ||
			instruction.opcode === "CALL_REST_ARGUMENTS" ||
			instruction.opcode === "CONSTRUCT_REST_ARGUMENTS" ||
			instruction.opcode === "CONSTRUCT_SUPER_FORWARD"
		)
			throw new RangeError("Native direct entry observes the general argument slice");
	}
	const seen = new Set<number>();
	for (const { instructionIp, value } of entry.constantBooleans ?? []) {
		const instruction = fn.instructions[instructionIp];
		if (
			seen.has(instructionIp) ||
			instruction?.opcode !== "BINARY" ||
			!["<", "<=", ">", ">=", "==", "!=", "===", "!=="].includes(instruction.operator) ||
			typeof value !== "boolean"
		)
			throw new RangeError("Native direct entry has an invalid constant comparison");
		seen.add(instructionIp);
	}
}

export function validateNativeLiteralSwitches(
	fn: BytecodeFunction,
	native: NativeFunctionPlan,
): void {
	if (native.literalSwitches === undefined) return;
	const jumpTargets = new Set<number>();
	for (const op of fn.instructions) {
		if (op.opcode === "JUMP" || op.opcode === "JUMP_IF") jumpTargets.add(op.targetIp);
	}
	let previousEnd = -1;
	for (const site of native.literalSwitches ?? []) {
		const fail = () => {
			throw new RangeError("Invalid native literal switch certificate");
		};
		if (
			site.instructionIp <= previousEnd ||
			site.selector < 0 ||
			site.selector >= fn.registerCount ||
			(site.kind === "number"
				? site.cases.length < 4
				: site.kind !== "string" ||
					site.cases.length < 2 ||
					site.cases.length > NATIVE_STRING_SWITCH_CASE_LIMIT) ||
			site.endIp !== site.instructionIp + site.cases.length * 3
		)
			fail();
		previousEnd = site.endIp;
		const validTarget = (ip: number) =>
			Number.isInteger(ip) &&
			ip >= 0 &&
			ip < fn.instructions.length &&
			(ip <= site.instructionIp || ip > site.endIp);
		for (const [index, label] of site.cases.entries()) {
			const ip = site.instructionIp + index * 3;
			const literal = fn.instructions[ip],
				compare = fn.instructions[ip + 1],
				branch = fn.instructions[ip + 2];
			const number = site.kind === "number" ? site.cases[index]!.value : undefined;
			const stringIndex =
				site.kind === "string" ? site.cases[index]!.stringIndex : undefined;
			const validLiteral =
				number !== undefined
					? Number.isInteger(number) &&
						number >= -2147483648 &&
						number <= 2147483647 &&
						(literal?.opcode === "CREATE_NUMBER" || literal?.opcode === "CREATE_F64") &&
						literal.value === number
					: stringIndex !== undefined &&
						Number.isInteger(stringIndex) &&
						stringIndex >= 0 &&
						literal?.opcode === "CREATE_STRING" &&
						literal.stringIndex === stringIndex;
			if (
				!validLiteral ||
				!validTarget(label.targetIp) ||
				(literal?.opcode !== "CREATE_NUMBER" &&
					literal?.opcode !== "CREATE_F64" &&
					literal?.opcode !== "CREATE_STRING") ||
				compare?.opcode !== "BINARY" ||
				compare.operator !== "===" ||
				compare.left !== site.selector ||
				compare.right !== literal.dst ||
				branch?.opcode !== "JUMP_IF" ||
				branch.cond !== compare.dst ||
				branch.targetIp !== label.targetIp
			)
				fail();
		}
		const fallback = fn.instructions[site.endIp];
		if (
			!validTarget(site.defaultIp) ||
			fallback?.opcode !== "JUMP" ||
			fallback.targetIp !== site.defaultIp
		)
			fail();
		for (let ip = site.instructionIp + 1; ip <= site.endIp; ip++)
			if (jumpTargets.has(ip)) fail();
	}
}

const NATIVE_RECORD_FIELD_LIMIT = 16;

function nativeRecordUseIps(uses: NativeRecordUses): ReadonlyArray<number> {
	return [
		...uses.loads.map((load) => load.instructionIp),
		...uses.stores.map((store) => store.instructionIp),
		...uses.observerIps,
		...(uses.passes ?? []).map((pass) => pass.callIp),
	];
}

/** Record calls and every use of their results render against caller storage, outside other native plans. */
export function nativeRecordCallIps(native: NativeFunctionPlan): ReadonlySet<number> {
	return new Set([
		...(native.recordCalls ?? []).flatMap((site) => [
			site.callIp,
			...nativeRecordUseIps(site),
		]),
		...(native.recordObjects ?? []).flatMap((site) => [
			site.allocationIp,
			...nativeRecordUseIps(site),
		]),
		...(native.recordParameterIps ?? []),
		...(native.recordForwardIps ?? []),
	]);
}

/** The uses of an entry's record parameters render against caller storage, outside other native plans. */
export function nativeRecordParameterIps(
	entry: NativeDirectEntryPlan,
): ReadonlyArray<number> {
	return [...new Set((entry.recordParameters ?? []).flatMap(nativeRecordUseIps))].sort(
		(left, right) => left - right,
	);
}

/** The register that holds a record call's result, a literal, or a record parameter on entry. */
function nativeRecordSource(
	fn: BytecodeFunction,
	site: NativeRecordCall | NativeRecordObject | NativeRecordParameter,
): { readonly producerIp: number; readonly register: number } {
	if ("index" in site) return { producerIp: -1, register: site.index };
	if ("allocationIp" in site) {
		const allocation = fn.instructions[site.allocationIp];
		if (allocation?.opcode !== "CREATE_OBJECT_SHAPED")
			throw new RangeError("Native record object is not an object literal");
		return { producerIp: site.allocationIp, register: allocation.dst };
	}
	const call = fn.instructions[site.callIp];
	if (call?.opcode !== "CALL") throw new RangeError("Native record call is not a call");
	return { producerIp: site.callIp, register: call.dst };
}

/** The registers that hold a record at each ip that reads it. */
export function nativeRecordAliases(
	fn: BytecodeFunction,
	site: NativeRecordCall | NativeRecordObject | NativeRecordParameter,
): ReadonlyMap<number, ReadonlyArray<number>> {
	const source = nativeRecordSource(fn, site);
	const flow = nativeVirtualValueFlow(
		fn.instructions,
		source.producerIp,
		source.register,
		new Set(),
		vmExceptionHandlerTargets(fn.instructions.length, fn.handlers),
	);
	const aliases = new Map<number, ReadonlyArray<number>>();
	for (const ip of nativeRecordUseIps(site)) {
		const live = flow.get(ip)?.may;
		const reads = vmInstructionReadRegisters(fn.instructions[ip]!).filter(
			(register) => live?.has(register) === true,
		);
		aliases.set(ip, [...new Set(reads)]);
	}
	return aliases;
}

function validateNativeRecordReturns(
	fn: BytecodeFunction,
	results: NonNullable<NativeDirectEntryPlan["resultFields"]>,
): void {
	function fail(): never {
		throw new RangeError("Invalid native record result");
	}
	validateNativeRecordStorage(results.storage, results.keys.length);
	if (!targetRecordShapeIndicesFitInt32(results.shapes)) fail();
	const forwardIps = (results.forwards ?? []).map((forward) => forward.callIp);
	const producers = [...results.allocationIps, ...forwardIps];
	if (
		results.keys.length === 0 ||
		results.keys.length > NATIVE_RECORD_FIELD_LIMIT ||
		new Set(results.keys).size !== results.keys.length ||
		(results.shapes !== undefined &&
			(forwardIps.length > 0 ||
				results.shapes.length !== results.allocationIps.length ||
				results.shapes.some(
					(shape) =>
						shape.length === 0 ||
						new Set(shape).size !== shape.length ||
						shape.some((field) => !(field >= 0 && field < results.keys.length)),
				))) ||
		producers.length === 0 ||
		new Set(producers).size !== producers.length
	)
		fail();
	const exceptionTargets = vmExceptionHandlerTargets(fn.instructions.length, fn.handlers);
	const transported = new Set<number>();
	let reachable: ReadonlySet<number> | undefined;
	for (const ip of producers) {
		const allocation = fn.instructions[ip];
		if (allocation?.opcode === "CALL") {
			if (!forwardIps.includes(ip)) fail();
		} else {
			const shape =
				results.shapes?.[results.allocationIps.indexOf(ip)] ??
				results.keys.map((_, field) => field);
			if (
				allocation?.opcode !== "CREATE_OBJECT_SHAPED" ||
				forwardIps.includes(ip) ||
				allocation.keyIndices.length !== shape.length ||
				allocation.keyIndices.some((key, index) => key !== results.keys[shape[index]!])
			)
				fail();
		}
		const flow = nativeVirtualValueFlow(
			fn.instructions,
			ip,
			allocation.dst,
			new Set(),
			exceptionTargets,
		);
		reachable ??= new Set(flow.keys());
		const returns = new Map<number, ReadonlyArray<number>>();
		for (const [returnIp, aliases] of flow) {
			const instruction = fn.instructions[returnIp]!;
			if (instruction.opcode === "RETURN" && aliases.may.has(instruction.value))
				returns.set(returnIp, [instruction.value]);
		}
		validateNativeVirtualValue(
			fn.instructions,
			ip,
			allocation.dst,
			returns,
			fail,
			() => false,
			false,
			new Set(),
			exceptionTargets,
		);
		for (const returnIp of returns.keys()) {
			if (transported.has(returnIp)) fail();
			transported.add(returnIp);
		}
	}
	if (results.escapes === undefined)
		for (const [ip, instruction] of fn.instructions.entries())
			if (instruction.opcode === "RETURN" && reachable!.has(ip) && !transported.has(ip))
				fail();
}

/** A record call's result register reaches only its field loads, and its entry returns those fields. */
export function validateNativeRecordCalls(
	fn: BytecodeFunction,
	native: NativeFunctionPlan,
	functions: ReadonlyArray<NativeFunctionPlan>,
): void {
	function fail(): never {
		throw new RangeError(
			`Invalid native record call in function ${native.functionIndex}`,
		);
	}
	if ((native.recordCalls?.length ?? 0) > 0 && native.mode !== "direct") fail();
	const exceptionTargets = vmExceptionHandlerTargets(fn.instructions.length, fn.handlers);
	const seen = new Set<number>();
	const sources: Array<{ layout: NativeRecordLayout; uses: NativeRecordUses }> = [];
	for (const site of native.recordCalls ?? []) {
		const call = fn.instructions[site.callIp];
		const plan = native.instructions[site.callIp];
		if (
			seen.has(site.callIp) ||
			call?.opcode !== "CALL" ||
			plan?.kind !== "call" ||
			plan.directFunctionIndex === undefined ||
			plan.directEntryId === undefined ||
			(plan.guardedFunctionIndices?.length ?? 0) > 0 ||
			site.loads.length > 64
		)
			fail();
		seen.add(site.callIp);
		const entry = functions[plan.directFunctionIndex]?.directEntries[plan.directEntryId];
		const layout = entry?.resultFields;
		if (layout === undefined || entry?.id !== plan.directEntryId) fail();
		validateNativeRecordUses(fn, site, layout.keys, fail, exceptionTargets);
		sources.push({ layout, uses: site });
	}
	const allocations = new Set<number>();
	for (const site of native.recordObjects ?? []) {
		const allocation = fn.instructions[site.allocationIp];
		if (
			allocations.has(site.allocationIp) ||
			native.mode !== "direct" ||
			allocation?.opcode !== "CREATE_OBJECT_SHAPED" ||
			allocation.keyIndices.length === 0 ||
			allocation.keyIndices.length > NATIVE_RECORD_FIELD_LIMIT ||
			new Set(allocation.keyIndices).size !== allocation.keyIndices.length ||
			(site.passes?.length ?? 0) === 0
		)
			fail();
		allocations.add(site.allocationIp);
		validateNativeRecordStorage(site.storage, allocation.keyIndices.length);
		validateNativeRecordUses(fn, site, allocation.keyIndices, fail, exceptionTargets);
		sources.push({
			layout: { keys: allocation.keyIndices, storage: site.storage },
			uses: site,
		});
	}
	validateNativeRecordPasses(native, functions, sources, fail);
	// A region renders the instructions it claims; only an observer's object composes with that.
	const claimed = new Set(native.specializations.flatMap((region) => region.claimedIps));
	const owned = (uses: NativeRecordUses) => [
		...uses.loads.map((load) => load.instructionIp),
		...uses.stores.map((store) => store.instructionIp),
		...(uses.passes ?? []).map((pass) => pass.callIp),
	];
	if (
		[
			...(native.recordCalls ?? []).flatMap((site) => [site.callIp, ...owned(site)]),
			...(native.recordObjects ?? []).flatMap((site) => [
				site.allocationIp,
				...owned(site),
			]),
			...native.directEntries.flatMap((entry) =>
				(entry.recordParameters ?? []).flatMap(owned),
			),
		].some((ip) => claimed.has(ip))
	)
		fail();
}

function nativeRecordUsesOf(
	uses: CoreTargetRecordUses,
	ips: ReadonlyMap<CompilerInstruction, number>,
): NativeRecordUses {
	const accesses = (
		list: ReadonlyArray<{
			readonly instruction: CompilerInstruction;
			readonly field: number;
		}>,
	) =>
		list
			.map(({ instruction, field }) => ({ instructionIp: ips.get(instruction)!, field }))
			.sort((left, right) => left.instructionIp - right.instructionIp);
	return {
		loads: accesses(uses.loads),
		stores: accesses(uses.stores),
		observerIps: uses.observers
			.map((observer) => ips.get(observer)!)
			.sort((left, right) => left - right),
		...(uses.passes === undefined
			? {}
			: {
					passes: uses.passes
						.map(({ instruction, argument }) => ({
							callIp: ips.get(instruction)!,
							argument,
						}))
						.sort(
							(left, right) =>
								left.callIp - right.callIp || left.argument - right.argument,
						),
				}),
	};
}

// A literal's known shape lowers its accesses to known own slots, with the same operands.
function nativeRecordAccessInstruction(
	instruction: BytecodeInstruction | undefined,
	store: boolean,
): instruction is Extract<
	BytecodeInstruction,
	{
		opcode:
			| "LOAD_PROPERTY_STATIC"
			| "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
			| "STORE_PROPERTY_STATIC"
			| "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT";
	}
> {
	return store
		? instruction?.opcode === "STORE_PROPERTY_STATIC" ||
				instruction?.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT"
		: instruction?.opcode === "LOAD_PROPERTY_STATIC" ||
				instruction?.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT";
}

function validateNativeRecordUses(
	fn: BytecodeFunction,
	site: NativeRecordCall | NativeRecordObject | NativeRecordParameter,
	keys: ReadonlyArray<number>,
	fail: () => never,
	exceptionTargets: ReadonlyArray<number | undefined>,
): void {
	const aliases = nativeRecordAliases(fn, site);
	const consumers = new Map<number, ReadonlyArray<number>>();
	if (site.loads.length > 64 || site.stores.length > 64) fail();
	for (const [accesses, store] of [
		[site.loads, false],
		[site.stores, true],
	] as const)
		for (const access of accesses) {
			const instruction = fn.instructions[access.instructionIp];
			if (
				consumers.has(access.instructionIp) ||
				!nativeRecordAccessInstruction(instruction, store) ||
				keys[access.field] !== instruction.stringIndex ||
				aliases.get(access.instructionIp)?.length !== 1 ||
				aliases.get(access.instructionIp)![0] !== instruction.object
			)
				fail();
			consumers.set(access.instructionIp, [instruction.object]);
		}
	for (const ip of site.observerIps) {
		const values = aliases.get(ip) ?? [];
		if (consumers.has(ip) || values.length === 0 || site.observerIps.length > 8) fail();
		consumers.set(ip, values);
	}
	for (const pass of site.passes ?? []) {
		const instruction = fn.instructions[pass.callIp];
		const values = aliases.get(pass.callIp) ?? [];
		if (
			consumers.has(pass.callIp) ||
			(site.passes?.length ?? 0) > 8 ||
			instruction?.opcode !== "CALL" ||
			!(pass.argument >= 0 && pass.argument < instruction.arguments.length) ||
			values.length !== 1 ||
			values[0] !== instruction.arguments[pass.argument] ||
			instruction.callee === values[0] ||
			instruction.thisValue === values[0] ||
			instruction.arguments.filter((register) => register === values[0]).length !== 1
		)
			fail();
		consumers.set(pass.callIp, values);
	}
	const source = nativeRecordSource(fn, site);
	validateNativeVirtualValue(
		fn.instructions,
		source.producerIp,
		source.register,
		consumers,
		fail,
		() => false,
		false,
		new Set(),
		exceptionTargets,
	);
}

/** A call enters a record parameter only with storage of that layout to hand over. */
function validateNativeRecordPasses(
	native: NativeFunctionPlan,
	functions: ReadonlyArray<NativeFunctionPlan>,
	sources: ReadonlyArray<{
		readonly layout: NativeRecordLayout;
		readonly uses: NativeRecordUses;
	}>,
	fail: () => never,
): void {
	const handed = new Map<string, NativeRecordLayout>();
	for (const { layout, uses } of sources)
		for (const pass of uses.passes ?? [])
			handed.set(`${pass.callIp}:${pass.argument}`, layout);
	const instructionPlans = native.instructions;
	for (let ip = 0; ip < instructionPlans.length; ip++) {
		const plan = instructionPlans[ip];
		if (
			plan?.kind !== "call" ||
			plan.directFunctionIndex === undefined ||
			plan.directEntryId === undefined
		)
			continue;
		const entry = functions[plan.directFunctionIndex]?.directEntries[plan.directEntryId];
		for (const parameter of entry?.recordParameters ?? []) {
			const layout = handed.get(`${ip}:${parameter.index}`);
			if (layout === undefined || !sameNativeRecordLayout(layout, parameter)) fail();
		}
	}
}

export interface NativeRecordLayout {
	readonly storage: ReadonlyArray<CoreTargetRecordStorageField>;
	readonly keys: ReadonlyArray<number>;
	readonly shapes?: ReadonlyArray<ReadonlyArray<number>>;
}

function validateNativeRecordStorage(
	fields: ReadonlyArray<CoreTargetRecordStorageField>,
	count: number,
): void {
	if (!targetRecordStorageFieldsAreValid(fields, count))
		throw new RangeError("Invalid native record storage fields");
}

export function sameNativeRecordLayout(
	left: NativeRecordLayout,
	right: NativeRecordLayout,
): boolean {
	const same = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) =>
		a.length === b.length && a.every((value, index) => value === b[index]);
	return (
		same(left.keys, right.keys) &&
		targetRecordStorageFieldsEqual(left.storage, right.storage) &&
		(left.shapes?.length ?? 0) === (right.shapes?.length ?? 0) &&
		(left.shapes ?? []).every((shape, index) => same(shape, right.shapes![index]!))
	);
}

function validateNativeRecordParameters(
	fn: BytecodeFunction,
	entry: NativeDirectEntryPlan,
): void {
	function fail(): never {
		throw new RangeError("Invalid native record parameter");
	}
	const exceptionTargets = vmExceptionHandlerTargets(fn.instructions.length, fn.handlers);
	for (const [position, parameter] of (entry.recordParameters ?? []).entries()) {
		validateNativeRecordStorage(parameter.storage, parameter.keys.length);
		if (!targetRecordShapeIndicesFitInt32(parameter.shapes)) fail();
		if (
			fn.mappedArguments ||
			!(parameter.index >= 0 && parameter.index < fn.parameterCount) ||
			(position > 0 && parameter.index <= entry.recordParameters![position - 1]!.index) ||
			entry.parameterRepresentations[parameter.index] !== "boxed" ||
			parameter.keys.length === 0 ||
			parameter.keys.length > NATIVE_RECORD_FIELD_LIMIT ||
			new Set(parameter.keys).size !== parameter.keys.length ||
			parameter.passes !== undefined ||
			(parameter.shapes !== undefined &&
				(parameter.shapes.length === 0 ||
					parameter.shapes.some(
						(shape) =>
							shape.length === 0 ||
							new Set(shape).size !== shape.length ||
							shape.some((field) => !(field >= 0 && field < parameter.keys.length)),
					)))
		)
			fail();
		validateNativeRecordUses(fn, parameter, parameter.keys, fail, exceptionTargets);
	}
}

export function validateNativeFieldCalls(
	fn: BytecodeFunction,
	native: NativeFunctionPlan,
	functions: ReadonlyArray<NativeFunctionPlan>,
): void {
	if ((native.fieldCalls?.length ?? 0) === 0) return;
	const seen = new Set<number>();
	const allocations = new Set<number>();
	const handlers = vmExceptionHandlerTargets(fn.instructions.length, fn.handlers);
	for (const site of native.fieldCalls ?? []) {
		const allocation = fn.instructions[site.allocationIp];
		const call = fn.instructions[site.callIp];
		if (
			seen.has(site.callIp) ||
			allocations.has(site.allocationIp) ||
			site.allocationIp >= site.callIp ||
			handlers[site.allocationIp] !== handlers[site.callIp] ||
			fn.handlers.some(
				(handler) =>
					handler.handlerIp > site.allocationIp && handler.handlerIp <= site.callIp,
			) ||
			fn.instructions.some(
				(op, ip) =>
					(op.opcode === "JUMP" || op.opcode === "JUMP_IF") &&
					op.targetIp > site.allocationIp &&
					op.targetIp <= site.callIp &&
					(ip < site.allocationIp || ip > site.callIp),
			) ||
			fn.instructions
				.slice(site.allocationIp + 1, site.callIp)
				.some((op) =>
					[
						"GENERATOR_START",
						"YIELD",
						"AWAIT",
						"TERMINAL_YIELD",
						"JUMP",
						"JUMP_IF",
						"RETURN",
						"THROW",
					].includes(op.opcode),
				) ||
			allocation?.opcode !== "CREATE_OBJECT_SHAPED" ||
			allocation.count < 1 ||
			allocation.count > 4 ||
			site.valueRepresentations.length !== allocation.count ||
			site.valueRepresentations.some(
				(rep) => !["boxed", "number", "boolean", "string"].includes(rep),
			) ||
			site.valueRepresentations.some((rep, field) => {
				const source = native.registerRepresentations[allocation.valueRegisters[field]!];
				return (
					rep !== "boxed" &&
					source !== "boxed" &&
					(source === "int32" ? "number" : source) !== rep
				);
			}) ||
			call?.opcode !== "CALL" ||
			call.arguments.length !== 1 ||
			decodeVmValueOperand(call.arguments[0]!).kind !== "register"
		)
			throw new RangeError("Invalid native field call");
		const argument = decodeVmValueOperand(call.arguments[0]!);
		if (
			argument.kind !== "register" ||
			argument.register !== allocation.dst ||
			site.entries.length === 0 ||
			site.entries.length > 4
		)
			throw new RangeError("Invalid native field argument");
		const targets = new Set<number>();
		const plan = native.instructions[site.callIp];
		for (const selected of site.entries) {
			const entry = functions[selected.functionIndex]?.directEntries[selected.entryId];
			if (
				targets.has(selected.functionIndex) ||
				entry?.fieldParameters === undefined ||
				entry.fieldParameters.sources.some(
					({ parameter, key }) => parameter !== 0 || !allocation.keyIndices.includes(key),
				) ||
				entry.fieldParameters.representations.some(
					(rep, index) =>
						rep !== "boxed" &&
						rep !==
							site.valueRepresentations[
								allocation.keyIndices.indexOf(entry.fieldParameters!.sources[index]!.key)
							],
				) ||
				plan?.kind !== "call" ||
				(plan.directFunctionIndex !== selected.functionIndex &&
					!plan.guardedFunctionIndices?.includes(selected.functionIndex))
			)
				throw new RangeError(
					`Invalid native field entry target ${native.functionIndex}:${site.callIp} -> ${selected.functionIndex}:${selected.entryId}: ${JSON.stringify({ fields: entry?.fieldParameters, keys: allocation.keyIndices, plan })}`,
				);
			targets.add(selected.functionIndex);
		}
		seen.add(site.callIp);
		allocations.add(site.allocationIp);
	}
}

export function validateNativeNumericSortCallback(
	callback: CompilerNumericSortCallback,
	functions: ReadonlyArray<NativeFunctionPlan>,
): void {
	const entries = callback.entries;
	if (
		(callback.operation !== "sort" && callback.operation !== "toSorted") ||
		(callback.viaCall !== undefined && callback.viaCall !== true) ||
		!Array.isArray(callback.entries) ||
		entries.length === 0 ||
		entries.length > 2
	) {
		throw new RangeError("Invalid native numeric sort callback contract");
	}
	const targets = new Set<number>();
	for (const selected of entries) {
		const entry = functions[selected.functionIndex]?.directEntries[selected.entryId];
		const parameters = entry?.argumentRepresentations ?? entry?.parameterRepresentations;
		if (
			!Number.isInteger(selected.functionIndex) ||
			selected.functionIndex < 0 ||
			!Number.isInteger(selected.entryId) ||
			selected.entryId < 0 ||
			targets.has(selected.functionIndex) ||
			entry === undefined ||
			entry.id !== selected.entryId ||
			parameters?.length !== 2 ||
			parameters.some(
				(representation) =>
					representation !== (entry.fieldParameters === undefined ? "number" : "boxed"),
			) ||
			entry.resultRepresentation !== "number" ||
			entry.fieldParameters?.representations.some(
				(representation) => representation !== "number",
			)
		) {
			throw new RangeError("Invalid native numeric sort callback contract");
		}
		targets.add(selected.functionIndex);
	}
}

export type NativeInstructionPlan =
	| { readonly kind: "private-array-store"; readonly mode: "indexed" | "append" }
	| { readonly kind: "return-completion"; readonly result: "object" | "primitive" }
	| {
			readonly kind: "call";
			readonly directFunctionIndex?: number;
			readonly guardedFunctionIndices?: ReadonlyArray<number>;
			readonly directEntryId?: number;
			readonly numericSortCallback?: CompilerNumericSortCallback;
			readonly directFunctionCall?: true;
			readonly directCallTargetFunctionIndex?: number;
			readonly directCallbackFunctionIndex?: number;
			readonly guardedBuiltinCall?: VmGuardedBuiltinCall;
			readonly exactCollectionReceiver?: CompilerExactCollectionBrand;
			readonly directStringCharCodeAtPosition?: "inBounds";
			readonly directClosureOwner?: number;
			/** A C library binding's direct entry, called instead of the function object. */
			readonly foreignCall?: Pick<FfiDirectEntry, "symbol" | "arity" | "scalar">;
	  }
	| { readonly kind: "construct"; readonly directFunctionIndex: number }
	| { readonly kind: "direct-closure" }
	/** The captured load creates this closure when its owner left the marker. */
	| { readonly kind: "closure-materialization"; readonly functionIndex: number }
	| { readonly kind: "fresh-dense-reserve"; readonly length: number }
	| { readonly kind: "exact-own-slot"; readonly slot: number }
	| { readonly kind: "known-own-data" }
	| { readonly kind: "exact-array-length" }
	| { readonly kind: "contained-fixed-typed-array-length" }
	| { readonly kind: "exact-contained-array-element" }
	| { readonly kind: "exact-array-element" }
	| {
			readonly kind: "exact-packed-rest-array-element";
			readonly startIndex: number;
	  }
	| {
			readonly kind: "exact-packed-rest-array-length";
			readonly startIndex: number;
	  }
	| {
			readonly kind: "virtual-packed-rest-array";
			readonly startIndex: number;
	  }
	| {
			readonly kind: "contained-fixed-typed-array-element";
			readonly elementKind: CompilerNumericTypedArrayKind;
			readonly inBounds?: true;
	  }
	| {
			readonly kind: "exact-typed-array-element";
			readonly elementKind: CompilerNumericTypedArrayKind;
	  }
	| { readonly kind: "unsigned-arithmetic" }
	| { readonly kind: "primitive-string-length" }
	| { readonly kind: "class-layout"; readonly site: CompilerClassLayoutSite };

/**
 * Whether an access keeps its ordinary lowering, at most without checks Core proved. A
 * class accessor call keeps its call and only puts a read path before it that neither
 * allocates nor runs user code and assigns the call's final value.
 */
export function nativePlanKeepsOrdinaryLowering(
	plan: NativeInstructionPlan | undefined,
): boolean {
	return (
		plan === undefined ||
		plan.kind === "exact-array-element" ||
		plan.kind === "private-array-store" ||
		plan.kind === "return-completion" ||
		(plan.kind === "class-layout" && plan.site.kind === "accessor")
	);
}

/** These lowerings read operands by value and assign final outputs; their fallbacks may still collect. */
export function nativePlanHasFinalValueStorage(
	instruction: BytecodeInstruction,
	plan: NativeInstructionPlan | undefined,
): boolean {
	if (plan === undefined || nativePlanKeepsOrdinaryLowering(plan)) return true;
	switch (plan.kind) {
		case "call": {
			const operation = plan.guardedBuiltinCall?.operation;
			return (
				instruction.opcode === "CALL" &&
				operation !== undefined &&
				plan.numericSortCallback === undefined &&
				plan.directFunctionIndex === undefined &&
				plan.directEntryId === undefined &&
				plan.guardedFunctionIndices === undefined &&
				plan.directFunctionCall === undefined &&
				plan.directCallbackFunctionIndex === undefined &&
				(nativeGuardedBuiltinEffects(operation) !== undefined ||
					nativeGuardedMathArity(operation, instruction.arguments.length) !== undefined)
			);
		}
		case "known-own-data":
			return (
				instruction.opcode === "LOAD_PROPERTY_STATIC" ||
				instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ||
				instruction.opcode === "STORE_PROPERTY_STATIC" ||
				instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT"
			);
		case "exact-own-slot":
			return (
				instruction.opcode === "LOAD_PROPERTY_STATIC" ||
				instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ||
				instruction.opcode === "STORE_PROPERTY_STATIC" ||
				instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT"
			);
		case "exact-array-length":
		case "contained-fixed-typed-array-length":
			return (
				instruction.opcode === "LOAD_PROPERTY_STATIC" ||
				instruction.opcode === "LOAD_PROPERTY_STATIC_ARRAY_LENGTH"
			);
		case "exact-packed-rest-array-length":
		case "primitive-string-length":
			return instruction.opcode === "LOAD_PROPERTY_STATIC";
		case "exact-packed-rest-array-element":
		case "exact-contained-array-element":
			return instruction.opcode === "LOAD_PROPERTY";
		case "exact-typed-array-element":
		case "contained-fixed-typed-array-element":
			return (
				instruction.opcode === "LOAD_PROPERTY" || instruction.opcode === "STORE_PROPERTY"
			);
		case "unsigned-arithmetic":
			return instruction.opcode === "BINARY";
		default:
			return false;
	}
}

/**
 * Construct the explicit, fully boxed native contract for a hand-authored or
 * runtime-decoded bytecode image. This is a real conservative lowering plan,
 * not a compatibility overlay: native emission may consume it without
 * rediscovering representation or GC policy from bytecode.
 */
export function createConservativeNativePlan(
	functions: ReadonlyArray<BytecodeFunction>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>> = [],
): NativePlan {
	return {
		semanticProtectors: [],
		functions: functions.map((fn, functionIndex) =>
			lowerNativeFunctionStorage(
				{
					body: fn,
					functionIndex,
					mode: fn.isGenerator || fn.isAsync ? "resumable" : "direct",

					registerRepresentations: Array.from(
						{ length: fn.registerCount },
						() => "boxed" as const,
					),
					directEntries: [],
					gc: {
						// Without source CFG proofs, every taken branch must cover possible handler cycles.
						safepoints: fn.instructions.map((instruction, instructionIp) => ({
							kind:
								instruction.opcode === "JUMP" || instruction.opcode === "JUMP_IF"
									? ("loop-backedge" as const)
									: ("conservative" as const),
							instructionIp,
							rootRegisters: Array.from(
								{ length: fn.registerCount },
								(_, register) => register,
							),
							incomingRootRegisters: Array.from(
								{ length: fn.registerCount },
								(_, register) => register,
							),
							outgoingRootRegisters: Array.from(
								{ length: fn.registerCount },
								(_, register) => register,
							),
						})),
					},
					instructions: Array.from({ length: fn.instructions.length }),
					specializations: [],
					regionActions: [],
				},
				undefined,
				stringConstants,
			),
		),
	};
}

// Native code publishes roots at a materializing load exactly as at an operation.
function nativeSafepointKind(
	kind: "operation" | "loop-backedge" | "closure-materialization",
): "operation" | "loop-backedge" {
	return kind === "closure-materialization" ? "operation" : kind;
}

/**
 * Validate the native GC contract and materialize the shadow-frame slot union.
 * Producers retain exact maps; the C frame allocates the union once and selects
 * the live subset dynamically at each safepoint.
 */
export function nativeFrameRootRegisters(
	fn: BytecodeFunction,
	native: Pick<NativeFunctionPlan, "registerRepresentations" | "gc">,
): ReadonlyArray<number> {
	const seenIps = new Set<number>();
	const frameRoots = new Set<number>();
	const pollingIps = new Set<number>();
	let previousIp = -1;
	for (const safepoint of native.gc.safepoints) {
		if (
			safepoint.kind !== "operation" &&
			safepoint.kind !== "loop-backedge" &&
			safepoint.kind !== "conservative"
		) {
			throw new RangeError("native GC safepoint has an invalid kind");
		}
		if (
			!Number.isSafeInteger(safepoint.instructionIp) ||
			safepoint.instructionIp < 0 ||
			safepoint.instructionIp >= fn.instructions.length ||
			safepoint.instructionIp <= previousIp ||
			seenIps.has(safepoint.instructionIp)
		) {
			throw new RangeError("native GC safepoints must name unique ordered instructions");
		}
		previousIp = safepoint.instructionIp;
		seenIps.add(safepoint.instructionIp);
		const instruction = fn.instructions[safepoint.instructionIp]!;
		if (safepoint.kind === "loop-backedge") {
			if (instruction.opcode !== "JUMP" && instruction.opcode !== "JUMP_IF")
				throw new RangeError(
					"native loop-backedge safepoint does not name a polling edge",
				);
			pollingIps.add(safepoint.instructionIp);
		}
		let previousRegister = -1;
		for (const register of safepoint.rootRegisters) {
			const representation = native.registerRepresentations[register];
			if (
				!Number.isSafeInteger(register) ||
				register < 0 ||
				register >= fn.registerCount ||
				register <= previousRegister ||
				(representation !== "boxed" && representation !== "string")
			) {
				throw new RangeError(
					"native GC roots must be unique ordered traced function registers",
				);
			}
			previousRegister = register;
			frameRoots.add(register);
		}
		for (const boundary of ["incomingRootRegisters", "outgoingRootRegisters"] as const) {
			let previousBoundaryRegister = -1;
			let declaredIndex = 0;
			for (const register of safepoint[boundary]) {
				while (
					declaredIndex < safepoint.rootRegisters.length &&
					safepoint.rootRegisters[declaredIndex]! < register
				)
					declaredIndex++;
				if (
					!Number.isSafeInteger(register) ||
					register <= previousBoundaryRegister ||
					safepoint.rootRegisters[declaredIndex] !== register
				) {
					throw new RangeError(
						`native ${boundary} must be unique ordered subsets of GC roots`,
					);
				}
				previousBoundaryRegister = register;
			}
		}
		let incomingIndex = 0,
			outgoingIndex = 0;
		for (const register of safepoint.rootRegisters) {
			const incoming = safepoint.incomingRootRegisters[incomingIndex] === register;
			const outgoing = safepoint.outgoingRootRegisters[outgoingIndex] === register;
			if (!incoming && !outgoing)
				throw new RangeError(
					"native GC roots must equal the incoming/outgoing root union",
				);
			if (incoming) incomingIndex++;
			if (outgoing) outgoingIndex++;
		}
	}
	for (const [ip, instruction] of fn.instructions.entries()) {
		if (
			["GENERATOR_START", "YIELD", "AWAIT"].includes(instruction.opcode) &&
			!seenIps.has(ip)
		)
			throw new RangeError("native suspension transfer lacks an outgoing GC map");
	}
	const handlerTargets = vmExceptionHandlerTargets(fn.instructions.length, fn.handlers);
	const successors = fn.instructions.map((instruction, ip) => {
		const targets: Array<number> = [];
		const branch = instruction.opcode === "JUMP" || instruction.opcode === "JUMP_IF";
		const handler = handlerTargets[ip];
		// Branches only throw while polling; their taken polling edges already cut those paths.
		if (!branch && handler !== undefined) targets.push(handler);
		if (branch && !pollingIps.has(ip)) targets.push(instruction.targetIp);
		if (
			instruction.opcode !== "JUMP" &&
			instruction.opcode !== "RETURN" &&
			instruction.opcode !== "THROW" &&
			ip + 1 < fn.instructions.length
		)
			targets.push(ip + 1);
		return targets;
	});
	const incoming = new Uint32Array(successors.length);
	for (const targets of successors) for (const target of targets) incoming[target]!++;
	const pending: Array<number> = [];
	for (let ip = 0; ip < incoming.length; ip++) if (incoming[ip] === 0) pending.push(ip);
	let visited = 0;
	while (pending.length > 0) {
		const ip = pending.pop()!;
		visited++;
		for (const target of successors[ip]!) {
			if (--incoming[target]! === 0) pending.push(target);
		}
	}
	if (visited !== successors.length)
		throw new RangeError("native control-flow cycle has no polling edge");
	return [...frameRoots].sort((left, right) => left - right);
}

function numericRepresentation(
	representation: VmRegisterRepresentation | undefined,
): boolean {
	return representation === "number" || representation === "int32";
}

export function vmNativeInstructionMayCaptureStack(
	instruction: BytecodeInstruction,
	representations: ReadonlyArray<VmRegisterRepresentation>,
): boolean {
	switch (instruction.opcode) {
		case "MOVE":
		case "BASE_CONSTRUCT_RESULT":
		case "CREATE_UNDEFINED":
		case "CREATE_NULL":
		case "CREATE_EMPTY":
		case "CREATE_BOOLEAN":
		case "CREATE_NUMBER":
		case "CREATE_F64":
		case "CREATE_STRING":
		case "CREATE_BIGINT":
		case "LOAD_ARGUMENT_COUNT":
		case "LOAD_ARGUMENT":
		case "LOAD_DYNAMIC_ARGUMENT":
		case "LOAD_NEW_TARGET":
		case "LOAD_THIS":
		case "LOAD_CALLEE":
		case "GUARD_FUNCTION_INDEX":
		case "GUARD_BOUND_FUNCTION":
		case "PROBE_READ":
		case "READ_SERVICE_EPOCH":
		case "GUARD_SERVICE_EPOCH":
		case "CHECKED_INT32_ADD":
		case "GUARD_CLOSURE_ENVIRONMENT":
		case "LOAD_BOUND_FUNCTION_SLOT":
		case "GUARD_BASE_CONSTRUCTOR_LAYOUT":
		case "SELECT_SHAPE_CASE":
		case "LOAD_CAPTURED":
		case "STORE_CAPTURED":
		case "LOAD_GLOBAL":
		case "STORE_GLOBAL":
		case "LOAD_INTRINSIC":
		case "IS_EMPTY":
		case "TYPEOF_COMPARE":
		case "MATH_UNARY_NUMBER":
		case "MATH_BINARY_NUMBER":
		case "JUMP":
		case "JUMP_IF":
		case "CATCH":
			return false;
		case "BINARY":
			return !(
				(numericRepresentation(representations[instruction.left]) &&
					numericRepresentation(representations[instruction.right]) &&
					instruction.operator !== "in" &&
					instruction.operator !== "instanceof") ||
				instruction.operator === "===" ||
				instruction.operator === "!=="
			);
		case "UNARY":
			return !(
				numericRepresentation(representations[instruction.src]) ||
				instruction.operator === "!"
			);
		default:
			return true;
	}
}

export interface ProgramImageStats {
	functionCount: number;
	instructionCount: number;
}

export function programImageStats(definition: ProgramImage): ProgramImageStats {
	return runtimeImageStats(definition.runtime);
}

export function runtimeImageStats(runtime: RuntimeImage): ProgramImageStats {
	let instructionCount = 0;
	for (const fn of runtime.functions) {
		instructionCount += fn.instructions.length;
	}

	return {
		functionCount: runtime.functions.length,
		instructionCount,
	};
}

export interface ProgramImageConstantCompactionResult {
	readonly definition: ProgramImage;
	readonly changed: boolean;
	readonly report: RuntimeImageConstantRetentionReport;
}

/** Rebase native consumers after the portable constant pools become final. */
export function compactProgramImageConstants(
	definition: ProgramImage,
): ProgramImageConstantCompactionResult {
	const vmCount = definition.runtime.functions.length;
	const native = {
		...definition.native,
		functions: definition.native.functions.map((fn) => ({ ...fn })),
	};
	const functions = [
		...definition.runtime.functions,
		...native.functions.map((fn) => fn.body),
	];
	const compacted = compactRuntimeImageConstants({
		...definition.runtime,
		functionCount: functions.length,
		functions,
	});
	if (!compacted.changed) {
		return { definition, changed: false, report: compacted.report };
	}
	return {
		definition: {
			...definition,
			runtime: {
				...compacted.runtime,
				functionCount: vmCount,
				functions: compacted.runtime.functions.slice(0, vmCount),
			},
			native: remapNativeConstants(
				native,
				compacted,
				compacted.runtime.functions.slice(vmCount),
			),
		},
		changed: true,
		report: compacted.report,
	};
}

/** A layout whose names did not survive compaction keeps its ordinal but licenses nothing. */
function remapClassLayout(
	layout: CoreTargetClassLayout,
	compacted: RuntimeConstantRelocation,
): CoreTargetClassLayout {
	const keys: Array<number> = [];
	for (const key of layout.keys) {
		const mapped = key < 0 ? key : compacted.stringOldToNew.get(key);
		if (mapped === undefined)
			return { constructor: layout.constructor, keys: [], methods: [] };
		keys.push(mapped);
	}
	const methods: Array<number> = [];
	for (let index = 0; index < layout.methods.length; index += 2) {
		const name = compacted.stringOldToNew.get(layout.methods[index]!);
		if (name === undefined)
			return { constructor: layout.constructor, keys: [], methods: [] };
		methods.push(name, layout.methods[index + 1]!);
	}
	// A method whose accessor names a vanished string keeps its call at every site.
	const accessors = layout.accessors?.map(
		(accessor) =>
			(accessor === null
				? undefined
				: mapClassAccessorStrings(accessor, (index) =>
						compacted.stringOldToNew.get(index),
					)) ?? null,
	);
	return {
		constructor: layout.constructor,
		keys,
		methods,
		...(accessors === undefined ? {} : { accessors }),
	};
}

function remapNativeConstants(
	native: NativePlan,
	compacted: RuntimeConstantRelocation,
	bodies?: ReadonlyArray<BytecodeFunction>,
): NativePlan {
	if (!compacted.changed) return native;
	const classLayouts = native.classLayouts?.map((layout) =>
		remapClassLayout(layout, compacted),
	);
	const functions = native.functions.map((fn, index) => ({
		...fn,
		body: bodies?.[index] ?? fn.body,
		instructions:
			classLayouts === undefined
				? fn.instructions
				: fn.instructions.map((plan): NativeInstructionPlan | undefined =>
						plan?.kind === "class-layout" && plan.site.kind === "accessor"
							? {
									kind: "class-layout",
									site: linkClassAccessorSite(plan.site, classLayouts),
								}
							: plan,
					),
		...(fn.literalSwitches === undefined
			? {}
			: {
					literalSwitches: fn.literalSwitches.map((site) =>
						site.kind === "number"
							? site
							: {
									...site,
									cases: site.cases.map((label) => {
										const stringIndex = compacted.stringOldToNew.get(label.stringIndex);
										if (stringIndex === undefined)
											throw new Error(
												`RuntimeImage removed switch label ${label.stringIndex}`,
											);
										return { ...label, stringIndex };
									}),
								},
					),
				}),
		directEntries: fn.directEntries.map((entry) => ({
			...entry,
			...(entry.fieldParameters === undefined
				? {}
				: {
						fieldParameters: {
							...entry.fieldParameters,
							sources: entry.fieldParameters.sources.map(({ parameter, key }) => {
								const index = compacted.stringOldToNew.get(key);
								if (index === undefined)
									throw new Error(`RuntimeImage removed entry field ${key}`);
								return { parameter, key: index };
							}),
						},
					}),
			...(entry.resultFields === undefined
				? {}
				: {
						resultFields: {
							...entry.resultFields,
							keys: entry.resultFields.keys.map((key) => {
								const index = compacted.stringOldToNew.get(key);
								if (index === undefined)
									throw new Error(`RuntimeImage removed result field ${key}`);
								return index;
							}),
						},
					}),
			...(entry.recordParameters === undefined
				? {}
				: {
						recordParameters: entry.recordParameters.map((parameter) => ({
							...parameter,
							keys: parameter.keys.map((key) => {
								const index = compacted.stringOldToNew.get(key);
								if (index === undefined)
									throw new Error(`RuntimeImage removed record parameter field ${key}`);
								return index;
							}),
						})),
					}),
		})),
		specializations: fn.specializations.map((region) => {
			if (region.kind === "regexp-exec-projection")
				return {
					...region,
					loads: region.loads.map((load) => {
						if (load.selector.kind !== "named-capture") return load;
						const nameStringIndex = compacted.stringOldToNew.get(
							load.selector.nameStringIndex,
						);
						if (nameStringIndex === undefined)
							throw new Error(
								`RuntimeImage removed RegExp capture name ${load.selector.nameStringIndex}`,
							);
						return { ...load, selector: { ...load.selector, nameStringIndex } };
					}),
				};
			if (region.kind === "stack-object-plan")
				return region.sites.every((site) => site.keys === undefined)
					? region
					: {
							...region,
							sites: region.sites.map((site) =>
								site.keys === undefined
									? site
									: {
											...site,
											// Only accessed keys are checked, and accesses keep theirs alive.
											keys: site.keys.map(
												(key) => compacted.stringOldToNew.get(key) ?? -1,
											),
										},
							),
						};
			if (region.kind !== "string-split-projection") return region;
			const separatorStringIndex = compacted.stringOldToNew.get(
				region.separatorStringIndex,
			);
			if (separatorStringIndex === undefined) {
				throw new Error(
					`RuntimeImage removed String.split separator ${region.separatorStringIndex}`,
				);
			}
			return { ...region, separatorStringIndex };
		}),
	}));
	return {
		...native,
		functions,
		...(classLayouts === undefined ? {} : { classLayouts }),
	};
}

/**
 * Materialize the native product from targets whose lowering established every ABI
 * variant. Test compiles verify the targets before this; product compiles rely on it.
 */
export function lowerVerifiedExecutionToProgramImage(
	program: RuntimeImageSource,
	nativeProgram: RuntimeImageSource,
	profileCore?: SealedCoreProgram,
	familySchedule?: CoreTargetFamilySchedule,
): ProgramImage {
	const context = program.context;
	const profile = profileCore !== undefined;
	const { runtime, relocation, nativeFunctions, instructionIps } =
		buildVerifiedRuntimeProducts(
			program,
			{
				program: nativeProgram,
				lower: (fn, plan) =>
					lowerExecutionFunctionToNativePlan(
						fn,
						plan,
						program.core.stringConstants,
						program.core.bigintConstants,
						profile ? context.facts.instructionSites : undefined,
					),
			},
			profile,
			familySchedule,
		);
	const semanticProtectors = (
		["primitive-methods", "watched-methods", "array-elements"] as const
	).map((family) => {
		const plan = compilerGuardPlan(
			[context.facts.protectors.get(family)],
			[
				{
					kind: "fallback" as const,
					id: `semantic-protector:${family}`,
					cause: "runtime-contract",
				},
			],
		);
		const guard = plan === undefined ? undefined : lowerGuardPlan(plan);
		if (guard === undefined || !guard.obligations.includes("fallback")) {
			throw new Error(`Runtime semantic fact ${family} lost its fallback contract`);
		}
		return { family, guard };
	});
	let definition: ProgramImage = {
		runtime,
		native: remapNativeConstants(
			{
				semanticProtectors,
				functions: nativeFunctions,
				...(context.data.builtinMemberNames === undefined
					? {}
					: { builtinMemberNames: context.data.builtinMemberNames }),
				...(context.data.hostExportSelections === undefined
					? {}
					: { hostExportSelections: context.data.hostExportSelections }),
				...(nativeProgram.classLayouts.length === 0
					? {}
					: { classLayouts: nativeProgram.classLayouts }),
			},
			relocation,
		),
		diagnostics: {},
	};
	if (profileCore !== undefined) {
		definition.diagnostics.sourceCallSites = context.data.sourceCallSites;
		definition.diagnostics.profileFunctions = program.functionMap.executionToCore.map(
			(id) => profileCore.function(id).metadata.sourceOrigin,
		);
		definition = buildProfileMetadata(profileCore, context, definition);
	}
	if (profile) {
		definition.diagnostics.factFlow = collectCompilerFactFlowReport(
			context.facts,
			program.functionMap,
			runtime,
			instructionIps,
			definition.native.functions,
		);
		validateRuntimeImageMetadata(runtime);
	}
	return definition;
}

/**
 * Resolve the linker's host built-in bindings to global slots read by the final
 * VM instruction stream. Slot assignment can outlive an optimized-away read, so
 * the emitted functions, rather than bindingToStorage alone, determine export
 * retention. Process remains statically retained from global-property analysis.
 */
function nativeInstructionPlanFromExecution(
	instruction: CompilerInstruction,
	fn: ExecutionFunction,
): NativeInstructionPlan | undefined {
	switch (instruction.type) {
		case "return": {
			const result = nativeReturnCompletionKind(
				instructionInputKind(instruction.facts, instruction.registers[0]),
				fn.isDerivedConstructor,
			);
			return result === undefined ? undefined : { kind: "return-completion", result };
		}
		case "call": {
			const guardedBuiltinCall = lowerGuardedBuiltinCall(instruction);
			const exactCollectionReceiver =
				guardedBuiltinCall === undefined
					? undefined
					: instruction.exactCollectionReceiver;
			if (
				instruction.directFunctionIndex === undefined &&
				instruction.guardedFunctionIndices === undefined &&
				instruction.directEntryId === undefined &&
				instruction.numericSortCallback === undefined &&
				instruction.directFunctionCall !== true &&
				instruction.directCallTargetFunctionIndex === undefined &&
				instruction.directCallbackFunctionIndex === undefined &&
				guardedBuiltinCall === undefined &&
				instruction.directStringCharCodeAtPosition === undefined &&
				instruction.foreignCall === undefined
			)
				return instruction.classLayout === undefined
					? undefined
					: { kind: "class-layout", site: instruction.classLayout };
			return {
				kind: "call",
				directFunctionIndex: instruction.directFunctionIndex,
				guardedFunctionIndices: instruction.guardedFunctionIndices,
				directEntryId: instruction.directEntryId,
				numericSortCallback: instruction.numericSortCallback,
				directFunctionCall: instruction.directFunctionCall,
				directCallTargetFunctionIndex: instruction.directCallTargetFunctionIndex,
				directCallbackFunctionIndex: instruction.directCallbackFunctionIndex,
				guardedBuiltinCall,
				exactCollectionReceiver,
				directStringCharCodeAtPosition:
					guardedBuiltinCall === undefined
						? undefined
						: instruction.directStringCharCodeAtPosition,
				directClosureOwner: instruction.directClosureOwner,
				foreignCall: instruction.foreignCall,
			};
		}
		case "createFunction":
			return instruction.directClosure === true ? { kind: "direct-closure" } : undefined;
		case "loadCaptured":
			return instruction.materializeClosure === undefined
				? undefined
				: {
						kind: "closure-materialization",
						functionIndex: instruction.materializeClosure,
					};
		case "construct":
			return instruction.directFunctionIndex === undefined
				? undefined
				: {
						kind: "construct",
						directFunctionIndex: instruction.directFunctionIndex,
					};
		case "defineProperty":
			return instruction.privateArrayStore === undefined
				? undefined
				: { kind: "private-array-store", mode: instruction.privateArrayStore };
		case "createArray":
			return instruction.freshDenseReserveLength === undefined
				? undefined
				: {
						kind: "fresh-dense-reserve",
						length: instruction.freshDenseReserveLength,
					};
		case "loadPropertyStatic":
			if (instruction.knownOwnData === true && instruction.exactOwnSlot === undefined)
				return { kind: "known-own-data" };
			return instruction.packedRestStartIndex !== undefined
				? {
						kind: "exact-packed-rest-array-length",
						startIndex: instruction.packedRestStartIndex,
					}
				: instruction.exactOwnSlot !== undefined
					? { kind: "exact-own-slot", slot: instruction.exactOwnSlot }
					: instruction.exactArrayLength === true
						? { kind: "exact-array-length" }
						: instruction.containedFixedTypedArrayLength === true
							? { kind: "contained-fixed-typed-array-length" }
							: instruction.primitiveStringLength === true
								? { kind: "primitive-string-length" }
								: instruction.classLayout === undefined ||
									  instruction.knownOwnSlot !== undefined
									? undefined
									: { kind: "class-layout", site: instruction.classLayout };
		case "loadProperty":
			return instruction.exactContainedArrayElement === true
				? { kind: "exact-contained-array-element" }
				: instruction.exactPackedRestArrayElement === true
					? {
							kind: "exact-packed-rest-array-element",
							startIndex: instruction.packedRestStartIndex!,
						}
					: instruction.containedFixedTypedArrayKind !== undefined
						? {
								kind: "contained-fixed-typed-array-element",
								elementKind: instruction.containedFixedTypedArrayKind,
								...(instruction.containedFixedTypedArrayInBounds
									? { inBounds: true }
									: {}),
							}
						: instruction.exactTypedArrayKind !== undefined
							? {
									kind: "exact-typed-array-element",
									elementKind: instruction.exactTypedArrayKind,
								}
							: instruction.exactArrayElement === true
								? { kind: "exact-array-element" }
								: undefined;
		case "storeProperty":
			return instruction.containedFixedTypedArrayKind !== undefined
				? {
						kind: "contained-fixed-typed-array-element",
						elementKind: instruction.containedFixedTypedArrayKind,
						...(instruction.containedFixedTypedArrayInBounds ? { inBounds: true } : {}),
					}
				: instruction.exactTypedArrayKind !== undefined
					? {
							kind: "exact-typed-array-element",
							elementKind: instruction.exactTypedArrayKind,
						}
					: instruction.exactArrayElement === true
						? { kind: "exact-array-element" }
						: undefined;
		case "storePropertyStatic":
			if (instruction.knownOwnData === true && instruction.exactOwnSlot === undefined)
				return { kind: "known-own-data" };
			return instruction.exactOwnSlot !== undefined
				? { kind: "exact-own-slot", slot: instruction.exactOwnSlot }
				: instruction.classLayout === undefined || instruction.knownOwnSlot !== undefined
					? undefined
					: { kind: "class-layout", site: instruction.classLayout };
		case "loadPrivate":
		case "storePrivate":
			return instruction.classLayout === undefined
				? undefined
				: { kind: "class-layout", site: instruction.classLayout };
		case "binary":
			return instruction.unsignedArithmetic ? { kind: "unsigned-arithmetic" } : undefined;
		case "createRestArguments":
			return instruction.virtualPackedRest === true
				? {
						kind: "virtual-packed-rest-array",
						startIndex: instruction.startIndex,
					}
				: undefined;
		default:
			return undefined;
	}
}

function lowerExecutionFunctionToNativePlan(
	fn: ExecutionFunction,
	runtimePlan: RuntimeFunctionLoweringPlan,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	bigintConstants: ReadonlyArray<bigint>,
	instructionSites: WeakMap<object, { id: string }> | undefined,
): NativeFunctionPlan {
	const { bytecode, blockStartIps, instructionIndexByTargetInstruction } = runtimePlan;
	const instructions = bytecode.instructions;
	const propertyCacheIndex = (instruction: CompilerInstruction): number | undefined => {
		const ip = instructionIndexByTargetInstruction.get(instruction);
		if (ip === undefined) return undefined;
		const operation = instructions[ip]!;
		return vmInstructionUsesPropertyCache(operation) ? operation.icIndex : undefined;
	};
	const handlers = bytecode.handlers;
	const nativeInstructions = new Array<NativeInstructionPlan | undefined>(
		instructions.length,
	);
	const facts = new Array<InstructionFacts | undefined>(instructions.length);
	const nativePlanByRuntimeInstruction = new WeakMap<object, NativeInstructionPlan>();
	const setNativeInstructionPlan = (ip: number, plan: NativeInstructionPlan): void => {
		nativeInstructions[ip] = plan;
		nativePlanByRuntimeInstruction.set(instructions[ip]!, plan);
	};
	const compilerSiteIds =
		instructionSites === undefined
			? undefined
			: new Array<string | undefined>(instructions.length);
	// Native lowering receives the full index of emitted instructions in IP order.
	instructionIndexByTargetInstruction.forEach((ip, instruction) => {
		facts[ip] = instruction.facts;
		const nativePlan = nativeInstructionPlanFromExecution(instruction, fn);
		if (nativePlan !== undefined) setNativeInstructionPlan(ip, nativePlan);
		if (compilerSiteIds !== undefined)
			compilerSiteIds[ip] = instructionSites!.get(instruction)?.id;
	});
	const nativePlanOf = (
		instruction: BytecodeInstruction | undefined,
	): NativeInstructionPlan | undefined =>
		instruction === undefined
			? undefined
			: nativePlanByRuntimeInstruction.get(instruction);
	const guardedBuiltinCallOf = (
		instruction: BytecodeInstruction | undefined,
	): VmGuardedBuiltinCall | undefined => {
		const plan = nativePlanOf(instruction);
		return plan?.kind === "call" ? plan.guardedBuiltinCall : undefined;
	};
	const regions: Array<VmRegion> = [];
	const claimedRegionInstructions = new Set<number>();
	const coreRegionError = (kind: string, reason: string): Error =>
		new Error(`Invalid Core ${kind} region during VM lowering: ${reason}`);
	/**
	 * What target lowering still owes on an admission record. Core owns the interior
	 * proof — it is about dominance, which the emitted instruction order does not
	 * express once a claim legitimately sits in a dominating predecessor block — so
	 * what only the lowered stream can show is that the anchor resolves to an
	 * instruction this region actually claims.
	 */
	const checkAdmission = (
		kind: string,
		claimedIps: ReadonlyArray<number>,
		admission: VmRegionLicense["admission"],
	): void => {
		if (!claimedIps.includes(admission.anchorIp)) {
			throw coreRegionError(kind, "admission outside the claim set");
		}
	};
	for (const region of fn.specializations) {
		// Envelope metadata: resolved once for every kind so no kind-specific branch
		// can hand a backend a different answer.
		const admissionAnchorIp = instructionIndexByTargetInstruction.get(
			region.license.admission.anchor,
		);
		const admissionMode = region.license.admission.mode;
		if (
			admissionAnchorIp === undefined ||
			(admissionMode !== "capture" &&
				admissionMode !== "stable" &&
				admissionMode !== "per-use")
		) {
			throw coreRegionError(region.kind, "license admission");
		}
		const admission = {
			anchorIp: admissionAnchorIp,
			mode: admissionMode,
		};
		if (region.kind === "indexed-length-loop") {
			const anchors = region.anchors.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const claimedIps = region.claimedInstructions.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const ordinaryBlockIps = region.controlFlow.ordinaryBlocks.map((blockIndex) =>
				blockStartIps.get(blockIndex),
			);
			const sites = region.sites.map(
				({ load, comparison, lengthPosition, reverseInduction, elements }) => ({
					loadIp: instructionIndexByTargetInstruction.get(load),
					comparisonIp: instructionIndexByTargetInstruction.get(comparison),
					lengthPosition,
					...(reverseInduction === undefined
						? {}
						: {
								reverseInduction: {
									coercionIp: instructionIndexByTargetInstruction.get(
										reverseInduction.coercion,
									),
									updateIp: instructionIndexByTargetInstruction.get(
										reverseInduction.update,
									),
								},
							}),
					elements: elements.map(({ instruction, kind, arrayIndexIsUint32, index }) => ({
						ip: instructionIndexByTargetInstruction.get(instruction),
						kind,
						arrayIndexIsUint32,
						...(index === undefined
							? {}
							: { indexIp: instructionIndexByTargetInstruction.get(index) }),
					})),
				}),
			);
			if (
				region.license.guard !== "structural" ||
				region.license.genericTwin !== "retained" ||
				region.license.materialization !== "none" ||
				region.representation !== "live-indexed-length-loops" ||
				region.runtimeGuard !== "array-or-numeric-typed-array" ||
				region.controlFlow.ordinaryBlocks.length === 0 ||
				region.controlFlow.exceptionalBlocks.length !== 0 ||
				anchors.some((ip) => ip === undefined) ||
				claimedIps.some((ip) => ip === undefined) ||
				ordinaryBlockIps.some((ip) => ip === undefined) ||
				sites.length === 0 ||
				sites.length > 32 ||
				sites.some(
					(site) =>
						site.loadIp === undefined ||
						site.comparisonIp === undefined ||
						(site.reverseInduction !== undefined &&
							(site.reverseInduction.coercionIp === undefined ||
								site.reverseInduction.updateIp === undefined)) ||
						(site.lengthPosition !== 1 && site.lengthPosition !== 2) ||
						site.elements.length > 8 ||
						site.elements.some(
							(element) =>
								element.ip === undefined ||
								(element.indexIp !== undefined && element.indexIp < 0) ||
								(element.kind !== "load" && element.kind !== "store") ||
								typeof element.arrayIndexIsUint32 !== "boolean",
						),
				)
			) {
				throw coreRegionError(region.kind, "structural contract");
			}
			const resolvedAnchors = anchors as Array<number>;
			const resolvedClaimedIps = claimedIps as Array<number>;
			const resolvedSites = sites as Array<{
				readonly loadIp: number;
				readonly comparisonIp: number;
				readonly lengthPosition: 1 | 2;
				readonly reverseInduction?: {
					readonly coercionIp: number;
					readonly updateIp: number;
				};
				readonly elements: Array<{
					readonly ip: number;
					readonly kind: "load" | "store";
					readonly arrayIndexIsUint32: boolean;
					readonly indexIp?: number;
				}>;
			}>;
			const payloadIps = resolvedSites.flatMap(
				({ loadIp, comparisonIp, reverseInduction, elements }) => [
					loadIp,
					comparisonIp,
					...(reverseInduction === undefined
						? []
						: [reverseInduction.coercionIp, reverseInduction.updateIp]),
					...elements.flatMap(({ ip, indexIp }) =>
						indexIp === undefined ? [ip] : [indexIp, ip],
					),
				],
			);
			const elementCount = resolvedSites.reduce(
				(total, site) => total + site.elements.length,
				0,
			);
			let valid =
				resolvedAnchors.length === 2 &&
				resolvedAnchors[0] === resolvedSites[0]!.loadIp &&
				resolvedAnchors[1] === resolvedSites[0]!.comparisonIp &&
				new Set(payloadIps).size === payloadIps.length &&
				payloadIps.length === resolvedClaimedIps.length &&
				payloadIps.every((ip) => resolvedClaimedIps.includes(ip)) &&
				!payloadIps.some((ip) => claimedRegionInstructions.has(ip)) &&
				region.cost.score ===
					resolvedSites.length * 4 +
						resolvedSites.filter(({ reverseInduction }) => reverseInduction !== undefined)
							.length *
							4 +
						elementCount * 3 &&
				region.cost.metadataOperations === payloadIps.length;
			for (const site of resolvedSites) {
				const load = instructions[site.loadIp];
				const comparison = instructions[site.comparisonIp];
				const other =
					comparison?.opcode === "BINARY"
						? site.lengthPosition === 1
							? comparison.right
							: comparison.left
						: -1;
				const length =
					comparison?.opcode === "BINARY"
						? site.lengthPosition === 1
							? comparison.left
							: comparison.right
						: -1;
				const reverse = site.reverseInduction;
				const coercion =
					reverse === undefined ? undefined : instructions[reverse.coercionIp];
				const update = reverse === undefined ? undefined : instructions[reverse.updateIp];
				if (
					(load?.opcode !== "LOAD_PROPERTY_STATIC" &&
						load?.opcode !== "LOAD_PROPERTY_STATIC_ARRAY_LENGTH") ||
					String.fromCharCode(...(stringConstants[load.stringIndex] ?? [])) !==
						"length" ||
					comparison?.opcode !== "BINARY" ||
					!["<", "<=", ">", ">=", "==", "!=", "===", "!=="].includes(
						comparison.operator,
					) ||
					(reverse === undefined
						? length !== load.dst ||
							(fn.registerRepresentations[other] !== "int32" &&
								fn.registerRepresentations[other] !== "number")
						: comparison.operator !== ">" ||
							coercion?.opcode !== "UNARY" ||
							coercion.operator !== "tonumeric" ||
							update?.opcode !== "UNARY" ||
							update.operator !== "decrement" ||
							coercion.dst !== update.src ||
							!nativeLoopUpdateTransportsValue(
								bytecode,
								reverse.updateIp,
								-1,
								site.comparisonIp,
								length,
							)) ||
					site.loadIp >= site.comparisonIp ||
					site.elements.some(({ ip, kind, arrayIndexIsUint32, indexIp }) => {
						const element = instructions[ip];
						const indexed = indexIp === undefined ? undefined : instructions[indexIp];
						return (
							ip <= site.comparisonIp ||
							(arrayIndexIsUint32 &&
								!(
									(site.lengthPosition === 1 && comparison.operator === ">") ||
									(site.lengthPosition === 2 && comparison.operator === "<")
								)) ||
							(kind === "load"
								? element?.opcode !== "LOAD_PROPERTY"
								: element?.opcode !== "STORE_PROPERTY") ||
							(element?.opcode === "LOAD_PROPERTY" || element?.opcode === "STORE_PROPERTY"
								? element.object !== load.object ||
									(reverse === undefined
										? element.key !== other
										: indexIp === undefined
											? element.key !== length
											: indexed?.opcode !== "BINARY" ||
												indexed.operator !== "-" ||
												indexed.left !== length ||
												element.key !== indexed.dst)
								: true)
						);
					})
				) {
					valid = false;
				}
			}
			if (!valid) throw coreRegionError(region.kind, "instruction or cost contract");
			checkAdmission(region.kind, resolvedClaimedIps, admission);
			for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
			regions.push({
				kind: "indexed-length-loop",
				license: {
					guard: { dependencies: [], obligations: ["fallback"] },
					genericTwin: "retained",
					materialization: "none",
					admission,
				},
				representation: "live-indexed-length-loops",
				anchors: resolvedAnchors,
				claimedIps: resolvedClaimedIps,
				controlFlow: {
					ordinaryBlockIps: ordinaryBlockIps as Array<number>,
					exceptionalHandlerIps: [],
				},
				cost: { ...region.cost },
				runtimeGuard: "array-or-numeric-typed-array",
				sites: resolvedSites,
			});
			continue;
		}
		if (
			region.kind === "array-values-iterator-cursor" ||
			region.kind === "string-iterator-cursor" ||
			region.kind === "typed-array-iterator-cursor" ||
			region.kind === "map-iterator-cursor" ||
			region.kind === "set-iterator-cursor"
		) {
			const anchors = region.anchors.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const claimedIps = region.claimedInstructions.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const ordinaryBlockIps = region.controlFlow.ordinaryBlocks.map((blockIndex) =>
				blockStartIps.get(blockIndex),
			);
			const exceptionalHandlerIps = region.controlFlow.exceptionalBlocks.map(
				(blockIndex) => blockStartIps.get(blockIndex),
			);
			const initializeIp = instructionIndexByTargetInstruction.get(region.initialize);
			const stepIps = region.steps.map((step) =>
				instructionIndexByTargetInstruction.get(step),
			);
			const deferrable =
				region.kind === "array-values-iterator-cursor" ||
				region.kind === "map-iterator-cursor" ||
				region.kind === "set-iterator-cursor";
			const closeIps = deferrable
				? region.closes.map((close) => instructionIndexByTargetInstruction.get(close))
				: [];
			if (
				region.license.guard !== "structural" ||
				region.license.genericTwin !== "retained" ||
				region.license.materialization !== "none" ||
				region.license.admission.mode !== "stable" ||
				region.runtimeGuard !== "exact-iterator-brand-next-target" ||
				(region.stateSynchronization !== "authoritative-language-object" &&
					!deferrable) ||
				(region.stateSynchronization === "authoritative-language-object" &&
					closeIps.length !== 0) ||
				region.suspension !== "forbidden" ||
				initializeIp === undefined ||
				stepIps.length === 0 ||
				stepIps.some((ip) => ip === undefined) ||
				closeIps.some((ip) => ip === undefined) ||
				anchors.some((ip) => ip === undefined) ||
				claimedIps.some((ip) => ip === undefined) ||
				ordinaryBlockIps.some((ip) => ip === undefined) ||
				exceptionalHandlerIps.some((ip) => ip === undefined)
			) {
				throw coreRegionError(region.kind, "structural contract");
			}
			const resolvedAnchors = anchors as Array<number>;
			const resolvedClaimedIps = claimedIps as Array<number>;
			const resolvedStepIps = stepIps as Array<number>;
			const resolvedCloseIps = closeIps as Array<number>;
			const initialize = instructions[initializeIp];
			const payloadIps = [initializeIp, ...resolvedStepIps, ...resolvedCloseIps];
			if (
				initialize?.opcode !== "GET_ITERATOR" ||
				resolvedAnchors.length !== 2 ||
				resolvedAnchors[0] !== initializeIp ||
				resolvedAnchors[1] !== resolvedStepIps[0] ||
				new Set(payloadIps).size !== payloadIps.length ||
				payloadIps.length !== resolvedClaimedIps.length ||
				payloadIps.some((ip) => !resolvedClaimedIps.includes(ip)) ||
				payloadIps.some((ip) => claimedRegionInstructions.has(ip)) ||
				resolvedStepIps.some((ip) => {
					const step = instructions[ip];
					return (
						step?.opcode !== "ITERATOR_STEP" ||
						step.iterator !== initialize.iteratorDst ||
						step.next !== initialize.nextDst
					);
				}) ||
				resolvedCloseIps.some((ip) => instructions[ip]?.opcode !== "ITERATOR_CLOSE") ||
				region.cost.score !== resolvedStepIps.length * 8 ||
				region.cost.metadataOperations !== payloadIps.length
			) {
				throw coreRegionError(region.kind, "instruction or claim contract");
			}
			checkAdmission(region.kind, resolvedClaimedIps, admission);
			for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
			const common = {
				license: {
					guard: { dependencies: [], obligations: ["fallback" as const] },
					genericTwin: "retained" as const,
					materialization: "none" as const,
					admission,
				},
				anchors: resolvedAnchors,
				claimedIps: resolvedClaimedIps,
				controlFlow: {
					ordinaryBlockIps: ordinaryBlockIps as Array<number>,
					exceptionalHandlerIps: exceptionalHandlerIps as Array<number>,
				},
				cost: { ...region.cost },
				initializeIp,
				stepIps: resolvedStepIps,
				iterator: initialize.iteratorDst,
				next: initialize.nextDst,
				runtimeGuard: "exact-iterator-brand-next-target" as const,
				stateSynchronization: "authoritative-language-object" as const,
				suspension: "forbidden" as const,
			};
			switch (region.kind) {
				case "array-values-iterator-cursor":
					regions.push({
						...common,
						kind: region.kind,
						representation: "array-values-authoritative-cursor",
						protocol: "array-values",
						stateSynchronization: region.stateSynchronization,
						closeIps: resolvedCloseIps,
					});
					break;
				case "string-iterator-cursor":
					regions.push({
						...common,
						kind: region.kind,
						representation: "string-authoritative-cursor",
						protocol: "string",
					});
					break;
				case "typed-array-iterator-cursor":
					regions.push({
						...common,
						kind: region.kind,
						representation: "typed-array-authoritative-cursor",
						protocol: "typed-array-values",
					});
					break;
				case "map-iterator-cursor":
					regions.push({
						...common,
						kind: region.kind,
						representation: "map-authoritative-cursor",
						protocol: "map",
						stateSynchronization: region.stateSynchronization,
						closeIps: resolvedCloseIps,
					});
					break;
				case "set-iterator-cursor":
					regions.push({
						...common,
						kind: region.kind,
						representation: "set-authoritative-cursor",
						protocol: "set",
						stateSynchronization: region.stateSynchronization,
						closeIps: resolvedCloseIps,
					});
					break;
			}
			continue;
		}
		if (region.kind === "iterator-result-virtualization") {
			const anchors = region.anchors.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const claimedIps = region.claimedInstructions.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const ordinaryBlockIps = region.controlFlow.ordinaryBlocks.map((blockIndex) =>
				blockStartIps.get(blockIndex),
			);
			const exceptionalHandlerIps = region.controlFlow.exceptionalBlocks.map(
				(blockIndex) => blockStartIps.get(blockIndex),
			);
			const stepIps = region.steps.map((step) =>
				instructionIndexByTargetInstruction.get(step),
			);
			const obligations = [
				...new Set(region.license.guard.obligations.map(({ kind }) => kind)),
			].sort();
			if (
				region.license.guard.dependencies.length !== 0 ||
				obligations.length !== 2 ||
				obligations[0] !== "fallback" ||
				obligations[1] !== "materialize" ||
				region.license.genericTwin !== "retained" ||
				region.license.materialization !== "on-demand" ||
				region.license.admission.mode !== "stable" ||
				region.representation !== "virtual-iterator-result" ||
				region.composition !== "overlay" ||
				region.runtimeGuard !== "exact-builtin-iterator-next" ||
				region.correspondence !== "done-value-observation" ||
				region.fallback !== "materialize-result-then-observe" ||
				anchors.length !== 1 ||
				anchors.some((ip) => ip === undefined) ||
				claimedIps.some((ip) => ip === undefined) ||
				ordinaryBlockIps.some((ip) => ip === undefined) ||
				exceptionalHandlerIps.some((ip) => ip === undefined) ||
				stepIps.length === 0 ||
				stepIps.length > 64 ||
				stepIps.some((ip) => ip === undefined)
			) {
				throw coreRegionError(region.kind, "virtual-result contract");
			}
			const resolvedAnchors = anchors as Array<number>;
			const resolvedClaimedIps = claimedIps as Array<number>;
			const resolvedStepIps = stepIps as Array<number>;
			if (
				resolvedAnchors[0] !== resolvedStepIps[0] ||
				new Set(resolvedStepIps).size !== resolvedStepIps.length ||
				resolvedStepIps.length !== resolvedClaimedIps.length ||
				resolvedStepIps.some((ip) => !resolvedClaimedIps.includes(ip)) ||
				resolvedStepIps.some((ip) => instructions[ip]?.opcode !== "ITERATOR_STEP") ||
				region.cost.score !== resolvedStepIps.length * 6 ||
				region.cost.metadataOperations !== resolvedStepIps.length
			) {
				throw coreRegionError(region.kind, "instruction or cost contract");
			}
			checkAdmission(region.kind, resolvedClaimedIps, admission);
			regions.push({
				kind: "iterator-result-virtualization",
				license: {
					guard: { dependencies: [], obligations: ["fallback", "materialize"] },
					genericTwin: "retained",
					materialization: "on-demand",
					admission,
				},
				representation: "virtual-iterator-result",
				composition: "overlay",
				anchors: resolvedAnchors,
				claimedIps: resolvedClaimedIps,
				controlFlow: {
					ordinaryBlockIps: ordinaryBlockIps as Array<number>,
					exceptionalHandlerIps: exceptionalHandlerIps as Array<number>,
				},
				cost: { ...region.cost },
				stepIps: resolvedStepIps,
				runtimeGuard: "exact-builtin-iterator-next",
				correspondence: "done-value-observation",
				fallback: "materialize-result-then-observe",
			});
			continue;
		}
		if (region.kind === "iterator-entry-pair-virtualization") {
			const anchors = region.anchors.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const claimedIps = region.claimedInstructions.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const ordinaryBlockIps = region.controlFlow.ordinaryBlocks.map((blockIndex) =>
				blockStartIps.get(blockIndex),
			);
			const exceptionalHandlerIps = region.controlFlow.exceptionalBlocks.map(
				(blockIndex) => blockStartIps.get(blockIndex),
			);
			const cursorInitializeIp = instructionIndexByTargetInstruction.get(
				region.cursorInitialize,
			);
			const outerStepIp = instructionIndexByTargetInstruction.get(region.outerStep);
			const innerInitializeIp = instructionIndexByTargetInstruction.get(
				region.innerInitialize,
			);
			const innerStepIps = region.innerSteps.map((step) =>
				instructionIndexByTargetInstruction.get(step),
			);
			const innerCloseIps = region.innerCloses.map((close) =>
				instructionIndexByTargetInstruction.get(close),
			);
			const obligations = [
				...new Set(region.license.guard.obligations.map(({ kind }) => kind)),
			].sort();
			const dependency = region.license.guard.dependencies[0];
			const vmDependency: VmSemanticDependency | undefined =
				dependency?.kind === "world" && dependency.fact === "primordials.locked"
					? { kind: "world", fact: "primordials.locked" }
					: dependency?.kind === "epoch" && dependency.family === "watched-methods"
						? { kind: "epoch", family: "watched-methods" }
						: undefined;
			const license = vmRegionLicense(
				[
					{
						dependencies: vmDependency === undefined ? [] : [vmDependency],
						obligations,
					},
				],
				"on-demand",
				admission,
			);
			if (
				license === undefined ||
				region.license.guard.dependencies.length !== 1 ||
				vmDependency === undefined ||
				obligations.length !== 2 ||
				obligations[0] !== "fallback" ||
				obligations[1] !== "materialize" ||
				region.license.genericTwin !== "retained" ||
				region.license.materialization !== "on-demand" ||
				region.license.admission.mode !== "capture" ||
				region.representation !== "virtual-iterator-entry-pair" ||
				region.composition !== "overlay" ||
				region.runtimeGuard !== "exact-entry-pair-cursor" ||
				region.correspondence !== "entry-pair-elements" ||
				region.stateSynchronization !== "authoritative-language-object" ||
				region.fallback !== "materialize-entry-pair-then-iterate" ||
				anchors.some((ip) => ip === undefined) ||
				claimedIps.some((ip) => ip === undefined) ||
				ordinaryBlockIps.some((ip) => ip === undefined) ||
				exceptionalHandlerIps.some((ip) => ip === undefined) ||
				cursorInitializeIp === undefined ||
				outerStepIp === undefined ||
				innerInitializeIp === undefined ||
				innerStepIps.length !== 2 ||
				innerStepIps.some((ip) => ip === undefined) ||
				innerCloseIps.some((ip) => ip === undefined)
			) {
				throw coreRegionError(region.kind, "entry-pair contract");
			}
			const resolvedAnchors = anchors as Array<number>;
			const resolvedClaimedIps = claimedIps as Array<number>;
			const resolvedInnerStepIps = innerStepIps as [number, number];
			const resolvedInnerCloseIps = innerCloseIps as Array<number>;
			const cursorInitialize = instructions[cursorInitializeIp];
			const outerStep = instructions[outerStepIp];
			const innerInitialize = instructions[innerInitializeIp];
			const payloadIps = [
				cursorInitializeIp,
				outerStepIp,
				innerInitializeIp,
				...resolvedInnerStepIps,
				...resolvedInnerCloseIps,
			];
			if (
				resolvedAnchors.length !== 2 ||
				resolvedAnchors[0] !== outerStepIp ||
				resolvedAnchors[1] !== innerInitializeIp ||
				new Set(payloadIps).size !== payloadIps.length ||
				payloadIps.length !== resolvedClaimedIps.length ||
				payloadIps.some((ip) => !resolvedClaimedIps.includes(ip)) ||
				cursorInitialize?.opcode !== "GET_ITERATOR" ||
				outerStep?.opcode !== "ITERATOR_STEP" ||
				outerStep.iterator !== cursorInitialize.iteratorDst ||
				outerStep.next !== cursorInitialize.nextDst ||
				innerInitialize?.opcode !== "GET_ITERATOR" ||
				innerInitialize.source !== outerStep.valueDst ||
				resolvedInnerStepIps.some((ip) => {
					const step = instructions[ip];
					return (
						step?.opcode !== "ITERATOR_STEP" ||
						step.iterator !== innerInitialize.iteratorDst ||
						step.next !== innerInitialize.nextDst
					);
				}) ||
				resolvedInnerCloseIps.some((ip) => {
					const close = instructions[ip];
					return (
						close?.opcode !== "ITERATOR_CLOSE" ||
						close.iterator !== innerInitialize.iteratorDst
					);
				}) ||
				region.cost.score !== 32 ||
				region.cost.metadataOperations !== payloadIps.length
			) {
				throw coreRegionError(region.kind, "entry-pair instruction contract");
			}
			checkAdmission(region.kind, resolvedClaimedIps, admission);
			regions.push({
				kind: "iterator-entry-pair-virtualization",
				license: { ...license, materialization: "on-demand" },
				representation: "virtual-iterator-entry-pair",
				composition: "overlay",
				anchors: resolvedAnchors,
				claimedIps: resolvedClaimedIps,
				controlFlow: {
					ordinaryBlockIps: ordinaryBlockIps as Array<number>,
					exceptionalHandlerIps: exceptionalHandlerIps as Array<number>,
				},
				cost: { ...region.cost },
				cursorInitializeIp,
				outerStepIp,
				innerInitializeIp,
				innerStepIps: resolvedInnerStepIps,
				innerCloseIps: resolvedInnerCloseIps,
				runtimeGuard: "exact-entry-pair-cursor",
				correspondence: "entry-pair-elements",
				stateSynchronization: "authoritative-language-object",
				fallback: "materialize-entry-pair-then-iterate",
			});
			continue;
		}
		if (region.kind === "numeric-fusion") {
			const anchors = region.anchors.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const claimedIps = region.claimedInstructions.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const ordinaryBlockIps = region.controlFlow.ordinaryBlocks.map((blockIndex) =>
				blockStartIps.get(blockIndex),
			);
			const pairs = region.pairs.map((pair) => ({
				...pair,
				firstIp: instructionIndexByTargetInstruction.get(pair.first),
				finishIp: instructionIndexByTargetInstruction.get(pair.finish),
			}));
			if (
				region.license.guard !== "structural" ||
				region.license.genericTwin !== "retained" ||
				region.license.materialization !== "none" ||
				VM_NUMERIC_FUSION_GUARDS[region.representation] === undefined ||
				region.composition !== "overlay" ||
				region.runtimeGuard !== VM_NUMERIC_FUSION_GUARDS[region.representation] ||
				region.controlFlow.ordinaryBlocks.length === 0 ||
				region.controlFlow.exceptionalBlocks.length !== 0 ||
				anchors.some((ip) => ip === undefined) ||
				claimedIps.some((ip) => ip === undefined) ||
				ordinaryBlockIps.some((ip) => ip === undefined) ||
				pairs.length === 0 ||
				pairs.length > 32 ||
				pairs.some((pair) => pair.firstIp === undefined || pair.finishIp === undefined)
			) {
				throw coreRegionError(region.kind, "structural contract");
			}
			const resolvedAnchors = anchors as Array<number>;
			const resolvedClaimedIps = claimedIps as Array<number>;
			const resolvedPairs = pairs as Array<
				(typeof pairs)[number] & { firstIp: number; finishIp: number }
			>;
			const bigIntWrapLeaves = region.bigIntWrapLeaves?.map((leaf): VmBigIntWrapLeaf => {
				const nodeIp = instructionIndexByTargetInstruction.get(leaf.node);
				const definitionIp = instructionIndexByTargetInstruction.get(leaf.definition);
				if (nodeIp === undefined || definitionIp === undefined)
					throw coreRegionError(region.kind, "missing leaf instruction");
				const common = { nodeIp, position: leaf.position, definitionIp };
				if (leaf.kind === "number-source") return { ...common, kind: leaf.kind };
				const definition = instructions[definitionIp];
				const value =
					definition?.opcode === "CREATE_BIGINT"
						? bigintConstants[definition.bigintIndex]
						: undefined;
				if (value === undefined)
					throw coreRegionError(region.kind, "missing leaf constant");
				return { ...common, kind: leaf.kind, bits: BigInt.asUintN(64, value) };
			});
			let carried: VmBigIntWrapCarry | undefined;
			if (region.carried !== undefined) {
				const { node, exitBlock, ...wrap } = region.carried;
				const nodeIp = instructionIndexByTargetInstruction.get(node);
				const exitIp = exitBlock === undefined ? undefined : blockStartIps.get(exitBlock);
				const register = node.registers[wrap.position + 1];
				if (
					nodeIp === undefined ||
					register === undefined ||
					(exitBlock !== undefined && exitIp === undefined)
				)
					throw coreRegionError(region.kind, "missing carried operand or exit");
				carried = {
					...wrap,
					nodeIp,
					register,
					...(exitIp === undefined ? {} : { exitIp }),
				};
			}
			// A chain's pairs share their link ips: each pair starts where the previous one finished.
			const payloadIps = [
				...resolvedPairs.map((pair) => pair.firstIp),
				resolvedPairs.at(-1)!.finishIp,
				...(bigIntWrapLeaves ?? []).flatMap((leaf) =>
					leaf.kind === "number-source" ? [leaf.definitionIp] : [],
				),
			];
			const startOperators = new Set([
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
			const finishOperators = new Set([
				...startOperators,
				"<",
				"<=",
				">",
				">=",
				"==",
				"!=",
				"===",
				"!==",
			]);
			let valid =
				resolvedAnchors.length === 2 &&
				resolvedAnchors[0] === resolvedPairs[0]!.firstIp &&
				resolvedAnchors[1] === resolvedPairs[0]!.finishIp &&
				new Set(payloadIps).size === payloadIps.length &&
				payloadIps.length === resolvedClaimedIps.length &&
				payloadIps.every((ip) => resolvedClaimedIps.includes(ip)) &&
				region.cost.score === resolvedPairs.length &&
				region.cost.metadataOperations === payloadIps.length &&
				(region.representation === "bigint-wrap-u64") ===
					(bigIntWrapLeaves !== undefined) &&
				vmBigIntWrapCarryIsValid(
					bytecode,
					{
						representation: region.representation,
						pairs: resolvedPairs,
						bigIntWrapLeaves,
						carried,
					},
					fn.registerRepresentations,
				) &&
				(bigIntWrapLeaves === undefined ||
					vmBigIntWrapLeavesAreValid(
						bytecode,
						resolvedPairs,
						bigIntWrapLeaves,
						bigintConstants,
					)) &&
				resolvedPairs.every(
					(pair, index) =>
						index === 0 || pair.firstIp === resolvedPairs[index - 1]!.finishIp,
				);
			for (const [index, pair] of resolvedPairs.entries()) {
				const first = instructions[pair.firstIp];
				const finish = instructions[pair.finishIp];
				if (region.representation === "bigint-wrap-u64") {
					if (
						pair.firstIp >= pair.finishIp ||
						!vmBigIntWrapPairIsValid(
							first,
							finish,
							pair.firstUsePosition,
							index === resolvedPairs.length - 1,
						)
					)
						valid = false;
					continue;
				}
				if (
					first?.opcode !== "BINARY" ||
					finish?.opcode !== "BINARY" ||
					!startOperators.has(first.operator) ||
					!finishOperators.has(finish.operator) ||
					(region.representation === "binary-pairs-truncating-i32" &&
						(!["+", "-"].includes(first.operator) ||
							!(
								index + 1 === resolvedPairs.length
									? ["&", "|", "^", "<<", ">>"]
									: ["+", "-"]
							).includes(finish.operator))) ||
					(pair.firstUsePosition !== 1 && pair.firstUsePosition !== 2) ||
					(pair.firstUsePosition === 1 ? finish.left : finish.right) !== first.dst ||
					pair.firstIp >= pair.finishIp
				) {
					valid = false;
				}
			}
			if (!valid) throw coreRegionError(region.kind, "instruction or cost contract");
			checkAdmission(region.kind, resolvedClaimedIps, admission);
			regions.push({
				kind: "numeric-fusion",
				license: {
					guard: { dependencies: [], obligations: ["fallback"] },
					genericTwin: "retained",
					materialization: "none",
					admission,
				},
				representation: region.representation,
				composition: "overlay",
				anchors: resolvedAnchors,
				claimedIps: resolvedClaimedIps,
				controlFlow: {
					ordinaryBlockIps: ordinaryBlockIps as Array<number>,
					exceptionalHandlerIps: [],
				},
				cost: { ...region.cost },
				runtimeGuard: region.runtimeGuard,
				pairs: resolvedPairs.map((pair) => ({
					firstIp: pair.firstIp,
					finishIp: pair.finishIp,
					firstUsePosition: pair.firstUsePosition,
				})),
				...(bigIntWrapLeaves === undefined ? {} : { bigIntWrapLeaves }),
				...(carried === undefined ? {} : { carried }),
			});
			continue;
		}
		if (region.kind === "stack-object-plan") {
			const guard =
				region.license.guard.dependencies.length === 0
					? {
							dependencies: [] as Array<VmSemanticDependency>,
							obligations: [
								...new Set(
									region.license.guard.obligations.map(
										(obligation): VmGuardObligation => obligation.kind,
									),
								),
							],
						}
					: lowerGuardPlan(region.license.guard);
			const aggregateClaims = region.claimedInstructions.map((instruction) =>
				instructionIndexByTargetInstruction.get(instruction),
			);
			const resolvedSites: Array<VmStackObjectPlanRegion["sites"][number]> = [];
			const payloadIps: Array<number> = [];
			if (guard === undefined) throw coreRegionError(region.kind, "unsupported guard");
			const needsMaterialization = region.sites.some(
				(site) => site.inheritedAccess !== undefined || site.materializations.length > 0,
			);
			if (!guard.obligations.includes("fallback")) {
				throw coreRegionError(region.kind, "guard obligations");
			}
			if (
				guard.obligations.includes("materialize") !== needsMaterialization ||
				region.license.materialization !== (needsMaterialization ? "on-demand" : "none")
			) {
				throw coreRegionError(region.kind, "materialization contract");
			}
			if (
				region.license.genericTwin !== "retained" ||
				region.representation !== "activation-local-fixed-shape-objects"
			) {
				throw coreRegionError(region.kind, "license or representation");
			}
			if (region.sites.length === 0 || region.sites.length > 256) {
				throw coreRegionError(region.kind, "site count");
			}
			if (
				region.anchors.length !== 1 ||
				region.anchors[0] !== region.sites[0]!.allocation
			) {
				throw coreRegionError(region.kind, "anchor");
			}
			if (region.controlFlow.exceptionalBlocks.length !== 0) {
				throw coreRegionError(region.kind, "exceptional control flow");
			}
			if (aggregateClaims.some((ip) => ip === undefined)) {
				throw coreRegionError(region.kind, "unmapped aggregate claim");
			}
			for (const site of region.sites) {
				const allocationIp = instructionIndexByTargetInstruction.get(site.allocation);
				const allocation =
					allocationIp === undefined ? undefined : instructions[allocationIp];
				const accesses = site.accesses.map((access) => {
					const ip = instructionIndexByTargetInstruction.get(access.instruction);
					const instruction = ip === undefined ? undefined : instructions[ip];
					return { ip, slot: access.slot, instruction };
				});
				const inheritedAccessIp =
					site.inheritedAccess === undefined
						? undefined
						: instructionIndexByTargetInstruction.get(site.inheritedAccess);
				const materializations = site.materializations.map((materialization) => ({
					ip: instructionIndexByTargetInstruction.get(materialization.instruction),
					kind: materialization.kind,
					...(materialization.values === undefined
						? {}
						: { values: materialization.values }),
				}));
				const keys =
					allocation === undefined ? undefined : stackObjectKeys(allocation, site);
				if (
					allocationIp === undefined ||
					keys === undefined ||
					keys.length !== site.slotCount ||
					accesses.some((access) => {
						const property = access.instruction;
						return (
							access.ip === undefined ||
							access.slot < 0 ||
							access.slot >= site.slotCount ||
							(property?.opcode !== "LOAD_PROPERTY_STATIC" &&
								property?.opcode !== "STORE_PROPERTY_STATIC" &&
								property?.opcode !== "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" &&
								property?.opcode !== "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT") ||
							keys[access.slot] !== property.stringIndex
						);
					}) ||
					(site.inheritedAccess !== undefined &&
						(inheritedAccessIp === undefined ||
							instructions[inheritedAccessIp]?.opcode !== "LOAD_PROPERTY_STATIC")) ||
					materializations.some(
						(materialization) =>
							materialization.ip === undefined ||
							(materialization.kind === "return"
								? instructions[materialization.ip]?.opcode !== "RETURN"
								: materialization.values === undefined ||
									materialization.values.length === 0 ||
									(materialization.kind === "lend" &&
										instructions[materialization.ip]?.opcode !== "CALL")),
					)
				) {
					throw coreRegionError(region.kind, "site instruction metadata");
				}
				const resolvedAccesses = accesses.map(({ ip, slot }) => ({
					ip: ip!,
					slot,
				}));
				const resolvedMaterializations =
					materializations as VmStackObjectPlanRegion["sites"][number]["materializations"];
				const sitePayload = [
					allocationIp,
					...resolvedAccesses.map((access) => access.ip),
					...(inheritedAccessIp === undefined ? [] : [inheritedAccessIp]),
					...claimedMaterializationIps(resolvedMaterializations),
				];
				if (new Set(sitePayload).size !== sitePayload.length || sitePayload.length > 64) {
					throw coreRegionError(region.kind, "site claim set");
				}
				payloadIps.push(...sitePayload);
				const resolvedSite: VmStackObjectPlanRegion["sites"][number] = {
					allocationIp,
					mode: site.mode,
					slotCount: site.slotCount,
					...(site.keys === undefined ? {} : { keys: site.keys }),
					accesses: resolvedAccesses,
					...(inheritedAccessIp === undefined ? {} : { inheritedAccessIp }),
					materializations: resolvedMaterializations,
				};
				validateNativeStackObject(instructions, resolvedSite, handlers);
				resolvedSites.push(resolvedSite);
			}
			const resolvedAggregateClaims = aggregateClaims as Array<number>;
			if (new Set(payloadIps).size !== payloadIps.length) {
				throw coreRegionError(region.kind, "overlapping site payloads");
			}
			if (new Set(resolvedAggregateClaims).size !== resolvedAggregateClaims.length) {
				throw coreRegionError(region.kind, "duplicate aggregate claims");
			}
			if (
				payloadIps.length !== resolvedAggregateClaims.length ||
				payloadIps.some((ip) => !resolvedAggregateClaims.includes(ip))
			) {
				throw coreRegionError(region.kind, "aggregate claim set");
			}
			if (payloadIps.some((ip) => claimedRegionInstructions.has(ip))) {
				throw coreRegionError(region.kind, "exclusive claims");
			}
			if (region.cost.metadataOperations !== payloadIps.length) {
				throw coreRegionError(region.kind, "metadata cost");
			}
			if (
				region.cost.score !==
				region.sites.reduce((total, site) => total + Math.max(1, site.slotCount), 0)
			) {
				throw coreRegionError(region.kind, "score cost");
			}
			const shards: Array<Array<VmStackObjectPlanRegion["sites"][number]>> = [];
			let shard: Array<VmStackObjectPlanRegion["sites"][number]> = [];
			let shardClaimCount = 0;
			for (const site of resolvedSites) {
				const claimCount =
					1 +
					site.accesses.length +
					(site.inheritedAccessIp === undefined ? 0 : 1) +
					claimedMaterializationIps(site.materializations).length;
				if (shard.length >= 8 || shardClaimCount + claimCount > 64) {
					shards.push(shard);
					shard = [];
					shardClaimCount = 0;
				}
				shard.push(site);
				shardClaimCount += claimCount;
			}
			if (shard.length > 0) shards.push(shard);
			if (shards.length > 32) {
				throw coreRegionError(region.kind, "wire region capacity");
			}
			for (const sites of shards) {
				const claimedIps = sites.flatMap((site) => [
					site.allocationIp,
					...site.accesses.map((access) => access.ip),
					...(site.inheritedAccessIp === undefined ? [] : [site.inheritedAccessIp]),
					...claimedMaterializationIps(site.materializations),
				]);
				for (const ip of claimedIps) claimedRegionInstructions.add(ip);
				checkAdmission(region.kind, claimedIps, admission);
				regions.push({
					kind: "stack-object-plan",
					license: {
						guard: guard,
						genericTwin: "retained",
						materialization: region.license.materialization,
						admission,
					},
					representation: "activation-local-fixed-shape-objects",
					anchors: sites.map((site) => site.allocationIp),
					claimedIps,
					controlFlow: {
						ordinaryBlockIps: claimedIps,
						exceptionalHandlerIps: [],
					},
					cost: {
						score: sites.reduce((total, site) => total + Math.max(1, site.slotCount), 0),
						metadataOperations: claimedIps.length,
					},
					sites,
				});
			}
			continue;
		}
		const guard = lowerGuardPlan(region.license.guard);
		const anchors = region.anchors.map((instruction) =>
			instructionIndexByTargetInstruction.get(instruction),
		);
		const claimedIps = region.claimedInstructions.map((instruction) =>
			instructionIndexByTargetInstruction.get(instruction),
		);
		const ordinaryBlockIps = region.controlFlow.ordinaryBlocks.map((block) =>
			blockStartIps.get(block),
		);
		const exceptionalHandlerIps = region.controlFlow.exceptionalBlocks.map((block) =>
			blockStartIps.get(block),
		);
		if (
			guard === undefined ||
			region.license.genericTwin !== "retained" ||
			anchors.some((ip) => ip === undefined) ||
			claimedIps.some((ip) => ip === undefined) ||
			ordinaryBlockIps.some((ip) => ip === undefined) ||
			region.controlFlow.ordinaryBlocks.length === 0 ||
			new Set(region.controlFlow.ordinaryBlocks).size !==
				region.controlFlow.ordinaryBlocks.length ||
			exceptionalHandlerIps.some((ip) => ip === undefined) ||
			(region.kind !== "regexp-iterator-projection" &&
				region.kind !== "string-span" &&
				region.kind !== "string-method-chain" &&
				region.kind !== "builtin-collection-call-chain" &&
				region.controlFlow.exceptionalBlocks.length !== 0) ||
			!Number.isSafeInteger(region.cost.score) ||
			region.cost.score <= 0 ||
			region.cost.score > 0xffff_ffff ||
			!Number.isSafeInteger(region.cost.metadataOperations) ||
			region.cost.metadataOperations <= 0 ||
			region.cost.metadataOperations > 96 ||
			region.claimedInstructions.length === 0 ||
			region.claimedInstructions.length > 96 ||
			region.controlFlow.ordinaryBlocks.length > 64 ||
			region.controlFlow.exceptionalBlocks.length > 64
		) {
			throw coreRegionError(region.kind, "license, control-flow, or cost contract");
		}
		const resolvedAnchors = anchors as Array<number>;
		const resolvedClaimedIps = claimedIps as Array<number>;
		const resolvedOrdinaryBlockIps = ordinaryBlockIps as Array<number>;
		const resolvedExceptionalHandlerIps = exceptionalHandlerIps as Array<number>;
		if (
			new Set(resolvedAnchors).size !== resolvedAnchors.length ||
			new Set(resolvedClaimedIps).size !== resolvedClaimedIps.length ||
			new Set(resolvedOrdinaryBlockIps).size !== resolvedOrdinaryBlockIps.length ||
			new Set(resolvedExceptionalHandlerIps).size !==
				resolvedExceptionalHandlerIps.length ||
			resolvedOrdinaryBlockIps.some((ip) => ip < 0 || ip >= instructions.length) ||
			resolvedExceptionalHandlerIps.some(
				(ip) =>
					ip < 0 ||
					ip >= instructions.length ||
					resolvedOrdinaryBlockIps.includes(ip) ||
					!handlers.some((handler) => handler.handlerIp === ip),
			) ||
			resolvedClaimedIps.some((ip) => {
				const active = handlers
					.filter((handler) => ip >= handler.startIp && ip < handler.endIp)
					.map((handler) => handler.handlerIp);
				return active.some(
					(handlerIp) => !resolvedExceptionalHandlerIps.includes(handlerIp),
				);
			}) ||
			resolvedExceptionalHandlerIps.some((handlerIp) =>
				resolvedClaimedIps.every(
					(ip) =>
						!handlers.some(
							(handler) =>
								handler.handlerIp === handlerIp &&
								ip >= handler.startIp &&
								ip < handler.endIp,
						),
				),
			) ||
			resolvedClaimedIps.some((ip) => claimedRegionInstructions.has(ip))
		) {
			throw coreRegionError(region.kind, "lowered control-flow or exclusive claims");
		}
		checkAdmission(region.kind, resolvedClaimedIps, admission);

		switch (region.kind) {
			case "regexp-exec-projection": {
				const callIp = resolvedAnchors[0];
				const firstLoadIp = resolvedAnchors[1];
				const propertyIp =
					region.property === undefined
						? -1
						: instructionIndexByTargetInstruction.get(region.property);
				const nullChecks = region.nullChecks.map((check) => ({
					comparisonIp: instructionIndexByTargetInstruction.get(check.comparison),
					nullIp: instructionIndexByTargetInstruction.get(check.nullValue),
				}));
				const lockedLiteral =
					region.lockedLiteral === undefined
						? undefined
						: {
								constructorIntrinsicIp: instructionIndexByTargetInstruction.get(
									region.lockedLiteral.constructorIntrinsic,
								),
								constructIp: instructionIndexByTargetInstruction.get(
									region.lockedLiteral.construct,
								),
							};
				const loads = region.loads.map((load) => {
					const consumer = load.consumer;
					return {
						ip: instructionIndexByTargetInstruction.get(load.instruction),
						keyIp:
							load.key === undefined
								? -1
								: instructionIndexByTargetInstruction.get(load.key),
						selector: load.selector,
						dst: load.instruction.registers[0],
						consumer:
							consumer === undefined
								? undefined
								: consumer.kind === "length"
									? {
											kind: consumer.kind,
											propertyIp: instructionIndexByTargetInstruction.get(
												consumer.property,
											),
										}
									: consumer.kind === "charCodeAtZero"
										? {
												kind: consumer.kind,
												methodIdentity: consumer.methodIdentity,
												propertyIp: instructionIndexByTargetInstruction.get(
													consumer.property,
												),
												callIp: instructionIndexByTargetInstruction.get(consumer.call),
												...(consumer.zero === undefined
													? {}
													: {
															zeroIp: instructionIndexByTargetInstruction.get(
																consumer.zero,
															),
														}),
											}
										: consumer.kind === "number"
											? {
													kind: consumer.kind,
													intrinsicIp:
														consumer.intrinsic === undefined
															? -1
															: instructionIndexByTargetInstruction.get(
																	consumer.intrinsic,
																),
													callIp: instructionIndexByTargetInstruction.get(consumer.call),
												}
											: {
													kind: consumer.kind,
													methodIdentity: consumer.methodIdentity,
													upperPropertyIp: instructionIndexByTargetInstruction.get(
														consumer.upperProperty,
													),
													upperCallIp: instructionIndexByTargetInstruction.get(
														consumer.upperCall,
													),
													lowerPropertyIp: instructionIndexByTargetInstruction.get(
														consumer.lowerProperty,
													),
													lowerIcIndex: propertyCacheIndex(consumer.lowerProperty),
													lowerCallIp: instructionIndexByTargetInstruction.get(
														consumer.lowerCall,
													),
													resultMoveIps: consumer.resultMoves.map((move) =>
														instructionIndexByTargetInstruction.get(move),
													),
													lengthPropertyIp: instructionIndexByTargetInstruction.get(
														consumer.lengthProperty,
													),
												},
					};
				});
				const unresolved =
					propertyIp === undefined ||
					nullChecks.some(
						(check) => check.comparisonIp === undefined || check.nullIp === undefined,
					) ||
					(lockedLiteral !== undefined &&
						(lockedLiteral.constructorIntrinsicIp === undefined ||
							lockedLiteral.constructIp === undefined)) ||
					loads.some(
						(load) =>
							load.ip === undefined ||
							load.keyIp === undefined ||
							(load.consumer !== undefined &&
								Object.values(load.consumer).some((value) => value === undefined)) ||
							(load.consumer?.kind === "asciiCaseLength" &&
								load.consumer.resultMoveIps.some((ip) => ip === undefined)),
					);
				if (
					unresolved ||
					region.representation !== "regexp-capture-spans" ||
					region.license.materialization !== "whole-region" ||
					!guard.obligations.includes("fallback") ||
					!guard.obligations.includes("materialize") ||
					region.lastIndexEffect !== "retained-call-twin" ||
					resolvedAnchors.length !== (loads.length === 0 ? 1 : 2) ||
					region.resultRegisters.length === 0
				) {
					throw coreRegionError(region.kind, "projection metadata");
				}
				const resolvedPropertyIp = propertyIp;
				const resolvedNullChecks = nullChecks as Array<{
					comparisonIp: number;
					nullIp: number;
				}>;
				const resolvedLockedLiteral = lockedLiteral as
					| { constructorIntrinsicIp: number; constructIp: number }
					| undefined;
				const resolvedLoads = loads as Array<
					VmRegExpExecProjectionRegion["loads"][number]
				>;
				const resultRegisters = [...new Set(region.resultRegisters)];
				const loweredCall = instructions[callIp!];
				const loweredProperty = instructions[resolvedPropertyIp];
				const aliases = new Set(resultRegisters);
				const staticPropertyMatches = (
					instruction: BytecodeInstruction | undefined,
					object: number,
					name: string,
				): instruction is Extract<
					BytecodeInstruction,
					{ opcode: "LOAD_PROPERTY_STATIC" }
				> =>
					instruction?.opcode === "LOAD_PROPERTY_STATIC" &&
					instruction.object === object &&
					String.fromCharCode(...(stringConstants[instruction.stringIndex] ?? [])) ===
						name;
				const expectedProjectedStringMethodIdentity = vmGuardIsWorldInvariant(guard)
					? "authority-invariant"
					: "runtime-guarded";
				let operationsValid =
					(loweredCall?.opcode === "CALL" || loweredCall?.opcode === "CALL_KNOWN") &&
					aliases.has(loweredCall.dst) &&
					loweredCall.arguments.length === 1 &&
					(loweredCall.opcode === "CALL_KNOWN"
						? loweredCall.operation === "RegExp.prototype.exec" &&
							!loweredCall.construct &&
							loweredCall.argumentMode === undefined &&
							resolvedPropertyIp === -1
						: ((guardedBuiltinCallOf(loweredCall)?.operation ===
								"RegExp.prototype.exec" &&
								staticPropertyMatches(loweredProperty, loweredCall.thisValue, "exec")) ||
								(loads.length === 0 &&
									resolvedNullChecks.length > 0 &&
									guardedBuiltinCallOf(loweredCall)?.operation ===
										"String.prototype.match" &&
									staticPropertyMatches(
										loweredProperty,
										loweredCall.thisValue,
										"match",
									))) &&
							loweredProperty.dst === loweredCall.callee);

				for (const check of resolvedNullChecks) {
					const comparison = instructions[check.comparisonIp];
					const nullValue = instructions[check.nullIp];
					if (
						comparison?.opcode !== "BINARY" ||
						(comparison.operator !== "===" && comparison.operator !== "!==") ||
						nullValue?.opcode !== "CREATE_NULL" ||
						(!aliases.has(comparison.left) && !aliases.has(comparison.right)) ||
						(comparison.left !== nullValue.dst && comparison.right !== nullValue.dst)
					) {
						operationsValid = false;
					}
				}
				for (const load of resolvedLoads) {
					if (
						!vmRegExpProjectionLoadMatches(
							instructions,
							load,
							aliases,
							new Set(region.groupsRegisters),
							stringConstants,
						)
					) {
						operationsValid = false;
						continue;
					}
					const consumer = load.consumer;
					if (consumer?.kind === "length") {
						const property = instructions[consumer.propertyIp];
						operationsValid &&= staticPropertyMatches(property, load.dst, "length");
					} else if (consumer?.kind === "charCodeAtZero") {
						const property = instructions[consumer.propertyIp];
						const call = instructions[consumer.callIp];
						const argument =
							call?.opcode === "CALL" && call.arguments[0] !== undefined
								? decodeVmValueOperand(call.arguments[0])
								: undefined;
						const zero =
							consumer.zeroIp === undefined ? undefined : instructions[consumer.zeroIp];
						const zeroArgument =
							argument?.kind === "number" && Object.is(argument.value, 0)
								? true
								: argument?.kind === "register" &&
									zero?.opcode === "CREATE_NUMBER" &&
									Object.is(zero.value, 0) &&
									argument.register === zero.dst;
						operationsValid &&=
							consumer.methodIdentity === expectedProjectedStringMethodIdentity &&
							staticPropertyMatches(property, load.dst, "charCodeAt") &&
							call?.opcode === "CALL" &&
							call.callee === property.dst &&
							call.thisValue === load.dst &&
							call.arguments.length === 1 &&
							zeroArgument;
					} else if (consumer?.kind === "number") {
						const intrinsic = instructions[consumer.intrinsicIp];
						const call = instructions[consumer.callIp];
						const argument =
							(call?.opcode === "CALL" || call?.opcode === "CALL_KNOWN") &&
							call.arguments[0] !== undefined
								? decodeVmValueOperand(call.arguments[0])
								: undefined;
						operationsValid &&=
							(call?.opcode === "CALL" || call?.opcode === "CALL_KNOWN") &&
							(call.opcode === "CALL_KNOWN"
								? call.operation === "Number" &&
									!call.construct &&
									call.argumentMode === undefined &&
									consumer.intrinsicIp === -1
								: intrinsic?.opcode === "LOAD_INTRINSIC" &&
									intrinsic.intrinsic === "Number" &&
									call.callee === intrinsic.dst) &&
							call.arguments.length === 1 &&
							argument?.kind === "register" &&
							argument.register === load.dst;
					} else if (consumer?.kind === "asciiCaseLength") {
						const upperProperty = instructions[consumer.upperPropertyIp];
						const upperCall = instructions[consumer.upperCallIp];
						const lowerProperty = instructions[consumer.lowerPropertyIp];
						const lowerCall = instructions[consumer.lowerCallIp];
						let lowerResult = lowerCall?.opcode === "CALL" ? lowerCall.dst : -1;
						let movesValid = lowerResult >= 0;
						for (const ip of consumer.resultMoveIps) {
							const move = instructions[ip];
							if (move?.opcode !== "MOVE" || move.src !== lowerResult) {
								movesValid = false;
								break;
							}
							lowerResult = move.dst;
						}
						const lengthProperty = instructions[consumer.lengthPropertyIp];
						operationsValid &&=
							consumer.methodIdentity === expectedProjectedStringMethodIdentity &&
							staticPropertyMatches(upperProperty, load.dst, "toUpperCase") &&
							upperCall?.opcode === "CALL" &&
							upperCall.callee === upperProperty.dst &&
							upperCall.thisValue === load.dst &&
							upperCall.arguments.length === 0 &&
							staticPropertyMatches(lowerProperty, upperCall.dst, "toLowerCase") &&
							lowerCall?.opcode === "CALL" &&
							lowerCall.callee === lowerProperty.dst &&
							lowerCall.thisValue === upperCall.dst &&
							lowerCall.arguments.length === 0 &&
							movesValid &&
							staticPropertyMatches(lengthProperty, lowerResult, "length");
					}
				}
				if (resolvedLockedLiteral !== undefined) {
					const intrinsic = instructions[resolvedLockedLiteral.constructorIntrinsicIp];
					const construct = instructions[resolvedLockedLiteral.constructIp];
					operationsValid &&=
						guard.dependencies.every((dependency) => dependency.kind === "world") &&
						((intrinsic?.opcode === "LOAD_INTRINSIC" &&
							intrinsic.intrinsic === "RegExp") ||
							(intrinsic?.opcode === "LOAD_PRIMORDIAL" &&
								primordialNodeAt(intrinsic.nodeIndex)?.[0] === "RegExp")) &&
						(construct?.opcode === "CONSTRUCT"
							? construct.callee === intrinsic.dst
							: construct?.opcode === "CALL_KNOWN" &&
								construct.operation === "RegExp" &&
								construct.construct === true &&
								construct.argumentMode === undefined &&
								construct.thisValue === intrinsic.dst) &&
						(construct?.opcode === "CONSTRUCT" || construct?.opcode === "CALL_KNOWN") &&
						construct.dst ===
							(loweredCall?.opcode === "CALL" || loweredCall?.opcode === "CALL_KNOWN"
								? loweredCall.thisValue
								: -1);
				}
				const payloadIps = new Set<number>(
					[resolvedPropertyIp, callIp!].filter((ip) => ip >= 0),
				);
				for (const check of resolvedNullChecks) {
					payloadIps.add(check.comparisonIp);
					payloadIps.add(check.nullIp);
				}
				if (resolvedLockedLiteral !== undefined) {
					payloadIps.add(resolvedLockedLiteral.constructorIntrinsicIp);
					payloadIps.add(resolvedLockedLiteral.constructIp);
				}
				for (const load of resolvedLoads) {
					payloadIps.add(load.ip);
					if (load.keyIp >= 0) payloadIps.add(load.keyIp);
					const consumer = load.consumer;
					if (consumer?.kind === "length") payloadIps.add(consumer.propertyIp);
					else if (consumer?.kind === "charCodeAtZero") {
						payloadIps.add(consumer.propertyIp);
						payloadIps.add(consumer.callIp);
						if (consumer.zeroIp !== undefined) payloadIps.add(consumer.zeroIp);
					} else if (consumer?.kind === "number") {
						if (consumer.intrinsicIp >= 0) payloadIps.add(consumer.intrinsicIp);
						payloadIps.add(consumer.callIp);
					} else if (consumer?.kind === "asciiCaseLength") {
						payloadIps.add(consumer.upperPropertyIp);
						payloadIps.add(consumer.upperCallIp);
						payloadIps.add(consumer.lowerPropertyIp);
						payloadIps.add(consumer.lowerCallIp);
						for (const ip of consumer.resultMoveIps) payloadIps.add(ip);
						payloadIps.add(consumer.lengthPropertyIp);
					}
				}
				if (
					!operationsValid ||
					(loweredCall?.opcode !== "CALL" && loweredCall?.opcode !== "CALL_KNOWN") ||
					!vmPropertyPlacementHolds(
						region.propertyPlacement,
						resolvedPropertyIp,
						callIp!,
						instructions,
						handlers,
					) ||
					(region.propertyPlacement === "call-fallback" &&
						resolvedLockedLiteral === undefined) ||
					firstLoadIp !== resolvedLoads[0]?.ip ||
					resultRegisters.some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					) ||
					region.groupsRegisters.length > 96 ||
					new Set(region.groupsRegisters).size !== region.groupsRegisters.length ||
					region.groupsRegisters.some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					) ||
					resolvedLoads.length > 8 ||
					new Set(resolvedLoads.map((load) => load.ip)).size !== resolvedLoads.length ||
					region.cost.metadataOperations !== payloadIps.size ||
					payloadIps.size !== resolvedClaimedIps.length ||
					resolvedClaimedIps.some((ip) => !payloadIps.has(ip))
				) {
					throw coreRegionError(region.kind, "instruction, register, or claim contract");
				}
				for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
				regions.push({
					kind: "regexp-exec-projection",
					license: {
						guard,
						genericTwin: "retained",
						materialization: "whole-region",
						admission,
					},
					representation: "regexp-capture-spans",
					anchors: resolvedAnchors,
					claimedIps: resolvedClaimedIps,
					controlFlow: {
						ordinaryBlockIps: resolvedOrdinaryBlockIps,
						exceptionalHandlerIps: [],
					},
					cost: region.cost,
					propertyIp: resolvedPropertyIp,
					propertyPlacement: region.propertyPlacement,
					callIp: callIp!,
					lockedFreshLiteral: resolvedLockedLiteral !== undefined,
					...(resolvedLockedLiteral === undefined
						? {}
						: { lockedLiteral: resolvedLockedLiteral }),
					callee: loweredCall.opcode === "CALL" ? loweredCall.callee : -1,
					receiver: loweredCall.thisValue,
					input: loweredCall.arguments[0]!,
					result: loweredCall.dst,
					resultRegisters,
					groupsRegisters: region.groupsRegisters,
					nullChecks: resolvedNullChecks,
					lastIndexEffect: "retained-call-twin",
					loads: resolvedLoads,
				});
				break;
			}
			case "regexp-iterator-projection": {
				const stepIp = resolvedAnchors[0];
				const doneBranchIp = resolvedAnchors[1];
				const firstLoadIp = resolvedAnchors[2];
				const exitIp = blockStartIps.get(region.exitBlock);
				const loads = region.loads.map((load) => ({
					ip: instructionIndexByTargetInstruction.get(load.instruction),
					keyIp: instructionIndexByTargetInstruction.get(load.key),
					captureIndex: load.captureIndex,
					dst: load.instruction.registers[0],
					numberIntrinsicIp:
						load.numberIntrinsic === undefined
							? -1
							: instructionIndexByTargetInstruction.get(load.numberIntrinsic),
					numberCallIp: instructionIndexByTargetInstruction.get(load.numberCall),
				}));
				if (
					region.representation !== "regexp-iterator-capture-spans" ||
					region.license.materialization !== "on-demand" ||
					!guard.obligations.includes("fallback") ||
					!guard.obligations.includes("materialize") ||
					region.statefulEffect !== "iterator-last-index-retained-step" ||
					region.runtimeGuard !== "exact-brand-next-realm-regexp" ||
					resolvedAnchors.length !== 3 ||
					exitIp === undefined ||
					region.resultRegisters.length === 0 ||
					loads.some(
						(load) =>
							load.ip === undefined ||
							load.keyIp === undefined ||
							load.numberIntrinsicIp === undefined ||
							load.numberCallIp === undefined,
					)
				) {
					throw coreRegionError(region.kind, "projection metadata");
				}
				const resolvedLoads = loads as Array<
					VmRegExpIteratorProjectionRegion["loads"][number]
				>;
				const resultRegisters = [...new Set(region.resultRegisters)];
				const step = instructions[stepIp!];
				const doneBranch = instructions[doneBranchIp!];
				const aliases = new Set(resultRegisters);
				let operationsValid =
					step?.opcode === "ITERATOR_STEP" &&
					aliases.has(step.valueDst) &&
					doneBranch?.opcode === "JUMP_IF" &&
					// Encoding only: Core certifies the step as the last instruction of its
					// block and the branch as that block's terminator, so the two must be
					// emitted back to back. Both are named anchors; this rejects a mismatch
					// instead of discovering the region from the distance.
					doneBranchIp === stepIp! + 1 &&
					doneBranch.cond === step.doneDst &&
					targetCopyEdgeReaches(bytecode, doneBranch.targetIp, exitIp);
				for (const load of resolvedLoads) {
					const capture = instructions[load.ip];
					const key = instructions[load.keyIp];
					const intrinsic = instructions[load.numberIntrinsicIp];
					const numberCall = instructions[load.numberCallIp];
					const argument =
						(numberCall?.opcode === "CALL" || numberCall?.opcode === "CALL_KNOWN") &&
						numberCall.arguments[0] !== undefined
							? decodeVmValueOperand(numberCall.arguments[0])
							: undefined;
					operationsValid &&=
						capture?.opcode === "LOAD_PROPERTY" &&
						aliases.has(capture.object) &&
						capture.dst === load.dst &&
						key?.opcode === "CREATE_NUMBER" &&
						key.dst === capture.key &&
						key.value === load.captureIndex &&
						Number.isInteger(load.captureIndex) &&
						load.captureIndex > 0 &&
						load.captureIndex <= 0xffff &&
						(numberCall?.opcode === "CALL" || numberCall?.opcode === "CALL_KNOWN") &&
						(numberCall.opcode === "CALL_KNOWN"
							? numberCall.operation === "Number" &&
								!numberCall.construct &&
								numberCall.argumentMode === undefined &&
								load.numberIntrinsicIp === -1
							: intrinsic?.opcode === "LOAD_INTRINSIC" &&
								intrinsic.intrinsic === "Number" &&
								numberCall.callee === intrinsic.dst) &&
						numberCall.arguments.length === 1 &&
						argument?.kind === "register" &&
						argument.register === load.dst;
				}
				const payloadIps = new Set<number>([stepIp!, doneBranchIp!]);
				for (const load of resolvedLoads) {
					payloadIps.add(load.ip);
					payloadIps.add(load.keyIp);
					if (load.numberIntrinsicIp >= 0) payloadIps.add(load.numberIntrinsicIp);
					payloadIps.add(load.numberCallIp);
				}
				if (
					!operationsValid ||
					step?.opcode !== "ITERATOR_STEP" ||
					firstLoadIp !== resolvedLoads[0]?.ip ||
					resultRegisters.some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					) ||
					resolvedLoads.length === 0 ||
					resolvedLoads.length > 8 ||
					new Set(resolvedLoads.map((load) => load.captureIndex)).size !==
						resolvedLoads.length ||
					region.cost.metadataOperations !== payloadIps.size ||
					payloadIps.size !== resolvedClaimedIps.length ||
					resolvedClaimedIps.some((ip) => !payloadIps.has(ip))
				) {
					throw coreRegionError(region.kind, "instruction, register, or claim contract");
				}
				for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
				regions.push({
					kind: "regexp-iterator-projection",
					license: {
						guard,
						genericTwin: "retained",
						materialization: "on-demand",
						admission,
					},
					representation: "regexp-iterator-capture-spans",
					anchors: resolvedAnchors,
					claimedIps: resolvedClaimedIps,
					controlFlow: {
						ordinaryBlockIps: resolvedOrdinaryBlockIps,
						exceptionalHandlerIps: resolvedExceptionalHandlerIps,
					},
					cost: region.cost,
					stepIp: stepIp!,
					doneBranchIp: doneBranchIp!,
					exitIp,
					iterator: step.iterator,
					next: step.next,
					value: step.valueDst,
					done: step.doneDst,
					resultRegisters,
					statefulEffect: "iterator-last-index-retained-step",
					runtimeGuard: "exact-brand-next-realm-regexp",
					loads: resolvedLoads,
				});
				break;
			}
			case "string-span": {
				const callIp = resolvedAnchors[0]!;
				const call = instructions[callIp];
				if (call?.opcode !== "CALL" && call?.opcode !== "CALL_KNOWN")
					throw coreRegionError(region.kind, "producer");
				const span: VmStringSpanRegion = {
					kind: "string-span",
					rangeOperation: region.rangeOperation,
					license: {
						guard,
						genericTwin: "retained",
						materialization: "on-demand",
						admission,
					},
					representation: "primitive-string-span",
					anchors: resolvedAnchors,
					claimedIps: resolvedClaimedIps,
					controlFlow: {
						ordinaryBlockIps: resolvedOrdinaryBlockIps,
						exceptionalHandlerIps: resolvedExceptionalHandlerIps,
					},
					cost: region.cost,
					propertyIp:
						region.property === undefined
							? -1
							: instructionIndexByTargetInstruction.get(region.property)!,
					propertyPlacement: region.propertyPlacement,
					builtinIdentities: region.builtinIdentities,
					callIp,
					receiver: call.thisValue,
					resultRegisters: region.resultRegisters,
					consumers: region.consumers.map((consumer) => ({
						ip: instructionIndexByTargetInstruction.get(consumer.instruction)!,
						value: consumer.value,
						kind: consumer.kind,
					})),
				};
				validateNativeStringSpan(instructions, span, stringConstants, handlers);
				for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
				regions.push(span);
				break;
			}
			case "string-method-chain": {
				const propertyIp = instructionIndexByTargetInstruction.get(region.property);
				const callIp = instructionIndexByTargetInstruction.get(region.call);
				const propertyIcIndex = propertyCacheIndex(region.property);
				const property = propertyIp === undefined ? undefined : instructions[propertyIp];
				const call = callIp === undefined ? undefined : instructions[callIp];
				const expectedMethodIdentity = vmGuardIsWorldInvariant(guard)
					? "authority-invariant"
					: "runtime-guarded";
				const payloadIps = new Set([propertyIp, callIp]);
				if (
					region.representation !== "captured-string-method" ||
					region.license.materialization !== "none" ||
					region.license.admission.mode !== "capture" ||
					region.runtimeGuard !== "primitive-string-receiver" ||
					region.evaluationOrder !== "capture-property-before-arguments" ||
					region.methodIdentity !== expectedMethodIdentity ||
					propertyIp === undefined ||
					callIp === undefined ||
					propertyIcIndex === undefined ||
					property?.opcode !== "LOAD_PROPERTY_STATIC" ||
					String.fromCharCode(...(stringConstants[property.stringIndex] ?? [])) !==
						region.operation.split(".").at(-1) ||
					call?.opcode !== "CALL" ||
					!vmStringMethodChainAdmitsCall(
						(() => {
							const plan = nativePlanOf(call);
							return plan?.kind === "call" ? plan : undefined;
						})(),
						region.operation,
					) ||
					(region.operation === "String.prototype.charCodeAt" &&
						call.arguments.length > 1) ||
					property.dst !== call.callee ||
					property.object !== call.thisValue ||
					resolvedAnchors.length !== 2 ||
					resolvedAnchors[0] !== propertyIp ||
					resolvedAnchors[1] !== callIp ||
					payloadIps.size !== 2 ||
					resolvedClaimedIps.length !== 2 ||
					resolvedClaimedIps.some((ip) => !payloadIps.has(ip)) ||
					region.cost.metadataOperations !== 2
				) {
					throw coreRegionError(region.kind, "instruction or claim contract");
				}
				for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
				regions.push({
					kind: "string-method-chain",
					license: {
						guard,
						genericTwin: "retained",
						materialization: "none",
						admission,
					},
					representation: "captured-string-method",
					anchors: resolvedAnchors,
					claimedIps: resolvedClaimedIps,
					controlFlow: {
						ordinaryBlockIps: resolvedOrdinaryBlockIps,
						exceptionalHandlerIps: resolvedExceptionalHandlerIps,
					},
					cost: region.cost,
					propertyIp,
					callIp,
					operation: region.operation,
					methodIdentity: region.methodIdentity,
					runtimeGuard: "primitive-string-receiver",
					evaluationOrder: "capture-property-before-arguments",
					propertyIcIndex,
					callee: call.callee,
					receiver: call.thisValue,
					result: call.dst,
				});
				break;
			}
			case "builtin-collection-call-chain": {
				const propertyIp = instructionIndexByTargetInstruction.get(region.property);
				const callIp = instructionIndexByTargetInstruction.get(region.call);
				const propertyIcIndex = propertyCacheIndex(region.property);
				const property = propertyIp === undefined ? undefined : instructions[propertyIp];
				const call = callIp === undefined ? undefined : instructions[callIp];
				const callPlan =
					call === undefined
						? undefined
						: (() => {
								const plan = nativePlanOf(call);
								return plan?.kind === "call" ? plan : undefined;
							})();
				const payloadIps = new Set([propertyIp, callIp]);
				if (
					region.representation !== "captured-collection-method" ||
					region.license.materialization !== "none" ||
					region.license.admission.mode !== "capture" ||
					region.runtimeGuard !== "exact-collection-method" ||
					(region.calleeGuard !== "required" &&
						(region.calleeGuard !== "elided" ||
							guard.dependencies.length !== 1 ||
							guard.dependencies[0]?.kind !== "world" ||
							guard.dependencies[0].fact !== "primordials.locked" ||
							callPlan?.exactCollectionReceiver !== region.operation.split(".")[0])) ||
					region.evaluationOrder !== "capture-property-before-arguments" ||
					propertyIp === undefined ||
					callIp === undefined ||
					propertyIcIndex === undefined ||
					property?.opcode !== "LOAD_PROPERTY_STATIC" ||
					String.fromCharCode(...(stringConstants[property.stringIndex] ?? [])) !==
						region.operation.split(".").at(-1) ||
					call?.opcode !== "CALL" ||
					!vmCallProvesBuiltin(callPlan, region.operation) ||
					property.dst !== call.callee ||
					property.object !== call.thisValue ||
					resolvedAnchors.length !== 2 ||
					resolvedAnchors[0] !== propertyIp ||
					resolvedAnchors[1] !== callIp ||
					payloadIps.size !== 2 ||
					resolvedClaimedIps.length !== 2 ||
					resolvedClaimedIps.some((ip) => !payloadIps.has(ip)) ||
					region.cost.score !== 14 ||
					region.cost.metadataOperations !== 2
				) {
					throw coreRegionError(region.kind, "instruction or claim contract");
				}
				for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
				regions.push({
					kind: "builtin-collection-call-chain",
					license: {
						guard,
						genericTwin: "retained",
						materialization: "none",
						admission,
					},
					representation: "captured-collection-method",
					anchors: resolvedAnchors,
					claimedIps: resolvedClaimedIps,
					controlFlow: {
						ordinaryBlockIps: resolvedOrdinaryBlockIps,
						exceptionalHandlerIps: resolvedExceptionalHandlerIps,
					},
					cost: region.cost,
					propertyIp,
					callIp,
					operation: region.operation,
					runtimeGuard: "exact-collection-method",
					calleeGuard: region.calleeGuard,
					evaluationOrder: "capture-property-before-arguments",
					propertyIcIndex,
					callee: call.callee,
					receiver: call.thisValue,
					result: call.dst,
				});
				break;
			}
			case "string-split-projection": {
				const callIp = resolvedAnchors[0];
				const firstLoadIp = resolvedAnchors[1];
				const propertyIp =
					region.property === undefined
						? -1
						: instructionIndexByTargetInstruction.get(region.property);
				const separatorIp = instructionIndexByTargetInstruction.get(region.separator);
				const loads = region.loads.map((load) => ({
					ip: instructionIndexByTargetInstruction.get(load.instruction),
					kind: load.kind,
					...(load.kind === "element"
						? {
								index: load.index,
								keyIp: instructionIndexByTargetInstruction.get(load.key),
							}
						: {}),
					dst: load.instruction.registers[0],
				}));
				if (
					region.representation !== "projected-elements" ||
					region.license.materialization !== "whole-region" ||
					!guard.obligations.includes("fallback") ||
					!guard.obligations.includes("materialize") ||
					resolvedAnchors.length !== 2 ||
					firstLoadIp !== loads[0]?.ip ||
					propertyIp === undefined ||
					separatorIp === undefined ||
					loads.some(
						(load) =>
							load.ip === undefined ||
							(load.kind === "element" && load.keyIp === undefined),
					)
				) {
					throw coreRegionError(region.kind, "projection metadata");
				}
				const loweredCall = instructions[callIp!];
				const loweredProperty = propertyIp < 0 ? undefined : instructions[propertyIp];
				const loweredSeparator = instructions[separatorIp];
				const resultRegisters = [...new Set(region.resultRegisters)];
				const resolvedLoads = loads as Array<{
					ip: number;
					kind: "element" | "length";
					index?: number;
					keyIp?: number;
					dst: number;
				}>;
				resolvedLoads.sort((left, right) => left.ip - right.ip);
				const stringConstantEquals = (index: number, value: string): boolean => {
					const constant = stringConstants[index];
					return (
						constant?.length === value.length &&
						constant.every((codeUnit, offset) => codeUnit === value.charCodeAt(offset))
					);
				};
				// Core names the exact producers because flattened order cannot distinguish
				// register definitions on mutually exclusive CFG paths after allocation.
				const guardMatchesCall = (callGuard: VmGuardPlan | undefined): boolean => {
					const regionDependency = guard.dependencies[0];
					const callDependency = callGuard?.dependencies[0];
					return (
						guard.dependencies.length === 1 &&
						callGuard?.dependencies.length === 1 &&
						callGuard.obligations.length === 1 &&
						callGuard.obligations[0] === "fallback" &&
						regionDependency?.kind === callDependency?.kind &&
						(regionDependency?.kind === "world"
							? callDependency?.kind === "world" &&
								regionDependency.fact === callDependency.fact
							: regionDependency?.kind === "epoch" &&
								callDependency?.kind === "epoch" &&
								regionDependency.family === callDependency.family)
					);
				};
				const callMatches =
					loweredCall?.opcode === "CALL"
						? guardMatchesCall(guardedBuiltinCallOf(loweredCall)?.guard) &&
							(guard.dependencies[0]?.kind === "world" ||
								(guard.dependencies[0]?.kind === "epoch" &&
									guard.dependencies[0]?.family === "watched-methods")) &&
							propertyIp >= 0 &&
							loweredProperty?.opcode === "LOAD_PROPERTY_STATIC" &&
							loweredProperty.dst === loweredCall.callee &&
							loweredProperty.object === loweredCall.thisValue &&
							stringConstantEquals(loweredProperty.stringIndex, "split") &&
							guardedBuiltinCallOf(loweredCall)?.operation === "String.prototype.split"
						: loweredCall?.opcode === "CALL_KNOWN" &&
							guard.dependencies.length === 1 &&
							guard.dependencies[0]?.kind === "world" &&
							propertyIp === -1 &&
							loweredCall.operation === "String.prototype.split";
				const expectedSplitIdentity =
					loweredCall?.opcode === "CALL_KNOWN" ||
					(loweredCall?.opcode === "CALL" &&
						guardedBuiltinCallOf(loweredCall) !== undefined &&
						vmGuardIsWorldInvariant(guardedBuiltinCallOf(loweredCall)!.guard))
						? "authority-invariant"
						: "runtime-guarded";
				const separator =
					(loweredCall?.opcode === "CALL" || loweredCall?.opcode === "CALL_KNOWN") &&
					loweredCall.arguments.length === 1
						? decodeVmValueOperand(loweredCall.arguments[0]!)
						: undefined;
				const separatorMatches =
					separator?.kind === "string"
						? separator.index === region.separatorStringIndex
						: separator?.kind === "register" &&
							loweredSeparator?.opcode === "CREATE_STRING" &&
							loweredSeparator.dst === separator.register &&
							loweredSeparator.stringIndex === region.separatorStringIndex;
				const elementLoads = resolvedLoads.filter((load) => load.kind === "element");
				const lengthLoads = resolvedLoads.filter((load) => load.kind === "length");
				const aliases = new Set(resultRegisters);
				let operationsValid = true;
				for (const load of resolvedLoads) {
					const lowered = instructions[load.ip];
					if (
						(lowered?.opcode !== "LOAD_PROPERTY" &&
							lowered?.opcode !== "LOAD_PROPERTY_STATIC") ||
						!aliases.has(lowered.object) ||
						lowered.dst !== load.dst
					) {
						operationsValid = false;
						break;
					}
					if (load.kind === "element") {
						const key = load.keyIp === undefined ? undefined : instructions[load.keyIp];
						if (
							lowered.opcode !== "LOAD_PROPERTY" ||
							!Number.isInteger(load.index) ||
							load.index! < 0 ||
							load.index! > 0xffff ||
							key?.opcode !== "CREATE_NUMBER" ||
							key.dst !== lowered.key ||
							key.value !== load.index
						) {
							operationsValid = false;
							break;
						}
					} else if (
						lowered.opcode !== "LOAD_PROPERTY_STATIC" ||
						load.index !== undefined ||
						!stringConstantEquals(lowered.stringIndex, "length")
					) {
						operationsValid = false;
						break;
					}
				}
				const payloadIps = [
					...(propertyIp < 0 ? [] : [propertyIp]),
					separatorIp,
					callIp!,
					...resolvedLoads.flatMap((load) =>
						load.keyIp === undefined ? [load.ip] : [load.keyIp, load.ip],
					),
				];
				if (
					!callMatches ||
					loweredCall === undefined ||
					(loweredCall.opcode !== "CALL" && loweredCall.opcode !== "CALL_KNOWN") ||
					loweredCall.arguments.length !== 1 ||
					resultRegisters.length === 0 ||
					!resultRegisters.includes(loweredCall.dst) ||
					resultRegisters.some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					) ||
					!separatorMatches ||
					region.splitIdentity !== expectedSplitIdentity ||
					!vmPropertyPlacementHolds(
						region.propertyPlacement,
						propertyIp,
						callIp!,
						instructions,
						handlers,
					) ||
					(region.propertyPlacement === "call-fallback" &&
						region.splitIdentity !== "authority-invariant") ||
					region.separatorStringIndex < 0 ||
					(stringConstants[region.separatorStringIndex]?.length ?? 0) === 0 ||
					resolvedLoads.length === 0 ||
					elementLoads.length > 8 ||
					lengthLoads.length > CORE_STRING_SPLIT_LENGTH_READ_LIMIT ||
					new Set(elementLoads.map((load) => load.index)).size !== elementLoads.length ||
					!operationsValid ||
					region.cost.metadataOperations !== payloadIps.length ||
					new Set(payloadIps).size !== payloadIps.length ||
					payloadIps.length !== resolvedClaimedIps.length ||
					payloadIps.some((ip) => !resolvedClaimedIps.includes(ip))
				) {
					throw coreRegionError(region.kind, "instruction, register, or claim contract");
				}
				for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
				regions.push({
					kind: "string-split-projection",
					license: {
						guard,
						genericTwin: "retained",
						materialization: "whole-region",
						admission,
					},
					representation: "projected-elements",
					// Mutually exclusive blocks can have different Core and VM order.
					anchors: [callIp!, resolvedLoads[0]!.ip],
					claimedIps: resolvedClaimedIps,
					controlFlow: {
						ordinaryBlockIps: resolvedOrdinaryBlockIps,
						exceptionalHandlerIps: [],
					},
					cost: region.cost,
					propertyIp,
					propertyPlacement: region.propertyPlacement,
					splitIdentity: region.splitIdentity,
					callIp: callIp!,
					callee: loweredCall.opcode === "CALL" ? loweredCall.callee : -1,
					receiver: loweredCall.thisValue,
					separatorIp,
					separatorStringIndex: region.separatorStringIndex,
					resultRegisters,
					loads: resolvedLoads as VmStringSplitProjectionRegion["loads"],
				});
				break;
			}
			case "string-split-cursor": {
				const callIp = resolvedAnchors[0];
				const headerBranchIp = resolvedAnchors[1];
				const lengthIp = resolvedAnchors[2];
				const backedgeIp = resolvedAnchors[3];
				const propertyIp =
					region.property === undefined
						? -1
						: instructionIndexByTargetInstruction.get(region.property);
				const elementIp = instructionIndexByTargetInstruction.get(region.element);
				const trimPropertyIp = instructionIndexByTargetInstruction.get(
					region.trimProperty,
				);
				const trimCallIp = instructionIndexByTargetInstruction.get(region.trimCall);
				const compareIp = instructionIndexByTargetInstruction.get(region.compare);
				const advanceIp =
					region.advance === undefined
						? undefined
						: instructionIndexByTargetInstruction.get(region.advance);
				const incrementIp = instructionIndexByTargetInstruction.get(region.increment);
				const exitIp = blockStartIps.get(region.exitBlock);
				const trimIcIndex = propertyCacheIndex(region.trimProperty);
				const primitiveStringLengthIps = region.primitiveStringLengths.map((load) =>
					instructionIndexByTargetInstruction.get(load),
				);
				if (
					region.representation !== "split-cursor-spans" ||
					region.license.materialization !== "on-demand" ||
					!guard.obligations.includes("fallback") ||
					!guard.obligations.includes("materialize") ||
					resolvedAnchors.length !== 4 ||
					propertyIp === undefined ||
					elementIp === undefined ||
					trimPropertyIp === undefined ||
					trimCallIp === undefined ||
					compareIp === undefined ||
					incrementIp === undefined ||
					exitIp === undefined ||
					trimIcIndex === undefined ||
					primitiveStringLengthIps.some((ip) => ip === undefined)
				) {
					throw coreRegionError(region.kind, "cursor metadata");
				}
				const loweredCall = instructions[callIp!];
				const loweredHeaderBranch = instructions[headerBranchIp!];
				const loweredExitJump = instructions[headerBranchIp! + 1];
				const loweredLength = instructions[lengthIp!];
				const loweredCompare = instructions[compareIp];
				const loweredElement = instructions[elementIp];
				const loweredTrimCall = instructions[trimCallIp];
				const loweredAdvance =
					advanceIp === undefined ? undefined : instructions[advanceIp];
				const loweredIncrement = instructions[incrementIp];
				const resultRegisters = [...new Set(region.resultRegisters)];
				const expectedSplitIdentity =
					loweredCall?.opcode === "CALL_KNOWN" ||
					(loweredCall?.opcode === "CALL" &&
						guardedBuiltinCallOf(loweredCall) !== undefined &&
						vmGuardIsWorldInvariant(guardedBuiltinCallOf(loweredCall)!.guard))
						? "authority-invariant"
						: "runtime-guarded";
				const expectedTrimIdentity =
					loweredTrimCall?.opcode === "CALL" &&
					guardedBuiltinCallOf(loweredTrimCall) !== undefined &&
					vmGuardIsWorldInvariant(guardedBuiltinCallOf(loweredTrimCall)!.guard)
						? "authority-invariant"
						: "runtime-guarded";
				if (
					(loweredCall?.opcode !== "CALL" && loweredCall?.opcode !== "CALL_KNOWN") ||
					loweredCall.arguments.length !== 1 ||
					(loweredCall.opcode === "CALL_KNOWN" &&
						(loweredCall.operation !== "String.prototype.split" ||
							propertyIp !== -1 ||
							guard.dependencies.length !== 1 ||
							guard.dependencies[0]?.kind !== "world")) ||
					(loweredCall.opcode === "CALL" && propertyIp < 0) ||
					loweredHeaderBranch?.opcode !== "JUMP_IF" ||
					!targetCopyEdgeReaches(bytecode, loweredHeaderBranch.targetIp, elementIp) ||
					loweredExitJump?.opcode !== "JUMP" ||
					!targetCopyEdgeReaches(bytecode, loweredExitJump.targetIp, exitIp) ||
					loweredLength?.opcode !== "LOAD_PROPERTY_STATIC" ||
					!resultRegisters.includes(loweredLength.object) ||
					loweredCompare?.opcode !== "BINARY" ||
					loweredCompare.operator !== "<" ||
					loweredCompare.right !== loweredLength.dst ||
					loweredHeaderBranch.cond !== loweredCompare.dst ||
					loweredElement?.opcode !== "LOAD_PROPERTY" ||
					!resultRegisters.includes(loweredElement.object) ||
					loweredElement.key !== loweredCompare.left ||
					region.splitIdentity !== expectedSplitIdentity ||
					region.trimIdentity !== expectedTrimIdentity ||
					(region.advance !== undefined && advanceIp === undefined) ||
					(loweredAdvance !== undefined &&
						(loweredAdvance.opcode !== "UNARY" ||
							loweredAdvance.operator !== "tonumeric" ||
							loweredAdvance.src !== loweredCompare.left)) ||
					loweredIncrement?.opcode !== "UNARY" ||
					loweredIncrement.operator !== "increment" ||
					loweredIncrement.src !==
						(loweredAdvance?.opcode === "UNARY"
							? loweredAdvance.dst
							: loweredCompare.left) ||
					!nativeLoopUpdateTransportsValue(
						bytecode,
						incrementIp,
						backedgeIp!,
						lengthIp!,
						loweredCompare.left,
					) ||
					resultRegisters.length === 0 ||
					!resultRegisters.includes(loweredCall.dst) ||
					resultRegisters.some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					)
				) {
					throw coreRegionError(region.kind, "instruction or register contract");
				}
				const resolvedPrimitiveStringLengthIps =
					primitiveStringLengthIps as Array<number>;
				for (const ip of resolvedPrimitiveStringLengthIps) {
					const load = instructions[ip];
					if (load?.opcode !== "LOAD_PROPERTY_STATIC") {
						throw coreRegionError(region.kind, "primitive String length operation");
					}
					setNativeInstructionPlan(ip, { kind: "primitive-string-length" });
				}
				const payloadIps = [
					...(propertyIp < 0 ? [] : [propertyIp]),
					callIp!,
					lengthIp!,
					compareIp,
					headerBranchIp!,
					elementIp,
					trimPropertyIp,
					trimCallIp,
					...resolvedPrimitiveStringLengthIps,
					...(advanceIp === undefined ? [] : [advanceIp]),
					incrementIp,
					backedgeIp!,
				];
				if (
					region.cost.metadataOperations !== payloadIps.length ||
					new Set(payloadIps).size !== payloadIps.length ||
					payloadIps.length !== resolvedClaimedIps.length ||
					payloadIps.some((ip) => !resolvedClaimedIps.includes(ip))
				) {
					throw coreRegionError(region.kind, "claim or cost contract");
				}
				if (
					!vmPropertyPlacementHolds(
						region.propertyPlacement,
						propertyIp,
						callIp!,
						instructions,
						handlers,
					) ||
					(region.propertyPlacement === "call-fallback" &&
						region.splitIdentity !== "authority-invariant")
				) {
					throw coreRegionError(region.kind, "property placement contract");
				}
				for (const ip of resolvedClaimedIps) claimedRegionInstructions.add(ip);
				regions.push({
					kind: "string-split-cursor",
					license: {
						guard,
						genericTwin: "retained",
						materialization: "on-demand",
						admission,
					},
					representation: "split-cursor-spans",
					anchors: resolvedAnchors,
					claimedIps: resolvedClaimedIps,
					controlFlow: {
						ordinaryBlockIps: resolvedOrdinaryBlockIps,
						exceptionalHandlerIps: [],
					},
					cost: region.cost,
					propertyIp,
					propertyPlacement: region.propertyPlacement,
					splitIdentity: region.splitIdentity,
					trimIdentity: region.trimIdentity,
					callee: loweredCall.opcode === "CALL" ? loweredCall.callee : -1,
					receiver: loweredCall.thisValue,
					separator: loweredCall.arguments[0]!,
					resultRegisters,
					index: loweredCompare.left,
					incrementIp,
					...(advanceIp === undefined ? {} : { advanceIp }),
					elementIp,
					trimPropertyIp,
					trimIcIndex,
					trimCallIp,
					primitiveStringLengthIps: resolvedPrimitiveStringLengthIps,
					exitIp,
				});
				break;
			}
		}
	}
	const safepoints = fn.gc.safepoints.flatMap(
		({
			kind,
			instruction,
			rootRegisters,
			incomingRootRegisters,
			outgoingRootRegisters,
		}) => {
			const instructionIp = instructionIndexByTargetInstruction.get(instruction);
			return instructionIp === undefined
				? []
				: [
						{
							kind: nativeSafepointKind(kind),
							instructionIp,
							rootRegisters,
							incomingRootRegisters,
							outgoingRootRegisters,
						},
					];
		},
	);
	const directEntries: Array<NativeDirectEntryPlan> = fn.directEntries.map((entry) => ({
		id: entry.id,
		...(entry.callOverrides === undefined
			? {}
			: {
					callOverrides: entry.callOverrides.map(({ instruction, ...call }) => ({
						...call,
						instructionIp: instructionIndexByTargetInstruction.get(instruction)!,
					})),
				}),
		...(entry.instructionFacts === undefined
			? {}
			: {
					instructionFacts: entry.instructionFacts.flatMap(
						({
							instruction,
							masks,
							results,
							inputIntegerRanges,
							resultIntegerRanges,
							effectMask,
						}) => {
							// Compile-only liveness markers have no executable fact site.
							if (instruction.type === "rootUse") return [];
							const instructionIp = instructionIndexByTargetInstruction.get(instruction);
							if (instructionIp === undefined)
								throw new Error("Native entry fact lost its executable instruction");
							return [
								{
									instructionIp,
									masks,
									results,
									...(inputIntegerRanges === undefined ? {} : { inputIntegerRanges }),
									...(resultIntegerRanges === undefined ? {} : { resultIntegerRanges }),
									effectMask,
								},
							];
						},
					),
				}),
		parameterRepresentations: [...entry.parameterRepresentations],
		...(entry.fieldParameters === undefined
			? {}
			: {
					fieldParameters: {
						sources: entry.fieldParameters.sources,
						representations: entry.fieldParameters.representations,
						loads: entry.fieldParameters.loads.map(({ instruction, field }) => ({
							instructionIp: instructionIndexByTargetInstruction.get(instruction)!,
							field,
						})),
					},
				}),
		resultRepresentation: entry.resultRepresentation,
		...(entry.recordParameters === undefined
			? {}
			: {
					recordParameters: entry.recordParameters.map((parameter) => ({
						storage: parameter.storage,
						index: parameter.index,
						keys: parameter.keys,
						...(parameter.shapes === undefined ? {} : { shapes: parameter.shapes }),
						...nativeRecordUsesOf(parameter, instructionIndexByTargetInstruction),
					})),
				}),
		...(entry.resultFields === undefined
			? {}
			: {
					resultFields: {
						storage: entry.resultFields.storage,
						keys: entry.resultFields.keys,
						allocationIps: entry.resultFields.allocations.map((allocation) =>
							instructionIndexByTargetInstruction.get(allocation)!,
						),
						...(entry.resultFields.shapes === undefined
							? {}
							: { shapes: entry.resultFields.shapes }),
						...(entry.resultFields.escapes === undefined
							? {}
							: { escapes: true as const }),
						...(entry.resultFields.forwards === undefined
							? {}
							: {
									forwards: entry.resultFields.forwards.map(
										({ instruction, functionIndex }) => ({
											callIp: instructionIndexByTargetInstruction.get(instruction)!,
											functionIndex,
										}),
									),
								}),
					},
				}),
		...(entry.argumentRepresentations === undefined
			? {}
			: { argumentRepresentations: [...entry.argumentRepresentations] }),
		...(entry.canonicalDispatch === true ? { canonicalDispatch: true as const } : {}),
		...(entry.constantBooleans === undefined
			? {}
			: {
					constantBooleans: entry.constantBooleans.map(({ instruction, value }) => ({
						instructionIp: instructionIndexByTargetInstruction.get(instruction)!,
						value,
					})),
				}),
		registerRepresentations: [...entry.registerRepresentations],
		gc: {
			safepoints: entry.gc.safepoints.flatMap(
				({
					kind,
					instruction,
					rootRegisters,
					incomingRootRegisters,
					outgoingRootRegisters,
				}) => {
					const instructionIp = instructionIndexByTargetInstruction.get(instruction);
					return instructionIp === undefined
						? []
						: [
								{
									kind: nativeSafepointKind(kind),
									instructionIp,
									rootRegisters,
									incomingRootRegisters,
									outgoingRootRegisters,
								},
							];
				},
			),
		},
	}));
	return {
		body: bytecode,
		...(fn.storageValues === undefined ? {} : { storageValues: fn.storageValues }),
		functionIndex: fn.functionIndex,
		mode: fn.isGenerator || fn.isAsync ? "resumable" : "direct",
		...(fn.specializedOnly ? { specializedOnly: true as const } : {}),
		...(fn.runOnce ? { runOnce: true as const } : {}),
		...(fn.commonJsInitializer ? { commonJsInitializer: true as const } : {}),
		...(fn.unreachable ? { unreachable: true as const } : {}),
		registerRepresentations: [...fn.registerRepresentations],
		directEntries,
		...(fn.literalSwitches === undefined
			? {}
			: {
					literalSwitches: fn.literalSwitches
						.map((site) => ({
							instructionIp: instructionIndexByTargetInstruction.get(site.first)!,
							endIp: instructionIndexByTargetInstruction.get(site.last)!,
							selector: site.selector,
							...(site.kind === "number"
								? {
										kind: "number" as const,
										cases: site.cases.map((label) => ({
											value: label.value,
											targetIp: blockStartIps.get(label.block)!,
										})),
									}
								: {
										kind: "string" as const,
										cases: site.cases.map((label) => ({
											stringIndex: label.stringIndex,
											targetIp: blockStartIps.get(label.block)!,
										})),
									}),
							defaultIp: blockStartIps.get(site.defaultBlock)!,
						}))
						.sort((left, right) => left.instructionIp - right.instructionIp),
				}),
		...(fn.fieldCalls === undefined
			? {}
			: {
					fieldCalls: fn.fieldCalls.map((site) => ({
						allocationIp: instructionIndexByTargetInstruction.get(site.allocation)!,
						callIp: instructionIndexByTargetInstruction.get(site.call)!,
						valueRepresentations: site.valueRepresentations,
						entries: site.entries,
					})),
				}),
		...(fn.recordCalls === undefined
			? {}
			: {
					recordCalls: fn.recordCalls
						.map((site) => ({
							callIp: instructionIndexByTargetInstruction.get(site.call)!,
							...nativeRecordUsesOf(site, instructionIndexByTargetInstruction),
						}))
						.sort((left, right) => left.callIp - right.callIp),
				}),
		...(fn.recordObjects === undefined
			? {}
			: {
					recordObjects: fn.recordObjects
						.map((site) => ({
							allocationIp: instructionIndexByTargetInstruction.get(site.allocation)!,
							storage: site.storage,
							...nativeRecordUsesOf(site, instructionIndexByTargetInstruction),
						}))
						.sort((left, right) => left.allocationIp - right.allocationIp),
				}),
		gc: { safepoints },
		instructions: nativeInstructions,
		facts,
		specializations: regions,
		regionActions: vmRegionActions(regions),
		...(compilerSiteIds?.some((site) => site !== undefined) ? { compilerSiteIds } : {}),
	};
}

/**
 * Map the allocated Core target instruction to the VM instruction set.
 */
function lowerGuardPlan(plan: CompilerGuardPlan): VmGuardPlan | undefined {
	const dependencies: Array<VmSemanticDependency> = [];
	for (const dependency of plan.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencies.push({ kind: "world", fact: "primordials.locked" });
			continue;
		}
		if (dependency.kind === "epoch") {
			dependencies.push({ kind: "epoch", family: dependency.family });
			continue;
		}
		return undefined;
	}
	const obligations = [
		...new Set(
			plan.obligations.map((obligation): VmGuardObligation =>
				obligation.kind === "fallback" ? "fallback" : "materialize",
			),
		),
	];
	if (dependencies.length === 0 || obligations.length === 0) return undefined;
	return { dependencies, obligations };
}

function lowerGuardedBuiltinCall(
	instruction: Extract<CompilerInstruction, { type: "call" }>,
): VmGuardedBuiltinCall | undefined {
	const call = instruction.knownBuiltinCall;
	if (
		call === undefined ||
		call.identity.kind !== "known" ||
		!knownBuiltinCallProves(call, call.operation) ||
		!isVmGuardedBuiltinOperation(call.operation)
	) {
		return undefined;
	}
	const guard = lowerGuardPlan(call.identity.proof);
	if (guard === undefined || !guard.obligations.includes("fallback")) {
		return undefined;
	}
	return {
		operation: call.operation,
		guard,
	};
}
