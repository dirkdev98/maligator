import { Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";

export const UNRESOLVED = Symbol();

interface WalkOptions<Value> {
	readonly values: Array<Value | typeof UNRESOLVED>;
	readonly first?: { readonly block: number; readonly index: number };
	readonly charge: (units: number) => boolean;
	readonly branch: (value: Value) => boolean | typeof UNRESOLVED;
	readonly take?: (block: number) => "enter" | "stop" | "reject";
	readonly complete?: (block: number) => boolean;
}

/** Follows known SSA edges, taking jump operands together before replacing the target's phis. */
export function walkInitialization<Value>(
	ir: FamilyIr,
	{ values, first, charge, branch, take, complete }: WalkOptions<Value>,
	step: (index: number) => Value | typeof UNRESOLVED,
): Value | typeof UNRESOLVED {
	let block = first?.block ?? 0;
	let index = first?.index ?? ir.blockStart[block]!;
	let incoming: ReadonlyArray<Value | typeof UNRESOLVED> = [];
	for (;;) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		let next = -1;
		for (; index < end; index++) {
			if (!charge(1)) return UNRESOLVED;
			const a = ir.a[index]!;
			const b = ir.b[index]!;
			const c = ir.c[index]!;
			switch (ir.op[index]) {
				case Op.Jump:
					if (!charge(c)) return UNRESOLVED;
					incoming = Array.from(
						ir.operands.subarray(b, b + c),
						(input) => values[input]!,
					);
					next = a;
					break;
				case Op.Branch: {
					const value = values[a]!;
					if (value === UNRESOLVED) return UNRESOLVED;
					const truthy = branch(value);
					if (truthy === UNRESOLVED) return UNRESOLVED;
					incoming = [];
					next = truthy ? b : c;
					break;
				}
				case Op.Check:
					// An unresolved operation stops the walk before reaching its exception edge.
					incoming = [];
					next = b;
					break;
				case Op.Phi:
					values[index] = incoming[index - start]!;
					continue;
				case Op.Return:
					return step(index);
				default:
					values[index] = step(index);
					if (values[index] === UNRESOLVED) return UNRESOLVED;
					continue;
			}
			break;
		}
		if (next < 0) return UNRESOLVED;
		const decision = take?.(next);
		if (decision === "stop") return complete?.(next) ? step(-1) : UNRESOLVED;
		if (decision === "reject") return UNRESOLVED;
		block = next;
		index = ir.blockStart[block]!;
	}
}
