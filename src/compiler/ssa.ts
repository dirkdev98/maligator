import {
	BlockRow,
	constantRefKind,
	Draft,
	EdgeRow,
	grown,
	isTerminator,
	layOut,
	NONE,
	Op,
	Row,
	Trait,
	TRAITS,
} from "./ir.ts";
import type {
	CalleeRef,
	ConstantRef,
	FamilyHeader,
	FamilyIr,
	LiteralProperty,
	OpCode,
} from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";

/** Fields of a block's row in the draft that only the builder uses. */
const BuilderRow = {
	/** The first of the phis that wait for their inputs until the block is sealed, or -1. */
	incomplete: BlockRow.builder,
	/** The last of them. */
	incompleteLast: BlockRow.builder + 11,
	/** When all that enters it was known, or 0. */
	sealed: BlockRow.builder + 1,
	/** When its last operation passed control on, or -1. */
	ended: BlockRow.builder + 2,
	/** Since when the last block that wasn't sealed by then was being filled. */
	within: BlockRow.builder + 3,
	/** Its immediate dominator, -1 if that isn't known or -2 before it is sealed. */
	parent: BlockRow.builder + 4,
	/** Some dominator further up, chosen so that a climb takes few steps, or -1. */
	jump: BlockRow.builder + 5,
	depth: BlockRow.builder + 6,
	isEntered: BlockRow.builder + 7,
	isDead: BlockRow.builder + 8,
	/** When the lowering began to fill it before it was sealed, or 0. */
	open: BlockRow.builder + 9,
	/** The block that was open before this one, or -1. */
	openBefore: BlockRow.builder + 10,
} as const;

const UNPLACED = -2;

export type CapturedLiteral =
	| { readonly op: typeof Op.Number; readonly number: number }
	| { readonly op: typeof Op.String; readonly text: string }
	| {
			readonly op: typeof Op.Boolean | typeof Op.Undefined | typeof Op.Null;
			readonly immediate: number;
	  };

/**
 * Builds SSA while the frontend walks a body, after Braun et al., "Simple and
 * Efficient Construction of Static Single Assignment Form". A read in a block with
 * one predecessor resolves directly, a join gets a phi only when a value is actually
 * read there, and a loop header stays unsealed until its back edges are known.
 * Trivial phis collapse as their inputs become known, so a variable that a loop
 * never reassigns needs no join.
 * A read skips the joins since the last write to its variable, as `#unwrittenSince` says, or
 * a variable that many branches come after would get a phi in each of them.
 *
 * While a handler is set, every operation that may throw ends its block with a
 * `Check` whose exceptional edge enters the handler, which stays unsealed until the
 * protected code is complete. A read in the handler then joins the values each
 * variable held at every operation that may have thrown.
 */
export class SsaBuilder {
	readonly #header: FamilyHeader;
	#draft = Draft.take();
	#variables = Variables.take();
	/** One record, as Maligator makes that much faster than a field for each. */
	readonly #tables = {
		callees: [] as Array<CalleeRef>,
		bindings: [] as Array<string>,
		closures: [] as Array<string>,
		vectors: [] as Array<ReadonlyArray<string>>,
		constantRefs: [] as Array<ConstantRef>,
		names: [] as Array<string>,
		literals: [] as Array<ReadonlyArray<LiteralProperty>>,
	};
	#calleeKeys: Map<string, number> | undefined;
	#bindingKeys: Map<string, number> | undefined;
	#constantKeys: Map<string, number> | undefined;
	#nameKeys: Map<string, number> | undefined;
	#current = 0;
	/** Whether the current block already ends in a terminator. */
	#terminated = false;
	#handler: number | undefined;
	#joins:
		| {
				readonly heads: Map<number, number>;
				readonly links: Array<number>;
				readonly pending: Set<number>;
		  }
		| undefined;
	/** Counts what the lowering does, for its order. */
	#now = 1;
	/** The last block that is being filled and isn't sealed yet, or -1. */
	#open: number = NONE;

	constructor(header: FamilyHeader) {
		this.#header = header;
		const entry = this.newBlock() * BlockRow.size;
		const { blockRows } = this.#draft;
		blockRows[entry + BuilderRow.sealed] = this.#now;
		blockRows[entry + BuilderRow.parent] = NONE;
		blockRows[entry + BuilderRow.isEntered] = 1;
	}

	get name(): string {
		return this.#header.name;
	}

	get current(): number {
		return this.#current;
	}

	/** Whether the current block already ends in a terminator. */
	get terminated(): boolean {
		return this.#terminated;
	}

	/** Sends exceptions of the operations emitted next to `handler`, or out of the function. */
	protect(handler: number | undefined): void {
		this.#handler = handler;
	}

	newVariable(): number {
		return this.#variables.add();
	}

	newBlock(): number {
		const block = this.#draft.addBlock();
		const row = block * BlockRow.size;
		const { blockRows } = this.#draft;
		blockRows[row + BuilderRow.incomplete] = NONE;
		blockRows[row + BuilderRow.sealed] = 0;
		blockRows[row + BuilderRow.ended] = NONE;
		blockRows[row + BuilderRow.within] = 0;
		blockRows[row + BuilderRow.parent] = UNPLACED;
		blockRows[row + BuilderRow.jump] = NONE;
		blockRows[row + BuilderRow.depth] = 0;
		blockRows[row + BuilderRow.isEntered] = 0;
		blockRows[row + BuilderRow.isDead] = 0;
		blockRows[row + BuilderRow.open] = 0;
		return block;
	}

	/** Continues in `block`. Code after a terminator goes to a fresh block without predecessors. */
	switchTo(block: number): void {
		this.#current = block;
		const { rows, blockRows } = this.#draft;
		const row = block * BlockRow.size;
		const last = blockRows[row + BlockRow.last]!;
		this.#terminated = last !== NONE && isTerminator(rows[last << Row.shift]!);
		if (
			blockRows[row + BuilderRow.sealed] !== 0 ||
			blockRows[row + BuilderRow.open] !== 0
		)
			return;
		blockRows[row + BuilderRow.open] = ++this.#now;
		blockRows[row + BuilderRow.openBefore] = this.#open;
		this.#open = block;
	}

	/**
	 * Continues in the first block of a loop, which the current block enters. Code after a
	 * terminator enters it from a block of its own: a loop that only its own end enters has
	 * no start for the search of a variable to stop at.
	 */
	enterLoop(position: number): number {
		if (this.#terminated) this.switchTo(this.#unreachableBlock());
		const header = this.newBlock();
		this.jump(header, position);
		// Only the block before a loop enters it from outside.
		this.#place(header, this.#current);
		this.switchTo(header);
		return header;
	}

	/** Whether any edge enters `block` yet. */
	entered(block: number): boolean {
		return this.#draft.blockRows[block * BlockRow.size + BlockRow.edges]! > 0;
	}

	/** Declares that every predecessor of `block` is known. */
	seal(block: number): void {
		const row = block * BlockRow.size;
		for (let phi = this.#draft.blockRows[row + BuilderRow.incomplete]!; phi !== NONE;) {
			// The inputs of the phi take the place of these.
			const waiting = phi << Row.shift;
			const variable = this.#draft.rows[waiting + Row.b]!;
			const next = this.#draft.rows[waiting + Row.c]!;
			this.#addPhiInputs(block, variable, phi);
			phi = next;
		}
		const { blockRows, edgeRows } = this.#draft;
		blockRows[row + BuilderRow.incomplete] = NONE;
		blockRows[row + BuilderRow.sealed] = ++this.#now;
		if (blockRows[row + BuilderRow.open] !== 0) this.#close(block);
		blockRows[row + BuilderRow.within] =
			this.#open === NONE ? 0 : blockRows[this.#open * BlockRow.size + BuilderRow.open]!;
		const isPlaced = blockRows[row + BuilderRow.parent] !== UNPLACED;
		let isDead = 1;
		let dominator: number = NONE;
		const first = blockRows[row + BlockRow.firstEdge]!;
		for (let edge = first; edge !== NONE; edge = edgeRows[edge + EdgeRow.next]!) {
			const from = edgeRows[edge + EdgeRow.from]!;
			isDead &= blockRows[from * BlockRow.size + BuilderRow.isDead]!;
			if (!isPlaced) dominator = edge === first ? from : this.#commonOf(dominator, from);
		}
		blockRows[row + BuilderRow.isDead] = isDead;
		if (!isPlaced) this.#place(block, dominator);
	}

	/** Takes `block` out of those that are being filled and aren't sealed. */
	#close(block: number): void {
		const { blockRows } = this.#draft;
		const row = block * BlockRow.size;
		const before = blockRows[row + BuilderRow.openBefore]!;
		blockRows[row + BuilderRow.open] = 0;
		if (this.#open === block) {
			this.#open = before;
			return;
		}
		let after = this.#open * BlockRow.size;
		while (blockRows[after + BuilderRow.openBefore] !== block)
			after = blockRows[after + BuilderRow.openBefore]! * BlockRow.size;
		blockRows[after + BuilderRow.openBefore] = before;
	}

	emit(op: OpCode, position: number, a = 0, b = 0, c = 0): number {
		if (this.#terminated) this.switchTo(this.#unreachableBlock());
		const index = this.#draft.add(op, a, b, c, position, this.#current);
		const traits = TRAITS[op]!;
		if ((traits & Trait.terminator) !== 0) this.#terminated = true;
		else if (this.#handler !== undefined && (traits & Trait.throws) !== 0)
			this.#check(position);
		return index;
	}

	/** Ends the current block with a `Check` into the handler and continues after it. */
	#check(position: number): void {
		// `atEntry` places operations that may throw at the start of the entry block,
		// which would then precede the one throwing operation a `Check` block allows.
		if (this.#current === 0)
			throw new Error(`${this.name}: protected code must start after the entry block`);
		const handler = this.#handler!;
		const next = this.newBlock();
		this.#draft.add(Op.Check, 0, next, handler, position, this.#current);
		this.#draft.addEdge(next, this.#current, 0);
		this.#draft.addEdge(handler, this.#current, 1);
		this.#leave(next, handler);
		this.seal(next);
		this.switchTo(next);
	}

	/** Ends the current block, which passes control on to `target` and `other`. */
	#leave(target: number, other: number): void {
		const { blockRows } = this.#draft;
		const row = this.#current * BlockRow.size;
		blockRows[row + BuilderRow.ended] = ++this.#now;
		if (blockRows[row + BuilderRow.isEntered] === 0) return;
		blockRows[target * BlockRow.size + BuilderRow.isEntered] = 1;
		blockRows[other * BlockRow.size + BuilderRow.isEntered] = 1;
	}

	/** An operation at the start of the entry block, so it dominates every block. */
	atEntry(op: OpCode, position: number, a = 0): number {
		return this.#leading(0, op, position, a);
	}

	number(value: number, position: number): number {
		return this.emit(Op.Number, position, this.#draft.addConstant(value));
	}

	/** The literal that `value` is for certain, or undefined. */
	literalOf(value: number): CapturedLiteral | undefined {
		const { rows, constants } = this.#draft;
		const row = this.resolve(value) << Row.shift;
		const op = rows[row]!;
		const a = rows[row + Row.a]!;
		if (op === Op.Number) return { op, number: constants[a]! };
		if (op === Op.String) return { op, text: this.#tables.names[a]! };
		if (op === Op.Boolean || op === Op.Undefined || op === Op.Null)
			return { op, immediate: a };
		return undefined;
	}

	/** Emits a literal that another family's lowering found. */
	emitLiteral(literal: CapturedLiteral, position: number): number {
		if (literal.op === Op.Number) return this.number(literal.number, position);
		if (literal.op === Op.String)
			return this.emit(literal.op, position, this.propertyName(literal.text));
		return this.emit(literal.op, position, literal.immediate);
	}

	/** Repeats a constant or string of another function here, unless `value` is something else. */
	constantOf(owner: SsaBuilder, value: number, position: number): number | undefined {
		const literal = owner.literalOf(value);
		return literal === undefined ? undefined : this.emitLiteral(literal, position);
	}

	/** Completes a layout size whose slot count is discovered during lowering. */
	setNumber(instruction: number, value: number): void {
		const { rows, constants } = this.#draft;
		if (rows[instruction << Row.shift] !== Op.Number)
			throw new Error("expected a number");
		constants[rows[(instruction << Row.shift) + Row.a]!] = value;
	}

	operandList(values: ReadonlyArray<number>): number {
		const draft = this.#draft;
		const start = draft.operandCount;
		for (let entry = 0; entry < values.length; entry++) draft.addOperand(values[entry]!);
		return start;
	}

	operation(instruction: number): number {
		return this.#draft.rows[instruction << Row.shift]!;
	}

	/** The operands in the list of `instruction`, whose `b` and `c` hold its range. */
	operands(instruction: number): Array<number> {
		const { rows, operands } = this.#draft;
		const row = instruction << Row.shift;
		const start = rows[row + Row.b]!;
		return [...operands.subarray(start, start + rows[row + Row.c]!)];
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
			this.#tables.callees,
			key,
			ref,
		);
	}

	binding(key: string): number {
		return intern(
			(this.#bindingKeys ??= new Map<string, number>()),
			this.#tables.bindings,
			key,
			key,
		);
	}

	constantRef(ref: ConstantRef): number {
		return intern(
			(this.#constantKeys ??= new Map<string, number>()),
			this.#tables.constantRefs,
			`${ref.specifier ?? ""}\0${constantRefKind(ref)}\0${ref.name}\0${ref.local ?? ""}`,
			ref,
		);
	}

	closure(name: string): number {
		return this.#tables.closures.push(name) - 1;
	}

	vector(bindings: ReadonlyArray<string>): number {
		return this.#tables.vectors.push(bindings) - 1;
	}

	propertyName(text: string): number {
		return intern(
			(this.#nameKeys ??= new Map<string, number>()),
			this.#tables.names,
			text,
			text,
		);
	}

	literal(properties: ReadonlyArray<LiteralProperty>): number {
		return this.#tables.literals.push(properties) - 1;
	}

	jump(target: number, position: number): void {
		if (this.#terminated) return;
		this.emit(Op.Jump, position, target);
		this.#draft.addEdge(target, this.#current, 0);
		this.#leave(target, target);
	}

	branch(condition: number, then: number, otherwise: number, position: number): void {
		this.emit(Op.Branch, position, condition, then, otherwise);
		this.#draft.addEdge(then, this.#current, 0);
		this.#draft.addEdge(otherwise, this.#current, 1);
		this.#leave(then, otherwise);
	}

	write(variable: number, value: number): void {
		// A write emits nothing that would go on elsewhere, and what follows an ended block
		// may not change the values that it passed on.
		if (this.#terminated) this.switchTo(this.#unreachableBlock());
		this.#variables.define(this.#current, variable, value);
		// While entry is all there is, no search can have skipped over a write.
		if (this.#draft.blocks === 1) return;
		const { blockRows } = this.#draft;
		const row = this.#current * BlockRow.size;
		const isUnordered =
			blockRows[row + BuilderRow.isEntered] === 0 &&
			blockRows[row + BuilderRow.isDead] === 0;
		this.#variables.wrote(variable, ++this.#now, isUnordered);
	}

	/**
	 * Defines a variable nothing has read yet in the entry block, from anywhere in
	 * the lowering: every later read finds this definition through the entry block.
	 */
	writeAtEntry(variable: number, value: number): void {
		this.#variables.define(0, variable, value);
	}

	read(variable: number, position: number): number {
		const known = this.#variables.valueAt(this.#current, variable);
		return known === UNDEFINED
			? this.#walk(variable, this.#current, position, 0)
			: this.resolve(known);
	}

	/**
	 * Resolves `variable` at the end of `block`, then hands the value to the blocks
	 * waiting for it. Every operation that may throw in a protected body ends a block,
	 * so a long body is a chain of as many blocks; the walk keeps its own stack rather
	 * than recursing per block. A block waits for the value at the end of the one it has it
	 * from: its only predecessor, or the block that everything since the last write comes
	 * after. Any other join waits for its phi's inputs one edge at a time, as `joined` of them
	 * do already. Reads, phis and collapses happen in the order of Braun et al.'s recursive
	 * formulation, so the family comes out as that formulation builds it.
	 */
	#walk(variable: number, block: number, position: number, joined: number): number {
		const draft = this.#draft;
		const variables = this.#variables;
		let chained = 0;
		let at = block;
		for (;;) {
			let value = variables.valueAt(at, variable);
			if (value !== UNDEFINED) value = this.resolve(value);
			else if (draft.blockRows[at * BlockRow.size + BuilderRow.sealed] === 0) {
				value = this.#phi(at, position);
				this.#awaitSeal(at, variable, value);
				variables.define(at, variable, value);
			} else {
				const same = this.#unwrittenSince(variable, at);
				const edges = draft.blockRows[at * BlockRow.size + BlockRow.edges]!;
				const edge = draft.blockRows[at * BlockRow.size + BlockRow.firstEdge]!;
				if (same !== at || edges === 1) {
					// Keeping it in each block on the way to `same` would take as much as the phis did.
					if (same === at || at === block) {
						if (chained === waitingChain.length)
							waitingChain = grown(waitingChain, chained + 1);
						waitingChain[chained++] = at;
					}
					at = same === at ? draft.edgeRows[edge + EdgeRow.from]! : same;
					continue;
				}
				if (edges > 1) {
					const phi = this.#phi(at, position);
					variables.define(at, variable, phi);
					this.#waitForInputs(joined++, chained, at, phi, true);
					at = draft.edgeRows[edge + EdgeRow.from]!;
					continue;
				}
				// Only an unreachable block reads a variable no predecessor defined.
				value = this.#leading(at, Op.Undefined, position, 0);
				variables.define(at, variable, value);
			}
			for (;;) {
				const join = (joined - 1) * JoinRow.size;
				const below = joined === 0 ? 0 : waitingJoins[join + JoinRow.below]!;
				while (chained > below)
					variables.define(waitingChain[--chained]!, variable, value);
				if (joined === 0) return value;
				const phi = waitingJoins[join + JoinRow.phi]!;
				const row = phi << Row.shift;
				const { rows, edgeRows } = draft;
				const count = rows[row + Row.c]!;
				draft.inputs[rows[row + Row.b]! + count] = value;
				rows[row + Row.c] = count + 1;
				const edge = edgeRows[waitingJoins[join + JoinRow.edge]! + EdgeRow.next]!;
				if (edge !== NONE) {
					waitingJoins[join + JoinRow.edge] = edge;
					at = edgeRows[edge + EdgeRow.from]!;
					break;
				}
				joined--;
				value = this.#collapse(phi);
				if (waitingJoins[join + JoinRow.isDefined] === 1)
					variables.define(waitingJoins[join + JoinRow.block]!, variable, value);
			}
		}
	}

	/** Makes the join `block` wait for the inputs of `phi`, which has none yet, after `joined` others. */
	#waitForInputs(
		joined: number,
		chained: number,
		block: number,
		phi: number,
		isDefined: boolean,
	): void {
		const draft = this.#draft;
		const { blockRows, rows } = draft;
		const row = block * BlockRow.size;
		rows[(phi << Row.shift) + Row.b] = draft.addInputs(blockRows[row + BlockRow.edges]!);
		rows[(phi << Row.shift) + Row.c] = 0;
		const join = joined * JoinRow.size;
		if (join === waitingJoins.length) waitingJoins = grown(waitingJoins, join + 1);
		waitingJoins[join + JoinRow.block] = block;
		waitingJoins[join + JoinRow.phi] = phi;
		waitingJoins[join + JoinRow.edge] = blockRows[row + BlockRow.firstEdge]!;
		waitingJoins[join + JoinRow.below] = chained;
		waitingJoins[join + JoinRow.isDefined] = isDefined ? 1 : 0;
	}

	/** Has `phi` wait for its inputs until `block` is sealed, after those that do already. */
	#awaitSeal(block: number, variable: number, phi: number): void {
		const { rows, blockRows } = this.#draft;
		const row = block * BlockRow.size;
		rows[(phi << Row.shift) + Row.b] = variable;
		rows[(phi << Row.shift) + Row.c] = NONE;
		if (blockRows[row + BuilderRow.incomplete] === NONE)
			blockRows[row + BuilderRow.incomplete] = phi;
		else rows[(blockRows[row + BuilderRow.incompleteLast]! << Row.shift) + Row.c] = phi;
		blockRows[row + BuilderRow.incompleteLast] = phi;
	}

	#phi(block: number, position: number): number {
		this.#draft.unpackedPhis = true;
		return this.#leading(block, Op.Phi, position, 0);
	}

	/** An operation placed after the block's phis, valid wherever they are. */
	#leading(block: number, op: OpCode, position: number, a: number): number {
		const draft = this.#draft;
		const index = draft.add(op, a, 0, 0, position, NONE);
		const { rows, blockRows } = draft;
		const row = block * BlockRow.size;
		const phi = blockRows[row + BlockRow.lastPhi]!;
		if (phi === NONE) {
			const first = blockRows[row + BlockRow.first]!;
			if (first === NONE) blockRows[row + BlockRow.last] = index;
			else rows[(index << Row.shift) + Row.next] = first;
			blockRows[row + BlockRow.first] = index;
		} else {
			rows[(index << Row.shift) + Row.next] = rows[(phi << Row.shift) + Row.next]!;
			rows[(phi << Row.shift) + Row.next] = index;
			if (blockRows[row + BlockRow.last] === phi) blockRows[row + BlockRow.last] = index;
		}
		if (op === Op.Phi) blockRows[row + BlockRow.lastPhi] = index;
		return index;
	}

	#addPhiInputs(block: number, variable: number, phi: number): void {
		const { rows, blockRows, edgeRows } = this.#draft;
		const edge = blockRows[block * BlockRow.size + BlockRow.firstEdge]!;
		if (edge === NONE) {
			rows[(phi << Row.shift) + Row.c] = 0;
			return;
		}
		// The read that made the phi recorded it as the join's value; its forwarding
		// carries a collapse to that read's users.
		this.#waitForInputs(0, 0, block, phi, false);
		const position = rows[(phi << Row.shift) + Row.position]!;
		this.#walk(variable, edgeRows[edge + EdgeRow.from]!, position, 1);
	}

	/** Forwards a phi whose inputs are one value besides itself to that value. */
	#collapse(phi: number): number {
		const { rows, inputs } = this.#draft;
		const row = phi << Row.shift;
		const start = rows[row + Row.b]!;
		const end = start + rows[row + Row.c]!;
		let same: number = NONE;
		for (let at = start; at < end; at++) {
			const value = this.resolve(inputs[at]!);
			if (value === same || value === phi) continue;
			if (same !== NONE) {
				this.#watch(same, phi);
				this.#watch(value, phi);
				return phi;
			}
			same = value;
		}
		if (same === NONE) return phi;
		rows[row + Row.forward] = same + 1;
		const joins = this.#joins;
		if (joins !== undefined) {
			for (
				let link = joins.heads.get(phi) ?? NONE;
				link !== NONE;
				link = joins.links[link + 1]!
			)
				joins.pending.add(joins.links[link]!);
			joins.heads.delete(phi);
		}
		return same;
	}

	#watch(input: number, phi: number): void {
		if (this.#draft.rows[input << Row.shift] !== Op.Phi) return;
		this.#joins ??= { heads: new Map(), links: [], pending: new Set() };
		const { heads, links } = this.#joins;
		const link = links.length;
		links.push(phi, heads.get(input) ?? NONE);
		heads.set(input, link);
	}

	/** What stands for `value` now, after the phis that collapsed since. */
	resolve(value: number): number {
		const { rows } = this.#draft;
		const forward = rows[(value << Row.shift) + Row.forward]!;
		if (forward === 0) return value;
		let found = forward - 1;
		for (
			let next = rows[(found << Row.shift) + Row.forward]!;
			next !== 0;
			next = rows[(found << Row.shift) + Row.forward]!
		)
			found = next - 1;
		for (let at = value; at !== found;) {
			const next = rows[(at << Row.shift) + Row.forward]! - 1;
			rows[(at << Row.shift) + Row.forward] = found + 1;
			at = next;
		}
		return found;
	}

	#unreachableBlock(): number {
		const block = this.newBlock();
		this.seal(block);
		return block;
	}

	/**
	 * The first block on the way to `block` at whose end `variable` already had the value it
	 * has at the end of `block`, which is sealed and doesn't write it itself.
	 *
	 * The lowering fills a block once something enters it, so what lies between a block and its
	 * dominator is filled after the dominator ends and before the block is sealed. Without a
	 * write in that time none of them has one. The exception is a block among them that wasn't
	 * sealed by then, such as the start of a loop: what enters it later comes in between too, so
	 * nothing looks past it from there. What was filled before anything entered it doesn't fit
	 * that order either, so nothing skips the variables written there.
	 */
	#unwrittenSince(variable: number, block: number): number {
		if (this.#variables.isUnordered(variable)) return block;
		const { blockRows } = this.#draft;
		const row = block * BlockRow.size;
		const written = this.#variables.writtenBefore(
			variable,
			blockRows[row + BuilderRow.sealed]!,
		);
		const within = blockRows[row + BuilderRow.within]!;
		return this.#climb(block, within > written ? within : written);
	}

	/** Records the immediate dominator of `block`, or -1 if it isn't known. */
	#place(block: number, dominator: number): void {
		const { blockRows } = this.#draft;
		const row = block * BlockRow.size;
		blockRows[row + BuilderRow.parent] = dominator;
		if (dominator === NONE) return;
		// Two jumps of one length become one of twice that, as in a skew binary number.
		const above = dominator * BlockRow.size;
		const depth = blockRows[above + BuilderRow.depth]!;
		const jump = blockRows[above + BuilderRow.jump]!;
		blockRows[row + BuilderRow.depth] = depth + 1;
		blockRows[row + BuilderRow.jump] = dominator;
		if (jump === NONE) return;
		const middle = blockRows[jump * BlockRow.size + BuilderRow.depth]!;
		const next = blockRows[jump * BlockRow.size + BuilderRow.jump]!;
		const top = next === NONE ? 0 : blockRows[next * BlockRow.size + BuilderRow.depth]!;
		if (depth - middle === middle - top) blockRows[row + BuilderRow.jump] = next;
	}

	/** The last dominator going up from `block` that ended at `since` or later, as all before it have to. */
	#climb(block: number, since: number): number {
		const { blockRows } = this.#draft;
		for (;;) {
			const row = block * BlockRow.size;
			const jump = blockRows[row + BuilderRow.jump]!;
			const parent = blockRows[row + BuilderRow.parent]!;
			if (jump >= 0 && blockRows[jump * BlockRow.size + BuilderRow.ended]! >= since)
				block = jump;
			else if (
				parent >= 0 &&
				blockRows[parent * BlockRow.size + BuilderRow.ended]! >= since
			)
				block = parent;
			else return block;
		}
	}

	/** The nearest block that dominates both, or -1 if that isn't known. */
	#commonOf(one: number, other: number): number {
		const { blockRows } = this.#draft;
		while (one !== other) {
			if (one === NONE || other === NONE) return NONE;
			let first = blockRows[one * BlockRow.size + BuilderRow.ended]!;
			const second = blockRows[other * BlockRow.size + BuilderRow.ended]!;
			// A dominator ends before what it dominates.
			if (first < second) {
				[one, other] = [other, one];
			} else first = second;
			one = blockRows[this.#climb(one, first + 1) * BlockRow.size + BuilderRow.parent]!;
			if (one === UNPLACED) one = NONE;
		}
		return one;
	}

	/** Seals every block, collapses trivial phis to a fixed point and lays the family out. */
	finish(strict: boolean): FamilyIr {
		const draft = this.#draft;
		for (let block = 0; block < draft.blocks; block++)
			if (draft.blockRows[block * BlockRow.size + BuilderRow.sealed] === 0)
				this.seal(block);
		if (this.#joins?.pending.size) this.#settlePhis(this.#joins.pending);
		const header = this.#header;
		const ir = layOut(header, header.constructible && !strict, draft, this.#tables);
		draft.release();
		this.#variables.release();
		this.#joins = undefined;
		// The next family has them now, so a late use of this builder has to fail.
		(this.#draft as Draft | undefined) = undefined;
		(this.#variables as Variables | undefined) = undefined;
		return ir;
	}

	#settlePhis(pending: Set<number>): void {
		// Filling a join's inputs tries it once. Two distinct non-self inputs keep it
		// nontrivial until one forwards. With only self inputs, no other phi can change
		// the answer. Only forwarding a watched input can require another visit.
		const { rows } = this.#draft;
		for (const phi of pending) {
			pending.delete(phi);
			if (rows[(phi << Row.shift) + Row.forward] === 0) this.#collapse(phi);
		}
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

/** What a variable has in a block that doesn't define it. No operation has it for its index. */
const UNDEFINED = -(2 ** 31);

/** The blocks with one predecessor that a walk waits in, innermost last. */
let waitingChain = new Int32Array(64);
/**
 * The joins that a walk waits in for the value at the end of each predecessor, in edge order,
 * innermost last. That becomes the next input of the join's phi. Walks never nest, so all of
 * them share both.
 */
let waitingJoins = new Int32Array(16 * 5);
const JoinRow = {
	block: 0,
	phi: 1,
	/** The edge whose input is next. */
	edge: 2,
	/** How many blocks of the chain started waiting before the join did. */
	below: 3,
	/** Whether the collapsed phi becomes the value of the variable in the join. */
	isDefined: 4,
	size: 5,
} as const;

/** Where a row of `Variables` has what. */
const VariableRow = {
	/** The last block that defined it, or -1, and what it is there. */
	block: 0,
	value: 1,
	/** Whether other blocks define it, which the table then has. */
	isShared: 2,
	/** When it was last written, or 0. */
	written: 3,
	/** The writes before that: where they start in `times`, how many there are and fit. */
	writes: 4,
	writeCount: 5,
	writeRoom: 6,
	/** Whether something wrote it in a block that nothing had entered yet. */
	isUnordered: 7,
	shift: 3,
} as const;

/** Where an entry of the table of `Variables` has what. */
const Definition = { family: 0, block: 1, variable: 2, value: 3, shift: 2 } as const;
const SMALLEST_TABLE = 64;
/** Above this many integers a column goes with its family instead of waiting for the next one. */
const LARGEST_KEPT = 1 << 20;

/**
 * What the variables of one family are at the end of each block and when they were written, in
 * columns that the next family uses again. Most variables only have a value in one block at a
 * time, which their row has. The values in other blocks are in a hash table.
 */
class Variables {
	static readonly #idle: Array<Variables> = [];

	#rows = new Int32Array(64 << VariableRow.shift);
	#count = 0;
	#times = new Int32Array(64);
	#timeCount = 0;
	/**
	 * Tables of each power of two, one after another, of which the family uses the one that
	 * its definitions fill at most half. An entry of another family counts as empty, so
	 * nothing has to clear them.
	 */
	#tables = new Int32Array((2 * SMALLEST_TABLE) << Definition.shift);
	#tableSize = SMALLEST_TABLE;
	#definitions = 0;
	#family = 0;

	/** Families nest, so each open one has its own. */
	static take(): Variables {
		const variables = Variables.#idle.pop() ?? new Variables();
		variables.#count = 0;
		variables.#timeCount = 0;
		variables.#tableSize = SMALLEST_TABLE;
		variables.#definitions = 0;
		variables.#family++;
		return variables;
	}

	/** Hands the columns to the next family. Nothing may use the variables after this. */
	release(): void {
		if (
			this.#rows.length <= LARGEST_KEPT &&
			this.#times.length <= LARGEST_KEPT &&
			this.#tables.length <= LARGEST_KEPT &&
			this.#family < 2 ** 30
		)
			Variables.#idle.push(this);
	}

	add(): number {
		const row = this.#count << VariableRow.shift;
		if (row === this.#rows.length) this.#rows = grown(this.#rows, row + 1);
		const rows = this.#rows;
		rows[row + VariableRow.block] = NONE;
		rows[row + VariableRow.value] = UNDEFINED;
		rows[row + VariableRow.isShared] = 0;
		rows[row + VariableRow.written] = 0;
		rows[row + VariableRow.writes] = 0;
		rows[row + VariableRow.writeCount] = 0;
		rows[row + VariableRow.writeRoom] = 0;
		rows[row + VariableRow.isUnordered] = 0;
		return this.#count++;
	}

	/** What `variable` is at the end of `block`, or `UNDEFINED`. */
	valueAt(block: number, variable: number): number {
		const rows = this.#rows;
		const row = variable << VariableRow.shift;
		if (rows[row + VariableRow.block] === block) return rows[row + VariableRow.value]!;
		if (rows[row + VariableRow.isShared] === 0) return UNDEFINED;
		const entry = this.#entryOf(block, variable);
		return this.#tables[entry + Definition.family] === this.#family
			? this.#tables[entry + Definition.value]!
			: UNDEFINED;
	}

	define(block: number, variable: number, value: number): void {
		const rows = this.#rows;
		const row = variable << VariableRow.shift;
		const last = rows[row + VariableRow.block]!;
		if (last !== block) {
			if (last !== NONE) {
				rows[row + VariableRow.isShared] = 1;
				this.#share(last, variable, rows[row + VariableRow.value]!);
			}
			rows[row + VariableRow.block] = block;
		}
		rows[row + VariableRow.value] = value;
	}

	#share(block: number, variable: number, value: number): void {
		const entry = this.#entryOf(block, variable);
		const tables = this.#tables;
		tables[entry + Definition.value] = value;
		if (tables[entry + Definition.family] === this.#family) return;
		tables[entry + Definition.family] = this.#family;
		tables[entry + Definition.block] = block;
		tables[entry + Definition.variable] = variable;
		if (++this.#definitions * 2 > this.#tableSize) this.#enlarge();
	}

	/** Where the table has the definition of `variable` in `block`, or where it would go. */
	#entryOf(block: number, variable: number): number {
		const tables = this.#tables;
		const size = this.#tableSize;
		const hash = Math.imul(block, 0x9e3779b1) ^ Math.imul(variable, 0x85ebca6b);
		for (let at = hash ^ (hash >>> 15); ; at++) {
			const entry = (size + (at & (size - 1))) << Definition.shift;
			if (
				tables[entry + Definition.family] !== this.#family ||
				(tables[entry + Definition.block] === block &&
					tables[entry + Definition.variable] === variable)
			)
				return entry;
		}
	}

	#enlarge(): void {
		const from = this.#tableSize;
		this.#tableSize = from * 2;
		if ((from * 4) << Definition.shift > this.#tables.length)
			this.#tables = grown(this.#tables, (from * 4) << Definition.shift);
		const tables = this.#tables;
		for (let at = from; at < from * 2; at++) {
			const old = at << Definition.shift;
			if (tables[old + Definition.family] !== this.#family) continue;
			const entry = this.#entryOf(
				tables[old + Definition.block]!,
				tables[old + Definition.variable]!,
			);
			for (let field = 0; field < 1 << Definition.shift; field++)
				tables[entry + field] = tables[old + field]!;
		}
	}

	/** Records that `variable` was written, at a time after all writes before it. */
	wrote(variable: number, time: number, isUnordered: boolean): void {
		const row = variable << VariableRow.shift;
		const before = this.#rows[row + VariableRow.written]!;
		if (before !== 0) this.#keepWrite(row, before);
		this.#rows[row + VariableRow.written] = time;
		if (isUnordered) this.#rows[row + VariableRow.isUnordered] = 1;
	}

	#keepWrite(row: number, time: number): void {
		const rows = this.#rows;
		const count = rows[row + VariableRow.writeCount]!;
		if (count === rows[row + VariableRow.writeRoom]) {
			const start = rows[row + VariableRow.writes]!;
			const room = Math.max(4, count * 2);
			const moved = this.#timeCount;
			this.#timeCount += room;
			if (this.#timeCount > this.#times.length)
				this.#times = grown(this.#times, this.#timeCount);
			this.#times.copyWithin(moved, start, start + count);
			rows[row + VariableRow.writes] = moved;
			rows[row + VariableRow.writeRoom] = room;
		}
		this.#times[rows[row + VariableRow.writes]! + count] = time;
		rows[row + VariableRow.writeCount] = count + 1;
	}

	isUnordered(variable: number): boolean {
		return this.#rows[(variable << VariableRow.shift) + VariableRow.isUnordered] === 1;
	}

	/** The last time before `end` that `variable` was written, or 0. */
	writtenBefore(variable: number, end: number): number {
		const rows = this.#rows;
		const row = variable << VariableRow.shift;
		const last = rows[row + VariableRow.written]!;
		if (last < end) return last;
		const start = rows[row + VariableRow.writes]!;
		let low = start;
		let high = start + rows[row + VariableRow.writeCount]!;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (this.#times[middle]! < end) low = middle + 1;
			else high = middle;
		}
		return low === start ? 0 : this.#times[low - 1]!;
	}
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
