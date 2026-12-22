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

/**
 * The demand for `value`, through the phis it reaches, or undefined when it asks for
 * more than `MAX_FIELDS`. A destructuring pattern first requires a value that is neither
 * null nor undefined, which every object satisfies.
 */
export function demandOf(analysis: FamilyAnalysis, value: number): Demand | undefined {
	const { ir, uses } = analysis;
	const demand: Array<string> = [];
	const seen = [value];
	let joined = 0;
	for (const item of seen)
		for (let at = uses.userStart[item]!; at < uses.userStart[item + 1]!; at++) {
			const user = uses.users[at]!;
			if (item !== value) joined++;
			if (ir.op[user] === Op.Jump) joined += ir.c[user]!;
			if (joined > MAX_JOINED || demand.length > MAX_FIELDS) return undefined;
			switch (ir.op[user]) {
				case Op.GetNamed: {
					const name = ir.names[ir.b[user]!]!;
					if (!demand.includes(name)) demand.push(name);
					break;
				}
				case Op.Runtime:
					if (!onlyRefusesNullish(ir, user)) return undefined;
					break;
				case Op.Jump:
					forEachPhi(ir, user, (phi, input) => {
						if (input === item && !seen.includes(phi)) seen.push(phi);
					});
					break;
				default:
					return undefined;
			}
		}
	return demand.length > MAX_FIELDS ? undefined : demand.sort();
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
	const { inputs: phis, takers } = joinsOf(ir, calls);
	// What meets another value stays whole, and so does all it is joined with.
	const whole = new Set<number>();
	for (const [phi, inputs] of phis)
		if (!inputs.every((input) => calls.has(input) || phis.has(input))) whole.add(phi);
	for (const value of whole) {
		for (const input of phis.get(value) ?? []) whole.add(input);
		for (const phi of takers.get(value) ?? []) if (phis.has(phi)) whole.add(phi);
	}
	for (const value of whole) calls.delete(value);
	return calls;
}

/**
 * Replaces each record by the values of its fields. `calls` names what each separable
 * call returns: its entry gives the first field as its value and leaves the others in
 * the argument vector of the caller, which `Element` reads right after the call. With
 * `returned`, the family is such an entry, whose every return hands on a literal. What
 * only the object needed is left for the optimizer to remove.
 */
export function takeApart(
	ir: FamilyIr,
	calls: ReadonlyMap<number, ReadonlyArray<string>>,
	returned?: ReadonlyArray<string>,
): FamilyIr {
	const graph = toGraph(ir);
	const operation = (op: number, position: number, a = 0, b = 0) => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(0);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const makers: Makers = new Map(calls);
	if (returned !== undefined)
		for (const value of returnedValues(ir))
			if (ir.op[value] === Op.Object) makers.set(value, returned);
	const { inputs: phis, takers } = joinsOf(ir, makers);

	const fields = new Map<number, ReadonlyMap<string, number>>();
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
		fields.set(maker, values);
	}
	// A phi carries the fields that all its inputs have, which include those it is asked for.
	const carried = new Map<number, ReadonlyArray<string>>();
	const changed = [...makers.keys()];
	for (const value of changed) {
		const names = carried.get(value) ?? makers.get(value)!;
		for (const phi of takers.get(value) ?? []) {
			const before = carried.get(phi);
			const common = before?.filter((name) => names.includes(name)) ?? names;
			if (common.length === before?.length) continue;
			carried.set(phi, common);
			changed.push(phi);
		}
	}
	for (const [phi, names] of carried)
		fields.set(
			phi,
			new Map(names.map((name) => [name, operation(Op.Phi, ir.position[phi]!)])),
		);

	const forward = new Map<number, number>();
	const find = (value: number): number => {
		let found = value;
		for (let next = forward.get(found); next !== undefined; next = forward.get(found))
			found = next;
		return found;
	};
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const split: Array<number> = [];
		for (let index = start; ir.op[index] === Op.Phi; index++)
			if (phis.has(index)) split.push(...fields.get(index)!.values());
		const body: Array<number> = [];
		for (let index = start; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index]!;
			if (split.length > 0 && op !== Op.Phi) body.push(...split.splice(0));
			const record = fields.get(ir.a[index]!);
			if (op === Op.GetNamed && record !== undefined) {
				forward.set(index, record.get(ir.names[ir.b[index]!]!)!);
				continue;
			}
			if (onlyRefusesNullish(ir, index) && fields.has(ir.operands[ir.b[index]!]!))
				continue;
			if (op === Op.Return && returned !== undefined) {
				const [first, ...others] = returned.map((name) => record!.get(name)!);
				graph.a[index] = first!;
				graph.b[index] = graph.operands.length;
				graph.c[index] = others.length;
				graph.operands.push(...others);
			} else if (op === Op.Jump) {
				const values = Array.from(
					ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!),
				);
				forEachPhi(ir, index, (phi, input) => {
					if (phis.has(phi))
						for (const name of carried.get(phi)!)
							values.push(fields.get(input)!.get(name)!);
				});
				graph.b[index] = graph.operands.length;
				graph.c[index] = values.length;
				graph.operands.push(...values);
			}
			body.push(index, ...(after.get(index) ?? []));
		}
		graph.blocks[block] = body;
	}
	return compact(graph, find);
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
