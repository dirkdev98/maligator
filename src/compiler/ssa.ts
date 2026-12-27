import {
	compact,
	constantRefKind,
	emptyGraph,
	Forwarding,
	isConstant,
	isTerminator,
	mayThrow,
	Op,
} from "./ir.ts";
import type {
	CalleeRef,
	ConstantRef,
	FamilyHeader,
	FamilyIr,
	Graph,
	LiteralProperty,
	OpCode,
} from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";

/**
 * Builds SSA while the frontend walks a body, after Braun et al., "Simple and
 * Efficient Construction of Static Single Assignment Form". A read in a block with
 * one predecessor resolves directly, a join gets a phi only when a value is actually
 * read there, and a loop header stays unsealed until its back edges are known.
 * Trivial phis, whose inputs are one value besides themselves, collapse when the
 * family is finished, so a variable that a loop never reassigns needs no join.
 * A read skips the joins since the last write to its variable, as `Regions` has it, or
 * a variable that many branches come after would get a phi in each of them.
 *
 * While a handler is set, every operation that may throw ends its block with a
 * `Check` whose exceptional edge enters the handler, which stays unsealed until the
 * protected code is complete. A read in the handler then joins the values each
 * variable held at every operation that may have thrown.
 */
export class SsaBuilder {
	readonly #graph: Graph;
	readonly #definitions: Array<Map<number, number> | undefined> = [];
	readonly #sealed: Array<boolean> = [];
	#incomplete: Array<Map<number, number> | undefined> | undefined;
	#forward: Forwarding | undefined;
	#regions: Regions | undefined;
	/** Per block with phis: how many it starts with. */
	#phiCounts: Array<number> | undefined;
	/** Blocks with one predecessor that a walk waits in, innermost last. */
	#waitingChain: Array<number> | undefined;
	/** Joins a walk waits in, innermost last. Walks never nest, so every read shares both. */
	#waitingJoins: Array<WaitingJoin> | undefined;
	#calleeKeys: Map<string, number> | undefined;
	#bindingKeys: Map<string, number> | undefined;
	#constantKeys: Map<string, number> | undefined;
	#nameKeys: Map<string, number> | undefined;
	#current = 0;
	#variables = 0;
	#handler: number | undefined;

	constructor(header: FamilyHeader) {
		this.#graph = emptyGraph(header);
		this.newBlock();
		this.seal(0);
	}

	get name(): string {
		return this.#graph.name;
	}

	get current(): number {
		return this.#current;
	}

	/** Whether the current block already ends in a terminator. */
	get terminated(): boolean {
		const body = this.#graph.blocks[this.#current]!;
		const last = body[body.length - 1];
		return last !== undefined && isTerminator(this.#graph.op[last]!);
	}

	/** Sends exceptions of the operations emitted next to `handler`, or out of the function. */
	protect(handler: number | undefined): void {
		this.#handler = handler;
	}

	newVariable(): number {
		return this.#variables++;
	}

	newBlock(): number {
		const { blocks, edges } = this.#graph;
		const block = blocks.push([]) - 1;
		edges.push([]);
		if (block === 1) {
			// Earlier writes are all in entry, so no search can have skipped over them.
			const regions = (this.#regions = new Regions());
			regions.seal(0, edges[0]!);
			regions.start(0);
		}
		return block;
	}

	/** Continues in `block`. Code after a terminator goes to a fresh block without predecessors. */
	switchTo(block: number): void {
		this.#current = block;
		this.#regions?.enter(block);
	}

	/**
	 * Continues in the first block of a loop, which the current block enters. Code after a
	 * terminator enters it from a block of its own: a loop that only its own end enters has
	 * no start for the search of a variable to stop at.
	 */
	enterLoop(position: number): number {
		if (this.terminated) this.switchTo(this.#unreachableBlock());
		const header = this.newBlock();
		this.jump(header, position);
		this.#regions!.loop(header, this.#current);
		this.switchTo(header);
		return header;
	}

	/** Whether any edge enters `block` yet. */
	entered(block: number): boolean {
		return this.#graph.edges[block]!.length > 0;
	}

	/** Declares that every predecessor of `block` is known. */
	seal(block: number): void {
		const incomplete = this.#incomplete?.[block];
		if (incomplete !== undefined) {
			for (const [variable, phi] of incomplete) this.#addPhiInputs(block, variable, phi);
			this.#incomplete![block] = undefined;
		}
		this.#sealed[block] = true;
		this.#regions?.seal(block, this.#graph.edges[block]!);
	}

	emit(op: OpCode, position: number, a = 0, b = 0, c = 0): number {
		if (this.terminated) this.switchTo(this.#unreachableBlock());
		const graph = this.#graph;
		graph.op.push(op);
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		const index = graph.op.length - 1;
		graph.blocks[this.#current]!.push(index);
		if (this.#handler !== undefined && mayThrow(op)) this.#check(position);
		return index;
	}

	/** Ends the current block with a `Check` into the handler and continues after it. */
	#check(position: number): void {
		// `atEntry` places operations that may throw at the start of the entry block,
		// which would then precede the one throwing operation a `Check` block allows.
		if (this.#current === 0)
			throw new Error(`${this.name}: protected code must start after the entry block`);
		const graph = this.#graph;
		const handler = this.#handler!;
		const next = this.newBlock();
		graph.op.push(Op.Check);
		graph.a.push(0);
		graph.b.push(next);
		graph.c.push(handler);
		graph.position.push(position);
		const index = graph.op.length - 1;
		graph.blocks[this.#current]!.push(index);
		graph.edges[next]!.push({ from: this.#current, slot: 0 });
		graph.edges[handler]!.push({ from: this.#current, slot: 1 });
		this.#regions!.leave(this.#current, next, handler);
		this.seal(next);
		this.switchTo(next);
	}

	/** An operation at the start of the entry block, so it dominates every block. */
	atEntry(op: OpCode, position: number, a = 0): number {
		return this.#leading(0, op, position, a);
	}

	number(value: number, position: number): number {
		this.#graph.constants.push(value);
		return this.emit(Op.Number, position, this.#graph.constants.length - 1);
	}

	/** Repeats a constant or string of another function here, unless `value` is something else. */
	constantOf(owner: SsaBuilder, value: number, position: number): number | undefined {
		const graph = owner.#graph;
		const op = graph.op[value]! as OpCode;
		const a = graph.a[value]!;
		if (op === Op.Number) return this.number(graph.constants[a]!, position);
		if (op === Op.String)
			return this.emit(op, position, this.propertyName(graph.names[a]!));
		return isConstant(op) ? this.emit(op, position, a) : undefined;
	}

	/** Completes a layout size whose slot count is discovered during lowering. */
	setNumber(instruction: number, value: number): void {
		if (this.#graph.op[instruction] !== Op.Number) throw new Error("expected a number");
		this.#graph.constants[this.#graph.a[instruction]!] = value;
	}

	operandList(values: ReadonlyArray<number>): number {
		const operands = this.#graph.operands;
		const start = operands.length;
		// Not `push(...values)`: a large literal's elements would overflow the stack as arguments.
		for (const value of values) operands.push(value);
		return start;
	}

	operation(instruction: number): number {
		return this.#graph.op[instruction]!;
	}

	/** The operands in the list of `instruction`, whose `b` and `c` hold its range. */
	operands(instruction: number): Array<number> {
		const { b, c, operands } = this.#graph;
		const start = b[instruction]!;
		return operands.slice(start, start + c[instruction]!);
	}

	callee(ref: CalleeRef): number {
		const key =
			ref.kind === "import"
				? `i\0${ref.specifier}\0${ref.imported}`
				: ref.kind === "local"
					? `l\0${ref.family}`
					: `s\0${ref.symbol}`;
		return intern(
			(this.#calleeKeys ??= new Map<string, number>()),
			this.#graph.callees,
			key,
			ref,
		);
	}

	binding(key: string): number {
		return intern(
			(this.#bindingKeys ??= new Map<string, number>()),
			this.#graph.bindings,
			key,
			key,
		);
	}

	constantRef(ref: ConstantRef): number {
		return intern(
			(this.#constantKeys ??= new Map<string, number>()),
			this.#graph.constantRefs,
			`${ref.specifier ?? ""}\0${constantRefKind(ref)}\0${ref.name}\0${ref.local ?? ""}`,
			ref,
		);
	}

	closure(name: string): number {
		this.#graph.closures.push(name);
		return this.#graph.closures.length - 1;
	}

	vector(bindings: ReadonlyArray<string>): number {
		return this.#graph.vectors.push(bindings) - 1;
	}

	propertyName(text: string): number {
		return intern(
			(this.#nameKeys ??= new Map<string, number>()),
			this.#graph.names,
			text,
			text,
		);
	}

	literal(properties: ReadonlyArray<LiteralProperty>): number {
		this.#graph.literals.push(properties);
		return this.#graph.literals.length - 1;
	}

	jump(target: number, position: number): void {
		if (this.terminated) return;
		this.emit(Op.Jump, position, target);
		this.#graph.edges[target]!.push({ from: this.#current, slot: 0 });
		this.#regions?.leave(this.#current, target);
	}

	branch(condition: number, then: number, otherwise: number, position: number): void {
		this.emit(Op.Branch, position, condition, then, otherwise);
		this.#graph.edges[then]!.push({ from: this.#current, slot: 0 });
		this.#graph.edges[otherwise]!.push({ from: this.#current, slot: 1 });
		this.#regions?.leave(this.#current, then, otherwise);
	}

	write(variable: number, value: number): void {
		// A write emits nothing that would go on elsewhere, and what follows an ended block
		// may not change the values that it passed on.
		if (this.terminated) this.switchTo(this.#unreachableBlock());
		this.#define(this.#current, variable, value);
		this.#regions?.write(variable, this.#current);
	}

	/**
	 * Defines a variable nothing has read yet in the entry block, from anywhere in
	 * the lowering: every later read finds this definition through the entry block.
	 */
	writeAtEntry(variable: number, value: number): void {
		this.#define(0, variable, value);
	}

	#define(block: number, variable: number, value: number): void {
		(this.#definitions[block] ??= new Map<number, number>()).set(variable, value);
	}

	read(variable: number, position: number): number {
		return this.#read(variable, this.#current, position);
	}

	#read(variable: number, block: number, position: number): number {
		const known = this.#definitions[block]?.get(variable);
		if (known !== undefined) return this.#find(known);
		return this.#walk(variable, block, position);
	}

	/**
	 * Resolves `variable` at the end of `block`, then hands the value to the blocks
	 * waiting for it. Every operation that may throw in a protected body ends a block,
	 * so a long body is a chain of as many blocks; the walk keeps its own stack rather
	 * than recursing per block. A block waits for the value at the end of the one it has it
	 * from: its only predecessor, or the block that everything since the last write comes
	 * after. Any other join waits for its phi's inputs one edge at a time. Reads, phis and
	 * collapses happen in the order of Braun et al.'s recursive formulation, so the family
	 * comes out as that formulation builds it.
	 */
	#walk(variable: number, block: number, position: number): number {
		const definitions = this.#definitions;
		const chain = (this.#waitingChain ??= []);
		const joins = (this.#waitingJoins ??= []);
		let at = block;
		for (;;) {
			let value = definitions[at]?.get(variable);
			if (value !== undefined) value = this.#find(value);
			else if (!this.#sealed[at]) {
				value = this.#phi(at, position);
				const incomplete = (this.#incomplete ??= []);
				(incomplete[at] ??= new Map<number, number>()).set(variable, value);
				this.#define(at, variable, value);
			} else {
				const same = this.#regions?.unwrittenSince(variable, at) ?? at;
				if (same !== at) {
					// Keeping it in each block on the way would take as much as the phis did.
					if (at === block) chain.push(at);
					at = same;
					continue;
				}
				const edges = this.#graph.edges[at]!;
				if (edges.length === 1) {
					chain.push(at);
					at = edges[0]!.from;
					continue;
				}
				if (edges.length > 1) {
					const phi = this.#phi(at, position);
					this.#define(at, variable, phi);
					this.#waitForInputs(at, phi, true);
					at = edges[0]!.from;
					continue;
				}
				// Only an unreachable block reads a variable no predecessor defined.
				value = this.#leading(at, Op.Undefined, position);
				this.#define(at, variable, value);
			}
			for (;;) {
				const join = joins.length === 0 ? undefined : joins[joins.length - 1]!;
				const below = join === undefined ? 0 : join.below;
				while (chain.length > below) this.#define(chain.pop()!, variable, value);
				if (join === undefined) return value;
				join.inputs.push(value);
				if (join.inputs.length < join.edges.length) {
					at = join.edges[join.inputs.length]!.from;
					break;
				}
				joins.pop();
				value = this.#collapse(join.phi);
				if (join.define) this.#define(join.block, variable, value);
			}
		}
	}

	/** Makes the join `block` wait for the inputs of `phi`, which has none yet. */
	#waitForInputs(block: number, phi: number, define: boolean): void {
		(this.#waitingJoins ??= []).push({
			block,
			phi,
			edges: this.#graph.edges[block]!,
			inputs: this.#graph.phiInputs.get(phi)!,
			below: this.#waitingChain?.length ?? 0,
			define,
		});
	}

	#phi(block: number, position: number): number {
		const index = this.#leading(block, Op.Phi, position);
		this.#graph.phiInputs.set(index, []);
		return index;
	}

	/** An operation placed after the block's phis, valid wherever they are. */
	#leading(block: number, op: OpCode, position: number, a = 0): number {
		const graph = this.#graph;
		graph.op.push(op);
		graph.a.push(a);
		graph.b.push(0);
		graph.c.push(0);
		graph.position.push(position);
		const index = graph.op.length - 1;
		const phis = this.#phiCounts?.[block] ?? 0;
		graph.blocks[block]!.splice(phis, 0, index);
		if (op === Op.Phi) (this.#phiCounts ??= [])[block] = phis + 1;
		return index;
	}

	#addPhiInputs(block: number, variable: number, phi: number): number {
		const edges = this.#graph.edges[block]!;
		if (edges.length === 0) return this.#collapse(phi);
		// The read that made the phi recorded it as the join's value; its forwarding
		// carries a collapse to that read's users.
		this.#waitForInputs(block, phi, false);
		return this.#walk(variable, edges[0]!.from, this.#graph.position[phi]!);
	}

	/** Forwards a phi whose inputs are one value besides itself to that value. */
	#collapse(phi: number): number {
		let same = -1;
		for (const input of this.#graph.phiInputs.get(phi)!) {
			const value = this.#find(input);
			if (value === same || value === phi) continue;
			if (same !== -1) return phi;
			same = value;
		}
		if (same === -1) return phi;
		(this.#forward ??= new Forwarding()).set(phi, same);
		return same;
	}

	#find(value: number): number {
		return this.#forward?.find(value) ?? value;
	}

	#unreachableBlock(): number {
		const block = this.newBlock();
		this.seal(block);
		return block;
	}

	/** Seals every block, collapses trivial phis to a fixed point and lays the family out. */
	finish(strict: boolean): FamilyIr {
		const graph = this.#graph;
		graph.sloppy = graph.constructible && !strict;
		for (let block = 0; block < graph.blocks.length; block++) {
			if (!this.#sealed[block]) this.seal(block);
		}
		if (graph.phiInputs.size === 0) return compact(graph, this.#forward?.find);
		let changed = true;
		while (changed) {
			changed = false;
			for (const phi of graph.phiInputs.keys()) {
				if (this.#find(phi) !== phi) continue;
				if (this.#collapse(phi) !== phi) changed = true;
			}
		}
		for (const body of graph.blocks) {
			let kept = 0;
			for (const index of body)
				if (graph.op[index] !== Op.Phi || this.#find(index) === index)
					body[kept++] = index;
			body.length = kept;
		}
		for (const [phi, inputs] of graph.phiInputs) {
			if (this.#find(phi) !== phi) graph.phiInputs.delete(phi);
			else inputs.forEach((input, index) => (inputs[index] = this.#find(input)));
		}
		return compact(graph, this.#forward?.find);
	}
}

export function emitRuntime(
	builder: SsaBuilder,
	name: RuntimeName,
	position: number,
	values: ReadonlyArray<number>,
): number {
	return builder.emit(
		Op.Runtime,
		position,
		runtime(name),
		builder.operandList(values),
		values.length,
	);
}

/** No block, for one whose dominator is not known. */
const NOWHERE = -1;

/**
 * Knows since which block a variable can't have been written on the way to another one,
 * from the dominators of the sealed blocks and the order in which the lowering got to
 * everything.
 *
 * The lowering fills a block once something enters it, so what lies between a block and its
 * dominator is filled after the dominator ends and before the block is sealed. Without a
 * write in that time none of them has one. The exception is a block among them that wasn't
 * sealed by then, such as the start of a loop: what enters it later comes in between too, so
 * nothing looks past it from there. What was filled before anything entered it doesn't fit
 * that order either, so nothing skips the variables written there.
 */
class Regions {
	/** Counts what the lowering does, for its order. */
	#now = 0;
	/** Per variable: when it was written, in order. */
	readonly #writes: Array<Array<number>> = [];
	readonly #unordered = new Set<number>();
	/** Per block: when its last operation passed control on. */
	readonly #ended: Array<number> = [];
	/** Per block: when all that enters it was known. */
	readonly #sealed: Array<number> = [];
	/** Per block: since when the last one that wasn't sealed by then was being filled. */
	readonly #within: Array<number> = [];
	readonly #isEntered: Array<boolean> = [];
	readonly #isDead: Array<boolean> = [];
	/** Per block: its immediate dominator. */
	readonly #parents: Array<number> = [];
	/** Per block: some dominator further up, chosen so that a climb takes few steps. */
	readonly #jumps: Array<number> = [];
	readonly #depths: Array<number> = [];
	/** The blocks that were filled before all that enters them was known, oldest first. */
	readonly #open: Array<{ readonly block: number; readonly since: number }> = [];

	start(entry: number): void {
		this.#isEntered[entry] = true;
		this.#isDead[entry] = false;
	}

	/** The lowering goes on in `block`. */
	enter(block: number): void {
		if (this.#sealed[block] !== undefined) return;
		if (!this.#open.some((open) => open.block === block))
			this.#open.push({ block, since: ++this.#now });
	}

	/** Ends `block`, which passes control on to `targets`. */
	leave(block: number, ...targets: ReadonlyArray<number>): void {
		this.#ended[block] = ++this.#now;
		if (this.#isEntered[block])
			for (const target of targets) this.#isEntered[target] = true;
	}

	write(variable: number, block: number): void {
		(this.#writes[variable] ??= []).push(++this.#now);
		if (!this.#isEntered[block] && !this.#isDead[block]) this.#unordered.add(variable);
	}

	/** Only the block before a loop enters it from outside. */
	loop(header: number, before: number): void {
		this.#place(header, before);
	}

	/** Everything that enters `block` is known. */
	seal(block: number, edges: ReadonlyArray<{ readonly from: number }>): void {
		this.#sealed[block] = ++this.#now;
		this.#isDead[block] = edges.every(({ from }) => this.#isDead[from] === true);
		const open = this.#open.findIndex((one) => one.block === block);
		if (open >= 0) this.#open.splice(open, 1);
		this.#within[block] = this.#open.at(-1)?.since ?? 0;
		if (this.#parents[block] !== undefined) return;
		let dominator = edges.length === 0 ? NOWHERE : edges[0]!.from;
		for (const { from } of edges) dominator = this.#commonOf(dominator, from);
		this.#place(block, dominator);
	}

	/**
	 * The first block on the way to `block` at whose end `variable` already had the value it
	 * has at the end of `block`, which is sealed and doesn't write it itself.
	 */
	unwrittenSince(variable: number, block: number): number {
		if (this.#unordered.has(variable)) return block;
		const written = lastBefore(this.#writes[variable] ?? [], this.#sealed[block]!);
		const since = Math.max(this.#within[block]!, written);
		return this.#climb(block, (at) => this.#ended[at]! >= since);
	}

	#place(block: number, dominator: number): void {
		this.#parents[block] = dominator;
		if (dominator === NOWHERE) {
			this.#jumps[block] = NOWHERE;
			this.#depths[block] = 0;
			return;
		}
		// Two jumps of one length become one of twice that, as in a skew binary number.
		const jump = this.#jumpOf(dominator);
		const next = this.#jumpOf(jump);
		const [depth, middle] = [this.#depthOf(dominator), this.#depthOf(jump)];
		const isTwice = jump !== NOWHERE && depth - middle === middle - this.#depthOf(next);
		this.#jumps[block] = isTwice ? next : dominator;
		this.#depths[block] = depth + 1;
	}

	#depthOf(block: number): number {
		return this.#depths[block] ?? 0;
	}

	#jumpOf(block: number): number {
		return this.#jumps[block] ?? NOWHERE;
	}

	/** The last dominator going up from `block` that `holds`, as all before it have to. */
	#climb(block: number, holds: (dominator: number) => boolean): number {
		for (;;) {
			const [jump, parent] = [this.#jumpOf(block), this.#parents[block] ?? NOWHERE];
			if (jump !== NOWHERE && holds(jump)) block = jump;
			else if (parent !== NOWHERE && holds(parent)) block = parent;
			else return block;
		}
	}

	/** The nearest block that dominates both, if that is known. */
	#commonOf(one: number, other: number): number {
		while (one !== other) {
			if (one === NOWHERE || other === NOWHERE) return NOWHERE;
			// A dominator ends before what it dominates.
			if (this.#ended[one]! < this.#ended[other]!) [one, other] = [other, one];
			const end = this.#ended[other]!;
			one = this.#climb(one, (at) => this.#ended[at]! > end);
			one = this.#parents[one] ?? NOWHERE;
		}
		return one;
	}
}

/** The last of ascending `times` before `end`, or 0. */
function lastBefore(times: ReadonlyArray<number>, end: number): number {
	let [low, high] = [0, times.length];
	while (low < high) {
		const middle = (low + high) >> 1;
		if (times[middle]! < end) low = middle + 1;
		else high = middle;
	}
	return low === 0 ? 0 : times[low - 1]!;
}

/**
 * A join waiting for the value at the end of each predecessor, in edge order, which
 * becomes its phi's next input. `define` records the collapsed phi as the join's
 * value. The chain blocks above `below` started waiting after the join did.
 */
interface WaitingJoin {
	readonly block: number;
	readonly phi: number;
	readonly edges: ReadonlyArray<{ readonly from: number }>;
	readonly inputs: Array<number>;
	readonly below: number;
	readonly define: boolean;
}

function intern<T>(
	keys: Map<string, number>,
	table: Array<T>,
	key: string,
	value: T,
): number {
	let index = keys.get(key);
	if (index === undefined) {
		index = table.length;
		table.push(value);
		keys.set(key, index);
	}
	return index;
}
