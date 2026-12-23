import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { MOVE_BYTES, operationBytes } from "./code-size.ts";
import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";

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

const REQUIRE_DESTRUCTURABLE = runtime("requireDestructurable");

/** Whether an operation only refuses null and undefined, as before a destructuring pattern. */
export function onlyRefusesNullish(
	ir: Pick<FamilyIr, "op" | "a">,
	index: number,
): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === REQUIRE_DESTRUCTURABLE;
}

/** Phis that pass a value on to each other, whose records are taken apart together or not at all. */
interface PhiGroup {
	readonly names: Set<string>;
	reads: number;
	inputs: number;
	/** Whether the family carries its fields, once a result asked. */
	carried: boolean | undefined;
}

/**
 * Answers what a family asks of its values, and decides whether it carries the fields of
 * a split result through the phis that take it.
 *
 * Every value that meets a phi shares what is asked behind it, so the phis are looked at
 * once, as groups, and each value after the first finds the answer there. A phi takes one
 * of the family's `revisits` before its uses are looked at and one per further input before
 * those are. When too few are left, the values of its group stay whole, and no later value
 * looks at them again.
 */
export class Demands {
	readonly #analysis: FamilyAnalysis;
	readonly #revisits: OptionalRevisits;
	/** Per phi: its group, or undefined when something keeps the values of that group. */
	readonly #groups = new Map<number, PhiGroup | undefined>();

	constructor(analysis: FamilyAnalysis, revisits: OptionalRevisits) {
		this.#analysis = analysis;
		this.#revisits = revisits;
	}

	/**
	 * The demand for `value`, or undefined when the family does anything but read it, asks
	 * for more than `MAX_FIELDS` or has no revisits left to find out.
	 */
	of(value: number): Demand | undefined {
		return this.#ask(value)?.names;
	}

	/**
	 * The demand for the result of a call when its caller can do with those fields. In each
	 * phi that takes the result, every field gets a phi of its own, whose every input is
	 * looked at. The first result that meets them pays for all, so an entry that returns
	 * fields is only chosen for work that its callers can afford.
	 */
	carried(call: number): Demand | undefined {
		const asked = this.#ask(call);
		if (asked === undefined || asked.names.length === 0) return undefined;
		for (const group of asked.groups)
			if (!(group.carried ??= this.#pay(group))) return undefined;
		return asked.names;
	}

	/**
	 * Pays for the phis of the fields, unless they take more code than the reads they
	 * replace. Finding the group took a revisit per input, which is the price of one field.
	 */
	#pay({ names, reads, inputs }: PhiGroup): boolean {
		return (
			inputs * names.size * MOVE_BYTES <= reads * operationBytes(Op.GetNamed, false) &&
			this.#revisits.spend(inputs * Math.max(0, names.size - 1))
		);
	}

	#ask(
		value: number,
	): { names: Array<string>; groups: ReadonlySet<PhiGroup> } | undefined {
		const names = new Set<string>();
		const reads = this.#readsOf(value, names);
		if (reads === undefined) return undefined;
		const groups = new Set<PhiGroup>();
		if (reads.isTaken)
			for (const phi of this.#takersOf(value)) {
				const group = this.#groupOf(phi);
				if (group === undefined) return undefined;
				if (groups.has(group)) continue;
				groups.add(group);
				for (const name of group.names) names.add(name);
			}
		return names.size > MAX_FIELDS ? undefined : { names: [...names].sort(), groups };
	}

	#groupOf(phi: number): PhiGroup | undefined {
		if (this.#groups.has(phi)) return this.#groups.get(phi);
		const phis = new Set([phi]);
		const group = this.#join(phis);
		for (const member of phis) this.#groups.set(member, group);
		return group;
	}

	/** Adds the phis that are connected to those of `phis` and joins what is asked of them. */
	#join(phis: Set<number>): PhiGroup | undefined {
		const { ir } = this.#analysis;
		const { phiStart, phiValues } = this.#analysis.phis;
		const group: PhiGroup = { names: new Set(), reads: 0, inputs: 0, carried: undefined };
		for (const phi of phis) {
			// A search that stopped halfway left the phis it saw without a group.
			if (this.#groups.has(phi)) return undefined;
			if (!this.#revisits.spend()) return undefined;
			const reads = this.#readsOf(phi, group.names);
			if (reads === undefined || group.names.size > MAX_FIELDS) return undefined;
			// Most searches end at the first use, so the other inputs are paid for after it.
			const inputs = phiStart[phi + 1]! - phiStart[phi]!;
			if (!this.#revisits.spend(inputs - 1)) return undefined;
			group.inputs += inputs;
			group.reads += reads.count;
			if (reads.isTaken) for (const taker of this.#takersOf(phi)) phis.add(taker);
			for (let entry = phiStart[phi]!; entry < phiStart[phi + 1]!; entry++)
				if (ir.op[phiValues[entry]!] === Op.Phi) phis.add(phiValues[entry]!);
		}
		return group;
	}

	/** Adds the names that a value is read for to `names`, unless something else uses it. */
	#readsOf(
		value: number,
		names: Set<string>,
	): { count: number; isTaken: boolean } | undefined {
		const { ir, uses } = this.#analysis;
		let count = 0;
		let isTaken = false;
		for (let at = uses.userStart[value]!; at < uses.userStart[value + 1]!; at++) {
			const user = uses.users[at]!;
			switch (ir.op[user]) {
				case Op.GetNamed:
					names.add(ir.names[ir.b[user]!]!);
					count++;
					break;
				// A destructuring pattern first requires a value that is neither null nor
				// undefined, which every object satisfies.
				case Op.Runtime:
					if (!onlyRefusesNullish(ir, user)) return undefined;
					break;
				case Op.Jump:
					isTaken = true;
					break;
				default:
					return undefined;
			}
		}
		return { count, isTaken };
	}

	#takersOf(value: number): Int32Array {
		const { takerStart, takers } = this.#analysis.takers;
		return takers.subarray(takerStart[value], takerStart[value + 1]);
	}
}
