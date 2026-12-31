import { FamilyAnalysis } from "../analysis.ts";
import { graphRegion, isInitializerBirth } from "../closed-commonjs-graph.ts";
import type { PreparedGraph } from "../closed-commonjs-graph.ts";
import { GraphWriter } from "../graph-writer.ts";
import { FamilyFlag, hasFamilyFlag, isConstant, Op, toGraph } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import { runtime } from "../runtime-operations.ts";

const MATERIALIZE = runtime("materializeModuleData");
const MAX_OPERATIONS = 512;
const MAX_REGIONS = 12;

/** Replaces an unescaped allocation interval at its original site. */
export function preparePartialModule(
	ir: FamilyIr,
	symbol: string,
	closureSymbol: (closure: string) => string,
): { readonly ir: FamilyIr; readonly image: PreparedGraph } | undefined {
	if (ir.length > MAX_OPERATIONS || !hasFamilyFlag(ir, FamilyFlag.closures))
		return undefined;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { uses, repeats } = analysis;
	let attempts = MAX_REGIONS;
	for (let block = 0; block < ir.blocks && attempts > 0; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		if (repeats[block] !== 0 || ir.op[end - 1] === Op.Check) continue;
		for (let first = start; first < end && attempts > 0; first++) {
			if (!isInitializerBirth(ir, first)) continue;
			attempts--;
			const region = graphRegion(ir, first, end - 1, uses, closureSymbol);
			if (region === undefined) continue;
			const { root } = region;
			const writer = new GraphWriter(toGraph(ir));
			const graph = writer.graph;
			const source = writer.operation(
				Op.FunctionValue,
				ir.position[root]!,
				graph.callees.push({ kind: "symbol", symbol }) - 1,
			);
			graph.op[root] = Op.Runtime;
			graph.a[root] = MATERIALIZE;
			graph.b[root] =
				graph.operands.push(source, ...region.inputs) - 1 - region.inputs.length;
			graph.c[root] = 1 + region.inputs.length;
			graph.blocks[block] = graph.blocks[block]!.flatMap((at) => {
				if (at === root) return [source, root];
				const op = ir.op[at]!;
				return at >= region.from && at < region.end && op !== Op.String && !isConstant(op)
					? []
					: [at];
			});
			const prepared = analysis.layOut(graph, undefined, [root]);
			analysis.replace(prepared).handOver();
			return { ir: prepared, image: region };
		}
	}
	analysis.handOver();
	return undefined;
}
