import { FamilyAnalysis } from "./analysis.ts";
import type { FamilyInputs } from "./facts.ts";
import { familyIr, Op, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { keptByInstances, keptByLiterals } from "./layouts.ts";
import { runtime } from "./runtime-operations.ts";

const KEEP_SLOTS = runtime("keepSlots");

/** `ir` with the names that the literals of `body`, which it comes from, keep slots for. */
export function keepingInLiterals(
	ir: FamilyIr,
	body: FamilyIr,
	{ placements }: FamilyInputs,
): FamilyIr {
	const kept = keptByLiterals(body, placements);
	if (kept === undefined) return ir;
	const next = familyIr({ ...ir, kept: new Map([...(ir.kept ?? []), ...kept]) }, ir, ir);
	FamilyAnalysis.revise(ir, next, "values", []);
	return next;
}

/**
 * Has a constructor keep slots in its object before it does anything with that. The same
 * function can also be called for an object of another one, which has its own by then.
 */
export function keepingInInstances(ir: FamilyIr, { placements }: FamilyInputs): FamilyIr {
	const names = keptByInstances(placements);
	const receiver = names === undefined ? -1 : ir.op.indexOf(Op.This);
	if (names === undefined || receiver < 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const graph = toGraph(ir);
	const position = ir.position[receiver]!;
	const add = (op: number, a: number, b: number, c: number): number => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const text = add(Op.String, graph.names.push(names) - 1, 0, 0);
	const start = graph.operands.length;
	graph.operands.push(receiver, text);
	const block = analysis.blockOf[receiver]!;
	graph.blocks[block]!.splice(
		receiver - ir.blockStart[block]! + 1,
		0,
		text,
		add(Op.Runtime, KEEP_SLOTS, start, 2),
	);
	const keeping = analysis.layOut(graph, undefined, []);
	analysis.replace(keeping).handOver();
	return keeping;
}
