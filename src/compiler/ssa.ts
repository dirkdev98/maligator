import {
	compact,
	constantRefKind,
	emptyGraph,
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

/**
 * Builds SSA while the frontend walks a body, after Braun et al., "Simple and
 * Efficient Construction of Static Single Assignment Form". A read in a block with
 * one predecessor resolves directly, a join gets a phi only when a value is actually
 * read there, and a loop header stays unsealed until its back edges are known.
 * Trivial phis, whose inputs are one value besides themselves, collapse when the
 * family is finished, so a variable that a loop never reassigns needs no join.
 *
 * While a handler is set, every operation that may throw ends its block with a
 * `Check` whose exceptional edge enters the handler, which stays unsealed until the
 * protected code is complete. A read in the handler then joins the values each
 * variable held at every operation that may have thrown.
 */
export class SsaBuilder {
	readonly #graph: Graph;
	readonly #definitions: Array<Map<number, number>> = [];
	readonly #sealed: Array<boolean> = [];
	readonly #incomplete: Array<Map<number, number>> = [];
	readonly #forward: Array<number> = [];
	/** Per block: how many phis it starts with. */
	readonly #phiCounts: Array<number> = [];
	readonly #phiBlock = new Map<number, number>();
	/** Blocks with one predecessor that a walk waits in, innermost last. */
	readonly #waitingChain: Array<number> = [];
	/** Joins a walk waits in, innermost last. Walks never nest, so every read shares both. */
	readonly #waitingJoins: Array<WaitingJoin> = [];
	readonly #calleeKeys = new Map<string, number>();
	readonly #bindingKeys = new Map<string, number>();
	readonly #constantKeys = new Map<string, number>();
	readonly #nameKeys = new Map<string, number>();
	#current = 0;
	#variables = 0;
	#handler: number | undefined;

	constructor(header: FamilyHeader) {
		this.#graph = emptyGraph(header);
		this.#current = this.newBlock();
		this.seal(this.#current);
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
		this.#graph.blocks.push([]);
		this.#graph.edges.push([]);
		this.#definitions.push(new Map());
		this.#phiCounts.push(0);
		this.#sealed.push(false);
		this.#incomplete.push(new Map());
		return this.#graph.blocks.length - 1;
	}

	/** Continues in `block`. Code after a terminator goes to a fresh block without predecessors. */
	switchTo(block: number): void {
		this.#current = block;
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
		this.switchTo(header);
		return header;
	}

	/** Whether any edge enters `block` yet. */
	entered(block: number): boolean {
		return this.#graph.edges[block]!.length > 0;
	}

	/** Declares that every predecessor of `block` is known. */
	seal(block: number): void {
		for (const [variable, phi] of this.#incomplete[block]!)
			this.#addPhiInputs(variable, phi);
		this.#incomplete[block]!.clear();
		this.#sealed[block] = true;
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
		this.#forward.push(index);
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
		this.#forward.push(index);
		graph.edges[next]!.push({ from: this.#current, slot: 0 });
		graph.edges[handler]!.push({ from: this.#current, slot: 1 });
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
		return intern(this.#calleeKeys, this.#graph.callees, key, ref);
	}

	binding(key: string): number {
		return intern(this.#bindingKeys, this.#graph.bindings, key, key);
	}

	constantRef(ref: ConstantRef): number {
		return intern(
			this.#constantKeys,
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
		return intern(this.#nameKeys, this.#graph.names, text, text);
	}

	literal(properties: ReadonlyArray<LiteralProperty>): number {
		this.#graph.literals.push(properties);
		return this.#graph.literals.length - 1;
	}

	jump(target: number, position: number): void {
		if (this.terminated) return;
		this.emit(Op.Jump, position, target);
		this.#graph.edges[target]!.push({ from: this.#current, slot: 0 });
	}

	branch(condition: number, then: number, otherwise: number, position: number): void {
		this.emit(Op.Branch, position, condition, then, otherwise);
		this.#graph.edges[then]!.push({ from: this.#current, slot: 0 });
		this.#graph.edges[otherwise]!.push({ from: this.#current, slot: 1 });
	}

	write(variable: number, value: number): void {
		// A write emits nothing that would go on elsewhere, and what follows an ended block
		// may not change the values that it passed on.
		if (this.terminated) this.switchTo(this.#unreachableBlock());
		this.#definitions[this.#current]!.set(variable, value);
	}

	/**
	 * Defines a variable nothing has read yet in the entry block, from anywhere in
	 * the lowering: every later read finds this definition through the entry block.
	 */
	writeAtEntry(variable: number, value: number): void {
		this.#definitions[0]!.set(variable, value);
	}

	read(variable: number, position: number): number {
		return this.#read(variable, this.#current, position);
	}

	#read(variable: number, block: number, position: number): number {
		const known = this.#definitions[block]!.get(variable);
		if (known !== undefined) return this.#find(known);
		return this.#walk(variable, block, position);
	}

	/**
	 * Resolves `variable` at the end of `block`, then hands the value to the blocks
	 * waiting for it. Every operation that may throw in a protected body ends a block,
	 * so a long body is a chain of as many blocks; the walk keeps its own stack rather
	 * than recursing per block. A block with one predecessor waits for the value at
	 * that predecessor's end, and a join waits for its phi's inputs one edge at a
	 * time. Reads, phis and collapses happen in the order of Braun et al.'s recursive
	 * formulation, so the family comes out as that formulation builds it.
	 */
	#walk(variable: number, block: number, position: number): number {
		const definitions = this.#definitions;
		const chain = this.#waitingChain;
		const joins = this.#waitingJoins;
		let at = block;
		for (;;) {
			let value = definitions[at]!.get(variable);
			if (value !== undefined) value = this.#find(value);
			else if (!this.#sealed[at]) {
				value = this.#phi(at, position);
				this.#incomplete[at]!.set(variable, value);
				definitions[at]!.set(variable, value);
			} else {
				const edges = this.#graph.edges[at]!;
				if (edges.length === 1) {
					chain.push(at);
					at = edges[0]!.from;
					continue;
				}
				if (edges.length > 1) {
					const phi = this.#phi(at, position);
					definitions[at]!.set(variable, phi);
					this.#waitForInputs(at, phi, true);
					at = edges[0]!.from;
					continue;
				}
				// Only an unreachable block reads a variable no predecessor defined.
				value = this.#leading(at, Op.Undefined, position);
				definitions[at]!.set(variable, value);
			}
			for (;;) {
				const join = joins.length === 0 ? undefined : joins[joins.length - 1]!;
				const below = join === undefined ? 0 : join.below;
				while (chain.length > below) definitions[chain.pop()!]!.set(variable, value);
				if (join === undefined) return value;
				join.inputs.push(value);
				if (join.inputs.length < join.edges.length) {
					at = join.edges[join.inputs.length]!.from;
					break;
				}
				joins.pop();
				value = this.#collapse(join.phi);
				if (join.define) definitions[join.block]!.set(variable, value);
			}
		}
	}

	/** Makes the join `block` wait for the inputs of `phi`, which has none yet. */
	#waitForInputs(block: number, phi: number, define: boolean): void {
		this.#waitingJoins.push({
			block,
			phi,
			edges: this.#graph.edges[block]!,
			inputs: this.#graph.phiInputs.get(phi)!,
			below: this.#waitingChain.length,
			define,
		});
	}

	#phi(block: number, position: number): number {
		const index = this.#leading(block, Op.Phi, position);
		this.#phiBlock.set(index, block);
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
		graph.blocks[block]!.splice(this.#phiCounts[block]!, 0, index);
		if (op === Op.Phi) this.#phiCounts[block]!++;
		this.#forward.push(index);
		return index;
	}

	#addPhiInputs(variable: number, phi: number): number {
		const block = this.#phiBlock.get(phi)!;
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
		this.#forward[phi] = same;
		return same;
	}

	#find(value: number): number {
		let root = value;
		while (this.#forward[root] !== root) root = this.#forward[root]!;
		while (this.#forward[value] !== root) {
			const next = this.#forward[value]!;
			this.#forward[value] = root;
			value = next;
		}
		return root;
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
		return compact(graph, (value) => this.#find(value));
	}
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
