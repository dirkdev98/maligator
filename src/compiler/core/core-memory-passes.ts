import {
	compilerValueKindCanBeHeldWeakly,
	compilerValueKindCannotBeHeldWeakly,
} from "../shared/compiler-value-kinds.ts";
import { encodeInstructionEffects } from "../shared/instruction-facts.ts";
import {
	foldLiteralArrayLengths,
	lowerFixedPromiseAll,
	prepareFreshArrayValues,
} from "./core-array-initialization.ts";
import { CORE_CONDITIONAL_VALUE_KIND_ANALYSIS } from "./core-conditional-value-kinds.ts";
import type { CoreConditionalValueKinds } from "./core-conditional-value-kinds.ts";
import { scalarReplaceConstructReceivers } from "./core-construct-receiver-scalars.ts";
import { CoreEditor } from "./core-editor.ts";
import {
	removeInstructionAndOwnedProof,
	removeUnsharedProof,
} from "./core-effect-proof-edits.ts";
import {
	CORE_FUNCTION_HAS_ALLOCATIONS,
	CORE_FUNCTION_HAS_BRANCHES,
	CORE_FUNCTION_HAS_MEMORY_ACCESSES,
} from "./core-function-features.ts";
import { coreExactCollectionBrand } from "./core-heap-brands.ts";
import type { CoreExactCollectionBrand } from "./core-heap-brands.ts";
import {
	CORE_CONTAINED_FIXED_TYPED_ARRAY_KIND_ATTRIBUTE,
	CORE_CONTAINED_FIXED_TYPED_ARRAY_LENGTH_ATTRIBUTE,
	CORE_EXACT_COLLECTION_RECEIVER_ATTRIBUTE,
	CORE_EXACT_TYPED_ARRAY_KIND_ATTRIBUTE,
	CORE_KNOWN_OWN_SLOT_ATTRIBUTE,
} from "./core-internal-attributes.ts";
import {
	CORE_CONTROL_FLOW_BUNDLE_ANALYSIS,
	coreTerminatorInput,
	coreValueControlFlowUseMask,
} from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import {
	coreAttributeValuesEqual,
	coreInstructionInputsEqual,
	coreInstructionInputsHash,
} from "./core-ir-equality.ts";
import { CORE_LOOP_INDUCTION_ANALYSIS } from "./core-ir-loops.ts";
import type { CoreLoopInductionAnalysis } from "./core-ir-loops.ts";
import {
	CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS,
	CoreMemoryValueSources,
	coreMemoryAccesses,
	coreMemoryLocationIsExact,
} from "./core-ir-memory.ts";
import type { CoreMemoryVersions } from "./core-ir-memory.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import {
	CORE_LOCAL_FACT_BUNDLE_ANALYSIS,
	CORE_LOCAL_STACK_OBJECT_PROOFS_ANALYSIS,
	CORE_OWN_DATA_CELL_FACT,
} from "./core-ir-provenance.ts";
import type {
	CoreLocalFactBundle,
	CoreLocalFactIndex,
	CoreNamedAllocationLayout,
} from "./core-ir-provenance.ts";
import {
	CORE_EXACT_OWN_SLOT_ATTRIBUTE,
	CORE_LOCAL_SHAPE_PROVENANCE_ANALYSIS,
} from "./core-ir-shape-provenance.ts";
import {
	CORE_EXACT_COLLECTION_BUILTIN_EFFECT_FACT,
	coreCollectionReceiverBrandForOperation,
	coreExactCollectionBuiltinEffects,
} from "./core-ir-value-classes.ts";
import { CORE_LOCAL_VALUE_KIND_ANALYSIS } from "./core-ir-value-kinds.ts";
import type { CoreValueKindAnalysis } from "./core-ir-value-kinds.ts";
import type {
	CoreAttributeValue,
	CoreBlockId,
	CoreEdge,
	CoreInstructionEffects,
	CoreInstructionAttributes,
	CoreInstructionId,
	CoreRepresentation,
	CoreTerminatorPayload,
	CoreValueId,
} from "./core-ir.ts";
import { coreInstructionId } from "./core-ir.ts";
import { lowerKnownOperationResults } from "./core-known-operation-results.ts";
import { resolveKnownOperations } from "./core-known-operations.ts";
import { reuseLiteralConstants } from "./core-literal-constants.ts";
import { lowerLiteralObjectAssign } from "./core-literal-object-assign.ts";
import { eliminateUnusedBlockParameters } from "./core-local-passes.ts";
import { scalarizeMergedLiteralReads } from "./core-merged-literal-reads.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_O2_PASS_BUDGETS } from "./core-optimization-families.ts";
import type { CoreFunctionPass, CoreFunctionPassContext } from "./core-pass.ts";
import { reusePrimitiveCallResults } from "./core-primitive-call-reuse.ts";
import {
	eliminatePrimitiveWrappers,
	lowerPrimitiveOperations,
} from "./core-primitive-operations.ts";
import { coreModulePrivateNames } from "./core-private-names.ts";
import type { CoreModulePrivateNameIndex } from "./core-private-names.ts";
import { splitPrivateRecordArrays } from "./core-record-arrays.ts";
import {
	selectStaticPropertyReads,
	foldStaticBindingConstants,
	foldStaticFunctionNames,
	foldStaticReflections,
	foldStaticPropertyReads,
} from "./core-static-value-selection.ts";
import { CORE_STATIC_VALUE_ANALYSIS } from "./core-static-values.ts";
import { CORE_TERMINATOR_CODES } from "./core-store.ts";
import type { CoreChangeSet, CoreFunctionStore, CoreProgram } from "./core-store.ts";
import { coreContainedTypedArrayIndexInBounds } from "./core-typed-array-bounds.ts";
import { materializeVirtualState } from "./core-virtual-state.ts";

const CONTAINED_FRESH_ARRAY_OPERATIONS = new Set([
	"Array.prototype.push",
	"Array.prototype.pop",
]);

const PROVENANCE_BUDGET = CORE_O2_PASS_BUDGETS["provenance-escape-scalar-replacement"];
const MEMORY_BUDGET = CORE_O2_PASS_BUDGETS["memory-ssa-load-store"];

function exactAccessEffects(mode: "read" | "write"): CoreInstructionEffects {
	const effects: CoreInstructionEffects = {
		reads: Object.freeze(mode === "read" ? ["object-property"] : []),
		writes: Object.freeze(mode === "write" ? ["object-property"] : []),
		mayThrow: false,
		maySuspend: false,
		mayGc: false,
		callsUserCode: false,
	};
	return Object.freeze(effects);
}

function isLengthString(program: CoreProgram, index: number): boolean {
	const units = program.stringConstants[index];
	const length = [0x6c, 0x65, 0x6e, 0x67, 0x74, 0x68];
	return (
		units?.length === length.length &&
		units.every((unit, position) => unit === length[position])
	);
}

function instructionOperandAt(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	offset: number,
): CoreValueId | undefined {
	if (offset < 0 || offset >= fn.kernel.instructionOperandCount(instruction))
		return undefined;
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + offset);
}

function instructionResultAt(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	offset: number,
): CoreValueId | undefined {
	if (offset < 0 || offset >= fn.kernel.instructionResultCount(instruction))
		return undefined;
	return fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction) + offset);
}

function isReusableMemoryRead(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	const opcode = fn.instructionCode(instruction) | 0;
	if (opcode < 0) return false;
	// Private accessors lower to separate calls; a successful raw load proves its brand check.
	if (opcode === Op.loadPrivate) return true;
	if (
		!effectsPermitRemoval(fn, instruction) ||
		coreInstructionEffects(fn, instruction).reads.length === 0
	)
		return false;
	if (
		!fn.registry.byId(fn.instructionOpcode(instruction)).discardable &&
		opcode !== Op.loadProperty &&
		opcode !== Op.loadPropertyStatic &&
		opcode !== Op.loadPropertyStaticShapeCase
	)
		return false;
	return true;
}

function privateReadInputs(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	names: CoreModulePrivateNameIndex,
): ReadonlyArray<number> | undefined {
	if (
		fn.instructionOpcode(instruction) !== Op.loadPrivate &&
		!(
			fn.instructionOpcode(instruction) === Op.probeRead &&
			fn.instructionAttributes(instruction).readKind === "private"
		)
	)
		return undefined;
	const receiver = instructionOperandAt(fn, instruction, 0);
	const key = instructionOperandAt(fn, instruction, 1);
	if (receiver === undefined || key === undefined) return undefined;
	const slot = names.keySlot(fn, key);
	// Negative identities are disjoint from SSA values and exist only in the equality index.
	return slot === undefined ? undefined : [receiver, -(slot + 1)];
}

function memoryReadResultsMatch(
	fn: CoreFunctionStore,
	left: CoreInstructionId,
	right: CoreInstructionId,
): boolean {
	const count = fn.kernel.instructionResultCount(left);
	if (count !== fn.kernel.instructionResultCount(right)) return false;
	for (let index = 0; index < count; index++) {
		if (
			fn.valueRepresentation(instructionResultAt(fn, left, index)!) !==
			fn.valueRepresentation(instructionResultAt(fn, right, index)!)
		)
			return false;
	}
	return true;
}

class ExactMemoryReadGroups {
	readonly #fn: CoreFunctionStore;
	readonly #names: CoreModulePrivateNameIndex;
	readonly #groups: Array<CoreInstructionId | undefined> = [];
	readonly #distinct = new Map<
		number,
		Array<{
			readonly instruction: CoreInstructionId;
			readonly inputs: ReadonlyArray<number> | undefined;
		}>
	>();
	#scannedThrough = -1;

	constructor(fn: CoreFunctionStore, names: CoreModulePrivateNameIndex) {
		this.#fn = fn;
		this.#names = names;
	}

	hasRepeatedRead(): boolean {
		for (const instruction of this.#fn.instructionIds()) {
			const group = this.#classify(instruction);
			this.#scannedThrough = instruction;
			if (group !== undefined && group !== instruction) return true;
		}
		return false;
	}

	at(instruction: CoreInstructionId): CoreInstructionId | undefined {
		// Discovery visits a prefix in instruction-ID order. Execution classifies
		// the rest in control-flow order while checking each group's memory state.
		return instruction <= this.#scannedThrough
			? this.#groups[instruction]
			: this.#classify(instruction);
	}

	#classify(instruction: CoreInstructionId): CoreInstructionId | undefined {
		const fn = this.#fn;
		if (!isReusableMemoryRead(fn, instruction)) return undefined;
		if (instructionResultAt(fn, instruction, 0) === undefined) return undefined;
		const inputs = privateReadInputs(fn, instruction, this.#names);
		const hash = coreInstructionInputsHash(fn, instruction, inputs);
		let bucket = this.#distinct.get(hash);
		if (bucket === undefined) {
			bucket = [];
			this.#distinct.set(hash, bucket);
		}
		const prior = bucket.find(
			(read) =>
				memoryReadResultsMatch(fn, read.instruction, instruction) &&
				coreInstructionInputsEqual(
					fn,
					read.instruction,
					instruction,
					read.inputs,
					inputs,
				),
		);
		if (prior !== undefined) return (this.#groups[instruction] = prior.instruction);
		bucket.push({ instruction, inputs });
		return (this.#groups[instruction] = instruction);
	}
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

function materializeEdge(fn: CoreFunctionStore, edge: number): CoreEdge {
	const argumentStart = fn.kernel.terminatorEdgeArgumentStart(edge);
	const argumentCount = fn.kernel.terminatorEdgeArgumentCount(edge);
	const arguments_: Array<CoreValueId> = [];
	for (let index = 0; index < argumentCount; index++)
		arguments_.push(fn.kernel.operandAt(argumentStart + index));
	return { block: fn.kernel.terminatorEdgeBlock(edge), arguments: arguments_ };
}

function replaceTerminatorEdges(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	replace: (edge: CoreEdge) => CoreEdge,
): CoreTerminatorPayload {
	const kind = fn.instructionKind(instruction);
	const operandStart = fn.kernel.instructionOperandStart(instruction);
	const edgeStart = fn.kernel.terminatorEdgeStart(instruction);
	switch (kind) {
		case "jump":
			return { kind, edge: replace(materializeEdge(fn, edgeStart)) };
		case "branch":
			return {
				kind,
				condition: fn.kernel.operandAt(operandStart),
				consequent: replace(materializeEdge(fn, edgeStart)),
				alternate: replace(materializeEdge(fn, edgeStart + 1)),
			};
		case "guard": {
			const fact = fn.kernel.terminatorFact(instruction);
			if (fact === undefined) throw new Error(`Core guard ${instruction} has no fact`);
			return {
				kind,
				condition: fn.kernel.operandAt(operandStart),
				fact,
				success: replace(materializeEdge(fn, edgeStart)),
				fallback: replace(materializeEdge(fn, edgeStart + 1)),
			};
		}
		case "switch": {
			const edgeCount = fn.kernel.terminatorEdgeCount(instruction);
			const cases: Array<
				Extract<CoreTerminatorPayload, { kind: "switch" }>["cases"][number]
			> = [];
			for (let index = 0; index < edgeCount - 1; index++) {
				const value = fn.kernel.terminatorEdgeCaseValue(edgeStart + index);
				if (value === undefined)
					throw new Error(`Core switch ${instruction} has no case`);
				cases.push({ value, edge: replace(materializeEdge(fn, edgeStart + index)) });
			}
			return {
				kind,
				discriminant: fn.kernel.operandAt(operandStart),
				cases,
				default: replace(materializeEdge(fn, edgeStart + edgeCount - 1)),
			};
		}
		case "return":
		case "throw":
			return { kind, value: fn.kernel.operandAt(operandStart) };
		case "unreachable":
			return { kind };
		case "operation":
			throw new Error(`Core instruction ${instruction} is not a terminator`);
	}
}

function hasExactAllocationObservationOpportunity(fn: CoreFunctionStore): boolean {
	const mayResolveToAllocation = (value: CoreValueId): boolean => {
		const seen = new Set<CoreValueId>();
		let current = value;
		while (!seen.has(current)) {
			seen.add(current);
			if (fn.kernel.valueDefinitionKind(current) !== 1) return true;
			const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(current));
			if (fn.instructionCode(definition) < 0) return true;
			if (
				fn.registry.byId(fn.instructionOpcode(definition)).allocation !== undefined &&
				instructionResultAt(fn, definition, 0) === current
			)
				return true;
			if (fn.instructionOpcode(definition) !== Op.move) return false;
			const source = instructionOperandAt(fn, definition, 0);
			if (source === undefined) return true;
			current = source;
		}
		return true;
	};
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		const operator = fn.instructionAttributes(instruction).operator;
		if (opcode === Op.unary && (operator === "typeof" || operator === "!")) {
			const operand = instructionOperandAt(fn, instruction, 0);
			if (operand !== undefined && mayResolveToAllocation(operand)) return true;
		} else if (opcode === Op.binary && (operator === "===" || operator === "!==")) {
			const left = instructionOperandAt(fn, instruction, 0);
			const right = instructionOperandAt(fn, instruction, 1);
			if (
				left !== undefined &&
				right !== undefined &&
				mayResolveToAllocation(left) &&
				mayResolveToAllocation(right)
			)
				return true;
		}
	}
	return false;
}

function hasShapedObjectLoadOpportunity(fn: CoreFunctionStore): boolean {
	let hasShapedObject = false;
	let hasStaticLoad = false;
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (opcode === Op.createObjectShaped) hasShapedObject = true;
		else if (opcode === Op.loadPropertyStatic) hasStaticLoad = true;
		if (hasShapedObject && hasStaticLoad) return true;
	}
	return false;
}

function hasContainedFreshArrayBuiltinOpportunity(fn: CoreFunctionStore): boolean {
	for (const instruction of fn.instructionIds()) {
		if (
			fn.instructionCode(instruction) < 0 ||
			!["call", "callKnown"].includes(fn.instructionOpcodeName(instruction))
		)
			continue;
		const known = fn.instructionAttributes(instruction).knownBuiltinCall as unknown as
			| KnownBuiltinCall
			| undefined;
		const operation = known?.operation;
		if (
			known !== undefined &&
			typeof operation === "string" &&
			CONTAINED_FRESH_ARRAY_OPERATIONS.has(operation) &&
			(fn.instructionOpcode(instruction) === Op.callKnown ||
				knownBuiltinCallProves(known, operation)) &&
			compilerFactIsWorldInvariant(known.identity)
		)
			return true;
	}
	return false;
}

const CONTAINED_PROPERTY_ACCESS_OPCODES = new Set([
	"loadProperty",
	"loadPropertyStatic",
	"storeProperty",
	"storePropertyStatic",
	"defineProperty",
]);

function staticOwnSlotConsumer(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	return typeof fn.instructionAttributes(instruction).stringIndex === "number";
}

function unrefinedContainedPropertyConsumer(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	return fn.instructionEffectRefinement(instruction) === undefined;
}

function hasExactCollectionEffectConsumer(fn: CoreFunctionStore): boolean {
	for (const instruction of fn.instructionIds()) {
		if (
			fn.instructionCode(instruction) !== Op.callKnown ||
			fn.instructionAttributes(instruction).construct ||
			fn.instructionAttributes(instruction).argumentMode !== undefined
		)
			continue;
		const refinement = fn.instructionEffectRefinement(instruction);
		if (
			refinement !== undefined &&
			fn.fact(refinement.proof).kind !== CORE_EXACT_COLLECTION_BUILTIN_EFFECT_FACT
		)
			continue;
		const operation = fn.instructionAttributes(instruction).operation;
		if (
			typeof operation === "string" &&
			coreCollectionReceiverBrandForOperation(operation) !== undefined
		)
			return true;
	}
	return false;
}

function hasUnrefinedTypedArrayAccess(
	program: CoreProgram,
	fn: CoreFunctionStore,
): boolean {
	for (const instruction of fn.instructionIds()) {
		if (
			fn.instructionCode(instruction) >= 0 &&
			(fn.instructionOpcode(instruction) === Op.loadProperty ||
				fn.instructionOpcode(instruction) === Op.storeProperty) &&
			(fn.instructionAttributes(instruction)[CORE_EXACT_TYPED_ARRAY_KIND_ATTRIBUTE] ===
				undefined ||
				(fn.instructionAttributes(instruction)[
					CORE_CONTAINED_FIXED_TYPED_ARRAY_KIND_ATTRIBUTE
				] !== undefined &&
					fn.instructionAttributes(instruction).containedFixedTypedArrayInBounds !==
						true))
		)
			return true;
		if (
			fn.instructionCode(instruction) === Op.loadPropertyStatic &&
			typeof fn.instructionAttributes(instruction).stringIndex === "number" &&
			isLengthString(
				program,
				fn.instructionAttributes(instruction).stringIndex as number,
			) &&
			fn.instructionAttributes(instruction)[
				CORE_CONTAINED_FIXED_TYPED_ARRAY_LENGTH_ATTRIBUTE
			] === undefined
		)
			return true;
	}
	return false;
}

function hasStackCellRepresentationConsumer(fn: CoreFunctionStore): boolean {
	let shapedAllocation = false;
	let scalarCell = false;
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (opcode === Op.createObjectShaped) shapedAllocation = true;
		if (opcode === Op.storePropertyStatic) {
			const value = instructionOperandAt(fn, instruction, 1);
			if (value !== undefined && fn.valueRepresentation(value) === "boxed") {
				scalarCell = true;
			}
		} else if (opcode === Op.loadPropertyStatic) {
			const result = instructionResultAt(fn, instruction, 0);
			if (result !== undefined && fn.valueRepresentation(result) === "boxed") {
				scalarCell = true;
			}
		}
		if (shapedAllocation && scalarCell) return true;
	}
	return false;
}

function hasAggregateScalarReplacementConsumer(fn: CoreFunctionStore): boolean {
	let allocation = false;
	let propertyConsumer = false;
	let sources: CoreMemoryValueSources | undefined;
	for (const instruction of fn.instructionIds()) {
		if (fn.instructionCode(instruction) < 0) continue;
		const descriptor = fn.registry.byId(fn.instructionOpcode(instruction));
		if (descriptor.allocation !== undefined) {
			allocation = true;
			const result = instructionResultAt(fn, instruction, 0);
			if (result !== undefined && fn.kernel.valueHandlerUseCount(result) === 0) {
				let use = fn.kernel.valueFirstUse(result);
				while (
					use >= 0 &&
					fn.instructionCode(fn.kernel.useInstruction(use)) >= 0 &&
					fn.instructionOpcode(fn.kernel.useInstruction(use)) === Op.rootUse
				)
					use = fn.kernel.useNext(use);
				if (use < 0) return true;
			}
		}
		const opcode = fn.instructionOpcodeName(instruction);
		if (CONTAINED_PROPERTY_ACCESS_OPCODES.has(opcode)) propertyConsumer = true;
		if (
			fn.kernel.instructionResultCount(instruction) === 1 &&
			effectsPermitRemoval(fn, instruction) &&
			coreMemoryAccesses(fn, instruction).some(
				(access) =>
					access.mode === "read" &&
					coreMemoryLocationIsExact(access.location) &&
					(sources ??= CoreMemoryValueSources.forFunction(fn)).maySupply(access.location),
			)
		)
			return true;
		if (allocation && propertyConsumer) return true;
	}
	return false;
}

const foldExactAllocationObservations: CoreFunctionPass = {
	name: "fold-exact-allocation-observations",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: ["unary", "binary"],
	admission: {
		predicate: "fresh allocation and truthiness, typeof or strict-identity observation",
		hasOpportunity({ program, function: functionId }) {
			return hasExactAllocationObservationOpportunity(program.function(functionId));
		},
	},
	requiredAnalyses: [CORE_LOCAL_FACT_BUNDLE_ANALYSIS],
	wakesOn: ["body", "cfg"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const provenance = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS).provenance;
		const objectStringIndex = program.stringConstantSlot("object", "first") ?? -1;
		let editor: CoreEditor | undefined;
		for (const instruction of fn.instructionIds()) {
			const opcode = fn.instructionCode(instruction) | 0;
			if (opcode < 0) continue;
			const operator = fn.instructionAttributes(instruction).operator;
			const leftOperand = instructionOperandAt(fn, instruction, 0);
			const rightOperand = instructionOperandAt(fn, instruction, 1);
			let replacement:
				| {
						readonly opcode: "createBoolean";
						readonly attributes: { readonly value: boolean };
				  }
				| {
						readonly opcode: "createString";
						readonly attributes: { readonly stringIndex: number };
				  }
				| undefined;
			if (
				opcode === Op.unary &&
				leftOperand !== undefined &&
				provenance.allocationOf(leftOperand) !== undefined
			) {
				if (operator === "!")
					replacement = { opcode: "createBoolean", attributes: { value: false } };
				else if (operator === "typeof" && objectStringIndex >= 0)
					replacement = {
						opcode: "createString",
						attributes: { stringIndex: objectStringIndex },
					};
			} else if (
				opcode === Op.binary &&
				(operator === "===" || operator === "!==") &&
				leftOperand !== undefined &&
				rightOperand !== undefined
			) {
				const left = provenance.allocationOf(leftOperand);
				const right = provenance.allocationOf(rightOperand);
				if (left !== undefined && right !== undefined) {
					const same = right.instruction === left.instruction;
					replacement = {
						opcode: "createBoolean",
						attributes: { value: operator === "===" ? same : !same },
					};
				}
			}
			if (replacement === undefined) continue;
			editor ??= CoreEditor.open(program, item.function);
			editor.replaceInstruction(instruction, replacement.opcode, [], {
				attributes: replacement.attributes,
				sourcePosition: fn.instructionSourcePosition(instruction),
			});
		}
		return editor?.commit();
	},
};

const CONTAINED_INTEGRITY_OPERATIONS = new Set([
	"Object.freeze",
	"Object.seal",
	"Object.preventExtensions",
]);

function containedIntegrityTransitionCandidates(
	fn: CoreFunctionStore,
): Iterable<CoreInstructionId> {
	const callKnown = fn.registry.get("callKnown")?.id;
	return callKnown === undefined ? [] : fn.opcodeSites().instructions([callKnown]);
}

function hasContainedIntegrityTransitionOpportunity(fn: CoreFunctionStore): boolean {
	for (const instruction of containedIntegrityTransitionCandidates(fn)) {
		const operation = fn.instructionAttributes(instruction).operation;
		if (typeof operation === "string" && CONTAINED_INTEGRITY_OPERATIONS.has(operation))
			return true;
	}
	return false;
}

/**
 * Removes `Object.freeze`, `Object.seal` and `Object.preventExtensions` on a shaped
 * literal whose integrity level nothing can observe. On an ordinary object with only
 * data slots these run no user code and cannot fail. The literal may then only be
 * read through its own data slots, which keep their values at every integrity level,
 * and written through them only when the transition leaves them writable. The call's
 * place roots the weakly holdable values the record held, so that the record itself
 * can go without shortening their lifetimes.
 */
const elideContainedIntegrityTransitions: CoreFunctionPass = {
	name: "elide-contained-integrity-transitions",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: ["callKnown"],
	admission: {
		predicate: "integrity transition of a shaped literal read through its own slots",
		hasOpportunity({ program, compilationContext, function: functionId }) {
			return (
				compilationContext.facts.world.primordialPolicy === "locked" &&
				!compilationContext.facts.world.realms &&
				hasContainedIntegrityTransitionOpportunity(program.function(functionId))
			);
		},
	},
	requiredAnalyses: [CORE_LOCAL_FACT_BUNDLE_ANALYSIS],
	wakesOn: ["body", "cfg"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, compilationContext, item } = context;
		if (
			compilationContext.facts.world.primordialPolicy !== "locked" ||
			compilationContext.facts.world.realms
		)
			return undefined;
		const fn = program.function(item.function);
		const facts = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS);
		const provenance = facts.provenance;
		const weaklyHoldable = (value: CoreValueId): boolean =>
			!provenance.cannotBeHeldWeakly(value) &&
			!compilerValueKindCannotBeHeldWeakly(facts.valueKinds.kindMask(value));
		const transitions = new Map<
			CoreInstructionId,
			{ readonly allocation: CoreInstructionId; readonly target: CoreValueId }
		>();
		const layouts = new Map<CoreInstructionId, CoreNamedAllocationLayout>();
		const frozen = new Set<CoreInstructionId>();
		// Each call returns its argument, an alias provenance does not follow.
		const results = new Map<CoreValueId, CoreInstructionId>();
		for (const call of containedIntegrityTransitionCandidates(fn)) {
			const attributes = fn.instructionAttributes(call);
			const operation = attributes.operation;
			const known = attributes.knownBuiltinCall as unknown as
				| KnownBuiltinCall
				| undefined;
			const target = instructionOperandAt(fn, call, 1);
			if (
				typeof operation !== "string" ||
				!CONTAINED_INTEGRITY_OPERATIONS.has(operation) ||
				attributes.construct === true ||
				attributes.argumentMode !== undefined ||
				known?.operation !== operation ||
				!compilerFactIsWorldInvariant(known.identity) ||
				target === undefined
			)
				continue;
			const layout = provenance.allocationOf(target);
			if (
				layout?.kind !== "named-slots" ||
				fn.instructionOpcode(layout.instruction) !== Op.createObjectShaped
			)
				continue;
			transitions.set(call, { allocation: layout.instruction, target });
			layouts.set(layout.instruction, layout);
			if (operation === "Object.freeze") frozen.add(layout.instruction);
			const result = instructionResultAt(fn, call, 0);
			if (result !== undefined) results.set(result, layout.instruction);
		}
		if (transitions.size === 0) return undefined;
		const contained = new Set(layouts.keys());
		const weaklyStored = new Set<CoreInstructionId>();
		const owner = (value: CoreValueId): CoreInstructionId | undefined => {
			const allocation =
				results.get(value) ?? provenance.allocationOf(value)?.instruction;
			return allocation !== undefined && contained.has(allocation)
				? allocation
				: undefined;
		};
		for (const value of fn.valueIds()) {
			if (fn.kernel.valueHandlerUseCount(value) === 0) continue;
			const allocation = owner(value);
			if (allocation !== undefined) contained.delete(allocation);
		}
		for (const instruction of fn.instructionIds()) {
			if (contained.size === 0) return undefined;
			const edgeStart = fn.kernel.terminatorEdgeStart(instruction);
			for (let index = 0; index < fn.kernel.terminatorEdgeCount(instruction); index++) {
				const edge = edgeStart + index;
				const argumentsStart = fn.kernel.terminatorEdgeArgumentStart(edge);
				const parametersStart = fn.kernel.blockParameterStart(
					fn.kernel.terminatorEdgeBlock(edge),
				);
				for (
					let argument = 0;
					argument < fn.kernel.terminatorEdgeArgumentCount(edge);
					argument++
				) {
					const value = fn.kernel.operandAt(argumentsStart + argument);
					const allocation = owner(value);
					if (allocation === undefined) continue;
					const parameter = fn.kernel.blockParameterValue(parametersStart + argument);
					if (
						results.has(value) ||
						provenance.allocationOf(parameter)?.instruction !== allocation
					)
						contained.delete(allocation);
				}
			}
			const operandStart = fn.kernel.instructionOperandStart(instruction);
			for (
				let position = 0;
				position < fn.kernel.instructionOperandCount(instruction);
				position++
			) {
				const operand = fn.kernel.operandAt(operandStart + position);
				const allocation = owner(operand);
				if (allocation === undefined) continue;
				if (fn.instructionCode(instruction) < 0) {
					contained.delete(allocation);
					continue;
				}
				const opcode = fn.instructionOpcode(instruction);
				const stringIndex = fn.instructionAttributes(instruction).stringIndex;
				const ownSlot =
					position === 0 &&
					typeof stringIndex === "number" &&
					layouts.get(allocation)!.keys.includes(stringIndex);
				const allowed =
					(position === 1 && transitions.get(instruction)?.allocation === allocation) ||
					opcode === Op.rootUse ||
					(position === 0 &&
						!results.has(operand) &&
						(opcode === Op.move ||
							(opcode === Op.throwIfTdz &&
								fn.kernel.instructionResultCount(instruction) === 0))) ||
					(ownSlot && opcode === Op.loadPropertyStatic) ||
					(ownSlot && opcode === Op.storePropertyStatic && !frozen.has(allocation));
				if (!allowed) contained.delete(allocation);
				else if (opcode === Op.storePropertyStatic) {
					const stored = instructionOperandAt(fn, instruction, 1);
					if (stored === undefined || weaklyHoldable(stored))
						weaklyStored.add(allocation);
				}
			}
		}
		const editor = CoreEditor.open(program, item.function);
		for (const [call, { allocation, target }] of transitions) {
			if (!contained.has(allocation)) continue;
			const result = instructionResultAt(fn, call, 0);
			if (result !== undefined) editor.replaceValueUses(result, target);
			// A weakly holdable stored value need not dominate the call, so keep the record.
			const retained = weaklyStored.has(allocation)
				? [target]
				: [...new Set(layouts.get(allocation)!.initialValues.filter(weaklyHoldable))];
			if (retained.length > 0)
				editor.insertInstruction(fn.instructionBlock(call), call, "rootUse", retained, {
					outputCount: 0,
					sourcePosition: fn.instructionSourcePosition(call),
				});
			removeInstructionAndOwnedProof(editor, fn, call);
		}
		return editor.commit();
	},
};

const forwardFreshOwnSlotPrefix: CoreFunctionPass = {
	name: "forward-fresh-own-slot-prefix",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: ["createObjectShaped"],
	admission: {
		predicate: "shaped-object allocation followed by a static own-slot load",
		hasOpportunity({ program, function: functionId }) {
			return hasShapedObjectLoadOpportunity(program.function(functionId));
		},
	},
	requiredAnalyses: [CORE_LOCAL_FACT_BUNDLE_ANALYSIS],
	wakesOn: ["body", "cfg", "representations"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const provenance = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS).provenance;
		for (const layout of provenance.layouts) {
			if (layout.kind !== "named-slots") continue;
			const block = fn.instructionBlock(layout.instruction);
			const instructions = [...fn.bodyInstructionIds(block)];
			const allocationIndex = instructions.indexOf(layout.instruction);
			if (allocationIndex < 0) continue;
			const values = new Map(
				layout.keys.map((key, index) => [key, layout.initialValues[index]!] as const),
			);
			for (const instruction of instructions.slice(allocationIndex + 1)) {
				const opcode = fn.instructionOpcode(instruction) | 0;
				const operandStart = fn.kernel.instructionOperandStart(instruction);
				const operandCount = fn.kernel.instructionOperandCount(instruction);
				const aliases: Array<boolean> = [];
				for (let index = 0; index < operandCount; index++) {
					aliases.push(
						provenance.allocationOf(fn.kernel.operandAt(operandStart + index))
							?.instruction === layout.instruction,
					);
				}
				if (!aliases.some(Boolean)) continue;
				const stringIndex = fn.instructionAttributes(instruction).stringIndex;
				const propertyAccess =
					(opcode === Op.loadPropertyStatic || opcode === Op.storePropertyStatic) &&
					aliases[0] === true &&
					typeof stringIndex === "number" &&
					layout.keys.includes(stringIndex);
				const transparent = aliases.every(
					(alias, index) =>
						!alias ||
						(propertyAccess && (index === 0 || opcode === Op.storePropertyStatic)) ||
						(index === 0 &&
							(opcode === Op.move || opcode === Op.throwIfTdz || opcode === Op.rootUse)),
				);
				if (!transparent) break;
				if (!propertyAccess) continue;
				if (opcode === Op.storePropertyStatic) {
					const stored = instructionOperandAt(fn, instruction, 1);
					if (stored !== undefined) values.set(stringIndex, stored);
					continue;
				}
				const result = instructionResultAt(fn, instruction, 0);
				const value = values.get(stringIndex);
				if (result === undefined || value === undefined) break;
				const editor = CoreEditor.open(program, item.function);
				if (fn.valueRepresentation(result) === fn.valueRepresentation(value)) {
					editor.replaceValueUses(result, value);
					removeInstructionAndOwnedProof(editor, fn, instruction);
				} else {
					const proof = fn.instructionEffectRefinement(instruction)?.proof;
					editor.replaceInstruction(instruction, "move", [value], {
						sourcePosition: fn.instructionSourcePosition(instruction),
					});
					removeUnsharedProof(editor, fn, proof);
				}
				return editor.commit();
			}
		}
		return undefined;
	},
};

const annotateKnownOwnSlots: CoreFunctionPass = {
	name: "annotate-known-own-slots",
	stage: "memory",
	requiredFunctionOpcodesAny: ["loadPropertyStatic", "storePropertyStatic"],
	candidates: {
		dependencies: ["body"],
		opcodes: ["loadPropertyStatic", "storePropertyStatic"],
		matches: staticOwnSlotConsumer,
	},
	requiredAnalyses: [CORE_LOCAL_SHAPE_PROVENANCE_ANALYSIS],
	wakesOn: ["body", "memoryEffects"],
	changes: { cfg: false, calls: false, facts: false, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const shapes = context.analysis(CORE_LOCAL_SHAPE_PROVENANCE_ANALYSIS);
		let editor: CoreEditor | undefined;
		for (const instruction of context.instructions()) {
			const opcode = fn.instructionCode(instruction) | 0;
			if (opcode < 0) continue;
			if (opcode !== Op.loadPropertyStatic && opcode !== Op.storePropertyStatic) continue;
			const attributes = fn.instructionAttributes(instruction);
			const stringIndex = attributes.stringIndex;
			const base = instructionOperandAt(fn, instruction, 0);
			if (typeof stringIndex !== "number" || base === undefined) continue;
			const shape = shapes.candidates(
				base,
				opcode === Op.loadPropertyStatic ? "read" : "write",
			);
			const candidates = shape.origins.flatMap((origin) => {
				const slot = origin.keys.indexOf(stringIndex);
				return slot < 0
					? []
					: [
							{
								shapeFunctionIndex: origin.function,
								shapeInstruction: origin.instruction,
								slot,
							},
						];
			});
			const next =
				!shape.opaque &&
				shape.origins.length > 0 &&
				candidates.length === shape.origins.length
					? { candidates }
					: undefined;
			if (
				coreAttributeValuesEqual(
					attributes[CORE_KNOWN_OWN_SLOT_ATTRIBUTE] ?? null,
					next ?? null,
				)
			)
				continue;
			editor ??= CoreEditor.open(program, item.function);
			editor.setKnownOwnSlotHint(instruction, next?.candidates);
		}
		return editor?.commit();
	},
};

const refineContainedOwnSlotAccesses: CoreFunctionPass = {
	name: "refine-contained-own-slot-accesses",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: [
		"loadProperty",
		"loadPropertyStatic",
		"storeProperty",
		"storePropertyStatic",
		"defineProperty",
	],
	candidates: {
		dependencies: ["body", "memoryEffects"],
		opcodes: [...CONTAINED_PROPERTY_ACCESS_OPCODES],
		matches: unrefinedContainedPropertyConsumer,
	},
	requiredAnalyses: [
		CORE_LOCAL_FACT_BUNDLE_ANALYSIS,
		CORE_LOCAL_SHAPE_PROVENANCE_ANALYSIS,
		CORE_LOCAL_VALUE_KIND_ANALYSIS,
	],
	wakesOn: ["body", "memoryEffects", "facts", "normalResults"],
	changes: { cfg: false, calls: false, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const provenance = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS).provenance;
		const shape = context.analysis(CORE_LOCAL_SHAPE_PROVENANCE_ANALYSIS);
		let kinds: CoreValueKindAnalysis | undefined;
		const plans: Array<{
			readonly instruction: CoreInstructionId;
			readonly opcode: string;
			readonly attributes: Readonly<Record<string, CoreAttributeValue>>;
			readonly allocation: CoreInstructionId;
			readonly slot: number;
			readonly named: boolean;
			readonly effects: CoreInstructionEffects;
		}> = [];
		for (const instruction of context.instructions()) {
			if (
				fn.instructionCode(instruction) < 0 ||
				fn.instructionEffectRefinement(instruction) !== undefined
			)
				continue;
			const opcode = fn.instructionOpcode(instruction) | 0;
			const mode =
				opcode === Op.loadProperty || opcode === Op.loadPropertyStatic
					? "read"
					: opcode === Op.storeProperty ||
						  opcode === Op.storePropertyStatic ||
						  opcode === Op.defineProperty
						? "write"
						: undefined;
			if (mode === undefined) continue;
			const base = instructionOperandAt(fn, instruction, 0);
			if (base === undefined) continue;
			const attributes = fn.instructionAttributes(instruction);
			const stringIndex = attributes.stringIndex;
			const namedExact =
				typeof stringIndex === "number" && Number.isSafeInteger(stringIndex)
					? shape.exactOwnSlot(
							base,
							{ kind: "string-constant", index: stringIndex },
							mode,
						)
					: undefined;
			const indexedLayout =
				namedExact === undefined ? provenance.allocationOf(base) : undefined;
			const indexedAccess =
				indexedLayout?.kind === "indexed"
					? coreMemoryAccesses(fn, instruction, {
							ownCell(candidateBase, key, accessMode) {
								const resolved = provenance.ownCell(candidateBase, key, accessMode);
								return resolved === undefined
									? undefined
									: { allocation: resolved.layout.instruction, cell: resolved.cell };
							},
						}).find(
							(access) =>
								access.base === base &&
								coreMemoryLocationIsExact(access.location) &&
								(access.location.kind === "element" ||
									access.location.kind === "object-slot") &&
								access.location.allocation === indexedLayout.instruction &&
								(access.location.kind === "element" ||
									(access.location.kind === "object-slot" &&
										isLengthString(program, access.location.key))),
						)
					: undefined;
			const indexedExact =
				indexedLayout?.kind === "indexed" &&
				indexedAccess !== undefined &&
				coreMemoryLocationIsExact(indexedAccess.location) &&
				(indexedAccess.location.kind === "element" ||
					indexedAccess.location.kind === "object-slot")
					? {
							layout: indexedLayout,
							slot:
								indexedAccess.location.kind === "element"
									? indexedAccess.location.index
									: 0,
						}
					: undefined;
			const exact = namedExact ?? indexedExact;
			if (exact === undefined) continue;
			if (mode === "write") {
				const cannotBeHeldWeakly = (value: CoreValueId): boolean =>
					provenance.cannotBeHeldWeakly(value) ||
					compilerValueKindCannotBeHeldWeakly(
						(kinds ??= context.analysis(CORE_LOCAL_VALUE_KIND_ANALYSIS)).kindMask(value),
					);
				const initial =
					exact.layout.kind === "named-slots"
						? exact.layout.initialValues[exact.slot]
						: exact.layout.elements.get(exact.slot)?.value;
				if (initial === undefined || !cannotBeHeldWeakly(initial)) continue;
				let safeOccupants = true;
				for (const candidate of fn.instructionIds()) {
					if (
						fn.instructionCode(candidate) < 0 ||
						!fn.registry
							.byId(fn.instructionOpcode(candidate))
							.accesses?.some(
								(access) => access.mode === "write" && access.valueOperand !== undefined,
							)
					)
						continue;
					const access = coreMemoryAccesses(fn, candidate, {
						ownCell(candidateBase, key, accessMode) {
							const resolved = provenance.ownCell(candidateBase, key, accessMode);
							return resolved === undefined
								? undefined
								: { allocation: resolved.layout.instruction, cell: resolved.cell };
						},
					}).find(
						(candidateAccess) =>
							candidateAccess.mode === "write" &&
							candidateAccess.value !== undefined &&
							coreMemoryLocationIsExact(candidateAccess.location) &&
							candidateAccess.location.kind ===
								(indexedExact === undefined ? "object-slot" : "element") &&
							candidateAccess.location.allocation === exact.layout.instruction &&
							(indexedExact === undefined
								? namedExact !== undefined &&
									candidateAccess.location.kind === "object-slot" &&
									candidateAccess.location.key === namedExact.layout.keys[namedExact.slot]
								: candidateAccess.location.kind === "element" &&
									candidateAccess.location.index === exact.slot),
					);
					if (access?.value !== undefined && !cannotBeHeldWeakly(access.value)) {
						safeOccupants = false;
						break;
					}
				}
				if (!safeOccupants) continue;
			}
			plans.push({
				instruction,
				opcode: fn.instructionOpcodeName(instruction),
				attributes,
				allocation: exact.layout.instruction,
				slot: exact.slot,
				named: namedExact !== undefined,
				effects: exactAccessEffects(mode),
			});
		}
		if (plans.length === 0) return undefined;
		const editor = CoreEditor.open(program, item.function);
		for (const plan of plans) {
			const proof = editor.addFact({
				kind: CORE_OWN_DATA_CELL_FACT,
				value: Object.freeze({ allocation: plan.allocation, slot: plan.slot }),
				claims: [
					{ kind: "effect", instruction: plan.instruction, effects: plan.effects },
				],
				validity: {
					kind: "summary",
					digest: `contained-allocation:${plan.allocation}`,
				},
				obligations: [],
				origin: "local-shape-provenance",
			});
			editor.replaceInstruction(
				plan.instruction,
				plan.opcode,
				materializeInstructionOperands(fn, plan.instruction),
				{
					attributes: {
						...plan.attributes,
						...(plan.named ? { [CORE_EXACT_OWN_SLOT_ATTRIBUTE]: plan.slot } : {}),
					},
					sourcePosition: fn.instructionSourcePosition(plan.instruction),
					effectRefinement: { effects: plan.effects, proof },
				},
			);
		}
		return editor.commit();
	},
};

const forwardExactMemoryLoads: CoreFunctionPass = {
	name: "forward-exact-memory-loads",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_MEMORY_ACCESSES,
	admission: {
		predicate:
			"repeated removable or successful private read with identical inputs and representation",
		prepare({ program, compilationContext, function: functionId }) {
			const fn = program.function(functionId);
			const groups = new ExactMemoryReadGroups(
				fn,
				coreModulePrivateNames(program, compilationContext),
			);
			if (groups.hasRepeatedRead())
				return (context) => forwardPreparedExactMemoryReads(context, fn, groups);
		},
	},
	requiredAnalyses: [
		CORE_CONTROL_FLOW_BUNDLE_ANALYSIS,
		CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS,
	],
	wakesOn: ["body", "cfg", "memoryEffects"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: MEMORY_BUDGET,
};

function forwardPreparedExactMemoryReads(
	context: CoreFunctionPassContext,
	fn: CoreFunctionStore,
	groups: ExactMemoryReadGroups,
) {
	const { program, item } = context;
	const controlBundle = context.analysis(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS);
	const control = controlBundle.ordinary();
	const memory = context.analysis(CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS);
	interface AvailableRead {
		readonly instruction: CoreInstructionId;
		readonly value: CoreValueId;
	}
	interface AvailableGroup {
		readonly candidates: Array<AvailableRead>;
		readonly byMemory: Map<number, Array<AvailableRead>>;
		indexedCount: number;
	}
	const available = new Map<CoreInstructionId, AvailableGroup>();
	const privateAvailable = new Map<CoreInstructionId, AvailableGroup>();
	const replacements = new Map<CoreValueId, CoreValueId>();
	const removed: Array<CoreInstructionId> = [];
	let estimatedEdits = 0;
	for (const block of control.reversePostorder) {
		privateAvailable.clear();
		for (const instruction of fn.bodyInstructionIds(block)) {
			// Successful raw private reads do not poll; other GC points may permit re-entry.
			if (
				privateAvailable.size > 0 &&
				fn.instructionOpcode(instruction) !== Op.loadPrivate &&
				coreInstructionEffects(fn, instruction).mayGc
			)
				privateAvailable.clear();
			const groupId = groups.at(instruction);
			if (groupId === undefined) continue;
			const result = instructionResultAt(fn, instruction, 0)!;
			const privateRead = fn.instructionOpcode(instruction) === Op.loadPrivate;
			const candidates = privateRead ? privateAvailable : available;
			const group = candidates.get(groupId);
			if (group === undefined) {
				candidates.set(groupId, {
					candidates: [{ instruction, value: result }],
					byMemory: new Map(),
					indexedCount: 0,
				});
				continue;
			}
			const dominates = (candidate: AvailableRead): boolean =>
				fn.instructionBlock(candidate.instruction) === block ||
				control.instructionDominatesBlock(
					fn.instructionBlock(candidate.instruction),
					block,
				);
			let prior: AvailableRead | undefined;
			if (group.candidates.findLast(dominates) !== undefined) {
				const readHash = memory.readHash(instruction);
				if (readHash !== undefined) {
					// Index prior states once so intervening clobbers cannot cause quadratic proof scans.
					while (group.indexedCount < group.candidates.length) {
						const candidate = group.candidates[group.indexedCount++]!;
						const hash = memory.readHash(candidate.instruction);
						if (hash === undefined) continue;
						const sameMemory = group.byMemory.get(hash) ?? [];
						sameMemory.push(candidate);
						group.byMemory.set(hash, sameMemory);
					}
					prior = group.byMemory
						.get(readHash)
						?.findLast(
							(candidate) =>
								dominates(candidate) &&
								memory.readsEquivalent(candidate.instruction, instruction),
						);
				}
			}
			if (prior !== undefined) {
				let edits = fn.instructionEffectRefinement(instruction) === undefined ? 1 : 2;
				for (
					let index = 0;
					index < fn.kernel.instructionResultCount(instruction);
					index++
				) {
					const output = instructionResultAt(fn, instruction, index)!;
					edits +=
						fn.kernel.valueUseCount(output) + fn.kernel.valueHandlerUseCount(output);
				}
				// A single replacement remains atomic even when it exhausts the pass budget.
				if (removed.length > 0 && estimatedEdits + edits > context.remainingEdits)
					continue;
				estimatedEdits += edits;
				replacements.set(result, prior.value);
				for (
					let index = 1;
					index < fn.kernel.instructionResultCount(instruction);
					index++
				) {
					const output = instructionResultAt(fn, instruction, index)!;
					const priorOutput = instructionResultAt(fn, prior.instruction, index)!;
					replacements.set(output, priorOutput);
				}
				removed.push(instruction);
				continue;
			}
			group.candidates.push({ instruction, value: result });
		}
	}
	if (removed.length === 0) return undefined;
	const editor = CoreEditor.open(program, item.function);
	editor.replaceValueUsesMany(replacements);
	for (const instruction of removed)
		removeInstructionAndOwnedProof(editor, fn, instruction);
	return editor.commit();
}

const refineExactCollectionAccesses: CoreFunctionPass = {
	name: "refine-exact-collection-accesses",
	stage: "memory",
	requiredFunctionOpcodesAny: ["callKnown"],
	admission: {
		predicate: "builtin call with a supported collection receiver brand",
		hasOpportunity({ program, function: functionId }) {
			return hasExactCollectionEffectConsumer(program.function(functionId));
		},
	},
	requiredAnalyses: [
		CORE_LOCAL_FACT_BUNDLE_ANALYSIS,
		CORE_CONDITIONAL_VALUE_KIND_ANALYSIS,
	],
	wakesOn: ["body", "memoryEffects", "facts", "normalResults"],
	changes: { cfg: false, calls: false, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const facts = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS);
		const classes = facts.valueClasses;
		let conditional: CoreConditionalValueKinds | undefined;
		const withdrawn: Array<CoreInstructionId> = [];
		const plans: Array<{
			instruction: CoreInstructionId;
			operation: string;
			exact: CoreExactCollectionBrand;
			effects: CoreInstructionEffects;
		}> = [];
		for (const instruction of fn.instructionIds()) {
			if (
				fn.instructionCode(instruction) !== Op.callKnown ||
				fn.instructionAttributes(instruction).construct ||
				fn.instructionAttributes(instruction).argumentMode !== undefined
			)
				continue;
			const prior = fn.instructionEffectRefinement(instruction);
			if (
				prior !== undefined &&
				fn.fact(prior.proof).kind !== CORE_EXACT_COLLECTION_BUILTIN_EFFECT_FACT
			)
				continue;
			const operation = fn.instructionAttributes(instruction).operation;
			if (typeof operation !== "string") continue;
			if (exactBuiltinCallDescriptor(operation) === undefined) continue;
			const expected = coreCollectionReceiverBrandForOperation(operation);
			const receiver = instructionOperandAt(fn, instruction, 0);
			const exact =
				receiver === undefined
					? undefined
					: coreExactCollectionBrand(classes.exactHeapBrand(receiver, instruction));
			if (exact === undefined || exact !== expected) {
				if (prior !== undefined) withdrawn.push(instruction);
				continue;
			}
			const weakMutation =
				operation === "WeakMap.prototype.set" || operation === "WeakSet.prototype.add";
			if (prior !== undefined && !weakMutation) continue;
			const key = weakMutation ? instructionOperandAt(fn, instruction, 1) : undefined;
			const keyKind = key === undefined ? 0 : facts.valueKinds.kindMask(key);
			const keyCanBeHeld =
				key !== undefined &&
				(compilerValueKindCanBeHeldWeakly(keyKind) ||
					(!compilerValueKindCannotBeHeldWeakly(keyKind) &&
						compilerValueKindCanBeHeldWeakly(
							(conditional ??= context.analysis(
								CORE_CONDITIONAL_VALUE_KIND_ANALYSIS,
							)).kindMask(key, fn.instructionBlock(instruction)),
						)));
			const effects = coreExactCollectionBuiltinEffects(
				fn,
				instruction,
				exact,
				keyCanBeHeld,
			);
			if (effects === undefined) continue;
			if (
				prior !== undefined &&
				encodeInstructionEffects(prior.effects) === encodeInstructionEffects(effects)
			)
				continue;
			plans.push({ instruction, operation, exact, effects });
		}
		if (plans.length === 0 && withdrawn.length === 0) return undefined;
		const editor = CoreEditor.open(program, item.function);
		for (const instruction of withdrawn) {
			const prior = fn.instructionEffectRefinement(instruction)!;
			const attributes = { ...fn.instructionAttributes(instruction) };
			delete attributes.specialized;
			delete attributes[CORE_EXACT_COLLECTION_RECEIVER_ATTRIBUTE];
			editor.clearInstructionEffectRefinement(instruction);
			removeUnsharedProof(editor, fn, prior.proof);
			editor.replaceInstruction(
				instruction,
				"callKnown",
				materializeInstructionOperands(fn, instruction),
				{
					attributes,
					sourcePosition: fn.instructionSourcePosition(instruction),
				},
			);
		}
		for (const { instruction, operation, exact, effects } of plans) {
			const prior = fn.instructionEffectRefinement(instruction);
			if (prior !== undefined) {
				editor.clearInstructionEffectRefinement(instruction);
				removeUnsharedProof(editor, fn, prior.proof);
			}
			const proof = editor.addFact({
				kind: CORE_EXACT_COLLECTION_BUILTIN_EFFECT_FACT,
				value: operation,
				claims: [{ kind: "effect", instruction, effects }],
				validity: {
					kind: "summary",
					digest: `exact-collection-builtin:${operation}`,
				},
				obligations: [],
				origin: "local-value-classes",
			});
			editor.replaceInstruction(
				instruction,
				"callKnown",
				materializeInstructionOperands(fn, instruction),
				{
					attributes: {
						...fn.instructionAttributes(instruction),
						specialized: operation,
						[CORE_EXACT_COLLECTION_RECEIVER_ATTRIBUTE]: exact,
					},
					sourcePosition: fn.instructionSourcePosition(instruction),
					effectRefinement: { effects, proof },
				},
			);
		}
		return editor.commit();
	},
};

const refineExactTypedArrayAccesses: CoreFunctionPass = {
	name: "refine-exact-typed-array-accesses",
	stage: "memory",
	requiredFunctionOpcodesAny: ["loadProperty", "storeProperty", "loadPropertyStatic"],
	admission: {
		predicate:
			"unrefined dynamic property access with a locally provable TypedArray brand",
		hasOpportunity({ program, compilationContext, function: functionId }) {
			return (
				compilationContext.facts.world.primordialPolicy === "locked" &&
				hasUnrefinedTypedArrayAccess(program, program.function(functionId))
			);
		},
	},
	requiredAnalyses: [CORE_LOCAL_FACT_BUNDLE_ANALYSIS, CORE_LOOP_INDUCTION_ANALYSIS],
	wakesOn: ["body", "facts", "normalResults", "representations", "cfg"],
	changes: { cfg: false, calls: false, facts: true, representations: true },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const facts = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS);
		const classes = facts.valueClasses;
		let loops: CoreLoopInductionAnalysis | undefined;
		const plans: Array<{
			instruction: CoreInstructionId;
			opcode: string;
			attributes: CoreInstructionAttributes;
			inBounds: boolean;
		}> = [];
		for (const instruction of fn.instructionIds()) {
			const opcode = fn.instructionCode(instruction) | 0;
			if (opcode < 0) continue;
			if (
				opcode !== Op.loadProperty &&
				opcode !== Op.storeProperty &&
				opcode !== Op.loadPropertyStatic
			)
				continue;
			const attributes = fn.instructionAttributes(instruction);
			const receiver = instructionOperandAt(fn, instruction, 0);
			const contained =
				receiver === undefined
					? undefined
					: classes.containedFixedNumericTypedArray(receiver, instruction);
			const exact =
				opcode === Op.loadPropertyStatic || receiver === undefined
					? undefined
					: classes.exactNumericTypedArray(receiver, instruction);
			const containedLength =
				opcode === Op.loadPropertyStatic &&
				contained !== undefined &&
				typeof attributes.stringIndex === "number" &&
				isLengthString(program, attributes.stringIndex);
			const containedAccess = opcode === Op.loadPropertyStatic ? undefined : contained;
			if (exact === undefined && !containedLength) continue;
			const inBounds =
				containedAccess !== undefined &&
				coreContainedTypedArrayIndexInBounds(
					program,
					fn,
					facts,
					(loops ??= context.analysis(CORE_LOOP_INDUCTION_ANALYSIS)),
					instruction,
				);
			if (
				inBounds === (attributes.containedFixedTypedArrayInBounds === true) &&
				exact === attributes[CORE_EXACT_TYPED_ARRAY_KIND_ATTRIBUTE] &&
				containedAccess === attributes[CORE_CONTAINED_FIXED_TYPED_ARRAY_KIND_ATTRIBUTE] &&
				containedLength ===
					(attributes[CORE_CONTAINED_FIXED_TYPED_ARRAY_LENGTH_ATTRIBUTE] === true)
			)
				continue;
			plans.push({
				instruction,
				opcode: fn.instructionOpcodeName(instruction),
				inBounds,
				attributes: {
					...attributes,
					containedFixedTypedArrayInBounds: inBounds,
					...(exact === undefined
						? {}
						: { [CORE_EXACT_TYPED_ARRAY_KIND_ATTRIBUTE]: exact }),
					...(containedAccess === undefined
						? {}
						: {
								[CORE_CONTAINED_FIXED_TYPED_ARRAY_KIND_ATTRIBUTE]: containedAccess,
							}),
					...(containedLength
						? { [CORE_CONTAINED_FIXED_TYPED_ARRAY_LENGTH_ATTRIBUTE]: true }
						: {}),
				},
			});
		}
		if (plans.length === 0) return undefined;
		const editor = CoreEditor.open(program, item.function);
		for (const { instruction, opcode, inBounds, attributes } of plans) {
			editor.replaceInstruction(
				instruction,
				opcode,
				materializeInstructionOperands(fn, instruction),
				{
					attributes,
					sourcePosition: fn.instructionSourcePosition(instruction),
					effectRefinement: fn.instructionEffectRefinement(instruction),
				},
			);
			if (inBounds && opcode === "loadProperty")
				editor.setValueRepresentation(instructionResultAt(fn, instruction, 0)!, "f64");
		}
		return editor.commit();
	},
};

const rewriteContainedFreshArrayBuiltins: CoreFunctionPass = {
	name: "rewrite-contained-fresh-array-builtins",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: ["createArray"],
	admission: {
		predicate: "fresh array and proven push or pop call consumer in a locked world",
		hasOpportunity({ program, compilationContext, function: functionId }) {
			return (
				compilationContext.facts.world.primordialPolicy === "locked" &&
				hasContainedFreshArrayBuiltinOpportunity(program.function(functionId))
			);
		},
	},
	requiredAnalyses: [CORE_LOCAL_FACT_BUNDLE_ANALYSIS],
	wakesOn: ["body", "cfg", "facts", "representations"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, compilationContext, item } = context;
		if (compilationContext.facts.world.primordialPolicy !== "locked") return undefined;
		const fn = program.function(item.function);
		const provenance = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS).provenance;
		interface Candidate {
			readonly call: CoreInstructionId;
			readonly property?: CoreInstructionId;
			readonly receiverPosition: number;
			readonly allocation: CoreInstructionId;
			readonly receiver: CoreValueId;
			readonly forwarded: ReadonlyArray<CoreValueId>;
			readonly operation: "Array.prototype.push" | "Array.prototype.pop";
			readonly known: KnownBuiltinCall;
		}
		const candidates: Array<Candidate> = [];
		for (const call of fn.instructionIds()) {
			if (
				fn.instructionCode(call) < 0 ||
				!["call", "callKnown"].includes(fn.instructionOpcodeName(call))
			)
				continue;
			const knownCall = fn.instructionOpcode(call) === Op.callKnown;
			const attrs = fn.instructionAttributes(call);
			if (attrs.construct || attrs.argumentMode !== undefined) continue;
			const receiverPosition = knownCall ? 0 : 1;
			const callee = instructionOperandAt(fn, call, 0);
			const receiver = instructionOperandAt(fn, call, receiverPosition);
			if (callee === undefined || receiver === undefined) continue;
			const known = fn.instructionAttributes(call).knownBuiltinCall as unknown as
				| KnownBuiltinCall
				| undefined;
			const operation = known?.operation;
			if (
				known === undefined ||
				typeof operation !== "string" ||
				!CONTAINED_FRESH_ARRAY_OPERATIONS.has(operation) ||
				(!knownCall && !knownBuiltinCallProves(known, operation)) ||
				!compilerFactIsWorldInvariant(known.identity)
			)
				continue;
			const exact = exactBuiltinCallDescriptor(operation);
			if (exact?.receiverProof !== "fresh-array") continue;
			if (!knownCall && fn.kernel.valueDefinitionKind(callee) !== 1) continue;
			const property = knownCall
				? undefined
				: coreInstructionId(fn.kernel.valueDefinitionOwner(callee));
			if (
				property !== undefined &&
				(fn.instructionCode(property) !== Op.loadPropertyStatic ||
					fn.valueUseCount(callee) + fn.kernel.valueHandlerUseCount(callee) !== 1)
			)
				continue;
			const layout = provenance.allocationOf(receiver);
			const propertyBase =
				property === undefined ? receiver : instructionOperandAt(fn, property, 0);
			if (
				layout?.kind !== "indexed" ||
				layout.elements.size !== layout.length ||
				propertyBase === undefined ||
				provenance.allocationOf(propertyBase)?.instruction !== layout.instruction
			)
				continue;
			const operandStart = fn.kernel.instructionOperandStart(call);
			const operandCount = fn.kernel.instructionOperandCount(call);
			const forwarded: Array<CoreValueId> = [];
			const forwardedCount =
				exact.forwardedArgumentLimit === undefined
					? operandCount - receiverPosition - 1
					: Math.min(operandCount - receiverPosition - 1, exact.forwardedArgumentLimit);
			for (let index = 0; index < forwardedCount; index++)
				forwarded.push(fn.kernel.operandAt(operandStart + receiverPosition + 1 + index));
			candidates.push({
				call,
				property,
				receiverPosition,
				allocation: layout.instruction,
				receiver,
				forwarded,
				operation: operation as Candidate["operation"],
				known,
			});
		}
		if (candidates.length === 0) return undefined;
		const contained = new Set(candidates.map((candidate) => candidate.allocation));
		for (const value of fn.valueIds()) {
			if (fn.kernel.valueHandlerUseCount(value) === 0) continue;
			const allocation = provenance.allocationOf(value);
			if (allocation !== undefined) contained.delete(allocation.instruction);
		}
		const byCall = new Map(candidates.map((candidate) => [candidate.call, candidate]));
		const byProperty = new Map(
			candidates.flatMap((candidate) =>
				candidate.property === undefined
					? []
					: [[candidate.property, candidate] as const],
			),
		);
		for (const instruction of fn.instructionIds()) {
			if (contained.size === 0) break;
			const edgeStart = fn.kernel.terminatorEdgeStart(instruction);
			for (let index = 0; index < fn.kernel.terminatorEdgeCount(instruction); index++) {
				const edge = edgeStart + index;
				const target = fn.kernel.terminatorEdgeBlock(edge);
				const argumentsStart = fn.kernel.terminatorEdgeArgumentStart(edge);
				const parametersStart = fn.kernel.blockParameterStart(target);
				for (
					let argument = 0;
					argument < fn.kernel.terminatorEdgeArgumentCount(edge);
					argument++
				) {
					const value = fn.kernel.operandAt(argumentsStart + argument);
					const allocation = provenance.allocationOf(value)?.instruction;
					if (allocation === undefined || !contained.has(allocation)) continue;
					const parameter = fn.kernel.blockParameterValue(parametersStart + argument);
					if (provenance.allocationOf(parameter)?.instruction !== allocation)
						contained.delete(allocation);
				}
			}
			const operandStart = fn.kernel.instructionOperandStart(instruction);
			const operandCount = fn.kernel.instructionOperandCount(instruction);
			for (let operandIndex = 0; operandIndex < operandCount; operandIndex++) {
				const operand = fn.kernel.operandAt(operandStart + operandIndex);
				const allocation = provenance.allocationOf(operand)?.instruction;
				if (allocation === undefined || !contained.has(allocation)) continue;
				const opcode =
					fn.instructionCode(instruction) >= 0
						? fn.instructionOpcodeName(instruction)
						: undefined;
				const candidateCall = byCall.get(instruction);
				const candidateProperty = byProperty.get(instruction);
				const finishesWithArray =
					fn.instructionCode(instruction) === CORE_TERMINATOR_CODES.return ||
					((opcode === "createObject" || opcode === "createObjectShaped") &&
						fn.instructionCode(fn.blockTerminator(fn.instructionBlock(instruction))) ===
							CORE_TERMINATOR_CODES.return &&
						(() => {
							for (
								let next = fn.instructionNext(instruction);
								next !== undefined;
								next = fn.instructionNext(next)
							)
								if (byCall.get(next)?.allocation === allocation) return false;
							return true;
						})());
				const allowed =
					finishesWithArray ||
					(candidateProperty?.allocation === allocation && operandIndex === 0) ||
					(candidateCall?.allocation === allocation &&
						operandIndex === candidateCall.receiverPosition) ||
					(opcode === "loadProperty" &&
						operandIndex === 0 &&
						(() => {
							const key = instructionOperandAt(fn, instruction, 1);
							if (key === undefined) return false;
							const representation = fn.valueRepresentation(key);
							return representation === "f64" || representation === "i32";
						})()) ||
					(opcode === "loadPropertyStatic" &&
						operandIndex === 0 &&
						typeof fn.instructionAttributes(instruction).stringIndex === "number" &&
						isLengthString(
							program,
							fn.instructionAttributes(instruction).stringIndex as number,
						));
				if (!allowed) contained.delete(allocation);
			}
		}
		const retained = candidates.filter((candidate) =>
			contained.has(candidate.allocation),
		);
		if (retained.length === 0) return undefined;
		const editor = CoreEditor.open(program, item.function);
		const poppedAllocations = new Set<CoreInstructionId>();
		for (const candidate of retained) {
			if (candidate.operation === "Array.prototype.pop")
				poppedAllocations.add(candidate.allocation);
			if (fn.instructionAttributes(candidate.call).specialized === candidate.operation)
				continue;
			editor.replaceInstruction(
				candidate.call,
				"callKnown",
				[candidate.receiver, ...candidate.forwarded],
				{
					attributes: {
						operation: candidate.operation,
						specialized: candidate.operation,
						worldAssumptions: {
							...builtinWorldAssumptions(candidate.operation, "exact-builtin-proof"),
						},
						knownBuiltinCall: candidate.known as unknown as CoreAttributeValue,
					},
					sourcePosition: fn.instructionSourcePosition(candidate.call),
				},
			);
			if (candidate.property !== undefined) editor.removeInstruction(candidate.property);
		}
		foldBalancedArrayStacks(program, fn, editor, poppedAllocations);
		return editor.commit();
	},
};

/** A private stack drained in its only use block is empty on every entry, including backedges. */
function foldBalancedArrayStacks(
	program: CoreProgram,
	fn: CoreFunctionStore,
	editor: CoreEditor,
	allocations: ReadonlySet<CoreInstructionId>,
) {
	type Edit = { instruction: CoreInstructionId } & (
		| { length: number }
		| { popped: CoreValueId | undefined }
	);
	type Stack = { values: Array<CoreValueId>; edits: Array<Edit> };
	const byBlock = new Map<CoreBlockId, Map<CoreValueId, Stack>>();
	for (const allocation of allocations) {
		if (fn.instructionAttributes(allocation).length !== 0) continue;
		const receiver = instructionResultAt(fn, allocation, 0)!;
		let block: CoreBlockId | undefined;
		for (
			let use = fn.kernel.valueFirstUse(receiver);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (!fn.kernel.useLive(use)) continue;
			const instruction = fn.kernel.useInstruction(use);
			block ??= fn.instructionBlock(instruction);
			if (
				fn.kernel.useOperand(use) !== 0 ||
				block !== fn.instructionBlock(instruction) ||
				fn.kernel.blockHandlerBlock(block) !== undefined
			) {
				block = undefined;
				break;
			}
		}
		if (block === undefined) continue;
		const stacks = byBlock.get(block) ?? new Map<CoreValueId, Stack>();
		stacks.set(receiver, { values: [], edits: [] });
		byBlock.set(block, stacks);
	}
	for (const [block, stacks] of byBlock) {
		for (const instruction of fn.instructionIds(block)) {
			if (stacks.size === 0) break;
			const receiver = instructionOperandAt(fn, instruction, 0);
			if (receiver === undefined) continue;
			const stack = stacks.get(receiver);
			if (stack === undefined) continue;
			const code = fn.instructionCode(instruction);
			if (code === Op.callKnown) {
				const operation = fn.instructionAttributes(instruction).specialized;
				if (operation === "Array.prototype.push") {
					const count = fn.kernel.instructionOperandCount(instruction);
					if (stack.values.length + count - 1 <= 0xffffffff) {
						const start = fn.kernel.instructionOperandStart(instruction);
						for (let i = 1; i < count; i++)
							stack.values.push(fn.kernel.operandAt(start + i));
						stack.edits.push({ instruction, length: stack.values.length });
						continue;
					}
				} else if (
					operation === "Array.prototype.pop" &&
					fn.valueRepresentation(instructionResultAt(fn, instruction, 0)!) === "boxed"
				) {
					stack.edits.push({ instruction, popped: stack.values.pop() });
					continue;
				}
			} else if (code === Op.loadPropertyStatic) {
				const index = fn.instructionAttributes(instruction).stringIndex;
				if (typeof index === "number" && isLengthString(program, index)) {
					stack.edits.push({ instruction, length: stack.values.length });
					continue;
				}
			}
			stacks.delete(receiver);
		}
		for (const [receiver, { values, edits }] of stacks) {
			if (values.length !== 0 || edits.length !== fn.valueUseCount(receiver)) continue;
			for (const edit of edits) {
				const { instruction } = edit;
				const sourcePosition = fn.instructionSourcePosition(instruction);
				if ("length" in edit) {
					editor.replaceInstruction(instruction, "createNumber", [], {
						attributes: { value: edit.length },
						sourcePosition,
					});
				} else if (edit.popped === undefined) {
					editor.replaceInstruction(instruction, "createUndefined", [], {
						sourcePosition,
					});
				} else {
					// Even an unused popped value was reachable across intervening collections.
					if (fn.valueRepresentation(edit.popped) === "boxed")
						editor.insertInstruction(block, instruction, "rootUse", [edit.popped], {
							outputCount: 0,
							sourcePosition,
						});
					editor.replaceInstruction(instruction, "move", [edit.popped], {
						sourcePosition,
					});
				}
			}
		}
	}
}

function propertyBaseUse(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	operand: number,
): boolean {
	if (fn.instructionCode(instruction) < 0) return false;
	return (fn.registry.byId(fn.instructionOpcode(instruction)).accesses ?? []).some(
		(access) => access.baseOperand === operand && access.family === "object-slot",
	);
}

function effectsPermitRemoval(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	const effects = coreInstructionEffects(fn, instruction);
	return (
		!effects.mayThrow && !effects.maySuspend && !effects.mayGc && !effects.callsUserCode
	);
}

function hasRootedShapedObjectOpportunity(fn: CoreFunctionStore): boolean {
	let hasShapedObject = false;
	let hasConsumer = false;
	let exits = 0;
	for (const instruction of fn.instructionIds()) {
		const code = fn.instructionCode(instruction) | 0;
		if (code === Op.createObjectShaped) hasShapedObject = true;
		else if (
			code === Op.storePropertyStatic ||
			code === Op.loadPropertyStatic ||
			code === Op.await
		)
			hasConsumer = true;
		else if (
			code === CORE_TERMINATOR_CODES.return ||
			code === CORE_TERMINATOR_CODES.throw
		)
			exits++;
		if (hasShapedObject && (hasConsumer || exits > 1)) return true;
	}
	return false;
}

interface RootedScalarAccess {
	readonly instruction: CoreInstructionId;
	readonly block: CoreBlockId;
	readonly index: number;
	readonly key: number;
	readonly value: CoreValueId;
}

function controlValue(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CoreValueId | undefined {
	switch (fn.instructionKind(instruction)) {
		case "branch":
		case "guard":
		case "switch":
		case "return":
		case "throw":
			return instructionOperandAt(fn, instruction, 0);
		case "jump":
		case "unreachable":
			return undefined;
		case "operation":
			throw new Error(`Core instruction ${instruction} is not a terminator`);
	}
}

function scalarizeRootedLayout(
	program: CoreProgram,
	fn: CoreFunctionStore,
	layout: CoreNamedAllocationLayout,
	cannotBeHeldWeakly: (value: CoreValueId) => boolean,
	control: CoreControlFlow,
	aliases: ReadonlySet<CoreValueId>,
	operationUses: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly position: number;
	}>,
	index: CoreLocalFactIndex,
): CoreChangeSet | undefined {
	const allocationBlock = fn.instructionBlock(layout.instruction);
	if (
		fn.instructionOpcode(layout.instruction) !== Op.createObjectShaped ||
		fn.kernel.blockHandlerBlock(allocationBlock) !== undefined ||
		control.loops.some(({ blocks }) => blocks.has(allocationBlock))
	)
		return undefined;
	const allocationInstructions = [...fn.bodyInstructionIds(allocationBlock)];
	const allocationIndex = allocationInstructions.indexOf(layout.instruction);
	if (allocationIndex < 0) return undefined;
	const stores: Array<RootedScalarAccess> = [];
	const loads: Array<RootedScalarAccess> = [];
	const returns = new Map<CoreBlockId, CoreInstructionId>();
	// An awaited record escapes to the promise machinery like a returned one, so it
	// is materialized right before its await.
	const awaits = new Map<
		CoreBlockId,
		{ instruction: CoreInstructionId; index: number }
	>();
	const dominatedByAllocation = (block: CoreBlockId, locationIndex: number): boolean =>
		block === allocationBlock
			? locationIndex > allocationIndex
			: control.instructionDominatesBlock(allocationBlock, block);
	let valid = true;
	for (const block of control.reachable) {
		const terminator = fn.blockTerminator(block);
		const observed = controlValue(fn, terminator);
		if (observed !== undefined && aliases.has(observed)) {
			if (
				fn.instructionCode(terminator) !== CORE_TERMINATOR_CODES.return ||
				fn.kernel.blockHandlerBlock(block) !== undefined ||
				(block !== allocationBlock &&
					!control.instructionDominatesBlock(allocationBlock, block))
			) {
				valid = false;
				break;
			}
			returns.set(block, terminator);
		}
		const edgeStart = fn.kernel.terminatorEdgeStart(terminator);
		const edgeCount = fn.kernel.terminatorEdgeCount(terminator);
		for (let edgeOffset = 0; edgeOffset < edgeCount; edgeOffset++) {
			const edge = edgeStart + edgeOffset;
			const target = fn.kernel.terminatorEdgeBlock(edge);
			const argumentStart = fn.kernel.terminatorEdgeArgumentStart(edge);
			const argumentCount = fn.kernel.terminatorEdgeArgumentCount(edge);
			const parameterStart = fn.kernel.blockParameterStart(target);
			for (let index = 0; index < argumentCount; index++) {
				if (
					aliases.has(fn.kernel.operandAt(argumentStart + index)) &&
					!aliases.has(fn.kernel.blockParameterValue(parameterStart + index))
				) {
					valid = false;
					break;
				}
			}
			if (!valid) break;
		}
		if (!valid) break;
		const handlerBlock = fn.kernel.blockHandlerBlock(block);
		if (handlerBlock !== undefined) {
			const argumentStart = fn.kernel.blockHandlerArgumentStart(block);
			const argumentCount = fn.kernel.blockHandlerArgumentCount(block);
			const parameterStart = fn.kernel.blockParameterStart(handlerBlock);
			for (let index = 0; index < argumentCount; index++) {
				if (
					aliases.has(fn.kernel.handlerArgumentAt(argumentStart + index)) &&
					!aliases.has(fn.kernel.blockParameterValue(parameterStart + 1 + index))
				) {
					valid = false;
					break;
				}
			}
			if (!valid) break;
		}
	}
	if (!valid) return undefined;
	for (const { instruction, position } of operationUses) {
		const rawBlock = index.locationBlocks[instruction]!;
		if (rawBlock < 0) continue;
		const block = rawBlock as CoreBlockId;
		if (!control.reachable.has(block)) continue;
		const locationIndex = index.locationIndices[instruction]!;
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (
			position === 0 &&
			(opcode === Op.move || opcode === Op.throwIfTdz || opcode === Op.rootUse)
		)
			continue;
		if (position === 0 && opcode === Op.await) {
			if (
				fn.kernel.blockHandlerBlock(block) !== undefined ||
				awaits.has(block) ||
				!dominatedByAllocation(block, locationIndex)
			) {
				valid = false;
				break;
			}
			awaits.set(block, { instruction, index: locationIndex });
			continue;
		}
		const stringIndex = fn.instructionAttributes(instruction).stringIndex;
		const mode =
			opcode === Op.loadPropertyStatic
				? "read"
				: opcode === Op.storePropertyStatic
					? "write"
					: undefined;
		const key =
			position === 0 &&
			mode !== undefined &&
			typeof stringIndex === "number" &&
			layout.keys.includes(stringIndex)
				? stringIndex
				: undefined;
		const accessValue =
			mode === "read"
				? instructionResultAt(fn, instruction, 0)
				: instructionOperandAt(fn, instruction, 1);
		if (
			key === undefined ||
			accessValue === undefined ||
			!dominatedByAllocation(block, locationIndex)
		) {
			valid = false;
			break;
		}
		(mode === "read" ? loads : stores).push({
			instruction,
			block,
			index: locationIndex,
			key,
			value: accessValue,
		});
	}
	if (!valid) return undefined;
	if (new Set(stores.map(({ instruction }) => instruction)).size !== stores.length)
		return undefined;
	if (new Set(loads.map(({ instruction }) => instruction)).size !== loads.length)
		return undefined;

	const accessBlocks = new Set<CoreBlockId>(
		[...stores, ...loads].map(({ block }) => block),
	);
	const useBlocks = new Set([...accessBlocks, ...returns.keys(), ...awaits.keys()]);
	// The awaited record is the only copy left, so nothing may read or write the
	// record's fields after its await.
	for (const [block, site] of awaits) {
		if (
			returns.has(block) ||
			[...stores, ...loads].some(
				(access) => access.block === block && access.index > site.index,
			)
		)
			return undefined;
		const seen = new Set<CoreBlockId>();
		const worklist = (control.successors[block] ?? []).map((edge) =>
			control.edges.to(edge),
		);
		while (worklist.length > 0) {
			const next = worklist.pop()!;
			if (seen.has(next)) continue;
			if (useBlocks.has(next)) return undefined;
			seen.add(next);
			for (const edge of control.successors[next] ?? [])
				worklist.push(control.edges.to(edge));
		}
	}
	// Without an access to remove, a rewrite only moves the allocation to its sites. It
	// has to take the allocation off some path to an exit: otherwise it just copies the
	// allocation, and one already in its site's block would be rewritten forever.
	const siteBlocks = new Set([...returns.keys(), ...awaits.keys()]);
	if (stores.length === 0 && loads.length === 0) {
		if (siteBlocks.size === 0 || siteBlocks.has(allocationBlock)) return undefined;
		const seen = new Set<CoreBlockId>([allocationBlock]);
		const worklist = [allocationBlock];
		let avoidsEverySite = false;
		while (worklist.length > 0 && !avoidsEverySite) {
			const block = worklist.pop()!;
			const code = fn.instructionCode(fn.blockTerminator(block));
			if (
				code === CORE_TERMINATOR_CODES.return ||
				(code === CORE_TERMINATOR_CODES.throw &&
					fn.kernel.blockHandlerBlock(block) === undefined)
			)
				avoidsEverySite = true;
			for (const edge of control.successors[block] ?? []) {
				const next = control.edges.to(edge);
				if (seen.has(next) || siteBlocks.has(next)) continue;
				seen.add(next);
				worklist.push(next);
			}
		}
		if (!avoidsEverySite) return undefined;
	}

	const blocks = new Set<CoreBlockId>(useBlocks);
	const worklist = [...blocks];
	while (worklist.length > 0 && valid) {
		const block = worklist.pop()!;
		if (block === allocationBlock) continue;
		for (const edge of control.predecessors[block] ?? []) {
			if (
				control.edges.from(edge) !== allocationBlock &&
				!control.instructionDominatesBlock(allocationBlock, control.edges.from(edge))
			) {
				valid = false;
				break;
			}
			if (!blocks.has(control.edges.from(edge))) {
				blocks.add(control.edges.from(edge));
				worklist.push(control.edges.from(edge));
			}
		}
	}
	if (
		!valid ||
		control.irreducibleCycles.some(({ blocks: cycle }) =>
			[...cycle].some((block) => blocks.has(block)),
		)
	)
		return undefined;

	const representationByKey = new Map<number, CoreRepresentation>();
	for (const [index, key] of layout.keys.entries()) {
		const values = [
			layout.initialValues[index]!,
			...stores.filter((store) => store.key === key).map(({ value }) => value),
		];
		const representation = fn.valueRepresentation(values[0]!);
		representationByKey.set(
			key,
			values.every((value) => fn.valueRepresentation(value) === representation)
				? representation
				: values.every((value) => {
							const representation = fn.valueRepresentation(value);
							return representation === "i32" || representation === "f64";
					  })
					? "f64"
					: "boxed",
		);
	}
	const hasWeaklyHoldableOccupant = [
		...layout.initialValues,
		...stores.map(({ value }) => value),
	].some((value) => !cannotBeHeldWeakly(value));
	// The index past which a block no longer needs the fields, unless a successor does.
	const lastUse = (block: CoreBlockId, length: number): number =>
		returns.has(block)
			? length
			: (awaits.get(block)?.index ??
				Math.max(
					-1,
					...stores.filter((store) => store.block === block).map(({ index }) => index),
					...loads.filter((load) => load.block === block).map(({ index }) => index),
				));
	if (hasWeaklyHoldableOccupant && siteBlocks.size === 0) {
		const accesses = new Set([
			...stores.map(({ instruction }) => instruction),
			...loads.map(({ instruction }) => instruction),
		]);
		const hasRelevantSafepoint = [...blocks].some((block) => {
			const instructions = [...fn.bodyInstructionIds(block)];
			const start = block === allocationBlock ? allocationIndex + 1 : 0;
			const lastAccess = lastUse(block, instructions.length);
			const liveIntoSuccessor = (control.successors[block] ?? []).some((edge) =>
				blocks.has(control.edges.to(edge)),
			);
			return instructions.some((instruction, index) => {
				if (
					index < start ||
					accesses.has(instruction) ||
					(index >= lastAccess && !liveIntoSuccessor)
				)
					return false;
				const effects = coreInstructionEffects(fn, instruction);
				return effects.mayGc || effects.maySuspend;
			});
		});
		if (!hasRelevantSafepoint) return undefined;
	}
	const editor = CoreEditor.open(program, fn.id);
	const handlerTargets = new Set(
		[...control.reachable].flatMap((block) => {
			const handler = fn.kernel.blockHandlerBlock(block);
			return handler === undefined ? [] : [handler];
		}),
	);
	const fieldParameters = new Map<CoreBlockId, Map<number, CoreValueId>>();
	for (const block of blocks) {
		if (block === allocationBlock) continue;
		const predecessors = control.predecessors[block] ?? [];
		const handler = fn.kernel.blockHandlerBlock(block);
		// An exception edge cannot convert a representation, so a block that hands the
		// fields to its handler takes them as parameters of the fields' representations.
		if (
			predecessors.length === 1 &&
			control.edges.kind(predecessors[0]!) === "ordinary" &&
			!handlerTargets.has(block) &&
			(handler === undefined || !blocks.has(handler))
		)
			continue;
		const fields = new Map<number, CoreValueId>();
		for (const key of layout.keys) {
			fields.set(
				key,
				editor.appendBlockParameter(block, {
					representation: representationByKey.get(key)!,
				}),
			);
		}
		fieldParameters.set(block, fields);
	}

	// A block's exception edge hands its handler the fields as they were on entry. A
	// store that a throw or code able to throw follows in a handled block therefore ends
	// the block, and the rest continues in a block whose edge carries the fields after
	// the store. The record's own accesses become plain values and cannot throw, so a
	// later store of the record takes over the split.
	const storeInstructions = new Set(stores.map(({ instruction }) => instruction));
	const loadInstructions = new Set(loads.map(({ instruction }) => instruction));
	const splitStores = new Set<CoreInstructionId>();
	for (const store of stores) {
		const handler = fn.kernel.blockHandlerBlock(store.block);
		if (handler === undefined || !fieldParameters.has(handler)) continue;
		let split =
			fn.instructionCode(fn.blockTerminator(store.block)) === CORE_TERMINATOR_CODES.throw;
		const later = [...fn.bodyInstructionIds(store.block)].slice(store.index + 1);
		for (const instruction of later) {
			if (storeInstructions.has(instruction)) {
				split = false;
				break;
			}
			if (
				!loadInstructions.has(instruction) &&
				coreInstructionEffects(fn, instruction).mayThrow
			) {
				split = true;
				break;
			}
		}
		if (split) splitStores.add(store.instruction);
	}
	const splitFields = new Map<CoreInstructionId, Map<number, CoreValueId>>();
	const storesByInstruction = new Map(stores.map((store) => [store.instruction, store]));
	const loadsByInstruction = new Map(loads.map((load) => [load.instruction, load]));
	const replacements = new Map<CoreValueId, CoreValueId>();
	const resolve = (value: CoreValueId): CoreValueId => {
		const seen = new Set<CoreValueId>();
		let current = value;
		while (!seen.has(current)) {
			seen.add(current);
			const next = replacements.get(current);
			if (next === undefined) break;
			current = next;
		}
		return current;
	};
	const entryFields = new Map<CoreBlockId, Map<number, CoreValueId>>();
	const exitFields = new Map<CoreBlockId, Map<number, CoreValueId>>();
	const rootsBefore = new Map<CoreInstructionId, ReadonlyArray<CoreValueId>>();
	const rootsAfter = new Map<CoreInstructionId, ReadonlyArray<CoreValueId>>();
	const retainBefore = (
		instruction: CoreInstructionId,
		values: ReadonlyArray<CoreValueId>,
	): void => {
		const roots = [...new Set(values.map(resolve))].filter(
			(value) => !cannotBeHeldWeakly(value),
		);
		if (roots.length > 0) rootsBefore.set(instruction, roots);
	};
	retainBefore(layout.instruction, layout.initialValues);
	for (const block of control.reversePostorder) {
		if (!blocks.has(block)) continue;
		const parameters = fieldParameters.get(block);
		const current =
			block === allocationBlock
				? new Map(
						layout.keys.map((key, index) => [key, layout.initialValues[index]!] as const),
					)
				: parameters !== undefined
					? new Map(parameters)
					: new Map(exitFields.get(control.edges.from(control.predecessors[block]![0]!)));
		entryFields.set(block, new Map(current));
		const instructions = [...fn.bodyInstructionIds(block)];
		const start = block === allocationBlock ? allocationIndex + 1 : 0;
		const lastAccess = lastUse(block, instructions.length);
		const liveIntoSuccessor = (control.successors[block] ?? []).some((edge) =>
			blocks.has(control.edges.to(edge)),
		);
		for (let index = start; index < instructions.length; index++) {
			const instruction = instructions[index]!;
			const store = storesByInstruction.get(instruction);
			if (store !== undefined) {
				// An elided store still holds its old occupant and RHS through RHS evaluation.
				retainBefore(instruction, [current.get(store.key)!, store.value]);
				current.set(store.key, resolve(store.value));
				if (splitStores.has(instruction)) splitFields.set(instruction, new Map(current));
				continue;
			}
			const load = loadsByInstruction.get(instruction);
			if (load !== undefined) {
				const source = current.get(load.key);
				if (source !== undefined) replacements.set(load.value, resolve(source));
				continue;
			}
			if (index >= lastAccess && !liveIntoSuccessor) continue;
			const effects = coreInstructionEffects(fn, instruction);
			if (!effects.mayGc && !effects.maySuspend) continue;
			const values = [
				...new Set(
					[...current.values()].map(resolve).filter(
						(value) =>
							!cannotBeHeldWeakly(value) &&
							(effects.maySuspend ||
								!(() => {
									const operandStart = fn.kernel.instructionOperandStart(instruction);
									const operandCount = fn.kernel.instructionOperandCount(instruction);
									for (let index = 0; index < operandCount; index++) {
										if (fn.kernel.operandAt(operandStart + index) === value) return true;
									}
									return false;
								})()),
					),
				),
			];
			if (values.length > 0) rootsAfter.set(instruction, values);
		}
		exitFields.set(block, new Map(current));
	}
	for (const block of blocks) {
		const terminator = fn.blockTerminator(block);
		const exit = exitFields.get(block)!;
		const edgeValues = new Map<CoreValueId, Map<CoreRepresentation, CoreValueId>>();
		const edgeValue = (
			value: CoreValueId,
			representation: CoreRepresentation,
		): CoreValueId => {
			if (fn.valueRepresentation(value) === representation) return value;
			if (
				representation !== "boxed" &&
				!(representation === "f64" && fn.valueRepresentation(value) === "i32")
			) {
				throw new Error("Virtual object field edge requires an unsupported conversion");
			}
			const representations = edgeValues.get(value);
			const existing = representations?.get(representation);
			if (existing !== undefined) return existing;
			const converted = editor.appendInstruction(block, "move", [value], {
				outputRepresentations: [representation],
			}).outputs[0]!;
			const cached = representations ?? new Map<CoreRepresentation, CoreValueId>();
			cached.set(representation, converted);
			edgeValues.set(value, cached);
			return converted;
		};
		editor.replaceTerminator(
			block,
			replaceTerminatorEdges(fn, terminator, (edge) => {
				const parameters = fieldParameters.get(edge.block);
				return parameters === undefined
					? edge
					: {
							block: edge.block,
							arguments: [
								...edge.arguments,
								...layout.keys.map((key) => {
									const value = resolve(exit.get(key)!);
									return edgeValue(value, representationByKey.get(key)!);
								}),
							],
						};
			}),
		);
		const handlerBlock = fn.kernel.blockHandlerBlock(block);
		if (handlerBlock !== undefined && fieldParameters.has(handlerBlock)) {
			const entry = entryFields.get(block)!;
			const arguments_: Array<CoreValueId> = [];
			const argumentStart = fn.kernel.blockHandlerArgumentStart(block);
			const argumentCount = fn.kernel.blockHandlerArgumentCount(block);
			for (let index = 0; index < argumentCount; index++)
				arguments_.push(fn.kernel.handlerArgumentAt(argumentStart + index));
			for (const key of layout.keys) arguments_.push(resolve(entry.get(key)!));
			editor.setHandler(block, handlerBlock, arguments_);
		}
		if (handlerBlock === undefined) continue;
		const instructions = [...fn.bodyInstructionIds(block)];
		let segment = block;
		for (const [index, instruction] of instructions.entries()) {
			const fields = splitFields.get(instruction);
			if (fields === undefined) continue;
			const next = editor.createBlock();
			const argumentStart = fn.kernel.blockHandlerArgumentStart(block);
			const argumentCount = fn.kernel.blockHandlerArgumentCount(block);
			const arguments_: Array<CoreValueId> = [];
			for (let offset = 0; offset < argumentCount - layout.keys.length; offset++)
				arguments_.push(fn.kernel.handlerArgumentAt(argumentStart + offset));
			for (const moved of instructions.slice(index + 1))
				if (fn.instructionBlock(moved) === segment) editor.moveInstruction(moved, next);
			for (const key of layout.keys) {
				const value = resolve(fields.get(key)!);
				const representation = representationByKey.get(key)!;
				arguments_.push(
					fn.valueRepresentation(value) === representation
						? value
						: editor.appendInstruction(segment, "move", [value], {
								outputRepresentations: [representation],
							}).outputs[0]!,
				);
			}
			editor.setHandler(next, handlerBlock, arguments_);
			editor.setTerminator(next, coreTerminatorInput(fn, fn.blockTerminator(segment)));
			editor.replaceTerminator(segment, {
				kind: "jump",
				edge: { block: next, arguments: [] },
				sourcePosition: fn.instructionSourcePosition(instruction),
			});
			segment = next;
		}
	}

	for (const [instruction, values] of rootsBefore)
		editor.insertInstruction(
			fn.instructionBlock(instruction),
			instruction,
			"rootUse",
			values.map(resolve),
			{ outputCount: 0 },
		);
	for (const [instruction, values] of rootsAfter) {
		editor.insertInstruction(
			fn.instructionBlock(instruction),
			fn.instructionNext(instruction),
			"rootUse",
			values.map(resolve),
			{ outputCount: 0 },
		);
	}
	for (const load of loads) {
		const source = resolve(replacements.get(load.value)!);
		if (fn.valueRepresentation(source) === fn.valueRepresentation(load.value)) {
			editor.replaceValueUses(load.value, source);
			removeInstructionAndOwnedProof(editor, fn, load.instruction);
		} else {
			const proof = fn.instructionEffectRefinement(load.instruction)?.proof;
			editor.replaceInstruction(load.instruction, "move", [source], {
				sourcePosition: fn.instructionSourcePosition(load.instruction),
			});
			removeUnsharedProof(editor, fn, proof);
		}
	}
	for (const store of stores)
		removeInstructionAndOwnedProof(editor, fn, store.instruction);
	for (const [block, terminator] of returns) {
		const current = exitFields.get(block)!;
		const materialized = editor.appendInstruction(
			block,
			"createObjectShaped",
			layout.keys.map((key) => resolve(current.get(key)!)),
			{
				attributes: fn.instructionAttributes(layout.instruction),
				sourcePosition: fn.instructionSourcePosition(terminator),
			},
		).outputs[0]!;
		editor.replaceTerminator(block, { kind: "return", value: materialized });
	}
	for (const [block, site] of awaits) {
		const current = exitFields.get(block)!;
		const materialized = editor.insertInstruction(
			block,
			site.instruction,
			"createObjectShaped",
			layout.keys.map((key) => resolve(current.get(key)!)),
			{
				attributes: fn.instructionAttributes(layout.instruction),
				sourcePosition: fn.instructionSourcePosition(site.instruction),
			},
		).outputs[0]!;
		editor.replaceOperands(site.instruction, [materialized]);
	}
	editor.replaceInstruction(layout.instruction, "createUndefined", [], {
		sourcePosition: fn.instructionSourcePosition(layout.instruction),
	});
	return editor.commit();
}

const scalarizeRootedContainedObjects: CoreFunctionPass = {
	name: "scalarize-rooted-contained-objects",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: ["createObjectShaped"],
	admission: {
		predicate:
			"shaped-object allocation with an own-slot access, an await, or more than one exit",
		hasOpportunity({ program, function: functionId }) {
			return hasRootedShapedObjectOpportunity(program.function(functionId));
		},
	},
	requiredAnalyses: [CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, CORE_LOCAL_FACT_BUNDLE_ANALYSIS],
	wakesOn: [
		"body",
		"cfg",
		"exceptionFlow",
		"memoryEffects",
		"normalResults",
		"representations",
	],
	changes: { cfg: true, calls: true, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const facts = context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS);
		const provenance = facts.provenance;
		const control = context.analysis(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS).exceptional();
		const cannotBeHeldWeakly = (value: CoreValueId): boolean =>
			provenance.cannotBeHeldWeakly(value) ||
			compilerValueKindCannotBeHeldWeakly(facts.valueKinds.kindMask(value));
		for (const layout of provenance.layouts) {
			if (layout.kind !== "named-slots") continue;
			if (provenance.allocationOf(layout.result) !== layout) continue;
			const root = facts.roots.get(layout.result) ?? layout.result;
			const aliases = facts.index.valuesByRoot.get(root);
			if (aliases === undefined) continue;
			const changes = scalarizeRootedLayout(
				program,
				fn,
				layout,
				cannotBeHeldWeakly,
				control,
				new Set(aliases),
				facts.index.uses.get(root) ?? [],
				facts.index,
			);
			if (changes !== undefined) return changes;
		}
		return undefined;
	},
};

type CoreAggregateCellContent = "uninitialized" | "boxed" | "i32" | "f64" | "boolean";

function aggregateCellContent(
	representation: CoreRepresentation,
): CoreAggregateCellContent {
	return representation === "i32" ||
		representation === "f64" ||
		representation === "boolean"
		? representation
		: "boxed";
}

function joinAggregateCellContent(
	left: CoreAggregateCellContent,
	right: CoreAggregateCellContent,
): CoreAggregateCellContent {
	if (left === "uninitialized") return right;
	if (right === "uninitialized" || left === right) return left;
	if ((left === "i32" || left === "f64") && (right === "i32" || right === "f64"))
		return "f64";
	return "boxed";
}

const refineStackObjectCellRepresentations: CoreFunctionPass = {
	name: "refine-stack-object-cell-representations",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: ["createObjectShaped"],
	admission: {
		predicate: "shaped allocation with a boxed static-slot load or store consumer",
		hasOpportunity({ program, function: functionId }) {
			return hasStackCellRepresentationConsumer(program.function(functionId));
		},
	},
	requiredAnalyses: [
		CORE_LOCAL_STACK_OBJECT_PROOFS_ANALYSIS,
		CORE_LOCAL_VALUE_KIND_ANALYSIS,
	],
	wakesOn: ["body", "facts", "normalResults", "representations", "specializationInputs"],
	changes: { cfg: false, calls: false, facts: false, representations: true },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const proofs = context.analysis(CORE_LOCAL_STACK_OBJECT_PROOFS_ANALYSIS);
		// A lend boxes the fields for the call, so it keeps their representations free.
		const candidates = proofs.proofs.filter(
			(candidate) =>
				candidate.mode === "activation-local" &&
				candidate.materializations.every(({ kind }) => kind === "lend"),
		);
		if (candidates.length === 0) return undefined;
		const kinds = context.analysis(CORE_LOCAL_VALUE_KIND_ANALYSIS);
		const controlFlowUses = coreValueControlFlowUseMask(fn);
		const refinements = new Map<CoreValueId, "i32" | "f64" | "boolean">();
		const canRefine = (
			value: CoreValueId,
			representation: "i32" | "f64" | "boolean",
			seen: ReadonlySet<CoreValueId> = new Set(),
		): boolean => {
			if (fn.valueRepresentation(value) === representation) return true;
			if (controlFlowUses[value] !== 0) return false;
			if (seen.has(value)) return false;
			if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
			const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
			const opcode = fn.instructionOpcode(definition) | 0;
			if (
				(opcode === Op.binary || opcode === Op.unary) &&
				(representation === "i32" || representation === "f64")
			) {
				const start = fn.kernel.instructionOperandStart(definition);
				const count = fn.kernel.instructionOperandCount(definition);
				for (let index = 0; index < count; index++) {
					const inputRepresentation = fn.valueRepresentation(
						fn.kernel.operandAt(start + index),
					);
					if (inputRepresentation !== "i32" && inputRepresentation !== "f64")
						return false;
				}
			}
			if (opcode !== Op.move) return true;
			const source = instructionOperandAt(fn, definition, 0);
			return source === undefined
				? false
				: canRefine(source, representation, new Set([...seen, value]));
		};
		const cellContent = (value: CoreValueId): CoreAggregateCellContent => {
			const representation = aggregateCellContent(fn.valueRepresentation(value));
			if (representation !== "boxed") return representation;
			const content = (() => {
				switch (kinds.exactScalar(value)) {
					case "int32":
						return "i32";
					case "number":
						return "f64";
					case "boolean":
						return "boolean";
					case "string":
					case undefined:
						return "boxed";
				}
			})();
			return content === "boxed" || !canRefine(value, content) ? "boxed" : content;
		};
		for (const candidate of candidates) {
			const contents = new Array<CoreAggregateCellContent>(candidate.slotCount).fill(
				"uninitialized",
			);
			const allocationOperandStart = fn.kernel.instructionOperandStart(
				candidate.allocation,
			);
			const allocationOperandCount = fn.kernel.instructionOperandCount(
				candidate.allocation,
			);
			for (let slot = 0; slot < allocationOperandCount; slot++) {
				if (slot >= contents.length) break;
				const value = fn.kernel.operandAt(allocationOperandStart + slot);
				contents[slot] = joinAggregateCellContent(contents[slot]!, cellContent(value));
			}
			for (const access of candidate.accesses) {
				if (fn.instructionOpcode(access.instruction) !== Op.storePropertyStatic) {
					continue;
				}
				const value = instructionOperandAt(fn, access.instruction, 1);
				if (value === undefined) continue;
				contents[access.slot] = joinAggregateCellContent(
					contents[access.slot]!,
					cellContent(value),
				);
			}
			for (let index = 0; index < allocationOperandCount; index++) {
				const value = fn.kernel.operandAt(allocationOperandStart + index);
				const content = cellContent(value);
				if (
					(content === "i32" || content === "f64" || content === "boolean") &&
					canRefine(value, content)
				) {
					refinements.set(value, content);
				}
			}
			for (const access of candidate.accesses) {
				if (fn.instructionOpcode(access.instruction) !== Op.storePropertyStatic) {
					continue;
				}
				const value = instructionOperandAt(fn, access.instruction, 1);
				const content = value === undefined ? undefined : cellContent(value);
				if (
					value !== undefined &&
					(content === "i32" || content === "f64" || content === "boolean") &&
					canRefine(value, content)
				) {
					refinements.set(value, content);
				}
			}
			for (const access of candidate.accesses) {
				if (fn.instructionOpcode(access.instruction) !== Op.loadPropertyStatic) {
					continue;
				}
				const result = instructionResultAt(fn, access.instruction, 0);
				const content = contents[access.slot];
				if (
					result !== undefined &&
					fn.valueRepresentation(result) === "boxed" &&
					(content === "i32" || content === "f64" || content === "boolean") &&
					canRefine(result, content)
				) {
					refinements.set(result, content);
				}
			}
		}
		if (refinements.size === 0) return undefined;
		const editor = CoreEditor.open(program, item.function);
		for (const [value, representation] of refinements) {
			editor.setValueRepresentation(value, representation);
		}
		return editor.commit();
	},
};

/** A store that fills a fresh array without using it as a key or value. */
function arrayInitializer(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	array: CoreValueId,
): boolean {
	return (
		fn.instructionCode(instruction) === Op.defineProperty &&
		instructionOperandAt(fn, instruction, 0) === array &&
		instructionOperandAt(fn, instruction, 1) !== array &&
		instructionOperandAt(fn, instruction, 2) !== array
	);
}

function conditionalObjectAllocationDestination(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CoreBlockId | undefined {
	if (
		fn.instructionCode(instruction) < 0 ||
		!["createObjectShaped", "createArray", "callKnown", "createFunction"].includes(
			fn.instructionOpcodeName(instruction),
		)
	)
		return undefined;
	const array = fn.instructionOpcode(instruction) === Op.createArray;
	if (fn.instructionOpcode(instruction) === Op.callKnown) {
		const attributes = fn.instructionAttributes(instruction);
		if (
			attributes.argumentMode !== undefined ||
			(attributes.operation !== "Object" &&
				(!attributes.construct ||
					!["Boolean", "Number", "String"].includes(attributes.operation as string)))
		)
			return undefined;
	}
	const source = fn.instructionBlock(instruction);
	if (
		fn.kernel.blockHandlerBlock(source) !== undefined ||
		fn.instructionCode(fn.blockTerminator(source)) !== CORE_TERMINATOR_CODES.branch
	)
		return undefined;
	const result = instructionResultAt(fn, instruction, 0)!;
	if (fn.kernel.valueHandlerUseCount(result) !== 0) return undefined;
	let destination: CoreBlockId | undefined;
	for (
		let use = fn.kernel.valueFirstUse(result);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		const user = fn.kernel.useInstruction(use);
		const block = fn.instructionBlock(user);
		if (array && block === source && arrayInitializer(fn, user, result)) continue;
		if (block === source || (destination !== undefined && block !== destination)) {
			return undefined;
		}
		destination = block;
	}
	return destination === undefined ||
		destination === fn.entry ||
		fn.kernel.blockHandlerBlock(destination) !== undefined
		? undefined
		: destination;
}

const sinkConditionalObjectAllocations: CoreFunctionPass = {
	name: "sink-conditional-object-allocations",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_BRANCHES,
	requiredFunctionOpcodesAny: [
		"createObjectShaped",
		"createArray",
		"callKnown",
		"createFunction",
	],
	admission: {
		predicate:
			"shaped object, fresh array, primitive wrapper or closure used only after a branch",
		hasOpportunity({ program, function: functionId }) {
			const fn = program.function(functionId);
			for (const instruction of fn.instructionIds()) {
				if (conditionalObjectAllocationDestination(fn, instruction) !== undefined)
					return true;
			}
			return false;
		},
	},
	requiredAnalyses: [
		CORE_CONTROL_FLOW_BUNDLE_ANALYSIS,
		CORE_LOCAL_VALUE_KIND_ANALYSIS,
		CORE_STATIC_VALUE_ANALYSIS,
	],
	wakesOn: ["body", "cfg", "exceptionFlow", "facts", "normalResults", "representations"],
	changes: { cfg: false, calls: true, facts: false, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		const control = context.analysis(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS).exceptional();
		const kinds = context.analysis(CORE_LOCAL_VALUE_KIND_ANALYSIS);
		const factSubjects = new Set<CoreValueId>();
		const factInstructions = new Set<CoreInstructionId>();
		for (const factId of fn.factIds()) {
			for (const claim of fn.fact(factId).claims) {
				if (claim.kind === "effect") factInstructions.add(claim.instruction);
				else factSubjects.add(claim.subject);
			}
		}
		for (const instruction of fn.instructionIds()) {
			const destination = conditionalObjectAllocationDestination(fn, instruction);
			if (
				destination === undefined ||
				fn.instructionEffectRefinement(instruction) !== undefined ||
				factInstructions.has(instruction)
			)
				continue;
			const source = fn.instructionBlock(instruction);
			if (!control.reachable.has(source)) continue;
			const result = instructionResultAt(fn, instruction, 0)!;
			if (factSubjects.has(result)) continue;
			let eligible = true;
			const incoming = control.predecessors[destination] ?? [];
			// A unique incoming edge keeps one object identity per original execution, even in loops.
			if (
				incoming.length !== 1 ||
				control.edges.from(incoming[0]!) !== source ||
				control.edges.kind(incoming[0]!) !== "ordinary"
			)
				continue;
			const operandStart = fn.kernel.instructionOperandStart(instruction);
			const operandCount = fn.kernel.instructionOperandCount(instruction);
			let scalarStart = 0;
			if (fn.instructionOpcode(instruction) === Op.callKnown) {
				const world = context.compilationContext.facts.world;
				if (world.primordialPolicy !== "locked" || world.realms || operandCount < 2)
					continue;
				const attributes = fn.instructionAttributes(instruction);
				const operation = attributes.operation;
				const values = context.analysis(CORE_STATIC_VALUE_ANALYSIS);
				if (attributes.construct) {
					const target = values.queryAt(fn.kernel.operandAt(operandStart), instruction);
					if (target.kind !== "known" || target.canonical !== operation) continue;
					scalarStart = 1;
				} else {
					const receiver = values.queryAt(fn.kernel.operandAt(operandStart), instruction);
					if (receiver.kind !== "known" || receiver.brand !== "undefined") continue;
					scalarStart = 1;
				}
				const payload = kinds.scalarKind(fn.kernel.operandAt(operandStart + 1));
				if (
					payload === undefined ||
					(operation === "Number" && payload !== "number") ||
					(operation === "String" && payload !== "string")
				)
					continue;
			}
			// Keeping object or symbol fields live longer can change weak-reference observations.
			for (let index = scalarStart; index < operandCount; index++) {
				if (
					!compilerValueKindCannotBeHeldWeakly(
						kinds.kindMask(fn.kernel.operandAt(operandStart + index)),
					)
				) {
					eligible = false;
					break;
				}
			}
			const closure = fn.instructionOpcode(instruction) === Op.createFunction;
			const initializers: Array<CoreInstructionId> = [];
			for (
				let next = fn.instructionNext(instruction);
				eligible && next !== undefined && fn.instructionCode(next) >= 0;
				next = fn.instructionNext(next)
			) {
				if (
					fn.instructionOpcode(instruction) === Op.createArray &&
					arrayInitializer(fn, next, result)
				) {
					initializers.push(next);
					if (
						fn.instructionEffectRefinement(next) !== undefined ||
						factInstructions.has(next) ||
						!compilerValueKindCannotBeHeldWeakly(
							kinds.kindMask(instructionOperandAt(fn, next, 1)!),
						) ||
						!compilerValueKindCannotBeHeldWeakly(
							kinds.kindMask(instructionOperandAt(fn, next, 2)!),
						)
					)
						eligible = false;
				}
				const opcode = fn.instructionOpcodeName(next);
				// A closure binds the scope chain current at its creation.
				if (
					coreInstructionEffects(fn, next).maySuspend ||
					(closure && (opcode.startsWith("env") || opcode.startsWith("with")))
				)
					eligible = false;
			}
			if (!eligible) continue;
			const editor = CoreEditor.open(program, item.function);
			const anchor = coreInstructionId(fn.kernel.blockFirstInstruction(destination));
			for (const moved of [instruction, ...initializers])
				editor.moveInstruction(moved, destination, anchor);
			return editor.commit();
		}
		return undefined;
	},
};

const scalarReplaceContainedAggregates: CoreFunctionPass = {
	name: "scalar-replace-contained-aggregates",
	stage: "memory",
	admission: {
		predicate: "removable exact read, unused allocation or fresh property consumer",
		hasOpportunity({ program, function: functionId }) {
			return hasAggregateScalarReplacementConsumer(program.function(functionId));
		},
	},
	requiredAnalyses: [
		CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS,
		CORE_LOCAL_FACT_BUNDLE_ANALYSIS,
		CORE_LOCAL_VALUE_KIND_ANALYSIS,
	],
	wakesOn: ["body", "memoryEffects", "facts", "normalResults"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: PROVENANCE_BUDGET,
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		let memory: CoreMemoryVersions | undefined;
		let sources: CoreMemoryValueSources | undefined;
		let localFacts: CoreLocalFactBundle | undefined;
		const facts = () =>
			(localFacts ??= context.analysis(CORE_LOCAL_FACT_BUNDLE_ANALYSIS));
		const provenance = () => facts().provenance;
		let kinds: CoreValueKindAnalysis | undefined;
		const allocations: Array<CoreInstructionId> = [];
		const lifetimeIndependent = (value: CoreValueId): boolean => {
			if (
				provenance().cannotBeHeldWeakly(value) ||
				compilerValueKindCannotBeHeldWeakly(
					(kinds ??= context.analysis(CORE_LOCAL_VALUE_KIND_ANALYSIS)).kindMask(value),
				)
			)
				return true;
			const root = facts().roots.get(value) ?? value;
			if (fn.kernel.valueDefinitionKind(root) !== 1) return false;
			const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(root));
			const opcode = fn.instructionCode(definition) | 0;
			if (opcode < 0) return false;
			// Locked primordial edges root these identities independently of private containers.
			return opcode === Op.loadPrimordial;
		};
		const replacements = new Map<
			CoreInstructionId,
			{
				readonly result: CoreValueId;
				readonly value: CoreValueId;
				readonly kind: "eliminate" | "box";
			}
		>();
		for (const instruction of fn.instructionIds()) {
			if (
				fn.instructionCode(instruction) >= 0 &&
				fn.registry.byId(fn.instructionOpcode(instruction)).allocation !== undefined
			)
				allocations.push(instruction);
			if (fn.instructionCode(instruction) < 0 || !effectsPermitRemoval(fn, instruction))
				continue;
			if (fn.kernel.instructionResultCount(instruction) !== 1) continue;
			const output = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
			for (const access of coreMemoryAccesses(fn, instruction, {
				ownCell(base, key, mode) {
					const resolved = provenance().ownCell(base, key, mode);
					return resolved === undefined
						? undefined
						: { allocation: resolved.layout.instruction, cell: resolved.cell };
				},
			})) {
				if (
					access.mode !== "read" ||
					!coreMemoryLocationIsExact(access.location) ||
					!(sources ??= CoreMemoryValueSources.forFunction(fn)).maySupply(access.location)
				)
					continue;
				const value = (memory ??= context.analysis(
					CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS,
				)).valueForRead(instruction, access.location);
				if (value === undefined || value === output) continue;
				const sourceRepresentation = fn.valueRepresentation(value);
				const destinationRepresentation = fn.valueRepresentation(output);
				if (sourceRepresentation === destinationRepresentation) {
					replacements.set(instruction, {
						result: output,
						value,
						kind: "eliminate",
					});
				} else if (
					destinationRepresentation === "boxed" &&
					(sourceRepresentation === "f64" ||
						sourceRepresentation === "i32" ||
						sourceRepresentation === "boolean")
				) {
					replacements.set(instruction, { result: output, value, kind: "box" });
				}
			}
		}
		const removableStores = new Set<CoreInstructionId>();
		const removableAllocations = new Set<CoreInstructionId>();
		for (const allocation of allocations) {
			const layout = provenance().layout(allocation);
			if (layout === undefined) continue;
			if (
				fn.kernel.blockHandlerBlock(fn.instructionBlock(allocation)) !== undefined &&
				coreInstructionEffects(fn, allocation).mayThrow
			)
				continue;
			if (provenance().escape(layout.instruction) !== "contained") continue;
			const initialValues = layout.kind === "named-slots" ? layout.initialValues : [];
			if (initialValues.some((value) => !lifetimeIndependent(value))) continue;
			let removable = true;
			const stores: Array<CoreInstructionId> = [];
			const uses = new Map<
				string,
				{ readonly instruction: CoreInstructionId; readonly operand: number }
			>();
			for (const value of facts().index.valuesByRoot.get(
				facts().roots.get(layout.result) ?? layout.result,
			) ?? []) {
				if (provenance().allocationOf(value)?.instruction !== layout.instruction)
					continue;
				let use = fn.kernel.valueFirstUse(value);
				while (use >= 0) {
					const instruction = fn.kernel.useInstruction(use);
					const operand = fn.kernel.useOperand(use);
					uses.set(`${instruction}:${operand}`, { instruction, operand });
					use = fn.kernel.useNext(use);
				}
			}
			for (const use of uses.values()) {
				if (
					fn.instructionCode(use.instruction) >= 0 &&
					(fn.instructionOpcode(use.instruction) === Op.rootUse ||
						(use.operand === 0 &&
							["move", "throwIfTdz"].includes(fn.instructionOpcodeName(use.instruction))))
				)
					continue;
				if (!propertyBaseUse(fn, use.instruction, use.operand)) {
					removable = false;
					break;
				}
				const accesses = coreMemoryAccesses(fn, use.instruction, {
					ownCell(base, key, mode) {
						const resolved = provenance().ownCell(base, key, mode);
						return resolved === undefined
							? undefined
							: { allocation: resolved.layout.instruction, cell: resolved.cell };
					},
				});
				const access = accesses.find((candidate) => candidate.base === layout.result);
				if (
					access === undefined ||
					!coreMemoryLocationIsExact(access.location) ||
					(access.location.kind !== "object-slot" &&
						access.location.kind !== "element") ||
					access.location.allocation !== layout.instruction ||
					!effectsPermitRemoval(fn, use.instruction)
				) {
					removable = false;
					break;
				}
				if (access.mode === "read") {
					if (!replacements.has(use.instruction)) {
						removable = false;
						break;
					}
				} else {
					if (access.value === undefined || !lifetimeIndependent(access.value)) {
						removable = false;
						break;
					}
					stores.push(use.instruction);
				}
			}
			if (removable) {
				for (const store of stores) removableStores.add(store);
				removableAllocations.add(layout.instruction);
			}
		}
		if (replacements.size === 0 && removableAllocations.size === 0) return undefined;
		const replacementByResult = new Map(
			[...replacements.values()]
				.filter((replacement) => replacement.kind === "eliminate")
				.map((replacement) => [replacement.result, replacement.value]),
		);
		const finalReplacement = (value: CoreValueId): CoreValueId => {
			const seen = new Set<CoreValueId>();
			let current = value;
			while (!seen.has(current)) {
				seen.add(current);
				const next = replacementByResult.get(current);
				if (next === undefined) break;
				current = next;
			}
			return current;
		};
		const editor = CoreEditor.open(program, item.function);
		for (const [instruction, replacement] of replacements) {
			if (!fn.isInstructionLive(instruction)) continue;
			const value = finalReplacement(replacement.value);
			if (replacement.kind === "eliminate") {
				editor.replaceValueUses(replacement.result, value);
				removeInstructionAndOwnedProof(editor, fn, instruction);
			} else {
				const proof = fn.instructionEffectRefinement(instruction)?.proof;
				editor.replaceInstruction(instruction, "move", [value], {
					attributes: {},
					sourcePosition: fn.instructionSourcePosition(instruction),
				});
				removeUnsharedProof(editor, fn, proof);
			}
		}
		for (const instruction of removableStores) {
			if (fn.isInstructionLive(instruction))
				removeInstructionAndOwnedProof(editor, fn, instruction);
		}
		for (const instruction of removableAllocations) {
			if (!fn.isInstructionLive(instruction)) continue;
			let hasUses = false;
			const resultStart = fn.kernel.instructionResultStart(instruction);
			const resultCount = fn.kernel.instructionResultCount(instruction);
			for (let index = 0; index < resultCount; index++) {
				const result = fn.kernel.resultAt(resultStart + index);
				if (fn.valueUseCount(result) + fn.kernel.valueHandlerUseCount(result) !== 0) {
					hasUses = true;
					break;
				}
			}
			if (!hasUses) editor.removeInstruction(instruction);
			else
				editor.replaceInstruction(instruction, "createUndefined", [], {
					sourcePosition: fn.instructionSourcePosition(instruction),
				});
		}
		return editor.commit();
	},
};

const eliminateUnusedMemoryBlockParameters: CoreFunctionPass = {
	...eliminateUnusedBlockParameters,
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	budget: PROVENANCE_BUDGET,
};

export const CORE_PROVENANCE_PASSES: ReadonlyArray<CoreFunctionPass> = [
	foldStaticPropertyReads,
	foldStaticBindingConstants,
	foldStaticFunctionNames,
	selectStaticPropertyReads,
	foldStaticReflections,
	resolveKnownOperations,
	eliminatePrimitiveWrappers,
	lowerPrimitiveOperations,
	reusePrimitiveCallResults,
	lowerFixedPromiseAll,
	prepareFreshArrayValues,
	foldLiteralArrayLengths,
	materializeVirtualState,
	reuseLiteralConstants,
	lowerKnownOperationResults,
	lowerLiteralObjectAssign,
	foldExactAllocationObservations,
	elideContainedIntegrityTransitions,
	forwardFreshOwnSlotPrefix,
	annotateKnownOwnSlots,
	refineContainedOwnSlotAccesses,
	refineExactTypedArrayAccesses,
	rewriteContainedFreshArrayBuiltins,
	refineExactCollectionAccesses,
	refineStackObjectCellRepresentations,
	scalarizeRootedContainedObjects,
	scalarizeMergedLiteralReads,
	splitPrivateRecordArrays,
	scalarReplaceConstructReceivers,
	scalarReplaceContainedAggregates,
	eliminateUnusedMemoryBlockParameters,
	sinkConditionalObjectAllocations,
];

export const CORE_MEMORY_SSA_PASSES: ReadonlyArray<CoreFunctionPass> = [
	forwardExactMemoryLoads,
];

export const CORE_MEMORY_PASSES: ReadonlyArray<CoreFunctionPass> = [
	foldStaticPropertyReads,
	foldStaticBindingConstants,
	foldStaticFunctionNames,
	selectStaticPropertyReads,
	foldStaticReflections,
	resolveKnownOperations,
	eliminatePrimitiveWrappers,
	lowerPrimitiveOperations,
	reusePrimitiveCallResults,
	lowerFixedPromiseAll,
	prepareFreshArrayValues,
	foldLiteralArrayLengths,
	materializeVirtualState,
	reuseLiteralConstants,
	lowerKnownOperationResults,
	lowerLiteralObjectAssign,
	foldExactAllocationObservations,
	elideContainedIntegrityTransitions,
	forwardFreshOwnSlotPrefix,
	annotateKnownOwnSlots,
	refineContainedOwnSlotAccesses,
	forwardExactMemoryLoads,
	refineExactTypedArrayAccesses,
	rewriteContainedFreshArrayBuiltins,
	refineExactCollectionAccesses,
	refineStackObjectCellRepresentations,
	scalarizeRootedContainedObjects,
	scalarizeMergedLiteralReads,
	splitPrivateRecordArrays,
	scalarReplaceConstructReceivers,
	scalarReplaceContainedAggregates,
	eliminateUnusedMemoryBlockParameters,
	sinkConditionalObjectAllocations,
];
export function coreMemoryPasses(
	privateRestIteration?: CoreFunctionPass,
): ReadonlyArray<CoreFunctionPass> {
	if (privateRestIteration === undefined) return CORE_MEMORY_PASSES;
	const passes = [...CORE_MEMORY_PASSES];
	passes.splice(passes.indexOf(foldExactAllocationObservations), 0, privateRestIteration);
	return passes;
}

import { builtinWorldAssumptions } from "../shared/builtin-assumptions.ts";
import { exactBuiltinCallDescriptor } from "../shared/builtin-registry.ts";
import {
	compilerFactIsWorldInvariant,
	knownBuiltinCallProves,
} from "../shared/compiler-facts.ts";
import type { KnownBuiltinCall } from "../shared/compiler-facts.ts";
