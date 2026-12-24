import { FamilyAnalysis } from "./analysis.ts";
import {
	isConstant,
	compact,
	definesValue,
	forEachValueOperand,
	Op,
	Suspension,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { Type } from "./value-types.ts";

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
 * A suspension saves the values live into its continuations, with possible heap
 * references first so the collector traces only a prefix. A new entry dispatches
 * resumptions to blocks that restore or recompute those values. No call-path
 * definition dominates a resume block, so SSA verification checks that every use
 * reaches the restored value, including through joins and exception handlers.
 */
export function lowerSuspensions(ir: FamilyIr): FamilyIr {
	if (!ir.op.includes(Op.Await)) return ir;
	const analysis = FamilyAnalysis.begin(ir, "suspend");
	const { blockOf } = analysis;
	const { userStart, users } = analysis.uses;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const isScalar = (value: number) => (analysis.types[value]! & ~SCALAR) === 0;
	const fail = (message: string): never => {
		throw new Error(`${ir.name}: ${message}`);
	};

	const points: Array<number> = [];
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Await) points.push(index);
	let promise = -1;
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Runtime && ir.a[index] === ASYNC_START) {
			if (promise >= 0) fail("two result promises");
			promise = index;
		}
	if (promise < 0 && !ir.generator) fail("an await outside a coroutine");

	// The blocks whose live-in values a suspension saves: where each `Await`'s block
	// continues, normally and exceptionally.
	const liveIn = new Map<number, Array<number>>();
	const exits = points.map((at) => {
		const block = blockOf[at]!;
		const last = ir.blockStart[block + 1]! - 1;
		const checked = ir.op[last] === Op.Check;
		if (!checked && ir.op[last] !== Op.Jump)
			fail(`suspension v${at} has no continuation`);
		for (let index = at + 1; index < last; index++)
			if (!isConstant(ir.op[index]!)) fail(`v${index} follows await v${at} in its block`);
		const next = checked ? ir.b[last]! : ir.a[last]!;
		const handler = checked ? ir.c[last]! : -1;
		liveIn.set(next, []);
		if (checked) liveIn.set(handler, []);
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

	const plans = points.map((at, point) => {
		const exit = exits[point]!;
		const live = new Set<number>([
			...liveIn.get(exit.next)!,
			...(liveIn.get(exit.handler) ?? []),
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
		saved.sort((left, right) => Number(isScalar(left)) - Number(isScalar(right)));
		return { at, exit, saved, recomputed };
	});
	const capacity = Math.max(...plans.map((plan) => plan.saved.length));
	analysis.finish();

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
		const kind = ir.b[at]!;
		const resumed = operation(
			Op.Resumed,
			position,
			kind === Suspension.yield || kind === Suspension.delegate ? 1 : 0,
		);
		body.push(resumed);
		define(at, block, resumed);
		body.push(
			exit.handler >= 0
				? operation(Op.Check, position, 0, exit.next, exit.handler)
				: operation(Op.Jump, position, exit.next, ir.b[exit.last], ir.c[exit.last]),
		);

		// The await's block now suspends instead of continuing.
		const awaitBody = graph.blocks[exit.block === 0 ? call : exit.block]!;
		awaitBody.splice(awaitBody.indexOf(at), 1);
		graph.op[exit.last] = Op.Suspend;
		// A trace through a suspended caller names the await, not the jump behind it.
		graph.position[exit.last] = position;
		graph.a[exit.last] = (point << Suspension.kindBits) | kind;
		graph.b[exit.last] = graph.operands.length;
		graph.c[exit.last] = 2 + saved.length;
		graph.operands.push(ir.a[at]!, promise < 0 ? ir.a[at]! : promise, ...saved);
		return block;
	});

	// A chain of comparisons picks the resume block; most bodies have few suspension points.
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

/**
 * Whether a lowered coroutine can suspend and none of its resumptions reads `this`.
 * A value taken from `this` earlier is saved on its own, and arrows and direct eval
 * read a capture stored at entry. The pack then keeps no receiver in the suspended
 * activation, which would otherwise live as long as whatever the coroutine awaits.
 */
export function releasesReceiver(ir: FamilyIr): boolean {
	const resume = ir.op.indexOf(Op.Resume);
	if (resume < 0) return false;
	let entry = 0;
	while (ir.blockStart[entry + 1]! <= resume) entry++;
	const reached = new Set([entry]);
	for (const block of reached) {
		const last = ir.blockStart[block + 1]! - 1;
		for (let index = ir.blockStart[block]!; index <= last; index++)
			if (ir.op[index] === Op.This) return false;
		const op = ir.op[last];
		if (op === Op.Jump) reached.add(ir.a[last]!);
		else if (op === Op.Branch || op === Op.Check)
			reached.add(ir.b[last]!).add(ir.c[last]!);
	}
	return true;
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
	// Joins in a row collapse into a chain of phis that each forward to the previous
	// one, so every lookup repoints its path at the end of the chain. Without that,
	// reads after N joins cost N steps each.
	const find = (value: number): number => {
		let root = value;
		for (let next = forward.get(root); next !== undefined; next = forward.get(root))
			root = next;
		while (value !== root) {
			const next = forward.get(value)!;
			forward.set(value, root);
			value = next;
		}
		return root;
	};
	/** The new phis, by the block that holds each. */
	const phis = new Map<number, number>();
	const entering = new Map<number, Map<number, number>>();
	const newPhi = (value: number, block: number): number => {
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
		graph.phiInputs.set(phi, []);
		return phi;
	};
	// The blocks a walk waits in, innermost last, with each one's new phi or -1 when
	// it has one predecessor. A phi's inputs so far count the edges it has taken.
	const waitingBlocks: Array<number> = [];
	const waitingPhis: Array<number> = [];
	/**
	 * The definition of `value` that reaches the end of `block`. Every operation that
	 * may throw in a protected body ends a block, so a long body is a chain of as many
	 * blocks; the walk keeps its own stack rather than recursing per block. A block
	 * with one predecessor waits for the value at that predecessor's end, and a join
	 * waits for its new phi's inputs one edge at a time. The phi is the join's entry
	 * value before its inputs are known, which ends a walk around a loop.
	 */
	const atEnd = (value: number, block: number): number => {
		let known = entering.get(value);
		if (!known) entering.set(value, (known = new Map<number, number>()));
		const redefined = definitions.get(value)!;
		let at = block;
		for (;;) {
			let reaching = home[value] === at ? value : (redefined.get(at) ?? known.get(at));
			if (reaching === undefined) {
				const incoming = predecessors[at]!;
				if (incoming.length === 0)
					fail(`v${value} is undefined on a path into block ${at}`);
				const phi = incoming.length === 1 ? -1 : newPhi(value, at);
				if (phi >= 0) known.set(at, phi);
				waitingBlocks.push(at);
				waitingPhis.push(phi);
				at = incoming[0]!.from;
				continue;
			}
			for (;;) {
				const top = waitingBlocks.length - 1;
				if (top < 0) return reaching;
				const waiting = waitingBlocks[top]!;
				const phi = waitingPhis[top]!;
				if (phi >= 0) {
					const inputs = graph.phiInputs.get(phi)!;
					inputs.push(reaching);
					const incoming = predecessors[waiting]!;
					if (inputs.length < incoming.length) {
						at = incoming[inputs.length]!.from;
						break;
					}
					reaching = phi;
				} else known.set(waiting, reaching);
				waitingBlocks.pop();
				waitingPhis.pop();
			}
		}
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
