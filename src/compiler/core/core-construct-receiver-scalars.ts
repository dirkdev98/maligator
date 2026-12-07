import { CoreEditor } from "./core-editor.ts";
import {
	removeInstructionAndOwnedProof,
	removeUnsharedProof,
} from "./core-effect-proof-edits.ts";
import { CORE_CONTROL_FLOW_BUNDLE_ANALYSIS } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { coreInstructionId, coreRepresentationCanWiden } from "./core-ir.ts";
import type { CoreBlockId, CoreInstructionId, CoreValueId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_O2_PASS_BUDGETS } from "./core-optimization-families.ts";
import type { CoreFunctionPass } from "./core-pass.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

interface ReceiverFieldRead {
	readonly instruction: CoreInstructionId;
	readonly result: CoreValueId;
	readonly value: CoreValueId;
	readonly widen: boolean;
}

interface ReceiverScalarPlan {
	readonly allocation: CoreInstructionId;
	readonly definitions: ReadonlyArray<CoreInstructionId>;
	readonly reads: ReadonlyArray<ReceiverFieldRead>;
	readonly roots: ReadonlyArray<CoreInstructionId>;
}

interface ReceiverUse {
	readonly block: CoreBlockId;
	readonly index: number;
}

interface ReceiverAliases {
	readonly values: ReadonlySet<CoreValueId>;
	/** Per terminator, how many of its edge arguments pass an alias. */
	readonly carried: ReadonlyMap<CoreInstructionId, number>;
}

/** Instruction order and dominance that one pass run shares across its receivers. */
class ReceiverFlow {
	readonly #fn: CoreFunctionStore;
	readonly control: CoreControlFlow;
	readonly #indices = new Map<CoreBlockId, Map<CoreInstructionId, number>>();

	constructor(fn: CoreFunctionStore, control: CoreControlFlow) {
		this.#fn = fn;
		this.control = control;
	}

	use(instruction: CoreInstructionId): ReceiverUse | undefined {
		const block = this.#fn.instructionBlock(instruction);
		if (!this.control.reachable.has(block)) return undefined;
		let indices = this.#indices.get(block);
		if (indices === undefined) {
			indices = new Map();
			let index = 0;
			for (
				let row = this.#fn.blockFirstInstruction(block);
				row >= 0;
				row = this.#fn.kernel.instructionNext(row as CoreInstructionId)
			)
				indices.set(row as CoreInstructionId, index++);
			this.#indices.set(block, indices);
		}
		const index = indices.get(instruction);
		return index === undefined ? undefined : { block, index };
	}

	/** Every path to the read, ordinary or exceptional, executes the definition first. */
	precedes(definition: ReceiverUse, read: ReceiverUse): boolean {
		if (definition.block === read.block) return definition.index < read.index;
		return this.control.instructionDominatesBlock(definition.block, read.block);
	}
}

function operandAt(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	offset: number,
): CoreValueId | undefined {
	if (offset >= fn.kernel.instructionOperandCount(instruction)) return undefined;
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + offset);
}

function constantKeyText(
	program: CoreProgram,
	fn: CoreFunctionStore,
	key: CoreValueId,
): string | undefined {
	if (fn.kernel.valueDefinitionKind(key) !== 1) return undefined;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(key));
	if ((fn.instructionCode(definition) | 0) !== Op.createString) return undefined;
	const index = fn.instructionAttributes(definition).stringIndex;
	return typeof index === "number" ? program.stringConstantText(index) : undefined;
}

/**
 * The receiver and the block parameters that only ever hold it: each sits in a block
 * whose one entry is an ordinary edge passing the receiver, so the parameter is a copy.
 * Undefined when the receiver reaches a join with other values.
 */
function receiverAliases(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	receiver: CoreValueId,
): ReceiverAliases | undefined {
	const values = new Set<CoreValueId>([receiver]);
	const pending = [receiver];
	const carried = new Map<CoreInstructionId, number>();
	const visitedEdges = new Set<number>();
	while (pending.length > 0) {
		const value = pending.pop()!;
		for (
			let use = fn.kernel.valueFirstUse(value);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (fn.kernel.useLive(use) === 0) continue;
			const instruction = coreInstructionId(fn.kernel.useInstruction(use));
			if (fn.instructionKind(instruction) === "operation") continue;
			const block = fn.instructionBlock(instruction);
			for (const edge of control.successors[block] ?? []) {
				if (control.edges.kind(edge) !== "ordinary" || visitedEdges.has(edge)) continue;
				const arguments_ = control.edges.arguments(edge);
				if (!arguments_.some((argument) => values.has(argument))) continue;
				visitedEdges.add(edge);
				const target = control.edges.to(edge);
				if ((control.predecessors[target] ?? []).length !== 1) return undefined;
				const start = fn.kernel.blockParameterStart(target);
				for (const [index, argument] of arguments_.entries()) {
					if (!values.has(argument)) continue;
					carried.set(instruction, (carried.get(instruction) ?? 0) + 1);
					const parameter = fn.kernel.blockParameterValue(start + index);
					if (values.has(parameter)) continue;
					values.add(parameter);
					pending.push(parameter);
				}
			}
		}
	}
	return { values, carried };
}

interface ReceiverFieldWrite {
	readonly value: CoreValueId;
	readonly at: ReceiverUse;
	readonly defines: boolean;
}

/**
 * A receiver that only its own field definitions, writes and reads of those fields use.
 * Every definition targets a fresh extensible object, so it cannot fail, and a read
 * that the definition precedes on every path returns the defined value: the own data
 * property shadows whatever the prototype has. A [[Set]] of a key a definition made is
 * a write of that own writable data property's value, since no other use could have
 * redefined it. A key written more than once is written only in the allocation's block,
 * where a read sees the last write before it; a path from a later write back to the
 * read passes the allocation, which makes a new receiver.
 */
function receiverScalarPlan(
	program: CoreProgram,
	fn: CoreFunctionStore,
	flow: ReceiverFlow,
	allocation: CoreInstructionId,
): ReceiverScalarPlan | undefined {
	if (fn.kernel.instructionResultCount(allocation) !== 1) return undefined;
	const receiver = fn.kernel.resultAt(fn.kernel.instructionResultStart(allocation));
	const aliases = receiverAliases(fn, flow.control, receiver);
	if (aliases === undefined) return undefined;
	const forwarded = new Map(aliases.carried);
	const allocated = flow.use(allocation);
	if (allocated === undefined) return undefined;
	const fields = new Map<string, Array<ReceiverFieldWrite>>();
	const write = (key: string, field: ReceiverFieldWrite): void => {
		const writes = fields.get(key);
		if (writes === undefined) fields.set(key, [field]);
		else writes.push(field);
	};
	const definitions: Array<CoreInstructionId> = [];
	const roots: Array<CoreInstructionId> = [];
	const loads: Array<{
		readonly instruction: CoreInstructionId;
		readonly key: string;
		readonly at: ReceiverUse;
	}> = [];
	for (const alias of aliases.values) {
		if (fn.kernel.valueHandlerUseCount(alias) !== 0) return undefined;
		for (
			let use = fn.kernel.valueFirstUse(alias);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (fn.kernel.useLive(use) === 0) continue;
			const instruction = coreInstructionId(fn.kernel.useInstruction(use));
			if (fn.instructionKind(instruction) !== "operation") {
				// Only edge arguments into alias parameters; a condition or return escapes.
				const remaining = forwarded.get(instruction) ?? 0;
				if (remaining === 0) return undefined;
				forwarded.set(instruction, remaining - 1);
				continue;
			}
			const at = flow.use(instruction);
			if (at === undefined) return undefined;
			const opcode = fn.instructionCode(instruction) | 0;
			const operand = fn.kernel.useOperand(use);
			if (opcode === Op.rootUse) {
				roots.push(instruction);
				continue;
			}
			if (opcode === Op.defineProperty && operand === 0) {
				if (fn.instructionAttributes(instruction).privateArrayStore !== undefined)
					return undefined;
				const key = operandAt(fn, instruction, 1);
				const value = operandAt(fn, instruction, 2);
				const text = key === undefined ? undefined : constantKeyText(program, fn, key);
				if (text === undefined || value === undefined) return undefined;
				write(text, { value, at, defines: true });
				definitions.push(instruction);
				continue;
			}
			if (opcode === Op.storePropertyStatic && operand === 0) {
				const index = fn.instructionAttributes(instruction).stringIndex;
				const value = operandAt(fn, instruction, 1);
				if (typeof index !== "number" || value === undefined) return undefined;
				write(program.stringConstantText(index), { value, at, defines: false });
				definitions.push(instruction);
				continue;
			}
			if (opcode === Op.loadPropertyStatic && operand === 0) {
				const index = fn.instructionAttributes(instruction).stringIndex;
				if (
					typeof index !== "number" ||
					fn.kernel.instructionResultCount(instruction) !== 1
				)
					return undefined;
				loads.push({ instruction, key: program.stringConstantText(index), at });
				continue;
			}
			return undefined;
		}
	}
	for (const writes of fields.values()) {
		if (writes.length === 1) {
			if (!writes[0]!.defines) return undefined;
			continue;
		}
		if (
			writes.some(
				(field) => field.at.block !== allocated.block || field.at.index < allocated.index,
			)
		)
			return undefined;
		writes.sort((left, right) => left.at.index - right.at.index);
		if (!writes[0]!.defines) return undefined;
	}
	const reads: Array<ReceiverFieldRead> = [];
	for (const load of loads) {
		const field = fields
			.get(load.key)
			?.findLast((candidate) => flow.precedes(candidate.at, load.at));
		if (field === undefined) return undefined;
		const result = fn.kernel.resultAt(fn.kernel.instructionResultStart(load.instruction));
		const target = fn.valueRepresentation(result);
		const source = fn.valueRepresentation(field.value);
		if (!coreRepresentationCanWiden(source, target)) return undefined;
		reads.push({
			instruction: load.instruction,
			result,
			value: field.value,
			widen: source !== target,
		});
	}
	return { allocation, definitions, reads, roots };
}

/**
 * Replaces a construct receiver that never escapes by its field values. Constructor
 * inlining is the only producer of base construct receivers, and it passes the inlined
 * base constructor's own closure as new.target. That function's `prototype` is a
 * non-configurable own data property, so the receiver's prototype read runs no code
 * and cannot throw; with its definitions and reads gone, nothing observes the receiver.
 */
export const scalarReplaceConstructReceivers: CoreFunctionPass = {
	name: "scalar-replace-construct-receivers",
	stage: "memory",
	requiredFunctionOpcodesAny: ["createBaseConstructReceiver"],
	admission: {
		predicate:
			"base construct receiver used only by its field definitions, writes and reads",
		hasOpportunity({ program, function: functionId }) {
			const fn = program.function(functionId);
			for (const instruction of fn.instructionIds())
				if ((fn.instructionCode(instruction) | 0) === Op.createBaseConstructReceiver)
					return true;
			return false;
		},
	},
	requiredAnalyses: [CORE_CONTROL_FLOW_BUNDLE_ANALYSIS],
	wakesOn: ["body", "cfg"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: CORE_O2_PASS_BUDGETS["provenance-escape-scalar-replacement"],
	run(context) {
		const { program, item } = context;
		const fn = program.function(item.function);
		let flow: ReceiverFlow | undefined;
		const plans: Array<ReceiverScalarPlan> = [];
		for (const instruction of fn.instructionIds()) {
			if ((fn.instructionCode(instruction) | 0) !== Op.createBaseConstructReceiver)
				continue;
			flow ??= new ReceiverFlow(
				fn,
				context.analysis(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS).exceptional(),
			);
			const plan = receiverScalarPlan(program, fn, flow, instruction);
			if (plan !== undefined) plans.push(plan);
		}
		if (plans.length === 0) return undefined;
		const editor = CoreEditor.open(program, item.function);
		for (const plan of plans) {
			for (const read of plan.reads) {
				if (!read.widen) {
					editor.replaceValueUses(read.result, read.value);
					removeInstructionAndOwnedProof(editor, fn, read.instruction);
					continue;
				}
				const proof = fn.instructionEffectRefinement(read.instruction)?.proof;
				editor.replaceInstruction(read.instruction, "move", [read.value], {
					attributes: {},
					sourcePosition: fn.instructionSourcePosition(read.instruction),
				});
				removeUnsharedProof(editor, fn, proof);
			}
			for (const definition of plan.definitions)
				removeInstructionAndOwnedProof(editor, fn, definition);
			for (const root of plan.roots) editor.removeInstruction(root);
			const receiver = fn.kernel.resultAt(
				fn.kernel.instructionResultStart(plan.allocation),
			);
			// Edges may still pass the receiver to parameters that nothing reads anymore.
			if (fn.valueUseCount(receiver) === 0) editor.removeInstruction(plan.allocation);
			else
				editor.replaceInstruction(plan.allocation, "createUndefined", [], {
					sourcePosition: fn.instructionSourcePosition(plan.allocation),
				});
		}
		return editor.commit();
	},
};
