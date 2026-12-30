import type { FamilyAnalysis } from "./analysis.ts";
import type { FamilyInputs } from "./facts.ts";
import { COMMONJS_WRAPPER, CommonJSParameter } from "./graph.ts";
import { Op } from "./ir.ts";

type RequireTarget = NonNullable<FamilyInputs["requires"]>[number];
type DirectTarget = Extract<RequireTarget, { readonly kind: "commonjs" | "builtin" }>;

export interface DirectRequires {
	readonly parameter: number;
	readonly calls: ReadonlyMap<number, DirectTarget>;
}

/**
 * A wrapper can do without constructing its own require function when only its own
 * linked calls can see that parameter. Module namespaces and binding reads normally
 * occur while the edge table is built, so their presence keeps that entry path.
 */
export function directRequires(
	analysis: FamilyAnalysis,
	requires: FamilyInputs["requires"],
): DirectRequires | undefined {
	const { ir } = analysis;
	if (ir.name !== COMMONJS_WRAPPER || requires === undefined || requires.length === 0)
		return undefined;
	const parameter = ir.op.findIndex(
		(op, index) => op === Op.Param && ir.a[index] === CommonJSParameter.require,
	);
	if (parameter < 0) return undefined;
	const targets = new Map<string, DirectTarget>();
	for (const target of requires) {
		if (target.base !== undefined || target.kind === "resolve") continue;
		if (target.kind !== "commonjs" && target.kind !== "builtin") return undefined;
		targets.set(target.specifier, target);
	}
	if (targets.size === 0) return undefined;
	const { users, userStart } = analysis.uses;
	const calls = new Map<number, DirectTarget>();
	for (let at = userStart[parameter]!, end = userStart[parameter + 1]!; at < end; at++) {
		const call = users[at]!;
		if (ir.op[call] !== Op.CallValue || ir.a[call] !== parameter || ir.c[call] !== 1)
			return undefined;
		const value = ir.operands[ir.b[call]!]!;
		if (ir.op[value] !== Op.String) return undefined;
		const target = targets.get(ir.names[ir.a[value]!]!);
		if (target === undefined) return undefined;
		calls.set(call, target);
	}
	return calls.size === 0 ? undefined : { parameter, calls };
}
