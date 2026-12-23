import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { MOVE_BYTES, operationBytes } from "./code-size.ts";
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

/** A demand with what stands between the value and its reads. */
export interface Demanded {
	readonly names: Demand;
	readonly reads: number;
	readonly phis: ReadonlyArray<number>;
}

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
): Demanded | undefined {
	const names = new Set<string>();
	const seen = new Set([value]);
	let joined = 0;
	let reads = 0;
	for (const item of seen)
		for (let at = uses.userStart[item]!; at < uses.userStart[item + 1]!; at++) {
			const user = uses.users[at]!;
			if (item !== value) joined++;
			if (ir.op[user] === Op.Jump) joined += ir.c[user]!;
			if (joined > MAX_JOINED || names.size > MAX_FIELDS) return undefined;
			switch (ir.op[user]) {
				case Op.GetNamed:
					names.add(ir.names[ir.b[user]!]!);
					reads++;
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
	if (names.size > MAX_FIELDS) return undefined;
	const [, ...phis] = seen;
	return { names: [...names].sort(), reads, phis };
}

/**
 * Decides whether a caller carries the fields of a split result through the phis it meets.
 * Each phi of a record becomes one per field, whose every input is looked at. The caller
 * pays for that from its own `revisits` when it asks for the fields, so an entry that
 * returns them is only chosen for work that its callers can afford. Results that meet at a
 * phi share it.
 */
export class CarriedFields {
	readonly #analysis: FamilyAnalysis;
	readonly #revisits: OptionalRevisits;
	/** Per phi: the fields that a result before it paid for. */
	readonly #paid = new Map<number, Set<string>>();

	constructor(analysis: FamilyAnalysis, revisits: OptionalRevisits) {
		this.#analysis = analysis;
		this.#revisits = revisits;
	}

	/** Pays for the phis of `demanded`, unless they take more code than the reads they replace. */
	pay({ names, reads, phis }: Demanded): boolean {
		if (phis.length === 0) return true;
		const { phiStart } = this.#analysis.phis;
		let moves = 0;
		let looks = 0;
		for (const phi of phis) {
			const inputs = phiStart[phi + 1]! - phiStart[phi]!;
			const paid = this.#paid.get(phi);
			moves += inputs * names.length;
			looks += inputs * names.filter((name) => paid?.has(name) !== true).length;
		}
		if (moves * MOVE_BYTES > reads * operationBytes(Op.GetNamed, false)) return false;
		if (!this.#revisits.spend(looks)) return false;
		for (const phi of phis)
			this.#paid.set(phi, new Set([...(this.#paid.get(phi) ?? []), ...names]));
		return true;
	}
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
