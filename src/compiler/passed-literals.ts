import type { FamilyAnalysis } from "./analysis.ts";
import type { TakenRecord } from "./entries.ts";
import { isIndex, isInherited, literalNames, namesKey } from "./fields.ts";
import { Op } from "./ir.ts";
import { Fate } from "./value-answers.ts";

/**
 * Objects that travel over a call as their fields, also when code has to find out first which
 * function it calls. Both sides make the object again from what they get: the entry from its
 * parameters, the caller from the results. Each then leaves its own out, or makes it on the
 * paths that need it, like any literal. So neither has to know what the other does with it.
 */

/** The most names of an object literal that are worth telling the functions it is passed to. */
export const PASSED_NAMES = 16;

/** An object literal that a call passes, whose fields are then what it was made with. */
export interface PassedLiteral {
	/** In the order of the object. */
	readonly names: ReadonlyArray<string>;
	/** Nothing has the object once the call is made, so the callee may keep it or change it. */
	readonly isSole: boolean;
	/** Reading any other name gives `undefined`, unless `isMissing` says otherwise. */
	readonly isClosed: boolean;
}

/** The literal that `value` is for `call`, unless something could have changed or kept it. */
export function passedLiteral(
	{ ir, fates, blockOf }: FamilyAnalysis,
	call: number,
	value: number,
): PassedLiteral | undefined {
	if (ir.op[value] !== Op.Object) return undefined;
	const names = literalNames(ir, value);
	if (
		names === undefined ||
		(names.length === 0 && !ir.fixedBuiltins) ||
		names.length > PASSED_NAMES ||
		new Set(names).size < names.length ||
		names.some(isIndex)
	)
		return undefined;
	let passed = 0;
	let isSole = true;
	for (const { site, flags, name } of fates.of(value)) {
		if (site === call) {
			passed++;
			continue;
		}
		if ((flags & Fate.nullish) !== 0) continue;
		isSole = false;
		const isRead =
			name !== undefined &&
			(flags & (Fate.write | Fate.helper)) === 0 &&
			names.includes(name);
		// What comes behind the call has the next object once the call is made again.
		const isLater =
			blockOf[value] === blockOf[call] &&
			(blockOf[site] !== blockOf[call] || site > call);
		if (!isRead && !isLater) return undefined;
	}
	return {
		names,
		isSole: isSole && passed === 1,
		isClosed: ir.fixedBuiltins === true,
	};
}

/** Whether a call passes literals with the names that its callee's entry takes. */
export function passesLiterals(
	analysis: FamilyAnalysis,
	call: number,
	first: number,
	takes: ReadonlyArray<TakenRecord>,
): boolean {
	const { ir } = analysis;
	return takes.every((taken) => {
		const at = first + taken.parameter;
		if (at >= ir.b[call]! + ir.c[call]!) return false;
		const literal = passedLiteral(analysis, call, ir.operands[at]!);
		return literal !== undefined && suits(literal, taken);
	});
}

/** Whether an entry can do with the fields of a literal. */
function suits(
	{ names, isSole, isClosed }: PassedLiteral,
	{ names: taken, iterated, whole }: TakenRecord,
): boolean {
	if (iterated) return false;
	return whole
		? isSole && namesKey(names) === namesKey(taken)
		: taken.every((name) => names.includes(name) || (isClosed && !isInherited(name)));
}
