import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import { familyBytes, growthLeft } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { dominates } from "./dominators.ts";
import {
	accessedField,
	isLiteral,
	isMissing,
	literalNames,
	writesProperty,
} from "./fields.ts";
import {
	compact,
	FamilyFlag,
	forEachValueOperand,
	hasFamilyFlag,
	hasLiterals,
	isConstant,
	mayThrow,
	Op,
	successors,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph, LiteralProperty, OperandSlot } from "./ir.ts";
import { leadPastBranches } from "./known-branches.ts";
import { isInLoopOf } from "./loops.ts";
import { propagateConstants } from "./optimize.ts";
import { makeRecord, takeLiteralsApart } from "./records.ts";
import { Fate, onlyRefusesNullish } from "./value-answers.ts";
import { TYPEOF_ANSWERS } from "./value-types.ts";

/**
 * Has a family make the object of a literal where something first needs it to be one, so
 * that a path without such a use makes none.
 *
 * Each literal becomes a record of which only fields are used, which `takeLiteralsApart`
 * then leaves out. A use that needs the object makes it from the fields as they are there,
 * and leaves it in one more field for the uses after it. All of them have to get the same
 * object, and to read and write its fields instead, since code that got it may have changed
 * those or put accessors in their place. The record of an array has its indices as names.
 *
 * A phi that joins a literal with something else is a record as well. On the ways that bring
 * the other value, that value is the object which is there already, whatever it is. So a
 * result that is null, or one of a function that nobody knows, can meet a literal without
 * having that made.
 *
 * With `returns`, the family is a private entry that returns either the fields of an object
 * with those names, and true behind them, or any other value. So a return needs no object
 * that isn't there yet. The others are left for `returnParts`.
 *
 * What a literal holds is needed where its holder is made, which is its use once the holder
 * is gone. So the literals inside get their turn after those around them.
 */
export function makeObjectsLate(
	ir: FamilyIr,
	{
		returns,
		revisits,
		growth,
	}: {
		readonly returns?: ReadonlyArray<string>;
		readonly revisits: OptionalRevisits;
		readonly growth: Growth;
	},
): FamilyIr {
	if (returns === undefined && !mayComeLate(ir)) return ir;
	let result = ir;
	/** Where the source has the literals that were in those of the last round. */
	let held: ReadonlySet<number> | undefined;
	for (let round = 0; round < MAX_ROUNDS && held?.size !== 0; round++) {
		// The object has to be left out on one path and made on another.
		if ((result.blocks === 1 && returns === undefined) || !hasLiterals(result)) break;
		const left = growthLeft(growth, [[ir, result]]);
		const next = makeLate(result, revisits, held, returns, left);
		if (next === undefined) break;
		({ ir: result, held } = next);
	}
	return result;
}

/**
 * Whether some literal isn't needed in the block that makes it, and may be on some paths alone
 * after that. One look at the operations tells it, and settles most families before anything
 * is analyzed.
 */
function mayComeLate(ir: FamilyIr): boolean {
	if (ir.blocks === 1 || !hasLiterals(ir)) return false;
	/** The literals of the block. */
	const here = new Set<number>();
	/** Per literal of an earlier block: that block, and those after it that need the object. */
	const past = new Map<
		number,
		{ readonly home: number; readonly needing: Set<number> }
	>();
	for (let block = 0; block < ir.blocks; block++) {
		const end = ir.blockStart[block + 1]!;
		for (let index = ir.blockStart[block]!; index < end; index++) {
			const op = ir.op[index]!;
			if (here.size + past.size > 0) {
				const field = accessedField(ir, index);
				const asks = onlyRefusesNullish(ir, index) || asksKind(ir, index);
				let joins = false;
				forEachValueOperand(ir, index, (value, slot) => {
					if (asks || (field !== undefined && slot === "a")) return;
					if (op === Op.Jump) joins ||= here.has(value) || past.has(value);
					else if (!here.delete(value)) past.get(value)?.needing.add(block);
				});
				if (joins) return true;
			}
			if (isLiteral(op) && (op !== Op.Array || ir.c[index]! <= MAX_ELEMENTS))
				here.add(index);
		}
		for (const literal of here) past.set(literal, { home: block, needing: new Set() });
		here.clear();
	}
	let looks = ir.blocks;
	for (const { home, needing } of past.values())
		if (needing.size > 0 && isWorthwhile(ir, home, needing, () => --looks > 0))
			return true;
	return looks <= 0;
}

/** How deep in others a literal can be that is made late. */
const MAX_ROUNDS = 4;
/** How many looks a family gets that go on without the records which kept an object. */
const MAX_TRIES = 3;

function makeLate(
	ir: FamilyIr,
	revisits: OptionalRevisits,
	/** The positions of the literals to look at, or nothing for all of them. */
	asked: ReadonlySet<number> | undefined,
	returns: ReadonlyArray<string> | undefined,
	growth: Growth,
): { readonly ir: FamilyIr; readonly held: ReadonlySet<number> } | undefined {
	/** The literals that would keep an object of their own after all: one more, not one less. */
	const refused = new Set<number>();
	for (let tries = 0; tries < MAX_TRIES; tries++) {
		let analysis = FamilyAnalysis.begin(ir, "optimize", revisits);
		const webs = findLateRecords(analysis, revisits, returns, (literal) =>
			refused.has(literal) ? false : (asked?.has(ir.position[literal]!) ?? true),
		);
		if (webs.length === 0) {
			analysis.handOver();
			return undefined;
		}
		const held = new Set<number>();
		for (const { value } of webs.flatMap(({ members }) => members))
			if (ir.op[value] !== Op.Phi)
				for (const field of ir.operands.subarray(
					ir.b[value],
					ir.b[value]! + ir.c[value]!,
				))
					if (isLiteral(ir.op[field]!)) held.add(ir.position[field]!);
		const records = new Map<ReadonlyArray<LiteralProperty>, Web>();
		analysis = analysis.replace(new LateObjects(analysis, webs, records).edit());
		analysis = takeLiteralsApart(analysis, { revisits });
		// What is known on an edge about a value that others join decides the tests of it.
		if (webs.some(({ strangers }) => strangers.length > 0))
			analysis = analysis.replace(leadPastBranches(analysis));
		analysis = analysis.replace(propagateConstants(analysis, { revisits }));
		const result = analysis.ir;
		const before = refused.size;
		if (hasFamilyFlag(result, FamilyFlag.objects))
			for (let at = 0; at < result.length; at++) {
				if (result.op[at] !== Op.Object) continue;
				const web = records.get(result.literals[result.a[at]!]!);
				for (const { value } of web?.members ?? []) refused.add(value);
			}
		if (refused.size > before) {
			analysis.finish();
			continue;
		}
		const grown = result.length - ir.length;
		if (
			grown > 0 &&
			(grown > growth.operations || familyBytes(result) - familyBytes(ir) > growth.bytes)
		) {
			analysis.finish();
			return undefined;
		}
		analysis.handOver();
		return { ir: result, held };
	}
	return undefined;
}

/**
 * Has each return of a private entry that gives a value instead of its `count` fields leave
 * `undefined` for the others, and false behind them.
 */
export function returnParts(ir: FamilyIr, count: number): FamilyIr {
	const graph = toGraph(ir);
	const leading = (op: number) => {
		for (const column of [graph.a, graph.b, graph.c, graph.position]) column.push(0);
		const constant = graph.op.push(op) - 1;
		graph.blocks[0]!.unshift(constant);
		return constant;
	};
	const missing = leading(Op.Undefined);
	const isFields = leading(Op.Boolean);
	for (let at = 0; at < ir.length; at++) {
		if (ir.op[at] !== Op.Return || ir.c[at] !== 0) continue;
		graph.b[at] = graph.operands.length;
		graph.c[at] = count;
		graph.operands.push(...new Array<number>(count - 1).fill(missing), isFields);
	}
	return compact(graph);
}

/** The longest array literal that becomes a record. */
const MAX_ELEMENTS = 16;
/**
 * How many uses of joined records may have to ask whether the object is there. Each one gets
 * code for both answers.
 */
const MAX_ASKING = 12;

/** Whether the object of a record is there: on no path, on some or on all of them. */
const Made = { no: 0, maybe: 1, yes: 2 } as const;

/** A literal or a phi whose object only some paths need. */
interface LateRecord {
	readonly value: number;
	/** The operations that only read or write a field, or ask what kind of value it is. */
	readonly accesses: ReadonlySet<number>;
	/** Those that need the object, with the places where they read it. */
	readonly needs: ReadonlyMap<number, ReadonlyArray<OperandSlot>>;
	/** The blocks of those. */
	readonly needing: ReadonlySet<number>;
	/** Whether the object is there at the start of a block, for those that may use it. */
	readonly made: ReadonlyMap<number, number>;
	readonly web: Web;
}

/** Records that phis join, so that a use of a phi doesn't know which of them it has. */
interface Web {
	readonly isArray: boolean;
	/** The names of the fields, in the order that the object gets them. */
	readonly names: ReadonlyArray<string>;
	readonly members: ReadonlyArray<LateRecord>;
	/** What the phis join them with, by the place among the operands of the jump that brings it. */
	readonly strangers: ReadonlyArray<{ readonly jump: number; readonly slot: number }>;
}

function findLateRecords(
	analysis: FamilyAnalysis,
	revisits: OptionalRevisits,
	returns: ReadonlyArray<string> | undefined,
	isAsked: (literal: number) => boolean,
): Array<Web> {
	const { ir, fates } = analysis;
	const found: Array<Web> = [];
	const first = ir.op.findIndex(isLiteral);
	if (first < 0) return found;
	// Each question looks at a block once. More records may have it look again.
	const payer = () => {
		const seen = new Set<number>();
		return (block: number) => {
			const isFirst = !seen.has(block);
			seen.add(block);
			return isFirst || revisits.spend();
		};
	};
	const pay = { asked: payer(), followed: payer() };
	const literals: Array<number> = [];
	for (let index = first; index < ir.length; index++)
		if (isLiteral(ir.op[index]!)) literals.push(index);
	// The looks may run out, so those that a loop makes again and again go first.
	if (literals.length > 1) {
		const { repeats, blockOf } = analysis;
		const repeated = (literal: number) => repeats[blockOf[literal]!]!;
		literals.sort((one, other) => repeated(other) - repeated(one) || one - other);
	}
	const joins = new Joins(analysis, literals, revisits);
	const taken = new Set<number>();
	for (const literal of literals) {
		if (taken.has(literal) || !isAsked(literal)) continue;
		if (ir.op[literal] === Op.Array && ir.c[literal]! > MAX_ELEMENTS) continue;
		const properties = literalNames(ir, literal);
		if (properties === undefined) continue;
		const names = [...new Set(properties)];
		const isReturned =
			returns !== undefined &&
			ir.op[literal] === Op.Object &&
			names.length > 0 &&
			names.length === returns.length &&
			returns.every((name, at) => name === names[at]);
		/** The phis that would give one of the records a second name. */
		const aliases = new Set<number>();
		let web: Web | undefined;
		if (fates.takers(literal).length > 0)
			for (let tries = 0; tries < MAX_TRIES && web === undefined; tries++) {
				const joined = joinedWith(analysis, literal, names, joins, isReturned, aliases);
				if (joined === undefined || joined.some((member) => taken.has(member))) break;
				const alias = findSecondName(analysis, joined, pay.followed);
				if (alias === undefined) web = webOf(analysis, joined, names, isReturned, pay);
				if (alias === undefined || alias < 0) break;
				aliases.add(alias);
			}
		web ??= webOf(analysis, [literal], names, isReturned, pay);
		if (web === undefined) continue;
		found.push(web);
		for (const { value } of web.members) taken.add(value);
	}
	return found.sort((one, other) => one.members[0]!.value - other.members[0]!.value);
}

/**
 * A literal with the phis that it reaches and of which the family uses fields, or returns
 * them, and the other literals that reach those with objects that only differ in what their
 * fields hold. Undefined when there are none.
 */
function joinedWith(
	analysis: FamilyAnalysis,
	literal: number,
	names: ReadonlyArray<string>,
	joins: Joins,
	isReturned: boolean,
	/** Phis that take the object instead. */
	others: ReadonlySet<number>,
): ReadonlyArray<number> | undefined {
	const { ir, fates } = analysis;
	const isArray = ir.op[literal] === Op.Array;
	const isField = fieldTest(ir, names, isArray);
	const members = new Set([literal]);
	const isAlike = (other: number) => {
		if (ir.op[other] !== ir.op[literal]) return false;
		const others = literalNames(ir, other);
		if (others === undefined) return false;
		const own = [...new Set(others)];
		return own.length === names.length && own.every((name, at) => name === names[at]);
	};
	for (const member of members) {
		for (const phi of fates.takers(member))
			if (
				!members.has(phi) &&
				!others.has(phi) &&
				joins.leadsToAccess(phi, isField, isReturned)
			)
				members.add(phi);
		if (ir.op[member] !== Op.Phi) continue;
		analysis.visitPhi(member, (input) => {
			if (members.has(input)) return true;
			// The object of another kind of literal is there where it is made.
			if (isLiteral(ir.op[input]!) ? isAlike(input) : joins.joinsLiteral(input))
				if (!others.has(input)) members.add(input);
			return true;
		});
	}
	return members.size === 1 ? undefined : [...members].sort((one, other) => one - other);
}

/** What a look for the phis of literals finds out once about a family. */
class Joins {
	readonly #analysis: FamilyAnalysis;
	readonly #revisits: OptionalRevisits;
	/** The phis that some literal reaches. */
	readonly #ofLiterals = new Set<number>();
	/** Per phi: the names of the fields that the family reads or writes of it. */
	readonly #accessed = new Map<number, ReadonlySet<string>>();

	constructor(
		analysis: FamilyAnalysis,
		literals: ReadonlyArray<number>,
		revisits: OptionalRevisits,
	) {
		this.#analysis = analysis;
		this.#revisits = revisits;
		const { fates } = analysis;
		for (const literal of literals)
			for (const phi of fates.takers(literal)) this.#ofLiterals.add(phi);
		for (const phi of this.#ofLiterals)
			for (const taker of fates.takers(phi)) this.#ofLiterals.add(taker);
	}

	/** Whether one of the values that a phi can have is a literal. */
	joinsLiteral(phi: number): boolean {
		return this.#ofLiterals.has(phi);
	}

	/**
	 * Whether something accesses a field of a phi, or of one that it reaches. With `isReturned`,
	 * a return does.
	 */
	leadsToAccess(
		phi: number,
		isField: (name: string) => boolean,
		isReturned: boolean,
	): boolean {
		const { ir, fates } = this.#analysis;
		const reached = new Set([phi]);
		for (const value of reached) {
			for (const name of this.#accessedOf(value)) if (isField(name)) return true;
			if (isReturned)
				for (const { site } of fates.of(value))
					if (ir.op[site] === Op.Return) return true;
			for (const taker of fates.takers(value))
				if (!reached.has(taker) && this.#revisits.spend()) reached.add(taker);
		}
		return false;
	}

	#accessedOf(phi: number): ReadonlySet<string> {
		const known = this.#accessed.get(phi);
		if (known !== undefined) return known;
		const names = new Set<string>();
		for (const { flags, name } of this.#analysis.fates.of(phi))
			if (name !== undefined && (flags & Fate.helper) === 0) names.add(name);
		this.#accessed.set(phi, names);
		return names;
	}
}

/**
 * Whether a record answers for a name as its object would. A record of an array has a field
 * for the length, which no write can reach. One of an object also knows what it lacks, which
 * is all that the literal in `options || {}` is for, but can't take a write of that.
 */
function fieldTest(
	ir: FamilyIr,
	names: ReadonlyArray<string>,
	isArray: boolean,
): (name: string, isWritten?: boolean) => boolean {
	const known = new Set(names);
	return (name, isWritten = false) =>
		known.has(name) || (!isWritten && (isArray ? name === LENGTH : isMissing(ir, name)));
}

const LENGTH = "length";

/** The records that `values` are together, or undefined when they can't be. */
function webOf(
	analysis: FamilyAnalysis,
	values: ReadonlyArray<number>,
	names: ReadonlyArray<string>,
	/** Whether a return can give the fields instead. */
	isReturned: boolean,
	pay: Readonly<Record<"asked" | "followed", (block: number) => boolean>>,
): Web | undefined {
	const { ir, blockOf } = analysis;
	const joined = new Set(values);
	const strangers: Array<Web["strangers"][number]> = [];
	/** Per phi: whether the object is there already with each value that it joins. */
	const inputs = new Map<number, Array<readonly [value: number, from: number]>>();
	for (const value of values) {
		if (ir.op[value] !== Op.Phi) continue;
		const known: Array<readonly [number, number]> = [];
		inputs.set(value, known);
		const place = value - ir.blockStart[blockOf[value]!]!;
		analysis.visitPhi(value, (input, jump) => {
			known.push([input, blockOf[jump]!]);
			if (!joined.has(input)) strangers.push({ jump, slot: ir.b[jump]! + place });
			return true;
		});
	}
	const literals = values.filter((value) => isLiteral(ir.op[value]!));
	const isArray = ir.op[literals[0]!] === Op.Array;
	const isField = fieldTest(ir, names, isArray);
	const mayBeOther = strangers.length > 0;
	const members: Array<Omit<LateRecord, "made" | "web">> = [];
	const needing = new Set<number>();
	for (const value of values) {
		const uses = usesOf(analysis, value, isField, joined, mayBeOther, isReturned);
		if (uses === undefined) return undefined;
		members.push({ value, ...uses });
		for (const block of uses.needing) needing.add(block);
	}
	if (needing.size === 0 && !mayBeOther && !isReturned) return undefined;
	if (
		!literals.some((literal) => {
			const home = blockOf[literal]!;
			return isWorthwhile(ir, home, withLoops(analysis, home, needing), pay.asked, {
				joined,
				others: new Set(strangers.map(({ jump }) => blockOf[jump]!)),
			});
		})
	)
		return undefined;
	const made = new Map<number, ReadonlyMap<number, number>>();
	const needingOf = new Map(members.map((member) => [member.value, member.needing]));
	/** Whether a value comes with its object from the end of a block. */
	const madeAt = (value: number, from: number) =>
		!joined.has(value)
			? Made.yes
			: needingOf.get(value)!.has(from)
				? Made.yes
				: made.get(value)?.get(from);
	// What a round of a loop brings back is only known once the loop has been gone through.
	for (let changed = true; changed;) {
		changed = false;
		for (const { value, needing } of members) {
			let first: number | undefined;
			if (ir.op[value] !== Op.Phi) first = Made.no;
			else
				for (const [input, from] of inputs.get(value)!) {
					const either = madeAt(input, from);
					if (either !== undefined)
						first = first === undefined || first === either ? either : Made.maybe;
				}
			if (first === undefined || made.get(value)?.get(blockOf[value]!) === first)
				continue;
			const followed = followObject(analysis, value, needing, pay.followed, first);
			if (followed === undefined) return undefined;
			made.set(value, followed);
			changed = true;
		}
	}
	let asking = 0;
	for (const { value, accesses, needs } of members)
		for (const user of [...accesses, ...needs.keys()])
			if (made.get(value)?.get(blockOf[user]!) === Made.maybe) asking++;
	if (asking > MAX_ASKING) return undefined;
	const records: Array<LateRecord> = [];
	const web: Web = { isArray, names, strangers, members: records };
	for (const member of members)
		records.push({ ...member, made: made.get(member.value) ?? new Map(), web });
	return web;
}

/**
 * A phi that takes one of these while the family goes on using it under its own name. What
 * makes the object under either name would have to tell the other. Less than zero when that
 * takes too much work to find out.
 */
function findSecondName(
	{ blockOf, dominators, fates, predecessors: index }: FamilyAnalysis,
	values: ReadonlyArray<number>,
	pay: (block: number) => boolean,
): number | undefined {
	const { predecessorStart, predecessors } = index;
	const joined = new Set(values);
	for (const value of values) {
		const home = blockOf[value]!;
		/** Per block: the phi of it that takes the value. */
		const joins = new Map<number, number>();
		for (const phi of fates.takers(value)) {
			if (!joined.has(phi)) continue;
			// One jump that hands it to two phis gives it two names.
			if ((joins.get(blockOf[phi]!) ?? phi) !== phi) return phi;
			joins.set(blockOf[phi]!, phi);
		}
		const live = new Set<number>();
		for (const { site } of fates.of(value))
			if (blockOf[site] !== home) live.add(blockOf[site]!);
		for (const block of live) {
			const phi = joins.get(block);
			if (phi !== undefined && dominates(dominators, home, block)) return phi;
			if (!pay(block)) return -1;
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++)
				if (predecessors[at] !== home) live.add(predecessors[at]!);
		}
	}
	return undefined;
}

/**
 * What a family does with a record, or undefined when it needs the object of a literal in the
 * block that makes it, as most do, or where nothing else can make it. A phi of `joined` that
 * takes it is no use. With `mayBeOther` it can be a value of any kind instead.
 */
function usesOf(
	analysis: FamilyAnalysis,
	value: number,
	isField: ReturnType<typeof fieldTest>,
	joined: ReadonlySet<number>,
	mayBeOther: boolean,
	isReturned: boolean,
): Pick<LateRecord, "accesses" | "needs" | "needing"> | undefined {
	const { ir, fates, blockOf } = analysis;
	const accesses = new Set<number>();
	const needs = new Map<number, ReadonlyArray<OperandSlot>>();
	const needing = new Set<number>();
	const sites = new Map<number, { slots: Array<OperandSlot>; onlyFields: boolean }>();
	for (const { site, name, flags, slot } of fates.of(value)) {
		if ((flags & Fate.nullish) !== 0 && !mayBeOther) continue;
		if ((flags & Fate.transfer) !== 0 && typeof slot === "object") {
			const phi = ir.blockStart[ir.a[site]!]! + slot.list - ir.b[site]!;
			if (joined.has(phi)) continue;
		}
		let use = sites.get(site);
		if (use === undefined) sites.set(site, (use = { slots: [], onlyFields: true }));
		use.slots.push(slot);
		use.onlyFields &&=
			(name !== undefined &&
				(flags & Fate.helper) === 0 &&
				isField(name, (flags & Fate.write) !== 0)) ||
			(isReturned && ir.op[site] === Op.Return && ir.c[site] === 0) ||
			(mayBeOther && asksKind(ir, site, flags));
	}
	const isMadeHere = ir.op[value] !== Op.Phi;
	for (const [site, { slots, onlyFields }] of sites) {
		if (onlyFields) {
			accesses.add(site);
			continue;
		}
		const block = blockOf[site]!;
		if ((isMadeHere && block === blockOf[value]) || !canMakeBefore(analysis, site, block))
			return undefined;
		needs.set(site, slots);
		needing.add(block);
	}
	return mayBeOther || isReturned || joined.size > 1 || needs.size > 0
		? { accesses, needs, needing }
		: undefined;
}

/**
 * Whether an operation only asks what kind of value it gets. Each object that a literal makes
 * has the same answer, and so has each function. Without the `flags` of the value's fate, one
 * that the runtime answers counts as a use of the value.
 */
export function asksKind({ op, a, b }: FamilyIr, site: number, flags = 0): boolean {
	switch (op[site]) {
		case Op.Branch:
		case Op.IsNullish:
		case Op.Not:
		case Op.TypeOf:
		case Op.TypeofIs:
			return true;
		case Op.StrictEq:
		case Op.StrictNe:
			return isPrimitive(op[a[site]!]!) || isPrimitive(op[b[site]!]!);
		case Op.Runtime:
			return (flags & Fate.nullish) !== 0;
	}
	return false;
}

/** The operations of `asksKind` that give an answer. */
const asksValue = (op: number) =>
	op === Op.IsNullish ||
	op === Op.Not ||
	op === Op.TypeOf ||
	op === Op.TypeofIs ||
	op === Op.StrictEq ||
	op === Op.StrictNe;

/** What a test of `asksKind` comes to for the object of a literal, or undefined for no such test. */
function holdsForObject({ op, b, c }: FamilyIr, test: number): boolean | undefined {
	switch (op[test]) {
		case Op.Branch:
		case Op.StrictNe:
			return true;
		case Op.Not:
		case Op.StrictEq:
			return false;
		case Op.IsNullish:
			return c[test] === 1;
		case Op.TypeofIs:
			return (TYPEOF_ANSWERS[b[test]!]!.answer === "object") !== (c[test] === 1);
	}
	return undefined;
}

const isPrimitive = (op: number) => isConstant(op) || op === Op.String;

/** What a family does with a record that some paths need the object of. */
export interface LateUse {
	/** The names it reads, apart from the calls. */
	readonly names: ReadonlyArray<string>;
	/** The calls that get its fields, all of which come before the object is there. */
	readonly calls: ReadonlySet<number>;
}

/**
 * What a family does with a record that `value` is each time it is made, as long as that
 * makes its object late: every use but reads of fields and the calls that `takes` holds for
 * needs the object, in a block of its own that some path leaves out. Without `revisits`, who
 * asks has paid for the same question before. With `mayBeOther`, the value can be anything
 * else as well, and tests of what it is are no needs either.
 */
export function lateUse(
	analysis: FamilyAnalysis,
	value: number,
	revisits: OptionalRevisits | undefined,
	takes: (call: number) => boolean,
	mayBeOther = false,
): LateUse | undefined {
	const { ir, fates, blockOf } = analysis;
	const names = new Set<string>();
	const calls = new Set<number>();
	const needing = new Set<number>();
	for (const { site, flags, name } of fates.of(value)) {
		if ((flags & Fate.transfer) !== 0) return undefined;
		if (name !== undefined && (flags & (Fate.write | Fate.helper)) === 0) names.add(name);
		else if ((flags & Fate.nullish) !== 0) continue;
		else if (mayBeOther && asksKind(ir, site, flags)) continue;
		else if (ir.op[site] === Op.Call && (calls.has(site) || takes(site))) calls.add(site);
		else if (
			// A store before the object is there would miss what the calls get. One that makes the
			// object again from its fields has it for the store.
			(writesProperty(ir.op[site]!) && !mayBeOther) ||
			blockOf[site] === blockOf[value] ||
			!canMakeBefore(analysis, site, blockOf[site]!)
		)
			return undefined;
		else needing.add(blockOf[site]!);
	}
	if ((needing.size === 0 && !mayBeOther) || calls.size + names.size === 0)
		return undefined;
	// Its own block is where most of the uses above are.
	const pay = (block: number) =>
		block === blockOf[value] || revisits === undefined || revisits.spend();
	if (!isWorthwhile(ir, blockOf[value]!, needing, pay)) return undefined;
	const made = followObject(analysis, value, needing, pay);
	for (const call of calls) {
		const block = blockOf[call]!;
		if (made?.get(block) !== Made.no || needing.has(block)) return undefined;
	}
	return { names: [...names], calls };
}

/**
 * Whether an object can be made right before an operation. That may throw, and only the last
 * operation of a block leads to its handler. A block that leads to none doesn't tell where
 * another one would, unless what it has there may throw as well.
 */
function canMakeBefore(
	{ ir, hasHandlers }: FamilyAnalysis,
	user: number,
	block: number,
): boolean {
	const end = ir.blockStart[block + 1]! - 1;
	if (ir.op[end] === Op.Check)
		return ir.op.subarray(user + 1, end).every((op) => isConstant(op));
	return mayThrow(ir.op[user]!) || !hasHandlers;
}

function isChecked(ir: FamilyIr, block: number): boolean {
	return ir.op[ir.blockStart[block + 1]! - 1] === Op.Check;
}

/**
 * Whether some path returns, or makes the literal again, without a need for the object. A path
 * that a test of what the value is keeps the literal from doesn't count.
 */
function isWorthwhile(
	ir: FamilyIr,
	/** The block of the literal. */
	home: number,
	needing: LateRecord["needing"],
	pay: (block: number) => boolean,
	/** The values that can be the literal, and the blocks that make one of them something else. */
	{ joined, others }: { joined?: ReadonlySet<number>; others?: ReadonlySet<number> } = {},
): boolean {
	const reached = new Set([home]);
	for (const block of reached) {
		if (!pay(block)) return false;
		if (others?.has(block) === true) return true;
		if (ir.op[ir.blockStart[block + 1]! - 1] === Op.Return) return true;
		const holds = joined === undefined ? undefined : knownWay(ir, block, joined);
		for (const [slot, next] of waysOn(ir, block).entries()) {
			if (holds !== undefined && slot !== (holds ? 0 : 1)) continue;
			if (next === home) return true;
			if (!needing.has(next)) reached.add(next);
		}
	}
	return false;
}

/** Where a block leads to. A way to a handler has thrown, which costs more than an object. */
function waysOn(ir: FamilyIr, block: number): ReadonlyArray<number> {
	return successors(ir, block).slice(0, isChecked(ir, block) ? 1 : 2);
}

/**
 * `needing` with the header of each loop after the literal that needs the object in every turn.
 * Such a loop only does without when it has no turns at all, and would ask for the object in
 * all of them.
 */
function withLoops(
	analysis: FamilyAnalysis,
	home: number,
	needing: LateRecord["needing"],
): LateRecord["needing"] {
	const { ir, loops } = analysis;
	if (loops === undefined) return needing;
	const all = new Set(needing);
	for (const block of all) {
		const innermost = loops.innermost[block]!;
		const header = (innermost === block + 1 ? loops.parent[block]! : innermost) - 1;
		if (header < 0 || all.has(header) || isInLoopOf(loops, home, header)) continue;
		const isInside = (next: number) => isInLoopOf(loops, next, header);
		/** Whether a turn can go on from a block without the object, which ends it or the loop. */
		const goesWithout = (turn: number) =>
			turn === header ||
			ir.op[ir.blockStart[turn + 1]! - 1] === Op.Return ||
			!waysOn(ir, turn).every(isInside);
		const reached = new Set(waysOn(ir, header).filter(isInside));
		let isNeeded = true;
		for (const turn of reached) {
			if (all.has(turn)) continue;
			isNeeded = !goesWithout(turn);
			if (!isNeeded) break;
			for (const next of waysOn(ir, turn)) reached.add(next);
		}
		if (isNeeded) all.add(header);
	}
	return all;
}

/** Whether the test that ends a block holds when it asks what one of `values` is and that's an object. */
function knownWay(
	ir: FamilyIr,
	block: number,
	values: ReadonlySet<number>,
): boolean | undefined {
	const end = ir.blockStart[block + 1]! - 1;
	if (ir.op[end] !== Op.Branch) return undefined;
	const test = ir.a[end]!;
	if (values.has(test)) return true;
	const op = ir.op[test]!;
	if (!asksValue(op) || !asksKind(ir, test)) return undefined;
	const compares = op === Op.StrictEq || op === Op.StrictNe;
	return values.has(ir.a[test]!) || (compares && values.has(ir.b[test]!))
		? holdsForObject(ir, test)
		: undefined;
}

/** Whether the object is there at the start of each block, or undefined for too much work. */
function followObject(
	{ ir, blockOf, dominators }: FamilyAnalysis,
	value: number,
	needing: LateRecord["needing"],
	pay: (block: number) => boolean,
	/** Whether it is there where the block of the value starts. */
	first: number = Made.no,
): LateRecord["made"] | undefined {
	const home = blockOf[value]!;
	const made = new Map<number, number>([[home, first]]);
	const work = [home];
	for (const block of work) {
		if (!pay(block)) return undefined;
		const before = made.get(block)!;
		for (const [slot, next] of successors(ir, block).entries()) {
			// It is a new one each time, and nothing uses it past what it dominates.
			if (next === home || !dominates(dominators, home, next)) continue;
			// What leads to the handler can be that the object couldn't be made.
			const throws = slot === 1 && isChecked(ir, block);
			const after = !needing.has(block)
				? before
				: throws && before !== Made.yes
					? Made.maybe
					: Made.yes;
			const known = made.get(next);
			const either = known === undefined || known === after ? after : Made.maybe;
			if (either === known) continue;
			made.set(next, either);
			work.push(next);
		}
	}
	return made;
}

/** The places in a graph of the fields that a record has besides those of its object. */
interface StateNames {
	/** The one that holds the object. */
	readonly object: number;
	/** The one that tells whether it does, for a record that can be any other value. */
	readonly there: number;
}

/** Turns literals into records of which only fields are used, and adds their objects. */
class LateObjects {
	readonly #analysis: FamilyAnalysis;
	readonly #graph: Graph;
	readonly #webs: ReadonlyArray<Web>;
	readonly #state: StateNames;
	/** Stands for a field that a record has no value for. */
	readonly #none: number;
	/** The records whose object is there on some paths, which has to be known where they join. */
	readonly #asked = new Set<Web>();
	/** The records that an operation needs or accesses. */
	readonly #usedBy = new Map<number, Array<LateRecord>>();
	/** The blocks with a need for an object. Their ends don't have it until they are split. */
	readonly #needing: ReadonlySet<number>;
	/** Per block that was split: the one that has its end now. */
	readonly #ends = new Map<number, number>();
	readonly #entries = new Map<number, ReadonlyArray<readonly [number, number]>>();
	/** Per jump: what it passes, once a record adds to that. `edit` writes it back. */
	readonly #passed = new Map<number, Array<number>>();
	/** The first place of each name in the graph. */
	readonly #names = new Map<string, number>();

	/** `records` gets the literals that nothing should make in the end. */
	constructor(
		analysis: FamilyAnalysis,
		webs: ReadonlyArray<Web>,
		records: Map<ReadonlyArray<LiteralProperty>, Web>,
	) {
		const { ir, blockOf } = analysis;
		const graph = toGraph(ir);
		this.#analysis = analysis;
		this.#graph = graph;
		this.#webs = webs;
		const late = webs.flatMap(({ members }) => members);
		const needing = late.flatMap(({ needs }) => [...needs.keys()]);
		this.#needing = new Set(needing.sort((x, y) => x - y).map((user) => blockOf[user]!));
		for (const [at, known] of graph.names.entries())
			if (!this.#names.has(known)) this.#names.set(known, at);
		// The family could read a name that it has anywhere, also one that no literal has.
		const taken = new Set(webs.flatMap(({ names }) => names));
		const unused = (name: string) => {
			while (taken.has(name) || this.#names.has(name)) name += "'";
			return this.#nameOf(name);
		};
		this.#state = { object: unused("object"), there: unused("there") };
		// One for all records, or a join would take them for different values.
		this.#none = this.#operation(Op.Undefined, 0);
		graph.blocks[0]!.unshift(this.#none);
		for (const record of late) {
			const { needs, accesses, made, web } = record;
			const needing = new Set<number>();
			if (web.strangers.length > 0) this.#asked.add(web);
			for (const user of [...needs.keys(), ...accesses].sort((x, y) => x - y)) {
				const block = blockOf[user]!;
				if (made.get(block) !== Made.no || needing.has(block)) this.#asked.add(web);
				if (needs.has(user)) needing.add(block);
				const known = this.#usedBy.get(user);
				if (known === undefined) this.#usedBy.set(user, [record]);
				else known.push(record);
			}
		}
		for (const { value, web } of late) {
			if (ir.op[value] === Op.Phi) continue;
			const first = ir.b[value]!;
			const values = [...ir.operands.subarray(first, first + ir.c[value]!)];
			if (web.isArray) values.push(this.#lengthOf(web));
			const properties = this.#propertiesOf(
				web,
				web.isArray ? undefined : ir.literals[ir.a[value]!]!,
			);
			if (this.#asked.has(web)) values.push(...this.#stateWith(web));
			records.set(properties, web);
			const kept = web.isArray ? undefined : graph.kept?.get(ir.a[value]!);
			this.#makeLiteral(value, properties, values);
			if (kept !== undefined) graph.kept!.set(graph.a[value]!, kept);
		}
	}

	edit(): FamilyIr {
		const { blockOf } = this.#analysis;
		const accesses = this.#webs.flatMap(({ members }) =>
			members.flatMap((record) => [...record.accesses]),
		);
		// Those with a need come first, so that others can read ahead at their ends.
		const blocks = new Set([
			...this.#needing,
			...accesses.map((access) => blockOf[access]!),
		]);
		for (const block of blocks) this.#splitBlock(block);
		for (const web of this.#webs)
			for (const { jump, slot } of web.strangers) this.#bringStranger(web, jump, slot);
		const { b, c, operands } = this.#graph;
		for (const [jump, passed] of this.#passed) {
			b[jump] = operands.length;
			c[jump] = passed.length;
			for (const value of passed) operands.push(value);
		}
		return this.#analysis.layOut(this.#graph);
	}

	#operation(op: number, position: number, a = 0, b = 0, c = 0): number {
		const graph = this.#graph;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	}

	#newBlock(): number {
		this.#graph.edges.push([]);
		return this.#graph.blocks.push([]) - 1;
	}

	#jump(from: number, to: number, position: number, passed: ReadonlyArray<number>): void {
		const { blocks, operands } = this.#graph;
		const first = operands.length;
		operands.push(...passed);
		blocks[from]!.push(this.#operation(Op.Jump, position, to, first, passed.length));
	}

	#nameOf(name: string): number {
		let known = this.#names.get(name);
		if (known === undefined)
			this.#names.set(name, (known = this.#graph.names.push(name) - 1));
		return known;
	}

	/** The properties of a record, with what it knows of its object when a user asks for that. */
	#propertiesOf(
		web: Web,
		own: ReadonlyArray<LiteralProperty> = web.names.map((name) => ({
			kind: "data",
			name,
		})),
	): ReadonlyArray<LiteralProperty> {
		const { names } = this.#graph;
		const { object, there } = this.#state;
		const properties = [...own];
		if (web.isArray) properties.push({ kind: "data", name: LENGTH });
		if (this.#asked.has(web)) properties.push({ kind: "data", name: names[object]! });
		if (web.strangers.length > 0) properties.push({ kind: "data", name: names[there]! });
		return properties;
	}

	#lengthOf({ names }: Web): number {
		const { blocks, constants } = this.#graph;
		const length = this.#operation(Op.Number, 0, constants.push(names.length) - 1);
		blocks[0]!.unshift(length);
		return length;
	}

	/** The values that go with the last of `#propertiesOf`, for a record with or without an object. */
	#stateWith({ strangers }: Web, object?: number): ReadonlyArray<number> {
		if (strangers.length === 0) return [object ?? this.#none];
		const there = this.#operation(Op.Boolean, 0, object === undefined ? 0 : 1);
		this.#graph.blocks[0]!.unshift(there);
		return [object ?? this.#none, there];
	}

	#makeLiteral(
		index: number,
		properties: ReadonlyArray<LiteralProperty>,
		values: ReadonlyArray<number>,
	): void {
		const { a, b, c, literals, op, operands } = this.#graph;
		op[index] = Op.Object;
		a[index] = literals.push(properties) - 1;
		b[index] = operands.length;
		c[index] = values.length;
		operands.push(...values);
	}

	/** Has a jump bring a phi a record that has the value which it brought as its object. */
	#bringStranger(web: Web, jump: number, slot: number): void {
		const { ir, blockOf } = this.#analysis;
		const place = slot - ir.b[jump]!;
		const passed = [...this.#passedBy(jump)];
		const fields = web.isArray ? [...web.names, LENGTH] : web.names;
		const record = this.#operation(Op.Object, ir.position[jump]!);
		this.#makeLiteral(record, this.#propertiesOf(web), [
			...fields.map(() => this.#none),
			...this.#stateWith(web, passed[place]),
		]);
		passed[place] = record;
		this.#passed.set(jump, passed);
		const from = blockOf[jump]!;
		const body = this.#graph.blocks[this.#ends.get(from) ?? from]!;
		body.splice(body.indexOf(jump), 0, record);
	}

	#passedBy(jump: number): ReadonlyArray<number> {
		const { b, c, operands } = this.#graph;
		return this.#passed.get(jump) ?? operands.slice(b[jump], b[jump]! + c[jump]!);
	}

	/** Has a jump pass more, in a list of its own that all records add to. */
	#passMore(jump: number, values: ReadonlyArray<number>): void {
		const known = this.#passed.get(jump);
		if (known === undefined) this.#passed.set(jump, [...this.#passedBy(jump), ...values]);
		else known.push(...values);
	}

	#read(block: number, from: number, name: number, position: number): number {
		const value = this.#operation(Op.GetNamed, position, from, name);
		this.#graph.blocks[block]!.push(value);
		return value;
	}

	#readObject(block: number, record: LateRecord, position: number): number {
		return this.#read(block, record.value, this.#state.object, position);
	}

	/** Makes the object of a record from its fields. */
	#make(
		block: number,
		{ value, web: { isArray, names } }: LateRecord,
		position: number,
		handler: number | undefined,
	): { readonly object: number; readonly block: number } {
		const graph = this.#graph;
		const values = names.map((name) =>
			this.#read(block, value, this.#nameOf(name), position),
		);
		const object = this.#operation(Op.Object, position);
		makeRecord(graph, object, isArray ? { names, iterated: true } : { names }, values);
		graph.blocks[block]!.push(object);
		return { object, block: this.#check(block, handler, position) };
	}

	/** Leaves the object that was made in its record, for the uses that come after. */
	#keep(block: number, { value, web }: LateRecord, object: number, position: number) {
		if (!this.#asked.has(web)) return;
		const [, there] = this.#stateWith(web, object);
		const body = this.#graph.blocks[block]!;
		body.push(this.#operation(Op.SetNamed, position, value, this.#state.object, object));
		if (there !== undefined)
			body.push(this.#operation(Op.SetNamed, position, value, this.#state.there, there));
	}

	/** Has the operation at the end of a block lead to the handler, if there is one. */
	#check(block: number, handler: number | undefined, position: number): number {
		if (handler === undefined) return block;
		const graph = this.#graph;
		const [first] = graph.blocks[handler]!;
		let target = handler;
		// The object can be there on one edge and not on the other. If both shared the block
		// that hands values to the handler, that would join them ahead of it.
		if (graph.op[first!] === Op.Jump) {
			target = this.#newBlock();
			this.#jump(target, graph.a[first!]!, position, this.#passedBy(first!));
		}
		const next = this.#newBlock();
		graph.blocks[block]!.push(this.#operation(Op.Check, position, 0, next, target));
		return next;
	}

	/** Ends a block with a test for the object. Gives the blocks that have it and lack it. */
	#test(block: number, record: LateRecord, position: number) {
		const without = this.#newBlock();
		const having = this.#newBlock();
		const body = this.#graph.blocks[block]!;
		if (record.web.strangers.length > 0) {
			const there = this.#read(block, record.value, this.#state.there, position);
			body.push(this.#operation(Op.Branch, position, there, having, without));
			return { object: this.#readObject(having, record, position), without, having };
		}
		const object = this.#readObject(block, record, position);
		const isMissing = this.#operation(Op.IsNullish, position, object);
		body.push(
			isMissing,
			this.#operation(Op.Branch, position, isMissing, without, having),
		);
		return { object, without, having };
	}

	/** Has an access of a record by an index use the name that its field has. */
	#useName(access: number, original = access): void {
		const { ir } = this.#analysis;
		const graph = this.#graph;
		const op = graph.op[access]!;
		if (op === Op.GetElement) graph.op[access] = Op.GetNamed;
		else if (op === Op.SetElement) graph.op[access] = Op.SetNamed;
		else if (op === Op.SetElementSloppy) graph.op[access] = Op.SetNamedSloppy;
		else return;
		graph.b[access] = this.#nameOf(accessedField(ir, original)!);
	}

	/** The answer that a test of a record gives without its object, or undefined for no test. */
	#answerOf(test: number, position: number): number | undefined {
		const { ir } = this.#analysis;
		if (ir.op[test] === Op.TypeOf)
			return this.#operation(Op.String, position, this.#nameOf("object"));
		const holds = holdsForObject(ir, test);
		return holds === undefined
			? undefined
			: this.#operation(Op.Boolean, position, Number(holds));
	}

	/** Whether an operation gives a value that others read. */
	#gives(at: number): boolean {
		const { op } = this.#analysis.ir;
		return !writesProperty(op[at]!) && op[at] !== Op.Runtime;
	}

	/**
	 * Adds the uses of `run` to a block, of the record or of its object. Gives the values of
	 * those that have one.
	 */
	#copyRun(
		run: ReadonlyArray<number>,
		block: number,
		{ value, web }: LateRecord,
		target: number,
		isRecord: boolean,
	): ReadonlyArray<number> {
		const mayBeOther = web.strangers.length > 0;
		const { op, a, b, c, operands, position, blocks } = this.#graph;
		const copies = new Map<number, number>();
		const values: Array<number> = [];
		for (const at of run) {
			const code = this.#analysis.ir.op[at]!;
			let copy: number;
			if (code === Op.Runtime) {
				// A record is never null or undefined.
				if (isRecord) continue;
				copy = this.#operation(code, position[at]!, a[at], operands.length, c[at]);
				for (const operand of operands.slice(b[at], b[at]! + c[at]!))
					operands.push(operand === value ? target : operand);
			} else if (code === Op.Branch && !isRecord) {
				values.push(target);
				continue;
			} else {
				const answer = isRecord ? this.#answerOf(at, position[at]!) : undefined;
				const isTest = asksValue(code);
				copy =
					answer ??
					this.#operation(
						op[at]!,
						position[at]!,
						isTest && a[at] !== value ? a[at] : target,
						isTest && b[at] === value && a[at] !== value ? target : b[at],
						writesProperty(code)
							? (copies.get(c[at]!) ?? c[at]!)
							: // What a read is known to give holds for the literal alone.
								isRecord || isTest || !mayBeOther
								? c[at]
								: 0,
					);
			}
			copies.set(at, copy);
			blocks[block]!.push(copy);
			if (isRecord) this.#useName(copy, at);
			if (this.#gives(at)) values.push(copy);
		}
		return values;
	}

	/** Goes through a block, which goes on in new ones where an object may be there or not. */
	#splitBlock(first: number): void {
		const graph = this.#graph;
		const source = graph.blocks[first]!;
		const end = source.at(-1)!;
		const handler = graph.op[end] === Op.Check ? graph.c[end]! : undefined;
		const made = new Map<LateRecord, number>();
		const madeOf = (record: LateRecord) => made.get(record) ?? record.made.get(first)!;
		const phis = new Set<number>();
		let block = first;
		graph.blocks[block] = [];
		// Code has constants where it reads them. Ahead of everything, those of this block
		// also serve its handler and what goes in front of it or behind it.
		const isLeading = (at: number) => isConstant(graph.op[at]!);
		graph.blocks[0]!.unshift(...source.filter(isLeading));
		const pending = source.filter((at) => !isLeading(at));
		for (let next = 0; next < pending.length;) {
			const index = pending[next++]!;
			const position = graph.position[index]!;
			const records = this.#usedBy.get(index) ?? [];
			let accessed: LateRecord | undefined;
			for (const record of records) {
				const slots = record.needs.get(index);
				if (slots === undefined) {
					accessed = record;
					continue;
				}
				let object: number;
				if (madeOf(record) === Made.yes)
					object = this.#readObject(block, record, position);
				else {
					if (madeOf(record) === Made.no) {
						({ object, block } = this.#make(block, record, position, handler));
					} else {
						const test = this.#test(block, record, position);
						const late = this.#make(test.without, record, position, handler);
						object = this.#operation(Op.Phi, position);
						block = this.#newBlock();
						graph.blocks[block]!.push(object);
						this.#jump(test.having, block, position, [test.object]);
						this.#jump(late.block, block, position, [late.object]);
					}
					this.#keep(block, record, object, position);
				}
				made.set(record, Made.yes);
				this.#replace(index, slots, object);
			}
			if (accessed === undefined) {
				graph.blocks[block]!.push(index);
				continue;
			}
			const { value } = accessed;
			if (graph.op[index] === Op.Return) {
				this.#return(block, index, accessed, madeOf(accessed));
				continue;
			}
			if (madeOf(accessed) !== Made.maybe) {
				const isRecord = madeOf(accessed) === Made.no;
				const target = isRecord ? value : this.#readObject(block, accessed, position);
				if (graph.op[index] === Op.Branch) {
					graph.a[index] = target;
					if (isRecord)
						graph.blocks[block]!.push(
							(graph.a[index] = this.#answerOf(index, position)!),
						);
				} else if (isRecord && asksValue(graph.op[index]!)) {
					const answer = this.#answerOf(index, position)!;
					graph.op[index] = graph.op[answer]!;
					graph.a[index] = graph.a[answer]!;
					graph.b[index] = graph.c[index] = 0;
				} else if (graph.op[index] === Op.Runtime) {
					if (isRecord) {
						// Nothing reads what a check gives, and its place may end a protected block.
						graph.op[index] = Op.Undefined;
						graph.a[index] = graph.b[index] = graph.c[index] = 0;
					} else this.#replaceIn(index, value, target);
				} else if (isRecord) this.#useName(index);
				else this.#replaceIn(index, value, target);
				graph.blocks[block]!.push(index);
				continue;
			}
			const run = [index];
			for (;;) {
				const following = this.#usedBy.get(pending[next]!);
				if (following?.length !== 1 || following[0] !== accessed) break;
				if (accessed.needs.has(pending[next]!)) break;
				if (graph.op[pending[next]!] === Op.Return) break;
				run.push(pending[next++]!);
			}
			const given = run.filter((at) => this.#gives(at));
			const last = run.at(-1)!;
			const branch = graph.op[last] === Op.Branch ? last : undefined;
			const phiOf = new Map(
				given.map((at) => [
					at,
					at === branch ? this.#operation(Op.Phi, graph.position[at]!) : at,
				]),
			);
			const results = [...phiOf.values()];
			if (block !== first || !this.#readAhead(accessed, first, run, phis, results)) {
				const test = this.#test(block, accessed, position);
				const fields = this.#copyRun(run, test.without, accessed, value, true);
				const values = this.#copyRun(run, test.having, accessed, test.object, false);
				const having = this.#check(test.having, handler, position);
				block = this.#newBlock();
				graph.blocks[block]!.push(...results);
				this.#jump(test.without, block, position, fields);
				this.#jump(having, block, position, values);
			}
			// Each read becomes the phi of its copies, so that its users read that.
			for (const at of results) {
				graph.op[at] = Op.Phi;
				graph.a[at] = graph.b[at] = graph.c[at] = 0;
			}
			if (branch !== undefined) {
				graph.a[branch] = phiOf.get(branch)!;
				graph.blocks[block]!.push(branch);
			}
			// What could throw is in another block now, unless it comes after a use that can't.
			const mayStillThrow = () =>
				pending.slice(next).some((at) => mayThrow(graph.op[at]!));
			if (handler !== undefined && !mayStillThrow()) {
				graph.op[end] = Op.Jump;
				graph.a[end] = graph.b[end]!;
				graph.b[end] = graph.operands.length;
				graph.c[end] = 0;
			}
		}
		this.#ends.set(first, block);
	}

	/** Returns the fields of a record, and the object where that is there. */
	#return(block: number, index: number, record: LateRecord, made: number): void {
		const graph = this.#graph;
		const position = graph.position[index]!;
		let from = block;
		if (made === Made.maybe) {
			const { object, without, having } = this.#test(block, record, position);
			graph.blocks[having]!.push(this.#operation(Op.Return, position, object));
			from = without;
		} else if (made === Made.yes) {
			graph.a[index] = this.#readObject(block, record, position);
			graph.blocks[block]!.push(index);
			return;
		}
		const [first, ...further] = record.web.names.map((name) =>
			this.#read(from, record.value, this.#nameOf(name), position),
		);
		const isFields = this.#operation(Op.Boolean, position, 1);
		graph.a[index] = first!;
		graph.b[index] = graph.operands.push(...further, isFields) - further.length - 1;
		graph.c[index] = further.length + 1;
		graph.blocks[from]!.push(isFields, index);
	}

	/** Has an operation read `target` in each place where it reads `value`. */
	#replaceIn(index: number, value: number, target: number): void {
		const { a, b, c, op, operands } = this.#graph;
		if (op[index] === Op.Runtime) {
			const passed = operands.slice(b[index], b[index]! + c[index]!);
			b[index] = operands.length;
			for (const operand of passed) operands.push(operand === value ? target : operand);
		} else if (a[index] === value || !asksValue(op[index]!)) a[index] = target;
		else b[index] = target;
	}

	#replace(index: number, slots: ReadonlyArray<OperandSlot>, object: number): void {
		const graph = this.#graph;
		const { ir } = this.#analysis;
		// The operands of a literal that is a late record itself have moved.
		const moved = graph.b[index]! - ir.b[index]!;
		for (const slot of slots)
			if (typeof slot === "object") graph.operands[slot.list + moved] = object;
			else graph[slot][index] = object;
	}

	/**
	 * Moves the uses that a block starts with to the edges into it when each of those knows
	 * whether the object is there, so that no code has to ask. Returns whether it did. `phis`
	 * are those the block is known to start with, and `results` what the uses give there.
	 */
	#readAhead(
		record: LateRecord,
		block: number,
		run: ReadonlyArray<number>,
		phis: Set<number>,
		results: ReadonlyArray<number>,
	): boolean {
		const graph = this.#graph;
		const { ir, blockOf, predecessors } = this.#analysis;
		const { predecessorStart, predecessors: from } = predecessors;
		const body = graph.blocks[block]!;
		while (phis.size < body.length) {
			const next = body[phis.size]!;
			if (graph.op[next] !== Op.Phi) return false;
			phis.add(next);
		}
		const { value, web } = record;
		/** Per block that leads here: the record it brings, or a value that is none. */
		const brought = new Map<number, LateRecord | number>();
		if (ir.op[value] === Op.Phi && blockOf[value] === block) {
			let isOnly = true;
			const place = value - ir.blockStart[block]!;
			this.#analysis.visitPhi(value, (input, jump) => {
				const edge = blockOf[jump]!;
				isOnly &&= !brought.has(edge);
				brought.set(
					edge,
					web.members.find((member) => member.value === input) ??
						this.#passedBy(jump)[place]!,
				);
				return isOnly;
			});
			if (!isOnly) return false;
		}
		const madeAfter = (edge: number) => {
			const known = brought.get(edge) ?? record;
			if (typeof known === "number") return Made.yes;
			return known.needing.has(edge) ? Made.yes : known.made.get(edge)!;
		};
		const isDue = (edge: number) => this.#needing.has(edge) && !this.#ends.has(edge);
		const operandsOf = (at: number) =>
			writesProperty(graph.op[at]!) ? [graph.c[at]!] : [graph.a[at]!, graph.b[at]!];
		if (
			isChecked(ir, block) ||
			run.some((at) =>
				operandsOf(at).some((operand) => operand !== value && phis.has(operand)),
			) ||
			from
				.subarray(predecessorStart[block], predecessorStart[block + 1])
				.some((edge) => isDue(edge) || madeAfter(edge) === Made.maybe)
		)
			return false;
		const position = graph.position[run[0]!]!;
		for (const [edge, last] of this.#entriesOf(block)) {
			const jump = graph.blocks[last]!.pop()!;
			const isRecord = madeAfter(edge) === Made.no;
			const known = brought.get(edge) ?? record;
			const target =
				typeof known === "number"
					? known
					: isRecord
						? known.value
						: this.#readObject(last, known, position);
			this.#passMore(jump, this.#copyRun(run, last, record, target, isRecord));
			graph.blocks[last]!.push(jump);
		}
		body.push(...results);
		return true;
	}

	/** Has each edge into a block end with a jump. Gives where it leaves and that jump's block. */
	#entriesOf(block: number): ReadonlyArray<readonly [edge: number, last: number]> {
		const known = this.#entries.get(block);
		if (known !== undefined) return known;
		const graph = this.#graph;
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		const entries: Array<readonly [number, number]> = [];
		const first = predecessorStart[block]!;
		for (const edge of new Set(
			predecessors.subarray(first, predecessorStart[block + 1]),
		)) {
			const last = this.#ends.get(edge) ?? edge;
			const end = graph.blocks[last]!.at(-1)!;
			if (graph.op[end] === Op.Jump) entries.push([edge, last]);
			else
				for (const slot of ["b", "c"] as const) {
					if (graph[slot][end] !== block) continue;
					const between = this.#newBlock();
					graph[slot][end] = between;
					this.#jump(between, block, graph.position[end]!, []);
					entries.push([edge, between]);
				}
		}
		this.#entries.set(block, entries);
		return entries;
	}
}
