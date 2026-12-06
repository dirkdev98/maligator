import { stringConstantEquals } from "../shared/string-constant.ts";
import { CoreEditor } from "./core-editor.ts";
import {
	removeInstructionAndOwnedProof,
	removeUnsharedProof,
} from "./core-effect-proof-edits.ts";
import { CORE_FUNCTION_HAS_BACKEDGES } from "./core-function-features.ts";
import { CORE_CONTROL_FLOW_BUNDLE_ANALYSIS } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { CORE_LOOP_INDUCTION_ANALYSIS } from "./core-ir-loops.ts";
import type { CoreLoopInductionAnalysis } from "./core-ir-loops.ts";
import { corePrivateArrayLengthCandidates } from "./core-ir-value-kinds.ts";
import type { CorePrivateArrayUseSummary } from "./core-ir-value-kinds.ts";
import { coreInstructionId } from "./core-ir.ts";
import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_O2_PASS_BUDGETS } from "./core-optimization-families.ts";
import type { CoreFunctionPass } from "./core-pass.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

function input(fn: CoreFunctionStore, instruction: CoreInstructionId, index: number) {
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + index);
}

function output(fn: CoreFunctionStore, instruction: CoreInstructionId) {
	return fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
}

function completeRecordFill(
	fn: CoreFunctionStore,
	stores: ReadonlyArray<CoreInstructionId>,
	cfg: CoreControlFlow,
	loops: CoreLoopInductionAnalysis,
) {
	for (const store of stores) {
		const induction = loops.induction(input(fn, store, 1));
		if (induction?.range?.first !== 0 || induction.step !== 1) continue;
		const { loop, comparison } = induction;
		const block = fn.instructionBlock(store);
		// All later reads need a present element. Neither the fill nor an
		// individual store within it may be bypassed on the path to a read.
		if (
			comparison !== undefined &&
			loop.exits.length === 1 &&
			loop.exits[0]!.from === loop.header &&
			cfg.dominates(loop.header, comparison.exit) &&
			loop.blocks.has(block) &&
			block !== loop.header &&
			cfg.dominates(block, [...loop.latches][0]!)
		)
			return { store, exit: comparison.exit, length: induction.range.maximumIterations };
	}
	return undefined;
}

function recordArrayPlan(
	program: CoreProgram,
	fn: CoreFunctionStore,
	array: CorePrivateArrayUseSummary,
	cfg: CoreControlFlow,
	loops: CoreLoopInductionAnalysis,
) {
	const allocationBlock = fn.instructionBlock(array.allocation);
	if (
		fn.instructionCode(array.allocation) !== Op.createArray ||
		fn.instructionAttributes(array.allocation).length !== 0 ||
		array.elementStores.length === 0 ||
		array.elementLoads.length + array.elementStores.length > 64 ||
		cfg.loops.some((loop) => loop.blocks.has(allocationBlock)) ||
		!array.elementLoads.some((site) =>
			cfg.loops.some((loop) => loop.blocks.has(fn.instructionBlock(site))),
		)
	)
		return undefined;
	const fill = completeRecordFill(fn, array.elementStores, cfg, loops);
	if (fill === undefined) return undefined;
	for (const site of [...array.elementLoads, ...array.elementStores]) {
		if (site === fill.store) continue;
		const block = fn.instructionBlock(site);
		const range = loops.range(input(fn, site, 1), block);
		if (
			!cfg.dominates(fill.exit, block) ||
			range === undefined ||
			range.minimum < 0 ||
			range.maximum >= fill.length
		)
			return undefined;
	}

	let keys: ReadonlyArray<number> | undefined;
	const literals = new Map<CoreInstructionId, CoreInstructionId>();
	for (const store of array.elementStores) {
		const value = input(fn, store, 2);
		if (
			fn.kernel.valueDefinitionKind(value) !== 1 ||
			fn.valueUseCount(value) !== 1 ||
			fn.kernel.valueHandlerUseCount(value) !== 0
		)
			return undefined;
		const literal = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (
			fn.instructionCode(literal) !== Op.createObjectShaped ||
			fn.instructionBlock(literal) !== fn.instructionBlock(store)
		)
			return undefined;
		const names = fn.instructionAttributes(literal).keyStringIndices;
		if (
			!Array.isArray(names) ||
			names.length === 0 ||
			names.length > 8 ||
			names.length !== fn.kernel.instructionOperandCount(literal)
		)
			return undefined;
		if (keys === undefined) {
			const seen = new Set<string>();
			for (const name of names) {
				if (typeof name !== "number") return undefined;
				const units = program.stringConstants[name];
				if (
					units === undefined ||
					units.length > 256 ||
					stringConstantEquals(units, "__proto__")
				)
					return undefined;
				const key = String.fromCharCode(...units);
				if (seen.has(key)) return undefined;
				seen.add(key);
			}
			keys = names as ReadonlyArray<number>;
		} else if (names.length !== keys.length || names.some((name, i) => name !== keys![i]))
			return undefined;
		literals.set(store, literal);
	}
	const fields = new Map<
		CoreInstructionId,
		{ element: CoreInstructionId; slot: number; priorRead: CoreInstructionId | undefined }
	>();
	if (keys === undefined) return undefined;
	let mutable = false;
	let fieldEdits = 0;
	for (const element of array.elementLoads) {
		const reads = new Map<number, CoreInstructionId>();
		const value = output(fn, element);
		if (fn.kernel.valueHandlerUseCount(value) !== 0) return undefined;
		for (
			let use = fn.kernel.valueFirstUse(value);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (!fn.kernel.useLive(use)) continue;
			const field = fn.kernel.useInstruction(use);
			const code = fn.instructionCode(field);
			if (
				(code !== Op.loadPropertyStatic && code !== Op.storePropertyStatic) ||
				fn.kernel.useOperand(use) !== 0 ||
				fn.instructionBlock(field) !== fn.instructionBlock(element)
			)
				return undefined;
			const key = fn.instructionAttributes(field).stringIndex;
			const slot = typeof key === "number" ? keys.indexOf(key) : -1;
			if (slot < 0 || fields.size >= 128) return undefined;
			mutable ||= code === Op.storePropertyStatic;
			const priorRead = reads.get(slot);
			fieldEdits += 3;
			if (priorRead !== undefined && code === Op.loadPropertyStatic)
				fieldEdits += fn.valueUseCount(output(fn, field));
			if (priorRead === undefined && code === Op.loadPropertyStatic)
				reads.set(slot, field);
			fields.set(field, { element, slot, priorRead });
		}
	}
	// A field write through a previously fetched record must still reach that
	// record. A fill-only array keeps each freshly allocated record at its index.
	if (fields.size === 0 || (mutable && literals.size !== 1)) return undefined;
	return { literals, fields, mutable, fieldEdits };
}

export const splitPrivateRecordArrays: CoreFunctionPass = {
	name: "scalar-replace-private-record-arrays",
	stage: "memory",
	requiredFunctionFeatures: CORE_FUNCTION_HAS_BACKEDGES,
	requiredFunctionOpcodesAny: ["createObjectShaped"],
	admission: {
		predicate: "bounded private Array with a shaped element fill",
		hasOpportunity({ program, function: id, compilationContext }) {
			const fn = program.function(id);
			return (
				compilationContext.facts.compilationMode === "full" &&
				compilationContext.facts.world.primordialPolicy === "locked" &&
				fn.handlerBlockCount === 0 &&
				fn.instructionCapacity <= 2048 &&
				fn.opcodeSites().hasAny([Op.createArray])
			);
		},
	},
	requiredAnalyses: [CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, CORE_LOOP_INDUCTION_ANALYSIS],
	wakesOn: ["body", "cfg", "representations", "memoryEffects"],
	changes: { cfg: false, calls: false, facts: true, representations: true },
	budget: CORE_O2_PASS_BUDGETS["provenance-escape-scalar-replacement"],
	run(context) {
		const fn = context.program.function(context.item.function);
		const cfg = context.analysis(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS).ordinary();
		if (cfg.irreducibleCycles.length !== 0) return undefined;
		for (const array of corePrivateArrayLengthCandidates(
			context.program,
			fn,
			cfg,
			context.compilationContext,
		)) {
			const plan = recordArrayPlan(
				context.program,
				fn,
				array,
				cfg,
				context.analysis(CORE_LOOP_INDUCTION_ANALYSIS),
			);
			if (plan === undefined) continue;
			const slots = new Set([...plan.fields.values()].map((field) => field.slot));
			const budget =
				slots.size +
				plan.fieldEdits +
				2 * array.elementLoads.length +
				(slots.size + 4) * plan.literals.size;
			if (budget > context.remainingEdits) continue;
			const editor = CoreEditor.open(context.program, fn.id);
			const columns = new Map<number, CoreValueId>();
			for (const slot of slots) {
				const column =
					columns.size === 0
						? array.root
						: editor.insertInstruction(
								fn.instructionBlock(array.allocation),
								array.allocation,
								"createArray",
								[],
								{ attributes: { length: 0 } },
							).outputs[0]!;
				columns.set(slot, column);
			}
			for (const [field, { element, slot, priorRead }] of plan.fields) {
				const proof = fn.instructionEffectRefinement(field)?.proof;
				if (
					!plan.mutable &&
					priorRead !== undefined &&
					fn.valueRepresentation(output(fn, priorRead)) ===
						fn.valueRepresentation(output(fn, field))
				) {
					editor.replaceValueUses(output(fn, field), output(fn, priorRead));
					removeInstructionAndOwnedProof(editor, fn, field);
					continue;
				}
				const store = fn.instructionCode(field) === Op.storePropertyStatic;
				const operands = [columns.get(slot)!, input(fn, element, 1)];
				if (store) operands.push(input(fn, field, 1));
				editor.replaceInstruction(
					field,
					store ? "storeProperty" : "loadProperty",
					operands,
					{ sourcePosition: fn.instructionSourcePosition(field) },
				);
				removeUnsharedProof(editor, fn, proof);
				// Immutable records retain the field values they had when fetched, even
				// when another record replaces their array element before the field read.
				if (!plan.mutable)
					editor.moveInstruction(field, fn.instructionBlock(element), element);
			}
			for (const element of array.elementLoads)
				removeInstructionAndOwnedProof(editor, fn, element);
			for (const [store, literal] of plan.literals) {
				for (const [slot, column] of columns)
					editor.insertInstruction(
						fn.instructionBlock(store),
						store,
						"storeProperty",
						[column, input(fn, store, 1), input(fn, literal, slot)],
						{ sourcePosition: fn.instructionSourcePosition(store) },
					);
				removeInstructionAndOwnedProof(editor, fn, store);
				removeInstructionAndOwnedProof(editor, fn, literal);
			}
			return editor.commit();
		}
		return undefined;
	},
};
