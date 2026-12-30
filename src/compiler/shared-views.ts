import { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { effectsOf } from "./effects.ts";
import { blocksWithoutGuesses } from "./granted-tests.ts";
import { MODULE_BODY } from "./graph.ts";
import { FamilyFlag, lacksFamilyFlag, Op, toGraph, ViewTest } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { factsOf, mayEndGuard } from "./loop-versions.ts";
import { Effect } from "./runtime-operations.ts";
import { guessesResults } from "./types.ts";
import { Type } from "./value-types.ts";
import { expectedView, expectsByPlace, likelyView } from "./views.ts";

/**
 * One look at a typed array for all the accesses that follow it. An access asks what its
 * receiver is, whether the buffer has its memory and where the elements are, and nothing can
 * change that until code of the program or a built-in function runs. So code that guesses
 * asks once, before the first access or before a loop in which nothing runs code, and the
 * accesses after that only compare their index.
 *
 * Unlike a copy of a loop this makes no code of its own: where the receiver is something
 * else, each access finds no element at the base and looks for itself.
 */

/** Accesses for each look, where one in a loop counts for four of what is around it. */
const MIN_ACCESSES = 3;

interface Look {
	/** The operation that it comes before, in `block`. */
	readonly before: number;
	readonly block: number;
	readonly receiver: number;
	readonly accesses: Array<number>;
	weight: number;
}

/** Whether a guess about what an operation reads comes right behind it. */
function isGuessed(ir: FamilyIr, read: number): boolean {
	return ir.op[read + 1] === Op.GuessNumber && ir.a[read + 1] === read;
}

/** Whether enough accesses are to one array, or any is in a loop, to analyze the family. */
function mayShare(ir: FamilyIr): boolean {
	const accesses = new Map<number, number>();
	let latest = -1;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index];
		const receiver = ir.a[index]!;
		if (op === Op.Jump && ir.blockStart[receiver]! <= latest) return true;
		if (op !== Op.GetElement && op !== Op.SetElement) continue;
		if (expectedView(ir, receiver) < 0) continue;
		const count = (accesses.get(receiver) ?? 0) + 1;
		if (count === MIN_ACCESSES) return true;
		accesses.set(receiver, count);
		latest = index;
	}
	return false;
}

export function shareViews(ir: FamilyIr): FamilyIr {
	if (
		lacksFamilyFlag(ir, FamilyFlag.elementReads) &&
		lacksFamilyFlag(ir, FamilyFlag.elementWrites)
	)
		return ir;
	// The body of a module runs once, and may fill long tables.
	if (ir.name === MODULE_BODY || !mayShare(ir) || !guessesResults(ir)) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const ends = endsOf(analysis);
	const looks = findLooks(analysis, ends);
	if (looks.length === 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const add = (op: number, receiver: number, kind: number, position: number): number => {
		graph.a.push(receiver);
		graph.b.push(kind);
		graph.c.push(ViewTest.asks);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	for (const { before, block, receiver, accesses } of looks) {
		const kind = expectedView(ir, receiver);
		const position = ir.position[before]!;
		const base = add(Op.ViewBase, receiver, kind, position);
		const length = add(Op.ViewLength, receiver, kind, position);
		const body = graph.blocks[block]!;
		body.splice(body.indexOf(before), 0, base, length);
		for (const index of accesses) {
			const operands = [receiver, ir.b[index]!];
			if (ir.op[index] === Op.SetElement) operands.push(ir.c[index]!);
			operands.push(base, length);
			graph.op[index] = ir.op[index] === Op.SetElement ? Op.ViewWrite : Op.ViewRead;
			graph.a[index] = kind;
			graph.b[index] = graph.operands.length;
			graph.c[index] = operands.length;
			graph.operands.push(...operands);
		}
	}
	const shared = analysis.layOut(graph);
	const next = analysis.replace(shared);
	const count = (marks: Uint8Array) => marks.reduce((sum, mark) => sum + mark, 0);
	// The kinds that made an operation quiet have to hold in the new family as well.
	if (count(endsOf(next)) > count(ends)) {
		next.finish();
		return ir;
	}
	next.handOver();
	return shared;
}

/** The looks that enough accesses can share. */
function findLooks(analysis: FamilyAnalysis, ends: Uint8Array): Array<Look> {
	const { ir, blockOf, dominators, loops } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const unguessed = blocksWithoutGuesses(ir, analysis);
	const isSkipped = (block: number) => (unguessed?.[block] ?? 0) !== 0;
	const loopOf = (block: number) => loops?.innermost[block] ?? 0;
	const contains = (header: number, block: number) => {
		let loop = loopOf(block);
		while (loop !== 0 && loop !== header + 1) loop = loops!.parent[loop - 1]!;
		return loop !== 0;
	};
	const types = analysis.speculativeTypes;
	/** The headers of the loops in which something ends what a look found. */
	const loud = new Set<number>();
	/** Arrays that a loop has a copy for, and runs as it was for anything else. */
	const versioned = new Set<number>();
	let takesNumbers = false;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index];
		if (op === Op.IsView) versioned.add(ir.a[index]!);
		if (op === Op.GetElement && isGuessed(ir, index) && likelyView(ir, index) >= 0)
			takesNumbers = true;
		if (ends[index] === 0 || isSkipped(blockOf[index]!)) continue;
		for (let loop = loopOf(blockOf[index]!); loop !== 0; loop = loops!.parent[loop - 1]!)
			loud.add(loop - 1);
	}
	const isNumber = (value: number) => (types[value]! & Type.number) !== 0;
	/**
	 * Whether code that guesses can make an access at a base. When only the place tells what
	 * the array is, that is for a function that counts on Numbers from such places.
	 */
	const isShared = (index: number): boolean => {
		const op = ir.op[index];
		if (op !== Op.GetElement && op !== Op.SetElement) return false;
		const receiver = ir.a[index]!;
		if (expectedView(ir, receiver) < 0 || !isNumber(ir.b[index]!)) return false;
		if (op === Op.SetElement && !isNumber(ir.c[index]!)) return false;
		if (versioned.has(receiver) && loopOf(blockOf[index]!) !== 0) return false;
		if (!expectsByPlace(ir, receiver)) return true;
		return takesNumbers && (op === Op.SetElement || isGuessed(ir, index));
	};
	/** The one block that enters a loop, if every turn of the loop gets to `block`, or -1. */
	const enteringBlock = (header: number, block: number): number => {
		let entering = -1;
		for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
			const from = predecessors[at]!;
			if (contains(header, from)) {
				if (!dominates(dominators, block, from)) return -1;
			} else if (entering >= 0) return -1;
			else entering = from;
		}
		return ir.op[ir.blockStart[entering + 1]! - 1] === Op.Jump ? entering : -1;
	};
	/** The outermost block that can ask for an access in `block`, before quiet loops around it. */
	const askingBlock = (block: number, receiver: number): number => {
		let asking = block;
		for (let loop = loopOf(block); loop !== 0; loop = loops!.parent[loop - 1]!) {
			const header = loop - 1;
			if (loud.has(header) || contains(header, blockOf[receiver]!)) break;
			const entering = enteringBlock(header, asking);
			if (entering < 0 || isSkipped(entering)) break;
			asking = entering;
		}
		return asking;
	};
	const weightOf = (block: number) => {
		let weight = 1;
		for (let loop = loopOf(block); loop !== 0; loop = loops!.parent[loop - 1]!)
			weight *= 4;
		return weight;
	};

	/**
	 * Stretches of code in which nothing ends what a look found, by the number of the operation
	 * or block that each starts with. A stretch goes on in a block when all ways there are in
	 * it, so its start dominates it. Per block: the stretch that it ends in.
	 */
	const stretchAfter = new Int32Array(ir.blocks);
	const stretchInto = (block: number): number => {
		const fresh = ir.length + block;
		let stretch = -1;
		for (let way = predecessorStart[block]!; way < predecessorStart[block + 1]!; way++) {
			const from = predecessors[way]!;
			if (isSkipped(from)) continue;
			if (from >= block) {
				if (loud.has(block) || !contains(block, from)) return fresh;
			} else if (stretch < 0) stretch = stretchAfter[from]!;
			else if (stretch !== stretchAfter[from]) return fresh;
		}
		return stretch < 0 ? fresh : stretch;
	};
	const looks = new Map<string, Array<Look>>();
	for (let block = 0; block < ir.blocks; block++) {
		if (isSkipped(block)) continue;
		let stretch = stretchInto(block);
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			if (ends[index] === 1) stretch = index;
			if (!isShared(index)) continue;
			const receiver = ir.a[index]!;
			const name = `${stretch} ${receiver}`;
			const known = looks.get(name) ?? [];
			looks.set(name, known);
			const asking = askingBlock(block, receiver);
			let look = known.find((earlier) => dominates(dominators, earlier.block, asking));
			if (look === undefined) {
				const before = asking === block ? index : ir.blockStart[asking + 1]! - 1;
				look = { before, block: asking, receiver, accesses: [], weight: 0 };
				known.push(look);
			}
			look.accesses.push(index);
			look.weight += weightOf(block);
		}
		stretchAfter[block] = stretch;
	}
	return [...looks.values()]
		.flat()
		.filter(({ block, weight }) => weight >= MIN_ACCESSES * weightOf(block));
}

/** Per operation: 1 if what a look found of a typed array may not hold after it. */
function endsOf(analysis: FamilyAnalysis): Uint8Array {
	const { ir } = analysis;
	const types = analysis.speculativeTypes;
	const facts = factsOf((value) => types[value]!);
	const ends = new Uint8Array(ir.length);
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index];
		// What threw may have run code before.
		if (op === Op.Exception) {
			ends[index] = 1;
			continue;
		}
		if (!mayEndGuard(ir, index, types, facts)) continue;
		switch (op) {
			case Op.ViewBase:
			case Op.ViewLength:
			case Op.IsView:
				break;
			// What these do in the runtime isn't all in their effects.
			case Op.Runtime:
			case Op.BuiltinCall:
				ends[index] = 1;
				break;
			// Where the runtime makes one of these, code that shares a look leaves.
			case Op.GetElement:
			case Op.SetElement:
			case Op.SetElementSloppy:
				ends[index] = expectedView(ir, ir.a[index]!) < 0 ? 1 : 0;
				break;
			default:
				// A new object, unlike an Array that grows, leaves every typed array as it is.
				ends[index] = (effectsOf(ir, index, facts) & Effect.reenters) === 0 ? 0 : 1;
		}
	}
	return ends;
}
