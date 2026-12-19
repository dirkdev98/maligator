import { describe, expect, test } from "vitest";
import { refreshFacts, solveFacts } from "../../src/compiler/facts.ts";
import type { FactGraph, FactSolution } from "../../src/compiler/facts.ts";

/**
 * Every state of a three-node reachability problem: six possible edges and a seed
 * per node, so 512 states and every old/new pair between them. A node holds when
 * it reaches a seeded node, which makes cycles justify each other and exposes a
 * solver that keeps a cycle's old answer.
 */
const NODES = ["a", "b", "c"] as const;
const ORDERS = [
	["a", "b", "c"],
	["a", "c", "b"],
	["b", "a", "c"],
	["b", "c", "a"],
	["c", "a", "b"],
	["c", "b", "a"],
] as const;

interface ReachState {
	readonly graph: FactGraph<boolean>;
	readonly edges: ReadonlyMap<string, ReadonlyArray<string>>;
	readonly seeds: ReadonlySet<string>;
	readonly truth: ReadonlyMap<string, boolean>;
}

function reachState(index: number): ReachState {
	const seeds = new Set<string>(NODES.filter((_, bit) => (index & (1 << bit)) !== 0));
	const edges = new Map<string, Array<string>>();
	let bit = 3;
	for (const from of NODES) {
		edges.set(from, []);
		for (const to of NODES) {
			if (from === to) continue;
			if ((index & (1 << bit)) !== 0) edges.get(from)!.push(to);
			bit++;
		}
	}
	const reaches = (from: string): boolean => {
		const seen = new Set([from]);
		const work = [from];
		while (work.length > 0) {
			const node = work.pop()!;
			if (seeds.has(node)) return true;
			for (const next of edges.get(node)!) {
				if (seen.has(next)) continue;
				seen.add(next);
				work.push(next);
			}
		}
		return false;
	};
	return {
		edges,
		seeds,
		truth: new Map(NODES.map((node) => [node, reaches(node)])),
		graph: {
			nodes: NODES,
			dependencies: (node) => edges.get(node)!,
			transfer: (node, value) => seeds.has(node) || edges.get(node)!.some(value),
			bottom: false,
			join: (left, right) => left || right,
			equal: (left, right) => left === right,
		},
	};
}

const STATES = Array.from({ length: 512 }, (_, index) => reachState(index));
const SOLVED = STATES.map((state) => solveFacts(state.graph));

/** The nodes whose seed or outgoing edges differ between two states. */
function changedNodes(before: ReachState, after: ReachState): Set<string> {
	return new Set(
		NODES.filter(
			(node) =>
				before.seeds.has(node) !== after.seeds.has(node) ||
				before.edges.get(node)!.join() !== after.edges.get(node)!.join(),
		),
	);
}

function matchesTruth(solution: FactSolution<boolean>, state: ReachState): boolean {
	return NODES.every((node) => solution.values.get(node) === state.truth.get(node));
}

/** Refreshes every old/new pair and counts results that differ from the new state's truth. */
function wrongRefreshes(
	reset: boolean,
	orders: ReadonlyArray<ReadonlyArray<string>>,
): number {
	let wrong = 0;
	for (const [from, before] of STATES.entries()) {
		for (const after of STATES) {
			const dirty = changedNodes(before, after);
			for (const order of orders) {
				const refreshed = refreshFacts(after.graph, SOLVED[from], dirty, {
					reset,
					order,
				});
				if (!matchesTruth(refreshed, after)) wrong++;
			}
		}
	}
	return wrong;
}

describe("fact solver", () => {
	test("a fresh solve finds every node that reaches a seed", () => {
		expect(STATES.filter((state, index) => !matchesTruth(SOLVED[index]!, state))).toEqual(
			[],
		);
	});

	test("refreshing any old solution after any change agrees with the truth in every visit order", () => {
		expect(wrongRefreshes(true, ORDERS)).toBe(0);
	});

	test("a refresh that starts cycles from their old values keeps answers no seed justifies", () => {
		// The count matches the reference model of the faulty solver over the same pairs.
		expect(wrongRefreshes(false, [NODES])).toBe(22_320);
	});
});
