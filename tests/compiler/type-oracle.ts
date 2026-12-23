import { indexPhis, Op, Suspension } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { typeOf } from "../../src/compiler/types.ts";

/**
 * The types of `ir` by evaluating every operation in turn until a whole round changes
 * nothing. `inferTypes` promises the same answer for every value while it evaluates only
 * what a change reaches.
 */
export function solvedTypes(ir: FamilyIr, speculate = false): Uint8Array {
	const { phiStart, phiValues } = indexPhis(ir);
	/** Where the values start that each suspension saves. */
	const savedBy = new Map<number, number>();
	for (const [index, op] of ir.op.entries())
		if (op === Op.Suspend)
			savedBy.set(ir.a[index]! >>> Suspension.kindBits, ir.b[index]! + 2);
	const types = new Uint8Array(ir.length);
	const evaluate = (index: number): number => {
		if (ir.op[index] === Op.Phi)
			return phiValues
				.subarray(phiStart[index], phiStart[index + 1])
				.reduce((kinds, value) => kinds | types[value]!, 0);
		if (ir.op[index] === Op.Restore)
			return types[ir.operands[savedBy.get(ir.c[index]!)! + ir.b[index]!]!]!;
		return typeOf(ir, index, types, speculate);
	};
	for (let changed = true; changed;) {
		changed = false;
		for (let index = 0; index < ir.length; index++) {
			const kinds = types[index]! | evaluate(index);
			if (kinds === types[index]) continue;
			types[index] = kinds;
			changed = true;
		}
	}
	return types;
}
