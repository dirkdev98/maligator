import { FamilyAnalysis } from "./analysis.ts";
import { literalNames } from "./fields.ts";
import { COMMONJS_WRAPPER, MODULE_BODY } from "./graph.ts";
import { FamilyFlag, hasFamilyFlag, isConstant, Op, toGraph } from "./ir.ts";
import type { FamilyIr, UseIndex } from "./ir.ts";
import { ModuleData, moduleDataKey } from "./module-data.ts";
import { runtime } from "./runtime-operations.ts";

const MATERIALIZE = runtime("materializeModuleData");
const MIN_SAVED_VALUES = 24;
const MAX_INPUTS = 256;
const MAX_DEPTH = 24;
const MAX_VISITS = 16_384;

interface Literal {
	readonly index: number;
	readonly from: number;
}

interface Plan {
	readonly root: number;
	readonly allocations: ReadonlyMap<number, number>;
	readonly inputs: ReadonlyArray<number>;
	readonly constants: ReadonlySet<number>;
	readonly data: string;
}

function isAllocation(op: number): boolean {
	return op === Op.Array || op === Op.Object;
}

/** Births may move together only within a run that cannot invoke program code. */
function staysPrivate(op: number): boolean {
	return (
		isConstant(op) ||
		op === Op.String ||
		isAllocation(op) ||
		op === Op.Captures ||
		op === Op.Closure ||
		op === Op.FunctionValue
	);
}

function candidates(ir: FamilyIr): Array<Literal> {
	const result: Array<Literal> = [];
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		// Keep every throwing operation and the value positions read by a handler.
		if (ir.op[end - 1] === Op.Check) continue;
		let from = start;
		let fields = 0;
		for (let index = start; index < end; index++) {
			const op = ir.op[index]!;
			if (isAllocation(op)) {
				fields += ir.c[index]!;
				if (fields >= MIN_SAVED_VALUES) result.push({ index, from });
			} else if (!staysPrivate(op)) {
				from = index + 1;
				fields = 0;
			}
		}
	}
	return result;
}

function columns(ir: FamilyIr, index: number): ReadonlyArray<string> | undefined {
	if (ir.op[index] === Op.Array) return [];
	const fields = literalNames(ir, index);
	return fields !== undefined &&
		new Set(fields).size === fields.length &&
		fields.every(moduleDataKey)
		? fields
		: undefined;
}

function useCount({ userStart }: UseIndex, index: number): number {
	return userStart[index + 1]! - userStart[index]!;
}

/**
 * Resolves the allocations a literal can own. A child used elsewhere stays live
 * as an input, as do reads and earlier allocations across a possible effect.
 */
function evaluate(
	ir: FamilyIr,
	uses: UseIndex,
	{ index: root, from }: Literal,
	replaced: ReadonlySet<number>,
	charge: (count: number) => boolean,
): Plan | undefined {
	const visited = new Map<number, ReadonlyArray<string>>();
	const visit = (index: number, depth: number): void => {
		const count = ir.c[index]!;
		if (!charge(count + 1)) return;
		const fields = columns(ir, index);
		if (
			fields === undefined ||
			!charge(fields.reduce((units, field) => units + Math.ceil(field.length / 16), 0))
		)
			return;
		visited.set(index, fields);
		if (depth === MAX_DEPTH) return;
		for (let field = ir.b[index]!, end = field + count; field < end; field++) {
			const value = ir.operands[field]!;
			if (
				value >= from &&
				!visited.has(value) &&
				!replaced.has(value) &&
				isAllocation(ir.op[value]!)
			)
				visit(value, depth + 1);
		}
	};
	visit(root, 0);
	if (!visited.has(root)) return undefined;

	// SSA orders a birth before all the containers that can take it. Consider
	// those containers first, so an excluded container cannot keep a child in.
	const allocations = new Map([[root, 1]]);
	const references = new Map<number, number>();
	for (const index of [...visited.keys()].sort((one, other) => other - one)) {
		const referencesHere = references.get(index) ?? 0;
		if (index !== root && referencesHere !== useCount(uses, index)) continue;
		if (index !== root && referencesHere === 0) continue;
		allocations.set(index, Math.max(referencesHere, 1));
		for (let field = ir.b[index]!, end = field + ir.c[index]!; field < end; field++) {
			const value = ir.operands[field]!;
			if (visited.has(value)) references.set(value, (references.get(value) ?? 0) + 1);
		}
	}

	const data = new ModuleData();
	const constants = new Set<number>();
	const inputs = new Map<number, number>();
	const saved = new Map<number, number>();
	let inlined = 0;
	const emit = (index: number, depth: number): boolean => {
		if (depth > MAX_DEPTH + 1 || !charge(1)) return false;
		const count = allocations.get(index);
		if (count !== undefined) {
			const prior = saved.get(index);
			if (prior !== undefined) {
				data.reference(prior);
				return true;
			}
			if (count > 1) saved.set(index, data.save());
			const start = ir.b[index]!;
			const size = ir.c[index]!;
			if (ir.op[index] === Op.Object) {
				return data.object(visited.get(index)!, (field) =>
					emit(ir.operands[start + field]!, depth + 1),
				);
			}
			data.array(size);
			for (let field = start, end = start + size; field < end; field++)
				if (!emit(ir.operands[field]!, depth + 1)) return false;
			return true;
		}

		const op = ir.op[index]!;
		const a = ir.a[index]!;
		if (op === Op.String && !charge(Math.ceil(ir.names[a]!.length / 16))) return false;
		const constant =
			op === Op.String
				? ir.names[a]!
				: op === Op.Number
					? ir.constants[a]!
					: op === Op.Boolean
						? a !== 0
						: op === Op.Null
							? null
							: undefined;
		if (
			(op === Op.String ||
				op === Op.Number ||
				op === Op.Boolean ||
				op === Op.Null ||
				op === Op.Undefined) &&
			data.primitive(constant)
		) {
			constants.add(index);
			inlined++;
			return true;
		}
		let input = inputs.get(index);
		if (input === undefined) {
			input = inputs.size;
			if (input === MAX_INPUTS) return false;
			inputs.set(index, input);
		}
		data.input(input);
		return true;
	};
	if (!emit(root, 0) || inlined + (allocations.size - 1) * 4 < MIN_SAVED_VALUES)
		return undefined;
	// The estimate charges each removed constant or allocation against the
	// plan's bytes, so it leaves short expressions and low-density tables alone.
	const text = data.finish(inlined * 8 + allocations.size * 24 + inputs.size * 4);
	return text === undefined
		? undefined
		: { root, allocations, inputs: [...inputs.keys()], constants, data: text };
}

/** Replaces closed pieces of a module's initialization with isolate-local allocations. */
export function prepareModuleInitialization(ir: FamilyIr): FamilyIr {
	if (
		(ir.name !== MODULE_BODY && ir.name !== COMMONJS_WRAPPER) ||
		(!hasFamilyFlag(ir, FamilyFlag.objects) && !hasFamilyFlag(ir, FamilyFlag.arrays))
	)
		return ir;
	const pending = candidates(ir);
	if (pending.length === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const uses = analysis.uses;
	const plans: Array<Plan> = [];
	const replaced = new Set<number>();
	let work = MAX_VISITS;
	const charge = (count: number) => (work -= count) >= 0;
	for (let cursor = pending.length - 1; cursor >= 0 && work > 0; cursor--) {
		const next = pending[cursor]!;
		if (replaced.has(next.index)) continue;
		const plan = evaluate(ir, uses, next, replaced, charge);
		if (plan === undefined) continue;
		plans.push(plan);
		for (const index of plan.allocations.keys()) replaced.add(index);
	}
	if (plans.length === 0) {
		analysis.handOver();
		return ir;
	}

	const graph = toGraph(ir);
	const inputs = new Set<number>();
	const constants = new Set<number>();
	const removed = new Set(replaced);
	const plansAt = new Map<number, Plan>();
	for (const plan of plans) {
		plansAt.set(plan.root, plan);
		removed.delete(plan.root);
		for (const value of plan.inputs) inputs.add(value);
		for (const constant of plan.constants) constants.add(constant);
	}
	for (const index of constants) {
		if (inputs.has(index)) continue;
		const users = uses.users.subarray(uses.userStart[index], uses.userStart[index + 1]);
		if (users.every((user) => replaced.has(user))) removed.add(index);
	}
	for (const [block, indexes] of graph.blocks.entries()) {
		const body: Array<number> = [];
		for (const index of indexes) {
			if (removed.has(index)) continue;
			const plan = plansAt.get(index);
			if (plan !== undefined) {
				const text = graph.op.push(Op.String) - 1;
				graph.a.push(graph.names.push(plan.data) - 1);
				graph.b.push(0);
				graph.c.push(0);
				graph.position.push(graph.position[index]!);
				graph.op[index] = Op.Runtime;
				graph.a[index] = MATERIALIZE;
				graph.b[index] = graph.operands.length;
				graph.c[index] = plan.inputs.length + 1;
				graph.operands.push(text, ...plan.inputs);
				body.push(text);
			}
			body.push(index);
		}
		graph.blocks[block] = body;
	}
	const prepared = analysis.layOut(graph, undefined, plansAt.keys());
	analysis.replace(prepared).handOver();
	return prepared;
}
