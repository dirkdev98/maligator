import {
	compact,
	definesValue,
	forEachValueOperand,
	indexFamily,
	Op,
	runtime,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { inferTypes, Type } from "./types.ts";

/**
 * Operations a resume block recomputes instead of saving: they read nothing a
 * suspension changes. A resumption enters with the receiver, callee and capture
 * vector the activation was created with, so `This` and the callee read the same
 * values again; `new.target` arrives as the sent value and is saved instead.
 */
function recomputable(ir: FamilyIr, value: number): boolean {
	switch (ir.op[value]) {
		case Op.Number:
		case Op.Undefined:
		case Op.Boolean:
		case Op.Null:
		case Op.String:
		case Op.FunctionValue:
		case Op.This:
			return true;
		case Op.Invocation:
			return ir.a[value] === 1;
		default:
			return false;
	}
}

/** Types a collector never traces. */
const SCALAR = Type.number | Type.boolean | Type.undefined | Type.null;

/**
 * Lowers every `Await` of an async family to a stackless suspension. The block of
 * an `Await` ends in a `Suspend` that saves, one frame slot each, the values the
 * rest of the body reads after it, then returns the result promise. Each suspension
 * point gets a resume block that restores those slots, recomputes the constants and
 * frame reads it did not save, takes the sent value and continues where the
 * `Await`'s block did, exceptional edge included. A new entry block dispatches a
 * resumption to the resume block of the point the activation suspended at, ahead of
 * every parameter read, so no value of the call path dominates a resume block and
 * the dominance check proves that every read after a suspension sees a restored or
 * recomputed value. Reads that both paths reach join through new phis.
 *
 * Slots holding values that may be heap references come first; the suspension
 * traces the slots up to the last one that holds one.
 */
export function lowerSuspensions(ir: FamilyIr): FamilyIr {
	if (!ir.op.includes(Op.Await)) return ir;
	const family = indexFamily(ir);
	const { blockOf, userStart, users, predecessorStart, predecessors } = family;
	const types = inferTypes(ir, family, false);
	const fail = (message: string): never => {
		throw new Error(`${ir.name}: ${message}`);
	};

	const awaits: Array<number> = [];
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Await) awaits.push(index);
	let promise = -1;
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Runtime && ir.a[index] === ASYNC_START) {
			if (promise >= 0) fail("two result promises");
			promise = index;
		}
	if (promise < 0) fail("an await outside an async function");

	// The blocks whose live-in values a suspension saves: where each `Await`'s block
	// continues, normally and exceptionally.
	const liveIn = new Map<number, Array<number>>();
	const exits = awaits.map((at) => {
		const block = blockOf[at]!;
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Check) fail(`await v${at} outside a protected block`);
		for (let index = at + 1; index < last; index++)
			if (!isConstant(ir.op[index]!)) fail(`v${index} follows await v${at} in its block`);
		const next = ir.b[last]!;
		const handler = ir.c[last]!;
		liveIn.set(next, []);
		liveIn.set(handler, []);
		return { block, last, next, handler };
	});
	// Per value, walks back from each use to the definition, as register allocation
	// does, and records the value at every interesting block it is live into.
	const liveFor = new Int32Array(ir.blocks).fill(-1);
	const stack = new Int32Array(ir.blocks);
	for (let value = 0; value < ir.length; value++) {
		if (!definesValue(ir.op[value]!)) continue;
		const home = blockOf[value]!;
		for (let use = userStart[value]!; use < userStart[value + 1]!; use++) {
			const block = blockOf[users[use]!]!;
			if (block === home || liveFor[block] === value) continue;
			liveFor[block] = value;
			liveIn.get(block)?.push(value);
			let top = 0;
			stack[top++] = block;
			while (top > 0) {
				const next = stack[--top]!;
				for (let at = predecessorStart[next]!; at < predecessorStart[next + 1]!; at++) {
					const predecessor = predecessors[at]!;
					if (predecessor === home || liveFor[predecessor] === value) continue;
					liveFor[predecessor] = value;
					liveIn.get(predecessor)?.push(value);
					stack[top++] = predecessor;
				}
			}
		}
	}

	const plans = awaits.map((at, point) => {
		const exit = exits[point]!;
		const live = new Set<number>([
			...liveIn.get(exit.next)!,
			...liveIn.get(exit.handler)!,
		]);
		live.delete(at);
		const saved: Array<number> = [];
		const recomputed: Array<number> = [];
		for (const value of [...live].sort((left, right) => left - right)) {
			const op = ir.op[value]!;
			if (op === Op.Captures || op === Op.Destructure)
				fail(`v${value} is live across await v${at} but holds no value`);
			if (recomputable(ir, value) || isConstant(op)) recomputed.push(value);
			else saved.push(value);
		}
		// Possible heap references first, so the traced prefix ends early.
		saved.sort(
			(left, right) =>
				Number((types[left]! & ~SCALAR) === 0) - Number((types[right]! & ~SCALAR) === 0),
		);
		return { at, exit, saved, recomputed };
	});
	const capacity = Math.max(...plans.map((plan) => plan.saved.length));

	const graph = toGraph(ir);
	const operation = (op: number, position: number, a = 0, b = 0, c = 0) => {
		graph.op.push(op);
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.length - 1;
	};
	const newBlock = (body: Array<number>) => {
		graph.blocks.push(body);
		graph.edges.push([]);
		return graph.blocks.length - 1;
	};
	const entryPosition = ir.entry;

	// The call path keeps the old entry block; the new one only tells the two apart.
	const call = newBlock(graph.blocks[0]!);
	const dispatch = newBlock([]);
	const resuming = operation(Op.Resuming, entryPosition);
	graph.blocks[0] = [
		resuming,
		operation(Op.Branch, entryPosition, resuming, dispatch, call),
	];
	const resume = operation(Op.Resume, entryPosition, capacity);
	graph.blocks[dispatch]!.push(resume);

	/** Per repaired value, the blocks that define it besides its own: resume blocks. */
	const definitions = new Map<number, Map<number, number>>();
	const define = (value: number, block: number, definition: number) => {
		let map = definitions.get(value);
		if (!map) definitions.set(value, (map = new Map<number, number>()));
		map.set(block, definition);
	};
	const resumeBlocks = plans.map((plan, point) => {
		const { at, exit, saved, recomputed } = plan;
		const position = ir.position[at]!;
		const body: Array<number> = [];
		const block = newBlock(body);
		saved.forEach((value, slot) => {
			const restore = operation(Op.Restore, position, resume, slot, point);
			body.push(restore);
			define(value, block, restore);
		});
		for (const value of recomputed) {
			const copy = operation(
				ir.op[value]!,
				position,
				ir.a[value],
				ir.b[value],
				ir.c[value],
			);
			body.push(copy);
			define(value, block, copy);
		}
		const resumed = operation(Op.Resumed, position);
		body.push(resumed);
		define(at, block, resumed);
		body.push(operation(Op.Check, position, 0, exit.next, exit.handler));

		// The await's block now suspends instead of continuing.
		const awaitBody = graph.blocks[exit.block]!;
		awaitBody.splice(awaitBody.indexOf(at), 1);
		graph.op[exit.last] = Op.Suspend;
		graph.a[exit.last] = point;
		graph.b[exit.last] = graph.operands.length;
		graph.c[exit.last] = 2 + saved.length;
		graph.operands.push(ir.a[at]!, promise, ...saved);
		return block;
	});

	// A chain of comparisons picks the resume block; most bodies await a few times.
	let from = dispatch;
	for (let point = 0; point < plans.length - 1; point++) {
		const constant = graph.constants.push(point) - 1;
		const number = operation(Op.Number, entryPosition, constant);
		const matches = operation(Op.StrictEq, entryPosition, resume, number);
		const rest = point === plans.length - 2 ? resumeBlocks[point + 1]! : newBlock([]);
		graph.blocks[from]!.push(
			number,
			matches,
			operation(Op.Branch, entryPosition, matches, resumeBlocks[point], rest),
		);
		from = rest;
	}
	if (plans.length === 1)
		graph.blocks[dispatch]!.push(operation(Op.Jump, entryPosition, resumeBlocks[0]));

	return compact(graph, repair(graph, definitions, fail));
}

const ASYNC_START = runtime("asyncStart");

/**
 * Rewrites every read of a value that resume blocks define again to the definition
 * reaching it, after Braun et al.: a block with one predecessor reads what that
 * predecessor ends with, and a join gets a phi, which collapses when its inputs are
 * one value. Returns where each collapsed phi forwards to.
 */
function repair(
	graph: Graph,
	definitions: ReadonlyMap<number, ReadonlyMap<number, number>>,
	fail: (message: string) => never,
): (value: number) => number {
	const blockCount = graph.blocks.length;
	const predecessors: Array<Array<{ readonly from: number; readonly slot: number }>> =
		Array.from({ length: blockCount }, () => []);
	for (let from = 0; from < blockCount; from++) {
		const body = graph.blocks[from]!;
		const last = body[body.length - 1]!;
		const op = graph.op[last];
		if (op === Op.Jump) predecessors[graph.a[last]!]!.push({ from, slot: 0 });
		else if (op === Op.Branch || op === Op.Check) {
			predecessors[graph.b[last]!]!.push({ from, slot: 0 });
			predecessors[graph.c[last]!]!.push({ from, slot: 1 });
		}
	}
	const home = new Int32Array(graph.op.length).fill(-1);
	graph.blocks.forEach((body, block) => {
		for (const index of body) home[index] = block;
	});

	const forward = new Map<number, number>();
	const find = (value: number): number => {
		let next = forward.get(value);
		while (next !== undefined) {
			value = next;
			next = forward.get(value);
		}
		return value;
	};
	/** The new phis, by the block that holds each. */
	const phis = new Map<number, number>();
	const entering = new Map<number, Map<number, number>>();
	const atEnd = (value: number, block: number): number =>
		home[value] === block
			? value
			: (definitions.get(value)!.get(block) ?? atEntry(value, block));
	const atEntry = (value: number, block: number): number => {
		let known = entering.get(value);
		if (!known) entering.set(value, (known = new Map<number, number>()));
		const found = known.get(block);
		if (found !== undefined) return found;
		const incoming = predecessors[block]!;
		if (incoming.length === 0)
			fail(`v${value} is undefined on a path into block ${block}`);
		if (incoming.length === 1) {
			const reaching = atEnd(value, incoming[0]!.from);
			known.set(block, reaching);
			return reaching;
		}
		graph.op.push(Op.Phi);
		graph.a.push(0);
		graph.b.push(0);
		graph.c.push(0);
		graph.position.push(graph.position[value] ?? 0);
		const phi = graph.op.length - 1;
		const body = graph.blocks[block]!;
		let at = 0;
		while (at < body.length && graph.op[body[at]!] === Op.Phi) at++;
		body.splice(at, 0, phi);
		phis.set(phi, block);
		known.set(block, phi);
		graph.phiInputs.set(
			phi,
			incoming.map((edge) => atEnd(value, edge.from)),
		);
		return phi;
	};

	for (let block = 0; block < blockCount; block++) {
		for (const index of [...graph.blocks[block]!]) {
			if (graph.phiInputs.has(index)) continue;
			forEachValueOperand(graph, index, (value, slot) => {
				if (!definitions.has(value)) return;
				const reaching = atEnd(value, block);
				if (slot === "a") graph.a[index] = reaching;
				else if (slot === "b") graph.b[index] = reaching;
				else if (slot === "c") graph.c[index] = reaching;
				else graph.operands[slot.list] = reaching;
			});
		}
	}

	for (let changed = true; changed;) {
		changed = false;
		for (const phi of phis.keys()) {
			if (forward.has(phi)) continue;
			let same = -1;
			let trivial = true;
			for (const input of graph.phiInputs.get(phi)!) {
				const value = find(input);
				if (value === phi || value === same) continue;
				if (same !== -1) {
					trivial = false;
					break;
				}
				same = value;
			}
			if (!trivial) continue;
			if (same === -1) fail(`phi v${phi} joins only itself`);
			forward.set(phi, same);
			changed = true;
		}
	}
	const joined = new Set<number>();
	for (const [phi, block] of phis) {
		if (forward.has(phi)) {
			graph.phiInputs.delete(phi);
			continue;
		}
		const inputs = graph.phiInputs.get(phi)!;
		inputs.forEach((input, entry) => (inputs[entry] = find(input)));
		joined.add(block);
	}
	for (const body of graph.blocks) {
		let kept = 0;
		for (const index of body) if (!forward.has(index)) body[kept++] = index;
		body.length = kept;
	}
	// Compact lists the inputs of these blocks' new phis by these edges.
	for (const block of joined) graph.edges[block] = predecessors[block]!;
	return find;
}

function isConstant(op: number): boolean {
	return op === Op.Number || op === Op.Boolean || op === Op.Undefined || op === Op.Null;
}
