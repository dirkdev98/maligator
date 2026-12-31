import { FamilyAnalysis } from "./analysis.ts";
import { isComparison, Op, toGraph } from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { kindsByOperation } from "./types.ts";
import { Type } from "./value-types.ts";

/** Whether an operation is a test that gives the same answer whenever it runs. */
function isTimeless(ir: FamilyIr, index: number): boolean {
	switch (ir.op[index]) {
		case Op.StrictEq:
		case Op.StrictNe:
		case Op.IsNullish:
		case Op.TypeofIs:
			return true;
		default:
			// The other comparisons convert whatever is no Number.
			return (
				isComparison(ir.op[index]!) &&
				kindsByOperation(ir, ir.a[index]!) === Type.number &&
				kindsByOperation(ir, ir.b[index]!) === Type.number
			);
	}
}

/**
 * Moves a test to the branch that is all it is for. The two then take one jump, while an
 * answer that has to outlive the operations between them is made into a value and asked again.
 */
export function testsLate(ir: FamilyIr): FamilyIr {
	const { op, a, blockStart } = ir;
	let analysis: FamilyAnalysis | undefined;
	let graph: Graph | undefined;
	for (let block = 0; block < ir.blocks; block++) {
		const branch = blockStart[block + 1]! - 1;
		if (op[branch] !== Op.Branch) continue;
		const test = a[branch]!;
		if (test === branch - 1 || !isTimeless(ir, test)) continue;
		analysis ??= FamilyAnalysis.begin(ir, "optimize");
		const { userStart } = analysis.uses;
		if (userStart[test + 1]! - userStart[test]! !== 1) continue;
		const home = analysis.blockOf[test]!;
		// Into a loop it would run on every turn.
		if (
			home !== block &&
			analysis.loops !== undefined &&
			analysis.loops.innermost[home] !== analysis.loops.innermost[block]
		)
			continue;
		graph ??= toGraph(ir);
		const from = graph.blocks[home]!;
		from.splice(from.indexOf(test), 1);
		graph.blocks[block]!.splice(-1, 0, test);
	}
	if (analysis === undefined) return ir;
	const next = graph === undefined ? analysis : analysis.replace(analysis.layOut(graph));
	next.handOver();
	return next.ir;
}
