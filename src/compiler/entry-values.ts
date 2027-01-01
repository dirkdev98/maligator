import { FamilyAnalysis } from "./analysis.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	isReceivedLayout,
	knowsLayout,
	Op,
	receivedBy,
	Receiver,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * Takes the vector of a closure, the receiver and what the caller said of its layout from the
 * registers that they come in, as values that the allocator can keep in another one. Without
 * that the entry puts them in the frame, and whatever needs them takes them from there. A
 * function that suspends has to find them again in its next call, so that one leaves them
 * there. This comes last, as the passes before it read the receiver wherever they need it, and
 * don't know that a `CaptureRead` needs anything.
 */
export function takeEntryValues(ir: FamilyIr): FamilyIr {
	if (ir.kind === "module" || ir.op[0] === Op.Resuming) return ir;
	if (hasFamilyFlag(ir, FamilyFlag.suspend)) return ir;
	const hasCaptures = ir.kind === "closure" && hasFamilyFlag(ir, FamilyFlag.captureReads);
	const first = ir.op.indexOf(Op.This);
	if (!hasCaptures && first < 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const received = first < 0 ? -1 : ir.op.findIndex((_, at) => isReceivedLayout(ir, at));
	const isNeeded = first >= 0 && needsReceiver(analysis, first);
	const hasReceiver = isNeeded || received >= 0;
	// A loop at the entry would take them again from registers that are long gone.
	if ((!hasCaptures && !hasReceiver) || analysis.predecessors.predecessorStart[1] !== 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const taken: Array<number> = [];
	const take = (op: number, a: number, b = 0, c = 0): number => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(ir.position[0]!);
		const value = graph.op.push(op) - 1;
		taken.push(value);
		return value;
	};
	if (hasCaptures) take(Op.OwnCaptures, 0);
	// Only a look at one that the caller said nothing of reads it where it isn't needed.
	const receiver = hasReceiver
		? take(Op.This, isNeeded ? Receiver.taken : Receiver.inFrame)
		: -1;
	const layout = received < 0 ? -1 : take(Op.Layout, receiver, ir.b[received], 3);
	const takenFor = (value: number): number => {
		if (hasReceiver && ir.op[value] === Op.This) return receiver;
		return layout >= 0 && isReceivedLayout(ir, value) ? layout : value;
	};
	if (hasReceiver)
		for (const [block, body] of graph.blocks.entries())
			graph.blocks[block] = body.filter((value) => takenFor(value) === value);
	graph.blocks[0]!.unshift(...taken);
	const changed: Array<number> = [];
	if (layout >= 0)
		for (let call = 0; call < ir.length; call++) {
			const asked = receivedBy(ir, call);
			if (asked === undefined || !knowsLayout(ir.names[ir.b[received]!]!, asked))
				continue;
			const passed = ir.b[call]! + 1;
			if (ir.op[ir.operands[passed]!] !== Op.This) continue;
			graph.operands[passed] = layout;
			changed.push(call);
		}
	const next = analysis.layOut(graph, takenFor, changed);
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
