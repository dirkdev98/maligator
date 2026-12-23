import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { MOVE_BYTES, operationBytes } from "./code-size.ts";
import { forEachPhi, onlyRefusesNullish } from "./demand.ts";
import { dominates, immediateDominators } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import { EntryContradiction } from "./entries.ts";
import { compact, isTerminator, Op, toGraph } from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";

/** Per operation that makes a record: the names of its fields. */
type Makers = Map<number, ReadonlyArray<string>>;

/**
 * Leaves out the calls whose record cannot be taken apart: one that meets another value
 * at a phi, and one that returns several fields where a handler may read what its block
 * held when the call threw, since only the call may be the last operation there.
 */
export function separableCalls(ir: FamilyIr, calls: Makers): Makers {
	let checked = false;
	for (let index = ir.length - 1; index >= 0; index--)
		if (isTerminator(ir.op[index]!)) checked = ir.op[index] === Op.Check;
		else if (checked && (calls.get(index)?.length ?? 1) > 1) calls.delete(index);
	if (calls.size === 0 || !ir.op.includes(Op.Phi)) return calls;
	const inputs = new Map<number, Array<number>>();
	const takers = new Map<number, Array<number>>();
	const add = (lists: Map<number, Array<number>>, key: number, value: number) => {
		const known = lists.get(key);
		if (known === undefined) lists.set(key, [value]);
		else known.push(value);
	};
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Jump)
			forEachPhi(ir, index, (phi, input) => {
				add(inputs, phi, input);
				add(takers, input, phi);
			});
	const joined = new Set<number>();
	for (const call of calls.keys())
		for (const phi of takers.get(call) ?? []) joined.add(phi);
	for (const phi of joined) for (const next of takers.get(phi) ?? []) joined.add(next);
	const whole = new Set<number>();
	for (const phi of joined)
		if (!inputs.get(phi)!.every((input) => calls.has(input) || joined.has(input)))
			whole.add(phi);
	for (const value of whole) {
		calls.delete(value);
		for (const input of inputs.get(value) ?? []) whole.add(input);
		for (const phi of takers.get(value) ?? []) whole.add(phi);
	}
	return calls;
}

/**
 * Keeps the fields of object literals in SSA when only the reads and writes of those
 * fields can observe the object, so that nothing makes it. A literal with an accessor or a
 * prototype runs other code, and so may a name it does not define itself, which its
 * prototype can answer.
 */
export function takeLiteralsApart(
	analysis: FamilyAnalysis,
	{ revisits }: { readonly revisits: OptionalRevisits },
): FamilyIr {
	const { ir } = analysis;
	const literals: Array<number> = [];
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Object) literals.push(index);
	if (literals.length === 0) return ir;
	const fields = new RecordFields(analysis, revisits);
	for (const literal of literals) fields.add(literal);
	return fields.follow() ? fields.rewrite() : ir;
}

/**
 * Replaces the results of `calls` by the values of their fields. A call names the fields
 * its entry returns: it gives the first as its value and leaves the others in the argument
 * vector of the caller, which `Element` reads right after the call. With `returned`, the
 * family is such an entry, whose every return hands on a literal. The caller has shown
 * that nothing else observes these records, and the callee returns nothing else, so no
 * limit may keep one of them whole: both paid for their phis before the entry was chosen,
 * and neither writes to them. One that can't be taken apart contradicts its entry: that of
 * the callee, or `symbol` for one the family returns.
 */
export function takeApart(
	analysis: FamilyAnalysis,
	symbol: string,
	calls: ReadonlyMap<number, ReadonlyArray<string>>,
	returned?: ReadonlyArray<string>,
): FamilyIr {
	const { ir } = analysis;
	const fields = new RecordFields(analysis, undefined, { calls, returned });
	const makers = [...calls.keys()];
	if (returned !== undefined)
		for (const value of returnedValues(ir))
			if (ir.op[value] === Op.Object) makers.push(value);
	for (const maker of makers) {
		if (fields.add(maker)) continue;
		const callee = calls.has(maker) ? ir.callees[ir.a[maker]!] : undefined;
		throw new EntryContradiction(
			callee?.kind === "symbol" ? callee.symbol : symbol,
			`${ir.name}: v${maker} is no record of which only fields are used`,
		);
	}
	fields.follow();
	return fields.rewrite();
}

/** Records that phis join, which are taken apart together or not at all. */
interface Group {
	readonly records: Array<PrivateRecord>;
	/** The reads and writes of fields, each with the record it names. */
	readonly accesses: Array<Access>;
	written: boolean;
	/** The last block that asks for a value of a field. */
	last: number;
	/** Whether the records keep their objects. */
	whole: boolean;
}

/** A value that is a private record: what makes one, or a phi of several. */
interface PrivateRecord {
	readonly value: number;
	readonly home: number;
	readonly group: Group;
	readonly fields: Map<string, Field>;
	/** The blocks after its own that use it, and the blocks of the phis that take it. */
	readonly usedIn: Set<number>;
	readonly takenIn: Set<number>;
	/** The last block that hands it to a phi. */
	lastTaken: number;
	/** Whether one jump hands it to two phis. */
	doubled: boolean;
}

interface Access {
	readonly index: number;
	readonly record: PrivateRecord;
	readonly name: string;
}

/**
 * A field of a record, with its definitions: the blocks that give it a value, in the order
 * of the walk, and the value each leaves. The block of the record comes first and
 * dominates every use, so the last definition that dominates a block holds there.
 */
interface Field {
	readonly record: PrivateRecord;
	readonly blocks: Array<number>;
	readonly values: Array<number>;
	lastRead: number;
	/** The last block with several predecessors that asked what they bring. */
	joinedIn: number;
	/** The last definition found behind others, in which block, and of how many. */
	found:
		| { readonly at: number; readonly block: number; readonly count: number }
		| undefined;
}

interface FieldPhi {
	readonly phi: number;
	readonly field: Field;
	readonly block: number;
	/** One per predecessor edge, filled in when the walk leaves the predecessor. */
	readonly inputs: Array<number>;
}

/** What an edge brings to a phi. */
interface Input {
	readonly phi: FieldPhi;
	readonly edge: number;
	readonly field: Field;
}

/** An operation the rewritten family gets. */
interface NewOperation {
	readonly op: number;
	readonly position: number;
	readonly a: number;
	readonly b: number;
}

/**
 * Follows the fields of private records through a family. Each use of a record is looked
 * at once, to find the groups, and then one walk over the blocks in order gives every read
 * the value of the last write on its path.
 *
 * What goes beyond that is optional work, and `revisits` pays for it, one for each
 * definition of a field or block that is looked at again: the inputs of phis, a definition
 * that turns out not to hold somewhere, and the search for a second name. When none is
 * left, the groups that still need any keep their objects. So do those whose phis would
 * take more code than goes away with the object. The family changes after that, in
 * `rewrite`.
 */
class RecordFields {
	readonly #analysis: FamilyAnalysis;
	readonly #calls: ReadonlyMap<number, ReadonlyArray<string>>;
	readonly #returned: ReadonlyArray<string> | undefined;
	readonly #records = new Map<number, PrivateRecord>();
	/** What phis join records with and is no record itself. */
	readonly #others = new Set<number>();
	readonly #groups: Array<Group> = [];
	readonly #phis: Array<FieldPhi> = [];
	readonly #created: Array<NewOperation> = [];
	/** Per maker: which of its values has a name, the last one when a literal repeats it. */
	readonly #entries = new Map<number, ReadonlyMap<string, number>>();
	/** Per call: the reads of its other fields. */
	readonly #elements = new Map<number, Array<number>>();
	/** Per block: the inputs its end decides. */
	readonly #leaving = new Map<number, Array<Input>>();
	/** Every definition after a record's own, in the order of the walk. */
	readonly #definitions: Array<{ readonly field: Field; readonly block: number }> = [];
	/** Per read of a field, and per return of a record, the values it gets. */
	readonly #answers = new Map<number, ReadonlyArray<number>>();
	readonly #revisits: OptionalRevisits | undefined;
	/** Whether the revisits ran out, after which no block joins what its edges bring. */
	#closed = false;

	constructor(
		analysis: FamilyAnalysis,
		revisits: OptionalRevisits | undefined,
		split: {
			readonly calls?: ReadonlyMap<number, ReadonlyArray<string>>;
			readonly returned?: ReadonlyArray<string> | undefined;
		} = {},
	) {
		this.#analysis = analysis;
		this.#revisits = revisits;
		this.#calls = split.calls ?? new Map();
		this.#returned = split.returned;
	}

	get #dominators(): DominatorTree {
		return this.#analysis.dominators;
	}

	#spend(): boolean {
		return this.#revisits === undefined || this.#revisits.spend();
	}

	/**
	 * Adds the record that `maker` makes, with all that phis join it with. Returns whether it
	 * can be taken apart so far.
	 */
	add(maker: number): boolean {
		const known = this.#records.get(maker);
		if (known !== undefined) return !known.group.whole;
		const group: Group = {
			records: [],
			accesses: [],
			written: false,
			last: -1,
			whole: false,
		};
		this.#reach(maker, group);
		for (const record of group.records) {
			this.#collectUses(record);
			if (group.whole) return false;
		}
		if (group.accesses.length === 0 && !this.#isSplit(group)) group.whole = true;
		if (group.written && group.records.length > 1 && this.#hasSecondName(group))
			group.whole = true;
		for (const { index, record, name } of group.accesses) {
			if (group.whole) return false;
			const field = this.#fieldOf(record, name);
			if (!isNamedWrite(this.#analysis.ir.op[index]!))
				field.lastRead = Math.max(field.lastRead, this.#analysis.blockOf[index]!);
		}
		if (!group.whole) this.#groups.push(group);
		return !group.whole;
	}

	/** Whether a call or a return hands the fields of these records on without an object. */
	#isSplit({ records }: Group): boolean {
		return (
			this.#returned !== undefined || records.some(({ value }) => this.#calls.has(value))
		);
	}

	#reach(value: number, group: Group): void {
		const { ir, blockOf } = this.#analysis;
		const known = this.#records.get(value);
		if (known !== undefined) {
			if (known.group !== group) group.whole = true;
			return;
		}
		const op = ir.op[value]!;
		if (
			this.#others.has(value) ||
			(op !== Op.Phi &&
				!this.#calls.has(value) &&
				(op !== Op.Object ||
					ir.literals[ir.a[value]!]!.some(({ kind }) => kind !== "data")))
		) {
			this.#others.add(value);
			group.whole = true;
			return;
		}
		const record: PrivateRecord = {
			value,
			home: blockOf[value]!,
			group,
			fields: new Map(),
			usedIn: new Set(),
			takenIn: new Set(),
			lastTaken: -1,
			doubled: false,
		};
		this.#records.set(value, record);
		group.records.push(record);
	}

	/** Calls `visit` with what each edge into its block hands to a phi, until it returns false. */
	#forEachInput(
		phi: number,
		block: number,
		visit: (input: number, from: number, edge: number) => boolean,
	): void {
		const { ir } = this.#analysis;
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		const first = predecessorStart[block]!;
		for (let at = first; at < predecessorStart[block + 1]!; at++) {
			const from = predecessors[at]!;
			const jump = ir.blockStart[from + 1]! - 1;
			const input = ir.operands[ir.b[jump]! + phi - ir.blockStart[block]!]!;
			if (!visit(input, from, at - first)) return;
		}
	}

	#collectUses(record: PrivateRecord): void {
		const { ir, blockOf, uses } = this.#analysis;
		const { value, group } = record;
		if (ir.op[value] === Op.Phi)
			this.#forEachInput(value, record.home, (input) => {
				this.#reach(input, group);
				return !group.whole;
			});
		const end = uses.userStart[value + 1]!;
		for (let at = uses.userStart[value]!; at < end && !group.whole; at++) {
			const user = uses.users[at]!;
			const block = blockOf[user]!;
			if (block !== record.home) record.usedIn.add(block);
			group.last = Math.max(group.last, block);
			switch (ir.op[user]) {
				case Op.SetNamed:
				case Op.SetNamedSloppy:
					if (ir.c[user] === value) group.whole = true;
					group.written = true;
				// falls through
				case Op.GetNamed:
					group.accesses.push({ index: user, record, name: ir.names[ir.b[user]!]! });
					break;
				case Op.Runtime:
					if (!onlyRefusesNullish(ir, user)) group.whole = true;
					break;
				case Op.Return:
					if (this.#returned === undefined) group.whole = true;
					for (const name of this.#returned ?? [])
						group.accesses.push({ index: user, record, name });
					break;
				case Op.Jump:
					// The users of a value are in order, once per read.
					if (at > uses.userStart[value]! && uses.users[at - 1] === user) {
						record.doubled = true;
						break;
					}
					record.lastTaken = Math.max(record.lastTaken, block);
					record.takenIn.add(ir.a[user]!);
					break;
				default:
					group.whole = true;
			}
		}
		if (group.whole || record.takenIn.size === 0) return;
		const { takerStart, takers } = this.#analysis.takers;
		for (let at = takerStart[value]!; at < takerStart[value + 1]!; at++)
			this.#reach(takers[at]!, group);
	}

	/**
	 * Whether a phi takes a record while the family goes on using it under its own name. A
	 * write under either name would have to show under both.
	 */
	#hasSecondName({ records }: Group): boolean {
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		for (const { home, usedIn, takenIn, doubled } of records) {
			if (doubled) return true;
			// Nothing uses a record past a block that its own does not dominate.
			const joins = new Set(
				[...takenIn].filter(
					(block) => block !== home && dominates(this.#dominators, home, block),
				),
			);
			if (joins.size === 0) continue;
			/** The blocks that start with a use of the record still to come. */
			const live = new Set(usedIn);
			for (const block of live) {
				if (joins.has(block)) return true;
				for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
					if (!this.#spend()) return true;
					if (predecessors[at] !== home) live.add(predecessors[at]!);
				}
			}
		}
		return false;
	}

	/** A field of a record. That of a phi is a phi of what the fields of its inputs hold. */
	#fieldOf(record: PrivateRecord, name: string): Field {
		const known = record.fields.get(name);
		if (known !== undefined) return known;
		const phis = this.#phis;
		const first = phis.length;
		const define = (of: PrivateRecord): Field => {
			const isPhi = this.#analysis.ir.op[of.value] === Op.Phi;
			const value = isPhi
				? this.#create(Op.Phi, this.#analysis.ir.position[of.value]!)
				: this.#madeValue(of.value, name);
			if (value === undefined) of.group.whole = true;
			const field: Field = {
				record: of,
				blocks: [of.home],
				values: [value ?? -1],
				lastRead: -1,
				joinedIn: -1,
				found: undefined,
			};
			of.fields.set(name, field);
			if (isPhi) phis.push({ phi: value!, field, block: of.home, inputs: [] });
			return field;
		};
		const field = define(record);
		const { group } = record;
		for (let at = first; at < phis.length && !group.whole; at++) {
			const phi = phis[at]!;
			this.#forEachInput(phi.field.record.value, phi.block, (input, from, edge) => {
				if (!this.#spend()) {
					group.whole = true;
					return false;
				}
				const source = this.#records.get(input)!;
				this.#decideLeaving(from, {
					phi,
					edge,
					field: source.fields.get(name) ?? define(source),
				});
				return !group.whole;
			});
		}
		return field;
	}

	#create(op: number, position: number, a = 0, b = 0): number {
		return this.#analysis.ir.length + this.#created.push({ op, position, a, b }) - 1;
	}

	/** What the maker of a record gives a field, or undefined when it defines no such name. */
	#madeValue(maker: number, name: string): number | undefined {
		const { ir } = this.#analysis;
		// A copied body leaves the literal it returned where the call was.
		const isLiteral = ir.op[maker] === Op.Object;
		let entries = this.#entries.get(maker);
		if (entries === undefined) {
			const names = isLiteral
				? ir.literals[ir.a[maker]!]!.map((property) => property.name)
				: this.#calls.get(maker)!;
			entries = new Map(names.map((of, entry) => [of, entry]));
			this.#entries.set(maker, entries);
		}
		const entry = entries.get(name);
		if (isLiteral)
			return entry === undefined ? undefined : ir.operands[ir.b[maker]! + entry]!;
		let elements = this.#elements.get(maker);
		if (elements === undefined) {
			elements = Array.from({ length: entries.size - 1 }, (_, at) =>
				this.#create(Op.Element, ir.position[maker]!, maker, at + 1),
			);
			this.#elements.set(maker, elements);
		}
		return entry === 0 ? maker : elements[entry! - 1];
	}

	#decideLeaving(block: number, input: Input): void {
		const { group } = input.field.record;
		group.last = Math.max(group.last, block);
		const known = this.#leaving.get(block);
		if (known === undefined) this.#leaving.set(block, [input]);
		else known.push(input);
	}

	/** Walks the family once. Returns whether any record is left to take apart. */
	follow(): boolean {
		const { ir, blockOf } = this.#analysis;
		if (this.#groups.length === 0) return false;
		const writes: Array<{ readonly index: number; readonly field: Field }> = [];
		for (const { accesses } of this.#groups)
			for (const { index, record, name } of accesses)
				if (isNamedWrite(ir.op[index]!))
					writes.push({ index, field: record.fields.get(name)! });
		writes.sort((left, right) => left.index - right.index);
		const loopEnds = writes.length === 0 ? undefined : findLoopEnds(this.#analysis);
		if (writes.length > 0 && loopEnds === undefined) this.#giveUp(0);
		const parents =
			loopEnds === undefined ? undefined : immediateDominators(this.#dominators);
		const { predecessorStart } = this.#analysis.predecessors;
		let nextWrite = 0;
		for (let block = 0; block < ir.blocks; block++) {
			if (
				parents !== undefined &&
				!this.#closed &&
				predecessorStart[block + 1]! - predecessorStart[block]! > 1
			) {
				while (nextWrite < writes.length && blockOf[writes[nextWrite]!.index]! < block)
					nextWrite++;
				// A loop may bring back what it writes, and other paths what they wrote since the
				// block that all of them came through.
				const loopEnd = loopEnds!.get(block) ?? -1;
				const defined = this.#definitions.length;
				for (let at = nextWrite; at < writes.length && !this.#closed; at++) {
					const { index, field } = writes[at]!;
					if (blockOf[index]! > loopEnd) break;
					this.#join(field, block, loopEnd);
				}
				for (let at = defined - 1; at >= 0 && !this.#closed; at--) {
					const definition = this.#definitions[at]!;
					if (definition.block <= parents[block]!) break;
					this.#join(definition.field, block);
				}
			}
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				const op = ir.op[index]!;
				if (op !== Op.GetNamed && op !== Op.Return && !isNamedWrite(op)) continue;
				const record = this.#records.get(ir.a[index]!);
				if (record === undefined || record.group.whole) continue;
				if (op === Op.Return) {
					const values = this.#returned!.map((name) =>
						this.#valueIn(record.fields.get(name)!, block),
					);
					this.#answers.set(index, values);
					continue;
				}
				const field = record.fields.get(ir.names[ir.b[index]!]!)!;
				if (op === Op.GetNamed) this.#answers.set(index, [this.#valueIn(field, block)]);
				else this.#define(field, block, ir.c[index]!);
			}
			for (const { phi, edge, field } of this.#leaving.get(block) ?? [])
				if (!field.record.group.whole) phi.inputs[edge] = this.#valueIn(field, block);
		}
		if (this.#revisits !== undefined) this.#keepShorter();
		return this.#groups.some(({ whole }) => !whole);
	}

	/** Leaves out the groups whose phis take more code than their objects and accesses. */
	#keepShorter(): void {
		const { ir } = this.#analysis;
		const moves = new Map<Group, number>();
		for (const { field, inputs } of this.#phis) {
			const { group } = field.record;
			moves.set(group, (moves.get(group) ?? 0) + inputs.length);
		}
		for (const [group, count] of moves) {
			if (group.whole) continue;
			let bytes = 0;
			for (const { index } of group.accesses)
				bytes += operationBytes(ir.op[index]!, false);
			for (const { value } of group.records)
				if (ir.op[value] !== Op.Phi) bytes += operationBytes(ir.op[value]!, false);
			if (count * MOVE_BYTES > bytes) group.whole = true;
		}
	}

	/** Leaves out what still needs its writes followed in `block` or after it. */
	#giveUp(block: number): void {
		this.#closed = true;
		for (const group of this.#groups)
			if (group.written && group.last >= block) group.whole = true;
	}

	/** The value a field has at the end of what the walk has seen of `block`. */
	#valueIn(field: Field, block: number): number {
		const { found, values } = field;
		const count = values.length;
		// What held in a block holds in all it dominates until there is another definition.
		if (found?.count === count && dominates(this.#dominators, found.block, block))
			return values[found.at]!;
		let at = count - 1;
		for (; at > 0 && !this.#holds(field, at, block); at--)
			if (!this.#spend()) {
				this.#giveUp(block);
				break;
			}
		if (at < count - 1) field.found = { count, block, at };
		return values[at]!;
	}

	#holds({ blocks }: Field, definition: number, block: number): boolean {
		return dominates(this.#dominators, blocks[definition]!, block);
	}

	#define(field: Field, block: number, value: number): void {
		const { blocks, values } = field;
		if (blocks.at(-1) === block) values[values.length - 1] = value;
		else {
			blocks.push(block);
			values.push(value);
			this.#definitions.push({ field, block });
		}
	}

	/**
	 * Gives a field a definition in a block where edges may bring different values. In the
	 * header of a loop that writes the field, `loopEnd` is the last block of that loop.
	 */
	#join(field: Field, block: number, loopEnd = -1): void {
		const { record, blocks, values } = field;
		const { group, home } = record;
		const isRead = Math.max(field.lastRead, record.lastTaken) >= block;
		if (
			field.joinedIn === block ||
			group.whole ||
			!isRead ||
			home >= block ||
			!this.#holds(field, 0, block)
		) {
			if (!this.#spend()) this.#giveUp(block);
			return;
		}
		field.joinedIn = block;
		// What the loop reads before it writes, the next round reads.
		field.lastRead = Math.max(field.lastRead, loopEnd);
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		const first = predecessorStart[block]!;
		const inputs: Array<number> = [];
		const back: Array<number> = [];
		const held = new Set<number>();
		let last = blocks.length - 1;
		// Predecessors are in order, and so are definitions, so both are gone through once.
		for (let edge = predecessorStart[block + 1]! - first - 1; edge >= 0; edge--) {
			const from = predecessors[first + edge]!;
			let afford = this.#spend();
			if (from >= block) back.push(edge);
			else {
				for (; blocks[last]! > from && afford; last--)
					if (!held.has(last)) afford = this.#spend();
				let at = last;
				for (; afford && !this.#holds(field, at, from); at--) afford = this.#spend();
				inputs[edge] = values[at]!;
				held.add(at);
			}
			if (!afford) {
				this.#giveUp(block);
				return;
			}
		}
		if (loopEnd < 0 && held.size === 1) return;
		if (loopEnd < 0 && new Set(inputs).size === 1) {
			this.#define(field, block, inputs[0]!);
			return;
		}
		const value = this.#create(Op.Phi, this.#analysis.ir.position[record.value]!);
		const phi: FieldPhi = { phi: value, field, block, inputs };
		this.#phis.push(phi);
		this.#define(field, block, value);
		for (const edge of back)
			this.#decideLeaving(predecessors[first + edge]!, { phi, edge, field });
	}

	/** The family without the records that are taken apart. */
	rewrite(): FamilyIr {
		const { ir } = this.#analysis;
		const graph = toGraph(ir);
		for (const { op, position, a, b } of this.#created) {
			graph.op.push(op);
			graph.a.push(a);
			graph.b.push(b);
			graph.c.push(0);
			graph.position.push(position);
		}
		const isApart = (value: number) => this.#records.get(value)?.group.whole === false;
		const forward = new Map<number, number>();
		const find = (value: number): number => {
			let found = value;
			for (let next = forward.get(found); next !== undefined; next = forward.get(found))
				found = next;
			// Fields that were copied from record to record make a chain, so each value on it
			// leads straight to its end from now on.
			for (let at = value; at !== found;) {
				const next = forward.get(at)!;
				forward.set(at, found);
				at = next;
			}
			return found;
		};
		for (let block = 0; block < ir.blocks; block++) {
			const body: Array<number> = [];
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				const op = ir.op[index]!;
				if (op === Op.GetNamed && isApart(ir.a[index]!)) {
					forward.set(index, this.#answers.get(index)![0]!);
					continue;
				}
				if (isNamedWrite(op) && isApart(ir.a[index]!)) continue;
				if (onlyRefusesNullish(ir, index) && isApart(ir.operands[ir.b[index]!]!))
					continue;
				if (op === Op.Return && isApart(ir.a[index]!)) {
					const [value, ...others] = this.#answers.get(index)!;
					graph.a[index] = value!;
					graph.b[index] = graph.operands.length;
					graph.c[index] = others.length;
					graph.operands.push(...others);
				}
				body.push(index, ...(this.#elements.get(index) ?? []));
			}
			graph.blocks[block] = body;
		}
		this.#placePhis(graph);
		return compact(graph, find);
	}

	#placePhis(graph: Graph): void {
		const { ir } = this.#analysis;
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		const added = new Map<number, Array<number>>();
		for (const { phi, field, block, inputs } of this.#phis) {
			if (field.record.group.whole) continue;
			graph.phiInputs.set(phi, inputs);
			const others = added.get(block);
			if (others !== undefined) {
				others.push(phi);
				continue;
			}
			added.set(block, [phi]);
			const edges = graph.edges[block]!;
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
				const from = predecessors[at]!;
				const last = ir.blockStart[from + 1]! - 1;
				const second =
					ir.op[last] !== Op.Jump &&
					(ir.b[last] !== block || edges.at(-1)?.from === from);
				edges.push({ from, slot: second ? 1 : 0 });
			}
		}
		for (const [block, phis] of added) {
			const body = graph.blocks[block]!;
			const first = body.findIndex((index) => graph.op[index] !== Op.Phi);
			graph.blocks[block] = [...body.slice(0, first), ...phis, ...body.slice(first)];
		}
	}
}

/**
 * Per header of a loop: the last block that can be in it, or undefined when a loop can be
 * entered elsewhere. Blocks are in reverse postorder, so only an edge back comes from a
 * later block. A block of a loop can lie behind the loop's own last edge back, but then it
 * leaves through one to a header inside, whose loop ends behind it.
 */
function findLoopEnds(analysis: FamilyAnalysis): ReadonlyMap<number, number> | undefined {
	const { predecessorStart, predecessors } = analysis.predecessors;
	const ends = new Map<number, number>();
	/** Headers after the block that no loop found so far has inside, the nearest last. */
	const outermost: Array<number> = [];
	for (let block = analysis.ir.blocks - 1; block >= 0; block--) {
		let end = -1;
		for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
			const from = predecessors[at]!;
			if (from < block) continue;
			if (!dominates(analysis.dominators, block, from)) return undefined;
			end = Math.max(end, from);
		}
		if (end < 0) continue;
		while (outermost.length > 0 && outermost.at(-1)! <= end)
			end = Math.max(end, ends.get(outermost.pop()!)!);
		ends.set(block, end);
		outermost.push(block);
	}
	return ends;
}

function isNamedWrite(op: number): boolean {
	return op === Op.SetNamed || op === Op.SetNamedSloppy;
}

/** The values an entry returns, through phis. A literal it only reads keeps its object. */
function returnedValues(ir: FamilyIr): ReadonlySet<number> {
	const inputs = new Map<number, Array<number>>();
	const returned = new Set<number>();
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Return) returned.add(ir.a[index]!);
		else if (ir.op[index] === Op.Jump)
			forEachPhi(ir, index, (phi, input) => {
				const known = inputs.get(phi);
				if (known === undefined) inputs.set(phi, [input]);
				else known.push(input);
			});
	for (const value of returned)
		for (const input of inputs.get(value) ?? []) returned.add(input);
	return returned;
}
