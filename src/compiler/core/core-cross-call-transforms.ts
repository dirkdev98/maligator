import {
	ATOMIC_ELEMENT_RESULT_OPERATIONS,
	builtinAtomicElementRange,
	builtinNormalResultKinds,
} from "../shared/builtin-registry.ts";
import { unconfinedDynamicCode } from "../shared/compiler-facts.ts";
import type { CompilerTypeofResult } from "../shared/compiler-instruction.ts";
import {
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_UNDEFINED,
	compilerValueKindMaskIsValid,
	compilerValueKindMaskIsSubset,
} from "../shared/compiler-value-kinds.ts";
import { effectSummariesEqual } from "../shared/effect-summary.ts";
import {
	hostGetterInvocationName,
	hostInvocationName,
} from "../shared/host-invocation-contracts.ts";
import {
	builtinInputContract,
	hostHasInputContractMember,
	hostContracts,
} from "../shared/host-result-contracts.ts";
import type {
	HostInitialContents,
	HostObjectKind,
} from "../shared/host-result-contracts.ts";
import {
	compilerIntegerRangesEqual,
	compilerIntegerRangeIsValid,
} from "../shared/integer-range.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import type { CoreAccessorCallExposure } from "./core-accessor-calls.ts";
import type { CoreAnalysisManager } from "./core-analysis-manager.ts";
import {
	coreArrayFlatSingleton,
	coreGuardedArrayFlatSingleton,
	expandGuardedCoreArrayFlatSingleton,
	expandCoreArrayFlatSingleton,
} from "./core-array-flat-singleton.ts";
import type { CoreArrayIterationSite } from "./core-array-iteration.ts";
import {
	coreArrayIterationCall,
	coreArrayIterationNeedsGuard,
	coreKnownArrayForEachCall,
	materializeCoreArrayForEachMethod,
	expandCoreArrayIterationCall,
} from "./core-array-iteration.ts";
import {
	CORE_KNOWN_BUILTIN_EFFECT_FACT,
	CORE_BUILTIN_CALLBACK_EFFECT_FACT,
	coreBuiltinCallbackInvocation,
	coreKnownBuiltinInvocationEffects,
} from "./core-builtin-effects.ts";
import {
	CORE_BUILTIN_RESULT_PROJECTIONS_ANALYSIS,
	coreBuiltinCallInput,
} from "./core-builtin-result-projections.ts";
import { CoreCallFrequencies } from "./core-call-frequency.ts";
import {
	CORE_CALL_INPUT_FACTS_ATTRIBUTE,
	coreCallInputFacts,
	instantiateCoreCallInputFacts,
} from "./core-call-input-facts.ts";
import type { CoreCallInputFacts } from "./core-call-input-facts.ts";
import { projectCoreCallInputFactsThroughWrappers } from "./core-call-input-wrappers.ts";
import {
	coreCalleeTargetsAreOpen,
	coreCalleeTargetsCallability,
	coreCalleeTargetsSingleFunction,
} from "./core-callee-targets.ts";
import { planCoreCapturedPrefix } from "./core-captured-prefix-inline.ts";
import type { CoreCapturedPrefix } from "./core-captured-prefix-inline.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import { CORE_CONDITIONAL_VALUE_KIND_ANALYSIS } from "./core-conditional-value-kinds.ts";
import {
	CORE_MAX_SHAPED_OBJECT_SLOTS,
	coreConstructorSlotReserve,
} from "./core-constructor-layout.ts";
import { CoreEditor } from "./core-editor.ts";
import type { CoreNormalResultFacts } from "./core-editor.ts";
import {
	applyCoreFactoryProjection,
	coreFactoryProjection,
} from "./core-factory-projections.ts";
import {
	coreCaptureOwners,
	coreCreatesFunctions,
	coreSingleActivationFunctions,
} from "./core-function-activations.ts";
import { cloneCoreFunction, coreFunctionIsCloneable } from "./core-function-clone.ts";
import type {
	CoreCrossCallFunctionOptimizationResult,
	CoreCrossCallSession,
} from "./core-function-optimization-session.ts";
import {
	coreAppliedFunctionCall,
	coreBindingWrites,
	coreBoundBindingCall,
	coreBoundFunctionCall,
	coreFunctionPrototypeCall,
	coreGuardableCall,
	splitGuardedCall,
	expandCoreAppliedFunctionCall,
	expandCoreBoundBindingCall,
	expandCoreBoundFunctionCall,
	expandCoreFunctionIndexCall,
	expandCoreFunctionPrototypeCall,
} from "./core-function-prototype-call.ts";
import {
	applyCoreGeneratorFusion,
	coreGeneratorFusion,
} from "./core-generator-fusion.ts";
import { joinCoreHeapBrands } from "./core-heap-brands.ts";
import type { CoreHeapBrandState } from "./core-heap-brands.ts";
import {
	coreAwaitedHostContents,
	coreBuiltinInitialContents,
	coreHostArrayReads,
	coreHostRecordFields,
	coreProjectHostContentInputs,
	propagateCoreHostArrayReturns,
} from "./core-host-container-facts.ts";
import { coreHostObjectResult } from "./core-host-object-results.ts";
import {
	coreHostCompletion,
	coreHostContentsCandidate,
	coreHostImmediateRangeCandidate,
	coreHostMemberCallName,
	coreHostPropertyName,
	coreHostResultSlots,
} from "./core-host-results.ts";
import {
	coreInstanceMethodHint,
	coreInstanceMethodHints,
	coreInstanceMethodTargets,
	coreProbedAccessorTargets,
} from "./core-instance-method-hints.ts";
import type { CoreInstanceMethodHints } from "./core-instance-method-hints.ts";
import {
	CORE_CALL_RESULT_KIND_ATTRIBUTE,
	CORE_AWAIT_RESULT_KIND_ATTRIBUTE,
	CORE_RECORD_FIELD_KIND_ATTRIBUTE,
	CORE_NORMAL_RESULT_INTEGER_RANGE_ATTRIBUTE,
	CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE,
	CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE,
	CORE_KNOWN_OWN_DATA_ATTRIBUTE,
	coreUnscopedInstructionAttributes,
} from "./core-internal-attributes.ts";
import {
	coreDirectCreatedFunction,
	coreElementFunctionHints,
	coreValueIsLoadedGlobalProperty,
} from "./core-ir-call-targets.ts";
import type { CoreIndexedCallSite } from "./core-ir-call-targets.ts";
import {
	CORE_CONTROL_FLOW_BUNDLE_ANALYSIS,
	buildCoreControlFlow,
	coreCanonicalValueRoots,
	coreTerminatorInput,
} from "./core-ir-control-flow.ts";
import type { CoreControlPoint } from "./core-ir-control-flow.ts";
import {
	CORE_GENERATED_CODE_COST_WEIGHTS,
	coreBlockLoopDepth,
	coreLoopFrequency,
} from "./core-ir-generated-cost.ts";
import { CORE_LOOP_INDUCTION_ANALYSIS } from "./core-ir-loops.ts";
import type { CoreIntegerRangeQuery, CoreIntegerRangeState } from "./core-ir-loops.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import {
	CORE_LOCAL_FACT_BUNDLE_ANALYSIS,
	CORE_LOCAL_SPECIALIZATION_CANDIDATES_ANALYSIS,
	coreMayHaveStringResultProjections,
} from "./core-ir-provenance.ts";
import type { CoreLocalSpecializationCandidate } from "./core-ir-provenance.ts";
import type { CoreProgramSummaries } from "./core-ir-summaries.ts";
import {
	CORE_PRIMITIVE_EFFECT_FACT,
	coreValueKindDemand,
	coreInstructionResultIntegerRange,
	coreValueKindObservation,
	coreTypeofObservation,
	coreValueKindObservationOpcodes,
	CORE_LOCAL_VALUE_KIND_ANALYSIS,
} from "./core-ir-value-kinds.ts";
import type {
	CoreProgramValueKinds,
	CoreProgramValueKindState,
} from "./core-ir-value-kinds.ts";
import type {
	CoreAttributeValue,
	CoreBlockId,
	CoreEdge,
	CoreFunctionId,
	CoreInstructionId,
	CoreInstructionEffects,
	CoreOpcodeId,
	CoreRepresentation,
	CoreTerminatorInput,
	CoreValueId,
} from "./core-ir.ts";
import { coreInstructionId, coreOpcodeId } from "./core-ir.ts";
import { applyCoreIterableFusion, coreIterableFusion } from "./core-iterable-fusion.ts";
import { coreEvaluatorGlobalWrites, coreGlobalSlotUses } from "./core-module-globals.ts";
import type { CoreGlobalSlotUses } from "./core-module-globals.ts";
import { coreArgumentObservation } from "./core-native-entry-analysis.ts";
import {
	coreFieldArgument,
	coreReadOnlyParameterFields,
} from "./core-native-field-analysis.ts";
import {
	coreNativeInvocation,
	instantiateNativeInvocation,
} from "./core-native-invocations.ts";
import type { CoreNativeInvocation } from "./core-native-invocations.ts";
import * as Op from "./core-opcode-ids.ts";
import { coreOptimizationPolicy } from "./core-optimization-policy.ts";
import { coreModulePrivateNames } from "./core-private-names.ts";
import type { CoreModulePrivateNameIndex } from "./core-private-names.ts";
import {
	CORE_PROGRAM_FLOW_ANALYSIS,
	CORE_PROGRAM_VALUE_KIND_ANALYSIS,
} from "./core-program-flow-analysis.ts";
import type { CoreProgramFlowState } from "./core-program-flow-analysis.ts";
import { CoreProgramFlowEngine } from "./core-program-flow.ts";
import {
	coreIntrinsicPromiseStaticCall,
	corePromiseContinuation,
	corePromiseIsProven,
	corePromiseValueIsPrivate,
	coreSuccessfulAwaitInput,
} from "./core-promise-facts.ts";
import {
	expandCoreReadAccessorRegion,
	coreReadAccessorRegionCost,
	EMPTY_CORE_READ_ACCESSOR_WORK,
} from "./core-read-accessor-expansion.ts";
import type { CoreReadAccessorWork } from "./core-read-accessor-expansion.ts";
import {
	CORE_RECORD_OWN_DATA_EFFECT_FACT,
	coreRecordFieldReads,
	coreRecordLiteralFields,
	coreRecordFieldStores,
	coreRecordAccessInitialFields,
	coreRecordAccessProducerFields,
	coreRecordFieldInitialKind,
	coreRecordFieldInitialHeapBrand,
	coreRecordFieldIsOwnData,
	coreRecordFieldReadIntegerRange,
	coreReturnedRecordKinds,
	sameCoreRecordValueKind,
	joinCoreRecordValueKinds,
} from "./core-record-value-kinds.ts";
import type {
	CoreRecordValueKind,
	CoreRecordFieldAccess,
} from "./core-record-value-kinds.ts";
import { specializeCoreStaticArguments } from "./core-static-value-calls.ts";
import type { CoreChangeSet, CoreFunctionStore, CoreProgram } from "./core-store.ts";
import { coreSynchronousCallbackConsumer } from "./core-synchronous-callbacks.ts";
import type { CoreSynchronousCallbackConsumer } from "./core-synchronous-callbacks.ts";
import {
	clampCoreOptimizationLimit,
	coreProgramTransformBudgets,
	CoreTransformCandidateService,
} from "./core-transform-candidates.ts";
import type {
	CoreTransformBudgetLimits,
	CoreTransformBudgetStatistics,
	CoreTransformCandidate,
} from "./core-transform-candidates.ts";
import { virtualizeGuardedCallbackEnvironment } from "./core-virtual-captures.ts";
import { coreWeakCollectionNormalConstant } from "./core-weak-collection-facts.ts";
import type { CoreWeakCollectionNormalConstant } from "./core-weak-collection-facts.ts";

export interface CoreCrossCallTransformStatistics
	extends CoreTransformBudgetStatistics, Readonly<CoreReadAccessorWork> {
	readonly waves: number;
	readonly callerEditSessions: number;
	readonly callerLocalOptimizations: number;
	readonly programFlowResolves: number;
	readonly instructionsIntroduced: number;
	readonly blocksIntroduced: number;
	readonly callGraphFunctionsAnalyzed: number;
	readonly summaryFunctionsAnalyzed: number;
	readonly sccNodesAnalyzed: number;
	readonly sccEdgeVisits: number;
	readonly sccTransfers: number;
	readonly callerWakeups: number;
	readonly valueKindFunctionEvaluations: number;
	readonly valueKindFolds: number;
	readonly callResultKindFacts: number;
	readonly callResultIdentities: number;
	readonly wildcardAggregateRecomputations: number;
	readonly exactReverseCallerVisits: number;
	readonly wildcardReverseCallerVisits: number;
}

interface AppliedTransform {
	readonly instructionsIntroduced: number;
	readonly blocksIntroduced: number;
}

const readAccessorInputs = new WeakMap<
	CoreProgram,
	{
		names: CoreModulePrivateNameIndex;
		hints: CoreInstanceMethodHints;
		work?: CoreReadAccessorWork;
	}
>();

interface InlineTarget {
	readonly captureValues: ReadonlyMap<CoreInstructionId, CoreValueId>;
	readonly restArguments: ReadonlyMap<CoreInstructionId, number>;
	readonly restExpansionCost: number;
	readonly argumentSnapshots: boolean;
	/** The site's positional argument count that `arguments` reads resolved against. */
	readonly argumentCount?: number;
	readonly construction: boolean;
	readonly linear: boolean;
	readonly loops: boolean;
	readonly returnValues: ReadonlyArray<CoreValueId>;
	readonly function: CoreFunctionStore;
	readonly returnValue: CoreValueId;
	readonly instructions: ReadonlyArray<CoreInstructionId>;
	readonly blocks: ReadonlyArray<{
		readonly id: CoreBlockId;
		readonly instructions: ReadonlyArray<CoreInstructionId>;
		readonly parameters: ReadonlyArray<readonly [CoreValueId, CoreValueId]>;
	}>;
}

// Constants become operands or immediates of the instructions that read them.
const INLINE_CODELESS_OPCODES: ReadonlySet<string> = new Set([
	"createUndefined",
	"createNull",
	"createBoolean",
	"createI32",
	"createF64",
	"createNumber",
	"createString",
]);

function inlineCodeSize(inline: InlineTarget): number {
	let size = inline.restExpansionCost;
	for (const instruction of inline.instructions)
		if (!INLINE_CODELESS_OPCODES.has(inline.function.instructionOpcodeName(instruction)))
			size++;
	return size;
}

function materializeInstructionOperands(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): Array<CoreValueId> {
	const start = fn.kernel.instructionOperandStart(instruction);
	const count = fn.kernel.instructionOperandCount(instruction);
	const values: Array<CoreValueId> = [];
	for (let index = 0; index < count; index++)
		values.push(fn.kernel.operandAt(start + index));
	return values;
}

function materializeInstructionResults(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): Array<CoreValueId> {
	const start = fn.kernel.instructionResultStart(instruction);
	const count = fn.kernel.instructionResultCount(instruction);
	const values: Array<CoreValueId> = [];
	for (let index = 0; index < count; index++)
		values.push(fn.kernel.resultAt(start + index));
	return values;
}

function inlineSourcePositions(
	program: CoreProgram,
	editor: CoreEditor,
	callee: CoreFunctionId,
	callerPosition: number | undefined,
	instructions: ReadonlyArray<CoreInstructionId>,
	fn: CoreFunctionStore,
): ReadonlyMap<CoreInstructionId, number | undefined> {
	const appended: Array<(typeof program.sourcePositions)[number]> = [];
	const base = program.sourcePositionCount;
	const relocated = new Map<number, number>();
	const relocate = (positionId: number): number => {
		const known = relocated.get(positionId);
		if (known !== undefined) return known;
		const position = program.sourcePositionAt(positionId);
		if (position === undefined) {
			throw new Error(`Inline source position ${positionId} does not exist`);
		}
		const relocatedCaller =
			position.inlinedFunctionIndex !== undefined && position.callerPosId !== undefined
				? relocate(position.callerPosId)
				: callerPosition;
		const result = base + appended.length;
		appended.push(
			Object.freeze({
				line: position.line,
				column: position.column,
				inlinedFunctionIndex: position.inlinedFunctionIndex ?? callee,
				...(relocatedCaller === undefined ? {} : { callerPosId: relocatedCaller }),
			}),
		);
		relocated.set(positionId, result);
		return result;
	};
	const result = new Map<CoreInstructionId, number | undefined>();
	for (const instruction of instructions) {
		const position = fn.instructionSourcePosition(instruction);
		result.set(instruction, position === undefined ? callerPosition : relocate(position));
	}
	editor.appendSourcePositions(appended);
	return result;
}

const INLINE_SCAN_BLOCK_LIMIT = 256;
const INLINE_SCAN_INSTRUCTION_LIMIT = 1_024;

const INLINE_ENVIRONMENT_OPCODES: ReadonlySet<string> = new Set([
	"loadCaptured",
	"storeCaptured",
	"createFunction",
	"withEnter",
	"withCaptureObject",
	"withExit",
	"withGet",
	"withResolveBase",
	"withSet",
]);

const INLINE_UNSUPPORTED_OPCODES = new Set([
	"loadDynamicArgument",
	"createArgumentsObject",
	"createRestArguments",
	"createRestArgumentsState",
	"callRestArguments",
	"constructRestArguments",
	"constructSuperForward",
	"loadCallee",
]);

// Positional callers supply immutable snapshots of the inlined activation. Its
// lazy list keeps its own source span, including when the caller has different
// arguments or a failed protocol guard materializes the list.
function inlineRestArguments(
	fn: CoreFunctionStore,
	argumentCount: number | undefined,
	producers: ReadonlyArray<CoreInstructionId>,
): ReadonlyMap<CoreInstructionId, number> {
	const states = new Map<CoreInstructionId, number>();
	if (argumentCount === undefined || argumentCount > 16) return states;
	for (const instruction of producers) {
		const state = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
		let start: number | undefined;
		let uses = 0;
		let valid = fn.kernel.valueHandlerUseCount(state) === 0;
		for (
			let use = fn.kernel.valueFirstUse(state);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (fn.kernel.useLive(use) === 0) continue;
			if (++uses > 1) {
				valid = false;
				break;
			}
			const consumer = coreInstructionId(fn.kernel.useInstruction(use));
			const attributes = fn.instructionAttributes(consumer);
			if (
				(fn.instructionOpcodeName(consumer) !== "callRestArguments" &&
					fn.instructionOpcodeName(consumer) !== "constructRestArguments") ||
				fn.kernel.useOperand(use) !== 3 ||
				fn.kernel.instructionOperandCount(consumer) > 4 + 16 ||
				attributes.sourceArgumentCount !== undefined ||
				typeof attributes.startIndex !== "number"
			) {
				valid = false;
				break;
			}
			start = attributes.startIndex;
		}
		if (valid && start !== undefined) states.set(instruction, start);
	}
	return states;
}

/**
 * The callee's captured cells resolve to the same environments from the caller, so
 * an inlined copy reads and writes the cells the call would.
 */
interface InlineCaptureContext {
	readonly caller: CoreFunctionStore;
	readonly callee: CoreValueId;
	readonly site: CoreInstructionId;
	// The caller created the callee in its current scope chain.
	readonly sameScopeChain?: true;
	// Nothing else reads the callee, so inlining moves its body, loops included,
	// rather than copying it.
	readonly moved?: true;
}

// Discovery resolves the captured reads of one caller's candidates in a row, each asking
// for that caller's control flow. Keeping only the latest caller's flow, until discovery
// ends, keeps memory flat; the versions are the ones the control-flow bundle rebuilds
// that view by.
let latestExceptionalControlFlow:
	| {
			readonly fn: CoreFunctionStore;
			readonly cfg: number;
			readonly exceptionFlow: number;
			readonly memoryEffects: number;
			readonly flow: ReturnType<typeof buildCoreControlFlow>;
	  }
	| undefined;

function exceptionalControlFlowOf(
	program: CoreProgram,
	fn: CoreFunctionStore,
): ReturnType<typeof buildCoreControlFlow> {
	// An open editor's edits move no version until it commits.
	if (fn.hasActiveEditor)
		return buildCoreControlFlow(program, fn.id, { exceptions: true });
	const cached = latestExceptionalControlFlow;
	if (
		cached?.fn === fn &&
		cached.cfg === fn.version("cfg") &&
		cached.exceptionFlow === fn.version("exceptionFlow") &&
		cached.memoryEffects === fn.version("memoryEffects")
	)
		return cached.flow;
	const flow = buildCoreControlFlow(program, fn.id, { exceptions: true });
	latestExceptionalControlFlow = {
		fn,
		cfg: fn.version("cfg"),
		exceptionFlow: fn.version("exceptionFlow"),
		memoryEffects: fn.version("memoryEffects"),
		flow,
	};
	return flow;
}

function immutableCaptureValue(
	program: CoreProgram,
	context: InlineCaptureContext,
	owner: unknown,
	index: unknown,
): CoreValueId | undefined {
	const caller = context.caller;
	const cells = discoveredCapturedCellWrites.get(program);
	if (
		owner !== caller.id ||
		typeof index !== "number" ||
		cells === undefined ||
		!cells.sourceClosed ||
		cells.rebinding.has(caller.id) ||
		caller.metadata.mappedArgumentSlots.includes(index)
	)
		return undefined;
	const writes = cells.writes.get(`${caller.id}:${index}`);
	if (writes?.length !== 1 || writes[0]!.function !== caller.id) return undefined;
	const store = writes[0]!.instruction;
	if (caller.instructionOpcodeName(store) !== "storeCaptured") return undefined;
	const from = caller.instructionBlock(store),
		to = caller.instructionBlock(context.site);
	if (
		caller.handlerBlockCount !== 0 &&
		(from !== caller.entry || caller.kernel.blockHandlerBlock(from) !== undefined)
	)
		return undefined;
	const flow = exceptionalControlFlowOf(program, caller);
	if (
		flow.loops.some((loop) => loop.blocks.has(from)) ||
		flow.irreducibleCycles.some((cycle) => cycle.blocks.has(from))
	)
		return undefined;
	if (from === to) {
		let precedes = false;
		for (const instruction of caller.instructionIds(from)) {
			if (instruction === context.site) break;
			if (instruction === store) precedes = true;
		}
		if (!precedes) return undefined;
	} else if (!flow.instructionDominatesBlock(from, to)) return undefined;
	return caller.kernel.operandAt(caller.kernel.instructionOperandStart(store));
}

const MAPPED_REST_FORWARDING_OPCODES: ReadonlyArray<CoreOpcodeId> = [
	Op.callRestArguments,
	Op.constructRestArguments,
].map(coreOpcodeId);

const OBJECT_HELD_CALLEES = new Set<number>([
	Op.probeRead,
	Op.loadProperty,
	Op.loadPropertyStatic,
	Op.loadPrivate,
	Op.loadSuperProperty,
]);

const CAPTURE_ENVIRONMENT_REBINDS = new Set([
	"envPush",
	"envCopy",
	"envPop",
	"envRestore",
]);

/** Whether a throw caught by `handler` resumes in its try statement's environment. */
function handlerRestoresEnvironment(
	fn: CoreFunctionStore,
	handler: CoreBlockId | undefined,
): boolean {
	if (handler === undefined) return true;
	const [first] = fn.bodyInstructionIds(handler);
	return first !== undefined && fn.instructionOpcodeName(first) === "envRestore";
}

interface CapturedCellWrites {
	readonly sourceClosed: boolean;
	readonly writes: ReadonlyMap<
		string,
		ReadonlyArray<{
			readonly function: CoreFunctionId;
			readonly instruction: CoreInstructionId;
		}>
	>;
	readonly rebinding: ReadonlySet<CoreFunctionId>;
}

interface GuardedClosureCallee {
	readonly target: CoreFunctionId;
	// The scopes whose identity the guard compares, ascending; none needs only the template.
	readonly owners: ReadonlyArray<number>;
}

/**
 * A callee read from a cell whose every created closure comes from one template, while
 * other values, such as a bound wrapper of it, can also reach the cell. A guard on the
 * template and on the scope each captured owner resolves to proves that a held closure
 * reads and writes the bindings the caller resolves, so its body can run inline there.
 * The writes only nominate the template: the guard is the proof, whoever stored the value.
 */
function guardedClosureCallee(
	program: CoreProgram,
	cells: CapturedCellWrites,
	caller: CoreFunctionStore,
	callee: CoreValueId,
): GuardedClosureCallee | undefined {
	if (caller.kernel.valueDefinitionKind(callee) !== 1) return undefined;
	const load = coreInstructionId(caller.kernel.valueDefinitionOwner(callee));
	if (
		caller.instructionKind(load) !== "operation" ||
		caller.instructionOpcodeName(load) !== "loadCaptured"
	)
		return undefined;
	const { functionIndex: cellOwner, index } = caller.instructionAttributes(load);
	if (typeof cellOwner !== "number" || typeof index !== "number") return undefined;
	let target: CoreFunctionId | undefined;
	for (const write of cells.writes.get(`${cellOwner}:${index}`) ?? []) {
		const writer = program.function(write.function);
		if (writer.instructionOpcodeName(write.instruction) !== "storeCaptured") continue;
		const created = coreDirectCreatedFunction(
			writer,
			writer.kernel.operandAt(writer.kernel.instructionOperandStart(write.instruction)),
		);
		if (created === undefined) continue;
		if (target !== undefined && created !== target) return undefined;
		target = created;
	}
	return target === undefined
		? undefined
		: guardedClosureTemplate(program, cells, caller, target, callee);
}

/**
 * The environment guard for a closure of `target` called from `caller`, whichever
 * analysis nominated the template. A hit on the template and on the scope of each owner
 * the template captures means a copy of its body reads and writes the caller's bindings.
 * The capture-value plan keeps every guarded template linked to its owners, so copied
 * capture values never make the guard miss.
 */
function guardedClosureTemplate(
	program: CoreProgram,
	cells: CapturedCellWrites,
	caller: CoreFunctionStore,
	target: CoreFunctionId,
	callee: CoreValueId,
): GuardedClosureCallee | undefined {
	if (target === caller.id) return undefined;
	const fn = program.function(target);
	// A closure created in the copy would bind the caller's scope, not the callee's.
	if (coreCreatesFunctions(fn)) return undefined;
	const owners = [...coreCaptureOwners(fn)].sort((left, right) => left - right);
	const callerOwners = coreCaptureOwners(caller);
	// Methods and accessors read out of an object already exist as closures. Guarding a
	// call through the caller's own binding would materialize a closure its native
	// direct entry can omit.
	if (
		owners.includes(caller.id) &&
		(caller.metadata.capturedCount === 0 ||
			cells.rebinding.has(caller.id) ||
			caller.kernel.valueDefinitionKind(callee) !== 1 ||
			!OBJECT_HELD_CALLEES.has(
				caller.instructionCode(
					coreInstructionId(caller.kernel.valueDefinitionOwner(callee)),
				),
			))
	)
		return undefined;
	if (
		owners.some((owner) => owner < 0 || (owner !== caller.id && !callerOwners.has(owner)))
	)
		return undefined;
	return { target, owners };
}

// Each discovery resets this; a wave's inlines never add captured-cell writers.
const discoveredCapturedCellWrites = new WeakMap<CoreProgram, CapturedCellWrites>();

function capturedCellWrites(
	program: CoreProgram,
	sourceClosed: boolean,
): CapturedCellWrites {
	const writes = new Map<
		string,
		Array<{ function: CoreFunctionId; instruction: CoreInstructionId }>
	>();
	const rebinding = new Set<CoreFunctionId>();
	const record = (
		owner: unknown,
		index: unknown,
		write: { function: CoreFunctionId; instruction: CoreInstructionId },
	) => {
		const key = `${String(owner)}:${String(index)}`;
		const known = writes.get(key);
		if (known === undefined) writes.set(key, [write]);
		else known.push(write);
	};
	const scanned: Array<CoreOpcodeId> = [];
	for (const name of [
		"storeCaptured",
		"createPrivateNames",
		...CAPTURE_ENVIRONMENT_REBINDS,
	]) {
		const opcode = program.registry.get(name)?.id;
		if (opcode !== undefined) scanned.push(opcode);
	}
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		for (const instruction of fn.opcodeSites().instructions(scanned)) {
			const opcode = fn.instructionOpcodeName(instruction);
			const attributes = fn.kernel.instructionAttributes(instruction);
			const write = { function: functionId, instruction };
			if (opcode === "storeCaptured")
				record(attributes.functionIndex, attributes.index, write);
			else if (
				opcode === "createPrivateNames" &&
				Array.isArray(attributes.capturedIndices)
			)
				for (const index of attributes.capturedIndices)
					record(attributes.functionIndex, index, write);
			else if (CAPTURE_ENVIRONMENT_REBINDS.has(opcode)) rebinding.add(functionId);
		}
	}
	return { writes, rebinding, sourceClosed };
}

/**
 * A callee read from a cell that only its owner fills with this target's fresh
 * closures shares the caller's environment for that owner and its ancestors, so
 * the callee's captured reads resolve identically when copied into the caller.
 */
function ancestorCaptureContext(
	program: CoreProgram,
	cells: CapturedCellWrites,
	caller: CoreFunctionStore,
	callee: CoreValueId,
	site: CoreInstructionId,
	target: CoreFunctionId,
): InlineCaptureContext | undefined {
	if (caller.kernel.valueDefinitionKind(callee) !== 1) return undefined;
	const load = coreInstructionId(caller.kernel.valueDefinitionOwner(callee));
	if (
		caller.instructionKind(load) !== "operation" ||
		caller.instructionOpcodeName(load) !== "loadCaptured"
	)
		return undefined;
	const { functionIndex: owner, index } = caller.instructionAttributes(load);
	if (
		typeof owner !== "number" ||
		typeof index !== "number" ||
		cells.rebinding.has(owner as CoreFunctionId)
	)
		return undefined;
	const writes = cells.writes.get(`${owner}:${index}`) ?? [];
	let filled = false;
	for (const write of writes) {
		if (write.function !== owner) return undefined;
		const fn = program.function(write.function);
		if (fn.instructionOpcodeName(write.instruction) !== "storeCaptured") return undefined;
		const value = fn.kernel.operandAt(
			fn.kernel.instructionOperandStart(write.instruction),
		);
		if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		const creation = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		// A `let` or `const` cell starts as the TDZ sentinel, which throwIfTdz rejects
		// before any observable use, as call-target analysis also assumes.
		if (fn.instructionOpcodeName(creation) === "createEmpty") continue;
		if (
			fn.instructionOpcodeName(creation) !== "createFunction" ||
			fn.instructionAttributes(creation).functionIndex !== target
		)
			return undefined;
		filled = true;
	}
	return filled ? { caller, callee, site } : undefined;
}

// Each discovery resets this alongside the captured-cell writes.
const discoveredSingleActivations = new WeakMap<
	CoreProgram,
	ReadonlySet<CoreFunctionId>
>();

/**
 * A callee whose captured scopes all run once reads the same environments as a
 * caller that already captures them, wherever its closure came from, such as a
 * parameter that only ever receives a module-level helper.
 */
function singleActivationCaptureContext(
	program: CoreProgram,
	once: ReadonlySet<CoreFunctionId>,
	caller: CoreFunctionStore,
	callee: CoreValueId,
	site: CoreInstructionId,
	target: CoreFunctionId,
): InlineCaptureContext | undefined {
	const fn = program.function(target);
	const owners = coreCaptureOwners(fn);
	if (owners.size === 0) return undefined;
	const callerOwners = coreCaptureOwners(caller);
	for (const owner of owners)
		if (
			!once.has(owner as CoreFunctionId) ||
			(owner !== caller.id && !callerOwners.has(owner))
		)
			return undefined;
	// A closure created in the copy would bind the caller's scope, not the callee's.
	if (coreCreatesFunctions(fn)) return undefined;
	return { caller, callee, site };
}

// Module function declarations live in global slots their instantiation assigns once.
const discoveredGlobalSlotUses = new WeakMap<
	CoreProgram,
	{ readonly uses: CoreGlobalSlotUses; readonly context: CoreCompilationContext }
>();

/**
 * A module body's call through the only read of a slot that holds one module function,
 * when that function reads a cell the body assigns. Inlining moves the function, loops
 * included, so the body reads the cell as the value it stored.
 */
function movedModuleFunctionContext(
	program: CoreProgram,
	{
		uses,
		context,
	}: { readonly uses: CoreGlobalSlotUses; readonly context: CoreCompilationContext },
	caller: CoreFunctionStore,
	callee: CoreValueId,
	site: CoreInstructionId,
	target: CoreFunctionId,
): InlineCaptureContext | undefined {
	if (caller.kernel.valueDefinitionKind(callee) !== 1) return undefined;
	const load = coreInstructionId(caller.kernel.valueDefinitionOwner(callee));
	const slot = caller.instructionAttributes(load).index;
	if (
		caller.instructionOpcodeName(load) !== "loadGlobal" ||
		typeof slot !== "number" ||
		uses.reads.get(slot) !== 1
	)
		return undefined;
	const writes = uses.writes.get(slot);
	if (writes?.length !== 1) return undefined;
	const writer = program.function(writes[0]!.function);
	if (coreDirectCreatedFunction(writer, writes[0]!.value) !== target) return undefined;
	for (
		let use = caller.kernel.valueFirstUse(callee);
		use >= 0;
		use = caller.kernel.useNext(use)
	) {
		if (caller.kernel.useLive(use) === 0) continue;
		const instruction = coreInstructionId(caller.kernel.useInstruction(use));
		if (
			instruction !== site &&
			!(
				caller.instructionKind(instruction) === "operation" &&
				caller.instructionOpcodeName(instruction) === "throwIfTdz"
			)
		)
			return undefined;
	}
	// A closure created in the moved body would bind the caller's scope, not the callee's.
	const fn = program.function(target);
	if (coreCreatesFunctions(fn)) return undefined;
	const cells = coreEvaluatorGlobalWrites(program, context, caller);
	for (const instruction of fn.instructionIds()) {
		if (
			fn.instructionKind(instruction) !== "operation" ||
			fn.instructionOpcodeName(instruction) !== "loadGlobal"
		)
			continue;
		const index = fn.instructionAttributes(instruction).index;
		if (typeof index === "number" && (cells.get(index)?.stores.length ?? 0) > 0)
			return { caller, callee, site, moved: true };
	}
	return undefined;
}

function applicationCaptureContext(
	program: CoreProgram,
	caller: CoreFunctionStore,
	callee: CoreValueId,
	site: CoreInstructionId,
	target: CoreFunctionId,
): InlineCaptureContext | undefined {
	const cells = discoveredCapturedCellWrites.get(program);
	const once = discoveredSingleActivations.get(program);
	const slots = discoveredGlobalSlotUses.get(program);
	return (
		directCaptureContext(caller, callee, site, target) ??
		(cells === undefined
			? undefined
			: ancestorCaptureContext(program, cells, caller, callee, site, target)) ??
		(once === undefined
			? undefined
			: singleActivationCaptureContext(program, once, caller, callee, site, target)) ??
		(slots === undefined
			? undefined
			: movedModuleFunctionContext(program, slots, caller, callee, site, target))
	);
}

// Every candidate call site of a large caller asks for the same predecessor edges.
const blockPredecessors = new WeakMap<
	CoreFunctionStore,
	{
		readonly cfgVersion: number;
		readonly predecessors: ReadonlyMap<CoreBlockId, ReadonlyArray<CoreBlockId>>;
	}
>();

function blockPredecessorsOf(
	fn: CoreFunctionStore,
): ReadonlyMap<CoreBlockId, ReadonlyArray<CoreBlockId>> {
	// An open editor's edits move no version until it commits.
	const cfgVersion = fn.hasActiveEditor ? undefined : fn.version("cfg");
	const cached = blockPredecessors.get(fn);
	if (cfgVersion !== undefined && cached?.cfgVersion === cfgVersion)
		return cached.predecessors;
	const predecessors = new Map<CoreBlockId, Array<CoreBlockId>>();
	for (const block of fn.blockIds()) {
		const last = fn.kernel.blockLastInstruction(block);
		if (last < 0 || fn.instructionKind(coreInstructionId(last)) === "operation") continue;
		const terminator = coreInstructionId(last);
		const edgeStart = fn.kernel.terminatorEdgeStart(terminator);
		for (let edge = 0; edge < fn.kernel.terminatorEdgeCount(terminator); edge++) {
			const target = fn.kernel.terminatorEdgeBlock(edgeStart + edge);
			const incoming = predecessors.get(target) ?? [];
			incoming.push(block);
			predecessors.set(target, incoming);
		}
	}
	if (cfgVersion !== undefined) blockPredecessors.set(fn, { cfgVersion, predecessors });
	return predecessors;
}

function captureEnvironmentIsStable(
	fn: CoreFunctionStore,
	creation: CoreInstructionId,
	site: CoreInstructionId,
): boolean {
	const creationBlock = fn.instructionBlock(creation);
	const siteBlock = fn.instructionBlock(site);
	const predecessors = blockPredecessorsOf(fn);
	const canReachSite = new Set<CoreBlockId>([siteBlock]);
	const reverse = [siteBlock];
	while (reverse.length > 0 && canReachSite.size <= 64) {
		const block = reverse.pop()!;
		if (block === creationBlock) continue;
		for (const predecessor of predecessors.get(block) ?? []) {
			if (canReachSite.has(predecessor)) continue;
			canReachSite.add(predecessor);
			reverse.push(predecessor);
		}
	}
	if (!canReachSite.has(creationBlock) || canReachSite.size > 64) return false;

	const kernel = fn.kernel;
	let reachedSite = false;
	const pending = [creationBlock];
	const visited = new Set<CoreBlockId>();
	while (pending.length > 0) {
		const block = pending.pop()!;
		if (visited.has(block)) continue;
		visited.add(block);
		let afterCreation = block !== creationBlock;
		for (
			let instructionRow = fn.blockFirstInstruction(block);
			instructionRow >= 0;
			instructionRow = kernel.instructionNext(instructionRow as CoreInstructionId)
		) {
			const instruction = instructionRow as CoreInstructionId;
			if (kernel.instructionOpcode(instruction) < 0) continue;
			if (!afterCreation) {
				afterCreation = instruction === creation;
				continue;
			}
			if (instruction === site) {
				reachedSite = true;
				break;
			}
			if (CAPTURE_ENVIRONMENT_REBINDS.has(fn.instructionOpcodeName(instruction)))
				return false;
		}
		if (block === siteBlock) continue;
		const terminator = fn.blockTerminator(block);
		const edgeStart = fn.kernel.terminatorEdgeStart(terminator);
		for (let edge = 0; edge < fn.kernel.terminatorEdgeCount(terminator); edge++) {
			const target = fn.kernel.terminatorEdgeBlock(edgeStart + edge);
			if (canReachSite.has(target)) pending.push(target);
		}
	}
	return reachedSite;
}

function directCaptureContext(
	caller: CoreFunctionStore,
	callee: CoreValueId,
	site: CoreInstructionId,
	target: CoreFunctionId,
	stable: (creation: CoreInstructionId, site: CoreInstructionId) => boolean = (
		creation,
		site,
	) => captureEnvironmentIsStable(caller, creation, site),
): InlineCaptureContext | undefined {
	if (
		caller.kernel.valueDefinitionKind(callee) !== 1 ||
		caller.kernel.valueHandlerUseCount(callee) !== 0
	)
		return undefined;
	const creation = coreInstructionId(caller.kernel.valueDefinitionOwner(callee));
	if (
		caller.instructionOpcodeName(creation) !== "createFunction" ||
		caller.instructionAttributes(creation).functionIndex !== target
	)
		return undefined;
	let uses = 0;
	for (
		let use = caller.kernel.valueFirstUse(callee);
		use >= 0;
		use = caller.kernel.useNext(use)
	) {
		if (caller.kernel.useLive(use) === 0) continue;
		const instruction = coreInstructionId(caller.kernel.useInstruction(use));
		if (instruction === site) {
			if (++uses > 1) return undefined;
			continue;
		}
		if (
			caller.instructionKind(instruction) !== "operation" ||
			caller.instructionOpcodeName(instruction) !== "call" ||
			caller.instructionAttributes(instruction)[
				CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE
			] !== true
		) {
			if (
				caller.instructionKind(instruction) === "operation" &&
				caller.instructionOpcodeName(instruction) === "call" &&
				caller.kernel.useOperand(use) === 0 &&
				stable(creation, instruction)
			)
				continue;
			return undefined;
		}
		const descriptor = caller.registry.byId(caller.instructionOpcode(instruction));
		if (descriptor.callTransfer?.arguments.kind !== "positional") return undefined;
		const position = caller.kernel.useOperand(use);
		if (position < descriptor.callTransfer.arguments.firstOperand) return undefined;
	}
	if (uses !== 1 || !stable(creation, site)) return undefined;
	return { caller, callee, site, sameScopeChain: true };
}

function positionalArgumentCount(
	fn: CoreFunctionStore,
	call: CoreInstructionId,
): number | undefined {
	const transfer = fn.registry.byId(fn.instructionOpcode(call)).callTransfer;
	return transfer?.arguments.kind === "positional"
		? fn.kernel.instructionOperandCount(call) - transfer.arguments.firstOperand
		: undefined;
}

function inlineTarget(
	program: CoreProgram,
	caller: CoreFunctionStore,
	target: CoreFunctionId,
	invocation: "call" | "construct",
	captureContext?: InlineCaptureContext,
	synchronousCallback?: CoreSynchronousCallbackConsumer,
	// A site's positional argument count; reads of `arguments` resolve against it.
	argumentCount?: number,
	expansion: "call" | "array-iteration" = "call",
): InlineTarget | undefined {
	const fn = program.function(target);
	const platform = fn.metadata.canonicalPlatformSource;
	if (platform !== undefined) {
		const name = program.stringConstantText(fn.metadata.nameStringIndex);
		const contract = hostContracts().PLATFORM_SOURCE_EXPORTS.get(platform)?.get(name);
		// The installer-backed result identifies its receiver across internal branches.
		if (contract?.kind === "return" && contract.value.platformObject !== undefined)
			return undefined;
	}
	const callbackConsumer =
		synchronousCallback?.function === fn &&
		synchronousCallback.bodyVersion === fn.version("body");
	// A closure whose only use is this call moves its body here rather than copying it.
	const moved = captureContext?.moved === true;
	const derivedPlan =
		invocation === "construct" && fn.metadata.isDerivedConstructor
			? derivedConstructPlan(program, target)
			: undefined;
	// The copy leaves a spread rest's iteration out, as its plan describes.
	const restSpread = argumentCount === undefined ? undefined : derivedPlan?.restSpread;
	if (
		fn.isGenerator ||
		fn.isAsync ||
		(invocation === "call" && fn.metadata.isClassConstructor) ||
		(invocation === "construct" &&
			(!fn.metadata.hasPrototype ||
				(fn.metadata.isDerivedConstructor && derivedPlan === undefined))) ||
		fn.metadata.capturedCount !== 0
	)
		return undefined;
	const sites = fn.opcodeSites();
	const hasArgumentSnapshots = sites.hasAny([Op.loadArgument]);
	for (const instruction of sites.instructions(MAPPED_REST_FORWARDING_OPCODES))
		if (fn.instructionAttributes(instruction).mappedArguments === true) return undefined;
	const restProducers = sites.instructions([Op.createRestArgumentsState as CoreOpcodeId]);
	if (restProducers.length > 0) {
		// Linear forwarding creates and consumes a fresh state in one expansion.
		// A caller suspension cannot divide that lifetime when the callee cannot suspend.
		for (const instruction of fn.instructionIds())
			if (
				fn.instructionKind(instruction) === "operation" &&
				coreInstructionEffects(fn, instruction).maySuspend
			)
				return undefined;
	}
	const restArguments = inlineRestArguments(fn, argumentCount, restProducers);
	if (hasArgumentSnapshots && coreArgumentObservation(fn).kind === "general")
		return undefined;
	const functionParameters = new Set<CoreValueId>();
	for (let index = 0; index < fn.parameterCount; index++)
		functionParameters.add(fn.kernel.functionParameter(index));
	const entryParameterStart = fn.kernel.blockParameterStart(fn.entry);
	for (let index = 0; index < fn.kernel.blockParameterCount(fn.entry); index++)
		if (
			!functionParameters.has(fn.kernel.blockParameterValue(entryParameterStart + index))
		)
			return undefined;
	const scanFeatures = {
		callbackConsumer,
		moved,
		arrayIteration: expansion === "array-iteration",
		construct: invocation === "construct",
	};
	const blockLimit = clampCoreOptimizationLimit(
		coreOptimizationPolicy.inlineBodyBlockLimit(scanFeatures),
		INLINE_SCAN_BLOCK_LIMIT,
	);
	const instructionLimit = clampCoreOptimizationLimit(
		coreOptimizationPolicy.inlineBodyInstructionLimit(scanFeatures),
		INLINE_SCAN_INSTRUCTION_LIMIT,
	);
	const visited = new Set<CoreBlockId>();
	const active = new Set<CoreBlockId>();
	const ordered: Array<CoreBlockId> = [];
	const returns: Array<CoreValueId> = [];
	let linear = true;
	let loops = false;
	let hasHandler = false;
	let instructionCount = 0;
	let scopedEnvironments = false;
	const visit = (block: CoreBlockId): boolean => {
		if (active.has(block)) {
			linear = false;
			loops = true;
			return true;
		}
		if (visited.has(block)) return true;
		const handler = fn.kernel.blockHandlerBlock(block);
		// Handler regions stay with callback consumers: copied into a large caller, a
		// protected region cost the caller more than the call saved.
		if (visited.size >= blockLimit || (!callbackConsumer && handler !== undefined))
			return false;
		hasHandler ||= handler !== undefined;
		visited.add(block);
		active.add(block);
		const kernel = fn.kernel;
		for (
			let instructionRow = fn.blockFirstInstruction(block);
			instructionRow >= 0;
			instructionRow = kernel.instructionNext(instructionRow as CoreInstructionId)
		) {
			const instruction = instructionRow as CoreInstructionId;
			if (
				kernel.instructionOpcode(instruction) < 0 ||
				restSpread?.skipped.has(instruction) === true
			)
				continue;
			const opcode = fn.instructionOpcodeName(instruction);
			// Stores and deletes take the executing frame's mode, so they cannot move
			// across a mode boundary. User code the body calls cannot see that boundary:
			// a function's legacy `caller` and `arguments` are fixed null data or
			// %ThrowTypeError% accessors chosen by its own definition, CallSites expose
			// no function, receiver or mode, and stack traces and `captureStackTrace`
			// recover inlined frames from source positions.
			if (
				fn.metadata.strict !== caller.metadata.strict &&
				[
					"storeProperty",
					"storePropertyStatic",
					"storeSuperProperty",
					"storeGlobalProperty",
					"deleteProperty",
				].includes(opcode)
			)
				return false;
			if (opcode === "loadArgumentCount" || opcode === "loadStaticArgument") {
				const index = fn.instructionAttributes(instruction).index;
				// Past the passed arguments a static read needs a real arguments object.
				if (
					argumentCount === undefined ||
					(opcode === "loadStaticArgument" &&
						(typeof index !== "number" || index >= argumentCount))
				)
					return false;
			}
			if (
				++instructionCount > instructionLimit ||
				(INLINE_UNSUPPORTED_OPCODES.has(opcode) &&
					!restArguments.has(instruction) &&
					// A derived construct's copy replaces each super call by its plan and reads
					// the forwarded arguments from the site.
					!(
						opcode === "constructSuperForward" &&
						invocation === "construct" &&
						argumentCount !== undefined &&
						fn.metadata.isDerivedConstructor
					) &&
					!(
						(opcode === "callRestArguments" || opcode === "constructRestArguments") &&
						restArguments.has(
							coreInstructionId(
								fn.kernel.valueDefinitionOwner(
									fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 3),
								),
							),
						)
					)) ||
				(invocation !== "construct" && opcode === "loadNewTarget") ||
				(invocation === "construct" &&
					["createFunction", "envCopy", "envPop", "envPush"].includes(opcode)) ||
				// Creating a descendant closure also binds the callee's lexical environment,
				// and `with` references resolve through it too.
				(INLINE_ENVIRONMENT_OPCODES.has(opcode) && captureContext === undefined) ||
				(opcode === "loadThis" && !fn.metadata.strict)
			)
				return false;
			if (CAPTURE_ENVIRONMENT_REBINDS.has(opcode)) scopedEnvironments = true;
			const refinement = fn.instructionEffectRefinement(instruction);
			if (refinement !== undefined) {
				const fact = fn.fact(refinement.proof);
				// Primitive operations remain valid while the caller reproves their effects.
				if (
					fact.obligations.length !== 0 ||
					!(
						((opcode === "unary" ||
							opcode === "binary" ||
							opcode === "queryStaticData") &&
							fact.kind === CORE_PRIMITIVE_EFFECT_FACT) ||
						((opcode === "loadPropertyStatic" || opcode === "storePropertyStatic") &&
							fact.kind === CORE_RECORD_OWN_DATA_EFFECT_FACT) ||
						(fact.kind === CORE_KNOWN_BUILTIN_EFFECT_FACT &&
							coreKnownBuiltinInvocationEffects(fn, instruction) !== undefined) ||
						(fact.kind === CORE_BUILTIN_CALLBACK_EFFECT_FACT &&
							coreBuiltinCallbackInvocation(fn, instruction) !== undefined)
					)
				)
					return false;
			}
		}
		const terminator = fn.blockTerminator(block);
		if (handler !== undefined) {
			linear = false;
			if (!visit(handler)) return false;
		}
		const kind = fn.instructionKind(terminator);
		if (kind === "return")
			returns.push(fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)));
		// The cloned throw inherits the call site's handler, as the call's exception would.
		else if (kind === "throw") linear = false;
		else if (block === restSpread?.entry) {
			if (!visit(restSpread.exit)) return false;
		} else if (kind === "jump" || kind === "branch" || kind === "switch") {
			if (kind !== "jump") linear = false;
			const start = fn.kernel.terminatorEdgeStart(terminator);
			for (let index = 0; index < fn.kernel.terminatorEdgeCount(terminator); index++) {
				const edge = start + index;
				const next = fn.kernel.terminatorEdgeBlock(edge);
				if (
					fn.kernel.blockParameterCount(next) !==
						fn.kernel.terminatorEdgeArgumentCount(edge) ||
					!visit(next)
				)
					return false;
			}
		} else return false;
		active.delete(block);
		ordered.push(block);
		return true;
	};
	if (
		!visit(fn.entry) ||
		returns.length === 0 ||
		coreOptimizationPolicy.inlineBody({
			...scanFeatures,
			blocks: visited.size,
			instructions: instructionCount,
			hasLoops: loops,
			sameScopeChain: captureContext?.sameScopeChain === true,
			readsClosure: captureContext !== undefined && sites.hasAny([Op.loadCaptured]),
			hasHandler,
		}) !== true
	)
		return undefined;
	// A scope the copy pushes lands on the caller's environment chain. Returns pop it, but
	// a throw skips the pops, as the callee's frame drops its chain on any exit. A caller
	// handler that catches it must restore its try statement's environment; the frontend
	// emits that restore only where the try body edits the environment itself.
	if (
		scopedEnvironments &&
		(captureContext === undefined ||
			!handlerRestoresEnvironment(
				captureContext.caller,
				captureContext.caller.kernel.blockHandlerBlock(
					captureContext.caller.instructionBlock(captureContext.site),
				),
			))
	)
		return undefined;
	// The positional forwarding guard consumes one fresh state in the same block.
	// Other control flow retains the activation-based forwarding operation.
	if (restArguments.size > 0 && !linear) return undefined;
	if (
		invocation === "construct" &&
		returns.some((value) => constructorReturnMode(fn, value) === undefined)
	)
		return undefined;
	ordered.reverse();
	const blocks: Array<InlineTarget["blocks"][number]> = [];
	for (const [index, id] of ordered.entries()) {
		const parameters: Array<readonly [CoreValueId, CoreValueId]> = [];
		if (linear && index > 0) {
			const edge = fn.kernel.terminatorEdgeStart(fn.blockTerminator(ordered[index - 1]!));
			const start = fn.kernel.blockParameterStart(id);
			const argumentStart = fn.kernel.terminatorEdgeArgumentStart(edge);
			for (let offset = 0; offset < fn.kernel.blockParameterCount(id); offset++)
				parameters.push([
					fn.kernel.blockParameterValue(start + offset),
					fn.kernel.operandAt(argumentStart + offset),
				]);
		}
		blocks.push({
			id,
			instructions: [...fn.bodyInstructionIds(id)],
			parameters,
		});
	}
	const captureValues = new Map<CoreInstructionId, CoreValueId>();
	if (captureContext !== undefined) {
		for (const block of blocks)
			for (const instruction of block.instructions) {
				if (fn.instructionOpcodeName(instruction) !== "loadCaptured") continue;
				const attributes = fn.instructionAttributes(instruction);
				const value = immutableCaptureValue(
					program,
					captureContext,
					attributes.functionIndex,
					attributes.index,
				);
				if (value !== undefined) captureValues.set(instruction, value);
			}
	}
	return {
		captureValues,
		restArguments,
		restExpansionCost: [...restArguments.values()].reduce(
			(cost, start) => cost + 8 + 2 * Math.max(0, argumentCount! - start),
			0,
		),
		argumentSnapshots: hasArgumentSnapshots || restArguments.size > 0,
		...(argumentCount === undefined ? {} : { argumentCount }),
		construction: invocation === "construct",
		function: fn,
		linear,
		loops,
		returnValue: returns[0]!,
		returnValues: returns,
		blocks,
		instructions: blocks.flatMap((block) => block.instructions),
	};
}

type ConstructorReturnMode = "receiver" | "returned" | "dynamic";

function constructorReturnMode(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): ConstructorReturnMode | undefined {
	if (seen.has(value)) return undefined;
	seen.add(value);
	switch (fn.valueRepresentation(value)) {
		case "f64":
		case "i32":
		case "boolean":
		case "string":
		case "string-span":
			return "receiver";
		case "projected-elements":
		case "dense-elements":
		case "scalarized-object":
			return "returned";
		case "boxed":
			break;
	}
	if (fn.kernel.valueDefinitionKind(value) !== 1) return "dynamic";
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (fn.instructionKind(definition) !== "operation") return "dynamic";
	const opcode = fn.instructionOpcodeName(definition);
	if (opcode === "move") {
		const input = materializeInstructionOperands(fn, definition)[0];
		return input === undefined ? undefined : constructorReturnMode(fn, input, seen);
	}
	if (opcode === "loadThis") return "receiver";
	if (opcode === "loadNewTarget") return "returned";
	if (
		[
			"createUndefined",
			"createNull",
			"createBoolean",
			"createF64",
			"createNumber",
			"createString",
			"createBigint",
			"createPrivateName",
			"createPrivateNames",
			"binary",
			"unary",
			"typeofCompare",
			"isEmpty",
		].includes(opcode)
	)
		return "receiver";
	if (
		[
			"createFunction",
			"createArray",
			"createObject",
			"createObjectShaped",
			"createModuleNamespace",
			"createTemplateObject",
			"instantiateLiteralTemplate",
		].includes(opcode)
	)
		return "returned";
	return "dynamic";
}

/**
 * How a guarded inline of a derived class constructor runs its super call. The copy
 * has no receiver before `superSite`, which constructs the parent's copy for the
 * derived new.target and binds its result as `this`. A super call elsewhere, or a
 * failed check on the parent, means the class's [[Prototype]] changed since its
 * definition. When nothing before any super call has an effect, the copy then takes
 * the generic construct of the derived class, which reruns nothing observable.
 * Otherwise `genericSites` constructs the actual parent at that super call and runs
 * the rest of the body on its result, so the code before it runs exactly once.
 */
interface DerivedConstructPlan {
	readonly superSite: CoreInstructionId;
	readonly superTarget: CoreFunctionId;
	readonly otherSuperSites: ReadonlySet<CoreInstructionId>;
	/** Blocks the copy keeps: those after another super site are unreachable in it. */
	readonly blocks: ReadonlySet<CoreBlockId>;
	/** The code after the super call in order, when it runs as one path to a return. */
	readonly afterInstructions?: ReadonlyArray<CoreInstructionId>;
	/** The value that path returns. */
	readonly afterReturn?: CoreValueId;
	/** Each super call's continuation, when code before the super calls has effects. */
	readonly genericSites?: ReadonlyMap<CoreInstructionId, DerivedSuperContinuation>;
	/** Whether code before the super call could reshape prototype chains. */
	readonly prefixDisturbs: boolean;
	readonly restSpread?: DerivedRestSpread;
}

interface DerivedSuperContinuation {
	readonly instructions: ReadonlyArray<CoreInstructionId>;
	readonly returnValue: CoreValueId;
}

const SUPER_CONSTRUCT_OPCODES: ReadonlySet<string> = new Set([
	"constructSuper",
	"constructSuperForward",
	"constructSuperSpread",
	"constructSuperExplicit",
]);

// Super calls whose arguments a construct site supplies: listed, or the derived
// constructor's own, which a default constructor forwards without iterating them.
const DERIVED_INLINE_SUPER_OPCODES: ReadonlySet<string> = new Set([
	"constructSuper",
	"constructSuperForward",
]);

/**
 * What the call graph proved about a derived constructor's values when candidates were
 * discovered: super-call parents that are always one base constructor, and values that
 * are always closures of one function, whose [[GetPrototypeOf]] runs no code. Value ids
 * stay bound to their definitions while the function store lives, so the proofs hold
 * through edits to the rest of the body, and the plan is rebuilt from the current body.
 */
interface DerivedConstructProofs {
	readonly function: CoreFunctionStore;
	readonly parents: ReadonlyMap<CoreValueId, CoreFunctionId>;
	readonly closures: ReadonlySet<CoreValueId>;
}

// Each discovery resets this.
const discoveredDerivedConstructs = new WeakMap<
	CoreProgram,
	Map<CoreFunctionId, DerivedConstructProofs>
>();

function discoverDerivedConstructProofs(
	program: CoreProgram,
	summaries: CoreProgramSummaries,
	target: CoreFunctionId,
): void {
	let proofs = discoveredDerivedConstructs.get(program);
	if (proofs === undefined) {
		proofs = new Map();
		discoveredDerivedConstructs.set(program, proofs);
	}
	const fn = program.function(target);
	if (proofs.get(target)?.function === fn) return;
	const parents = new Map<CoreValueId, CoreFunctionId>();
	const closures = new Set<CoreValueId>();
	const loadPrototype = program.registry.get("loadPrototype")?.id;
	const opcodes = [
		...DERIVED_INLINE_SUPER_OPCODES,
		"constructSuperSpread",
		"loadPrototype",
	].flatMap((name) => program.registry.get(name)?.id ?? []);
	for (const opcode of opcodes) {
		for (const instruction of fn.opcodeSites().instructions([opcode])) {
			const value = materializeInstructionOperands(fn, instruction)[0];
			if (value === undefined) continue;
			const single = coreCalleeTargetsSingleFunction(
				summaries.targets.targets(target, value),
			);
			if (single === undefined) continue;
			if (opcode === loadPrototype) {
				closures.add(value);
				continue;
			}
			const metadata = program.function(single).metadata;
			if (metadata.hasPrototype && !metadata.isDerivedConstructor)
				parents.set(value, single);
		}
	}
	proofs.set(target, { function: fn, parents, closures });
}

/**
 * A derived return keeps `this` for `undefined`, so only an undefined or object
 * completion stays exact without the TypeError of another primitive.
 */
function derivedReturnKeepsReceiver(fn: CoreFunctionStore, value: CoreValueId): boolean {
	const mode = constructorReturnMode(fn, value);
	if (mode === "returned") return true;
	if (mode !== "receiver") return false;
	let root = value;
	for (;;) {
		if (fn.kernel.valueDefinitionKind(root) !== 1) return false;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(root));
		const opcode = fn.instructionOpcodeName(definition);
		if (opcode === "createUndefined" || opcode === "loadThis") return true;
		if (opcode !== "move") return false;
		root = materializeInstructionOperands(fn, definition)[0]!;
	}
}

/**
 * `super(...rest)` over a rest parameter that nothing else reads copies the rest through
 * the array iterator into a fresh list. While that protocol is intact, the list holds
 * the construct site's arguments from the rest's start, so a derived construct's copy
 * skips the loop behind the protocol's guard and passes those arguments on.
 */
interface DerivedRestSpread {
	readonly list: CoreValueId;
	readonly startIndex: number;
	/** The rest, the list and the iterator, which the copy leaves out. */
	readonly skipped: ReadonlySet<CoreInstructionId>;
	/** The block that enters the loop, which the copy sends to the loop's exit. */
	readonly entry: CoreBlockId;
	readonly exit: CoreBlockId;
	readonly loop: ReadonlySet<CoreBlockId>;
}

function derivedRestSpread(fn: CoreFunctionStore): DerivedRestSpread | undefined {
	const usesOf = (value: CoreValueId) => {
		if (fn.kernel.valueHandlerUseCount(value) !== 0) return undefined;
		const found: Array<{ instruction: CoreInstructionId; position: number }> = [];
		for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use))
			if (fn.kernel.useLive(use) !== 0)
				found.push({
					instruction: coreInstructionId(fn.kernel.useInstruction(use)),
					position: fn.kernel.useOperand(use),
				});
		return found;
	};
	const only = (
		value: CoreValueId,
		instruction: CoreInstructionId,
		position?: number,
	) => {
		const found = usesOf(value);
		return (
			found?.length === 1 &&
			found[0]!.instruction === instruction &&
			(position === undefined || found[0]!.position === position)
		);
	};
	const resultOf = (instruction: CoreInstructionId, index = 0) =>
		fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction) + index);
	const constant = (value: CoreValueId | undefined, expected: number) => {
		if (value === undefined || fn.kernel.valueDefinitionKind(value) !== 1) return false;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcodeName(definition);
		return (
			(opcode === "createNumber" || opcode === "createF64") &&
			fn.instructionAttributes(definition).value === expected
		);
	};
	const rests = [...fn.instructionIds()].filter(
		(instruction) =>
			fn.instructionKind(instruction) === "operation" &&
			fn.instructionOpcodeName(instruction) === "createRestArguments",
	);
	if (rests.length !== 1) return undefined;
	const rest = rests[0]!;
	const startIndex = fn.instructionAttributes(rest).startIndex;
	if (typeof startIndex !== "number") return undefined;
	const restUses = usesOf(resultOf(rest));
	const initialize = restUses?.[0]?.instruction;
	if (
		restUses?.length !== 1 ||
		restUses[0]!.position !== 0 ||
		initialize === undefined ||
		fn.instructionOpcodeName(initialize) !== "getIterator" ||
		fn.kernel.instructionResultCount(initialize) !== 2
	)
		return undefined;
	const stepUses = usesOf(resultOf(initialize, 1));
	const step = stepUses?.[0]?.instruction;
	if (
		step === undefined ||
		!only(resultOf(initialize, 1), step, 1) ||
		!only(resultOf(initialize), step, 0) ||
		fn.instructionOpcodeName(step) !== "iteratorStep" ||
		fn.kernel.instructionResultCount(step) !== 2
	)
		return undefined;
	const header = fn.instructionBlock(step);
	const entry = fn.instructionBlock(initialize);
	if (
		header === entry ||
		[...fn.bodyInstructionIds(header)][0] !== step ||
		fn.kernel.blockParameterCount(header) !== 1
	)
		return undefined;
	const index = fn.kernel.blockParameterValue(fn.kernel.blockParameterStart(header));
	const test = coreTerminatorInput(fn, fn.blockTerminator(header));
	const enter = coreTerminatorInput(fn, fn.blockTerminator(entry));
	if (
		test.kind !== "branch" ||
		test.condition !== resultOf(step, 1) ||
		!only(resultOf(step, 1), fn.blockTerminator(header)) ||
		test.consequent.arguments.length !== 0 ||
		test.alternate.arguments.length !== 0 ||
		fn.kernel.blockParameterCount(test.consequent.block) !== 0 ||
		enter.kind !== "jump" ||
		enter.edge.block !== header ||
		!constant(enter.edge.arguments[0], 0)
	)
		return undefined;
	const body = test.alternate.block;
	const [store, increment] = [...fn.bodyInstructionIds(body)];
	const advance = coreTerminatorInput(fn, fn.blockTerminator(body));
	if (
		store === undefined ||
		increment === undefined ||
		[...fn.bodyInstructionIds(body)].length !== 2 ||
		fn.instructionOpcodeName(store) !== "defineProperty" ||
		fn.instructionAttributes(store).enumerable !== true ||
		fn.instructionOpcodeName(increment) !== "binary" ||
		fn.instructionAttributes(increment).operator !== "+" ||
		advance.kind !== "jump" ||
		advance.edge.block !== header ||
		advance.edge.arguments[0] !== resultOf(increment) ||
		!only(resultOf(increment), fn.blockTerminator(body)) ||
		!only(resultOf(step), store, 2)
	)
		return undefined;
	const [list, key] = materializeInstructionOperands(fn, store);
	const [counted, one] = materializeInstructionOperands(fn, increment);
	const indexUses = usesOf(index);
	if (
		list === undefined ||
		key !== index ||
		counted !== index ||
		!constant(one, 1) ||
		indexUses?.length !== 2 ||
		!indexUses.some((use) => use.instruction === store && use.position === 1) ||
		!indexUses.some((use) => use.instruction === increment && use.position === 0) ||
		fn.kernel.valueDefinitionKind(list) !== 1
	)
		return undefined;
	const allocation = coreInstructionId(fn.kernel.valueDefinitionOwner(list));
	const listUses = usesOf(list);
	if (
		fn.instructionOpcodeName(allocation) !== "createArray" ||
		fn.instructionAttributes(allocation).length !== 0 ||
		listUses === undefined ||
		listUses.some(
			(use) =>
				!(use.instruction === store && use.position === 0) &&
				!(
					fn.instructionOpcodeName(use.instruction) === "constructSuperSpread" &&
					use.position === 1
				),
		)
	)
		return undefined;
	return {
		list,
		startIndex,
		skipped: new Set([rest, allocation, initialize]),
		entry,
		exit: test.consequent.block,
		loop: new Set([header, body]),
	};
}

function derivedConstructPlan(
	program: CoreProgram,
	target: CoreFunctionId,
): DerivedConstructPlan | undefined {
	const fn = program.function(target);
	const proofs = discoveredDerivedConstructs.get(program)?.get(target);
	if (proofs?.function !== fn) return undefined;
	const restSpread = derivedRestSpread(fn);
	const superTargetOf = (site: CoreInstructionId): CoreFunctionId | undefined => {
		const [parent, list] = materializeInstructionOperands(fn, site);
		return DERIVED_INLINE_SUPER_OPCODES.has(fn.instructionOpcodeName(site)) ||
			(restSpread !== undefined && list === restSpread.list)
			? proofs.parents.get(parent!)
			: undefined;
	};
	// Code that only reads the heritage and class bindings, a class's [[Prototype]] and
	// their identity may rerun in the generic construct of the derived class when the
	// parent changed. Other code before the super call must run exactly once.
	const pure = (instruction: CoreInstructionId): boolean => {
		const opcode = fn.instructionOpcodeName(instruction);
		if (
			INLINE_CODELESS_OPCODES.has(opcode) ||
			opcode === "loadGlobal" ||
			opcode === "move"
		)
			return true;
		if (opcode === "binary") {
			const operator = fn.instructionAttributes(instruction).operator;
			return operator === "===" || operator === "!==";
		}
		return (
			opcode === "loadPrototype" &&
			proofs.closures.has(materializeInstructionOperands(fn, instruction)[0]!)
		);
	};
	const successors = (block: CoreBlockId): Array<CoreBlockId> | undefined => {
		const terminator = fn.blockTerminator(block);
		const kind = fn.instructionKind(terminator);
		if (kind !== "jump" && kind !== "branch") return undefined;
		const start = fn.kernel.terminatorEdgeStart(terminator);
		return Array.from({ length: fn.kernel.terminatorEdgeCount(terminator) }, (_, index) =>
			fn.kernel.terminatorEdgeBlock(start + index),
		);
	};
	// The code after a super call, when it runs as one path to a return that keeps the
	// receiver for an undefined completion.
	const continuation = (
		site: CoreInstructionId,
	): DerivedSuperContinuation | undefined => {
		const instructions: Array<CoreInstructionId> = [];
		const chain = new Set<CoreBlockId>();
		let block = fn.instructionBlock(site);
		let reached = false;
		for (;;) {
			for (const instruction of fn.bodyInstructionIds(block)) {
				if (!reached) {
					reached = instruction === site;
					continue;
				}
				if (SUPER_CONSTRUCT_OPCODES.has(fn.instructionOpcodeName(instruction)))
					return undefined;
				instructions.push(instruction);
			}
			const terminator = fn.blockTerminator(block);
			const kind = fn.instructionKind(terminator);
			if (kind === "return") {
				const returnValue = fn.kernel.operandAt(
					fn.kernel.instructionOperandStart(terminator),
				);
				return derivedReturnKeepsReceiver(fn, returnValue)
					? { instructions: Object.freeze(instructions), returnValue }
					: undefined;
			}
			if (kind !== "jump") return undefined;
			const next = successors(block)![0]!;
			if (chain.has(next) || fn.kernel.blockParameterCount(next) !== 0) return undefined;
			chain.add(next);
			block = next;
		}
	};
	const compute = (): DerivedConstructPlan | undefined => {
		if (!fn.metadata.isDerivedConstructor || !fn.metadata.strict) return undefined;
		let superSite: CoreInstructionId | undefined;
		let superTarget: CoreFunctionId | undefined;
		const otherSuperSites = new Set<CoreInstructionId>();
		const blocks = new Set<CoreBlockId>();
		const before = new Set<CoreBlockId>();
		const active = new Set<CoreBlockId>();
		let prefixEffects = false;
		let prefixDisturbs = false;
		const visitBefore = (block: CoreBlockId): boolean => {
			if (active.has(block) || restSpread?.loop.has(block) === true) return false;
			if (before.has(block)) return true;
			before.add(block);
			blocks.add(block);
			active.add(block);
			for (const instruction of fn.bodyInstructionIds(block)) {
				if (restSpread?.skipped.has(instruction) === true) continue;
				const opcode = fn.instructionOpcodeName(instruction);
				if (SUPER_CONSTRUCT_OPCODES.has(opcode)) {
					const parent = superTargetOf(instruction);
					if (parent !== undefined && superSite === undefined) {
						superSite = instruction;
						superTarget = parent;
					} else otherSuperSites.add(instruction);
					active.delete(block);
					return true;
				}
				if (pure(instruction)) continue;
				// `this` is unbound until super() returns, which the copy has no value for.
				// The copy has no list of the site's arguments for a rest it keeps.
				if (
					opcode === "loadThis" ||
					opcode === "setThis" ||
					opcode === "createRestArguments"
				)
					return false;
				prefixEffects = true;
				if (disturbsPrototypeChains(fn, instruction)) prefixDisturbs = true;
			}
			// The cloned throw inherits the call site's handler, as the construct's would.
			if (fn.instructionKind(fn.blockTerminator(block)) === "throw") {
				active.delete(block);
				return true;
			}
			const next = block === restSpread?.entry ? [restSpread.exit] : successors(block);
			if (next === undefined || !next.every(visitBefore)) return false;
			active.delete(block);
			return true;
		};
		// The copy checks the iteration protocol on entry, which code with effects before
		// the spread could change.
		if (
			!visitBefore(fn.entry) ||
			superSite === undefined ||
			(prefixEffects && restSpread !== undefined)
		)
			return undefined;
		let genericSites: Map<CoreInstructionId, DerivedSuperContinuation> | undefined;
		if (prefixEffects) {
			genericSites = new Map();
			for (const other of [superSite, ...otherSuperSites]) {
				const path = continuation(other);
				if (path === undefined) return undefined;
				genericSites.set(other, path);
			}
		}
		// Everything after the super call runs with `this` bound exactly once.
		const site = superSite;
		const after = new Set<CoreBlockId>();
		const visitAfter = (block: CoreBlockId, from?: CoreInstructionId): boolean => {
			if (from === undefined) {
				if (after.has(block)) return true;
				if (before.has(block)) return false;
				after.add(block);
				blocks.add(block);
			}
			let reached = from === undefined;
			for (const instruction of fn.bodyInstructionIds(block)) {
				if (!reached) {
					reached = instruction === from;
					continue;
				}
				if (SUPER_CONSTRUCT_OPCODES.has(fn.instructionOpcodeName(instruction)))
					return false;
			}
			const terminator = fn.blockTerminator(block);
			const kind = fn.instructionKind(terminator);
			if (kind === "throw") return true;
			if (kind === "return")
				return derivedReturnKeepsReceiver(
					fn,
					fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)),
				);
			const next = successors(block);
			return next !== undefined && next.every((successor) => visitAfter(successor));
		};
		if (!visitAfter(fn.instructionBlock(site), site)) return undefined;
		const afterInstructions: Array<CoreInstructionId> = [];
		const chain = new Set<CoreBlockId>();
		let block = fn.instructionBlock(site);
		let reached = false;
		let linearAfter = false;
		for (;;) {
			for (const instruction of fn.bodyInstructionIds(block)) {
				if (reached) afterInstructions.push(instruction);
				else reached = instruction === site;
			}
			const terminator = fn.blockTerminator(block);
			const kind = fn.instructionKind(terminator);
			if (kind !== "jump") {
				linearAfter = kind === "return" && chain.size === after.size;
				break;
			}
			const next = successors(block)![0]!;
			if (
				chain.has(next) ||
				!after.has(next) ||
				fn.kernel.blockParameterCount(next) !== 0
			)
				break;
			chain.add(next);
			block = next;
		}
		return {
			superSite: site,
			superTarget: superTarget!,
			otherSuperSites,
			blocks,
			prefixDisturbs,
			...(restSpread === undefined ? {} : { restSpread }),
			...(genericSites === undefined ? {} : { genericSites }),
			...(linearAfter
				? {
						afterInstructions: Object.freeze(afterInstructions),
						afterReturn: fn.kernel.operandAt(
							fn.kernel.instructionOperandStart(fn.blockTerminator(block)),
						),
					}
				: {}),
		};
	};
	return compute();
}

interface ScalarConstructorLayout {
	readonly keyStringIndices: ReadonlyArray<number>;
	readonly initialValues: ReadonlyArray<CoreValueId>;
	readonly primitiveParameterIndices: ReadonlyArray<number>;
	readonly returnsReceiver: boolean;
	readonly stores: ReadonlySet<CoreInstructionId>;
}

const SCALAR_CONSTRUCTOR_VALUE_OPCODES = new Set([
	"move",
	"createUndefined",
	"createNull",
	"createBoolean",
	"createF64",
	"createNumber",
	"createString",
	"createBigint",
	"binary",
	"unary",
	"typeofCompare",
	"isEmpty",
]);

function scalarConstructorValueProducer(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	available: ReadonlySet<CoreValueId>,
): boolean {
	const opcode = fn.instructionOpcodeName(instruction);
	if (!SCALAR_CONSTRUCTOR_VALUE_OPCODES.has(opcode)) return false;
	if (
		materializeInstructionOperands(fn, instruction).some((value) => !available.has(value))
	)
		return false;
	return true;
}

function locallyPrimitiveValue(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): boolean {
	if (
		["f64", "i32", "boolean", "string", "string-span"].includes(
			fn.valueRepresentation(value),
		)
	)
		return true;
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return false;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcodeName(definition);
	if (
		[
			"createUndefined",
			"createNull",
			"createBoolean",
			"createF64",
			"createNumber",
			"createString",
			"createBigint",
			"binary",
			"unary",
			"typeofCompare",
			"isEmpty",
		].includes(opcode)
	)
		return true;
	if (opcode !== "move" || fn.kernel.instructionOperandCount(definition) !== 1)
		return false;
	return locallyPrimitiveValue(
		fn,
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition)),
		seen,
	);
}

function constructorKeyIsNamed(program: CoreProgram, stringIndex: number): boolean {
	const units = program.stringConstants[stringIndex];
	if (units === undefined || units.length === 0) return units !== undefined;
	const name = String.fromCodePoint(...units);
	if (name === "__proto__") return false;
	if (name === "0") return false;
	if (name.length > 1 && name.charCodeAt(0) === 0x30) return true;
	let index = 0;
	for (const unit of units) {
		if (unit < 0x30 || unit > 0x39) return true;
		index = index * 10 + unit - 0x30;
		if (index > 0xffff_ffff) return true;
	}
	return index === 0xffff_ffff;
}

function scalarConstructorLayout(
	program: CoreProgram,
	inline: InlineTarget,
): ScalarConstructorLayout | undefined {
	const returnMode = constructorReturnMode(inline.function, inline.returnValue);
	if (
		!inline.construction ||
		!inline.linear ||
		(returnMode !== "receiver" && returnMode !== "returned")
	)
		return undefined;
	const parameters = new Set<CoreValueId>();
	const valueParameters = new Map<CoreValueId, ReadonlySet<number>>();
	for (let index = 0; index < inline.function.parameterCount; index++) {
		const parameter = inline.function.kernel.functionParameter(index);
		parameters.add(parameter);
		valueParameters.set(parameter, new Set([index]));
	}
	const availableValues = new Set(parameters);
	const primitiveParameterIndices = new Set<number>();
	const receivers = new Set<CoreValueId>();
	const keys: Array<number> = [];
	const values: Array<CoreValueId> = [];
	const stores = new Set<CoreInstructionId>();
	let receiverStoresComplete = false;
	for (const instruction of inline.instructions) {
		const opcode = inline.function.instructionOpcodeName(instruction);
		const outputs = materializeInstructionResults(inline.function, instruction);
		if (opcode === "loadThis") {
			if (outputs.length !== 1 || receiverStoresComplete) return undefined;
			receivers.add(outputs[0]!);
			continue;
		}
		const operands = materializeInstructionOperands(inline.function, instruction);
		if (scalarConstructorValueProducer(inline.function, instruction, availableValues)) {
			const dependencies = new Set<number>();
			for (const operand of operands)
				for (const parameter of valueParameters.get(operand) ?? [])
					dependencies.add(parameter);
			if (
				(opcode === "binary" || opcode === "unary") &&
				inline.function.instructionEffectRefinement(instruction) === undefined
			)
				for (const parameter of dependencies) primitiveParameterIndices.add(parameter);
			for (const output of outputs) {
				availableValues.add(output);
				valueParameters.set(output, dependencies);
			}
			continue;
		}
		if (opcode !== "storePropertyStatic") {
			if (returnMode !== "returned" || operands.some((value) => receivers.has(value)))
				return undefined;
			receiverStoresComplete = true;
			continue;
		}
		const stringIndex = inline.function.instructionAttributes(instruction).stringIndex;
		if (
			receiverStoresComplete ||
			operands.length !== 2 ||
			!receivers.has(operands[0]!) ||
			!availableValues.has(operands[1]!) ||
			typeof stringIndex !== "number" ||
			!constructorKeyIsNamed(program, stringIndex) ||
			keys.includes(stringIndex)
		)
			return undefined;
		keys.push(stringIndex);
		values.push(operands[1]!);
		stores.add(instruction);
	}
	if (keys.length === 0 || keys.length > 8) return undefined;
	return {
		keyStringIndices: Object.freeze(keys),
		initialValues: Object.freeze(values),
		primitiveParameterIndices: Object.freeze([...primitiveParameterIndices]),
		returnsReceiver: returnMode === "receiver",
		stores,
	};
}

interface ConstructorMethodConsumer {
	readonly lookup: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly keyStringIndex: number;
	readonly target: CoreFunctionId;
	readonly inline: InlineTarget;
	/** Code that could reshape the prototype chain runs between the construct and the
	 * lookup, so the guard must hold again before the lookup. */
	readonly disturbed: boolean;
}

interface ConstructorConsumerPlan {
	readonly prefix: ReadonlyArray<CoreInstructionId>;
	readonly suffix: ReadonlyArray<CoreInstructionId>;
	readonly liveOut: ReadonlyArray<CoreValueId>;
	readonly method?: ConstructorMethodConsumer;
}

function valueUsesAreExactly(
	fn: CoreFunctionStore,
	value: CoreValueId,
	expected: ReadonlyArray<readonly [CoreInstructionId, number]>,
): boolean {
	if (fn.kernel.valueHandlerUseCount(value) !== 0) return false;
	const actual: Array<readonly [CoreInstructionId, number]> = [];
	for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use)) {
		if (fn.kernel.useLive(use) === 0) continue;
		actual.push([
			coreInstructionId(fn.kernel.useInstruction(use)),
			fn.kernel.useOperand(use),
		]);
	}
	return (
		actual.length === expected.length &&
		expected.every(([instruction, operand]) =>
			actual.some(
				([actualInstruction, actualOperand]) =>
					actualInstruction === instruction && actualOperand === operand,
			),
		)
	);
}

/** The most instructions a prototype method may have to be inlined into the fast path
 * of a guarded construct whose receiver it consumes. */
const CONSTRUCTOR_METHOD_CONSUMER_INSTRUCTION_LIMIT = 32;

/** The most caller instructions a guarded construct clones into its fast path. */
const CONSTRUCTOR_CONSUMER_PREFIX_LIMIT = 12;

function ownKeyRead(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	receiver: CoreValueId,
	ownKeys: ReadonlyArray<number>,
): boolean {
	const stringIndex = fn.instructionAttributes(instruction).stringIndex;
	const operands = materializeInstructionOperands(fn, instruction);
	return (
		fn.instructionOpcodeName(instruction) === "loadPropertyStatic" &&
		operands.length === 1 &&
		operands[0] === receiver &&
		typeof stringIndex === "number" &&
		ownKeys.includes(stringIndex)
	);
}

/**
 * The caller values a cloned consumer prefix hands to the join: those used after it.
 * The join parameter replaces every use of such a value, so one the prefix uses as
 * well keeps the consumers out of the fast path. A handler argument counts as a use
 * after the prefix: a value only reaches the exception edge of a block its definition
 * strictly dominates, such as a later block of the same `try`, and the join dominates
 * every such block.
 */
function consumerPrefixLiveOut(
	fn: CoreFunctionStore,
	prefix: ReadonlyArray<CoreInstructionId>,
): Array<CoreValueId> | undefined {
	const prefixSet = new Set(prefix);
	const liveOut: Array<CoreValueId> = [];
	for (const instruction of prefix) {
		for (const output of materializeInstructionResults(fn, instruction)) {
			let internal = false;
			let external = fn.kernel.valueHandlerUseCount(output) !== 0;
			for (
				let use = fn.kernel.valueFirstUse(output);
				use >= 0;
				use = fn.kernel.useNext(use)
			) {
				if (fn.kernel.useLive(use) === 0) continue;
				if (prefixSet.has(coreInstructionId(fn.kernel.useInstruction(use))))
					internal = true;
				else external = true;
			}
			if (external && internal) return undefined;
			if (external) liveOut.push(output);
		}
	}
	return liveOut;
}

/**
 * `new C(...).method()` where the guard proves `method` on the class prototype and the
 * receiver's own keys exclude it. With `scalarReads`, the method may only read the
 * receiver's keys and compute values from them, so the receiver needs no object.
 *
 * Reads of the receiver's own keys and code that never receives the receiver may come
 * between the construct and the call; the fast path clones them in order. Such code
 * cannot change the confined receiver, but it may reshape the prototype chain, which
 * only `recheckable` callers accept, by checking the guard again before the lookup.
 *
 * The fast path calls the method as a closure created in the caller's scope. The guard
 * proves that the method on the prototype resolves each scope it captures as the
 * constructor does, and the constructor's inline proved the caller resolves the
 * constructor's scopes, so the method may capture only scopes the constructor uses.
 */
function constructorMethodConsumer(
	program: CoreProgram,
	fn: CoreFunctionStore,
	constructor: CoreFunctionStore,
	tail: ReadonlyArray<CoreInstructionId>,
	callResult: CoreValueId,
	ownKeys: ReadonlyArray<number>,
	instanceMethodHints: CoreInstanceMethodHints,
	scalarReads: boolean,
	recheckable: boolean,
): ConstructorConsumerPlan | undefined {
	const reads: Array<CoreInstructionId> = [];
	let disturbed = false;
	let lookupIndex = -1;
	for (const [index, instruction] of tail.entries()) {
		if (index >= CONSTRUCTOR_CONSUMER_PREFIX_LIMIT) return undefined;
		if (!materializeInstructionOperands(fn, instruction).includes(callResult)) {
			if (disturbsPrototypeChains(fn, instruction)) disturbed = true;
			continue;
		}
		if (ownKeyRead(fn, instruction, callResult, ownKeys)) {
			reads.push(instruction);
			continue;
		}
		lookupIndex = index;
		break;
	}
	if (lookupIndex < 0 || (disturbed && !recheckable)) return undefined;
	const lookup = tail[lookupIndex]!;
	if (fn.instructionOpcodeName(lookup) !== "loadPropertyStatic") return undefined;
	const lookupInputs = materializeInstructionOperands(fn, lookup);
	const lookupOutputs = materializeInstructionResults(fn, lookup);
	const keyStringIndex = fn.instructionAttributes(lookup).stringIndex;
	if (
		lookupInputs.length !== 1 ||
		lookupInputs[0] !== callResult ||
		lookupOutputs.length !== 1 ||
		typeof keyStringIndex !== "number" ||
		ownKeys.includes(keyStringIndex)
	)
		return undefined;
	const methodValue = lookupOutputs[0]!;
	let callIndex = -1;
	for (let index = lookupIndex + 1; index < tail.length; index++) {
		if (index >= CONSTRUCTOR_CONSUMER_PREFIX_LIMIT) return undefined;
		const instruction = tail[index]!;
		const operands = materializeInstructionOperands(fn, instruction);
		if (operands.includes(methodValue)) {
			callIndex = index;
			break;
		}
		if (!operands.includes(callResult)) continue;
		if (!ownKeyRead(fn, instruction, callResult, ownKeys)) return undefined;
		reads.push(instruction);
	}
	if (callIndex < 0) return undefined;
	const call = tail[callIndex]!;
	if (fn.instructionOpcodeName(call) !== "call") return undefined;
	const descriptor = fn.registry.byId(fn.instructionOpcode(call));
	const callInputs = materializeInstructionOperands(fn, call);
	if (
		descriptor.callTransfer?.invocation !== "call" ||
		descriptor.callTransfer.result !== "call-completion" ||
		descriptor.callTransfer.arguments.kind !== "positional" ||
		callInputs[descriptor.callTransfer.calleeOperand] !== methodValue ||
		descriptor.callTransfer.receiverOperand === undefined ||
		callInputs[descriptor.callTransfer.receiverOperand] !== callResult ||
		descriptor.callTransfer.arguments.firstOperand !== callInputs.length
	)
		return undefined;
	const callOutputs = materializeInstructionResults(fn, call);
	if (callOutputs.length !== 1) return undefined;
	const targets = coreInstanceMethodTargets(
		fn,
		methodValue,
		callResult,
		instanceMethodHints,
	);
	if (targets?.length !== 1) return undefined;
	const target = targets[0]!;
	const method = program.function(target);
	const owners = coreCaptureOwners(method);
	const constructorOwners = coreCaptureOwners(constructor);
	// A closure the copy creates would resolve scopes the method itself never reads.
	if (
		(owners.size > 0 && coreCreatesFunctions(method)) ||
		[...owners].some((owner) => !constructorOwners.has(owner))
	)
		return undefined;
	const inline = inlineTarget(
		program,
		fn,
		target,
		"call",
		owners.size === 0
			? undefined
			: { caller: fn, callee: methodValue, site: call, sameScopeChain: true },
	);
	if (
		inline === undefined ||
		!inline.linear ||
		inline.function.parameterCount !== 0 ||
		!canBridgeInlineResult(
			inline.function.valueRepresentation(inline.returnValue),
			fn.valueRepresentation(callOutputs[0]!),
		) ||
		(scalarReads
			? !methodOnlyReadsKeys(inline, ownKeys)
			: inline.instructions.length > CONSTRUCTOR_METHOD_CONSUMER_INSTRUCTION_LIMIT ||
				!methodConfinesReceiver(inline, ownKeys))
	)
		return undefined;
	if (
		!valueUsesAreExactly(fn, callResult, [
			...reads.map((read) => [read, 0] as const),
			[lookup, 0],
			[call, descriptor.callTransfer.receiverOperand],
		]) ||
		!valueUsesAreExactly(fn, methodValue, [[call, descriptor.callTransfer.calleeOperand]])
	)
		return undefined;
	const prefix = tail.slice(0, callIndex + 1);
	const liveOut = consumerPrefixLiveOut(fn, prefix);
	if (liveOut === undefined) return undefined;
	// The call's result always reaches the join, even when nothing uses it.
	const joined = [
		callOutputs[0]!,
		...liveOut.filter((value) => value !== callOutputs[0]),
	];
	if (joined.length > 4) return undefined;
	return {
		prefix: Object.freeze(prefix),
		suffix: Object.freeze(tail.slice(callIndex + 1)),
		liveOut: Object.freeze(joined),
		method: { lookup, call, keyStringIndex, target, inline, disturbed },
	};
}

/** The method uses its receiver only to read and assign the receiver's own keys, so
 * scalar replacement can still remove it once the method is inlined. */
function methodConfinesReceiver(
	inline: InlineTarget,
	keys: ReadonlyArray<number>,
): boolean {
	const fn = inline.function;
	for (const instruction of inline.instructions) {
		if (fn.instructionOpcodeName(instruction) !== "loadThis") continue;
		for (const receiver of materializeInstructionResults(fn, instruction)) {
			if (
				fn.kernel.valueHandlerUseCount(receiver) !== 0 ||
				inline.returnValues.includes(receiver)
			)
				return false;
			for (
				let use = fn.kernel.valueFirstUse(receiver);
				use >= 0;
				use = fn.kernel.useNext(use)
			) {
				if (fn.kernel.useLive(use) === 0) continue;
				const user = coreInstructionId(fn.kernel.useInstruction(use));
				const opcode = fn.instructionOpcodeName(user);
				const stringIndex = fn.instructionAttributes(user).stringIndex;
				if (
					fn.kernel.useOperand(use) !== 0 ||
					(opcode !== "loadPropertyStatic" && opcode !== "storePropertyStatic") ||
					typeof stringIndex !== "number" ||
					!keys.includes(stringIndex)
				)
					return false;
			}
		}
	}
	return true;
}

function methodOnlyReadsKeys(inline: InlineTarget, keys: ReadonlyArray<number>): boolean {
	const receiverValues = new Set<CoreValueId>();
	const availableValues = new Set<CoreValueId>();
	for (const instruction of inline.instructions) {
		const opcode = inline.function.instructionOpcodeName(instruction);
		const inputs = materializeInstructionOperands(inline.function, instruction);
		const outputs = materializeInstructionResults(inline.function, instruction);
		if (opcode === "loadThis") {
			if (inputs.length !== 0 || outputs.length !== 1) return false;
			receiverValues.add(outputs[0]!);
			continue;
		}
		if (opcode === "loadPropertyStatic") {
			const fieldStringIndex =
				inline.function.instructionAttributes(instruction).stringIndex;
			if (
				inputs.length !== 1 ||
				!receiverValues.has(inputs[0]!) ||
				outputs.length !== 1 ||
				typeof fieldStringIndex !== "number" ||
				!keys.includes(fieldStringIndex)
			)
				return false;
			availableValues.add(outputs[0]!);
			continue;
		}
		if (!scalarConstructorValueProducer(inline.function, instruction, availableValues))
			return false;
		for (const output of outputs) availableValues.add(output);
	}
	return availableValues.has(inline.returnValue);
}

function constructorFieldConsumerPlan(
	fn: CoreFunctionStore,
	tail: ReadonlyArray<CoreInstructionId>,
	callResult: CoreValueId,
	originalTerminator: CoreInstructionId,
	keyStringIndices: ReadonlyArray<number>,
): ConstructorConsumerPlan | undefined {
	const aliases = new Set<CoreValueId>([callResult]);
	let lastUse = -1;
	for (const [index, instruction] of tail.entries()) {
		const opcode = fn.instructionOpcodeName(instruction);
		const operands = materializeInstructionOperands(fn, instruction);
		for (const [position, operand] of operands.entries()) {
			if (!aliases.has(operand)) continue;
			const stringIndex = fn.instructionAttributes(instruction).stringIndex;
			if (
				!((opcode === "move" || opcode === "throwIfTdz") && position === 0) &&
				!(
					opcode === "loadPropertyStatic" &&
					position === 0 &&
					typeof stringIndex === "number" &&
					keyStringIndices.includes(stringIndex)
				)
			)
				return undefined;
			lastUse = index;
		}
		if (
			(opcode === "move" || opcode === "throwIfTdz") &&
			operands.length > 0 &&
			aliases.has(operands[0]!)
		) {
			for (const output of materializeInstructionResults(fn, instruction))
				aliases.add(output);
		}
	}
	if (lastUse < 0 || lastUse >= 12) return undefined;
	const prefix = tail.slice(0, lastUse + 1);
	const prefixSet = new Set(prefix);
	const terminatorOperands = materializeInstructionOperands(fn, originalTerminator);
	if (terminatorOperands.some((value) => aliases.has(value))) return undefined;
	for (const alias of aliases) {
		if (fn.kernel.valueHandlerUseCount(alias) !== 0) return undefined;
		for (
			let use = fn.kernel.valueFirstUse(alias);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (fn.kernel.useLive(use) === 0) continue;
			const instruction = coreInstructionId(fn.kernel.useInstruction(use));
			if (!prefixSet.has(instruction)) return undefined;
		}
	}
	const liveOut: Array<CoreValueId> = [];
	for (const instruction of prefix) {
		for (const output of materializeInstructionResults(fn, instruction)) {
			let internal = false;
			let external = fn.kernel.valueHandlerUseCount(output) !== 0;
			for (
				let use = fn.kernel.valueFirstUse(output);
				use >= 0;
				use = fn.kernel.useNext(use)
			) {
				if (fn.kernel.useLive(use) === 0) continue;
				const user = coreInstructionId(fn.kernel.useInstruction(use));
				if (prefixSet.has(user)) internal = true;
				else external = true;
			}
			if (external && internal) return undefined;
			if (external) liveOut.push(output);
		}
	}
	if (liveOut.length === 0 || liveOut.length > 4) return undefined;
	return {
		prefix: Object.freeze(prefix),
		suffix: Object.freeze(tail.slice(lastUse + 1)),
		liveOut: Object.freeze(liveOut),
	};
}

/**
 * Consumers of a guarded construct's receiver that its field path clones into the fast
 * path: reads of its own keys, or a prototype method call. The guard proves the method
 * only while the receiver's own keys are known and nothing reshaped the chain since the
 * last check, which a class constructor can renew before the lookup: a recheck reads
 * the receiver's chain through the class's non-writable `prototype`.
 */
function constructorFieldConsumers(
	program: CoreProgram,
	fn: CoreFunctionStore,
	inline: InlineTarget,
	receiverStores: ConstructorReceiverStores | undefined,
	fieldKeys: ReadonlyArray<number>,
	tail: ReadonlyArray<CoreInstructionId>,
	callResult: CoreValueId,
	originalTerminator: CoreInstructionId,
	instanceMethodHints: CoreInstanceMethodHints,
): ConstructorConsumerPlan | undefined {
	const methodProvable =
		receiverStores?.confined === true &&
		(!receiverStores.disturbedAtEnd || inline.function.metadata.isClassConstructor) &&
		constructorReturnMode(inline.function, inline.returnValue) === "receiver";
	return (
		(methodProvable
			? constructorMethodConsumer(
					program,
					fn,
					inline.function,
					tail,
					callResult,
					fieldKeys,
					instanceMethodHints,
					false,
					inline.function.metadata.isClassConstructor,
				)
			: undefined) ??
		constructorFieldConsumerPlan(fn, tail, callResult, originalTerminator, fieldKeys)
	);
}

/**
 * Consumers of a derived construct's receiver that its field path clones into the fast
 * path. The layout guard looks a consumed prototype method up from the derived
 * prototype, so it proves one inherited from the parent's prototype as well.
 */
function derivedConstructorConsumers(
	program: CoreProgram,
	fn: CoreFunctionStore,
	inline: InlineTarget,
	parts: DerivedConstructParts,
	stores: DerivedReceiverStores,
	tail: ReadonlyArray<CoreInstructionId>,
	callResult: CoreValueId,
	originalTerminator: CoreInstructionId,
	instanceMethodHints: CoreInstanceMethodHints,
): ConstructorConsumerPlan | undefined {
	const returned = stores.derived.deferred?.returnValue ?? parts.plan.afterReturn;
	const methodProvable =
		stores.derived.confined &&
		returned !== undefined &&
		constructorReturnMode(inline.function, returned) === "receiver";
	return (
		(methodProvable
			? constructorMethodConsumer(
					program,
					fn,
					inline.function,
					tail,
					callResult,
					stores.fieldKeys,
					instanceMethodHints,
					false,
					true,
				)
			: undefined) ??
		constructorFieldConsumerPlan(
			fn,
			tail,
			callResult,
			originalTerminator,
			stores.fieldKeys,
		)
	);
}

function constructorConsumerPlan(
	program: CoreProgram,
	fn: CoreFunctionStore,
	constructor: CoreFunctionStore,
	tail: ReadonlyArray<CoreInstructionId>,
	callResult: CoreValueId,
	originalTerminator: CoreInstructionId,
	layout: ScalarConstructorLayout,
	instanceMethodHints: CoreInstanceMethodHints,
): ConstructorConsumerPlan | undefined {
	return (
		(layout.returnsReceiver
			? constructorMethodConsumer(
					program,
					fn,
					constructor,
					tail,
					callResult,
					layout.keyStringIndices,
					instanceMethodHints,
					true,
					false,
				)
			: undefined) ??
		constructorFieldConsumerPlan(
			fn,
			tail,
			callResult,
			originalTerminator,
			layout.keyStringIndices,
		)
	);
}

/**
 * The keys of the public fields an inlined class constructor defines on its receiver,
 * including the stores it may run as definitions. Reads of them that follow a guarded
 * construct are cloned into its fast path, where the fresh receiver and its
 * definitions are in view of scalar replacement.
 */
function constructorFieldKeys(
	program: CoreProgram,
	inline: InlineTarget,
): ReadonlyArray<number> | undefined {
	const fn = inline.function;
	const receivers = new Set<CoreValueId>();
	const keys: Array<number> = [];
	for (const instruction of inline.instructions) {
		const opcode = fn.instructionOpcodeName(instruction);
		if (opcode === "loadThis") {
			for (const output of materializeInstructionResults(fn, instruction))
				receivers.add(output);
			continue;
		}
		if (opcode !== "defineProperty") continue;
		const [object, key] = materializeInstructionOperands(fn, instruction);
		if (
			object === undefined ||
			key === undefined ||
			!receivers.has(object) ||
			fn.kernel.valueDefinitionKind(key) !== 1
		)
			continue;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(key));
		const stringIndex = fn.instructionAttributes(definition).stringIndex;
		if (
			fn.instructionOpcodeName(definition) === "createString" &&
			typeof stringIndex === "number"
		)
			keys.push(stringIndex);
	}
	const stores = constructorReceiverStores(program, inline);
	for (const key of stores?.deferred?.keys ??
		[...(stores?.stores.values() ?? [])].map((store) => store.stringIndex))
		if (!keys.includes(key)) keys.push(key);
	return keys.length === 0 ? undefined : keys;
}

interface ConstructorReceiverStore {
	readonly stringIndex: number;
	/** Code that could reshape the prototype chain ran since the previous layout guard. */
	readonly recheck: boolean;
}

interface ConstructorReceiverStores {
	readonly stores: ReadonlyMap<CoreInstructionId, ConstructorReceiverStore>;
	/** The stores that stay [[Set]] on a key the receiver already defined. */
	readonly ownStores: ReadonlySet<CoreInstructionId>;
	/**
	 * The receiver reaches nothing but its definitions, these stores and reads of their
	 * keys, so its own keys when the constructor returns are exactly those.
	 */
	readonly confined: boolean;
	/** Code that could reshape the prototype chain ran after the last layout guard. */
	readonly disturbedAtEnd: boolean;
	readonly deferred?: DeferredReceiverStores;
}

/**
 * How a branching constructor's converted stores run: each one only records its value,
 * and its one returning block defines them all in `keys` order. Every path to that block
 * stores the same keys in the same order, so a real run gives its receiver that order
 * too, and the confined receiver cannot observe that its definitions come later. A
 * block entered with recorded values takes them as parameters after its own, in its
 * `entryKeys` order, so each key has one definition that dominates every read.
 */
interface DeferredReceiverStores {
	readonly returnValue: CoreValueId;
	/** Own keys defined before any recorded stores, including class fields. */
	readonly definedKeys: ReadonlySet<number>;
	readonly keys: ReadonlyArray<number>;
	/** Every key a store records on some path, which a path that throws may add. */
	readonly guardKeys: ReadonlyArray<number>;
	readonly entryKeys: ReadonlyMap<CoreBlockId, ReadonlyArray<number>>;
	/** The representation a recorded value takes across blocks. */
	readonly representations: ReadonlyMap<number, CoreRepresentation>;
	/** Reads of a recorded key, which take the recorded value. */
	readonly reads: ReadonlySet<CoreInstructionId>;
}

function disturbsPrototypeChains(fn: CoreFunctionStore, instruction: CoreInstructionId) {
	const effects = coreInstructionEffects(fn, instruction);
	return (
		effects.callsUserCode ||
		effects.maySuspend ||
		effects.writes.some(
			(domain) =>
				domain === "object-property" ||
				domain === "array-element" ||
				domain === "global-property" ||
				domain === "host",
		)
	);
}

/**
 * The `this.key = value` stores of a linear class constructor that may run as own
 * data definitions under `guardBaseConstructorLayout`. A [[Set]] on a receiver
 * without an own `key` creates the same default data property as a definition
 * unless the prototype chain has an accessor or a non-writable `key`, or is exotic,
 * which is what the guard excludes. The receiver must still be fresh at each store:
 * a store follows only definitions, earlier converted stores and reads of their keys,
 * since any other use could hand the receiver to code that redefines it. A store
 * after code that could reshape the chain checks the guard again, which reads the
 * receiver's own chain only through a class's non-writable `prototype`; a plain
 * constructor function's `prototype` may have been replaced by then.
 *
 * A store to a key the receiver already defined, such as a field the constructor body
 * assigns, stays a [[Set]]. It writes an own writable data property, which runs no
 * code and leaves the receiver fresh, since nothing could have redefined the property
 * while the receiver stayed confined.
 */
function constructorReceiverStores(
	program: CoreProgram,
	inline: InlineTarget,
): ConstructorReceiverStores | undefined {
	if (!inline.construction) return undefined;
	if (!inline.linear) return branchingReceiverStores(program, inline);
	const segments = constructorReceiverSegmentStores(
		program,
		[{ function: inline.function, instructions: inline.instructions }],
		inline.function.metadata.isClassConstructor,
	);
	return segments === undefined
		? undefined
		: { ...segments, stores: segments.stores[0]!, ownStores: segments.ownStores[0]! };
}

/**
 * `constructorReceiverStores` for a base constructor whose body branches and joins
 * again before its one return, under `DeferredReceiverStores`.
 */
function branchingReceiverStores(
	program: CoreProgram,
	inline: InlineTarget,
): ConstructorReceiverStores | undefined {
	const fn = inline.function;
	if (
		inline.loops ||
		inline.returnValues.length !== 1 ||
		inline.restArguments.size > 0 ||
		fn.metadata.isDerivedConstructor
	)
		return undefined;
	return deferredReceiverStores(program, fn, inline.blocks, {
		block: fn.entry,
		position: 0,
		receivers: [],
		disturbed: false,
		definedKeys: new Set(),
	});
}

/**
 * The receiver stores of the blocks reachable from `start`, recorded under
 * `DeferredReceiverStores`. Deferring needs the receiver confined on every path. A
 * first store of a key after code that could reshape the chain checks the guard again;
 * a store to a recorded key only replaces the value of an own writable data property,
 * which runs no code. The receiver already defines `definedKeys` when `start` runs:
 * reads of them stay loads, and a store to one keeps the generic path.
 */
function deferredReceiverStores(
	program: CoreProgram,
	fn: CoreFunctionStore,
	blocks: InlineTarget["blocks"],
	start: {
		readonly block: CoreBlockId;
		readonly position: number;
		readonly receivers: ReadonlyArray<CoreValueId>;
		readonly disturbed: boolean;
		readonly definedKeys: ReadonlySet<number>;
	},
): ConstructorReceiverStores | undefined {
	const exits = new Map<
		CoreBlockId,
		{ readonly keys: ReadonlyArray<number>; readonly disturbed: boolean }
	>();
	const entryKeys = new Map<CoreBlockId, ReadonlyArray<number>>();
	const incoming = new Map<CoreBlockId, Array<CoreBlockId>>();
	const stores = new Map<CoreInstructionId, ConstructorReceiverStore>();
	const reads = new Set<CoreInstructionId>();
	const storedRepresentations = new Map<number, Set<CoreRepresentation>>();
	const loadRepresentations = new Map<number, Set<CoreRepresentation>>();
	const receivers = new Set<CoreValueId>(start.receivers);
	const definedKeys = new Set(start.definedKeys);
	const guardKeys: Array<number> = [];
	let returned:
		| {
				readonly block: CoreBlockId;
				readonly value: CoreValueId;
				readonly disturbed: boolean;
		  }
		| undefined;
	let started = false;
	let initializerBlock = start.block;
	// Blocks come in reverse postorder, so every predecessor of a block precedes it.
	for (const { id: block, instructions } of blocks) {
		started ||= block === start.block;
		const predecessors = incoming.get(block) ?? [];
		if (!started || (block !== start.block && predecessors.length === 0)) continue;
		if (fn.kernel.blockHandlerBlock(block) !== undefined) return undefined;
		let keys: Array<number> = [];
		let disturbed = start.disturbed;
		if (block !== start.block) {
			keys = [...exits.get(predecessors[0]!)!.keys];
			disturbed = false;
			for (const predecessor of predecessors) {
				const exit = exits.get(predecessor)!;
				if (
					exit.keys.length !== keys.length ||
					exit.keys.some((key, index) => key !== keys[index])
				)
					return undefined;
				disturbed ||= exit.disturbed;
			}
		}
		entryKeys.set(block, Object.freeze([...keys]));
		for (const instruction of block === start.block
			? instructions.slice(start.position)
			: instructions) {
			const opcode = fn.instructionOpcodeName(instruction);
			if (opcode === "loadThis") {
				for (const output of materializeInstructionResults(fn, instruction)) {
					if (fn.valueRepresentation(output) !== "boxed") return undefined;
					receivers.add(output);
				}
				continue;
			}
			const operands = materializeInstructionOperands(fn, instruction);
			if (operands.some((value) => receivers.has(value))) {
				const [object, key, value] = operands;
				// A field initializer defines its key before the body's first store, on
				// every path, so it stays a definition that dominates the rest.
				if (
					opcode === "defineProperty" &&
					block === initializerBlock &&
					keys.length === 0 &&
					receivers.has(object!) &&
					key !== undefined &&
					value !== undefined &&
					!receivers.has(value) &&
					fn.kernel.valueDefinitionKind(key) === 1
				) {
					const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(key));
					const keyIndex = fn.instructionAttributes(definition).stringIndex;
					if (
						fn.instructionOpcodeName(definition) === "createString" &&
						typeof keyIndex === "number" &&
						fn.instructionAttributes(instruction).privateArrayStore === undefined
					) {
						definedKeys.add(keyIndex);
						continue;
					}
				}
				const stringIndex = fn.instructionAttributes(instruction).stringIndex;
				if (typeof stringIndex !== "number" || !receivers.has(operands[0]!))
					return undefined;
				if (
					opcode === "storePropertyStatic" &&
					operands.length === 2 &&
					!receivers.has(operands[1]!) &&
					!definedKeys.has(stringIndex)
				) {
					const recheck = disturbed && !keys.includes(stringIndex);
					if (!keys.includes(stringIndex)) {
						if (
							(disturbed && !fn.metadata.isClassConstructor) ||
							!constructorKeyIsNamed(program, stringIndex)
						)
							return undefined;
						keys.push(stringIndex);
						if (!guardKeys.includes(stringIndex)) guardKeys.push(stringIndex);
						if (guardKeys.length + definedKeys.size > 8) return undefined;
						disturbed = false;
					}
					stores.set(instruction, { stringIndex, recheck });
					const stored = storedRepresentations.get(stringIndex) ?? new Set();
					stored.add(fn.valueRepresentation(operands[1]!));
					storedRepresentations.set(stringIndex, stored);
					continue;
				}
				if (opcode === "loadPropertyStatic" && operands.length === 1) {
					if (definedKeys.has(stringIndex)) continue;
					if (!keys.includes(stringIndex)) return undefined;
					const outputs = materializeInstructionResults(fn, instruction);
					if (outputs.length !== 1) return undefined;
					reads.add(instruction);
					const loaded = loadRepresentations.get(stringIndex) ?? new Set();
					loaded.add(fn.valueRepresentation(outputs[0]!));
					loadRepresentations.set(stringIndex, loaded);
					continue;
				}
				return undefined;
			}
			if (disturbsPrototypeChains(fn, instruction)) disturbed = true;
		}
		const terminator = fn.blockTerminator(block);
		const kind = fn.instructionKind(terminator);
		if (kind === "return") {
			const value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator));
			if (
				returned !== undefined ||
				(receivers.has(value) && constructorReturnMode(fn, value) !== "receiver")
			)
				return undefined;
			returned = { block, value, disturbed };
		} else if (kind === "jump" || kind === "branch" || kind === "switch") {
			const edgeStart = fn.kernel.terminatorEdgeStart(terminator);
			for (let index = 0; index < fn.kernel.terminatorEdgeCount(terminator); index++) {
				const edge = edgeStart + index;
				const argumentStart = fn.kernel.terminatorEdgeArgumentStart(edge);
				for (
					let offset = 0;
					offset < fn.kernel.terminatorEdgeArgumentCount(edge);
					offset++
				)
					if (receivers.has(fn.kernel.operandAt(argumentStart + offset)))
						return undefined;
				const next = fn.kernel.terminatorEdgeBlock(edge);
				if (kind === "jump" && block === initializerBlock) initializerBlock = next;
				const list = incoming.get(next) ?? [];
				if (!list.includes(block)) list.push(block);
				incoming.set(next, list);
			}
			if (
				kind !== "jump" &&
				receivers.has(fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)))
			)
				return undefined;
		} else if (
			kind !== "throw" ||
			receivers.has(fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)))
		)
			return undefined;
		exits.set(block, { keys, disturbed });
	}
	if (returned === undefined || stores.size === 0) return undefined;
	const keys = exits.get(returned.block)!.keys;
	const representations = new Map<number, CoreRepresentation>();
	for (const key of guardKeys) {
		const stored = [...(storedRepresentations.get(key) ?? [])];
		const merged: CoreRepresentation =
			stored.length === 1
				? stored[0]!
				: stored.every(
							(representation) => representation === "i32" || representation === "f64",
					  )
					? "f64"
					: "boxed";
		if (
			[...(loadRepresentations.get(key) ?? [])].some(
				(loaded) =>
					!canBridgeInlineResult(merged, loaded) ||
					stored.some((representation) => !canBridgeInlineResult(representation, loaded)),
			)
		)
			return undefined;
		representations.set(key, merged);
	}
	return {
		stores,
		ownStores: new Set(),
		confined: true,
		disturbedAtEnd: returned.disturbed,
		deferred: {
			returnValue: returned.value,
			definedKeys,
			keys: Object.freeze([...keys]),
			guardKeys: Object.freeze(guardKeys),
			entryKeys,
			representations,
			reads,
		},
	};
}

/** Code that runs on one receiver in order, such as a parent constructor's and then the
 * rest of a derived one. */
interface ConstructorReceiverSegment {
	readonly function: CoreFunctionStore;
	readonly instructions: ReadonlyArray<CoreInstructionId>;
	/** Values that hold the receiver from the segment's start. */
	readonly receivers?: ReadonlyArray<CoreValueId>;
}

interface ConstructorReceiverSegmentStores {
	readonly stores: ReadonlyArray<
		ReadonlyMap<CoreInstructionId, ConstructorReceiverStore>
	>;
	readonly ownStores: ReadonlyArray<ReadonlySet<CoreInstructionId>>;
	readonly confined: boolean;
	readonly disturbedAtEnd: boolean;
}

/**
 * `constructorReceiverStores` over consecutive segments that share one receiver. A
 * recheck reads the chain through `classConstructor`, the guarded callee's kind.
 */
function constructorReceiverSegmentStores(
	program: CoreProgram,
	segments: ReadonlyArray<ConstructorReceiverSegment>,
	classConstructor: boolean,
	// Whether code between the guard and the first segment could reshape the chain.
	disturbedAtStart = false,
): ConstructorReceiverSegmentStores | undefined {
	const ownKeys = new Set<number>();
	const segmentStores = segments.map(
		() => new Map<CoreInstructionId, ConstructorReceiverStore>(),
	);
	const segmentOwnStores = segments.map(() => new Set<CoreInstructionId>());
	let storeCount = 0;
	let disturbed = disturbedAtStart;
	let confined = true;
	for (const [index, segment] of segments.entries()) {
		const fn = segment.function;
		const receivers = new Set<CoreValueId>(segment.receivers);
		const stores = segmentStores[index]!;
		const ownStores = segmentOwnStores[index]!;
		for (const instruction of segment.instructions) {
			const opcode = fn.instructionOpcodeName(instruction);
			const operands = materializeInstructionOperands(fn, instruction);
			if (opcode === "loadThis") {
				for (const output of materializeInstructionResults(fn, instruction)) {
					// The materializing continuation rebinds exactly the receiver's own value.
					if (fn.valueRepresentation(output) !== "boxed") return undefined;
					receivers.add(output);
				}
				continue;
			}
			const stringIndex = fn.instructionAttributes(instruction).stringIndex;
			if (operands.some((value) => receivers.has(value))) {
				if (
					opcode === "storePropertyStatic" &&
					operands.length === 2 &&
					receivers.has(operands[0]!) &&
					!receivers.has(operands[1]!) &&
					typeof stringIndex === "number"
				) {
					if (ownKeys.has(stringIndex)) {
						ownStores.add(instruction);
						continue;
					}
					if (
						constructorKeyIsNamed(program, stringIndex) &&
						storeCount < 8 &&
						(!disturbed || classConstructor)
					) {
						stores.set(instruction, { stringIndex, recheck: disturbed });
						storeCount++;
						ownKeys.add(stringIndex);
						disturbed = false;
						continue;
					}
				}
				if (
					opcode === "loadPropertyStatic" &&
					operands.length === 1 &&
					typeof stringIndex === "number" &&
					ownKeys.has(stringIndex)
				)
					continue;
				const [object, key, value] = operands;
				if (
					opcode === "defineProperty" &&
					object !== undefined &&
					receivers.has(object) &&
					value !== undefined &&
					!receivers.has(value) &&
					key !== undefined &&
					fn.kernel.valueDefinitionKind(key) === 1
				) {
					const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(key));
					const keyIndex = fn.instructionAttributes(definition).stringIndex;
					if (
						fn.instructionOpcodeName(definition) === "createString" &&
						typeof keyIndex === "number"
					) {
						ownKeys.add(keyIndex);
						continue;
					}
				}
				confined = false;
				break;
			}
			if (disturbsPrototypeChains(fn, instruction)) disturbed = true;
		}
		if (!confined) break;
	}
	return storeCount === 0
		? undefined
		: {
				stores: segmentStores,
				ownStores: segmentOwnStores,
				confined,
				disturbedAtEnd: disturbed,
			};
}

interface DerivedConstructParts {
	readonly plan: DerivedConstructPlan;
	/** The parent's copy, which runs where the derived constructor calls super(). */
	readonly parent: InlineTarget;
	/**
	 * The scopes the parent captures, which the copy checks the parent's closure for
	 * before it runs the parent's copy in the caller's scope chain.
	 */
	readonly parentOwners: ReadonlyArray<number>;
}

function derivedConstructParts(
	program: CoreProgram,
	caller: CoreFunctionStore,
	inline: InlineTarget,
	site: CoreInstructionId,
): DerivedConstructParts | undefined {
	if (!inline.construction || !inline.function.metadata.isDerivedConstructor)
		return undefined;
	const plan = derivedConstructPlan(program, inline.function.id);
	if (plan === undefined) return undefined;
	// A parent declared in a function reads and writes that function's bindings. Its copy
	// resolves them through the caller's scope chain, which reaches the same scopes only
	// when the parent's closure was created in them; the super call checks that.
	const parentFunction = program.function(plan.superTarget);
	const parentOwners = [...coreCaptureOwners(parentFunction)].sort(
		(left, right) => left - right,
	);
	let captureContext: InlineCaptureContext | undefined;
	if (parentOwners.length > 0) {
		const cells = discoveredCapturedCellWrites.get(program);
		const callerOwners = coreCaptureOwners(caller);
		const descriptor = caller.registry.byId(caller.instructionOpcode(site));
		const callee =
			descriptor.callTransfer === undefined
				? undefined
				: materializeInstructionOperands(caller, site)[
						descriptor.callTransfer.calleeOperand
					];
		// A closure created in the copy would bind the caller's scope, not the parent's.
		if (
			cells === undefined ||
			callee === undefined ||
			coreCreatesFunctions(parentFunction) ||
			parentOwners.some((owner) =>
				owner === caller.id
					? caller.metadata.capturedCount === 0 || cells.rebinding.has(caller.id)
					: owner < 0 || !callerOwners.has(owner),
			)
		)
			return undefined;
		captureContext = { caller, callee, site };
	}
	const parent = inlineTarget(
		program,
		caller,
		plan.superTarget,
		"construct",
		captureContext,
		undefined,
		inline.function.instructionOpcodeName(plan.superSite) === "constructSuperForward"
			? inline.argumentCount
			: plan.restSpread !== undefined && inline.argumentCount !== undefined
				? Math.max(0, inline.argumentCount - plan.restSpread.startIndex)
				: positionalArgumentCount(inline.function, plan.superSite),
	);
	// A branching parent's stores are recorded and defined at its one return, as for a
	// branching base constructor; one with a loop, several returns or rest arguments stays
	// generic.
	return parent !== undefined &&
		(parent.linear ||
			(!parent.loops &&
				parent.returnValues.length === 1 &&
				parent.restArguments.size === 0))
		? { plan, parent, parentOwners }
		: undefined;
}

interface DerivedReceiverStores {
	readonly parent: ConstructorReceiverStores;
	readonly derived: ConstructorReceiverStores;
	/** The converted stores' keys in the order the two bodies run them. */
	readonly layoutKeys: ReadonlyArray<number>;
	/** Every own key the receiver has when the derived constructor returns. */
	readonly fieldKeys: ReadonlyArray<number>;
}

/**
 * The stores a derived construct's copy runs as definitions under one layout guard on
 * the derived class: its receiver's chain starts at the derived prototype and covers the
 * parent's keys too. A failed recheck resumes on a materialized receiver: in the parent's
 * copy through the rest of both bodies, which run as one path, and in the derived body
 * only from its returning block, where that resumption ends.
 */
function derivedReceiverStores(
	program: CoreProgram,
	inline: InlineTarget,
	parts: DerivedConstructParts,
): DerivedReceiverStores | undefined {
	const { plan, parent } = parts;
	if (constructorReturnMode(parent.function, parent.returnValue) !== "receiver")
		return undefined;
	const bound = materializeInstructionResults(inline.function, plan.superSite);
	// A branching parent defines its recorded keys in its own returning block, after the
	// super call's block, so a derived body that runs as one path after it records its
	// stores too, as a graph of one block that continues from there.
	if (plan.afterInstructions === undefined || !parent.linear)
		return branchingDerivedReceiverStores(program, inline, parts, bound);
	const segments: ReadonlyArray<ConstructorReceiverSegment> = [
		{ function: parent.function, instructions: parent.instructions },
		{ function: inline.function, instructions: plan.afterInstructions, receivers: bound },
	];
	const stores = constructorReceiverSegmentStores(
		program,
		segments,
		true,
		plan.prefixDisturbs,
	);
	if (
		stores === undefined ||
		[...stores.stores[1]!].some(
			([instruction, store]) =>
				store.recheck &&
				inline.function.instructionKind(
					inline.function.blockTerminator(inline.function.instructionBlock(instruction)),
				) !== "return",
		)
	)
		return undefined;
	const layoutKeys = stores.stores.flatMap((segment) =>
		[...segment.values()].map((store) => store.stringIndex),
	);
	const fieldKeys: Array<number> = [];
	for (const segment of segments) {
		const fn = segment.function;
		const receivers = new Set(segment.receivers);
		for (const instruction of segment.instructions) {
			const opcode = fn.instructionOpcodeName(instruction);
			if (opcode === "loadThis") {
				for (const output of materializeInstructionResults(fn, instruction))
					receivers.add(output);
				continue;
			}
			if (opcode !== "defineProperty") continue;
			const [object, key] = materializeInstructionOperands(fn, instruction);
			if (
				object === undefined ||
				key === undefined ||
				!receivers.has(object) ||
				fn.kernel.valueDefinitionKind(key) !== 1
			)
				continue;
			const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(key));
			const stringIndex = fn.instructionAttributes(definition).stringIndex;
			if (
				fn.instructionOpcodeName(definition) === "createString" &&
				typeof stringIndex === "number"
			)
				fieldKeys.push(stringIndex);
		}
	}
	const segmentStores = (index: number): ConstructorReceiverStores => ({
		stores: stores.stores[index]!,
		ownStores: stores.ownStores[index]!,
		confined: stores.confined,
		disturbedAtEnd: stores.disturbedAtEnd,
	});
	return {
		parent: segmentStores(0),
		derived: segmentStores(1),
		layoutKeys: Object.freeze(layoutKeys),
		fieldKeys: Object.freeze([...fieldKeys, ...layoutKeys]),
	};
}

/**
 * `derivedReceiverStores` for a derived body that branches after super() or follows a
 * branching parent. A linear parent's copy runs in the super call's block and defines
 * its keys there, before any branch, and a branching parent's in its returning block;
 * the derived body's stores are recorded and defined at its return under
 * `DeferredReceiverStores`, so the receiver gets the parent's keys and then the derived
 * ones in the order every path stores them.
 */
function branchingDerivedReceiverStores(
	program: CoreProgram,
	inline: InlineTarget,
	parts: DerivedConstructParts,
	bound: ReadonlyArray<CoreValueId>,
): DerivedReceiverStores | undefined {
	const { plan, parent } = parts;
	const fn = inline.function;
	if (inline.loops || inline.restArguments.size > 0 || plan.restSpread !== undefined)
		return undefined;
	let parentStores: ConstructorReceiverStores | undefined;
	if (parent.linear) {
		const segments = constructorReceiverSegmentStores(
			program,
			[{ function: parent.function, instructions: parent.instructions }],
			true,
			plan.prefixDisturbs,
		);
		parentStores =
			segments === undefined
				? undefined
				: {
						stores: segments.stores[0]!,
						ownStores: segments.ownStores[0]!,
						confined: segments.confined,
						disturbedAtEnd: segments.disturbedAtEnd,
					};
	} else
		parentStores = deferredReceiverStores(program, parent.function, parent.blocks, {
			block: parent.function.entry,
			position: 0,
			receivers: [],
			disturbed: plan.prefixDisturbs,
			definedKeys: new Set(),
		});
	if (parentStores === undefined || !parentStores.confined) return undefined;
	const parentKeys =
		parentStores.deferred?.keys ??
		[...parentStores.stores.values()].map((store) => store.stringIndex);
	const definedKeys = new Set(parentKeys);
	const receivers = new Set<CoreValueId>();
	for (const instruction of parent.instructions) {
		const opcode = parent.function.instructionOpcodeName(instruction);
		if (opcode === "loadThis") {
			for (const output of materializeInstructionResults(parent.function, instruction))
				receivers.add(output);
			continue;
		}
		if (opcode !== "defineProperty") continue;
		const [object, key] = materializeInstructionOperands(parent.function, instruction);
		if (object === undefined || key === undefined || !receivers.has(object)) continue;
		const definition = coreInstructionId(
			parent.function.kernel.valueDefinitionOwner(key),
		);
		const stringIndex = parent.function.instructionAttributes(definition).stringIndex;
		if (typeof stringIndex === "number") definedKeys.add(stringIndex);
	}
	const siteBlock = fn.instructionBlock(plan.superSite);
	const siteInstructions = inline.blocks.find(({ id }) => id === siteBlock)?.instructions;
	if (siteInstructions === undefined) return undefined;
	const derived = deferredReceiverStores(program, fn, inline.blocks, {
		block: siteBlock,
		position: siteInstructions.indexOf(plan.superSite) + 1,
		receivers: bound,
		disturbed: parentStores.disturbedAtEnd,
		definedKeys,
	});
	if (derived?.deferred === undefined) return undefined;
	const parentGuardKeys = parentStores.deferred?.guardKeys ?? parentKeys;
	// A key the parent stores only on a path that throws is not defined when the derived
	// body runs, and a derived store to it would list it twice in the layout.
	if (derived.deferred.guardKeys.some((key) => parentGuardKeys.includes(key)))
		return undefined;
	const layoutKeys = [...parentGuardKeys, ...derived.deferred.guardKeys];
	return {
		parent: parentStores,
		derived,
		layoutKeys: Object.freeze(layoutKeys),
		fieldKeys: Object.freeze([...derived.deferred.definedKeys, ...derived.deferred.keys]),
	};
}

/** Whether `guardBaseConstructorLayout` would let a guarded inline of this constructor
 * run stores as definitions or replace its receiver with scalars. */
function constructorLayoutGuardConverts(
	program: CoreProgram,
	caller: CoreFunctionStore,
	inline: InlineTarget,
	site: CoreInstructionId,
): boolean {
	if (inline.function.metadata.isDerivedConstructor) {
		const parts = derivedConstructParts(program, caller, inline, site);
		return (
			parts !== undefined && derivedReceiverStores(program, inline, parts) !== undefined
		);
	}
	return (
		scalarConstructorLayout(program, inline) !== undefined ||
		constructorReceiverStores(program, inline) !== undefined
	);
}

function appendConstructReceiver(
	editor: CoreEditor,
	block: CoreBlockId,
	newTarget: CoreValueId,
	slotReserve: number,
	position: number | undefined,
): CoreValueId {
	return editor.appendInstruction(block, "createBaseConstructReceiver", [newTarget], {
		attributes: { constructorSlotReserve: slotReserve },
		sourcePosition: position,
	}).outputs[0]!;
}

/**
 * Clones consumer prefix instructions into `destination` in order, mapping caller
 * values through `values` and recording the copies' results there. With
 * `methodValue`, the plan's method lookup becomes that value and `methodCall` is the
 * copy of its call.
 */
function cloneConstructorConsumers(
	editor: CoreEditor,
	fn: CoreFunctionStore,
	destination: CoreBlockId,
	plan: ConstructorConsumerPlan,
	instructions: ReadonlyArray<CoreInstructionId>,
	values: Map<CoreValueId, CoreValueId>,
	methodValue?: CoreValueId,
): {
	readonly methodCall?: CoreInstructionId;
	readonly instructionsIntroduced: number;
} {
	let methodCall: CoreInstructionId | undefined;
	let instructionsIntroduced = 0;
	for (const instruction of instructions) {
		if (instruction === plan.method?.lookup && methodValue !== undefined) {
			const output = materializeInstructionResults(fn, instruction)[0];
			if (output === undefined)
				throw new Error("Validated constructor method lookup has no result");
			values.set(output, methodValue);
			continue;
		}
		const inputs = materializeInstructionOperands(fn, instruction).map(
			(value) => values.get(value) ?? value,
		);
		const outputs = materializeInstructionResults(fn, instruction);
		const inserted = editor.appendInstruction(
			destination,
			fn.instructionOpcodeName(instruction),
			inputs,
			{
				outputCount: outputs.length,
				outputRepresentations: outputs.map((value) => fn.valueRepresentation(value)),
				attributes: fn.instructionAttributes(instruction),
				sourcePosition: fn.instructionSourcePosition(instruction),
			},
		);
		instructionsIntroduced++;
		if (instruction === plan.method?.call && methodValue !== undefined)
			methodCall = inserted.instruction;
		for (const [index, output] of outputs.entries())
			values.set(output, inserted.outputs[index]!);
	}
	return { ...(methodCall === undefined ? {} : { methodCall }), instructionsIntroduced };
}

function callCarriesDirectCreatedFunction(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	const descriptor = fn.registry.byId(fn.instructionOpcode(instruction));
	if (descriptor.callTransfer?.arguments.kind !== "positional") return false;
	const operands = materializeInstructionOperands(fn, instruction);
	return operands
		.slice(descriptor.callTransfer.arguments.firstOperand)
		.some((value) => coreDirectCreatedFunction(fn, value) !== undefined);
}

function guardedConstructorConsumerDuplication(
	program: CoreProgram,
	fn: CoreFunctionStore,
	inline: InlineTarget | undefined,
	site: CoreInstructionId,
	result: CoreValueId | undefined,
	instanceMethodHints: CoreInstanceMethodHints,
): number {
	if (inline === undefined || result === undefined) return 0;
	const block = fn.instructionBlock(site);
	const terminator = fn.blockTerminator(block);
	if (fn.instructionKind(terminator) === "guard") return 0;
	const tail: Array<CoreInstructionId> = [];
	for (
		let instruction = fn.instructionNext(site);
		instruction !== undefined && instruction !== terminator;
		instruction = fn.instructionNext(instruction)
	)
		tail.push(instruction);
	if (inline.function.metadata.isDerivedConstructor) {
		const parts = derivedConstructParts(program, fn, inline, site);
		const stores =
			parts === undefined ? undefined : derivedReceiverStores(program, inline, parts);
		const plan =
			parts === undefined || stores === undefined
				? undefined
				: derivedConstructorConsumers(
						program,
						fn,
						inline,
						parts,
						stores,
						tail,
						result,
						terminator,
						instanceMethodHints,
					);
		return plan === undefined
			? 0
			: plan.prefix.length +
					(plan.method?.inline.instructions.length ?? 0) +
					(plan.method === undefined ? 0 : 3);
	}
	const layout = scalarConstructorLayout(program, inline);
	const scalarPlan =
		layout === undefined
			? undefined
			: constructorConsumerPlan(
					program,
					fn,
					inline.function,
					tail,
					result,
					terminator,
					layout,
					instanceMethodHints,
				);
	const fieldKeys =
		scalarPlan === undefined && layout?.returnsReceiver !== false && inline.construction
			? constructorFieldKeys(program, inline)
			: undefined;
	const plan =
		scalarPlan ??
		(fieldKeys === undefined
			? undefined
			: constructorFieldConsumers(
					program,
					fn,
					inline,
					constructorReceiverStores(program, inline),
					fieldKeys,
					tail,
					result,
					terminator,
					instanceMethodHints,
				));
	return plan === undefined
		? 0
		: plan.prefix.length +
				(plan.method?.inline.instructions.length ?? 0) +
				(plan.method === undefined ? 0 : 3);
}

function nativeFieldEntryMethodEligible(fn: CoreFunctionStore, name: number): boolean {
	return nativeFieldEntryMethodName(fn) === name;
}

function nativeFieldEntryMethodName(fn: CoreFunctionStore): number | undefined {
	return fn.parameterCount === 1 &&
		!fn.metadata.hasPrototype &&
		!fn.metadata.isClassConstructor &&
		!fn.metadata.isDerivedConstructor &&
		!fn.isGenerator &&
		!fn.isAsync
		? fn.metadata.nameStringIndex
		: undefined;
}

function nativeFieldEntryNominees(
	program: CoreProgram,
	liveFunctions: ReadonlySet<CoreFunctionId>,
): ReadonlyMap<number, number> {
	const nominees = new Map<number, number>();
	for (const functionId of liveFunctions) {
		const name = nativeFieldEntryMethodName(program.function(functionId));
		if (name !== undefined) nominees.set(name, (nominees.get(name) ?? 0) + 1);
	}
	return nominees;
}

function prefersFieldEntryDispatch(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	callerId: CoreFunctionId,
	call: CoreInstructionId,
	callee: CoreValueId,
	arguments_: ReadonlyArray<CoreValueId> | undefined,
	targets: ReadonlyArray<CoreFunctionId>,
	fieldEntryNominees: ReadonlyMap<number, number>,
	heapFieldsOnly = false,
): boolean {
	if (
		arguments_?.length !== 1 ||
		program.function(callerId).kernel.valueDefinitionKind(callee) !== 1
	)
		return false;
	const caller = program.function(callerId);
	const load = coreInstructionId(caller.kernel.valueDefinitionOwner(callee));
	if (caller.instructionOpcodeName(load) !== "loadPropertyStatic") return false;
	const name = caller.instructionAttributes(load).stringIndex;
	if (typeof name !== "number") return false;
	const nominees = fieldEntryNominees.get(name) ?? 0;
	if (nominees === 0 || nominees > 4) return false;
	const facts = analyses.get(CORE_LOCAL_FACT_BUNDLE_ANALYSIS, {
		scope: "function",
		function: callerId,
	});
	return targets.some((target) => {
		const targetFn = program.function(target);
		if (!nativeFieldEntryMethodEligible(targetFn, name)) return false;
		const observation = coreArgumentObservation(targetFn);
		if (
			observation.kind === "general" ||
			observation.readsCount ||
			observation.indices.length > 0 ||
			observation.restStarts.length > 0
		)
			return false;
		const cfg = analyses
			.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
				scope: "function",
				function: target,
			})
			.exceptional();
		const fields = coreReadOnlyParameterFields(targetFn, cfg);
		if (fields === undefined) return false;
		const fieldObject = coreFieldArgument(caller, facts, call, arguments_[0]!, fields);
		return (
			fieldObject !== undefined &&
			(!heapFieldsOnly || fieldObject.valueRepresentations.includes("boxed"))
		);
	});
}

function inlinePriorityScore(
	loopFrequency: number,
	generatedCodeCost: number,
	addedRuntimeCost: number,
	loopPrefixCount = 0,
): number {
	const weights = CORE_GENERATED_CODE_COST_WEIGHTS.runtime;
	// Inlining removes one dispatch; the callee body still executes, even with many targets.
	const savedWork = Math.max(0, weights.helperCall - addedRuntimeCost);
	const prefixWork = Math.max(
		0,
		loopPrefixCount * (weights.helperCall - weights.rootSlot) - weights.guard,
	);
	// Retained prefixes remove probes after admission; their boxed roots still cross each edge.
	const reuseWork = Math.max(0, loopFrequency - 1) * prefixWork;
	return -(loopFrequency * savedWork + reuseWork) / Math.max(1, generatedCodeCost);
}

function coreInstanceMethodHintsForAccessor(
	fn: CoreFunctionStore,
	callee: CoreValueId,
	receiver: CoreValueId | undefined,
	hints: CoreInstanceMethodHints,
	summaries: CoreProgramSummaries,
	privateNames: CoreModulePrivateNameIndex,
): boolean {
	const target = coreInstanceMethodHint(fn, callee, receiver, hints);
	const accessor =
		target === undefined ? undefined : summaries.summary(target)?.readAccessor;
	return (
		accessor !== undefined &&
		accessor.reads.every(
			(read) => read.kind !== "private" || privateNames.validSlot(read.slot),
		)
	);
}

// These projections keep a split or exec result virtual and refuse blocks under an
// exception handler, such as a for-of body's iterator close. Inlined there, a callee's
// projection cannot form again, so its call stays and reaches the specialized body.
const HANDLER_FREE_PROJECTIONS: ReadonlySet<CoreLocalSpecializationCandidate["kind"]> =
	new Set(["string-split-projection", "string-split-cursor", "regexp-exec-projection"]);

function inliningDropsProjection(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	caller: CoreFunctionStore,
	site: CoreInstructionId,
	target: CoreFunctionId,
): boolean {
	if (
		caller.kernel.blockHandlerBlock(caller.instructionBlock(site)) === undefined ||
		!coreMayHaveStringResultProjections(program, program.function(target))
	)
		return false;
	return analyses
		.get(CORE_LOCAL_SPECIALIZATION_CANDIDATES_ANALYSIS, {
			scope: "function",
			function: target,
		})
		.candidates.some((candidate) => HANDLER_FREE_PROJECTIONS.has(candidate.kind));
}

function offerFunctionCandidates(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	summaries: CoreProgramSummaries,
	service: CoreTransformCandidateService,
	readValueKinds: () => CoreProgramValueKinds,
	functionId: CoreFunctionId,
	instanceMethodHints: CoreInstanceMethodHints,
	fieldEntryNominees: ReadonlyMap<number, number>,
	capturedCells: () => CapturedCellWrites,
	singleActivations: () => ReadonlySet<CoreFunctionId>,
	globalSlotUses: () =>
		| { readonly uses: CoreGlobalSlotUses; readonly context: CoreCompilationContext }
		| undefined,
	privateNames: CoreModulePrivateNameIndex,
	inlineTargets: Map<string, InlineTarget | undefined>,
	readAccessors: boolean,
	accessorWork?: CoreReadAccessorWork,
	clones: ReadonlySet<CoreFunctionId> = new Set(),
): void {
	const fn = program.function(functionId);
	const outgoing = summaries.targets.outgoing(functionId);
	const movedModuleFunction = (
		caller: CoreFunctionStore,
		callee: CoreValueId,
		site: CoreInstructionId,
		target: CoreFunctionId,
	): InlineCaptureContext | undefined => {
		const discovered = globalSlotUses();
		return discovered === undefined
			? undefined
			: movedModuleFunctionContext(program, discovered, caller, callee, site, target);
	};
	const globalTargetUses = new Map<CoreFunctionId, number>();
	const blockFrequencies = new Map<CoreBlockId, { frequency: number; inLoop: boolean }>();
	const loopAt = (instruction: CoreInstructionId) => {
		const block = fn.instructionBlock(instruction);
		let loop = blockFrequencies.get(block);
		if (loop === undefined) {
			const depth = coreBlockLoopDepth(
				analyses
					.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.ordinary(),
				block,
			);
			loop = { frequency: coreLoopFrequency(depth), inLoop: depth > 0 };
			blockFrequencies.set(block, loop);
		}
		return loop;
	};
	// Discovery leaves the caller unedited, and every call of a closure checks its other
	// calls too, so each creation and call pair is walked once.
	const stableCaptures = new Map<number, boolean>();
	const captureStable = (creation: CoreInstructionId, call: CoreInstructionId) => {
		const key = creation * fn.instructionCapacity + call;
		let stable = stableCaptures.get(key);
		if (stable === undefined) {
			stable = captureEnvironmentIsStable(fn, creation, call);
			stableCaptures.set(key, stable);
		}
		return stable;
	};
	const plainInline = (
		target: CoreFunctionId,
		invocation: "call" | "construct",
		argumentCount: number | undefined,
	) => {
		const key = `${target}:${invocation}:${argumentCount}:${fn.metadata.strict}`;
		if (inlineTargets.has(key)) return inlineTargets.get(key);
		const inline = inlineTarget(
			program,
			fn,
			target,
			invocation,
			undefined,
			undefined,
			argumentCount,
		);
		inlineTargets.set(key, inline);
		return inline;
	};
	const offerArrayIteration = (
		instruction: CoreInstructionId,
		iteration: CoreArrayIterationSite,
	): boolean => {
		const { frequency: exposure } = loopAt(instruction);
		const createdCallback = coreDirectCreatedFunction(fn, iteration.callback);
		// A callback read from a binding's cell, module slot or parameter, such as a function
		// declaration, has no local creation. A closed single target proves it always holds
		// that function. Other writers leave the targets open; a cell whose created closures
		// share one template still runs that body inline behind a guard on the closure.
		const closedCallback =
			createdCallback ??
			coreCalleeTargetsSingleFunction(
				summaries.targets.targets(functionId, iteration.callback),
			);
		const guardedCallback =
			closedCallback !== undefined
				? undefined
				: guardedClosureCallee(program, capturedCells(), fn, iteration.callback);
		const callback = closedCallback ?? guardedCallback?.target;
		if (callback !== undefined && callback !== functionId) {
			const captureContext =
				guardedCallback !== undefined
					? { caller: fn, callee: iteration.callback, site: instruction }
					: createdCallback === undefined
						? (ancestorCaptureContext(
								program,
								capturedCells(),
								fn,
								iteration.callback,
								instruction,
								callback,
							) ??
							singleActivationCaptureContext(
								program,
								singleActivations(),
								fn,
								iteration.callback,
								instruction,
								callback,
							) ??
							movedModuleFunction(fn, iteration.callback, instruction, callback))
						: directCaptureContext(
								fn,
								iteration.callback,
								instruction,
								callback,
								captureStable,
							);
			const inline = inlineTarget(
				program,
				fn,
				callback,
				"call",
				captureContext,
				undefined,
				iteration.name === "reduce" || iteration.name === "reduceRight" ? 4 : 3,
				"array-iteration",
			);
			// A callback with its own loop would nest it in every expanded call site.
			if (inline !== undefined && !inline.loops) {
				// Flat-singleton receivers version the call on their own, with no room for the
				// callback's guard.
				const singleton =
					iteration.callee !== undefined &&
					guardedCallback === undefined &&
					!coreArrayIterationNeedsGuard(
						fn,
						instruction,
						iteration,
						analyses.compilationContext,
					) &&
					coreArrayFlatSingleton(fn, iteration, inline.function) !== undefined;
				const guardedSingleton =
					iteration.callee !== undefined &&
					guardedCallback === undefined &&
					coreGuardedArrayFlatSingleton(
						program,
						fn,
						instruction,
						iteration,
						inline.function,
					) !== undefined;
				const flatSingleton = singleton || guardedSingleton;
				const callbackExposure = clampCoreOptimizationLimit(
					coreOptimizationPolicy.arrayIterationCallbackExposure({
						callFrequency: exposure,
						callbackInstructions: inline.instructions.length,
						locallyCreated: createdCallback !== undefined,
						flatSingleton,
					}),
					255,
				);
				const generatedCodeCost =
					32 +
					inline.instructions.length +
					(inline.linear ? 0 : inline.blocks.length) +
					(singleton ? 8 : guardedSingleton ? 16 : 0) +
					(guardedCallback === undefined
						? 0
						: 4 * Math.max(1, guardedCallback.owners.length));
				service.offer({
					kind: "array-iteration-inline",
					caller: functionId,
					site: instruction,
					revision: summaries.version(callback),
					// Eliminating a wrapper and builtin dispatch precedes callback-only expansion.
					priorityClass: flatSingleton ? 1 : 2,
					// The eligibility helper replaces builtin dispatch; credit one callback only.
					// The method is itself a loop over the callback, wherever it is called from.
					priorityScore:
						inlinePriorityScore(
							exposure * callbackExposure,
							generatedCodeCost,
							CORE_GENERATED_CODE_COST_WEIGHTS.runtime.admissionCheck,
						) -
						(flatSingleton
							? (exposure *
									(CORE_GENERATED_CODE_COST_WEIGHTS.runtime.materializationPath +
										CORE_GENERATED_CODE_COST_WEIGHTS.runtime.helperCall)) /
								generatedCodeCost
							: 0),
					targets: [callback],
					loopFrequency: exposure,
					generatedCodeCost,
					compilerWorkCost: generatedCodeCost + inline.function.valueCapacity,
					expansive: true,
				});
				return true;
			}
		}
		return false;
	};
	const knownCall = fn.registry.get("callKnown")?.id;
	if (
		knownCall !== undefined &&
		analyses.compilationContext.facts.world.primordialPolicy === "locked" &&
		!analyses.compilationContext.facts.world.realms
	) {
		for (const instruction of fn.opcodeSites().instructions([knownCall])) {
			const iteration = coreKnownArrayForEachCall(fn, instruction);
			if (iteration !== undefined) offerArrayIteration(instruction, iteration);
		}
	}
	const offeredReadAccessorSites = new Set<CoreInstructionId>();
	const getIterator = fn.registry.get("getIterator")?.id;
	if (getIterator !== undefined)
		for (const instruction of fn.opcodeSites().instructions([getIterator])) {
			if (!fn.isInstructionLive(instruction)) continue;
			const fusion = coreIterableFusion(
				program,
				analyses.compilationContext,
				summaries,
				fn,
				instruction,
				analyses
					.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.exceptional(),
			);
			if (fusion === undefined) continue;
			service.offer({
				kind: "iterable-fusion",
				caller: functionId,
				site: instruction,
				revision: fn.version("body"),
				priorityClass: 0,
				priorityScore: -64,
				loopFrequency: loopAt(instruction).frequency,
				targets: [fusion.factory, fusion.next, fusion.return],
				iterableFusion: fusion,
				generatedCodeCost: fusion.cost,
				compilerWorkCost: fusion.cost * 2,
				expansive: true,
			});
		}
	for (const site of outgoing) {
		const target =
			site.targets.functions.length === 1 ? site.targets.functions[0] : undefined;
		if (target === undefined || !coreValueIsLoadedGlobalProperty(fn, site.callee)) {
			continue;
		}
		globalTargetUses.set(target, (globalTargetUses.get(target) ?? 0) + 1);
	}
	for (const site of outgoing) {
		if (!fn.isInstructionLive(site.instruction)) continue;
		const generatorTarget = coreCalleeTargetsSingleFunction(site.targets);
		const generator =
			generatorTarget !== undefined && program.function(generatorTarget).isGenerator
				? coreGeneratorFusion(
						program,
						analyses.compilationContext,
						summaries,
						fn,
						site.instruction,
						(id, value) =>
							analyses
								.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, {
									scope: "function",
									function: id,
								})
								.kindMask(value),
					)
				: undefined;
		if (generator !== undefined) {
			service.offer({
				kind: "generator-fusion",
				caller: functionId,
				site: site.instruction,
				revision: fn.version("body"),
				priorityClass: 0,
				priorityScore: -64,
				loopFrequency: loopAt(site.instruction).frequency,
				targets: [generator.target],
				generatorFusion: generator,
				generatedCodeCost: generator.cost,
				compilerWorkCost: generator.cost * 2,
				expansive: true,
			});
		}
		const projection = coreFactoryProjection(
			program,
			analyses.compilationContext,
			summaries,
			fn,
			site.instruction,
			(value) =>
				analyses
					.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.kindMask(value),
			() =>
				analyses
					.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.exceptional(),
		);
		if (projection !== undefined) {
			service.offer({
				kind: "factory-projection",
				caller: functionId,
				site: site.instruction,
				revision: fn.version("body"),
				priorityClass: 1,
				priorityScore: -32,
				loopFrequency: loopAt(site.instruction).frequency,
				targets: [],
				factoryProjection: projection,
				generatedCodeCost: projection.cost,
				compilerWorkCost: projection.cost * 2,
				expansive: true,
			});
		}
		const invocation = fn.registry.byId(fn.instructionOpcode(site.instruction))
			.callTransfer?.invocation;
		if (invocation === undefined) continue;
		const current = fn.instructionAttributes(site.instruction);
		if (current[CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE] === true) continue;
		const { frequency: loopFrequency, inLoop } = loopAt(site.instruction);
		const iteration = coreArrayIterationCall(program, fn, site.instruction);
		if (iteration !== undefined && offerArrayIteration(site.instruction, iteration))
			continue;
		const resultCount = fn.kernel.instructionResultCount(site.instruction);
		const result =
			resultCount === 1
				? fn.kernel.resultAt(fn.kernel.instructionResultStart(site.instruction))
				: undefined;
		const closedFiniteTargets =
			invocation === "call" &&
			inLoop &&
			!coreCalleeTargetsAreOpen(site.targets) &&
			site.targets.functions.length > 1
				? site.targets.functions
				: undefined;
		const hintedTargets =
			invocation === "call" &&
			inLoop &&
			site.targets.functions.length === 0 &&
			coreCalleeTargetsAreOpen(site.targets)
				? coreInstanceMethodTargets(
						fn,
						site.callee,
						site.receiver,
						instanceMethodHints,
						true,
					)
				: undefined;
		const openHintTargets =
			hintedTargets !== undefined &&
			hintedTargets.length > 1 &&
			!prefersFieldEntryDispatch(
				program,
				analyses,
				functionId,
				site.instruction,
				site.callee,
				site.arguments,
				hintedTargets,
				fieldEntryNominees,
			)
				? hintedTargets
				: undefined;
		const finiteTargets = closedFiniteTargets ?? openHintTargets;
		if (finiteTargets !== undefined) {
			const candidates = finiteTargets.map((target) => {
				const inline = inliningDropsProjection(
					program,
					analyses,
					fn,
					site.instruction,
					target,
				)
					? undefined
					: plainInline(
							target,
							invocation,
							positionalArgumentCount(fn, site.instruction),
						);
				const bridgesResult =
					result !== undefined &&
					inline !== undefined &&
					inline.returnValues.every((value) =>
						canBridgeInlineResult(
							inline.function.valueRepresentation(value),
							fn.valueRepresentation(result),
						),
					);
				return { target, inline, bridgesResult };
			});
			const eligible = candidates.filter(
				({ target, bridgesResult }) => target !== functionId && bridgesResult,
			);
			// A partial dispatch retains the original call for every unmatched callee. A fully
			// ineligible site still records why the optimizer declined it.
			const arms = eligible.length === 0 ? candidates : eligible;
			const targets = arms.map((arm) => arm.target);
			const inlines = arms.map((arm) => arm.inline);
			const targetSetKind =
				closedFiniteTargets !== undefined && arms.length === finiteTargets.length
					? "closed"
					: "open-hints";
			const generatedCodeCost = inlines.reduce(
				(cost, inline) =>
					cost +
					(inline === undefined
						? 0
						: inline.instructions.length + inline.restExpansionCost) +
					(inline?.linear === false ? inline.blocks.length : 0) +
					1,
				0,
			);
			service.offer(
				Object.freeze({
					kind: targets.length === 1 ? "guarded-inline" : "finite-dispatch",
					caller: functionId,
					site: site.instruction,
					revision: targets.reduce(
						(revision, target) => revision * 31 + summaries.version(target),
						0,
					),
					priorityClass: targetSetKind === "closed" ? 2 : 3,
					priorityScore: inlinePriorityScore(
						loopFrequency,
						generatedCodeCost,
						(targets.length - (targetSetKind === "closed" ? 1 : 0)) *
							CORE_GENERATED_CODE_COST_WEIGHTS.runtime.guard,
					),
					targets: Object.freeze(targets),
					targetSetKind,
					loopFrequency,
					generatedCodeCost,
					compilerWorkCost: inlines.reduce(
						(cost, inline) =>
							cost +
							(inline === undefined
								? 0
								: inline.instructions.length + inline.restExpansionCost) +
							(inline?.function.valueCapacity ?? 0) +
							4,
						0,
					),
					expansive: true,
					...(targets.includes(functionId)
						? { unsupportedReason: "recursive" as const }
						: inlines.some((inline) => inline === undefined)
							? { unsupportedReason: "unsupported-graph" as const }
							: eligible.length === 0
								? { unsupportedReason: "representation" as const }
								: {}),
				}),
			);
			continue;
		}
		const exactTarget =
			site.targets.functions.length === 1 ? site.targets.functions[0] : undefined;
		// Outside a loop a hint is only worth a guarded copy when it is likely right. A
		// probed accessor's single candidate is the getter or setter its class defines,
		// and a chain of `super` getters otherwise pays one native frame per level.
		const hintedTarget =
			exactTarget === undefined &&
			site.targets.functions.length === 0 &&
			coreCalleeTargetsAreOpen(site.targets) &&
			(inLoop ||
				coreProbedAccessorTargets(fn, site.callee)?.length === 1 ||
				(readAccessors &&
					coreInstanceMethodHintsForAccessor(
						fn,
						site.callee,
						site.receiver,
						instanceMethodHints,
						summaries,
						privateNames,
					)))
				? coreInstanceMethodHint(fn, site.callee, site.receiver, instanceMethodHints)
				: undefined;
		// A closure that the loop reads back out of an array names a template only as a guess;
		// the inline's guard proves it.
		const elementHints =
			exactTarget === undefined &&
			hintedTarget === undefined &&
			inLoop &&
			invocation === "call" &&
			site.targets.functions.length === 0 &&
			coreCalleeTargetsAreOpen(site.targets)
				? coreElementFunctionHints(program, fn, site.callee, true)
				: [];
		const target =
			exactTarget ??
			hintedTarget ??
			(elementHints.length === 1 ? elementHints[0] : undefined);
		if (target === undefined) continue;
		if (
			invocation === "construct" &&
			program.function(target).metadata.isDerivedConstructor
		)
			discoverDerivedConstructProofs(program, summaries, target);
		const accessor = summaries.summary(target)?.readAccessor;
		let readAccessor =
			readAccessors &&
			invocation === "call" &&
			accessor !== undefined &&
			accessor.reads.every(
				(read) => read.kind !== "private" || privateNames.validSlot(read.slot),
			);
		const open = exactTarget === undefined || coreCalleeTargetsAreOpen(site.targets);
		// Primitive literals can sink into guarded misses; heap fields must retain their lifetime.
		if (
			open &&
			inLoop &&
			prefersFieldEntryDispatch(
				program,
				analyses,
				functionId,
				site.instruction,
				site.callee,
				site.arguments,
				[target],
				fieldEntryNominees,
				true,
			)
		)
			continue;
		const localCaptureContext =
			exactTarget === undefined
				? undefined
				: directCaptureContext(
						fn,
						site.callee,
						site.instruction,
						exactTarget,
						captureStable,
					);
		const provenCaptureContext =
			localCaptureContext ??
			(exactTarget === undefined
				? undefined
				: (ancestorCaptureContext(
						program,
						capturedCells(),
						fn,
						site.callee,
						site.instruction,
						exactTarget,
					) ??
					singleActivationCaptureContext(
						program,
						singleActivations(),
						fn,
						site.callee,
						site.instruction,
						exactTarget,
					) ??
					movedModuleFunction(fn, site.callee, site.instruction, exactTarget)));
		if (localCaptureContext !== undefined) capturedCells();
		// A closure read from an array, a property or a parameter has no proven creation
		// scope. A guard on its template and captured scopes supplies one, and the call
		// stays for a miss.
		const environmentGuard =
			provenCaptureContext === undefined &&
			invocation === "call" &&
			coreCaptureOwners(program.function(target)).size > 0
				? guardedClosureTemplate(program, capturedCells(), fn, target, site.callee)
				: undefined;
		const captureContext =
			provenCaptureContext ??
			(environmentGuard === undefined
				? undefined
				: { caller: fn, callee: site.callee, site: site.instruction });
		const guardedTarget = open || environmentGuard !== undefined;
		if (environmentGuard !== undefined) readAccessor = false;
		const consumerProof =
			exactTarget === undefined || guardedTarget || invocation !== "call"
				? undefined
				: coreSynchronousCallbackConsumer(
						program,
						summaries,
						fn,
						site.instruction,
						target,
					);
		const callbackContext =
			consumerProof?.created !== true
				? undefined
				: directCaptureContext(
						fn,
						consumerProof.argument,
						site.instruction,
						consumerProof.callback,
						captureStable,
					);
		const callbackInline =
			callbackContext === undefined
				? undefined
				: inlineTarget(program, fn, consumerProof!.callback, "call", callbackContext);
		// A held callback stays a call, now with an exact callee inside the inlined consumer.
		const synchronousCallback =
			callbackInline?.linear || consumerProof?.created === false
				? consumerProof
				: undefined;
		const inline = inliningDropsProjection(
			program,
			analyses,
			fn,
			site.instruction,
			target,
		)
			? undefined
			: captureContext === undefined && synchronousCallback === undefined
				? plainInline(target, invocation, positionalArgumentCount(fn, site.instruction))
				: inlineTarget(
						program,
						fn,
						target,
						invocation,
						captureContext,
						synchronousCallback,
						positionalArgumentCount(fn, site.instruction),
					);
		const constructorConsumers =
			guardedTarget || inline?.construction === true
				? guardedConstructorConsumerDuplication(
						program,
						fn,
						inline,
						site.instruction,
						result,
						instanceMethodHints,
					)
				: 0;
		// An exact class still has a mutable prototype chain, so its receiver can be
		// scalar-replaced only behind the layout guard of a guarded inline. One that its
		// consumers let escape keeps the unguarded inline.
		const guarded =
			guardedTarget ||
			(inline?.construction === true &&
				constructorConsumers > 0 &&
				constructorLayoutGuardConverts(program, fn, inline, site.instruction));
		const singleUseGlobal =
			coreValueIsLoadedGlobalProperty(fn, site.callee) &&
			(globalTargetUses.get(target) ?? 0) < 2;
		if (
			singleUseGlobal &&
			synchronousCallback === undefined &&
			(!inLoop ||
				(!inline?.argumentSnapshots &&
					!callCarriesDirectCreatedFunction(fn, site.instruction)))
		) {
			continue;
		}
		const consumerDuplication = guarded ? constructorConsumers : 0;
		const bridgesResult =
			inline !== undefined &&
			result !== undefined &&
			inline.returnValues.every((value) =>
				canBridgeInlineResult(
					inline.function.valueRepresentation(value),
					fn.valueRepresentation(result),
				),
			);
		// An exact inline replaces its call, so a body of one instruction and its constant
		// operands adds no code; a guarded one keeps the call and pays for every instruction.
		const generatedCodeCost = Math.max(
			0,
			(inline === undefined
				? 0
				: guarded
					? inline.instructions.length + inline.restExpansionCost
					: inlineCodeSize(inline)) +
				(inline?.linear === false ? inline.blocks.length : 0) +
				(synchronousCallback?.created !== true
					? 0
					: synchronousCallback.invocations * callbackInline!.instructions.length) +
				consumerDuplication +
				(guarded ? 1 : inline === undefined ? 0 : -1) +
				4 * (environmentGuard?.owners.length ?? 0),
		);
		const regionCost = readAccessor
			? coreReadAccessorRegionCost(
					program,
					summaries,
					{
						caller: functionId,
						site: site.instruction,
						targets: [target],
						...(inLoop ? { readAccessorLoopEligible: true as const } : {}),
					},
					instanceMethodHints,
					accessorWork,
				)
			: undefined;
		if (readAccessor && regionCost === undefined) {
			if (hintedTarget !== undefined && !inLoop) continue;
			readAccessor = false;
		}
		if (
			regionCost?.sites.some((instruction) => offeredReadAccessorSites.has(instruction))
		)
			continue;
		// A forwarding clone is the other half of its caller's specialization.
		const cloneSpecialization =
			(clones.has(functionId) || clones.has(target)) &&
			!guarded &&
			!readAccessor &&
			synchronousCallback === undefined;
		const replacesCallWithoutGrowth =
			invocation === "call" &&
			!guarded &&
			!readAccessor &&
			synchronousCallback === undefined &&
			generatedCodeCost === 0;
		const constructReturnsObject =
			!open &&
			inline?.construction === true &&
			inline.returnValues.some(
				(value) => constructorReturnMode(inline.function, value) === "dynamic",
			) &&
			readValueKinds().summary(target).returnKind === COMPILER_VALUE_KIND_OBJECT;
		const offered = service.offer(
			Object.freeze({
				kind:
					synchronousCallback !== undefined && inline !== undefined
						? "synchronous-callback-inline"
						: readAccessor
							? guarded
								? "guarded-read-accessor"
								: "read-accessor"
							: guarded
								? "guarded-inline"
								: "inline",
				caller: functionId,
				site: site.instruction,
				revision: summaries.version(target),
				priorityClass:
					synchronousCallback?.created === true || cloneSpecialization
						? 1
						: hintedTarget !== undefined
							? 3
							: 2,
				// A held callback's invocations stop dispatching, once per consumer loop iteration.
				priorityScore: inlinePriorityScore(
					loopFrequency *
						(regionCost?.sites.length ?? 1) *
						(synchronousCallback?.created === false
							? 1 +
								synchronousCallback.invocations *
									clampCoreOptimizationLimit(
										coreOptimizationPolicy.heldCallbackExposure({
											callbacks: synchronousCallback.invocations,
											specializingClone: false,
										}),
										255,
									)
							: 1),
					regionCost?.generatedCode ?? generatedCodeCost,
					guarded ? CORE_GENERATED_CODE_COST_WEIGHTS.runtime.guard : 0,
					regionCost?.loopPrefixCount,
				),
				targets: Object.freeze([target]),
				...(open ? { targetSetKind: "open-hints" as const } : {}),
				...(constructReturnsObject ? { constructReturnsObject: true as const } : {}),
				loopFrequency,
				...(regionCost === undefined ? {} : { readAccessorRegion: regionCost.plan }),
				...(inLoop && readAccessor ? { readAccessorLoopEligible: true as const } : {}),
				...(cloneSpecialization ? { cloneSpecialization: true as const } : {}),
				generatedCodeCost: regionCost?.generatedCode ?? generatedCodeCost,
				compilerWorkCost:
					regionCost?.compilerWork ??
					(inline === undefined
						? 0
						: inline.instructions.length + inline.restExpansionCost) +
						(inline?.function.valueCapacity ?? 0) +
						(synchronousCallback?.created !== true
							? 0
							: synchronousCallback.invocations *
								(callbackInline!.instructions.length +
									callbackInline!.function.valueCapacity)) +
						consumerDuplication +
						(guarded ? 4 : 1),
				expansive: localCaptureContext === undefined && !replacesCallWithoutGrowth,
				...(target === functionId
					? { unsupportedReason: "recursive" as const }
					: inline === undefined
						? { unsupportedReason: "unsupported-graph" as const }
						: !bridgesResult
							? { unsupportedReason: "representation" as const }
							: {}),
			}),
		);
		if (offered && regionCost !== undefined) {
			if (accessorWork !== undefined) accessorWork.accessorRegionsOffered++;
			for (const instruction of regionCost.sites)
				offeredReadAccessorSites.add(instruction);
		}
	}
}

function canBridgeInlineResult(
	source: CoreRepresentation,
	destination: CoreRepresentation,
): boolean {
	return (
		source === destination ||
		destination === "boxed" ||
		(source === "i32" && destination === "f64")
	);
}

const CALLBACK_SPECIALIZATION_EXCLUDED_OPCODES: ReadonlySet<string> = new Set([
	"loadDynamicArgument",
	"loadCallee",
	"loadArgument",
	"loadArgumentCount",
	"loadStaticArgument",
	"createArgumentsObject",
	"createRestArguments",
	"constructSuperForward",
]);

// A clone created at the call site binds the caller's scope chain instead of the original's.
const CALLBACK_SPECIALIZATION_SCOPED_OPCODES: ReadonlySet<string> = new Set([
	"loadCaptured",
	"storeCaptured",
	"createFunction",
]);

const CALLBACK_SPECIALIZATION_VARIANTS = 16;
const CALLBACK_SPECIALIZATION_MAX_INSTRUCTIONS = 256;

function callbackSpecializationScope(
	fn: CoreFunctionStore,
): "unsupported" | "scoped" | "independent" {
	if (
		fn.metadata.isClassConstructor ||
		fn.metadata.isDerivedConstructor ||
		fn.metadata.capturedCount !== 0 ||
		fn.metadata.mappedArguments ||
		fn.liveStorageCounts().instructions > CALLBACK_SPECIALIZATION_MAX_INSTRUCTIONS ||
		!coreFunctionIsCloneable(fn)
	)
		return "unsupported";
	let scope: "scoped" | "independent" = "independent";
	for (const instruction of fn.instructionIds()) {
		const header = fn.instructionHeader(instruction);
		if (typeof header === "string") continue;
		const opcode = header.opcode;
		if (CALLBACK_SPECIALIZATION_EXCLUDED_OPCODES.has(opcode)) return "unsupported";
		if (CALLBACK_SPECIALIZATION_SCOPED_OPCODES.has(opcode)) scope = "scoped";
	}
	return scope;
}

const OMITTED_PARAMETER_COMPARISONS: ReadonlySet<string> = new Set([
	"===",
	"!==",
	"==",
	"!=",
]);
const OMITTED_PARAMETER_CLONE_INSTRUCTIONS = 48;

/** The parameter decides a branch or comparison that an undefined value would fold. */
function omittedParameterTested(fn: CoreFunctionStore, parameter: number): boolean {
	const value = fn.kernel.functionParameter(parameter);
	for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use)) {
		if (fn.kernel.useLive(use) === 0) continue;
		const instruction = coreInstructionId(fn.kernel.useInstruction(use));
		const kind = fn.instructionKind(instruction);
		if (kind === "branch") return true;
		if (kind !== "operation") continue;
		const opcode = fn.instructionOpcodeName(instruction);
		const operator = fn.instructionAttributes(instruction).operator;
		if (
			opcode === "typeofCompare" ||
			(opcode === "binary" && OMITTED_PARAMETER_COMPARISONS.has(operator as string)) ||
			(opcode === "unary" && (operator === "!" || operator === "typeof"))
		)
			return true;
	}
	return false;
}

/** The consumer calls the parameter inside a loop, or forwards it to an exact callee that does. */
function callbackUseRepeats(
	program: CoreProgram,
	summaries: CoreProgramSummaries,
	fn: CoreFunctionStore,
	parameter: number,
	depth = 0,
): boolean {
	const value = fn.kernel.functionParameter(parameter);
	let cfg: ReturnType<typeof buildCoreControlFlow> | undefined;
	for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use)) {
		if (fn.kernel.useLive(use) === 0) continue;
		const instruction = coreInstructionId(fn.kernel.useInstruction(use));
		if (
			fn.instructionKind(instruction) !== "operation" ||
			fn.instructionOpcodeName(instruction) !== "call"
		)
			continue;
		const operand = fn.kernel.useOperand(use);
		if (operand === 0) {
			cfg ??= buildCoreControlFlow(program, fn.id);
			if (coreBlockLoopDepth(cfg, fn.instructionBlock(instruction)) > 0) return true;
			continue;
		}
		const site = summaries.targets.site(fn.id, instruction);
		const callee =
			site === undefined ? undefined : coreCalleeTargetsSingleFunction(site.targets);
		const forwarded = site?.arguments?.indexOf(value) ?? -1;
		if (
			depth < 3 &&
			callee !== undefined &&
			callee !== fn.id &&
			forwarded >= 0 &&
			forwarded < program.function(callee).parameterCount &&
			callbackUseRepeats(
				program,
				summaries,
				program.function(callee),
				forwarded,
				depth + 1,
			)
		)
			return true;
	}
	return false;
}

/**
 * Clone a function at exact call sites that pass it closures it only invokes. Each
 * clone is created by its call sites alone, so the program flow gives its
 * parameters exactly those closures' targets, and later waves call or inline them
 * directly instead of dispatching. Sites sharing the same closures share a clone.
 */
function specializeCoreCallbackArguments(
	program: CoreProgram,
	summaries: CoreProgramSummaries,
	service: CoreTransformCandidateService,
	limits: CoreTransformBudgetLimits,
	liveFunctions: ReadonlySet<CoreFunctionId>,
	variantsPerTarget: Map<CoreFunctionId, number>,
	clones: Set<CoreFunctionId>,
): ReadonlyArray<CoreFunctionId> {
	if (!summaries.targets.sourceClosed) return [];
	const cells = capturedCellWrites(program, true);
	const scopes = new Map<
		CoreFunctionId,
		ReturnType<typeof callbackSpecializationScope>
	>();
	const groups = new Map<
		string,
		{
			readonly target: CoreFunctionId;
			readonly closures: ReadonlyArray<CoreFunctionId>;
			readonly sites: Array<{
				readonly caller: CoreFunctionId;
				readonly instruction: CoreInstructionId;
			}>;
		}
	>();
	for (const caller of liveFunctions) {
		const fn = program.function(caller);
		for (const site of summaries.targets.outgoing(caller)) {
			const target =
				site.targets.functions.length === 1 ? site.targets.functions[0]! : undefined;
			if (
				target === undefined ||
				target === caller ||
				site.open ||
				!fn.isInstructionLive(site.instruction) ||
				fn.instructionOpcodeName(site.instruction) !== "call" ||
				fn.instructionAttributes(site.instruction)[
					CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE
				] === true ||
				site.arguments === undefined
			)
				continue;
			const targetFn = program.function(target);
			let scope = scopes.get(target);
			if (scope === undefined) {
				scope = callbackSpecializationScope(targetFn);
				scopes.set(target, scope);
			}
			if (scope === "unsupported") continue;
			const escapes = summaries.summary(target)?.parameterEscape;
			const held: Array<string> = [];
			const closures: Array<CoreFunctionId> = [];
			for (let parameter = 0; parameter < targetFn.parameterCount; parameter++) {
				const argument = site.arguments[parameter];
				// Inside a clone, a helper that only omitting sites call sees the omitted
				// parameter as undefined, so the loop it guards folds and the helper inlines.
				if (
					parameter >= site.arguments.length &&
					clones.has(caller) &&
					!clones.has(target) &&
					targetFn.liveStorageCounts().instructions <=
						OMITTED_PARAMETER_CLONE_INSTRUCTIONS &&
					omittedParameterTested(targetFn, parameter)
				)
					held.push(`${parameter}:omitted`);
				if (
					argument === undefined ||
					escapes?.[parameter] !== "invoked" ||
					!callbackUseRepeats(program, summaries, targetFn, parameter)
				)
					continue;
				const closure = coreCalleeTargetsSingleFunction(
					summaries.targets.targets(caller, argument),
				);
				// A clone's parameters are already exact; cloning it again would only duplicate it.
				if (
					closure === undefined ||
					coreCalleeTargetsSingleFunction(
						summaries.targets.targets(
							target,
							targetFn.kernel.functionParameter(parameter),
						),
					) !== undefined
				)
					continue;
				held.push(`${parameter}:${closure}`);
				closures.push(closure);
			}
			if (held.length === 0) continue;
			if (
				scope === "scoped" &&
				ancestorCaptureContext(
					program,
					cells,
					fn,
					site.callee,
					site.instruction,
					target,
				) === undefined
			)
				continue;
			const signature = `${target}|${held.join(",")}`;
			const group = groups.get(signature) ?? { target, closures, sites: [] };
			group.sites.push({ caller, instruction: site.instruction });
			groups.set(signature, group);
		}
	}
	// A clone grows the program by one copy of its target, whichever sites share it.
	const candidateKey = (candidate: {
		readonly site: CoreInstructionId;
		readonly targets: ReadonlyArray<CoreFunctionId>;
	}) => `${candidate.site}|${candidate.targets.join(",")}`;
	const bySite = new Map<string, string>();
	for (const [signature, group] of groups) {
		const targetFn = program.function(group.target);
		const cost = targetFn.liveStorageCounts().instructions;
		const representative = group.sites[0]!.instruction;
		const specializingClone = group.sites.some((site) => clones.has(site.caller));
		const callbackExposure = clampCoreOptimizationLimit(
			coreOptimizationPolicy.heldCallbackExposure({
				callbacks: group.closures.length,
				specializingClone,
			}),
			255,
		);
		const offered = service.offer({
			kind: "callback-specialization",
			caller: group.target,
			site: representative,
			revision: summaries.version(group.target),
			// A clone pays off once the callees it forwards its closures to are specialized too.
			priorityClass: specializingClone ? 1 : 2,
			// Each shared site stops dispatching to every held closure once per consumer loop iteration.
			priorityScore: inlinePriorityScore(
				group.sites.length * (1 + group.closures.length * callbackExposure),
				cost,
				0,
			),
			targets: [group.target, ...group.closures],
			generatedCodeCost: cost,
			compilerWorkCost: cost + targetFn.valueCapacity,
			// Sites are another function's instructions; the variant cap bounds expansion instead.
			expansive: false,
		});
		if (offered)
			bySite.set(
				candidateKey({
					site: representative,
					targets: [group.target, ...group.closures],
				}),
				signature,
			);
	}
	const changed = new Set<CoreFunctionId>();
	for (
		let candidate = service.next();
		candidate !== undefined;
		candidate = service.next()
	) {
		const signature = bySite.get(candidateKey(candidate));
		const group = signature === undefined ? undefined : groups.get(signature);
		if (group === undefined) throw new Error("Unexpected callback specialization");
		const decline = service.admit(candidate, limits);
		if (decline !== undefined) {
			service.recordDeclined(decline);
			continue;
		}
		if ((variantsPerTarget.get(group.target) ?? 0) >= CALLBACK_SPECIALIZATION_VARIANTS) {
			service.recordDeclined("expansion-limit");
			continue;
		}
		const variant = cloneCoreFunction(program, program.function(group.target));
		clones.add(variant);
		variantsPerTarget.set(group.target, (variantsPerTarget.get(group.target) ?? 0) + 1);
		changed.add(variant);
		const editors = new Map<CoreFunctionId, CoreEditor>();
		for (const { caller, instruction } of group.sites) {
			const fn = program.function(caller);
			const editor = editors.get(caller) ?? CoreEditor.open(program, caller);
			editors.set(caller, editor);
			const operands = materializeInstructionOperands(fn, instruction);
			operands[0] = editor.insertInstruction(
				fn.instructionBlock(instruction),
				instruction,
				"createFunction",
				[],
				{
					attributes: { functionIndex: variant },
					sourcePosition: fn.instructionSourcePosition(instruction),
				},
			).outputs[0]!;
			editor.replaceOperands(instruction, operands);
			changed.add(caller);
		}
		for (const editor of editors.values()) editor.commit();
		service.recordApplied(candidate);
	}
	return [...changed];
}

const CLOSURE_FACTORY_OPCODES: ReadonlySet<string> = new Set([
	"loadCaptured",
	"storeCaptured",
	"createFunction",
]);

interface CaptureReferenceIndex {
	/** Functions with an instruction naming each function index, other than creating it. */
	readonly referrers: ReadonlyMap<number, ReadonlySet<CoreFunctionId>>;
	readonly creators: ReadonlyMap<number, ReadonlySet<CoreFunctionId>>;
}

function captureReferenceIndex(program: CoreProgram): CaptureReferenceIndex {
	const referrers = new Map<number, Set<CoreFunctionId>>();
	const creators = new Map<number, Set<CoreFunctionId>>();
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		for (const instruction of fn.instructionIds()) {
			if (fn.instructionKind(instruction) !== "operation") continue;
			const target = fn.instructionAttributes(instruction).functionIndex;
			if (typeof target !== "number") continue;
			const index =
				fn.instructionOpcodeName(instruction) === "createFunction" ? creators : referrers;
			const functions = index.get(target) ?? new Set<CoreFunctionId>();
			functions.add(functionId);
			index.set(target, functions);
		}
	}
	return { referrers, creators };
}

/**
 * A small function that only creates closures over its own scope, which nothing
 * else reads. Cloning it with those closures gives each clone cells of its own.
 */
function closureFactoryMembers(
	program: CoreProgram,
	factory: CoreFunctionStore,
	references: () => CaptureReferenceIndex,
): ReadonlyArray<CoreFunctionId> | undefined {
	if (
		factory.metadata.capturedCount === 0 ||
		factory.metadata.isClassConstructor ||
		factory.metadata.isDerivedConstructor ||
		factory.metadata.mappedArguments ||
		factory.liveStorageCounts().instructions > CALLBACK_SPECIALIZATION_MAX_INSTRUCTIONS ||
		!coreFunctionIsCloneable(factory)
	)
		return undefined;
	const members = new Set<CoreFunctionId>();
	const ownsEveryAccess = (fn: CoreFunctionStore, creates: boolean): boolean => {
		for (const instruction of fn.instructionIds()) {
			const header = fn.instructionHeader(instruction);
			if (typeof header === "string") continue;
			const opcode = header.opcode;
			if (CALLBACK_SPECIALIZATION_EXCLUDED_OPCODES.has(opcode)) return false;
			if (CAPTURE_ENVIRONMENT_REBINDS.has(opcode) || opcode === "createPrivateNames")
				return false;
			if (!CLOSURE_FACTORY_OPCODES.has(opcode)) continue;
			const target = fn.instructionAttributes(instruction).functionIndex;
			if (opcode !== "createFunction") {
				if (target !== factory.id) return false;
			} else if (!creates || typeof target !== "number") {
				return false;
			} else {
				members.add(target as CoreFunctionId);
			}
		}
		return true;
	};
	if (!ownsEveryAccess(factory, true) || members.size === 0) return undefined;
	for (const member of members) {
		const fn = program.function(member);
		if (
			member === factory.id ||
			fn.metadata.capturedCount !== 0 ||
			fn.liveStorageCounts().instructions > CALLBACK_SPECIALIZATION_MAX_INSTRUCTIONS ||
			!coreFunctionIsCloneable(fn) ||
			!ownsEveryAccess(fn, false)
		)
			return undefined;
	}
	const { referrers, creators } = references();
	for (const referrer of referrers.get(factory.id) ?? [])
		if (referrer !== factory.id && !members.has(referrer)) return undefined;
	for (const member of members)
		for (const creator of creators.get(member) ?? [])
			if (creator !== factory.id) return undefined;
	return [...members].sort((left, right) => left - right);
}

/** Captured slots of `factory` that a member calls, or reads `call` or `apply` from. */
function closureFactoryInvokedSlots(
	program: CoreProgram,
	factory: CoreFunctionId,
	members: ReadonlyArray<CoreFunctionId>,
): ReadonlySet<number> {
	const slots = new Set<number>();
	for (const member of members) {
		const fn = program.function(member);
		for (const instruction of fn.instructionIds()) {
			if (
				fn.instructionKind(instruction) !== "operation" ||
				fn.instructionOpcodeName(instruction) !== "loadCaptured"
			)
				continue;
			const attributes = fn.instructionAttributes(instruction);
			if (attributes.functionIndex !== factory || typeof attributes.index !== "number")
				continue;
			const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
			for (
				let use = fn.kernel.valueFirstUse(value);
				use >= 0;
				use = fn.kernel.useNext(use)
			) {
				if (fn.kernel.useLive(use) === 0) continue;
				const consumer = coreInstructionId(fn.kernel.useInstruction(use));
				const header = fn.instructionHeader(consumer);
				if (typeof header === "string") continue;
				const opcode = header.opcode;
				const first =
					fn.kernel.operandAt(fn.kernel.instructionOperandStart(consumer)) === value;
				const name =
					opcode === "loadPropertyStatic"
						? String.fromCharCode(
								...(program.stringConstants[
									fn.instructionAttributes(consumer).stringIndex as number
								] ?? []),
							)
						: undefined;
				if (first && (opcode === "call" || name === "call" || name === "apply"))
					slots.add(attributes.index);
			}
		}
	}
	return slots;
}

/** Parameters `factory` stores into the captured slots in `slots`. */
function closureFactoryParameterSlots(
	factory: CoreFunctionStore,
	slots: ReadonlySet<number>,
): ReadonlySet<number> {
	const parameters = new Set<number>();
	for (const instruction of factory.instructionIds()) {
		if (
			factory.instructionKind(instruction) !== "operation" ||
			factory.instructionOpcodeName(instruction) !== "storeCaptured" ||
			!slots.has(factory.instructionAttributes(instruction).index as number)
		)
			continue;
		const value = factory.kernel.operandAt(
			factory.kernel.instructionOperandStart(instruction),
		);
		for (let parameter = 0; parameter < factory.parameterCount; parameter++)
			if (factory.kernel.functionParameter(parameter) === value)
				parameters.add(parameter);
	}
	return parameters;
}

function retargetCapturedOwner(
	program: CoreProgram,
	functionId: CoreFunctionId,
	owner: CoreFunctionId,
	clone: CoreFunctionId,
	members: ReadonlyMap<CoreFunctionId, CoreFunctionId>,
): void {
	const fn = program.function(functionId);
	const editor = CoreEditor.open(program, functionId);
	for (const instruction of [...fn.instructionIds()]) {
		const header = fn.instructionHeader(instruction);
		if (typeof header === "string") continue;
		const opcode = header.opcode;
		if (!CLOSURE_FACTORY_OPCODES.has(opcode)) continue;
		const attributes = fn.instructionAttributes(instruction);
		const target = attributes.functionIndex as CoreFunctionId;
		const next =
			opcode === "createFunction"
				? members.get(target)
				: target === owner
					? clone
					: undefined;
		if (next === undefined) continue;
		editor.replaceInstruction(
			instruction,
			opcode,
			materializeInstructionOperands(fn, instruction),
			{
				attributes: { ...attributes, functionIndex: next },
				sourcePosition: fn.instructionSourcePosition(instruction),
				effectRefinement: fn.instructionEffectRefinement(instruction),
			},
		);
	}
	editor.commit();
}

/**
 * Clones a closure factory, with the closures it creates, for callers that pass it
 * exact callbacks its closures invoke. Each clone's captured cells then hold only
 * its callers' callbacks, which its closures can call directly or inline.
 */
function specializeCoreClosureFactories(
	program: CoreProgram,
	summaries: CoreProgramSummaries,
	service: CoreTransformCandidateService,
	limits: CoreTransformBudgetLimits,
	liveFunctions: ReadonlySet<CoreFunctionId>,
	variantsPerTarget: Map<CoreFunctionId, number>,
	clones: Set<CoreFunctionId>,
): ReadonlyArray<CoreFunctionId> {
	if (!summaries.targets.sourceClosed) return [];
	let index: CaptureReferenceIndex | undefined;
	const references = () => (index ??= captureReferenceIndex(program));
	const factories = new Map<
		CoreFunctionId,
		| {
				readonly members: ReadonlyArray<CoreFunctionId>;
				readonly parameters: ReadonlySet<number>;
		  }
		| undefined
	>();
	const groups = new Map<
		string,
		{
			readonly target: CoreFunctionId;
			readonly members: ReadonlyArray<CoreFunctionId>;
			readonly closures: ReadonlyArray<CoreFunctionId>;
			readonly sites: Array<{
				readonly caller: CoreFunctionId;
				readonly instruction: CoreInstructionId;
				readonly callee: CoreValueId;
				readonly guarded: boolean;
			}>;
		}
	>();
	for (const caller of liveFunctions) {
		const fn = program.function(caller);
		for (const site of summaries.targets.outgoing(caller)) {
			// A callee that may also be a non-function is guarded by its function index.
			const target =
				site.targets.functions.length === 1 &&
				!site.targets.opaque &&
				!site.targets.anyScript
					? site.targets.functions[0]!
					: undefined;
			// A clone's cells already hold only its callers' callbacks.
			if (
				target === undefined ||
				target === caller ||
				clones.has(target) ||
				site.arguments === undefined ||
				!fn.isInstructionLive(site.instruction) ||
				!coreGuardableCall(fn, site.instruction)
			)
				continue;
			if (!factories.has(target)) {
				const members = closureFactoryMembers(
					program,
					program.function(target),
					references,
				);
				factories.set(
					target,
					members === undefined
						? undefined
						: {
								members,
								parameters: closureFactoryParameterSlots(
									program.function(target),
									closureFactoryInvokedSlots(program, target, members),
								),
							},
				);
			}
			const factory = factories.get(target);
			if (factory === undefined) continue;
			const held: Array<string> = [];
			const closures: Array<CoreFunctionId> = [];
			for (const parameter of [...factory.parameters].sort(
				(left, right) => left - right,
			)) {
				const argument = site.arguments[parameter];
				const closure =
					argument === undefined
						? undefined
						: coreCalleeTargetsSingleFunction(
								summaries.targets.targets(caller, argument),
							);
				if (closure === undefined) continue;
				held.push(`${parameter}:${closure}`);
				closures.push(closure);
			}
			if (held.length === 0) continue;
			const signature = `${target}|${held.join(",")}`;
			const group = groups.get(signature) ?? {
				target,
				members: factory.members,
				closures,
				sites: [],
			};
			group.sites.push({
				caller,
				instruction: site.instruction,
				callee: site.callee,
				guarded: site.open,
			});
			groups.set(signature, group);
		}
	}
	const candidateKey = (candidate: {
		readonly site: CoreInstructionId;
		readonly targets: ReadonlyArray<CoreFunctionId>;
	}) => `${candidate.site}|${candidate.targets.join(",")}`;
	const bySite = new Map<string, string>();
	for (const [signature, group] of groups) {
		const cost = [group.target, ...group.members].reduce(
			(total, functionId) =>
				total + program.function(functionId).liveStorageCounts().instructions,
			0,
		);
		const representative = group.sites[0]!.instruction;
		const offered = service.offer({
			kind: "callback-specialization",
			caller: group.target,
			site: representative,
			revision: summaries.version(group.target),
			priorityClass: 2,
			priorityScore: inlinePriorityScore(
				group.sites.length * (1 + group.closures.length),
				cost,
				0,
			),
			targets: [group.target, ...group.closures],
			...(group.sites.some((site) => site.guarded)
				? { targetSetKind: "open-hints" as const }
				: {}),
			generatedCodeCost: cost,
			compilerWorkCost: cost + program.function(group.target).valueCapacity,
			expansive: false,
		});
		if (offered)
			bySite.set(
				candidateKey({
					site: representative,
					targets: [group.target, ...group.closures],
				}),
				signature,
			);
	}
	const changed = new Set<CoreFunctionId>();
	for (
		let candidate = service.next();
		candidate !== undefined;
		candidate = service.next()
	) {
		const signature = bySite.get(candidateKey(candidate));
		const group = signature === undefined ? undefined : groups.get(signature);
		if (group === undefined) throw new Error("Unexpected closure factory specialization");
		const decline = service.admit(candidate, limits);
		if (decline !== undefined) {
			service.recordDeclined(decline);
			continue;
		}
		if ((variantsPerTarget.get(group.target) ?? 0) >= CALLBACK_SPECIALIZATION_VARIANTS) {
			service.recordDeclined("expansion-limit");
			continue;
		}
		const sites = group.sites.filter(
			({ caller, instruction, callee }) =>
				program.function(caller).isInstructionLive(instruction) &&
				program
					.function(caller)
					.kernel.operandAt(
						program.function(caller).kernel.instructionOperandStart(instruction),
					) === callee,
		);
		if (sites.length === 0) {
			service.recordDeclined("unsupported-graph");
			continue;
		}
		const variant = cloneCoreFunction(program, program.function(group.target));
		const members = new Map(
			group.members.map(
				(member) =>
					[member, cloneCoreFunction(program, program.function(member))] as const,
			),
		);
		for (const functionId of [variant, ...members.values()]) {
			retargetCapturedOwner(program, functionId, group.target, variant, members);
			clones.add(functionId);
			changed.add(functionId);
		}
		variantsPerTarget.set(group.target, (variantsPerTarget.get(group.target) ?? 0) + 1);
		const editors = new Map<CoreFunctionId, CoreEditor>();
		for (const { caller, instruction, guarded } of sites) {
			const fn = program.function(caller);
			const editor = editors.get(caller) ?? CoreEditor.open(program, caller);
			editors.set(caller, editor);
			changed.add(caller);
			if (guarded) {
				expandCoreFunctionIndexCall(fn, editor, instruction, group.target, variant);
				continue;
			}
			const operands = materializeInstructionOperands(fn, instruction);
			operands[0] = editor.insertInstruction(
				fn.instructionBlock(instruction),
				instruction,
				"createFunction",
				[],
				{
					attributes: { functionIndex: variant },
					sourcePosition: fn.instructionSourcePosition(instruction),
				},
			).outputs[0]!;
			editor.replaceOperands(instruction, operands);
			changed.add(caller);
		}
		for (const editor of editors.values()) editor.commit();
		service.recordApplied(candidate);
	}
	return [...changed];
}

/**
 * Calls `f` directly from `f.call(...)` sites, from `f.apply(...)` sites with an array
 * literal and from calls of what `f.bind(...)` returned. A private literal can
 * forward to any callable after checking the loaded apply. Other rewrites need
 * nominated script targets. A binding that holds what `f.bind(...)` returned calls the bound
 * function's target behind a guard on the callee.
 */
function devirtualizeCoreFunctionPrototypeCalls(
	program: CoreProgram,
	summaries: CoreProgramSummaries,
	liveFunctions: ReadonlySet<CoreFunctionId>,
): { readonly changed: ReadonlyArray<CoreFunctionId>; readonly instructions: number } {
	const changed: Array<CoreFunctionId> = [];
	let instructions = 0;
	const bindingWrites = coreBindingWrites(program, liveFunctions);
	const singleTarget = (functionId: CoreFunctionId, value: CoreValueId) => {
		const { functions } = summaries.targets.targets(functionId, value);
		return functions.length === 1 ? functions[0] : undefined;
	};
	for (const caller of liveFunctions) {
		const fn = program.function(caller);
		if (fn.isAsync || fn.isGenerator) continue;
		let editor: CoreEditor | undefined;
		for (const site of [...fn.instructionIds()]) {
			if (!fn.isInstructionLive(site)) continue;
			const call = coreFunctionPrototypeCall(program, fn, site);
			const bound =
				call === undefined ? coreBoundFunctionCall(program, fn, site) : undefined;
			const applied =
				call === undefined && bound === undefined
					? coreAppliedFunctionCall(program, fn, site)
					: undefined;
			const rewrite = call ?? bound ?? applied;
			if (rewrite === undefined) {
				const binding = coreBoundBindingCall(
					program,
					fn,
					site,
					bindingWrites,
					singleTarget,
				);
				if (binding === undefined) continue;
				editor ??= CoreEditor.open(program, caller);
				instructions += expandCoreBoundBindingCall(
					fn,
					editor,
					site,
					binding,
				).instructionsIntroduced;
				continue;
			}
			if (
				applied === undefined &&
				summaries.targets.targets(caller, rewrite.target).functions.length === 0
			)
				continue;
			editor ??= CoreEditor.open(program, caller);
			instructions += (
				bound !== undefined
					? expandCoreBoundFunctionCall(fn, editor, site, bound)
					: applied !== undefined
						? expandCoreAppliedFunctionCall(fn, editor, site, applied)
						: expandCoreFunctionPrototypeCall(fn, editor, site, rewrite)
			).instructionsIntroduced;
		}
		if (editor === undefined) continue;
		editor.commit();
		changed.push(caller);
	}
	return { changed, instructions };
}

export function discoverCoreCrossCallCandidates(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	summaries: CoreProgramSummaries,
	service: CoreTransformCandidateService,
	readValueKinds: () => CoreProgramValueKinds,
	liveFunctions: ReadonlySet<CoreFunctionId>,
	functions: Iterable<CoreFunctionId> = program.functionIds(),
	readAccessors = true,
	accessorWork?: CoreReadAccessorWork,
	clones: ReadonlySet<CoreFunctionId> = new Set(),
	instanceMethodHints = coreInstanceMethodHints(program, analyses.compilationContext),
): void {
	const fieldEntryNominees = nativeFieldEntryNominees(program, liveFunctions);
	discoveredCapturedCellWrites.delete(program);
	discoveredSingleActivations.delete(program);
	discoveredDerivedConstructs.delete(program);
	const singleActivations = () => {
		let once = discoveredSingleActivations.get(program);
		if (once === undefined) {
			once = coreSingleActivationFunctions(program, analyses.compilationContext);
			discoveredSingleActivations.set(program, once);
		}
		return once;
	};
	const capturedCells = () => {
		let cells = discoveredCapturedCellWrites.get(program);
		if (cells === undefined) {
			cells = capturedCellWrites(program, summaries.targets.sourceClosed);
			discoveredCapturedCellWrites.set(program, cells);
		}
		return cells;
	};
	discoveredGlobalSlotUses.delete(program);
	// Unseen reads of a closed program's slots would make a moved body a copy.
	const globalSlotUses = () => {
		const context = analyses.compilationContext;
		if (
			context.facts.closure.sourceClosure.kind !== "known" ||
			unconfinedDynamicCode(context.facts)
		)
			return undefined;
		let discovered = discoveredGlobalSlotUses.get(program);
		if (discovered === undefined) {
			discovered = { uses: coreGlobalSlotUses(program), context };
			discoveredGlobalSlotUses.set(program, discovered);
		}
		return discovered;
	};
	const privateNames = coreModulePrivateNames(program, analyses.compilationContext);
	readAccessorInputs.set(program, {
		names: privateNames,
		hints: instanceMethodHints,
		work: accessorWork,
	});
	// Discovery edits no function, so an expansion without a capture context or a held
	// callback depends only on its target, invocation, argument count and strictness.
	const inlineTargets = new Map<string, InlineTarget | undefined>();
	try {
		for (const functionId of functions) {
			offerFunctionCandidates(
				program,
				analyses,
				summaries,
				service,
				readValueKinds,
				functionId,
				instanceMethodHints,
				fieldEntryNominees,
				capturedCells,
				singleActivations,
				globalSlotUses,
				privateNames,
				inlineTargets,
				readAccessors,
				accessorWork,
				clones,
			);
		}
	} finally {
		// A retained flow would keep its function, and so its program, alive between builds.
		latestExceptionalControlFlow = undefined;
	}
}

function expandCapturedPrefix(
	program: CoreProgram,
	candidate: CoreTransformCandidate,
	prefix: CoreCapturedPrefix,
	callback: InlineTarget,
	creation: CoreInstructionId,
	guarded: boolean,
): AppliedTransform {
	const { caller: callerId, site } = candidate;
	const caller = program.function(callerId);
	const target = program.function(candidate.targets[0]!);
	const editor = CoreEditor.open(program, callerId);
	const block = caller.instructionBlock(site);
	const position = caller.instructionSourcePosition(site);
	const result = materializeInstructionResults(caller, site)[0]!;
	const resultRepresentation = caller.valueRepresentation(result);
	const sourcePositions = inlineSourcePositions(
		program,
		editor,
		target.id,
		position,
		prefix.instructions,
		target,
	);
	const split = splitGuardedCall(caller, editor, site);
	const entry = guarded
		? split.test(
				split.append(block, "guardFunctionIndex", [split.operands[0]!], {
					functionIndex: target.id,
				}),
			)
		: block;
	const blocks = new Map<CoreBlockId, CoreBlockId>([[target.entry, entry]]);
	for (const source of prefix.blocks)
		if (source !== target.entry) blocks.set(source, split.createBlock());

	const successor = (destination: CoreBlockId): CoreEdge => ({
		block: destination,
		arguments: [],
	});
	let introduced = 0;
	const values = new Map<CoreValueId, CoreValueId>();
	for (let i = 0; i < target.parameterCount; i++)
		values.set(target.kernel.functionParameter(i), split.operands[2 + i]!);
	const edge = (input: CoreEdge): CoreEdge =>
		successor(blocks.get(input.block) ?? split.fallback);
	let fastCall: CoreInstructionId | undefined;
	const included = new Set(prefix.instructions);
	for (const source of prefix.blocks) {
		let output = blocks.get(source)!;
		for (const instruction of target.bodyInstructionIds(source)) {
			if (!included.has(instruction)) continue;
			const opcode = target.instructionOpcodeName(instruction);
			const inputs = materializeInstructionOperands(target, instruction).map((value) =>
				values.get(value)!,
			);
			const results = materializeInstructionResults(target, instruction);
			const attributes = target.instructionAttributes(instruction);
			const sourcePosition = sourcePositions.get(instruction);
			if (opcode === "loadPropertyStatic") {
				const unusedKey = editor.appendInstruction(output, "createUndefined", [], {
					sourcePosition,
				}).outputs[0]!;
				const [value, found] = editor.appendInstruction(
					output,
					"probeRead",
					[inputs[0]!, unusedKey],
					{
						attributes: { readKind: "named", stringIndex: attributes.stringIndex },
						outputRepresentations: ["boxed", "boolean"],
						sourcePosition,
					},
				).outputs;
				values.set(results[0]!, value!);
				const hit = split.createBlock();
				editor.setTerminator(output, {
					kind: "branch",
					condition: found!,
					consequent: successor(hit),
					alternate: successor(split.fallback),
					sourcePosition,
				});
				output = hit;
				introduced += 2;
				continue;
			}
			const cloned = editor.appendInstruction(output, opcode, inputs, {
				outputCount: results.length,
				outputRepresentations: results.map((value) => target.valueRepresentation(value)),
				attributes: coreUnscopedInstructionAttributes(attributes),
				sourcePosition,
			});
			for (const [index, value] of results.entries())
				values.set(value, cloned.outputs[index]!);
			if (instruction === prefix.callback) fastCall = cloned.instruction;
			introduced++;
		}
		const exit = coreTerminatorInput(target, target.blockTerminator(source));
		if (exit.kind === "jump") {
			editor.setTerminator(output, {
				kind: "jump",
				edge: edge(exit.edge),
				sourcePosition: position,
			});
		} else if (exit.kind === "branch") {
			editor.setTerminator(output, {
				kind: "branch",
				condition: values.get(exit.condition)!,
				consequent: edge(exit.consequent),
				alternate: edge(exit.alternate),
				sourcePosition: position,
			});
		} else if (exit.kind === "return") {
			let value = values.get(exit.value)!;
			if (caller.valueRepresentation(value) !== resultRepresentation) {
				value = editor.appendInstruction(output, "move", [value], {
					outputRepresentations: [resultRepresentation],
					sourcePosition: position,
				}).outputs[0]!;
				introduced++;
			}
			split.finish(output, value);
		}
	}
	const applied = applyLinearInline(
		program,
		{ ...candidate, site: fastCall!, targets: [callback.function.id] },
		editor,
		callback,
	);
	if (applied === undefined)
		throw new Error("Validated captured prefix callback could not inline");

	// The unobserved fresh closure still binds the caller's environment on a miss.
	editor.moveInstruction(creation, split.fallback, site);
	editor.commit();
	return {
		instructionsIntroduced:
			introduced + split.instructionsIntroduced() + applied.instructionsIntroduced,
		blocksIntroduced: split.blocksIntroduced() + applied.blocksIntroduced,
	};
}

function specializeCoreCapturedPrefixes(
	program: CoreProgram,
	summaries: CoreProgramSummaries,
	service: CoreTransformCandidateService,
	limits: CoreTransformBudgetLimits,
	liveFunctions: ReadonlyArray<CoreFunctionId>,
): {
	readonly changed: ReadonlyArray<CoreFunctionId>;
	readonly instructions: number;
	readonly blocks: number;
} {
	const changed = new Set<CoreFunctionId>();
	let instructions = 0;
	let blocks = 0;
	const prefixes = new Map<CoreFunctionId, CoreCapturedPrefix | undefined>();
	for (const callerId of liveFunctions) {
		const caller = program.function(callerId);
		if (!caller.metadata.strict || caller.isAsync || caller.isGenerator) continue;
		for (const site of summaries.targets.outgoing(callerId)) {
			const target = site.targets.functions[0];
			if (
				target === undefined ||
				site.targets.functions.length !== 1 ||
				target === callerId ||
				changed.has(target) ||
				site.arguments === undefined ||
				!caller.isInstructionLive(site.instruction) ||
				!coreGuardableCall(caller, site.instruction)
			)
				continue;
			const fn = program.function(target);
			if (fn.metadata.capturedCount === 0 || site.arguments.length < fn.parameterCount)
				continue;
			if (!prefixes.has(target)) {
				const prefix = planCoreCapturedPrefix(fn);
				const recursive =
					prefix !== undefined &&
					summaries.targets
						.outgoing(target)
						.some((edge) => edge.targets.functions.includes(target));
				prefixes.set(target, recursive ? undefined : prefix);
			}
			const prefix = prefixes.get(target);
			if (prefix === undefined) continue;
			const argument = site.arguments[prefix.callbackParameter]!;
			const callbackTarget = coreDirectCreatedFunction(caller, argument);
			if (
				callbackTarget === undefined ||
				callbackTarget === callerId ||
				callbackTarget === target ||
				changed.has(callbackTarget) ||
				caller.valueUseCount(argument) !== 1
			)
				continue;
			const callbackContext = directCaptureContext(
				caller,
				argument,
				site.instruction,
				callbackTarget,
			);
			if (callbackContext === undefined) continue;
			const callbackArity = positionalArgumentCount(fn, prefix.callback);
			if (callbackArity === undefined) continue;
			const callback = inlineTarget(
				program,
				caller,
				callbackTarget,
				"call",
				callbackContext,
				undefined,
				callbackArity,
			);
			const result = materializeInstructionResults(caller, site.instruction)[0]!;
			const fastResult = materializeInstructionResults(fn, prefix.callback)[0]!;
			if (
				callback === undefined ||
				!canBridgeInlineResult(
					fn.valueRepresentation(fastResult),
					caller.valueRepresentation(result),
				) ||
				callback.returnValues.some(
					(value) =>
						!canBridgeInlineResult(
							callback.function.valueRepresentation(value),
							fn.valueRepresentation(fastResult),
						),
				)
			)
				continue;
			const cost =
				prefix.instructions.length +
				prefix.blocks.length +
				2 * prefix.probes +
				callback.instructions.length +
				callback.blocks.length +
				(site.open ? 1 : 0);
			const candidate = {
				kind: "inline",
				caller: callerId,
				site: site.instruction,
				revision: caller.version("body"),
				priorityClass: 1,
				priorityScore: -cost,
				targets: [target],
				generatedCodeCost: cost,
				compilerWorkCost: 2 * cost + callback.function.valueCapacity,
				expansive: true,
			} as const;
			if (!service.consider(candidate)) continue;
			const decline = service.admit(candidate, limits);
			if (decline !== undefined) {
				service.recordDeclined(decline);
				continue;
			}
			const applied = expandCapturedPrefix(
				program,
				candidate,
				prefix,
				callback,
				coreInstructionId(caller.kernel.valueDefinitionOwner(argument)),
				site.open,
			);
			service.recordApplied(candidate);
			instructions += applied.instructionsIntroduced;
			blocks += applied.blocksIntroduced;
			changed.add(callerId);
		}
	}
	return { changed: [...changed], instructions, blocks };
}

function applyLinearInline(
	program: CoreProgram,
	candidate: CoreTransformCandidate,
	editor: CoreEditor,
	selectedInline?: InlineTarget,
): AppliedTransform | undefined {
	const target = candidate.targets[0];
	if (target === undefined) return undefined;
	const caller = program.function(candidate.caller);
	if (
		!caller.isInstructionLive(candidate.site) ||
		caller.instructionKind(candidate.site) !== "operation"
	)
		return undefined;
	const descriptor = caller.registry.byId(caller.instructionOpcode(candidate.site));
	if (
		descriptor.callTransfer === undefined ||
		!["call-completion", "construct-completion"].includes(descriptor.callTransfer.result)
	)
		return undefined;
	const operands = materializeInstructionOperands(caller, candidate.site);
	const callee = operands[descriptor.callTransfer.calleeOperand];
	if (callee === undefined) return undefined;
	const inline =
		selectedInline ??
		inlineTarget(
			program,
			caller,
			target,
			descriptor.callTransfer.invocation,
			applicationCaptureContext(program, caller, callee, candidate.site, target),
			undefined,
			positionalArgumentCount(caller, candidate.site),
		);
	if (inline === undefined) return undefined;
	if (inline.construction) return applyGuardedInline(program, candidate, editor, false);
	if (!inline.linear)
		return applyGuardedInline(
			program,
			candidate,
			editor,
			false,
			undefined,
			selectedInline,
		);
	const callResults = materializeInstructionResults(caller, candidate.site);
	if (callResults.length !== 1) return undefined;
	const callResult = callResults[0]!;
	const callRepresentation = caller.valueRepresentation(callResult);
	if (
		!canBridgeInlineResult(
			inline.function.valueRepresentation(inline.returnValue),
			callRepresentation,
		)
	)
		return undefined;
	const receiverIndex = descriptor.callTransfer.receiverOperand;
	const receiver = receiverIndex === undefined ? undefined : operands[receiverIndex];
	const firstArgument =
		descriptor.callTransfer.arguments.kind === "positional"
			? descriptor.callTransfer.arguments.firstOperand
			: undefined;
	if (firstArgument === undefined) return undefined;
	const arguments_ = operands.slice(firstArgument);
	if (
		receiver === undefined &&
		inline.instructions.some(
			(instruction) => inline.function.instructionOpcodeName(instruction) === "loadThis",
		)
	)
		return undefined;
	const block = caller.instructionBlock(candidate.site);
	const callerPosition = caller.instructionSourcePosition(candidate.site);
	const sourcePositions = inlineSourcePositions(
		program,
		editor,
		target,
		callerPosition,
		inline.instructions,
		inline.function,
	);
	const values = new Map<CoreValueId, CoreValueId>();
	let introduced = 0;
	const bridgeValue = (
		value: CoreValueId,
		representation: CoreRepresentation,
		position: number | undefined,
	): CoreValueId => {
		const sourceRepresentation = caller.valueRepresentation(value);
		if (sourceRepresentation === representation) return value;
		if (!canBridgeInlineResult(sourceRepresentation, representation)) {
			throw new Error("Validated inline input became representation-incompatible");
		}
		introduced++;
		return editor.insertInstruction(block, candidate.site, "move", [value], {
			outputRepresentations: [representation],
			sourcePosition: position,
		}).outputs[0]!;
	};
	for (let index = 0; index < inline.function.parameterCount; index++) {
		const parameter = inline.function.kernel.functionParameter(index);
		const argument = arguments_[index];
		if (argument !== undefined) {
			values.set(
				parameter,
				bridgeValue(
					argument,
					inline.function.valueRepresentation(parameter),
					callerPosition,
				),
			);
			continue;
		}
		const created = editor.insertInstruction(
			block,
			candidate.site,
			"createUndefined",
			[],
			{ sourcePosition: caller.instructionSourcePosition(candidate.site) },
		);
		values.set(parameter, created.outputs[0]!);
		introduced++;
	}
	for (const inlineBlock of inline.blocks) {
		for (const [parameter, incoming] of inlineBlock.parameters) {
			const value = values.get(incoming);
			if (value === undefined)
				throw new Error("Validated inline edge has no caller value");
			values.set(parameter, value);
		}
		for (const instruction of inlineBlock.instructions) {
			const opcode = inline.function.instructionOpcodeName(instruction);
			const captured = inline.captureValues.get(instruction);
			if (captured !== undefined) {
				const output = materializeInstructionResults(inline.function, instruction)[0]!;
				values.set(
					output,
					bridgeValue(
						captured,
						inline.function.valueRepresentation(output),
						sourcePositions.get(instruction),
					),
				);
				continue;
			}
			if (opcode === "loadArgument") {
				const output = materializeInstructionResults(inline.function, instruction)[0];
				const index = inline.function.instructionAttributes(instruction).index;
				if (
					output === undefined ||
					typeof index !== "number" ||
					!Number.isSafeInteger(index) ||
					index < 0
				)
					return undefined;
				const argument = arguments_[index];
				if (argument !== undefined) {
					values.set(
						output,
						bridgeValue(
							argument,
							inline.function.valueRepresentation(output),
							sourcePositions.get(instruction),
						),
					);
					continue;
				}
				const created = editor.insertInstruction(
					block,
					candidate.site,
					"createUndefined",
					[],
					{ sourcePosition: sourcePositions.get(instruction) },
				);
				values.set(output, created.outputs[0]!);
				introduced++;
				continue;
			}
			if (opcode === "loadArgumentCount") {
				const output = materializeInstructionResults(inline.function, instruction)[0];
				if (output === undefined) return undefined;
				const created = editor.insertInstruction(
					block,
					candidate.site,
					"createNumber",
					[],
					{
						attributes: { value: arguments_.length },
						sourcePosition: sourcePositions.get(instruction),
					},
				);
				values.set(output, created.outputs[0]!);
				introduced++;
				continue;
			}
			if (opcode === "loadStaticArgument") {
				const [output, fallback] = materializeInstructionResults(
					inline.function,
					instruction,
				);
				const [direct, unmade] = materializeInstructionOperands(
					inline.function,
					instruction,
				);
				const index = inline.function.instructionAttributes(instruction).index;
				const value = direct === undefined ? undefined : values.get(direct);
				const state = unmade === undefined ? undefined : values.get(unmade);
				if (
					output === undefined ||
					fallback === undefined ||
					value === undefined ||
					state === undefined ||
					typeof index !== "number" ||
					index >= arguments_.length
				)
					return undefined;
				values.set(
					output,
					bridgeValue(
						value,
						inline.function.valueRepresentation(output),
						sourcePositions.get(instruction),
					),
				);
				values.set(fallback, state);
				continue;
			}
			if (opcode === "loadThis") {
				const output =
					inline.function.kernel.instructionResultCount(instruction) === 0
						? undefined
						: inline.function.kernel.resultAt(
								inline.function.kernel.instructionResultStart(instruction),
							);
				if (output === undefined || receiver === undefined) return undefined;
				values.set(
					output,
					bridgeValue(
						receiver,
						inline.function.valueRepresentation(output),
						sourcePositions.get(instruction),
					),
				);
				continue;
			}
			const inputStart = inline.function.kernel.instructionOperandStart(instruction);
			const inputCount = inline.function.kernel.instructionOperandCount(instruction);
			const inputs: Array<CoreValueId | undefined> = [];
			for (let index = 0; index < inputCount; index++)
				inputs.push(values.get(inline.function.kernel.operandAt(inputStart + index)));
			if (inputs.some((value) => value === undefined)) {
				throw new Error("Validated inline input has no caller value");
			}
			const forwarding =
				opcode === "callRestArguments" || opcode === "constructRestArguments";
			const outputs = materializeInstructionResults(inline.function, instruction);
			const inserted = editor.insertInstruction(
				block,
				candidate.site,
				opcode,
				forwarding
					? [...(inputs as ReadonlyArray<CoreValueId>), ...arguments_]
					: (inputs as ReadonlyArray<CoreValueId>),
				{
					outputCount: outputs.length,
					outputRepresentations: outputs.map((value) =>
						inline.function.valueRepresentation(value),
					),
					attributes: {
						...coreUnscopedInstructionAttributes(
							inline.function.instructionAttributes(instruction),
						),
						...(forwarding ? { sourceArgumentCount: arguments_.length } : {}),
					},
					sourcePosition: sourcePositions.get(instruction),
				},
			);
			introduced++;
			for (const [index, output] of outputs.entries()) {
				values.set(output, inserted.outputs[index]!);
			}
		}
	}
	let replacement = values.get(inline.returnValue);
	if (replacement === undefined) {
		throw new Error("Validated inline return has no caller value");
	}
	const replacementRepresentation = caller.valueRepresentation(replacement);
	if (!canBridgeInlineResult(replacementRepresentation, callRepresentation)) {
		throw new Error("Validated inline result became representation-incompatible");
	}
	if (replacementRepresentation !== callRepresentation) {
		const bridge = editor.insertInstruction(
			block,
			candidate.site,
			"move",
			[replacement],
			{
				outputRepresentations: [callRepresentation],
				sourcePosition: callerPosition,
			},
		);
		replacement = bridge.outputs[0]!;
		introduced++;
	}
	editor.replaceValueUses(callResult, replacement);
	editor.removeInstruction(candidate.site);
	return {
		instructionsIntroduced: introduced,
		blocksIntroduced: 0,
	};
}

function applyGuardedInline(
	program: CoreProgram,
	candidate: CoreTransformCandidate,
	editor: CoreEditor,
	guarded = true,
	synchronousCallback?: CoreSynchronousCallbackConsumer,
	selectedInline?: InlineTarget,
): AppliedTransform | undefined {
	const target = candidate.targets[0];
	if (target === undefined) return undefined;
	const caller = program.function(candidate.caller);
	if (
		!caller.isInstructionLive(candidate.site) ||
		caller.instructionKind(candidate.site) !== "operation"
	)
		return undefined;
	const descriptor = caller.registry.byId(caller.instructionOpcode(candidate.site));
	if (
		descriptor.callTransfer === undefined ||
		!["call-completion", "construct-completion"].includes(descriptor.callTransfer.result)
	)
		return undefined;
	const operands = materializeInstructionOperands(caller, candidate.site);
	const callee = operands[descriptor.callTransfer.calleeOperand];
	if (callee === undefined) return undefined;
	const provenCaptureContext =
		selectedInline === undefined
			? applicationCaptureContext(program, caller, callee, candidate.site, target)
			: undefined;
	const cells = discoveredCapturedCellWrites.get(program);
	const environmentGuard =
		selectedInline === undefined &&
		provenCaptureContext === undefined &&
		descriptor.callTransfer.invocation === "call" &&
		cells !== undefined &&
		coreCaptureOwners(program.function(target)).size > 0
			? guardedClosureTemplate(program, cells, caller, target, callee)
			: undefined;
	// Only the guard proves which scopes the copy's captured accesses reach.
	if (environmentGuard !== undefined && !guarded) return undefined;
	const inline =
		selectedInline ??
		inlineTarget(
			program,
			caller,
			target,
			descriptor.callTransfer.invocation,
			provenCaptureContext ??
				(environmentGuard === undefined
					? undefined
					: { caller, callee, site: candidate.site }),
			synchronousCallback,
			positionalArgumentCount(caller, candidate.site),
		);
	if (inline === undefined) return undefined;
	const derivedParts = derivedConstructParts(program, caller, inline, candidate.site);
	if (
		inline.construction &&
		inline.function.metadata.isDerivedConstructor &&
		!derivedParts
	)
		return undefined;
	const derivedPlan = derivedParts?.plan;
	const derivedParent = derivedParts?.parent;
	if (
		inline.construction &&
		[inline, ...(derivedParent === undefined ? [] : [derivedParent])].some(
			(source) =>
				source.function.metadata.strict !== caller.metadata.strict &&
				source.instructions.some((instruction) =>
					[
						"deleteProperty",
						"storeProperty",
						"storePropertyStatic",
						"storeSuperProperty",
					].includes(source.function.instructionOpcodeName(instruction)),
				),
		)
	)
		return undefined;
	const callResults = materializeInstructionResults(caller, candidate.site);
	if (callResults.length !== 1) return undefined;
	const callResult = callResults[0]!;
	const callRepresentation = caller.valueRepresentation(callResult);
	if (
		!inline.returnValues.every((value) =>
			canBridgeInlineResult(
				inline.function.valueRepresentation(value),
				callRepresentation,
			),
		)
	)
		return undefined;
	const receiverIndex = descriptor.callTransfer.receiverOperand;
	let receiver = receiverIndex === undefined ? undefined : operands[receiverIndex];
	const firstArgument =
		descriptor.callTransfer.arguments.kind === "positional"
			? descriptor.callTransfer.arguments.firstOperand
			: undefined;
	if (firstArgument === undefined) return undefined;
	const arguments_ = operands.slice(firstArgument);
	const block = caller.instructionBlock(candidate.site);
	const originalTerminator = caller.blockTerminator(block);
	if (caller.instructionKind(originalTerminator) === "guard") return undefined;
	const terminatorPosition = caller.instructionSourcePosition(originalTerminator);
	const callerPosition = caller.instructionSourcePosition(candidate.site);
	const sourcePositions = inlineSourcePositions(
		program,
		editor,
		target,
		callerPosition,
		inline.instructions,
		inline.function,
	);
	const tail: Array<CoreInstructionId> = [];
	for (
		let instruction = caller.instructionNext(candidate.site);
		instruction !== undefined && instruction !== originalTerminator;
		instruction = caller.instructionNext(instruction)
	)
		tail.push(instruction);
	const candidateScalarLayout =
		guarded && environmentGuard === undefined && derivedPlan === undefined
			? scalarConstructorLayout(program, inline)
			: undefined;
	const scalarLayout =
		candidateScalarLayout !== undefined &&
		candidateScalarLayout.primitiveParameterIndices.every((index) => {
			const argument = arguments_[index];
			return argument === undefined || locallyPrimitiveValue(caller, argument);
		})
			? candidateScalarLayout
			: undefined;
	const receiverStoresElided =
		scalarLayout !== undefined &&
		constructorReturnMode(inline.function, inline.returnValue) === "returned";
	const scalarConsumerPlan =
		scalarLayout === undefined
			? undefined
			: constructorConsumerPlan(
					program,
					caller,
					inline.function,
					tail,
					callResult,
					originalTerminator,
					scalarLayout,
					coreInstanceMethodHints(program),
				);
	const scalarizedReceiver =
		scalarLayout !== undefined && scalarConsumerPlan !== undefined;
	// Consumers that keep the receiver, such as a method that writes other state, need
	// an object, which the field path builds from definitions.
	const fieldsInView =
		!scalarizedReceiver &&
		!receiverStoresElided &&
		inline.construction &&
		guarded &&
		environmentGuard === undefined &&
		derivedPlan === undefined;
	const derivedStores =
		derivedParts !== undefined && guarded
			? derivedReceiverStores(program, inline, derivedParts)
			: undefined;
	// Only recorded stores give a branching parent's copy the graph it runs as.
	if (derivedParent?.linear === false && derivedStores === undefined) return undefined;
	const fieldKeys = fieldsInView
		? constructorFieldKeys(program, inline)
		: derivedStores?.fieldKeys;
	const fieldStores = fieldsInView
		? constructorReceiverStores(program, inline)
		: derivedStores?.derived;
	const fieldConsumerPlan =
		fieldKeys === undefined
			? undefined
			: derivedParts !== undefined && derivedStores !== undefined
				? derivedConstructorConsumers(
						program,
						caller,
						inline,
						derivedParts,
						derivedStores,
						tail,
						callResult,
						originalTerminator,
						coreInstanceMethodHints(program),
					)
				: constructorFieldConsumers(
						program,
						caller,
						inline,
						fieldStores,
						fieldKeys,
						tail,
						callResult,
						originalTerminator,
						coreInstanceMethodHints(program),
					);
	// A constructor that could have had a scalar receiver converts its stores only for
	// consumers the fast path clones; without them its receiver escapes either way.
	const receiverStores =
		scalarLayout === undefined || fieldConsumerPlan !== undefined
			? fieldStores
			: undefined;
	const consumerPlan = scalarConsumerPlan ?? fieldConsumerPlan;
	const layoutKeys =
		scalarLayout !== undefined && (scalarizedReceiver || receiverStoresElided)
			? scalarLayout.keyStringIndices
			: (derivedStores?.layoutKeys ??
				receiverStores?.deferred?.guardKeys ??
				(receiverStores === undefined
					? undefined
					: Object.freeze(
							[...receiverStores.stores.values()].map((store) => store.stringIndex),
						)));
	const handlerBlock = caller.kernel.blockHandlerBlock(block);
	const handlerArguments: Array<CoreValueId> = [];
	const handlerArgumentStart = caller.kernel.blockHandlerArgumentStart(block);
	const handlerArgumentCount = caller.kernel.blockHandlerArgumentCount(block);
	for (let index = 0; index < handlerArgumentCount; index++)
		handlerArguments.push(caller.kernel.handlerArgumentAt(handlerArgumentStart + index));
	const callAttributes = caller.instructionAttributes(candidate.site);
	const callRefinement = caller.instructionEffectRefinement(candidate.site);
	const fast = editor.createBlock();
	// A derived copy also takes the generic construct when its parent changed.
	const fallback =
		guarded || derivedPlan !== undefined ? editor.createBlock() : undefined;
	const joinValues = consumerPlan?.liveOut ?? [callResult];
	const join = editor.createBlock(
		joinValues.map((value) => ({
			representation: caller.valueRepresentation(value),
		})),
	);
	const joinParameterStart = caller.kernel.blockParameterStart(join);
	for (const instruction of consumerPlan?.suffix ?? tail)
		editor.moveInstruction(instruction, join);
	for (const [index, value] of joinValues.entries())
		editor.replaceValueUses(
			value,
			caller.kernel.blockParameterValue(joinParameterStart + index),
		);
	const joinedTerminator = {
		...coreTerminatorInput(caller, originalTerminator),
		...(terminatorPosition === undefined ? {} : { sourcePosition: terminatorPosition }),
	};
	editor.setTerminator(join, joinedTerminator);

	let sunkFunctionCount = 0;
	if (fallback !== undefined) {
		const fallbackOperands = [...operands];
		const sinkableArguments: Array<number> = [];
		for (let index = firstArgument; index < fallbackOperands.length; index++) {
			const argument = fallbackOperands[index]!;
			const functionIndex = coreDirectCreatedFunction(caller, argument);
			if (
				functionIndex !== undefined &&
				directCaptureContext(caller, argument, candidate.site, functionIndex) !==
					undefined
			)
				sinkableArguments.push(index);
		}
		editor.moveInstruction(candidate.site, fallback);
		for (const index of sinkableArguments) {
			const argument = fallbackOperands[index]!;
			const creation = coreInstructionId(caller.kernel.valueDefinitionOwner(argument));
			const sunk = editor.insertInstruction(
				fallback,
				candidate.site,
				"createFunction",
				[],
				{
					attributes: caller.instructionAttributes(creation),
					sourcePosition: caller.instructionSourcePosition(creation),
				},
			);
			fallbackOperands[index] = sunk.outputs[0]!;
			sunkFunctionCount++;
		}
		editor.replaceInstruction(
			candidate.site,
			caller.instructionOpcodeName(candidate.site),
			fallbackOperands,
			{
				attributes: {
					...callAttributes,
					[CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE]: true,
				},
				sourcePosition: callerPosition,
				...(callRefinement === undefined ? {} : { effectRefinement: callRefinement }),
			},
		);
		if (consumerPlan !== undefined)
			for (const instruction of consumerPlan.prefix)
				editor.moveInstruction(instruction, fallback);
		editor.setTerminator(fallback, {
			kind: "jump",
			edge: { block: join, arguments: [...joinValues] },
			sourcePosition: callerPosition,
		});
	} else editor.removeInstruction(candidate.site);

	const values = new Map<CoreValueId, CoreValueId>();
	let introduced = (guarded ? 1 : 0) + sunkFunctionCount;
	let guardedMethodValue: CoreValueId | undefined;
	// The guard proves the method only until code that could reshape the chain runs,
	// in the constructor after its last check or in the consumers before the lookup.
	const methodRecheck =
		consumerPlan?.method !== undefined &&
		(receiverStores?.disturbedAtEnd === true || consumerPlan.method.disturbed);
	if (consumerPlan?.method !== undefined) {
		guardedMethodValue = editor.appendInstruction(fast, "createFunction", [], {
			attributes: { functionIndex: consumerPlan.method.target },
			sourcePosition: caller.instructionSourcePosition(consumerPlan.method.lookup),
		}).outputs[0]!;
		introduced++;
	}
	const bridgeValue = (
		destination: CoreBlockId,
		value: CoreValueId,
		representation: CoreRepresentation,
		position: number | undefined,
	): CoreValueId => {
		const sourceRepresentation = caller.valueRepresentation(value);
		if (sourceRepresentation === representation) return value;
		if (!canBridgeInlineResult(sourceRepresentation, representation)) {
			throw new Error(
				"Validated guarded inline input became representation-incompatible",
			);
		}
		introduced++;
		return editor.appendInstruction(destination, "move", [value], {
			outputRepresentations: [representation],
			sourcePosition: position,
		}).outputs[0]!;
	};
	const clonedBlocks = new Map<CoreBlockId, CoreBlockId>([[inline.function.entry, fast]]);
	const deferred = receiverStores?.deferred;
	const deferredParameters = new Map<CoreBlockId, ReadonlyArray<CoreValueId>>();
	if (!inline.linear) {
		for (const inlineBlock of inline.blocks) {
			if (
				inlineBlock.id === inline.function.entry ||
				derivedPlan?.blocks.has(inlineBlock.id) === false
			)
				continue;
			const start = inline.function.kernel.blockParameterStart(inlineBlock.id);
			const parameters = Array.from(
				{ length: inline.function.kernel.blockParameterCount(inlineBlock.id) },
				(_, index) => inline.function.kernel.blockParameterValue(start + index),
			);
			const recorded = deferred?.entryKeys.get(inlineBlock.id) ?? [];
			const created = editor.createBlock([
				...parameters.map((value, index) => ({
					representation: inline.function.valueRepresentation(value),
					role: inline.function.blockParameterRole(
						inline.function.kernel.blockParameterStart(inlineBlock.id) + index,
					),
				})),
				...recorded.map((key) => ({
					representation: deferred!.representations.get(key)!,
				})),
			]);
			clonedBlocks.set(inlineBlock.id, created);
			deferredParameters.set(
				inlineBlock.id,
				recorded.map((_, index) =>
					caller.kernel.blockParameterValue(
						caller.kernel.blockParameterStart(created) + parameters.length + index,
					),
				),
			);
			for (const [index, value] of parameters.entries())
				values.set(
					value,
					caller.kernel.blockParameterValue(
						caller.kernel.blockParameterStart(created) + index,
					),
				);
		}
	}
	for (let index = 0; index < inline.function.parameterCount; index++) {
		const parameter = inline.function.kernel.functionParameter(index);
		const argument = arguments_[index];
		if (argument !== undefined) {
			values.set(
				parameter,
				bridgeValue(
					fast,
					argument,
					inline.function.valueRepresentation(parameter),
					callerPosition,
				),
			);
			continue;
		}
		const created = editor.appendInstruction(fast, "createUndefined", [], {
			sourcePosition: callerPosition,
		});
		values.set(parameter, created.outputs[0]!);
		introduced++;
	}
	if (
		inline.construction &&
		!receiverStoresElided &&
		!scalarizedReceiver &&
		derivedPlan === undefined
	) {
		// A guarded ordinary `new` makes the matched base constructor its own new.target.
		receiver = appendConstructReceiver(
			editor,
			fast,
			callee,
			coreConstructorSlotReserve(inline.function),
			callerPosition,
		);
		introduced++;
	}
	const emitReturn = (
		destination: CoreBlockId,
		value: CoreValueId,
		thisValue = receiver,
		valueMap = values,
		methodProven = true,
	): void => {
		const returnMode = inline.construction
			? constructorReturnMode(inline.function, value)
			: undefined;
		let result = returnMode === "receiver" ? thisValue : valueMap.get(value);
		if (result === undefined)
			throw new Error("Validated inline return has no caller value");
		// Keep the returned value's identity for field facts when the constructor is
		// proved to return an object. Receiver creation can still observe new.target.
		if (returnMode === "dynamic" && candidate.constructReturnsObject !== true) {
			if (thisValue === undefined)
				throw new Error("Validated dynamic constructor return has no receiver");
			result = editor.appendInstruction(
				destination,
				"baseConstructResult",
				[thisValue, result],
				{
					outputRepresentations: ["boxed"],
					sourcePosition: callerPosition,
				},
			).outputs[0]!;
			introduced++;
		}
		const resultRepresentation = caller.valueRepresentation(result);
		if (!canBridgeInlineResult(resultRepresentation, callRepresentation)) {
			throw new Error(
				"Validated guarded inline result became representation-incompatible",
			);
		}
		if (resultRepresentation !== callRepresentation) {
			result = editor.appendInstruction(destination, "move", [result], {
				outputRepresentations: [callRepresentation],
				sourcePosition: callerPosition,
			}).outputs[0]!;
			introduced++;
		}
		if (consumerPlan === undefined) {
			editor.setTerminator(destination, {
				kind: "jump",
				edge: { block: join, arguments: [result] },
				sourcePosition: callerPosition,
			});
			return;
		}
		const consumerValues = new Map<CoreValueId, CoreValueId>([[callResult, result]]);
		const methodValue = methodProven ? guardedMethodValue : undefined;
		const lookupIndex =
			consumerPlan.method === undefined
				? consumerPlan.prefix.length
				: consumerPlan.prefix.indexOf(consumerPlan.method.lookup);
		introduced += cloneConstructorConsumers(
			editor,
			caller,
			destination,
			consumerPlan,
			consumerPlan.prefix.slice(0, lookupIndex),
			consumerValues,
		).instructionsIntroduced;
		const joinConsumers = (block: CoreBlockId, valueMap: Map<CoreValueId, CoreValueId>) =>
			editor.setTerminator(block, {
				kind: "jump",
				edge: {
					block: join,
					arguments: consumerPlan.liveOut.map((value) => valueMap.get(value)!),
				},
				sourcePosition: callerPosition,
			});
		let lookupBlock = destination;
		if (methodValue !== undefined && methodRecheck)
			lookupBlock = recheckReceiverLayout(destination, (materialized, object) => {
				const materializedValues = new Map(consumerValues);
				materializedValues.set(
					callResult,
					bridgeValue(materialized, object, callRepresentation, callerPosition),
				);
				introduced += cloneConstructorConsumers(
					editor,
					caller,
					materialized,
					consumerPlan,
					consumerPlan.prefix.slice(lookupIndex),
					materializedValues,
				).instructionsIntroduced;
				joinConsumers(materialized, materializedValues);
			});
		const clonedConsumer = cloneConstructorConsumers(
			editor,
			caller,
			lookupBlock,
			consumerPlan,
			consumerPlan.prefix.slice(lookupIndex),
			consumerValues,
			methodValue,
		);
		introduced += clonedConsumer.instructionsIntroduced;
		joinConsumers(lookupBlock, consumerValues);
		if (clonedConsumer.methodCall !== undefined && consumerPlan.method !== undefined) {
			const applied = applyLinearInline(
				program,
				{
					kind: "inline",
					caller: candidate.caller,
					site: clonedConsumer.methodCall,
					revision: 0,
					priorityClass: 0,
					priorityScore: 0,
					targets: [consumerPlan.method.target],
					generatedCodeCost: consumerPlan.method.inline.instructions.length,
					compilerWorkCost: consumerPlan.method.inline.instructions.length,
					expansive: false,
				},
				editor,
				inline,
			);
			if (applied === undefined)
				throw new Error("Validated constructor method inline became inapplicable");
			introduced += applied.instructionsIntroduced;
		}
	};
	const emitInlineInstruction = (
		destination: CoreBlockId,
		instruction: CoreInstructionId,
		valueMap: Map<CoreValueId, CoreValueId>,
		thisValue: CoreValueId | undefined,
		source: InlineTarget = inline,
		sourceArguments: ReadonlyArray<CoreValueId> = arguments_,
		positions: ReadonlyMap<CoreInstructionId, number | undefined> = sourcePositions,
	): void => {
		const opcode = source.function.instructionOpcodeName(instruction);
		const captured = source.captureValues.get(instruction);
		if (captured !== undefined) {
			const output = materializeInstructionResults(source.function, instruction)[0]!;
			valueMap.set(
				output,
				bridgeValue(
					destination,
					captured,
					source.function.valueRepresentation(output),
					positions.get(instruction),
				),
			);
			return;
		}
		if (
			source === inline &&
			scalarLayout !== undefined &&
			(scalarizedReceiver || receiverStoresElided) &&
			scalarLayout.stores.has(instruction)
		)
			return;
		if (
			source === inline &&
			opcode === "loadThis" &&
			(scalarizedReceiver || receiverStoresElided)
		)
			return;
		if (opcode === "loadArgument") {
			const output = materializeInstructionResults(source.function, instruction)[0];
			const index = source.function.instructionAttributes(instruction).index;
			if (
				output === undefined ||
				typeof index !== "number" ||
				!Number.isSafeInteger(index) ||
				index < 0
			)
				throw new Error("Validated guarded inline argument snapshot is invalid");
			const argument = sourceArguments[index];
			if (argument !== undefined) {
				valueMap.set(
					output,
					bridgeValue(
						destination,
						argument,
						source.function.valueRepresentation(output),
						positions.get(instruction),
					),
				);
				return;
			}
			const created = editor.appendInstruction(destination, "createUndefined", [], {
				sourcePosition: positions.get(instruction),
			});
			valueMap.set(output, created.outputs[0]!);
			introduced++;
			return;
		}
		if (opcode === "loadArgumentCount") {
			const output = materializeInstructionResults(source.function, instruction)[0];
			if (output === undefined)
				throw new Error("Validated guarded inline argument count is invalid");
			const created = editor.appendInstruction(destination, "createNumber", [], {
				attributes: { value: sourceArguments.length },
				sourcePosition: positions.get(instruction),
			});
			valueMap.set(output, created.outputs[0]!);
			introduced++;
			return;
		}
		if (opcode === "loadStaticArgument") {
			const [output, fallback] = materializeInstructionResults(
				source.function,
				instruction,
			);
			const [direct, unmade] = materializeInstructionOperands(
				source.function,
				instruction,
			);
			const index = source.function.instructionAttributes(instruction).index;
			const value = direct === undefined ? undefined : valueMap.get(direct);
			const state = unmade === undefined ? undefined : valueMap.get(unmade);
			if (
				output === undefined ||
				fallback === undefined ||
				value === undefined ||
				state === undefined ||
				typeof index !== "number" ||
				index >= sourceArguments.length
			)
				throw new Error("Validated guarded inline static argument is invalid");
			valueMap.set(
				output,
				bridgeValue(
					destination,
					value,
					source.function.valueRepresentation(output),
					positions.get(instruction),
				),
			);
			valueMap.set(fallback, state);
			return;
		}
		if (opcode === "loadNewTarget") {
			const output = materializeInstructionResults(source.function, instruction)[0];
			if (output === undefined)
				throw new Error("Validated guarded inline new.target is unavailable");
			valueMap.set(
				output,
				bridgeValue(
					destination,
					callee,
					source.function.valueRepresentation(output),
					positions.get(instruction),
				),
			);
			return;
		}
		if (opcode === "loadThis") {
			const output =
				source.function.kernel.instructionResultCount(instruction) === 0
					? undefined
					: source.function.kernel.resultAt(
							source.function.kernel.instructionResultStart(instruction),
						);
			if (output === undefined || thisValue === undefined)
				throw new Error("Validated guarded inline receiver is unavailable");
			valueMap.set(
				output,
				bridgeValue(
					destination,
					thisValue,
					source.function.valueRepresentation(output),
					positions.get(instruction),
				),
			);
			return;
		}
		const inputStart = source.function.kernel.instructionOperandStart(instruction);
		const inputCount = source.function.kernel.instructionOperandCount(instruction);
		const inputs: Array<CoreValueId | undefined> = [];
		for (let index = 0; index < inputCount; index++)
			inputs.push(valueMap.get(source.function.kernel.operandAt(inputStart + index)));
		if (inputs.some((value) => value === undefined))
			throw new Error("Validated guarded inline input has no caller value");
		const forwarding =
			opcode === "callRestArguments" || opcode === "constructRestArguments";
		const outputs = materializeInstructionResults(source.function, instruction);
		const inserted = editor.appendInstruction(
			destination,
			opcode,
			forwarding
				? [...(inputs as ReadonlyArray<CoreValueId>), ...sourceArguments]
				: (inputs as ReadonlyArray<CoreValueId>),
			{
				outputCount: outputs.length,
				outputRepresentations: outputs.map((value) =>
					source.function.valueRepresentation(value),
				),
				attributes: {
					...coreUnscopedInstructionAttributes(
						source.function.instructionAttributes(instruction),
					),
					...(forwarding ? { sourceArgumentCount: sourceArguments.length } : {}),
				},
				sourcePosition: positions.get(instruction),
			},
		);
		introduced++;
		for (const [index, output] of outputs.entries())
			valueMap.set(output, inserted.outputs[index]!);
	};
	const receiverDefinitions: Array<{
		readonly key: CoreValueId;
		readonly value: CoreValueId;
	}> = [];
	const receiverBlocks: Array<CoreBlockId> = [];
	const receiverSlotReserve =
		derivedParent === undefined
			? coreConstructorSlotReserve(inline.function)
			: Math.min(
					coreConstructorSlotReserve(derivedParent.function) +
						coreConstructorSlotReserve(inline.function),
					CORE_MAX_SHAPED_OBJECT_SLOTS,
				);
	const layoutGuardAttributes = {
		functionIndex: target,
		...(consumerPlan?.method === undefined
			? {}
			: {
					methodStringIndex: consumerPlan.method.keyStringIndex,
					methodFunctionIndex: consumerPlan.method.target,
				}),
		...(layoutKeys === undefined ? {} : { keyStringIndices: layoutKeys }),
	};
	// A failed check materializes the receiver from the definitions so far, and `resume`
	// continues on that object: the rest of the body runs its stores as ordinary [[Set]],
	// and the consumers look the method up again, since the check may have failed on it.
	const recheckReceiverLayout = (
		destination: CoreBlockId,
		resume: (materialized: CoreBlockId, object: CoreValueId) => void,
		definitions: ReadonlyArray<{
			readonly key: CoreValueId;
			readonly value: CoreValueId;
		}> = receiverDefinitions,
	): CoreBlockId => {
		if (receiver === undefined || layoutKeys === undefined)
			throw new Error("Validated receiver store has no guarded receiver");
		const passed = editor.appendInstruction(
			destination,
			"guardBaseConstructorLayout",
			[callee],
			{
				outputRepresentations: ["boolean"],
				attributes: layoutGuardAttributes,
				sourcePosition: callerPosition,
			},
		).outputs[0]!;
		const next = editor.createBlock();
		const materialized = editor.createBlock();
		receiverBlocks.push(next, materialized);
		editor.setTerminator(destination, {
			kind: "branch",
			condition: passed,
			consequent: { block: next, arguments: [] },
			alternate: { block: materialized, arguments: [] },
			sourcePosition: callerPosition,
		});
		const object = appendConstructReceiver(
			editor,
			materialized,
			callee,
			receiverSlotReserve,
			callerPosition,
		);
		introduced += 2;
		for (const definition of definitions) {
			editor.appendInstruction(
				materialized,
				"defineProperty",
				[object, definition.key, definition.value],
				{ attributes: { enumerable: true }, sourcePosition: callerPosition },
			);
			introduced++;
		}
		resume(materialized, object);
		return next;
	};
	const superBlocks: Array<CoreBlockId> = [];
	const superArgumentsOf = (site: CoreInstructionId): ReadonlyArray<CoreValueId> => {
		const opcode = inline.function.instructionOpcodeName(site);
		const restSpread = derivedPlan?.restSpread;
		const superArguments =
			opcode === "constructSuperForward"
				? arguments_
				: opcode === "constructSuperSpread" && restSpread !== undefined
					? arguments_.slice(restSpread.startIndex)
					: materializeInstructionOperands(inline.function, site)
							.slice(1)
							.map((value) => values.get(value));
		if (superArguments.some((value) => value === undefined))
			throw new Error("Validated super call has no caller value");
		return superArguments as ReadonlyArray<CoreValueId>;
	};
	// Constructs the actual parent at a super call for this new.target and runs the rest
	// of the derived body on its result. The copy has no `this` binding of its own, so
	// the result binds through a fresh cell, as for a super call in an arrow function.
	const emitGenericSuper = (destination: CoreBlockId, site: CoreInstructionId): void => {
		const continuation = derivedPlan?.genericSites?.get(site);
		const parent = values.get(materializeInstructionOperands(inline.function, site)[0]!);
		if (continuation === undefined || parent === undefined)
			throw new Error("Validated derived inline has no generic super plan");
		const position = sourcePositions.get(site);
		const append = (
			opcode: string,
			inputs: ReadonlyArray<CoreValueId>,
			attributes: Readonly<Record<string, CoreAttributeValue>> = {},
		): CoreValueId | undefined => {
			introduced++;
			return editor.appendInstruction(destination, opcode, inputs, {
				attributes,
				sourcePosition: position,
			}).outputs[0];
		};
		const list = append("createArray", [], { length: 0 })!;
		for (const [index, argument] of superArgumentsOf(site).entries()) {
			const element = bridgeValue(destination, argument, "boxed", position);
			const elementKey = append("createNumber", [], { value: index })!;
			append("defineProperty", [list, elementKey, element], { enumerable: true });
		}
		const cell = append("createObject", [])!;
		const key = append("createNumber", [], { value: 0 })!;
		append("defineProperty", [cell, key, append("createEmpty", [])!], {
			enumerable: true,
		});
		const bound = editor.appendInstruction(
			destination,
			"constructSuperExplicit",
			[parent, list, callee, cell, key],
			{ outputRepresentations: ["boxed"], sourcePosition: position },
		).outputs[0]!;
		introduced++;
		const genericValues = new Map(values);
		const output = materializeInstructionResults(inline.function, site)[0];
		if (output !== undefined)
			genericValues.set(
				output,
				bridgeValue(
					destination,
					bound,
					inline.function.valueRepresentation(output),
					position,
				),
			);
		for (const instruction of continuation.instructions)
			emitInlineInstruction(destination, instruction, genericValues, bound);
		emitReturn(destination, continuation.returnValue, bound, genericValues, false);
	};
	// The parent's copy creates the receiver for this new.target, and its result is the
	// `this` that the rest of the derived body reads.
	const emitSuperConstruct = (
		destination: CoreBlockId,
		site: CoreInstructionId,
	): CoreBlockId => {
		if (
			derivedPlan === undefined ||
			derivedParent === undefined ||
			fallback === undefined
		)
			throw new Error("Validated derived inline has no super plan");
		const parentOperand = materializeInstructionOperands(inline.function, site)[0];
		const parent = parentOperand === undefined ? undefined : values.get(parentOperand);
		if (parent === undefined) throw new Error("Validated super call has no caller value");
		const mappedArguments = superArgumentsOf(site);
		const position = sourcePositions.get(site);
		const matches = editor.appendInstruction(
			destination,
			"guardFunctionIndex",
			[parent],
			{
				outputRepresentations: ["boolean"],
				attributes: { functionIndex: derivedPlan.superTarget },
				sourcePosition: position,
			},
		).outputs[0]!;
		const constructed = editor.createBlock();
		superBlocks.push(constructed);
		let changed = fallback;
		if (derivedPlan.genericSites !== undefined) {
			changed = editor.createBlock();
			superBlocks.push(changed);
			emitGenericSuper(changed, site);
		}
		// A parent from another scope instance takes the generic super as well.
		let checked = destination;
		let condition = matches;
		for (const owner of derivedParts!.parentOwners) {
			const next = editor.createBlock();
			superBlocks.push(next);
			editor.setTerminator(checked, {
				kind: "branch",
				condition,
				consequent: { block: next, arguments: [] },
				alternate: { block: changed, arguments: [] },
				sourcePosition: position,
			});
			condition = editor.appendInstruction(next, "guardClosureEnvironment", [parent], {
				outputRepresentations: ["boolean"],
				attributes: { functionIndex: derivedPlan.superTarget, ownerFunctionIndex: owner },
				sourcePosition: position,
			}).outputs[0]!;
			introduced++;
			checked = next;
		}
		editor.setTerminator(checked, {
			kind: "branch",
			condition,
			consequent: { block: constructed, arguments: [] },
			alternate: { block: changed, arguments: [] },
			sourcePosition: position,
		});
		const object = appendConstructReceiver(
			editor,
			constructed,
			callee,
			receiverSlotReserve,
			position,
		);
		receiver = object;
		introduced += 2;
		let current = constructed;
		const parentPositions = inlineSourcePositions(
			program,
			editor,
			derivedPlan.superTarget,
			position,
			derivedParent.instructions,
			derivedParent.function,
		);
		const parentValues = new Map<CoreValueId, CoreValueId>();
		for (let index = 0; index < derivedParent.function.parameterCount; index++) {
			const parameter = derivedParent.function.kernel.functionParameter(index);
			const argument = mappedArguments[index];
			if (argument !== undefined) {
				parentValues.set(
					parameter,
					bridgeValue(
						constructed,
						argument,
						derivedParent.function.valueRepresentation(parameter),
						position,
					),
				);
				continue;
			}
			parentValues.set(
				parameter,
				editor.appendInstruction(constructed, "createUndefined", [], {
					sourcePosition: position,
				}).outputs[0]!,
			);
			introduced++;
		}
		// Runs the derived body from the super call on a receiver a failed recheck in the
		// parent's copy materialized, as the generic construct would.
		const resumeDerivedBody = (
			materialized: CoreBlockId,
			materializedObject: CoreValueId,
		): void => {
			const plan = derivedPlan;
			const materializedValues = new Map(values);
			const bound = materializeInstructionResults(inline.function, site)[0];
			if (bound !== undefined)
				materializedValues.set(
					bound,
					bridgeValue(
						materialized,
						materializedObject,
						inline.function.valueRepresentation(bound),
						position,
					),
				);
			if (plan.afterInstructions === undefined || plan.afterReturn === undefined) {
				const siteBlock = inline.function.instructionBlock(site);
				const siteInstructions = inline.blocks.find(
					({ id }) => id === siteBlock,
				)!.instructions;
				resumeDeferredReceiver(
					materialized,
					materializedObject,
					siteBlock,
					siteInstructions.indexOf(site) + 1,
					materializedValues,
				);
				return;
			}
			for (const remaining of plan.afterInstructions)
				emitInlineInstruction(
					materialized,
					remaining,
					materializedValues,
					materializedObject,
				);
			emitReturn(
				materialized,
				plan.afterReturn,
				materializedObject,
				materializedValues,
				false,
			);
		};
		if (!derivedParent.linear)
			current = emitBranchingParent(
				constructed,
				object,
				parentValues,
				mappedArguments,
				parentPositions,
				position,
				resumeDerivedBody,
			);
		else {
			const parentInstructions = derivedParent.blocks.flatMap((parentBlock) =>
				parentBlock.instructions.map((instruction) => ({ parentBlock, instruction })),
			);
			for (const [index, { parentBlock, instruction }] of parentInstructions.entries()) {
				if (parentBlock.instructions[0] === instruction)
					for (const [parameter, incoming] of parentBlock.parameters) {
						const value = parentValues.get(incoming);
						if (value === undefined)
							throw new Error("Validated super inline edge has no caller value");
						parentValues.set(parameter, value);
					}
				const store = derivedStores?.parent.stores.get(instruction);
				if (store === undefined) {
					emitInlineInstruction(
						current,
						instruction,
						parentValues,
						object,
						derivedParent,
						mappedArguments,
						parentPositions,
					);
					if (derivedStores === undefined) continue;
					const opcode = derivedParent.function.instructionOpcodeName(instruction);
					const [target, key, value] = materializeInstructionOperands(
						derivedParent.function,
						instruction,
					);
					if (
						opcode === "defineProperty" &&
						target !== undefined &&
						key !== undefined &&
						value !== undefined &&
						parentValues.get(target) === object
					)
						receiverDefinitions.push({
							key: parentValues.get(key)!,
							value: parentValues.get(value)!,
						});
					if (derivedStores.parent.ownStores.has(instruction)) {
						const ownKey = editor.appendInstruction(current, "createString", [], {
							attributes: {
								stringIndex:
									derivedParent.function.instructionAttributes(instruction).stringIndex,
							},
							sourcePosition: parentPositions.get(instruction),
						}).outputs[0]!;
						introduced++;
						receiverDefinitions.push({ key: ownKey, value: parentValues.get(key!)! });
					}
					continue;
				}
				if (store.recheck)
					current = recheckReceiverLayout(current, (materialized, materializedObject) => {
						const materializedParent = new Map(parentValues);
						for (const [key, value] of materializedParent)
							if (value === object) materializedParent.set(key, materializedObject);
						for (const remaining of parentInstructions.slice(index))
							emitInlineInstruction(
								materialized,
								remaining.instruction,
								materializedParent,
								materializedObject,
								derivedParent,
								mappedArguments,
								parentPositions,
							);
						resumeDerivedBody(materialized, materializedObject);
					});
				const [stored, value] = materializeInstructionOperands(
					derivedParent.function,
					instruction,
				);
				const mappedValue = value === undefined ? undefined : parentValues.get(value);
				if (
					stored === undefined ||
					parentValues.get(stored) !== object ||
					mappedValue === undefined
				)
					throw new Error("Validated parent receiver store has no caller value");
				const key = editor.appendInstruction(current, "createString", [], {
					attributes: { stringIndex: store.stringIndex },
					sourcePosition: parentPositions.get(instruction),
				}).outputs[0]!;
				editor.appendInstruction(current, "defineProperty", [object, key, mappedValue], {
					attributes: { enumerable: true },
					sourcePosition: parentPositions.get(instruction),
				});
				introduced += 2;
				receiverDefinitions.push({ key, value: mappedValue });
			}
		}
		const returnMode = constructorReturnMode(
			derivedParent.function,
			derivedParent.returnValue,
		);
		let bound =
			returnMode === "receiver" ? object : parentValues.get(derivedParent.returnValue);
		if (bound === undefined) throw new Error("Validated super inline has no result");
		if (returnMode === "dynamic") {
			bound = editor.appendInstruction(current, "baseConstructResult", [object, bound], {
				outputRepresentations: ["boxed"],
				sourcePosition: position,
			}).outputs[0]!;
			introduced++;
		}
		receiver = bound;
		const output = materializeInstructionResults(inline.function, site)[0];
		if (output !== undefined)
			values.set(
				output,
				bridgeValue(
					current,
					bound,
					inline.function.valueRepresentation(output),
					position,
				),
			);
		return current;
	};
	// A branching parent's copy runs as a graph of its own between the super call and the
	// block that continues the derived body. Its stores record their values, which cross
	// its joins as block parameters, and its returning block defines the recorded keys in
	// the order every path stores them. Returns that block.
	const emitBranchingParent = (
		entry: CoreBlockId,
		object: CoreValueId,
		parentValues: Map<CoreValueId, CoreValueId>,
		mappedArguments: ReadonlyArray<CoreValueId>,
		parentPositions: ReadonlyMap<CoreInstructionId, number | undefined>,
		position: number | undefined,
		resumeDerivedBody: (materialized: CoreBlockId, object: CoreValueId) => void,
	): CoreBlockId => {
		const source = derivedParent!;
		const parentFunction = source.function;
		const parentStores = derivedStores?.parent;
		const deferredParent = parentStores?.deferred;
		if (parentStores === undefined || deferredParent === undefined)
			throw new Error("Validated branching super inline has no recorded stores");
		const copies = new Map<CoreBlockId, CoreBlockId>([[parentFunction.entry, entry]]);
		const entryRecords = new Map<CoreBlockId, ReadonlyArray<CoreValueId>>();
		const copyOf = (id: CoreBlockId): CoreBlockId => {
			const known = copies.get(id);
			if (known !== undefined) return known;
			const start = parentFunction.kernel.blockParameterStart(id);
			const count = parentFunction.kernel.blockParameterCount(id);
			const keys = deferredParent.entryKeys.get(id) ?? [];
			const created = editor.createBlock([
				...Array.from({ length: count }, (_, index) => ({
					representation: parentFunction.valueRepresentation(
						parentFunction.kernel.blockParameterValue(start + index),
					),
					role: parentFunction.blockParameterRole(start + index),
				})),
				...keys.map((key) => ({
					representation: deferredParent.representations.get(key)!,
				})),
			]);
			const createdStart = caller.kernel.blockParameterStart(created);
			for (let index = 0; index < count; index++)
				parentValues.set(
					parentFunction.kernel.blockParameterValue(start + index),
					caller.kernel.blockParameterValue(createdStart + index),
				);
			entryRecords.set(
				id,
				keys.map((_, index) =>
					caller.kernel.blockParameterValue(createdStart + count + index),
				),
			);
			copies.set(id, created);
			superBlocks.push(created);
			return created;
		};
		let returned: CoreBlockId | undefined;
		for (const parentBlock of source.blocks) {
			let destination = copies.get(parentBlock.id);
			if (destination === undefined) continue;
			const recorded = new Map<number, CoreValueId>();
			for (const [index, key] of (
				deferredParent.entryKeys.get(parentBlock.id) ?? []
			).entries())
				recorded.set(key, entryRecords.get(parentBlock.id)![index]!);
			for (const [index, instruction] of parentBlock.instructions.entries()) {
				const store = parentStores.stores.get(instruction);
				if (store !== undefined) {
					if (store.recheck) {
						const definitions = [
							...receiverDefinitions,
							...[...recorded].map(([key, value]) => {
								introduced++;
								return {
									key: editor.appendInstruction(destination!, "createString", [], {
										attributes: { stringIndex: key },
										sourcePosition: position,
									}).outputs[0]!,
									value,
								};
							}),
						];
						// The materialized receiver runs the rest of the parent's graph and then
						// the derived body from the super call.
						destination = recheckReceiverLayout(
							destination,
							(materialized, materializedObject) =>
								resumeDeferredReceiver(
									materialized,
									materializedObject,
									parentBlock.id,
									index,
									parentValues,
									{
										source,
										sourceArguments: mappedArguments,
										positions: parentPositions,
										returned: resumeDerivedBody,
									},
								),
							definitions,
						);
					}
					const [, written] = materializeInstructionOperands(parentFunction, instruction);
					const value = written === undefined ? undefined : parentValues.get(written);
					if (value === undefined)
						throw new Error("Validated parent receiver store has no caller value");
					recorded.set(store.stringIndex, value);
					continue;
				}
				if (deferredParent.reads.has(instruction)) {
					const output = materializeInstructionResults(parentFunction, instruction)[0]!;
					const key = parentFunction.instructionAttributes(instruction).stringIndex;
					const value = typeof key === "number" ? recorded.get(key) : undefined;
					if (value === undefined)
						throw new Error("Validated deferred receiver read has no recorded value");
					parentValues.set(
						output,
						bridgeValue(
							destination,
							value,
							parentFunction.valueRepresentation(output),
							parentPositions.get(instruction),
						),
					);
					continue;
				}
				emitInlineInstruction(
					destination,
					instruction,
					parentValues,
					object,
					source,
					mappedArguments,
					parentPositions,
				);
				const [target, key, value] = materializeInstructionOperands(
					parentFunction,
					instruction,
				);
				// Field initializers run before the first store on every path, so their
				// definitions dominate the rest of the construct.
				if (
					parentFunction.instructionOpcodeName(instruction) === "defineProperty" &&
					target !== undefined &&
					key !== undefined &&
					value !== undefined &&
					parentValues.get(target) === object
				)
					receiverDefinitions.push({
						key: parentValues.get(key)!,
						value: parentValues.get(value)!,
					});
			}
			const terminator = coreTerminatorInput(
				parentFunction,
				parentFunction.blockTerminator(parentBlock.id),
			);
			const edge = (target: CoreEdge): CoreEdge => {
				const block = copyOf(target.block);
				return {
					block,
					arguments: [
						...target.arguments.map((value) => parentValues.get(value)!),
						...(deferredParent.entryKeys.get(target.block) ?? []).map((key) =>
							bridgeValue(
								destination,
								recorded.get(key)!,
								deferredParent.representations.get(key)!,
								position,
							),
						),
					],
				};
			};
			if (terminator.kind === "return") {
				for (const key of deferredParent.keys) {
					const keyValue = editor.appendInstruction(destination, "createString", [], {
						attributes: { stringIndex: key },
						sourcePosition: position,
					}).outputs[0]!;
					const value = recorded.get(key)!;
					editor.appendInstruction(
						destination,
						"defineProperty",
						[object, keyValue, value],
						{
							attributes: { enumerable: true },
							sourcePosition: position,
						},
					);
					introduced += 2;
					receiverDefinitions.push({ key: keyValue, value });
				}
				returned = destination;
			} else if (terminator.kind === "jump")
				editor.setTerminator(destination, { kind: "jump", edge: edge(terminator.edge) });
			else if (terminator.kind === "branch")
				editor.setTerminator(destination, {
					kind: "branch",
					condition: parentValues.get(terminator.condition)!,
					consequent: edge(terminator.consequent),
					alternate: edge(terminator.alternate),
				});
			else if (terminator.kind === "switch")
				editor.setTerminator(destination, {
					kind: "switch",
					discriminant: parentValues.get(terminator.discriminant)!,
					cases: terminator.cases.map((entry) => ({
						value: entry.value,
						edge: edge(entry.edge),
					})),
					default: edge(terminator.default),
				});
			else if (terminator.kind === "throw")
				editor.setTerminator(destination, {
					kind: "throw",
					value: parentValues.get(terminator.value)!,
					sourcePosition: position,
				});
			else throw new Error("Validated inline graph has an unsupported terminator");
		}
		if (returned === undefined)
			throw new Error("Validated branching parent has no return");
		return returned;
	};
	// A failed recheck in a branching body materializes the receiver and runs the rest of
	// the graph from the store on that object, as the generic construct would: a copy
	// whose stores stay [[Set]] and whose reads stay loads. In a branching parent's copy
	// that graph is the parent's, and the derived body continues where it returns.
	const resumeDeferredReceiver = (
		materialized: CoreBlockId,
		object: CoreValueId,
		from: CoreBlockId,
		position: number,
		base: ReadonlyMap<CoreValueId, CoreValueId> = values,
		parentCopy?: {
			readonly source: InlineTarget;
			readonly sourceArguments: ReadonlyArray<CoreValueId>;
			readonly positions: ReadonlyMap<CoreInstructionId, number | undefined>;
			/** Continues on the receiver where the parent's copy returns. */
			readonly returned: (block: CoreBlockId, object: CoreValueId) => void;
		},
	): void => {
		const source = parentCopy?.source ?? inline;
		const resumed = new Map(base);
		for (const [key, value] of resumed) if (value === receiver) resumed.set(key, object);
		const copies = new Map<CoreBlockId, CoreBlockId>([[from, materialized]]);
		const copyOf = (id: CoreBlockId): CoreBlockId => {
			const known = copies.get(id);
			if (known !== undefined) return known;
			const start = source.function.kernel.blockParameterStart(id);
			const count = source.function.kernel.blockParameterCount(id);
			const created = editor.createBlock(
				Array.from({ length: count }, (_, index) => ({
					representation: source.function.valueRepresentation(
						source.function.kernel.blockParameterValue(start + index),
					),
					role: source.function.blockParameterRole(start + index),
				})),
			);
			for (let index = 0; index < count; index++)
				resumed.set(
					source.function.kernel.blockParameterValue(start + index),
					caller.kernel.blockParameterValue(
						caller.kernel.blockParameterStart(created) + index,
					),
				);
			copies.set(id, created);
			receiverBlocks.push(created);
			return created;
		};
		let started = false;
		for (const inlineBlock of source.blocks) {
			started ||= inlineBlock.id === from;
			const destination = copies.get(inlineBlock.id);
			if (!started || destination === undefined) continue;
			for (const instruction of inlineBlock.instructions.slice(
				inlineBlock.id === from ? position : 0,
			))
				emitInlineInstruction(
					destination,
					instruction,
					resumed,
					object,
					source,
					parentCopy?.sourceArguments,
					parentCopy?.positions,
				);
			const terminator = coreTerminatorInput(
				source.function,
				source.function.blockTerminator(inlineBlock.id),
			);
			const edge = (source: CoreEdge): CoreEdge => ({
				block: copyOf(source.block),
				arguments: source.arguments.map((value) => resumed.get(value)!),
			});
			if (terminator.kind === "return") {
				if (parentCopy === undefined)
					emitReturn(destination, terminator.value, object, resumed, false);
				else parentCopy.returned(destination, object);
			} else if (terminator.kind === "jump")
				editor.setTerminator(destination, { kind: "jump", edge: edge(terminator.edge) });
			else if (terminator.kind === "branch")
				editor.setTerminator(destination, {
					kind: "branch",
					condition: resumed.get(terminator.condition)!,
					consequent: edge(terminator.consequent),
					alternate: edge(terminator.alternate),
				});
			else if (terminator.kind === "switch")
				editor.setTerminator(destination, {
					kind: "switch",
					discriminant: resumed.get(terminator.discriminant)!,
					cases: terminator.cases.map((entry) => ({
						value: entry.value,
						edge: edge(entry.edge),
					})),
					default: edge(terminator.default),
				});
			else if (terminator.kind === "throw")
				editor.setTerminator(destination, {
					kind: "throw",
					value: resumed.get(terminator.value)!,
					sourcePosition: callerPosition,
				});
			else throw new Error("Validated inline graph has an unsupported terminator");
		}
	};
	let linearTail = fast;
	for (const inlineBlock of inline.blocks) {
		if (derivedPlan?.blocks.has(inlineBlock.id) === false) continue;
		let destination = inline.linear ? linearTail : clonedBlocks.get(inlineBlock.id)!;
		for (const [parameter, incoming] of inlineBlock.parameters) {
			const value = values.get(incoming);
			if (value === undefined)
				throw new Error("Validated guarded inline edge has no caller value");
			values.set(parameter, value);
		}
		if (
			inlineBlock.id === inline.function.entry &&
			derivedPlan?.restSpread !== undefined
		) {
			// The copy leaves the rest's iteration out, which only an intact protocol
			// keeps unobservable; otherwise the generic construct runs it.
			const intact = editor.appendInstruction(destination, "guardSemanticEpoch", [], {
				outputRepresentations: ["boolean"],
				attributes: { family: "array-iteration" },
				sourcePosition: callerPosition,
			}).outputs[0]!;
			const holds = editor.createBlock();
			superBlocks.push(holds);
			editor.setTerminator(destination, {
				kind: "branch",
				condition: intact,
				consequent: { block: holds, arguments: [] },
				alternate: { block: fallback!, arguments: [] },
				sourcePosition: callerPosition,
			});
			introduced++;
			destination = holds;
		}
		let fellBack = false;
		const recorded = new Map<number, CoreValueId>();
		for (const [index, key] of (deferred?.entryKeys.get(inlineBlock.id) ?? []).entries())
			recorded.set(key, deferredParameters.get(inlineBlock.id)![index]!);
		for (const [position, instruction] of inlineBlock.instructions.entries()) {
			if (derivedPlan?.restSpread?.skipped.has(instruction) === true) continue;
			if (derivedPlan?.otherSuperSites.has(instruction) === true) {
				if (derivedPlan.genericSites !== undefined)
					emitGenericSuper(destination, instruction);
				else
					editor.setTerminator(destination, {
						kind: "jump",
						edge: { block: fallback!, arguments: [] },
						sourcePosition: callerPosition,
					});
				fellBack = true;
				break;
			}
			if (instruction === derivedPlan?.superSite) {
				destination = emitSuperConstruct(destination, instruction);
				continue;
			}
			const store = receiverStores?.stores.get(instruction);
			if (deferred !== undefined && store !== undefined) {
				if (store.recheck) {
					const definitions = [
						...receiverDefinitions,
						...[...recorded].map(([key, value]) => {
							introduced++;
							return {
								key: editor.appendInstruction(destination, "createString", [], {
									attributes: { stringIndex: key },
									sourcePosition: callerPosition,
								}).outputs[0]!,
								value,
							};
						}),
					];
					const resumedBlock = inlineBlock;
					destination = recheckReceiverLayout(
						destination,
						(materialized, object) =>
							resumeDeferredReceiver(materialized, object, resumedBlock.id, position),
						definitions,
					);
				}
				const [, written] = materializeInstructionOperands(inline.function, instruction);
				recorded.set(store.stringIndex, values.get(written!)!);
				continue;
			}
			if (deferred?.reads.has(instruction) === true) {
				const output = materializeInstructionResults(inline.function, instruction)[0]!;
				const key = inline.function.instructionAttributes(instruction).stringIndex;
				const value = typeof key === "number" ? recorded.get(key) : undefined;
				if (value === undefined)
					throw new Error("Validated deferred receiver read has no recorded value");
				values.set(
					output,
					bridgeValue(
						destination,
						value,
						inline.function.valueRepresentation(output),
						sourcePositions.get(instruction),
					),
				);
				continue;
			}
			if (store === undefined) {
				emitInlineInstruction(destination, instruction, values, receiver);
				const [object, key, value] = materializeInstructionOperands(
					inline.function,
					instruction,
				);
				if (
					receiverStores !== undefined &&
					inline.function.instructionOpcodeName(instruction) === "defineProperty" &&
					object !== undefined &&
					key !== undefined &&
					value !== undefined &&
					values.get(object) === receiver
				)
					receiverDefinitions.push({ key: values.get(key)!, value: values.get(value)! });
				// A failed recheck rebuilds the receiver from its definitions, so the write
				// replays as one, keeping the key's position.
				if (receiverStores?.ownStores.has(instruction) === true) {
					const [, written] = materializeInstructionOperands(
						inline.function,
						instruction,
					);
					const ownKey = editor.appendInstruction(destination, "createString", [], {
						attributes: {
							stringIndex: inline.function.instructionAttributes(instruction).stringIndex,
						},
						sourcePosition: sourcePositions.get(instruction),
					}).outputs[0]!;
					introduced++;
					receiverDefinitions.push({ key: ownKey, value: values.get(written!)! });
				}
				continue;
			}
			if (store.recheck)
				destination = recheckReceiverLayout(destination, (materialized, object) => {
					const materializedValues = new Map(values);
					for (const [key, value] of materializedValues)
						if (value === receiver) materializedValues.set(key, object);
					for (const remaining of inlineBlock.instructions.slice(position))
						emitInlineInstruction(materialized, remaining, materializedValues, object);
					// A derived copy rechecks only in its returning block.
					const terminator = coreTerminatorInput(
						inline.function,
						inline.function.blockTerminator(inlineBlock.id),
					);
					emitReturn(
						materialized,
						derivedPlan !== undefined && terminator.kind === "return"
							? terminator.value
							: inline.returnValue,
						object,
						materializedValues,
						false,
					);
				});
			const [object, value] = materializeInstructionOperands(
				inline.function,
				instruction,
			);
			const mappedObject = object === undefined ? undefined : values.get(object);
			const mappedValue = value === undefined ? undefined : values.get(value);
			if (
				mappedObject === undefined ||
				mappedObject !== receiver ||
				mappedValue === undefined
			)
				throw new Error("Validated receiver store has no caller value");
			const key = editor.appendInstruction(destination, "createString", [], {
				attributes: { stringIndex: store.stringIndex },
				sourcePosition: sourcePositions.get(instruction),
			}).outputs[0]!;
			editor.appendInstruction(
				destination,
				"defineProperty",
				[mappedObject, key, mappedValue],
				{
					attributes: { enumerable: true },
					sourcePosition: sourcePositions.get(instruction),
				},
			);
			introduced += 2;
			receiverDefinitions.push({ key, value: mappedValue });
		}
		if (fellBack) continue;
		if (inline.linear) linearTail = destination;
		if (!inline.linear) {
			const terminator: CoreTerminatorInput =
				inlineBlock.id === derivedPlan?.restSpread?.entry
					? { kind: "jump", edge: { block: derivedPlan.restSpread.exit, arguments: [] } }
					: coreTerminatorInput(
							inline.function,
							inline.function.blockTerminator(inlineBlock.id),
						);
			const edge = (source: CoreEdge): CoreEdge => ({
				block: clonedBlocks.get(source.block)!,
				arguments: [
					...source.arguments.map((value) => values.get(value)!),
					...(deferred?.entryKeys.get(source.block) ?? []).map((key) =>
						bridgeValue(
							destination,
							recorded.get(key)!,
							deferred!.representations.get(key)!,
							callerPosition,
						),
					),
				],
			});
			if (terminator.kind === "return") {
				const definedBefore = receiverDefinitions.length;
				for (const key of deferred?.keys ?? []) {
					const keyValue = editor.appendInstruction(destination, "createString", [], {
						attributes: { stringIndex: key },
						sourcePosition: callerPosition,
					}).outputs[0]!;
					const value = recorded.get(key)!;
					editor.appendInstruction(
						destination,
						"defineProperty",
						[receiver!, keyValue, value],
						{
							attributes: { enumerable: true },
							sourcePosition: callerPosition,
						},
					);
					introduced += 2;
					receiverDefinitions.push({ key: keyValue, value });
				}
				emitReturn(destination, terminator.value);
				// A block copied later, such as one that throws, is not dominated by the
				// returning block's definitions.
				receiverDefinitions.length = definedBefore;
			} else if (terminator.kind === "jump")
				editor.setTerminator(destination, {
					kind: "jump",
					edge: edge(terminator.edge),
				});
			else if (terminator.kind === "branch")
				editor.setTerminator(destination, {
					kind: "branch",
					condition: values.get(terminator.condition)!,
					consequent: edge(terminator.consequent),
					alternate: edge(terminator.alternate),
				});
			else if (terminator.kind === "switch")
				editor.setTerminator(destination, {
					kind: "switch",
					discriminant: values.get(terminator.discriminant)!,
					cases: terminator.cases.map((entry) => ({
						value: entry.value,
						edge: edge(entry.edge),
					})),
					default: edge(terminator.default),
				});
			else if (terminator.kind === "throw")
				editor.setTerminator(destination, {
					kind: "throw",
					value: values.get(terminator.value)!,
					sourcePosition: callerPosition,
				});
			else throw new Error("Validated inline graph has an unsupported terminator");
		}
	}
	if (inline.linear) {
		if (scalarizedReceiver) {
			const initialValues = scalarLayout.initialValues.map((value) => values.get(value)!);
			receiver = editor.appendInstruction(
				linearTail,
				"createObjectShaped",
				initialValues,
				{
					attributes: { keyStringIndices: scalarLayout.keyStringIndices },
					sourcePosition: callerPosition,
				},
			).outputs[0]!;
			introduced++;
		}
		emitReturn(linearTail, inline.returnValue);
	}

	const ownerChecks: Array<CoreBlockId> = [];
	if (fallback !== undefined && environmentGuard !== undefined) {
		// Each owner's scope is compared on its own; the first mismatch takes the call.
		let checked = block;
		for (const [index, owner] of environmentGuard.owners.entries()) {
			const matches = editor.appendInstruction(
				checked,
				"guardClosureEnvironment",
				[callee],
				{
					outputRepresentations: ["boolean"],
					attributes: { functionIndex: target, ownerFunctionIndex: owner },
					sourcePosition: callerPosition,
				},
			).outputs[0]!;
			if (index > 0) introduced++;
			const next =
				index + 1 < environmentGuard.owners.length ? editor.createBlock() : fast;
			const branch = {
				kind: "branch",
				condition: matches,
				consequent: { block: next, arguments: [] },
				alternate: { block: fallback, arguments: [] },
				sourcePosition: callerPosition,
			} as const;
			if (checked === block) editor.replaceTerminator(block, branch);
			else editor.setTerminator(checked, branch);
			if (next !== fast) ownerChecks.push(next);
			checked = next;
		}
	} else if (fallback !== undefined && guarded) {
		const guard = editor.appendInstruction(
			block,
			layoutKeys === undefined ? "guardFunctionIndex" : "guardBaseConstructorLayout",
			[callee],
			{
				outputRepresentations: ["boolean"],
				attributes: layoutGuardAttributes,
				sourcePosition: callerPosition,
			},
		);
		editor.replaceTerminator(block, {
			kind: "branch",
			condition: guard.outputs[0]!,
			consequent: { block: fast, arguments: [] },
			alternate: { block: fallback, arguments: [] },
			sourcePosition: callerPosition,
		});
	} else
		editor.replaceTerminator(block, {
			kind: "jump",
			edge: { block: fast, arguments: [] },
			sourcePosition: callerPosition,
		});

	if (handlerBlock !== undefined) {
		for (const guardedBlock of [
			...clonedBlocks.values(),
			...ownerChecks,
			...receiverBlocks,
			...superBlocks,
			join,
			...(fallback === undefined ? [] : [fallback]),
		])
			editor.setHandler(guardedBlock, handlerBlock, handlerArguments);
	}
	for (const inlineBlock of inline.blocks) {
		const handler = inline.function.kernel.blockHandlerBlock(inlineBlock.id);
		if (handler === undefined || !clonedBlocks.has(inlineBlock.id)) continue;
		const start = inline.function.kernel.blockHandlerArgumentStart(inlineBlock.id);
		const args = Array.from(
			{ length: inline.function.kernel.blockHandlerArgumentCount(inlineBlock.id) },
			(_, index) => {
				const value = values.get(inline.function.kernel.handlerArgumentAt(start + index));
				if (value === undefined)
					throw new Error("Validated inline handler has no caller value");
				return value;
			},
		);
		editor.setHandler(
			clonedBlocks.get(inlineBlock.id)!,
			clonedBlocks.get(handler)!,
			args,
		);
	}
	return {
		instructionsIntroduced: introduced,
		blocksIntroduced:
			clonedBlocks.size +
			1 +
			(fallback === undefined ? 0 : 1) +
			ownerChecks.length +
			receiverBlocks.length +
			superBlocks.length,
	};
}

function applyFiniteDispatch(
	program: CoreProgram,
	candidate: CoreTransformCandidate,
	editor: CoreEditor,
): AppliedTransform | undefined {
	if (candidate.targets.length < 2) return undefined;
	const caller = program.function(candidate.caller);
	if (
		!caller.isInstructionLive(candidate.site) ||
		caller.instructionKind(candidate.site) !== "operation" ||
		caller.instructionKind(
			caller.blockTerminator(caller.instructionBlock(candidate.site)),
		) === "guard"
	)
		return undefined;
	const descriptor = caller.registry.byId(caller.instructionOpcode(candidate.site));
	if (
		descriptor.callTransfer?.invocation !== "call" ||
		descriptor.callTransfer.result !== "call-completion" ||
		descriptor.callTransfer.arguments.kind !== "positional" ||
		caller.kernel.instructionResultCount(candidate.site) !== 1
	)
		return undefined;
	const result = caller.kernel.resultAt(
		caller.kernel.instructionResultStart(candidate.site),
	);
	const representation = caller.valueRepresentation(result);
	if (
		candidate.targets.some((target) => {
			const inline = inlineTarget(
				program,
				caller,
				target,
				"call",
				undefined,
				undefined,
				positionalArgumentCount(caller, candidate.site),
			);
			return (
				inline === undefined ||
				inline.returnValues.some(
					(value) =>
						!canBridgeInlineResult(
							inline.function.valueRepresentation(value),
							representation,
						),
				)
			);
		})
	)
		return undefined;
	let instructionsIntroduced = 0;
	let blocksIntroduced = 0;
	for (const [index, target] of candidate.targets.entries()) {
		const applied = applyGuardedInline(
			program,
			{ ...candidate, targets: [target] },
			editor,
			candidate.targetSetKind === "open-hints" || index + 1 < candidate.targets.length,
		);
		if (applied === undefined) {
			throw new Error("Validated finite dispatch became inapplicable during expansion");
		}
		instructionsIntroduced += applied.instructionsIntroduced;
		blocksIntroduced += applied.blocksIntroduced;
	}
	return { instructionsIntroduced, blocksIntroduced };
}

function applyCandidate(
	program: CoreProgram,
	summaries: CoreProgramSummaries,
	context: CoreCompilationContext,
	candidate: CoreTransformCandidate,
	editor: CoreEditor,
): AppliedTransform | undefined {
	switch (candidate.kind) {
		case "generator-fusion": {
			const plan = candidate.generatorFusion;
			if (plan === undefined) return undefined;
			const positions = inlineSourcePositions(
				program,
				editor,
				plan.target,
				editor.function.instructionSourcePosition(candidate.site),
				plan.instructions,
				program.function(plan.target),
			);
			return applyCoreGeneratorFusion(program, editor, plan, positions);
		}
		case "iterable-fusion": {
			if (candidate.iterableFusion === undefined) return undefined;
			// Other callers' unpublished edits are already in the store, and the proof
			// reads it directly, so proving again covers them.
			const plan = coreIterableFusion(
				program,
				context,
				summaries,
				editor.function,
				candidate.site,
				buildCoreControlFlow(program, candidate.caller, { exceptions: true }),
			);
			return plan === undefined
				? undefined
				: applyCoreIterableFusion(program, editor, plan);
		}
		case "factory-projection": {
			if (candidate.factoryProjection === undefined) return undefined;
			const introduced = applyCoreFactoryProjection(
				editor.function,
				editor,
				candidate.factoryProjection,
			);
			return introduced === undefined
				? undefined
				: { instructionsIntroduced: introduced, blocksIntroduced: 0 };
		}
		case "array-iteration-inline": {
			const fn = program.function(candidate.caller);
			if (!fn.isInstructionLive(candidate.site)) return undefined;
			const original =
				coreArrayIterationCall(program, fn, candidate.site) ??
				coreKnownArrayForEachCall(fn, candidate.site);
			const target = candidate.targets[0];
			if (original === undefined || target === undefined) return undefined;
			const created = coreDirectCreatedFunction(fn, original.callback) === target;
			const closed =
				created ||
				coreCalleeTargetsSingleFunction(
					summaries.targets.targets(candidate.caller, original.callback),
				) === target;
			const cells = discoveredCapturedCellWrites.get(program);
			const guardedCallback =
				closed || cells === undefined
					? undefined
					: guardedClosureCallee(program, cells, fn, original.callback);
			if (!closed && guardedCallback?.target !== target) return undefined;
			const captureContext =
				guardedCallback !== undefined
					? { caller: fn, callee: original.callback, site: candidate.site }
					: created
						? directCaptureContext(fn, original.callback, candidate.site, target)
						: applicationCaptureContext(
								program,
								fn,
								original.callback,
								candidate.site,
								target,
							);
			const inline = inlineTarget(
				program,
				fn,
				target,
				"call",
				captureContext,
				undefined,
				original.name === "reduce" || original.name === "reduceRight" ? 4 : 3,
				"array-iteration",
			);
			if (inline === undefined || inline.loops) return undefined;
			// A known builtin can still be borrowed by an array-like receiver.
			const iteration =
				original.callee === undefined
					? materializeCoreArrayForEachMethod(fn, editor, candidate.site, original)
					: original;
			const guardedPlan =
				original.callee !== undefined && guardedCallback === undefined
					? coreGuardedArrayFlatSingleton(
							program,
							fn,
							candidate.site,
							iteration,
							inline.function,
						)
					: undefined;
			const versioned =
				guardedPlan === undefined
					? undefined
					: expandGuardedCoreArrayFlatSingleton(
							fn,
							editor,
							candidate.site,
							iteration,
							guardedPlan,
						);
			const fastIteration = versioned?.call ?? iteration;
			const fastSite = versioned?.site ?? candidate.site;
			const guarded =
				versioned === undefined &&
				(original.callee === undefined ||
					guardedCallback !== undefined ||
					coreArrayIterationNeedsGuard(fn, candidate.site, iteration, context));
			const singletonPlan = guarded
				? undefined
				: (versioned?.plan ?? coreArrayFlatSingleton(fn, iteration, inline.function));
			const singleton =
				singletonPlan === undefined
					? undefined
					: expandCoreArrayFlatSingleton(fn, editor, fastIteration, singletonPlan);
			const expanded = expandCoreArrayIterationCall(
				fn,
				editor,
				fastSite,
				singleton?.call ?? fastIteration,
				guarded,
				singleton,
				guardedCallback,
			);
			if (singleton !== undefined && versioned === undefined)
				editor.removeInstruction(singleton.lookup);
			const applied = applyLinearInline(
				program,
				{ ...candidate, kind: "inline", site: expanded.callback },
				editor,
				inline,
			);
			if (applied === undefined)
				throw new Error("Admitted array iteration callback lost its inline proof");
			// The capture proof keeps the scope chain stable until the method call.
			// Once the fast invocation disappears, only the fallback needs the closure.
			if (
				(guarded || versioned !== undefined) &&
				created &&
				captureContext !== undefined &&
				fn.valueUseCount(iteration.callback) === 1 &&
				fn.kernel.valueHandlerUseCount(iteration.callback) === 0
			) {
				const creation = coreInstructionId(
					fn.kernel.valueDefinitionOwner(iteration.callback),
				);
				editor.moveInstruction(
					creation,
					fn.instructionBlock(candidate.site),
					candidate.site,
				);
			}
			return {
				instructionsIntroduced:
					expanded.instructionsIntroduced +
					applied.instructionsIntroduced +
					(original.callee === undefined ? 1 : 0) +
					(singleton === undefined ? 0 : versioned === undefined ? 2 : 15),
				blocksIntroduced:
					expanded.blocksIntroduced +
					applied.blocksIntroduced +
					(singleton === undefined ? 0 : versioned === undefined ? 2 : 5),
			};
		}
		case "finite-dispatch":
			return applyFiniteDispatch(program, candidate, editor);
		case "inline":
			return applyLinearInline(program, candidate, editor);
		case "synchronous-callback-inline": {
			const target = candidate.targets[0];
			if (target === undefined) return undefined;
			const proof = coreSynchronousCallbackConsumer(
				program,
				summaries,
				editor.function,
				candidate.site,
				target,
			);
			if (proof === undefined) return undefined;
			if (!proof.created)
				return applyGuardedInline(program, candidate, editor, false, proof);
			const context = directCaptureContext(
				editor.function,
				proof.argument,
				candidate.site,
				proof.callback,
			);
			if (context === undefined) return undefined;
			const callback = inlineTarget(
				program,
				editor.function,
				proof.callback,
				"call",
				context,
			);
			if (!callback?.linear) return undefined;
			const firstNewInstruction = editor.function.instructionCapacity;
			const applied = applyGuardedInline(program, candidate, editor, false, proof);
			if (applied === undefined) return undefined;
			const calls = new Set<CoreInstructionId>();
			for (
				let use = editor.function.kernel.valueFirstUse(proof.argument);
				use >= 0;
				use = editor.function.kernel.useNext(use)
			) {
				if (
					editor.function.kernel.useLive(use) === 0 ||
					editor.function.kernel.useOperand(use) !== 0
				)
					continue;
				const instruction = coreInstructionId(editor.function.kernel.useInstruction(use));
				if (instruction < firstNewInstruction) continue;
				if (
					editor.function.instructionKind(instruction) === "operation" &&
					editor.function.instructionOpcodeName(instruction) === "call"
				)
					calls.add(instruction);
			}
			if (calls.size !== proof.invocations)
				throw new Error("Validated callback consumer lost an invocation");
			let introduced = applied.instructionsIntroduced;
			for (const site of calls) {
				const inlined = applyLinearInline(
					program,
					{ ...candidate, kind: "inline", site, targets: [proof.callback] },
					editor,
					callback,
				);
				if (inlined === undefined)
					throw new Error("Validated synchronous callback became inapplicable");
				introduced += inlined.instructionsIntroduced;
			}
			return { ...applied, instructionsIntroduced: introduced };
		}
		case "guarded-inline":
			return applyGuardedInline(program, candidate, editor);
		case "read-accessor":
		case "guarded-read-accessor": {
			const input = readAccessorInputs.get(program);
			return input === undefined
				? undefined
				: expandCoreReadAccessorRegion(
						program,
						summaries,
						input.names,
						candidate,
						editor,
						input.hints,
						input.work,
					);
		}
	}
}

type CoreValueKindFold =
	| { readonly instruction: CoreInstructionId; readonly result: boolean }
	| {
			readonly instruction: CoreInstructionId;
			readonly typeofResult: CompilerTypeofResult;
	  }
	| {
			readonly instruction: CoreInstructionId;
			readonly normal: CoreWeakCollectionNormalConstant;
	  }
	| {
			readonly instruction: CoreInstructionId;
			readonly opcode: string;
			readonly firstOperand: number;
			readonly preferred: number;
	  };

interface CoreNormalResultFact extends CoreNormalResultFacts {
	readonly instruction: CoreInstructionId;
}

interface CoreRecordAccessFact {
	readonly instruction: CoreInstructionId;
	readonly result: CoreNormalResultFacts | undefined;
	readonly ownDataKey: number | undefined;
}

const RETURNED_RECORD_READ_EFFECTS: CoreInstructionEffects = Object.freeze({
	reads: Object.freeze(["object-property"] as const),
	writes: Object.freeze([]),
	mayThrow: false,
	maySuspend: false,
	mayGc: false,
	callsUserCode: false,
});

const RETURNED_RECORD_WRITE_EFFECTS: CoreInstructionEffects = Object.freeze({
	...RETURNED_RECORD_READ_EFFECTS,
	reads: Object.freeze([]),
	writes: Object.freeze(["object-property"] as const),
});

export type CoreCrossCallCallerPreparation = (
	session: CoreCrossCallSession,
	functionId: CoreFunctionId,
	editor: CoreEditor,
) => () => CoreCrossCallFunctionOptimizationResult;

export interface CoreCrossCallTransformResult {
	readonly summaries: CoreProgramSummaries;
	readonly statistics: CoreCrossCallTransformStatistics;
	readonly optimizedFunctions: ReadonlyArray<CoreFunctionId>;
}

export function emptyCoreCrossCallTransformResult(
	flow: CoreProgramFlowState,
): CoreCrossCallTransformResult {
	const budget = new CoreTransformCandidateService().statistics();
	return Object.freeze({
		summaries: flow.summaries,
		optimizedFunctions: Object.freeze([]),
		statistics: Object.freeze({
			...budget,
			...EMPTY_CORE_READ_ACCESSOR_WORK,
			waves: 0,
			callerEditSessions: 0,
			callerLocalOptimizations: 0,
			programFlowResolves: 0,
			instructionsIntroduced: 0,
			blocksIntroduced: 0,
			callGraphFunctionsAnalyzed: 0,
			summaryFunctionsAnalyzed: 0,
			sccNodesAnalyzed: 0,
			sccEdgeVisits: 0,
			sccTransfers: 0,
			callerWakeups: 0,
			valueKindFunctionEvaluations: 0,
			valueKindFolds: 0,
			callResultKindFacts: 0,
			callResultIdentities: 0,
			wildcardAggregateRecomputations: 0,
			exactReverseCallerVisits: 0,
			wildcardReverseCallerVisits: 0,
		}),
	});
}

function forwardedCallResultValue(
	program: CoreProgram,
	flow: CoreProgramFlowState,
	target: CoreFunctionId,
	site: CoreIndexedCallSite,
	inputKind: (value: CoreValueId) => number | undefined,
): CoreValueId | undefined {
	const fn = program.function(target);
	if (fn.isAsync || fn.isGenerator) return undefined;
	const provenance = flow.summaries.summary(target)?.returnProvenance;
	if (provenance?.kind !== "parameter" && provenance?.kind !== "receiver")
		return undefined;
	const value =
		provenance.kind === "parameter"
			? (site.arguments ?? site.argumentPrefix)?.[provenance.index]
			: site.receiver;
	if (value === undefined) return undefined;
	const kind = () => inputKind(value) ?? COMPILER_VALUE_KIND_TOP;
	if (
		provenance.kind === "receiver" &&
		!fn.metadata.strict &&
		!compilerValueKindMaskIsSubset(kind(), COMPILER_VALUE_KIND_OBJECT)
	)
		return undefined;
	return provenance.identityKinds === undefined ||
		compilerValueKindMaskIsSubset(kind(), provenance.identityKinds)
		? value
		: undefined;
}

function createProgramValueIdentityQuery(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	flow: CoreProgramFlowState,
): (functionId: CoreFunctionId, value: CoreValueId) => CoreValueId {
	const identities = new Map<CoreFunctionId, ReadonlyMap<CoreValueId, CoreValueId>>();
	const noIdentities = new Map<CoreValueId, CoreValueId>();
	return (functionId, value) => {
		const fn = program.function(functionId);
		if (fn.kernel.valueDefinitionKind(value) === 1) {
			const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
			if (
				fn.instructionOpcodeName(definition) !== "move" &&
				fn.instructionOpcodeName(definition) !== "callKnown" &&
				fn.registry.byId(fn.instructionOpcode(definition)).callTransfer?.result !==
					"call-completion"
			)
				return value;
		}
		let roots = identities.get(functionId);
		if (roots === undefined) {
			const inputs = new Map<CoreInstructionId, ReadonlyArray<CoreValueId>>();
			const cfg = () =>
				analyses
					.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.exceptional();
			let kind: ReturnType<typeof coreValueKindDemand> | undefined;
			const inputKind = (value: CoreValueId) =>
				(kind ??= coreValueKindDemand(
					program,
					fn,
					cfg,
					flow.targets,
					true,
					analyses.compilationContext,
				))(value);
			for (const [instruction, projection] of analyses.get(
				CORE_BUILTIN_RESULT_PROJECTIONS_ANALYSIS,
				{ scope: "function", function: functionId },
			)) {
				if (projection.input === undefined) continue;
				if (projection.identityKinds !== undefined) {
					kind ??= coreValueKindDemand(
						program,
						fn,
						cfg,
						flow.targets,
						true,
						analyses.compilationContext,
					);
					if (
						!compilerValueKindMaskIsSubset(
							kind(projection.input) ?? COMPILER_VALUE_KIND_TOP,
							projection.identityKinds,
						)
					)
						continue;
				}
				inputs.set(instruction, [projection.input]);
			}
			for (const site of flow.targets.outgoing(functionId)) {
				if (
					site.transfer.result !== "call-completion" ||
					site.targets.opaque ||
					site.targets.anyScript ||
					site.targets.functions.length === 0
				)
					continue;
				const values: Array<CoreValueId> = [];
				for (const target of site.targets.functions) {
					const value = forwardedCallResultValue(program, flow, target, site, inputKind);
					if (value === undefined) {
						values.length = 0;
						break;
					}
					values.push(value);
				}
				if (values.length > 0) inputs.set(site.instruction, values);
			}
			roots =
				inputs.size === 0
					? noIdentities
					: coreCanonicalValueRoots(fn, cfg(), undefined, (instruction) =>
							inputs.get(instruction),
						);
			identities.set(functionId, roots);
		}
		return roots.get(value) ?? value;
	};
}

function discoverProgramValueKindObservations(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	flow: CoreProgramFlowState,
	readValueKinds: () => CoreProgramValueKinds,
): ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreValueKindFold>> {
	const foldsByCaller = new Map<CoreFunctionId, ReadonlyArray<CoreValueKindFold>>();
	const pending = new Map<CoreFunctionId, Array<CoreInstructionId>>();
	const identity = createProgramValueIdentityQuery(program, analyses, flow);
	const observationOpcodes = coreValueKindObservationOpcodes(program.registry);
	const callOpcode = program.registry.get("call")?.id;
	const scannedOpcodes: Array<CoreOpcodeId> = [];
	observationOpcodes.forEach((name, opcode) => {
		if (name !== undefined) scannedOpcodes.push(opcode as CoreOpcodeId);
	});
	if (callOpcode !== undefined) scannedOpcodes.push(callOpcode);
	const integerRange = (
		functionId: CoreFunctionId,
		value: CoreValueId,
		consumer: CoreInstructionId,
	) =>
		analyses
			.get(CORE_LOOP_INDUCTION_ANALYSIS, { scope: "function", function: functionId })
			.range(value, program.function(functionId).instructionBlock(consumer));
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		let fixedKind: ReturnType<typeof coreValueKindDemand> | undefined;
		const folds: Array<CoreValueKindFold> = [];
		let demand = false;
		const kindMask = (value: CoreValueId) => {
			fixedKind ??= coreValueKindDemand(
				program,
				fn,
				() =>
					analyses
						.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
							scope: "function",
							function: functionId,
						})
						.exceptional(),
				flow.targets,
				flow.summaries.summary(functionId)?.externallyReachable === true,
				analyses.compilationContext,
			);
			const kind = fixedKind(value);
			if (kind === undefined) demand = true;
			return kind ?? COMPILER_VALUE_KIND_TOP;
		};
		const range = (value: CoreValueId, consumer: CoreInstructionId) =>
			integerRange(functionId, value, consumer);
		const root = (value: CoreValueId) => identity(functionId, value);
		const callability = (value: CoreValueId) =>
			coreCalleeTargetsCallability(flow.targets.targets(functionId, value));
		for (const instruction of fn.opcodeSites().instructions(scannedOpcodes)) {
			if (fn.kernel.instructionLive(instruction) === 0) continue;
			const opcode = observationOpcodes[fn.kernel.instructionOpcode(instruction)];
			demand = false;
			const typeofResult =
				opcode === "unary"
					? coreTypeofObservation(fn, instruction, kindMask, callability)
					: undefined;
			if (typeofResult !== undefined) {
				folds.push({ instruction, typeofResult });
				continue;
			}
			const normal =
				opcode === "callKnown" &&
				fn.kernel.instructionResultCount(instruction) === 1 &&
				fn.valueUseCount(
					fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
				) +
					fn.kernel.valueHandlerUseCount(
						fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
					) >
					0
					? coreWeakCollectionNormalConstant(fn, instruction, kindMask)
					: undefined;
			if (normal !== undefined) {
				folds.push({ instruction, normal });
				continue;
			}
			const result =
				opcode === undefined
					? undefined
					: coreValueKindObservation(
							program,
							fn,
							instruction,
							kindMask,
							range,
							root,
							undefined,
							callability,
						);
			if (result !== undefined) {
				folds.push({ instruction, result });
				continue;
			}
			let firstOperand: number | undefined;
			if (opcode === "binary") {
				const operator = fn.instructionAttributes(instruction).operator;
				if (
					operator === "==" ||
					operator === "!=" ||
					operator === "===" ||
					operator === "!=="
				)
					firstOperand = 0;
			} else if (opcode === undefined) {
				const builtin = fn.instructionAttributes(instruction).knownBuiltinCall as
					| { operation?: string }
					| undefined;
				if (builtin?.operation === "Object.is") firstOperand = 2;
			}
			const start = fn.kernel.instructionOperandStart(instruction);
			const count = fn.kernel.instructionOperandCount(instruction);
			if (firstOperand !== undefined && count > firstOperand + 1) {
				const left = fn.kernel.operandAt(start + firstOperand);
				const right = fn.kernel.operandAt(start + firstOperand + 1);
				if (
					left !== right &&
					identity(functionId, left) === identity(functionId, right)
				) {
					const preferred = compilerValueKindMaskIsSubset(kindMask(right), kindMask(left))
						? firstOperand + 1
						: firstOperand;
					folds.push({ instruction, opcode: opcode ?? "call", firstOperand, preferred });
					continue;
				}
			}
			if (demand) {
				let instructions = pending.get(functionId);
				if (instructions === undefined) pending.set(functionId, (instructions = []));
				instructions.push(instruction);
			}
		}
		if (folds.length > 0) foldsByCaller.set(functionId, folds);
	}
	if (pending.size > 0) {
		const kinds = readValueKinds();
		for (const [functionId, instructions] of pending) {
			const fn = program.function(functionId);
			const values = kinds.values(functionId);
			const kindMask = (value: CoreValueId) => values.kindMask(value);
			const range = (value: CoreValueId, consumer: CoreInstructionId) =>
				integerRange(functionId, value, consumer);
			const root = (value: CoreValueId) => identity(functionId, value);
			const callability = (value: CoreValueId) =>
				coreCalleeTargetsCallability(flow.targets.targets(functionId, value));
			const folds = [...(foldsByCaller.get(functionId) ?? [])];
			for (const instruction of instructions) {
				const normal = coreWeakCollectionNormalConstant(fn, instruction, kindMask);
				if (normal !== undefined) {
					folds.push({ instruction, normal });
					continue;
				}
				const typeofResult = coreTypeofObservation(
					fn,
					instruction,
					kindMask,
					callability,
				);
				if (typeofResult !== undefined) {
					folds.push({ instruction, typeofResult });
					continue;
				}
				const result = coreValueKindObservation(
					program,
					fn,
					instruction,
					kindMask,
					range,
					root,
					undefined,
					callability,
				);
				if (result !== undefined) folds.push({ instruction, result });
			}
			if (folds.length > 0) foldsByCaller.set(functionId, folds);
		}
	}
	return foldsByCaller;
}

function discoverProgramNormalResultFacts(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	flow: CoreProgramFlowState,
	readValueKinds: () => CoreProgramValueKindState,
): {
	readonly calls: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreNormalResultFact>>;
	readonly fields: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreRecordAccessFact>>;
	readonly awaits: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreNormalResultFact>>;
	readonly callInputs: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<CoreInstructionId, CoreCallInputFacts>
	>;
	readonly invocations: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<CoreInstructionId, CoreNativeInvocation>
	>;
} {
	const results = new Map<CoreFunctionId, Array<CoreNormalResultFact>>();
	const hostRanges = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, CoreNormalResultFact>
	>();
	const awaits = new Map<CoreFunctionId, Array<CoreNormalResultFact>>();
	const callInputs = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, CoreCallInputFacts>
	>();
	const inputWrappers = new Set<CoreFunctionId>();
	const invocations = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, CoreNativeInvocation>
	>();
	const localReturns = new Map<CoreFunctionId, number | undefined>();
	const inputKindQueries = new Map<
		CoreFunctionId,
		ReturnType<typeof coreValueKindDemand>
	>();
	const inputKind = (functionId: CoreFunctionId, value: CoreValueId) => {
		let query = inputKindQueries.get(functionId);
		if (query === undefined) {
			query = coreValueKindDemand(
				program,
				program.function(functionId),
				() =>
					analyses
						.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
							scope: "function",
							function: functionId,
						})
						.exceptional(),
				flow.targets,
				true,
				analyses.compilationContext,
			);
			inputKindQueries.set(functionId, query);
		}
		return query(value);
	};
	const pending = new Map<
		CoreFunctionId,
		Array<{ site: CoreIndexedCallSite; mask: number }>
	>();

	const joinRange = (
		left: CompilerIntegerRange | undefined,
		right: CompilerIntegerRange,
	): CompilerIntegerRange =>
		left === undefined
			? right
			: {
					minimum: Math.min(left.minimum, right.minimum),
					maximum: Math.max(left.maximum, right.maximum),
					exactSafeIntegers: true,
					excludesNegativeZero: true,
				};
	const returnMask = (target: CoreFunctionId): number => {
		if (!localReturns.has(target)) {
			const fn = program.function(target);
			const control = () =>
				analyses
					.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
						scope: "function",
						function: target,
					})
					.exceptional();
			const fixed = coreValueKindDemand(
				program,
				fn,
				control,
				flow.targets,
				true,
				analyses.compilationContext,
			);
			let mask: number | undefined = 0;
			if (fn.isAsync || fn.isGenerator) mask = COMPILER_VALUE_KIND_OBJECT;
			else
				for (const block of control().reachable) {
					const terminator = fn.blockTerminator(block);
					if (fn.instructionKind(terminator) !== "return") continue;
					const kind = fixed(
						fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)),
					);
					if (kind === undefined) {
						mask = undefined;
						break;
					}
					mask |= kind;
				}
			localReturns.set(target, mask);
		}
		const local = localReturns.get(target);
		return local !== undefined &&
			(local !== COMPILER_VALUE_KIND_TOP ||
				flow.summaries.summary(target)?.externallyReachable === true)
			? local
			: readValueKinds().summary(target).returnKind;
	};
	for (const functionId of flow.reachability.liveFunctions) {
		const fn = program.function(functionId);
		const projectedMask = (target: CoreFunctionId, site: CoreIndexedCallSite) => {
			const value = forwardedCallResultValue(program, flow, target, site, (value) =>
				inputKind(functionId, value),
			);
			if (value !== undefined) {
				const mask = inputKind(functionId, value);
				if (mask !== undefined && mask !== COMPILER_VALUE_KIND_TOP) return mask;
			}
			const callee = program.function(target);
			const provenance = flow.summaries.summary(target)?.returnProvenance;
			if (
				!callee.isAsync &&
				!callee.isGenerator &&
				provenance?.kind === "parameter" &&
				(provenance.identityKinds === undefined ||
					(provenance.identityKinds & COMPILER_VALUE_KIND_UNDEFINED) !== 0) &&
				site.arguments !== undefined &&
				provenance.index >= site.arguments.length
			)
				return COMPILER_VALUE_KIND_UNDEFINED;
			return returnMask(target);
		};
		for (const site of flow.targets.outgoing(functionId)) {
			const { instruction, targets } = site;
			const completion = fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer
				?.result;
			if (
				(completion !== "call-completion" && completion !== "construct-completion") ||
				targets.opaque ||
				(targets.anyScript && !flow.targets.sourceClosed) ||
				fn.kernel.instructionResultCount(instruction) !== 1
			)
				continue;
			const mask =
				completion === "construct-completion"
					? COMPILER_VALUE_KIND_OBJECT
					: targets.anyScript
						? (readValueKinds().anyScriptAggregate?.returnKind ?? 0)
						: targets.functions.reduce(
								(mask, target) => mask | projectedMask(target, site),
								0,
							);
			if (!compilerValueKindMaskIsValid(mask)) continue;
			let sites = pending.get(functionId);
			if (sites === undefined) pending.set(functionId, (sites = []));
			sites.push({ site, mask });
		}
	}
	const recordReads = new Map<
		CoreFunctionId,
		ReadonlyMap<CoreInstructionId, CoreRecordFieldAccess>
	>();
	const context = analyses.compilationContext;
	const hostMembersMayBeStable =
		flow.targets.sourceClosed &&
		context?.facts.world.primordialPolicy === "locked" &&
		!context.facts.world.realms;
	const awaitOpcode = program.registry.get("awaitFulfilled")?.id;
	const knownCallOpcode = program.registry.get("callKnown")?.id;
	const callOpcode = program.registry.get("call")?.id;
	const constructOpcode = program.registry.get("construct")?.id;
	const loadStaticOpcode = program.registry.get("loadPropertyStatic")?.id;
	const loadOpcode = program.registry.get("loadProperty")?.id;
	const hostSlots = context === undefined ? undefined : coreHostResultSlots(context);
	const hostContents = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, HostInitialContents>
	>();
	const locked = context?.facts.world.primordialPolicy === "locked";
	const projectHostInputs = (
		fn: CoreFunctionStore,
		call: CoreInstructionId,
		contents: HostInitialContents | undefined,
	) =>
		coreProjectHostContentInputs(fn, call, contents, (value) => {
			const heapBrand = analyses
				.get(CORE_LOCAL_FACT_BUNDLE_ANALYSIS, {
					scope: "function",
					function: fn.id,
				})
				.valueClasses.exactHeapBrand(value, call);
			return {
				mask:
					heapBrand === undefined
						? (inputKind(fn.id, value) ?? COMPILER_VALUE_KIND_TOP)
						: COMPILER_VALUE_KIND_OBJECT,
				heapBrand,
			};
		});
	const addHostContents = (
		functionId: CoreFunctionId,
		instruction: CoreInstructionId,
		contents: HostInitialContents | undefined,
	) => {
		if (contents === undefined) return;
		let row = hostContents.get(functionId);
		if (row === undefined)
			hostContents.set(
				functionId,
				(row = new Map<CoreInstructionId, HostInitialContents>()),
			);
		row.set(instruction, contents);
	};
	for (const functionId of flow.reachability.liveFunctions) {
		const fn = program.function(functionId);
		for (const instruction of fn.instructionIds()) {
			const opcode = fn.kernel.instructionOpcode(instruction);
			if (locked && opcode === knownCallOpcode)
				addHostContents(
					functionId,
					instruction,
					coreBuiltinInitialContents(fn, instruction, (value) =>
						inputKind(functionId, value),
					),
				);
			if (
				(opcode === callOpcode ||
					opcode === knownCallOpcode ||
					opcode === constructOpcode) &&
				flow.targets.graph.exactCallers(functionId).length !== 0 &&
				coreCallInputFacts(fn, instruction) !== undefined
			)
				inputWrappers.add(functionId);
			const call = opcode === callOpcode || opcode === constructOpcode;
			const getter =
				hostMembersMayBeStable && (opcode === loadStaticOpcode || opcode === loadOpcode);
			if (call || getter) {
				const attributes = fn.instructionAttributes(instruction);
				const wantsInputs =
					call &&
					hostMembersMayBeStable &&
					attributes[CORE_CALL_INPUT_FACTS_ATTRIBUTE] === undefined;
				const wantsEffects = coreNativeInvocation(fn, instruction) === undefined;
				const name = getter
					? coreHostPropertyName(program, fn, instruction)
					: wantsInputs || wantsEffects || locked
						? coreHostMemberCallName(
								program,
								fn,
								instruction,
								hostSlots,
								hostMembersMayBeStable,
							)
						: undefined;
				const inputs =
					wantsInputs &&
					name !== undefined &&
					(opcode === constructOpcode
						? builtinInputContract(name, true) !== undefined
						: hostHasInputContractMember(name));
				const effects =
					wantsEffects &&
					name !== undefined &&
					(getter ? hostGetterInvocationName(name) : hostInvocationName(name));
				if (locked && name !== undefined && coreHostContentsCandidate(name))
					addHostContents(
						functionId,
						instruction,
						projectHostInputs(
							fn,
							instruction,
							readValueKinds().hostCompletion(fn, instruction)?.immediate.initialContents,
						),
					);
				if (inputs || effects) {
					const kinds = readValueKinds();
					const host = kinds.hostCallContract(fn, instruction);
					if (inputs && kinds.hostMembersStable) {
						const facts = instantiateCoreCallInputFacts(
							fn,
							instruction,
							host?.inputs,
							host?.kind === "fulfill",
						);
						if (facts !== undefined) {
							const group =
								callInputs.get(functionId) ??
								new Map<CoreInstructionId, CoreCallInputFacts>();
							group.set(instruction, facts);
							callInputs.set(functionId, group);
							inputWrappers.add(functionId);
						}
					}
					if (effects) {
						const invocation = instantiateNativeInvocation(
							fn,
							instruction,
							host?.invocation,
							context?.facts.world.primordialPolicy === "locked",
							(value) =>
								analyses
									.get(CORE_CONDITIONAL_VALUE_KIND_ANALYSIS, {
										scope: "function",
										function: functionId,
									})
									.kindMask(value, fn.instructionBlock(instruction), instruction),
						);
						if (invocation !== undefined) {
							const group =
								invocations.get(functionId) ??
								new Map<CoreInstructionId, CoreNativeInvocation>();
							group.set(instruction, invocation);
							invocations.set(functionId, group);
						}
					}
				}
			}
			if (opcode === awaitOpcode) {
				if (locked && !context.facts.world.realms) {
					const contents = coreAwaitedHostContents(
						program,
						fn,
						instruction,
						(producer) => {
							const name = coreHostMemberCallName(
								program,
								fn,
								producer,
								hostSlots,
								hostMembersMayBeStable,
							);
							if (name === undefined || !coreHostContentsCandidate(name))
								return undefined;
							const completion = readValueKinds().hostCompletion(fn, producer);
							if (completion?.immediate.mask !== COMPILER_VALUE_KIND_OBJECT)
								return undefined;
							return {
								immediate: projectHostInputs(
									fn,
									producer,
									completion.immediate.initialContents,
								),
								fulfilled: projectHostInputs(
									fn,
									producer,
									completion.fulfilled?.initialContents,
								),
							};
						},
						() => readValueKinds().hostMembersStable,
						(value) => {
							const kind = inputKind(functionId, value);
							return kind !== undefined && (kind & COMPILER_VALUE_KIND_OBJECT) === 0;
						},
						(value) => {
							const target = coreCalleeTargetsSingleFunction(
								flow.targets.targets(functionId, value),
							);
							if (
								target === undefined ||
								program.function(target).isAsync ||
								program.function(target).isGenerator
							)
								return false;
							const summary = flow.summaries.summary(target);
							const origin = summary?.returnProvenance;
							return (
								origin?.kind === "parameter" &&
								origin.index === 0 &&
								(origin.identityKinds === undefined ||
									(origin.identityKinds & COMPILER_VALUE_KIND_OBJECT) !== 0) &&
								summary?.parameterEscape[0] === "returned" &&
								summary.parameterContainment[0] === "preserved" &&
								summary.effects.writes.length === 0 &&
								!summary.effects.callsUserCode &&
								!summary.effects.maySuspend
							);
						},
					);
					addHostContents(functionId, instruction, contents);
				}
				const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
				const mask = readValueKinds().values(functionId).latticeMask(value);
				if ((mask & COMPILER_VALUE_KIND_NUMBER) === 0 || !hostMembersMayBeStable)
					continue;
				const candidates = awaits.get(functionId);
				const fact = { instruction, mask: COMPILER_VALUE_KIND_NUMBER };
				if (candidates === undefined) awaits.set(functionId, [fact]);
				else candidates.push(fact);
			} else {
				let integerRange: CompilerIntegerRange | undefined;
				if (
					hostMembersMayBeStable &&
					coreHostImmediateRangeCandidate(program, fn, instruction) &&
					readValueKinds().hostMembersStable
				)
					integerRange = readValueKinds().hostCompletion(fn, instruction)?.immediate
						.integerRange;
				if (integerRange === undefined && opcode === knownCallOpcode) {
					const attributes = fn.instructionAttributes(instruction);
					if (
						!attributes.construct &&
						typeof attributes.operation === "string" &&
						ATOMIC_ELEMENT_RESULT_OPERATIONS.has(attributes.operation)
					) {
						const array = coreBuiltinCallInput(fn, instruction, 1)?.input;
						if (array !== undefined) {
							const classes = analyses.get(CORE_LOCAL_FACT_BUNDLE_ANALYSIS, {
								scope: "function",
								function: functionId,
							}).valueClasses;
							integerRange = builtinAtomicElementRange(
								classes.exactNumericTypedArray(array, instruction),
							);
						}
					}
				}
				if (integerRange === undefined) continue;
				let facts = hostRanges.get(functionId);
				if (facts === undefined)
					hostRanges.set(
						functionId,
						(facts = new Map<CoreInstructionId, CoreNormalResultFact>()),
					);
				const fact = { instruction, mask: COMPILER_VALUE_KIND_NUMBER, integerRange };
				facts.set(instruction, fact);
				const name = fn.instructionOpcodeName(instruction);
				if (name === "call" || name === "callKnown") {
					let calls = results.get(functionId);
					if (calls === undefined) results.set(functionId, (calls = []));
					calls.push(fact);
				}
			}
		}
	}
	if (context !== undefined && hostContents.size > 0)
		propagateCoreHostArrayReturns(
			program,
			flow.targets,
			context,
			hostContents,
			(functionId) =>
				analyses
					.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.exceptional(),
		);
	const readsFor = (functionId: CoreFunctionId) => {
		let reads = recordReads.get(functionId);
		if (reads === undefined) {
			reads = coreRecordFieldReads(program.function(functionId), () =>
				analyses
					.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.exceptional(),
			);
			recordReads.set(functionId, reads);
		}
		return reads;
	};
	let kinds: CoreProgramValueKindState | undefined;
	const nativeRecord = (functionId: CoreFunctionId, producer: CoreInstructionId) =>
		coreHostRecordFields(program, hostContents.get(functionId)?.get(producer));
	const literalRecord = (fn: CoreFunctionStore, producer: CoreInstructionId) => {
		if (fn.instructionOpcodeName(producer) !== "createObjectShaped") return undefined;
		const request = { scope: "function", function: fn.id } as const;
		const localKinds = analyses.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request);
		const ranges = analyses.get(CORE_LOOP_INDUCTION_ANALYSIS, request);
		return coreRecordLiteralFields(fn, producer, {
			mask: (value) => localKinds.kindMask(value),
			integerRange: (value) => ranges.range(value, fn.instructionBlock(producer)),
		});
	};
	const recordRanges = new Map<CoreFunctionId, CoreRecordValueKind>();
	const demandedRecords: Array<CoreFunctionId> = [];
	const demandRecord = (target: CoreFunctionId) => {
		if (recordRanges.has(target)) return;
		kinds ??= readValueKinds();
		const record = kinds.summary(target).returnRecord;
		if (
			record === undefined ||
			record === null ||
			!record.some((field) => field.mask === COMPILER_VALUE_KIND_NUMBER)
		)
			return;
		recordRanges.set(target, null);
		demandedRecords.push(target);
	};
	const recordResult = (site: CoreIndexedCallSite | undefined): CoreRecordValueKind => {
		if (
			site === undefined ||
			site.targets.opaque ||
			site.targets.anyScript ||
			site.targets.functions.length === 0
		)
			return undefined;
		kinds ??= readValueKinds();
		const caller = program.function(site.caller);
		const construct =
			caller.registry.byId(caller.instructionOpcode(site.instruction)).callTransfer
				?.result === "construct-completion";
		let record: CoreRecordValueKind = null;
		for (const target of site.targets.functions) {
			const summary = kinds.summary(target);
			if (
				construct &&
				summary.returnKind !== 0 &&
				summary.returnKind !== COMPILER_VALUE_KIND_OBJECT
			)
				return undefined;
			record = joinCoreRecordValueKinds(
				record,
				summary.returnKind === 0
					? null
					: recordRanges.has(target)
						? recordRanges.get(target)
						: summary.returnRecord,
			);
			if (record === undefined) break;
		}
		return record;
	};
	const demandRead = (functionId: CoreFunctionId, read: CoreRecordFieldAccess) => {
		for (const producer of read.producers) {
			const site = flow.targets.site(functionId, producer);
			if (site === undefined || site.targets.opaque || site.targets.anyScript) continue;
			for (const target of site.targets.functions) demandRecord(target);
		}
	};
	for (const functionId of flow.reachability.liveFunctions)
		for (const read of readsFor(functionId).values()) demandRead(functionId, read);
	for (let index = 0; index < demandedRecords.length; index++) {
		const functionId = demandedRecords[index]!;
		const fn = program.function(functionId);
		for (const read of readsFor(functionId).values()) demandRead(functionId, read);
		coreReturnedRecordKinds(
			fn,
			analyses
				.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
					scope: "function",
					function: functionId,
				})
				.exceptional(),
			{
				mask: (value, consumer, edge) =>
					kinds!
						.values(functionId)
						.latticeMask(
							value,
							edge ??
								(consumer === undefined ? undefined : fn.instructionBlock(consumer)),
						),
			},
			(instruction) => {
				const site = flow.targets.site(functionId, instruction);
				if (site !== undefined && !site.targets.opaque && !site.targets.anyScript)
					for (const target of site.targets.functions) demandRecord(target);
				return nativeRecord(functionId, instruction) ?? recordResult(site);
			},
		);
	}
	const returnRanges = new Map<CoreFunctionId, CoreIntegerRangeState>();
	const rangedSites = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, CoreIndexedCallSite>
	>();
	for (const [functionId, calls] of pending) {
		for (const { site, mask } of calls) {
			if (mask !== COMPILER_VALUE_KIND_NUMBER) continue;
			let sites = rangedSites.get(functionId);
			if (sites === undefined) {
				sites = new Map<CoreInstructionId, CoreIndexedCallSite>();
				rangedSites.set(functionId, sites);
			}
			sites.set(site.instruction, site);
			for (const target of site.targets.anyScript
				? program.functionIds()
				: site.targets.functions) {
				if (returnRanges.has(target)) continue;
				const kind = returnMask(target);
				if (kind === COMPILER_VALUE_KIND_NUMBER || kind === 0)
					returnRanges.set(target, null);
			}
		}
	}
	const joinState = (
		left: CoreIntegerRangeState,
		right: CoreIntegerRangeState,
	): CoreIntegerRangeState =>
		left === undefined || right === undefined
			? undefined
			: left === null
				? right
				: right === null
					? left
					: joinRange(left, right);
	const callRange = (
		site: CoreIndexedCallSite,
		query: CoreIntegerRangeQuery,
	): CoreIntegerRangeState => {
		let joined: CoreIntegerRangeState = null;
		const fn = program.function(site.caller);
		for (const target of site.targets.anyScript
			? program.functionIds()
			: site.targets.functions) {
			const forwarded = forwardedCallResultValue(program, flow, target, site, (value) =>
				inputKind(site.caller, value),
			);
			const projected =
				forwarded === undefined
					? undefined
					: query(forwarded, fn.instructionBlock(site.instruction));
			joined = joinState(
				joined,
				projected === undefined ? returnRanges.get(target) : projected,
			);
			if (joined === undefined) break;
		}
		return joined;
	};
	const queryFunction = (
		functionId: CoreFunctionId,
		adoptionBudget?: { remaining: number },
	): CoreIntegerRangeQuery => {
		const ranges = analyses.get(CORE_LOOP_INDUCTION_ANALYSIS, {
			scope: "function",
			function: functionId,
		});
		const sites = rangedSites.get(functionId);
		const reads = readsFor(functionId);
		const host = hostRanges.get(functionId);
		const awaited = awaits.get(functionId);
		if (
			sites === undefined &&
			reads.size === 0 &&
			host === undefined &&
			awaited === undefined
		)
			return (value, block) => ranges.range(value, block);
		const fn = program.function(functionId);
		const query = ranges.rangeQuery((instruction) => {
			const range = host?.get(instruction)?.integerRange;
			if (range !== undefined) return range;
			if (
				awaited !== undefined &&
				fn.kernel.instructionOpcode(instruction) === awaitOpcode
			) {
				const value = coreSuccessfulAwaitInput(fn, instruction);
				if (value !== undefined)
					return adoptedRange(
						fn,
						value,
						query,
						fn.instructionBlock(instruction),
						adoptionBudget ?? { remaining: 32 },
					);
			}
			const site = sites?.get(instruction);
			if (site !== undefined) return callRange(site, query);
			const read = reads.get(instruction);
			if (read === undefined) return coreInstructionResultIntegerRange(fn, instruction);
			const source = (producer: CoreInstructionId) =>
				literalRecord(fn, producer) ??
				nativeRecord(functionId, producer) ??
				recordResult(flow.targets.site(functionId, producer));
			const record = coreRecordAccessProducerFields(read, source);
			return coreRecordFieldReadIntegerRange(
				read,
				record,
				coreRecordAccessInitialFields(read, record, source),
				(value, consumer, edge) => query(value, edge ?? fn.instructionBlock(consumer)),
			);
		});
		return query;
	};
	const adoptedRange = (
		fn: CoreFunctionStore,
		value: CoreValueId,
		query: CoreIntegerRangeQuery,
		point: CoreControlPoint,
		budget: { remaining: number },
	): CoreIntegerRangeState => {
		if (budget.remaining-- <= 0) return undefined;
		const direct = query(value, point);
		if (direct !== undefined) return direct;
		if (fn.kernel.valueDefinitionKind(value) === 0) {
			const cfg = controlFor(fn.id);
			const block = fn.kernel.valueDefinitionOwner(value) as CoreBlockId;
			const index = fn.kernel.valueDefinitionIndex(value);
			let joined: CoreIntegerRangeState = null;
			let incoming = false;
			for (const edge of cfg.predecessors[block] ?? []) {
				if (!cfg.reachable.has(cfg.edges.from(edge))) continue;
				incoming = true;
				const argument = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (argument === undefined) return undefined;
				joined = joinState(joined, adoptedRange(fn, argument, query, edge, budget));
				if (joined === undefined) return undefined;
			}
			return incoming ? joined : undefined;
		}
		if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		const producer = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcodeName(producer);
		if (opcode === "move")
			return adoptedRange(
				fn,
				fn.kernel.operandAt(fn.kernel.instructionOperandStart(producer)),
				query,
				point,
				budget,
			);
		if (opcode === "call" || opcode === "callKnown") {
			if (!corePromiseValueIsPrivate(program, fn, value)) return undefined;
			const producerBlock = fn.instructionBlock(producer);
			const native = readValueKinds().hostCompletion(fn, producer)?.fulfilled
				?.integerRange;
			if (native !== undefined) return native;
			const promise = coreIntrinsicPromiseStaticCall(fn, producer);
			if (promise?.operation === "Promise.reject") return null;
			if (promise?.operation === "Promise.resolve" && promise.firstArgument !== undefined)
				return adoptedRange(fn, promise.firstArgument, query, producerBlock, budget);

			const continuation = corePromiseContinuation(program, fn, producer);
			if (continuation !== undefined && readValueKinds().hostMembersStable) {
				const values = readValueKinds().values(fn.id);
				if (
					values.latticeMask(continuation.receiver) !== COMPILER_VALUE_KIND_OBJECT ||
					!corePromiseIsProven(values.fulfillmentKind(continuation.receiver))
				)
					return undefined;
				const receiver = adoptedRange(
					fn,
					continuation.receiver,
					query,
					producerBlock,
					budget,
				);
				if (continuation.method === "finally") {
					const callback = continuation.first;
					if (callback === undefined) return receiver;
					const kind = inputKind(fn.id, callback);
					if (kind !== undefined && (kind & COMPILER_VALUE_KIND_OBJECT) === 0)
						return receiver;
					const targets = flow.targets.targets(fn.id, callback);
					if (targets.opaque || targets.anyScript) return undefined;
					return targets.functions.every((target) => {
						if (program.function(target).isGenerator) return false;
						const returned = readValueKinds().summary(target);
						return (
							(returned.returnKind & COMPILER_VALUE_KIND_OBJECT) === 0 ||
							corePromiseIsProven(returned.returnFulfillmentKind)
						);
					})
						? receiver
						: undefined;
				}
				const handler = (
					callback: CoreValueId | undefined,
					passthrough: CoreIntegerRangeState,
					parameter: CoreIntegerRangeState,
				): CoreIntegerRangeState => {
					if (callback === undefined) return passthrough;
					const kind = inputKind(fn.id, callback);
					if (kind !== undefined && (kind & COMPILER_VALUE_KIND_OBJECT) === 0)
						return passthrough;
					const targets = flow.targets.targets(fn.id, callback);
					if (targets.opaque || targets.anyScript) return undefined;
					let joined = targets.nonCallable === false ? null : passthrough;
					for (const target of targets.functions) {
						if (program.function(target).isGenerator) return undefined;
						const provenance = flow.summaries.summary(target)?.returnProvenance;
						const targetRange =
							provenance?.kind === "parameter" &&
							provenance.index === 0 &&
							(provenance.identityKinds === undefined ||
								(provenance.identityKinds & COMPILER_VALUE_KIND_NUMBER) !== 0)
								? parameter
								: adoptedReturns(target, budget);
						joined = joinState(joined, targetRange);
						if (joined === undefined) break;
					}
					return joined;
				};
				return continuation.method === "catch"
					? joinState(receiver, handler(continuation.first, null, undefined))
					: joinState(
							receiver === null ? null : handler(continuation.first, receiver, receiver),
							handler(continuation.second, null, undefined),
						);
			}
			const site = flow.targets.site(fn.id, producer);
			if (site === undefined || site.targets.opaque || site.targets.anyScript)
				return undefined;
			let joined: CoreIntegerRangeState = null;
			for (const target of site.targets.functions) {
				joined = joinState(joined, adoptedReturns(target, budget));
				if (joined === undefined) break;
			}
			return joined;
		}
		return undefined;
	};
	const controlFor = (functionId: CoreFunctionId) =>
		analyses
			.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, { scope: "function", function: functionId })
			.exceptional();
	const adoptedReturns = (
		functionId: CoreFunctionId,
		budget: { remaining: number },
	): CoreIntegerRangeState => {
		if (budget.remaining-- <= 0) return undefined;
		const fn = program.function(functionId);
		if (fn.isGenerator) return undefined;
		const cfg = controlFor(functionId);
		const query = queryFunction(functionId, budget);
		let joined: CoreIntegerRangeState = null;
		for (const block of cfg.reachable) {
			const terminator = fn.blockTerminator(block);
			if (fn.instructionKind(terminator) !== "return") continue;
			joined = joinState(
				joined,
				adoptedRange(
					fn,
					fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)),
					query,
					block,
					budget,
				),
			);
			if (joined === undefined) break;
		}
		return joined;
	};
	const expansions = new Map<CoreFunctionId, number>();
	const fieldExpansions = new Map<CoreFunctionId, Map<number, number>>();
	const widenRecordRanges = (
		functionId: CoreFunctionId,
		prior: CoreRecordValueKind,
		next: CoreRecordValueKind,
	): CoreRecordValueKind => {
		if (prior === undefined || prior === null || next === undefined || next === null)
			return next;
		return Object.freeze(
			next.map((field) => {
				const before = prior.find(
					(candidate) => candidate.key === field.key,
				)?.integerRange;
				const after = field.integerRange;
				if (
					before === undefined ||
					before === null ||
					after === undefined ||
					after === null ||
					compilerIntegerRangesEqual(before, after)
				)
					return field;
				let counts = fieldExpansions.get(functionId);
				if (counts === undefined)
					fieldExpansions.set(functionId, (counts = new Map<number, number>()));
				const count = (counts.get(field.key) ?? 0) + 1;
				counts.set(field.key, count);
				return count < 8
					? field
					: Object.freeze({
							key: field.key,
							mask: field.mask,
							...(field.heapBrand === undefined ? {} : { heapBrand: field.heapBrand }),
						});
			}),
		);
	};
	const tracked = (functionId: CoreFunctionId) =>
		returnRanges.has(functionId) || recordRanges.has(functionId);
	new CoreProgramFlowEngine(program).solveFunctions(
		new Set([...returnRanges.keys(), ...recordRanges.keys()]),
		(functionId, enqueue) => {
			const fn = program.function(functionId);
			const cfg = analyses
				.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
					scope: "function",
					function: functionId,
				})
				.exceptional();
			let query: CoreIntegerRangeQuery | undefined;
			let changed = false;
			if (returnRanges.has(functionId) && returnRanges.get(functionId) !== undefined) {
				query = queryFunction(functionId);
				let joined: CoreIntegerRangeState = null;
				for (const block of cfg.reachable) {
					const terminator = fn.blockTerminator(block);
					if (fn.instructionKind(terminator) !== "return") continue;
					joined = joinState(
						joined,
						query(
							fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)),
							block,
						),
					);
					if (joined === undefined) break;
				}
				const prior = returnRanges.get(functionId);
				let next = joinState(prior, joined);
				if (
					!(
						next === prior ||
						(next !== null && prior !== null && compilerIntegerRangesEqual(next, prior))
					)
				) {
					if (prior !== null && next !== undefined) {
						const count = (expansions.get(functionId) ?? 0) + 1;
						expansions.set(functionId, count);
						// Growing recursive intervals must converge without assuming an integer-only result.
						if (count >= 8) next = undefined;
					}
					returnRanges.set(functionId, next);
					changed = true;
				}
			}
			if (recordRanges.has(functionId)) {
				query ??= queryFunction(functionId);
				const prior = recordRanges.get(functionId);
				let next = joinCoreRecordValueKinds(
					prior,
					coreReturnedRecordKinds(
						fn,
						cfg,
						{
							mask: (value, consumer, edge) =>
								kinds!
									.values(functionId)
									.latticeMask(
										value,
										edge ??
											(consumer === undefined
												? undefined
												: fn.instructionBlock(consumer)),
									),
							integerRange: (value, consumer, edge) =>
								query!(value, edge ?? fn.instructionBlock(consumer)),
							heapBrand: (value) => kinds!.values(functionId).heapBrand(value),
						},
						(instruction) =>
							nativeRecord(functionId, instruction) ??
							recordResult(flow.targets.site(functionId, instruction)),
					),
				);
				if (!sameCoreRecordValueKind(prior, next)) {
					next = widenRecordRanges(functionId, prior, next);
					recordRanges.set(functionId, next);
					changed = true;
				}
			}
			if (!changed) return;
			for (const caller of flow.targets.graph.exactCallers(functionId))
				if (tracked(caller)) enqueue(caller);
			for (const caller of flow.targets.graph.wildcardCallers)
				if (tracked(caller)) enqueue(caller);
		},
	);

	for (const [functionId, calls] of pending) {
		const fn = program.function(functionId);
		let query: CoreIntegerRangeQuery | undefined;
		for (const { site, mask } of calls) {
			const instruction = site.instruction;
			if (hostRanges.get(functionId)?.has(instruction)) continue;
			let heapBrand: CoreHeapBrandState = null;
			if (mask === COMPILER_VALUE_KIND_OBJECT && site.targets.anyScript)
				heapBrand = readValueKinds().anyScriptAggregate?.returnHeapBrand;
			else if (mask === COMPILER_VALUE_KIND_OBJECT) {
				for (const target of site.targets.functions) {
					const returned = readValueKinds().summary(target);
					if (returned.returnKind !== 0)
						heapBrand = joinCoreHeapBrands(
							heapBrand,
							fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer?.result ===
								"construct-completion" &&
								returned.returnKind !== COMPILER_VALUE_KIND_OBJECT
								? undefined
								: returned.returnHeapBrand,
						);
				}
			}
			const integerRange =
				mask === COMPILER_VALUE_KIND_NUMBER
					? (callRange(site, (query ??= queryFunction(functionId))) ?? undefined)
					: undefined;
			const currentRange =
				fn.instructionAttributes(instruction)[CORE_NORMAL_RESULT_INTEGER_RANGE_ATTRIBUTE];
			if (
				fn.instructionAttributes(instruction)[CORE_CALL_RESULT_KIND_ATTRIBUTE] === mask &&
				fn.instructionAttributes(instruction)[CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE] ===
					(heapBrand ?? undefined) &&
				compilerIntegerRangesEqual(
					compilerIntegerRangeIsValid(currentRange) ? currentRange : undefined,
					integerRange,
				)
			)
				continue;
			let calls = results.get(functionId);
			if (calls === undefined) results.set(functionId, (calls = []));
			calls.push({
				instruction,
				mask,
				...(heapBrand === null || heapBrand === undefined ? {} : { heapBrand }),
				...(integerRange === undefined
					? {}
					: { integerRange: Object.freeze(integerRange) }),
			});
		}
	}
	for (const [functionId, candidates] of awaits) {
		const fn = program.function(functionId);
		const query = queryFunction(functionId);
		const facts: Array<CoreNormalResultFact> = [];
		for (const { instruction, mask } of candidates) {
			const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
			const integerRange = query(value, fn.instructionBlock(instruction));
			if (integerRange !== undefined && integerRange !== null)
				facts.push({ instruction, mask, integerRange });
		}
		awaits.set(functionId, facts);
	}
	const fieldResults = new Map<CoreFunctionId, Array<CoreRecordAccessFact>>();
	for (const functionId of flow.reachability.liveFunctions) {
		const fn = program.function(functionId);
		const records = new Map<CoreInstructionId, CoreRecordValueKind>();
		const contents = hostContents.get(functionId);
		const initialFields = (producer: CoreInstructionId): CoreRecordValueKind => {
			if (!records.has(producer))
				records.set(
					producer,
					literalRecord(fn, producer) ??
						nativeRecord(functionId, producer) ??
						recordResult(flow.targets.site(functionId, producer)),
				);
			return records.get(producer);
		};
		const discovered = new Map<CoreInstructionId, CoreRecordAccessFact>();
		if (contents !== undefined && context !== undefined) {
			const request = { scope: "function", function: functionId } as const;
			const arrayReads = coreHostArrayReads(
				program,
				fn,
				context,
				contents,
				() => analyses.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, request).exceptional(),
				() => analyses.get(CORE_LOOP_INDUCTION_ANALYSIS, request),
				(value) =>
					analyses.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request).kindMask(value) ===
					COMPILER_VALUE_KIND_NUMBER,
			);
			const receivers = new Map<CoreValueId, HostObjectKind>();
			for (const [instruction, result] of arrayReads) {
				discovered.set(instruction, { instruction, result, ownDataKey: undefined });
				if (result.hostObject !== undefined)
					receivers.set(
						fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
						result.hostObject,
					);
			}
			if (receivers.size > 0 && readValueKinds().hostMembersStable) {
				for (const value of receivers.keys()) {
					for (
						let use = fn.kernel.valueFirstUse(value);
						use >= 0;
						use = fn.kernel.useNext(use)
					) {
						if (!fn.kernel.useLive(use) || fn.kernel.useOperand(use) !== 0) continue;
						const instruction = fn.kernel.useInstruction(use);
						const opcode = fn.kernel.instructionOpcode(instruction);
						if (
							(opcode !== loadStaticOpcode && opcode !== loadOpcode) ||
							discovered.has(instruction)
						)
							continue;
						const contract = coreHostObjectResult(
							program,
							fn,
							instruction,
							hostSlots,
							receivers,
						);
						const result = coreHostCompletion(
							program,
							fn,
							instruction,
							contract,
							true,
						)?.immediate;
						if (result !== undefined && compilerValueKindMaskIsValid(result.mask))
							discovered.set(instruction, { instruction, result, ownDataKey: undefined });
					}
				}
			}
		}
		let query: CoreIntegerRangeQuery | undefined;
		for (const [instruction, read] of readsFor(functionId)) {
			const record = coreRecordAccessProducerFields(read, initialFields);
			if (!coreRecordFieldIsOwnData(read, record)) continue;
			const normalKind = coreRecordFieldInitialKind(
				read,
				record,
				COMPILER_VALUE_KIND_TOP,
			);
			const initial = coreRecordAccessInitialFields(read, record, initialFields);
			const initialKind =
				initial === record
					? normalKind
					: coreRecordFieldInitialKind(read, initial, COMPILER_VALUE_KIND_TOP);
			const literal = read.producers.some(
				(producer) => fn.instructionOpcodeName(producer) === "createObjectShaped",
			);
			const resultValue = fn.kernel.resultAt(
				fn.kernel.instructionResultStart(instruction),
			);
			let mask = normalKind === 0 ? 0 : initialKind;
			if (
				read.writes !== undefined &&
				normalKind !== 0 &&
				initialKind !== COMPILER_VALUE_KIND_TOP
			) {
				if (literal) {
					// Program value kinds only demand record payloads with summarized producers.
					const local = analyses.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, {
						scope: "function",
						function: functionId,
					});
					for (const { value } of read.writes) mask |= local.kindMask(value);
				} else {
					mask = (kinds ??= readValueKinds()).values(functionId).latticeMask(resultValue);
				}
			}
			const integerRange =
				mask !== COMPILER_VALUE_KIND_NUMBER
					? undefined
					: (coreRecordFieldReadIntegerRange(
							read,
							record,
							initial,
							(value, consumer, edge) =>
								(query ??= queryFunction(functionId))(
									value,
									edge ?? fn.instructionBlock(consumer),
								),
						) ?? undefined);
			let heapBrand =
				mask === COMPILER_VALUE_KIND_OBJECT && read.writes === undefined
					? (coreRecordFieldInitialHeapBrand(read, initial) ?? undefined)
					: undefined;
			if (mask === COMPILER_VALUE_KIND_OBJECT && heapBrand === undefined && !literal)
				heapBrand =
					(kinds ??= readValueKinds()).values(functionId).heapBrand(resultValue) ??
					undefined;
			discovered.set(instruction, {
				instruction,
				ownDataKey: record?.some(
					(field) => field.key === read.key && field.receiverMayBeNull,
				)
					? undefined
					: read.key,
				result: compilerValueKindMaskIsValid(mask)
					? {
							mask,
							...(integerRange === undefined ? {} : { integerRange }),
							...(heapBrand === undefined ? {} : { heapBrand }),
						}
					: undefined,
			});
		}
		for (const [instruction, store] of coreRecordFieldStores(fn, () =>
			analyses
				.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
					scope: "function",
					function: functionId,
				})
				.exceptional(),
		)) {
			const record = coreRecordAccessProducerFields(store, initialFields);
			if (coreRecordFieldIsOwnData(store, record, true))
				discovered.set(instruction, {
					instruction,
					ownDataKey: store.key,
					result: undefined,
				});
		}
		for (const instruction of fn.instructionIds()) {
			const header = fn.instructionHeader(instruction);
			if (typeof header === "string") continue;
			const opcode = header.opcode;
			if (
				opcode !== "loadProperty" &&
				opcode !== "loadPropertyStatic" &&
				opcode !== "storeProperty" &&
				opcode !== "storePropertyStatic"
			)
				continue;
			const attributes = fn.instructionAttributes(instruction);
			const normal = hostRanges.get(functionId)?.get(instruction);
			const fact =
				discovered.get(instruction) ??
				(normal === undefined
					? undefined
					: { instruction, result: normal, ownDataKey: undefined });
			if (
				fact === undefined &&
				attributes[CORE_RECORD_FIELD_KIND_ATTRIBUTE] === undefined &&
				attributes[CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE] === undefined &&
				attributes[CORE_KNOWN_OWN_DATA_ATTRIBUTE] === undefined
			)
				continue;
			const currentRange = attributes[CORE_NORMAL_RESULT_INTEGER_RANGE_ATTRIBUTE];
			const refinement = fn.instructionEffectRefinement(instruction);
			const effects = refinement?.effects;
			if (
				attributes[CORE_RECORD_FIELD_KIND_ATTRIBUTE] === fact?.result?.mask &&
				attributes[CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE] === fact?.result?.heapBrand &&
				compilerIntegerRangesEqual(
					compilerIntegerRangeIsValid(currentRange) ? currentRange : undefined,
					fact?.result?.integerRange,
				) &&
				attributes[CORE_KNOWN_OWN_DATA_ATTRIBUTE] ===
					(fact?.ownDataKey === undefined ? undefined : true) &&
				(fact?.ownDataKey === undefined ||
					(effects !== undefined &&
						!effects.mayThrow &&
						!effects.mayGc &&
						!effects.maySuspend &&
						!effects.callsUserCode))
			)
				continue;
			let facts = fieldResults.get(functionId);
			if (facts === undefined) fieldResults.set(functionId, (facts = []));
			facts.push(fact ?? { instruction, result: undefined, ownDataKey: undefined });
		}
	}
	projectCoreCallInputFactsThroughWrappers(
		program,
		analyses,
		flow,
		inputWrappers,
		callInputs,
	);
	return { calls: results, fields: fieldResults, awaits, callInputs, invocations };
}

function discoverProgramCallResultIdentities(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	flow: CoreProgramFlowState,
	callFacts: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreNormalResultFact>>,
): ReadonlyMap<CoreFunctionId, ReadonlyMap<CoreValueId, CoreValueId>> {
	const results = new Map<CoreFunctionId, ReadonlyMap<CoreValueId, CoreValueId>>();
	const identity = createProgramValueIdentityQuery(program, analyses, flow);
	for (const functionId of flow.reachability.liveFunctions) {
		const fn = program.function(functionId);
		const facts = new Map(
			callFacts.get(functionId)?.map((fact) => [fact.instruction, fact]),
		);
		const replacements = new Map<CoreValueId, CoreValueId>();
		let kind: ReturnType<typeof coreValueKindDemand> | undefined;
		const kindMask = (value: CoreValueId) => {
			kind ??= coreValueKindDemand(
				program,
				fn,
				() =>
					analyses
						.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
							scope: "function",
							function: functionId,
						})
						.exceptional(),
				flow.targets,
				true,
				analyses.compilationContext,
			);
			return kind(value) ?? COMPILER_VALUE_KIND_TOP;
		};
		const projections = analyses.get(CORE_BUILTIN_RESULT_PROJECTIONS_ANALYSIS, {
			scope: "function",
			function: functionId,
		});
		const candidates = new Set(projections.keys());
		for (const site of flow.targets.outgoing(functionId))
			if (site.transfer.result === "call-completion") candidates.add(site.instruction);
		for (const instruction of candidates) {
			if (fn.kernel.instructionResultCount(instruction) !== 1) continue;
			const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
			if (fn.valueUseCount(value) === 0 && fn.kernel.valueFirstHandlerUse(value) < 0)
				continue;
			const root = identity(functionId, value);
			const source = fn.valueRepresentation(root);
			const destination = fn.valueRepresentation(value);
			if (
				root === value ||
				!(
					source === destination ||
					(destination === "boxed" &&
						["i32", "f64", "boolean", "string"].includes(source)) ||
					(source === "i32" && destination === "f64")
				)
			)
				continue;
			// Normal completion can refine a forwarded value; its stronger result facts must survive.
			const fact = facts.get(instruction);
			const attributes = fn.instructionAttributes(instruction);
			const mask =
				fact?.mask ??
				attributes[CORE_CALL_RESULT_KIND_ATTRIBUTE] ??
				(fn.instructionOpcodeName(instruction) === "callKnown" &&
				typeof attributes.operation === "string"
					? builtinNormalResultKinds(attributes.operation)
					: undefined) ??
				(projections.has(instruction) ? kindMask(value) : undefined);
			if (
				typeof mask === "number" &&
				!compilerValueKindMaskIsSubset(kindMask(root), mask)
			)
				continue;
			const bound =
				(fact === undefined
					? attributes[CORE_NORMAL_RESULT_INTEGER_RANGE_ATTRIBUTE]
					: fact.integerRange) ??
				(projections.has(instruction) && mask === COMPILER_VALUE_KIND_NUMBER
					? analyses
							.get(CORE_LOOP_INDUCTION_ANALYSIS, {
								scope: "function",
								function: functionId,
							})
							.range(value, fn.instructionBlock(instruction))
					: undefined);
			const heapBrand =
				fact?.heapBrand ?? attributes[CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE];
			if (
				heapBrand !== undefined &&
				analyses
					.get(CORE_LOCAL_FACT_BUNDLE_ANALYSIS, {
						scope: "function",
						function: functionId,
					})
					.valueClasses.exactHeapBrand(root) !== heapBrand
			)
				continue;
			if (compilerIntegerRangeIsValid(bound)) {
				const range = analyses
					.get(CORE_LOOP_INDUCTION_ANALYSIS, { scope: "function", function: functionId })
					.range(root, fn.instructionBlock(instruction));
				if (
					range === undefined ||
					range.minimum < bound.minimum ||
					range.maximum > bound.maximum
				)
					continue;
			}
			replacements.set(value, root);
		}
		if (replacements.size > 0) results.set(functionId, replacements);
	}
	return results;
}

export function runCoreCrossCallTransforms(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	prepareCaller: CoreCrossCallCallerPreparation,
	limits?: CoreTransformBudgetLimits,
	initialFlow?: CoreProgramFlowState,
	candidateService?: CoreTransformCandidateService,
	readAccessors = true,
	collectAccessorWork = false,
	liveInstructions = 0,
	accessorExposure?: CoreAccessorCallExposure,
): CoreCrossCallTransformResult {
	const phaseLimits =
		limits ?? coreProgramTransformBudgets("cross-call", liveInstructions);
	let flow =
		initialFlow ?? analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" });
	const callerBudgetContext = {
		program,
		analyses,
		liveInstructions:
			liveInstructions ||
			flow.reachability.liveFunctions.reduce(
				(total, caller) =>
					total + program.function(caller).liveStorageCounts().instructions,
				0,
			),
	};
	const service =
		candidateService ??
		new CoreTransformCandidateService(phaseLimits, true, callerBudgetContext);
	const providers = analyses.compilationContext.data.sourceBuiltinProviders;
	const providerSources = providers?.length
		? new Set(providers.map(({ id }) => id))
		: undefined;
	// Source builtin module IDs are the source paths of their functions, including clones.
	const isProviderCaller =
		providerSources === undefined
			? undefined
			: (caller: CoreFunctionId) =>
					providerSources.has(program.function(caller).metadata.sourcePath);
	service.reserveApplicationBudget(isProviderCaller);
	const budgetBaseline = service.statistics();
	const accessorWork: CoreReadAccessorWork | undefined = collectAccessorWork
		? {
				...EMPTY_CORE_READ_ACCESSOR_WORK,
				accessorApplications: [],
				accessorLoopApplications: [],
			}
		: undefined;
	let summaries = flow.summaries;
	let callGraphFunctionsAnalyzed = summaries.targets.statistics.functionsAnalyzed;
	let summaryFunctionsAnalyzed = summaries.statistics.functionsAnalyzed;
	let sccNodesAnalyzed = summaries.statistics.sccNodesAnalyzed;
	let sccEdgeVisits = summaries.statistics.sccEdgeVisits;
	let sccTransfers = summaries.statistics.sccTransfers;
	let callerWakeups = summaries.statistics.callerWakeups;
	let wildcardAggregateRecomputations = summaries.statistics.aggregateRecomputations;
	let exactReverseCallerVisits = summaries.statistics.exactReverseCallerVisits;
	let wildcardReverseCallerVisits = summaries.statistics.wildcardReverseCallerVisits;
	let valueKindFunctionEvaluations = 0;
	let valueKinds: CoreProgramValueKindState | undefined;
	const readValueKinds = () => {
		const next = analyses.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
			scope: "program",
		}).kinds;
		if (next !== valueKinds) {
			valueKindFunctionEvaluations += next.statistics.functionsEvaluated;
			wildcardAggregateRecomputations += next.statistics.aggregateRecomputations;
			exactReverseCallerVisits += next.statistics.exactReverseCallerVisits;
			wildcardReverseCallerVisits += next.statistics.wildcardReverseCallerVisits;
		}
		valueKinds = next;
		return next;
	};
	let instructionsIntroduced = 0;
	let blocksIntroduced = 0;
	let waves = 0;
	let callerEditSessions = 0;
	let callerLocalOptimizations = 0;
	let programFlowResolves = 1;
	let valueKindFolds = 0;
	let callResultKindFacts = 0;
	let callResultIdentities = 0;
	const optimizedFunctions = new Set<CoreFunctionId>();
	// Clones are new functions rather than growth of their callers, so they draw on a budget of their own.
	// Each clone is charged to the function it copies; the variant cap bounds that per function.
	const cloneBudgetFeatures = {
		liveInstructions,
		maximumVariants: CALLBACK_SPECIALIZATION_VARIANTS,
		maximumInstructions: CALLBACK_SPECIALIZATION_MAX_INSTRUCTIONS,
	};
	const cloneCallerCeiling =
		4 * CALLBACK_SPECIALIZATION_VARIANTS * CALLBACK_SPECIALIZATION_MAX_INSTRUCTIONS;
	const cloneLimits: CoreTransformBudgetLimits = Object.freeze({
		...phaseLimits,
		perCallerGeneratedCode: clampCoreOptimizationLimit(
			coreOptimizationPolicy.callbackCloneBudget({
				...cloneBudgetFeatures,
				budget: "generatedCode",
			}),
			cloneCallerCeiling,
		),
		perCallerCompilerWork: clampCoreOptimizationLimit(
			coreOptimizationPolicy.callbackCloneBudget({
				...cloneBudgetFeatures,
				budget: "compilerWork",
			}),
			cloneCallerCeiling,
		),
	});
	const cloneRounds = clampCoreOptimizationLimit(
		coreOptimizationPolicy.callbackCloneRounds({ liveInstructions }),
		8,
	);
	const cloneVariants = new Map<CoreFunctionId, number>();
	const clones = new Set<CoreFunctionId>();
	let cloneGeneratedCode = 0;
	let cloneCompilerWork = 0;
	const specialized = specializeCoreStaticArguments(
		program,
		analyses,
		summaries,
		service,
		phaseLimits,
	);

	if (specialized.length !== 0) {
		flow = analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" });
		summaries = flow.summaries;
		programFlowResolves++;
	}

	const refreshFlow = () => {
		const priorFlow = flow;
		flow = analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" });
		programFlowResolves++;
		summaries = flow.summaries;
		if (flow.targets !== priorFlow.targets) {
			callGraphFunctionsAnalyzed += summaries.targets.statistics.functionsAnalyzed;
		}
		if (summaries !== priorFlow.summaries) {
			summaryFunctionsAnalyzed += summaries.statistics.functionsAnalyzed;
			sccNodesAnalyzed += summaries.statistics.sccNodesAnalyzed;
			sccEdgeVisits += summaries.statistics.sccEdgeVisits;
			sccTransfers += summaries.statistics.sccTransfers;
			callerWakeups += summaries.statistics.callerWakeups;
			wildcardAggregateRecomputations += summaries.statistics.aggregateRecomputations;
			exactReverseCallerVisits += summaries.statistics.exactReverseCallerVisits;
			wildcardReverseCallerVisits += summaries.statistics.wildcardReverseCallerVisits;
		}
	};
	const capturedPrefixes = specializeCoreCapturedPrefixes(
		program,
		summaries,
		service,
		phaseLimits,
		flow.reachability.liveFunctions,
	);
	if (capturedPrefixes.changed.length > 0) {
		refreshFlow();
		instructionsIntroduced += capturedPrefixes.instructions;
		blocksIntroduced += capturedPrefixes.blocks;
	}

	/*
	 * Two waves cover the whole program. Each later wave revisits only the callers
	 * whose transforms consumed budget in the wave before, where those transforms
	 * expose new candidates, such as the next generator loop of a caller that fused
	 * one. Every such wave therefore follows applied work: at most one per budgeted
	 * transform, so the shared budgets bound their number, and their discovery covers
	 * callers the previous wave just optimized locally.
	 */
	let focus: ReadonlySet<CoreFunctionId> | undefined;
	for (let wave = 0; wave < 2 || focus !== undefined; wave++) {
		// Inlines into clones may expose the callees of inlined forwarders to the next wave.
		const exhausted = service.programBudgetExhaustionReason(phaseLimits);
		if (
			exhausted !== undefined &&
			!(wave === 0 && (specialized.length > 0 || capturedPrefixes.changed.length > 0)) &&
			!(wave > 0 && exhausted === "generated-code-cost" && clones.size > 0)
		)
			break;
		const cloned = new Set<CoreFunctionId>();
		const devirtualized =
			focus === undefined
				? devirtualizeCoreFunctionPrototypeCalls(
						program,
						summaries,
						new Set(flow.reachability.liveFunctions),
					)
				: { changed: [], instructions: 0 };
		if (devirtualized.changed.length !== 0) {
			for (const functionId of devirtualized.changed) cloned.add(functionId);
			instructionsIntroduced += devirtualized.instructions;
			flow = analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" });
			summaries = flow.summaries;
			programFlowResolves++;
		}
		// Clones of forwarding helpers expose their callees' sites to the next round. Each
		// round reconsiders every candidate, since one declined earlier may now fit.
		for (let round = 0; focus === undefined && round < cloneRounds; round++) {
			const roundFeatures = { wave, round, rounds: cloneRounds, liveInstructions };
			const roundLimits: CoreTransformBudgetLimits = Object.freeze({
				...cloneLimits,
				programGeneratedCode: clampCoreOptimizationLimit(
					coreOptimizationPolicy.callbackCloneRoundBudget({
						...roundFeatures,
						budget: "generatedCode",
						total: cloneLimits.programGeneratedCode,
						consumed: cloneGeneratedCode,
					}),
					Math.max(0, cloneLimits.programGeneratedCode - cloneGeneratedCode),
				),
				programCompilerWork: clampCoreOptimizationLimit(
					coreOptimizationPolicy.callbackCloneRoundBudget({
						...roundFeatures,
						budget: "compilerWork",
						total: cloneLimits.programCompilerWork,
						consumed: cloneCompilerWork,
					}),
					Math.max(0, cloneLimits.programCompilerWork - cloneCompilerWork),
				),
			});
			const roundService = new CoreTransformCandidateService(
				roundLimits,
				true,
				callerBudgetContext,
			);
			roundService.reserveApplicationBudget(isProviderCaller);
			const live = new Set(flow.reachability.liveFunctions);
			const changed = [
				...specializeCoreCallbackArguments(
					program,
					summaries,
					roundService,
					roundLimits,
					live,
					cloneVariants,
					clones,
				),
				...specializeCoreClosureFactories(
					program,
					summaries,
					roundService,
					roundLimits,
					live,
					cloneVariants,
					clones,
				),
			];
			const consumed = roundService.statistics();
			cloneGeneratedCode += consumed.generatedCodeConsumed;
			cloneCompilerWork += consumed.compilerWorkConsumed;
			if (changed.length === 0) break;
			for (const functionId of changed) cloned.add(functionId);
			flow = analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" });
			summaries = flow.summaries;
			programFlowResolves++;
		}
		const instanceMethodHints = coreInstanceMethodHints(
			program,
			analyses.compilationContext,
		);
		// One estimate serves every wave: inlining changes which sites remain, not how
		// often their callers run, and each site's block frequency follows its caller's
		// current control flow.
		if (wave === 0)
			service.useCallFrequencies(
				new CoreCallFrequencies(program, analyses, flow, instanceMethodHints),
			);
		discoverCoreCrossCallCandidates(
			program,
			analyses,
			summaries,
			service,
			readValueKinds,
			new Set(flow.reachability.liveFunctions),
			focus,
			readAccessors,
			accessorWork,
			clones,
			instanceMethodHints,
		);
		const foldsByCaller =
			focus === undefined
				? discoverProgramValueKindObservations(program, analyses, flow, readValueKinds)
				: new Map<CoreFunctionId, ReadonlyArray<CoreValueKindFold>>();
		const editors = new Map<CoreFunctionId, CoreEditor>();
		const appliedCallers = new Set<CoreFunctionId>([
			...(wave === 0 ? [...specialized, ...capturedPrefixes.changed] : []),
			...cloned,
		]);
		for (const functionId of appliedCallers)
			editors.set(functionId, CoreEditor.open(program, functionId));
		let published = appliedCallers.size !== 0;
		const fusionOnlyCallers = new Set<CoreFunctionId>();
		const budgetedCallers = new Set<CoreFunctionId>();
		for (
			let candidate = service.next();
			candidate !== undefined;
			candidate = service.next()
		) {
			const exhausted = service.programBudgetExhaustionReason(phaseLimits);
			// Candidates that add no code, or complete a clone, still fit.
			if (
				exhausted === "generated-code-cost" &&
				candidate.generatedCodeCost > 0 &&
				candidate.cloneSpecialization !== true
			) {
				service.recordDeclined(exhausted);
				continue;
			}
			if (exhausted !== undefined && exhausted !== "generated-code-cost") {
				service.recordDeclined(exhausted);
				service.discardPending(exhausted);
				break;
			}
			const decline = service.admit(candidate, phaseLimits);
			if (decline !== undefined) {
				service.recordDeclined(decline);
				continue;
			}
			// Privacy covers every invocation, so unpublished edits anywhere invalidate it,
			// except another caller's fusions: a fused generator body is numeric, so it
			// adds no invocation of any function beyond twins of its own target, and
			// leaves every generator body as it was.
			if (
				(candidate.kind === "generator-fusion" &&
					[...editors].some(
						([functionId, editor]) =>
							editor.pendingEdits !== 0 &&
							(functionId === candidate.caller || !fusionOnlyCallers.has(functionId)),
					)) ||
				(candidate.kind === "iterable-fusion" &&
					(editors.get(candidate.caller)?.pendingEdits ?? 0) !== 0)
			) {
				service.recordDeclined("stale-anchor");
				continue;
			}
			const editor =
				editors.get(candidate.caller) ?? CoreEditor.open(program, candidate.caller);
			editors.set(candidate.caller, editor);
			const applied = applyCandidate(
				program,
				summaries,
				analyses.compilationContext,
				candidate,
				editor,
			);
			if (applied === undefined) {
				service.recordDeclined("unsupported-graph");
				continue;
			}
			service.recordApplied(candidate);
			if (candidate.generatedCodeCost > 0 || candidate.compilerWorkCost > 0)
				budgetedCallers.add(candidate.caller);
			if (candidate.kind === "generator-fusion" && !appliedCallers.has(candidate.caller))
				fusionOnlyCallers.add(candidate.caller);
			else fusionOnlyCallers.delete(candidate.caller);
			appliedCallers.add(candidate.caller);
			instructionsIntroduced += applied.instructionsIntroduced;
			blocksIntroduced += applied.blocksIntroduced;
			if (
				candidate.kind === "generator-fusion" ||
				candidate.kind === "iterable-fusion" ||
				candidate.kind === "factory-projection" ||
				candidate.kind === "inline" ||
				candidate.kind === "synchronous-callback-inline" ||
				candidate.kind === "guarded-inline" ||
				candidate.kind === "finite-dispatch" ||
				candidate.kind === "read-accessor" ||
				candidate.kind === "guarded-read-accessor" ||
				candidate.kind === "array-iteration-inline"
			) {
				published = true;
			}
		}
		for (const [functionId, folds] of foldsByCaller) {
			const fn = program.function(functionId);
			const editor = editors.get(functionId) ?? CoreEditor.open(program, functionId);
			editors.set(functionId, editor);
			for (const fold of folds) {
				const { instruction } = fold;
				if (!fn.isInstructionLive(instruction)) continue;
				if ("normal" in fold) {
					if (
						fn.instructionOpcodeName(instruction) !== "callKnown" ||
						fn.kernel.instructionResultCount(instruction) !== 1
					)
						continue;
					const normal = fold.normal;
					const output = fn.kernel.resultAt(
						fn.kernel.instructionResultStart(instruction),
					);
					const constant = editor.insertInstruction(
						fn.instructionBlock(instruction),
						instruction,
						normal.kind === "undefined" ? "createUndefined" : "createBoolean",
						[],
						{
							attributes: normal.kind === "boolean" ? { value: normal.value } : {},
							sourcePosition: fn.instructionSourcePosition(instruction),
						},
					);
					editor.replaceValueUses(output, constant.outputs[0]!);
					valueKindFolds++;
				} else if ("typeofResult" in fold) {
					const stringIndex =
						program.stringConstantSlot(fold.typeofResult, "first") ??
						editor.appendStringConstants([
							Array.from(fold.typeofResult, (unit) => unit.charCodeAt(0)),
						]);
					editor.replaceInstruction(instruction, "createString", [], {
						attributes: { stringIndex },
						sourcePosition: fn.instructionSourcePosition(instruction),
					});
					valueKindFolds++;
				} else if ("result" in fold) {
					editor.replaceInstruction(instruction, "createBoolean", [], {
						attributes: { value: fold.result },
						sourcePosition: fn.instructionSourcePosition(instruction),
					});
					valueKindFolds++;
				} else {
					if (
						fn.instructionOpcodeName(instruction) !== fold.opcode ||
						fn.kernel.instructionOperandCount(instruction) <= fold.firstOperand + 1
					)
						continue;
					const start = fn.kernel.instructionOperandStart(instruction);
					const preferred = fn.kernel.operandAt(start + fold.preferred);
					const operands = Array.from(
						{ length: fn.kernel.instructionOperandCount(instruction) },
						(_, index) =>
							index === fold.firstOperand || index === fold.firstOperand + 1
								? preferred
								: fn.kernel.operandAt(start + index),
					);
					editor.replaceInstruction(
						instruction,
						fn.instructionOpcodeName(instruction),
						operands,
						{
							attributes: fn.instructionAttributes(instruction),
							sourcePosition: fn.instructionSourcePosition(instruction),
						},
					);
				}
				published = true;
				appliedCallers.add(functionId);
			}
		}
		const waveChanges: Array<CoreChangeSet> = [];
		const finishCallers: Array<{
			function: CoreFunctionId;
			finish: () => CoreCrossCallFunctionOptimizationResult;
		}> = [];
		for (const [functionId, editor] of [...editors].sort(
			([left], [right]) => left - right,
		)) {
			callerEditSessions++;
			if (!appliedCallers.has(functionId)) {
				editor.commit();
				continue;
			}
			const virtualCapture = virtualizeGuardedCallbackEnvironment(
				program,
				functionId,
				editor,
			);
			if (virtualCapture !== undefined) {
				instructionsIntroduced += virtualCapture.instructionsIntroduced;
			}
			finishCallers.push({
				function: functionId,
				finish: prepareCaller(wave, functionId, editor),
			});
			callerLocalOptimizations++;
		}
		// Shared facts must not observe another caller's uncommitted rewrites.
		for (const { function: functionId, finish } of finishCallers) {
			const optimized = finish();
			if (optimized.function !== functionId) {
				throw new Error(
					`Cross-call session for function ${functionId} returned function ${optimized.function}`,
				);
			}
			optimizedFunctions.add(functionId);
			if (optimized.changes !== undefined && optimized.changes.edits > 0) {
				waveChanges.push(optimized.changes);
			}
		}
		if (waveChanges.length === 0 || !published) break;
		waves++;
		// An inlined callee can carry a class accessor read into its caller's loop, which
		// the exposure before the first wave never saw; probing it now lets the next wave
		// inline the accessor.
		const exposedCallers =
			accessorExposure?.expose(finishCallers.map(({ function: caller }) => caller)) ?? [];
		refreshFlow();
		const spent = service.programBudgetExhaustionReason(phaseLimits);
		if (spent !== undefined && (spent !== "generated-code-cost" || clones.size === 0))
			break;
		// Committed edits can introduce consumers without changing published summaries.
		if (wave >= 1)
			focus =
				budgetedCallers.size === 0 && exposedCallers.length === 0
					? undefined
					: new Set([...budgetedCallers, ...exposedCallers]);
	}
	if (analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" }) !== flow)
		refreshFlow();
	const {
		calls: callKindsByCaller,
		fields: recordKindsByCaller,
		awaits: awaitRangesByCaller,
		callInputs: callInputsByCaller,
		invocations: invocationsByCaller,
	} = discoverProgramNormalResultFacts(program, analyses, flow, readValueKinds);
	const awaitKindsByCaller = new Map<
		CoreFunctionId,
		Array<{
			instruction: CoreInstructionId;
			facts: CoreNormalResultFacts | undefined;
		}>
	>();
	const awaitOpcode = program.registry.get("awaitFulfilled")?.id;
	let awaitResults: CoreProgramValueKindState | undefined;
	for (const functionId of flow.reachability.liveFunctions) {
		const fn = program.function(functionId);
		const ranges = awaitRangesByCaller.get(functionId);
		for (const instruction of fn.instructionIds()) {
			if (fn.kernel.instructionOpcode(instruction) !== awaitOpcode) continue;
			const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
			const result = (awaitResults ??= readValueKinds()).values(functionId);
			const integerRange = ranges?.find(
				(fact) => fact.instruction === instruction,
			)?.integerRange;
			const mask =
				integerRange === undefined
					? result.latticeMask(value)
					: COMPILER_VALUE_KIND_NUMBER;
			const heapBrand =
				mask === COMPILER_VALUE_KIND_OBJECT
					? (result.heapBrand(value) ?? undefined)
					: undefined;
			const facts = compilerValueKindMaskIsValid(mask)
				? { mask, heapBrand, integerRange }
				: undefined;
			const currentRange =
				fn.instructionAttributes(instruction)[CORE_NORMAL_RESULT_INTEGER_RANGE_ATTRIBUTE];
			if (
				fn.instructionAttributes(instruction)[CORE_AWAIT_RESULT_KIND_ATTRIBUTE] ===
					facts?.mask &&
				fn.instructionAttributes(instruction)[CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE] ===
					facts?.heapBrand &&
				compilerIntegerRangesEqual(
					compilerIntegerRangeIsValid(currentRange) ? currentRange : undefined,
					integerRange,
				)
			)
				continue;
			let edits = awaitKindsByCaller.get(functionId);
			if (edits === undefined) awaitKindsByCaller.set(functionId, (edits = []));
			edits.push({ instruction, facts });
		}
	}
	const callIdentitiesByCaller = discoverProgramCallResultIdentities(
		program,
		analyses,
		flow,
		callKindsByCaller,
	);
	if (
		callKindsByCaller.size > 0 ||
		callInputsByCaller.size > 0 ||
		invocationsByCaller.size > 0 ||
		callIdentitiesByCaller.size > 0 ||
		awaitKindsByCaller.size > 0 ||
		recordKindsByCaller.size > 0
	) {
		const finishCallers: Array<() => CoreCrossCallFunctionOptimizationResult> = [];
		for (const functionId of new Set([
			...callKindsByCaller.keys(),
			...callInputsByCaller.keys(),
			...invocationsByCaller.keys(),
			...callIdentitiesByCaller.keys(),
			...awaitKindsByCaller.keys(),
			...recordKindsByCaller.keys(),
		])) {
			const fn = program.function(functionId);
			const editor = CoreEditor.open(program, functionId);
			for (const [instruction, invocation] of invocationsByCaller.get(functionId) ?? [])
				editor.setNativeInvocation(instruction, invocation);
			for (const [instruction, facts] of callInputsByCaller.get(functionId) ?? [])
				editor.setCallInputFacts(instruction, facts);
			for (const { instruction, facts } of awaitKindsByCaller.get(functionId) ?? [])
				editor.setNormalResultFacts(instruction, facts);
			for (const fact of callKindsByCaller.get(functionId) ?? []) {
				const { instruction } = fact;
				if (!fn.isInstructionLive(instruction)) continue;
				if (
					fn.instructionOpcodeName(instruction) !== "callKnown" &&
					!["call-completion", "construct-completion"].includes(
						fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer?.result ??
							"",
					)
				)
					continue;
				editor.setNormalResultFacts(instruction, fact);
				callResultKindFacts++;
			}
			for (const fact of recordKindsByCaller.get(functionId) ?? []) {
				const { instruction, ownDataKey } = fact;
				if (!fn.isInstructionLive(instruction)) continue;
				const opcode = fn.instructionOpcodeName(instruction);
				const store = opcode === "storeProperty" || opcode === "storePropertyStatic";
				if (
					ownDataKey !== undefined &&
					(opcode === "loadProperty" || opcode === "storeProperty")
				) {
					editor.replaceInstruction(
						instruction,
						store ? "storePropertyStatic" : "loadPropertyStatic",
						store
							? [
									fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction)),
									fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 2),
								]
							: [fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction))],
						{
							attributes: { stringIndex: ownDataKey },
							sourcePosition: fn.instructionSourcePosition(instruction),
						},
					);
				}
				if (!store) editor.setNormalResultFacts(instruction, fact.result);
				const ownEffects = store
					? RETURNED_RECORD_WRITE_EFFECTS
					: RETURNED_RECORD_READ_EFFECTS;
				const refinement = fn.instructionEffectRefinement(instruction);
				if (ownDataKey !== undefined) {
					const effects = refinement?.effects;
					if (effects === undefined || !effectSummariesEqual(effects, ownEffects)) {
						const proof = editor.addFact({
							kind: CORE_RECORD_OWN_DATA_EFFECT_FACT,
							value: ownDataKey,
							claims: [{ kind: "effect", instruction, effects: ownEffects }],
							validity: {
								kind: "summary",
								digest: `returned-record-own-data:${ownDataKey}`,
							},
							obligations: [],
							origin: "program-record-flow",
						});
						editor.setInstructionEffectRefinement(instruction, {
							effects: ownEffects,
							proof,
						});
					}
					editor.setKnownOwnDataHint(instruction, true);
				} else {
					if (
						["loadPropertyStatic", "storePropertyStatic"].includes(
							fn.instructionOpcodeName(instruction),
						)
					)
						editor.setKnownOwnDataHint(instruction, false);
					if (
						refinement !== undefined &&
						fn.fact(refinement.proof).kind === CORE_RECORD_OWN_DATA_EFFECT_FACT
					)
						editor.clearInstructionEffectRefinement(instruction);
				}
			}
			const identities = callIdentitiesByCaller.get(functionId);
			if (identities !== undefined) {
				const replacements = new Map<CoreValueId, CoreValueId>();
				for (const [value, root] of identities) {
					const representation = fn.valueRepresentation(value);
					let replacement = root;
					if (fn.valueRepresentation(root) !== representation) {
						const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
						const next = fn.kernel.instructionNext(instruction);
						replacement = editor.insertInstruction(
							fn.instructionBlock(instruction),
							next < 0 ? undefined : coreInstructionId(next),
							"move",
							[root],
							{
								outputRepresentations: [representation],
								sourcePosition: fn.instructionSourcePosition(instruction),
							},
						).outputs[0]!;
						instructionsIntroduced++;
					}
					replacements.set(value, replacement);
				}
				editor.replaceValueUsesMany(replacements);
				callResultIdentities += identities.size;
			}
			callerEditSessions++;
			callerLocalOptimizations++;
			finishCallers.push(prepareCaller("normal-result-facts", functionId, editor));
		}
		for (const finish of finishCallers) {
			const optimized = finish();
			optimizedFunctions.add(optimized.function);
		}
		waves++;
		refreshFlow();
	}
	const budget = service.statisticsSince(budgetBaseline);
	return Object.freeze({
		summaries,
		optimizedFunctions: Object.freeze([...optimizedFunctions]),
		statistics: Object.freeze({
			...budget,
			...(accessorWork ?? EMPTY_CORE_READ_ACCESSOR_WORK),
			waves,
			callerEditSessions,
			callerLocalOptimizations,
			programFlowResolves,
			instructionsIntroduced,
			blocksIntroduced,
			callGraphFunctionsAnalyzed,
			summaryFunctionsAnalyzed,
			sccNodesAnalyzed,
			sccEdgeVisits,
			sccTransfers,
			callerWakeups,
			valueKindFunctionEvaluations,
			valueKindFolds,
			callResultKindFacts,
			callResultIdentities,
			wildcardAggregateRecomputations,
			exactReverseCallerVisits,
			wildcardReverseCallerVisits,
		}),
	});
}
