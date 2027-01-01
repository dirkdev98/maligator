import { isConstant, mayThrow, Op, OPERAND_SHAPE, OperandColumn } from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";

/** Adds blocks and operations to the graph of a function that gets the bodies of others. */
export class GraphWriter {
	readonly graph: Graph;
	/** Per handler, the block that goes on with a value however it was thrown. */
	readonly #caught = new Map<number, number>();

	constructor(graph: Graph) {
		this.graph = graph;
	}

	/**
	 * Has `place` put a body in the place of a call that a handler surrounds, where `block`
	 * ends for now, and return the block that goes on after it. Whatever throws in the body
	 * reaches the handler. `rest` is what follows the call: constants, which the handler may
	 * read as well, and the `Check`.
	 */
	placeProtected(
		block: number,
		call: number,
		rest: ReadonlyArray<number>,
		place: (body: Array<number>) => Array<number>,
	): void {
		const { b, blocks, c, op, position } = this.graph;
		const check = rest.at(-1)!;
		const [next, handler] = [b[check]!, c[check]!];
		const body = blocks[block]!;
		body.push(...rest.slice(0, -1));
		const first = blocks.length;
		const goesOn = this.jump(next, position[check]!, []);
		place(body).push(goesOn);
		const placed = blocks.length;
		this.#protect(block, block, handler, position[call]!);
		for (let at = first; at < placed; at++)
			this.#protect(at, block, handler, position[call]!);
		const returning: Array<number> = [];
		const throwing: Array<number> = [];
		for (let at = block; at < blocks.length; at = Math.max(at + 1, first)) {
			const last = blocks[at]!.at(-1)!;
			if (last === goesOn) returning.push(at);
			else if (op[last] === Op.Check && c[last] === handler) throwing.push(at);
		}
		this.#leaveFrom(returning, block, 0, next);
		this.#leaveFrom(throwing, block, 1, handler);
	}

	/**
	 * Ends the block `at` after each operation that may throw, for the handler around the call
	 * that `caller` made.
	 */
	#protect(at: number, caller: number, handler: number, call: number): void {
		const { op, a, blocks, position } = this.graph;
		let from = blocks[at]!;
		for (let entry = 0; entry < from.length; entry++) {
			const index = from[entry]!;
			if (op[index] === Op.Throw) {
				from[entry] = this.#throws(caller, handler, position[index]!, a[index]!);
				return;
			}
			if (!mayThrow(op[index]!)) continue;
			let end = entry + 1;
			while (isConstant(op[from[end]!]!)) end++;
			if (op[from[end]!] === Op.Check) return;
			const next = this.newBlock();
			const rest = blocks[next]!;
			rest.push(...from.splice(entry + 1));
			from.push(this.operation(Op.Check, call, 0, next, handler));
			from = rest;
			entry = -1;
		}
	}

	/** The jump that a `throw` of `value` becomes when `handler` surrounds the call in `caller`. */
	#throws(caller: number, handler: number, position: number, value: number): number {
		const { a, blocks, op } = this.graph;
		const first = blocks[handler]![0]!;
		if (op[first] !== Op.Jump) {
			const target = this.#takes(handler);
			return this.jump(target, position, [value, ...this.#passed(caller, 1, handler)]);
		}
		// The values that differ per place the handler is entered from come through a block
		// that only passes them on.
		const target = this.#takes(a[first]!);
		return this.jump(target, position, [value, ...this.#passed(handler, 0, a[first]!)]);
	}

	/** What the phis of `target` get by a way out of `from`. */
	#passed(from: number, slot: number, target: number): Array<number> {
		const { b, blocks, edges, op, operands, phiInputs } = this.graph;
		const edge = edges[target]!.findIndex(
			(way) => way.from === from && way.slot === slot,
		);
		const jump = blocks[from]!.at(-1)!;
		return blocks[target]!.filter((index) => op[index] === Op.Phi).map(
			(phi, at) => phiInputs.get(phi)?.[edge] ?? operands[b[jump]! + at]!,
		);
	}

	/**
	 * Has the phis of `target` that take their inputs by its edges get from each block of `from`
	 * what they got from `block` by a way out that this one lost.
	 */
	#leaveFrom(
		from: ReadonlyArray<number>,
		block: number,
		slot: number,
		target: number,
	): void {
		const { blocks, edges, phiInputs } = this.graph;
		const ways = edges[target]!;
		const edge = ways.findIndex((way) => way.from === block && way.slot === slot);
		if (edge < 0) return;
		ways.splice(edge, 1, ...from.map((each) => ({ from: each, slot })));
		for (const phi of blocks[target]!) {
			const inputs = phiInputs.get(phi);
			inputs?.splice(edge, 1, ...from.map(() => inputs[edge]!));
		}
	}

	/**
	 * Where a handler goes on with what it caught, followed by the values its own phis
	 * give. A handler starts by taking the exception that a failed operation left, and a
	 * `throw` in a placed body leaves none: it passes its value, as one in the function itself
	 * does.
	 */
	#takes(handler: number): number {
		const known = this.#caught.get(handler);
		if (known !== undefined) return known;
		const { blocks, op, phiInputs, position } = this.graph;
		const target = this.newBlock();
		const body = blocks[handler]!;
		const at = body.findIndex((index) => op[index] === Op.Exception);
		const exception = body[at]!;
		const phis = body.slice(0, at);
		const entered = phis.map((phi) => {
			const taken = this.operation(Op.Phi, position[phi]!);
			const inputs = phiInputs.get(phi);
			if (inputs !== undefined) phiInputs.set(taken, inputs);
			phiInputs.delete(phi);
			return taken;
		});
		const taken = this.operation(Op.Exception, position[exception]!);
		op[exception] = Op.Phi;
		blocks[target] = [exception, ...phis, ...body.slice(at + 1)];
		blocks[handler] = [
			...entered,
			taken,
			this.jump(target, position[exception]!, [taken, ...entered]),
		];
		this.#caught.set(handler, target);
		return target;
	}

	newBlock(): number {
		this.graph.edges.push([]);
		return this.graph.blocks.push([]) - 1;
	}

	operation(op: number, position: number, a = 0, b = 0, c = 0): number {
		const graph = this.graph;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	}

	/** Adds operation `index` of `ir` with what `valueOf` has for each of the values that it reads. */
	copy(ir: FamilyIr, index: number, valueOf: (value: number) => number): number {
		const [op, a, b, c] = [ir.op[index]!, ir.a[index]!, ir.b[index]!, ir.c[index]!];
		const shape = OPERAND_SHAPE[op]!;
		let first = b;
		if ((shape & OperandColumn.list) !== 0) {
			first = this.graph.operands.length;
			for (let entry = b; entry < b + c; entry++)
				this.graph.operands.push(valueOf(ir.operands[entry]!));
		} else if ((shape & OperandColumn.b) !== 0) first = valueOf(b);
		return this.operation(
			op,
			ir.position[index]!,
			(shape & OperandColumn.a) !== 0 ? valueOf(a) : a,
			first,
			(shape & OperandColumn.c) !== 0 ? valueOf(c) : c,
		);
	}

	jump(target: number, position: number, values: ReadonlyArray<number>): number {
		const first = this.graph.operands.length;
		this.graph.operands.push(...values);
		return this.operation(Op.Jump, position, target, first, values.length);
	}
}
