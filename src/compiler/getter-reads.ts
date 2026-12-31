import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/** What the name of a getter starts with, as its function has it. */
export const GETTER = "get ";

const DEFINITION = /\bget\s+([\p{ID_Start}$_][\p{ID_Continue}$]*)\s*\(/gu;

/**
 * The names that a source gives a getter, in order, going by its text. They only choose the
 * reads that are worth a test for one, so a name out of a comment costs that test and no more.
 * The `length` of anything else than an Array or a string is rare next to those.
 */
export function gettersIn(text: string): ReadonlyArray<string> {
	const names = new Set<string>();
	for (const [, name] of text.matchAll(DEFINITION)) names.add(name!);
	names.delete("length");
	return [...names].sort();
}

/** The reads of a family that may run a getter, by name, without those that only find a method. */
export function getterReads(
	ir: FamilyIr,
	getters: ReadonlyArray<string>,
): ReadonlyMap<string, Array<number>> {
	const reads = new Map<string, Array<number>>();
	if (getters.length === 0) return reads;
	const names = new Set(getters);
	const wanted = ir.names.map((name) => names.has(name));
	if (!wanted.includes(true)) return reads;
	const { op, a, b } = ir;
	const methods = new Set<number>();
	for (let index = 0; index < ir.length; index++)
		if (op[index] === Op.CallMethod) methods.add(a[index]!);
	for (let index = 0; index < ir.length; index++) {
		if (op[index] !== Op.GetNamed || !wanted[b[index]!]) continue;
		if (methods.has(index) || op[a[index]!] === Op.Global) continue;
		const name = ir.names[b[index]!]!;
		const known = reads.get(name);
		if (known === undefined) reads.set(name, [index]);
		else known.push(index);
	}
	return reads;
}
