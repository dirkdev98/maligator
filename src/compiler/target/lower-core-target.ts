import type { FfiDirectEntry } from "../../build-config-values.ts";
import { coreCompilerSiteId } from "../core/compiler-site-facts.ts";
import { CORE_CALL_INPUT_FACTS_ATTRIBUTE } from "../core/core-call-input-facts.ts";
import { coreFunctionRunnability } from "../core/core-capture-liveness.ts";
import type { CoreCompilation } from "../core/core-compilation.ts";
import { coreConstructorSlotReserve } from "../core/core-constructor-layout.ts";
import { coreForeignCalls, coreForeignSlots } from "../core/core-foreign-calls.ts";
import { coreNumericTypedArrayKind } from "../core/core-heap-brands.ts";
import {
	CORE_ACCESSOR_CANDIDATES_ATTRIBUTE,
	CORE_AWAIT_RESULT_KIND_ATTRIBUTE,
	CORE_CONTAINED_DENSE_ARRAY_ELEMENT_ATTRIBUTE,
	CORE_EXACT_BINARY_INPUT_KIND_MASKS_ATTRIBUTE,
	CORE_EXACT_CALL_ARGUMENT_REPRESENTATIONS_ATTRIBUTE,
	CORE_EXACT_COLLECTION_RECEIVER_ATTRIBUTE,
	CORE_EXACT_SCALAR_AFTER_TDZ_ATTRIBUTE,
	CORE_EXACT_SHAPE_OWN_SLOT_ATTRIBUTE,
	CORE_FRESH_ARRAY_LENGTH_ATTRIBUTE,
	CORE_GENERATOR_FUSION_TWIN_ATTRIBUTE,
	CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE,
	CORE_KNOWN_OWN_SLOT_ATTRIBUTE,
	CORE_NATIVE_INVOCATION_ATTRIBUTE,
	CORE_PRIMORDIAL_BINDING_TWIN_ATTRIBUTE,
	coreKnownOwnSlotFromAttribute,
	coreShapeCaseCandidatesFromAttribute,
} from "../core/core-internal-attributes.ts";
import { coreInstructionEffects } from "../core/core-ir-opcodes.ts";
import type {
	CoreAllocatedRegion,
	CoreDirectEntryPlan,
	CorePlanRepresentation,
	CoreRecordUses,
} from "../core/core-ir-regions.ts";
import { coreBlockId, coreFunctionId, coreInstructionId } from "../core/core-ir.ts";
import type {
	CoreBlockId,
	CoreAttributeValue,
	CoreFunctionId,
	CoreImmediate,
	CoreInstructionAttributes,
	CoreInstructionId,
	CoreRepresentation,
	CoreValueId,
} from "../core/core-ir.ts";
import { coreNativeEntryControlFlow } from "../core/core-native-entry-analysis.ts";
import type { CoreInstructionFacts } from "../core/core-native-instruction-facts.ts";
import type { CorePrivatePackedRestArrayElementPlan } from "../core/core-native-numeric-analysis.ts";
import { assertCoreOptimizationPlanCertificate } from "../core/core-optimization-plan-certificate.ts";
import { extractCoreProgramFlowLocalTransfers } from "../core/core-program-flow.ts";
import type { CoreRecordStorageField } from "../core/core-record-storage-widths.ts";
import {
	coreSpecializationRecipeAdmissionAt,
	coreSpecializationRecipeAnchorsAt,
	coreSpecializationRecipeClaimsAt,
	coreSpecializationRecipeExceptionalBlocksAt,
	coreSpecializationRecipeFunctionAt,
	coreSpecializationRecipeIdAt,
	coreSpecializationRecipeKindAt,
	coreSpecializationRecipeOrdinaryBlocksAt,
	coreSpecializationRecipePayloadAt,
	coreSpecializationRecipeRepresentationAt,
	coreSpecializationRecipeRuntimeBenefitAt,
	coreSpecializationRecipeTargetFunctionsAt,
} from "../core/core-specialization-recipes.ts";
import type { CoreSpecializationRecipeTable } from "../core/core-specialization-recipes.ts";
import type { CoreFunctionStore } from "../core/core-store.ts";
import { builtinOperationDescriptor } from "../shared/builtin-registry.ts";
import type { CompilerSiteFacts } from "../shared/compiler-facts.ts";
import { knownFact } from "../shared/compiler-facts.ts";
import { COMPILER_TWO_ADDRESS_OPERANDS } from "../shared/compiler-instruction.ts";
import type {
	CompilerClassLayoutSite,
	CompilerImmediateValue,
	CompilerInstruction,
	CompilerNumericSortCallback,
} from "../shared/compiler-instruction.ts";
import {
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_UNDEFINED,
} from "../shared/compiler-value-kinds.ts";
import { INSTRUCTION_MAY_THROW } from "../shared/instruction-facts.ts";
import { encodeInstructionEffects } from "../shared/instruction-facts.ts";
import type { InstructionFacts } from "../shared/instruction-facts.ts";
import {
	compilerIntegerRangeIsInt32,
	compilerIntegerRangesEqual,
} from "../shared/integer-range.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import { knownOperationIndex, knownOperations } from "../shared/known-operations.ts";
import { NATIVE_STRING_SWITCH_CASE_LIMIT } from "../shared/native-string-switch.ts";
import {
	coreInstructionNeedsOperationSafepoint,
	entrySuppliedArgumentRead,
	requireCoreTargetOperationContract,
} from "./core-operation-contract.ts";
import type { CoreTargetFamilySchedule } from "./core-target-family-job.ts";
import { serialCoreTargetFamilySchedule } from "./core-target-family-job.ts";
import type {
	CoreTargetBlockOrderSpan,
	CoreTargetDirectEntry,
	CoreTargetFunction,
	CoreTargetFunctionMap,
	CoreTargetMove,
	CoreTargetParallelCopy,
	CoreTargetProgram,
	CoreTargetRecordUses,
	CoreTargetRegisterRepresentation,
	CoreTargetSafepoint,
	CoreTargetSafepointRoots,
} from "./core-target-ir.ts";
import {
	coreTargetFunctionIndex,
	targetInstructionUsesPropertyCache,
} from "./core-target-ir.ts";
import {
	executionLoopBackedgeInstructions,
	executionSafepointRoots,
} from "./execution-liveness.ts";
import { planCoreClassLayouts } from "./lower-class-layouts.ts";
import { planCoreExactArrayAccesses } from "./lower-exact-arrays.ts";
import type { CoreExactArrayAccess } from "./lower-exact-arrays.ts";
import type { mappedFunctionArrayCallHints } from "./mapped-function-array-hints.ts";
import type { NativeFunctionKeyRequest } from "./native-function-key.ts";
import {
	nativeFunctionIdentities,
	nativeFunctionKey,
	sealNativeFunctionKeyIdentities,
} from "./native-function-key.ts";
import { planCoreDirectClosures } from "./plan-direct-closures.ts";
import type { CoreDirectClosurePlan } from "./plan-direct-closures.ts";
import { verifyCoreTargetBlockLayout } from "./verify-core-target-layout.ts";

export type {
	CoreTargetFunction,
	CoreTargetMove,
	CoreTargetParallelCopy,
	CoreTargetProgram,
	CoreTargetSafepoint,
} from "./core-target-ir.ts";

export type CoreTargetPreparation = ReturnType<typeof prepareCoreCompilationToTargets>;

export interface LowerCoreToCoreTargetOptions {
	readonly preparation?: CoreTargetPreparation;
	readonly mappedFunctionArrayCallHints?: typeof mappedFunctionArrayCallHints;
	readonly assignStorage: CoreStorageAssigner;
	readonly createParallelCopyLowerer?: (
		nextRegister: { value: number },
		representations: Map<number, CoreRepresentation>,
		canonicalRepresentations: ReadonlyMap<number, CoreTargetRegisterRepresentation>,
		variants: ReadonlyArray<ReadonlyMap<number, CoreTargetRegisterRepresentation>>,
	) => CoreParallelCopyLowerer;
	readonly layoutBlocks?: (
		blocks: CoreTargetFunction["blocks"],
		coreBlockCount: number,
		orderedSpans: ReadonlyArray<CoreTargetBlockOrderSpan>,
	) => ReadonlyArray<number>;
	readonly loopBackedgeInstructions?: typeof executionLoopBackedgeInstructions;
	readonly excludeGuardedDirectCalls?: boolean;
	readonly preserveResumableRepresentations?: boolean;
	/** Native callers can enter a closure without its function object. */
	readonly planDirectClosures?: boolean;
	readonly functionKeys?: NativeFunctionKeyRequest;
	/** Runs the family jobs; the default runs them in function order. */
	readonly familySchedule?: CoreTargetFamilySchedule;
}

export interface CoreStorageAssignment {
	readonly roots: ReadonlyMap<CoreValueId, CoreValueId>;
	readonly registers: ReadonlyMap<CoreValueId, number>;
	readonly registerRepresentations: ReadonlyMap<number, CoreRepresentation>;
	readonly storageValues?: ReadonlyArray<number>;
}
export type CoreStorageAssigner = (
	fn: CoreFunctionStore,
	blockOrder: ReadonlyArray<CoreBlockId>,
	reservedAbiColors: ReadonlySet<number>,
	variantRepresentations: ReadonlyArray<ReadonlyArray<CorePlanRepresentation>>,
) => CoreStorageAssignment;

export interface LoweredParallelCopy {
	readonly moves: Array<CoreTargetMove>;
	readonly temporaries: Array<number>;
}

export interface CoreParallelCopyLowerer {
	readonly lower: (
		assignments: CoreTargetParallelCopy["assignments"],
	) => LoweredParallelCopy;
	readonly temporaryRepresentations: ReadonlyMap<
		number,
		ReadonlyArray<CoreTargetRegisterRepresentation>
	>;
}

const REGISTERLESS_CORE_OPERATIONS: ReadonlySet<string> = new Set([
	"asyncStart",
	"createPrivateNames",
	"envCopy",
	"envPop",
	"envPush",
	"generatorStart",
	"declareGlobalLexical",
	"initGlobalVars",
]);

const RAW_ARGUMENT_OPCODES: ReadonlySet<string> = new Set([
	"loadDynamicArgument",
	"loadArgumentCount",
	"loadArgument",
	"loadStaticArgument",
	"createArgumentsObject",
	"createRestArguments",
	"createRestArgumentsState",
	"callRestArguments",
	"constructRestArguments",
	"constructSuperForward",
]);

export function coreSupportsDirectEntries(fn: CoreFunctionStore): boolean {
	return (
		!fn.isGenerator &&
		!fn.isAsync &&
		!fn.metadata.isClassConstructor &&
		!fn.metadata.isDerivedConstructor &&
		!fn.metadata.mappedArguments &&
		![...fn.instructionIds()].some(
			(instruction) =>
				fn.instructionKind(instruction) === "operation" &&
				RAW_ARGUMENT_OPCODES.has(fn.instructionOpcodeName(instruction)),
		)
	);
}

const FUNCTION_INDEX_ATTRIBUTES: ReadonlySet<string> = new Set([
	"functionIndex",
	"ownerFunctionIndex",
	"methodFunctionIndex",
	"directFunctionIndex",
	"directCallTargetFunctionIndex",
	"directCallbackFunctionIndex",
	"numericSortCallback",
]);

const CORE_INTERNAL_ATTRIBUTES: ReadonlySet<string> = new Set([
	"sourceCall",
	CORE_ACCESSOR_CANDIDATES_ATTRIBUTE,
	CORE_CALL_INPUT_FACTS_ATTRIBUTE,
	CORE_NATIVE_INVOCATION_ATTRIBUTE,
	CORE_AWAIT_RESULT_KIND_ATTRIBUTE,
	CORE_GENERATOR_FUSION_TWIN_ATTRIBUTE,
	CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE,
	CORE_PRIMORDIAL_BINDING_TWIN_ATTRIBUTE,
	CORE_CONTAINED_DENSE_ARRAY_ELEMENT_ATTRIBUTE,
	CORE_FRESH_ARRAY_LENGTH_ATTRIBUTE,
	CORE_EXACT_COLLECTION_RECEIVER_ATTRIBUTE,
	CORE_EXACT_BINARY_INPUT_KIND_MASKS_ATTRIBUTE,
	CORE_EXACT_CALL_ARGUMENT_REPRESENTATIONS_ATTRIBUTE,
	CORE_EXACT_SCALAR_AFTER_TDZ_ATTRIBUTE,
	CORE_EXACT_SHAPE_OWN_SLOT_ATTRIBUTE,
	"directStringCharCodeAtPosition",
	"directFunctionCall",
	"directCallTargetFunctionIndex",
]);

function isCoreAttributeArray(
	value: CoreAttributeValue,
): value is ReadonlyArray<CoreAttributeValue> {
	return Array.isArray(value);
}

function parallelMoves(
	assignments: ReadonlyArray<{
		readonly destination: number;
		readonly source: number;
	}>,
	nextRegister: { value: number },
	registerRepresentations: Map<number, CoreRepresentation>,
): LoweredParallelCopy {
	const pending = assignments
		.filter(({ destination, source }) => destination !== source)
		.map((assignment) => ({ ...assignment }));
	const moves: Array<CoreTargetMove> = [];
	const temporaries: Array<number> = [];
	while (pending.length > 0) {
		const ready = pending.findIndex(
			({ destination }) => !pending.some(({ source }) => source === destination),
		);
		if (ready >= 0) {
			const [assignment] = pending.splice(ready, 1);
			moves.push({
				type: "move",
				registers: [assignment!.destination, assignment!.source],
			});
			continue;
		}
		const saved = pending[0]!.destination;
		const temporary = nextRegister.value++;
		const representation = registerRepresentations.get(saved);
		if (representation === undefined) {
			throw new Error(`Parallel move has no Core representation for r${saved}`);
		}
		registerRepresentations.set(temporary, representation);
		temporaries.push(temporary);
		moves.push({ type: "move", registers: [temporary, saved] });
		for (const assignment of pending) {
			if (assignment.source === saved) assignment.source = temporary;
		}
	}
	return { moves, temporaries };
}

export function physicalRegisterClass(
	representation: CoreRepresentation,
): CoreTargetRegisterRepresentation {
	if (representation === "i32") return "int32";
	if (representation === "f64") return "number";
	if (representation === "boolean") return "boolean";
	return representation === "string" ? "string" : "boxed";
}

function createCoreTargetFunctionMap(compilation: CoreCompilation) {
	const { program, context, plan } = compilation;
	const calls = plannedFunctionCalls(plan);
	const reachability = coreFunctionRunnability(program, context, calls);
	const omittedBodies = reachability?.omittableMethods ?? new Set<CoreFunctionId>();
	const excluded = new Set<CoreFunctionId>();
	if (omittedBodies.size !== 0) {
		// A closure created by an omitted body needs no row unless another
		// surviving body still references it (including guard and source uses).
		const live = new Set(plan.liveFunctions);
		const nested = [...omittedBodies];
		for (const owner of nested) {
			const fn = program.function(owner);
			for (const instruction of fn.instructionIds()) {
				if (
					fn.instructionKind(instruction) !== "operation" ||
					fn.instructionOpcodeName(instruction) !== "createFunction"
				)
					continue;
				const target = coreFunctionId(
					fn.instructionAttributes(instruction).functionIndex as number,
				);
				if (
					live.has(target) &&
					!reachability!.runnable.has(target) &&
					!excluded.has(target)
				) {
					excluded.add(target);
					if (!omittedBodies.has(target)) nested.push(target);
				}
			}
		}
		if (excluded.size !== 0) {
			const bodies = plan.liveFunctions.filter((id) => !excluded.has(id));
			const retain = (target: CoreFunctionId) => {
				if (excluded.delete(target)) bodies.push(target);
			};
			for (const id of bodies) {
				if (omittedBodies.has(id)) continue;
				const transfers = extractCoreProgramFlowLocalTransfers(
					program,
					program.function(id),
				);
				for (let index = 0; index < transfers.structuralTargetCount; index++)
					retain(transfers.structuralTargetAt(index));
				for (const target of calls.get(id) ?? []) retain(target);
			}
		}
	}
	const executionToCore = plan.liveFunctions.filter((id) => !excluded.has(id));
	const coreToExecution = Array<number>(program.functionCapacity).fill(-1);
	for (const [execution, core] of executionToCore.entries()) {
		coreToExecution[core] = execution;
	}
	const functionMap: CoreTargetFunctionMap = Object.freeze({
		coreToExecution: Object.freeze(coreToExecution),
		executionToCore: Object.freeze(executionToCore),
	});
	return { functionMap, reachability, omittedBodies };
}

function plannedFunctionCalls(plan: CoreCompilation["plan"]) {
	const calls = new Map<CoreFunctionId, Set<CoreFunctionId>>();
	const add = (caller: CoreFunctionId, target: CoreFunctionId) => {
		const targets = calls.get(caller) ?? new Set<CoreFunctionId>();
		targets.add(target);
		calls.set(caller, targets);
	};
	for (const entry of plan.directEntries) {
		for (const site of entry.callSites) add(site.caller, entry.function);
		for (const call of entry.callOverrides ?? []) add(entry.function, call.target);
		for (const forward of entry.resultFields?.forwards ?? [])
			add(entry.function, forward.target);
	}
	for (const callback of plan.directBuiltinCallbacks ?? [])
		add(callback.caller, callback.target);
	for (let row = 0; row < plan.recipes.count; row++) {
		const caller = coreSpecializationRecipeFunctionAt(plan.recipes, row);
		for (const target of coreSpecializationRecipeTargetFunctionsAt(plan.recipes, row))
			add(caller, target);
		if (coreSpecializationRecipeKindAt(plan.recipes, row) === "function-call-chain") {
			const { targetFunction } = coreSpecializationRecipePayloadAt(
				plan.recipes,
				row,
				"function-call-chain",
				"functionCall",
			);
			if (targetFunction !== undefined) add(caller, targetFunction);
		}
	}
	return calls;
}

function relocateFunctionReferences(
	attributes: CoreInstructionAttributes,
	map: CoreTargetFunctionMap,
): CoreInstructionAttributes {
	let changed = false;
	const relocated: Record<string, CoreAttributeValue> = { ...attributes };
	for (const key of FUNCTION_INDEX_ATTRIBUTES) {
		const value = attributes[key];
		if (typeof value !== "number" || value < 0) continue;
		relocated[key] = coreTargetFunctionIndex(map, value);
		changed = true;
	}
	const relocateShape = ({
		shapeFunctionIndex,
		shapeInstruction,
	}: {
		readonly shapeFunctionIndex: number;
		readonly shapeInstruction: CoreInstructionId;
	}) => ({
		shapeFunctionIndex: coreTargetFunctionIndex(map, shapeFunctionIndex),
		shapeInstruction,
	});
	const knownOwnSlot = coreKnownOwnSlotFromAttribute(
		attributes[CORE_KNOWN_OWN_SLOT_ATTRIBUTE],
	);
	if (knownOwnSlot !== undefined) {
		relocated[CORE_KNOWN_OWN_SLOT_ATTRIBUTE] = {
			candidates: knownOwnSlot.candidates.map((candidate) => ({
				...relocateShape(candidate),
				slot: candidate.slot,
			})),
		};
		changed = true;
	}
	const shapeCases = coreShapeCaseCandidatesFromAttribute(attributes.shapeCaseCandidates);
	if (shapeCases !== undefined) {
		relocated.shapeCaseCandidates = shapeCases.map(relocateShape);
		changed = true;
	}
	const guarded = attributes.guardedFunctionIndices;
	if (isCoreAttributeArray(guarded)) {
		// The runtime image requires an ascending target set; relocation need not preserve order.
		relocated.guardedFunctionIndices = guarded
			.map((value) =>
				typeof value === "number" ? coreTargetFunctionIndex(map, value) : value,
			)
			.sort((left, right) =>
				typeof left === "number" && typeof right === "number" ? left - right : 0,
			);
		changed = true;
	}
	return changed ? relocated : attributes;
}

function sourcePositionMarker(position: number | undefined): Array<CompilerInstruction> {
	return position === undefined ? [] : [{ type: "sourcePos", pos: position }];
}

const IMMEDIATE_KIND_MASKS = {
	undefined: COMPILER_VALUE_KIND_UNDEFINED,
	null: COMPILER_VALUE_KIND_NULL,
	boolean: COMPILER_VALUE_KIND_BOOLEAN,
	number: COMPILER_VALUE_KIND_NUMBER,
	string: COMPILER_VALUE_KIND_STRING,
};

function lowerCoreImmediate(
	value: CoreImmediate,
	destination: number,
): CompilerInstruction {
	const facts = {
		inputKindMasks: [],
		resultKindMasks: [IMMEDIATE_KIND_MASKS[value.kind]],
		registers: [destination],
		inputOffset: 1,
		effectMask: 0,
	};
	switch (value.kind) {
		case "undefined":
			return { type: "createUndefined", registers: [destination], facts };
		case "null":
			return { type: "createNull", registers: [destination], facts };
		case "boolean":
			return {
				type: "createBoolean",
				registers: [destination],
				value: value.value,
				facts,
			};
		case "number":
			return {
				type:
					Number.isInteger(value.value) &&
					!Object.is(value.value, -0) &&
					value.value >= -2147483648 &&
					value.value <= 2147483647
						? "createNumber"
						: "createF64",
				registers: [destination],
				value: value.value,
				facts,
			};
		case "string":
			return {
				type: "createString",
				registers: [destination],
				stringIndex: value.index,
				facts,
			};
	}
}

function lowerSwitchEntryFacts(
	comparisons: ReadonlyArray<CompilerInstruction>,
	selectorKind: number,
	selectorRange: CompilerIntegerRange | undefined,
): Array<NonNullable<CoreTargetDirectEntry["instructionFacts"]>[number]> {
	return comparisons.map((comparison) => {
		const literalKind = comparison.facts?.inputKindMasks?.[1];
		if (literalKind === undefined)
			throw new Error("Switch comparison lost its literal kind");
		const ranges = [selectorRange, comparison.facts?.inputIntegerRanges?.[1]];
		return {
			instruction: comparison,
			masks: [selectorKind, literalKind],
			results: [COMPILER_VALUE_KIND_BOOLEAN],
			...(ranges.some((range) => range !== undefined)
				? { inputIntegerRanges: ranges }
				: {}),
			effectMask: 0,
		};
	});
}

function coreImmediateValue(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CompilerImmediateValue | undefined {
	const kernel = fn.kernel;
	if (
		kernel.valueDefinitionKind(value) !== 1 ||
		kernel.valueDefinitionIndex(value) !== 0
	) {
		return undefined;
	}
	const instruction = kernel.valueDefinitionOwner(value) as CoreInstructionId;
	if (fn.instructionKind(instruction) !== "operation") return undefined;
	const attributes = fn.instructionAttributes(instruction);
	switch (fn.instructionOpcodeName(instruction)) {
		case "createUndefined":
			return { kind: "undefined" };
		case "createNull":
			return { kind: "null" };
		case "createBoolean":
			return typeof attributes.value === "boolean"
				? { kind: "boolean", value: attributes.value }
				: undefined;
		case "createNumber":
		case "createF64": {
			const number = attributes.value;
			return typeof number === "number" &&
				Number.isInteger(number) &&
				!Object.is(number, -0) &&
				number >= -0x0800_0000 &&
				number <= 0x07ff_ffff
				? { kind: "number", value: number }
				: undefined;
		}
		case "createString": {
			const index = attributes.stringIndex;
			return typeof index === "number" && index <= 0x0fff_ffff
				? { kind: "string", index }
				: undefined;
		}
		default:
			return undefined;
	}
}

function immediateOnlyInstructions(
	fn: CoreFunctionStore,
	protectedInstructions: ReadonlySet<CoreInstructionId>,
): ReadonlySet<CoreInstructionId> {
	const kernel = fn.kernel;
	const embedded = new Set<CoreValueId>();
	const ordinary = new Set<CoreValueId>();
	for (const block of fn.blockIds()) {
		for (const instruction of fn.bodyInstructionIds(block)) {
			const embeddable =
				!protectedInstructions.has(instruction) &&
				["call", "callForeign", "callKnown", "construct"].includes(
					fn.instructionOpcodeName(instruction),
				);
			const inputStart = kernel.instructionOperandStart(instruction);
			const inputCount = kernel.instructionOperandCount(instruction);
			for (let index = 0; index < inputCount; index++) {
				const input = kernel.operandAt(inputStart + index);
				if (embeddable && coreImmediateValue(fn, input) !== undefined) {
					embedded.add(input);
				} else {
					ordinary.add(input);
				}
			}
		}
		const terminator = fn.blockTerminator(block);
		const terminatorOperandStart = kernel.instructionOperandStart(terminator);
		const terminatorOperandCount = kernel.instructionOperandCount(terminator);
		for (let index = 0; index < terminatorOperandCount; index++) {
			ordinary.add(kernel.operandAt(terminatorOperandStart + index));
		}
		const handlerArgumentStart = kernel.blockHandlerArgumentStart(block);
		const handlerArgumentCount = kernel.blockHandlerArgumentCount(block);
		for (let index = 0; index < handlerArgumentCount; index++) {
			ordinary.add(kernel.handlerArgumentAt(handlerArgumentStart + index));
		}
	}
	const omitted = new Set<CoreInstructionId>();
	for (const block of fn.blockIds()) {
		for (const instruction of fn.bodyInstructionIds(block)) {
			if (protectedInstructions.has(instruction)) continue;
			const resultStart = kernel.instructionResultStart(instruction);
			const resultCount = kernel.instructionResultCount(instruction);
			if (resultCount === 0) continue;
			let allEmbedded = true;
			for (let index = 0; index < resultCount; index++) {
				const result = kernel.resultAt(resultStart + index);
				if (!embedded.has(result) || ordinary.has(result)) {
					allEmbedded = false;
					break;
				}
			}
			if (allEmbedded) omitted.add(instruction);
		}
	}
	return omitted;
}

function guessesBuiltinCollection(
	attributes: Readonly<Record<string, CoreAttributeValue>>,
): boolean {
	const known = attributes.knownBuiltinCall;
	const operation =
		known !== null && typeof known === "object" && !Array.isArray(known)
			? (known as Readonly<Record<string, CoreAttributeValue>>).operation
			: undefined;
	return (
		typeof operation === "string" &&
		builtinOperationDescriptor(operation)?.lowerings.includes(
			"guarded-native-collection",
		) === true
	);
}

function rebuildOperation(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	registerForValue: (value: CoreValueId) => number,
	functionMap: CoreTargetFunctionMap,
	directEntryId: number | undefined,
	guardedTargets: ReadonlyArray<CoreFunctionId> | undefined,
	exactCallTarget: boolean,
	knownBuiltinCall: CoreAttributeValue | undefined,
	exactCollectionReceiver: CoreAttributeValue | undefined,
	exactArrayLength: CoreAttributeValue | undefined,
	directStringCharCodeAtPosition: CoreAttributeValue | undefined,
	primitiveStringLength: CoreAttributeValue | undefined,
	directFunctionCall: CoreAttributeValue | undefined,
	directCallTargetFunctionIndex: CoreAttributeValue | undefined,
	allowImmediateOperands: boolean,
	foreignCall: FfiDirectEntry | undefined,
): CompilerInstruction {
	const header = fn.instructionHeader(instruction);
	if (typeof header === "string")
		throw new Error(`Core instruction ${instruction} is not an operation`);
	const opcode = header.opcode;
	const contract = requireCoreTargetOperationContract(opcode);
	const selectedAttributes: Record<string, CoreAttributeValue> = Object.fromEntries(
		Object.entries(fn.kernel.instructionAttributes(instruction)).filter(
			([key]) => !CORE_INTERNAL_ATTRIBUTES.has(key),
		),
	);
	if (directEntryId !== undefined) selectedAttributes.directEntryId = directEntryId;
	if (knownBuiltinCall !== undefined)
		selectedAttributes.knownBuiltinCall = knownBuiltinCall;
	// A native call tests a collection guess before any planned target, and the plan
	// targets a call that guesses a collection only when it knows better: a proven
	// callee, or a method of the object that holds the guessed functions.
	else if (guardedTargets !== undefined && guessesBuiltinCollection(selectedAttributes))
		delete selectedAttributes.knownBuiltinCall;
	if (exactCollectionReceiver !== undefined) {
		selectedAttributes.exactCollectionReceiver = exactCollectionReceiver;
	}
	if (exactArrayLength !== undefined) {
		selectedAttributes.exactArrayLength = exactArrayLength;
	}
	if (directStringCharCodeAtPosition !== undefined) {
		selectedAttributes.directStringCharCodeAtPosition = directStringCharCodeAtPosition;
	}
	if (primitiveStringLength !== undefined) {
		selectedAttributes.primitiveStringLength = primitiveStringLength;
	}
	if (directFunctionCall !== undefined) {
		selectedAttributes.directFunctionCall = directFunctionCall;
	}
	if (directCallTargetFunctionIndex !== undefined) {
		selectedAttributes.directCallTargetFunctionIndex = directCallTargetFunctionIndex;
	}
	if (foreignCall !== undefined) {
		selectedAttributes.foreignCall = {
			symbol: foreignCall.symbol,
			arity: foreignCall.arity,
			...(foreignCall.scalar === undefined ? {} : { scalar: { ...foreignCall.scalar } }),
		};
	}
	delete selectedAttributes.directFunctionIndex;
	delete selectedAttributes.guardedFunctionIndices;
	if (guardedTargets !== undefined) {
		if (exactCallTarget) {
			selectedAttributes.directFunctionIndex = guardedTargets[0]!;
		} else {
			selectedAttributes.guardedFunctionIndices = guardedTargets;
		}
	}
	const attributes = relocateFunctionReferences(selectedAttributes, functionMap);
	const kernel = fn.kernel;
	const outputStart = kernel.instructionResultStart(instruction);
	const outputCount = kernel.instructionResultCount(instruction);
	const inputStart = kernel.instructionOperandStart(instruction);
	const inputCount = kernel.instructionOperandCount(instruction);
	const registers = new Array<number>(outputCount + inputCount);
	for (let index = 0; index < outputCount; index++) {
		registers[index] = registerForValue(kernel.resultAt(outputStart + index));
	}
	for (let index = 0; index < inputCount; index++) {
		registers[outputCount + index] = registerForValue(
			kernel.operandAt(inputStart + index),
		);
	}
	const immediateValues: Array<CompilerImmediateValue | undefined> = [];
	if (
		allowImmediateOperands &&
		(opcode === "call" ||
			opcode === "callForeign" ||
			opcode === "callKnown" ||
			opcode === "construct")
	) {
		for (let index = 0; index < inputCount; index++) {
			const input = kernel.operandAt(inputStart + index);
			const immediate = coreImmediateValue(fn, input);
			if (immediate === undefined) continue;
			const position = outputCount + index;
			registers[position] = -1;
			immediateValues[position] = immediate;
		}
	}
	return {
		type: contract.targetType,
		...attributes,
		...(immediateValues.length === 0 ? {} : { immediateValues }),
		...(REGISTERLESS_CORE_OPERATIONS.has(opcode) ? {} : { registers }),
	} as CompilerInstruction;
}

function lowerCoreSpecializations(
	fn: CoreFunctionStore,
	recipeTable: CoreSpecializationRecipeTable,
	recipeRows: ReadonlyArray<number>,
	instructions: ReadonlyMap<CoreInstructionId, CompilerInstruction>,
	blocks: ReadonlyMap<CoreBlockId, number>,
	registerForValue: (value: CoreValueId) => number,
): ReadonlyArray<CoreAllocatedRegion> {
	const requireInstruction = (instruction: CoreInstructionId): CompilerInstruction => {
		const lowered = instructions.get(instruction);
		if (lowered === undefined) {
			throw new Error(`Core plan lowering lost instruction @${instruction}`);
		}
		return lowered;
	};
	const requireBlock = (block: CoreBlockId): number => {
		const lowered = blocks.get(block);
		if (lowered === undefined) throw new Error(`Core plan lowering lost block b${block}`);
		return lowered;
	};
	const envelope = (row: number) => {
		const claims = coreSpecializationRecipeClaimsAt(recipeTable, row);
		return {
			anchors: coreSpecializationRecipeAnchorsAt(recipeTable, row).map(
				requireInstruction,
			),
			claimedInstructions: claims.map(requireInstruction),
			controlFlow: {
				ordinaryBlocks: coreSpecializationRecipeOrdinaryBlocksAt(recipeTable, row).map(
					requireBlock,
				),
				exceptionalBlocks: coreSpecializationRecipeExceptionalBlocksAt(
					recipeTable,
					row,
				).map(requireBlock),
			},
			cost: {
				score: claims.length - 1,
				metadataOperations: claims.length,
			},
		};
	};
	const admission = (row: number) => {
		const plan = coreSpecializationRecipeAdmissionAt(recipeTable, row);
		if (plan === undefined)
			throw new Error(
				`Core recipe ${coreSpecializationRecipeIdAt(recipeTable, row)} has no admission`,
			);
		return { anchor: requireInstruction(plan.anchor), mode: plan.mode };
	};
	const regions: Array<CoreAllocatedRegion> = [];
	for (const row of recipeRows) {
		const kind = coreSpecializationRecipeKindAt(recipeTable, row);
		const id = coreSpecializationRecipeIdAt(recipeTable, row);
		const anchors = coreSpecializationRecipeAnchorsAt(recipeTable, row);
		const claims = coreSpecializationRecipeClaimsAt(recipeTable, row);
		if (
			kind === "guarded-direct-call" ||
			kind === "fresh-array-length" ||
			kind === "function-call-chain"
		)
			continue;
		const anchor = anchors[0]!;
		const loweredAnchor = requireInstruction(anchor);
		if (kind === "numeric-fusion") {
			if (loweredAnchor.type !== "binary") {
				throw new Error(`Core numeric plan ${id} does not lower to binary`);
			}
			const recipeRepresentation = coreSpecializationRecipeRepresentationAt(
				recipeTable,
				row,
			);
			const representation =
				recipeRepresentation === "binary-pairs-truncating-i32" ||
				recipeRepresentation === "bigint-wrap-u64"
					? recipeRepresentation
					: "binary-pairs-f64";
			const bigIntWrapLeaves =
				representation === "bigint-wrap-u64"
					? coreSpecializationRecipePayloadAt(
							recipeTable,
							row,
							"numeric-fusion",
							"bigIntWrapLeaves",
						)!.map(({ kind, node, position, definition }) => {
							const binary = requireInstruction(node);
							const source = requireInstruction(definition);
							if (
								binary.type !== "binary" ||
								(source.type !== "createBigint" && source.type !== "callKnown") ||
								(kind === "constant") !== (source.type === "createBigint")
							) {
								throw new Error(`Core numeric plan ${id} has an invalid leaf`);
							}
							return { kind, node: binary, position, definition: source };
						})
					: undefined;
			const carry =
				representation === "bigint-wrap-u64"
					? coreSpecializationRecipePayloadAt(
							recipeTable,
							row,
							"numeric-fusion",
							"carried",
						)
					: undefined;
			let carried: Extract<CoreAllocatedRegion, { kind: "numeric-fusion" }>["carried"];
			if (carry !== undefined) {
				const { node, exitBlock, ...wrap } = carry;
				const binary = requireInstruction(node);
				if (binary.type !== "binary")
					throw new Error(`Core numeric plan ${id} lost its carried operand`);
				carried = {
					...wrap,
					node: binary,
					...(exitBlock === undefined ? {} : { exitBlock: requireBlock(exitBlock) }),
				};
			}
			const chain = claims.slice(
				0,
				claims.length -
					(bigIntWrapLeaves?.filter((leaf) => leaf.kind === "number-source").length ?? 0),
			);
			// A chain lowers to consecutive pairs; each finish but the last starts the next.
			const pairs = chain.slice(1).map((instruction, link) => {
				const start = chain[link]!;
				const result =
					fn.kernel.instructionResultCount(start) === 0
						? undefined
						: fn.kernel.resultAt(fn.kernel.instructionResultStart(start));
				if (result === undefined) {
					throw new Error(`Core numeric plan ${id} has no result`);
				}
				const first = requireInstruction(start);
				const lowered = requireInstruction(instruction);
				const operandStart = fn.kernel.instructionOperandStart(instruction);
				const operandCount = fn.kernel.instructionOperandCount(instruction);
				let input = -1;
				for (let index = 0; index < operandCount; index++) {
					if (fn.kernel.operandAt(operandStart + index) === result) {
						input = index;
						break;
					}
				}
				// Only a wrapping BigInt chain ends at the known call that reads its value; a
				// call finish has no binary operand position, so the first is recorded.
				const wrappingFinish =
					representation === "bigint-wrap-u64" && link + 2 === chain.length;
				if (
					first.type !== "binary" ||
					(lowered.type !== "binary" && lowered.type !== "callKnown") ||
					(lowered.type === "callKnown") !== wrappingFinish ||
					(lowered.type === "binary" && input !== 0 && input !== 1)
				) {
					throw new Error(`Core numeric plan ${id} has an invalid finish`);
				}
				return {
					first,
					finish: lowered,
					firstUsePosition: (lowered.type === "binary" ? input + 1 : 1) as 1 | 2,
				};
			});
			if (pairs.length === 0) {
				throw new Error(`Core numeric plan ${id} has no fused pair`);
			}
			regions.push({
				...envelope(row),
				cost: { score: pairs.length, metadataOperations: claims.length },
				anchors: [loweredAnchor, pairs[0]!.finish],
				kind: "numeric-fusion",
				license: {
					guard: "structural",
					genericTwin: "retained",
					materialization: "none",
					admission: admission(row),
				},
				representation,
				composition: "overlay",
				runtimeGuard:
					representation === "binary-pairs-truncating-i32"
						? "int32-operands"
						: representation === "bigint-wrap-u64"
							? "bigint-operands"
							: "primitive-number-operands",
				pairs,
				...(bigIntWrapLeaves === undefined ? {} : { bigIntWrapLeaves }),
				...(carried === undefined ? {} : { carried }),
			});
			continue;
		}
		if (kind === "indexed-length-loop") {
			const indexed = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"indexed-length-loop",
				"indexedLengthLoop",
			);
			const load = requireInstruction(indexed.load);
			const comparison = requireInstruction(indexed.comparison);
			if (load.type !== "loadPropertyStatic" || comparison.type !== "binary") {
				throw new Error(`Core indexed-length plan ${id} lost its anchors`);
			}
			const elements = indexed.elements.map((element) => {
				const instruction = requireInstruction(element.instruction);
				const index =
					element.index === undefined ? undefined : requireInstruction(element.index);
				if (
					(element.kind === "load" && instruction.type !== "loadProperty") ||
					(element.kind === "store" && instruction.type !== "storeProperty") ||
					(index !== undefined && index.type !== "binary")
				) {
					throw new Error(`Core indexed-length plan ${id} lost an element`);
				}
				return {
					instruction: instruction as Extract<
						CompilerInstruction,
						{ type: "loadProperty" | "storeProperty" }
					>,
					kind: element.kind,
					arrayIndexIsUint32: element.arrayIndexIsUint32,
					...(index === undefined
						? {}
						: {
								index,
							}),
				};
			});
			const reverseInduction =
				indexed.reverseInduction === undefined
					? undefined
					: {
							coercion: requireInstruction(indexed.reverseInduction.coercion),
							update: requireInstruction(indexed.reverseInduction.update),
						};
			if (
				reverseInduction !== undefined &&
				(reverseInduction.coercion.type !== "unary" ||
					reverseInduction.update.type !== "unary")
			) {
				throw new Error(`Core indexed-length plan ${id} lost its reverse induction`);
			}
			regions.push({
				...envelope(row),
				anchors: [load, comparison],
				kind: "indexed-length-loop",
				license: {
					guard: "structural",
					genericTwin: "retained",
					materialization: "none",
					admission: admission(row),
				},
				representation: "live-indexed-length-loops",
				cost: {
					score: 4 + elements.length * 3 + (reverseInduction === undefined ? 0 : 4),
					metadataOperations:
						2 +
						elements.length +
						elements.filter(({ index }) => index !== undefined).length +
						(reverseInduction === undefined ? 0 : 2),
				},
				runtimeGuard: "array-or-numeric-typed-array",
				sites: [
					{
						load,
						comparison,
						lengthPosition: indexed.lengthPosition,
						...(reverseInduction === undefined
							? {}
							: {
									reverseInduction: {
										coercion: reverseInduction.coercion as Extract<
											CompilerInstruction,
											{ type: "unary" }
										>,
										update: reverseInduction.update as Extract<
											CompilerInstruction,
											{ type: "unary" }
										>,
									},
								}),
						elements,
					},
				],
			});
			continue;
		}
		if (
			kind === "array-values-iterator-cursor" ||
			kind === "string-iterator-cursor" ||
			kind === "typed-array-iterator-cursor" ||
			kind === "map-iterator-cursor" ||
			kind === "set-iterator-cursor"
		) {
			const cursor = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				kind,
				"iteratorCursor",
			);
			const initialize = requireInstruction(cursor.initialize);
			const steps = cursor.steps.map(requireInstruction);
			if (
				initialize.type !== "getIterator" ||
				steps.length === 0 ||
				steps.some((step) => step.type !== "iteratorStep")
			) {
				throw new Error(`Core iterator plan ${id} lost its protocol steps`);
			}
			const iteratorSteps = steps.filter(
				(step): step is Extract<CompilerInstruction, { type: "iteratorStep" }> =>
					step.type === "iteratorStep",
			);
			const common = {
				...envelope(row),
				anchors: [initialize, iteratorSteps[0]!] as const,
				license: {
					guard: "structural" as const,
					genericTwin: "retained" as const,
					materialization: "none" as const,
					admission: admission(row),
				},
				cost: {
					score: iteratorSteps.length * 8,
					metadataOperations: 1 + iteratorSteps.length,
				},
				initialize,
				steps: iteratorSteps,
				runtimeGuard: "exact-iterator-brand-next-target" as const,
				stateSynchronization: "authoritative-language-object" as const,
				suspension: "forbidden" as const,
			};
			const closes = (cursor.closes ?? []).map(requireInstruction);
			if (closes.some((close) => close.type !== "iteratorClose")) {
				throw new Error(`Core iterator plan ${id} lost its protocol closes`);
			}
			// A cursor whose closes are known may defer allocating its iterator.
			const deferrable = {
				cost: {
					...common.cost,
					metadataOperations: common.cost.metadataOperations + closes.length,
				},
				stateSynchronization:
					cursor.closes === undefined
						? ("authoritative-language-object" as const)
						: ("materialize-before-observation" as const),
				closes: closes.filter(
					(close): close is Extract<CompilerInstruction, { type: "iteratorClose" }> =>
						close.type === "iteratorClose",
				),
			};
			switch (kind) {
				case "array-values-iterator-cursor":
					regions.push({
						...common,
						...deferrable,
						kind: kind,
						representation: "array-values-authoritative-cursor",
						protocol: "array-values",
					});
					break;
				case "string-iterator-cursor":
					regions.push({
						...common,
						kind: kind,
						representation: "string-authoritative-cursor",
						protocol: "string",
					});
					break;
				case "typed-array-iterator-cursor":
					regions.push({
						...common,
						kind: kind,
						representation: "typed-array-authoritative-cursor",
						protocol: "typed-array-values",
					});
					break;
				case "map-iterator-cursor":
					regions.push({
						...common,
						...deferrable,
						kind: kind,
						representation: "map-authoritative-cursor",
						protocol: "map",
					});
					break;
				case "set-iterator-cursor":
					regions.push({
						...common,
						...deferrable,
						kind: kind,
						representation: "set-authoritative-cursor",
						protocol: "set",
					});
					break;
			}
			continue;
		}
		if (kind === "iterator-result-virtualization") {
			const virtualization = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"iterator-result-virtualization",
				"iteratorResultVirtualization",
			);
			const steps = virtualization.steps.map(requireInstruction);
			if (steps.length === 0 || steps.some((step) => step.type !== "iteratorStep")) {
				throw new Error(`Core iterator-result plan ${id} lost its steps`);
			}
			const iteratorSteps = steps.filter(
				(step): step is Extract<CompilerInstruction, { type: "iteratorStep" }> =>
					step.type === "iteratorStep",
			);
			regions.push({
				...envelope(row),
				anchors: [iteratorSteps[0]!] as const,
				kind: "iterator-result-virtualization",
				license: {
					guard: virtualization.guard,
					genericTwin: "retained",
					materialization: "on-demand",
					admission: admission(row),
				},
				representation: "virtual-iterator-result",
				composition: "overlay",
				cost: {
					score: iteratorSteps.length * 6,
					metadataOperations: iteratorSteps.length,
				},
				steps: iteratorSteps,
				runtimeGuard: "exact-builtin-iterator-next",
				correspondence: "done-value-observation",
				fallback: "materialize-result-then-observe",
			});
			continue;
		}
		if (kind === "iterator-entry-pair-virtualization") {
			const entry = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"iterator-entry-pair-virtualization",
				"iteratorEntryPairVirtualization",
			);
			const cursorInitialize = requireInstruction(entry.cursorInitialize);
			const outerStep = requireInstruction(entry.outerStep);
			const innerInitialize = requireInstruction(entry.innerInitialize);
			const innerSteps = entry.innerSteps.map(requireInstruction);
			const innerCloses = entry.innerCloses.map(requireInstruction);
			if (
				cursorInitialize.type !== "getIterator" ||
				outerStep.type !== "iteratorStep" ||
				innerInitialize.type !== "getIterator" ||
				innerSteps.some((step) => step.type !== "iteratorStep") ||
				innerCloses.some((close) => close.type !== "iteratorClose")
			) {
				throw new Error(`Core iterator-entry plan ${id} lost its protocol`);
			}
			const loweredInnerSteps = innerSteps.filter(
				(step): step is Extract<CompilerInstruction, { type: "iteratorStep" }> =>
					step.type === "iteratorStep",
			);
			const loweredInnerCloses = innerCloses.filter(
				(close): close is Extract<CompilerInstruction, { type: "iteratorClose" }> =>
					close.type === "iteratorClose",
			);
			if (loweredInnerSteps.length !== 2) {
				throw new Error(`Core iterator-entry plan ${id} lost its pair steps`);
			}
			regions.push({
				...envelope(row),
				anchors: [outerStep, innerInitialize] as const,
				kind: "iterator-entry-pair-virtualization",
				license: {
					guard: entry.guard,
					genericTwin: "retained",
					materialization: "on-demand",
					admission: admission(row),
				},
				representation: "virtual-iterator-entry-pair",
				composition: "overlay",
				cost: { score: 32, metadataOperations: claims.length },
				cursorInitialize,
				outerStep,
				innerInitialize,
				innerSteps: [loweredInnerSteps[0]!, loweredInnerSteps[1]!],
				innerCloses: loweredInnerCloses,
				runtimeGuard: "exact-entry-pair-cursor",
				correspondence: "entry-pair-elements",
				stateSynchronization: "authoritative-language-object",
				fallback: "materialize-entry-pair-then-iterate",
			});
			continue;
		}
		if (kind === "string-split-cursor") {
			const cursor = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-split-cursor",
				"stringSplitCursor",
			);
			const property =
				cursor.property === undefined ? undefined : requireInstruction(cursor.property);
			const call = requireInstruction(cursor.call);
			const length = requireInstruction(cursor.length);
			const compare = requireInstruction(cursor.compare);
			const branch = requireInstruction(cursor.branch);
			const element = requireInstruction(cursor.element);
			const trimProperty = requireInstruction(cursor.trimProperty);
			const trimCall = requireInstruction(cursor.trimCall);
			const advance =
				cursor.advance === undefined ? undefined : requireInstruction(cursor.advance);
			const increment = requireInstruction(cursor.increment);
			const backedge = requireInstruction(cursor.backedge);
			const primitiveStringLengths =
				cursor.primitiveStringLengths.map(requireInstruction);
			if (
				(property !== undefined && property.type !== "loadPropertyStatic") ||
				(call.type !== "call" && call.type !== "callKnown") ||
				length.type !== "loadPropertyStatic" ||
				compare.type !== "binary" ||
				branch.type !== "jumpIf" ||
				element.type !== "loadProperty" ||
				trimProperty.type !== "loadPropertyStatic" ||
				trimCall.type !== "call" ||
				(advance !== undefined && advance.type !== "unary") ||
				increment.type !== "unary" ||
				backedge.type !== "jump" ||
				primitiveStringLengths.some(
					(primitiveLength) => primitiveLength.type !== "loadPropertyStatic",
				)
			) {
				throw new Error(`Core String.split cursor ${id} lost its trace`);
			}
			regions.push({
				...envelope(row),
				anchors: [call, branch, length, backedge],
				kind: "string-split-cursor",
				license: {
					guard: cursor.guard,
					genericTwin: "retained",
					materialization: "on-demand",
					admission: admission(row),
				},
				representation: "split-cursor-spans",
				...(property === undefined ? {} : { property }),
				propertyPlacement: cursor.propertyPlacement,
				splitIdentity: cursor.splitIdentity,
				trimIdentity: cursor.trimIdentity,
				compare,
				element,
				trimProperty,
				trimCall,
				...(advance?.type === "unary" ? { advance } : {}),
				increment,
				resultRegisters: cursor.resultValues.map(registerForValue),
				primitiveStringLengths: primitiveStringLengths.filter(
					(
						primitiveLength,
					): primitiveLength is Extract<
						CompilerInstruction,
						{ type: "loadPropertyStatic" }
					> => primitiveLength.type === "loadPropertyStatic",
				),
				exitBlock: requireBlock(cursor.exitBlock),
			});
			continue;
		}
		if (kind === "string-split-projection") {
			const split = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-split-projection",
				"stringSplitProjection",
			);
			const call = requireInstruction(split.call);
			const property =
				split.property === undefined ? undefined : requireInstruction(split.property);
			const separator = requireInstruction(split.separator);
			if (
				(call.type !== "call" && call.type !== "callKnown") ||
				(property !== undefined && property.type !== "loadPropertyStatic") ||
				separator.type !== "createString"
			) {
				throw new Error(`Core String.split plan ${id} lost its producers`);
			}
			const loads = split.loads.map((load) => {
				const instruction = requireInstruction(load.instruction);
				if (load.kind === "length") {
					if (instruction.type !== "loadPropertyStatic") {
						throw new Error(`Core String.split plan ${id} lost a length load`);
					}
					return { instruction, kind: "length" as const };
				}
				const key = requireInstruction(load.key);
				if (instruction.type !== "loadProperty" || key.type !== "createNumber") {
					throw new Error(`Core String.split plan ${id} lost an element load`);
				}
				return {
					instruction,
					kind: "element" as const,
					index: load.index,
					key,
				};
			});
			regions.push({
				...envelope(row),
				anchors: [call, loads[0]!.instruction],
				kind: "string-split-projection",
				license: {
					guard: split.guard,
					genericTwin: "retained",
					materialization: "whole-region",
					admission: admission(row),
				},
				representation: "projected-elements",
				...(property === undefined ? {} : { property }),
				propertyPlacement: split.propertyPlacement,
				splitIdentity: split.splitIdentity,
				separator,
				separatorStringIndex: split.separatorStringIndex,
				resultRegisters: split.resultValues.map(registerForValue),
				loads,
			});
			continue;
		}
		if (kind === "regexp-exec-projection") {
			const regexp = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"regexp-exec-projection",
				"regexpExecProjection",
			);
			const call = requireInstruction(regexp.call);
			const property =
				regexp.property === undefined ? undefined : requireInstruction(regexp.property);
			if (
				(call.type !== "call" && call.type !== "callKnown") ||
				(property !== undefined && property.type !== "loadPropertyStatic")
			) {
				throw new Error(`Core RegExp.exec plan ${id} lost its call`);
			}
			const nullChecks = regexp.nullChecks.map((check) => {
				const comparison = requireInstruction(check.comparison);
				const nullValue = requireInstruction(check.nullValue);
				if (comparison.type !== "binary" || nullValue.type !== "createNull") {
					throw new Error(`Core RegExp.exec plan ${id} lost a null check`);
				}
				return { comparison, nullValue };
			});
			const lockedLiteral =
				regexp.lockedLiteral === undefined
					? undefined
					: (() => {
							const constructorIntrinsic = requireInstruction(
								regexp.lockedLiteral.constructorIntrinsic,
							);
							const construct = requireInstruction(regexp.lockedLiteral.construct);
							if (
								(constructorIntrinsic.type !== "loadIntrinsic" &&
									constructorIntrinsic.type !== "loadPrimordial") ||
								(construct.type !== "construct" && construct.type !== "callKnown")
							) {
								throw new Error(`Core RegExp.exec plan ${id} lost its literal`);
							}
							return { constructorIntrinsic, construct };
						})();
			const loads = regexp.loads.map((load) => {
				const instruction = requireInstruction(load.instruction);
				const key = load.key === undefined ? undefined : requireInstruction(load.key);
				if (
					(instruction.type !== "loadProperty" &&
						instruction.type !== "loadPropertyStatic") ||
					(key !== undefined && key.type !== "createNumber")
				) {
					throw new Error(`Core RegExp.exec plan ${id} lost a capture`);
				}
				const consumer = load.consumer;
				if (consumer === undefined) {
					return {
						instruction,
						key,
						selector: load.selector,
					};
				}
				if (consumer.kind === "length") {
					const consumerProperty = requireInstruction(consumer.property);
					if (consumerProperty.type !== "loadPropertyStatic") {
						throw new Error(`Core RegExp.exec plan ${id} lost a length`);
					}
					return {
						instruction,
						key,
						selector: load.selector,
						consumer: { kind: "length" as const, property: consumerProperty },
					};
				}
				if (consumer.kind === "number") {
					const intrinsic =
						consumer.intrinsic === undefined
							? undefined
							: requireInstruction(consumer.intrinsic);
					const consumerCall = requireInstruction(consumer.call);
					if (
						(intrinsic !== undefined && intrinsic.type !== "loadIntrinsic") ||
						(consumerCall.type !== "call" && consumerCall.type !== "callKnown")
					) {
						throw new Error(`Core RegExp.exec plan ${id} lost Number`);
					}
					return {
						instruction,
						key,
						selector: load.selector,
						consumer: {
							kind: "number" as const,
							intrinsic,
							call: consumerCall,
						},
					};
				}
				if (consumer.kind === "charCodeAtZero") {
					const consumerProperty = requireInstruction(consumer.property);
					const consumerCall = requireInstruction(consumer.call);
					const zero =
						consumer.zero === undefined ? undefined : requireInstruction(consumer.zero);
					if (
						consumerProperty.type !== "loadPropertyStatic" ||
						consumerCall.type !== "call" ||
						(zero !== undefined && zero.type !== "createNumber")
					) {
						throw new Error(`Core RegExp.exec plan ${id} lost charCodeAt`);
					}
					return {
						instruction,
						key,
						selector: load.selector,
						consumer: {
							kind: "charCodeAtZero" as const,
							methodIdentity: consumer.methodIdentity,
							property: consumerProperty,
							call: consumerCall,
							...(zero === undefined ? {} : { zero }),
						},
					};
				}
				const upperProperty = requireInstruction(consumer.upperProperty);
				const upperCall = requireInstruction(consumer.upperCall);
				const lowerProperty = requireInstruction(consumer.lowerProperty);
				const lowerCall = requireInstruction(consumer.lowerCall);
				const resultMoves = consumer.resultMoves.map((resultMove) => {
					const move = requireInstruction(resultMove);
					if (move.type !== "move") {
						throw new Error(`Core RegExp.exec plan ${id} lost a move`);
					}
					return move;
				});
				const lengthProperty = requireInstruction(consumer.lengthProperty);
				if (
					upperProperty.type !== "loadPropertyStatic" ||
					upperCall.type !== "call" ||
					lowerProperty.type !== "loadPropertyStatic" ||
					lowerCall.type !== "call" ||
					lengthProperty.type !== "loadPropertyStatic"
				) {
					throw new Error(`Core RegExp.exec plan ${id} lost ASCII case`);
				}
				return {
					instruction,
					key,
					selector: load.selector,
					consumer: {
						kind: "asciiCaseLength" as const,
						methodIdentity: consumer.methodIdentity,
						upperProperty,
						upperCall,
						lowerProperty,
						lowerCall,
						resultMoves,
						lengthProperty,
					},
				};
			});
			regions.push({
				...envelope(row),
				anchors: loads.length === 0 ? [call] : [call, loads[0]!.instruction],
				kind: "regexp-exec-projection",
				// A single exec can elide its result allocation without removing an instruction.
				cost: {
					score: coreSpecializationRecipeRuntimeBenefitAt(recipeTable, row),
					metadataOperations: claims.length,
				},
				license: {
					guard: regexp.guard,
					genericTwin: "retained",
					materialization: "whole-region",
					admission: admission(row),
				},
				representation: "regexp-capture-spans",
				property,
				propertyPlacement: regexp.propertyPlacement,
				resultRegisters: regexp.resultValues.map(registerForValue),
				groupsRegisters: regexp.groupsValues.map(registerForValue),
				nullChecks,
				...(lockedLiteral === undefined ? {} : { lockedLiteral }),
				lastIndexEffect: "retained-call-twin",
				loads,
			});
			continue;
		}
		if (kind === "regexp-iterator-projection") {
			const regexp = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"regexp-iterator-projection",
				"regexpIteratorProjection",
			);
			const step = requireInstruction(regexp.step);
			const doneBranch = requireInstruction(regexp.doneBranch);
			if (step.type !== "iteratorStep" || doneBranch.type !== "jumpIf") {
				throw new Error(`Core RegExp iterator plan ${id} lost its step`);
			}
			const loads = regexp.loads.map((load) => {
				const instruction = requireInstruction(load.instruction);
				const key = requireInstruction(load.key);
				const numberIntrinsic =
					load.numberIntrinsic === undefined
						? undefined
						: requireInstruction(load.numberIntrinsic);
				const numberCall = requireInstruction(load.numberCall);
				if (
					instruction.type !== "loadProperty" ||
					key.type !== "createNumber" ||
					(numberIntrinsic !== undefined && numberIntrinsic.type !== "loadIntrinsic") ||
					(numberCall.type !== "call" && numberCall.type !== "callKnown")
				) {
					throw new Error(`Core RegExp iterator plan ${id} lost a capture`);
				}
				return {
					instruction,
					key,
					captureIndex: load.captureIndex,
					numberIntrinsic,
					numberCall,
				};
			});
			regions.push({
				...envelope(row),
				anchors: [step, doneBranch, loads[0]!.instruction],
				kind: "regexp-iterator-projection",
				license: {
					guard: regexp.guard,
					genericTwin: "retained",
					materialization: "on-demand",
					admission: admission(row),
				},
				representation: "regexp-iterator-capture-spans",
				doneBranch,
				exitBlock: requireBlock(regexp.exitBlock),
				resultRegisters: regexp.resultValues.map(registerForValue),
				statefulEffect: "iterator-last-index-retained-step",
				runtimeGuard: "exact-brand-next-realm-regexp",
				loads,
			});
			continue;
		}
		if (kind === "string-span") {
			const span = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-span",
				"stringSpan",
			);
			const property =
				span.property === undefined ? undefined : requireInstruction(span.property);
			const call = requireInstruction(span.call);
			if (
				(property !== undefined && property.type !== "loadPropertyStatic") ||
				(call.type !== "call" && call.type !== "callKnown")
			)
				throw new Error(`Core String span ${id} lost its producer`);
			const consumers = span.consumers.map((consumer) => ({
				instruction: requireInstruction(consumer.instruction),
				value: registerForValue(consumer.value),
				kind: consumer.kind,
			}));
			regions.push({
				...envelope(row),
				anchors: [call, consumers[0]!.instruction],
				kind: "string-span",
				license: {
					guard: span.guard,
					genericTwin: "retained",
					materialization: "on-demand",
					admission: admission(row),
				},
				representation: "primitive-string-span",
				rangeOperation: span.rangeOperation,
				property,
				propertyPlacement: span.propertyPlacement,
				builtinIdentities: span.builtinIdentities,
				resultRegisters: span.resultValues.map(registerForValue),
				consumers,
			});
			continue;
		}

		if (kind === "string-method-chain") {
			const chain = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-method-chain",
				"stringMethodChain",
			);
			const property = requireInstruction(chain.property);
			const call = requireInstruction(chain.call);
			if (property.type !== "loadPropertyStatic" || call.type !== "call") {
				throw new Error(`Core String method chain ${id} lost its call`);
			}
			regions.push({
				...envelope(row),
				anchors: [property, call],
				kind: "string-method-chain",
				license: {
					guard: chain.guard,
					genericTwin: "retained",
					materialization: "none",
					admission: admission(row),
				},
				representation: "captured-string-method",
				cost: { score: 12, metadataOperations: 2 },
				property,
				call,
				operation: chain.operation,
				methodIdentity: chain.methodIdentity,
				runtimeGuard: "primitive-string-receiver",
				evaluationOrder: "capture-property-before-arguments",
			});
			continue;
		}
		if (kind === "builtin-collection-call-chain") {
			const chain = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"builtin-collection-call-chain",
				"builtinCollectionCall",
			);
			const property = requireInstruction(chain.property);
			const call = requireInstruction(chain.call);
			if (property.type !== "loadPropertyStatic" || call.type !== "call") {
				throw new Error(`Core collection plan ${id} lost its call`);
			}
			regions.push({
				...envelope(row),
				anchors: [property, call],
				kind: "builtin-collection-call-chain",
				license: {
					guard: chain.guard,
					genericTwin: "retained",
					materialization: "none",
					admission: admission(row),
				},
				representation: "captured-collection-method",
				cost: { score: 14, metadataOperations: 2 },
				property,
				call,
				operation: chain.operation,
				runtimeGuard: "exact-collection-method",
				calleeGuard: chain.calleeGuard,
				evaluationOrder: "capture-property-before-arguments",
			});
			continue;
		}
		if (kind === "stack-object-plan") {
			const stack = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"stack-object-plan",
				"stackObject",
			);
			const allocation = requireInstruction(stack.allocation);
			if (
				allocation.type !== "createObject" &&
				allocation.type !== "createObjectShaped" &&
				(allocation.type !== "call" || stack.keys === undefined)
			) {
				throw new Error(`Core stack-object plan ${id} has no allocation`);
			}
			const accesses = stack.accesses.map(({ instruction, slot }) => {
				const lowered = requireInstruction(instruction);
				if (
					lowered.type !== "loadProperty" &&
					lowered.type !== "loadPropertyStatic" &&
					lowered.type !== "storeProperty" &&
					lowered.type !== "storePropertyStatic"
				) {
					throw new Error(`Core stack-object plan ${id} has an invalid access`);
				}
				return { instruction: lowered, slot };
			});
			const materializations = stack.materializations.map(
				({ instruction, kind, values }) => {
					const lowered = requireInstruction(instruction);
					if (
						(kind === "return" && lowered.type !== "return") ||
						(kind !== "return" && values === undefined) ||
						(kind === "lend" && lowered.type !== "call")
					)
						throw new Error(
							`Core stack-object plan ${id} has an invalid materialization`,
						);
					return {
						instruction: lowered,
						kind,
						...(values === undefined ? {} : { values: values.map(registerForValue) }),
					};
				},
			);
			const materializes = materializations.length > 0;
			regions.push({
				...envelope(row),
				anchors: [allocation],
				kind: "stack-object-plan",
				license: {
					guard: {
						dependencies: [],
						obligations: [
							{
								kind: "fallback",
								id: `${id}:fallback`,
								cause: "escape",
							},
							...materializations.map((_, index) => ({
								kind: "materialize" as const,
								id: `${id}:materialize:${index}`,
								cause: "escape" as const,
							})),
						],
					},
					genericTwin: "retained",
					materialization: materializes ? "on-demand" : "none",
					admission: admission(row),
				},
				representation: "activation-local-fixed-shape-objects",
				cost: {
					score: Math.max(1, stack.slotCount),
					metadataOperations: claims.length,
				},
				sites: [
					{
						allocation,
						mode: stack.mode,
						slotCount: stack.slotCount,
						accesses,
						materializations,
						...(stack.keys === undefined ? {} : { keys: stack.keys }),
					},
				],
			});
			continue;
		}
		if (kind === "dense-array-plan") continue;
		throw new Error("Core target encountered an unsupported specialization plan");
	}
	return regions;
}

interface CoreRecordCalls {
	readonly calls: ReadonlyMap<CoreInstructionId, CoreRecordUses>;
	readonly objects: ReadonlyMap<CoreInstructionId, CoreRecordUses>;
}

const NO_CORE_RECORD_CALLS: CoreRecordCalls = { calls: new Map(), objects: new Map() };
const NO_RECORD_OBJECT_WIDTHS: ReadonlyMap<
	CoreInstructionId,
	ReadonlyArray<CoreRecordStorageField>
> = new Map();

function lowerRecordUses(
	uses: CoreRecordUses,
	loweredInstructions: ReadonlyMap<CoreInstructionId, CompilerInstruction>,
): CoreTargetRecordUses {
	return {
		loads: uses.loads.map(({ instruction, field }) => ({
			instruction: loweredInstructions.get(instruction)!,
			field,
		})),
		stores: uses.stores.map(({ instruction, field }) => ({
			instruction: loweredInstructions.get(instruction)!,
			field,
		})),
		observers: uses.observers.map((observer) => loweredInstructions.get(observer)!),
		...(uses.passes === undefined
			? {}
			: {
					passes: uses.passes.map(({ instruction, argument }) => ({
						instruction: loweredInstructions.get(instruction)!,
						argument,
					})),
				}),
	};
}

interface CoreFieldCall {
	readonly allocation: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly valueRepresentations: ReadonlyArray<CorePlanRepresentation>;
	readonly entries: Array<{
		readonly functionIndex: number;
		readonly entryId: number;
	}>;
}

const EMPTY_FACT_REGISTERS: ReadonlyArray<number> = Object.freeze([]);

function lowerInstructionFacts(
	kinds: CoreInstructionFacts | undefined,
	registers: ReadonlyArray<number>,
	inputOffset: number,
	effectMask: number,
): InstructionFacts {
	if (kinds === undefined) return { effectMask };
	return {
		inputKindMasks: kinds.masks,
		resultKindMasks: kinds.results,
		inputIntegerRanges: kinds.inputIntegerRanges,
		resultIntegerRanges: kinds.resultIntegerRanges,
		registers,
		inputOffset,
		effectMask,
	};
}

/**
 * The plan rows one function family's preparation and lowering read besides its Core
 * function and the shared tables. The owner splits them from the whole-program plan;
 * they hold plain data only.
 */
export interface CoreTargetFamilyRows {
	readonly functionIndex: number;
	readonly mappedCallHints: ReadonlyMap<CoreInstructionId, ReadonlyArray<CoreFunctionId>>;
	readonly directEntryIds: ReadonlyMap<CoreInstructionId, number>;
	readonly numericSortCallbacks: ReadonlyMap<
		CoreInstructionId,
		CompilerNumericSortCallback
	>;
	readonly directEntryTargets: ReadonlyMap<
		CoreInstructionId,
		{ target: CoreFunctionId; guarded: boolean }
	>;
	readonly directEntryPlans: ReadonlyArray<CoreDirectEntryPlan>;
	/**
	 * The ordinary control-flow edges of each direct entry, aligned with
	 * `directEntryPlans`. The owner resolves them, since the proof behind them is keyed
	 * by its own plan and Core function objects.
	 */
	readonly directEntryOrdinaryEdges: ReadonlyArray<ReadonlySet<number> | undefined>;
	/**
	 * Storage widths of each direct entry's record result and record parameters,
	 * aligned with `directEntryPlans` and their `recordParameters`.
	 */
	readonly directEntryRecordWidths: ReadonlyArray<
		CoreTargetEntryRecordWidths | undefined
	>;
	readonly directBuiltinCallbacks: ReadonlyMap<CoreInstructionId, CoreFunctionId>;
	readonly fieldCallPlans: ReadonlyArray<CoreFieldCall>;
	readonly recordCalls: CoreRecordCalls;
	/** Storage widths of each record object in `recordCalls`, by allocation. */
	readonly recordObjectWidths: ReadonlyMap<
		CoreInstructionId,
		ReadonlyArray<CoreRecordStorageField> | undefined
	>;
	readonly unsignedArithmetic: ReadonlySet<CoreInstructionId>;
	readonly privateNumericArrayElements: ReadonlySet<CoreInstructionId>;
	readonly privatePackedRestArrayElements: ReadonlyArray<CorePrivatePackedRestArrayElementPlan>;
	readonly instructionFacts: ReadonlyArray<CoreInstructionFacts | undefined>;
	readonly recipeRows: ReadonlyArray<number>;
	readonly blockOrder: ReadonlyArray<CoreBlockId>;
	readonly exactArrayAccesses: ReadonlyMap<CoreInstructionId, CoreExactArrayAccess>;
	readonly classLayoutSites:
		| ReadonlyMap<CoreInstructionId, CompilerClassLayoutSite>
		| undefined;
	readonly classLayoutCalls:
		| ReadonlyMap<CoreInstructionId, ReadonlyArray<number>>
		| undefined;
	readonly receiverReserve: number | undefined;
	readonly prototypeCallTargets:
		| ReadonlyMap<CoreInstructionId, CoreFunctionId>
		| undefined;
}

export interface CoreTargetEntryRecordWidths {
	readonly result: ReadonlyArray<CoreRecordStorageField> | undefined;
	readonly parameters: ReadonlyArray<ReadonlyArray<CoreRecordStorageField> | undefined>;
}

/** Whole-program tables every family job reads, complete before the first job runs. */
export interface CoreTargetSharedTables {
	readonly functionMap: CoreTargetFunctionMap;
	/** Its storage is keyed by the table's identity, so it is shared by reference. */
	readonly recipeTable: CoreSpecializationRecipeTable;
	readonly siteFacts: ReadonlyMap<string, CompilerSiteFacts>;
	readonly foreignSlots: ReadonlyMap<number, FfiDirectEntry>;
}

/** One family job's own inputs: its Core function and its plan rows. */
export interface CoreTargetFamilyInput {
	readonly coreFunction: CoreFunctionStore;
	readonly rows: CoreTargetFamilyRows;
}

/**
 * Prepare one family for both targets. `profileSites` is the one shared write: a build
 * with per-site profile facts records each lowered instruction's site in the owner's
 * identity-keyed table, so such builds run their jobs on the owner.
 */
function prepareFunctionForTargets(
	{ coreFunction, rows }: CoreTargetFamilyInput,
	shared: CoreTargetSharedTables,
	profileSites: WeakMap<object, CompilerSiteFacts> | undefined,
) {
	const {
		functionIndex: executionFunction,
		mappedCallHints,
		directEntryIds,
		numericSortCallbacks,
		directEntryTargets,
		directEntryPlans,
		directEntryOrdinaryEdges,
		directEntryRecordWidths,
		directBuiltinCallbacks,
		fieldCallPlans,
		recordCalls,
		recordObjectWidths,
		unsignedArithmetic,
		privateNumericArrayElements,
		privatePackedRestArrayElements,
		instructionFacts,
		recipeRows,
		blockOrder,
		exactArrayAccesses,
	} = rows;
	const { functionMap, recipeTable, siteFacts } = shared;
	const foreignCalls = coreForeignCalls(coreFunction, shared.foreignSlots);
	const privatePackedRestElements = new Map(
		privatePackedRestArrayElements.map((plan) => [plan.instruction, plan]),
	);
	const privatePackedRestAllocations = new Map(
		privatePackedRestArrayElements.map((plan) => [plan.allocation, plan]),
	);
	const privatePackedRestLengths = new Map(
		privatePackedRestArrayElements.flatMap((plan) =>
			plan.lengthLoads.map((instruction) => [instruction, plan] as const),
		),
	);
	const protectedInstructions = new Set(
		recipeRows.flatMap((row) => coreSpecializationRecipeClaimsAt(recipeTable, row)),
	);
	const omittedInstructions = immediateOnlyInstructions(
		coreFunction,
		protectedInstructions,
	);
	const guardedTargets = new Map(mappedCallHints);
	const exactCallTargets = new Set<CoreInstructionId>();
	for (const row of recipeRows) {
		if (coreSpecializationRecipeKindAt(recipeTable, row) !== "guarded-direct-call")
			continue;
		guardedTargets.set(
			coreSpecializationRecipeAnchorsAt(recipeTable, row)[0]!,
			coreSpecializationRecipeTargetFunctionsAt(recipeTable, row),
		);
		if (coreSpecializationRecipeRepresentationAt(recipeTable, row) === "exact-function") {
			exactCallTargets.add(coreSpecializationRecipeAnchorsAt(recipeTable, row)[0]!);
		}
	}
	for (const [instruction, { target, guarded }] of directEntryTargets) {
		guardedTargets.set(instruction, [target]);
		if (!guarded) exactCallTargets.add(instruction);
	}
	for (const site of fieldCallPlans) {
		guardedTargets.set(site.call, [
			...new Set([
				...(guardedTargets.get(site.call) ?? []),
				...site.entries.map((entry) => functionMap.executionToCore[entry.functionIndex]!),
			]),
		]);
	}
	const denseReserveLengths = new Map<CoreInstructionId, number>();
	const plannedBuiltinCalls = new Map<CoreInstructionId, CoreAttributeValue>();
	const plannedExactCollectionReceivers = new Map<
		CoreInstructionId,
		CoreAttributeValue
	>();
	const plannedExactArrayLengths = new Map<CoreInstructionId, CoreAttributeValue>(
		[...exactArrayAccesses].flatMap(([instruction, access]) =>
			access === "length" ? [[instruction, true] as const] : [],
		),
	);
	const plannedDirectStringCharCodeAtPositions = new Map<
		CoreInstructionId,
		CoreAttributeValue
	>();
	const plannedPrimitiveStringLengths = new Map<CoreInstructionId, CoreAttributeValue>();
	const plannedDirectFunctionCalls = new Map<CoreInstructionId, CoreAttributeValue>();
	const plannedDirectCallTargets = new Map<CoreInstructionId, CoreAttributeValue>();
	for (const row of recipeRows) {
		const kind = coreSpecializationRecipeKindAt(recipeTable, row);
		if (kind === "dense-array-plan") {
			const denseArray = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"dense-array-plan",
				"denseArray",
			);
			denseReserveLengths.set(denseArray.allocation, denseArray.length);
		}
		if (kind === "string-split-projection") {
			const split = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-split-projection",
				"stringSplitProjection",
			);
			plannedBuiltinCalls.set(
				split.call,
				split.builtinCall as unknown as CoreAttributeValue,
			);
		}
		if (kind === "string-split-cursor") {
			const cursor = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-split-cursor",
				"stringSplitCursor",
			);
			plannedBuiltinCalls.set(
				cursor.call,
				cursor.splitBuiltinCall as unknown as CoreAttributeValue,
			);
			plannedBuiltinCalls.set(
				cursor.trimCall,
				cursor.trimBuiltinCall as unknown as CoreAttributeValue,
			);
			for (const length of cursor.primitiveStringLengths) {
				plannedPrimitiveStringLengths.set(length, true);
			}
		}
		if (kind === "string-span") {
			const slice = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-span",
				"stringSpan",
			);
			plannedBuiltinCalls.set(
				slice.call,
				slice.builtinCall as unknown as CoreAttributeValue,
			);
		}
		if (kind === "regexp-exec-projection") {
			const regexp = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"regexp-exec-projection",
				"regexpExecProjection",
			);
			plannedBuiltinCalls.set(
				regexp.call,
				regexp.builtinCall as unknown as CoreAttributeValue,
			);
		}
		if (kind === "string-method-chain") {
			const chain = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"string-method-chain",
				"stringMethodChain",
			);
			// Other methods keep the site's guess: its call lowering is the chain's fallback,
			// and an Array search guess keeps its Array fast path there.
			if (chain.operation === "String.prototype.charCodeAt")
				plannedBuiltinCalls.set(
					chain.call,
					chain.builtinCall as unknown as CoreAttributeValue,
				);
			if (chain.bounded !== undefined) {
				plannedDirectStringCharCodeAtPositions.set(chain.call, "inBounds");
				plannedPrimitiveStringLengths.set(chain.bounded.length, true);
			}
		}
		if (kind === "builtin-collection-call-chain") {
			const chain = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"builtin-collection-call-chain",
				"builtinCollectionCall",
			);
			plannedBuiltinCalls.set(
				chain.call,
				chain.builtinCall as unknown as CoreAttributeValue,
			);
			if (chain.receiverBrand !== undefined) {
				plannedExactCollectionReceivers.set(chain.call, chain.receiverBrand);
			}
		}
		if (kind === "fresh-array-length") {
			const fresh = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"fresh-array-length",
				"freshArrayLength",
			);
			plannedExactArrayLengths.set(fresh.load, true);
		}
		if (kind === "function-call-chain") {
			const call = coreSpecializationRecipePayloadAt(
				recipeTable,
				row,
				"function-call-chain",
				"functionCall",
			);
			plannedDirectFunctionCalls.set(call.call, true);
			const target = call.targetFunction ?? rows.prototypeCallTargets?.get(call.call);
			if (target !== undefined) plannedDirectCallTargets.set(call.call, target);
		}
	}

	const reservedAbiColors = new Set<number>();
	if (directEntryPlans.length > 0 || coreSupportsDirectEntries(coreFunction)) {
		for (let index = 0; index < coreFunction.parameterCount; index++) {
			reservedAbiColors.add(index);
		}
	}
	const selectedInBoundsPackedRestElements = new Set<CoreInstructionId>();
	for (const row of recipeRows) {
		if (coreSpecializationRecipeKindAt(recipeTable, row) !== "indexed-length-loop")
			continue;
		const indexed = coreSpecializationRecipePayloadAt(
			recipeTable,
			row,
			"indexed-length-loop",
			"indexedLengthLoop",
		);
		for (const element of indexed.elements) {
			if (
				element.kind === "load" &&
				element.arrayIndexIsUint32 &&
				privatePackedRestElements.has(element.instruction)
			)
				selectedInBoundsPackedRestElements.add(element.instruction);
		}
	}
	// Register fields hold SSA IDs until each backend clones and assigns its own storage.
	const operations = new Map<CoreInstructionId, CompilerInstruction>();
	for (const block of blockOrder) {
		for (const instruction of coreFunction.bodyInstructionIds(block)) {
			if (omittedInstructions.has(instruction)) continue;
			const operation = rebuildOperation(
				coreFunction,
				instruction,
				(value) => value,
				functionMap,
				directEntryIds.get(instruction),
				guardedTargets.get(instruction),
				exactCallTargets.has(instruction),
				plannedBuiltinCalls.get(instruction),
				plannedExactCollectionReceivers.get(instruction),
				plannedExactArrayLengths.get(instruction),
				plannedDirectStringCharCodeAtPositions.get(instruction),
				plannedPrimitiveStringLengths.get(instruction),
				plannedDirectFunctionCalls.get(instruction),
				plannedDirectCallTargets.get(instruction),
				!protectedInstructions.has(instruction),
				foreignCalls.get(instruction),
			);
			operations.set(instruction, operation);
		}
	}

	return {
		coreFunction,
		executionFunction,
		functionMap,
		numericSortCallbacks,
		directEntryPlans,
		directEntryOrdinaryEdges,
		directEntryRecordWidths,
		directBuiltinCallbacks,
		fieldCallPlans,
		recordCalls,
		recordObjectWidths,
		unsignedArithmetic,
		privateNumericArrayElements,
		instructionFacts,
		recipeTable,
		recipeRows,
		blockOrder,
		siteFacts,
		profileSites,
		classLayoutSites: rows.classLayoutSites,
		classLayoutCalls: rows.classLayoutCalls,
		receiverReserve: rows.receiverReserve,
		exactArrayAccesses,
		privatePackedRestElements,
		privatePackedRestAllocations,
		privatePackedRestLengths,
		omittedInstructions,
		denseReserveLengths,
		reservedAbiColors,
		selectedInBoundsPackedRestElements,
		operations,
		keyInputs: {
			mappedCallHints,
			directEntryIds,
			directEntryTargets,
			foreignCalls,
			privatePackedRestArrayElements,
			prototypeCallTargets: rows.prototypeCallTargets,
		},
	};
}

type CoreTargetFunctionPreparation = ReturnType<typeof prepareFunctionForTargets>;

function coreTargetFunctionMetadata(fn: CoreFunctionStore, functionIndex: number) {
	const metadata = fn.metadata;
	return {
		sourcePath: metadata.sourcePath,
		functionIndex,
		nameStringIndex: metadata.nameStringIndex,
		isGenerator: fn.isGenerator,
		isAsync: fn.isAsync,
		parameterCount: fn.parameterCount,
		mappedArgumentSlots: [...metadata.mappedArgumentSlots],
		mappedArguments: metadata.mappedArguments,
		length: metadata.length,
		capturedCount: metadata.capturedCount,
		strict: metadata.strict,
		isClassConstructor: metadata.isClassConstructor,
		isDerivedConstructor: metadata.isDerivedConstructor,
		hasPrototype: metadata.hasPrototype,
	};
}

function lowerOmittedMethod(
	fn: CoreFunctionStore,
	functionIndex: number,
): CoreTargetFunction {
	return {
		...coreTargetFunctionMetadata(fn, functionIndex),
		omittedBody: true,
		unreachable: true,
		blocks: [],
		coreBlocks: [fn.entry],
		propertyCacheOrigins: [],
		specializations: [],
		registerCount: fn.parameterCount,
		allocatedRegisterCount: fn.parameterCount,
		registerRepresentations: Array.from({ length: fn.parameterCount }, () => "boxed"),
		storageValues: Array.from({ length: fn.parameterCount }, (_, parameter) =>
			fn.kernel.functionParameter(parameter),
		),
		directEntries: [],
		constructorSlotReserve: 0,
		gc: { safepoints: [] },
		parallelCopies: [],
		temporaryRegisters: [],
	};
}

/** A generic call: no Core plan named its target, a builtin or a foreign entry. */
function callHasNoTargetPlan(
	call: Extract<CompilerInstruction, { type: "call" }>,
): boolean {
	return (
		call.directFunctionIndex === undefined &&
		call.guardedFunctionIndices === undefined &&
		call.directEntryId === undefined &&
		call.numericSortCallback === undefined &&
		call.directFunctionCall !== true &&
		call.directCallTargetFunctionIndex === undefined &&
		call.directCallbackFunctionIndex === undefined &&
		call.knownBuiltinCall === undefined &&
		call.directStringCharCodeAtPosition === undefined &&
		call.foreignCall === undefined
	);
}

function lowerFunctionToTarget(
	prepared: CoreTargetFunctionPreparation,
	options: LowerCoreToCoreTargetOptions,
	directClosures: CoreDirectClosurePlan | undefined,
): CoreTargetFunction {
	const {
		coreFunction,
		executionFunction,
		functionMap,
		numericSortCallbacks,
		directEntryPlans,
		directEntryOrdinaryEdges,
		directEntryRecordWidths,
		directBuiltinCallbacks,
		fieldCallPlans,
		recordCalls,
		recordObjectWidths,
		unsignedArithmetic,
		privateNumericArrayElements,
		instructionFacts,
		recipeTable,
		recipeRows,
		blockOrder,
		siteFacts,
		profileSites,
		classLayoutSites,
		classLayoutCalls,
		receiverReserve,
		exactArrayAccesses,
		privatePackedRestElements,
		privatePackedRestAllocations,
		privatePackedRestLengths,
		omittedInstructions,
		denseReserveLengths,
		reservedAbiColors,
		selectedInBoundsPackedRestElements,
		operations,
	} = prepared;
	const {
		assignStorage,
		layoutBlocks,
		createParallelCopyLowerer,
		loopBackedgeInstructions = executionLoopBackedgeInstructions,
		preserveResumableRepresentations = false,
	} = options;
	const loweredBlockForCore = new Map<CoreBlockId, number>(
		blockOrder.map((block, index) => [block, index]),
	);
	let blocks: Array<{
		instructions: Array<CompilerInstruction>;
		sourcePosition?: number;
	}> = blockOrder.map(() => ({ instructions: [] }));
	const literalSwitches: Array<
		NonNullable<CoreTargetFunction["literalSwitches"]>[number]
	> = [];
	const loweredInstructions = new Map<CoreInstructionId, CompilerInstruction>();
	const propertyCacheOrigins: Array<CoreTargetFunction["propertyCacheOrigins"][number]> =
		[];
	const loweredSwitchComparisons = new Map<
		CoreInstructionId,
		Array<CompilerInstruction>
	>();
	const allocation = assignStorage(
		coreFunction,
		blockOrder,
		reservedAbiColors,
		directEntryPlans.flatMap((entry) =>
			entry.valueRepresentations === undefined ? [] : [entry.valueRepresentations],
		),
	);
	const registerRepresentations = new Map(allocation.registerRepresentations);
	const allocatedRegisterCount = Math.max(-1, ...allocation.registers.values()) + 1;
	const nextRegister = { value: allocatedRegisterCount };
	const registerForValue = (value: CoreValueId): number => {
		const register = allocation.registers.get(allocation.roots.get(value) ?? value);
		if (register === undefined)
			throw new Error(`Core value %${value} has no execution register`);
		return register;
	};

	const canonicalRegisterRepresentations = new Map(
		Array.from(
			{ length: allocatedRegisterCount },
			(_, register) =>
				[
					register,
					(coreFunction.isGenerator || coreFunction.isAsync) &&
					!preserveResumableRepresentations
						? ("boxed" as const)
						: physicalRegisterClass(registerRepresentations.get(register)!),
				] as const,
		),
	);
	const entryRegisterRepresentations = directEntryPlans.map((entry) => {
		const overriddenCalls = new Set(entry.callOverrides?.map((call) => call.instruction));
		const representations = new Map(canonicalRegisterRepresentations);
		if (entry.valueRepresentations !== undefined) {
			const assigned = new Map<number, CoreTargetRegisterRepresentation>();
			for (const [value, register] of allocation.registers) {
				let representation = planCoreTargetRepresentation(
					entry.valueRepresentations[value]!,
				);
				if (coreFunction.kernel.valueDefinitionKind(value) === 1) {
					const instruction = coreInstructionId(
						coreFunction.kernel.valueDefinitionOwner(value),
					);
					const opcode = coreFunction.instructionOpcodeName(instruction);
					const directRestOperation =
						(opcode === "loadProperty" &&
							selectedInBoundsPackedRestElements.has(instruction)) ||
						(opcode === "loadPropertyStatic" &&
							privatePackedRestLengths.has(instruction));
					if (
						!directRestOperation &&
						!overriddenCalls.has(instruction) &&
						![
							"binary",
							"unary",
							"move",
							"createNumber",
							"createBoolean",
							"createString",
							...(entry.fieldParameters === undefined
								? []
								: ["loadPropertyStatic", "call"]),
							...(entry.argumentRepresentations === undefined
								? []
								: ["loadArgumentCount", "loadArgument", "loadStaticArgument"]),
						].includes(opcode)
					)
						representation = representations.get(register)!;
				}
				const previous = assigned.get(register);
				assigned.set(
					register,
					previous === undefined || previous === representation
						? representation
						: "boxed",
				);
			}
			for (const [register, representation] of assigned) {
				if (representations.get(register) === "boxed")
					representations.set(register, representation);
			}
		}
		return representations;
	});
	const copyLowerer = createParallelCopyLowerer?.(
		nextRegister,
		registerRepresentations,
		canonicalRegisterRepresentations,
		entryRegisterRepresentations,
	);

	const parallelCopies: Array<CoreTargetParallelCopy> = [];
	const edgeCopies: Array<{ edge: number; copy: CoreTargetParallelCopy }> = [];
	const temporaryRegisters: Array<number> = [];
	const kernel = coreFunction.kernel;
	const edgeBlock = (
		edge: number,
		target: CoreBlockId,
		argumentStart: number,
		argumentCount: number,
		sourcePosition: number | undefined,
	): number => {
		const targetBlock = loweredBlockForCore.get(target);
		if (targetBlock === undefined) {
			throw new Error(`Core edge targets unreachable block b${target}`);
		}
		const parameterStart = kernel.blockParameterStart(target);
		const parameterCount = kernel.blockParameterCount(target);
		if (parameterCount > 0 && kernel.blockParameterRole(parameterStart) === 1) {
			throw new Error(`Ordinary Core edge targets exception block b${target}`);
		}
		if (argumentCount !== parameterCount) {
			throw new Error(
				`Core edge b${target} expects ${parameterCount} arguments, received ${argumentCount}`,
			);
		}
		const assignments = new Array<{ destination: number; source: number }>(
			parameterCount,
		);
		for (let index = 0; index < parameterCount; index++) {
			assignments[index] = {
				destination: registerForValue(kernel.blockParameterValue(parameterStart + index)),
				source: registerForValue(kernel.operandAt(argumentStart + index)),
			};
		}
		const realization =
			copyLowerer?.lower(assignments) ??
			parallelMoves(assignments, nextRegister, registerRepresentations);
		if (realization.moves.length === 0) return targetBlock;
		const copy: CoreTargetParallelCopy = { kind: "edge", assignments, ...realization };
		parallelCopies.push(copy);
		edgeCopies.push({ edge, copy });
		temporaryRegisters.push(...copy.temporaries);
		const block = blocks.length;
		blocks.push({
			instructions: [...copy.moves, { type: "jump", blocks: [targetBlock] }],
			...(layoutBlocks === undefined || sourcePosition === undefined
				? {}
				: { sourcePosition }),
		});
		return block;
	};
	const lowerTerminatorEdge = (
		edge: number,
		sourcePosition: number | undefined,
	): number =>
		edgeBlock(
			edge,
			kernel.terminatorEdgeBlock(edge),
			kernel.terminatorEdgeArgumentStart(edge),
			kernel.terminatorEdgeArgumentCount(edge),
			sourcePosition,
		);

	const pendingOperationSafepoints: Array<
		Omit<
			Extract<CoreTargetSafepoint, { kind: "operation" }>,
			keyof CoreTargetSafepointRoots
		>
	> = [];
	const pendingClosureMaterializations: Array<
		Omit<
			Extract<CoreTargetSafepoint, { kind: "closure-materialization" }>,
			keyof CoreTargetSafepointRoots
		>
	> = [];
	let edgeSourcePosition = -1;
	for (const blockId of blockOrder) {
		const loweredBlock = loweredBlockForCore.get(blockId)!;
		const instructions = blocks[loweredBlock]!.instructions;
		const declaredHandler = kernel.blockHandlerBlock(blockId);
		// The verified order is the exceptional-CFG RPO, so an omitted handler is one
		// that none of this block's instructions can throw to.
		const handler =
			declaredHandler !== undefined && loweredBlockForCore.has(declaredHandler)
				? declaredHandler
				: undefined;
		if (handler !== undefined) {
			const targetBlock = loweredBlockForCore.get(handler)!;
			const parameterStart = kernel.blockParameterStart(handler);
			const parameterCount = kernel.blockParameterCount(handler);
			if (parameterCount === 0 || kernel.blockParameterRole(parameterStart) !== 1) {
				throw new Error(`Core handler b${handler} has no exception parameter`);
			}
			instructions.push({
				type: "tryBegin",
				blocks: [targetBlock, loweredBlock],
			});
			const argumentStart = kernel.blockHandlerArgumentStart(blockId);
			const argumentCount = kernel.blockHandlerArgumentCount(blockId);
			if (argumentCount !== parameterCount - 1) {
				throw new Error(
					`Core handler b${handler} expects ${parameterCount - 1} explicit arguments, received ${argumentCount}`,
				);
			}
			const assignments = new Array<{ destination: number; source: number }>(
				argumentCount,
			);
			for (let index = 0; index < argumentCount; index++) {
				assignments[index] = {
					destination: registerForValue(
						kernel.blockParameterValue(parameterStart + index + 1),
					),
					source: registerForValue(kernel.handlerArgumentAt(argumentStart + index)),
				};
			}
			const copy =
				copyLowerer?.lower(assignments) ??
				parallelMoves(assignments, nextRegister, registerRepresentations);
			if (copy.moves.length > 0) {
				parallelCopies.push({ kind: "handler-input", assignments, ...copy });
				temporaryRegisters.push(...copy.temporaries);
			}
			instructions.push(...copy.moves);
		}
		const blockParameterStart = kernel.blockParameterStart(blockId);
		const blockParameterCount = kernel.blockParameterCount(blockId);
		if (blockParameterCount > 0 && kernel.blockParameterRole(blockParameterStart) === 1) {
			instructions.push({
				type: "catch",
				registers: [registerForValue(kernel.blockParameterValue(blockParameterStart))],
			});
		}

		for (
			let instructionRow = coreFunction.blockFirstInstruction(blockId);
			instructionRow >= 0;
			instructionRow = kernel.instructionNext(instructionRow as CoreInstructionId)
		) {
			const instruction = instructionRow as CoreInstructionId;
			if (kernel.instructionOpcode(instruction) < 0) continue;
			if (omittedInstructions.has(instruction)) continue;
			instructions.push(
				...sourcePositionMarker(coreFunction.instructionSourcePosition(instruction)),
			);
			const operation = operations.get(instruction)!;
			let rebuilt = (
				"registers" in operation
					? {
							...operation,
							registers: operation.registers.map((value) =>
								value < 0 ? value : registerForValue(value as CoreValueId),
							),
						}
					: { ...operation }
			) as CompilerInstruction;
			if (rebuilt.type === "callForeign") {
				if (rebuilt.foreignCall === undefined)
					throw new Error("Static foreign call lost its configured binding");
				const callee = nextRegister.value++;
				const receiver = nextRegister.value++;
				registerRepresentations.set(callee, "boxed");
				registerRepresentations.set(receiver, "boxed");
				temporaryRegisters.push(callee, receiver);
				instructions.push(
					{ type: "loadGlobal", registers: [callee], index: rebuilt.foreignSlot },
					{ type: "createUndefined", registers: [receiver] },
				);
				rebuilt = {
					type: "call",
					registers: [
						rebuilt.registers[0],
						callee,
						receiver,
						...rebuilt.registers.slice(1),
					],
					foreignCall: rebuilt.foreignCall,
					...(rebuilt.immediateValues === undefined
						? {}
						: {
								immediateValues: [
									undefined,
									undefined,
									undefined,
									...rebuilt.immediateValues.slice(1),
								],
							}),
				};
			}
			const numericCallback = numericSortCallbacks.get(instruction);
			if (numericCallback !== undefined && rebuilt.type === "call")
				rebuilt.numericSortCallback = numericCallback;
			const classLayout = classLayoutSites?.get(instruction);
			if (
				classLayout !== undefined &&
				(classLayout.kind === "accessor") === (rebuilt.type === "call") &&
				(rebuilt.type === "call" ||
					rebuilt.type === "loadPropertyStatic" ||
					rebuilt.type === "storePropertyStatic" ||
					rebuilt.type === "loadPrivate" ||
					rebuilt.type === "storePrivate")
			)
				rebuilt.classLayout = classLayout;
			const methodTargets = classLayoutCalls?.get(instruction);
			if (
				methodTargets !== undefined &&
				rebuilt.type === "call" &&
				rebuilt.classLayout === undefined &&
				callHasNoTargetPlan(rebuilt)
			)
				rebuilt.guardedFunctionIndices = methodTargets;
			if (directClosures?.creations.has(instruction) && rebuilt.type === "createFunction")
				rebuilt.directClosure = true;
			const materialization = directClosures?.materializations.get(instruction);
			if (materialization !== undefined) {
				// The creator elides the object on the strength of every escaping load being marked.
				if (rebuilt.type !== "loadCaptured")
					throw new Error(
						`Direct closure load ${instruction} lowered to ${rebuilt.type}`,
					);
				rebuilt.materializeClosure = coreTargetFunctionIndex(
					functionMap,
					materialization.target,
				);
			}
			const directClosureOwner = directClosures?.calls.get(instruction);
			if (directClosureOwner !== undefined) {
				// The creator elides the object on the strength of every call being marked.
				if (rebuilt.type !== "call" || rebuilt.directFunctionIndex === undefined)
					throw new Error(`Direct closure call ${instruction} lost its exact target`);
				rebuilt.directClosureOwner = coreTargetFunctionIndex(
					functionMap,
					directClosureOwner,
				);
			}
			const directCallback = directBuiltinCallbacks.get(instruction);
			if (
				directCallback !== undefined &&
				rebuilt.type === "callKnown" &&
				!rebuilt.construct &&
				rebuilt.argumentMode === undefined
			) {
				const known = knownOperations()[knownOperationIndex(rebuilt.operation) ?? -1];
				const descriptor = builtinOperationDescriptor(rebuilt.operation);
				const identity = rebuilt.knownBuiltinCall.identity;
				if (known === undefined || descriptor === undefined || identity.kind !== "known")
					throw new Error("Exact callback lost its builtin identity");
				const proof = {
					...identity.proof,
					// The callback bridge rechecks the captured builtin's realm before entering it.
					dependencies: identity.proof.dependencies.filter(
						(dependency) =>
							dependency.kind !== "world" || dependency.fact !== "realms.disabled",
					),
					obligations: [
						...identity.proof.obligations,
						{
							kind: "fallback" as const,
							id: `callback:${coreFunction.id}:${instruction}`,
							cause: "loaded-callee" as const,
						},
						{
							kind: "fallback" as const,
							id: `callback-realm:${coreFunction.id}:${instruction}`,
							cause: "realm" as const,
						},
					],
				};
				const callee = nextRegister.value++;
				registerRepresentations.set(callee, "boxed");
				temporaryRegisters.push(callee);
				instructions.push({
					type: "loadPrimordial",
					registers: [callee],
					nodeIndex: known.node,
				});
				// The locked builtin identity survives while its callback keeps the ordinary boxed ABI.
				rebuilt = {
					type: "call",
					registers: [
						rebuilt.registers[0],
						callee,
						rebuilt.registers[1],
						...rebuilt.registers.slice(2),
					],
					knownBuiltinCall: {
						operation: descriptor.id,
						identity: knownFact(identity.value, proof),
						semantics: knownFact(
							{
								effects: descriptor.effects,
								result: descriptor.result,
								lowerings: descriptor.lowerings,
							},
							proof,
						),
					},
					...(rebuilt.immediateValues === undefined
						? {}
						: {
								immediateValues: [
									rebuilt.immediateValues[0],
									undefined,
									...rebuilt.immediateValues.slice(1),
								],
							}),
				};
			}
			if (directCallback !== undefined && rebuilt.type === "call") {
				rebuilt.directCallbackFunctionIndex =
					functionMap.coreToExecution[directCallback]!;
			}
			const reserveLength = denseReserveLengths.get(instruction);
			if (reserveLength !== undefined && rebuilt.type !== "createArray") {
				throw new Error(`Core dense-array plan lost allocation @${instruction}`);
			}
			let lowered: CompilerInstruction = rebuilt;
			if (reserveLength !== undefined && rebuilt.type === "createArray") {
				lowered = { ...rebuilt, freshDenseReserveLength: reserveLength };
			}
			if (unsignedArithmetic.has(instruction)) {
				if (lowered.type !== "binary")
					throw new Error("Unsigned arithmetic lost its operation");
				lowered = { ...lowered, unsignedArithmetic: true };
			}
			if (
				exactArrayAccesses.get(instruction) === "element" &&
				(lowered.type === "loadProperty" || lowered.type === "storeProperty")
			)
				lowered = { ...lowered, exactArrayElement: true };
			if (privateNumericArrayElements.has(instruction)) {
				if (lowered.type !== "loadProperty")
					throw new Error("Private numeric array proof lost its load");
				lowered = { ...lowered, exactContainedArrayElement: true };
			}
			const privatePackedRestElement = privatePackedRestElements.get(instruction);
			if (privatePackedRestElement !== undefined) {
				if (lowered.type !== "loadProperty")
					throw new Error("Private packed rest array proof lost its load");
				lowered = {
					...lowered,
					exactPackedRestArrayElement: true,
					packedRestStartIndex: privatePackedRestElement.startIndex,
				};
			}
			const privatePackedRestLength = privatePackedRestLengths.get(instruction);
			if (privatePackedRestLength !== undefined) {
				if (lowered.type !== "loadPropertyStatic")
					throw new Error("Private packed rest array proof lost its length");
				lowered = {
					...lowered,
					packedRestStartIndex: privatePackedRestLength.startIndex,
				};
			}
			if (privatePackedRestAllocations.has(instruction)) {
				if (lowered.type !== "createRestArguments")
					throw new Error("Private packed rest array proof lost its allocation");
				lowered = { ...lowered, virtualPackedRest: true };
			}
			const kinds = instructionFacts[instruction];
			const typedArrayKind = coreNumericTypedArrayKind(kinds?.inputHeapBrand);
			if (
				typedArrayKind !== undefined &&
				(lowered.type === "loadProperty" || lowered.type === "storeProperty")
			)
				lowered = { ...lowered, exactTypedArrayKind: typedArrayKind };
			if (kinds?.exactStringLength && lowered.type === "loadPropertyStatic")
				lowered = { ...lowered, primitiveStringLength: true };
			const loweredRegisters =
				"registers" in lowered ? lowered.registers : EMPTY_FACT_REGISTERS;
			const inputCount = kernel.instructionOperandCount(instruction);
			const inputOffset = loweredRegisters.length - inputCount;
			Object.assign(lowered, {
				facts: lowerInstructionFacts(
					kinds,
					loweredRegisters,
					inputOffset,
					kinds?.effectMask ??
						encodeInstructionEffects(coreInstructionEffects(coreFunction, instruction)),
				),
			});
			loweredInstructions.set(instruction, lowered);
			if (targetInstructionUsesPropertyCache(lowered))
				propertyCacheOrigins.push({ instruction: lowered, coreInstruction: instruction });
			if (profileSites !== undefined) {
				const site = siteFacts.get(
					coreCompilerSiteId(
						coreFunction.id,
						blockId,
						instruction,
						coreFunction.instructionOpcodeName(instruction),
					),
				);
				if (site !== undefined) profileSites.set(lowered, site);
			}
			let resultMove: CompilerInstruction | undefined;
			const twoAddress = COMPILER_TWO_ADDRESS_OPERANDS[lowered.type];
			if (twoAddress !== undefined) {
				const registers = (lowered as { readonly registers: Array<number> }).registers;
				const destination = registers[twoAddress.result]!;
				const operand = registers[twoAddress.operand]!;
				if (destination !== operand) {
					const constrained = nextRegister.value++;
					registerRepresentations.set(constrained, "boxed");
					temporaryRegisters.push(constrained);
					instructions.push({
						type: "move",
						registers: [constrained, operand],
					});
					registers[twoAddress.result] = constrained;
					registers[twoAddress.operand] = constrained;
					resultMove = { type: "move", registers: [destination, constrained] };
				}
			}
			instructions.push(lowered);
			if (resultMove !== undefined) instructions.push(resultMove);
			if (materialization !== undefined)
				pendingClosureMaterializations.push({
					kind: "closure-materialization",
					instruction: lowered,
				});
			let realizedCoreInstructions: Array<CoreInstructionId> | undefined =
				coreInstructionNeedsOperationSafepoint(coreFunction, instruction)
					? [instruction]
					: undefined;
			let realizedImmediateInstructions: Set<CoreInstructionId> | undefined;
			const immediateValues = (
				lowered as { readonly immediateValues?: ReadonlyArray<unknown> }
			).immediateValues;
			if (immediateValues !== undefined) {
				const operandStart = kernel.instructionOperandStart(instruction);
				for (let index = 0; index < inputCount; index++) {
					if (immediateValues[inputOffset + index] === undefined) continue;
					const input = kernel.operandAt(operandStart + index);
					if (kernel.valueDefinitionKind(input) !== 1) continue;
					const origin = kernel.valueDefinitionOwner(input) as CoreInstructionId;
					if (
						omittedInstructions.has(origin) &&
						coreInstructionNeedsOperationSafepoint(coreFunction, origin)
					) {
						(realizedImmediateInstructions ??= new Set(realizedCoreInstructions)).add(
							origin,
						);
					}
				}
			}
			if (realizedImmediateInstructions !== undefined)
				realizedCoreInstructions = [...realizedImmediateInstructions];
			if (realizedCoreInstructions !== undefined) {
				pendingOperationSafepoints.push({
					kind: "operation",
					coreInstruction: instruction,
					realizedCoreInstructions,
					instruction: lowered,
				});
			}
		}

		const terminatorId = coreFunction.blockTerminator(blockId);
		const terminatorKind = coreFunction.instructionKind(terminatorId);
		const terminatorOperandStart = kernel.instructionOperandStart(terminatorId);
		const terminatorOperandCount = kernel.instructionOperandCount(terminatorId);
		const terminatorEdgeStart = kernel.terminatorEdgeStart(terminatorId);
		const terminatorEdgeCount = kernel.terminatorEdgeCount(terminatorId);
		const terminatorPosition = coreFunction.instructionSourcePosition(terminatorId);
		edgeSourcePosition =
			terminatorPosition ??
			instructions.findLast((instruction) => instruction.type === "sourcePos")?.pos ??
			edgeSourcePosition;
		instructions.push(...sourcePositionMarker(terminatorPosition));
		const terminatorKinds = instructionFacts[terminatorId];
		const terminatorFacts = lowerInstructionFacts(
			terminatorKinds,
			terminatorKinds === undefined || terminatorOperandCount === 0
				? EMPTY_FACT_REGISTERS
				: Array.from({ length: terminatorOperandCount }, (_, index) =>
						registerForValue(kernel.operandAt(terminatorOperandStart + index)),
					),
			0,
			terminatorKinds?.effectMask ??
				(terminatorKind === "throw" ? INSTRUCTION_MAY_THROW : 0),
		);
		switch (terminatorKind) {
			case "jump": {
				const lowered: Extract<CompilerInstruction, { type: "jump" }> = {
					type: "jump",
					facts: terminatorFacts,
					blocks: [lowerTerminatorEdge(terminatorEdgeStart, edgeSourcePosition)],
				};
				instructions.push(lowered);
				loweredInstructions.set(terminatorId, lowered);
				break;
			}
			case "branch": {
				const lowered: Extract<CompilerInstruction, { type: "jumpIf" }> = {
					type: "jumpIf",
					facts: terminatorFacts,
					registers: [registerForValue(kernel.operandAt(terminatorOperandStart))],
					blocks: [lowerTerminatorEdge(terminatorEdgeStart, edgeSourcePosition)],
				};
				instructions.push(lowered, {
					type: "jump",
					facts: { effectMask: 0 },
					blocks: [lowerTerminatorEdge(terminatorEdgeStart + 1, edgeSourcePosition)],
				});
				loweredInstructions.set(terminatorId, lowered);
				break;
			}
			case "guard": {
				const lowered: Extract<CompilerInstruction, { type: "jumpIf" }> = {
					type: "jumpIf",
					facts: terminatorFacts,
					registers: [registerForValue(kernel.operandAt(terminatorOperandStart))],
					blocks: [lowerTerminatorEdge(terminatorEdgeStart, edgeSourcePosition)],
				};
				instructions.push(lowered, {
					type: "jump",
					facts: { effectMask: 0 },
					blocks: [lowerTerminatorEdge(terminatorEdgeStart + 1, edgeSourcePosition)],
				});
				loweredInstructions.set(terminatorId, lowered);
				break;
			}
			case "return":
			case "throw": {
				const lowered: Extract<CompilerInstruction, { type: "return" | "throw" }> = {
					type: terminatorKind,
					facts: terminatorFacts,
					registers: [registerForValue(kernel.operandAt(terminatorOperandStart))],
				};
				instructions.push(lowered);
				loweredInstructions.set(terminatorId, lowered);
				break;
			}
			case "switch": {
				const start = instructions.length;
				const selector = registerForValue(kernel.operandAt(terminatorOperandStart));
				const selectorKind = terminatorKinds?.masks[0] ?? COMPILER_VALUE_KIND_TOP;
				const comparisons: Array<CompilerInstruction> = [];
				loweredSwitchComparisons.set(terminatorId, comparisons);
				const immediates = new Map<CoreRepresentation, number>();
				let matches: number | undefined;
				const cases: Array<{ value: number; block: number }> = [];
				const stringCases: Array<{ stringIndex: number; block: number }> = [];
				let numeric = terminatorEdgeCount >= 5;
				let strings =
					terminatorEdgeCount >= 3 &&
					terminatorEdgeCount <= NATIVE_STRING_SWITCH_CASE_LIMIT + 1;
				for (let index = 0; index < terminatorEdgeCount - 1; index++) {
					const edge = terminatorEdgeStart + index;
					const caseValue = kernel.terminatorEdgeCaseValue(edge);
					if (caseValue === undefined) {
						throw new Error(`Core switch in b${blockId} has no case value`);
					}
					const targetBlock = lowerTerminatorEdge(edge, edgeSourcePosition);
					if (strings && caseValue.kind === "string")
						stringCases.push({ stringIndex: caseValue.index, block: targetBlock });
					else strings = false;
					if (
						caseValue.kind !== "number" ||
						!Number.isInteger(caseValue.value) ||
						caseValue.value < -2147483648 ||
						caseValue.value > 2147483647
					)
						numeric = false;
					else
						cases.push({
							value: caseValue.value === 0 ? 0 : caseValue.value,
							block: targetBlock,
						});
					const representation =
						caseValue.kind === "number"
							? "f64"
							: caseValue.kind === "boolean"
								? "boolean"
								: "boxed";
					// Reuse scratch within this dispatch block; Core edges cannot carry it out.
					let immediate = immediates.get(representation);
					if (immediate === undefined) {
						immediate = nextRegister.value++;
						immediates.set(representation, immediate);
						temporaryRegisters.push(immediate);
						registerRepresentations.set(immediate, representation);
					}
					if (matches === undefined) {
						matches = nextRegister.value++;
						temporaryRegisters.push(matches);
						registerRepresentations.set(matches, "boolean");
					}
					const caseRange =
						caseValue.kind === "number" &&
						Number.isSafeInteger(caseValue.value) &&
						!Object.is(caseValue.value, -0)
							? {
									minimum: caseValue.value,
									maximum: caseValue.value,
									exactSafeIntegers: true as const,
									excludesNegativeZero: true as const,
								}
							: undefined;
					const inputIntegerRanges = [
						terminatorKinds?.inputIntegerRanges?.[0],
						caseRange,
					];
					const comparison: CompilerInstruction = {
						type: "binary",
						registers: [matches, selector, immediate],
						operator: "===",
						facts: {
							inputKindMasks: [selectorKind, IMMEDIATE_KIND_MASKS[caseValue.kind]],
							resultKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
							...(inputIntegerRanges.some((range) => range !== undefined)
								? { inputIntegerRanges }
								: {}),
							registers: [matches, selector, immediate],
							inputOffset: 1,
							effectMask: 0,
						},
					};
					comparisons.push(comparison);
					instructions.push(lowerCoreImmediate(caseValue, immediate), comparison, {
						type: "jumpIf",
						registers: [matches],
						blocks: [targetBlock],
						facts: {
							inputKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
							resultKindMasks: [],
							registers: [matches],
							inputOffset: 0,
							effectMask: 0,
						},
					});
				}
				const defaultBlock = lowerTerminatorEdge(
					terminatorEdgeStart + terminatorEdgeCount - 1,
					edgeSourcePosition,
				);
				instructions.push({
					type: "jump",
					facts: { effectMask: 0 },
					blocks: [defaultBlock],
				});
				if (numeric || strings) {
					const site = {
						first: instructions[start]!,
						last: instructions.at(-1)!,
						selector: registerForValue(kernel.operandAt(terminatorOperandStart)),
						defaultBlock,
					};
					literalSwitches.push(
						numeric
							? { ...site, kind: "number", cases }
							: { ...site, kind: "string", cases: stringCases },
					);
				}
				break;
			}
			case "unreachable":
				throw new Error(`Reachable Core block b${blockId} ends in unreachable`);
		}
		if (handler !== undefined) instructions.push({ type: "tryEnd" });
	}
	if (layoutBlocks !== undefined) {
		const orderedSpans: Array<CoreTargetBlockOrderSpan> = [];
		const retainOrder = (coreBlocks: ReadonlyArray<CoreBlockId>): void => {
			let first = blockOrder.length;
			let last = -1;
			for (const core of coreBlocks) {
				const index = loweredBlockForCore.get(core);
				if (index === undefined)
					throw new Error(`Native layout lost Core block b${core}`);
				first = Math.min(first, index);
				last = Math.max(last, index);
			}
			if (last >= 0) orderedSpans.push({ first, last });
		};
		for (const row of recipeRows) {
			const admission = coreSpecializationRecipeAdmissionAt(recipeTable, row);
			retainOrder([
				...coreSpecializationRecipeOrdinaryBlocksAt(recipeTable, row),
				...coreSpecializationRecipeExceptionalBlocksAt(recipeTable, row),
				...[
					...coreSpecializationRecipeAnchorsAt(recipeTable, row),
					...coreSpecializationRecipeClaimsAt(recipeTable, row),
					...(admission === undefined ? [] : [admission.anchor]),
				].map((instruction) => coreBlockId(kernel.instructionBlock(instruction))),
			]);
		}
		for (const site of fieldCallPlans)
			retainOrder([
				coreBlockId(kernel.instructionBlock(site.allocation)),
				coreBlockId(kernel.instructionBlock(site.call)),
			]);
		const order = layoutBlocks(blocks, blockOrder.length, orderedSpans);
		verifyCoreTargetBlockLayout(blocks, blockOrder.length, orderedSpans, order);
		const relocated = new Map(order.map((block, index) => [block, index]));
		let position = -1;
		for (const block of blocks) {
			block.sourcePosition ??= position;
			position = block.sourcePosition;
			for (const instruction of block.instructions) {
				if (instruction.type === "sourcePos") position = instruction.pos;
				if ("blocks" in instruction)
					for (const [index, target] of instruction.blocks.entries())
						instruction.blocks[index] = relocated.get(target)!;
			}
		}
		for (const [core, block] of loweredBlockForCore)
			loweredBlockForCore.set(core, relocated.get(block)!);
		for (const [index, site] of literalSwitches.entries()) {
			literalSwitches[index] =
				site.kind === "number"
					? {
							...site,
							cases: site.cases.map((label) => ({
								...label,
								block: relocated.get(label.block)!,
							})),
							defaultBlock: relocated.get(site.defaultBlock)!,
						}
					: {
							...site,
							cases: site.cases.map((label) => ({
								...label,
								block: relocated.get(label.block)!,
							})),
							defaultBlock: relocated.get(site.defaultBlock)!,
						};
		}
		blocks = order.map((block) => blocks[block]!);
	}

	const physicalRepresentations = Array.from(
		{ length: nextRegister.value },
		(_, register): CoreTargetRegisterRepresentation => {
			const representation = registerRepresentations.get(register);
			if (representation === undefined) {
				throw new Error(`CoreTarget register r${register} has no representation`);
			}
			return (coreFunction.isGenerator || coreFunction.isAsync) &&
				!preserveResumableRepresentations
				? "boxed"
				: physicalRegisterClass(representation);
		},
	);
	const specializations = lowerCoreSpecializations(
		coreFunction,
		recipeTable,
		recipeRows,
		loweredInstructions,
		loweredBlockForCore,
		registerForValue,
	);
	const fnWithoutGc: Omit<CoreTargetFunction, "gc"> = {
		...coreTargetFunctionMetadata(coreFunction, executionFunction),
		...(allocation.storageValues === undefined
			? {}
			: {
					storageValues: [
						...allocation.storageValues,
						...Array.from(
							{ length: nextRegister.value - allocatedRegisterCount },
							() => -1,
						),
					],
				}),
		blocks,
		coreBlocks: Object.freeze([...blockOrder]),
		propertyCacheOrigins,
		specializations,
		registerCount: nextRegister.value,
		allocatedRegisterCount,
		registerRepresentations: physicalRepresentations,
		directEntries: [],
		...(literalSwitches.length === 0 ? {} : { literalSwitches }),
		constructorSlotReserve: receiverReserve ?? coreConstructorSlotReserve(coreFunction),
		parallelCopies,
		temporaryRegisters: [...new Set(temporaryRegisters)],
	};
	const analysisFunction: CoreTargetFunction = {
		...fnWithoutGc,
		gc: { safepoints: [] },
	};
	const pendingSafepoints = [
		...pendingOperationSafepoints,
		...pendingClosureMaterializations,
		...[...loopBackedgeInstructions(analysisFunction)].map((instruction) => ({
			kind: "loop-backedge" as const,
			instruction,
		})),
	];
	const pendingByInstruction = new Map<
		CompilerInstruction,
		(typeof pendingSafepoints)[number]
	>();
	for (const pending of pendingSafepoints) {
		if (pendingByInstruction.has(pending.instruction)) {
			throw new Error("Instruction has two target safepoint records");
		}
		pendingByInstruction.set(pending.instruction, pending);
	}
	const roots = executionSafepointRoots(analysisFunction, pendingByInstruction);
	const safepoints: Array<CoreTargetSafepoint> = [];
	if (pendingByInstruction.size > 0) {
		for (const block of blocks) {
			for (const instruction of block.instructions) {
				const pending = pendingByInstruction.get(instruction);
				if (pending !== undefined)
					safepoints.push({ ...pending, ...roots.get(instruction)! });
			}
		}
	}
	if (safepoints.length !== pendingByInstruction.size)
		throw new Error("Recorded safepoint does not belong to this function");
	const directEntries = directEntryPlans.map((entry, entryIndex) => {
		const ordinaryEdges =
			allocation.storageValues === undefined
				? undefined
				: directEntryOrdinaryEdges[entryIndex];
		const unreachableCopies =
			ordinaryEdges === undefined
				? []
				: edgeCopies.filter(({ edge }) => !ordinaryEdges.has(edge));
		const unreachableMoves = new Set(unreachableCopies.flatMap(({ copy }) => copy.moves));
		const suppliedArguments = entry.argumentRepresentations?.length;
		const dischargedArgumentRead = (safepoint: CoreTargetSafepoint): boolean =>
			suppliedArguments !== undefined &&
			safepoint.kind === "operation" &&
			safepoint.realizedCoreInstructions.length === 1 &&
			safepoint.realizedCoreInstructions[0] === safepoint.coreInstruction &&
			entrySuppliedArgumentRead(safepoint.instruction, suppliedArguments);
		const discharged = safepoints.flatMap((safepoint) =>
			safepoint.kind === "operation" && dischargedArgumentRead(safepoint)
				? [
						{
							coreInstruction: safepoint.coreInstruction,
							instruction: safepoint.instruction,
							reason: "entry-argument" as const,
						},
					]
				: [],
		);
		const representations = [...physicalRepresentations];
		for (const [register, representation] of entryRegisterRepresentations[entryIndex]!)
			representations[register] = representation;
		for (const [temporary, profile] of copyLowerer?.temporaryRepresentations ?? [])
			representations[temporary] = profile[entryIndex]!;
		if (entry.valueRepresentations !== undefined) {
			// Only reachable copies can constrain the entry's physical phi storage.
			const outgoing = new Map<number, Array<number>>();
			for (const block of blocks)
				for (const instruction of block.instructions) {
					if (
						instruction.type !== "move" ||
						unreachableMoves.has(instruction) ||
						instruction.exactScalarAfterTdz !== undefined
					)
						continue;
					const [destination, source] = instruction.registers;
					const destinations = outgoing.get(source) ?? [];
					destinations.push(destination);
					outgoing.set(source, destinations);
				}
			const pending = [...outgoing.keys()];
			for (let cursor = 0; cursor < pending.length; cursor++) {
				const source = pending[cursor]!;
				for (const destination of outgoing.get(source) ?? []) {
					if (
						representations[destination] === "boxed" ||
						representations[destination] === representations[source] ||
						(representations[source] === "int32" &&
							representations[destination] === "number")
					)
						continue;
					if (physicalRepresentations[destination] !== "boxed") continue;
					representations[destination] = "boxed";
					pending.push(destination);
				}
			}
		}
		const sameMasks = (left: ReadonlyArray<number>, right: ReadonlyArray<number>) =>
			left === right ||
			(left.length === right.length &&
				left.every((mask, index) => mask === right[index]));
		const sameRanges = (
			left: ReadonlyArray<CompilerIntegerRange | undefined> | undefined,
			right: ReadonlyArray<CompilerIntegerRange | undefined> | undefined,
		) =>
			left === right ||
			(left !== undefined &&
				right !== undefined &&
				left.length === right.length &&
				left.every((range, index) => compilerIntegerRangesEqual(range, right[index])));
		const entryFacts: Array<
			NonNullable<CoreTargetDirectEntry["instructionFacts"]>[number]
		> = [];
		for (const fact of entry.instructionFacts ?? []) {
			const lowered = loweredInstructions.get(fact.instruction);
			const comparisons = loweredSwitchComparisons.get(fact.instruction);
			if (lowered === undefined && comparisons === undefined) continue;
			const canonical = instructionFacts[fact.instruction];
			if (
				canonical !== undefined &&
				sameMasks(canonical.masks, fact.masks) &&
				sameMasks(canonical.results, fact.results) &&
				sameRanges(canonical.inputIntegerRanges, fact.inputIntegerRanges) &&
				sameRanges(canonical.resultIntegerRanges, fact.resultIntegerRanges) &&
				canonical.effectMask === fact.effectMask
			)
				continue;
			if (comparisons === undefined) {
				entryFacts.push({ ...fact, instruction: lowered! });
			} else {
				entryFacts.push(
					...lowerSwitchEntryFacts(
						comparisons,
						fact.masks[0] ?? COMPILER_VALUE_KIND_TOP,
						fact.inputIntegerRanges?.[0],
					),
				);
			}
		}
		if (entry.instructionFacts !== undefined) {
			let factsByDefinition: Map<CoreInstructionId, CoreInstructionFacts> | undefined;
			for (const { edge, copy } of edgeCopies) {
				// A single assignment reads its SSA source directly, including on
				// the normal edge of a call whose exceptional edge has no result.
				if (copy.assignments.length !== 1 || copy.moves.length !== 1) continue;
				const move = copy.moves[0]!;
				const [destination, source] = move.registers;
				if (
					unreachableMoves.has(move) ||
					representations[destination] !== "boxed" ||
					representations[source] !== "number"
				)
					continue;
				const value = kernel.operandAt(kernel.terminatorEdgeArgumentStart(edge));
				if (kernel.valueDefinitionKind(value) !== 1) continue;
				factsByDefinition ??= new Map(
					entry.instructionFacts.map((fact) => [fact.instruction, fact]),
				);
				const definition = coreInstructionId(kernel.valueDefinitionOwner(value));
				const range =
					factsByDefinition.get(definition)?.resultIntegerRanges?.[
						kernel.valueDefinitionIndex(value)
					];
				if (!compilerIntegerRangeIsInt32(range)) continue;
				entryFacts.push({
					instruction: move,
					masks: [COMPILER_VALUE_KIND_NUMBER],
					results: [COMPILER_VALUE_KIND_NUMBER],
					inputIntegerRanges: [range],
					resultIntegerRanges: [range],
					effectMask: 0,
				});
			}
		}
		return {
			id: entry.id,
			...(unreachableCopies.length === 0
				? {}
				: { unreachableCopies: { source: entry, copies: unreachableCopies } }),
			...(entry.callOverrides === undefined
				? {}
				: {
						callOverrides: entry.callOverrides.map(
							({ instruction, target, ...call }) => ({
								...call,
								instruction: loweredInstructions.get(instruction)!,
								functionIndex: functionMap.coreToExecution[target]!,
							}),
						),
					}),
			...(entryFacts.length === 0 ? {} : { instructionFacts: entryFacts }),
			...(entry.fieldParameters === undefined
				? {}
				: {
						fieldParameters: {
							sources: entry.fieldParameters.sources,
							representations: entry.fieldParameters.representations.map(
								planCoreTargetRepresentation,
							),
							loads: entry.fieldParameters.loads.map(({ instruction, field }) => ({
								instruction: loweredInstructions.get(instruction)!,
								field,
							})),
						},
					}),
			...(entry.resultFields === undefined
				? {}
				: {
						resultFields: {
							storage: directEntryRecordWidths[entryIndex]!.result!.map(
								lowerRecordStorageField,
							),
							keys: entry.resultFields.keys,
							allocations: entry.resultFields.allocations.map((allocation) =>
								loweredInstructions.get(allocation)!,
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
											({ instruction, target }) => ({
												instruction: loweredInstructions.get(instruction)!,
												functionIndex: functionMap.coreToExecution[target]!,
											}),
										),
									}),
						},
					}),
			...(entry.recordParameters === undefined
				? {}
				: {
						recordParameters: entry.recordParameters.map((parameter, position) => ({
							storage: directEntryRecordWidths[entryIndex]!.parameters[position]!.map(
								lowerRecordStorageField,
							),
							index: parameter.index,
							keys: parameter.keys,
							...(parameter.shapes === undefined ? {} : { shapes: parameter.shapes }),
							...lowerRecordUses(parameter.uses, loweredInstructions),
						})),
					}),
			parameterRepresentations: entry.parameterRepresentations.map(
				planCoreTargetRepresentation,
			),
			resultRepresentation: planCoreTargetRepresentation(entry.resultRepresentation),
			...(entry.argumentRepresentations === undefined
				? {}
				: {
						argumentRepresentations: entry.argumentRepresentations.map(
							planCoreTargetRepresentation,
						),
					}),
			...(entry.canonicalDispatch === true ? { canonicalDispatch: true as const } : {}),
			...(entry.constantBooleans === undefined
				? {}
				: {
						constantBooleans: entry.constantBooleans.map(({ instruction, value }) => ({
							instruction: loweredInstructions.get(instruction)!,
							value,
						})),
					}),
			registerRepresentations: representations,
			gc: {
				safepoints: safepoints
					.filter((safepoint) => !dischargedArgumentRead(safepoint))
					.map((safepoint) => ({
						...safepoint,
						// Entries share the body and only refine boxed registers; liveness is per register.
						rootRegisters: safepoint.rootRegisters.filter(
							(register) =>
								representations[register] === "boxed" ||
								representations[register] === "string",
						),
						incomingRootRegisters: safepoint.incomingRootRegisters.filter(
							(register) =>
								representations[register] === "boxed" ||
								representations[register] === "string",
						),
						outgoingRootRegisters: safepoint.outgoingRootRegisters.filter(
							(register) =>
								representations[register] === "boxed" ||
								representations[register] === "string",
						),
					})),
				...(discharged.length === 0 ? {} : { discharged }),
			},
		};
	});
	return {
		...fnWithoutGc,
		directEntries,
		...(fieldCallPlans.length === 0
			? {}
			: {
					fieldCalls: fieldCallPlans.map((site) => ({
						allocation: loweredInstructions.get(site.allocation)!,
						call: loweredInstructions.get(site.call)!,
						valueRepresentations: site.valueRepresentations.map(
							planCoreTargetRepresentation,
						),
						entries: site.entries,
					})),
				}),
		...(recordCalls.calls.size === 0
			? {}
			: {
					recordCalls: [...recordCalls.calls].map(([call, uses]) => ({
						call: loweredInstructions.get(call)!,
						...lowerRecordUses(uses, loweredInstructions),
					})),
				}),
		...(recordCalls.objects.size === 0
			? {}
			: {
					recordObjects: [...recordCalls.objects].map(([allocation, uses]) => ({
						allocation: loweredInstructions.get(allocation)!,
						storage: recordObjectWidths.get(allocation)!.map(lowerRecordStorageField),
						...lowerRecordUses(uses, loweredInstructions),
					})),
				}),
		gc: { safepoints },
	};
}

function planCoreTargetRepresentation(
	representation: CorePlanRepresentation,
): CoreTargetRegisterRepresentation {
	if (representation === "f64") return "number";
	if (representation === "i32") return "int32";
	return representation;
}

/** Lower sealed Core directly into the generic runtime execution contract. */
function exactCoreCallTargets(
	compilation: CoreCompilation,
	specializationRows: ReadonlyMap<CoreFunctionId, ReadonlyArray<number>>,
	directEntryTargets: ReadonlyMap<
		number,
		ReadonlyMap<CoreInstructionId, { target: CoreFunctionId; guarded: boolean }>
	>,
): Map<CoreFunctionId, Map<CoreInstructionId, CoreFunctionId>> {
	const recipes = compilation.plan.recipes;
	const exact = new Map<CoreFunctionId, Map<CoreInstructionId, CoreFunctionId>>();
	const add = (
		functionId: CoreFunctionId,
		instruction: CoreInstructionId,
		target: CoreFunctionId,
	) => {
		const calls = exact.get(functionId) ?? new Map<CoreInstructionId, CoreFunctionId>();
		calls.set(instruction, target);
		exact.set(functionId, calls);
	};
	for (const [functionId, rows] of specializationRows)
		for (const row of rows) {
			if (
				coreSpecializationRecipeKindAt(recipes, row) !== "guarded-direct-call" ||
				coreSpecializationRecipeRepresentationAt(recipes, row) !== "exact-function"
			)
				continue;
			const targets = coreSpecializationRecipeTargetFunctionsAt(recipes, row);
			if (targets.length === 1)
				add(functionId, coreSpecializationRecipeAnchorsAt(recipes, row)[0]!, targets[0]!);
		}
	for (const [functionId, calls] of directEntryTargets)
		for (const [instruction, { target, guarded }] of calls)
			if (!guarded) add(coreFunctionId(functionId), instruction, target);
	return exact;
}

/**
 * Split the whole-program plan into per-family rows and frozen shared tables, then
 * prepare every family as a job. Both targets lower from the same preparation.
 */
export function prepareCoreCompilationToTargets(
	compilation: CoreCompilation,
	options: {
		readonly excludeGuardedDirectCalls?: boolean;
		readonly excludeClassAccessorSites?: boolean;
		readonly mappedFunctionArrayCallHints?: typeof mappedFunctionArrayCallHints;
		readonly familySchedule?: CoreTargetFamilySchedule;
	} = {},
) {
	assertCoreOptimizationPlanCertificate(compilation.program, compilation.plan);
	const { functionMap, reachability, omittedBodies } =
		createCoreTargetFunctionMap(compilation);
	const hasBody = (id: CoreFunctionId) =>
		(functionMap.coreToExecution[id] ?? -1) >= 0 && !omittedBodies.has(id);
	const directEntryPlans = new Map<number, Array<CoreDirectEntryPlan>>();
	const directEntryIds = new Map<number, Map<CoreInstructionId, number>>();
	const numericSortCallbacks = new Map<
		number,
		Map<CoreInstructionId, CompilerNumericSortCallback>
	>();
	const fieldCallPlans = new Map<number, Map<CoreInstructionId, CoreFieldCall>>();
	const recordCalls = new Map<
		number,
		{
			calls: Map<CoreInstructionId, CoreRecordUses>;
			objects: Map<CoreInstructionId, CoreRecordUses>;
		}
	>();
	const directEntryTargets = new Map<
		number,
		Map<CoreInstructionId, { target: CoreFunctionId; guarded: boolean }>
	>();
	const directBuiltinCallbacks = new Map<
		number,
		Map<CoreInstructionId, CoreFunctionId>
	>();
	const specializationRows = new Map<CoreFunctionId, Array<number>>();
	const blockOrders = new Map(
		compilation.plan.blockOrders.map(({ function: functionId, blocks }) => [
			functionId,
			blocks,
		]),
	);
	for (let row = 0; row < compilation.plan.recipes.count; row++) {
		if (
			options.excludeGuardedDirectCalls === true &&
			coreSpecializationRecipeKindAt(compilation.plan.recipes, row) ===
				"guarded-direct-call"
		)
			continue;
		const functionId = coreSpecializationRecipeFunctionAt(compilation.plan.recipes, row);
		if (!hasBody(functionId)) continue;
		const rows = specializationRows.get(functionId) ?? [];
		rows.push(row);
		specializationRows.set(functionId, rows);
	}
	for (const entry of compilation.plan.directEntries) {
		if (!hasBody(entry.function)) continue;
		const entries = directEntryPlans.get(entry.function) ?? [];
		entries.push(entry);
		directEntryPlans.set(entry.function, entries);
		for (const site of entry.callSites) {
			if (!hasBody(site.caller)) continue;
			if (site.builtinCallbackOperation !== undefined) continue;
			if (site.numericSortCallback !== undefined) {
				const calls =
					numericSortCallbacks.get(site.caller) ??
					new Map<CoreInstructionId, CompilerNumericSortCallback>();
				const previous = calls.get(site.instruction);
				calls.set(site.instruction, {
					operation: site.numericSortCallback,
					...(site.numericSortCallbackViaCall ? { viaCall: true as const } : {}),
					entries: [
						...(previous?.entries ?? []),
						{
							functionIndex: functionMap.coreToExecution[entry.function]!,
							entryId: entry.id,
						},
					],
				});
				numericSortCallbacks.set(site.caller, calls);
				continue;
			}
			if (site.fieldObject !== undefined) {
				const calls =
					fieldCallPlans.get(site.caller) ?? new Map<CoreInstructionId, CoreFieldCall>();
				const call = calls.get(site.instruction) ?? {
					allocation: site.fieldObject,
					call: site.instruction,
					valueRepresentations: site.fieldValueRepresentations!,
					entries: [],
				};
				call.entries.push({
					functionIndex: functionMap.coreToExecution[entry.function]!,
					entryId: entry.id,
				});
				calls.set(site.instruction, call);
				fieldCallPlans.set(site.caller, calls);
				continue;
			}
			if (site.recordUses !== undefined || site.recordObjects !== undefined) {
				const records = recordCalls.get(site.caller) ?? {
					calls: new Map<CoreInstructionId, CoreRecordUses>(),
					objects: new Map<CoreInstructionId, CoreRecordUses>(),
				};
				if (site.recordUses !== undefined)
					records.calls.set(site.instruction, site.recordUses);
				// Every call that hands over a literal carries its same uses.
				for (const object of site.recordObjects ?? [])
					records.objects.set(object.allocation, object.uses);
				recordCalls.set(site.caller, records);
			}
			const calls =
				directEntryIds.get(site.caller) ?? new Map<CoreInstructionId, number>();
			calls.set(site.instruction, entry.id);
			directEntryIds.set(site.caller, calls);
			const targets =
				directEntryTargets.get(site.caller) ??
				new Map<CoreInstructionId, { target: CoreFunctionId; guarded: boolean }>();
			targets.set(site.instruction, {
				target: entry.function,
				guarded: site.guarded === true,
			});
			directEntryTargets.set(site.caller, targets);
		}
	}
	for (const callback of compilation.plan.directBuiltinCallbacks ?? []) {
		if (!hasBody(callback.caller)) continue;
		const calls =
			directBuiltinCallbacks.get(callback.caller) ??
			new Map<CoreInstructionId, CoreFunctionId>();
		calls.set(callback.instruction, callback.target);
		directBuiltinCallbacks.set(callback.caller, calls);
	}
	const unsignedArithmetic = new Map<CoreFunctionId, Set<CoreInstructionId>>();
	for (const operation of compilation.plan.unsignedArithmetic ?? []) {
		let instructions = unsignedArithmetic.get(operation.function);
		if (instructions === undefined) {
			instructions = new Set();
			unsignedArithmetic.set(operation.function, instructions);
		}
		instructions.add(operation.instruction);
	}
	const privateNumericArrayElements = new Map<CoreFunctionId, Set<CoreInstructionId>>();
	for (const operation of compilation.plan.privateNumericArrayElements ?? []) {
		let instructions = privateNumericArrayElements.get(operation.function);
		if (instructions === undefined) {
			instructions = new Set();
			privateNumericArrayElements.set(operation.function, instructions);
		}
		instructions.add(operation.instruction);
	}
	const privatePackedRestArrayElements = new Map<
		CoreFunctionId,
		Array<CorePrivatePackedRestArrayElementPlan>
	>();
	for (const operation of compilation.plan.privatePackedRestArrayElements ?? []) {
		let instructions = privatePackedRestArrayElements.get(operation.function);
		if (instructions === undefined) {
			instructions = [];
			privatePackedRestArrayElements.set(operation.function, instructions);
		}
		instructions.push(operation);
	}
	const instructionFacts = new Map(
		(compilation.plan.instructionFacts ?? []).map((plan) => [
			plan.function,
			plan.instructions,
		]),
	);
	const specializedOnly = new Set(compilation.plan.specializedOnlyFunctions ?? []);
	const classLayouts = planCoreClassLayouts(
		compilation,
		functionMap,
		options.excludeClassAccessorSites === true,
	);
	const shared: CoreTargetSharedTables = Object.freeze({
		functionMap,
		recipeTable: compilation.plan.recipes,
		siteFacts: compilation.context.facts.sites,
		foreignSlots: coreForeignSlots(compilation.context.data.hostInstallCandidates),
	});
	const profileSites =
		shared.siteFacts.size > 0 ? compilation.context.facts.instructionSites : undefined;
	const widths = compilation.plan.recordStorageWidths;
	const families = functionMap.executionToCore.map(
		(core, execution): CoreTargetFamilyInput | undefined => {
			if (!hasBody(core)) return undefined;
			const coreFunction = compilation.program.function(core);
			const entries = directEntryPlans.get(core) ?? [];
			const records = recordCalls.get(core) ?? NO_CORE_RECORD_CALLS;
			return {
				coreFunction,
				rows: {
					functionIndex: execution,
					mappedCallHints:
						options.excludeGuardedDirectCalls === true ||
						options.mappedFunctionArrayCallHints === undefined
							? new Map()
							: options.mappedFunctionArrayCallHints(
									compilation,
									coreFunction,
									functionMap.coreToExecution,
								),
					directEntryIds: directEntryIds.get(core) ?? new Map(),
					numericSortCallbacks: numericSortCallbacks.get(core) ?? new Map(),
					directEntryTargets: directEntryTargets.get(core) ?? new Map(),
					directEntryPlans: entries,
					directEntryOrdinaryEdges: entries.map(
						(entry) => coreNativeEntryControlFlow(coreFunction, entry)?.ordinaryEdges,
					),
					directEntryRecordWidths: entries.map((entry) =>
						entry.resultFields === undefined && entry.recordParameters === undefined
							? undefined
							: {
									result:
										entry.resultFields === undefined ? undefined : widths?.result(entry),
									parameters: (entry.recordParameters ?? []).map((parameter) =>
										widths?.parameter(entry, parameter.index),
									),
								},
					),
					directBuiltinCallbacks: directBuiltinCallbacks.get(core) ?? new Map(),
					fieldCallPlans: [...(fieldCallPlans.get(core)?.values() ?? [])],
					recordCalls: records,
					recordObjectWidths:
						records.objects.size === 0
							? NO_RECORD_OBJECT_WIDTHS
							: new Map(
									[...records.objects.keys()].map((allocation) => [
										allocation,
										widths?.object(core, allocation),
									]),
								),
					unsignedArithmetic: unsignedArithmetic.get(core) ?? new Set(),
					privateNumericArrayElements: privateNumericArrayElements.get(core) ?? new Set(),
					privatePackedRestArrayElements: privatePackedRestArrayElements.get(core) ?? [],
					instructionFacts: instructionFacts.get(core) ?? [],
					recipeRows: specializationRows.get(core) ?? [],
					blockOrder: blockOrders.get(core)!,
					exactArrayAccesses: planCoreExactArrayAccesses(compilation, core),
					classLayoutSites: classLayouts.sites.get(core),
					classLayoutCalls: classLayouts.methodCalls.get(core),
					receiverReserve: classLayouts.receiverReserves.get(core),
					prototypeCallTargets: classLayouts.prototypeCallTargets.get(core),
				},
			};
		},
	);
	const functions = (options.familySchedule ?? serialCoreTargetFamilySchedule).run(
		families.length,
		(index) => {
			const family = families[index];
			return family === undefined
				? undefined
				: prepareFunctionForTargets(family, shared, profileSites);
		},
	);
	return Object.freeze({
		compilation,
		excludeGuardedDirectCalls: options.excludeGuardedDirectCalls === true,
		mappedFunctionArrayCallHints: options.mappedFunctionArrayCallHints,
		functionMap,
		reachability,
		families,
		shared,
		functions,
		classLayouts,
		specializedOnly,
		specializationRows,
		directEntryTargets,
	});
}

export function lowerCoreCompilationToTargetProgram(
	compilation: CoreCompilation,
	options: LowerCoreToCoreTargetOptions,
): CoreTargetProgram {
	assertCoreOptimizationPlanCertificate(compilation.program, compilation.plan);
	const prepared =
		options.preparation ?? prepareCoreCompilationToTargets(compilation, options);
	if (
		prepared.compilation !== compilation ||
		prepared.excludeGuardedDirectCalls !== (options.excludeGuardedDirectCalls === true) ||
		(options.mappedFunctionArrayCallHints !== undefined &&
			prepared.mappedFunctionArrayCallHints !== options.mappedFunctionArrayCallHints)
	)
		throw new Error(
			"Core target preparation belongs to a different compilation or recipe selection",
		);
	const { functionMap, classLayouts } = prepared;
	const directClosures =
		options.planDirectClosures === true
			? planCoreDirectClosures(
					compilation.program,
					compilation.context,
					functionMap.executionToCore.filter(
						(_, index) => prepared.functions[index] !== undefined,
					),
					exactCoreCallTargets(
						compilation,
						prepared.specializationRows,
						prepared.directEntryTargets,
					),
				)
			: undefined;
	const runnable = prepared.reachability?.runnable;
	const runOnce = new Set(compilation.plan.runOnceFunctions);
	const commonJsInitializers = new Set(compilation.plan.commonJsInitializers);
	if (options.functionKeys !== undefined)
		options.functionKeys.receive(
			keyCoreTargetFunctions(
				prepared,
				options.functionKeys,
				directClosures,
				(fn) =>
					(runOnce.has(fn) ? 1 : 0) |
					(commonJsInitializers.has(fn) ? 2 : 0) |
					(prepared.specializedOnly.has(fn) ? 4 : 0) |
					(runnable !== undefined && !runnable.has(fn) ? 8 : 0),
			),
		);
	const functions = (options.familySchedule ?? serialCoreTargetFamilySchedule).run(
		prepared.functions.length,
		(index): CoreTargetFunction => {
			const fn = prepared.functions[index];
			if (fn === undefined)
				return lowerOmittedMethod(
					compilation.program.function(functionMap.executionToCore[index]!),
					index,
				);
			return {
				...(runOnce.has(fn.coreFunction.id) ? { runOnce: true as const } : {}),
				...(commonJsInitializers.has(fn.coreFunction.id)
					? { commonJsInitializer: true as const }
					: {}),
				...(prepared.specializedOnly.has(fn.coreFunction.id)
					? { specializedOnly: true as const }
					: {}),
				...(runnable !== undefined && !runnable.has(fn.coreFunction.id)
					? { unreachable: true as const }
					: {}),
				...lowerFunctionToTarget(fn, options, directClosures?.get(fn.coreFunction.id)),
			};
		},
	);
	return Object.freeze({
		core: compilation.program,
		context: compilation.context,
		functionMap,
		functions: Object.freeze(functions),
		classLayouts: Object.freeze(classLayouts.layouts),
	});
}

/**
 * Key each prepared function before lowering, from the same rows lowering reads.
 * A build with per-site profile facts keys nothing, since those rows are keyed by
 * numeric function IDs.
 */
function keyCoreTargetFunctions(
	prepared: CoreTargetPreparation,
	request: NativeFunctionKeyRequest,
	directClosures: ReadonlyMap<CoreFunctionId, CoreDirectClosurePlan> | undefined,
	flags: (fn: CoreFunctionId) => number,
): ReadonlyArray<string | undefined> {
	if (prepared.functions.some((fn) => fn !== undefined && fn.siteFacts.size > 0))
		return prepared.functions.map(() => undefined);
	const identities = sealNativeFunctionKeyIdentities(
		prepared.compilation.program,
		prepared.compilation.plan,
		prepared.functionMap.executionToCore,
		prepared.classLayouts.layouts,
		request.origins?.(prepared.compilation.program),
	);
	request.identities?.(nativeFunctionIdentities(identities));
	return prepared.functions.map((fn) => {
		if (fn === undefined) return undefined;
		const id = fn.coreFunction.id;
		const closures = directClosures?.get(id);
		return nativeFunctionKey(identities, {
			fn: fn.coreFunction,
			flags: flags(id),
			blockOrder: fn.blockOrder,
			recipeTable: fn.recipeTable,
			recipeRows: fn.recipeRows,
			instructionFacts: fn.instructionFacts,
			directEntryPlans: fn.directEntryPlans,
			plans: [
				["targets", fn.keyInputs.mappedCallHints],
				["numericSortCallbacks", fn.numericSortCallbacks],
				["target", fn.directBuiltinCallbacks],
				["fieldCallPlans", fn.fieldCallPlans],
				["recordCalls", fn.recordCalls],
				["unsignedArithmetic", fn.unsignedArithmetic],
				["privateNumericArrayElements", fn.privateNumericArrayElements],
				["privatePackedRestArrayElements", fn.keyInputs.privatePackedRestArrayElements],
				["exactArrayAccesses", fn.exactArrayAccesses],
				["foreignCalls", fn.keyInputs.foreignCalls],
				["receiverReserve", fn.receiverReserve],
				["target", fn.keyInputs.prototypeCallTargets],
				["creations", closures?.creations],
				["owner", closures?.calls],
				["materializations", closures?.materializations],
			],
			directEntryTargets: fn.keyInputs.directEntryTargets,
			directEntryIds: fn.keyInputs.directEntryIds,
			layoutSites: fn.classLayoutSites,
			layoutMethodCalls: fn.classLayoutCalls,
		});
	});
}

function lowerRecordStorageField(field: {
	readonly kindMask: number;
	readonly representation: CorePlanRepresentation;
	readonly integerRange?: CompilerIntegerRange;
}) {
	return {
		kindMask: field.kindMask,
		...(field.integerRange === undefined ? {} : { integerRange: field.integerRange }),
		representation: planCoreTargetRepresentation(field.representation),
	};
}
