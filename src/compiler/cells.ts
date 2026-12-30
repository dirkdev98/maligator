import { FamilyAnalysis } from "./analysis.ts";
import { STRING_BUILTINS } from "./builtins.ts";
import { dominates, immediateDominators } from "./dominators.ts";
import { isConstant, mayThrow, Op, takesCell, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { RUNTIME } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { Type } from "./value-types.ts";
import { dataViewMethod } from "./views.ts";

/**
 * The accesses that a `Cell` needs for each time that it runs. It takes as long as the test
 * that it saves one access, so the first pays for it, and it holds a register or a slot for
 * as long as they go on, which the rest has to pay for.
 */
const MIN_ACCESSES = 1.5;

/** What a block has before anything else. */
const STARTS_BLOCK: ReadonlySet<number> = new Set([Op.Phi, Op.Exception, Op.Param]);

/** What stays right behind the operation that it reads. */
const FOLLOWS: ReadonlySet<number> = new Set([Op.GuessNumber, Op.IsEmpty, Op.Element]);

/** The accesses on `this`, whose reads are all of one value, go by this instead of one. */
const RECEIVER = -1;

/**
 * Whether a `Cell` of a value has something to find. A rest array and an arguments object
 * may only be built where an access finds that it needs one, a global is read by name, and
 * a value that is certainly an object needs no test, so that an access to it starts at its
 * shape as it is. What makes such an object may even leave it open for the stores after it.
 */
function mayOpen(ir: FamilyIr, value: number): boolean {
	const op = ir.op[value]!;
	if (isConstant(op) || op === Op.Rest || op === Op.Global) return false;
	if (op === Op.Runtime && RUNTIME[ir.a[value]!]!.name === "argumentsObject")
		return false;
	const kinds = kindsByOperation(ir, value);
	return kinds === undefined || ((kinds & Type.object) !== 0 && kinds !== Type.object);
}

/** Whether a read is of a method that its call may know without looking at a shape. */
function mayKnowMethod(ir: FamilyIr, read: number): boolean {
	const name = ir.names[ir.b[read]!]!;
	return (
		name === "push" ||
		name === "pop" ||
		dataViewMethod(name) !== undefined ||
		STRING_BUILTINS.has(name)
	);
}

/**
 * One look at what a value is for all the named accesses of a function to it. An access asks
 * whether its object is one and where, and a value answers that the same way for as long as
 * it lives. So the function asks once, in a `Cell`, and its accesses start at the shape of
 * what that found.
 *
 * Nothing before this pass knows a `Cell`: it runs last, on what the others left, and the
 * accesses that it changes keep their name, their site and what they do.
 */
export function openReceivers(ir: FamilyIr): FamilyIr {
	// A family with a `Cell` is laid out and verified again, which is most of what one costs
	// the compiler, and the accesses on `this` pay that. The ones on other values come along.
	// A resumption has the receiver of the call again, but none of what the call computed.
	if (ir.op[0] === Op.Resuming || !ir.op.includes(Op.This)) return ir;
	const served = new Map<number, Array<number>>();
	for (let index = 0; index < ir.length; index++) {
		if (!takesCell(ir, index)) continue;
		if (ir.op[index] === Op.GetNamed && mayKnowMethod(ir, index)) continue;
		const value = ir.a[index]!;
		const key = ir.op[value] === Op.This ? RECEIVER : value;
		const known = served.get(key);
		if (known === undefined) served.set(key, [index]);
		else known.push(index);
	}
	if (!served.has(RECEIVER)) return ir;
	for (const [key, accesses] of served)
		if (
			(accesses.length < MIN_ACCESSES && ir.blocks === 1) ||
			(key !== RECEIVER && !mayOpen(ir, key))
		)
			served.delete(key);
	if (served.size === 0) return ir;

	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { blockOf, dominators } = analysis;
	const forest = analysis.loops;
	const { predecessorStart } = analysis.predecessors;
	const parents = immediateDominators(dominators);
	const depthOf = (block: number) => {
		let depth = 0;
		for (let loop = forest?.innermost[block] ?? 0; loop !== 0; depth++)
			loop = forest!.parent[loop - 1]!;
		return depth;
	};
	const endOf = (block: number) => ir.blockStart[block + 1]! - 1;
	const returns = (block: number) =>
		ir.op[endOf(block)] === Op.Return || ir.op[endOf(block)] === Op.Throw;
	/**
	 * How often a block runs for each time that the one right above it does: four times for
	 * what a loop repeats, and next to nothing for a handler. Of the sides of a branch, the one
	 * that leaves the function or the loop is the rare one, and two that go on are as likely.
	 */
	const turnsOf = (block: number) => {
		const above = parents[block]!;
		const inner = depthOf(above);
		const turns = 4 ** (depthOf(block) - inner);
		if (turns < 1 || predecessorStart[block + 1]! - predecessorStart[block]! !== 1)
			return turns;
		const end = endOf(above);
		if (ir.op[end] === Op.Check) return ir.c[end] === block ? turns / 16 : turns;
		if (ir.op[end] !== Op.Branch) return turns;
		const other = ir.b[end] === block ? ir.c[end]! : ir.b[end]!;
		const leaves = returns(block);
		if (leaves === (returns(other) || depthOf(other) < inner)) return turns / 2;
		return leaves ? turns / 4 : turns;
	};
	/** The block that a value is first in: not the one of a call that threw. */
	const firstBlock = (value: number) => {
		const block = blockOf[value]!;
		const end = ir.blockStart[block + 1]! - 1;
		return ir.op[end] === Op.Check && mayThrow(ir.op[value]!) ? ir.b[end]! : block;
	};
	/**
	 * Whether an access comes right after one to the same value, which leaves the object open
	 * for it with or without a `Cell`. Each `this` is a value of its own, so none does.
	 */
	const follows = (access: number) => {
		let before = access - 1;
		while (before >= ir.blockStart[blockOf[access]!]! && isConstant(ir.op[before]!))
			before--;
		return (
			before >= ir.blockStart[blockOf[access]!]! &&
			takesCell(ir, before) &&
			ir.a[before] === ir.a[access]
		);
	};
	// Per block under the top one that may have the `Cell` of a value: how often it runs for
	// each time that one does, and how many accesses run with it.
	const runs = new Map<number, number>();
	const reads = new Map<number, number>();
	// Those blocks, each behind the one above it.
	const under: Array<number> = [];
	const found: Array<{ key: number; before: number; inside: Array<number> }> = [];
	for (const [key, accesses] of served) {
		let top = blockOf[accesses[0]!]!;
		for (const access of accesses)
			while (!dominates(dominators, top, blockOf[access]!)) top = parents[top]!;
		// Not in what runs again without making the value again: there one `Cell` is for all
		// turns, and the accesses of all of them pay for it.
		const from = key === RECEIVER ? 0 : firstBlock(key);
		const least = depthOf(from);
		while (top !== from && depthOf(top) > least) top = parents[top]!;
		runs.clear();
		reads.clear();
		runs.set(top, 1);
		under.length = 0;
		for (const access of accesses) {
			if (key !== RECEIVER && follows(access)) continue;
			const own = blockOf[access]!;
			const known = under.length;
			for (let block = own; !runs.has(block); block = parents[block]!) {
				runs.set(block, 0);
				under.push(block);
			}
			for (let left = known, right = under.length - 1; left < right; left++, right--)
				[under[left], under[right]] = [under[right]!, under[left]!];
			for (let at = known; at < under.length; at++) {
				const block = under[at]!;
				runs.set(block, runs.get(parents[block]!)! * turnsOf(block));
			}
			reads.set(own, (reads.get(own) ?? 0) + runs.get(own)!);
		}
		for (let at = under.length - 1; at >= 0; at--) {
			const above = parents[under[at]!]!;
			reads.set(above, (reads.get(above) ?? 0) + (reads.get(under[at]!) ?? 0));
		}
		// Where it saves most: a block further down leaves out the accesses beside it, and
		// runs less often for the ones that it has.
		let home = -1;
		let saved = 0;
		for (const [block, read] of reads) {
			const own = runs.get(block)!;
			if (depthOf(block) > least) continue;
			if (read < MIN_ACCESSES * own || read - own < saved) continue;
			if (read - own === saved && home >= 0 && !dominates(dominators, block, home))
				continue;
			home = block;
			saved = read - own;
		}
		if (home < 0) continue;
		// As early as its block has the value, and not where the first access is. Whatever keeps
		// the `Cell` has the one of an earlier call until then, and for as long as the calls
		// before that access run, the collector takes that object and all it has for live.
		const made = key !== RECEIVER && home === blockOf[key];
		let before = made ? key + 1 : ir.blockStart[home]!;
		while (STARTS_BLOCK.has(ir.op[before]!) || FOLLOWS.has(ir.op[before]!)) before++;
		// A test of the value itself has its branch right behind it.
		if (made && ir.op[before] === Op.Branch) continue;
		const inside = accesses.filter((access) =>
			dominates(dominators, home, blockOf[access]!),
		);
		found.push({ key, before, inside });
	}
	if (!found.some(({ key }) => key === RECEIVER)) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const add = (op: number, a: number, position: number): number => {
		graph.a.push(a);
		graph.b.push(0);
		graph.c.push(0);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const changed: Array<number> = [];
	// A `this` that only the accesses read, which goes once every `Cell` has its place: one
	// may be the operation that another comes before.
	const unread = new Set<number>();
	for (const { key, before, inside } of found) {
		const position = ir.position[before]!;
		const cell = add(
			Op.Cell,
			key === RECEIVER ? add(Op.This, 0, position) : key,
			position,
		);
		const body = graph.blocks[blockOf[before]!]!;
		body.splice(
			body.indexOf(before),
			0,
			...(key === RECEIVER ? [graph.a[cell]!, cell] : [cell]),
		);
		for (const access of inside) {
			graph.a[access] = cell;
			changed.push(access);
		}
		if (key !== RECEIVER) continue;
		const { userStart, users } = analysis.uses;
		const isServed = new Set(inside);
		for (const access of inside) {
			const read = ir.a[access]!;
			let isRead = false;
			for (let use = userStart[read]!; use < userStart[read + 1]! && !isRead; use++) {
				const user = users[use]!;
				isRead =
					!isServed.has(user) || (ir.op[user] !== Op.GetNamed && ir.c[user] === read);
			}
			if (!isRead) unread.add(read);
		}
	}
	for (const block of new Set(Array.from(unread, (read) => blockOf[read]!)))
		graph.blocks[block] = graph.blocks[block]!.filter((index) => !unread.has(index));
	const opened = analysis.layOut(graph, undefined, changed);
	analysis.replace(opened).handOver();
	return opened;
}
