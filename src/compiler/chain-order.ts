import type { FamilyAnalysis } from "./analysis.ts";
import { forEachValueOperand, isBitwise, isConstant, Op } from "./ir.ts";
import { isCounterStep } from "./types.ts";

/** More than any path through the body of a loop takes. */
const TURN = 2 ** 20;

/** About how many cycles after its operands an operation has its result. */
function latencyOf(op: number): number {
	if (op === Op.Mul) return 3;
	return op === Op.Add || op === Op.Sub || op === Op.BitNot || isBitwise(op) ? 1 : 4;
}

/**
 * Per value: about when it is there, on a processor that starts all that isn't waiting for
 * something else. What a loop carries from turn to turn comes after all else, since the rest
 * is worked out turns ahead. So are its counters, each a step behind the one before it.
 */
function readiness(analysis: FamilyAnalysis): Int32Array {
	const { ir, loops } = analysis;
	const { phiStart, phiValues } = analysis.phis;
	const ready = analysis.scratch.int32(ir.length);
	for (let block = 0; block < ir.blocks; block++) {
		let turns = 0;
		if (loops?.innermost[block] === block + 1)
			for (let loop = block + 1; loop !== 0; loop = loops.parent[loop - 1]!)
				turns += TURN;
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index]!;
			if (isConstant(op)) continue;
			let from = 0;
			const waitFor = (value: number) => {
				from = Math.max(from, ready[value]!);
			};
			if (op === Op.Phi) {
				const values = phiValues.subarray(phiStart[index], phiStart[index + 1]);
				if (turns === 0) values.forEach(waitFor);
				else if (!values.some((next) => isCounterStep(ir, next) && ir.a[next] === index))
					from = turns;
				ready[index] = from;
				continue;
			}
			forEachValueOperand(ir, index, waitFor);
			ready[index] = from + latencyOf(op);
		}
	}
	return ready;
}

/**
 * The operands of each run of one logical operator, as in `r ^ (n ^ p)`, by its last
 * operation, in the order that has the result soonest. The others of the run get none. Runs
 * that are as soon done in the order of the source are left out.
 *
 * `handed` has the integers that only the next operation reads, with that operation, so no
 * register changes within a run. `isTaken` has the operations that do more than their operator.
 */
export function orderChains(
	analysis: FamilyAnalysis,
	handed: ReadonlyMap<number, number>,
	isTaken: (index: number) => boolean,
): ReadonlyMap<number, ReadonlyArray<number>> | undefined {
	const { ir } = analysis;
	const continues = (index: number) => {
		const reader = handed.get(index);
		const op = ir.op[index]!;
		return (
			(op === Op.BitAnd || op === Op.BitOr || op === Op.BitXor) &&
			reader !== undefined &&
			ir.op[reader] === op &&
			!isTaken(index) &&
			!isTaken(reader)
		);
	};
	let ready: Int32Array | undefined;
	let chains: Map<number, ReadonlyArray<number>> | undefined;
	const continued = new Set<number>();
	for (const first of handed.keys()) {
		if (continued.has(first) || !continues(first)) continue;
		const run = [first];
		const operands = [ir.a[first]!, ir.b[first]!];
		for (let last = first; continues(last);) {
			const reader = handed.get(last)!;
			operands.push(ir.a[reader] === last ? ir.b[reader]! : ir.a[reader]!);
			continued.add(reader);
			run.push(reader);
			last = reader;
		}
		// A literal is part of its instruction, and a temporary is gone after the next one.
		if (operands.some((value) => isConstant(ir.op[value]!) || handed.has(value)))
			continue;
		ready ??= readiness(analysis);
		const at = ready;
		const done = (order: ReadonlyArray<number>) =>
			order.reduce((soonest, value) => Math.max(soonest, at[value]!) + 1, 0);
		const ordered = operands.toSorted((left, right) => at[left]! - at[right]!);
		if (done(ordered) >= done(operands)) continue;
		chains ??= new Map();
		for (const index of run) chains.set(index, []);
		chains.set(run.at(-1)!, ordered);
	}
	return chains;
}
