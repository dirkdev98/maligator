import {
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_TOP,
} from "../shared/compiler-value-kinds.ts";
import type { CoreAnalysisManager } from "./core-analysis-manager.ts";
import { CORE_BUILTIN_CALLBACK_EFFECT_FACT } from "./core-builtin-effects.ts";
import { analyzeCoreConditionalValueKinds } from "./core-conditional-value-kinds.ts";
import type { CoreConditionalValueKinds } from "./core-conditional-value-kinds.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { coreCanonicalValueRoots } from "./core-ir-control-flow.ts";
import { analyzeCoreLoopInductions } from "./core-ir-loops.ts";
import type { CoreLoopInductionAnalysis } from "./core-ir-loops.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import type { CoreDirectEntryPlan, CorePlanRepresentation } from "./core-ir-regions.ts";
import type {
	CoreCapturedCellKinds,
	CoreValueKindAnalysis,
	CoreValueKindInputs,
} from "./core-ir-value-kinds.ts";
import {
	analyzeCoreValueKinds,
	CORE_CAPTURED_CELL_KIND_ANALYSIS,
} from "./core-ir-value-kinds.ts";
import { coreInstructionId } from "./core-ir.ts";
import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import { analyzeCoreNativeEntryControlFlow } from "./core-native-entry-reachability.ts";
import type { CoreNativeEntryControlFlow } from "./core-native-entry-reachability.ts";
import { coreInstructionFacts } from "./core-native-instruction-facts.ts";
import type { CoreInstructionRangeQuery } from "./core-native-instruction-facts.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_TERMINATOR_CODES } from "./core-store.ts";
import { coreFunctionVersionsAreCurrent } from "./core-store.ts";
import type {
	CoreFunctionStore,
	CoreFunctionVersions,
	CoreProgram,
} from "./core-store.ts";

const representationProofs = new WeakMap<
	ReadonlyArray<CorePlanRepresentation>,
	{
		readonly fn: CoreFunctionStore;
		readonly program: CoreProgram;
		readonly programFlowRevision: number | undefined;
		readonly capturedKindVersions: { functions: number; body: number } | undefined;
		readonly versions: CoreFunctionVersions;
		readonly resultRepresentation: CorePlanRepresentation;
		readonly controlFlow: CoreNativeEntryControlFlow | undefined;
		readonly parameters: ReadonlyArray<CorePlanRepresentation>;
		readonly arguments: ReadonlyArray<CorePlanRepresentation> | undefined;
		readonly instructionFacts: CoreDirectEntryPlan["instructionFacts"];
		readonly constants: CoreDirectEntryPlan["constantBooleans"];
		readonly calls: CoreDirectEntryPlan["callSites"];
		readonly callOverrides: CoreDirectEntryPlan["callOverrides"];
		readonly fields: CoreDirectEntryPlan["fieldParameters"];
		readonly resultFields: CoreDirectEntryPlan["resultFields"];
		readonly recordParameters: CoreDirectEntryPlan["recordParameters"];
	}
>();

/** Number arguments and returns share one ABI even when an entry keeps local integers unboxed. */
export function coreNativeEntryAbiRepresentation(representation: CorePlanRepresentation) {
	return representation === "i32" ? "f64" : representation;
}

export function analyzeCoreNativeEntry(
	program: CoreProgram,
	cfg: CoreControlFlow,
	parameters: ReadonlyArray<CorePlanRepresentation>,
	arguments_: ReadonlyArray<CorePlanRepresentation> | undefined,
	callSites: CoreDirectEntryPlan["callSites"],
	fields?: CoreDirectEntryPlan["fieldParameters"],
	exactOperationResultMasks: ReadonlyMap<CoreInstructionId, number> = new Map(),
	callOverrides?: CoreDirectEntryPlan["callOverrides"],
	resultFields?: CoreDirectEntryPlan["resultFields"],
	recordParameters?: CoreDirectEntryPlan["recordParameters"],
	analyses?: CoreAnalysisManager,
): {
	readonly valueRepresentations: ReadonlyArray<CorePlanRepresentation>;
	readonly resultRepresentation: CorePlanRepresentation;
	readonly constantBooleans?: CoreDirectEntryPlan["constantBooleans"];
	readonly instructionFacts?: CoreDirectEntryPlan["instructionFacts"];
} {
	const fn = program.function(cfg.function);
	const mask = (representation: CorePlanRepresentation | undefined) =>
		representation === "f64"
			? COMPILER_VALUE_KIND_NUMBER
			: representation === "boolean"
				? COMPILER_VALUE_KIND_BOOLEAN
				: representation === "string"
					? COMPILER_VALUE_KIND_STRING
					: COMPILER_VALUE_KIND_TOP;
	let capturedCells: CoreCapturedCellKinds | undefined;
	let usesCapturedKindProof = false;
	const provenCapturedCells = (instruction: CoreInstructionId) =>
		fn.instructionOpcode(instruction) === Op.loadCaptured &&
		analyses !== undefined &&
		program.editingFunctions.size === 0
			? (capturedCells ??= analyses.get(CORE_CAPTURED_CELL_KIND_ANALYSIS, {
					scope: "program",
				}))
			: undefined;
	const kindInputs: CoreValueKindInputs = {
		parameterMasks: parameters.map(mask),
		operationResultMask(instruction, result) {
			const exact = exactOperationResultMasks.get(instruction);
			if (exact !== undefined) return exact;
			const opcode = fn.instructionOpcode(instruction) | 0;
			const kind = provenCapturedCells(instruction)?.loadKind(fn, instruction);
			if (kind !== undefined) {
				usesCapturedKindProof = true;
				return kind;
			}
			if (fields !== undefined) {
				const field = fields.loads.find((load) => load.instruction === instruction);
				if (field !== undefined) return mask(fields.representations[field.field]);
				if (fields.numericCalls.includes(instruction)) return COMPILER_VALUE_KIND_NUMBER;
			}
			if (
				arguments_ === undefined ||
				result !== fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction))
			)
				return undefined;
			if (opcode === Op.loadArgument || opcode === Op.loadStaticArgument)
				return mask(arguments_[fn.instructionAttributes(instruction).index as number]);
			return undefined;
		},
		operationResultInt32(instruction) {
			if (provenCapturedCells(instruction)?.loadInt32(fn, instruction) !== true)
				return false;
			usesCapturedKindProof = true;
			return true;
		},
	};
	let kinds = analyzeCoreValueKinds(program, fn, cfg, kindInputs);
	const instructions = cfg.reversePostorder.flatMap((block) => [
		...fn.bodyInstructionIds(block),
		fn.blockTerminator(block),
	]);
	let ranges: CoreLoopInductionAnalysis | undefined;
	let controlFlow: CoreNativeEntryControlFlow | undefined;
	const range: CoreInstructionRangeQuery = (value, block) =>
		(ranges ??= analyzeCoreLoopInductions(
			program,
			fn,
			cfg,
			coreCanonicalValueRoots(fn, cfg, controlFlow?.edges),
			(value) => kinds.exactScalar(value),
			(value) => kinds.kindMask(value),
		)).range(value, block);
	let constants =
		arguments_ === undefined
			? []
			: coreFixedArityComparisons(fn, instructions, kinds, arguments_.length);
	const hasMerge = [...fn.blockIds()].some(
		(block) =>
			block !== fn.entry &&
			fn.kernel.blockParameterCount(block) > 0 &&
			(cfg.predecessors[block]?.length ?? 0) > 1,
	);
	const returnValues = [...fn.blockIds()].flatMap((block) => {
		const terminator = fn.blockTerminator(block);
		return fn.instructionCode(terminator) === CORE_TERMINATOR_CODES.return
			? [
					{
						block,
						value: fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)),
					},
				]
			: [];
	});
	const distinct = new Set(
		returnValues.map(({ value }) => kinds.scalarKind(value) ?? "boxed"),
	);
	controlFlow =
		hasMerge ||
		distinct.size > 1 ||
		instructions.some((instruction) => fn.instructionCode(instruction) === Op.call)
			? analyzeCoreNativeEntryControlFlow(program, fn, cfg, kinds, constants, range)
			: undefined;
	if (hasMerge && controlFlow !== undefined) {
		// Exhausting the monotone refinement budget leaves conservative facts.
		let previousSize = cfg.successors.reduce(
			(count, edges) => count + (edges?.length ?? 0),
			0,
		);
		const cost = Math.max(1, instructions.length + fn.valueCapacity);
		let remaining = Math.max(4096, instructions.length * 8);
		while (controlFlow.edges.size < previousSize && remaining >= cost) {
			remaining -= cost;
			previousSize = controlFlow.edges.size;
			kinds = analyzeCoreValueKinds(program, fn, cfg, {
				...kindInputs,
				controlEdges: controlFlow.edges,
			});
			ranges = undefined;
			constants =
				arguments_ === undefined
					? []
					: coreFixedArityComparisons(fn, instructions, kinds, arguments_.length);
			controlFlow = analyzeCoreNativeEntryControlFlow(
				program,
				fn,
				cfg,
				kinds,
				constants,
				range,
				controlFlow.edges,
			);
		}
	}
	let conditional: CoreConditionalValueKinds | undefined;
	const inputKinds: CoreConditionalValueKinds = {
		kindMask(value, block) {
			const mask = kinds.kindMask(value);
			if ((mask & (mask - 1)) === 0) return mask;
			return (conditional ??= analyzeCoreConditionalValueKinds(
				program,
				fn,
				cfg,
				(value) => kinds.kindMask(value),
			)).kindMask(value, block);
		},
	};
	let callbackEffectRevision: number | undefined;
	const inputs = Object.freeze(
		instructions.flatMap((instruction) => {
			const refinement = fn.instructionEffectRefinement(instruction);
			if (
				refinement !== undefined &&
				fn.fact(refinement.proof).kind === CORE_BUILTIN_CALLBACK_EFFECT_FACT
			)
				callbackEffectRevision = program.programFlowRevision;
			return [
				Object.freeze({
					instruction,
					...coreInstructionFacts(
						program,
						fn,
						instruction,
						kinds,
						inputKinds,
						true,
						range,
					),
				}),
			];
		}),
	);
	const instructionFacts = inputs.length === 0 ? undefined : inputs;
	const constantBooleans =
		constants.length === 0
			? undefined
			: Object.freeze(constants.map((constant) => Object.freeze(constant)));
	const valueRepresentations = Object.freeze(
		Array.from({ length: fn.valueCapacity }, (_, index): CorePlanRepresentation => {
			const value = index as CoreValueId;
			if (fn.kernel.valueLive(value) === 0) return "boxed";
			const scalar = kinds.exactScalar(value);
			if (scalar === "int32") return "i32";
			return scalar === "number" ? "f64" : (scalar ?? "boxed");
		}),
	);
	const liveReturns = returnValues.filter(
		({ block }) => controlFlow === undefined || controlFlow.blocks.has(block),
	);
	const returnRepresentation = (value: CoreValueId) =>
		coreNativeEntryAbiRepresentation(valueRepresentations[value]!);
	const resultRepresentation =
		liveReturns.length > 0 &&
		liveReturns.every(
			({ value }) =>
				returnRepresentation(value) === returnRepresentation(liveReturns[0]!.value),
		)
			? returnRepresentation(liveReturns[0]!.value)
			: "boxed";
	representationProofs.set(valueRepresentations, {
		fn,
		program,
		programFlowRevision: callbackEffectRevision,
		capturedKindVersions: usesCapturedKindProof
			? {
					functions: program.programVersion("functions"),
					body: program.functionVersion("body"),
				}
			: undefined,
		versions: fn.versions,
		resultRepresentation,
		controlFlow,
		parameters: [...parameters],
		arguments: arguments_ === undefined ? undefined : [...arguments_],
		constants: constantBooleans,
		instructionFacts,
		fields:
			fields === undefined
				? undefined
				: {
						sources: fields.sources.map((source) => ({ ...source })),
						representations: [...fields.representations],
						loads: fields.loads.map((load) => ({ ...load })),
						numericCalls: [...fields.numericCalls],
					},
		calls: callSites.map((site) => ({ ...site })),
		callOverrides: callOverrides?.map((site) => ({ ...site })),
		resultFields,
		recordParameters,
	});
	return {
		valueRepresentations,
		resultRepresentation,
		instructionFacts,
		...(constantBooleans === undefined ? {} : { constantBooleans }),
	};
}

export function coreNativeEntryControlFlow(
	fn: CoreFunctionStore,
	entry: CoreDirectEntryPlan,
): CoreNativeEntryControlFlow | undefined {
	return currentRepresentationProof(fn, entry)?.controlFlow;
}

function currentRepresentationProof(fn: CoreFunctionStore, entry: CoreDirectEntryPlan) {
	const proof =
		entry.valueRepresentations === undefined
			? undefined
			: representationProofs.get(entry.valueRepresentations);
	if (proof?.fn !== fn || !coreFunctionVersionsAreCurrent(fn, proof.versions)) return;
	const { program, programFlowRevision, capturedKindVersions } = proof;
	if (
		programFlowRevision !== undefined &&
		programFlowRevision !== program.programFlowRevision
	)
		return;
	// A sibling closure can write to the same cell without changing this function's versions.
	if (
		capturedKindVersions !== undefined &&
		(program.editingFunctions.size !== 0 ||
			capturedKindVersions.functions !== program.programVersion("functions") ||
			capturedKindVersions.body !== program.functionVersion("body"))
	)
		return;
	return proof;
}

// Compact only references to these same proven contracts; dead calls retain their semantic facts.
export function compactCoreNativeEntries(
	program: CoreProgram,
	entries: ReadonlyArray<CoreDirectEntryPlan>,
): ReadonlyArray<CoreDirectEntryPlan> {
	const ids = new Map<CoreDirectEntryPlan["function"], Map<number, number>>();
	for (const entry of entries) {
		if (!coreNativeEntryProofIsCurrent(program.function(entry.function), entry))
			throw new RangeError("Cannot reindex an unproven native entry");
		const siblings = ids.get(entry.function) ?? new Map<number, number>();
		if (siblings.has(entry.id)) throw new RangeError("Duplicate native entry ID");
		siblings.set(entry.id, siblings.size);
		ids.set(entry.function, siblings);
	}
	return entries.map((entry) => {
		const fn = program.function(entry.function);
		const reachable = coreNativeEntryControlFlow(fn, entry)?.blocks;
		const calls = entry.callOverrides
			?.filter(
				(call) =>
					reachable === undefined || reachable.has(fn.instructionBlock(call.instruction)),
			)
			.map((call) => {
				const entryId = ids.get(call.target)?.get(call.entryId);
				if (entryId === undefined) throw new RangeError("Dangling native entry override");
				return entryId === call.entryId ? call : Object.freeze({ ...call, entryId });
			});
		const id = ids.get(entry.function)!.get(entry.id)!;
		const changed =
			calls !== undefined &&
			(calls.length !== entry.callOverrides!.length ||
				calls.some((call, index) => call !== entry.callOverrides![index]));
		if (!changed) return id === entry.id ? entry : Object.freeze({ ...entry, id });
		const overrides = Object.freeze(calls);
		const previous = entry.valueRepresentations!;
		// A new array owns the rebound proof; other consumers may retain the old numbering.
		const values = Object.freeze([...previous]);
		representationProofs.set(values, {
			...representationProofs.get(previous)!,
			callOverrides: overrides.map((call) => ({ ...call })),
		});
		return Object.freeze({
			...entry,
			id,
			callOverrides: overrides,
			valueRepresentations: values,
		});
	});
}

export function coreNativeEntryProofIsCurrent(
	fn: CoreFunctionStore,
	entry: CoreDirectEntryPlan,
): boolean {
	if (entry.valueRepresentations === undefined)
		return (
			entry.argumentRepresentations === undefined &&
			entry.constantBooleans === undefined &&
			entry.fieldParameters === undefined &&
			entry.resultFields === undefined &&
			entry.recordParameters === undefined &&
			entry.instructionFacts === undefined &&
			entry.callOverrides === undefined
		);
	const proof = currentRepresentationProof(fn, entry);
	const same = <T>(
		left: ReadonlyArray<T> | undefined,
		right: ReadonlyArray<T> | undefined,
	) =>
		left === undefined
			? right === undefined
			: right !== undefined &&
				left.length === right.length &&
				left.every((value, i) => value === right[i]);
	return (
		proof !== undefined &&
		proof.resultRepresentation === entry.resultRepresentation &&
		same(proof.parameters, entry.parameterRepresentations) &&
		same(proof.arguments, entry.argumentRepresentations) &&
		proof.constants === entry.constantBooleans &&
		proof.resultFields === entry.resultFields &&
		proof.recordParameters === entry.recordParameters &&
		proof.instructionFacts === entry.instructionFacts &&
		(proof.callOverrides === undefined
			? entry.callOverrides === undefined
			: entry.callOverrides !== undefined &&
				proof.callOverrides.length === entry.callOverrides.length &&
				proof.callOverrides.every((site, index) => {
					const current = entry.callOverrides![index]!;
					return (
						site.instruction === current.instruction &&
						site.target === current.target &&
						site.entryId === current.entryId &&
						site.guarded === current.guarded
					);
				})) &&
		same(
			proof.fields?.sources.map((source) => source.key),
			entry.fieldParameters?.sources.map((source) => source.key),
		) &&
		same(
			proof.fields?.sources.map((source) => source.parameter),
			entry.fieldParameters?.sources.map((source) => source.parameter),
		) &&
		same(proof.fields?.representations, entry.fieldParameters?.representations) &&
		same(proof.fields?.numericCalls, entry.fieldParameters?.numericCalls) &&
		(proof.fields === undefined ||
			(entry.fieldParameters !== undefined &&
				proof.fields.loads.length === entry.fieldParameters.loads.length &&
				proof.fields.loads.every(
					(load, i) =>
						load.instruction === entry.fieldParameters!.loads[i]!.instruction &&
						load.field === entry.fieldParameters!.loads[i]!.field,
				))) &&
		proof.calls.length === entry.callSites.length &&
		proof.calls.every((site, i) => {
			const current = entry.callSites[i]!;
			return (
				site.caller === current.caller &&
				site.instruction === current.instruction &&
				(site.guarded === true) === (current.guarded === true) &&
				site.fieldObject === current.fieldObject &&
				site.fieldValueRepresentations === current.fieldValueRepresentations &&
				site.recordUses === current.recordUses &&
				site.recordObjects === current.recordObjects &&
				site.builtinCallbackOperation === current.builtinCallbackOperation &&
				site.builtinCallbackNumbers === current.builtinCallbackNumbers &&
				site.numericSortCallback === current.numericSortCallback &&
				site.numericSortCallbackViaCall === current.numericSortCallbackViaCall
			);
		})
	);
}

function coreFixedArityComparisons(
	fn: CoreFunctionStore,
	instructions: ReadonlyArray<CoreInstructionId>,
	kinds: CoreValueKindAnalysis,
	argumentCount: number,
): ReadonlyArray<{
	readonly instruction: CoreInstructionId;
	readonly value: boolean;
}> {
	const memo = new Map<CoreValueId, number | undefined>();
	const number = (value: CoreValueId, remaining = 32): number | undefined => {
		if (memo.has(value)) return memo.get(value);
		if (remaining === 0 || fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		memo.set(value, undefined);
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(instruction) | 0;
		const result =
			opcode === Op.loadArgumentCount
				? argumentCount
				: opcode === Op.createNumber || opcode === Op.createF64
					? fn.instructionAttributes(instruction).value
					: opcode === Op.move
						? number(
								fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction)),
								remaining - 1,
							)
						: undefined;
		const numeric = typeof result === "number" ? result : undefined;
		memo.set(value, numeric);
		return numeric;
	};
	const constants: Array<{ instruction: CoreInstructionId; value: boolean }> = [];
	for (const instruction of instructions) {
		if (fn.instructionCode(instruction) < 0) continue;
		if (fn.instructionOpcode(instruction) !== Op.binary) continue;
		const start = fn.kernel.instructionOperandStart(instruction);
		const left = fn.kernel.operandAt(start);
		const right = fn.kernel.operandAt(start + 1);
		const operator = fn.instructionAttributes(instruction).operator;
		if (
			(operator === "===" || operator === "!==") &&
			(kinds.kindMask(left) & kinds.kindMask(right)) === 0
		) {
			constants.push({ instruction, value: operator === "!==" });
			continue;
		}
		const a = number(left);
		const b = number(right);
		if (a === undefined || b === undefined) continue;
		const value =
			operator === ">"
				? a > b
				: operator === ">="
					? a >= b
					: operator === "<"
						? a < b
						: operator === "<="
							? a <= b
							: operator === "===" || operator === "=="
								? a === b
								: operator === "!==" || operator === "!="
									? a !== b
									: undefined;
		if (value !== undefined) constants.push({ instruction, value });
	}
	return constants;
}

export type CoreArgumentObservation =
	| {
			readonly kind: "count-and-static-elements";
			readonly readsCount: boolean;
			readonly indices: ReadonlyArray<number>;
			readonly restStarts: ReadonlyArray<number>;
	  }
	| { readonly kind: "general" };

export function coreArgumentObservation(fn: CoreFunctionStore): CoreArgumentObservation {
	if (fn.metadata.mappedArguments) return { kind: "general" };
	const snapshots = new Map<CoreValueId, number>();
	let prefixBudget = 64;
	for (const instruction of fn.bodyInstructionIds(fn.entry)) {
		if (prefixBudget-- === 0) break;
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (opcode !== Op.loadArgumentCount && opcode !== Op.loadArgument) {
			const effects = coreInstructionEffects(fn, instruction);
			if (
				effects.mayGc ||
				effects.mayThrow ||
				effects.maySuspend ||
				effects.callsUserCode ||
				effects.writes.length > 0
			)
				break;
		}
		if (opcode === Op.loadArgument)
			snapshots.set(
				fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
				fn.instructionAttributes(instruction).index as number,
			);
	}
	let readsCount = false;
	const indices = new Set<number>();
	const restStarts = new Set<number>();
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (
			opcode === Op.createArgumentsObject ||
			opcode === Op.callRestArguments ||
			opcode === Op.constructRestArguments ||
			opcode === Op.constructSuperForward ||
			opcode === Op.loadDynamicArgument
		)
			return { kind: "general" };
		if (opcode === Op.createRestArguments) {
			const startIndex = fn.instructionAttributes(instruction).startIndex;
			const result = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
			if (
				typeof startIndex !== "number" ||
				!Number.isSafeInteger(startIndex) ||
				startIndex < 0
			)
				return { kind: "general" };
			for (
				let use = fn.kernel.valueFirstUse(result);
				use >= 0;
				use = fn.kernel.useNext(use)
			) {
				if (fn.kernel.useLive(use) === 0) continue;
				const user = fn.kernel.useInstruction(use);
				if (fn.instructionCode(user) < 0) return { kind: "general" };
				const userOpcode = fn.instructionOpcode(user) | 0;
				if (fn.kernel.operandAt(fn.kernel.instructionOperandStart(user)) !== result)
					return { kind: "general" };
				if (userOpcode === Op.loadProperty) continue;
				if (userOpcode === Op.loadPropertyStatic) continue;
				return { kind: "general" };
			}
			restStarts.add(startIndex);
			continue;
		}
		if (opcode === Op.loadArgumentCount) readsCount = true;
		if (opcode === Op.loadArgument || opcode === Op.loadStaticArgument) {
			const index = fn.instructionAttributes(instruction).index;
			if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
				return { kind: "general" };
			const snapshot =
				opcode === Op.loadArgument
					? fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction))
					: fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
			// Heap-valued arguments must be copied to traced registers before any safepoint.
			if (snapshots.get(snapshot) !== index) return { kind: "general" };
			indices.add(index);
		}
	}
	return {
		kind: "count-and-static-elements",
		readsCount,
		indices: [...indices].sort((a, b) => a - b),
		restStarts: [...restStarts].sort((a, b) => a - b),
	};
}
