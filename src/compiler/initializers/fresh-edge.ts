import { FamilyAnalysis } from "../analysis.ts";
import { evaluateFreshStores } from "../closed-commonjs-graph.ts";
import { GraphWriter } from "../graph-writer.ts";
import { FamilyFlag, forEachValueOperand, hasFamilyFlag, Op, toGraph } from "../ir.ts";
import type { FamilyIr, UseIndex } from "../ir.ts";
import { runtime } from "../runtime-operations.ts";

const MATERIALIZE = runtime("materializeModuleData");
const MIN_STORES = 16;
const MAX_WORK = 32_768;

interface Plan {
	readonly block: number;
	readonly from: number;
	readonly fresh: number;
	readonly birth: number;
	readonly input: number;
	readonly phi: number;
	readonly data: string;
	readonly stores: ReadonlyArray<number>;
}

function users(uses: UseIndex, operation: number): Int32Array {
	return uses.users.subarray(uses.userStart[operation], uses.userStart[operation + 1]);
}

function jumpTo(ir: FamilyIr, from: number, to: number): number | undefined {
	const jump = ir.blockStart[from + 1]! - 1;
	return ir.op[jump] === Op.Jump && ir.a[jump] === to ? jump : undefined;
}

function birthOf(
	ir: FamilyIr,
	jump: number,
	slot: number,
	uses: UseIndex,
): number | undefined {
	const birth = ir.operands[ir.b[jump]! + slot]!;
	const references = users(uses, birth);
	return birth === jump - 1 &&
		ir.op[birth] === Op.Object &&
		ir.c[birth] === 0 &&
		references.length === 1 &&
		references[0] === jump
		? birth
		: undefined;
}

function applyPlan(writer: GraphWriter, plan: Plan) {
	const { graph } = writer;
	const { block, from, birth, input, phi, data, stores } = plan;
	const site = graph.position[birth]!;
	const text = writer.operation(Op.String, site, graph.names.push(data) - 1);
	const initial = graph.blocks[plan.fresh]!;
	initial.splice(initial.length - 2, 0, text);
	graph.op[birth] = Op.Runtime;
	graph.a[birth] = MATERIALIZE;
	graph.b[birth] = graph.operands.push(text) - 1;
	graph.c[birth] = 1;

	// The stores remain on the existing-object edge with their original positions.
	const fallback = graph.blocks[from]!;
	const jump = fallback.pop()!;
	const moved = new Map([[phi, input]]);
	function move(index: number): number {
		const already = moved.get(index);
		if (already !== undefined) return already;
		if (index < graph.blocks[block]![0]! || index > stores.at(-1)!) return index;
		const copy = writer.operation(
			graph.op[index]!,
			graph.position[index]!,
			graph.a[index],
			graph.b[index],
			graph.c[index],
		);
		forEachValueOperand(graph, index, (value, slot) => {
			if (typeof slot !== "string") throw new Error("Initializer edge operand list");
			graph[slot][copy] = move(value);
		});
		fallback.push(copy);
		moved.set(index, copy);
		return copy;
	}
	for (const store of stores) move(store);
	fallback.push(jump);
	const removed = new Set(stores);
	graph.blocks[block] = graph.blocks[block]!.filter((index) => !removed.has(index));
}

/** Prepares the graph on a known allocation edge and keeps the existing-object edge dynamic. */
export function prepareFreshEdges(ir: FamilyIr): FamilyIr {
	if (
		ir.fixedBuiltins !== true ||
		!hasFamilyFlag(ir, FamilyFlag.phis) ||
		!hasFamilyFlag(ir, FamilyFlag.objects) ||
		ir.census[FamilyFlag.namedWrites]! + ir.census[FamilyFlag.elementWrites]! < MIN_STORES
	)
		return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const {
		uses,
		repeats,
		predecessors: { predecessors, predecessorStart },
	} = analysis;
	const plans: Array<Plan> = [];
	let work = MAX_WORK;
	const charge = (units: number) => (work -= units) >= 0;
	for (let block = 0; block < ir.blocks && work >= 0; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		const p = predecessorStart[block]!;
		if (
			repeats[block] !== 0 ||
			ir.op[start] !== Op.Phi ||
			ir.op[end - 1] === Op.Check ||
			end - start <= MIN_STORES ||
			predecessorStart[block + 1]! !== p + 2
		)
			continue;
		const one = predecessors[p]!;
		const two = predecessors[p + 1]!;
		const left = jumpTo(ir, one, block);
		const right = jumpTo(ir, two, block);
		if (left === undefined || right === undefined) continue;
		let first = start + 1;
		while (ir.op[first] === Op.Phi) first++;
		for (let phi = start; phi < first; phi++) {
			const slot = phi - start;
			const freshLeft = birthOf(ir, left, slot, uses);
			const freshRight = birthOf(ir, right, slot, uses);
			const birth = freshLeft ?? freshRight;
			if (birth === undefined) continue;
			const plan = evaluateFreshStores(ir, phi, first, end, charge);
			if (plan === undefined) continue;
			const members = new Set(plan.stores);
			if (
				plan.stores.some((store) => users(uses, store).some((use) => !members.has(use)))
			)
				continue;
			const fallback = freshLeft === undefined ? left : right;
			plans.push({
				block,
				birth,
				phi,
				from: freshLeft === undefined ? one : two,
				fresh: freshLeft === undefined ? two : one,
				input: ir.operands[ir.b[fallback]! + slot]!,
				data: plan.data,
				stores: plan.stores,
			});
			break;
		}
	}
	if (plans.length === 0) {
		analysis.handOver();
		return ir;
	}
	const writer = new GraphWriter(toGraph(ir));
	for (const plan of plans) applyPlan(writer, plan);
	const prepared = analysis.layOut(
		writer.graph,
		undefined,
		plans.map(({ birth }) => birth),
	);
	analysis.replace(prepared).handOver();
	return prepared;
}
