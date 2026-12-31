import { FamilyAnalysis } from "./analysis.ts";
import {
	isConstant,
	definesValue,
	FamilyFlag,
	hasFamilyFlag,
	Op,
	Suspension,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { forEachLiveIn, liveness } from "./liveness.ts";
import { readReaching } from "./reaching-values.ts";
import { runtime } from "./runtime-operations.ts";
import { UNTRACED } from "./value-types.ts";

/** Whether a path from `value` to its use at `user` passes a suspension. */
export function suspensionBetween(
	analysis: FamilyAnalysis,
): (value: number, user: number) => boolean {
	const { ir, blockOf } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const suspended = new Uint8Array(ir.blocks);
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Await) suspended[blockOf[index]!] = 1;
	return (value, user) => {
		const home = blockOf[value]!;
		if (blockOf[user] === home) return false;
		const seen = new Set([blockOf[user]!]);
		for (const block of seen)
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
				const predecessor = predecessors[at]!;
				// An await ends its block, so it follows the value in a shared one.
				if (suspended[predecessor] === 1) return true;
				if (predecessor !== home) seen.add(predecessor);
			}
		return false;
	};
}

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

/**
 * A suspension saves the values live into its continuations, with possible heap
 * references first so the collector traces only a prefix. A new entry dispatches
 * resumptions to blocks that restore or recompute those values. No call-path
 * definition dominates a resume block, so SSA verification checks that every use
 * reaches the restored value, including through joins and exception handlers.
 */
export function lowerSuspensions(ir: FamilyIr, enableFirstRun = false): FamilyIr {
	if (!hasFamilyFlag(ir, FamilyFlag.await)) return ir;
	const analysis = FamilyAnalysis.begin(ir, "suspend");
	const { blockOf } = analysis;
	const isScalar = (value: number) => (analysis.types[value]! & ~UNTRACED) === 0;
	const fail = (message: string): never => {
		throw new Error(`${ir.name}: ${message}`);
	};

	const points: Array<number> = [];
	let promise = -1;
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Await) points.push(index);
		else if (ir.op[index] === Op.Runtime && ir.a[index] === ASYNC_START) {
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
	// Constants have no place of their own, and a resume block makes them again as well.
	const live = liveness(analysis, analysis.scratch, definesValue);
	for (let value = 0; value < ir.length; value++)
		forEachLiveIn(ir, live, value, blockOf[value]!, (block) =>
			liveIn.get(block)?.push(value),
		);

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
	const firstRun =
		enableFirstRun &&
		ir.generator &&
		!ir.async &&
		!ir.op.some((op, index) => op === Op.Invocation && ir.a[index] === 0);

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
		if (firstRun && kind === Suspension.start && exit.handler < 0) {
			// Parameters are initialized before the prototype can be checked. On the
			// first-run edge their SSA values still dominate the body in this frame.
			const suspend = awaitBody.pop()!;
			const ordinary = newBlock([suspend]);
			const entered = operation(Op.Runtime, position, GENERATOR_FIRST_RUN);
			const sent = operation(Op.Undefined, position);
			const intoBody = newBlock([sent, operation(Op.Jump, position, exit.next)]);
			define(at, intoBody, sent);
			awaitBody.push(
				entered,
				operation(Op.Branch, position, entered, intoBody, ordinary),
			);
		}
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

	const lowered = analysis.layOut(graph, readReaching(graph, definitions, fail));
	analysis.replace(lowered).handOver();
	return lowered;
}

/**
 * Whether a lowered coroutine can suspend and none of its resumptions reads `this`.
 * A value taken from `this` earlier is saved on its own, and arrows and direct eval
 * read a capture stored at entry. The pack then keeps no receiver in the suspended
 * activation, which would otherwise live as long as whatever the coroutine awaits.
 */
export function releasesReceiver(ir: FamilyIr): boolean {
	if (ir.op[0] !== Op.Resuming) return false;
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

const GENERATOR_FIRST_RUN = runtime("generatorFirstRun");

export function allowsFirstGeneratorRun(ir: FamilyIr): boolean {
	return (
		ir.generator === true &&
		!ir.async &&
		ir.op.some((op, index) => op === Op.Runtime && ir.a[index] === GENERATOR_FIRST_RUN)
	);
}
