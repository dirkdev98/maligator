import { FamilyAnalysis } from "./analysis.ts";
import {
	encodeInitializerLiteral,
	initializerAllocation,
	initializerFields,
} from "./closed-commonjs-graph.ts";
import type { InitializerValue } from "./closed-commonjs-graph.ts";
import { COMMONJS_WRAPPER, MODULE_BODY } from "./graph.ts";
import { literal } from "./initializers/primitive.ts";
import { UNRESOLVED } from "./initializers/walk.ts";
import { FamilyFlag, hasFamilyFlag, isConstant, Op, toGraph } from "./ir.ts";
import type { FamilyIr, UseIndex } from "./ir.ts";
import { isModuleCollection, prepareModuleCollection } from "./module-collections.ts";
import type { ModuleCollection } from "./module-collections.ts";
import { moduleDataPrimitive } from "./module-data.ts";
import { runtime } from "./runtime-operations.ts";

const MATERIALIZE = runtime("materializeModuleData");
const CONSTRUCT_COLLECTION = runtime("constructModuleCollection");
const MIN_SAVED_VALUES = 24;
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

function candidates(ir: FamilyIr): {
	readonly literals: Array<Literal>;
	readonly collections: Array<Literal>;
} {
	const literals: Array<Literal> = [];
	const collections: Array<Literal> = [];
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		// Collection plans preserve the constructor's throwing operation, including its handler.
		const checked = ir.op[end - 1] === Op.Check;
		let from = start;
		let fields = 0;
		for (let index = start; index < end; index++) {
			const op = ir.op[index]!;
			if (isModuleCollection(ir, index)) collections.push({ index, from: start });
			if (checked) continue;
			if (isAllocation(op)) {
				fields += ir.c[index]!;
				if (fields >= MIN_SAVED_VALUES) literals.push({ index, from });
			} else if (!staysPrivate(op)) {
				from = index + 1;
				fields = 0;
			}
		}
	}
	return { literals, collections };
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
		const fields = initializerFields(ir, index);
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

	const constants = new Set<number>();
	const shared = new Set<InitializerValue>();
	const saved = new Map<number, InitializerValue>();
	let inlined = 0;
	const read = (index: number, depth: number): InitializerValue | typeof UNRESOLVED => {
		if (depth > MAX_DEPTH + 1 || !charge(1)) return UNRESOLVED;
		const count = allocations.get(index);
		if (count !== undefined) {
			const prior = saved.get(index);
			if (prior !== undefined) return prior;
			const start = ir.b[index]!;
			const size = ir.c[index]!;
			const fields: Array<InitializerValue> = [];
			for (let field = start, end = start + size; field < end; field++) {
				const value = read(ir.operands[field]!, depth + 1);
				if (value === UNRESOLVED) return UNRESOLVED;
				fields.push(value);
			}
			const value = initializerAllocation(
				ir.op[index] === Op.Array,
				visited.get(index)!,
				fields,
			);
			if (count > 1) {
				saved.set(index, value);
				shared.add(value);
			}
			return value;
		}

		if (
			ir.op[index] === Op.String &&
			!charge(Math.ceil(ir.names[ir.a[index]!]!.length / 16))
		)
			return UNRESOLVED;
		const value = literal(ir, index);
		if (value !== UNRESOLVED && moduleDataPrimitive(value)) {
			constants.add(index);
			inlined++;
			return value;
		}
		return { kind: "input", source: index };
	};
	const value = read(root, 0);
	if (value === UNRESOLVED || inlined + (allocations.size - 1) * 4 < MIN_SAVED_VALUES)
		return undefined;
	const prepared = encodeInitializerLiteral(value, shared);
	if (prepared === undefined) return undefined;
	const { data, inputs } = prepared;
	// The estimate charges each removed constant or allocation against the
	// plan's bytes, so it leaves short expressions and low-density tables alone.
	return data.length >= inlined * 8 + allocations.size * 24 + inputs.length * 4
		? undefined
		: { root, allocations, inputs, constants, data };
}

/** Replaces closed pieces of a module's initialization with isolate-local allocations. */
export function prepareModuleInitialization(ir: FamilyIr): FamilyIr {
	if (
		(ir.name !== MODULE_BODY && ir.name !== COMMONJS_WRAPPER) ||
		(!hasFamilyFlag(ir, FamilyFlag.objects) && !hasFamilyFlag(ir, FamilyFlag.arrays))
	)
		return ir;
	const found = candidates(ir);
	if (found.literals.length + found.collections.length === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { uses, blockOf, repeats } = analysis;
	// A recipe saves code, but reading it takes longer than running that code would. That is
	// worth it only for what runs once.
	const once = ({ index }: Literal) => repeats[blockOf[index]!] === 0;
	const pending = found.literals.filter(once);
	const collections = found.collections.filter(once);
	const plans: Array<Plan> = [];
	const replaced = new Set<number>();
	let work = MAX_VISITS;
	const charge = (count: number) => (work -= count) >= 0;
	const constructors = new Map<number, ModuleCollection>();
	for (const { index, from } of collections) {
		if (work <= 0) break;
		const plan = prepareModuleCollection(ir, uses, index, from, charge);
		if (plan === undefined) continue;
		constructors.set(index, plan);
		for (const value of plan.arrays) replaced.add(value);
	}
	for (let cursor = pending.length - 1; cursor >= 0 && work > 0; cursor--) {
		const next = pending[cursor]!;
		if (replaced.has(next.index)) continue;
		const plan = evaluate(ir, uses, next, replaced, charge);
		if (plan === undefined) continue;
		plans.push(plan);
		for (const index of plan.allocations.keys()) replaced.add(index);
	}
	if (plans.length + constructors.size === 0) {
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
	for (const { constants: values, ctor, diagnostic } of constructors.values()) {
		inputs.add(ctor);
		inputs.add(diagnostic);
		for (const value of values) constants.add(value);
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
			const literal = plansAt.get(index);
			const collection = constructors.get(index);
			const data = literal?.data ?? collection?.data;
			if (data !== undefined) {
				const position = graph.position[index]!;
				const text = graph.op.push(Op.String) - 1;
				graph.a.push(graph.names.push(data) - 1);
				graph.b.push(0);
				graph.c.push(0);
				graph.position.push(position);
				body.push(text);

				let operands: ReadonlyArray<number>;
				if (collection !== undefined) {
					const map = graph.op.push(Op.Boolean) - 1;
					graph.a.push(Number(collection.map));
					graph.b.push(0);
					graph.c.push(0);
					graph.position.push(position);
					body.push(map);
					operands = [collection.ctor, collection.diagnostic, text, map];
				} else operands = [text, ...literal!.inputs];
				graph.op[index] = Op.Runtime;
				graph.a[index] = collection === undefined ? MATERIALIZE : CONSTRUCT_COLLECTION;
				graph.b[index] = graph.operands.length;
				graph.c[index] = operands.length;
				graph.operands.push(...operands);
			}
			body.push(index);
		}
		graph.blocks[block] = body;
	}
	const prepared = analysis.layOut(graph, undefined, [
		...plansAt.keys(),
		...constructors.keys(),
	]);
	analysis.replace(prepared).handOver();
	return prepared;
}
