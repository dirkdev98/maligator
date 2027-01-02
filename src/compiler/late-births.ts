import { FamilyAnalysis } from "./analysis.ts";
import { stretchesOf } from "./capture-vectors.ts";
import { dominates, immediateDominators } from "./dominators.ts";
import {
	FamilyFlag,
	forEachValueOperand,
	hasFamilyFlag,
	mayThrow,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { isInLoopOf } from "./loops.ts";
import { runtime } from "./runtime-operations.ts";

const NEW_CONTEXT = runtime("newContext");
const INITIALIZE_CONTEXT = runtime("initializeContext");

/**
 * Has a family allocate a closure, what it captures, a rest array or a literal in the
 * nearest block that all of its uses come after, so that a path that needs none of it makes
 * none. A function that returns early otherwise makes the closures of the rest of its body.
 *
 * Writes that only fill what is made move along with it, since nothing reads those before
 * it is used. That includes closures that use each other through what they capture, which
 * are left out if nothing else uses them.
 */
export function makeBirthsLate(
	ir: FamilyIr,
	/** Whether something may have been made for nothing, which a family of one block can as well. */
	mayBeUnused = false,
): FamilyIr {
	if ((ir.blocks < 2 && !mayBeUnused) || !BIRTHS.some((flag) => hasFamilyFlag(ir, flag)))
		return ir;
	const suspends = hasFamilyFlag(ir, FamilyFlag.await);
	const births: Array<number> = [];
	for (let index = 0; index < ir.length; index++)
		// The arguments of a call are gone once it was suspended.
		if (isBirth(ir, index) && !(suspends && ir.op[index] === Op.Rest)) births.push(index);
	if (births.length === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const placed = new Births(analysis, births, suspends).place();
	if (placed.size === 0) {
		analysis.handOver();
		return ir;
	}
	const { blockOf } = analysis;
	const graph = toGraph(ir);
	const arriving = new Map<number, Array<number>>();
	const left = new Set<number>();
	for (const [index, block] of [...placed].sort(([one], [other]) => one - other)) {
		left.add(blockOf[index]!);
		if (block === NOWHERE) continue;
		const list = arriving.get(block);
		if (list) list.push(index);
		else arriving.set(block, [index]);
	}
	for (const block of left)
		graph.blocks[block] = graph.blocks[block]!.filter((index) => !placed.has(index));
	for (const [block, indexes] of arriving) {
		const body = graph.blocks[block]!;
		const start = body.findIndex(
			(index) => ir.op[index] !== Op.Phi && ir.op[index] !== Op.Exception,
		);
		body.splice(start, 0, ...indexes);
	}
	// Each still reads what it did, from another place.
	const moved = analysis.layOut(graph, undefined, []);
	analysis.replace(moved).handOver();
	return moved;
}

/** Where what nothing uses goes. */
const NOWHERE = -1;

/** What a family without any of has no births, as `isBirth` tells them. */
const BIRTHS = [
	FamilyFlag.captures,
	FamilyFlag.closures,
	FamilyFlag.rest,
	FamilyFlag.arrays,
	FamilyFlag.objects,
	FamilyFlag.allocations,
	FamilyFlag.typeofs,
] as const;

/**
 * Whether an operation only allocates something that nobody has seen yet, or gives the text of a
 * `typeof`, which a message in a last branch often is the only one to use.
 */
function isBirth(ir: FamilyIr, index: number): boolean {
	switch (ir.op[index]) {
		case Op.Captures:
		case Op.Closure:
		case Op.Rest:
		case Op.Array:
		case Op.Object:
		case Op.TypeOf:
			return true;
		case Op.Runtime:
			return ir.a[index] === NEW_CONTEXT;
		default:
			return false;
	}
}

class Births {
	readonly #analysis: FamilyAnalysis;
	readonly #parents: Int32Array;
	/** Per birth that may move: the block that it is needed in, once something needs it. */
	readonly #blocks = new Map<number, number | undefined>();
	/** Per birth: the writes that fill it. */
	readonly #writes = new Map<number, Array<number>>();
	/** The births whose block changed. */
	readonly #changed = new Set<number>();
	/** Whether something can be made in a block, for those that were asked about. */
	readonly #open = new Map<number, boolean>();
	readonly #handles: boolean;
	/** Where a vector made in a block still exists, for a family that suspends. */
	readonly #stretches: Int32Array | undefined;
	/** How much more to look at before what is left stays where it is. */
	#steps: number;

	constructor(
		analysis: FamilyAnalysis,
		births: ReadonlyArray<number>,
		suspends: boolean,
	) {
		this.#analysis = analysis;
		const { ir } = analysis;
		this.#parents = immediateDominators(analysis.dominators);
		this.#handles = hasFamilyFlag(ir, FamilyFlag.handlers);
		this.#stretches = suspends ? stretchesOf(analysis) : undefined;
		this.#steps = ir.length;
		for (const birth of births) this.#blocks.set(birth, undefined);
	}

	/** Where each operation goes that moves. */
	place(): ReadonlyMap<number, number> {
		const { uses, blockOf } = this.#analysis;
		for (const birth of this.#blocks.keys())
			for (let at = uses.userStart[birth]!; at < uses.userStart[birth + 1]!; at++) {
				const user = uses.users[at]!;
				const filled = this.#filledBy(user);
				if (filled === birth) {
					const writes = this.#writes.get(birth);
					if (writes) writes.push(user);
					else this.#writes.set(birth, [user]);
				} else if (filled === undefined && !this.#blocks.has(user))
					this.#need(birth, blockOf[user]!);
			}
		this.#follow();
		const placed = new Map<number, number>();
		for (const [birth, block = NOWHERE] of this.#blocks) {
			if (block === blockOf[birth]) continue;
			placed.set(birth, block);
			for (const write of this.#writes.get(birth) ?? [])
				if (block === NOWHERE || this.#moves(write, block)) placed.set(write, block);
		}
		return placed;
	}

	/** The birth that `index` fills with a value that isn't the birth itself. */
	#filledBy(index: number): number | undefined {
		const { ir } = this.#analysis;
		const op = ir.op[index]!;
		const isContext = op === Op.Runtime && ir.a[index] === INITIALIZE_CONTEXT;
		if (op !== Op.CaptureStore && !isContext) return undefined;
		const filled = isContext ? ir.operands[ir.b[index]!]! : ir.c[index]!;
		return this.#blocks.has(filled) ? filled : undefined;
	}

	/** Whether a write goes along to `block`, instead of filling what is there by then. */
	#moves(write: number, block: number): boolean {
		const { blockOf, dominators } = this.#analysis;
		const from = blockOf[write]!;
		return from !== block && dominates(dominators, from, block);
	}

	/** Has `birth` made before what `block` does. */
	#need(birth: number, block: number): void {
		const known = this.#blocks.get(birth);
		const next = this.#above(this.#analysis.blockOf[birth]!, known ?? block, block);
		if (next === known) return;
		this.#blocks.set(birth, next);
		this.#changed.add(birth);
	}

	/** The nearest block that comes before two others, and in which something can be made. */
	#above(home: number, block: number, other: number): number {
		const { dominators, loops } = this.#analysis;
		let above = block;
		while (
			above !== home &&
			(!dominates(dominators, above, other) ||
				!isInLoopOf(loops, home, above) ||
				!this.#canMakeIn(above))
		) {
			if (this.#steps-- <= 0) return home;
			above = this.#parents[above]!;
		}
		return above;
	}

	#isChecked(block: number): boolean {
		const { ir } = this.#analysis;
		return ir.op[ir.blockStart[block + 1]! - 1] === Op.Check;
	}

	/**
	 * Whether a failure to allocate may leave the family from `block`. If a handler has to
	 * get it, or that can't be told, nothing is made there.
	 */
	#canMakeIn(block: number): boolean {
		if (!this.#handles) return true;
		let isOpen = this.#open.get(block);
		if (isOpen === undefined) {
			const { op, blockStart } = this.#analysis.ir;
			isOpen =
				!this.#isChecked(block) &&
				op
					.subarray(blockStart[block], blockStart[block + 1])
					.some((code) => mayThrow(code));
			this.#open.set(block, isOpen);
		}
		return isOpen;
	}

	/** Has the operands of what moves made before it. */
	#follow(): void {
		const { ir, blockOf } = this.#analysis;
		for (const birth of this.#changed) {
			this.#changed.delete(birth);
			const block = this.#blocks.get(birth)!;
			for (const write of this.#writes.get(birth) ?? []) {
				if (!this.#moves(write, block)) this.#need(birth, blockOf[write]!);
			}
			const now = this.#blocks.get(birth)!;
			const needed = (index: number, at: number) =>
				forEachValueOperand(ir, index, (value) => {
					if (value !== birth && this.#blocks.has(value)) this.#need(value, at);
				});
			needed(birth, now);
			for (const write of this.#writes.get(birth) ?? [])
				needed(write, this.#moves(write, now) ? now : blockOf[write]!);
			this.#keepWithVector(birth);
		}
	}

	/**
	 * Has a closure made no later than where its vector still exists, as that doesn't survive
	 * a suspension. Others may need the vector before one.
	 */
	#keepWithVector(birth: number): void {
		const stretches = this.#stretches;
		if (!stretches) return;
		const { ir, uses } = this.#analysis;
		const keep = (closure: number, vector: number) => {
			const block = this.#blocks.get(closure);
			const made = this.#blocks.get(vector);
			if (block === undefined || made === undefined) return;
			if (stretches[block] !== stretches[made]) this.#need(closure, made);
		};
		if (ir.op[birth] === Op.Closure) keep(birth, ir.b[birth]!);
		else if (ir.op[birth] === Op.Captures)
			for (let at = uses.userStart[birth]!; at < uses.userStart[birth + 1]!; at++)
				if (ir.op[uses.users[at]!] === Op.Closure) keep(uses.users[at]!, birth);
	}
}
