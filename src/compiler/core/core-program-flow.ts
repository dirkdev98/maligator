import type {
	FunctionEffectSummary,
	ModuleEffectSummary,
	SummaryRootReason,
} from "../shared/effect-summary.ts";
import {
	CORE_ANY_SCRIPT_AGGREGATE,
	patchCoreCallGraph,
	updateCoreCallGraph,
} from "./core-call-graph.ts";
import type { CoreCallGraph, CoreCallGraphNode } from "./core-call-graph.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import { joinCoreHeapBrands } from "./core-heap-brands.ts";
import type { CoreHeapBrandState } from "./core-heap-brands.ts";
import {
	coreBuiltinInitialContents,
	coreHostRecordFields,
} from "./core-host-container-facts.ts";
import {
	coreHostCallbackReceivers,
	coreHostMemberIdentitiesAreStable,
	coreHostObjectResult,
	sameCallbackReceivers,
} from "./core-host-object-results.ts";
import type { CoreHostCallbackReceivers } from "./core-host-object-results.ts";
import {
	corePlatformSourceResult,
	coreHostCompletion,
	coreHostContentsCandidate,
	coreHostDirectCallContract,
	coreHostMemberCallName,
	coreHostResult,
	coreHostResultSlots,
} from "./core-host-results.ts";
import { CORE_FUNCTION_INDEX_LIST_ATTRIBUTES } from "./core-internal-attributes.ts";
import type { CoreControlEdge, CoreControlFlow } from "./core-ir-control-flow.ts";
import { coreInstructionId } from "./core-ir.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_OPTIMIZATION_OWNER } from "./core-optimization-owners.ts";
import type { CoreOptimizationReportBuilder } from "./core-optimization-report.ts";
import {
	CORE_TARGET_FACT_ANY_SCRIPT,
	coreProgramFlowHasTargetFact,
	coreProgramFlowTargetFacts,
	unsupportedTargetFacts,
} from "./core-program-flow-support.ts";
import type {
	CoreTargetFactPort,
	CoreTargetFactProofs,
	CoreTargetLocalFactPort,
} from "./core-program-flow-support.ts";
import {
	CORE_UNKNOWN_PROMISE,
	coreAwaitedCallbackParameter,
	coreIntrinsicPromiseStaticCall,
	corePromiseAdoptedKinds,
	corePromiseContinuation,
	corePromiseIsProven,
	corePromiseValueIsPrivate,
	coreSuccessfulAwaitInput,
} from "./core-promise-facts.ts";
import type { CorePromiseArgumentUse } from "./core-promise-facts.ts";
import {
	sameCoreRecordValueKind,
	joinCoreRecordValueKinds,
	coreRecordFieldInitialKind,
	coreRecordFieldInitialHeapBrand,
	coreRecordAccessInitialFields,
	coreRecordAccessProducerFields,
} from "./core-record-value-kinds.ts";
import type {
	CoreRecordValueKind,
	CoreRecordFieldAccess,
} from "./core-record-value-kinds.ts";
import {
	CORE_TERMINATOR_CODES,
	CORE_PROGRAM_FLOW_BODY,
	CORE_PROGRAM_FLOW_CALLS,
	CORE_PROGRAM_FLOW_CFG,
	CORE_PROGRAM_FLOW_EXCEPTION,
	CORE_PROGRAM_FLOW_NORMAL_RESULTS,
	CORE_PROGRAM_FLOW_MEMORY,
	CORE_PROGRAM_FLOW_REPRESENTATIONS,
} from "./core-store.ts";
import type {
	CoreFunctionStore,
	CoreProgram,
	CoreProgramFlowDomainMask,
} from "./core-store.ts";

export type CoreProgramFlowDimensionMask = number;

export const CORE_PROGRAM_FLOW_TARGETS = 1 << 0;
export const CORE_PROGRAM_FLOW_EFFECTS = 1 << 1;
export const CORE_PROGRAM_FLOW_ESCAPE = 1 << 2;
export const CORE_PROGRAM_FLOW_CONTAINMENT = 1 << 3;
export const CORE_PROGRAM_FLOW_RETURN_PROVENANCE = 1 << 4;
export const CORE_PROGRAM_FLOW_RETURN_KIND = 1 << 5;
export const CORE_PROGRAM_FLOW_RETURN_REPRESENTATION = 1 << 6;
export const CORE_PROGRAM_FLOW_REACHABILITY = 1 << 7;

export const CORE_PROGRAM_FLOW_RUNTIME_IDENTITY = 1 << 0;
export const CORE_PROGRAM_FLOW_INLINE_SOURCE = 1 << 1;

export type CoreProgramFlowReachabilityReason =
	| "program-entry"
	| "commonjs-module"
	| "source-builtin"
	| "host-install"
	| "open-world"
	| "finite-call"
	| "any-script"
	| "runtime-identity"
	| "inline-source";

export interface CoreProgramFlowReachabilityStatistics {
	readonly functions: number;
	readonly functionsIndexed: number;
	readonly structuralIndexEdges: number;
	readonly hostInstallSlotsRead: number;
	readonly functionsScanned: number;
	readonly exactCallEdgesFollowed: number;
	readonly wildcardCallerVisits: number;
	readonly aggregateDependencyVisits: number;
	readonly structuralEdgesFollowed: number;
	readonly resultSetUpdates: number;
	readonly deadFunctions: number;
}

export interface CoreProgramFlowTargetIndex {
	readonly sourceClosed: boolean;
	readonly graph: CoreCallGraph;
	readonly changedCallers: ReadonlySet<CoreFunctionId>;
	readonly changedEdgeCallers: ReadonlySet<CoreFunctionId>;
	publishedFunctions(functionId: CoreFunctionId): ReadonlyArray<CoreFunctionId>;
	targets?(functionId: CoreFunctionId, value: CoreValueId): CoreProgramFlowCallTargets;
	globalStoreTargets(slot: number): {
		readonly functions: ReadonlyArray<CoreFunctionId>;
		readonly anyScript: boolean;
		readonly opaque?: boolean;
	};
	outgoing(functionId: CoreFunctionId): ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly receiver?: CoreValueId;
		readonly arguments?: ReadonlyArray<CoreValueId>;
		readonly argumentPrefix?: ReadonlyArray<CoreValueId>;
		readonly targets: {
			readonly functions: ReadonlyArray<CoreFunctionId>;
			readonly anyScript: boolean;
			readonly opaque: boolean;
		};
	}>;
}

interface CoreProgramFlowKindInputs {
	readonly parameterKinds: ReadonlyArray<number>;
	readonly parameterFulfillmentKinds?: ReadonlyArray<number>;
	readonly receiverKind: number;
}

interface CoreProgramFlowKindReturn {
	readonly returnKind: number;
	readonly returnFulfillmentKind: number;
	readonly returnRecord?: CoreRecordValueKind;
	readonly returnHeapBrand?: CoreHeapBrandState;
}

export interface CoreProgramFlowValueKindSummary
	extends CoreProgramFlowKindInputs, CoreProgramFlowKindReturn {}

export interface CoreProgramFlowValueKindStatistics {
	readonly functions: number;
	readonly functionsEvaluated: number;
	readonly evaluationsReused: number;
	readonly functionsReused: number;
	/** Functions that can change the fixed point. Local readers can refresh after convergence. */
	readonly affectedFunctions: number;
	readonly callerWakeups: number;
	readonly calleeWakeups: number;
	readonly aggregateRecomputations: number;
	readonly exactReverseCallerVisits: number;
	readonly wildcardReverseCallerVisits: number;
	readonly aggregateFunctionVisits: number;
}

export interface CoreProgramFlowValueKinds<Analysis> {
	readonly changedFunctions: ReadonlySet<CoreFunctionId>;
	readonly statistics: CoreProgramFlowValueKindStatistics;
	values(functionId: CoreFunctionId): Analysis;
	summary(functionId: CoreFunctionId): CoreProgramFlowValueKindSummary;
}

/**
 * What a call to any script function may return. Its arguments need no aggregate:
 * every function such a call can reach is externally reachable, so its parameters
 * are already unknown.
 */
export interface CoreProgramFlowValueKindAggregate {
	readonly returnKind: number;
	readonly returnHeapBrand?: CoreHeapBrandState;
}

export interface CoreProgramFlowValueKindState<
	Analysis,
	Targets extends CoreProgramFlowTargetIndex = CoreProgramFlowTargetIndex,
> extends CoreProgramFlowValueKinds<Analysis> {
	readonly sourceClosed: boolean;
	readonly hostMembersStable: boolean;
	readonly hostCallbackReceivers: CoreHostCallbackReceivers | undefined;
	hostCompletion(
		fn: CoreFunctionStore,
		instruction: CoreInstructionId,
	): ReturnType<typeof coreHostCompletion>;
	hostCallContract(
		fn: CoreFunctionStore,
		instruction: CoreInstructionId,
	): ReturnType<typeof coreHostDirectCallContract>;
	readonly dataEpoch: number;
	readonly targets: Targets;
	readonly external: ReadonlyMap<CoreFunctionId, boolean>;
	readonly sloppyReceivers: ReadonlySet<CoreFunctionId>;
	readonly boundaryInputs: ReadonlyMap<CoreFunctionId, CoreProgramFlowKindInputs>;
	readonly valueAnalyses: ReadonlyMap<CoreFunctionId, Analysis>;
	readonly recordAlternatives: ReadonlyMap<CoreFunctionId, CoreRecordAlternatives>;
	readonly summaries: ReadonlyMap<CoreFunctionId, CoreProgramFlowValueKindSummary>;
	readonly anyScriptAggregate: CoreProgramFlowValueKindAggregate | undefined;
	readonly anyScriptAggregateFixed: boolean;
	readonly flowSlices: ReadonlyMap<CoreFunctionId, CoreValueKindCachedFlowSlice>;
}

export interface CoreValueAlternative {
	readonly value: CoreValueId;
	readonly instruction: CoreInstructionId;
	/** Carries predecessor-local facts without moving the originating operation. */
	readonly edge?: CoreControlEdge;
}

type CoreRecordAlternatives = ReadonlyMap<
	CoreInstructionId,
	ReadonlyArray<CoreValueAlternative>
>;

function sameRecordAlternatives(
	prior: CoreRecordAlternatives | undefined,
	current: CoreRecordAlternatives | undefined,
): boolean {
	if (prior === current) return true;
	if (prior === undefined || current === undefined || prior.size !== current.size)
		return false;
	for (const [instruction, writes] of current) {
		const priorWrites = prior.get(instruction);
		if (priorWrites === undefined || priorWrites.length !== writes.length) return false;
		for (let index = 0; index < writes.length; index++) {
			const left = priorWrites[index]!;
			const right = writes[index]!;
			if (
				left.value !== right.value ||
				left.instruction !== right.instruction ||
				left.edge !== right.edge
			)
				return false;
		}
	}
	return true;
}

export interface CoreValueAlternatives {
	readonly values: ReadonlyArray<CoreValueAlternative>;
	/** A definite overwrite can remove every initial value without making the producer empty. */
	readonly hasNormalResult: boolean;
}

export interface CoreProgramFlowValueKindInputs {
	readonly context?: CoreCompilationContext;
	readonly operationResultHeapBrand?: (
		instruction: CoreInstructionId,
	) => CoreHeapBrandState;
	readonly demandedValues: ReadonlyArray<CoreValueId>;
	readonly parameterMasks?: ReadonlyArray<number>;
	readonly parameterFulfillmentKinds?: ReadonlyArray<number>;
	readonly operationFulfillmentKind?: (
		instruction: CoreInstructionId,
	) => number | undefined;
	readonly promiseArgumentIsPrivate?: (
		instruction: CoreInstructionId,
		operand: number,
	) => CorePromiseArgumentUse | undefined;
	readonly promiseCallback?: (
		value: CoreValueId,
	) => CorePromiseCallbackResult | undefined;
	readonly receiverMask?: number;
	readonly operationResultMask?: (
		instruction: CoreInstructionId,
		result: CoreValueId,
	) => number | undefined;
	readonly operationResultAlternatives?: (
		instruction: CoreInstructionId,
		result: CoreValueId,
	) => CoreValueAlternatives | undefined;
	readonly elementLoadMask?: (instruction: CoreInstructionId) => number | undefined;
}

export interface CorePromiseCallbackResult {
	readonly maySkip: boolean;
	readonly settledKind: number;
	readonly resolvedKind: number;
	readonly returnsQuiescentValue: boolean;
}

export interface CoreProgramFlowValueKindSemantics<Analysis> {
	observationValues(
		program: CoreProgram,
		fn: CoreFunctionStore,
	): ReadonlyArray<CoreValueId>;
	analyze(
		program: CoreProgram,
		fn: CoreFunctionStore,
		controlFlow: CoreControlFlow,
		inputs: CoreProgramFlowValueKindInputs,
	): Analysis;
	latticeMask(analysis: Analysis, value: CoreValueId): number;
	fulfillmentKind(analysis: Analysis, value: CoreValueId): number;
	adoptedKind(analysis: Analysis, value: CoreValueId): number;
	heapBrand(analysis: Analysis, value: CoreValueId): CoreHeapBrandState;
	recordReads(
		fn: CoreFunctionStore,
		control: () => CoreControlFlow,
	): ReadonlyMap<CoreInstructionId, CoreRecordFieldAccess>;
	returnRecord(
		program: CoreProgram,
		fn: CoreFunctionStore,
		controlFlow: CoreControlFlow,
		analysis: Analysis,
		call: (instruction: CoreInstructionId) => CoreRecordValueKind,
	): CoreRecordValueKind;
	/** Values besides the returned ones whose kinds `returnRecord` can read. */
	returnDependencies(fn: CoreFunctionStore): ReadonlyArray<CoreValueId>;
	/** Inputs that reach a promise's fulfillment kind through writes to a local array. */
	promiseArrayDependencies(
		this: void,
		fn: CoreFunctionStore,
		instruction: CoreInstructionId,
	): ReadonlyArray<CoreValueId> | undefined;
	readonly top: number;
	readonly object: number;
	readonly undefined: number;
}

function coreValueKindResultReaders(
	fn: CoreFunctionStore,
	byInstruction: ReadonlyMap<CoreInstructionId, CoreProgramFlowIndexedCallSite>,
	recordReads: ReadonlyMap<CoreInstructionId, CoreRecordFieldAccess>,
	alternatives:
		| ReadonlyMap<CoreInstructionId, ReadonlyArray<CoreValueAlternative>>
		| undefined,
	summaries: ReadonlyMap<CoreFunctionId, CoreProgramFlowValueKindSummary> | undefined,
	anyScriptAggregate: CoreProgramFlowValueKindAggregate | undefined,
	sourceClosed: boolean,
	semantics: { readonly top: number; readonly object: number },
	nativeRecord?: (instruction: CoreInstructionId) => CoreRecordValueKind,
): Pick<
	CoreProgramFlowValueKindInputs,
	| "operationResultHeapBrand"
	| "operationResultAlternatives"
	| "operationResultMask"
	| "operationFulfillmentKind"
> & { readonly recordResult: (instruction: CoreInstructionId) => CoreRecordValueKind } {
	const returnedRecords = new Map<CoreInstructionId, CoreRecordValueKind>();
	const recordResult = (instruction: CoreInstructionId): CoreRecordValueKind => {
		if (returnedRecords.has(instruction)) return returnedRecords.get(instruction);
		const installed = nativeRecord?.(instruction);
		if (installed !== undefined) {
			returnedRecords.set(instruction, installed);
			return installed;
		}
		const site = byInstruction.get(instruction);
		if (
			site === undefined ||
			site.targets.opaque ||
			site.targets.anyScript ||
			site.targets.functions.length === 0
		)
			return undefined;
		const construct =
			fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer?.result ===
			"construct-completion";
		let record: CoreRecordValueKind = null;
		for (const callee of site.targets.functions) {
			const returned = summaries!.get(callee)!;
			if (
				construct &&
				returned.returnKind !== 0 &&
				returned.returnKind !== semantics.object
			) {
				record = undefined;
				break;
			}
			record = joinCoreRecordValueKinds(
				record,
				returned.returnKind === 0 ? null : returned.returnRecord,
			);
			if (record === undefined) break;
		}
		returnedRecords.set(instruction, record);
		return record;
	};
	return {
		recordResult,
		operationFulfillmentKind(instruction) {
			if (
				fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer?.result !==
				"call-completion"
			)
				return undefined;
			const site = byInstruction.get(instruction);
			if (
				site === undefined ||
				site.targets.opaque ||
				site.targets.anyScript ||
				site.targets.functions.length === 0
			)
				return undefined;
			let mask = 0;
			for (const callee of site.targets.functions)
				mask |= summaries!.get(callee)!.returnFulfillmentKind;
			return mask;
		},
		operationResultHeapBrand(instruction) {
			const construct =
				fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer?.result ===
				"construct-completion";
			const site = byInstruction.get(instruction);
			if (site === undefined) {
				const read = recordReads.get(instruction);
				if (read === undefined) return undefined;
				const record = coreRecordAccessProducerFields(read, recordResult);
				return coreRecordFieldInitialHeapBrand(
					read,
					coreRecordAccessInitialFields(read, record, recordResult),
				);
			}
			if (site.targets.opaque || (site.targets.anyScript && !sourceClosed))
				return undefined;
			if (site.targets.anyScript)
				return anyScriptAggregate === undefined
					? null
					: anyScriptAggregate.returnHeapBrand;
			if (site.targets.functions.length === 0) return undefined;
			let brand: CoreHeapBrandState = null;
			for (const callee of site.targets.functions) {
				const returned = summaries!.get(callee)!;
				if (returned.returnKind !== 0)
					brand = joinCoreHeapBrands(
						brand,
						construct && returned.returnKind !== semantics.object
							? undefined
							: returned.returnHeapBrand,
					);
			}
			return brand;
		},
		operationResultAlternatives:
			alternatives === undefined
				? undefined
				: (instruction) => {
						const values = alternatives.get(instruction);
						if (values === undefined) return undefined;
						const read = recordReads.get(instruction)!;
						return {
							values,
							hasNormalResult:
								coreRecordFieldInitialKind(
									read,
									coreRecordAccessProducerFields(read, recordResult),
									semantics.top,
								) !== 0,
						};
					},
		operationResultMask(instruction) {
			const site = byInstruction.get(instruction);
			if (site === undefined) {
				const read = recordReads.get(instruction);
				if (read === undefined) return undefined;
				const record = coreRecordAccessProducerFields(read, recordResult);
				const producerKind = coreRecordFieldInitialKind(read, record, semantics.top);
				if (producerKind === 0 || read.initialProducers === undefined)
					return producerKind;
				const initial = coreRecordAccessInitialFields(read, record, recordResult);
				return initial === record
					? producerKind
					: coreRecordFieldInitialKind(read, initial, semantics.top);
			}
			if (site.targets.opaque || (!sourceClosed && site.targets.anyScript)) {
				return semantics.top;
			}
			if (site.targets.anyScript) {
				return anyScriptAggregate?.returnKind ?? 0;
			}
			const callees = site.targets.functions;
			if (callees.length === 0) return semantics.top;
			return callees.reduce(
				(mask, callee) => mask | summaries!.get(callee)!.returnKind,
				0,
			);
		},
	};
}

/** Interprocedural inputs that can reach one output of a function's value-kind solve. */
interface CoreValueKindPortInputs {
	/** The function's own parameter and receiver kinds. */
	parameters: boolean;
	aggregate: boolean;
	/** Callees and promise callbacks whose return summaries can flow in. */
	readonly returns: Set<CoreFunctionId>;
}

/**
 * Which inputs of a function's value-kind solve can reach its return summary and the
 * arguments it passes each callee. One function's edit then resets only the outputs
 * its changes can flow to, not the whole call-graph SCC around it.
 */
interface CoreValueKindFlowSlice {
	readonly returnInputs: CoreValueKindPortInputs;
	readonly argumentInputs: ReadonlyMap<CoreFunctionId, CoreValueKindPortInputs>;
}

interface CoreValueKindCachedFlowSlice {
	readonly fn: CoreFunctionStore;
	readonly featureVersion: number;
	readonly sites: ReadonlyArray<CoreProgramFlowIndexedCallSite>;
	readonly callbacks: ReadonlyMap<CoreValueId, CoreProgramFlowCallTargets> | undefined;
	readonly recordReads: ReadonlyMap<CoreInstructionId, CoreRecordFieldAccess>;
	readonly slice: CoreValueKindFlowSlice;
}

function sameValueKindCallbackDependencies(
	left: CoreValueKindCachedFlowSlice["callbacks"],
	right: CoreValueKindCachedFlowSlice["callbacks"],
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined || left.size !== right.size) return false;
	for (const [value, { functions }] of left) {
		const other = right.get(value)?.functions;
		if (
			other === undefined ||
			functions.length !== other.length ||
			functions.some((callee, index) => callee !== other[index])
		)
			return false;
	}
	return true;
}

const MAXIMUM_VALUE_KIND_SLICE_WORDS = 1 << 20;

/**
 * Over-approximates the transfers of the value-kind analysis: every result depends on
 * all its operands, block parameters on their edge arguments, and record reads on
 * their producers and the writes that can reach them. Each source is a set of
 * functions whose summaries a call result or promise callback reads.
 */
function coreValueKindFlowSlice(
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	sites: ReadonlyArray<CoreProgramFlowIndexedCallSite>,
	callbacks: ReadonlyMap<CoreValueId, CoreProgramFlowCallTargets> | undefined,
	recordReads: ReadonlyMap<CoreInstructionId, CoreRecordFieldAccess>,
	returnDependencies: ReadonlyArray<CoreValueId>,
	sourceClosed: boolean,
	promiseArrayDependencies:
		| CoreProgramFlowValueKindSemantics<unknown>["promiseArrayDependencies"]
		| undefined,
): CoreValueKindFlowSlice {
	const kernel = fn.kernel;
	// Bit 0 is the function's own inputs and bit 1 the any-script aggregate.
	const sourceFunctions: Array<ReadonlyArray<CoreFunctionId>> = [[], []];
	const sourceBits = new Map<string, number>();
	const sourceBit = (functions: ReadonlyArray<CoreFunctionId>): number => {
		const key = functions.join(",");
		let bit = sourceBits.get(key);
		if (bit === undefined) {
			bit = sourceFunctions.length;
			sourceBits.set(key, bit);
			sourceFunctions.push(functions);
		}
		return bit;
	};
	const siteBits = new Map<CoreInstructionId, number>();
	const callbackSites = new Map<CoreInstructionId, CoreProgramFlowIndexedCallSite>();
	for (const site of sites) {
		if (callbacks !== undefined) callbackSites.set(site.instruction, site);
		if (site.targets.opaque) continue;
		if (site.targets.anyScript) {
			if (sourceClosed) siteBits.set(site.instruction, 1);
		} else if (site.targets.functions.length !== 0)
			siteBits.set(site.instruction, sourceBit(site.targets.functions));
	}
	const callbackBits = new Map<CoreValueId, number>();
	for (const [value, possible] of callbacks ?? [])
		callbackBits.set(value, sourceBit(possible.functions));
	const words = (sourceFunctions.length + 31) >>> 5;
	if (fn.valueCapacity * words > MAXIMUM_VALUE_KIND_SLICE_WORDS) {
		// A large generated function can have many independent call results. Bound its
		// scratch storage by treating each output as a reader of all its inputs.
		const inputs: CoreValueKindPortInputs = {
			parameters: true,
			aggregate: false,
			returns: new Set(),
		};
		for (const functions of sourceFunctions)
			for (const functionId of functions) inputs.returns.add(functionId);
		const argumentInputs = new Map<CoreFunctionId, CoreValueKindPortInputs>();
		for (const site of sites) {
			inputs.aggregate ||= siteBits.get(site.instruction) === 1;
			for (const callee of site.targets.functions) argumentInputs.set(callee, inputs);
		}
		return { returnInputs: inputs, argumentInputs };
	}
	const sets = new Uint32Array(fn.valueCapacity * words);
	const add = (value: CoreValueId, bit: number): void => {
		sets[value * words + (bit >>> 5)]! |= 1 << (bit & 31);
	};
	const heads = new Int32Array(fn.valueCapacity).fill(-1);
	const next: Array<number> = [];
	const consumers: Array<CoreValueId> = [];
	const flow = (input: CoreValueId, output: CoreValueId): void => {
		next.push(heads[input]!);
		heads[input] = consumers.length;
		consumers.push(output);
	};
	const flowResults = (producer: CoreInstructionId, output: CoreValueId): void => {
		const start = kernel.instructionResultStart(producer);
		for (let index = 0; index < kernel.instructionResultCount(producer); index++)
			flow(kernel.resultAt(start + index), output);
	};
	for (let index = 0; index < fn.parameterCount; index++)
		add(kernel.functionParameter(index), 0);
	const returned: Array<CoreValueId> = [];
	for (let blockIndex = 0; blockIndex < fn.blockCapacity; blockIndex++) {
		const block = blockIndex as CoreBlockId;
		if (kernel.blockLive(block) === 0) continue;
		const parameterStart = kernel.blockParameterStart(block);
		for (let index = 0; index < kernel.blockParameterCount(block); index++) {
			const parameter = kernel.blockParameterValue(parameterStart + index);
			for (const edge of cfg.predecessors[block] ?? []) {
				const input = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (input !== undefined) flow(input, parameter);
			}
		}
		for (
			let instructionIndex = kernel.blockFirstInstruction(block);
			instructionIndex >= 0;
			instructionIndex = kernel.instructionNext(instructionIndex as CoreInstructionId)
		) {
			const instruction = instructionIndex as CoreInstructionId;
			const opcode = kernel.instructionOpcode(instruction) | 0;
			const resultCount = kernel.instructionResultCount(instruction);
			if (opcode < 0 || resultCount === 0) continue;
			const operandStart = kernel.instructionOperandStart(instruction);
			const operandCount = kernel.instructionOperandCount(instruction);
			const resultStart = kernel.instructionResultStart(instruction);
			const site = siteBits.get(instruction);
			const callbackSite = callbackSites.get(instruction);
			const read = recordReads.get(instruction);
			const arrayInputs =
				opcode === Op.call || opcode === Op.callKnown
					? promiseArrayDependencies?.(fn, instruction)
					: undefined;
			for (let result = 0; result < resultCount; result++) {
				const output = kernel.resultAt(resultStart + result);
				for (let operand = 0; operand < operandCount; operand++) {
					const input = kernel.operandAt(operandStart + operand);
					flow(input, output);
					const callback = callbackBits.get(input);
					if (callback !== undefined) add(output, callback);
				}
				for (const input of callbackSite?.arguments ?? []) {
					const callback = callbackBits.get(input);
					if (callback !== undefined) add(output, callback);
				}
				if (opcode === Op.loadThis) add(output, 0);
				if (site !== undefined) add(output, site);
				for (const input of arrayInputs ?? []) flow(input, output);
				if (read === undefined) continue;
				for (const producer of read.producers) flowResults(producer, output);
				for (const producer of read.initialProducers ?? []) flowResults(producer, output);
				for (const write of read.writes ?? []) flow(write.value, output);
			}
		}
		const terminator = fn.blockTerminator(block);
		if (fn.instructionCode(terminator) === CORE_TERMINATOR_CODES.return)
			returned.push(kernel.operandAt(kernel.instructionOperandStart(terminator)));
	}
	const pending: Array<CoreValueId> = [];
	const queued = new Uint8Array(fn.valueCapacity);
	for (let value = 0; value < fn.valueCapacity; value++) {
		for (let word = 0; word < words; word++) {
			if (sets[value * words + word] === 0) continue;
			pending.push(value as CoreValueId);
			queued[value] = 1;
			break;
		}
	}
	while (pending.length !== 0) {
		const value = pending.pop()!;
		queued[value] = 0;
		for (let use = heads[value]!; use >= 0; use = next[use]!) {
			const output = consumers[use]!;
			let changed = false;
			for (let word = 0; word < words; word++) {
				const target = output * words + word;
				const merged = (sets[target]! | sets[value * words + word]!) >>> 0;
				if (merged === sets[target]) continue;
				sets[target] = merged;
				changed = true;
			}
			if (!changed || queued[output] !== 0) continue;
			queued[output] = 1;
			pending.push(output);
		}
	}
	const union = new Uint32Array(words);
	const inputsOf = (
		values: Iterable<CoreValueId | undefined>,
		into?: CoreValueKindPortInputs,
	): CoreValueKindPortInputs => {
		union.fill(0);
		for (const value of values) {
			if (value === undefined) continue;
			for (let word = 0; word < words; word++)
				union[word]! |= sets[value * words + word]!;
		}
		const inputs = into ?? { parameters: false, aggregate: false, returns: new Set() };
		inputs.parameters ||= (union[0]! & 1) !== 0;
		inputs.aggregate ||= (union[0]! & 2) !== 0;
		union[0]! &= ~3;
		for (let word = 0; word < words; word++) {
			for (let bits = union[word]!; bits !== 0; bits &= bits - 1) {
				const bit = word * 32 + 31 - Math.clz32(bits & -bits);
				for (const functionId of sourceFunctions[bit]!) inputs.returns.add(functionId);
			}
		}
		return inputs;
	};
	const returnInputs = inputsOf([...returned, ...returnDependencies]);
	const argumentInputs = new Map<CoreFunctionId, CoreValueKindPortInputs>();
	for (const site of sites) {
		const values = [site.receiver, ...(site.arguments ?? [])];
		for (const callee of site.targets.functions)
			argumentInputs.set(callee, inputsOf(values, argumentInputs.get(callee)));
	}
	return { returnInputs, argumentInputs };
}

interface CoreValueKindPortVisits {
	readonly indices: Uint32Array;
	readonly lowlinks: Uint32Array;
	readonly open: Uint8Array;
}

// Walk dependencies first so a port is reconsidered only after its changed inputs
// settle. Completing a component can add readers to the same set of roots.
function settleCoreValueKindPortComponents(
	roots: Set<number>,
	inputs: (port: number) => ReadonlyArray<number>,
	{ indices, lowlinks, open }: CoreValueKindPortVisits,
	settle: (members: ReadonlyArray<number>, cyclic: boolean) => void,
): void {
	let nextIndex = 1;
	const stack: Array<number> = [];
	const pending: Array<number> = [];
	const pendingInputs: Array<ReadonlyArray<number>> = [];
	const nextEdge: Array<number> = [];
	const visit = (port: number): void => {
		indices[port] = nextIndex;
		lowlinks[port] = nextIndex++;
		open[port] = 1;
		stack.push(port);
		pending.push(port);
		pendingInputs.push(inputs(port));
		nextEdge.push(0);
	};
	for (const root of roots) {
		if (indices[root] !== 0) continue;
		visit(root);
		while (pending.length !== 0) {
			const depth = pending.length - 1;
			const port = pending[depth]!;
			const dependencies = pendingInputs[depth]!;
			const edge = nextEdge[depth]!;
			const input = dependencies[edge];
			if (input !== undefined) {
				nextEdge[depth] = edge + 1;
				if (indices[input] === 0) visit(input);
				else if (open[input] !== 0)
					lowlinks[port] = Math.min(lowlinks[port]!, indices[input]!);
				continue;
			}
			pending.pop();
			pendingInputs.pop();
			nextEdge.pop();
			const parent = pending[depth - 1];
			if (parent !== undefined)
				lowlinks[parent] = Math.min(lowlinks[parent]!, lowlinks[port]!);
			if (lowlinks[port] !== indices[port]) continue;
			const members: Array<number> = [];
			for (;;) {
				const member = stack.pop()!;
				open[member] = 0;
				members.push(member);
				if (member === port) break;
			}
			settle(members, members.length > 1 || dependencies.includes(port));
		}
	}
}

export interface CoreProgramFlowCallTargets {
	readonly nonCallable?: boolean;
	readonly functions: ReadonlyArray<CoreFunctionId>;
	readonly anyScript: boolean;
	readonly opaque: boolean;
}

export interface CoreProgramFlowIndexedCallSite<
	Targets extends CoreProgramFlowCallTargets = CoreProgramFlowCallTargets,
> {
	readonly instruction: CoreInstructionId;
	readonly receiver?: CoreValueId;
	readonly arguments?: ReadonlyArray<CoreValueId>;
	readonly targets: Targets;
}

export interface CoreProgramFlowFunctionCellAccesses {
	readonly reads: ReadonlySet<number>;
	readonly writes: ReadonlySet<number>;
	/** Cells whose every writer is visible once this function exists, in a closed source. */
	readonly closes?: ReadonlySet<number>;
}

export interface CoreProgramFlowLocalCallTargets<
	Targets extends CoreProgramFlowCallTargets,
	Site extends CoreProgramFlowIndexedCallSite<Targets>,
> {
	readonly function: CoreFunctionId;
	readonly values: ReadonlyArray<Targets>;
	readonly returnTargets: Targets;
	readonly returnRecord?: CoreRecordValueKind;
	readonly returnInputs: ReadonlyMap<CoreFunctionId, Targets>;
	readonly sites: ReadonlyArray<Site>;
	readonly invocationDependencies: ReadonlyArray<Targets>;
	readonly publishedFunctions: ReadonlyArray<CoreFunctionId>;
	readonly cellWrites: ReadonlyMap<number, Targets>;
	readonly propertyInputs: ReadonlyMap<number, Targets>;
	readonly globalWrites: ReadonlyMap<number, Targets>;
}

export interface CoreProgramFlowCallTargetStatistics {
	readonly functions: number;
	readonly functionsAnalyzed: number;
	readonly functionsReused: number;
	readonly callSites: number;
	readonly exactCallEdges: number;
	readonly wildcardCallSites: number;
	readonly wildcardCallers: number;
	readonly opaqueCallSites: number;
	readonly aggregateDependencies: number;
	readonly storedGraphRows: number;
	readonly storedGraphEntries: number;
	readonly updatedCallSites: number;
	readonly accessFunctionsScanned: number;
	readonly propertyAggregateUpdates: number;
	readonly cellAggregateUpdates: number;
	readonly globalStoreAggregateUpdates: number;
	readonly callSiteIndexUpdates: number;
}

export interface CoreProgramFlowCallTargetState<
	Local extends CoreProgramFlowLocalCallTargets<Targets, Site>,
	Targets extends CoreProgramFlowCallTargets,
	Site extends CoreProgramFlowIndexedCallSite<Targets>,
	Identities,
> extends CoreProgramFlowTargetIndex {
	readonly identities: Identities;
	readonly statistics: CoreProgramFlowCallTargetStatistics;
	readonly changedCallSites: ReadonlyArray<Site>;
	readonly local: ReadonlyMap<CoreFunctionId, Local>;
	readonly cells: ReadonlyMap<number, Targets>;
	readonly closedCells: ReadonlySet<number>;
	readonly initialCells: ReadonlyMap<number, Targets>;
	readonly cellAccesses: ReadonlyMap<CoreFunctionId, CoreProgramFlowFunctionCellAccesses>;
	readonly propertyWrites: ReadonlyMap<CoreFunctionId, ReadonlyMap<number, Targets>>;
	readonly propertyWriters: ReadonlyMap<number, ReadonlyMap<CoreFunctionId, Targets>>;
	readonly properties: ReadonlyMap<number, Targets>;
	readonly propertyReaders: ReadonlyMap<number, ReadonlySet<CoreFunctionId>>;
	readonly cellReaders: ReadonlyMap<number, ReadonlySet<CoreFunctionId>>;
	readonly cellWriters: ReadonlyMap<number, ReadonlyMap<CoreFunctionId, Targets>>;
	readonly globalStoreWriters: ReadonlyMap<number, ReadonlyMap<CoreFunctionId, Targets>>;
	readonly globalStores: ReadonlyMap<number, Targets>;
	readonly sites: ReadonlyMap<CoreFunctionId, ReadonlyMap<CoreInstructionId, Site>>;
	readonly outgoingIndex: ReadonlyMap<CoreFunctionId, ReadonlyArray<Site>>;
	readonly returnGraph: CoreCallGraph;
	readonly returnTopology: CoreProgramFlowTopology;
	targets(functionId: CoreFunctionId, value: CoreValueId): Targets;
	returnTargets(functionId: CoreFunctionId): Targets;
	builtinInvocationTargets(functionId: CoreFunctionId): ReadonlyArray<Targets>;
	globalStoreTargets(slot: number): Targets;
	site(functionId: CoreFunctionId, instruction: CoreInstructionId): Site | undefined;
	outgoing(functionId: CoreFunctionId): ReadonlyArray<Site>;
}

export interface CoreProgramFlowCallTargetSemantics<
	Local extends CoreProgramFlowLocalCallTargets<Targets, Site>,
	Targets extends CoreProgramFlowCallTargets,
	Site extends CoreProgramFlowIndexedCallSite<Targets>,
	Identities,
> {
	createIdentities(previous?: Identities): Identities;
	localIsCurrent(
		local: Local | undefined,
		fn: CoreFunctionStore,
		program: CoreProgram,
	): boolean;
	collectCellAccesses(
		program: CoreProgram,
		fn: CoreFunctionStore,
		transfers: CoreProgramFlowLocalTransfers,
		identities: Identities,
	): CoreProgramFlowFunctionCellAccesses;
	collectPropertyWrites(
		fn: CoreFunctionStore,
		functionCapacity: number,
		transfers: CoreProgramFlowLocalTransfers,
		identities: Identities,
	): ReadonlyMap<number, Targets>;
	closedCells(
		program: CoreProgram,
		context: CoreCompilationContext | undefined,
		identities: Identities,
	): ReadonlySet<number>;
	/** Values closed cells hold before any Core store, where that is not bottom. */
	initialCells?(
		program: CoreProgram,
		context: CoreCompilationContext | undefined,
		identities: Identities,
	): ReadonlyMap<number, Targets>;
	analyzeLocal(
		program: CoreProgram,
		fn: CoreFunctionStore,
		controlFlow: CoreControlFlow,
		cells: ReadonlyMap<number, Targets>,
		trackedCells: ReadonlySet<number>,
		properties: ReadonlyMap<number, Targets>,
		transfers: CoreProgramFlowLocalTransfers,
		identities: Identities,
		returnSummary: (
			functionId: CoreFunctionId,
		) =>
			| { readonly returnTargets: Targets; readonly returnRecord?: CoreRecordValueKind }
			| undefined,
	): Local;
	readonly maximumExplicitTargets: number;
	proofInputs(
		program: CoreProgram,
		fn: CoreFunctionStore,
		cfg: CoreControlFlow,
		local: Local,
		transfers: CoreProgramFlowLocalTransfers,
		trackedCells: ReadonlySet<number>,
		identities: Identities,
		cellTargets: (key: number) => Targets,
		returnSummary: (id: CoreFunctionId) => Local | undefined,
	): (port: CoreTargetLocalFactPort) => CoreTargetFactProofs;
	callSiteEqual(left: Site, right: Site): boolean;
	join(left: Targets, right: Targets): Targets;
	equal(left: Targets, right: Targets): boolean;
	isBottom(targets: Targets): boolean;
	readonly bottom: Targets;
	readonly opaque: Targets;
	readonly open: Targets;
}

export interface CoreProgramFlowPublishedFunctionSummary {
	readonly version: number;
	readonly summary: FunctionEffectSummary;
}

export interface CoreProgramFlowSummaryStatistics {
	readonly functions: number;
	readonly functionsAnalyzed: number;
	readonly functionsReused: number;
	readonly sccs: number;
	readonly sccTransfers: number;
	readonly sccEdgeVisits: number;
	readonly summaryChanges: number;
	readonly callerWakeups: number;
	readonly affectedCallers: number;
	readonly sccNodesAnalyzed: number;
	readonly sccsReused: number;
	readonly aggregateRecomputations: number;
	readonly exactReverseCallerVisits: number;
	readonly wildcardReverseCallerVisits: number;
}

export interface CoreProgramFlowSummaries<
	Targets extends CoreProgramFlowTargetIndex = CoreProgramFlowTargetIndex,
> {
	readonly targets: Targets;
	readonly sccs: ReadonlyArray<CoreProgramFlowScc>;
	readonly functionEffects: ReadonlyMap<string, FunctionEffectSummary>;
	readonly moduleEffects: ReadonlyMap<string, ModuleEffectSummary>;
	readonly changedFunctions: ReadonlySet<CoreFunctionId>;
	readonly statistics: CoreProgramFlowSummaryStatistics;
	summary(functionId: CoreFunctionId): FunctionEffectSummary | undefined;
	version(functionId: CoreFunctionId): number;
}

export interface CoreProgramFlowSummaryState<
	Local,
	Aggregate,
	Targets extends CoreProgramFlowTargetIndex = CoreProgramFlowTargetIndex,
> extends CoreProgramFlowSummaries<Targets> {
	readonly sourceClosed: boolean;
	readonly dataEpoch: number;
	readonly local: ReadonlyMap<CoreFunctionId, Local>;
	readonly published: ReadonlyMap<
		CoreFunctionId,
		CoreProgramFlowPublishedFunctionSummary
	>;
	readonly rootReasons: ReadonlyMap<CoreFunctionId, ReadonlyArray<SummaryRootReason>>;
	readonly anyScriptSummary: Aggregate | undefined;
	readonly anyScriptSummaryFixed: boolean;
	readonly topology: CoreProgramFlowTopology;
}

export type CoreProgramFlowSummaryTransfer<Aggregate> = (
	current: ReadonlyMap<CoreFunctionId, FunctionEffectSummary>,
	aggregate: Aggregate | undefined,
	includeCalls: boolean,
) => FunctionEffectSummary;

export interface CoreProgramFlowSummarySemantics<
	Local,
	Aggregate,
	Targets extends CoreProgramFlowTargetIndex = CoreProgramFlowTargetIndex,
> {
	localIsCurrent(local: Local | undefined, fn: CoreFunctionStore): boolean;
	analyzeLocal(
		fn: CoreFunctionStore,
		controlFlow: CoreControlFlow,
		transfers: CoreProgramFlowLocalTransfers,
	): Local;
	summaryId(local: Local): string;
	rootReasons(
		program: CoreProgram,
		targets: Targets,
		context: CoreCompilationContext,
	): ReadonlyMap<CoreFunctionId, ReadonlyArray<SummaryRootReason>>;
	prepare(
		program: CoreProgram,
		functionId: CoreFunctionId,
		local: Local,
		targets: Targets,
		summaryIds: ReadonlyMap<CoreFunctionId, string>,
		reasons: ReadonlyArray<SummaryRootReason>,
	): CoreProgramFlowSummaryTransfer<Aggregate>;
	summarizeAggregate(
		summaries: Iterable<FunctionEffectSummary>,
		parameterCount: number,
	): Aggregate;
	aggregateParameterCount(aggregate: Aggregate): number;
	aggregateIsTop(aggregate: Aggregate): boolean;
	sameAggregate(left: Aggregate | undefined, right: Aggregate | undefined): boolean;
	summariesEqual(left: FunctionEffectSummary, right: FunctionEffectSummary): boolean;
	moduleSummaries(
		program: CoreProgram,
		functions: ReadonlyMap<CoreFunctionId, CoreProgramFlowPublishedFunctionSummary>,
		context: CoreCompilationContext,
	): ReadonlyMap<string, ModuleEffectSummary>;
}

type CoreProgramFlowReachabilityEdges = ReadonlyMap<
	CoreFunctionId,
	ReadonlySet<CoreProgramFlowReachabilityReason>
>;

type CoreProgramFlowReachabilityMasks = ReadonlyMap<CoreFunctionId, number>;

export interface CoreProgramFlowReachabilityState<
	Targets extends CoreProgramFlowTargetIndex = CoreProgramFlowTargetIndex,
> {
	readonly executable: ReadonlySet<CoreFunctionId>;
	readonly retained: ReadonlySet<CoreFunctionId>;
	readonly dead: ReadonlySet<CoreFunctionId>;
	readonly liveFunctions: ReadonlyArray<CoreFunctionId>;
	readonly reasons: ReadonlyMap<
		CoreFunctionId,
		ReadonlySet<CoreProgramFlowReachabilityReason>
	>;
	readonly sourceClosed: boolean;
	readonly statistics: CoreProgramFlowReachabilityStatistics;
	readonly bodyVersions: ReadonlyMap<CoreFunctionId, number>;
	readonly cfgVersions: ReadonlyMap<CoreFunctionId, number>;
	readonly programDataVersion: number;
	readonly structural: ReadonlyMap<CoreFunctionId, CoreProgramFlowReachabilityEdges>;
	readonly structuralMasks: ReadonlyMap<CoreFunctionId, CoreProgramFlowReachabilityMasks>;
	readonly structuralCallers: ReadonlyMap<
		CoreFunctionId,
		CoreProgramFlowReachabilityMasks
	>;
	readonly roots: ReadonlyMap<
		CoreFunctionId,
		ReadonlySet<CoreProgramFlowReachabilityReason>
	>;
	readonly rootMasks: CoreProgramFlowReachabilityMasks;
	readonly targets: Targets;
}

const REACHABILITY_PROGRAM_ENTRY = 1 << 0;
const REACHABILITY_COMMONJS_MODULE = 1 << 1;
const REACHABILITY_HOST_INSTALL = 1 << 2;
const REACHABILITY_OPEN_WORLD = 1 << 3;
const REACHABILITY_FINITE_CALL = 1 << 4;
const REACHABILITY_ANY_SCRIPT = 1 << 5;
const REACHABILITY_RUNTIME_IDENTITY = 1 << 6;
const REACHABILITY_INLINE_SOURCE = 1 << 7;
const REACHABILITY_SOURCE_BUILTIN = 1 << 8;

const REACHABILITY_REASON_BITS: ReadonlyArray<
	readonly [number, CoreProgramFlowReachabilityReason]
> = [
	[REACHABILITY_PROGRAM_ENTRY, "program-entry"],
	[REACHABILITY_COMMONJS_MODULE, "commonjs-module"],
	[REACHABILITY_SOURCE_BUILTIN, "source-builtin"],
	[REACHABILITY_HOST_INSTALL, "host-install"],
	[REACHABILITY_OPEN_WORLD, "open-world"],
	[REACHABILITY_FINITE_CALL, "finite-call"],
	[REACHABILITY_ANY_SCRIPT, "any-script"],
	[REACHABILITY_RUNTIME_IDENTITY, "runtime-identity"],
	[REACHABILITY_INLINE_SOURCE, "inline-source"],
];

const FUNCTION_INDEX_ATTRIBUTES = [
	"functionIndex",
	"methodFunctionIndex",
	"directFunctionIndex",
	"directCallTargetFunctionIndex",
	"directCallbackFunctionIndex",
] as const;

export const CORE_PROGRAM_FLOW_SUMMARIES =
	CORE_PROGRAM_FLOW_EFFECTS |
	CORE_PROGRAM_FLOW_ESCAPE |
	CORE_PROGRAM_FLOW_CONTAINMENT |
	CORE_PROGRAM_FLOW_RETURN_PROVENANCE |
	CORE_PROGRAM_FLOW_RETURN_REPRESENTATION;

export const CORE_PROGRAM_FLOW_ALL_DIMENSIONS =
	CORE_PROGRAM_FLOW_TARGETS |
	CORE_PROGRAM_FLOW_EFFECTS |
	CORE_PROGRAM_FLOW_ESCAPE |
	CORE_PROGRAM_FLOW_CONTAINMENT |
	CORE_PROGRAM_FLOW_RETURN_PROVENANCE |
	CORE_PROGRAM_FLOW_RETURN_KIND |
	CORE_PROGRAM_FLOW_RETURN_REPRESENTATION |
	CORE_PROGRAM_FLOW_REACHABILITY;

export class CoreProgramFlowLocalTransfers {
	readonly instructionVisits: number;
	// IDs only append within a generation; Infinity means every structural target exists.
	readonly nextUnresolvedFunction: number;
	readonly #operations: Uint32Array;
	readonly #calls: Uint32Array;
	readonly #cellAccesses: Uint32Array;
	readonly #propertyDefinitions: Uint32Array;
	readonly #structuralTargets: Uint32Array;
	readonly #structuralReasons: Uint8Array;

	constructor(
		instructionVisits: number,
		operations: ReadonlyArray<CoreInstructionId>,
		calls: ReadonlyArray<CoreInstructionId>,
		cellAccesses: ReadonlyArray<CoreInstructionId>,
		propertyDefinitions: ReadonlyArray<CoreInstructionId>,
		structuralTargets: ReadonlyArray<CoreFunctionId>,
		structuralReasons: ReadonlyArray<number>,
		nextUnresolvedFunction: number,
	) {
		this.instructionVisits = instructionVisits;
		this.nextUnresolvedFunction = nextUnresolvedFunction;
		this.#operations = Uint32Array.from(operations);
		this.#calls = Uint32Array.from(calls);
		this.#cellAccesses = Uint32Array.from(cellAccesses);
		this.#propertyDefinitions = Uint32Array.from(propertyDefinitions);
		this.#structuralTargets = Uint32Array.from(structuralTargets);
		this.#structuralReasons = Uint8Array.from(structuralReasons);
	}

	get operationCount(): number {
		return this.#operations.length;
	}

	operationAt(index: number): CoreInstructionId {
		return this.#instructionAt(this.#operations, index, "operation");
	}

	get callCount(): number {
		return this.#calls.length;
	}

	callAt(index: number): CoreInstructionId {
		return this.#instructionAt(this.#calls, index, "call");
	}

	get cellAccessCount(): number {
		return this.#cellAccesses.length;
	}

	cellAccessAt(index: number): CoreInstructionId {
		return this.#instructionAt(this.#cellAccesses, index, "cell access");
	}

	get propertyDefinitionCount(): number {
		return this.#propertyDefinitions.length;
	}

	propertyDefinitionAt(index: number): CoreInstructionId {
		return this.#instructionAt(this.#propertyDefinitions, index, "property definition");
	}

	get structuralTargetCount(): number {
		return this.#structuralTargets.length;
	}

	structuralTargetAt(index: number): CoreFunctionId {
		const target = this.#structuralTargets[index];
		if (target === undefined) throw new Error(`Unknown structural target ${index}`);
		return target as CoreFunctionId;
	}

	structuralReasonMaskAt(index: number): number {
		const reasons = this.#structuralReasons[index];
		if (reasons === undefined) throw new Error(`Unknown structural target ${index}`);
		return reasons;
	}

	get recordCount(): number {
		return (
			this.#operations.length +
			this.#calls.length +
			this.#cellAccesses.length +
			this.#propertyDefinitions.length +
			this.#structuralTargets.length
		);
	}

	#instructionAt(
		instructions: Uint32Array,
		index: number,
		kind: string,
	): CoreInstructionId {
		const instruction = instructions[index];
		if (instruction === undefined) throw new Error(`Unknown ${kind} transfer ${index}`);
		return coreInstructionId(instruction);
	}
}

function addStructuralTarget(
	targets: Map<CoreFunctionId, number>,
	program: CoreProgram,
	candidate: unknown,
	reason: number,
): void {
	if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 0)
		return;
	const target = candidate as CoreFunctionId;
	if (!program.hasFunction(target)) {
		targets.set(target, 0);
		return;
	}
	targets.set(target, (targets.get(target) ?? 0) | reason);
}

function addSourceTargets(
	targets: Map<CoreFunctionId, number>,
	program: CoreProgram,
	initial: number,
): void {
	const seen = new Set<number>();
	let position = initial;
	while (position >= 0 && position < program.sourcePositionCount && !seen.has(position)) {
		seen.add(position);
		const source = program.sourcePositionAt(position)!;
		addStructuralTarget(
			targets,
			program,
			source.inlinedFunctionIndex,
			CORE_PROGRAM_FLOW_INLINE_SOURCE,
		);
		position = source.callerPosId ?? -1;
	}
}

export function extractCoreProgramFlowLocalTransfers(
	program: CoreProgram,
	fn: CoreFunctionStore,
): CoreProgramFlowLocalTransfers {
	const operations: Array<CoreInstructionId> = [];
	const calls: Array<CoreInstructionId> = [];
	const cellAccesses: Array<CoreInstructionId> = [];
	const propertyDefinitions: Array<CoreInstructionId> = [];
	const structural = new Map<CoreFunctionId, number>();
	let instructionVisits = 0;
	for (const instruction of fn.instructionIds()) {
		instructionVisits++;
		const sourcePosition = fn.kernel.instructionSourcePosition(instruction);
		if (sourcePosition >= 0) addSourceTargets(structural, program, sourcePosition);
		const descriptor = fn.instructionHeader(instruction);
		if (typeof descriptor === "string") continue;
		operations.push(instruction);
		if (descriptor.callTransfer !== undefined) calls.push(instruction);
		const opcode = descriptor.id | 0;
		if (
			opcode === Op.loadGlobal ||
			opcode === Op.storeGlobal ||
			opcode === Op.loadGlobalProperty ||
			opcode === Op.storeGlobalProperty ||
			opcode === Op.loadCaptured ||
			opcode === Op.storeCaptured
		) {
			cellAccesses.push(instruction);
		}
		if (opcode === Op.defineProperty || opcode === Op.storePropertyStatic) {
			propertyDefinitions.push(instruction);
		}
		const attributes = fn.kernel.instructionAttributes(instruction);
		for (const key of FUNCTION_INDEX_ATTRIBUTES) {
			addStructuralTarget(
				structural,
				program,
				attributes[key],
				CORE_PROGRAM_FLOW_RUNTIME_IDENTITY,
			);
		}
		for (const key of CORE_FUNCTION_INDEX_LIST_ATTRIBUTES) {
			const targets = attributes[key];
			if (!Array.isArray(targets)) continue;
			for (const target of targets) {
				addStructuralTarget(
					structural,
					program,
					target,
					CORE_PROGRAM_FLOW_RUNTIME_IDENTITY,
				);
			}
		}
	}
	const structuralTargets: Array<CoreFunctionId> = [];
	let nextUnresolvedFunction = Infinity;
	for (const target of structural.keys()) {
		if (structural.get(target) === 0)
			nextUnresolvedFunction = Math.min(nextUnresolvedFunction, target);
		else structuralTargets.push(target);
	}
	structuralTargets.sort((left, right) => left - right);
	return new CoreProgramFlowLocalTransfers(
		instructionVisits,
		operations,
		calls,
		cellAccesses,
		propertyDefinitions,
		structuralTargets,
		structuralTargets.map((target) => structural.get(target)!),
		nextUnresolvedFunction,
	);
}

// Reason sets are never mutated after construction, and every refresh reads the mask of
// each executable function's set.
const reachabilityReasonMasks = new WeakMap<
	ReadonlySet<CoreProgramFlowReachabilityReason>,
	number
>();

function reachabilityReasonMask(
	reasons: ReadonlySet<CoreProgramFlowReachabilityReason> | undefined,
): number {
	if (reasons === undefined) return 0;
	const cached = reachabilityReasonMasks.get(reasons);
	if (cached !== undefined) return cached;
	let mask = 0;
	for (const [bit, reason] of REACHABILITY_REASON_BITS) {
		if (reasons.has(reason)) mask |= bit;
	}
	reachabilityReasonMasks.set(reasons, mask);
	return mask;
}

function reachabilityReasonSet(
	mask: number,
	previous?: ReadonlySet<CoreProgramFlowReachabilityReason>,
): ReadonlySet<CoreProgramFlowReachabilityReason> {
	if (previous !== undefined && reachabilityReasonMask(previous) === mask)
		return previous;
	const reasons = new Set<CoreProgramFlowReachabilityReason>();
	for (const [bit, reason] of REACHABILITY_REASON_BITS) {
		if ((mask & bit) !== 0) reasons.add(reason);
	}
	reachabilityReasonMasks.set(reasons, mask);
	return reasons;
}

function sameFunctionIds(
	left: ReadonlySet<CoreFunctionId>,
	right: ReadonlySet<CoreFunctionId>,
): boolean {
	return (
		left.size === right.size && [...left].every((functionId) => right.has(functionId))
	);
}

function deadFunctions(
	functions: ReadonlyArray<CoreFunctionId>,
	executable: ReadonlySet<CoreFunctionId>,
	previous: ReadonlySet<CoreFunctionId> | undefined,
): ReadonlySet<CoreFunctionId> {
	const dead = new Set(functions.filter((functionId) => !executable.has(functionId)));
	return previous !== undefined && sameFunctionIds(previous, dead) ? previous : dead;
}

function sameNumericRows(
	left: CoreProgramFlowReachabilityMasks | undefined,
	right: CoreProgramFlowReachabilityMasks | undefined,
): boolean {
	return (
		(left?.size ?? 0) === (right?.size ?? 0) &&
		[...(left ?? [])].every(([functionId, mask]) => right?.get(functionId) === mask)
	);
}

function structuralReachabilityMasks(
	transfers: CoreProgramFlowLocalTransfers,
): ReadonlyMap<CoreFunctionId, number> {
	const result = new Map<CoreFunctionId, number>();
	for (let index = 0; index < transfers.structuralTargetCount; index++) {
		const target = transfers.structuralTargetAt(index);
		const localReasons = transfers.structuralReasonMaskAt(index);
		let reasons = 0;
		if ((localReasons & CORE_PROGRAM_FLOW_RUNTIME_IDENTITY) !== 0) {
			reasons |= REACHABILITY_RUNTIME_IDENTITY;
		}
		if ((localReasons & CORE_PROGRAM_FLOW_INLINE_SOURCE) !== 0) {
			reasons |= REACHABILITY_INLINE_SOURCE;
		}
		if (reasons !== 0) result.set(target, reasons);
	}
	return result;
}

function publicStructuralReachabilityEdges(
	masks: CoreProgramFlowReachabilityMasks,
	previous?: CoreProgramFlowReachabilityEdges,
): CoreProgramFlowReachabilityEdges {
	if (
		(previous?.size ?? 0) === masks.size &&
		[...masks].every(
			([functionId, reasons]) =>
				reachabilityReasonMask(previous?.get(functionId)) === reasons,
		)
	) {
		return previous ?? new Map();
	}
	return new Map(
		[...masks].map(([functionId, reasons]) => [
			functionId,
			reachabilityReasonSet(reasons),
		]),
	);
}

function coreProgramFlowReachabilityRoots(
	program: CoreProgram,
	targets: CoreProgramFlowTargetIndex,
	context: CoreCompilationContext,
): {
	readonly masks: ReadonlyMap<CoreFunctionId, number>;
	readonly roots: ReadonlyMap<
		CoreFunctionId,
		ReadonlySet<CoreProgramFlowReachabilityReason>
	>;
	readonly hostInstallSlotsRead: number;
} {
	const masks = new Map<CoreFunctionId, number>();
	const enter = (candidate: unknown, reason: number): void => {
		if (
			typeof candidate !== "number" ||
			!Number.isSafeInteger(candidate) ||
			candidate < 0 ||
			candidate >= program.functionCapacity
		)
			return;
		const functionId = candidate as CoreFunctionId;
		if (!program.hasFunction(functionId)) return;
		masks.set(functionId, (masks.get(functionId) ?? 0) | reason);
	};
	const functions = targets.graph.functions;
	if (!targets.sourceClosed) {
		for (const functionId of functions) enter(functionId, REACHABILITY_OPEN_WORLD);
	} else {
		enter(functions[0], REACHABILITY_PROGRAM_ENTRY);
		for (const functionId of context.data.cjsModuleFunctionIndices) {
			enter(functionId, REACHABILITY_COMMONJS_MODULE);
		}
		for (const provider of context.data.sourceBuiltinProviders ?? [])
			enter(provider.functionIndex, REACHABILITY_SOURCE_BUILTIN);
	}
	const hostInstallSlots = new Set<number>();
	for (const candidate of context.data.hostInstallCandidates) {
		for (const { slot } of candidate.exports) hostInstallSlots.add(slot);
	}
	for (const slot of hostInstallSlots) {
		const installed = targets.globalStoreTargets(slot);
		for (const target of installed.functions) enter(target, REACHABILITY_HOST_INSTALL);
		if (installed.anyScript) {
			for (const functionId of functions) enter(functionId, REACHABILITY_HOST_INSTALL);
		}
	}
	return {
		masks,
		roots: new Map(
			[...masks].map(([functionId, reasons]) => [
				functionId,
				reachabilityReasonSet(reasons),
			]),
		),
		hostInstallSlotsRead: hostInstallSlots.size,
	};
}

export interface CoreProgramFlowScc {
	readonly id: string;
	readonly functions: ReadonlyArray<CoreFunctionId>;
	readonly hasAnyScriptAggregate: boolean;
}

export interface CoreProgramFlowTopology {
	readonly graph: CoreCallGraph;
	readonly sccs: ReadonlyArray<CoreProgramFlowScc>;
	readonly owner: ReadonlyMap<CoreCallGraphNode, number>;
	readonly nodesAnalyzed: number;
	readonly edgeVisits: number;
	readonly sccsReused: number;
}

export type CoreProgramFlowSccEnqueue = (
	scc: number | undefined,
	dimensions: CoreProgramFlowDimensionMask,
) => boolean;

export type CoreProgramFlowSccTransfer = (
	scc: number,
	dimensions: CoreProgramFlowDimensionMask,
	enqueue: CoreProgramFlowSccEnqueue,
) => void;

export interface CoreProgramFlowSccSeed {
	readonly scc: number | undefined;
	readonly dimensions: CoreProgramFlowDimensionMask;
}

export interface CoreProgramFlowSccWorkStatistics {
	readonly pops: number;
	readonly wakeups: number;
}

export type CoreProgramFlowFunctionEnqueue = (functionId: CoreFunctionId) => boolean;

export type CoreProgramFlowFunctionTransfer = (
	functionId: CoreFunctionId,
	enqueue: CoreProgramFlowFunctionEnqueue,
) => void;

export interface CoreProgramFlowFunctionWorkStatistics {
	readonly pops: number;
	readonly wakeups: number;
}

type CoreProgramFlowFunctionWave = (
	queue: ReadonlyArray<CoreFunctionId>,
	cursor: number,
	enqueue: CoreProgramFlowFunctionEnqueue,
) => void;

class CoreProgramFlowFunctionWorklist {
	readonly #queue: Array<CoreFunctionId> = [];
	readonly #queued = new Set<CoreFunctionId>();

	solve(
		seeds: Iterable<CoreFunctionId>,
		transfer: CoreProgramFlowFunctionTransfer,
		afterWave?: CoreProgramFlowFunctionWave,
	): CoreProgramFlowFunctionWorkStatistics {
		this.#queue.length = 0;
		this.#queued.clear();
		let wakeups = 0;
		const enqueue: CoreProgramFlowFunctionEnqueue = (functionId) => {
			if (this.#queued.has(functionId)) return false;
			this.#queued.add(functionId);
			this.#queue.push(functionId);
			wakeups++;
			return true;
		};
		for (const seed of seeds) enqueue(seed);
		let cursor = 0;
		let waveEnd = this.#queue.length;
		while (cursor < this.#queue.length) {
			const functionId = this.#queue[cursor++]!;
			this.#queued.delete(functionId);
			transfer(functionId, enqueue);
			if (afterWave !== undefined && cursor === waveEnd && cursor < this.#queue.length) {
				afterWave(this.#queue, cursor, enqueue);
				waveEnd = this.#queue.length;
			}
		}
		return Object.freeze({ pops: cursor, wakeups });
	}
}

class CoreProgramFlowSccWorklist {
	#dimensions = new Uint16Array(0);
	#queued = new Uint8Array(0);
	readonly #queue: Array<number> = [];

	solve(
		topology: CoreProgramFlowTopology,
		seeds: Iterable<CoreProgramFlowSccSeed>,
		transfer: CoreProgramFlowSccTransfer,
	): CoreProgramFlowSccWorkStatistics {
		for (const scc of this.#queue) {
			this.#dimensions[scc] = 0;
			this.#queued[scc] = 0;
		}
		this.#queue.length = 0;
		this.#ensureCapacity(topology.sccs.length);
		let wakeups = 0;
		const enqueue: CoreProgramFlowSccEnqueue = (scc, mask) => {
			if (scc === undefined || mask === 0) return false;
			this.#dimensions[scc] = this.#dimensions[scc]! | mask;
			if (this.#queued[scc] !== 0) return false;
			this.#queued[scc] = 1;
			this.#queue.push(scc);
			wakeups++;
			return true;
		};
		for (const seed of seeds) enqueue(seed.scc, seed.dimensions);
		let cursor = 0;
		while (cursor < this.#queue.length) {
			const scc = this.#queue[cursor++]!;
			this.#queued[scc] = 0;
			const mask = this.#dimensions[scc]!;
			this.#dimensions[scc] = 0;
			transfer(scc, mask, enqueue);
		}
		return Object.freeze({ pops: cursor, wakeups });
	}

	#ensureCapacity(capacity: number): void {
		if (this.#dimensions.length >= capacity) return;
		const dimensions = new Uint16Array(capacity);
		dimensions.set(this.#dimensions);
		this.#dimensions = dimensions;
		const queued = new Uint8Array(capacity);
		queued.set(this.#queued);
		this.#queued = queued;
	}
}

export function solveCoreProgramFlowFunctions(
	seeds: Iterable<CoreFunctionId>,
	transfer: CoreProgramFlowFunctionTransfer,
): CoreProgramFlowFunctionWorkStatistics {
	return new CoreProgramFlowFunctionWorklist().solve(seeds, transfer);
}

export function solveCoreProgramFlowSccs(
	topology: CoreProgramFlowTopology,
	seeds: Iterable<CoreProgramFlowSccSeed>,
	transfer: CoreProgramFlowSccTransfer,
): CoreProgramFlowSccWorkStatistics {
	return new CoreProgramFlowSccWorklist().solve(topology, seeds, transfer);
}

export function buildCoreProgramFlowTopology(
	graph: CoreCallGraph,
	previous?: CoreProgramFlowTopology,
): CoreProgramFlowTopology {
	if (previous !== undefined && graph.changedNodes.size === 0) {
		return Object.freeze({
			graph,
			sccs: previous.sccs,
			owner: previous.owner,
			nodesAnalyzed: 0,
			edgeVisits: 0,
			sccsReused: previous.sccs.length,
		});
	}
	// Slot zero belongs to the aggregate. Function IDs can be sparse after pruning, and the
	// closure can reach functions of the previous graph.
	let slots = 1;
	for (const functionId of graph.functions) slots = Math.max(slots, functionId + 2);
	for (const functionId of previous?.graph.functions ?? [])
		slots = Math.max(slots, functionId + 2);
	let affectedMarks = new Uint8Array(slots);
	const affected: Array<CoreCallGraphNode> = [];
	const isAffected = (node: CoreCallGraphNode): boolean => affectedMarks[node + 1] === 1;
	const markAffected = (node: CoreCallGraphNode): void => {
		const slot = node + 1;
		if (slot >= affectedMarks.length) {
			const grown = new Uint8Array(Math.max(slot + 1, affectedMarks.length * 2));
			grown.set(affectedMarks);
			affectedMarks = grown;
		}
		if (affectedMarks[slot] === 1) return;
		affectedMarks[slot] = 1;
		affected.push(node);
	};
	const markAll = (): void => {
		affectedMarks.fill(0);
		affected.length = 0;
		for (const functionId of graph.functions) markAffected(functionId);
		if (graph.hasAggregate()) markAffected(CORE_ANY_SCRIPT_AGGREGATE);
	};
	let edgeVisits = 0;
	let fullRebuild =
		previous === undefined ||
		graph.hasAggregate() ||
		previous.graph.hasAggregate() ||
		graph.functions.length !== previous.graph.functions.length ||
		graph.functions.some(
			(functionId, index) => functionId !== previous.graph.functions[index],
		);
	if (fullRebuild) {
		markAll();
	} else {
		// The affected region is the weakly connected closure of the changed nodes over the
		// old and new edges; its visiting order fixes the order of the rebuilt components.
		for (const node of graph.changedNodes) markAffected(node);
		const previousGraph = previous!.graph;
		for (let cursor = 0; cursor < affected.length; cursor++) {
			const node = affected[cursor]!;
			if (node === CORE_ANY_SCRIPT_AGGREGATE) {
				fullRebuild = true;
				break;
			}
			for (const rows of [
				graph.exactCallers(node),
				previousGraph.exactCallers(node),
				graph.exactOutgoing(node),
				previousGraph.exactOutgoing(node),
			]) {
				edgeVisits += rows.length;
				for (const neighbor of rows) markAffected(neighbor);
			}
		}
		if (fullRebuild) markAll();
	}
	if (previous !== undefined && affected.length === 0) {
		return Object.freeze({
			graph,
			sccs: previous.sccs,
			owner: previous.owner,
			nodesAnalyzed: 0,
			edgeVisits,
			sccsReused: previous.sccs.length,
		});
	}

	const capacity = graph.functions.reduce((count, id) => Math.max(count, id + 2), 1);
	const indices = new Uint32Array(capacity);
	const lowlinks = new Uint32Array(capacity);
	const onStack = new Uint8Array(capacity);
	let nextIndex = 1;
	const stack: Array<CoreCallGraphNode> = [];
	const pending: Array<CoreCallGraphNode> = [];
	const pendingSuccessors: Array<ReadonlyArray<CoreCallGraphNode>> = [];
	const nextEdge: Array<number> = [];
	const components: Array<Array<CoreCallGraphNode>> = [];
	const visit = (node: CoreCallGraphNode): void => {
		const slot = node + 1;
		indices[slot] = nextIndex;
		lowlinks[slot] = nextIndex++;
		stack.push(node);
		onStack[slot] = 1;
		pending.push(node);
		pendingSuccessors.push(
			node === CORE_ANY_SCRIPT_AGGREGATE ? graph.functions : graph.exactOutgoing(node),
		);
		nextEdge.push(0);
	};
	for (const root of affected) {
		if (indices[root + 1] !== 0) continue;
		visit(root);
		while (pending.length !== 0) {
			const depth = pending.length - 1;
			const node = pending[depth]!;
			const slot = node + 1;
			const successors = pendingSuccessors[depth]!;
			const edge = nextEdge[depth]!;
			const successor =
				edge < successors.length
					? successors[edge]
					: edge === successors.length &&
						  node !== CORE_ANY_SCRIPT_AGGREGATE &&
						  graph.isWildcardCaller(node)
						? CORE_ANY_SCRIPT_AGGREGATE
						: undefined;
			if (successor !== undefined) {
				nextEdge[depth] = edge + 1;
				edgeVisits++;
				if (!isAffected(successor)) continue;
				const index = indices[successor + 1]!;
				if (index === 0) visit(successor);
				else if (onStack[successor + 1] !== 0)
					lowlinks[slot] = Math.min(lowlinks[slot]!, index);
				continue;
			}
			pending.pop();
			pendingSuccessors.pop();
			nextEdge.pop();
			const parent = pending[depth - 1];
			if (parent !== undefined)
				lowlinks[parent + 1] = Math.min(lowlinks[parent + 1]!, lowlinks[slot]!);
			if (lowlinks[slot] !== indices[slot]) continue;
			const component: Array<CoreCallGraphNode> = [];
			for (;;) {
				const member = stack.pop()!;
				onStack[member + 1] = 0;
				component.push(member);
				if (member === node) break;
			}
			components.push(component.sort((left, right) => left - right));
		}
	}
	const preserved = fullRebuild
		? []
		: (previous?.sccs.filter(
				(scc) =>
					scc.functions.every((functionId) => !isAffected(functionId)) &&
					!scc.hasAnyScriptAggregate,
			) ?? []);
	const rebuilt = components.map((nodes) => {
		const prior =
			previous === undefined ? undefined : previous.sccs[previous.owner.get(nodes[0]!)!];
		if (
			prior !== undefined &&
			!prior.hasAnyScriptAggregate &&
			nodes[0] !== CORE_ANY_SCRIPT_AGGREGATE &&
			prior.functions.length === nodes.length &&
			prior.functions.every((functionId, index) => functionId === nodes[index])
		)
			return prior;
		const functions = nodes.filter(
			(node): node is CoreFunctionId => node !== CORE_ANY_SCRIPT_AGGREGATE,
		);
		return Object.freeze({
			id: `scc:${nodes.map((node) => (node === CORE_ANY_SCRIPT_AGGREGATE ? "any" : node)).join(",")}`,
			functions: Object.freeze(functions),
			hasAnyScriptAggregate: nodes.includes(CORE_ANY_SCRIPT_AGGREGATE),
		});
	});
	const sccs = Object.freeze([...preserved, ...rebuilt]);
	const owner = new Map<CoreCallGraphNode, number>();
	for (const [index, scc] of sccs.entries()) {
		for (const functionId of scc.functions) owner.set(functionId, index);
		if (scc.hasAnyScriptAggregate) owner.set(CORE_ANY_SCRIPT_AGGREGATE, index);
	}
	return Object.freeze({
		graph,
		sccs,
		owner,
		nodesAnalyzed: affected.length,
		edgeVisits,
		sccsReused: preserved.length,
	});
}

export function coreProgramFlowDimensionsForDomains(
	domains: CoreProgramFlowDomainMask,
): CoreProgramFlowDimensionMask {
	let dimensions = 0;
	if (
		(domains &
			(CORE_PROGRAM_FLOW_BODY |
				CORE_PROGRAM_FLOW_CFG |
				CORE_PROGRAM_FLOW_EXCEPTION |
				CORE_PROGRAM_FLOW_CALLS)) !==
		0
	)
		dimensions |= CORE_PROGRAM_FLOW_ALL_DIMENSIONS;
	if ((domains & CORE_PROGRAM_FLOW_MEMORY) !== 0) {
		dimensions |=
			CORE_PROGRAM_FLOW_EFFECTS |
			CORE_PROGRAM_FLOW_ESCAPE |
			CORE_PROGRAM_FLOW_CONTAINMENT |
			CORE_PROGRAM_FLOW_RETURN_PROVENANCE;
	}
	if ((domains & CORE_PROGRAM_FLOW_REPRESENTATIONS) !== 0) {
		dimensions |= CORE_PROGRAM_FLOW_RETURN_KIND | CORE_PROGRAM_FLOW_RETURN_REPRESENTATION;
	}
	if ((domains & CORE_PROGRAM_FLOW_NORMAL_RESULTS) !== 0)
		dimensions |= CORE_PROGRAM_FLOW_RETURN_KIND;
	return dimensions;
}

export class CoreProgramFlowEpoch {
	#cursor = 0;
	#revision = 0;
	#epoch = 0;
	#membership = new Uint32Array(0);
	#domains = new Uint16Array(0);
	#dimensions = new Uint16Array(0);
	readonly #dirtyFunctions: Array<CoreFunctionId> = [];

	get revision(): number {
		return this.#revision;
	}

	get dirtyFunctionCount(): number {
		return this.#dirtyFunctions.length;
	}

	refresh(
		program: CoreProgram,
		dimensionMask: CoreProgramFlowDimensionMask,
		report?: CoreOptimizationReportBuilder,
	): this {
		const revision = program.programFlowRevision;
		if (revision === this.#revision) return this;
		this.#ensureCapacity(program.functionCapacity);
		this.#epoch++;
		if (this.#epoch === 0xffff_ffff) {
			this.#membership.fill(0);
			this.#epoch = 1;
		}
		this.#dirtyFunctions.length = 0;
		for (let cursor = this.#cursor; cursor < revision; cursor++) {
			const functionId = program.programFlowFunctionAt(cursor);
			const domains = program.programFlowDomainMaskAt(cursor);
			const dimensions = coreProgramFlowDimensionsForDomains(domains);
			if ((dimensions & dimensionMask) === 0) continue;
			if (this.#membership[functionId] !== this.#epoch) {
				this.#membership[functionId] = this.#epoch;
				this.#domains[functionId] = 0;
				this.#dimensions[functionId] = 0;
				this.#dirtyFunctions.push(functionId);
			}
			this.#domains[functionId] = this.#domains[functionId]! | domains;
			this.#dimensions[functionId] = this.#dimensions[functionId]! | dimensions;
		}
		this.#cursor = revision;
		this.#revision = revision;
		report?.increment("programFlowDirtyFunctions", this.#dirtyFunctions.length);
		return this;
	}

	dirtyFunctionAt(index: number): CoreFunctionId {
		const functionId = this.#dirtyFunctions[index];
		if (functionId === undefined)
			throw new Error(`Unknown dirty function index ${index}`);
		return functionId;
	}

	dirtyDomains(functionId: CoreFunctionId): CoreProgramFlowDomainMask {
		return this.#membership[functionId] === this.#epoch ? this.#domains[functionId]! : 0;
	}

	dirtyDimensions(functionId: CoreFunctionId): CoreProgramFlowDimensionMask {
		return this.#membership[functionId] === this.#epoch
			? this.#dimensions[functionId]!
			: 0;
	}

	#ensureCapacity(capacity: number): void {
		if (this.#membership.length >= capacity) return;
		const membership = new Uint32Array(capacity);
		membership.set(this.#membership);
		this.#membership = membership;
		const domains = new Uint16Array(capacity);
		domains.set(this.#domains);
		this.#domains = domains;
		const dimensions = new Uint16Array(capacity);
		dimensions.set(this.#dimensions);
		this.#dimensions = dimensions;
	}
}

function joinCallTargetWrites<Targets>(
	earlier: ReadonlyMap<number, Targets>,
	later: ReadonlyMap<number, Targets>,
	join: (left: Targets, right: Targets) => Targets,
): ReadonlyMap<number, Targets> {
	if (earlier.size === 0) return later;
	let joined: Map<number, Targets> | undefined;
	for (const [key, targets] of later) {
		const prior = earlier.get(key);
		const next = prior === undefined ? targets : join(prior, targets);
		if (prior !== next) (joined ??= new Map(earlier)).set(key, next);
	}
	return joined ?? earlier;
}

function mutableCallTargetWriters<Targets>(
	index: Map<number, ReadonlyMap<CoreFunctionId, Targets>>,
	previous: ReadonlyMap<number, ReadonlyMap<CoreFunctionId, Targets>> | undefined,
	key: number,
): Map<CoreFunctionId, Targets> {
	const writers = index.get(key);
	// Rows borrowed from the preceding solve stay immutable; all other rows are ours.
	if (writers !== undefined && writers !== previous?.get(key))
		return writers as Map<CoreFunctionId, Targets>;
	const owned = new Map(writers);
	index.set(key, owned);
	return owned;
}

function mutableCallTargetReaders(
	index: Map<number, ReadonlySet<CoreFunctionId>>,
	previous: ReadonlyMap<number, ReadonlySet<CoreFunctionId>> | undefined,
	key: number,
): Set<CoreFunctionId> {
	const readers = index.get(key);
	if (readers !== undefined && readers !== previous?.get(key))
		return readers as Set<CoreFunctionId>;
	const owned = new Set(readers);
	index.set(key, owned);
	return owned;
}

interface LocalTransferEntry {
	readonly body: number;
	readonly calls: number;
	readonly transfers: CoreProgramFlowLocalTransfers;
}

interface LocalTransferStore {
	generation: number;
	dataEpoch: number;
	entries: WeakMap<CoreFunctionStore, LocalTransferEntry>;
}

const localTransferStores = new WeakMap<CoreProgram, LocalTransferStore>();

export class CoreProgramFlowEngine {
	readonly #program: CoreProgram;
	readonly #report: CoreOptimizationReportBuilder | undefined;
	readonly #epoch = new CoreProgramFlowEpoch();
	readonly #localTransfers: LocalTransferStore;
	readonly #functionWorklist = new CoreProgramFlowFunctionWorklist();
	readonly #sccWorklist = new CoreProgramFlowSccWorklist();
	#reportedRevision = 0;

	constructor(program: CoreProgram, report?: CoreOptimizationReportBuilder) {
		this.#program = program;
		this.#report = report;
		let store = localTransferStores.get(program);
		if (store === undefined) {
			store = {
				generation: program.generation,
				dataEpoch: program.dataEpoch,
				entries: new WeakMap(),
			};
			localTransferStores.set(program, store);
		}
		this.#localTransfers = store;
	}

	refresh(dimensions: CoreProgramFlowDimensionMask): CoreProgramFlowEpoch {
		const revision = this.#program.programFlowRevision;
		this.#report?.increment(
			"programFlowJournalEntries",
			revision - this.#reportedRevision,
		);
		this.#reportedRevision = revision;
		const epoch = this.#epoch;
		epoch.refresh(this.#program, dimensions, this.#report);
		const count = epoch.dirtyFunctionCount;
		let targetWakeups = 0;
		let summaryWakeups = 0;
		let valueKindWakeups = 0;
		let reachabilityWakeups = 0;
		for (let index = 0; index < count; index++) {
			const dirty = epoch.dirtyDimensions(epoch.dirtyFunctionAt(index));
			if ((dirty & CORE_PROGRAM_FLOW_TARGETS) !== 0) targetWakeups++;
			if ((dirty & CORE_PROGRAM_FLOW_SUMMARIES) !== 0) summaryWakeups++;
			if ((dirty & CORE_PROGRAM_FLOW_RETURN_KIND) !== 0) valueKindWakeups++;
			if ((dirty & CORE_PROGRAM_FLOW_REACHABILITY) !== 0) reachabilityWakeups++;
		}
		this.#report?.increment("programFlowTargetWakeups", targetWakeups);
		this.#report?.increment("programFlowSummaryWakeups", summaryWakeups);
		this.#report?.increment("programFlowValueKindWakeups", valueKindWakeups);
		this.#report?.increment("programFlowReachabilityWakeups", reachabilityWakeups);
		return epoch;
	}

	local(functionId: CoreFunctionId): CoreProgramFlowLocalTransfers {
		const store = this.#localTransfers;
		if (
			store.generation !== this.#program.generation ||
			store.dataEpoch !== this.#program.dataEpoch
		) {
			store.entries = new WeakMap();
			store.generation = this.#program.generation;
			store.dataEpoch = this.#program.dataEpoch;
			this.#report?.increment("programFlowTransferEpochResets");
		}
		const fn = this.#program.function(functionId);
		const body = fn.version("body"),
			calls = fn.version("calls");
		const current = store.entries.get(fn);
		if (
			current !== undefined &&
			current.body === body &&
			current.calls === calls &&
			this.#program.functionCapacity <= current.transfers.nextUnresolvedFunction
		) {
			this.#report?.increment("programFlowTransferReuses");
			return current.transfers;
		}
		if (current !== undefined)
			this.#report?.increment(
				current.body !== body
					? "programFlowTransferBodyRebuilds"
					: current.calls !== calls
						? "programFlowTransferCallRebuilds"
						: "programFlowTransferMembershipRebuilds",
			);
		const next =
			this.#report?.measureOwner(CORE_OPTIMIZATION_OWNER.programFlowLocalExtraction, () =>
				extractCoreProgramFlowLocalTransfers(this.#program, fn),
			) ?? extractCoreProgramFlowLocalTransfers(this.#program, fn);
		this.#report?.recordOwnerWork(
			CORE_OPTIMIZATION_OWNER.programFlowLocalExtraction,
			next.instructionVisits,
		);
		store.entries.set(fn, { body, calls, transfers: next });
		this.#report?.increment("programFlowLocalScans");
		this.#report?.increment("programFlowLocalInstructionVisits", next.instructionVisits);
		this.#report?.increment("programFlowTransferRecords", next.recordCount);
		return next;
	}

	solveSccs(
		topology: CoreProgramFlowTopology,
		seeds: Iterable<CoreProgramFlowSccSeed>,
		transfer: CoreProgramFlowSccTransfer,
	): CoreProgramFlowSccWorkStatistics {
		const statistics = this.#sccWorklist.solve(topology, seeds, transfer);
		this.#report?.increment("programFlowSccPops", statistics.pops);
		this.#report?.increment("programFlowSccWakeups", statistics.wakeups);
		return statistics;
	}

	solveFunctions(
		seeds: Iterable<CoreFunctionId>,
		transfer: CoreProgramFlowFunctionTransfer,
		afterWave?: CoreProgramFlowFunctionWave,
	): CoreProgramFlowFunctionWorkStatistics {
		const statistics = this.#functionWorklist.solve(seeds, transfer, afterWave);
		this.#report?.increment("programFlowFunctionPops", statistics.pops);
		this.#report?.increment("programFlowFunctionWakeups", statistics.wakeups);
		return statistics;
	}

	solveCallTargets<
		Local extends CoreProgramFlowLocalCallTargets<Targets, Site>,
		Targets extends CoreProgramFlowCallTargets,
		Site extends CoreProgramFlowIndexedCallSite<Targets>,
		Identities,
	>(
		sourceClosed: boolean,
		controlFlow: (functionId: CoreFunctionId) => CoreControlFlow,
		semantics: CoreProgramFlowCallTargetSemantics<Local, Targets, Site, Identities>,
		previous?: CoreProgramFlowCallTargetState<Local, Targets, Site, Identities>,
		context?: CoreCompilationContext,
		dirtyFunctions?: ReadonlyArray<CoreFunctionId>,
	): CoreProgramFlowCallTargetState<Local, Targets, Site, Identities> {
		const functionIds = [...this.#program.functionIds()];
		const functionSet = new Set(functionIds);
		const identities = semantics.createIdentities(previous?.identities);
		const cellAccesses = new Map(previous?.cellAccesses ?? []);
		const propertyWrites = new Map(previous?.propertyWrites ?? []);
		const propertyWriters = new Map(previous?.propertyWriters ?? []);
		const cellReaders = new Map(previous?.cellReaders ?? []);
		const changedFunctions = new Set<CoreFunctionId>();
		const propertyKeys = new Set<number>();
		let accessFunctionsScanned = 0;
		for (const functionId of previous === undefined
			? functionIds
			: (dirtyFunctions ?? functionIds)) {
			if (!functionSet.has(functionId)) continue;
			const fn = this.#program.function(functionId);
			const prior = previous?.local.get(functionId);
			if (semantics.localIsCurrent(prior, fn, this.#program)) continue;
			changedFunctions.add(functionId);
			accessFunctionsScanned++;
			const oldAccess = cellAccesses.get(functionId);
			const transfers = this.local(functionId);
			const nextAccess = semantics.collectCellAccesses(
				this.#program,
				fn,
				transfers,
				identities,
			);
			cellAccesses.set(functionId, nextAccess);
			for (const key of new Set([...(oldAccess?.reads ?? []), ...nextAccess.reads])) {
				const readers = mutableCallTargetReaders(cellReaders, previous?.cellReaders, key);
				readers.delete(functionId);
				if (nextAccess.reads.has(key)) readers.add(functionId);
				if (readers.size === 0) cellReaders.delete(key);
			}

			const oldWrites = propertyWrites.get(functionId) ?? new Map<number, Targets>();
			const nextWrites = semantics.collectPropertyWrites(
				fn,
				this.#program.functionCapacity,
				transfers,
				identities,
			);
			propertyWrites.set(functionId, nextWrites);
			for (const key of new Set([...oldWrites.keys(), ...nextWrites.keys()])) {
				propertyKeys.add(key);
				const writers = mutableCallTargetWriters(
					propertyWriters,
					previous?.propertyWriters,
					key,
				);
				writers.delete(functionId);
				const next = nextWrites.get(key);
				if (next !== undefined) writers.set(functionId, next);
				if (writers.size === 0) propertyWriters.delete(key);
			}
		}
		for (const functionId of previous?.local.keys() ?? []) {
			if (functionSet.has(functionId)) continue;
			const access = cellAccesses.get(functionId);
			for (const key of access?.reads ?? []) {
				const readers = mutableCallTargetReaders(cellReaders, previous?.cellReaders, key);
				readers.delete(functionId);
				if (readers.size === 0) cellReaders.delete(key);
			}
			for (const key of propertyWrites.get(functionId)?.keys() ?? []) {
				propertyKeys.add(key);
				const writers = mutableCallTargetWriters(
					propertyWriters,
					previous?.propertyWriters,
					key,
				);
				writers.delete(functionId);
				if (writers.size === 0) propertyWriters.delete(key);
			}
			cellAccesses.delete(functionId);
			propertyWrites.delete(functionId);
		}
		const joinContributions = <Key>(
			contributions: ReadonlyMap<Key, Targets> | undefined,
		): Targets => {
			let result = semantics.bottom;
			for (const targets of contributions?.values() ?? []) {
				result = semantics.join(result, targets);
			}
			return result;
		};
		const knownFunctionProperties = new Map(previous?.properties ?? []);
		let propertyAggregateUpdates = 0;
		for (const key of propertyKeys) {
			propertyAggregateUpdates++;
			const next = joinContributions(propertyWriters.get(key));
			if (semantics.isBottom(next)) knownFunctionProperties.delete(key);
			else knownFunctionProperties.set(key, next);
		}

		const local = new Map<CoreFunctionId, Local>();
		for (const functionId of functionIds) {
			const fn = this.#program.function(functionId);
			const prior = previous?.local.get(functionId);
			if (semantics.localIsCurrent(prior, fn, this.#program)) {
				local.set(functionId, prior!);
			} else {
				changedFunctions.add(functionId);
			}
		}
		const propertyReaders = new Map(previous?.propertyReaders ?? []);
		for (const key of propertyKeys) {
			for (const reader of propertyReaders.get(key) ?? []) changedFunctions.add(reader);
		}
		const closedCells = new Set(
			semantics.closedCells(this.#program, context, identities),
		);
		if (sourceClosed && context?.facts.closure.sourceClosure.kind === "known")
			for (const access of cellAccesses.values())
				for (const key of access.closes ?? []) closedCells.add(key);
		const initialCells =
			semantics.initialCells?.(this.#program, context, identities) ??
			new Map<number, Targets>();
		const trackedCells = new Set(closedCells);
		for (const access of cellAccesses.values()) {
			for (const key of access.reads) trackedCells.add(key);
			for (const key of access.writes) trackedCells.add(key);
		}
		const affectedFunctions = new Set(changedFunctions);
		const cellBoundary = (
			key: number,
			closed: ReadonlySet<number>,
			initial: ReadonlyMap<number, Targets>,
		): Targets =>
			closed.has(key) ? (initial.get(key) ?? semantics.bottom) : semantics.opaque;
		const changedBoundaries = new Set<number>();
		const changedWriters = new Set(changedFunctions);
		if (previous !== undefined) {
			// A closure edit can open or close a parameter cell while every function
			// that reads or writes that cell retains its body.
			for (const key of trackedCells) {
				if (
					semantics.equal(
						cellBoundary(key, closedCells, initialCells),
						cellBoundary(key, previous.closedCells, previous.initialCells),
					)
				)
					continue;
				changedBoundaries.add(key);
				for (const reader of cellReaders.get(key) ?? []) {
					affectedFunctions.add(reader);
					changedWriters.add(reader);
				}
			}
		}

		const resetReturnComponents = new Set<string>();
		if (previous !== undefined) {
			for (const functionId of changedFunctions) {
				const owner = previous.returnTopology.owner.get(functionId);
				if (owner === undefined) continue;
				const component = previous.returnTopology.sccs[owner]!;
				if (
					component.functions.length === 1 &&
					!previous.returnGraph.exactOutgoing(functionId).includes(functionId)
				)
					continue;
				// Recursive returns restart at bottom so an old bound cannot certify itself.
				for (const member of component.functions) affectedFunctions.add(member);
				resetReturnComponents.add(component.id);
			}
		}
		const returnReaders = new Map<CoreFunctionId, Set<CoreFunctionId>>();
		const mutableReturnReaders = (target: CoreFunctionId): Set<CoreFunctionId> => {
			let readers = returnReaders.get(target);
			if (readers === undefined) {
				readers = new Set(previous?.returnGraph.exactCallers(target));
				returnReaders.set(target, readers);
			}
			return readers;
		};

		const cellWriters = new Map(previous?.cellWriters ?? []);
		const globalStoreWriters = new Map(previous?.globalStoreWriters ?? []);
		const cells = new Map(previous?.cells ?? []);
		const globalStores = new Map(previous?.globalStores ?? []);
		const cellKeys = new Set(changedBoundaries);
		const globalSlots = new Set<number>();
		type ReturnState = Pick<Local, "returnTargets" | "returnRecord" | "returnInputs">;
		interface ReturnCheckpoint {
			readonly cursor: number;
			readonly pending: ReadonlyArray<CoreFunctionId>;
			readonly returns: ReadonlyMap<CoreFunctionId, ReturnState>;
			readonly readers: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>>;
			readonly wakes: Map<CoreFunctionId, Set<CoreFunctionId>>;
		}
		let returnCheckpoint: ReturnCheckpoint | undefined;
		// Keys whose aggregate already joins every current writer contribution. A writer rerun
		// that leaves its contribution untouched cannot change such an aggregate, so it skips
		// refolding the contributions of the key's other writers.
		const syncedCells = new Set<number>();
		const syncedGlobalSlots = new Set<number>();
		const removeLocalContributions = (
			functionId: CoreFunctionId,
			entry: Local | undefined,
		): void => {
			if (entry === undefined) return;
			for (const target of entry.returnInputs.keys())
				mutableReturnReaders(target).delete(functionId);
			for (const key of entry.cellWrites.keys()) {
				cellKeys.add(key);
				const writers = mutableCallTargetWriters(cellWriters, previous?.cellWriters, key);
				writers.delete(functionId);
				syncedCells.delete(key);
				if (writers.size === 0) cellWriters.delete(key);
			}
			for (const slot of entry.globalWrites.keys()) {
				globalSlots.add(slot);
				const writers = mutableCallTargetWriters(
					globalStoreWriters,
					previous?.globalStoreWriters,
					slot,
				);
				writers.delete(functionId);
				syncedGlobalSlots.delete(slot);
				if (writers.size === 0) globalStoreWriters.delete(slot);
			}
			for (const key of entry.propertyInputs.keys()) {
				const readers = mutableCallTargetReaders(
					propertyReaders,
					previous?.propertyReaders,
					key,
				);
				readers.delete(functionId);
				if (readers.size === 0) propertyReaders.delete(key);
			}
		};
		// A changed writer's rerun recomputes its cells against their previous values, so a
		// rerun that restores a value wakes none of the cell's readers.
		const rewrittenKeys = new Set<number>();
		for (const functionId of affectedFunctions) {
			const entry = local.get(functionId) ?? previous?.local.get(functionId);
			for (const key of entry?.cellWrites.keys() ?? []) rewrittenKeys.add(key);
			removeLocalContributions(functionId, entry);
			local.delete(functionId);
		}
		for (const key of trackedCells) {
			if (!previous?.cells.has(key)) cellKeys.add(key);
		}
		for (const key of previous?.cells.keys() ?? []) {
			if (!trackedCells.has(key)) cellKeys.add(key);
		}
		let cellAggregateUpdates = 0;
		const recomputeCell = (key: number): boolean => {
			cellAggregateUpdates++;
			let next = closedCells.has(key)
				? (initialCells.get(key) ?? semantics.bottom)
				: semantics.opaque;
			next = semantics.join(next, joinContributions(cellWriters.get(key)));
			const prior = cells.get(key) ?? semantics.bottom;
			const bottom = semantics.isBottom(next);
			if (!trackedCells.has(key) || bottom) cells.delete(key);
			else cells.set(key, next);
			// An untracked key with writes reports a change on every recompute, so it never syncs.
			if (bottom || trackedCells.has(key)) syncedCells.add(key);
			const changed = !semantics.equal(prior, next);
			if (changed) returnCheckpoint = undefined;
			return changed;
		};
		for (const key of cellKeys) {
			if ((rewrittenKeys.has(key) && !changedBoundaries.has(key)) || !recomputeCell(key))
				continue;
			for (const reader of cellReaders.get(key) ?? []) affectedFunctions.add(reader);
		}
		let globalStoreAggregateUpdates = 0;
		const recomputeGlobalStore = (slot: number): void => {
			globalStoreAggregateUpdates++;
			const next = joinContributions(globalStoreWriters.get(slot));
			if (semantics.isBottom(next)) globalStores.delete(slot);
			else globalStores.set(slot, next);
			syncedGlobalSlots.add(slot);
		};
		for (const slot of globalSlots) recomputeGlobalStore(slot);

		const analyzed = new Set<CoreFunctionId>();
		const replayWriters = new Set<CoreFunctionId>();
		const withdrawnReturns = new Set<CoreFunctionId>();
		const checkedRetractions = new Set<number>();
		const lastCellLoss = new Map<number, Targets>();
		const lastReturnLoss = new Map<CoreFunctionId, ReturnState>();
		const missingReturnReaders =
			previous === undefined ? undefined : new Map<CoreFunctionId, Set<CoreFunctionId>>();
		const currentReturn = (target: CoreFunctionId) => local.get(target);
		const rawWrites = new Map<CoreFunctionId, ReadonlyMap<number, Targets>>();
		const losesTargets = (prior: Targets, next: Targets): boolean =>
			!semantics.equal(semantics.join(prior, next), next);
		let joinedReturns: Set<CoreFunctionId> | undefined;
		const readersOf = (functionId: CoreFunctionId): Iterable<CoreFunctionId> =>
			returnReaders.get(functionId) ??
			previous?.returnGraph.exactCallers(functionId) ??
			[];
		const sameReturn = (left: ReturnState, right: ReturnState): boolean =>
			semantics.equal(left.returnTargets, right.returnTargets) &&
			sameCoreRecordValueKind(left.returnRecord, right.returnRecord);
		const repeatedReturnState = (
			checkpoint: ReturnCheckpoint,
			queue: ReadonlyArray<CoreFunctionId>,
			cursor: number,
		): boolean => {
			if (
				checkpoint.pending.length !== queue.length - cursor ||
				checkpoint.pending.some((id, index) => id !== queue[cursor + index]) ||
				checkpoint.readers.size !== returnReaders.size
			)
				return false;
			for (const [id, readers] of checkpoint.readers) {
				const current = returnReaders.get(id);
				if (current?.size !== readers.length) return false;
				let index = 0;
				for (const reader of current) if (reader !== readers[index++]) return false;
			}
			for (const [id, prior] of checkpoint.returns) {
				const current = local.get(id)!;
				if (!sameReturn(prior, current)) return false;
				if (prior.returnInputs === current.returnInputs) continue;
				if (prior.returnInputs.size !== current.returnInputs.size) return false;
				for (const target of prior.returnInputs.keys())
					if (!current.returnInputs.has(target)) return false;
			}
			return true;
		};
		// Return-graph rows that may differ from the last graph update.
		const returnRowCallers = new Set<CoreFunctionId>();
		const transferFunction: CoreProgramFlowFunctionTransfer = (functionId, enqueue) => {
			const currentLocal = local.get(functionId);
			const repeated = analyzed.has(functionId) && !replayWriters.delete(functionId);
			const previousLocal =
				currentLocal ?? (repeated ? undefined : previous?.local.get(functionId));
			// A rerun only adds to the writes it made earlier in this solve. Replacing
			// them let a function that writes each of two cells from the other, as a
			// recursive call with permuted arguments does, swap their values forever.
			if (!repeated) {
				returnCheckpoint = undefined;
				removeLocalContributions(functionId, currentLocal);
			}
			const analyzedLocal = semantics.analyzeLocal(
				this.#program,
				this.#program.function(functionId),
				controlFlow(functionId),
				cells,
				trackedCells,
				knownFunctionProperties,
				this.local(functionId),
				identities,
				missingReturnReaders === undefined
					? currentReturn
					: (target) => {
							const summary = withdrawnReturns.has(target)
								? undefined
								: local.get(target);
							if (summary === undefined) {
								let readers = missingReturnReaders.get(target);
								if (readers === undefined)
									missingReturnReaders.set(target, (readers = new Set()));
								readers.add(functionId);
							}
							return summary;
						},
			);
			const withWrites =
				repeated && currentLocal !== undefined
					? {
							...analyzedLocal,
							cellWrites: joinCallTargetWrites(
								currentLocal.cellWrites,
								analyzedLocal.cellWrites,
								(left, right) => semantics.join(left, right),
							),
							globalWrites: joinCallTargetWrites(
								currentLocal.globalWrites,
								analyzedLocal.globalWrites,
								(left, right) => semantics.join(left, right),
							),
						}
					: analyzedLocal;
			if (previous !== undefined) {
				rawWrites.set(functionId, analyzedLocal.cellWrites);
				withdrawnReturns.delete(functionId);
			}
			const next =
				currentLocal !== undefined && joinedReturns?.has(functionId) === true
					? {
							...withWrites,
							returnTargets: semantics.join(
								currentLocal.returnTargets,
								withWrites.returnTargets,
							),
							returnRecord: joinCoreRecordValueKinds(
								currentLocal.returnRecord,
								withWrites.returnRecord,
							),
						}
					: withWrites;
			for (const [key, targets] of next.cellWrites) {
				cellKeys.add(key);
				const prior = cellWriters.get(key)?.get(functionId);
				if (prior === targets) continue;
				// A later update can expose a changed contribution even if this join is unchanged.
				if (
					returnCheckpoint !== undefined &&
					(prior === undefined || !semantics.equal(prior, targets))
				)
					returnCheckpoint = undefined;
				const writers = mutableCallTargetWriters(cellWriters, previous?.cellWriters, key);
				writers.set(functionId, targets);
				syncedCells.delete(key);
			}
			for (const [slot, targets] of next.globalWrites) {
				globalSlots.add(slot);
				if (globalStoreWriters.get(slot)?.get(functionId) === targets) continue;
				const writers = mutableCallTargetWriters(
					globalStoreWriters,
					previous?.globalStoreWriters,
					slot,
				);
				writers.set(functionId, targets);
				syncedGlobalSlots.delete(slot);
			}
			for (const key of next.propertyInputs.keys()) {
				const readers = mutableCallTargetReaders(
					propertyReaders,
					previous?.propertyReaders,
					key,
				);
				readers.add(functionId);
			}
			local.set(functionId, next);
			returnRowCallers.add(functionId);
			for (const target of previousLocal?.returnInputs.keys() ?? [])
				if (!next.returnInputs.has(target))
					mutableReturnReaders(target).delete(functionId);
			for (const target of next.returnInputs.keys())
				mutableReturnReaders(target).add(functionId);
			// A restored value can equal the previous summary even though readers
			// that ran during withdrawal observed bottom.
			const missingReaders = missingReturnReaders?.get(functionId);
			missingReturnReaders?.delete(functionId);
			const returnChanged =
				previousLocal === undefined || !sameReturn(previousLocal, next);
			const wakes = returnCheckpoint?.wakes;
			let observed = wakes?.get(functionId);
			for (const reader of returnChanged
				? readersOf(functionId)
				: (missingReaders ?? [])) {
				if (!functionSet.has(reader)) continue;
				if (wakes !== undefined) {
					if (observed === undefined) wakes.set(functionId, (observed = new Set()));
					observed.add(reader);
				}
				enqueue(reader);
			}
			analyzed.add(functionId);
			const writeKeys = new Set([
				...(previousLocal?.cellWrites.keys() ?? []),
				...next.cellWrites.keys(),
			]);
			for (const key of writeKeys) {
				if (syncedCells.has(key) || !recomputeCell(key)) continue;
				for (const reader of cellReaders.get(key) ?? []) enqueue(reader);
			}
			for (const slot of new Set([
				...(previousLocal?.globalWrites.keys() ?? []),
				...next.globalWrites.keys(),
			])) {
				if (!syncedGlobalSlots.has(slot)) recomputeGlobalStore(slot);
			}
		};
		let returnGraph = previous?.returnGraph;
		let returnTopology = previous?.returnTopology;
		let seeds = [...affectedFunctions].sort((left, right) => left - right);
		for (;;) {
			returnCheckpoint = undefined;
			// Sample only prolonged solves. Growing the interval lets a complete period
			// fit between checkpoints without retaining a history of transfer states.
			const initialCheckpointInterval = Math.max(32, functionIds.length * 4);
			let checkpointInterval = initialCheckpointInterval;
			let nextCheckpoint = checkpointInterval;
			this.solveFunctions(seeds, transferFunction, (queue, cursor, enqueue) => {
				const checkpoint = returnCheckpoint;
				if (checkpoint !== undefined && repeatedReturnState(checkpoint, queue, cursor)) {
					// A retracted cell fact can circulate among recursive returns after
					// its last producer stops contributing it. The same pending work,
					// return summaries, reader order and cell state would repeat forever.
					// Rederive the returns from bottom. Only publishers on a cycle of
					// observed wakeups join their returns. A later period must add another
					// publisher because the joined returns can only advance.
					const wakes = checkpoint.wakes;
					const graph = updateCoreCallGraph(
						undefined,
						[...wakes.keys()],
						[...wakes].map(([caller, readers]) => ({
							caller,
							exactTargets: [...readers].filter((reader) => wakes.has(reader)),
							wildcard: false,
						})),
					);
					joinedReturns ??= new Set();
					for (const { functions } of buildCoreProgramFlowTopology(graph).sccs) {
						if (
							functions.length > 1 ||
							(functions.length === 1 &&
								graph.exactOutgoing(functions[0]!).includes(functions[0]!))
						)
							for (const id of functions) joinedReturns.add(id);
					}
					const restart = new Set(queue.slice(checkpoint.cursor, cursor));
					for (const id of restart)
						for (const reader of readersOf(id))
							if (functionSet.has(reader)) restart.add(reader);
					for (const id of restart) {
						local.set(id, {
							...local.get(id)!,
							returnTargets: semantics.bottom,
							returnRecord: null,
						});
						enqueue(id);
					}
					returnCheckpoint = undefined;
					checkpointInterval = initialCheckpointInterval;
					nextCheckpoint = cursor + checkpointInterval;
				} else if (cursor >= nextCheckpoint) {
					returnCheckpoint = {
						cursor,
						pending: queue.slice(cursor),
						returns: new Map(
							[...local].map(([id, { returnTargets, returnRecord, returnInputs }]) => [
								id,
								{ returnTargets, returnRecord, returnInputs },
							]),
						),
						readers: new Map(
							[...returnReaders].map(([id, readers]) => [id, [...readers]]),
						),
						wakes: new Map(),
					};
					checkpointInterval *= 2;
					nextCheckpoint = cursor + checkpointInterval;
				}
			});
			const returnRow = (caller: CoreFunctionId, entry: Local) => ({
				caller,
				exactTargets: [...entry.returnInputs.keys()],
				wildcard: false,
			});
			returnGraph =
				(returnGraph === undefined
					? undefined
					: patchCoreCallGraph(
							returnGraph,
							functionIds,
							[...returnRowCallers].map((caller) =>
								returnRow(caller, local.get(caller)!),
							),
						)) ??
				updateCoreCallGraph(
					returnGraph,
					functionIds,
					[...local].map(([caller, entry]) => returnRow(caller, entry)),
				);
			returnRowCallers.clear();
			returnTopology = buildCoreProgramFlowTopology(returnGraph, returnTopology);
			if (previous === undefined) break;
			const restart = new Set<CoreFunctionId>();
			// Components restart in topology order, so visit the analyzed ones by index.
			const analyzedComponents = new Set<number>();
			for (const functionId of analyzed) {
				const owner = returnTopology.owner.get(functionId);
				if (owner !== undefined) analyzedComponents.add(owner);
			}
			for (const index of [...analyzedComponents].sort((left, right) => left - right)) {
				const component = returnTopology.sccs[index]!;
				if (
					resetReturnComponents.has(component.id) ||
					(component.functions.length === 1 &&
						!returnGraph
							.exactOutgoing(component.functions[0]!)
							.includes(component.functions[0]!))
				)
					continue;
				resetReturnComponents.add(component.id);
				for (const member of component.functions) {
					local.set(member, {
						...local.get(member)!,
						returnTargets: semantics.bottom,
						returnRecord: null,
					});
					restart.add(member);
				}
			}
			if (restart.size === 0) {
				// An edited input can disappear entirely while a downstream cycle still
				// copies the value it derived from that input. Check the readers' facts
				// even when their final transfer still reports the same writes.
				const affectedReaders = new Set<CoreFunctionId>();
				for (const key of cellKeys) {
					const prior = lastCellLoss.get(key) ?? previous.cells.get(key);
					const current = cells.get(key) ?? semantics.bottom;
					if (prior === undefined || !losesTargets(prior, current)) continue;
					lastCellLoss.set(key, current);
					for (const id of cellReaders.get(key) ?? []) affectedReaders.add(id);
				}
				for (const id of analyzed) {
					const prior = lastReturnLoss.get(id) ?? previous.local.get(id);
					const current = local.get(id)!;
					if (
						prior === undefined ||
						(!losesTargets(prior.returnTargets, current.returnTargets) &&
							(sameCoreRecordValueKind(prior.returnRecord, current.returnRecord) ||
								sameCoreRecordValueKind(
									joinCoreRecordValueKinds(prior.returnRecord, current.returnRecord),
									current.returnRecord,
								)))
					)
						continue;
					lastReturnLoss.set(id, current);
					for (const reader of readersOf(id)) affectedReaders.add(reader);
				}
				for (const id of affectedReaders) changedWriters.add(id);
				const retractions = new Map<number, Array<{ before: Targets; after: Targets }>>();
				for (const id of changedWriters) {
					const raw = rawWrites.get(id);
					if (raw === undefined) continue;
					const before = previous.local.get(id);
					const settled = local.get(id)!;
					const recordRetraction = (key: number, before: Targets): void => {
						const after = raw.get(key) ?? semantics.bottom;
						if (checkedRetractions.has(key) || !losesTargets(before, after)) return;
						let changes = retractions.get(key);
						if (changes === undefined) retractions.set(key, (changes = []));
						changes.push({ before, after });
					};
					for (const [key, targets] of before?.cellWrites ?? [])
						recordRetraction(key, targets);
					for (const [key, targets] of settled.cellWrites)
						if (before?.cellWrites.get(key) !== targets) recordRetraction(key, targets);
				}
				for (const key of changedBoundaries) {
					if (checkedRetractions.has(key)) continue;
					const before = cellBoundary(key, previous.closedCells, previous.initialCells);
					const after = cellBoundary(key, closedCells, initialCells);
					if (losesTargets(before, after)) {
						let changes = retractions.get(key);
						if (changes === undefined) retractions.set(key, (changes = []));
						changes.push({ before, after });
					}
				}
				const roots: Array<CoreTargetFactPort> = [];
				for (const [key, changes] of retractions) {
					checkedRetractions.add(key);
					const current = cells.get(key);
					if (current === undefined || !cellWriters.has(key)) continue;
					const boundary = cellBoundary(key, closedCells, initialCells);
					const lost = new Set<number>();
					for (const { before, after } of changes) {
						for (const fact of coreProgramFlowTargetFacts(before)) {
							if (coreProgramFlowHasTargetFact(after, fact)) continue;
							if (
								coreProgramFlowHasTargetFact(current, fact) &&
								!coreProgramFlowHasTargetFact(boundary, fact)
							)
								lost.add(fact);
							// The aggregate can discard the identity that originally widened it.
							if (fact >= 0 && current.anyScript && !boundary.anyScript)
								lost.add(CORE_TARGET_FACT_ANY_SCRIPT);
						}
					}
					for (const fact of lost) roots.push({ kind: "cell", cell: key, fact });
				}
				for (const id of affectedReaders) {
					const entry = local.get(id);
					if (entry === undefined) continue;
					for (const [key, value] of entry.cellWrites) {
						const boundary = cellBoundary(key, closedCells, initialCells);
						for (const fact of coreProgramFlowTargetFacts(value))
							if (!coreProgramFlowHasTargetFact(boundary, fact))
								roots.push({ kind: "cell", cell: key, fact });
					}
					for (const fact of coreProgramFlowTargetFacts(entry.returnTargets))
						roots.push({ kind: "return", functionId: id, fact });
					if (entry.returnRecord !== undefined && entry.returnRecord !== null)
						roots.push({ kind: "record", functionId: id });
				}
				const proofReaders = new Map<
					CoreFunctionId,
					(port: CoreTargetLocalFactPort) => CoreTargetFactProofs
				>();
				const readProof = (port: CoreTargetFactPort): CoreTargetFactProofs => {
					if (port.kind === "cell") {
						const { cell, fact } = port;
						const boundary = cellBoundary(cell, closedCells, initialCells);
						if (coreProgramFlowHasTargetFact(boundary, fact)) return [[]];
						const options: Array<Array<CoreTargetFactPort>> = [];
						const capped = new Map<CoreFunctionId, CoreTargetFactPort>();
						for (const [id, value] of cellWriters.get(cell) ?? []) {
							if (coreProgramFlowHasTargetFact(value, fact))
								options.push([{ kind: "write", functionId: id, cell, fact }]);
							if (fact === CORE_TARGET_FACT_ANY_SCRIPT)
								for (const target of value.functions)
									if (!capped.has(target))
										capped.set(target, {
											kind: "write",
											functionId: id,
											cell,
											fact: target,
										});
						}
						if (capped.size > semantics.maximumExplicitTargets)
							options.push(
								[...capped.values()].slice(0, semantics.maximumExplicitTargets + 1),
							);
						return options;
					}
					const { functionId } = port;
					const entry = local.get(functionId);
					if (entry === undefined) return [];
					if (port.kind === "write") {
						const exact = rawWrites.get(functionId) ?? entry.cellWrites;
						if (
							!coreProgramFlowHasTargetFact(
								exact.get(port.cell) ?? semantics.bottom,
								port.fact,
							)
						)
							return [];
					}
					let prove = proofReaders.get(functionId);
					if (prove === undefined) {
						prove = semantics.proofInputs(
							this.#program,
							this.#program.function(functionId),
							controlFlow(functionId),
							entry,
							this.local(functionId),
							trackedCells,
							identities,
							(key) => cells.get(key) ?? semantics.bottom,
							(id) => local.get(id),
						);
						proofReaders.set(functionId, prove);
					}
					return prove(port);
				};
				const reset = new Map<number, Set<CoreFunctionId>>();
				const unsupported = unsupportedTargetFacts(roots, readProof);
				for (const port of unsupported) {
					if (port.kind === "write") {
						let ids = reset.get(port.cell);
						if (ids === undefined) reset.set(port.cell, (ids = new Set()));
						ids.add(port.functionId);
					} else if (port.kind === "return" || port.kind === "record") {
						withdrawnReturns.add(port.functionId);
						if (analyzed.has(port.functionId)) replayWriters.add(port.functionId);
						restart.add(port.functionId);
					}
				}
				// Keep contributions outside the unsupported proofs live during replay.
				for (const [key, ids] of reset) {
					const writers = mutableCallTargetWriters(
						cellWriters,
						previous?.cellWriters,
						key,
					);
					for (const id of ids) {
						writers.delete(id);
						if (analyzed.has(id)) replayWriters.add(id);
						restart.add(id);
					}
					if (writers.size === 0) cellWriters.delete(key);
					syncedCells.delete(key);
					if (recomputeCell(key))
						for (const reader of cellReaders.get(key) ?? []) {
							if (analyzed.has(reader)) replayWriters.add(reader);
							restart.add(reader);
						}
				}
			}
			if (restart.size === 0) break;
			seeds = [...restart];
		}
		const functionsAnalyzed = analyzed.size;
		const functionsReused = local.size - functionsAnalyzed;
		const sites = new Map(previous?.sites ?? []);
		const outgoing = new Map(previous?.outgoingIndex ?? []);
		const changedCallSites: Array<Site> = [];
		const changedCallers = new Set<CoreFunctionId>();
		const changedEdgeCallers = new Set<CoreFunctionId>();
		let wildcardCallSites = previous?.statistics.wildcardCallSites ?? 0;
		let opaqueCallSites = previous?.statistics.opaqueCallSites ?? 0;
		for (const functionId of analyzed) {
			const priorOutgoing = previous?.outgoingIndex.get(functionId) ?? [];
			const priorSites = previous?.sites.get(functionId);
			const nextRaw = local.get(functionId)?.sites ?? [];
			const priorInvocations =
				previous?.local.get(functionId)?.invocationDependencies ?? [];
			const nextInvocations = local.get(functionId)!.invocationDependencies;
			if (
				priorInvocations.length !== nextInvocations.length ||
				priorInvocations.some(
					(target, index) => !semantics.equal(target, nextInvocations[index]!),
				)
			)
				changedCallers.add(functionId);
			const nextOutgoing = nextRaw.map((site) => {
				const prior = priorSites?.get(site.instruction);
				return prior !== undefined && semantics.callSiteEqual(prior, site) ? prior : site;
			});
			const oldByInstruction = new Map(
				priorOutgoing.map((site) => [site.instruction, site] as const),
			);
			const nextByInstruction = new Map(
				nextOutgoing.map((site) => [site.instruction, site] as const),
			);
			for (const instruction of new Set([
				...oldByInstruction.keys(),
				...nextByInstruction.keys(),
			])) {
				const prior = oldByInstruction.get(instruction);
				const next = nextByInstruction.get(instruction);
				if (
					prior !== undefined &&
					next !== undefined &&
					semantics.callSiteEqual(prior, next)
				)
					continue;
				changedCallSites.push(next ?? prior!);
				changedCallers.add(functionId);
			}
			if (nextByInstruction.size === 0) sites.delete(functionId);
			else sites.set(functionId, nextByInstruction);
			const priorExact = [
				...new Set([
					...priorOutgoing.flatMap((site) => site.targets.functions),
					...priorInvocations.flatMap((target) => target.functions),
				]),
			].sort((left, right) => left - right);
			const nextExact = [
				...new Set([
					...nextOutgoing.flatMap((site) => site.targets.functions),
					...nextInvocations.flatMap((target) => target.functions),
				]),
			].sort((left, right) => left - right);
			if (
				priorExact.length !== nextExact.length ||
				priorExact.some((target, index) => target !== nextExact[index]) ||
				priorOutgoing.some((site) => site.targets.anyScript) !==
					nextOutgoing.some((site) => site.targets.anyScript)
			) {
				changedEdgeCallers.add(functionId);
			}
			wildcardCallSites +=
				nextOutgoing.filter((site) => site.targets.anyScript).length -
				priorOutgoing.filter((site) => site.targets.anyScript).length;
			opaqueCallSites +=
				nextOutgoing.filter((site) => site.targets.opaque).length -
				priorOutgoing.filter((site) => site.targets.opaque).length;
			const stableOutgoing =
				priorOutgoing.length === nextOutgoing.length &&
				priorOutgoing.every((site, index) => site === nextOutgoing[index]);
			outgoing.set(
				functionId,
				stableOutgoing ? priorOutgoing : Object.freeze(nextOutgoing),
			);
		}
		const callGraphRow = (caller: CoreFunctionId, callSites: ReadonlyArray<Site>) => ({
			caller,
			exactTargets: [
				...callSites.flatMap((site) => site.targets.functions),
				...local
					.get(caller)!
					.invocationDependencies.flatMap((target) => target.functions),
			],
			wildcard: callSites.some((site) => site.targets.anyScript),
		});
		// Only analyzed functions changed their call sites or invocation dependencies.
		const graph =
			(previous === undefined
				? undefined
				: patchCoreCallGraph(
						previous.graph,
						functionIds,
						[...analyzed].map((caller) => callGraphRow(caller, outgoing.get(caller)!)),
					)) ??
			updateCoreCallGraph(
				previous?.graph,
				functionIds,
				[...outgoing].map(([caller, callSites]) => callGraphRow(caller, callSites)),
			);
		const updatedCallSites = changedCallSites.length;
		let callSites = 0;
		for (const indexed of sites.values()) callSites += indexed.size;
		const statistics = Object.freeze({
			functions: local.size,
			functionsAnalyzed,
			functionsReused,
			callSites,
			exactCallEdges: graph.statistics.exactCallEdges,
			wildcardCallSites,
			wildcardCallers: graph.statistics.wildcardCallers,
			opaqueCallSites,
			aggregateDependencies: graph.statistics.aggregateDependencies,
			storedGraphRows: graph.statistics.storedRows,
			storedGraphEntries: graph.statistics.storedEntries,
			updatedCallSites,
			accessFunctionsScanned,
			propertyAggregateUpdates,
			cellAggregateUpdates,
			globalStoreAggregateUpdates,
			callSiteIndexUpdates: changedCallSites.length,
		});
		return Object.freeze({
			sourceClosed,
			identities,
			statistics,
			changedCallSites,
			changedCallers,
			changedEdgeCallers,
			graph,
			local,
			cells,
			closedCells,
			initialCells,
			cellAccesses,
			propertyWrites,
			propertyWriters,
			properties: knownFunctionProperties,
			propertyReaders,
			cellReaders,
			cellWriters,
			globalStoreWriters,
			globalStores,
			sites,
			outgoingIndex: outgoing,
			returnGraph,
			returnTopology,
			targets(functionId: CoreFunctionId, value: CoreValueId) {
				return local.get(functionId)?.values[value] ?? semantics.open;
			},
			returnTargets(functionId: CoreFunctionId) {
				return local.get(functionId)?.returnTargets ?? semantics.open;
			},
			publishedFunctions(functionId: CoreFunctionId) {
				return local.get(functionId)?.publishedFunctions ?? [];
			},
			builtinInvocationTargets(functionId: CoreFunctionId) {
				return local.get(functionId)?.invocationDependencies ?? [];
			},
			globalStoreTargets(slot: number) {
				return globalStores.get(slot) ?? semantics.bottom;
			},
			site(functionId: CoreFunctionId, instruction: CoreInstructionId) {
				return sites.get(functionId)?.get(instruction);
			},
			outgoing(functionId: CoreFunctionId) {
				return outgoing.get(functionId) ?? [];
			},
		});
	}

	solveSummaries<Local, Aggregate, Targets extends CoreProgramFlowTargetIndex>(
		context: CoreCompilationContext,
		targets: Targets,
		controlFlow: (functionId: CoreFunctionId) => CoreControlFlow,
		semantics: CoreProgramFlowSummarySemantics<Local, Aggregate, Targets>,
		previous?: CoreProgramFlowSummaryState<Local, Aggregate, Targets>,
		dirtyFunctions?: ReadonlyArray<CoreFunctionId>,
	): CoreProgramFlowSummaryState<Local, Aggregate, Targets> {
		const dataEpoch = this.#program.dataEpoch;
		if (previous?.dataEpoch !== dataEpoch) previous = undefined;
		const functions = targets.graph.functions;
		const dirty = new Uint8Array(this.#program.functionCapacity);
		if (previous === undefined) {
			for (const functionId of functions) dirty[functionId] = 1;
		} else {
			for (const functionId of dirtyFunctions ?? functions) dirty[functionId] = 1;
		}
		const local = new Map<CoreFunctionId, Local>();
		const changedFunctions = new Set<CoreFunctionId>();
		let functionsAnalyzed = 0;
		let functionsReused = 0;
		for (const functionId of functions) {
			const fn = this.#program.function(functionId);
			const prior = previous?.local.get(functionId);
			if (dirty[functionId] === 0 || semantics.localIsCurrent(prior, fn)) {
				if (prior === undefined)
					throw new Error(`Missing local summary for ${functionId}`);
				local.set(functionId, prior);
				functionsReused++;
			} else {
				local.set(
					functionId,
					semantics.analyzeLocal(fn, controlFlow(functionId), this.local(functionId)),
				);
				changedFunctions.add(functionId);
				functionsAnalyzed++;
			}
		}
		const reasons = semantics.rootReasons(this.#program, targets, context);
		const summaryIds = new Map(
			[...local].map(([functionId, summary]) => [
				functionId,
				semantics.summaryId(summary),
			]),
		);
		const current = new Map<CoreFunctionId, FunctionEffectSummary>();
		const transfers = new Map<
			CoreFunctionId,
			CoreProgramFlowSummaryTransfer<Aggregate>
		>();
		const transfer = (id: CoreFunctionId): CoreProgramFlowSummaryTransfer<Aggregate> => {
			let prepared = transfers.get(id);
			if (prepared === undefined) {
				prepared = semantics.prepare(
					this.#program,
					id,
					local.get(id)!,
					targets,
					summaryIds,
					reasons.get(id) ?? [],
				);
				transfers.set(id, prepared);
			}
			return prepared;
		};
		const localSeeds = new Map<CoreFunctionId, FunctionEffectSummary>();
		const localSeed = (id: CoreFunctionId): FunctionEffectSummary => {
			let seed = localSeeds.get(id);
			if (seed === undefined) {
				seed = transfer(id)(current, undefined, false);
				localSeeds.set(id, seed);
			}
			return seed;
		};
		for (const functionId of functions) {
			current.set(
				functionId,
				previous?.published.get(functionId)?.summary ?? localSeed(functionId),
			);
		}
		let maximumWildcardArgumentCount = 0;
		const wildcardReaders = new Set<CoreFunctionId>();
		if (targets.sourceClosed) {
			for (const functionId of targets.graph.wildcardCallers) {
				for (const site of targets.outgoing(functionId)) {
					if (!site.targets.anyScript || site.targets.opaque) continue;
					wildcardReaders.add(functionId);
					maximumWildcardArgumentCount = Math.max(
						maximumWildcardArgumentCount,
						(site.arguments ?? site.argumentPrefix)?.length ?? 0,
					);
				}
			}
		}
		let fixedAggregate: Aggregate | undefined;
		if (wildcardReaders.size !== 0 && previous?.sourceClosed === targets.sourceClosed) {
			// Root reasons are publication metadata; call-independent effects and escape
			// contributions stay valid while the local transfer and its call sites do.
			const cleanLeaves = function* () {
				for (const id of functions) {
					if (
						wildcardReaders.has(id) ||
						targets.graph.exactOutgoing(id).length !== 0 ||
						changedFunctions.has(id) ||
						(previous.targets !== targets && targets.changedCallers.has(id)) ||
						previous.targets.outgoing(id) !== targets.outgoing(id)
					)
						continue;
					const summary = previous.published.get(id)?.summary;
					if (summary !== undefined) yield summary;
				}
			};
			const bound = semantics.summarizeAggregate(
				cleanLeaves(),
				maximumWildcardArgumentCount,
			);
			if (semantics.aggregateIsTop(bound)) fixedAggregate = bound;
		}
		let anyScriptSummary =
			fixedAggregate ??
			(wildcardReaders.size === 0 ? undefined : previous?.anyScriptSummary);
		if (
			wildcardReaders.size !== 0 &&
			(anyScriptSummary === undefined ||
				semantics.aggregateParameterCount(anyScriptSummary) !==
					maximumWildcardArgumentCount)
		) {
			anyScriptSummary = semantics.summarizeAggregate(
				current.values(),
				maximumWildcardArgumentCount,
			);
		}
		const priorTopology = previous?.topology;
		const sameGraph =
			previous?.targets === targets &&
			previous.anyScriptSummaryFixed === (fixedAggregate !== undefined);
		const summaryRow = (caller: CoreFunctionId) => ({
			caller,
			exactTargets: targets.graph.exactOutgoing(caller),
			wildcard: fixedAggregate === undefined && wildcardReaders.has(caller),
		});
		const changedSummaryRows = (priorGraph: CoreCallGraph) => {
			const rows = [];
			for (const caller of functions) {
				const { exactTargets, wildcard } = summaryRow(caller);
				const prior = priorGraph.exactOutgoing(caller);
				if (
					wildcard !== priorGraph.isWildcardCaller(caller) ||
					exactTargets.length !== prior.length ||
					exactTargets.some((target, index) => target !== prior[index])
				)
					rows.push({ caller, exactTargets, wildcard });
			}
			return rows;
		};
		const graph = sameGraph
			? priorTopology!.graph
			: ((priorTopology === undefined
					? undefined
					: patchCoreCallGraph(
							priorTopology.graph,
							functions,
							changedSummaryRows(priorTopology.graph),
						)) ??
				updateCoreCallGraph(priorTopology?.graph, functions, functions.map(summaryRow)));
		const topology = sameGraph
			? {
					...priorTopology!,
					nodesAnalyzed: 0,
					edgeVisits: 0,
					sccsReused: priorTopology!.sccs.length,
				}
			: buildCoreProgramFlowTopology(graph, priorTopology);
		this.#report?.increment("sccNodes", topology.nodesAnalyzed);
		this.#report?.increment("sccEdges", topology.edgeVisits);
		const {
			sccs,
			owner,
			nodesAnalyzed: sccNodesAnalyzed,
			edgeVisits: sccEdgeVisits,
			sccsReused,
		} = topology;
		const initialSccMembership = new Uint8Array(sccs.length);
		const initialSccs: Array<CoreProgramFlowSccSeed> = [];
		const seed = (scc: number | undefined): void => {
			if (scc === undefined || initialSccMembership[scc] !== 0) return;
			initialSccMembership[scc] = 1;
			initialSccs.push({ scc, dimensions: CORE_PROGRAM_FLOW_SUMMARIES });
		};
		if (previous === undefined || previous.sourceClosed !== targets.sourceClosed) {
			for (const index of sccs.keys()) seed(index);
		} else {
			for (const functionId of changedFunctions) seed(owner.get(functionId));
			for (const functionId of targets.changedCallers) seed(owner.get(functionId));
			if (
				(!sameGraph && graph.changedNodes.has(CORE_ANY_SCRIPT_AGGREGATE)) ||
				previous.anyScriptSummaryFixed
			) {
				seed(owner.get(CORE_ANY_SCRIPT_AGGREGATE));
			}
			for (const functionId of functions) {
				const prior = previous.rootReasons.get(functionId) ?? [];
				const next = reasons.get(functionId) ?? [];
				if (
					prior.length !== next.length ||
					prior.some((reason, index) => reason !== next[index])
				) {
					seed(owner.get(functionId));
				}
			}
		}
		if (
			fixedAggregate !== undefined &&
			!semantics.sameAggregate(previous?.anyScriptSummary, fixedAggregate)
		) {
			for (const caller of wildcardReaders) seed(owner.get(caller));
		}
		let sccTransfers = 0;
		let callerWakeups = 0;
		let aggregateRecomputations = 0;
		let exactReverseCallerVisits = 0;
		let wildcardReverseCallerVisits = 0;
		const affectedCallers = new Set<CoreFunctionId>();
		// Each SCC drains its queue and clears membership before the next SCC runs.
		const memberQueued = new Uint8Array(this.#program.functionCapacity);
		this.solveSccs(topology, initialSccs, (sccIndex, dimensions, enqueue) => {
			if ((dimensions & CORE_PROGRAM_FLOW_SUMMARIES) === 0) return;
			const scc = sccs[sccIndex]!;
			const aggregateBefore = anyScriptSummary;
			for (const functionId of scc.functions) {
				current.set(functionId, localSeed(functionId));
			}
			const memberQueue: Array<CoreCallGraphNode> = [];
			let aggregateQueued = false;
			const enqueueMember = (node: CoreCallGraphNode): void => {
				if (node === CORE_ANY_SCRIPT_AGGREGATE) {
					if (aggregateQueued) return;
					aggregateQueued = true;
				} else {
					if (memberQueued[node] !== 0) return;
					memberQueued[node] = 1;
				}
				memberQueue.push(node);
			};
			if (scc.hasAnyScriptAggregate) enqueueMember(CORE_ANY_SCRIPT_AGGREGATE);
			for (const functionId of scc.functions) enqueueMember(functionId);
			for (let cursor = 0; cursor < memberQueue.length; cursor++) {
				const node = memberQueue[cursor]!;
				if (node === CORE_ANY_SCRIPT_AGGREGATE) {
					aggregateQueued = false;
					const nextAggregate = semantics.summarizeAggregate(
						current.values(),
						maximumWildcardArgumentCount,
					);
					aggregateRecomputations++;
					if (semantics.sameAggregate(anyScriptSummary, nextAggregate)) continue;
					anyScriptSummary = nextAggregate;
					for (const caller of graph.wildcardCallers) {
						wildcardReverseCallerVisits++;
						if (owner.get(caller) === sccIndex) enqueueMember(caller);
					}
					continue;
				}
				memberQueued[node] = 0;
				const next = transfer(node)(current, anyScriptSummary, true);
				const prior = current.get(node);
				current.set(node, next);
				sccTransfers++;
				if (prior !== undefined && semantics.summariesEqual(prior, next)) continue;
				for (const caller of graph.exactCallers(node)) {
					exactReverseCallerVisits++;
					if (owner.get(caller) === sccIndex) enqueueMember(caller);
				}
				if (scc.hasAnyScriptAggregate) enqueueMember(CORE_ANY_SCRIPT_AGGREGATE);
			}
			for (const functionId of scc.functions) {
				const next = current.get(functionId)!;
				const prior = previous?.published.get(functionId)?.summary;
				if (prior !== undefined && semantics.summariesEqual(prior, next)) continue;
				for (const caller of graph.exactCallers(functionId)) {
					exactReverseCallerVisits++;
					const callerScc = owner.get(caller);
					if (callerScc === sccIndex) continue;
					if (enqueue(callerScc, CORE_PROGRAM_FLOW_SUMMARIES)) callerWakeups++;
					affectedCallers.add(caller);
				}
				if (graph.hasAggregate()) {
					const aggregateScc = owner.get(CORE_ANY_SCRIPT_AGGREGATE);
					if (
						aggregateScc !== sccIndex &&
						enqueue(aggregateScc, CORE_PROGRAM_FLOW_SUMMARIES)
					) {
						callerWakeups++;
					}
				}
			}
			if (
				scc.hasAnyScriptAggregate &&
				!semantics.sameAggregate(aggregateBefore, anyScriptSummary)
			) {
				for (const caller of graph.wildcardCallers) {
					wildcardReverseCallerVisits++;
					const callerScc = owner.get(caller);
					if (callerScc === sccIndex) continue;
					if (enqueue(callerScc, CORE_PROGRAM_FLOW_SUMMARIES)) callerWakeups++;
					affectedCallers.add(caller);
				}
			}
		});
		const published = new Map<CoreFunctionId, CoreProgramFlowPublishedFunctionSummary>();
		const changedPublished = new Set<CoreFunctionId>();
		for (const [functionId, summary] of current) {
			const prior = previous?.published.get(functionId);
			if (prior !== undefined && semantics.summariesEqual(prior.summary, summary)) {
				published.set(functionId, prior);
			} else {
				changedPublished.add(functionId);
				published.set(
					functionId,
					Object.freeze({
						version: (prior?.version ?? 0) + 1,
						summary,
					}),
				);
			}
		}
		const functionEffects = new Map(
			[...published.values()].map(({ summary }) => [summary.id, summary]),
		);
		const modules = semantics.moduleSummaries(this.#program, published, context);
		const statistics = Object.freeze({
			functions: local.size,
			functionsAnalyzed,
			functionsReused,
			sccs: sccs.length,
			sccTransfers,
			sccEdgeVisits,
			summaryChanges: changedPublished.size,
			callerWakeups,
			affectedCallers: affectedCallers.size,
			sccNodesAnalyzed,
			sccsReused,
			aggregateRecomputations,
			exactReverseCallerVisits,
			wildcardReverseCallerVisits,
		});
		return Object.freeze({
			sourceClosed: targets.sourceClosed,
			dataEpoch,
			targets,
			sccs,
			local,
			published,
			rootReasons: reasons,
			anyScriptSummary,
			anyScriptSummaryFixed: fixedAggregate !== undefined,
			topology,
			functionEffects,
			moduleEffects: modules,
			changedFunctions: changedPublished,
			statistics,
			summary(functionId: CoreFunctionId) {
				return published.get(functionId)?.summary;
			},
			version(functionId: CoreFunctionId) {
				return published.get(functionId)?.version ?? 0;
			},
		});
	}

	solveValueKinds<Analysis, Targets extends CoreProgramFlowTargetIndex>(
		targets: Targets,
		externallyReachable: (functionId: CoreFunctionId) => boolean,
		controlFlow: (functionId: CoreFunctionId) => CoreControlFlow,
		semantics: CoreProgramFlowValueKindSemantics<Analysis>,
		previous?: CoreProgramFlowValueKindState<Analysis, Targets>,
		dirtyFunctions?: ReadonlyArray<CoreFunctionId>,
		externallyChangedFunctions?: ReadonlySet<CoreFunctionId>,
		context?: CoreCompilationContext,
		numericKey?: (functionId: CoreFunctionId, value: CoreValueId) => boolean,
	): CoreProgramFlowValueKindState<Analysis, Targets> {
		const dataEpoch = this.#program.dataEpoch;
		if (previous?.dataEpoch !== dataEpoch) previous = undefined;
		const promiseFacts =
			context?.facts.world.primordialPolicy === "locked" && !context.facts.world.realms;
		const hostSlots = context === undefined ? undefined : coreHostResultSlots(context);
		const candidateReceivers =
			context !== undefined && targets.sourceClosed && promiseFacts
				? coreHostCallbackReceivers(this.#program, context, targets, hostSlots)
				: undefined;
		const hostMembersStable =
			context !== undefined &&
			candidateReceivers !== undefined &&
			coreHostMemberIdentitiesAreStable(
				this.#program,
				context,
				targets,
				candidateReceivers,
				numericKey,
			);
		if (previous?.hostMembersStable !== hostMembersStable) previous = undefined;
		const hostCallbackReceivers =
			hostMembersStable && candidateReceivers?.size ? candidateReceivers : undefined;
		const locked = context?.facts.world.primordialPolicy === "locked";
		const memberContract = (fn: CoreFunctionStore) => {
			const platformResult = (instruction: CoreInstructionId) =>
				corePlatformSourceResult(this.#program, fn, instruction, targets, context!);
			return (instruction: CoreInstructionId) =>
				coreHostObjectResult(
					this.#program,
					fn,
					instruction,
					hostSlots,
					hostCallbackReceivers?.get(fn.id),
					platformResult,
				) ?? platformResult(instruction);
		};
		const memberReader = (fn: CoreFunctionStore) => {
			const contract = memberContract(fn);
			return (instruction: CoreInstructionId) =>
				coreHostCompletion(this.#program, fn, instruction, contract(instruction), true);
		};
		const nativeCompletion = (fn: CoreFunctionStore, instruction: CoreInstructionId) =>
			hostSlots === undefined || (hostSlots.size === 0 && !hostMembersStable)
				? undefined
				: coreHostResult(
						this.#program,
						fn,
						instruction,
						hostSlots,
						locked,
						hostMembersStable,
					);
		const nativeCallContract = (fn: CoreFunctionStore, instruction: CoreInstructionId) =>
			hostSlots === undefined
				? undefined
				: coreHostDirectCallContract(
						this.#program,
						fn,
						instruction,
						hostSlots,
						4,
						hostMembersStable,
					);
		if (!sameCallbackReceivers(previous?.hostCallbackReceivers, hostCallbackReceivers))
			previous = undefined;
		const sameInputs = (
			left: CoreProgramFlowKindInputs | undefined,
			right: CoreProgramFlowKindInputs,
		): boolean =>
			left?.receiverKind === right.receiverKind &&
			left.parameterKinds.length === right.parameterKinds.length &&
			left.parameterKinds.every((mask, index) => mask === right.parameterKinds[index]) &&
			(left.parameterFulfillmentKinds === right.parameterFulfillmentKinds ||
				left.parameterFulfillmentKinds?.every(
					(mask, index) => mask === right.parameterFulfillmentKinds?.[index],
				) === true);
		const sameReturn = (
			left: CoreProgramFlowKindReturn | undefined,
			right: CoreProgramFlowKindReturn,
		): boolean =>
			left?.returnKind === right.returnKind &&
			left.returnFulfillmentKind === right.returnFulfillmentKind &&
			left.returnHeapBrand === right.returnHeapBrand &&
			sameCoreRecordValueKind(left.returnRecord, right.returnRecord);
		const functionIds = targets.graph.functions;
		const external = new Map(
			functionIds.map((functionId) => [functionId, externallyReachable(functionId)]),
		);
		type Site = ReturnType<Targets["outgoing"]>[number];
		const dependencies = new Map<CoreFunctionId, Array<CoreFunctionId>>();
		const returnReaders = new Map<CoreFunctionId, Set<CoreFunctionId>>();
		const incoming = new Map<
			CoreFunctionId,
			Array<{ caller: CoreFunctionId; site: Site }>
		>();
		const argumentTargets = new Map<CoreFunctionId, Set<CoreFunctionId>>();
		const wildcardReaders = new Set<CoreFunctionId>();
		const promiseCallbacks = new Map<
			CoreFunctionId,
			ReadonlyMap<CoreValueId, CoreProgramFlowCallTargets>
		>();
		const awaitedCallbackParameters = new Map<CoreFunctionId, number | undefined>();
		const awaitedCallbackParameter = (functionId: CoreFunctionId): number | undefined => {
			if (!awaitedCallbackParameters.has(functionId)) {
				const fn = this.#program.function(functionId);
				awaitedCallbackParameters.set(
					functionId,
					fn.isAsync && fn.parameterCount > 0
						? coreAwaitedCallbackParameter(fn, controlFlow(functionId))
						: undefined,
				);
			}
			return awaitedCallbackParameters.get(functionId);
		};
		const addReturnReader = (caller: CoreFunctionId, callee: CoreFunctionId) => {
			let readers = returnReaders.get(callee);
			if (readers === undefined) returnReaders.set(callee, (readers = new Set()));
			if (!readers.has(caller)) dependencies.get(caller)!.push(callee);
			readers.add(caller);
		};
		for (const functionId of functionIds) dependencies.set(functionId, []);
		for (const caller of functionIds) {
			for (const site of targets.outgoing(caller)) {
				if (targets.sourceClosed && !site.targets.opaque && site.targets.anyScript)
					wildcardReaders.add(caller);
				for (const callee of site.targets.functions) {
					if (!external.has(callee)) continue;
					if (!site.targets.opaque && !site.targets.anyScript)
						addReturnReader(caller, callee);
					if (external.get(callee) === true) continue;
					let sites = incoming.get(callee);
					if (sites === undefined) incoming.set(callee, (sites = []));
					sites.push({ caller, site });
					let recipients = argumentTargets.get(caller);
					if (recipients === undefined)
						argumentTargets.set(caller, (recipients = new Set()));
					if (!recipients.has(callee)) dependencies.get(callee)!.push(caller);
					recipients.add(callee);
				}
			}
			if (promiseFacts && targets.targets !== undefined) {
				const fn = this.#program.function(caller);
				let callbacks: Map<CoreValueId, CoreProgramFlowCallTargets> | undefined;
				for (const site of targets.outgoing(caller)) {
					const method = corePromiseContinuation(this.#program, fn, site.instruction);
					const builtin =
						method === undefined
							? coreIntrinsicPromiseStaticCall(fn, site.instruction)
							: undefined;
					const first =
						method?.first ??
						(builtin?.operation === "Promise.try" ? builtin.firstArgument : undefined);
					const callbackValues = [first, method?.second];
					if (
						site.arguments !== undefined &&
						!site.targets.anyScript &&
						!site.targets.opaque
					)
						for (const callee of site.targets.functions) {
							if (!external.has(callee)) continue;
							const parameter = awaitedCallbackParameter(callee);
							if (parameter !== undefined) callbackValues.push(site.arguments[parameter]);
						}
					for (const callback of callbackValues) {
						if (callback === undefined || callbacks?.has(callback)) continue;
						const possible = targets.targets(caller, callback);
						if (possible.anyScript || possible.opaque) continue;
						(callbacks ??= new Map()).set(callback, possible);
						for (const callee of possible.functions) {
							if (external.has(callee)) addReturnReader(caller, callee);
						}
					}
				}
				if (callbacks !== undefined) promiseCallbacks.set(caller, callbacks);
			}
		}
		const dirty = new Set<CoreFunctionId>();
		const removedArgumentInputs = new Set<CoreFunctionId>();
		if (previous === undefined || previous.sourceClosed !== targets.sourceClosed) {
			for (const functionId of functionIds) dirty.add(functionId);
		} else {
			for (const functionId of dirtyFunctions ?? functionIds) dirty.add(functionId);
			for (const functionId of externallyChangedFunctions ?? functionIds) {
				if (previous.external.get(functionId) !== external.get(functionId))
					dirty.add(functionId);
			}
			for (const functionId of functionIds) {
				if (targets !== previous.targets && targets.changedCallers.has(functionId))
					dirty.add(functionId);
				const before = previous.targets.outgoing(functionId);
				const after = targets.outgoing(functionId);
				if (before === after || (before.length === 0 && after.length === 0)) continue;
				dirty.add(functionId);
				const retained = new Set(after);
				for (const site of before) {
					if (retained.has(site)) continue;
					// A removed internal contribution can leave the boundary masks unchanged.
					for (const callee of site.targets.functions) {
						if (external.get(callee) === false) {
							dirty.add(callee);
							if (!argumentTargets.get(functionId)?.has(callee))
								removedArgumentInputs.add(callee);
						}
					}
				}
			}
			for (const functionId of previous.targets.graph.functions) {
				if (external.has(functionId)) continue;
				for (const site of previous.targets.outgoing(functionId)) {
					for (const callee of site.targets.functions) {
						if (external.get(callee) === false) {
							dirty.add(callee);
							removedArgumentInputs.add(callee);
						}
					}
				}
			}
		}
		const changedBodies = new Set(dirty);
		if (promiseFacts && changedBodies.size !== 0) {
			for (const target of changedBodies)
				for (const caller of returnReaders.get(target) ?? []) dirty.add(caller);
		}
		const privateParameters = new Map<CoreFunctionId, Map<number, boolean>>();
		const parameterIsPrivate = (target: CoreFunctionId, index: number): boolean => {
			let known = privateParameters.get(target);
			if (known === undefined)
				privateParameters.set(target, (known = new Map<number, boolean>()));
			const prior = known.get(index);
			if (prior !== undefined) return prior;
			const fn = this.#program.function(target);
			const result =
				index < fn.parameterCount &&
				!fn.isGenerator &&
				!fn.metadata.mappedArguments &&
				![...fn.instructionIds()].some((instruction) => {
					if (fn.instructionCode(instruction) < 0) return false;
					const opcode = fn.instructionOpcode(instruction) | 0;
					return (
						opcode === Op.createArgumentsObject ||
						opcode === Op.loadDynamicArgument ||
						opcode === Op.loadStaticArgument ||
						opcode === Op.loadArgument ||
						opcode === Op.createRestArguments ||
						opcode === Op.createRestArgumentsState ||
						opcode === Op.callRestArguments ||
						opcode === Op.constructRestArguments ||
						opcode === Op.constructSuperForward
					);
				}) &&
				corePromiseValueIsPrivate(this.#program, fn, fn.kernel.functionParameter(index));
			known.set(index, result);
			return result;
		};
		// A clean function that reads no interprocedural inputs can witness a saturated
		// aggregate even while other functions are being retracted and solved again.
		const fixedAggregate =
			previous !== undefined &&
			wildcardReaders.size !== 0 &&
			functionIds.some((functionId) => {
				if (
					dirty.has(functionId) ||
					dependencies.get(functionId)!.length !== 0 ||
					wildcardReaders.has(functionId)
				)
					return false;
				const summary = previous.summaries.get(functionId);
				return (
					summary?.returnKind === semantics.top && summary.returnHeapBrand === undefined
				);
			});
		let anyScriptAggregate = fixedAggregate
			? Object.freeze({ returnKind: semantics.top, returnHeapBrand: undefined })
			: wildcardReaders.size === 0
				? undefined
				: previous?.anyScriptAggregate;
		if (
			fixedAggregate &&
			(previous?.anyScriptAggregate?.returnKind !== semantics.top ||
				previous.anyScriptAggregate.returnHeapBrand !== undefined)
		) {
			for (const caller of wildcardReaders) dirty.add(caller);
		}
		// A return and an argument can feed back through the same site even when the call
		// graph is acyclic. Solve the actual dependencies in dependency-first order.
		const dependencyGraph = updateCoreCallGraph(
			undefined,
			functionIds,
			functionIds.map((caller) => ({
				caller,
				exactTargets: dependencies.get(caller)!,
				wildcard: !fixedAggregate && wildcardReaders.has(caller),
			})),
		);
		const { owner, sccs } = buildCoreProgramFlowTopology(dependencyGraph);
		const forced = new Uint8Array(sccs.length);
		const checkBoundary = new Uint8Array(sccs.length);
		const force = (functionId: CoreFunctionId): void => {
			const scc = owner.get(functionId);
			if (scc !== undefined) forced[scc] = 1;
		};
		const checkInputs = (functionId: CoreFunctionId): void => {
			const scc = owner.get(functionId);
			if (scc !== undefined) checkBoundary[scc] = 1;
		};
		for (const functionId of dirty) force(functionId);
		const aggregateScc = owner.get(CORE_ANY_SCRIPT_AGGREGATE);
		if (
			aggregateScc !== undefined &&
			(anyScriptAggregate === undefined ||
				previous?.anyScriptAggregateFixed === true ||
				previous?.targets.graph.functions.some((id) => !external.has(id)))
		) {
			forced[aggregateScc] = 1;
		}
		const summaries = new Map<CoreFunctionId, CoreProgramFlowValueKindSummary>();
		const valueAnalyses = new Map<CoreFunctionId, Analysis>();
		const sloppyReceivers = new Set<CoreFunctionId>();
		const recordAlternatives = new Map<CoreFunctionId, CoreRecordAlternatives>();
		const boundaryInputs = new Map<CoreFunctionId, CoreProgramFlowKindInputs>();
		// Functions whose body or prior state changed: both their outputs can change.
		const rebuilt = new Set(dirty);
		for (const functionId of previous?.sloppyReceivers ?? [])
			if (external.has(functionId)) sloppyReceivers.add(functionId);
		for (const functionId of functionIds) {
			const summary = previous?.summaries.get(functionId);
			const analysis = previous?.valueAnalyses.get(functionId);
			const inputs = previous?.boundaryInputs.get(functionId);
			if (summary !== undefined && analysis !== undefined && inputs !== undefined) {
				summaries.set(functionId, summary);
				valueAnalyses.set(functionId, analysis);
				const alternatives = previous!.recordAlternatives.get(functionId);
				if (alternatives !== undefined) recordAlternatives.set(functionId, alternatives);
				boundaryInputs.set(functionId, inputs);
			} else {
				force(functionId);
				rebuilt.add(functionId);
			}
		}
		const flowSlices = new Map<CoreFunctionId, CoreValueKindCachedFlowSlice>();
		for (const [functionId, cached] of previous?.flowSlices ?? [])
			if (!rebuilt.has(functionId) && external.has(functionId))
				flowSlices.set(functionId, cached);
		const sliceOf = (functionId: CoreFunctionId): CoreValueKindFlowSlice => {
			const fn = this.#program.function(functionId);
			const sites = targets.outgoing(functionId);
			const callbacks = promiseCallbacks.get(functionId);
			const recordReads = semantics.recordReads(fn, () => controlFlow(functionId));
			const cached = flowSlices.get(functionId);
			if (
				cached?.fn === fn &&
				cached.featureVersion === fn.featureVersion &&
				cached.sites === sites &&
				cached.recordReads === recordReads &&
				sameValueKindCallbackDependencies(cached.callbacks, callbacks)
			) {
				if (cached.callbacks !== callbacks)
					flowSlices.set(functionId, { ...cached, callbacks });
				return cached.slice;
			}
			const slice = coreValueKindFlowSlice(
				fn,
				controlFlow(functionId),
				sites,
				callbacks,
				recordReads,
				semantics.returnDependencies(fn),
				targets.sourceClosed,
				promiseFacts ? semantics.promiseArrayDependencies : undefined,
			);
			flowSlices.set(functionId, {
				fn,
				featureVersion: fn.featureVersion,
				sites,
				callbacks,
				recordReads,
				slice,
			});
			return slice;
		};
		const staleReturns = new Map<CoreFunctionId, Array<CoreFunctionId>>();
		const changedReturns = new Set<CoreFunctionId>();
		let aggregateChanged = false;
		const mergeArguments = (
			fn: CoreFunctionStore,
			site: Site,
			values: Analysis,
			inputs: CoreProgramFlowKindInputs,
		): CoreProgramFlowKindInputs => {
			let parameters: Array<number> | undefined;
			let fulfillment: Array<number> | undefined;
			for (let index = 0; index < fn.parameterCount; index++) {
				const argument = site.arguments?.[index];
				const mask =
					site.arguments === undefined
						? semantics.top
						: argument === undefined
							? semantics.undefined
							: semantics.latticeMask(values, argument);
				const old = inputs.parameterKinds[index]!;
				if ((old | mask) !== old)
					(parameters ??= [...inputs.parameterKinds])[index] = old | mask;
				const oldFulfillment = inputs.parameterFulfillmentKinds?.[index];
				if (
					oldFulfillment !== undefined &&
					oldFulfillment !== CORE_UNKNOWN_PROMISE &&
					(mask & semantics.object) !== 0
				) {
					const incoming =
						argument === undefined
							? CORE_UNKNOWN_PROMISE
							: semantics.fulfillmentKind(values, argument);
					if ((oldFulfillment | incoming) !== oldFulfillment)
						(fulfillment ??= [...inputs.parameterFulfillmentKinds!])[index] =
							oldFulfillment | incoming;
				}
			}
			const receiverKind =
				inputs.receiverKind |
				(!fn.metadata.strict
					? semantics.object
					: site.receiver === undefined
						? semantics.top
						: semantics.latticeMask(values, site.receiver));
			return parameters === undefined &&
				fulfillment === undefined &&
				receiverKind === inputs.receiverKind
				? inputs
				: {
						parameterKinds: parameters ?? inputs.parameterKinds,
						parameterFulfillmentKinds: fulfillment ?? inputs.parameterFulfillmentKinds,
						receiverKind,
					};
		};
		let callerWakeups = 0;
		let calleeWakeups = 0;
		let functionsEvaluated = 0;
		let evaluationsReused = 0;
		let affectedFunctions = 0;
		let refreshedReaders = 0;
		const changedFunctions = new Set<CoreFunctionId>();
		const demands = new Map<CoreFunctionId, ReadonlyArray<CoreValueId>>();
		const callSiteIndices = new Map<
			CoreFunctionId,
			ReadonlyMap<CoreInstructionId, ReturnType<Targets["outgoing"]>[number]>
		>();
		const recordReadIndices = new Map<
			CoreFunctionId,
			ReadonlyMap<CoreInstructionId, CoreRecordFieldAccess>
		>();
		const recordAlternativeIndices = new Map<
			CoreFunctionId,
			Map<CoreInstructionId, ReadonlyArray<CoreValueAlternative>>
		>();
		const noRecordAlternatives: ReadonlyArray<CoreValueAlternative> = [];
		let aggregateRecomputations = 0;
		let exactReverseCallerVisits = 0;
		let wildcardReverseCallerVisits = 0;
		let aggregateFunctionVisits = 0;
		const bottomReturn: CoreProgramFlowKindReturn = {
			returnKind: 0,
			returnFulfillmentKind: 0,
			returnRecord: undefined,
			returnHeapBrand: null,
		};
		const initialInputs = (
			fn: CoreFunctionStore,
			seed: number,
		): CoreProgramFlowKindInputs => ({
			parameterKinds: Array<number>(fn.parameterCount).fill(seed),
			parameterFulfillmentKinds: promiseFacts
				? Array<number>(fn.parameterCount).fill(seed === 0 ? 0 : CORE_UNKNOWN_PROMISE)
				: undefined,
			receiverKind: seed,
		});
		const evaluate = (functionId: CoreFunctionId): CoreProgramFlowKindReturn => {
			const fn = this.#program.function(functionId);
			const summary = summaries.get(functionId)!;
			const sites = targets.outgoing(functionId);
			let byInstruction = callSiteIndices.get(functionId);
			if (byInstruction === undefined) {
				byInstruction = new Map(sites.map((site) => [site.instruction, site]));
				callSiteIndices.set(functionId, byInstruction);
			}
			let recordReads = recordReadIndices.get(functionId);
			if (recordReads === undefined) {
				recordReads = semantics.recordReads(fn, () => controlFlow(functionId));
				recordReadIndices.set(functionId, recordReads);
				let alternatives:
					| Map<CoreInstructionId, ReadonlyArray<CoreValueAlternative>>
					| undefined;
				for (const [instruction, read] of recordReads) {
					if (read.writes === undefined) continue;
					alternatives ??= new Map();
					// An unknown contract must override a previously published field bound.
					alternatives.set(instruction, noRecordAlternatives);
				}
				if (alternatives === undefined) recordAlternatives.delete(functionId);
				else {
					recordAlternativeIndices.set(functionId, alternatives);
					recordAlternatives.set(functionId, alternatives);
				}
			}
			let calleeSummaries:
				| Map<CoreFunctionId, CoreProgramFlowValueKindSummary>
				| undefined;
			for (const site of sites) {
				if (site.targets.opaque || site.targets.anyScript) continue;
				for (const callee of site.targets.functions) {
					(calleeSummaries ??= new Map()).set(callee, summaries.get(callee)!);
				}
			}
			const callbacks = promiseCallbacks.get(functionId);
			for (const possible of callbacks?.values() ?? [])
				for (const callee of possible.functions) {
					const current = summaries.get(callee);
					if (current !== undefined) (calleeSummaries ??= new Map()).set(callee, current);
				}
			const alternatives = recordAlternativeIndices.get(functionId);
			// A reused value snapshot can outlive this solve. Its lazy queries own only the
			// summaries of the functions it calls and the aggregate visible to this transfer.
			const resultReaders = coreValueKindResultReaders(
				fn,
				byInstruction,
				recordReads,
				alternatives,
				calleeSummaries,
				anyScriptAggregate,
				targets.sourceClosed,
				semantics,
				locked
					? (producer) => {
							const opcode = fn.instructionOpcode(producer) | 0;
							if (opcode === Op.callKnown)
								return coreHostRecordFields(
									this.#program,
									coreBuiltinInitialContents(fn, producer, () => undefined),
								);
							if (opcode !== Op.call) return undefined;
							const name = coreHostMemberCallName(
								this.#program,
								fn,
								producer,
								hostSlots,
								hostMembersStable,
							);
							if (name === undefined || !coreHostContentsCandidate(name))
								return undefined;
							const completion =
								(hostMembersStable ? memberReader(fn)(producer) : undefined) ??
								nativeCompletion(fn, producer);
							return coreHostRecordFields(
								this.#program,
								completion?.immediate.initialContents,
							);
						}
					: undefined,
			);
			const { recordResult } = resultReaders;
			for (const [instruction, values] of alternatives ?? []) {
				if (values.length !== 0) continue;
				const read = recordReads.get(instruction)!;
				const record = coreRecordAccessProducerFields(read, recordResult);
				const producerKind = coreRecordFieldInitialKind(read, record, semantics.top);
				if (producerKind === 0) continue;
				const initial = coreRecordAccessInitialFields(read, record, recordResult);
				if (
					(initial === record
						? producerKind
						: coreRecordFieldInitialKind(read, initial, semantics.top)) === semantics.top
				)
					continue;
				alternatives!.set(instruction, read.writes!);
				// Producer contracts can emerge after the caller's first demand set was solved.
				demands.delete(functionId);
			}
			// A reset starts at the least solution. Reuse an evaluation only where
			// its old inputs are also the inputs at this point in the new solve.
			const prior = dirty.has(functionId)
				? undefined
				: previous?.summaries.get(functionId);
			let reusable =
				prior !== undefined &&
				sameInputs(prior, summary) &&
				sameRecordAlternatives(
					previous!.recordAlternatives.get(functionId),
					alternatives,
				) &&
				(!wildcardReaders.has(functionId) ||
					(previous!.anyScriptAggregate?.returnKind === anyScriptAggregate?.returnKind &&
						previous!.anyScriptAggregate?.returnHeapBrand ===
							anyScriptAggregate?.returnHeapBrand));
			if (reusable && calleeSummaries !== undefined)
				for (const [callee, current] of calleeSummaries) {
					if (sameReturn(previous!.summaries.get(callee), current)) continue;
					reusable = false;
					break;
				}
			const saved = reusable ? previous!.valueAnalyses.get(functionId) : undefined;
			let values: Analysis;
			let returnKind = 0;
			let returnFulfillmentKind = 0;
			let returnHeapBrand: CoreHeapBrandState = null;
			let returnRecord: CoreRecordValueKind;
			if (saved !== undefined) {
				values = saved;
				returnKind = prior!.returnKind;
				returnFulfillmentKind = prior!.returnFulfillmentKind;
				returnHeapBrand = prior!.returnHeapBrand;
				returnRecord = prior!.returnRecord;
				evaluationsReused++;
			} else {
				const cfg = controlFlow(functionId);
				let demandedValues = demands.get(functionId);
				if (demandedValues === undefined) {
					const roots = new Set(semantics.observationValues(this.#program, fn));
					for (const [instruction, values] of alternatives ?? [])
						if (values.length !== 0)
							roots.add(
								fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
							);
					for (const block of cfg.reachable) {
						const terminator = fn.blockTerminator(block);
						if (fn.instructionCode(terminator) === CORE_TERMINATOR_CODES.return)
							roots.add(
								fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)),
							);
					}
					for (const site of sites) {
						let parameterCount = 0;
						for (const callee of site.targets.functions) {
							const target = this.#program.function(callee);
							parameterCount = Math.max(parameterCount, target.parameterCount);
						}
						for (let index = 0; index < parameterCount; index++) {
							const argument = site.arguments?.[index];
							if (argument !== undefined) roots.add(argument);
						}
						if (site.targets.functions.length > 0 && site.receiver !== undefined)
							roots.add(site.receiver);
					}
					demandedValues = [...roots];
					demands.set(functionId, demandedValues);
				}
				const memberResult = hostMembersStable ? memberReader(fn) : undefined;
				const nativeResult =
					hostSlots === undefined || (hostSlots.size === 0 && !hostMembersStable)
						? undefined
						: (instruction: CoreInstructionId) => nativeCompletion(fn, instruction);
				const promiseCallback =
					callbacks === undefined
						? undefined
						: (value: CoreValueId): CorePromiseCallbackResult | undefined => {
								const possible = callbacks.get(value);
								if (possible === undefined) return undefined;
								let settledKind = 0;
								let resolvedKind = 0;
								let returnsQuiescentValue = true;
								for (const callee of possible.functions) {
									const summary = calleeSummaries?.get(callee);
									if (summary === undefined) return undefined;
									const primitive = summary.returnKind & ~semantics.object;
									settledKind |= corePromiseAdoptedKinds(
										summary.returnKind,
										summary.returnFulfillmentKind,
									);
									resolvedKind |= primitive;
									if ((summary.returnKind & semantics.object) !== 0) {
										if (corePromiseIsProven(summary.returnFulfillmentKind)) {
											resolvedKind |= summary.returnFulfillmentKind;
										} else {
											resolvedKind |= CORE_UNKNOWN_PROMISE;
											returnsQuiescentValue = false;
										}
									}
								}
								return {
									maySkip: possible.nonCallable !== false,
									settledKind,
									resolvedKind,
									returnsQuiescentValue,
								};
							};
				const awaitedCallbackResult = (
					instruction: CoreInstructionId,
				): number | undefined => {
					const site = byInstruction.get(instruction);
					if (
						site?.arguments === undefined ||
						site.targets.opaque ||
						site.targets.anyScript ||
						site.targets.functions.length === 0 ||
						fn.instructionOpcode(instruction) !== Op.call
					)
						return undefined;
					let result = 0;
					for (const callee of site.targets.functions) {
						const parameter = awaitedCallbackParameters.get(callee);
						if (parameter === undefined) return undefined;
						const value = site.arguments[parameter];
						if (value === undefined) continue;
						const possible = callbacks?.get(value);
						if (
							possible === undefined ||
							!possible.functions.every((target) => {
								const callback = this.#program.function(target);
								return callback.parameterCount === 0 && callback.metadata.lexicalThis;
							})
						)
							return undefined;
						const callback = promiseCallback?.(value);
						if (callback === undefined) return undefined;
						result |= corePromiseAdoptedKinds(
							callback.resolvedKind & semantics.top,
							CORE_UNKNOWN_PROMISE,
						);
					}
					return result;
				};
				values = semantics.analyze(this.#program, fn, cfg, {
					context,
					...resultReaders,
					operationResultMask(instruction, result) {
						return (
							memberResult?.(instruction)?.immediate.mask ??
							nativeResult?.(instruction)?.immediate.mask ??
							resultReaders.operationResultMask?.(instruction, result)
						);
					},
					operationResultHeapBrand(instruction) {
						const member = memberResult?.(instruction)?.immediate.heapBrand;
						if (member !== undefined) return member;
						const native = nativeResult?.(instruction)?.immediate.heapBrand;
						if (native !== undefined) return native;
						if (promiseFacts && fn.instructionOpcode(instruction) === Op.awaitFulfilled) {
							const awaited = coreSuccessfulAwaitInput(fn, instruction);
							if (
								awaited !== undefined &&
								fn.kernel.valueDefinitionKind(awaited) === 1 &&
								fn.valueUseCount(awaited) === 1 &&
								fn.kernel.valueHandlerUseCount(awaited) === 0
							) {
								const producer = coreInstructionId(
									fn.kernel.valueDefinitionOwner(awaited),
								);
								const brand =
									memberResult?.(producer)?.fulfilled?.heapBrand ??
									nativeResult?.(producer)?.fulfilled?.heapBrand;
								if (brand !== undefined) return brand;
							}
						}
						return resultReaders.operationResultHeapBrand?.(instruction);
					},
					operationFulfillmentKind: promiseFacts
						? (instruction) => {
								return (
									memberResult?.(instruction)?.fulfilled?.mask ??
									nativeResult?.(instruction)?.fulfilled?.mask ??
									awaitedCallbackResult(instruction) ??
									resultReaders.operationFulfillmentKind?.(instruction)
								);
							}
						: undefined,
					promiseArgumentIsPrivate: promiseFacts
						? (instruction, operand) => {
								if (operand < 2 || fn.instructionOpcode(instruction) !== Op.call)
									return undefined;
								const site = byInstruction.get(instruction);
								const safe =
									site?.arguments !== undefined &&
									!site.targets.opaque &&
									!site.targets.anyScript &&
									site.targets.functions.length !== 0 &&
									site.arguments[operand - 2] ===
										fn.kernel.operandAt(
											fn.kernel.instructionOperandStart(instruction) + operand,
										) &&
									site.targets.functions.every((callee) =>
										parameterIsPrivate(callee, operand - 2),
									);
								if (!safe) return undefined;
								return site.targets.functions.every(
									(callee) => this.#program.function(callee).isAsync,
								)
									? "borrowed"
									: "possibly-returned";
							}
						: undefined,
					promiseCallback,
					demandedValues,
					parameterMasks: summary.parameterKinds,
					parameterFulfillmentKinds: summary.parameterFulfillmentKinds,
					receiverMask: summary.receiverKind,
				});
				functionsEvaluated++;
				// A call to an async function or a generator returns its promise or iterator;
				// the body's return value only settles or completes that object.
				if (fn.isAsync || fn.isGenerator) returnKind = semantics.object;
				else
					for (const block of cfg.reachable) {
						const terminator = fn.blockTerminator(block);
						if (fn.instructionCode(terminator) === CORE_TERMINATOR_CODES.return) {
							const returned = fn.kernel.operandAt(
								fn.kernel.instructionOperandStart(terminator),
							);
							const mask = semantics.latticeMask(values, returned);
							if (mask !== 0)
								returnHeapBrand = joinCoreHeapBrands(
									returnHeapBrand,
									mask === semantics.object
										? semantics.heapBrand(values, returned)
										: undefined,
								);
							returnKind |= mask;
						}
					}
				if (fn.isAsync || fn.isGenerator) returnHeapBrand = undefined;
				if (returnKind & semantics.object) {
					if (!promiseFacts || fn.isGenerator)
						returnFulfillmentKind = CORE_UNKNOWN_PROMISE;
					else
						for (const block of cfg.reachable) {
							const terminator = fn.blockTerminator(block);
							if (fn.instructionCode(terminator) !== CORE_TERMINATOR_CODES.return)
								continue;
							const returned = fn.kernel.operandAt(
								fn.kernel.instructionOperandStart(terminator),
							);
							returnFulfillmentKind |= fn.isAsync
								? semantics.adoptedKind(values, returned)
								: semantics.fulfillmentKind(values, returned);
						}
				}
				returnRecord =
					returnKind === 0
						? undefined
						: semantics.returnRecord(this.#program, fn, cfg, values, recordResult);
			}
			valueAnalyses.set(functionId, values);
			return { returnKind, returnFulfillmentKind, returnHeapBrand, returnRecord };
		};
		let portVisits: CoreValueKindPortVisits | undefined;
		for (const [sccIndex, component] of sccs.entries()) {
			if (forced[sccIndex] === 0 && checkBoundary[sccIndex] === 0) continue;
			const changedInputs: Array<CoreFunctionId> = [];
			// Every caller outside this component has converged. Rebuild its contribution
			// from the current value snapshot before resetting any cyclic inputs.
			for (const functionId of component.functions) {
				const fn = this.#program.function(functionId);
				if (fn.metadata.strict) sloppyReceivers.delete(functionId);
				else sloppyReceivers.add(functionId);
				const seed = external.get(functionId) ? semantics.top : 0;
				let inputs = initialInputs(fn, seed);
				for (const { caller, site } of incoming.get(functionId) ?? []) {
					if (owner.get(caller) === sccIndex) continue;
					inputs = mergeArguments(fn, site, valueAnalyses.get(caller)!, inputs);
				}
				const previousInputs = boundaryInputs.get(functionId);
				if (sameInputs(previousInputs, inputs)) continue;
				Object.freeze(inputs.parameterKinds);
				Object.freeze(inputs.parameterFulfillmentKinds);
				boundaryInputs.set(functionId, Object.freeze(inputs));
				changedInputs.push(functionId);
			}
			if (forced[sccIndex] === 0 && changedInputs.length === 0) continue;
			const inComponent = (id: CoreFunctionId): boolean => owner.get(id) === sccIndex;
			const resetWhole =
				component.hasAnyScriptAggregate ||
				component.functions.length === 1 ||
				component.functions.every((id) => rebuilt.has(id));
			const priorAggregate = anyScriptAggregate;
			let members: Iterable<CoreFunctionId>;
			let argumentReaders: Iterable<CoreFunctionId>;
			if (resetWhole) {
				members = component.functions;
				argumentReaders = component.functions;
				affectedFunctions += component.functions.length;
				if (component.hasAnyScriptAggregate) anyScriptAggregate = undefined;
				for (const id of component.functions)
					summaries.set(id, { ...boundaryInputs.get(id)!, ...bottomReturn });
				const queue = [...component.functions];
				const queued = new Set(queue);
				const enqueue = (id: CoreFunctionId): boolean => {
					if (!inComponent(id) || queued.has(id)) return false;
					queued.add(id);
					queue.push(id);
					return true;
				};
				let cursor = 0;
				let aggregateDirty = component.hasAnyScriptAggregate;
				while (cursor < queue.length || aggregateDirty) {
					if (cursor === queue.length) {
						aggregateDirty = false;
						aggregateRecomputations++;
						let returnKind = 0;
						let returnHeapBrand: CoreHeapBrandState = null;
						for (const summary of summaries.values()) {
							aggregateFunctionVisits++;
							returnKind |= summary.returnKind;
							if (summary.returnKind !== 0)
								returnHeapBrand = joinCoreHeapBrands(
									returnHeapBrand,
									summary.returnHeapBrand,
								);
							if (returnKind === semantics.top && returnHeapBrand === undefined) break;
						}
						if (
							anyScriptAggregate?.returnKind === returnKind &&
							anyScriptAggregate.returnHeapBrand === returnHeapBrand
						)
							continue;
						anyScriptAggregate = Object.freeze({ returnKind, returnHeapBrand });
						for (const caller of wildcardReaders) {
							wildcardReverseCallerVisits++;
							if (enqueue(caller)) callerWakeups++;
						}
						continue;
					}
					const functionId = queue[cursor++]!;
					queued.delete(functionId);
					const next = evaluate(functionId);
					const summary = summaries.get(functionId)!;
					const values = valueAnalyses.get(functionId)!;
					const { returnKind, returnFulfillmentKind, returnHeapBrand, returnRecord } =
						next;
					const sites = targets.outgoing(functionId);
					if (
						returnKind !== summary.returnKind ||
						returnFulfillmentKind !== summary.returnFulfillmentKind ||
						returnHeapBrand !== summary.returnHeapBrand ||
						!sameCoreRecordValueKind(returnRecord, summary.returnRecord)
					) {
						summaries.set(functionId, {
							...summary,
							returnKind,
							returnFulfillmentKind,
							returnRecord,
							returnHeapBrand,
						});
						for (const caller of returnReaders.get(functionId) ?? []) {
							exactReverseCallerVisits++;
							if (enqueue(caller)) callerWakeups++;
						}
						aggregateDirty ||=
							component.hasAnyScriptAggregate &&
							(returnKind !== summary.returnKind ||
								returnHeapBrand !== summary.returnHeapBrand);
					}
					for (const site of sites) {
						for (const callee of site.targets.functions) {
							if (external.get(callee) !== false || owner.get(callee) !== sccIndex)
								continue;
							const prior = summaries.get(callee)!;
							const next = mergeArguments(
								this.#program.function(callee),
								site,
								values,
								prior,
							);
							if (next === prior) continue;
							summaries.set(callee, { ...prior, ...next });
							if (enqueue(callee)) calleeWakeups++;
						}
					}
				}
			} else {
				const affected = new Set<CoreFunctionId>();
				const slices = new Map<CoreFunctionId, CoreValueKindFlowSlice>();
				const getSlice = (id: CoreFunctionId): CoreValueKindFlowSlice => {
					let slice = slices.get(id);
					if (slice === undefined) slices.set(id, (slice = sliceOf(id)));
					return slice;
				};
				const evaluated = new Map<CoreFunctionId, CoreProgramFlowKindReturn>();
				const changedParameters = new Set<CoreFunctionId>();
				const staleValues = new Set<CoreFunctionId>();
				const refreshValues = new Set<CoreFunctionId>();
				const refresh = (id: CoreFunctionId): void => {
					staleValues.add(id);
					refreshValues.add(id);
				};
				const read = (id: CoreFunctionId): CoreProgramFlowKindReturn => {
					if (staleValues.delete(id)) evaluated.set(id, evaluate(id));
					return evaluated.get(id) ?? previous!.summaries.get(id)!;
				};
				const needsCurrentValues = (
					id: CoreFunctionId,
					inputs: CoreValueKindPortInputs,
				): boolean => {
					if (
						rebuilt.has(id) ||
						(inputs.parameters && changedParameters.has(id)) ||
						(inputs.aggregate && aggregateChanged)
					)
						return true;
					for (const callee of inputs.returns)
						if (changedReturns.has(callee)) return true;
					return false;
				};
				const setInputs = (
					id: CoreFunctionId,
					prior: CoreProgramFlowValueKindSummary,
					inputs: CoreProgramFlowKindInputs,
				): void => {
					summaries.set(id, {
						...prior,
						parameterKinds: inputs.parameterKinds,
						parameterFulfillmentKinds: inputs.parameterFulfillmentKinds,
						receiverKind: inputs.receiverKind,
					});
					if (sameInputs(previous!.summaries.get(id), inputs))
						changedParameters.delete(id);
					else changedParameters.add(id);
					staleValues.add(id);
				};
				const setReturn = (
					id: CoreFunctionId,
					prior: CoreProgramFlowValueKindSummary,
					result: CoreProgramFlowKindReturn,
				): void => {
					summaries.set(id, {
						...prior,
						returnKind: result.returnKind,
						returnFulfillmentKind: result.returnFulfillmentKind,
						returnHeapBrand: result.returnHeapBrand,
						returnRecord: result.returnRecord,
					});
					if (sameReturn(previous!.summaries.get(id), result)) changedReturns.delete(id);
					else changedReturns.add(id);
					for (const reader of returnReaders.get(id) ?? [])
						if (inComponent(reader)) staleValues.add(reader);
				};

				// An even port is a function's inputs and an odd port is its return.
				// The argument contribution of a caller is part of the callee's input transfer.
				const roots = new Set<number>();
				const directRoots = new Set<number>();
				const argumentRoots = new Map<CoreFunctionId, Set<CoreFunctionId>>();
				const seedPort = (port: number): void => {
					roots.add(port);
					directRoots.add(port);
				};
				const seedArguments = (callee: CoreFunctionId, caller: CoreFunctionId): void => {
					roots.add(callee * 2);
					let callers = argumentRoots.get(callee);
					if (callers === undefined) argumentRoots.set(callee, (callers = new Set()));
					callers.add(caller);
				};
				const seedReaders = (
					reader: CoreFunctionId,
					dependsOn: (input: CoreValueKindPortInputs) => boolean,
				): void => {
					const slice = getSlice(reader);
					if (dependsOn(slice.returnInputs)) seedPort(reader * 2 + 1);
					for (const [callee, inputs] of slice.argumentInputs)
						if (
							inComponent(callee) &&
							external.get(callee) === false &&
							dependsOn(inputs)
						)
							seedArguments(callee, reader);
				};
				for (const id of changedInputs) seedPort(id * 2);
				for (const id of component.functions) {
					if (rebuilt.has(id)) {
						refresh(id);
						if (!summaries.has(id)) {
							summaries.set(id, { ...boundaryInputs.get(id)!, ...bottomReturn });
							seedPort(id * 2);
						}
						if (
							removedArgumentInputs.has(id) ||
							sloppyReceivers.has(id) !== previous!.sloppyReceivers.has(id)
						)
							seedPort(id * 2);
						seedPort(id * 2 + 1);
						for (const callee of argumentTargets.get(id) ?? [])
							if (inComponent(callee)) seedArguments(callee, id);
					}
					const changed = staleReturns.get(id);
					if (changed !== undefined) {
						refresh(id);
						seedReaders(id, (inputs) =>
							changed.some((callee) => inputs.returns.has(callee)),
						);
					}
					if (aggregateChanged && wildcardReaders.has(id)) {
						refresh(id);
						seedReaders(id, (inputs) => inputs.aggregate);
					}
				}

				const visitInputPorts = (
					caller: CoreFunctionId,
					inputs: CoreValueKindPortInputs,
					visit: (port: number) => void,
				): void => {
					if (inputs.parameters) visit(caller * 2);
					for (const callee of inputs.returns)
						if (inComponent(callee)) visit(callee * 2 + 1);
				};
				const inputsOf = (port: number): ReadonlyArray<number> => {
					const id = (port >>> 1) as CoreFunctionId;
					const inputs = new Set<number>();
					const add = (input: number) => inputs.add(input);
					if ((port & 1) !== 0) visitInputPorts(id, getSlice(id).returnInputs, add);
					else {
						const callers = new Set<CoreFunctionId>();
						for (const { caller } of incoming.get(id) ?? []) {
							if (!inComponent(caller) || callers.has(caller)) continue;
							callers.add(caller);
							visitInputPorts(caller, getSlice(caller).argumentInputs.get(id)!, add);
						}
					}
					return [...inputs];
				};
				const currentArguments = (
					caller: CoreFunctionId,
					callee: CoreFunctionId,
				): Analysis => {
					if (!needsCurrentValues(caller, getSlice(caller).argumentInputs.get(callee)!))
						return previous!.valueAnalyses.get(caller)!;
					read(caller);
					return valueAnalyses.get(caller)!;
				};
				const currentReturn = (id: CoreFunctionId): CoreProgramFlowKindReturn =>
					needsCurrentValues(id, getSlice(id).returnInputs)
						? read(id)
						: previous!.summaries.get(id)!;
				const contributionChanged = (
					callee: CoreFunctionId,
					caller: CoreFunctionId,
					group: ReadonlySet<number>,
				): boolean => {
					const inputs = getSlice(caller).argumentInputs.get(callee)!;
					if (inputs.parameters && group.has(caller * 2)) return true;
					for (const source of inputs.returns) if (group.has(source * 2 + 1)) return true;
					if (!needsCurrentValues(caller, inputs)) return false;
					read(caller);
					const fn = this.#program.function(callee);
					const bottom = initialInputs(fn, 0);
					let before = bottom;
					let after = bottom;
					for (const site of previous!.targets.outgoing(caller))
						if (site.targets.functions.includes(callee))
							before = mergeArguments(
								fn,
								site,
								previous!.valueAnalyses.get(caller)!,
								before,
							);
					for (const site of targets.outgoing(caller))
						if (site.targets.functions.includes(callee))
							after = mergeArguments(fn, site, valueAnalyses.get(caller)!, after);
					return !sameInputs(before, after);
				};
				if (portVisits === undefined) {
					// Coarse components have disjoint ports and can share one set of marks.
					const capacity = this.#program.functionCapacity * 2;
					portVisits = {
						indices: new Uint32Array(capacity),
						lowlinks: new Uint32Array(capacity),
						open: new Uint8Array(capacity),
					};
				}
				settleCoreValueKindPortComponents(
					roots,
					inputsOf,
					portVisits,
					(ports, cyclic) => {
						if (!ports.some((port) => roots.has(port))) return;
						if (cyclic) {
							const group = new Set(ports);
							if (!ports.some((port) => directRoots.has(port))) {
								// A caller outside the feedback group can give it the same argument
								// after an edit. Check that contribution before resetting the group.
								let changed = false;
								for (const port of ports) {
									if ((port & 1) !== 0) continue;
									const callee = (port >>> 1) as CoreFunctionId;
									for (const caller of argumentRoots.get(callee) ?? []) {
										if (!contributionChanged(callee, caller, group)) continue;
										changed = true;
										break;
									}
									if (changed) break;
								}
								if (!changed) return;
							}
							// A feedback group can preserve an old fact after its last outside
							// source is removed. Restart it from bottom to retract such facts.
							for (const port of ports) {
								const id = (port >>> 1) as CoreFunctionId;
								const prior = summaries.get(id)!;
								if ((port & 1) === 0) {
									const boundary = boundaryInputs.get(id)!;
									if (!sameInputs(prior, boundary)) setInputs(id, prior, boundary);
								} else if (!sameReturn(prior, bottomReturn))
									setReturn(id, prior, bottomReturn);
							}

							const returns = new Set<CoreFunctionId>();
							const argumentsByCaller = new Map<
								CoreFunctionId,
								Array<{
									callee: CoreFunctionId;
									site: Site;
									inputs: CoreValueKindPortInputs;
								}>
							>();
							const consumers = new Map<number, Set<CoreFunctionId>>();
							const connect = (
								caller: CoreFunctionId,
								inputs: CoreValueKindPortInputs,
							): boolean => {
								let cyclicInput = false;
								visitInputPorts(caller, inputs, (port) => {
									if (!group.has(port)) return;
									cyclicInput = true;
									let readers = consumers.get(port);
									if (readers === undefined) consumers.set(port, (readers = new Set()));
									readers.add(caller);
								});
								return cyclicInput;
							};
							for (const port of ports) {
								const id = (port >>> 1) as CoreFunctionId;
								if ((port & 1) !== 0) {
									returns.add(id);
									connect(id, getSlice(id).returnInputs);
									continue;
								}
								const fn = this.#program.function(id);
								const prior = summaries.get(id)!;
								let inputs: CoreProgramFlowKindInputs = prior;
								for (const { caller, site } of incoming.get(id) ?? []) {
									if (!inComponent(caller)) continue;
									const slice = getSlice(caller).argumentInputs.get(id)!;
									if (connect(caller, slice)) {
										let rows = argumentsByCaller.get(caller);
										if (rows === undefined) argumentsByCaller.set(caller, (rows = []));
										rows.push({ callee: id, site, inputs: slice });
									} else
										inputs = mergeArguments(
											fn,
											site,
											currentArguments(caller, id),
											inputs,
										);
								}
								if (inputs !== prior) setInputs(id, prior, inputs);
							}
							// Evaluate a caller once per turn, then distribute that snapshot's return
							// and arguments to the ports in this feedback group.
							const queued = new Set([...returns, ...argumentsByCaller.keys()]);
							const queue = [...queued].sort((a, b) => a - b);
							const wake = (port: number): number => {
								let woken = 0;
								for (const caller of consumers.get(port) ?? []) {
									if (queued.has(caller)) continue;
									queued.add(caller);
									queue.push(caller);
									woken++;
								}
								return woken;
							};
							for (let cursor = 0; cursor < queue.length; cursor++) {
								const id = queue[cursor]!;
								queued.delete(id);
								const outgoing = argumentsByCaller.get(id);
								let values = previous!.valueAnalyses.get(id);
								if (outgoing?.some(({ inputs }) => needsCurrentValues(id, inputs))) {
									read(id);
									values = valueAnalyses.get(id);
								}
								if (returns.has(id)) {
									const prior = summaries.get(id)!;
									const result = currentReturn(id);
									if (!sameReturn(prior, result)) {
										setReturn(id, prior, result);
										callerWakeups += wake(id * 2 + 1);
									}
								}
								for (const { callee, site } of outgoing ?? []) {
									const prior = summaries.get(callee)!;
									const inputs = mergeArguments(
										this.#program.function(callee),
										site,
										values!,
										prior,
									);
									if (inputs === prior) continue;
									setInputs(callee, prior, inputs);
									calleeWakeups += wake(callee * 2);
								}
							}
						} else {
							const port = ports[0]!;
							const id = (port >>> 1) as CoreFunctionId;
							const prior = summaries.get(id)!;
							if ((port & 1) !== 0) {
								const result = currentReturn(id);
								if (!sameReturn(prior, result)) setReturn(id, prior, result);
							} else {
								const fn = this.#program.function(id);
								let inputs = boundaryInputs.get(id)!;
								for (const { caller, site } of incoming.get(id) ?? [])
									if (inComponent(caller))
										inputs = mergeArguments(
											fn,
											site,
											currentArguments(caller, id),
											inputs,
										);
								if (!sameInputs(prior, inputs)) setInputs(id, prior, inputs);
							}
						}
						for (const port of ports) {
							const id = (port >>> 1) as CoreFunctionId;
							affected.add(id);
							if ((port & 1) === 0) {
								if (changedParameters.has(id)) {
									refreshValues.add(id);
									seedReaders(id, (inputs) => inputs.parameters);
								}
							} else if (changedReturns.has(id)) {
								for (const reader of returnReaders.get(id) ?? []) {
									if (!inComponent(reader)) continue;
									exactReverseCallerVisits++;
									refreshValues.add(reader);
									seedReaders(reader, (inputs) => inputs.returns.has(id));
								}
							}
						}
					},
				);
				for (const id of evaluated.keys()) refreshValues.add(id);
				for (const id of refreshValues) {
					read(id);
					if (!affected.has(id)) refreshedReaders++;
				}
				affectedFunctions += affected.size;
				members = affected;
				argumentReaders = evaluated.keys();
			}
			for (const functionId of members) {
				const next = summaries.get(functionId)!;
				const prior = previous?.summaries.get(functionId);
				const returnChanged = !sameReturn(prior, next);
				if (returnChanged || !sameInputs(prior, next)) {
					changedFunctions.add(functionId);
					Object.freeze(next.parameterKinds);
					Object.freeze(next.parameterFulfillmentKinds);
					Object.freeze(next);
				} else summaries.set(functionId, prior!);
				if (returnChanged) {
					if (previous !== undefined) changedReturns.add(functionId);
					for (const caller of returnReaders.get(functionId) ?? []) {
						if (owner.get(caller) === sccIndex) continue;
						exactReverseCallerVisits++;
						let changed = staleReturns.get(caller);
						if (changed === undefined) staleReturns.set(caller, (changed = []));
						changed.push(functionId);
						force(caller);
					}
					if (
						aggregateScc !== undefined &&
						aggregateScc !== sccIndex &&
						(prior?.returnKind !== next.returnKind ||
							prior.returnHeapBrand !== next.returnHeapBrand)
					) {
						forced[aggregateScc] = 1;
					}
				}
			}
			for (const functionId of argumentReaders) {
				if (
					!rebuilt.has(functionId) &&
					previous?.valueAnalyses.get(functionId) === valueAnalyses.get(functionId)
				)
					continue;
				for (const callee of argumentTargets.get(functionId) ?? [])
					if (!inComponent(callee)) checkInputs(callee);
			}
			if (
				component.hasAnyScriptAggregate &&
				(priorAggregate?.returnKind !== anyScriptAggregate?.returnKind ||
					priorAggregate?.returnHeapBrand !== anyScriptAggregate?.returnHeapBrand)
			) {
				aggregateChanged = true;
				for (const caller of wildcardReaders) {
					if (owner.get(caller) !== sccIndex) force(caller);
				}
			}
		}
		const statistics = Object.freeze({
			functions: functionIds.length,
			functionsEvaluated,
			evaluationsReused,
			functionsReused: functionIds.length - affectedFunctions - refreshedReaders,
			affectedFunctions,
			callerWakeups,
			calleeWakeups,
			aggregateRecomputations,
			exactReverseCallerVisits,
			wildcardReverseCallerVisits,
			aggregateFunctionVisits,
		});
		return Object.freeze({
			sourceClosed: targets.sourceClosed,
			targets,
			dataEpoch,
			hostMembersStable,
			hostCallbackReceivers,
			hostCallContract(fn: CoreFunctionStore, instruction: CoreInstructionId) {
				return (
					(hostMembersStable ? memberContract(fn)(instruction) : undefined) ??
					nativeCallContract(fn, instruction)
				);
			},
			hostCompletion(fn: CoreFunctionStore, instruction: CoreInstructionId) {
				return (
					(hostMembersStable ? memberReader(fn)(instruction) : undefined) ??
					nativeCompletion(fn, instruction)
				);
			},
			external,
			sloppyReceivers,
			boundaryInputs,
			valueAnalyses,
			recordAlternatives,
			summaries,
			anyScriptAggregate,
			anyScriptAggregateFixed: fixedAggregate,
			flowSlices,
			changedFunctions,
			statistics,
			values(functionId: CoreFunctionId) {
				const result = this.valueAnalyses.get(functionId);
				if (result === undefined)
					throw new Error(`No value-kind analysis for ${functionId}`);
				return result;
			},
			summary(functionId: CoreFunctionId) {
				const result = this.summaries.get(functionId);
				if (result === undefined)
					throw new Error(`No value-kind summary for ${functionId}`);
				return result;
			},
		});
	}

	solveReachability<Targets extends CoreProgramFlowTargetIndex>(
		targets: Targets,
		context: CoreCompilationContext,
		previous?: CoreProgramFlowReachabilityState<Targets>,
		dirtyFunctions?: ReadonlyArray<CoreFunctionId>,
	): CoreProgramFlowReachabilityState<Targets> {
		const functions = targets.graph.functions;
		const functionMembership = new Uint8Array(this.#program.functionCapacity);
		for (const functionId of functions) functionMembership[functionId] = 1;
		const bodyVersions = new Map(previous?.bodyVersions ?? []);
		const cfgVersions = new Map(previous?.cfgVersions ?? []);
		const structuralMasks = new Map(previous?.structuralMasks ?? []);
		const structural = new Map(previous?.structural ?? []);
		const structuralCallers = new Map(previous?.structuralCallers ?? []);
		const structurallyChanged: Array<CoreFunctionId> = [];
		const dataChanged =
			previous?.programDataVersion !== this.#program.programVersion("data");
		const dirtyMembership = new Uint8Array(this.#program.functionCapacity);
		if (previous === undefined || dataChanged) {
			for (const functionId of functions) dirtyMembership[functionId] = 1;
		} else {
			for (const functionId of dirtyFunctions ?? functions) {
				if (functionMembership[functionId] !== 0) dirtyMembership[functionId] = 1;
			}
			for (const functionId of functions) {
				if (!structuralMasks.has(functionId)) dirtyMembership[functionId] = 1;
			}
		}
		let functionsIndexed = 0;
		let structuralIndexEdges = 0;
		for (const functionId of functions) {
			if (dirtyMembership[functionId] === 0) continue;
			const fn = this.#program.function(functionId);
			const bodyVersion = fn.version("body") + 1;
			const cfgVersion = fn.version("cfg") + 1;
			if (
				!dataChanged &&
				bodyVersions.get(functionId) === bodyVersion &&
				cfgVersions.get(functionId) === cfgVersion
			)
				continue;
			const priorMasks = structuralMasks.get(functionId);
			const nextMasks = structuralReachabilityMasks(this.local(functionId));
			if (!sameNumericRows(priorMasks, nextMasks)) {
				for (const target of priorMasks?.keys() ?? []) {
					const callers = new Map(structuralCallers.get(target) ?? []);
					callers.delete(functionId);
					if (callers.size === 0) structuralCallers.delete(target);
					else structuralCallers.set(target, callers);
				}
				for (const [target, reasons] of nextMasks) {
					const callers = new Map(structuralCallers.get(target) ?? []);
					callers.set(functionId, reasons);
					structuralCallers.set(target, callers);
				}
				structuralMasks.set(functionId, nextMasks);
				structural.set(
					functionId,
					publicStructuralReachabilityEdges(nextMasks, structural.get(functionId)),
				);
				structurallyChanged.push(functionId);
			}
			bodyVersions.set(functionId, bodyVersion);
			cfgVersions.set(functionId, cfgVersion);
			functionsIndexed++;
			for (const reasons of nextMasks.values()) {
				if ((reasons & REACHABILITY_RUNTIME_IDENTITY) !== 0) structuralIndexEdges++;
				if ((reasons & REACHABILITY_INLINE_SOURCE) !== 0) structuralIndexEdges++;
			}
		}
		for (const functionId of previous?.structuralMasks.keys() ?? []) {
			if (functionMembership[functionId] !== 0) continue;
			for (const target of structuralMasks.get(functionId)?.keys() ?? []) {
				const callers = new Map(structuralCallers.get(target) ?? []);
				callers.delete(functionId);
				if (callers.size === 0) structuralCallers.delete(target);
				else structuralCallers.set(target, callers);
			}
			structuralMasks.delete(functionId);
			structural.delete(functionId);
			bodyVersions.delete(functionId);
			cfgVersions.delete(functionId);
		}

		const rootState = coreProgramFlowReachabilityRoots(this.#program, targets, context);
		const roots = new Map(
			[...rootState.masks].map(([functionId, reasons]) => [
				functionId,
				reachabilityReasonSet(reasons, previous?.roots.get(functionId)),
			]),
		);
		const affected = new Uint8Array(this.#program.functionCapacity);
		const closureQueue: Array<CoreFunctionId> = [];
		const markAffected = (functionId: CoreFunctionId): void => {
			if (functionMembership[functionId] === 0 || affected[functionId] !== 0) return;
			affected[functionId] = 1;
			closureQueue.push(functionId);
		};
		if (previous === undefined) {
			for (const functionId of functions) affected[functionId] = 1;
		} else {
			const previousFunctionMembership = new Uint8Array(this.#program.functionCapacity);
			for (const functionId of previous.targets.graph.functions) {
				previousFunctionMembership[functionId] = 1;
			}
			const previousAggregateReached = previous.targets.graph.wildcardCallers.some(
				(functionId) => previous.executable.has(functionId),
			);
			for (const functionId of functions) {
				if (
					(previous.rootMasks.get(functionId) ?? 0) !==
					(rootState.masks.get(functionId) ?? 0)
				) {
					markAffected(functionId);
				}
				if (previousAggregateReached && previousFunctionMembership[functionId] === 0) {
					markAffected(functionId);
				}
			}
			for (const functionId of targets.changedEdgeCallers) {
				if (previous.executable.has(functionId) || rootState.masks.has(functionId)) {
					markAffected(functionId);
				}
			}
			for (const functionId of structurallyChanged) {
				if (previous.executable.has(functionId) || rootState.masks.has(functionId)) {
					markAffected(functionId);
				}
			}
			for (const functionId of previous.executable) {
				if (functionMembership[functionId] !== 0) continue;
				for (const callee of previous.targets.graph.exactOutgoing(functionId)) {
					markAffected(callee);
				}
				for (const target of previous.structuralMasks.get(functionId)?.keys() ?? []) {
					markAffected(target);
				}
			}
			let previousWildcardExpanded = false;
			const previousGraph = previous.targets.graph;
			for (let cursor = 0; cursor < closureQueue.length; cursor++) {
				const functionId = closureQueue[cursor]!;
				for (const callee of targets.graph.exactOutgoing(functionId)) {
					markAffected(callee);
				}
				if (targets.graph.isWildcardCaller(functionId)) {
					for (const callee of targets.graph.functions) markAffected(callee);
					break;
				}
				if (previousGraph !== targets.graph) {
					for (const callee of previousGraph.exactOutgoing(functionId)) {
						markAffected(callee);
					}
					if (!previousWildcardExpanded && previousGraph.isWildcardCaller(functionId)) {
						previousWildcardExpanded = true;
						for (const callee of previousGraph.functions) markAffected(callee);
					}
				}
				for (const rows of [
					structuralMasks.get(functionId),
					previous.structuralMasks.get(functionId),
				]) {
					for (const target of rows?.keys() ?? []) markAffected(target);
				}
			}
		}

		const executableMarks = new Uint8Array(this.#program.functionCapacity);
		const reasonMasks = new Uint16Array(this.#program.functionCapacity);
		if (previous !== undefined) {
			for (const functionId of previous.executable) {
				if (functionMembership[functionId] === 0 || affected[functionId] !== 0) continue;
				executableMarks[functionId] = 1;
				reasonMasks[functionId] = reachabilityReasonMask(
					previous.reasons.get(functionId),
				);
			}
		}
		// Executability is a closure and each reason mask joins the edges of every executable
		// caller, so the result is independent of visiting order and needs no SCC schedule.
		const seeds: Array<CoreFunctionId> = [];
		const seed = (functionId: CoreFunctionId, reasons: number): void => {
			if (affected[functionId] === 0 || reasons === 0) return;
			reasonMasks[functionId] = reasonMasks[functionId]! | reasons;
			if (executableMarks[functionId] !== 0) return;
			executableMarks[functionId] = 1;
			seeds.push(functionId);
		};
		let outsideWildcardReached = false;
		for (const caller of targets.graph.wildcardCallers) {
			if (affected[caller] === 0 && executableMarks[caller] !== 0) {
				outsideWildcardReached = true;
				break;
			}
		}
		for (const functionId of functions) {
			if (affected[functionId] === 0) continue;
			let reasons = rootState.masks.get(functionId) ?? 0;
			for (const caller of targets.graph.exactCallers(functionId)) {
				if (affected[caller] === 0 && executableMarks[caller] !== 0) {
					reasons |= REACHABILITY_FINITE_CALL;
				}
			}
			for (const [caller, edgeReasons] of structuralCallers.get(functionId) ?? []) {
				if (affected[caller] === 0 && executableMarks[caller] !== 0) {
					reasons |= edgeReasons;
				}
			}
			if (outsideWildcardReached) reasons |= REACHABILITY_ANY_SCRIPT;
			seed(functionId, reasons);
		}

		let aggregateReached = outsideWildcardReached;
		let functionsScanned = 0;
		let exactCallEdgesFollowed = 0;
		let wildcardCallerVisits = 0;
		let aggregateDependencyVisits = 0;
		let structuralEdgesFollowed = 0;
		this.solveFunctions(seeds, (functionId, enqueue) => {
			const enter = (callee: CoreFunctionId, reasons: number): void => {
				if (affected[callee] === 0) return;
				reasonMasks[callee] = reasonMasks[callee]! | reasons;
				if (executableMarks[callee] !== 0) return;
				executableMarks[callee] = 1;
				enqueue(callee);
			};
			functionsScanned++;
			for (const callee of targets.graph.exactOutgoing(functionId)) {
				exactCallEdgesFollowed++;
				enter(callee, REACHABILITY_FINITE_CALL);
			}
			if (targets.graph.isWildcardCaller(functionId)) {
				wildcardCallerVisits++;
				if (!aggregateReached) {
					aggregateReached = true;
					for (const callee of functions) {
						aggregateDependencyVisits++;
						enter(callee, REACHABILITY_ANY_SCRIPT);
					}
				}
			}
			for (const [target, edgeReasons] of structuralMasks.get(functionId) ?? []) {
				structuralEdgesFollowed +=
					((edgeReasons & REACHABILITY_RUNTIME_IDENTITY) !== 0 ? 1 : 0) +
					((edgeReasons & REACHABILITY_INLINE_SOURCE) !== 0 ? 1 : 0);
				enter(target, edgeReasons);
			}
		});

		const reasons = new Map<
			CoreFunctionId,
			ReadonlySet<CoreProgramFlowReachabilityReason>
		>();
		let resultSetUpdates = 0;
		for (const functionId of functions) {
			const reached = executableMarks[functionId] !== 0;
			if ((previous?.executable.has(functionId) ?? false) !== reached) resultSetUpdates++;
			if (!reached) continue;
			reasons.set(
				functionId,
				reachabilityReasonSet(
					reasonMasks[functionId]!,
					previous?.reasons.get(functionId),
				),
			);
		}
		for (const functionId of previous?.executable ?? []) {
			if (functionMembership[functionId] === 0) resultSetUpdates++;
		}
		// No membership change means the previous set holds exactly the reached functions.
		const stableExecutable = previous !== undefined && resultSetUpdates === 0;
		const executable = stableExecutable
			? previous.executable
			: new Set(functions.filter((functionId) => executableMarks[functionId] !== 0));
		const previousFunctions = previous?.targets.graph.functions;
		const dead =
			stableExecutable &&
			previousFunctions!.length === functions.length &&
			previousFunctions!.every((functionId, index) => functionId === functions[index])
				? previous.dead
				: deadFunctions(functions, executable, previous?.dead);
		const liveFunctions = stableExecutable
			? previous.liveFunctions
			: Object.freeze([...executable].sort((left, right) => left - right));
		return Object.freeze({
			executable,
			retained: executable,
			dead,
			liveFunctions,
			reasons,
			sourceClosed: targets.sourceClosed,
			bodyVersions,
			cfgVersions,
			programDataVersion: this.#program.programVersion("data"),
			structural,
			structuralMasks,
			structuralCallers,
			roots,
			rootMasks: rootState.masks,
			targets,
			statistics: Object.freeze({
				functions: functions.length,
				functionsIndexed,
				structuralIndexEdges,
				hostInstallSlotsRead: rootState.hostInstallSlotsRead,
				functionsScanned,
				exactCallEdgesFollowed,
				wildcardCallerVisits,
				aggregateDependencyVisits,
				structuralEdgesFollowed,
				resultSetUpdates,
				deadFunctions: dead.size,
			}),
		});
	}
}
