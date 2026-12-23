import type { FamilyAnalysis } from "./analysis.ts";
import { compact, isTerminator, Op, runtime, toGraph } from "./ir.ts";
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

/** The names of the fields a family reads and writes of a value that it uses in no other way. */
interface FieldUses {
	readonly reads: ReadonlySet<string>;
	readonly writes: ReadonlySet<string>;
	/** Whether a phi receives the value. */
	readonly joined: boolean;
}

/**
 * How a family uses the fields of `value`, through the phis it reaches, or undefined when
 * it does anything else with it or names more than `limit` fields. A destructuring pattern
 * first requires a value that is neither null nor undefined, which every object satisfies.
 */
function fieldUsesOf(
	{ ir, uses }: FamilyAnalysis,
	value: number,
	limit: number,
): FieldUses | undefined {
	const reads = new Set<string>();
	const writes = new Set<string>();
	const seen = new Set([value]);
	let joined = 0;
	for (const item of seen)
		for (let at = uses.userStart[item]!; at < uses.userStart[item + 1]!; at++) {
			const user = uses.users[at]!;
			if (item !== value) joined++;
			if (ir.op[user] === Op.Jump) joined += ir.c[user]!;
			if (joined > MAX_JOINED || reads.size + writes.size > limit) return undefined;
			switch (ir.op[user]) {
				case Op.GetNamed:
					reads.add(ir.names[ir.b[user]!]!);
					break;
				case Op.SetNamed:
				case Op.SetNamedSloppy:
					if (ir.c[user] === item) return undefined;
					writes.add(ir.names[ir.b[user]!]!);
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
	if (reads.size + writes.size > limit) return undefined;
	return { reads, writes, joined: seen.size > 1 };
}

/**
 * The demand for `value`, through the phis it reaches, or undefined when it asks for
 * more than `MAX_FIELDS`.
 */
export function demandOf(analysis: FamilyAnalysis, value: number): Demand | undefined {
	const uses = fieldUsesOf(analysis, value, MAX_FIELDS);
	return uses === undefined || uses.writes.size > 0 ? undefined : [...uses.reads].sort();
}

/** Calls `visit` with each phi a jump passes a value to, and that value. */
function forEachPhi(
	ir: Pick<FamilyIr, "a" | "b" | "c" | "operands" | "blockStart">,
	jump: number,
	visit: (phi: number, input: number) => void,
): void {
	const first = ir.blockStart[ir.a[jump]!]!;
	for (let entry = 0; entry < ir.c[jump]!; entry++)
		visit(first + entry, ir.operands[ir.b[jump]! + entry]!);
}

/** Per operation that makes a record: the names of its fields. */
type Makers = Map<number, ReadonlyArray<string>>;

/** The phis that records reach, with their inputs, and the phis that take each value. */
interface Joins {
	readonly inputs: ReadonlyMap<number, ReadonlyArray<number>>;
	readonly takers: ReadonlyMap<number, ReadonlyArray<number>>;
}

const NO_JOINS: Joins = { inputs: new Map(), takers: new Map() };

function joinsOf(ir: FamilyIr, makers: Makers): Joins {
	if (makers.size === 0 || !ir.op.includes(Op.Phi)) return NO_JOINS;
	const every = new Map<number, Array<number>>();
	const takers = new Map<number, Array<number>>();
	const add = (lists: Map<number, Array<number>>, key: number, value: number) => {
		const known = lists.get(key);
		if (known === undefined) lists.set(key, [value]);
		else known.push(value);
	};
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Jump)
			forEachPhi(ir, index, (phi, input) => {
				add(every, phi, input);
				add(takers, input, phi);
			});
	const inputs = new Map<number, ReadonlyArray<number>>();
	const reached = [...makers.keys()];
	for (const value of reached)
		for (const phi of takers.get(value) ?? []) {
			if (inputs.has(phi)) continue;
			inputs.set(phi, every.get(phi)!);
			reached.push(phi);
		}
	return { inputs, takers };
}

/** Adds to `values` every record that one of them is joined with, at any distance. */
function addJoined({ inputs, takers }: Joins, values: Set<number>): void {
	for (const value of values) {
		for (const input of inputs.get(value) ?? []) values.add(input);
		for (const phi of takers.get(value) ?? []) if (inputs.has(phi)) values.add(phi);
	}
}

/**
 * Leaves out the makers whose record meets another value at a phi, and those of the
 * records in `whole`. What such a record is joined with stays whole too.
 */
function keepSeparable(makers: Makers, joins: Joins, whole = new Set<number>()): Makers {
	for (const [phi, inputs] of joins.inputs)
		if (!inputs.every((input) => makers.has(input) || joins.inputs.has(input)))
			whole.add(phi);
	addJoined(joins, whole);
	for (const value of whole) makers.delete(value);
	return makers;
}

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
	return keepSeparable(calls, joinsOf(ir, calls));
}

/**
 * How many blocks the fields of private records may be followed through, per operation of
 * the family. Each field can need a phi in every block, and records past this keep their
 * objects.
 */
const BLOCKS_PER_OPERATION = 2;

/**
 * The object literals that only the reads and writes of their own fields can observe. A
 * literal with an accessor or a prototype runs other code, and so may a name it does not
 * define itself, which its prototype can answer.
 */
export function privateRecords(analysis: FamilyAnalysis): Makers {
	const { ir } = analysis;
	const records: Makers = new Map();
	const written = new Set<number>();
	let room = BLOCKS_PER_OPERATION * ir.length;
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Object) continue;
		const literal = ir.literals[ir.a[index]!]!;
		if (literal.some(({ kind }) => kind !== "data")) continue;
		const uses = fieldUsesOf(analysis, index, Infinity);
		if (uses === undefined) continue;
		const names = new Set(literal.map(({ name }) => name));
		const used = new Set([...uses.reads, ...uses.writes]);
		if (used.size === 0 || ![...used].every((name) => names.has(name))) continue;
		if (uses.joined || uses.writes.size > 0) {
			const followed = ir.blocks * used.size;
			if (followed > room) continue;
			room -= followed;
		}
		if (uses.writes.size > 0) written.add(index);
		records.set(index, [...names]);
	}
	if (records.size === 0) return records;
	const joins = joinsOf(ir, records);
	return keepSeparable(records, joins, aliased(analysis, joins, written));
}

/**
 * The written records that a phi takes while the family goes on using them under their own
 * name. A write under either name would have to show under both.
 */
function aliased(
	analysis: FamilyAnalysis,
	joins: Joins,
	written: Set<number>,
): Set<number> {
	const shared = new Set<number>();
	if (joins.inputs.size === 0) return shared;
	const { ir, blockOf, uses } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;
	addJoined(joins, written);
	for (const record of written) {
		const takers = joins.takers.get(record);
		if (takers === undefined) continue;
		/** The blocks that start with a use of the record still to come. */
		const live = new Set<number>();
		const jumps = new Set<number>();
		for (let at = uses.userStart[record]!; at < uses.userStart[record + 1]!; at++) {
			const user = uses.users[at]!;
			if (jumps.has(user)) shared.add(record);
			if (ir.op[user] === Op.Jump) jumps.add(user);
			if (blockOf[user] !== blockOf[record]) live.add(blockOf[user]!);
		}
		for (const block of live)
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++)
				if (predecessors[at] !== blockOf[record]) live.add(predecessors[at]!);
		if (takers.some((phi) => phi !== record && live.has(blockOf[phi]!)))
			shared.add(record);
	}
	return shared;
}

/** A phi for the value of a field where paths meet, or for that of a record that is one. */
interface FieldPhi {
	readonly phi: number;
	readonly record: number;
	readonly name: string;
	readonly block: number;
}

/** Values by record, field and block. */
type FieldValues = Map<number, Map<string, Map<number, number>>>;

function valuesOf(table: FieldValues, record: number, name: string): Map<number, number> {
	const fields = table.get(record) ?? new Map<string, Map<number, number>>();
	const values = fields.get(name) ?? new Map<number, number>();
	table.set(record, fields);
	fields.set(name, values);
	return values;
}

/**
 * Replaces each record by the values of its fields, which reads take from the last write
 * on every path. `records` names what each maker defines. A separable call gives the first
 * field as its value and leaves the others in the argument vector of the caller, which
 * `Element` reads right after the call. With `returned`, the family is such an entry,
 * whose every return hands on a literal. What only the object needed is left for the
 * optimizer to remove.
 */
export function takeApart(
	analysis: FamilyAnalysis,
	records: ReadonlyMap<number, ReadonlyArray<string>>,
	returned?: ReadonlyArray<string>,
): FamilyIr {
	const { ir, blockOf } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const graph = toGraph(ir);
	const operation = (op: number, position: number, a = 0, b = 0) => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(0);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const makers: Makers = new Map(records);
	if (returned !== undefined)
		for (const value of returnedValues(ir))
			if (ir.op[value] === Op.Object) makers.set(value, returned);
	const joined = joinsOf(ir, makers).inputs;
	const isRecord = (value: number) => makers.has(value) || joined.has(value);

	const made = new Map<number, ReadonlyMap<string, number>>();
	const after = new Map<number, Array<number>>();
	for (const [maker, names] of makers) {
		const values = new Map<string, number>();
		if (ir.op[maker] === Op.Object)
			ir.literals[ir.a[maker]!]!.forEach(({ name }, entry) =>
				values.set(name, ir.operands[ir.b[maker]! + entry]!),
			);
		else {
			const elements: Array<number> = [];
			names.forEach((name, entry) => {
				if (entry === 0) values.set(name, maker);
				else {
					const element = operation(Op.Element, ir.position[maker]!, maker, entry);
					elements.push(element);
					values.set(name, element);
				}
			});
			after.set(maker, elements);
		}
		made.set(maker, values);
	}

	/** What each block that writes a field leaves in it. */
	const stored: FieldValues = new Map();
	for (let index = 0; index < ir.length; index++)
		if (isNamedWrite(ir.op[index]!) && isRecord(ir.a[index]!))
			valuesOf(stored, ir.a[index]!, ir.names[ir.b[index]!]!).set(
				blockOf[index]!,
				ir.c[index]!,
			);
	const starting: FieldValues = new Map();
	const phis: Array<FieldPhi> = [];
	const valueAtStart = (record: number, name: string, block: number): number => {
		const home = blockOf[record]!;
		const writes = stored.get(record)?.get(name);
		const known = valuesOf(starting, record, name);
		const passed: Array<number> = [];
		// A field that nothing writes keeps the value its record started with.
		let at = writes === undefined ? home : block;
		let value = known.get(at);
		while (value === undefined) {
			passed.push(at);
			const first = predecessorStart[at]!;
			if (at === home && made.has(record)) value = made.get(record)!.get(name)!;
			else if (at === home || predecessorStart[at + 1]! - first > 1) {
				value = operation(Op.Phi, ir.position[record]!);
				phis.push({ phi: value, record, name, block: at });
			} else {
				at = predecessors[first]!;
				value = writes!.get(at) ?? known.get(at);
			}
		}
		for (const block of passed) known.set(block, value);
		return value;
	};

	const forward = new Map<number, number>();
	const find = (value: number): number => {
		let found = value;
		for (let next = forward.get(found); next !== undefined; next = forward.get(found))
			found = next;
		return found;
	};
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const body: Array<number> = [];
		/** What the block wrote so far. */
		const current: FieldValues = new Map();
		const valueOf = (record: number, name: string) =>
			current.get(record)?.get(name)?.get(block) ?? valueAtStart(record, name, block);
		for (let index = start; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index]!;
			const record = ir.a[index]!;
			if (op === Op.GetNamed && isRecord(record)) {
				forward.set(index, valueOf(record, ir.names[ir.b[index]!]!));
				continue;
			}
			if (isNamedWrite(op) && isRecord(record)) {
				valuesOf(current, record, ir.names[ir.b[index]!]!).set(block, ir.c[index]!);
				continue;
			}
			if (onlyRefusesNullish(ir, index) && isRecord(ir.operands[ir.b[index]!]!)) continue;
			if (op === Op.Return && returned !== undefined) {
				const [first, ...others] = returned.map((name) => valueOf(record, name));
				graph.a[index] = first!;
				graph.b[index] = graph.operands.length;
				graph.c[index] = others.length;
				graph.operands.push(...others);
			}
			body.push(index, ...(after.get(index) ?? []));
		}
		graph.blocks[block] = body;
	}

	const added = new Map<number, Array<number>>();
	for (const { phi, record, name, block } of phis) {
		const edges = graph.edges[block]!;
		const others = added.get(block);
		if (others === undefined) {
			added.set(block, [phi]);
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
				const from = predecessors[at]!;
				const last = ir.blockStart[from + 1]! - 1;
				const second =
					ir.op[last] !== Op.Jump &&
					(ir.b[last] !== block || edges.at(-1)?.from === from);
				edges.push({ from, slot: second ? 1 : 0 });
			}
		} else others.push(phi);
		const inputs = edges.map(({ from }) => {
			const last = ir.blockStart[from + 1]! - 1;
			const input =
				block === blockOf[record]
					? ir.operands[ir.b[last]! + record - ir.blockStart[block]!]!
					: record;
			return stored.get(input)?.get(name)?.get(from) ?? valueAtStart(input, name, from);
		});
		graph.phiInputs.set(phi, inputs);
	}
	for (const [block, created] of added) {
		const body = graph.blocks[block]!;
		const first = body.findIndex((index) => graph.op[index] !== Op.Phi);
		graph.blocks[block] = [...body.slice(0, first), ...created, ...body.slice(first)];
	}
	return compact(graph, find);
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
