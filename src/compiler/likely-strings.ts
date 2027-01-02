import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { placeOf } from "./views.ts";

/** The methods that strings have and no other built-in does. */
export const STRING_METHODS: ReadonlySet<string> = new Set([
	"charAt",
	"charCodeAt",
	"codePointAt",
	"endsWith",
	"localeCompare",
	"match",
	"matchAll",
	"normalize",
	"padEnd",
	"padStart",
	"replace",
	"replaceAll",
	"search",
	"split",
	"startsWith",
	"substr",
	"substring",
	"toLowerCase",
	"toUpperCase",
	"trim",
	"trimEnd",
	"trimStart",
]);

/**
 * Tells which values of a family are most likely strings: one of their methods is read from
 * that value, or from another that came from the same place. It only chooses what to test first.
 */
export function likelyStrings(ir: FamilyIr): (value: number) => boolean {
	const values = new Set<number>();
	const places = new Set<string>();
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.GetNamed || !STRING_METHODS.has(ir.names[ir.b[index]!]!))
			continue;
		const receiver = ir.a[index]!;
		values.add(receiver);
		const place = placeOf(ir, receiver);
		if (place !== undefined) places.add(place);
	}
	return (value) => {
		if (values.has(value)) return true;
		const place = placeOf(ir, value);
		return place !== undefined && places.has(place);
	};
}
