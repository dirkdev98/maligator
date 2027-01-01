import { FamilyAnalysis } from "./analysis.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	isReceivedLayout,
	Op,
	Receiver,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * Takes the vector of a closure and the receiver from the registers that they come in, as
 * values that the allocator can keep in another one. Without that the entry puts both in the
 * frame, and whatever needs them takes them from there. A function that suspends has to find
 * them again in its next call, so that one leaves them there. This comes last, as the passes
 * before it read the receiver wherever they need it, and don't know that a `CaptureRead`
 * needs anything.
 */
export function takeEntryValues(ir: FamilyIr): FamilyIr {
	if (ir.kind === "module" || ir.op[0] === Op.Resuming) return ir;
	if (hasFamilyFlag(ir, FamilyFlag.suspend)) return ir;
	const hasCaptures = ir.kind === "closure" && hasFamilyFlag(ir, FamilyFlag.captureReads);
	const first = ir.op.indexOf(Op.This);
	if (!hasCaptures && first < 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const hasReceiver = first >= 0 && needsReceiver(analysis, first);
	// A loop at the entry would take them again from registers that are long gone.
	if ((!hasCaptures && !hasReceiver) || analysis.predecessors.predecessorStart[1] !== 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const take = (op: number, a: number): number => {
		graph.a.push(a);
		graph.b.push(0);
		graph.c.push(0);
		graph.position.push(ir.position[0]!);
		return graph.op.push(op) - 1;
	};
	const taken: Array<number> = [];
	if (hasCaptures) taken.push(take(Op.OwnCaptures, 0));
	const receiver = hasReceiver ? take(Op.This, Receiver.taken) : -1;
	if (hasReceiver) {
		taken.push(receiver);
		for (const block of graph.blocks) {
			if (!block.some((index) => index < ir.length && ir.op[index] === Op.This)) continue;
			const others = block.filter((index) => ir.op[index] !== Op.This);
			block.splice(0, block.length, ...others);
		}
	}
	graph.blocks[0]!.unshift(...taken);
	const next = analysis.layOut(
		graph,
		hasReceiver ? (value) => (ir.op[value] === Op.This ? receiver : value) : undefined,
		[],
	);
	analysis.replace(next).handOver();
	return next;
}

/** Whether anything needs the receiver where the caller said what its layout is. */
function needsReceiver({ ir, uses }: FamilyAnalysis, first: number): boolean {
	const { userStart, users } = uses;
	for (let index = first; index >= 0; index = ir.op.indexOf(Op.This, index + 1))
		for (let use = userStart[index]!; use < userStart[index + 1]!; use++)
			if (!isReceivedLayout(ir, users[use]!)) return true;
	return false;
}
