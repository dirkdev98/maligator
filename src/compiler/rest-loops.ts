import { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { compact, FamilyFlag, isConstant, lacksFamilyFlag, Op, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { isLockedFunction } from "./locked-paths.ts";
import { runtime } from "./runtime-operations.ts";

const ARGUMENTS = runtime("argumentsObject");
const CONSTRUCT = runtime("construct");
const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");

// The induction variable stays exact even when the argument vector is at its maximum length.
const MAX_INDEX_OFFSET = 0xffff;

interface Offset {
	readonly value: number;
	readonly delta: number;
}

function numberAt(ir: FamilyIr, index: number): number | undefined {
	return ir.op[index] === Op.Number ? ir.constants[ir.a[index]!] : undefined;
}

function offsetOf(ir: FamilyIr, index: number): Offset {
	const op = ir.op[index];
	if (op === Op.Add || op === Op.Sub) {
		const constant = numberAt(ir, ir.b[index]!);
		if (constant !== undefined && Number.isSafeInteger(constant))
			return { value: ir.a[index]!, delta: op === Op.Sub ? -constant : constant };
	}
	return { value: index, delta: 0 };
}

function lastOf(ir: FamilyIr, block: number): number {
	return ir.blockStart[block + 1]! - 1;
}

function blockHasOnly(
	ir: FamilyIr,
	block: number,
	allowed: ReadonlyArray<number>,
): boolean {
	for (let index = ir.blockStart[block]!; index < lastOf(ir, block); index++)
		if (!isConstant(ir.op[index]!) && !allowed.includes(index)) return false;
	return true;
}

function incoming(analysis: FamilyAnalysis, block: number): Int32Array {
	const { predecessorStart, predecessors } = analysis.predecessors;
	return predecessors.subarray(predecessorStart[block], predecessorStart[block + 1]);
}

function usersOf(analysis: FamilyAnalysis, value: number): Int32Array {
	const { userStart, users } = analysis.uses;
	return users.subarray(userStart[value], userStart[value + 1]);
}

function isLength(ir: FamilyIr, value: number, args: number): boolean {
	return (
		ir.op[value] === Op.GetNamed &&
		ir.a[value] === args &&
		ir.names[ir.b[value]!] === "length"
	);
}

function isFrameArguments(ir: FamilyIr, value: number): boolean {
	if (ir.op[value] !== Op.Runtime || ir.a[value] !== ARGUMENTS || ir.c[value] !== 3)
		return false;
	const vector = ir.operands[ir.b[value]!]!;
	return ir.op[vector] === Op.Rest && ir.a[vector] === 0;
}

interface CountChoice {
	readonly branch: number;
	readonly arms: Int32Array;
	readonly merge: number;
}

/** A count for Array must stay nonnegative even when the caller supplied too few arguments. */
function clampedCount(
	analysis: FamilyAnalysis,
	count: number,
	args: number,
	start: number,
): CountChoice | undefined {
	const { ir } = analysis;
	if (ir.op[count] !== Op.Phi) return undefined;
	const merge = analysis.blockOf[count]!;
	if (ir.blockStart[merge] !== count || ir.op[count + 1] === Op.Phi) return undefined;
	const arms = incoming(analysis, merge);
	if (arms.length !== 2) return undefined;
	const from = incoming(analysis, arms[0]!);
	if (from.length !== 1) return undefined;
	const branch = lastOf(ir, from[0]!);
	if (
		ir.op[branch] !== Op.Branch ||
		!arms.includes(ir.b[branch]!) ||
		!arms.includes(ir.c[branch]!)
	)
		return undefined;
	const positive = ir.b[branch]!;
	const zero = ir.c[branch]!;
	const condition = ir.a[branch]!;
	const test = ir.op[condition]!;
	const reversed = test === Op.Lt || test === Op.Le;
	if (
		(!reversed && test !== Op.Gt && test !== Op.Ge) ||
		!isLength(ir, (reversed ? ir.b : ir.a)[condition]!, args) ||
		numberAt(ir, (reversed ? ir.a : ir.b)[condition]!) !== start
	)
		return undefined;
	const subtract = ir.operands[ir.b[lastOf(ir, positive)]!]!;
	const size = offsetOf(ir, subtract);
	if (size.delta !== -start || !isLength(ir, size.value, args)) return undefined;
	for (const arm of arms) {
		const jump = lastOf(ir, arm);
		const predecessors = incoming(analysis, arm);
		if (
			predecessors.length !== 1 ||
			predecessors[0] !== from[0] ||
			ir.op[jump] !== Op.Jump ||
			ir.a[jump] !== merge ||
			ir.c[jump] !== 1 ||
			!blockHasOnly(ir, arm, arm === positive ? [subtract, size.value] : [])
		)
			return undefined;
	}
	if (numberAt(ir, ir.operands[ir.b[lastOf(ir, zero)]!]!) !== 0) return undefined;
	return { branch, arms, merge };
}

function allocationInputs(
	ir: FamilyIr,
	allocation: number,
): readonly [number, number] | undefined {
	const first = ir.b[allocation]!;
	if (ir.op[allocation] === Op.CallValue && ir.c[allocation] === 1)
		return [ir.a[allocation]!, ir.operands[first]!];
	if (
		ir.op[allocation] === Op.Runtime &&
		ir.a[allocation] === CONSTRUCT &&
		ir.c[allocation] === 3
	)
		return [ir.operands[first]!, ir.operands[first + 2]!];
	return undefined;
}

function updateInputs(
	ir: FamilyIr,
	next: number,
	counter: number,
): ReadonlyArray<number> | undefined {
	if (ir.op[next] === Op.Runtime && ir.a[next] === NUMERIC_UPDATE && ir.c[next] === 2) {
		const at = ir.b[next]!;
		const numeric = ir.operands[at]!;
		if (
			ir.op[numeric] === Op.Runtime &&
			ir.a[numeric] === TO_NUMERIC &&
			ir.c[numeric] === 1 &&
			ir.operands[ir.b[numeric]!] === counter &&
			numberAt(ir, ir.operands[at + 1]!) === 1
		)
			return [numeric, next];
	}
	const update = offsetOf(ir, next);
	return update.value === counter && update.delta === 1 ? [next] : undefined;
}

function copyLoop(analysis: FamilyAnalysis, header: number): FamilyIr | undefined {
	const { ir } = analysis;
	const { a, b, c, op, operands, blockStart } = ir;
	const counter = blockStart[header]!;
	const branch = lastOf(ir, header);
	if (op[counter] !== Op.Phi || op[branch] !== Op.Branch) return undefined;
	const test = a[branch]!;
	const comparison = op[test]!;
	const unequal = comparison === Op.StrictNe || comparison === Op.Ne;
	if (comparison !== Op.Lt && comparison !== Op.Gt && !unequal) return undefined;
	const reversed = comparison === Op.Gt || (unequal && b[test] === counter);
	const limit = (reversed ? a : b)[test]!;
	if ((reversed ? b : a)[test] !== counter) return undefined;

	const body = b[branch]!;
	const exit = c[branch]!;
	const bodyJump = lastOf(ir, body);
	if (op[bodyJump] !== Op.Jump || c[bodyJump] !== 0 || op[blockStart[exit]!] === Op.Phi)
		return undefined;
	const update = a[bodyJump]!;
	const back = lastOf(ir, update);
	if (op[back] !== Op.Jump || a[back] !== header || c[back] !== 1) return undefined;
	const changes = updateInputs(ir, operands[b[back]!]!, counter);
	if (changes === undefined || !blockHasOnly(ir, update, changes)) return undefined;
	const predecessors = incoming(analysis, header);
	if (
		predecessors.length !== 2 ||
		!predecessors.includes(update) ||
		incoming(analysis, body).length !== 1 ||
		incoming(analysis, update).length !== 1 ||
		incoming(analysis, exit).length !== 1
	)
		return undefined;
	const entry = predecessors[0] === update ? predecessors[1]! : predecessors[0]!;
	const jump = lastOf(ir, entry);
	if (op[jump] !== Op.Jump || a[jump] !== header || c[jump] !== 1) return undefined;
	const initial = numberAt(ir, operands[b[jump]!]!);
	if (
		initial === undefined ||
		!Number.isInteger(initial) ||
		initial < 0 ||
		initial > MAX_INDEX_OFFSET
	)
		return undefined;

	const store = bodyJump - 1;
	if (op[store] !== Op.SetElement && op[store] !== Op.SetElementSloppy) return undefined;
	const allocation = a[store]!;
	const read = c[store]!;
	if (op[read] !== Op.GetElement || analysis.blockOf[allocation] !== entry)
		return undefined;
	const args = a[read]!;
	if (!isFrameArguments(ir, args)) return undefined;
	const source = offsetOf(ir, b[read]!);
	const target = offsetOf(ir, b[store]!);
	const length = offsetOf(ir, limit);
	const start = initial + source.delta;
	// These coordinates write element zero first and stop at the incoming argument count.
	// An inequality test also needs to reach its bound when the argument vector is empty.
	if (
		source.value !== counter ||
		target.value !== counter ||
		target.delta !== -initial ||
		length.delta !== -source.delta ||
		!isLength(ir, length.value, args) ||
		start < 0 ||
		start > MAX_INDEX_OFFSET ||
		(unequal && start !== 0)
	)
		return undefined;
	if (
		!blockHasOnly(ir, header, [counter, test, limit, length.value]) ||
		!blockHasOnly(ir, body, [read, store, b[store]!, b[read]!])
	)
		return undefined;

	// An own length read cannot expose arguments. Everything else could change an index,
	// delete it, or let another call change the object before the copy.
	const argumentUses = usersOf(analysis, args);
	if (argumentUses.some((user) => user !== read && !isLength(ir, user, args)))
		return undefined;
	if (
		usersOf(analysis, allocation).some(
			(user) =>
				user !== store && !dominates(analysis.dominators, exit, analysis.blockOf[user]!),
		)
	)
		return undefined;

	const discarded = new Set([header, body, update]);
	for (const block of discarded)
		for (let index = blockStart[block]!; index <= lastOf(ir, block); index++)
			if (
				usersOf(analysis, index).some((user) => !discarded.has(analysis.blockOf[user]!))
			)
				return undefined;

	let choose: CountChoice | undefined;
	let count: number | undefined;
	let ctor: number | undefined;
	if (op[allocation] !== Op.Array || c[allocation] !== 0) {
		const inputs = allocationInputs(ir, allocation);
		if (inputs === undefined) return undefined;
		[ctor, count] = inputs;
		if (
			op[ctor] !== Op.Global ||
			ir.names[a[ctor]!] !== "Array" ||
			!isLockedFunction(ir, ctor)
		)
			return undefined;
		const size = offsetOf(ir, count);
		if (
			numberAt(ir, count) !== 0 &&
			!(start === 0 && size.delta === 0 && isLength(ir, size.value, args))
		) {
			choose = clampedCount(analysis, count, args, start);
			if (
				choose === undefined ||
				usersOf(analysis, count).some((user) => user !== allocation)
			)
				return undefined;
		}
	}

	const graph = toGraph(ir);
	const removed = new Set([allocation]);
	const clear = (value: number) => {
		graph.op[value] = Op.Undefined;
		graph.a[value] = graph.b[value] = graph.c[value] = 0;
		removed.add(value);
	};
	const skip = (edge: number, target: number) => {
		graph.op[edge] = Op.Jump;
		graph.a[edge] = target;
		graph.b[edge] = graph.c[edge] = 0;
		removed.add(edge);
	};
	skip(jump, exit);
	if (choose !== undefined) {
		skip(choose.branch, choose.merge);
		discarded.add(choose.arms[0]!);
		discarded.add(choose.arms[1]!);
		clear(count!);
		const condition = a[choose.branch]!;
		if (usersOf(analysis, condition).every((user) => removed.has(user))) clear(condition);
	} else if (
		count !== undefined &&
		offsetOf(ir, count).value !== count &&
		usersOf(analysis, count).every((user) => removed.has(user))
	)
		clear(count);
	if (ctor !== undefined && usersOf(analysis, ctor).every((user) => removed.has(user)))
		clear(ctor);
	for (const user of argumentUses) {
		if (user === read || discarded.has(analysis.blockOf[user]!)) continue;
		if (
			usersOf(analysis, user).every(
				(use) => removed.has(use) || discarded.has(analysis.blockOf[use]!),
			)
		)
			clear(user);
	}
	graph.op[allocation] = Op.Rest;
	graph.a[allocation] = start;
	graph.b[allocation] = graph.c[allocation] = 0;
	return compact(graph);
}

/** Replaces an unobservable copy from the original arguments with a rest array at the same birth. */
export function copyRestArguments(ir: FamilyIr): FamilyIr {
	if (
		!ir.fixedBuiltins ||
		ir.async ||
		ir.generator ||
		ir.kind === "module" ||
		!lacksFamilyFlag(ir, FamilyFlag.handlers) ||
		lacksFamilyFlag(ir, FamilyFlag.rest) ||
		lacksFamilyFlag(ir, FamilyFlag.loop) ||
		lacksFamilyFlag(ir, FamilyFlag.elementWrites)
	)
		return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	for (let block = 1; block < ir.blocks; block++) {
		const copied = copyLoop(analysis, block);
		if (copied !== undefined) {
			analysis.finish();
			return copied;
		}
	}
	analysis.handOver();
	return ir;
}
