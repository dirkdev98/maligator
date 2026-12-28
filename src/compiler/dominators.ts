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
	const rows = alloc.int32((blocks + 1) << Vertex.shift);
	// Entries are 2 * block + the next edge to take out of it. A block leaves the stack
	// as it takes its last edge, since nothing remains to do once that subtree is done.
	const stack = alloc.int32(blocks);
	number[0] = 1;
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
			rows[(count << Vertex.shift) + Vertex.block] = target;
			rows[(count << Vertex.shift) + Vertex.idom] = number[block]!;
			stack[depth++] = target * 2;
		}
		const to = (number[target]! << Vertex.shift) + Vertex.firstPredecessor;
		const id = (number[block]! << Vertex.shift) + Vertex.edges + edge;
		rows[id] = rows[to]!;
		rows[to] = id;
	}

	for (let w = count; w > 1; w--) {
		const row = w << Vertex.shift;
		const parent = rows[row + Vertex.idom]!;
		let least = parent;
		for (let id = rows[row + Vertex.firstPredecessor]!; id !== 0; id = rows[id]!) {
			const v = id >>> Vertex.shift;
			// Only vertices after `w` are processed; any other is its own candidate.
			let candidate = v;
			if (rows[(v << Vertex.shift) + Vertex.ancestor] !== 0) {
				compress(rows, stack, v);
				const label = rows[(v << Vertex.shift) + Vertex.label]!;
				candidate = rows[(label << Vertex.shift) + Vertex.semi]!;
			}
			if (candidate < least) least = candidate;
		}
		rows[row + Vertex.semi] = least;
		rows[row + Vertex.label] = w;
		rows[row + Vertex.ancestor] = parent;
	}
	for (let w = 2; w <= count; w++) {
		const row = w << Vertex.shift;
		const semi = rows[row + Vertex.semi]!;
		let dominator = rows[row + Vertex.idom]!;
		while (dominator > semi) dominator = rows[(dominator << Vertex.shift) + Vertex.idom]!;
		rows[row + Vertex.idom] = dominator;
	}

	// An immediate dominator precedes the vertices it dominates in DFS preorder, so a
	// backward pass sums subtree sizes into `end` and a forward pass hands each child
	// its parent's next free position, kept in `label`.
	const start = alloc.int32(blocks);
	const end = alloc.int32(blocks);
	const blockOf = (w: number) => rows[(w << Vertex.shift) + Vertex.block]!;
	for (let w = count; w > 1; w--) {
		const size = end[blockOf(w)]! + 1;
		end[blockOf(w)] = size;
		end[blockOf(rows[(w << Vertex.shift) + Vertex.idom]!)]! += size;
	}
	start[0] = 1;
	end[0] = count + 1;
	rows[(1 << Vertex.shift) + Vertex.label] = 2;
	for (let w = 2; w <= count; w++) {
		const row = w << Vertex.shift;
		const block = rows[row + Vertex.block]!;
		const above = (rows[row + Vertex.idom]! << Vertex.shift) + Vertex.label;
		const at = rows[above]!;
		rows[above] = at + end[block]!;
		rows[row + Vertex.label] = at + 1;
		start[block] = at;
		end[block] = at + end[block]!;
	}
	return { reachable: count, start, end };
}

/** Where the row of a vertex has what. All of them start as 0. */
const Vertex = {
	block: 0,
	/** Its DFS parent, until its immediate dominator replaces that. */
	idom: 1,
	semi: 2,
	/** The vertex of least semidominator on the path to `ancestor`. */
	label: 3,
	/** An ancestor in the forest of processed vertices, or 0 at a root. */
	ancestor: 4,
	/** The first edge into it, as where the row that the edge leaves has it. */
	firstPredecessor: 5,
	/** For each of its two edges, the next one into the same vertex. */
	edges: 6,
	shift: 3,
} as const;

/**
 * Links each vertex on the path from `v` up to its root to that root directly, keeping in its
 * `label` the vertex of least semidominator it skips, itself included.
 */
function compress(rows: Int32Array, stack: Int32Array, v: number): void {
	const ancestorOf = (w: number) => rows[(w << Vertex.shift) + Vertex.ancestor]!;
	const semiOf = (w: number) =>
		rows[(rows[(w << Vertex.shift) + Vertex.label]! << Vertex.shift) + Vertex.semi]!;
	let top = 0;
	for (let at = v; ancestorOf(ancestorOf(at)) !== 0; at = ancestorOf(at))
		stack[top++] = at;
	// From the root down, so that each vertex reads its already compressed ancestor.
	while (top > 0) {
		const at = stack[--top]!;
		const above = ancestorOf(at);
		if (semiOf(above) < semiOf(at))
			rows[(at << Vertex.shift) + Vertex.label] =
				rows[(above << Vertex.shift) + Vertex.label]!;
		rows[(at << Vertex.shift) + Vertex.ancestor] = ancestorOf(above);
	}
}
