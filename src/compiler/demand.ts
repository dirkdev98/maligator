import type { FamilyAnalysis } from "./analysis.ts";
import { Op, runtime } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * What a family asks of a value: the names of the properties that are all it reads of
 * it. A value without a demand may have to be itself, since something compares, keeps,
 * changes or hands it on. A demand for `length` alone asks for a count.
 *
 * Both the caller that reads a result and the function that makes it act on this one
 * answer: a record whose every maker and every use are known is taken apart into the
 * values of its fields, and nothing makes the object.
 */
export type Demand = ReadonlyArray<string>;

/**
 * The most fields a record is taken apart into. Every caller of a function that returns
 * one receives all of them, so without a limit fields and callers would multiply.
 */
export const MAX_FIELDS = 8;

/**
 * How many uses and jump arguments behind phis one value is followed through. Many
 * values can reach the same phis, and each of them walks there on its own.
 */
export const MAX_JOINED = 256;

const REQUIRE_DESTRUCTURABLE = runtime("requireDestructurable");

/** Whether an operation only refuses null and undefined, as before a destructuring pattern. */
export function onlyRefusesNullish(
	ir: Pick<FamilyIr, "op" | "a">,
	index: number,
): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === REQUIRE_DESTRUCTURABLE;
}

/**
 * The demand for `value`, through the phis it reaches, or undefined when the family does
 * anything but read it or asks for more than `MAX_FIELDS`. A destructuring pattern first
 * requires a value that is neither null nor undefined, which every object satisfies.
 */
export function demandOf(
	{ ir, uses }: FamilyAnalysis,
	value: number,
): Demand | undefined {
	const names = new Set<string>();
	const seen = new Set([value]);
	let joined = 0;
	for (const item of seen)
		for (let at = uses.userStart[item]!; at < uses.userStart[item + 1]!; at++) {
			const user = uses.users[at]!;
			if (item !== value) joined++;
			if (ir.op[user] === Op.Jump) joined += ir.c[user]!;
			if (joined > MAX_JOINED || names.size > MAX_FIELDS) return undefined;
			switch (ir.op[user]) {
				case Op.GetNamed:
					names.add(ir.names[ir.b[user]!]!);
					break;
				case Op.Runtime:
					if (!onlyRefusesNullish(ir, user)) return undefined;
					break;
				case Op.Jump:
					forEachPhi(ir, user, (phi, input) => {
						if (input === item) seen.add(phi);
					});
					break;
				default:
					return undefined;
			}
		}
	return names.size > MAX_FIELDS ? undefined : [...names].sort();
}

/** Calls `visit` with each phi a jump passes a value to, and that value. */
export function forEachPhi(
	ir: Pick<FamilyIr, "a" | "b" | "c" | "operands" | "blockStart">,
	jump: number,
	visit: (phi: number, input: number) => void,
): void {
	const first = ir.blockStart[ir.a[jump]!]!;
	for (let entry = 0; entry < ir.c[jump]!; entry++)
		visit(first + entry, ir.operands[ir.b[jump]! + entry]!);
}
