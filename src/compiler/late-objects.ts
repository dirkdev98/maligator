import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import { familyBytes } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { dominates } from "./dominators.ts";
import { accessedField, isLiteral, literalNames, writesProperty } from "./fields.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	hasLiterals,
	isConstant,
	mayThrow,
	Op,
	successors,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph, LiteralProperty, OperandSlot } from "./ir.ts";
import { propagateConstants } from "./optimize.ts";
import { makeRecord, takeLiteralsApart } from "./records.ts";
import { Fate } from "./value-answers.ts";

/**
 * Has a family make the object of a literal where something first needs it to be one, so
 * that a path without such a use makes none.
 *
 * Each literal becomes a record of which only fields are used, which `takeLiteralsApart`
 * then leaves out. A use that needs the object makes it from the fields as they are there,
 * and leaves it in one more field for the uses after it. All of them have to get the same
 * object, and to read and write its fields instead, since code that got it may have changed
 * those or put accessors in their place. The record of an array has its indices as names.
 */
export function makeObjectsLate(
	ir: FamilyIr,
	{ revisits, growth }: { readonly revisits: OptionalRevisits; readonly growth: Growth },
): FamilyIr {
	// The object has to be left out on one path and made on another.
	if (ir.blocks === 1 || !hasLiterals(ir)) return ir;
	let analysis = FamilyAnalysis.begin(ir, "optimize", revisits);
	const late = findLateRecords(analysis, revisits);
	if (late.length === 0) {
		analysis.handOver();
		return ir;
	}
	const records = new Set<ReadonlyArray<LiteralProperty>>();
	analysis = analysis.replace(new LateObjects(analysis, late, records, revisits).edit());
	analysis = takeLiteralsApart(analysis, { revisits });
	analysis = analysis.replace(propagateConstants(analysis, { revisits }));
	const result = analysis.ir;
	// A record that keeps its own object after all would be one more, not one less.
	const isKept =
		hasFamilyFlag(result, FamilyFlag.objects) &&
		result.op.some(
			(op, at) => op === Op.Object && records.has(result.literals[result.a[at]!]!),
		);
	if (
		isKept ||
		result.length - ir.length > growth.operations ||
		familyBytes(result) - familyBytes(ir) > growth.bytes
	) {
		analysis.finish();
		return ir;
	}
	analysis.handOver();
	return result;
}

/** The longest array literal that becomes a record. */
const MAX_ELEMENTS = 16;

/** Whether the object of a record is there: on no path, on some or on all of them. */
const Made = { no: 0, maybe: 1, yes: 2 } as const;

/** A literal whose object only some paths need. */
interface LateRecord {
	readonly literal: number;
	readonly isArray: boolean;
	/** The names of its fields, in the order that the object gets them. */
	readonly names: ReadonlyArray<string>;
	/** The operations that only read or write a field. */
	readonly accesses: ReadonlySet<number>;
	/** Those that need the object, with the places where they read it. */
	readonly needs: ReadonlyMap<number, ReadonlyArray<OperandSlot>>;
	/** The blocks of those. */
	readonly needing: ReadonlySet<number>;
	/** Whether the object is there at the start of a block, for those that may use it. */
	readonly made: ReadonlyMap<number, number>;
}

interface LateChildren {
	/** The fields that can acquire their first real value with their holder. */
	readonly fields: ReadonlyMap<string, number>;
	/** Descendants in operand order, with every child's operands ahead of it. */
	readonly births: ReadonlyArray<number>;
}

/**
 * Gathers the part of the allocation graph whose only observer is its holder.
 * A literal in another block may already belong to an earlier iteration. A field
 * the owner reads or writes while virtual also needs its ordinary value.
 */
function childrenOf(
	analysis: FamilyAnalysis,
	records: ReadonlyArray<LateRecord>,
	revisits: OptionalRevisits,
): ReadonlyMap<number, LateChildren> {
	const { ir, blockOf, uses } = analysis;
	const roots = new Set(records.map(({ literal }) => literal));
	const children = new Map<number, LateChildren>();
	const inputs = (literal: number) =>
		ir.operands.subarray(ir.b[literal], ir.b[literal]! + ir.c[literal]!);
	const privateChild = (value: number, holder: number) => {
		if (
			!isLiteral(ir.op[value]!) ||
			roots.has(value) ||
			blockOf[value] !== blockOf[holder]
		)
			return false;
		if (!revisits.spend(ir.c[value])) return false;
		for (let at = uses.userStart[value]!; at < uses.userStart[value + 1]!; at++)
			if (uses.users[at] !== holder || !revisits.spend()) return false;
		return literalNames(ir, value) !== undefined;
	};
	for (const { literal, accesses } of records) {
		const names = literalNames(ir, literal)!;
		const accessed = new Set([...accesses].map((at) => accessedField(ir, at)));
		const last = new Map(names.map((name, at) => [name, at]));
		const values = inputs(literal);
		const fields = new Map<string, number>();
		const births = new Set<number>();
		const rejected = new Set<number>();
		for (const [at, value] of values.entries()) {
			const name = names[at]!;
			if (accessed.has(name)) rejected.add(value);
		}
		for (const [name, at] of last) {
			const value = values[at]!;
			if (rejected.has(value) || (!births.has(value) && !privateChild(value, literal)))
				continue;
			fields.set(name, value);
			births.add(value);
		}
		if (births.size === 0) continue;
		for (const holder of births)
			for (const value of inputs(holder))
				if (!births.has(value) && privateChild(value, holder)) births.add(value);
		children.set(literal, { fields, births: [...births].sort((a, b) => a - b) });
	}
	return children;
}

function findLateRecords(
	analysis: FamilyAnalysis,
	revisits: OptionalRevisits,
): Array<LateRecord> {
	const { ir } = analysis;
	const found: Array<LateRecord> = [];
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
	const asked = payer();
	const followed = payer();
	const literals: Array<number> = [];
	for (let index = first; index < ir.length; index++)
		if (isLiteral(ir.op[index]!)) literals.push(index);
	// The looks may run out, so those that a loop makes again and again go first.
	if (literals.length > 1) {
		const { repeats, blockOf } = analysis;
		const repeated = (literal: number) => repeats[blockOf[literal]!]!;
		literals.sort((one, other) => repeated(other) - repeated(one) || one - other);
	}
	for (const literal of literals) {
		const isArray = ir.op[literal] === Op.Array;
		if (isArray && ir.c[literal]! > MAX_ELEMENTS) continue;
		const properties = literalNames(ir, literal);
		if (properties === undefined) continue;
		const names = [...new Set(properties)];
		const uses = usesOf(analysis, literal, new Set(names));
		if (uses === undefined || !isWorthwhile(analysis, literal, uses.needing, asked))
			continue;
		const made = followObject(analysis, literal, uses.needing, followed);
		if (made !== undefined) found.push({ literal, isArray, names, ...uses, made });
	}
	return found.sort((one, other) => one.literal - other.literal);
}

/**
 * What a family does with a literal, or undefined when it needs the object in the block that
 * makes it, as most do, or where nothing else can make it.
 */
function usesOf(
	analysis: FamilyAnalysis,
	literal: number,
	names: ReadonlySet<string>,
): Pick<LateRecord, "accesses" | "needs" | "needing"> | undefined {
	const { fates, blockOf } = analysis;
	const accesses = new Set<number>();
	const needs = new Map<number, ReadonlyArray<OperandSlot>>();
	const needing = new Set<number>();
	const sites = new Map<number, { slots: Array<OperandSlot>; onlyFields: boolean }>();
	for (const { site, name, flags, slot } of fates.of(literal)) {
		if ((flags & Fate.nullish) !== 0) continue;
		let use = sites.get(site);
		if (use === undefined) sites.set(site, (use = { slots: [], onlyFields: true }));
		use.slots.push(slot);
		use.onlyFields &&=
			name !== undefined && (flags & Fate.helper) === 0 && names.has(name);
	}
	for (const [site, { slots, onlyFields }] of sites) {
		if (onlyFields) {
			accesses.add(site);
			continue;
		}
		const block = blockOf[site]!;
		if (block === blockOf[literal] || !canMakeBefore(analysis, site, block))
			return undefined;
		needs.set(site, slots);
		needing.add(block);
	}
	return needs.size === 0 ? undefined : { accesses, needs, needing };
}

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
 * asks has paid for the same question before.
 */
export function lateUse(
	analysis: FamilyAnalysis,
	value: number,
	revisits: OptionalRevisits | undefined,
	takes: (call: number) => boolean,
): LateUse | undefined {
	const { ir, fates, blockOf } = analysis;
	const names = new Set<string>();
	const calls = new Set<number>();
	const needing = new Set<number>();
	for (const { site, flags, name } of fates.of(value)) {
		if ((flags & Fate.transfer) !== 0) return undefined;
		if (name !== undefined && (flags & (Fate.write | Fate.helper)) === 0) names.add(name);
		else if ((flags & Fate.nullish) !== 0) continue;
		else if (ir.op[site] === Op.Call && (calls.has(site) || takes(site))) calls.add(site);
		else if (
			writesProperty(ir.op[site]!) ||
			blockOf[site] === blockOf[value] ||
			!canMakeBefore(analysis, site, blockOf[site]!)
		)
			return undefined;
		else needing.add(blockOf[site]!);
	}
	if (needing.size === 0 || calls.size + names.size === 0) return undefined;
	// Its own block is where most of the uses above are.
	const pay = (block: number) =>
		block === blockOf[value] || revisits === undefined || revisits.spend();
	if (!isWorthwhile(analysis, value, needing, pay)) return undefined;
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

/** Whether some path returns, or makes the literal again, without a need for the object. */
function isWorthwhile(
	{ ir, blockOf }: FamilyAnalysis,
	literal: number,
	needing: LateRecord["needing"],
	pay: (block: number) => boolean,
): boolean {
	const home = blockOf[literal]!;
	const reached = new Set([home]);
	for (const block of reached) {
		if (!pay(block)) return false;
		if (ir.op[ir.blockStart[block + 1]! - 1] === Op.Return) return true;
		// A path through a handler has thrown, which costs more than an object.
		for (const next of successors(ir, block).slice(0, isChecked(ir, block) ? 1 : 2)) {
			if (next === home) return true;
			if (!needing.has(next)) reached.add(next);
		}
	}
	return false;
}

/** Whether the object is there at the start of each block, or undefined for too much work. */
function followObject(
	{ ir, blockOf, dominators }: FamilyAnalysis,
	literal: number,
	needing: LateRecord["needing"],
	pay: (block: number) => boolean,
): LateRecord["made"] | undefined {
	const home = blockOf[literal]!;
	const made = new Map<number, number>([[home, Made.no]]);
	const work = [home];
	for (const block of work) {
		if (!pay(block)) return undefined;
		const before = made.get(block)!;
		for (const [slot, next] of successors(ir, block).entries()) {
			// The literal is a new one each time, and nothing uses it past what it dominates.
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

/** Turns literals into records of which only fields are used, and adds their objects. */
class LateObjects {
	readonly #analysis: FamilyAnalysis;
	readonly #graph: Graph;
	readonly #late: ReadonlyArray<LateRecord>;
	readonly #children: ReadonlyMap<number, LateChildren>;
	/** The name of the field that holds the object. */
	readonly #object: number;
	/** The records that have such a field, since a use has to know whether it is there. */
	readonly #asked = new Set<LateRecord>();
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
		late: ReadonlyArray<LateRecord>,
		records: Set<ReadonlyArray<LiteralProperty>>,
		revisits: OptionalRevisits,
	) {
		const { ir, blockOf } = analysis;
		const graph = toGraph(ir);
		this.#analysis = analysis;
		this.#graph = graph;
		this.#late = late;
		this.#children = childrenOf(analysis, late, revisits);
		const needing = late.flatMap(({ needs }) => [...needs.keys()]);
		this.#needing = new Set(needing.sort((x, y) => x - y).map((user) => blockOf[user]!));
		const taken = late.flatMap(({ names }) => names);
		let name = "object";
		while (taken.includes(name)) name += "'";
		this.#object = graph.names.push(name) - 1;
		for (const [at, known] of graph.names.entries())
			if (!this.#names.has(known)) this.#names.set(known, at);
		// One for all records, or a join would take them for different values.
		const none = this.#operation(Op.Undefined, 0);
		graph.blocks[0]!.unshift(none);
		for (const record of late) {
			const { literal, needs, accesses } = record;
			const needing = new Set<number>();
			for (const user of [...needs.keys(), ...accesses].sort((x, y) => x - y)) {
				const block = blockOf[user]!;
				if (record.made.get(block) !== Made.no || needing.has(block))
					this.#asked.add(record);
				if (needs.has(user)) needing.add(block);
				const known = this.#usedBy.get(user);
				if (known === undefined) this.#usedBy.set(user, [record]);
				else known.push(record);
			}
			const first = ir.b[literal]!;
			const values = [...ir.operands.subarray(first, first + ir.c[literal]!)];
			const children = this.#children.get(literal);
			if (children !== undefined) {
				const nested = new Set(children.fields.values());
				for (const [at, value] of values.entries())
					if (nested.has(value)) values[at] = none;
			}
			const properties: Array<LiteralProperty> = record.isArray
				? record.names.map((name) => ({ kind: "data", name }))
				: [...ir.literals[ir.a[literal]!]!];
			if (this.#asked.has(record)) {
				properties.push({ kind: "data", name });
				values.push(none);
			}
			records.add(properties);
			graph.op[literal] = Op.Object;
			graph.a[literal] = graph.literals.push(properties) - 1;
			graph.b[literal] = graph.operands.length;
			graph.c[literal] = values.length;
			graph.operands.push(...values);
		}
	}

	edit(): FamilyIr {
		const { blockOf } = this.#analysis;
		const accesses = this.#late.flatMap((record) => [...record.accesses]);
		// Those with a need come first, so that others can read ahead at their ends.
		const blocks = new Set([
			...this.#needing,
			...accesses.map((access) => blockOf[access]!),
		]);
		for (const block of blocks) this.#splitBlock(block);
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

	/** Makes the child objects once, then publishes them through the holder. */
	#make(
		block: number,
		{ literal, isArray, names }: LateRecord,
		position: number,
		handler: number | undefined,
	): { readonly object: number; readonly block: number } {
		const graph = this.#graph;
		const children = this.#children.get(literal);
		const made = children === undefined ? undefined : new Map<number, number>();
		if (children !== undefined) {
			const { ir } = this.#analysis;
			for (const birth of children.births) {
				const start = ir.b[birth]!;
				const count = ir.c[birth]!;
				const copy = this.#operation(
					ir.op[birth]!,
					position,
					ir.a[birth],
					graph.operands.length,
					count,
				);
				for (const value of ir.operands.subarray(start, start + count))
					graph.operands.push(made!.get(value) ?? value);
				graph.blocks[block]!.push(copy);
				made!.set(birth, copy);
				block = this.#check(block, handler, position);
			}
		}
		const values = names.map((name) => {
			const child = children?.fields.get(name);
			return child === undefined
				? this.#read(block, literal, this.#nameOf(name), position)
				: made!.get(child)!;
		});
		const object = this.#operation(Op.Object, position);
		makeRecord(graph, object, isArray ? { names, iterated: true } : { names }, values);
		graph.blocks[block]!.push(object);
		return { object, block: this.#check(block, handler, position) };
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
	#test(block: number, { literal }: LateRecord, position: number) {
		const object = this.#read(block, literal, this.#object, position);
		const isMissing = this.#operation(Op.IsNullish, position, object);
		const without = this.#newBlock();
		const having = this.#newBlock();
		this.#graph.blocks[block]!.push(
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

	/** Adds the accesses of `run` to a block. Gives the values of its reads. */
	#copyRun(
		run: ReadonlyArray<number>,
		block: number,
		target: number,
		isRecord: boolean,
	): ReadonlyArray<number> {
		const { op, b, c, position, blocks } = this.#graph;
		const copies = new Map<number, number>();
		const values: Array<number> = [];
		for (const at of run) {
			const stored = copies.get(c[at]!) ?? c[at]!;
			const copy = this.#operation(op[at]!, position[at]!, target, b[at], stored);
			copies.set(at, copy);
			blocks[block]!.push(copy);
			if (isRecord) this.#useName(copy, at);
			if (!writesProperty(op[at]!)) values.push(copy);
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
					object = this.#read(block, record.literal, this.#object, position);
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
					if (this.#asked.has(record))
						graph.blocks[block]!.push(
							this.#operation(
								Op.SetNamed,
								position,
								record.literal,
								this.#object,
								object,
							),
						);
				}
				made.set(record, Made.yes);
				this.#replace(index, slots, object);
			}
			if (accessed === undefined || madeOf(accessed) !== Made.maybe) {
				if (accessed !== undefined && madeOf(accessed) === Made.yes)
					graph.a[index] = this.#read(block, accessed.literal, this.#object, position);
				else if (accessed !== undefined) this.#useName(index);
				graph.blocks[block]!.push(index);
				continue;
			}
			const run = [index];
			for (;;) {
				const following = this.#usedBy.get(pending[next]!);
				if (following?.length !== 1 || following[0] !== accessed) break;
				if (accessed.needs.has(pending[next]!)) break;
				run.push(pending[next++]!);
			}
			const reads = run.filter((at) => !writesProperty(graph.op[at]!));
			if (block !== first || !this.#readAhead(accessed, first, run, phis)) {
				const test = this.#test(block, accessed, position);
				const fields = this.#copyRun(run, test.without, accessed.literal, true);
				const values = this.#copyRun(run, test.having, test.object, false);
				const having = this.#check(test.having, handler, position);
				block = this.#newBlock();
				graph.blocks[block]!.push(...reads);
				this.#jump(test.without, block, position, fields);
				this.#jump(having, block, position, values);
			}
			// Each read becomes the phi of its copies, so that its users read that.
			for (const at of reads) {
				graph.op[at] = Op.Phi;
				graph.a[at] = graph.b[at] = graph.c[at] = 0;
			}
			// The operation that could throw is in another block now.
			if (handler !== undefined) {
				graph.op[end] = Op.Jump;
				graph.a[end] = graph.b[end]!;
				graph.b[end] = graph.operands.length;
				graph.c[end] = 0;
			}
		}
		this.#ends.set(first, block);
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
	 * Moves the accesses that a block starts with to the edges into it when each of those knows
	 * whether the object is there, so that no code has to ask. Returns whether it did. `phis`
	 * are those the block is known to start with.
	 */
	#readAhead(
		record: LateRecord,
		block: number,
		run: ReadonlyArray<number>,
		phis: Set<number>,
	): boolean {
		const graph = this.#graph;
		const { ir, predecessors } = this.#analysis;
		const { predecessorStart, predecessors: from } = predecessors;
		const body = graph.blocks[block]!;
		while (phis.size < body.length) {
			const next = body[phis.size]!;
			if (graph.op[next] !== Op.Phi) return false;
			phis.add(next);
		}
		const madeAfter = (edge: number) =>
			record.needing.has(edge) ? Made.yes : record.made.get(edge)!;
		const isDue = (edge: number) => this.#needing.has(edge) && !this.#ends.has(edge);
		if (
			isChecked(ir, block) ||
			run.some((at) => writesProperty(graph.op[at]!) && phis.has(graph.c[at]!)) ||
			from
				.subarray(predecessorStart[block], predecessorStart[block + 1])
				.some((edge) => isDue(edge) || madeAfter(edge) === Made.maybe)
		)
			return false;
		const position = graph.position[run[0]!]!;
		for (const [edge, last] of this.#entriesOf(block)) {
			const jump = graph.blocks[last]!.pop()!;
			const isRecord = madeAfter(edge) === Made.no;
			const object = isRecord
				? record.literal
				: this.#read(last, record.literal, this.#object, position);
			this.#passMore(jump, this.#copyRun(run, last, object, isRecord));
			graph.blocks[last]!.push(jump);
		}
		body.push(...run.filter((at) => !writesProperty(graph.op[at]!)));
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
