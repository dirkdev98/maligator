import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import { MOVE_BYTES, operationBytes } from "./code-size.ts";
import {
	carriedFields,
	isLiteral,
	ITERATED,
	iteratedFields,
	literalNames,
} from "./fields.ts";
import { FamilyFlag, lacksFamilyFlag, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { Fate } from "./value-answers.ts";

/**
 * What a family asks of a value: the names of the properties that are all it reads of
 * it. A value without a demand may have to be itself, since something compares, keeps,
 * changes or hands it on. A demand for `length` alone asks for a count, and an array pattern
 * demands `ITERATED` next to the elements it takes.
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
 * What a function does with a parameter as long as it gets an object that defines `names`
 * itself, as plain data: nothing else observes the object. The names it only writes count
 * too, since a write may not run, and one to a missing name can call a setter.
 */
export interface FieldUse {
	readonly names: ReadonlyArray<string>;
	/** Those of `names` that it may write. */
	readonly written: ReadonlyArray<string>;
}

export { onlyRefusesNullish } from "./value-answers.ts";

/** A value as one argument of a call. */
export type Hand = readonly [call: number, argument: number];

/** What a family asks of the result of a call, apart from what the calls that get it do. */
export interface CarriedDemand {
	readonly names: Demand;
	readonly hands: ReadonlyArray<Hand>;
}

/** Phis that pass a value on to each other, whose records are taken apart together or not at all. */
interface PhiGroup {
	readonly names: Set<string>;
	reads: number;
	inputs: number;
	/** The calls that get a value of the group. */
	readonly hands: Array<Hand>;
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
	/** Whether a call could do with the fields of an argument. */
	readonly #mayTake: ((call: number, argument: number) => boolean) | undefined;
	/** Per phi: its group, or undefined when something keeps the values of that group. */
	readonly #groups = new Map<number, PhiGroup | undefined>();

	/** Without `mayTake`, a value that any call gets has to be itself. */
	constructor(
		analysis: FamilyAnalysis,
		revisits: OptionalRevisits,
		mayTake?: (call: number, argument: number) => boolean,
	) {
		this.#analysis = analysis;
		this.#revisits = revisits;
		this.#mayTake = mayTake;
	}

	/**
	 * The demand for `value`, or undefined when the family does anything but read it, asks
	 * for more than `MAX_FIELDS` or has no revisits left to find out.
	 */
	of(value: number, canMaterialize?: (site: number) => boolean): Demand | undefined {
		return this.#ask(value, canMaterialize)?.names;
	}

	/**
	 * The demand for the result of a call when its caller can do with those fields. In each
	 * phi that takes the result, every field gets a phi of its own, whose every input is
	 * looked at. The first result that meets them pays for all, so an entry that returns
	 * fields is only chosen for work that its callers can afford.
	 */
	carried(call: number): CarriedDemand | undefined {
		const asked = this.#ask(call);
		if (asked === undefined || asked.names.length + asked.hands.length === 0)
			return undefined;
		for (const group of asked.groups)
			if (!(group.carried ??= this.#pay(group))) return undefined;
		return asked;
	}

	/**
	 * Pays for the phis of the fields, unless they take more code than the reads they
	 * replace. Finding the group took a revisit per input, which is the price of one field.
	 */
	#pay({ names, reads, inputs, hands }: PhiGroup): boolean {
		const fields = names.size - (names.has(ITERATED) ? 1 : 0);
		const accesses = reads + hands.length * fields;
		return (
			inputs * fields * MOVE_BYTES <= accesses * operationBytes(Op.GetNamed, false) &&
			this.#revisits.spend(inputs * Math.max(0, fields - 1))
		);
	}

	#ask(
		value: number,
		canMaterialize?: (site: number) => boolean,
	): (CarriedDemand & { readonly groups: ReadonlySet<PhiGroup> }) | undefined {
		const names = new Set<string>();
		const hands: Array<Hand> = [];
		const reads = this.#readsOf(value, names, hands, canMaterialize);
		if (reads === undefined) return undefined;
		const groups = new Set<PhiGroup>();
		if (reads.isTaken)
			for (const phi of this.#takersOf(value)) {
				const group = this.#groupOf(phi);
				if (group === undefined) return undefined;
				if (groups.has(group)) continue;
				groups.add(group);
				for (const name of group.names) names.add(name);
				hands.push(...group.hands);
			}
		return carriedFields(names).length > MAX_FIELDS
			? undefined
			: { names: [...names].sort(), hands, groups };
	}

	#groupOf(phi: number): PhiGroup | undefined {
		if (this.#groups.has(phi)) return this.#groups.get(phi);
		const phis = new Set([phi]);
		const group = this.#join(phis);
		for (const member of phis) this.#groups.set(member, group);
		return group;
	}

	#join(phis: Set<number>): PhiGroup | undefined {
		const {
			ir,
			phis: { phiStart, phiValues },
		} = this.#analysis;
		const group: PhiGroup = {
			names: new Set(),
			reads: 0,
			inputs: 0,
			hands: [],
			carried: undefined,
		};
		for (const phi of phis) {
			// Earlier reads may have run out of work partway through this component.
			if (this.#groups.has(phi) || !this.#revisits.spend()) return undefined;
			const inputs = phiStart[phi + 1]! - phiStart[phi]!;
			const reads = this.#readsOf(phi, group.names, group.hands);
			if (reads === undefined || group.names.size > MAX_FIELDS + 1) return undefined;
			if (!this.#revisits.spend(inputs - 1)) return undefined;
			group.inputs += inputs;
			group.reads += reads.count;
			if (reads.isTaken) for (const taker of this.#takersOf(phi)) phis.add(taker);
			for (let at = phiStart[phi]!; at < phiStart[phi + 1]!; at++)
				if (ir.op[phiValues[at]!] === Op.Phi) phis.add(phiValues[at]!);
		}
		return group;
	}

	/**
	 * Adds the names that a value is read for to `names` and the calls that get it to `hands`,
	 * unless something else uses it.
	 */
	#readsOf(
		value: number,
		names: Set<string>,
		hands: Array<Hand>,
		canMaterialize?: (site: number) => boolean,
	): { count: number; isTaken: boolean } | undefined {
		const { ir, fates } = this.#analysis;
		let count = 0;
		let isTaken = false;
		for (const { site, name, flags, argument } of fates.of(value)) {
			if ((flags & Fate.read) !== 0 && name !== undefined) {
				names.add(name);
				count++;
			} else if ((flags & Fate.iterates) !== 0) {
				const elements = iteratedFields(ir, site);
				if (elements === undefined) return undefined;
				names.add(ITERATED);
				for (const element of elements) names.add(element);
				count += elements.length;
			} else if ((flags & Fate.nullish) !== 0) continue;
			else if ((flags & Fate.transfer) !== 0) isTaken = true;
			else if (ir.op[site] === Op.Call && this.#mayTake?.(site, argument) === true)
				hands.push([site, argument]);
			else if (canMaterialize?.(site) !== true) return undefined;
		}
		return { count, isTaken };
	}

	#takersOf(value: number): Int32Array {
		return this.#analysis.fates.takers(value);
	}
}

/** The most elements of an array that functions tell each other about. */
const TOLD_ELEMENTS = 16;

/**
 * The fields that the object of a literal has from the start, `length` and `ITERATED` of an
 * array included. Undefined when other code can answer for one, or for too many to tell.
 */
export function definedNames(
	ir: FamilyIr,
	literal: number,
): ReadonlyArray<string> | undefined {
	if (ir.op[literal] !== Op.Array) return literalNames(ir, literal);
	if (ir.c[literal]! > TOLD_ELEMENTS) return undefined;
	return [...literalNames(ir, literal)!, "length", ITERATED];
}

/**
 * Whether the values of these fields can take the place of their object. Nothing that iterates
 * an array made of some elements can ask it for the length of the one it stands for.
 */
export function canPass(names: ReadonlySet<string>): boolean {
	return !names.has(ITERATED) || !names.has("length");
}

/** What an array pattern asks of the object it reads. */
function iteratedNames(ir: FamilyIr, index: number): ReadonlyArray<string> | undefined {
	const elements = iteratedFields(ir, index);
	return elements && [...elements, ITERATED];
}

/** How a function uses records, as its callers need to know to do without them. */
export interface RecordUse {
	/** Per parameter: the fields that are all it uses, or null when it needs the object. */
	readonly parameters: ReadonlyArray<FieldUse | null>;
	/**
	 * The fields that every literal it returns defines, when it returns nothing else. An array
	 * and an object that it may return don't share a `length`, since a write to it can change
	 * other fields of the array.
	 */
	readonly returns: ReadonlyArray<string> | undefined;
	/** Those are all the fields that each of them has, in this order. */
	readonly alike?: true;
}

/** Looks at each operation of a function once. */
export function recordUse(ir: FamilyIr): RecordUse {
	interface Fields {
		readonly names: Set<string>;
		readonly written: Set<string>;
	}
	const parameters = Array.from({ length: ir.params }, (): Fields | null => ({
		names: new Set(),
		written: new Set(),
	}));
	if (
		ir.params === 0 &&
		lacksFamilyFlag(ir, FamilyFlag.objects) &&
		lacksFamilyFlag(ir, FamilyFlag.arrays)
	)
		return { parameters: [], returns: undefined };
	const fates = FamilyAnalysis.answer(ir, "calls", "fates");
	const returned = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.Return) returned.add(ir.a[index]!);
		if (op !== Op.Param) continue;
		const parameter = ir.a[index]!;
		const fields = parameters[parameter];
		if (!fields) continue;
		for (const { site, name, flags } of fates.of(index)) {
			if ((flags & Fate.nullish) !== 0) continue;
			const names =
				name === undefined || (flags & Fate.helper) !== 0
					? iteratedNames(ir, site)
					: [name];
			if (names === undefined) {
				parameters[parameter] = null;
				break;
			}
			for (const field of names) {
				fields.names.add(field);
				if ((flags & Fate.write) !== 0) fields.written.add(field);
			}
		}
	}
	const made = [...returned].map((value) => {
		if (!isLiteral(ir.op[value]!)) return undefined;
		const names = definedNames(ir, value);
		if (names === undefined) return undefined;
		const defined = new Set(names);
		for (const { site, name, flags } of fates.of(value)) {
			if ((flags & Fate.nullish) !== 0 || ir.op[site] === Op.Return) continue;
			const fields =
				name === undefined || (flags & Fate.helper) !== 0
					? iteratedNames(ir, site)
					: [name];
			if (
				fields === undefined ||
				!fields.every((field) => defined.has(field)) ||
				((flags & Fate.write) !== 0 && name === "length" && ir.op[value] === Op.Array)
			)
				return undefined;
		}
		return defined;
	});
	const [first, ...others] = made;
	const isAlike = (other: ReadonlySet<string> | undefined) =>
		other !== undefined && JSON.stringify([...other]) === JSON.stringify([...first!]);
	const isShared = (name: string) =>
		others.every((other) => other!.has(name)) &&
		(name !== "length" ||
			others.every((other) => other!.has(ITERATED) === first!.has(ITERATED)));
	return {
		...(first !== undefined && others.every(isAlike) ? { alike: true } : {}),
		parameters: parameters.map(
			(use) =>
				use &&
				(canPass(use.names)
					? { names: [...use.names].sort(), written: [...use.written].sort() }
					: null),
		),
		returns:
			first === undefined || others.includes(undefined)
				? undefined
				: [...first].filter(isShared),
	};
}

/**
 * What a function does with one of its arguments, an object that defines every name in
 * `reads` and `writes` itself, as plain data. Nothing keeps the object beyond the call: a
 * function that may do so has no description of the argument.
 */
export interface ArgumentUse {
	readonly reads: ReadonlyArray<string>;
	readonly writes?: ReadonlyArray<string>;
	/** Its result can be the argument. */
	readonly returns?: true;
	/** It tells the argument from another object. */
	readonly compares?: true;
	/** A phi joins it with a value that is no object literal, which only an object can do. */
	readonly joins?: true;
	/** The calls that get the argument as well, which add what they do with it. */
	readonly calls: ReadonlyArray<readonly [call: number, argument: number]>;
}

const ARGUMENT_TESTS: ReadonlySet<number> = new Set([
	Op.IsNullish,
	Op.Not,
	Op.Branch,
	Op.TypeOf,
	Op.TypeofIs,
	Op.Eq,
	Op.Ne,
	Op.StrictEq,
	Op.StrictNe,
]);

/**
 * Follows a parameter through the uses of its value, and through the phis where another
 * value replaces a missing one. Undefined when an operation may keep the object, or give it
 * to code that no call names. Each phi takes one of the `revisits` of the family.
 */
export function argumentUse(
	analysis: FamilyAnalysis,
	parameter: number,
	revisits: OptionalRevisits,
): ArgumentUse | undefined {
	const { ir, fates } = analysis;
	const reads = new Set<string>();
	const writes = new Set<string>();
	const calls: Array<Hand> = [];
	let returns = false;
	let compares = false;
	let joins = false;
	let isTested = false;
	const names = new Set([parameter]);
	for (const value of names) {
		if (value !== parameter && !(isTested && revisits.spend())) return undefined;
		let isTaken = false;
		for (const { site, name, flags, argument, slot } of fates.of(value)) {
			if (name !== undefined && (flags & Fate.helper) === 0)
				((flags & Fate.write) !== 0 ? writes : reads).add(name);
			else if ((flags & Fate.iterates) !== 0) {
				const elements = iteratedNames(ir, site);
				if (elements === undefined) return undefined;
				for (const element of elements) reads.add(element);
			} else if ((flags & Fate.nullish) !== 0) continue;
			else if ((flags & Fate.converts) !== 0) return undefined;
			else if ((flags & Fate.compares) !== 0) compares = true;
			else if (flags === Fate.identity) {
				isTested = true;
				// Identity tests survive when fields stand for the parameter only if their
				// result is fixed by receiving an object.
				if (!ARGUMENT_TESTS.has(ir.op[site]!)) return undefined;
			} else if (
				(flags & (Fate.helper | Fate.builtin)) !== 0 &&
				(flags & ~(Fate.helper | Fate.builtin | Fate.identity)) === 0
			) {
				// The operation can need the object itself even though it cannot retain it.
				compares = true;
			} else if (flags === Fate.returns && slot === "a") returns = true;
			else if (flags === Fate.transfer) isTaken = true;
			else if (ir.op[site] === Op.Call) calls.push([site, argument]);
			else return undefined;
		}
		if (!isTaken) continue;
		for (const phi of fates.takers(value)) {
			if (ir.op[phi] !== Op.Phi) return undefined;
			names.add(phi);
			analysis.visitPhi(phi, (input) => {
				joins ||= !names.has(input) && !isLiteral(ir.op[input]!);
				return !joins;
			});
		}
	}
	if (!canPass(reads)) return undefined;
	return {
		reads: [...reads].sort(),
		...(writes.size === 0 ? {} : { writes: [...writes].sort() }),
		...(returns ? { returns } : {}),
		...(compares ? { compares } : {}),
		...(joins ? { joins } : {}),
		calls,
	};
}
