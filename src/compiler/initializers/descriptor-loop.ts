import { FamilyAnalysis } from "../analysis.ts";
import {
	graphDescriptorLoop,
	isWideInitializerObject,
} from "../closed-commonjs-graph.ts";
import { dominates } from "../dominators.ts";
import { GraphWriter } from "../graph-writer.ts";
import { hasLoop, Op, toGraph } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import { isInLoopOf } from "../loops.ts";
import { moduleDataRegions } from "../module-data.ts";
import { runtime } from "../runtime-operations.ts";

const FOR_IN_KEYS = runtime("forInKeys");
const DEFINE_PROPERTY = runtime("definePropertyFields");
const INSTALL = runtime("tryInstallModuleData");

/** Keeps the original inlined loop as the slow edge of a descriptor region. */
export function prepareDescriptorLoops(
	ir: FamilyIr,
	symbol: string,
	closureSymbol: (closure: string) => string,
) {
	if (
		!ir.fixedBuiltins ||
		!hasLoop(ir) ||
		!ir.op
			.subarray(0, ir.length)
			.some(
				(op, index) =>
					op === Op.Runtime &&
					ir.a[index] === FOR_IN_KEYS &&
					isWideInitializerObject(ir, ir.operands[ir.b[index]!]!),
			)
	)
		return undefined;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const loops = analysis.loops;
	if (loops === undefined) {
		analysis.handOver();
		return undefined;
	}
	const { predecessorStart, predecessors } = analysis.predecessors;
	const plans: Array<{
		preheader: number;
		header: number;
		exit: number;
		first: number;
		image: NonNullable<ReturnType<typeof graphDescriptorLoop>>;
	}> = [];
	let offers = 12;
	for (let preheader = 0; preheader < ir.blocks && offers > 0; preheader++) {
		const lower = ir.blockStart[preheader]!;
		const last = ir.blockStart[preheader + 1]! - 1;
		if (ir.op[last] !== Op.Jump || loops.repeats[preheader]) continue;
		const header = ir.a[last]!;
		if (loops.innermost[header] !== header + 1) continue;
		const first =
			ir.op
				.subarray(lower, last)
				.findIndex(
					(op, offset) =>
						op === Op.Runtime &&
						ir.a[lower + offset] === FOR_IN_KEYS &&
						isWideInitializerObject(ir, ir.operands[ir.b[lower + offset]!]!),
				) + lower;
		if (first < lower) continue;
		const source = ir.operands[ir.b[first]!]!;
		offers--;
		const inLoop = (block: number) => isInLoopOf(loops, block, header);
		let exit = -1;
		let target = -1;
		for (let block = header; block < ir.blocks; block++) {
			if (!inLoop(block)) continue;
			const begin = ir.blockStart[block]!;
			const end = ir.blockStart[block + 1]!;
			for (let at = begin; at < end - 1 && target < 0; at++)
				target = descriptorReceiver(ir, at);
			for (const successor of successors(ir, end - 1)) {
				if (inLoop(successor)) continue;
				if (exit >= 0 && successor !== exit) {
					exit = -2;
					break;
				}
				exit = successor;
			}
			if (exit === -2) break;
		}
		if (target < 0 || exit < 0 || ir.op[ir.blockStart[exit]!] === Op.Phi) continue;
		if (
			predecessors
				.subarray(predecessorStart[header], predecessorStart[header + 1])
				.some((from) => from !== preheader && !inLoop(from))
		)
			continue;
		if (
			source === target ||
			ir.op[target] !== Op.Object ||
			ir.c[target] !== 0 ||
			target >= first ||
			!dominates(analysis.dominators, analysis.blockOf[target]!, preheader)
		)
			continue;
		const covered = (at: number) =>
			(at >= first && at <= last) || inLoop(analysis.blockOf[at]!);
		const uses = analysis.uses;
		if (
			!uses.users
				.subarray(uses.userStart[source], uses.userStart[source + 1])
				.every(covered)
		)
			continue;
		let leaks = false;
		for (let at = first; at < ir.length && !leaks; at++) {
			if (covered(at))
				leaks = !uses.users
					.subarray(uses.userStart[at], uses.userStart[at + 1])
					.every(covered);
		}
		if (leaks) continue;
		const image = graphDescriptorLoop(
			ir,
			{ block: preheader, index: first },
			source,
			target,
			closureSymbol,
			(block) => (inLoop(block) ? "enter" : block === exit ? "stop" : "reject"),
		);
		if (image !== undefined) plans.push({ preheader, header, exit, first, image });
	}
	if (plans.length === 0) {
		analysis.handOver();
		return undefined;
	}
	const writer = new GraphWriter(toGraph(ir));
	const graph = writer.graph;
	const definition = graph.callees.push({ kind: "symbol", symbol }) - 1;
	const products: Array<number> = [];
	for (const [ordinal, { preheader, header, exit, first, image }] of plans.entries()) {
		const position = ir.position[first]!;
		const miss = writer.newBlock();
		const body = graph.blocks[preheader]!;
		graph.blocks[miss]!.push(...body.splice(first - ir.blockStart[preheader]!));
		graph.edges[miss]!.push({ from: preheader, slot: 1 });
		graph.edges[exit]!.push({ from: preheader, slot: 0 });
		const incoming = graph.edges[header]!.findIndex((edge) => edge.from === preheader);
		graph.edges[header]![incoming] = { from: miss, slot: 0 };
		const self = writer.operation(Op.FunctionValue, position, definition);
		const selected = writer.operation(
			Op.Number,
			position,
			graph.constants.push(ordinal) - 1,
		);
		const operands = graph.operands.length;
		graph.operands.push(self, image.root, selected, ...image.inputs);
		const accepted = writer.operation(
			Op.Runtime,
			position,
			INSTALL,
			operands,
			3 + image.inputs.length,
		);
		body.push(
			self,
			selected,
			accepted,
			writer.operation(Op.Branch, position, accepted, exit, miss),
		);
		products.push(accepted);
	}
	const prepared = analysis.layOut(graph, undefined, products);
	analysis.replace(prepared).handOver();
	const images = plans.map(({ image }) => image);
	return {
		ir: prepared,
		image: {
			kind: "exportRegions" as const,
			data: moduleDataRegions(images),
			references: images.flatMap(({ references }) => references),
		},
	};
}

function descriptorReceiver(ir: FamilyIr, index: number): number {
	const op = ir.op[index];
	const target = ir.a[index]!;
	if (op === Op.Runtime && target === DEFINE_PROPERTY) return ir.operands[ir.b[index]!]!;
	if (
		op === Op.CallValue &&
		ir.op[target] === Op.GetNamed &&
		ir.names[ir.b[target]!] === "defineProperty"
	)
		return ir.operands[ir.b[index]!]!;
	return -1;
}

function successors(ir: FamilyIr, index: number): ReadonlyArray<number> {
	switch (ir.op[index]) {
		case Op.Jump:
			return [ir.a[index]!];
		case Op.Branch:
			return [ir.b[index]!, ir.c[index]!];
		case Op.Check:
			return [ir.b[index]!];
		default:
			return [];
	}
}
