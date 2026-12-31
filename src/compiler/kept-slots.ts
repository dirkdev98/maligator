import { FamilyAnalysis } from "./analysis.ts";
import type { FamilyInputs } from "./facts.ts";
import { gatherFirstStores } from "./first-stores.ts";
import { familyIr, inheritedPart, Op, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { keptByInstances, keptByLiterals } from "./layouts.ts";
import { runtime } from "./runtime-operations.ts";
import { returnsInstance } from "./sites.ts";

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
 * function can also be called for an object of another one, which has its own by then. The
 * object of a class with a parent has those of that when `super()` returns it.
 */
export function keepingInInstances(ir: FamilyIr, { placements }: FamilyInputs): FamilyIr {
	const names = keptByInstances(placements);
	if (names === undefined) return ir;
	const receivers: Array<number> = [];
	if (inheritedPart(names) !== "") {
		for (let index = 0; index < ir.length; index++)
			if (returnsInstance(ir, index)) receivers.push(index);
	} else if (ir.op.includes(Op.This)) receivers.push(ir.op.indexOf(Op.This));
	if (receivers.length === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { blockOf, predecessors } = analysis;
	const graph = toGraph(ir);
	const name = graph.names.push(names) - 1;
	for (const receiver of receivers.toReversed()) {
		const add = (op: number, a: number, b: number, c: number): number => {
			graph.a.push(a);
			graph.b.push(b);
			graph.c.push(c);
			graph.position.push(ir.position[receiver]!);
			return graph.op.push(op) - 1;
		};
		let block = blockOf[receiver]!;
		let at = receiver - ir.blockStart[block]! + 1;
		if (ir.op[receiver + 1] === Op.Check) {
			// A block that other ways lead to as well has no place where there is an object.
			block = ir.b[receiver + 1]!;
			const { predecessorStart } = predecessors;
			if (predecessorStart[block + 1]! - predecessorStart[block]! !== 1) continue;
			at = 0;
		}
		// The stores after it are easier to do at once without that between them.
		const next = graph.blocks[block]![at];
		if (next !== undefined && ir.op[next] === Op.Cell && ir.a[next] === receiver) at++;
		const text = add(Op.String, name, 0, 0);
		const start = graph.operands.length;
		graph.operands.push(receiver, text);
		graph.blocks[block]!.splice(at, 0, text, add(Op.Runtime, KEEP_SLOTS, start, 2));
	}
	const keeping = analysis.layOut(graph, undefined, []);
	analysis.replace(keeping).handOver();
	return gatherFirstStores(keeping);
}
