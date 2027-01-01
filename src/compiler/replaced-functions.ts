import { effectsOf, OBSERVABLE } from "./effects.ts";
import { isConstant, isTerminator, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { lockedKind } from "./locked-paths.ts";
import { runtime } from "./runtime-operations.ts";

const ASSIGN_CONTEXT = runtime("assignContext");
const READ_CONTEXT = runtime("readContext");

/** What an operation takes from the call, the closure or the function that it is part of. */
const OWN: ReadonlySet<number> = new Set([
	Op.This,
	Op.Invocation,
	Op.Captures,
	Op.OwnCaptures,
	Op.CaptureRead,
	Op.Rest,
	Op.Closure,
	Op.Runtime,
]);

const NO_FACTS = { isPrimitive: () => false, mayBeString: () => true };

/**
 * Whether the first call of a function only puts the closure `value` of `replacement` in its
 * place and calls that: `function f(a) { return f = (b) => typeof b, f(a); }`. Transpilers write
 * their helpers this way, to choose between two of them on the first call. All calls can then
 * go to the replacement, as long as nothing but calls reads the binding.
 */
export function standsIn(ir: FamilyIr, value: number, replacement: FamilyIr): boolean {
	const count = argumentsHandedOver(ir, value);
	return count >= 0 && onlyAnswers(replacement, count);
}

/** How many of its own arguments the function passes on, in order, or -1 if it does more. */
function argumentsHandedOver(ir: FamilyIr, replacement: number): number {
	if (ir.async || ir.generator || ir.classConstructor !== undefined) return -1;
	let assigned = -1;
	let call = -1;
	const isCell = (read: number) => {
		const [start, other] = [ir.b[read]!, ir.b[assigned]!];
		const slotOf = (at: number) => ir.constants[ir.a[ir.operands[at + 1]!]!];
		return ir.operands[start] === ir.operands[other] && slotOf(start) === slotOf(other);
	};
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		if (isConstant(op) || op === Op.Param || op === Op.Captures || op === Op.CaptureRead)
			continue;
		if (op === Op.Jump && ir.blockStart[a] === index + 1) continue;
		if (lockedKind(ir, index) !== undefined) continue;
		if (op === Op.Closure && index === replacement) continue;
		if (op === Op.Runtime && a === ASSIGN_CONTEXT && assigned < 0) {
			if (ir.operands[ir.b[index]! + 2] !== replacement) return -1;
			assigned = index;
			continue;
		}
		if (assigned < 0) return -1;
		if (op === Op.Runtime && a === READ_CONTEXT && isCell(index)) continue;
		if (op === Op.CallValue && call < 0) {
			if (a !== replacement && ir.op[a] !== Op.Runtime) return -1;
			for (let argument = 0; argument < ir.c[index]!; argument++) {
				const given = ir.operands[ir.b[index]! + argument]!;
				if (ir.op[given] !== Op.Param || ir.a[given] !== argument) return -1;
			}
			call = index;
			continue;
		}
		return op === Op.Return && call >= 0 && a === call ? ir.c[call]! : -1;
	}
	return -1;
}

/**
 * Whether a function only works out an answer from its first `count` arguments. Then it makes no
 * difference which closure of it a call reaches, and no error can tell how it was called.
 */
function onlyAnswers(ir: FamilyIr, count: number): boolean {
	if (ir.async || ir.generator || ir.classConstructor !== undefined) return false;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.Param ? ir.a[index]! >= count : OWN.has(op)) return false;
		if (op === Op.Return || op === Op.Jump || op === Op.Branch) continue;
		if (isTerminator(op) || (effectsOf(ir, index, NO_FACTS) & OBSERVABLE) !== 0)
			return false;
	}
	return true;
}
