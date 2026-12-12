import { compilerValueKindCannotBeHeldWeakly } from "../shared/compiler-value-kinds.ts";
import { CoreEditor } from "./core-editor.ts";
import {
	removeInstructionAndOwnedProof,
	removeUnsharedProof,
} from "./core-effect-proof-edits.ts";
import { CORE_FUNCTION_HAS_ALLOCATIONS } from "./core-function-features.ts";
import { CORE_CONTROL_FLOW_BUNDLE_ANALYSIS } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { CORE_LOCAL_VALUE_KIND_ANALYSIS } from "./core-ir-value-kinds.ts";
import type { CoreValueKindAnalysis } from "./core-ir-value-kinds.ts";
import { coreRepresentationCanWiden } from "./core-ir.ts";
import type {
	CoreBlockId,
	CoreInstructionId,
	CoreRepresentation,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_O2_PASS_BUDGETS } from "./core-optimization-families.ts";
import type { CoreFunctionPass } from "./core-pass.ts";
import type { CoreFunctionStore } from "./core-store.ts";

interface MergedLiteralPlan {
	readonly block: CoreBlockId;
	readonly incoming: ReadonlyArray<{
		readonly from: CoreBlockId;
		readonly fields: ReadonlyArray<CoreValueId>;
	}>;
	readonly keys: ReadonlyArray<number>;
	readonly representations: ReadonlyArray<CoreRepresentation>;
	readonly loads: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly result: CoreValueId;
		readonly key: number;
	}>;
}

function operand(fn: CoreFunctionStore, instruction: CoreInstructionId, index: number) {
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + index);
}

function edgeArguments(fn: CoreFunctionStore, from: CoreBlockId, to: CoreBlockId) {
	const terminator = fn.blockTerminator(from);
	const start = fn.kernel.terminatorEdgeStart(terminator);
	let found: ReadonlyArray<CoreValueId> | undefined;
	for (
		let edge = start;
		edge < start + fn.kernel.terminatorEdgeCount(terminator);
		edge++
	) {
		if (fn.kernel.terminatorEdgeBlock(edge) !== to) continue;
		// Two edges into one block cannot be told apart when redirecting either.
		if (found !== undefined) return undefined;
		const first = fn.kernel.terminatorEdgeArgumentStart(edge);
		found = Array.from(
			{ length: fn.kernel.terminatorEdgeArgumentCount(edge) },
			(_, index) => fn.kernel.operandAt(first + index),
		);
	}
	return found;
}

/** The literal `value` is, when it is used only by the edge that passes it. */
function edgeOnlyLiteral(fn: CoreFunctionStore, value: CoreValueId) {
	if (
		fn.kernel.valueDefinitionKind(value) !== 1 ||
		fn.valueUseCount(value) !== 1 ||
		fn.kernel.valueHandlerUseCount(value) !== 0
	)
		return undefined;
	const instruction = fn.kernel.valueDefinitionOwner(value) as CoreInstructionId;
	return fn.instructionKind(instruction) === "operation" &&
		(fn.instructionCode(instruction) | 0) === Op.createObjectShaped
		? instruction
		: undefined;
}

function mergedLiteralPlan(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	kinds: CoreValueKindAnalysis,
	block: CoreBlockId,
	parameterIndex: number,
): MergedLiteralPlan | undefined {
	const parameter = fn.kernel.blockParameterValue(
		fn.kernel.blockParameterStart(block) + parameterIndex,
	);
	if (fn.kernel.valueHandlerUseCount(parameter) !== 0) return undefined;
	const loads: Array<{
		instruction: CoreInstructionId;
		result: CoreValueId;
		key: number;
	}> = [];
	for (
		let use = fn.kernel.valueFirstUse(parameter);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		const instruction = fn.kernel.useInstruction(use);
		if (
			fn.instructionKind(instruction) !== "operation" ||
			(fn.instructionCode(instruction) | 0) !== Op.loadPropertyStatic ||
			fn.kernel.useOperand(use) !== 0
		)
			return undefined;
		const key = fn.instructionAttributes(instruction).stringIndex;
		if (typeof key !== "number") return undefined;
		const result = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
		loads.push({ instruction, result, key });
	}
	const predecessors = control.predecessors[block] ?? [];
	if (loads.length === 0 || predecessors.length < 2) return undefined;
	const keys = [...new Set(loads.map((load) => load.key))];
	const incoming: Array<{ from: CoreBlockId; fields: Array<CoreValueId> }> = [];
	for (const edge of predecessors) {
		if (control.edges.kind(edge) !== "ordinary") return undefined;
		const from = control.edges.from(edge);
		const argument = edgeArguments(fn, from, block)?.[parameterIndex];
		const literal = argument === undefined ? undefined : edgeOnlyLiteral(fn, argument);
		if (literal === undefined) return undefined;
		const literalKeys = fn.instructionAttributes(literal).keyStringIndices;
		if (!Array.isArray(literalKeys)) return undefined;
		const fields: Array<CoreValueId> = [];
		for (const key of keys) {
			// Shaped literal keys are unique own data slots, so the load reads this operand.
			const index = literalKeys.indexOf(key);
			if (index < 0) return undefined;
			const field = operand(fn, literal, index);
			// The literal's death must not decide when a value a WeakRef targets can die.
			if (!compilerValueKindCannotBeHeldWeakly(kinds.kindMask(field))) return undefined;
			fields.push(field);
		}
		incoming.push({ from, fields });
	}
	const representations = keys.map((_, index) => {
		const merged = new Set(
			incoming.map((edge) => fn.valueRepresentation(edge.fields[index]!)),
		);
		return merged.size === 1 ? [...merged][0]! : ("boxed" as const);
	});
	// A load becomes its parameter, or a move that widens it, so its uses and edges keep
	// the representation they were built for. Unboxing would need a proof of the type.
	for (const load of loads) {
		const merged = representations[keys.indexOf(load.key)]!;
		if (!coreRepresentationCanWiden(merged, fn.valueRepresentation(load.result)))
			return undefined;
	}
	return { block, incoming, keys, representations, loads };
}

function applyMergedLiteralPlan(
	editor: CoreEditor,
	fn: CoreFunctionStore,
	plan: MergedLiteralPlan,
) {
	const parameters = plan.representations.map((representation) =>
		editor.appendBlockParameter(plan.block, { representation }),
	);
	for (const { from, fields } of plan.incoming) {
		const moved = fields.map((field, index) => {
			const representation = plan.representations[index]!;
			if (fn.valueRepresentation(field) === representation) return field;
			return editor.insertInstruction(from, fn.blockTerminator(from), "move", [field], {
				outputRepresentations: [representation],
			}).outputs[0]!;
		});
		editor.redirectEdge(from, plan.block, {
			block: plan.block,
			arguments: [...edgeArguments(fn, from, plan.block)!, ...moved],
		});
	}
	for (const load of plan.loads) {
		const parameter = parameters[plan.keys.indexOf(load.key)]!;
		if (fn.valueRepresentation(parameter) === fn.valueRepresentation(load.result)) {
			editor.replaceValueUses(load.result, parameter);
			removeInstructionAndOwnedProof(editor, fn, load.instruction);
		} else {
			const proof = fn.instructionEffectRefinement(load.instruction)?.proof;
			editor.replaceInstruction(load.instruction, "move", [parameter], {
				sourcePosition: fn.instructionSourcePosition(load.instruction),
			});
			removeUnsharedProof(editor, fn, proof);
		}
	}
}

/**
 * A block parameter that merges fresh object literals, one per incoming edge, and is
 * only read through static loads needs no object. Every loaded key is an own data slot
 * of each literal, so the reads become parameters that merge the literals' values for
 * their keys, and the literals are left without a use. Provenance-based scalar
 * replacement does not apply here: the merged value has no single allocation.
 */
export const scalarizeMergedLiteralReads: CoreFunctionPass = {
	name: "scalarize-merged-literal-reads",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_ALLOCATIONS,
	requiredFunctionOpcodesAny: ["createObjectShaped"],
	requiredAnalyses: [CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, CORE_LOCAL_VALUE_KIND_ANALYSIS],
	wakesOn: ["body", "cfg", "representations"],
	changes: { cfg: true, calls: true, facts: true, representations: false },
	budget: CORE_O2_PASS_BUDGETS["provenance-escape-scalar-replacement"],
	run(context) {
		const fn = context.program.function(context.item.function);
		const control = context.analysis(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS).exceptional();
		const kinds = context.analysis(CORE_LOCAL_VALUE_KIND_ANALYSIS);
		for (const block of control.reversePostorder) {
			for (let index = 0; index < fn.kernel.blockParameterCount(block); index++) {
				const plan = mergedLiteralPlan(fn, control, kinds, block, index);
				if (plan === undefined) continue;
				if (context.remainingEdits < 4 * plan.keys.length + 2 * plan.loads.length)
					return undefined;
				const editor = CoreEditor.open(context.program, fn.id);
				applyMergedLiteralPlan(editor, fn, plan);
				return editor.commit();
			}
		}
		return undefined;
	},
};
