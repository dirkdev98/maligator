import { HELPERS } from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import { STRING_BUILTINS } from "./builtins.ts";
import { dominates } from "./dominators.ts";
import { firstBlock, homeFinder, MIN_ACCESSES } from "./homes.ts";
import { isConstant, Op, takesCell, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { STRING_METHODS } from "./likely-strings.ts";
import { RUNTIME, runtime } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { Type } from "./value-types.ts";
import { dataViewMethod } from "./views.ts";

/** What a block has before anything else. */
export const STARTS_BLOCK: ReadonlySet<number> = new Set([
	Op.Phi,
	Op.Exception,
	Op.Param,
]);

/**
 * The operations that call a method of a RegExp, by the helper that reads the method as well.
 * It asks whether the receiver is a plain RegExp, which also tells what that read would find.
 */
export const REGEXP_CALLS: ReadonlyMap<number, string> = new Map([
	[runtime("regexpExecCall"), HELPERS.regexpExec],
	[runtime("regexpTestCall"), HELPERS.regexpTest],
]);

/** What stays right behind the operation that it reads. */
export const FOLLOWS: ReadonlySet<number> = new Set([
	Op.GuessNumber,
	Op.IsEmpty,
	Op.Element,
]);

/** The accesses on `this`, whose reads are all of one value, go by this instead of one. */
const RECEIVER = -1;

/** The accesses that a value needs for a `Cell` in a function that has none on `this`. */
const LEAST_WITHOUT_RECEIVER = 4;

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
export function mayKnowMethod(ir: FamilyIr, read: number): boolean {
	const name = ir.names[ir.b[read]!]!;
	return (
		name === "push" ||
		name === "pop" ||
		dataViewMethod(name) !== undefined ||
		STRING_BUILTINS.has(name) ||
		regexpCallBehind(ir, read) >= 0
	);
}

/**
 * The operation that calls the method of a RegExp that `read` gets, or -1 where something
 * between the two could tell whether the call does that read as well. A RegExp is rarely its
 * own `this`, but other classes have methods by these names.
 */
export function regexpCallBehind(ir: FamilyIr, read: number): number {
	const receiver = ir.a[read]!;
	const name = ir.names[ir.b[read]!]!;
	if ((name !== "exec" && name !== "test") || ir.op[receiver] === Op.This) return -1;
	let call = read + 1;
	while (call < ir.length && (ir.op[call] === Op.String || isConstant(ir.op[call]!)))
		call++;
	const start = ir.b[call]!;
	return ir.op[call] === Op.Runtime &&
		REGEXP_CALLS.has(ir.a[call]!) &&
		ir.operands[start] === read &&
		ir.operands[start + 1] === receiver
		? call
		: -1;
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
	// the compiler. The accesses on `this` pay that, and the ones on other values come along.
	// Without any on `this`, a value has to have several of its own.
	// A resumption has the receiver of the call again, but none of what the call computed.
	if (ir.op[0] === Op.Resuming) return ir;
	const served = new Map<number, Array<number>>();
	for (let index = 0; index < ir.length; index++) {
		if (!takesCell(ir, index)) continue;
		const value = ir.a[index]!;
		if (
			ir.op[index] === Op.GetNamed &&
			(mayKnowMethod(ir, index) ||
				// A string has no shape to start at.
				(ir.op[value] !== Op.This && STRING_METHODS.has(ir.names[ir.b[index]!]!)))
		)
			continue;
		// One with a proof needs no look of its own.
		if (ir.op[value] === Op.Layout) continue;
		const key = ir.op[value] === Op.This ? RECEIVER : value;
		const known = served.get(key);
		if (known === undefined) served.set(key, [index]);
		else known.push(index);
	}
	const least = served.has(RECEIVER) ? 1 : LEAST_WITHOUT_RECEIVER;
	for (const [key, accesses] of served)
		if (
			accesses.length < least ||
			(accesses.length < MIN_ACCESSES && ir.blocks === 1) ||
			(key !== RECEIVER && !mayOpen(ir, key))
		)
			served.delete(key);
	if (served.size === 0) return ir;

	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { blockOf, dominators } = analysis;
	const homeOf = homeFinder(ir, analysis);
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
	const found: Array<{ key: number; before: number; inside: Array<number> }> = [];
	for (const [key, accesses] of served) {
		const from = key === RECEIVER ? 0 : firstBlock(ir, analysis, key);
		const home = homeOf(accesses, from, (access) => key === RECEIVER || !follows(access));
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
	if (found.length === 0) {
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
