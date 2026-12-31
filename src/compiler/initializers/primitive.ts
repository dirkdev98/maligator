import { constantValue, foldBinary, foldUnary } from "../folding.ts";
import type { ConstantValue } from "../folding.ts";
import { isBinary, isConstant, Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import { UNRESOLVED } from "./walk.ts";

export function isPrimitive(value: unknown): value is ConstantValue {
	return (
		value === null ||
		value === undefined ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	);
}

export function literal(ir: FamilyIr, index: number): ConstantValue | typeof UNRESOLVED {
	const op = ir.op[index]!;
	const a = ir.a[index]!;
	if (op === Op.String) return ir.names[a]!;
	if (!isConstant(op)) return UNRESOLVED;
	return constantValue(op, op === Op.Number ? ir.constants[a]! : a);
}

export function evaluatePrimitive(
	op: number,
	left: unknown,
	right: unknown,
	b: number,
	c: number,
	charge: (units: number) => boolean,
): ConstantValue | typeof UNRESOLVED {
	if (!isPrimitive(left)) return UNRESOLVED;
	const units = typeof left === "string" ? left.length : 16;
	if (isBinary(op)) {
		if (!isPrimitive(right)) return UNRESOLVED;
		const total = units + (typeof right === "string" ? right.length : 16);
		if (total > 32 && !charge(total)) return UNRESOLVED;
		return foldBinary(op, left, right);
	}
	switch (op) {
		case Op.Neg:
		case Op.Not:
		case Op.BitNot:
		case Op.ToNumber:
		case Op.ToString:
		case Op.IsNullish:
		case Op.TypeofIs:
			return units <= 16 || charge(units) ? foldUnary(op, left, b, c) : UNRESOLVED;
		// The value is known here, so nothing has to be guessed about it.
		case Op.GuessNumber:
			return left;
		default:
			return UNRESOLVED;
	}
}
