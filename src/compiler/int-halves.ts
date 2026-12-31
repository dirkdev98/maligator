import { Op } from "./ir.ts";
import type { FamilyIr, PhiIndex } from "./ir.ts";

/** How a version of the code has a value. */
export interface Holds {
	/** As the box that it is in memory, which has the tag above an int32. */
	readonly boxed: (value: number) => boolean;
	readonly int32: (value: number) => boolean;
}

/**
 * Per value, whether a register with it as an int32 has nothing above it but zeros or the tag
 * of its box, so that one instruction makes it a box. What gives an int32 with an instruction
 * for words leaves zeros there. A product or a sum of wider integers can leave its sign, and
 * so can one with a constant past an int32, even if its own result is an int32.
 */
export function clearHalves(
	ir: FamilyIr,
	{ boxed, int32 }: Holds,
	{ phiStart, phiValues }: PhiIndex,
): Uint8Array {
	const { op, a, b, constants, length } = ir;
	const clear = new Uint8Array(length);
	const phis: Array<number> = [];
	const isWordConstant = (value: number) => {
		const constant = constants[a[value]!]!;
		return (constant | 0) === constant;
	};
	const isWord = (value: number) =>
		op[value] === Op.Number ? isWordConstant(value) : int32(value);
	for (let index = 0; index < length; index++) {
		if (op[index] === Op.Number) clear[index] = isWordConstant(index) ? 1 : 0;
		else if (!int32(index)) continue;
		else if (op[index] === Op.Phi) {
			clear[index] = 1;
			phis.push(index);
		} else if (op[index] === Op.GuessNumber) clear[index] = boxed(a[index]!) ? 1 : 0;
		else if (op[index] === Op.Add || op[index] === Op.Sub)
			clear[index] = isWord(a[index]!) && isWord(b[index]!) ? 1 : 0;
	}
	for (let changed = true; changed;) {
		changed = false;
		for (const phi of phis) {
			if (clear[phi] === 0) continue;
			const inputs = phiValues.subarray(phiStart[phi], phiStart[phi + 1]);
			if (inputs.every((input) => clear[input] === 1)) continue;
			clear[phi] = 0;
			changed = true;
		}
	}
	return clear;
}
