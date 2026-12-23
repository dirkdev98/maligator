import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { fresh } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";

/**
 * A family's dominator tree, laid out so that a dominance query is two comparisons:
 * the blocks a reachable block dominates are those whose `start` lies in its own
 * [`start`, `end`). Unreachable blocks have zero for both, so they dominate and are
 * dominated by nothing but themselves.
 */
export interface DominatorTree {
	/** How many blocks the entry block reaches, itself included. */
	readonly reachable: number;
	readonly start: Int32Array;
	readonly end: Int32Array;
}

/** Whether every path from the entry block to `block` passes `dominator`. */
export function dominates(
	tree: DominatorTree,
	dominator: number,
	block: number,
): boolean {
	const at = tree.start[block]!;
	return (
		dominator === block || (tree.start[dominator]! <= at && at < tree.end[dominator]!)
	);
}

/**
 * Per block, the nearest other block that dominates it, or -1 for the entry block and for
 * those it doesn't reach.
 */
export function immediateDominators(tree: DominatorTree): Int32Array {
	const { reachable, start, end } = tree;
	const inOrder = new Int32Array(reachable + 1);
	for (let block = 0; block < start.length; block++) inOrder[start[block]!] = block;
	const parents = new Int32Array(start.length).fill(-1);
	for (let at = 2; at <= reachable; at++) {
		let parent = inOrder[at - 1]!;
		while (end[parent]! <= at) parent = parents[parent]!;
		parents[inOrder[at]!] = parent;
	}
	return parents;
}

/**
 * The dominator tree of `ir`'s blocks, by the Semi-NCA algorithm: Lengauer and
 * Tarjan's semidominators with path compression, then each block's immediate
 * dominator as the nearest common ancestor of its DFS parent and its semidominator
 * in the tree built so far. That costs O(E log V) plus, per block, the tree distance
 * from its DFS parent up to its immediate dominator.
 *
 * Cooper, Harvey and Kennedy's simpler iteration intersects the dominator chains of
 * every predecessor of every block instead, which is quadratic where it matters most:
 * the handler of a protected body N blocks long, which every block that may throw
 * reaches, has N predecessors along a chain N deep.
 */
export function dominatorTree(
	ir: Pick<FamilyIr, "blocks" | "blockStart" | "op" | "a" | "b" | "c">,
	alloc: Allocator = fresh,
): DominatorTree {
	const { blocks, blockStart, op, a, b, c } = ir;
	// Vertices are blocks numbered from 1 in DFS preorder, so that 0 means none.
	const number = alloc.int32(blocks);
	const vertex = alloc.int32(blocks + 1);
	// A vertex's DFS parent, until the last step below replaces it.
	const idom = alloc.int32(blocks + 1);
	// Each vertex's predecessors as a list of edge IDs: edge k out of vertex v is 2v + k.
	const firstPredecessor = alloc.int32(blocks + 1);
	const nextPredecessor = alloc.int32(2 * blocks + 2);
	// Entries are 2 * block + the next edge to take out of it. A block leaves the stack
	// as it takes its last edge, since nothing remains to do once that subtree is done.
	const stack = alloc.int32(blocks);
	number[0] = 1;
	vertex[1] = 0;
	stack[0] = 0;
	let count = 1;
	for (let depth = 1; depth > 0;) {
		const entry = stack[--depth]!;
		const block = entry >>> 1;
		const edge = entry & 1;
		const last = blockStart[block + 1]! - 1;
		const kind = op[last]!;
		let target: number;
		if (kind === Op.Jump) target = a[last]!;
		else if (kind === Op.Branch || kind === Op.Check) {
			target = edge === 0 ? b[last]! : c[last]!;
			if (edge === 0) stack[depth++] = entry + 1;
		} else continue;
		if (number[target] === 0) {
			number[target] = ++count;
			vertex[count] = target;
			idom[count] = number[block]!;
			stack[depth++] = target * 2;
		}
		const to = number[target]!;
		const id = number[block]! * 2 + edge;
		nextPredecessor[id] = firstPredecessor[to]!;
		firstPredecessor[to] = id;
	}

	// The forest of processed vertices: `ancestor` links each to an ancestor, or is 0
	// at a root, and `label` holds the vertex of least semidominator on that path.
	const semi = alloc.int32(count + 1);
	const label = alloc.int32(count + 1);
	const ancestor = alloc.int32(count + 1);
	/**
	 * Links each vertex on the path from `v` up to its root to that root directly,
	 * keeping in its `label` the vertex of least semidominator it skips, itself included.
	 */
	const compress = (v: number) => {
		let top = 0;
		for (let at = v; ancestor[ancestor[at]!] !== 0; at = ancestor[at]!) stack[top++] = at;
		// From the root down, so that each vertex reads its already compressed ancestor.
		while (top > 0) {
			const at = stack[--top]!;
			const above = ancestor[at]!;
			if (semi[label[above]!]! < semi[label[at]!]!) label[at] = label[above]!;
			ancestor[at] = ancestor[above]!;
		}
	};
	for (let w = count; w > 1; w--) {
		let least = idom[w]!;
		for (let id = firstPredecessor[w]!; id !== 0; id = nextPredecessor[id]!) {
			const v = id >>> 1;
			// Only vertices after `w` are processed; any other is its own candidate.
			let candidate = v;
			if (ancestor[v] !== 0) {
				compress(v);
				candidate = semi[label[v]!]!;
			}
			if (candidate < least) least = candidate;
		}
		semi[w] = least;
		label[w] = w;
		ancestor[w] = idom[w]!;
	}
	for (let w = 2; w <= count; w++) {
		let dominator = idom[w]!;
		while (dominator > semi[w]!) dominator = idom[dominator]!;
		idom[w] = dominator;
	}

	// An immediate dominator precedes the vertices it dominates in DFS preorder, so a
	// backward pass sums subtree sizes into `end` and a forward pass hands each child
	// its parent's next free position, kept in `label`.
	const start = alloc.int32(blocks);
	const end = alloc.int32(blocks);
	for (let w = count; w > 1; w--) {
		const size = end[vertex[w]!]! + 1;
		end[vertex[w]!] = size;
		end[vertex[idom[w]!]!]! += size;
	}
	start[0] = 1;
	end[0] = count + 1;
	label[1] = 2;
	for (let w = 2; w <= count; w++) {
		const block = vertex[w]!;
		const at = label[idom[w]!]!;
		label[idom[w]!] = at + end[block]!;
		label[w] = at + 1;
		start[block] = at;
		end[block] = at + end[block]!;
	}
	return { reachable: count, start, end };
}
