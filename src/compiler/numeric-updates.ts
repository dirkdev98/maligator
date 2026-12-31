import { FamilyAnalysis } from "./analysis.ts";
import { FamilyFlag, familyIr, lacksFamilyFlag, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { numberAt } from "./turns.ts";

const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");

/**
 * Makes the conversion and the addition of each `++` and `--` the operations that `keepsBigInt`
 * knows. Everything that computes with Numbers then takes them as it does any other sum, and
 * only what they do with a BigInt sets them apart.
 */
export function updatesAsSums(ir: FamilyIr): FamilyIr {
	if (lacksFamilyFlag(ir, FamilyFlag.runtime)) return ir;
	const found: Array<number> = [];
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Runtime) continue;
		const operation = ir.a[index]!;
		if (
			operation === TO_NUMERIC ||
			(operation === NUMERIC_UPDATE &&
				Math.abs(numberAt(ir, ir.operands[ir.b[index]! + 1]!)) === 1)
		)
			found.push(index);
	}
	if (found.length === 0) return ir;
	const [op, a, b, c] = [ir.op.slice(), ir.a.slice(), ir.b.slice(), ir.c.slice()];
	for (const index of found) {
		const first = b[index]!;
		const isConversion = a[index] === TO_NUMERIC;
		const goesUp = !isConversion && numberAt(ir, ir.operands[first + 1]!) > 0;
		op[index] = isConversion ? Op.ToNumber : Op.Add;
		a[index] = ir.operands[first]!;
		b[index] = isConversion ? 2 : ir.operands[first + 1]!;
		// The unit may come out of a saved state later, where only this still tells which one it is.
		c[index] = isConversion ? 0 : goesUp ? 1 : 2;
	}
	const next = familyIr(ir, { ...ir, op, a, b, c });
	FamilyAnalysis.revise(ir, next, "values", []);
	return next;
}
