import type { DirectEntry } from "./direct-entry.ts";
import { Op, parametersOf, REGISTER_ARGUMENTS } from "./ir.ts";
import type { FamilyIr, Signature } from "./ir.ts";
import { ANY, Type } from "./value-types.ts";

/** An alternate body whose signature is guaranteed along the call path that selects it. */
export interface KindEntry {
	readonly symbol: string;
	readonly signature: Signature;
}

/**
 * A relational operation has a small Number path when the same parameters also
 * go through language-kind predicates. Spending a version on that path can
 * remove whole decisions, including predicates in bodies that it copies.
 */
export function numberEntry(
	ir: FamilyIr,
	direct: DirectEntry | undefined,
): Signature | undefined {
	if (direct === undefined || direct.parameters === 0 || ir.length > 384)
		return undefined;
	if (
		!ir.op.includes(Op.Lt) &&
		!ir.op.includes(Op.Gt) &&
		!ir.op.includes(Op.Le) &&
		!ir.op.includes(Op.Ge)
	)
		return undefined;
	const tests = new Uint8Array(REGISTER_ARGUMENTS);
	let compares = 0;
	for (let at = 0; at < ir.length; at++) {
		const op = ir.op[at];
		const a = ir.a[at]!;
		const b = ir.b[at]!;
		const left = ir.op[a] === Op.Param;
		const right = ir.op[b] === Op.Param;
		if (op === Op.Lt || op === Op.Gt || op === Op.Le || op === Op.Ge) {
			if (left) compares |= 1 << ir.a[a]!;
			if (right) compares |= 1 << ir.a[b]!;
		} else if (op === Op.StrictEq || op === Op.StrictNe) {
			if (left && (a === b || ir.op[b] === Op.Null || ir.op[b] === Op.Undefined))
				tests[ir.a[a]!]!++;
			else if (right && (ir.op[a] === Op.Null || ir.op[a] === Op.Undefined))
				tests[ir.a[b]!]!++;
		} else if (left && (op === Op.TypeOf || op === Op.TypeofIs || op === Op.IsNullish))
			tests[ir.a[a]!]!++;
	}
	const reads = parametersOf(ir).map((value) => ir.a[value]!);
	let saved = 0;
	const parameters = Array.from({ length: Math.max(...reads) + 1 }, (_, at) => {
		const useful = compares & (1 << at);
		if (useful) saved += tests[at]!;
		return useful ? Type.number : ANY;
	});
	return saved >= 4 ? { parameters, returns: ANY } : undefined;
}
