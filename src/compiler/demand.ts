import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { MOVE_BYTES, operationBytes } from "./code-size.ts";
import {
	accessedField,
	carriedFields,
	isLiteral,
	ITERATED,
	iteratedFields,
	literalNames,
	writesProperty,
} from "./fields.ts";
import { forEachValueOperand, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { ANY, NULLISH, Type } from "./value-types.ts";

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

const REQUIRE_DESTRUCTURABLE = runtime("requireDestructurable");

/** Whether an operation only refuses null and undefined, as before a destructuring pattern. */
export function onlyRefusesNullish(
	ir: Pick<FamilyIr, "op" | "a">,
	index: number,
): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === REQUIRE_DESTRUCTURABLE;
}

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
	of(value: number): Demand | undefined {
		return this.#ask(value)?.names;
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
	): (CarriedDemand & { readonly groups: ReadonlySet<PhiGroup> }) | undefined {
		const names = new Set<string>();
		const hands: Array<Hand> = [];
		const reads = this.#readsOf(value, names, hands);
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

	/** Adds the phis that are connected to those of `phis` and joins what is asked of them. */
	#join(phis: Set<number>): PhiGroup | undefined {
		const { ir } = this.#analysis;
		const { phiStart, phiValues } = this.#analysis.phis;
		const group: PhiGroup = {
			names: new Set(),
			reads: 0,
			inputs: 0,
			hands: [],
			carried: undefined,
		};
		for (const phi of phis) {
			// A search that stopped halfway left the phis it saw without a group.
			if (this.#groups.has(phi)) return undefined;
			if (!this.#revisits.spend()) return undefined;
			const reads = this.#readsOf(phi, group.names, group.hands);
			if (reads === undefined || group.names.size > MAX_FIELDS + 1) return undefined;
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

	/**
	 * Adds the names that a value is read for to `names` and the calls that get it to `hands`,
	 * unless something else uses it.
	 */
	#readsOf(
		value: number,
		names: Set<string>,
		hands: Array<Hand>,
	): { count: number; isTaken: boolean } | undefined {
		const { ir, uses } = this.#analysis;
		let count = 0;
		let isTaken = false;
		for (let at = uses.userStart[value]!; at < uses.userStart[value + 1]!; at++) {
			const user = uses.users[at]!;
			switch (ir.op[user]) {
				case Op.GetNamed:
				case Op.GetElement: {
					const name = accessedField(ir, user);
					if (name === undefined) return undefined;
					names.add(name);
					count++;
					break;
				}
				case Op.Destructure: {
					const elements = iteratedFields(ir, user);
					if (elements === undefined) return undefined;
					names.add(ITERATED);
					for (const name of elements) names.add(name);
					count += elements.length;
					break;
				}
				// A destructuring pattern first requires a value that is neither null nor
				// undefined, which every object satisfies.
				case Op.Runtime:
					if (!onlyRefusesNullish(ir, user)) return undefined;
					break;
				case Op.Jump:
					isTaken = true;
					break;
				case Op.Call:
					// A user is listed once for each time it reads the value.
					if (at > uses.userStart[value]! && uses.users[at - 1] === user) break;
					for (let argument = 0; argument < ir.c[user]!; argument++) {
						if (ir.operands[ir.b[user]! + argument] !== value) continue;
						if (this.#mayTake?.(user, argument) !== true) return undefined;
						hands.push([user, argument]);
					}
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

/** Whether a record has all of these fields. One that nobody follows any more passes. */
function defines(
	record: ReadonlySet<string> | undefined,
	names: ReadonlyArray<string>,
): boolean {
	return record === undefined || names.every((name) => record.has(name));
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
	/** Per literal: the names it defines, while only its own fields are used before a return. */
	const literals = new Map<number, ReadonlySet<string>>();
	const returned = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (isLiteral(op)) {
			const names = definedNames(ir, index);
			if (names !== undefined) literals.set(index, new Set(names));
		} else if (op === Op.Return) returned.add(ir.a[index]!);
		const isWrite = writesProperty(op);
		const name = accessedField(ir, index);
		const names = name === undefined ? iteratedNames(ir, index) : [name];
		const shortens = isWrite && name === "length" && ir.op[ir.a[index]!] === Op.Array;
		forEachValueOperand(ir, index, (value, slot) => {
			const isField = names !== undefined && slot === "a";
			const isPrivate = isField || onlyRefusesNullish(ir, index);
			if (ir.op[value] === Op.Param) {
				const parameter = ir.a[value]!;
				const use = parameters[parameter];
				if (!isPrivate) parameters[parameter] = null;
				else if (use && isField)
					for (const field of names) {
						use.names.add(field);
						if (isWrite) use.written.add(field);
					}
			} else if (isField ? shortens || !defines(literals.get(value), names) : !isPrivate)
				if (op !== Op.Return) literals.delete(value);
		});
	}
	const made = [...returned].map((value) => literals.get(value));
	const [first, ...others] = made;
	const isAlike = (other: ReadonlySet<string> | undefined) =>
		JSON.stringify([...(other ?? [])]) === JSON.stringify([...first!]);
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
	const { ir, uses } = analysis;
	const reads = new Set<string>();
	const writes = new Set<string>();
	const calls: Array<readonly [number, number]> = [];
	let returns = false;
	let compares = false;
	let joins = false;
	/** Whether it asks if the argument is there, without which no phi stands in for it. */
	let isTested = false;
	const names = new Set([parameter]);
	for (const value of names) {
		if (value !== parameter && !(isTested && revisits.spend())) return undefined;
		let isTaken = false;
		for (let at = uses.userStart[value]!; at < uses.userStart[value + 1]!; at++) {
			const user = uses.users[at]!;
			const a = ir.a[user]!;
			const b = ir.b[user]!;
			const c = ir.c[user]!;
			switch (ir.op[user]) {
				case Op.GetNamed:
				case Op.GetElement:
				case Op.SetNamed:
				case Op.SetNamedSloppy:
				case Op.SetElement:
				case Op.SetElementSloppy: {
					const name = accessedField(ir, user);
					const isWrite = writesProperty(ir.op[user]);
					if (name === undefined || (isWrite && c === value)) return undefined;
					(isWrite ? writes : reads).add(name);
					break;
				}
				case Op.Destructure: {
					const names = iteratedNames(ir, user);
					if (names === undefined) return undefined;
					for (const name of names) reads.add(name);
					break;
				}
				case Op.Runtime:
					if (!onlyRefusesNullish(ir, user)) return undefined;
					break;
				case Op.IsNullish:
				case Op.Not:
				case Op.Branch:
				case Op.TypeOf:
				case Op.TypeofIs:
					isTested = true;
					break;
				case Op.StrictEq:
				case Op.StrictNe: {
					const other = kindsByOperation(ir, a === value ? b : a) ?? ANY;
					if ((other & Type.object) !== 0) compares = true;
					else isTested = true;
					break;
				}
				case Op.Eq:
				case Op.Ne:
					// Any other comparison may convert the object, which runs its methods.
					if (((kindsByOperation(ir, a === value ? b : a) ?? ANY) & ~NULLISH) !== 0)
						return undefined;
					isTested = true;
					break;
				case Op.Return:
					if (a !== value) return undefined;
					returns = true;
					break;
				case Op.Jump:
					isTaken = true;
					break;
				case Op.Call:
					// A user is listed once for each time it reads the value.
					if (at > uses.userStart[value]! && uses.users[at - 1] === user) break;
					for (let entry = 0; entry < c; entry++)
						if (ir.operands[b + entry] === value) calls.push([user, entry]);
					break;
				default:
					return undefined;
			}
		}
		if (!isTaken) continue;
		const { takerStart, takers } = analysis.takers;
		for (let at = takerStart[value]!; at < takerStart[value + 1]!; at++) {
			const phi = takers[at]!;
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
