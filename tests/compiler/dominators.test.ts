import { expect, test } from "vitest";
import {
	dominates,
	dominatorTree,
	immediateDominators,
} from "../../src/compiler/dominators.ts";
import { Op } from "../../src/compiler/ir.ts";

/** A seeded generator, so a failure names a graph that reproduces. */
function random(seed: number): (bound: number) => number {
	let state = seed >>> 0;
	return (bound) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return (state >>> 8) % bound;
	};
}

/**
 * A graph of one terminator per block, each a return, jump, branch or check to any
 * block but the entry. That gives unreachable blocks, self loops, branches with one
 * target twice, and loops entered in the middle, as resumption points make them.
 */
function randomGraph(next: (bound: number) => number, blocks: number) {
	const op = new Uint8Array(blocks);
	const a = new Int32Array(blocks);
	const b = new Int32Array(blocks);
	const c = new Int32Array(blocks);
	const target = () => (blocks === 1 ? 0 : 1 + next(blocks - 1));
	for (let block = 0; block < blocks; block++) {
		const kind = next(10);
		if (kind === 0) op[block] = Op.Return;
		else if (kind < 4) {
			op[block] = Op.Jump;
			a[block] = target();
		} else {
			op[block] = kind < 7 ? Op.Branch : Op.Check;
			b[block] = target();
			c[block] = target();
		}
	}
	const blockStart = Int32Array.from({ length: blocks + 1 }, (_, block) => block);
	return { blocks, blockStart, op, a, b, c };
}

/** The blocks the entry reaches along paths that avoid `avoided`. */
function reachedAvoiding(graph: ReturnType<typeof randomGraph>, avoided: number) {
	const reached = new Uint8Array(graph.blocks);
	if (avoided === 0) return reached;
	const work = [0];
	reached[0] = 1;
	while (work.length > 0) {
		const block = work.pop()!;
		const targets =
			graph.op[block] === Op.Jump
				? [graph.a[block]!]
				: graph.op[block] === Op.Return
					? []
					: [graph.b[block]!, graph.c[block]!];
		for (const target of targets)
			if (reached[target] === 0 && target !== avoided) {
				reached[target] = 1;
				work.push(target);
			}
	}
	return reached;
}

test("a block dominates exactly the blocks the entry reaches only through it", () => {
	const next = random(1);
	const wrong: Array<string> = [];
	for (let round = 0; round < 3_000 && wrong.length === 0; round++) {
		const graph = randomGraph(next, 1 + next(round % 10 === 0 ? 40 : 10));
		const tree = dominatorTree(graph);
		const reached = reachedAvoiding(graph, -1);
		expect(tree.reachable).toBe(reached.reduce((sum, bit) => sum + bit, 0));
		for (let dominator = 0; dominator < graph.blocks; dominator++) {
			const avoiding = reachedAvoiding(graph, dominator);
			for (let block = 0; block < graph.blocks; block++) {
				// An unreachable block dominates, and is dominated by, only itself.
				const expected =
					block === dominator ||
					(reached[dominator] === 1 && reached[block] === 1 && avoiding[block] === 0);
				if (dominates(tree, dominator, block) !== expected)
					wrong.push(`round ${round}: dominates(${dominator}, ${block}) !== ${expected}`);
			}
		}
	}
	expect(wrong).toEqual([]);
});

test("every other block that dominates a block dominates its immediate dominator", () => {
	const next = random(2);
	for (let round = 0; round < 500; round++) {
		const graph = randomGraph(next, 1 + next(12));
		const tree = dominatorTree(graph);
		const parents = immediateDominators(tree);
		expect(parents).toHaveLength(graph.blocks);
		for (let block = 0; block < graph.blocks; block++) {
			const parent = parents[block]!;
			const others = [...tree.start.keys()].filter(
				(other) => other !== block && dominates(tree, other, block),
			);
			expect(others.includes(parent)).toBe(others.length > 0);
			if (others.length === 0) expect(parent).toBe(-1);
			expect(others.every((other) => dominates(tree, other, parent))).toBe(true);
		}
	}
});
