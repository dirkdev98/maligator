import { forEachValueOperand, Op } from "./ir.ts";
import type { Graph, OperandSlot } from "./ir.ts";

/**
 * Rewrites every read of a value that other blocks define again to the definition
 * reaching it, after Braun et al.: a block with one predecessor reads what that
 * predecessor ends with, and a join gets a phi, which collapses when its inputs are
 * one value. Returns where each collapsed phi forwards to.
 *
 * `definitions` has per value the blocks besides its own that end with another value in its
 * place. That can be one that has definitions too, if its own block comes before.
 */
export function readReaching(
	graph: Graph,
	definitions: ReadonlyMap<number, Map<number, number>>,
	fail: (message: string) => never,
): (value: number) => number {
	const { op, a, b, c, position, operands, blocks, phiInputs } = graph;
	const home = new Int32Array(op.length).fill(-1);
	// An edge from a block that nothing reaches brings no value.
	const isReached = new Uint8Array(blocks.length);
	const reached = [0];
	isReached[0] = 1;
	/** Per block: where its edges start in the columns that follow, once they are counted. */
	const edgeStart = new Int32Array(blocks.length + 1);
	const reach = (target: number) => {
		edgeStart[target + 1]!++;
		if (isReached[target] === 1) return;
		isReached[target] = 1;
		reached.push(target);
	};
	for (const from of reached) {
		const body = blocks[from]!;
		for (let entry = 0; entry < body.length; entry++) home[body[entry]!] = from;
		forEachTarget(graph, from, reach);
	}
	for (let block = 0; block < blocks.length; block++)
		edgeStart[block + 1]! += edgeStart[block]!;
	const edgeFrom = new Int32Array(edgeStart[blocks.length]!);
	const edgeSlot = new Uint8Array(edgeFrom.length);
	const filled = edgeStart.slice();
	for (let from = 0; from < blocks.length; from++)
		if (isReached[from] === 1)
			forEachTarget(graph, from, (target, slot) => {
				const edge = filled[target]!++;
				edgeFrom[edge] = from;
				edgeSlot[edge] = slot;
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
		a.push(0);
		b.push(0);
		c.push(0);
		position.push(position[value] ?? 0);
		const phi = op.push(Op.Phi) - 1;
		phis.set(phi, block);
		phiInputs.set(phi, []);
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
				const first = edgeStart[at]!;
				const incoming = edgeStart[at + 1]! - first;
				if (incoming === 0) fail(`v${value} is undefined on a path into block ${at}`);
				const phi = incoming === 1 ? -1 : newPhi(value, at);
				if (phi >= 0) known.set(at, phi);
				waitingBlocks.push(at);
				waitingPhis.push(phi);
				at = edgeFrom[first]!;
				continue;
			}
			for (;;) {
				const top = waitingBlocks.length - 1;
				if (top < 0) return reaching;
				const waiting = waitingBlocks[top]!;
				const phi = waitingPhis[top]!;
				if (phi >= 0) {
					const inputs = phiInputs.get(phi)!;
					const next = edgeStart[waiting]! + inputs.push(reaching);
					if (next < edgeStart[waiting + 1]!) {
						at = edgeFrom[next]!;
						break;
					}
					reaching = phi;
				} else known.set(waiting, reaching);
				waitingBlocks.pop();
				waitingPhis.pop();
			}
		}
	};

	const isRedefined = new Uint8Array(home.length);
	for (const value of definitions.keys()) isRedefined[value] = 1;
	for (const value of [...definitions.keys()].sort((one, other) => one - other)) {
		const redefined = definitions.get(value)!;
		for (const [block, by] of redefined)
			if (isReached[block] === 1 && isRedefined[by] === 1)
				redefined.set(block, atEnd(by, block));
	}
	let reader = 0;
	const read = (value: number, slot: OperandSlot) => {
		if (isRedefined[value] !== 1) return;
		const reaching = atEnd(value, home[reader]!);
		if (typeof slot === "string") graph[slot][reader] = reaching;
		else operands[slot.list] = reaching;
	};
	for (const block of reached) {
		const body = blocks[block]!;
		for (let entry = 0; entry < body.length; entry++) {
			reader = body[entry]!;
			forEachValueOperand(graph, reader, read);
		}
	}

	for (let changed = true; changed;) {
		changed = false;
		for (const phi of phis.keys()) {
			if (forward.has(phi)) continue;
			let same = -1;
			let trivial = true;
			for (const input of phiInputs.get(phi)!) {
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
	const joined = new Map<number, Array<number>>();
	for (const [phi, block] of phis) {
		if (forward.has(phi)) {
			phiInputs.delete(phi);
			continue;
		}
		const inputs = phiInputs.get(phi)!;
		inputs.forEach((input, entry) => (inputs[entry] = find(input)));
		const others = joined.get(block);
		if (others === undefined) joined.set(block, [phi]);
		else others.push(phi);
	}
	for (const [block, added] of joined) {
		const body = blocks[block]!;
		let first = 0;
		while (op[body[first]!] === Op.Phi) first++;
		blocks[block] = [...body.slice(0, first), ...added, ...body.slice(first)];
		// Compact lists the inputs of the new phis by these edges.
		graph.edges[block] = [];
		for (let edge = edgeStart[block]!; edge < edgeStart[block + 1]!; edge++)
			graph.edges[block].push({ from: edgeFrom[edge]!, slot: edgeSlot[edge]! });
	}
	return find;
}

/** Calls `visit` with each block that `from` leads to, and which way out of `from` that is. */
function forEachTarget(
	{ op, a, b, c, blocks }: Graph,
	from: number,
	visit: (target: number, slot: number) => void,
): void {
	const last = blocks[from]!.at(-1)!;
	if (op[last] === Op.Jump) visit(a[last]!, 0);
	else if (op[last] === Op.Branch || op[last] === Op.Check) {
		visit(b[last]!, 0);
		visit(c[last]!, 1);
	}
}
