import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { RUNTIME } from "./runtime-operations.ts";

/** Marks a member that is a locale and selects no installer; no property name is recorded as one. */
const PREFIX = "locale:";

/** Which argument of a method is its locale. */
const LOCALE_ARGUMENTS: ReadonlyMap<string, number> = new Map([
	["toLocaleString", 0],
	["toLocaleDateString", 0],
	["toLocaleTimeString", 0],
	["localeCompare", 1],
]);

/**
 * The locales a body names as literal arguments of Intl services and of the methods that
 * format or compare with one. They let a build say which of them the program leaves out.
 */
export function literalLocales(
	ir: FamilyIr,
): ReadonlyArray<{ readonly name: string; readonly index: number }> {
	const locales: Array<{ name: string; index: number }> = [];
	const add = (value: number | undefined) => {
		if (value !== undefined && ir.op[value] === Op.String)
			locales.push({ name: PREFIX + ir.names[ir.a[value]!]!, index: value });
	};
	const isService = (callee: number) => {
		if (ir.op[callee] !== Op.GetNamed) return false;
		const namespace = ir.a[callee]!;
		return ir.op[namespace] === Op.Global && ir.names[ir.a[namespace]!] === "Intl";
	};
	for (let index = 0; index < ir.length; index++) {
		const first = ir.b[index]!;
		const last = first + ir.c[index]!;
		// The operands before the arguments: the receiver, or the constructor.
		const argument = (at: number) => (at < last ? ir.operands[at] : undefined);
		if (ir.op[index] === Op.CallMethod) {
			const callee = ir.a[index]!;
			if (isService(callee)) add(argument(first + 1));
			else if (ir.op[callee] === Op.GetNamed) {
				const position = LOCALE_ARGUMENTS.get(ir.names[ir.b[callee]!]!);
				if (position !== undefined) add(argument(first + 1 + position));
			}
		} else if (
			ir.op[index] === Op.Runtime &&
			RUNTIME[ir.a[index]!]?.name === "construct" &&
			isService(ir.operands[first]!)
		)
			add(argument(first + 2));
	}
	return locales;
}

/** The locale that a recorded member is, if it is one. */
export function literalLocaleOf(member: string | null): string | undefined {
	return member?.startsWith(PREFIX) ? member.slice(PREFIX.length) : undefined;
}
